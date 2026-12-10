import { execFileSync, spawn } from "node:child_process";
import { constants, publicEncrypt } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import {
  hostAllowedByCredential,
  OperatorBroker,
  paymentAccountBindingForId,
} from "../../broker/operator.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import { loadBetterSqlite3 } from "../../sqlite-native.js";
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

    // 7. If `handoff` fails after a turn produces an `outcome_unknown` receipt, `exec` MUST
    //    preserve the receipt and return CLI_EXIT_OUTCOME_UNKNOWN (5), reporting handoffError separately!
    const handoffSpy = vi
      .spyOn(broker2, "handoffSession")
      .mockRejectedValueOnce(new BrokerRefusal("broker_lost", "Handoff rejected during test"));
    try {
      const handoffFailExec = await captureCli(
        [
          "exec",
          "--session",
          sameCheckoutSession,
          "--resume-token",
          swallowedJson.resumeToken,
          "-e",
          `
            try {
              await vault.pay({
                approvalId: "appr_fresh_same_checkout",
                cardId: "card_4242",
                submitIntentId: "intent_swallowed_handoff_fail",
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
        { guardOverride: makeGuard("acct_m1") },
      );
      expect(handoffFailExec.exitCode, handoffFailExec.stderr || handoffFailExec.stdout).toBe(
        CLI_EXIT_OUTCOME_UNKNOWN,
      );
      const handoffFailJson = JSON.parse(handoffFailExec.stdout) as {
        ok: boolean;
        value: { caught: boolean; code: string };
        handoffError?: { code: string; message: string };
        receipts: Array<{ status?: string; reconciliationRequired?: boolean }>;
      };
      expect(handoffFailJson.ok).toBe(true);
      expect(handoffFailJson.value).toEqual({ caught: true, code: "outcome_unknown" });
      expect(
        handoffFailJson.receipts.some(
          (r) => r.status === "outcome_unknown" && r.reconciliationRequired === true,
        ),
      ).toBe(true);
      expect(handoffFailJson.handoffError).toMatchObject({
        code: "broker_lost",
        message: "Handoff rejected during test",
      });
    } finally {
      handoffSpy.mockRestore();
    }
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

    // 5. An overlapping turn arriving while `close: true` teardown is pending MUST NOT
    //    spawn a second worker — keep the closing entry in place until teardown settles.
    let closeCreateCalls = 0;
    let notifyCloseStarted!: () => void;
    const closeStarted = new Promise<void>((r) => {
      notifyCloseStarted = r;
    });
    let releaseClose!: (value: { closed: boolean }) => void;
    const closeGate = new Promise<{ closed: boolean }>((r) => {
      releaseClose = r;
    });
    const pendingCloseRuntime = new ReplToolRuntime({
      ...delayedTransport,
      createRpcClient: async (signal?: AbortSignal) => {
        closeCreateCalls += 1;
        return await forwarder.createRpcClient(signal);
      },
      closeReplSession: async () => {
        notifyCloseStarted();
        return await closeGate;
      },
    });
    cleanups.push(() => pendingCloseRuntime.closeAll());

    const closingTurnPromise = pendingCloseRuntime.execute({
      sessionId: "sess_closing_race",
      code: "return 'closing';",
      close: true,
    });
    await closeStarted;
    expect(closeCreateCalls).toBe(1);

    await expect(
      pendingCloseRuntime.execute({
        sessionId: "sess_closing_race",
        code: "return 'should_not_spawn_worker';",
      }),
    ).rejects.toMatchObject({ code: "session_closing" });
    expect(closeCreateCalls).toBe(1);

    releaseClose({ closed: true });
    const closingTurn = await closingTurnPromise;
    expect(closingTurn.ok).toBe(true);
    expect(closingTurn.closed).toBe(true);
    expect(closeCreateCalls).toBe(1);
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

  it("blocks concurrent racing payment approvals atomically and preserves pre-migration NULL-account WAL reconciliation without cross-account leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-wal-race-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ceremony.sqlite");
    const sockPath = join(dir, "broker.sock");

    // Part A: Two distinct pending payment approvals racing concurrently into `vault.pay`
    // on the same checkout MUST atomically serialize and allow at most ONE submit dispatch.
    let submitCount = 0;
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: dbPath,
      replVaultProviderFactory: () => ({
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => null,
        resolveCardSecret: async (cardId) =>
          cardId === "card_4242"
            ? { pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV, expMonth: "12", expYear: "2029" }
            : null,
        requestApproval: async () => ({ approved: true }),
      }),
    });
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

    const synthRace = makeSyntheticDriver("https://shop.m1.example");
    const driver: ReplDriverBackend = {
      ...synthRace.driver,
      submitPayment: async () => {
        submitCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        // Simulate abrupt post-submit interruption so WAL records `outcome_unknown`.
        throw new Error("network_drop_after_submit");
      },
    };
    const clientA = await BrokerClient.connect(sockPath, { handshakeTimeoutMs: 5_000 });
    const clientB = await BrokerClient.connect(sockPath, { handshakeTimeoutMs: 5_000 });
    cleanups.push(() => clientA.close());
    cleanups.push(() => clientB.close());

    const agentId = process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent";
    const principalA = { clientId: clientA.welcome!.clientId, agentId };
    const principalB = { clientId: clientB.welcome!.clientId, agentId };
    const raceVault = makeSyntheticVault();
    const sessA = await broker.openReplSession(principalA, {
      driver,
      vault: raceVault,
      accountId: "acct_race",
    });
    const sessB = await broker.openReplSession(principalB, {
      driver,
      vault: raceVault,
      accountId: "acct_race",
    });

    const acctRace = {
      accountId: "acct_race",
      agentSessionToken: "t_race",
      apiBaseUrl: "https://api.invalid",
    };

    const gA = (await clientA.call("rpc", {
      rpcVersion: 1,
      sessionId: sessA,
      method: "vault.grant",
      account: acctRace,
      params: {
        approvalId: "appr_race_a",
        kind: "payment",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        frameDocGen: 1,
      },
    })) as { ok: boolean };
    const gB = (await clientB.call("rpc", {
      rpcVersion: 1,
      sessionId: sessB,
      method: "vault.grant",
      account: acctRace,
      params: {
        approvalId: "appr_race_b",
        kind: "payment",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        frameDocGen: 1,
      },
    })) as { ok: boolean };
    expect(gA.ok).toBe(true);
    expect(gB.ok).toBe(true);

    const makePayParams = (approvalId: string, submitIntentId: string) => {
      const pciFrame = {
        frameId: "frame_pci_1",
        framePath: "iframe[name=pci]",
        frameOrigin: "https://pci.m1.example",
        frameUrl: "https://pci.m1.example/card",
        frameDocGen: 1,
      };
      return {
        approvalId,
        cardId: "card_4242",
        submitIntentId,
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        framePath: "iframe[name=pci]",
        frameDocGen: 1,
        fields: {
          panTarget: { kind: "frame", frame: pciFrame, selector: "#pan" },
          cvvTarget: { kind: "frame", frame: pciFrame, selector: "#cvv" },
          submitTarget: { kind: "frame", frame: pciFrame, selector: "#pay" },
        },
      };
    };

    const payResults = (await Promise.all([
      clientA.call("rpc", {
        rpcVersion: 1,
        sessionId: sessA,
        method: "vault.pay",
        account: acctRace,
        params: makePayParams("appr_race_a", "intent_race_a"),
      }),
      clientB.call("rpc", {
        rpcVersion: 1,
        sessionId: sessB,
        method: "vault.pay",
        account: acctRace,
        params: makePayParams("appr_race_b", "intent_race_b"),
      }),
    ])) as [
      { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean } },
      { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean } },
    ];
    const [payA, payB] = payResults;

    // Only ONE submit left the broker; BOTH callers receive `outcome_unknown` reconciliation.
    expect(submitCount).toBe(1);
    expect(payA.ok).toBe(false);
    expect(payB.ok).toBe(false);
    expect(payA.error?.code).toBe("outcome_unknown");
    expect(payB.error?.code).toBe("outcome_unknown");
    expect(payA.receipt.reconciliationRequired).toBe(true);
    expect(payB.receipt.reconciliationRequired).toBe(true);

    // Direct transactional check: even bypassing runExclusiveCeremony, CeremonyJournal's
    // IMMEDIATE transaction rechecks checkout-wide unresolved rows atomically!
    const txJournal = broker.authority.ceremonyJournal!;
    const txBinding = {
      principal: principalA,
      accountId: "acct_tx_direct",
      contextId: asOpaqueContextId("ctx_tx"),
      pageId: asOpaquePageId("page_tx"),
      docGen: asDocumentGeneration(1),
      topOrigin: "https://tx-shop.m1.example",
      recipientFrameOrigin: "https://pci.m1.example",
      frameId: "frame_tx",
      frameDocGen: asDocumentGeneration(1),
    };
    txJournal.recordApproval({
      approvalId: "appr_tx_1",
      kind: "payment",
      authorizedBy: "broker_authority",
      binding: txBinding,
    });
    txJournal.recordApproval({
      approvalId: "appr_tx_2",
      kind: "payment",
      authorizedBy: "broker_authority",
      binding: txBinding,
    });
    const firstConsume = txJournal.consumeApprovalAndRecordIntent({
      approvalId: "appr_tx_1",
      kind: "payment",
      submitIntentId: "intent_tx_1",
      binding: txBinding,
    });
    expect(firstConsume.ok).toBe(true);
    const secondConsume = txJournal.consumeApprovalAndRecordIntent({
      approvalId: "appr_tx_2",
      kind: "payment",
      submitIntentId: "intent_tx_2",
      binding: txBinding,
    });
    expect(secondConsume.ok).toBe(false);
    if (!secondConsume.ok) {
      expect(secondConsume.reason).toBe("outcome_unknown");
      expect(secondConsume.record?.approvalId).toBe("appr_tx_1");
    }

    // Part B: Pre-migration SQLite WAL DB (created WITHOUT `account_id` column) containing an
    // unresolved row MUST still block named-account retries on that checkout WITHOUT leaking
    // legacy approval/intent IDs, and MUST support explicit reconciliation to unblock.
    const legacyDbPath = join(dir, "pre-migration.sqlite");
    const Sqlite = loadBetterSqlite3();
    const preDb = new Sqlite(legacyDbPath);
    preDb.exec(`
      CREATE TABLE ceremony_approvals (
        approval_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        principal_client_id TEXT NOT NULL,
        principal_agent_id TEXT NOT NULL,
        context_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        doc_gen INTEGER NOT NULL,
        top_origin TEXT NOT NULL,
        recipient_frame_origin TEXT NOT NULL,
        frame_id TEXT,
        frame_doc_gen INTEGER,
        authorized_by TEXT NOT NULL DEFAULT 'broker_authority',
        status TEXT NOT NULL,
        dispatch_count INTEGER NOT NULL DEFAULT 0,
        submit_intent_id TEXT UNIQUE,
        receipt_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE ceremony_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        approval_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    const insertLegacyRow = preDb.prepare(
      `INSERT INTO ceremony_approvals (
        approval_id, kind, principal_client_id, principal_agent_id,
        context_id, page_id, doc_gen, top_origin, recipient_frame_origin,
        frame_id, frame_doc_gen, authorized_by, status, dispatch_count,
        submit_intent_id, receipt_json, created_at, updated_at
      ) VALUES (?, 'payment', 'old_client', 'old_agent', 'ctx_old', 'page_old', 1,
        'https://shop.m1.example', 'https://pci.m1.example', 'frame_old', 1,
        'broker_authority', 'dispatched', 1, ?, ?, ?, ?)`,
    );
    for (const [legacyAppr, legacyIntent] of [
      ["appr_legacy_secret_99", "intent_legacy_secret_99"],
      ["appr_legacy_secret_100", "intent_legacy_secret_100"],
    ] as const) {
      insertLegacyRow.run(
        legacyAppr,
        legacyIntent,
        JSON.stringify({
          approvalId: legacyAppr,
          submitIntentId: legacyIntent,
          kind: "payment",
          status: "dispatched",
          dispatchCount: 1,
          reconciliationRequired: false,
          topOrigin: "https://shop.m1.example",
          recipientFrameOrigin: "https://pci.m1.example",
          authorizedBy: "broker_authority",
          updatedAt: now,
        }),
        now,
        now,
      );
    }
    preDb.close();

    // Trusted API server verifying Bearer tokens for GET /v1/pay/approvals/:id
    // (maps real tokens -> server-verified account_id, never trusting client labels!).
    const tokenToAccount = new Map<string, string>([
      ["tok_owner_verified", "acct_other_owner"],
      ["tok_named_verified", "acct_named_after_migration"],
      ["tok_unrelated_verified", "acct_unrelated_caller"],
    ]);
    const apiApprovals = new Map<
      string,
      { ownerAccountId: string; checkoutOrigin: string }
    >([
      [
        "appr_legacy_secret_99",
        { ownerAccountId: "acct_named_after_migration", checkoutOrigin: "https://shop.m1.example" },
      ],
      [
        "appr_other_acct_owned",
        { ownerAccountId: "acct_other_owner", checkoutOrigin: "https://other-owner.m1.example" },
      ],
    ]);
    const reconcileApiServer = createServer((req, res) => {
      const m = req.url?.match(/^\/v1\/pay\/approvals\/([^/?]+)/);
      if (m && req.method === "GET") {
        const authHeader = req.headers.authorization ?? "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
        const verifiedAccountId = tokenToAccount.get(bearer);
        if (verifiedAccountId === undefined) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const id = decodeURIComponent(m[1]!);
        const rec = apiApprovals.get(id);
        if (rec === undefined || rec.ownerAccountId !== verifiedAccountId) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "payment_approval_not_found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            status: "approved",
            merchant: "Shop M1",
            checkout_origin: rec.checkoutOrigin,
            amount_cents: 1999,
            currency: "USD",
            nonce: "n1",
            card_ref: "card_1",
            operator_pubkey: "pub_1",
            account_binding: paymentAccountBindingForId(rec.ownerAccountId),
            jws: null,
            sealed_card: null,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => reconcileApiServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => reconcileApiServer.close(() => r())));
    const trustedReconcileApiBase = `http://127.0.0.1:${(reconcileApiServer.address() as AddressInfo).port}`;
    const OPERATOR_RECONCILE_SECRET = "op_secret_reconcile_token_m1";

    const makeAuthGuard = (
      accountId: string,
      token: string,
      apiBaseUrl = trustedReconcileApiBase,
    ): SessionGuard =>
      ({
        bind: async () => ({
          account_id: accountId,
          agent_session_token: token,
          api_base_url: apiBaseUrl,
          saved_at: new Date().toISOString(),
        }),
        inspect: async () => ({ problem: null }),
        boundAccountId: () => accountId,
      }) as unknown as SessionGuard;

    const sockLegacy = join(dir, "broker-legacy.sock");
    const migratedBroker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: legacyDbPath,
      trustedApiBaseUrl: trustedReconcileApiBase,
      operatorReconcileToken: OPERATOR_RECONCILE_SECRET,
      replVaultProviderFactory: () => makeSyntheticVault(),
    });
    const stubInjectCardTool: Tool = {
      name: "inject_card",
      description: "test legacy inject_card",
      inputSchema: z.object({ session_id: z.string(), approval_id: z.string().optional() }).passthrough(),
      handler: async () => ({ status: "card_released" }),
    } as unknown as Tool;
    Object.defineProperty(migratedBroker, "tools", { value: [stubInjectCardTool] });
    const migratedListener = await listenBroker(sockLegacy, migratedBroker);
    cleanups.push(async () => {
      await migratedListener.close();
      await migratedBroker.shutdown();
    });

    const namedClient = await BrokerClient.connect(sockLegacy, { handshakeTimeoutMs: 5_000 });
    cleanups.push(() => namedClient.close());
    const namedPrincipal = { clientId: namedClient.welcome!.clientId, agentId };
    const acctNamed = {
      accountId: "acct_named_after_migration",
      agentSessionToken: "t_named",
      apiBaseUrl: "https://api.invalid",
    };

    const namedSameShopSess = await migratedBroker.openReplSession(namedPrincipal, {
      driver: makeSyntheticDriver("https://shop.m1.example").driver,
      vault: makeSyntheticVault(),
      accountId: "acct_named_after_migration",
    });
    const namedOtherShopSess = await migratedBroker.openReplSession(namedPrincipal, {
      driver: makeSyntheticDriver("https://other.m1.example").driver,
      vault: makeSyntheticVault(),
      accountId: "acct_named_after_migration",
    });

    await namedClient.call("rpc", {
      rpcVersion: 1,
      sessionId: namedSameShopSess,
      method: "vault.grant",
      account: acctNamed,
      params: {
        approvalId: "appr_named_fresh",
        kind: "payment",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        frameDocGen: 1,
      },
    });

    // Also seed an unresolved payment belonging to a DIFFERENT named account (on its own checkout
    // so it commits cleanly as `dispatched` without being blocked by the pre-migration rows).
    const otherAcctBinding = {
      principal: { clientId: "other_client", agentId: "other_agent" },
      accountId: "acct_other_owner",
      contextId: asOpaqueContextId("ctx_other"),
      pageId: asOpaquePageId("page_other"),
      docGen: asDocumentGeneration(1),
      topOrigin: "https://other-owner.m1.example",
      recipientFrameOrigin: "https://pci.m1.example",
      frameId: "frame_other",
      frameDocGen: asDocumentGeneration(1),
    };
    migratedBroker.authority.ceremonyJournal!.recordApproval({
      approvalId: "appr_other_acct_owned",
      kind: "payment",
      authorizedBy: "broker_authority",
      binding: otherAcctBinding,
    });
    const otherConsumed = migratedBroker.authority.ceremonyJournal!.consumeApprovalAndRecordIntent({
      approvalId: "appr_other_acct_owned",
      kind: "payment",
      submitIntentId: "intent_other_acct_owned",
      binding: otherAcctBinding,
    });
    expect(otherConsumed.ok).toBe(true);

    // Named account `vault.pay` on migrated checkout MUST block WITHOUT leaking legacy IDs.
    const blockedRpc = (await namedClient.call("rpc", {
      rpcVersion: 1,
      sessionId: namedSameShopSess,
      method: "vault.pay",
      account: acctNamed,
      params: makePayParams("appr_named_fresh", "intent_named_fresh"),
    })) as {
      ok: boolean;
      error?: { code: string; message: string };
      receipt: { status: string; reconciliationRequired?: boolean };
    };
    expect(blockedRpc.ok).toBe(false);
    expect(blockedRpc.error?.code).toBe("outcome_unknown");
    expect(blockedRpc.receipt.reconciliationRequired).toBe(true);
    expect(JSON.stringify(blockedRpc)).not.toContain("appr_legacy_secret_99");
    expect(JSON.stringify(blockedRpc)).not.toContain("intent_legacy_secret_99");
    expect(JSON.stringify(blockedRpc)).not.toContain("appr_legacy_secret_100");
    expect(JSON.stringify(blockedRpc)).not.toContain("appr_other_acct_owned");

    // Legacy `inject_card` on migrated checkout ALSO blocks WITHOUT leaking legacy IDs.
    const blockedLegacy = (await namedClient.call("command", {
      sessionId: namedSameShopSess,
      name: "inject_card",
      args: { session_id: namedSameShopSess },
      account: acctNamed,
    })) as { result: { status: string; reconciliationRequired?: boolean } };
    expect(blockedLegacy.result.status).toBe("outcome_unknown");
    expect(blockedLegacy.result.reconciliationRequired).toBe(true);
    expect(JSON.stringify(blockedLegacy)).not.toContain("appr_legacy_secret_99");
    expect(JSON.stringify(blockedLegacy)).not.toContain("intent_legacy_secret_99");
    expect(JSON.stringify(blockedLegacy)).not.toContain("appr_legacy_secret_100");

    // Unrelated merchant checkout is NOT blocked by the pre-migration rows.
    const allowedOther = (await namedClient.call("command", {
      sessionId: namedOtherShopSess,
      name: "inject_card",
      args: { session_id: namedOtherShopSess },
      account: acctNamed,
    })) as { result: { ok?: boolean } };
    expect(allowedOther.result.ok).toBe(true);

    // Also seed a non-payment (`kind: "login"`) record so we verify reconcile rejects non-payment rows!
    const loginNonPaymentBinding = {
      principal: { clientId: "login_client", agentId: "old_agent" },
      accountId: "acct_named_after_migration",
      contextId: asOpaqueContextId("ctx_login"),
      pageId: asOpaquePageId("page_login"),
      docGen: asDocumentGeneration(1),
      topOrigin: "https://shop.m1.example",
      recipientFrameOrigin: "https://shop.m1.example",
    };
    migratedBroker.authority.ceremonyJournal!.recordApproval({
      approvalId: "appr_login_non_payment",
      kind: "login",
      authorizedBy: "broker_authority",
      binding: loginNonPaymentBinding,
    });
    migratedBroker.authority.ceremonyJournal!.consumeApprovalAndRecordIntent({
      approvalId: "appr_login_non_payment",
      kind: "login",
      submitIntentId: "intent_login_non_payment",
      binding: loginNonPaymentBinding,
    });

    // Non-payment ceremony record MUST be rejected even with operator token or valid session!
    const nonPaymentReconcile = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_login_non_payment",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "aborted",
        "--operator-token",
        OPERATOR_RECONCILE_SECRET,
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_named_after_migration", "tok_named_verified") },
    );
    expect(nonPaymentReconcile.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(nonPaymentReconcile.stdout).error.code).toBe("invalid_arguments");

    // Spoofed accountId label (`acct_other_owner`) with an unrelated/forged token MUST be refused!
    const spoofedLabelScoped = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_other_acct_owned",
        "--origin",
        "https://other-owner.m1.example",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_other_owner", "tok_unrelated_verified") },
    );
    expect(spoofedLabelScoped.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(spoofedLabelScoped.stdout).error.code).toBe("unauthorized_principal");

    // Spoofed untrusted apiBaseUrl MUST be refused!
    const spoofedApiBase = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_other_acct_owned",
        "--origin",
        "https://other-owner.m1.example",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_other_owner", "tok_owner_verified", "http://127.0.0.1:9") },
    );
    expect(spoofedApiBase.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(spoofedApiBase.stdout).error.code).toBe("unauthorized_principal");

    // Unrelated caller (valid token for a different account, OR matching `old_agent` label without
    // verified API ownership or operator token) CANNOT clear a pre-migration retry block!
    const unrelatedMigrated = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_99",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_unrelated_caller", "tok_unrelated_verified") },
    );
    expect(unrelatedMigrated.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(unrelatedMigrated.stdout).error.code).toBe("unauthorized_principal");

    const spoofedAgentMigrated = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_99",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      {
        guardOverride: {
          bind: async () => null,
          inspect: async () => ({ problem: null }),
          boundAccountId: () => null,
        } as unknown as SessionGuard,
        env: { ...process.env, TRUSTY_SQUIRE_AGENT_IDENTITY: "old_agent" },
      },
    );
    expect(spoofedAgentMigrated.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(spoofedAgentMigrated.stdout).error.code).toBe("unauthorized_principal");

    const badOpTokenMigrated = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_100",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "aborted",
        "--operator-token",
        "wrong-operator-token",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_unrelated_caller", "tok_unrelated_verified") },
    );
    expect(badOpTokenMigrated.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(badOpTokenMigrated.stdout).error.code).toBe("unauthorized_principal");

    // Retry block MUST still stand after all unauthorized reconcile attempts!
    const stillBlockedAfterUnauthorized = (await namedClient.call("command", {
      sessionId: namedSameShopSess,
      name: "inject_card",
      args: { session_id: namedSameShopSess },
      account: acctNamed,
    })) as { result: { status: string; reconciliationRequired?: boolean } };
    expect(stillBlockedAfterUnauthorized.result.status).toBe("outcome_unknown");
    expect(stillBlockedAfterUnauthorized.result.reconciliationRequired).toBe(true);

    // Reconciling a pre-migration row without matching --origin MUST be refused!
    const missingOriginReconcile = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_99",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_named_after_migration", "tok_named_verified") },
    );
    expect(missingOriginReconcile.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(missingOriginReconcile.stdout).error.code).toBe("invalid_arguments");

    const wrongOriginReconcile = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_99",
        "--origin",
        "https://wrong.m1.example",
        "--status",
        "aborted",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_named_after_migration", "tok_named_verified") },
    );
    expect(wrongOriginReconcile.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(JSON.parse(wrongOriginReconcile.stdout).error.code).toBe("binding_mismatch");

    // Operational individual reconciliation of the FIRST legacy payment via API-verified account
    // ownership: settles ONLY `appr_legacy_secret_99` while preserving `appr_legacy_secret_100`!
    const reconcileFirst = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_legacy_secret_99",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "aborted",
        "--note",
        "verified_no_charge_1",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_named_after_migration", "tok_named_verified") },
    );
    expect(reconcileFirst.exitCode, reconcileFirst.stderr || reconcileFirst.stdout).toBe(CLI_EXIT_OK);
    expect(JSON.parse(reconcileFirst.stdout)).toMatchObject({
      ok: true,
      reconciled: true,
      approvalId: "appr_legacy_secret_99",
      status: "aborted",
      topOrigin: "https://shop.m1.example",
      remainingUnresolvedForOrigin: 1,
    });
    expect(migratedBroker.authority.ceremonyJournal!.getApproval("appr_legacy_secret_99")?.status).toBe(
      "aborted",
    );
    expect(
      migratedBroker.authority.ceremonyJournal!.getApproval("appr_legacy_secret_100")?.status,
    ).toBe("outcome_unknown");

    // Because `appr_legacy_secret_100` is STILL unresolved, checkout MUST remain blocked without leaking its ID!
    const stillBlocked = (await namedClient.call("command", {
      sessionId: namedSameShopSess,
      name: "inject_card",
      args: { session_id: namedSameShopSess },
      account: acctNamed,
    })) as { result: { status: string; reconciliationRequired?: boolean } };
    expect(stillBlocked.result.status).toBe("outcome_unknown");
    expect(stillBlocked.result.reconciliationRequired).toBe(true);
    expect(JSON.stringify(stillBlocked)).not.toContain("appr_legacy_secret_100");

    // Individually reconcile the SECOND legacy payment via explicit operator authorization!
    const reconcileSecond = await captureCli(
      [
        "reconcile",
        "--intent",
        "intent_legacy_secret_100",
        "--origin",
        "https://shop.m1.example",
        "--status",
        "succeeded",
        "--note",
        "verified_charged_2",
        "--operator-token",
        OPERATOR_RECONCILE_SECRET,
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_named_after_migration", "tok_named_verified") },
    );
    expect(reconcileSecond.exitCode, reconcileSecond.stderr || reconcileSecond.stdout).toBe(
      CLI_EXIT_OK,
    );
    expect(JSON.parse(reconcileSecond.stdout)).toMatchObject({
      ok: true,
      reconciled: true,
      approvalId: "appr_legacy_secret_100",
      submitIntentId: "intent_legacy_secret_100",
      status: "succeeded",
      topOrigin: "https://shop.m1.example",
      remainingUnresolvedForOrigin: 0,
    });

    const unblockedAfterReconcile = (await namedClient.call("command", {
      sessionId: namedSameShopSess,
      name: "inject_card",
      args: { session_id: namedSameShopSess },
      account: acctNamed,
    })) as { result: { ok?: boolean } };
    expect(unblockedAfterReconcile.result.ok).toBe(true);
    // Other named account's unresolved row stays untouched until its verified owner reconciles it!
    expect(
      migratedBroker.authority.ceremonyJournal!.getApproval("appr_other_acct_owned")?.status,
    ).toBe("dispatched");

    // Verified owner of `appr_other_acct_owned` CAN reconcile their own scoped payment via trusted API!
    const verifiedOwnerReconcile = await captureCli(
      [
        "reconcile",
        "--approval",
        "appr_other_acct_owned",
        "--origin",
        "https://other-owner.m1.example",
        "--status",
        "failed",
        "--note",
        "verified_declined",
        "--json",
        "--socket",
        sockLegacy,
      ],
      { guardOverride: makeAuthGuard("acct_other_owner", "tok_owner_verified") },
    );
    expect(
      verifiedOwnerReconcile.exitCode,
      verifiedOwnerReconcile.stderr || verifiedOwnerReconcile.stdout,
    ).toBe(CLI_EXIT_OK);
    expect(
      migratedBroker.authority.ceremonyJournal!.getApproval("appr_other_acct_owned")?.status,
    ).toBe("failed");
  });

  it("resolves both login and username credential shapes through the default broker against the real /v1/vault/browser-fill route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-browser-fill-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    // Start the REAL apps/api Fastify server (with real /v1/vault/credentials + /v1/vault/browser-fill
    // routes, CredentialVault, and LocalKmsProvider) when apps/api deps are installed; fall back to
    // an identical strict missing_fields HTTP server only in filtered MCP-only release jobs.
    const apiDir = resolve(MCP_PKG_ROOT, "../api");
    const apiTsxBin = join(apiDir, "node_modules", ".bin", "tsx");
    const hasRealApi = existsSync(join(apiDir, "node_modules", "fastify")) && existsSync(apiTsxBin);

    let apiBaseUrl = "";
    let accountId = "acct_bf_test";
    let agentToken = "tok_bf_test";
    let loginRef = "";
    let usernameRef = "";

    if (hasRealApi) {
      const bootScriptPath = join(dir, "boot-real-api.mts");
      const bootScript = `
        import { pathToFileURL } from "node:url";
        import { join } from "node:path";
        const apiSrc = ${JSON.stringify(join(apiDir, "src"))};
        const { buildServer } = await import(pathToFileURL(join(apiSrc, "server.ts")).href);
        const { buildInMemoryDeps } = await import(pathToFileURL(join(apiSrc, "services/deps.ts")).href);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(pathToFileURL(join(apiSrc, "auth/session.ts")).href);
        const { issueAgentSession } = await import(pathToFileURL(join(apiSrc, "auth/agent.ts")).href);

        const SESSION_SECRET = "bf-real-route-test-secret-32-bytes!!";
        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        const server = await buildServer({ deps });
        const account = await deps.accountStore.createAccount("bf@example.test", "BF");
        const { record: sRec, jwt } = issueSession({ account_id: account.id, ip: null, user_agent: null, now: new Date() });
        await deps.sessionStore.insert(sRec);
        const cookie = SESSION_COOKIE_NAME + "=" + signSessionJwt(jwt, SESSION_SECRET);
        const { raw_token, record: aRec } = issueAgentSession({
          account_id: account.id,
          agent_identity: "default",
          agent_version: "test",
          now: new Date(),
        });
        await deps.agentSessionStore.insert(aRec);

        const store = async (service: string, fields: Record<string, string>) => {
          const res = await server.inject({
            method: "POST",
            url: "/v1/vault/credentials/manual",
            headers: { cookie, "content-type": "application/json" },
            payload: {
              service,
              fields,
              type: "username_password",
              auth_strategy: "username_password",
              login_hosts: ["app.example.com"],
            },
          });
          if (res.statusCode !== 201) throw new Error("store_failed: " + res.statusCode + " " + res.body);
          return JSON.parse(res.body).reference as string;
        };

        const loginRef = await store("LoginShapeSvc", { login: "ada@login.test", password: "pw-login-shape-1" });
        const usernameRef = await store("UsernameShapeSvc", { username: "bob_user", password: "pw-username-shape-2" });
        const address = await server.listen({ host: "127.0.0.1", port: 0 });
        process.stdout.write(JSON.stringify({ apiBaseUrl: address, accountId: account.id, agentToken: raw_token, loginRef, usernameRef }) + "\\n");
        process.on("SIGTERM", async () => { await server.close(); process.exit(0); });
      `;
      writeFileSync(bootScriptPath, bootScript, "utf8");
      const child = spawn(apiTsxBin, [bootScriptPath], {
        cwd: apiDir,
        env: { ...process.env, LOCAL_KMS_KEY: "0123456789abcdef".repeat(4) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      cleanups.push(async () => {
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGTERM");
          await new Promise((r) => child.once("exit", r));
        }
      });
      const ready = await new Promise<{
        apiBaseUrl: string;
        accountId: string;
        agentToken: string;
        loginRef: string;
        usernameRef: string;
      }>((resolveReady, rejectReady) => {
        let out = "";
        let err = "";
        const timer = setTimeout(
          () => rejectReady(new Error(`Real API server startup timed out: ${err}`)),
          20_000,
        );
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          const nl = out.indexOf("\n");
          if (nl !== -1) {
            clearTimeout(timer);
            try {
              resolveReady(JSON.parse(out.slice(0, nl)));
            } catch (parseErr) {
              rejectReady(parseErr);
            }
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`Real API server exited early (code=${code}): ${err}`));
        });
      });
      apiBaseUrl = ready.apiBaseUrl;
      accountId = ready.accountId;
      agentToken = ready.agentToken;
      loginRef = ready.loginRef;
      usernameRef = ready.usernameRef;
    } else {
      const creds = new Map<string, { id: string; service: string; fields: Record<string, string> }>([
        ["vault://acct_bf_test/c1", { id: "c1", service: "LoginShapeSvc", fields: { login: "ada@login.test", password: "pw-login-shape-1" } }],
        ["vault://acct_bf_test/c2", { id: "c2", service: "UsernameShapeSvc", fields: { username: "bob_user", password: "pw-username-shape-2" } }],
      ]);
      const srv = createServer((req, res) => {
        if (req.url === "/v1/vault/credentials" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              credentials: [...creds.entries()].map(([reference, c]) => ({
                id: c.id,
                reference,
                service: c.service,
                label: c.service,
                type: "username_password",
                field_names: Object.keys(c.fields),
                allowed_hosts: [],
                login_hosts: ["app.example.com"],
                auth_strategy: "username_password",
                signin_url: null,
                created_at: new Date().toISOString(),
              })),
            }),
          );
          return;
        }
        if (req.url === "/v1/vault/browser-fill" && req.method === "POST") {
          let raw = "";
          req.on("data", (c: Buffer) => {
            raw += c.toString("utf8");
          });
          req.on("end", () => {
            const body = JSON.parse(raw) as {
              reference: string;
              fields: string[];
              encrypted_response_public_key: string;
            };
            const c = creds.get(body.reference);
            if (!c) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "credential_not_found" }));
              return;
            }
            const missing = body.fields.filter((f) => c.fields[f] === undefined);
            if (missing.length > 0) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "missing_fields", fields: missing }));
              return;
            }
            const encrypted_fields: Record<string, string> = {};
            for (const f of body.fields) {
              encrypted_fields[f] = publicEncrypt(
                {
                  key: body.encrypted_response_public_key,
                  padding: constants.RSA_PKCS1_OAEP_PADDING,
                  oaepHash: "sha256",
                },
                Buffer.from(c.fields[f]!, "utf8"),
              ).toString("base64");
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ reference: body.reference, encrypted_fields }));
          });
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
      apiBaseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      loginRef = "vault://acct_bf_test/c1";
      usernameRef = "vault://acct_bf_test/c2";
    }

    // Default shipped OperatorBroker (NO replVaultProviderFactory override!).
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.invalid" });
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

    const typedValues: Array<{ selector: string; text: string; sealed: boolean }> = [];
    const baseDriver = makeSyntheticDriver("https://app.example.com").driver;
    const recordingDriver: ReplDriverBackend = {
      ...baseDriver,
      type: async (target, text, sealed) => {
        typedValues.push({
          selector: target.kind === "selector" ? target.selector : target.kind,
          text,
          sealed: sealed === true,
        });
      },
    };

    const client = await BrokerClient.connect(sockPath, { handshakeTimeoutMs: 5_000 });
    cleanups.push(() => client.close());
    const principal = {
      clientId: client.welcome!.clientId,
      agentId: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent",
    };
    const sessionId = await broker.openReplSession(principal, {
      driver: recordingDriver,
      accountId,
    });
    const account = { accountId, agentSessionToken: agentToken, apiBaseUrl };

    // 1. Login with `{ login, password }` credential shape through real /v1/vault/browser-fill.
    const loginShapeRes = (await client.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.login",
      account,
      params: {
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        credentialId: loginRef,
        topOrigin: "https://app.example.com",
        fields: {
          usernameTarget: { kind: "selector", selector: "#user" },
          passwordTarget: { kind: "selector", selector: "#pass" },
        },
      },
    })) as { ok: boolean; error?: { code: string; message: string } };
    expect(loginShapeRes.ok, JSON.stringify(loginShapeRes.error)).toBe(true);
    expect(JSON.stringify(loginShapeRes)).not.toContain("pw-login-shape-1");

    // 2. Login with `{ username, password }` credential shape through real /v1/vault/browser-fill.
    const usernameShapeRes = (await client.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.login",
      account,
      params: {
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        credentialId: usernameRef,
        topOrigin: "https://app.example.com",
        fields: {
          usernameTarget: { kind: "selector", selector: "#user" },
          passwordTarget: { kind: "selector", selector: "#pass" },
        },
      },
    })) as { ok: boolean; error?: { code: string; message: string } };
    expect(usernameShapeRes.ok, JSON.stringify(usernameShapeRes.error)).toBe(true);
    expect(JSON.stringify(usernameShapeRes)).not.toContain("pw-username-shape-2");

    expect(typedValues).toEqual([
      { selector: "#user", text: "ada@login.test", sealed: false },
      { selector: "#pass", text: "pw-login-shape-1", sealed: true },
      { selector: "#user", text: "bob_user", sealed: false },
      { selector: "#pass", text: "pw-username-shape-2", sealed: true },
    ]);
  }, 30_000);
});
