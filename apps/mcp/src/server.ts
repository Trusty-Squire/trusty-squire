import { resolveBrokerSocket } from "./bot/broker/discovery.js";
import { randomUUID } from "node:crypto";
import { BrokerRefusal } from "./bot/broker/refusal.js";
import { ForwardedResultError, OperatorForwarder } from "./bot/broker/forwarder.js";
// MCP tool server used by the broker's shared socket. Agent-facing
// `mcp server` is a relay onto that socket (`relay.ts`); this module
// is not a process entrypoint.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ApiClient } from "./api-client.js";
import { ApprovalDecidedNotifier } from "./approval-decided-notifier.js";
import type { ApprovalDecisionClaims } from "./approval-decided-notifier.js";
import {
  awaitOperatorSettlement,
  composeOperatorSignals,
  withOperatorRequestContext,
} from "./bot/request-cancellation.js";
import { buildToolRegistry, findTool } from "./tools/index.js";
import { inputJsonSchema } from "./tools/input-json-schema.js";
import { ReplToolRuntime, type ReplCapableForwarder, type ReplToolInput } from "./tools/repl.js";
import type { WireReplWorkerHostOptions } from "./bot/repl/worker-host.js";
import type { SessionData } from "./session.js";
import {
  createSessionGuard,
  withCallSession,
  withServingAccountId,
  type SessionGuard,
} from "./session-guard.js";
import { VERSION } from "./version.js";

const SERVER_NAME = "trusty-squire";

const DEFAULT_SHUTDOWN_DEADLINE_MS = 30_000;

interface ToolIdentity {
  readonly profile: string;
  readonly account_id: string | null;
}

export function shutdownDeadlineMs(): number {
  const raw = process.env.TRUSTY_SQUIRE_SERVER_SHUTDOWN_DEADLINE_MS;
  if (raw === undefined) return DEFAULT_SHUTDOWN_DEADLINE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SHUTDOWN_DEADLINE_MS;
}

// Injected into the model's system prompt every turn (≤2KB). Teaches
// proactive browser/provisioning routing and vault routing between
// store / use / fetch so the agent reaches for the right tool automatically.
export const SERVER_INSTRUCTIONS = `Trusty Squire drives website signup, provisioning, OAuth/webhook setup, and approved
checkout in a real background browser via \`repl\` (\`browser\`, \`page\`, \`vault\` globals)
with a write-only vault. Same-origin \`page.evaluate\` works; cross-origin \`frame.evaluate\`
is blocked. Secrets stay encrypted in the vault, NOT in context.
For \`vault.pay\`, amountCents is in the currency's smallest unit: USD $12.34 -> 1234;
JPY ¥65,800 -> 65800 (do not multiply by 100); KRW works like JPY.

Browser & provisioning routing:
- User needs a website signup, account/API-key creation, OAuth/webhook setup, or
  approved checkout → do NOT ask them to do it manually or paste keys into .env.
  First call list_credentials (service + fields="summary") to reuse an existing key;
  otherwise drive the site with \`repl\`, capture keys via \`vault.captureFromPage\`,
  hand off CAPTCHA/2FA via \`page.share\`, and pass \`close: true\` when done.

Vault routing:
- User pastes a secret-shaped value (sk-…, ghp_…, AKIA…, eyJ…) into chat
  → call store_credential AUTOMATICALLY; don't ask permission.
- User refers to a saved credential by name or service ('my OpenAI key',
  'the Stripe token') → call list_credentials to resolve the reference.
- User wants an authenticated API call → call use_credential with service/reference +
  HTTP request using \${SECRET} or \${SECRET.<field>} placeholders (target host must be
  on allowed_hosts). Server injects the secret and returns only the upstream response.
- Change allowed_hosts/login_hosts/name → edit_credential; remove → delete_credential.
  Both return a passkey approval link first; resume with action="resume" + approval_id.
- Extra key for a service → pass a distinct label (no overwrites).
- Raw values reach you only via fetch_credential (or vault.reveal in repl) after
  passkey approval, and live in your transcript forever. Use them only when plaintext
  must land somewhere you control (GitHub Actions secret, .env, config) with no proxy
  path; for API calls always use use_credential.`;

