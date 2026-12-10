import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiCallError, type ApiClient } from "../../../api-client.js";
import { buildServer } from "../../../server.js";
import type { SessionGuard } from "../../../session-guard.js";
import { z, type Tool } from "../../../tools/index.js";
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
import { OperatorBroker } from "../../broker/operator.js";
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

const SYNTHETIC_SECRET = "sk-live-super-secret-value-998877";
const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";

const guard: SessionGuard = {
  bind: async () => ({
    account_id: "acct_m1",
    agent_session_token: "tok_m1",
    api_base_url: "https://api.trustysquire.invalid",
    saved_at: new Date().toISOString(),
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "acct_m1",
} as unknown as SessionGuard;

function makeMockApi(): ApiClient {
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
          allowed_hosts: ["api.allowed.example"],
          login_hosts: [],
          signin_url: null,
          created_at: new Date().toISOString(),
        },
      ],
    }),
    listPaymentCards: vi.fn().mockResolvedValue([]),
    useCredential: vi.fn().mockImplementation(async (input: { http: { method: string; url: string; headers?: Record<string, string>; body?: string } }) => {
      const host = new URL(input.http.url).hostname;
      if (host !== "api.allowed.example") {
        throw new ApiCallError(403, "host_not_allowed", `Host ${host} is not allowed`);
      }
      return {
        response: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            proxied: true,
            method: input.http.method,
            url: input.http.url,
            hadAuthPlaceholder: input.http.headers?.Authorization === "Bearer ${SECRET}",
            body: input.http.body ?? null,
          }),
          truncated: false,
        },
      };
    }),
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
  opts: { stdinText?: string; isTTY?: boolean; env?: NodeJS.ProcessEnv; hostOptions?: Parameters<typeof runReplCli>[1] extends infer T ? T extends { hostOptions?: infer H } ? H : never : never } = {},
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
    guard,
    ...(opts.hostOptions !== undefined ? { hostOptions: opts.hostOptions } : {}),
  });
  return { exitCode, stdout: out, stderr: err };
}

