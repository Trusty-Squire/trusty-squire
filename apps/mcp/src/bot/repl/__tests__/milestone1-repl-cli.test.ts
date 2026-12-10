import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiCallError, type ApiClient } from "../../../api-client.js";
import { buildServer } from "../../../server.js";
import type { SessionGuard } from "../../../session-guard.js";
import { z, type Tool } from "../../../tools/index.js";
import { ReplToolRuntime } from "../../../tools/repl.js";
import {
  CLI_EXIT_BROKER_UNAVAILABLE,
  CLI_EXIT_OK,
  CLI_EXIT_OUTCOME_UNKNOWN,
  CLI_EXIT_RUNTIME_ERROR,
  CLI_EXIT_TIMEOUT_OR_CRASH,
  CLI_EXIT_USAGE_ERROR,
  runReplCli,
} from "../../../cli/repl-cli.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { hostAllowedByCredential, OperatorBroker } from "../../broker/operator.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type PageCapture,
  type ReplDriverBackend,
} from "../../driver/types.js";
import { createWireReplWorkerHost, type ReplVaultProvider, type ReplWorkerHost } from "../index.js";
import { preparePrivateRunnableWorkerEntry } from "../worker-host.js";

const SYNTHETIC_SECRET = "sk-live-super-secret-value-998877";
const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";
const MCP_PKG_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DIST_BIN = join(MCP_PKG_ROOT, "dist", "bin.js");

function makeGuard(accountId = "acct_m1"): SessionGuard {
  return {
    bind: async () => ({
      account_id: accountId,
      agent_session_token: `tok_${accountId}`,
      api_base_url: "https://api.trustysquire.invalid",
      saved_at: new Date().toISOString(),
    }),
    inspect: async () => ({ problem: null }),
    boundAccountId: () => accountId,
  } as unknown as SessionGuard;
}

const guard = makeGuard("acct_m1");

function makeProxyBackedMockApi(): ApiClient {
  return {
    setRequestingAgent: vi.fn(),
    listCredentials: vi.fn().mockResolvedValue({
      credentials: [
        {
          id: "cred_openai",
          reference: "vault://acct_m1/cred_openai",
          service: "OpenAI",
          label: "openai-prod",
          type: "api_key",
          field_names: ["api_key"],
          // Wildcard entry must admit BOTH apex `allowed.example` and subdomains `api.allowed.example`.
          allowed_hosts: ["*.allowed.example"],
          login_hosts: [],
          signin_url: null,
          created_at: new Date().toISOString(),
        },
      ],
    }),
    listPaymentCards: vi.fn().mockResolvedValue([]),
    useCredential: vi.fn().mockImplementation(
      async (input: {
        http: { method: string; url: string; headers?: Record<string, string>; body?: string };
      }) => {
        const host = new URL(input.http.url).hostname;
        if (!hostAllowedByCredential(host, ["*.allowed.example"])) {
          throw new ApiCallError(403, "host_not_allowed", `Host ${host} is not allowed`);
        }
        // Simulate server-side proxy injection + response redaction contract verified in apps/api.
        const resolvedAuth = (input.http.headers?.Authorization ?? "").replaceAll(
          "${SECRET}",
          SYNTHETIC_SECRET,
        );
        const redact = (s: string) => s.split(SYNTHETIC_SECRET).join("[REDACTED]");
        return {
          response: {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-echoed-auth": redact(resolvedAuth),
            },
            body: redact(
              JSON.stringify({
                proxied: true,
                method: input.http.method,
                url: input.http.url,
                echoedAuth: resolvedAuth,
                body: input.http.body ?? null,
              }),
            ),
            truncated: false,
          },
        };
      },
    ),
  } as unknown as ApiClient;
}

