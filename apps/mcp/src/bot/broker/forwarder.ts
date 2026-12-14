import { awaitOperatorPreparation } from "../request-cancellation.js";
import { connectBroker } from "./discovery.js";
import { randomUUID } from "node:crypto";
import type { SessionGuard } from "../../session-guard.js";
import type { BrokerClient, BrokerNotifier } from "./transport.js";
import { BrokerRefusal } from "./refusal.js";
import {
  normalizeAllowedCookieOrigins,
  supportsBrokerClientSdkV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerRpcV1,
  type BrokerAccount,
  type BrokerCapabilities,
  type BrokerRpcMethod,
  type BrokerRpcResponse,
  type CloseRequest,
  type SessionCaptureDestination,
} from "./protocol.js";

export interface BrokerRpcCallParams {
  readonly sessionId?: string;
  readonly method: BrokerRpcMethod;
  readonly params: Record<string, unknown>;
}

export interface OpenReplSessionOptions {
  readonly profile?: string;
  readonly ephemeral?: boolean;
  readonly ephemeralIdleTtlMs?: number;
  readonly background?: boolean;
  readonly proxy?: string;
  readonly captureDestination?: SessionCaptureDestination;
  readonly restrictedObserve?: boolean;
  readonly allowedCookieOrigins?: readonly string[];
}