export interface ServerCallLifecycle {
  started(): boolean;
  finished(): void;
}

export interface ServerCallAdmission extends ServerCallLifecycle {
  closeAndDrain(): Promise<void>;
  inFlightCount(): number;
}

// Use the same session snapshot for the API client, broker RPCs, and result metadata.
export type AccountSessionLoader = (
  session: SessionData | null,
  guard?: SessionGuard,
) => Promise<ApiClient | null>;

export function createServerCallAdmission(): ServerCallAdmission {
  let accepting = true;
  let inFlight = 0;
  let drain: Promise<void> | undefined;
  let finishDrain: (() => void) | undefined;
  return {
    started: () => {
      if (!accepting) return false;
      inFlight += 1;
      return true;
    },
    finished: () => {
      inFlight -= 1;
      if (inFlight === 0) {
        finishDrain?.();
        finishDrain = undefined;
      }
    },
    closeAndDrain: () => {
      accepting = false;
      if (inFlight === 0) return Promise.resolve();
      drain ??= new Promise<void>((resolveDrain) => {
        finishDrain = resolveDrain;
      });
      return drain;
    },
    inFlightCount: () => inFlight,
  };
}

export async function runBoundedServerCleanup(
  admittedCallsDrained: Promise<void>,
  cleanup: () => Promise<void>,
  deadlineMs: number,
): Promise<"complete" | "deadline"> {
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, deadlineMs);
  });
  try {
    await Promise.race([admittedCallsDrained.catch(() => undefined), deadline]);
    const terminalCleanup = cleanup();
    await Promise.race([terminalCleanup, deadline]);
    return expired ? "deadline" : "complete";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function buildServer(
  api: ApiClient | null,
  callLifecycle?: ServerCallLifecycle,
  loadPublishedAccountSession?: AccountSessionLoader,
  sessionGuard?: SessionGuard,
  operatorForwarder: ReplCapableForwarder = new OperatorForwarder(
    resolveBrokerSocket(),
    sessionGuard ?? createSessionGuard(),
  ),
  requestingAgent?: string,
  connectionSignal?: AbortSignal,
  approvalClaims?: ApprovalDecisionClaims,
  replHostOptions?: WireReplWorkerHostOptions,
  profile = "default",
  guardForProfile?: (profile: string) => SessionGuard,
): Promise<Server> {
  const tools = buildToolRegistry();
  const replRuntime = new ReplToolRuntime(operatorForwarder, replHostOptions, profile);
  const advertisedTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: inputJsonSchema(t.inputSchema),
    ...(t.jsonOutputSchema !== undefined ? { outputSchema: t.jsonOutputSchema } : {}),
    ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
    ...(t.meta !== undefined ? { _meta: t.meta } : {}),
  }));
  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    { capabilities: { tools: {}, logging: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const origClose = server.close.bind(server);
  server.close = async () => {
    await replRuntime.closeAll();
    return await origClose();
  };
  connectionSignal?.addEventListener(
    "abort",
    () => {
      void replRuntime.closeAll();
    },
    { once: true },
  );
  const approvalNotifier = new ApprovalDecidedNotifier(server, connectionSignal, approvalClaims);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: advertisedTools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const tool = findTool(req.params.name, tools);
    if (tool === null) {
      return errorContent("unknown_tool", `unknown tool '${req.params.name}'`);
    }
    // Parse before checking account state. A malformed call is always a local,
    // structured repair opportunity; it must not be misreported as an install
    // problem (or allowed to escape the stdio request boundary).
    const parsed = tool.inputSchema.safeParse(req.params.arguments ?? {});
    if (!parsed.success) {
      if (tool.schemaRepair !== undefined) {
        return errorContent("invalid_arguments", "invalid arguments", {
          guidance: tool.schemaRepair(req.params.arguments ?? {}, parsed.error.issues),
        });
      }
      return errorContent(
        "invalid_arguments",
        `invalid arguments: ${parsed.error.issues
          .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
          .join("; ")}`,
      );
    }
    const replArgs = tool.name === "repl" ? (parsed.data as ReplToolInput) : undefined;
    const replProfile = replArgs === undefined ? undefined : replRuntime.profileFor(replArgs);
    const accountProfile = replProfile?.accountProfile ?? profile;
    const guard =
      accountProfile === profile
        ? sessionGuard
        : (guardForProfile?.(accountProfile) ?? sessionGuard);
    if (guard !== undefined) {
      const report = await guard.inspect();
      if (report.problem !== null) {
        return errorContent(report.problem.code, report.problem.message);
      }
    }
    if (callLifecycle !== undefined && !callLifecycle.started()) {
      return errorContent("server_unavailable", "server is shutting down");
    }
    // Only the MCP client's own cancellation may cancel operator work — there
    // is no server-side work budget.
    const composed = composeOperatorSignals([extra.signal]);
    let lifecycleHeldByWork = false;
    let identity: ToolIdentity | undefined;
    try {
      const session =
        loadPublishedAccountSession !== undefined && guard !== undefined
          ? await guard.bind()
          : undefined;
      const callApi =
        loadPublishedAccountSession === undefined
          ? api
          : await loadPublishedAccountSession(session ?? null, guard);
      if (callApi === null) {
        return errorContent(
          "reconnect_required",
          `This install isn't bound to an account. Run \`npx @trusty-squire/mcp connect\` to connect it.`,
        );
      }
      const accountId =
        session === undefined
          ? (callApi.accountId ?? guard?.boundAccountId() ?? null)
          : (session?.account_id ?? null);
      identity = {
        profile: replProfile?.name ?? profile,
        account_id: accountId,
      };
      callApi.setRequestingAgent(
        requestingAgent ?? server.getClientVersion()?.name ?? "unknown-agent",
      );
      const operationId = randomUUID();
      const notifyUser = async (message: string, data?: Record<string, unknown>) => {
        await server.sendLoggingMessage({
          level: "notice",
          logger: "trusty-squire",
          data: { message, ...data },
        });
      };
      const invoke = () =>
        replArgs !== undefined
          ? replRuntime.execute(replArgs, {
              ...(replProfile !== undefined ? { profile: replProfile } : {}),
              requestId: String(extra.requestId),
              signal: composed.signal,
              notifyUser,
            })
          : withOperatorRequestContext(
              composed.signal,
              async () =>
                await withServingAccountId(
                  accountId,
                  async () =>
                    await tool.handler(parsed.data, callApi, {
                      signal: composed.signal,
                      notifyUser,
                    }),
                ),
              undefined,
              { operationId },
            );
      const work = session === undefined ? invoke() : withCallSession(session, invoke);
      lifecycleHeldByWork = true;
      const trackedWork = work.finally(() => callLifecycle?.finished());
      const result = await awaitOperatorSettlement(trackedWork, composed.signal, 2_000);
      approvalNotifier.watch(tool.name, result, callApi);
      return toolResultContent(
        result !== null && typeof result === "object" && !Array.isArray(result)
          ? { ...identity, ...result, account_id: accountId }
          : result,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const brokerUnavailable = err instanceof BrokerRefusal && err.code === "broker_unavailable";
      if (message.startsWith("operator_session_busy:"))
        return errorContent(
          "session_busy",
          "Cancelled work retains this session; wait for settlement or close the session. Do not replay mutations.",
          undefined,
          identity,
        );
      if (message === "operator_execution_unsettled")
        return errorContent(
          "outcome_unknown",
          "Cancelled work has not settled; retain the session and check status. Do not repeat a mutation.",
          undefined,
          identity,
        );
      return brokerUnavailable
        ? errorContent(
            "server_unavailable",
            `${message}. Do not replay mutations. Never kill or restart the shared operator process; it serves every lane/home. Recover a same-lineage receipt if available; absence of a live session is not closure proof.`,
            {
              retry: { max_attempts: 0, mutation: "do_not_replay" },
            },
            identity,
          )
        : errorContent(
            err instanceof BrokerRefusal ? err.code : "tool_execution_failed",
            message,
            err instanceof ForwardedResultError ? err.detail : undefined,
            identity,
          );
    } finally {
      composed.dispose();
      if (!lifecycleHeldByWork) callLifecycle?.finished();
    }
  });

  return server;
}