describe("Milestone 1: capability negotiation, repl MCP tool, CLI, and WAL downgrade safety", () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];
  const hosts: ReplWorkerHost[] = [];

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

    // Mock legacy 1.2.xx broker: no `connected()` hook -> ConnectResult has NO `capabilities`.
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

    // Legacy operate_* still works seamlessly over the same forwarder.
    const started = await forwarder.invoke("operate_start", { service_url: "https://legacy.test" });
    expect(started).toEqual({ session_id: "sess_legacy_1" });
    expect(await forwarder.invoke("operate_observe", { session_id: "sess_legacy_1" })).toEqual({
      legacy: true,
    });

    // MCP `repl` tool fails cleanly with broker_upgrade_required before spawning any worker.
    const server = await buildServer(makeMockApi(), undefined, undefined, guard, forwarder);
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

    // CLI `exec` and `fetch` fail cleanly with exit code 4 and broker_upgrade_required.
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

  it("blocks duplicate payment across broker restart and downgraded legacy command retry with outcome_unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-wal-downgrade-"));
    tempDirs.push(dir);
    const sock1 = join(dir, "broker1.sock");
    const sock2 = join(dir, "broker2.sock");
    const walPath = join(dir, "ceremony.wal.sqlite");

    let releaseSubmit!: () => void;
    const submitHold = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const synth = makeSyntheticDriver();
    synth.setSubmitBlocker(submitHold);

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
      driver: synth.driver,
      vault: makeSyntheticVault(),
    });
    const host1 = createWireReplWorkerHost(client1, sessionId1);
    hosts.push(host1);

    // 1. Grant payment approval and start vault.pay; kill worker mid-submit so WAL records outcome_unknown.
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

    // Wait until submitPayment has been dispatched once, then abruptly kill the worker!
    const deadline = Date.now() + 5_000;
    while (synth.submits < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(synth.submits).toBe(1);
    host1.killWorker("SIGKILL");

    const interruptedTurn = await payPromise;
    expect(interruptedTurn.ok).toBe(false);
    expect(interruptedTurn.error?.code).toBe("outcome_unknown");
    expect(
      interruptedTurn.receipts.some(
        (r) => r.status === "outcome_unknown" && r.reconciliationRequired === true,
      ),
    ).toBe(true);

    // Tear down broker1 (simulating restart) and release the old blocked promise.
    await host1.close();
    await client1.close();
    releaseSubmit();
    await listener1.close();
    await broker1.shutdown();

    // 2. Restart broker2 on the SAME WAL file and verify BOTH rpc retry and legacy `command` (inject_card) are blocked!
    let legacyInjectCardCalls = 0;
    const broker2 = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => makeSyntheticVault(),
    });
    const fakeInjectCardTool: Tool = {
      name: "inject_card",
      description: "stub inject_card",
      inputSchema: z.object({ session_id: z.string(), approval_id: z.string().optional() }).passthrough(),
      handler: async () => {
        legacyInjectCardCalls += 1;
        return { status: "card_injected" };
      },
    } as unknown as Tool;
    const fakeStartTool: Tool = {
      name: "operate_start",
      description: "stub start",
      inputSchema: z.object({ service_url: z.string() }).passthrough(),
      handler: async () => ({ session_id: "unused" }),
    } as unknown as Tool;
    Object.defineProperty(broker2, "tools", { value: [fakeStartTool, fakeInjectCardTool] });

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
    const sessionId2 = await broker2.openReplSession(principal2, {
      driver: synth.driver,
      vault: makeSyntheticVault(),
    });

    // 2a. Retry via versioned `rpc` (`vault.pay`) -> outcome_unknown, zero duplicate submit!
    const rpcRetry = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sessionId2,
      method: "vault.pay",
      params: {
        approvalId: "appr_m1_downgrade_1",
        cardId: "card_4242",
        submitIntentId: "intent_m1_downgrade_1",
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
    })) as { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean; dispatchCount?: number } };
    expect(rpcRetry.ok).toBe(false);
    expect(rpcRetry.error?.code).toBe("outcome_unknown");
    expect(rpcRetry.receipt.status).toBe("outcome_unknown");
    expect(rpcRetry.receipt.reconciliationRequired).toBe(true);
    expect(rpcRetry.receipt.dispatchCount).toBe(1);
    expect(synth.submits).toBe(1);

    // 2b. Downgraded legacy 1.2.xx client retries via wire `command` ("inject_card") —
    // BOTH with approval_id AND without approval_id — MUST be blocked with outcome_unknown!
    const legacyWithApproval = (await client2.call("command", {
      sessionId: sessionId2,
      name: "inject_card",
      args: { session_id: sessionId2, approval_id: "appr_m1_downgrade_1" },
    })) as { result: { status: string; code: string; reconciliationRequired: boolean; dispatchCount: number } };
    expect(legacyWithApproval.result).toMatchObject({
      status: "outcome_unknown",
      code: "outcome_unknown",
      reconciliationRequired: true,
      dispatchCount: 1,
    });

    const legacyWithoutApproval = (await client2.call("command", {
      sessionId: sessionId2,
      name: "inject_card",
      args: { session_id: sessionId2 },
    })) as { result: { status: string; code: string; reconciliationRequired: boolean; dispatchCount: number } };
    expect(legacyWithoutApproval.result).toMatchObject({
      status: "outcome_unknown",
      code: "outcome_unknown",
      reconciliationRequired: true,
      dispatchCount: 1,
    });

    expect(legacyInjectCardCalls).toBe(0);
    expect(synth.submits).toBe(1);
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
      makeMockApi(),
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

    // 1. Timeout after partial RPC call -> kills worker cleanly and preserves partial receipts.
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

    // 2. Next turn respawns worker cleanly and enforces bounded output cap on stdout spam.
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

    // 3. Thrown error inside script returns ok: false + error details + receipts.
    const crashed = parseToolText(
      await mcpClient.callTool({
        name: "repl",
        arguments: {
          code: `
            await vault.list();
            throw new Error("boom_inside_repl");
          `,
        },
      }),
    );
    expect(crashed.ok).toBe(false);
    expect(crashed.error?.message).toContain("boom_inside_repl");
    expect(crashed.receipts).toHaveLength(1);
  });

  it("supports mcp repl, mcp exec, and mcp fetch with SSRF/host enforcement and zero secret leak", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-cli-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");
    const mockApi = makeMockApi();

    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      apiFactory: () => mockApi,
    });
    // Register a secret marker on CeremonyGate to ensure even error/echo paths scrub it.
    broker.authority.ceremonyGate.registerSecretMarker(SYNTHETIC_SECRET);
    const listener = await listenBroker(sockPath, broker);
    cleanups.push(async () => {
      await listener.close();
      await broker.shutdown();
    });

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
    const replJson = JSON.parse(replEval.stdout);
    expect(replJson.ok).toBe(true);
    expect(replJson.value).toEqual({ count: 1 });
    expect(replJson.receipts[0]?.method).toBe("vault.list");

    const replPipe = await captureCli(["repl", "--json", "--socket", sockPath], {
      stdinText: "console.log('piped'); return 7 * 6;",
      isTTY: false,
    });
    expect(replPipe.exitCode).toBe(CLI_EXIT_OK);
    expect(JSON.parse(replPipe.stdout)).toMatchObject({ ok: true, value: 42, output: "piped\n" });

    // 2. `mcp exec` from file, inline, missing file, runtime throw, and timeout
    const scriptFile = join(dir, "job.js");
    writeFileSync(scriptFile, "console.log('from-file'); return { done: true };", "utf8");

    const execFile = await captureCli(["exec", scriptFile, "--json", "--socket", sockPath]);
    expect(execFile.exitCode).toBe(CLI_EXIT_OK);
    expect(JSON.parse(execFile.stdout)).toMatchObject({
      ok: true,
      value: { done: true },
      output: "from-file\n",
    });

    const execMissing = await captureCli(["exec", join(dir, "nope.js"), "--socket", sockPath]);
    expect(execMissing.exitCode).toBe(CLI_EXIT_USAGE_ERROR);

    const execThrow = await captureCli([
      "exec",
      "-e",
      "throw new Error('fail_job')",
      "--socket",
      sockPath,
    ]);
    expect(execThrow.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
    expect(execThrow.stderr).toContain("fail_job");

    const execTimeout = await captureCli([
      "exec",
      "-e",
      "await new Promise(() => {})",
      "--timeout",
      "250",
      "--socket",
      sockPath,
    ]);
    expect(execTimeout.exitCode).toBe(CLI_EXIT_TIMEOUT_OR_CRASH);

    // 3. `mcp fetch` — allowed host succeeds with headers & body, zero secret printed
    const fetchOk = await captureCli([
      "fetch",
      "vault://acct_m1/cred_openai",
      "https://api.allowed.example/v1/chat",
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
    expect(fetchOk.exitCode).toBe(CLI_EXIT_OK);
    const fetchOkJson = JSON.parse(fetchOk.stdout);
    expect(fetchOkJson.ok).toBe(true);
    expect(fetchOkJson.status).toBe(200);
    expect(JSON.parse(fetchOkJson.body)).toMatchObject({
      proxied: true,
      method: "POST",
      hadAuthPlaceholder: true,
      body: '{"hello":"world"}',
    });
    expect(fetchOkJson.receipt.method).toBe("vault.fetch");
    expect(fetchOk.stdout).not.toContain(SYNTHETIC_SECRET);
    expect(fetchOk.stderr).not.toContain(SYNTHETIC_SECRET);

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
      const parsed = JSON.parse(denied.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe(expectedCode);
      expect(denied.stdout).not.toContain(SYNTHETIC_SECRET);
      expect(denied.stderr).not.toContain(SYNTHETIC_SECRET);
    }

    // Verify outcome_unknown exit code constant is distinct (5).
    expect(CLI_EXIT_OUTCOME_UNKNOWN).toBe(5);
  });
});