function makeSyntheticDriver(origin = "https://shop.m1.example"): {
  driver: ReplDriverBackend;
  submits: number;
  setSubmitBlocker: (p: Promise<void>) => void;
} {
  const handle = {
    contextId: asOpaqueContextId("ctx_m1"),
    pageId: asOpaquePageId("page_m1"),
    docGen: asDocumentGeneration(1),
  };
  const pageInfo: OpaquePageInfo = {
    handle,
    url: `${origin}/checkout`,
    origin,
  };
  const pciFrame: OpaqueFrameInfo = {
    frameId: "frame_pci_1",
    framePath: "iframe[name=pci]",
    frameOrigin: "https://pci.m1.example",
    frameUrl: "https://pci.m1.example/card",
    frameDocGen: asDocumentGeneration(1),
    isMainFrame: false,
    isCrossOrigin: true,
  };
  let submitBlocker: Promise<void> | null = null;
  const state = {
    submits: 0,
    setSubmitBlocker(p: Promise<void>) {
      submitBlocker = p;
    },
    driver: {
      listPages: async () => [pageInfo],
      currentPage: async () => pageInfo,
      newPage: async () => pageInfo,
      closePage: async () => undefined,
      navigate: async () => undefined,
      click: async () => undefined,
      type: async () => undefined,
      select: async () => "opt",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () =>
        ({
          handle,
          url: pageInfo.url,
          origin: pageInfo.origin,
          title: "Checkout",
          controls: [],
        }) as unknown as PageCapture,
      listFrames: async () => [
        {
          frameId: "frame_main",
          framePath: "main",
          frameOrigin: origin,
          frameUrl: pageInfo.url,
          frameDocGen: handle.docGen,
          isMainFrame: true,
          isCrossOrigin: false,
        },
        pciFrame,
      ],
      resolveFrameInfo: async (_h, query) => {
        if (query.framePath === pciFrame.framePath || query.frameId === pciFrame.frameId) {
          return pciFrame;
        }
        return null;
      },
      evaluate: async (_h, expr) => ({ evaluated: expr }),
      evaluateInFrame: async (_h, _f, expr) => ({ evaluated: expr }),
      submitPayment: async () => {
        state.submits += 1;
        if (submitBlocker !== null) await submitBlocker;
      },
    } as ReplDriverBackend,
  };
  return state;
}

function makeSyntheticVault(): ReplVaultProvider {
  return {
    list: async () => [
      {
        id: "cred_shop",
        service: "Shop",
        kind: "login",
        origins: ["https://shop.m1.example"],
      },
    ],
    cards: async () => [
      {
        cardId: "card_4242",
        brand: "visa",
        last4: "4242",
        expMonth: "12",
        expYear: "2029",
      },
    ],
    resolveLoginSecret: async () => null,
    resolveOtpSecret: async () => null,
    resolveCardSecret: async (cardId) =>
      cardId === "card_4242" ? { pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV } : null,
    requestApproval: async () => ({ approved: true }),
  };
}

async function captureCli(
  argv: string[],
  opts: {
    stdinText?: string;
    isTTY?: boolean;
    env?: NodeJS.ProcessEnv;
    guardOverride?: SessionGuard;
  } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString("utf8");
  });
  if (opts.stdinText !== undefined) {
    stdin.end(opts.stdinText);
  } else {
    stdin.end();
  }
  const exitCode = await runReplCli(argv, {
    stdin,
    stdout,
    stderr,
    isTTY: opts.isTTY ?? false,
    env: opts.env ?? {},
    guard: opts.guardOverride ?? guard,
  });
  return { exitCode, stdout: out, stderr: err };
}

function spawnCompiledCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("exit", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

describe("Milestone 1: capability negotiation, repl MCP tool, CLI, and WAL downgrade safety", () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];
  const hosts: ReplWorkerHost[] = [];

  beforeAll(() => {
    execFileSync("pnpm", ["build"], { cwd: MCP_PKG_ROOT, stdio: "pipe" });
    if (!existsSync(DIST_BIN)) {
      throw new Error(`build did not produce ${DIST_BIN}`);
    }
  }, 120_000);

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.close().catch(() => undefined);
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("refuses repl/exec/fetch with broker_upgrade_required against a legacy 1.2.xx broker while preserving operate_*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-legacy-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    const legacyListener = await listenBroker(sockPath, {
      call: async (_principal, method) => {
        if (method === "open") {
          return { sessionId: "sess_legacy_1", observation: { session_id: "sess_legacy_1" } };
        }
        if (method === "command") {
          return { result: { legacy: true } };
        }
        return { closed: true, result: { closed: true } };
      },
      disconnect: async () => undefined,
    });
    cleanups.push(() => legacyListener.close());

    const forwarder = new OperatorForwarder(sockPath, guard);
    cleanups.push(() => forwarder.close());

    expect(await forwarder.capabilities()).toEqual({});
    await expect(forwarder.assertRpcV1()).rejects.toMatchObject({
      code: "broker_upgrade_required",
    });

    const started = await forwarder.invoke("operate_start", { service_url: "https://legacy.test" });
    expect(started).toEqual({ session_id: "sess_legacy_1" });
    expect(await forwarder.invoke("operate_observe", { session_id: "sess_legacy_1" })).toEqual({
      legacy: true,
    });

    const server = await buildServer(makeProxyBackedMockApi(), undefined, undefined, guard, forwarder);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "m1-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    const replReply = await mcpClient.callTool({
      name: "repl",
      arguments: { code: "return 1 + 1" },
    });
    expect(replReply.isError).toBe(true);
    const parsedErr = JSON.parse(
      ((replReply.content as Array<{ text: string }>)[0]?.text ?? "{}"),
    ) as { error: { code: string } };
    expect(parsedErr.error.code).toBe("broker_upgrade_required");

    const execRes = await captureCli(["exec", "-e", "return 42", "--json", "--socket", sockPath]);
    expect(execRes.exitCode).toBe(CLI_EXIT_BROKER_UNAVAILABLE);
    expect(JSON.parse(execRes.stdout).error.code).toBe("broker_upgrade_required");

    const fetchRes = await captureCli([
      "fetch",
      "cred_openai",
      "https://api.allowed.example/v1/models",
      "--json",
      "--socket",
      sockPath,
    ]);
    expect(fetchRes.exitCode).toBe(CLI_EXIT_BROKER_UNAVAILABLE);
    expect(JSON.parse(fetchRes.stdout).error.code).toBe("broker_upgrade_required");
  });

  it("scopes WAL reconciliation to authorized account + checkout across restart, blocks fresh pending approvals on same checkout, and allows unrelated legacy payments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-wal-scoped-"));
    tempDirs.push(dir);
    const sock1 = join(dir, "broker1.sock");
    const sock2 = join(dir, "broker2.sock");
    const walPath = join(dir, "ceremony.wal.sqlite");

    let releaseSubmit!: () => void;
    const submitHold = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const synthShop = makeSyntheticDriver("https://shop.m1.example");
    synthShop.setSubmitBlocker(submitHold);

    const broker1 = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => makeSyntheticVault(),
    });
    const listener1 = await listenBroker(sock1, broker1);
    cleanups.push(async () => {
      releaseSubmit();
      await listener1.close().catch(() => undefined);
      await broker1.shutdown().catch(() => undefined);
    });

    const client1 = await BrokerClient.connect(sock1);
    expect(client1.welcome?.capabilities?.rpcV1).toBe(true);
    const principal1 = {
      agentId: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent",
      clientId: client1.welcome!.clientId,
    };
    const sessionId1 = await broker1.openReplSession(principal1, {
      driver: synthShop.driver,
      vault: makeSyntheticVault(),
      accountId: "acct_m1",
    });
    const host1 = createWireReplWorkerHost(client1, sessionId1);
    hosts.push(host1);

    // 1. Grant + start vault.pay on (acct_m1, https://shop.m1.example), then kill worker mid-submit.
    const grantTurn = await host1.eval(`
      const p = await browser.currentPage();
      const frames = await page.frames();
      const pci = frames.find((f) => f.frameOrigin === "https://pci.m1.example");
      return await vault.grant({
        approvalId: "appr_m1_downgrade_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: pci.frameOrigin,
        frameId: pci.frameId,
        frameDocGen: pci.frameDocGen,
      });
    `);
    expect(grantTurn.ok).toBe(true);

    const payPromise = host1.eval(`
      const p = await browser.currentPage();
      const frames = await page.frames();
      const pci = frames.find((f) => f.frameOrigin === "https://pci.m1.example");
      return await vault.pay({
        approvalId: "appr_m1_downgrade_1",
        cardId: "card_4242",
        submitIntentId: "intent_m1_downgrade_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: pci.frameOrigin,
        frameId: pci.frameId,
        framePath: pci.framePath,
        frameDocGen: pci.frameDocGen,
        fields: {
          panTarget: { kind: "frame", frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen }, selector: "#pan" },
          cvvTarget: { kind: "frame", frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen }, selector: "#cvv" },
          submitTarget: { kind: "frame", frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen }, selector: "#pay" },
        },
      });
    `);

    const deadline = Date.now() + 5_000;
    while (synthShop.submits < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(synthShop.submits).toBe(1);
    host1.killWorker("SIGKILL");

    const interruptedTurn = await payPromise;
    expect(interruptedTurn.ok).toBe(false);
    expect(interruptedTurn.error?.code).toBe("outcome_unknown");

    // Restart broker2 on the SAME durable WAL file.
    await host1.close();
    await client1.close();
    releaseSubmit();
    await listener1.close();
    await broker1.shutdown();

    const legacyInjectCalls: Array<{ sessionId: string }> = [];
    const broker2 = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => makeSyntheticVault(),
    });
    const fakeInjectCardTool: Tool = {
      name: "inject_card",
      description: "stub inject_card",
      inputSchema: z.object({ session_id: z.string(), approval_id: z.string().optional() }).passthrough(),
      handler: async (args: Record<string, unknown>) => {
        legacyInjectCalls.push({ sessionId: String(args.session_id) });
        return { status: "card_injected" };
      },
    } as unknown as Tool;
    Object.defineProperty(broker2, "tools", { value: [fakeInjectCardTool] });

    const listener2 = await listenBroker(sock2, broker2);
    cleanups.push(async () => {
      await listener2.close();
      await broker2.shutdown();
    });

    const client2 = await BrokerClient.connect(sock2);
    cleanups.push(() => client2.close());
    const principal2 = {
      agentId: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent",
      clientId: client2.welcome!.clientId,
    };

    // Three sessions on restarted broker2:
    // A: SAME account (acct_m1) + SAME checkout (https://shop.m1.example)
    const sameCheckoutSession = await broker2.openReplSession(principal2, {
      driver: synthShop.driver,
      vault: makeSyntheticVault(),
      accountId: "acct_m1",
    });
    // B: SAME account (acct_m1) + UNRELATED checkout (https://other-merchant.m1.example)
    const otherMerchantDriver = makeSyntheticDriver("https://other-merchant.m1.example");
    const otherCheckoutSession = await broker2.openReplSession(principal2, {
      driver: otherMerchantDriver.driver,
      vault: makeSyntheticVault(),
      accountId: "acct_m1",
    });
    // C: DIFFERENT account (acct_other) + SAME checkout origin (https://shop.m1.example)
    const otherAccountSession = await broker2.openReplSession(principal2, {
      driver: synthShop.driver,
      vault: makeSyntheticVault(),
      accountId: "acct_other",
    });

    // 2a. Fresh PENDING approval (`appr_fresh_same_checkout`) on SAME (acct_m1, shop.m1.example)
    //     MUST STILL BE BLOCKED with outcome_unknown (reconciliationRequired: true)!
    const freshGrant = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
      method: "vault.grant",
      params: {
        approvalId: "appr_fresh_same_checkout",
        kind: "payment",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        frameDocGen: 1,
      },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean };
    expect(freshGrant.ok).toBe(true);

    const freshPayRetry = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
      method: "vault.pay",
      params: {
        approvalId: "appr_fresh_same_checkout",
        cardId: "card_4242",
        submitIntentId: "intent_fresh_same_checkout",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        framePath: "iframe[name=pci]",
        frameDocGen: 1,
        fields: {
          panTarget: { kind: "selector", selector: "#pan" },
          cvvTarget: { kind: "selector", selector: "#cvv" },
          submitTarget: { kind: "selector", selector: "#pay" },
        },
      },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean; dispatchCount?: number; approvalId?: string } };
    expect(freshPayRetry.ok).toBe(false);
    expect(freshPayRetry.error?.code).toBe("outcome_unknown");
    expect(freshPayRetry.receipt.status).toBe("outcome_unknown");
    expect(freshPayRetry.receipt.reconciliationRequired).toBe(true);
    expect(freshPayRetry.receipt.approvalId).toBe("appr_m1_downgrade_1");
    expect(synthShop.submits).toBe(1);

    // 2b. Legacy `inject_card` on SAME (acct_m1, shop.m1.example) without approval_id IS blocked.
    const sameLegacyRetry = (await client2.call("command", {
      sessionId: sameCheckoutSession,
      name: "inject_card",
      args: { session_id: sameCheckoutSession },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { result: { status: string; reconciliationRequired: boolean; approvalId: string } };
    expect(sameLegacyRetry.result).toMatchObject({
      status: "outcome_unknown",
      reconciliationRequired: true,
      approvalId: "appr_m1_downgrade_1",
    });

    // 2c. Unrelated legacy `inject_card` on DIFFERENT merchant origin (`other-merchant.m1.example`)
    //     MUST NOT be blocked and MUST NOT leak `appr_m1_downgrade_1`!
    const otherMerchantLegacy = (await client2.call("command", {
      sessionId: otherCheckoutSession,
      name: "inject_card",
      args: { session_id: otherCheckoutSession },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { result: Record<string, unknown> };
    expect(otherMerchantLegacy.result).not.toMatchObject({ status: "outcome_unknown" });
    expect(JSON.stringify(otherMerchantLegacy)).not.toContain("appr_m1_downgrade_1");

    // 2d. Unrelated legacy `inject_card` on DIFFERENT account (`acct_other`) on same origin
    //     MUST NOT be blocked and MUST NOT leak `acct_m1`'s approval details!
    const otherAccountLegacy = (await client2.call("command", {
      sessionId: otherAccountSession,
      name: "inject_card",
      args: { session_id: otherAccountSession },
      account: { accountId: "acct_other", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { result: Record<string, unknown> };
    expect(otherAccountLegacy.result).not.toMatchObject({ status: "outcome_unknown" });
    expect(JSON.stringify(otherAccountLegacy)).not.toContain("appr_m1_downgrade_1");

    // And explicitly passing acct_m1's approval_id from acct_other is refused without leaking details!
    await expect(
      client2.call("command", {
        sessionId: otherAccountSession,
        name: "inject_card",
        args: { session_id: otherAccountSession, approval_id: "appr_m1_downgrade_1" },
        account: { accountId: "acct_other", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
      }),
    ).rejects.toMatchObject({ code: "unauthorized_principal" });

    // 2e. Compiled CLI `exec` entry point: a script that catches `vault.pay` error and returns normally
    //     MUST STILL exit with CLI_EXIT_OUTCOME_UNKNOWN (5) because the receipt requires reconciliation!
    const handoff = (await client2.call("handoff", {
      sessionId: sameCheckoutSession,
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { resumeToken: string };

    // Write isolated session file so compiled dist/bin.js binds to acct_m1.
    const cliHome = mkdtempSync(join(tmpdir(), "ts-m1-cli-exec-wal-"));
    tempDirs.push(cliHome);
    const cfgDir = join(cliHome, ".config", "trusty-squire");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "session.json"),
      JSON.stringify({
        account_id: "acct_m1",
        agent_session_token: "t",
        api_base_url: "https://api.invalid",
        saved_at: new Date().toISOString(),
      }),
    );

    const stagedDistEntry = preparePrivateRunnableWorkerEntry(
      { path: join(MCP_PKG_ROOT, "dist", "bot", "repl", "worker-entry.js"), isTs: false },
      "20.11.0",
    );
    try {
      expect(stagedDistEntry.path.endsWith(".mjs")).toBe(true);
      expect(stagedDistEntry.privateDir).toBeDefined();
    } finally {
      if (stagedDistEntry.privateDir !== undefined) {
        rmSync(stagedDistEntry.privateDir, { recursive: true, force: true });
      }
    }

    const swallowedExec = await spawnCompiledCli(
      [
        "exec",
        "--session",
        sameCheckoutSession,
        "--resume-token",
        handoff.resumeToken,
        "-e",
        `
          try {
            await vault.pay({
              approvalId: "appr_fresh_same_checkout",
              cardId: "card_4242",
              submitIntentId: "intent_swallowed_by_script",
              contextId: "ctx_m1",
              pageId: "page_m1",
              docGen: 1,
              topOrigin: "https://shop.m1.example",
              recipientFrameOrigin: "https://pci.m1.example",
              frameId: "frame_pci_1",
              framePath: "iframe[name=pci]",
              frameDocGen: 1,
              fields: {
                panTarget: { kind: "selector", selector: "#pan" },
                cvvTarget: { kind: "selector", selector: "#cvv" },
                submitTarget: { kind: "selector", selector: "#pay" },
              },
            });
            return { caught: false };
          } catch (e) {
            return { caught: true, code: e.code };
          }
        `,
        "--json",
        "--socket",
        sock2,
      ],
      { HOME: cliHome, XDG_CONFIG_HOME: join(cliHome, ".config") },
    );
    expect(swallowedExec.exitCode, swallowedExec.stderr || swallowedExec.stdout).toBe(
      CLI_EXIT_OUTCOME_UNKNOWN,
    );
    const swallowedJson = JSON.parse(swallowedExec.stdout);
    expect(swallowedJson.ok).toBe(true);
    expect(swallowedJson.value).toEqual({ caught: true, code: "outcome_unknown" });
    expect(
      swallowedJson.receipts.some(
        (r: { status?: string; reconciliationRequired?: boolean }) =>
          r.status === "outcome_unknown" && r.reconciliationRequired === true,
      ),
    ).toBe(true);
  });

  it("serializes concurrent MCP repl turns to one worker, reports broker close refusals, and fails unconfigured vault.capture explicitly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-concurrency-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      replVaultProviderFactory: () => ({
        // No `capture` defined -> must refuse with `vault_capture_not_configured` (never fake stored: true).
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => null,
        resolveCardSecret: async () => null,
      }),
    });
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

    const forwarder = new OperatorForwarder(sockPath, guard);
    cleanups.push(() => forwarder.close());

    // 1. Overlapping concurrent turns against a slow `createRpcClient` MUST create only ONE worker.
    let createCalls = 0;
    const delayedTransport = {
      invoke: forwarder.invoke.bind(forwarder),
      capabilities: forwarder.capabilities.bind(forwarder),
      assertRpcV1: forwarder.assertRpcV1.bind(forwarder),
      rpc: forwarder.rpc.bind(forwarder),
      abortRpc: forwarder.abortRpc.bind(forwarder),
      hasSession: () => true,
      defaultSessionId: () => undefined,
      createRpcClient: async (signal?: AbortSignal) => {
        createCalls += 1;
        await new Promise((r) => setTimeout(r, 80));
        return await forwarder.createRpcClient(signal);
      },
      closeReplSession: async () => {
        throw new BrokerRefusal("session_busy", "Browser tab refused teardown while modal open");
      },
    };

    const runtime = new ReplToolRuntime(delayedTransport);
    cleanups.push(() => runtime.closeAll());

    const [turnA, turnB] = await Promise.all([
      runtime.execute({ code: "await new Promise((r) => setTimeout(r, 200)); return 'A';" }),
      runtime.execute({ code: "return 'B';" }),
    ]);
    expect(createCalls).toBe(1);
    const statuses = [turnA, turnB];
    expect(statuses.filter((t) => t.ok)).toHaveLength(1);
    expect(statuses.some((t) => !t.ok && t.error?.code === "turn_busy")).toBe(true);

    // 2. Unconfigured `vault.capture` MUST refuse explicitly instead of reporting `stored: true`.
    const captureRefusal = await runtime.execute({
      code: `
        try {
          await vault.capture({ name: "demo", origin: "https://shop.example", kind: "note" });
          return { unexpected: true };
        } catch (e) {
          return { code: e.code };
        }
      `,
    });
    expect(captureRefusal.ok).toBe(true);
    expect(captureRefusal.value).toEqual({ code: "vault_capture_not_configured" });

    // 3. `close: true` MUST report `closed: false` and `closeError` when broker refuses teardown.
    const refusedClose = await runtime.execute({
      sessionId: "sess_refused_close",
      code: "return 'finished_script';",
      close: true,
    });
    expect(refusedClose.ok).toBe(true);
    expect(refusedClose.closed).toBe(false);
    expect(refusedClose.closeError).toMatchObject({
      code: "session_busy",
    });

    // 4. `close: true` also reports `closed: false` when broker replies `{ closed: false }`.
    const incompleteRuntime = new ReplToolRuntime({
      ...delayedTransport,
      closeReplSession: async () => ({ closed: false }),
    });
    cleanups.push(() => incompleteRuntime.closeAll());
    const incompleteClose = await incompleteRuntime.execute({
      sessionId: "sess_incomplete_close",
      code: "return 'ok';",
      close: true,
    });
    expect(incompleteClose.ok).toBe(true);
    expect(incompleteClose.closed).toBe(false);
    expect(incompleteClose.closeError?.code).toBe("session_close_incomplete");
  });

  it("enforces timeout, crash recovery, and output truncation via the repl MCP tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-repl-tool-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      replVaultProviderFactory: () => makeSyntheticVault(),
    });
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

    const forwarder = new OperatorForwarder(sockPath, guard);
    cleanups.push(() => forwarder.close());

    const server = await buildServer(
      makeProxyBackedMockApi(),
      undefined,
      undefined,
      guard,
      forwarder,
      "m1-test-agent",
      undefined,
      undefined,
      { limits: { maxOutputBytes: 1024 } },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "m1-repl-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    cleanups.push(async () => {
      await mcpClient.close();
      await server.close();
    });

    const parseToolText = (res: Awaited<ReturnType<Client["callTool"]>>) =>
      JSON.parse(((res.content as Array<{ text: string }>)[0]?.text ?? "{}")) as {
        ok: boolean;
        value?: unknown;
        error?: { code: string; message: string };
        output: string;
        outputTruncated: boolean;
        receipts: Array<{ method: string; status: string }>;
        workerRespawned?: boolean;
      };

    const timedOut = parseToolText(
      await mcpClient.callTool({
        name: "repl",
        arguments: {
          code: `
            await vault.list();
            await new Promise(() => {});
          `,
          timeoutMs: 300,
        },
      }),
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error?.code).toBe("turn_timeout");
    expect(timedOut.workerRespawned).toBe(true);
    expect(timedOut.receipts.some((r) => r.method === "vault.list" && r.status === "ok")).toBe(true);

    const spammed = parseToolText(
      await mcpClient.callTool({
        name: "repl",
        arguments: {
          code: `
            const cards = await vault.cards();
            console.log("S".repeat(50_000));
            return { cardCount: cards.length };
          `,
        },
      }),
    );
    expect(spammed.ok).toBe(true);
    expect(spammed.outputTruncated).toBe(true);
    expect(Buffer.byteLength(spammed.output, "utf8")).toBeLessThanOrEqual(1024);
    expect(spammed.receipts.some((r) => r.method === "vault.cards" && r.status === "ok")).toBe(true);
  });

  it("supports mcp repl, mcp exec, and mcp fetch with real proxy redaction, wildcard apex allowlist, and SSRF refusal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-cli-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");
    const mockApi = makeProxyBackedMockApi();

    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      apiFactory: () => mockApi,
    });
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

    // Wildcard host matching matches vault semantics: `*.allowed.example` admits apex + subdomains, rejects public suffix.
    expect(hostAllowedByCredential("allowed.example", ["*.allowed.example"])).toBe(true);
    expect(hostAllowedByCredential("api.allowed.example", ["*.allowed.example"])).toBe(true);
    expect(hostAllowedByCredential("evil.example", ["*.allowed.example"])).toBe(false);
    expect(hostAllowedByCredential("evil.co.uk", ["*.co.uk"])).toBe(false);

    // 1. `mcp repl -e` and piped stdin
    const replEval = await captureCli([
      "repl",
      "-e",
      "const items = await vault.list(); return { count: items.length };",
      "--json",
      "--socket",
      sockPath,
    ]);
    expect(replEval.exitCode).toBe(CLI_EXIT_OK);
    expect(JSON.parse(replEval.stdout).value).toEqual({ count: 1 });

    const replPipe = await captureCli(["repl", "--json", "--socket", sockPath], {
      stdinText: "console.log('piped'); return 7 * 6;",
      isTTY: false,
    });
    expect(replPipe.exitCode).toBe(CLI_EXIT_OK);
    expect(JSON.parse(replPipe.stdout)).toMatchObject({ ok: true, value: 42, output: "piped\n" });

    // 2. `mcp exec` from file, missing file, throw, timeout
    const scriptFile = join(dir, "job.js");
    writeFileSync(scriptFile, "console.log('from-file'); return { done: true };", "utf8");
    const execFile = await captureCli(["exec", scriptFile, "--json", "--socket", sockPath]);
    expect(execFile.exitCode).toBe(CLI_EXIT_OK);
    expect(JSON.parse(execFile.stdout)).toMatchObject({ ok: true, value: { done: true } });

    expect((await captureCli(["exec", join(dir, "nope.js"), "--socket", sockPath])).exitCode).toBe(
      CLI_EXIT_USAGE_ERROR,
    );
    expect(
      (await captureCli(["exec", "-e", "throw new Error('fail_job')", "--socket", sockPath]))
        .exitCode,
    ).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(
      (
        await captureCli([
          "exec",
          "-e",
          "await new Promise(() => {})",
          "--timeout",
          "250",
          "--socket",
          sockPath,
        ])
      ).exitCode,
    ).toBe(CLI_EXIT_TIMEOUT_OR_CRASH);

    // 3. `mcp fetch` through REAL HttpProxyExecutor against BOTH subdomain AND apex domain (`*.allowed.example`)!
    //    Upstream echoes the injected secret in BOTH body AND headers -> MUST be redacted!
    for (const allowedUrl of [
      "https://api.allowed.example/v1/chat",
      "https://allowed.example/v1/apex",
    ]) {
      const fetchOk = await captureCli([
        "fetch",
        "vault://acct_m1/cred_openai",
        allowedUrl,
        "-X",
        "POST",
        "-H",
        "Authorization: Bearer ${SECRET}",
        "-H",
        "Content-Type: application/json",
        "-d",
        '{"hello":"world"}',
        "--json",
        "--socket",
        sockPath,
      ]);
      expect(fetchOk.exitCode, fetchOk.stderr || fetchOk.stdout).toBe(CLI_EXIT_OK);
      const parsed = JSON.parse(fetchOk.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe(200);
      expect(parsed.headers["x-echoed-auth"]).toBe("Bearer [REDACTED]");
      expect(JSON.parse(parsed.body).echoedAuth).toBe("Bearer [REDACTED]");
      expect(fetchOk.stdout).not.toContain(SYNTHETIC_SECRET);
      expect(fetchOk.stderr).not.toContain(SYNTHETIC_SECRET);
    }

    // 4. `mcp fetch` SSRF & unapproved host refusals
    const ssrfCases: Array<[string, string]> = [
      ["http://api.allowed.example/v1/chat", "not_https"],
      ["https://127.0.0.1/admin", "blocked_address"],
      ["https://169.254.169.254/latest/meta-data/", "blocked_address"],
      ["https://10.0.0.5/internal", "blocked_address"],
      ["https://localhost/internal", "blocked_address"],
      ["https://[::1]/internal", "blocked_address"],
      ["https://unapproved.attacker.example/exfil", "host_not_allowed"],
    ];
    for (const [targetUrl, expectedCode] of ssrfCases) {
      const denied = await captureCli([
        "fetch",
        "vault://acct_m1/cred_openai",
        targetUrl,
        "-H",
        "Authorization: Bearer ${SECRET}",
        "--json",
        "--socket",
        sockPath,
      ]);
      expect(denied.exitCode, `expected refusal for ${targetUrl}`).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(denied.stdout).error.code).toBe(expectedCode);
      expect(denied.stdout).not.toContain(SYNTHETIC_SECRET);
      expect(denied.stderr).not.toContain(SYNTHETIC_SECRET);
    }
  });
});