/** Shared transport contract implemented by `OperatorForwarder` and `InProcessOperatorPrincipal`. */
export interface OperatorRpcTransport {
  capabilities(signal?: AbortSignal): Promise<BrokerCapabilities>;
  assertRpcV1(signal?: AbortSignal): Promise<void>;
  rpc(
    request: BrokerRpcCallParams,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<BrokerRpcResponse>;
  abortRpc(requestId: string): Promise<void>;
  createRpcClient(signal?: AbortSignal): Promise<Pick<BrokerClient, "call" | "abort">>;
  openReplSession(
    url: string,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
    options?: OpenReplSessionOptions,
  ): Promise<{ sessionId?: string; observation: Record<string, unknown> }>;
  closeReplSession(
    sessionId: string,
    requestId?: string,
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown>;
  hasSession(sessionId: string): boolean;
  defaultSessionId(): string | undefined;
  handoffSession?(
    sessionId: string,
    requestId?: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; resumeToken: string; handedOff: true }>;
  close?(): Promise<void>;
}

export class ForwardedResultError extends BrokerRefusal {
  constructor(
    message: string,
    readonly detail: Record<string, unknown>,
  ) {
    super("invalid_broker_result", message);
    this.name = "ForwardedResultError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseOpenReply(raw: unknown): {
  observation: Record<string, unknown>;
  sessionId?: string;
  owned: boolean;
} {
  if (!isRecord(raw))
    throw new ForwardedResultError("Broker returned a non-object open reply", {
      cleanup: "unknown",
      closed: false,
    });
  const observation = isRecord(raw.observation) ? raw.observation : undefined;
  const returnedSessionId = observation?.session_id;
  const owned = typeof raw.sessionId === "string" && raw.sessionId.length > 0;
  const refusedStart = isRecord(observation?.needs_user);
  const validStartResult =
    typeof returnedSessionId === "string" &&
    returnedSessionId.length > 0 &&
    (owned ? returnedSessionId === raw.sessionId : refusedStart);
  if (!validStartResult || observation === undefined)
    throw new ForwardedResultError("Broker did not return a valid startup result", {
      ...(owned ? { session_id: raw.sessionId } : {}),
      cleanup: owned ? "open" : "unknown",
      closed: false,
    });
  return {
    observation,
    owned,
    ...(owned ? { sessionId: raw.sessionId as string } : {}),
  };
}

/** Local client for the broker Unix socket (`connect` / `open` / `rpc` / `close` / `handoff`). */
export class OperatorForwarder implements OperatorRpcTransport {
  private connection: Promise<BrokerClient> | undefined;
  private client: BrokerClient | undefined;
  private connecting = false;
  private readonly sessions = new Set<string>();
  constructor(
    private readonly path: string,
    private readonly guard: Pick<SessionGuard, "bind">,
    private readonly options: { deliverCredentials?: true } = {},
  ) {}

  private connect(profile?: string): Promise<BrokerClient> {
    if (this.connection === undefined) {
      this.connecting = true;
      this.connection = (async () => {
        const session = await this.guard.bind();
        const client = await connectBroker(this.path, {
          profile,
          ...(session?.account_id === undefined ? {} : { accountId: session.account_id }),
        });
        this.client = client;
        return client;
      })().finally(() => {
        this.connecting = false;
      });
    }
    return this.connection;
  }

  private async ensureClient(signal?: AbortSignal, profile?: string): Promise<BrokerClient> {
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    let reconnecting = false;
    if (this.connection !== undefined) {
      const existing = await awaitOperatorPreparation(
        this.connection.catch(() => undefined),
        signal,
      );
      if (signal?.aborted) {
        throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
      }
      if (existing === undefined || !existing.isConnected()) {
        this.connection = undefined;
        this.client = undefined;
        reconnecting = true;
      }
    }
    const client = await awaitOperatorPreparation(this.connect(profile), signal);
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    if (reconnecting) this.sessions.clear();
    return client;
  }

  async capabilities(signal?: AbortSignal): Promise<BrokerCapabilities> {
    const client = await this.ensureClient(signal);
    return client.welcome?.capabilities ?? {};
  }

  brokerCapabilities(): BrokerCapabilities | undefined {
    return this.client?.welcome?.capabilities;
  }

  async assertRpcV1(signal?: AbortSignal): Promise<void> {
    const client = await this.ensureClient(signal);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
  }

  async rpc(
    request: BrokerRpcCallParams,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<BrokerRpcResponse> {
    const client = await this.ensureClient(signal);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
    if (request.sessionId !== undefined && !this.sessions.has(request.sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.callAccount();
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    const abortDispatched = (): void => {
      void client.abort(requestId);
    };
    signal?.addEventListener("abort", abortDispatched, { once: true });
    try {
      const raw = await client.call(
        "rpc",
        {
          rpcVersion: 1,
          ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
          method: request.method,
          params: request.params,
          ...(account === undefined ? {} : { account }),
        },
        requestId,
      );
      if (
        !isRecord(raw) ||
        raw.rpcVersion !== 1 ||
        typeof raw.ok !== "boolean" ||
        !isRecord(raw.receipt)
      ) {
        throw new ForwardedResultError("Broker returned an invalid rpc reply", {
          cleanup: "unknown",
          closed: false,
        });
      }
      return raw as unknown as BrokerRpcResponse;
    } finally {
      signal?.removeEventListener("abort", abortDispatched);
    }
  }

  async abortRpc(requestId: string): Promise<void> {
    await this.client?.abort(requestId);
  }

  async createRpcClient(signal?: AbortSignal): Promise<Pick<BrokerClient, "call" | "abort">> {
    await this.assertRpcV1(signal);
    return {
      call: async (method, params, id) => {
        if (method !== "rpc") {
          throw new BrokerRefusal("invalid_request", `Unsupported REPL wire method: ${method}`);
        }
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : undefined;
        const rawResp = await this.rpc(
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            method: params.method as BrokerRpcMethod,
            params: isRecord(params.params) ? params.params : {},
          },
          id,
        );
        if (rawResp.callerSinkDelivery !== undefined || rawResp.callerSinkReconcile !== undefined) {
          const safeReply = { ...rawResp };
          delete safeReply.callerSinkDelivery;
          delete safeReply.callerSinkReconcile;
          return safeReply;
        }
        return rawResp;
      },
      abort: async (requestId) => {
        await this.abortRpc(requestId);
      },
    };
  }

  async openReplSession(
    url: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
    options?: OpenReplSessionOptions,
  ): Promise<{ sessionId?: string; observation: Record<string, unknown> }> {
    const client = await this.ensureClient(signal, options?.profile);
    if (!supportsBrokerRpcV1(client.welcome)) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl/exec/fetch",
      );
    }
    const supportsMultiSession = supportsBrokerMultiSessionV1(client.welcome);
    const supportsClientSdk = supportsBrokerClientSdkV1(client.welcome);
    const requiresMultiSession =
      options?.profile !== undefined ||
      options?.ephemeral === true ||
      options?.ephemeralIdleTtlMs !== undefined;
    if (requiresMultiSession && !supportsMultiSession) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support named profiles or ephemeral sessions; upgrade and restart the broker service",
      );
    }
    if (
      (options?.captureDestination !== undefined ||
        options?.restrictedObserve === true ||
        options?.allowedCookieOrigins !== undefined) &&
      !supportsClientSdk
    ) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support clientSdkV1 session-bound capture destinations, restricted observe, or allowedCookieOrigins; upgrade and restart the broker service",
      );
    }
    let normalizedAllowedCookieOrigins: string[] | undefined;
    if (options?.allowedCookieOrigins !== undefined) {
      try {
        normalizedAllowedCookieOrigins = normalizeAllowedCookieOrigins(
          options.allowedCookieOrigins,
        );
      } catch (err) {
        throw new BrokerRefusal(
          "invalid_arguments",
          err instanceof Error ? err.message : "Invalid allowedCookieOrigins",
        );
      }
    }
    const account = await this.callAccount();
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    const abortDispatched = (): void => {
      void client.abort(requestId);
    };
    signal?.addEventListener("abort", abortDispatched, { once: true });
    try {
      const opened = parseOpenReply(
        await client.call(
          "open",
          {
            serviceUrl: url,
            ...(supportsMultiSession ? { repl: true } : {}),
            ...(supportsMultiSession && options?.profile !== undefined
              ? { profile: options.profile }
              : {}),
            ...(supportsMultiSession && options?.ephemeral === true ? { ephemeral: true } : {}),
            ...(supportsMultiSession && options?.ephemeralIdleTtlMs !== undefined
              ? { ephemeralIdleTtlMs: options.ephemeralIdleTtlMs }
              : {}),
            ...(supportsMultiSession && options?.background !== undefined
              ? { background: options.background }
              : {}),
            ...(options?.proxy !== undefined ? { proxy: options.proxy } : {}),
            ...(supportsClientSdk && options?.captureDestination !== undefined
              ? { captureDestination: options.captureDestination }
              : {}),
            ...(supportsClientSdk && options?.restrictedObserve === true
              ? { restrictedObserve: true }
              : {}),
            ...(supportsClientSdk && normalizedAllowedCookieOrigins !== undefined
              ? { allowedCookieOrigins: normalizedAllowedCookieOrigins }
              : {}),
            ...(this.options.deliverCredentials === true ? { deliverCredentials: true } : {}),
            ...(account === undefined ? {} : { account }),
          },
          requestId,
          notifyUser,
        ),
      );
      if (opened.owned && opened.sessionId !== undefined) {
        this.sessions.add(opened.sessionId);
        return { sessionId: opened.sessionId, observation: opened.observation };
      }
      return { observation: opened.observation };
    } finally {
      signal?.removeEventListener("abort", abortDispatched);
    }
  }

  async closeReplSession(
    sessionId: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
    notifyUser?: BrokerNotifier,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw signal.reason ?? new BrokerRefusal("cancelled", "Request cancelled before dispatch");
    }
    const client = await this.ensureClient(signal);
    if (!this.sessions.has(sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.callAccount();
    const closeRequest: CloseRequest = {
      sessionId,
      ...(account === undefined ? {} : { account }),
    };
    const raw = await client.call("close", { ...closeRequest }, requestId, notifyUser);
    if (!isRecord(raw)) {
      throw new ForwardedResultError("Broker returned a non-object close reply", {
        cleanup: "unknown",
        closed: false,
      });
    }
    if (raw.closed === true) this.sessions.delete(sessionId);
    return raw.result ?? { closed: raw.closed === true };
  }

  async handoffSession(
    sessionId: string,
    requestId: string = randomUUID(),
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; resumeToken: string; handedOff: true }> {
    const client = await this.ensureClient(signal);
    if (!this.sessions.has(sessionId)) {
      throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
    }
    const account = await this.callAccount();
    const raw = await client.call(
      "handoff",
      {
        sessionId,
        ...(account === undefined ? {} : { account }),
      },
      requestId,
    );
    if (
      !isRecord(raw) ||
      typeof raw.sessionId !== "string" ||
      typeof raw.resumeToken !== "string" ||
      raw.handedOff !== true
    ) {
      throw new ForwardedResultError("Broker returned an invalid handoff reply", {
        cleanup: "unknown",
        closed: false,
      });
    }
    this.sessions.delete(sessionId);
    return {
      sessionId: raw.sessionId,
      resumeToken: raw.resumeToken,
      handedOff: true,
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  defaultSessionId(): string | undefined {
    return this.sessions.size === 1 ? this.sessions.values().next().value : undefined;
  }

  private async callAccount(): Promise<BrokerAccount | undefined> {
    const session = await this.guard.bind();
    const accountId = session?.account_id;
    const agentSessionToken = session?.agent_session_token;
    const apiBaseUrl = session?.api_base_url;
    if (
      accountId === undefined ||
      agentSessionToken === undefined ||
      apiBaseUrl === undefined ||
      apiBaseUrl.length === 0
    )
      return undefined;
    return {
      accountId,
      agentSessionToken,
      apiBaseUrl,
      ...(session?.machine_token !== undefined && session.machine_token.length > 0
        ? { machineToken: session.machine_token }
        : {}),
    };
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  connected(): boolean {
    return this.client?.isConnected() ?? this.connecting;
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = undefined;
    const client = this.client ?? (await connection?.catch(() => undefined));
    this.client = undefined;
    await client?.close();
    this.sessions.clear();
  }
}