// A tool result carrying `image: { mime_type, data_base64 }` (operate_screenshot
// today; any future tool could opt in the same way) gets an actual MCP image
// content block alongside its JSON text, so the host agent can SEE it rather
// than just read a base64 blob it has to know to decode. The image field is
// dropped from the text block — it would otherwise duplicate the same base64
// payload twice in the response for no reason.
function hasImagePayload(
  value: unknown,
): value is Record<string, unknown> & { image: { mime_type: string; data_base64: string } } {
  if (typeof value !== "object" || value === null) return false;
  const image = (value as Record<string, unknown>).image;
  if (typeof image !== "object" || image === null) return false;
  const rec = image as Record<string, unknown>;
  return typeof rec.mime_type === "string" && typeof rec.data_base64 === "string";
}

// A captcha challenge carries a cropped PNG the agent must see: attach it as an
// image block and drop its base64 from the JSON (also from a copy the snippet
// returned in `value`).
function withoutChallengeImage(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const rec = value as Record<string, unknown>;
  const challenge = rec.captchaVisionChallenge;
  if (typeof challenge !== "object" || challenge === null) return value;
  const { image, ...rest } = challenge as Record<string, unknown>;
  if (typeof image !== "object" || image === null) return value;
  const imageMeta = { ...(image as Record<string, unknown>) };
  delete imageMeta.base64;
  return { ...rec, captchaVisionChallenge: { ...rest, image: imageMeta } };
}

export function toolResultContent(result: unknown) {
  const challengeImage =
    typeof result === "object" && result !== null
      ? (
          (result as Record<string, unknown>).captchaVisionChallenge as
            | { image?: { base64?: unknown; mimeType?: unknown } }
            | undefined
        )?.image
      : undefined;
  if (typeof challengeImage?.base64 === "string" && challengeImage.base64.length > 0) {
    const stripped = withoutChallengeImage(result) as Record<string, unknown>;
    const meta =
      "value" in stripped
        ? { ...stripped, value: withoutChallengeImage(stripped.value) }
        : stripped;
    return {
      structuredContent: meta,
      content: [
        { type: "text" as const, text: compactToolResultText(meta) },
        {
          type: "image" as const,
          data: challengeImage.base64,
          mimeType:
            typeof challengeImage.mimeType === "string" ? challengeImage.mimeType : "image/png",
        },
      ],
    };
  }
  if (hasImagePayload(result)) {
    const { image, ...meta } = result;
    return {
      structuredContent: meta,
      content: [
        { type: "text" as const, text: compactToolResultText(meta) },
        { type: "image" as const, data: image.data_base64, mimeType: image.mime_type },
      ],
    };
  }
  return {
    ...(result !== null && typeof result === "object" && !Array.isArray(result)
      ? { structuredContent: result as Record<string, unknown> }
      : {}),
    content: [{ type: "text" as const, text: compactToolResultText(result) }],
  };
}

/** Minify the observation envelope; DOM indentation remains inside its string. */
export function compactToolResultText(result: unknown): string {
  if (
    typeof result === "object" &&
    result !== null &&
    "format" in result &&
    ["browser-use-dom", "browser-use-control-query"].includes(
      (result as { format?: unknown }).format as string,
    )
  ) {
    const encoded = JSON.stringify(result);
    if (encoded === undefined) throw new Error("Tool returned no JSON-serializable result");
    return encoded;
  }
  const encoded = JSON.stringify(result, null, 2);
  if (encoded === undefined) throw new Error("Tool returned no JSON-serializable result");
  return encoded;
}

function errorContent(
  code: string,
  message: string,
  guidance?: Record<string, unknown>,
  identity?: ToolIdentity,
) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ ...identity, error: { code, message, ...(guidance ?? {}) } }),
      },
    ],
  };
}
