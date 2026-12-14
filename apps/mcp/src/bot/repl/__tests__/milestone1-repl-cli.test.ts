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
} from "../../broker/operator.js";
import { LocalVaultFetchPolicy } from "../../vault/index.js";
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
  const credentialFields: Record<string, string> = {
    api_key: "sk-revealed-single-field",
    other_field: "do-not-leak-sibling-field",
  };
  const revealApprovals = new Map<
    string,
    { field?: string; consumed: boolean }
  >();
  let revealSeq = 0;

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
          field_names: ["api_key", "other_field"],
          // Wildcard entry must admit BOTH apex `allowed.example` and subdomains `api.allowed.example`.
          allowed_hosts: ["*.allowed.example"],
          login_hosts: [],
          signin_url: null,
          created_at: new Date().toISOString(),
        },
      ],
    }),
    listPaymentCards: vi.fn().mockResolvedValue([]),
    createCredentialFetchApproval: vi.fn().mockImplementation(
      async (input: { reference?: string; service?: string; field?: string; reason?: string }) => {
        if (input.field !== undefined && !(input.field in credentialFields)) {
          throw new ApiCallError(
            404,
            "credential_field_not_found",
            `Field "${input.field}" does not exist on credential`,
          );
        }
        revealSeq += 1;
        const approvalId = `appr_reveal_m1_${revealSeq}`;
        revealApprovals.set(approvalId, {
          ...(input.field !== undefined ? { field: input.field } : {}),
          consumed: false,
        });
        return {
          approval_id: approvalId,
          approval_url: `https://app.trustysquire.invalid/approve/${approvalId}`,
          status: "pending",
        };
      },
    ),
    getCredentialFetchApproval: vi.fn().mockImplementation(async (approvalId: string) => {
      const rec = revealApprovals.get(approvalId);
      if (rec === undefined) {
        throw new ApiCallError(404, "approval_not_found", `Approval ${approvalId} not found`);
      }
      if (rec.consumed) {
        // Real one-use delivery: subsequent reads return status "consumed" with NO fields.
        return {
          approval_id: approvalId,
          approval_url: `https://app.trustysquire.invalid/approve/${approvalId}`,
          status: "consumed",
        };
      }
      rec.consumed = true;
      const fields =
        rec.field !== undefined
          ? { [rec.field]: credentialFields[rec.field]! }
          : { ...credentialFields };
      return {
        approval_id: approvalId,
        approval_url: `https://app.trustysquire.invalid/approve/${approvalId}`,
        status: "consumed",
        fields,
      };
    }),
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
    resolveLoginSecret: async (credentialId) =>
      credentialId === "cred_shop"
        ? { username: "buyer@shop.example", password: "shop-password-1" }
        : null,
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

  it("refuses repl/exec/fetch with broker_upgrade_required against a legacy 1.2.xx broker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-legacy-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    const legacyListener = await listenBroker(sockPath, {
      call: async (_principal, method) => {
        if (method === "open") {
          return { sessionId: "sess_legacy_1", observation: { session_id: "sess_legacy_1" } };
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

  it("scopes WAL duplicate-submit protection to the same payment submit across restart while allowing different orders and logins on the same site", async () => {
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

    const broker2 = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => makeSyntheticVault(),
    });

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

    // 2a. Retrying the SAME unresolved payment (`appr_m1_downgrade_1` / `intent_m1_downgrade_1`)
    //     after broker restart MUST return `outcome_unknown` (`reconciliationRequired: true`)
    //     with zero duplicate submit!
    const samePayRetry = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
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
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean; dispatchCount?: number; approvalId?: string } };
    expect(samePayRetry.ok).toBe(false);
    expect(samePayRetry.error?.code).toBe("outcome_unknown");
    expect(samePayRetry.receipt.status).toBe("outcome_unknown");
    expect(samePayRetry.receipt.reconciliationRequired).toBe(true);
    expect(samePayRetry.receipt.approvalId).toBe("appr_m1_downgrade_1");
    expect(synthShop.submits).toBe(1);

    // 2b. A DIFFERENT order (fresh approval + fresh submitIntentId) AND a login on the SAME
    //     site MUST NOT be blocked by the unrelated unresolved payment!
    const differentOrderGrant = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
      method: "vault.grant",
      params: {
        approvalId: "appr_different_order_same_site",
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
    expect(differentOrderGrant.ok).toBe(true);

    const pciFrameForDifferentOrder = {
      frameId: "frame_pci_1",
      framePath: "iframe[name=pci]",
      frameOrigin: "https://pci.m1.example",
      frameUrl: "https://pci.m1.example/card",
      frameDocGen: 1,
    };
    const differentOrderPay = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
      method: "vault.pay",
      params: {
        approvalId: "appr_different_order_same_site",
        cardId: "card_4242",
        submitIntentId: "intent_different_order_same_site",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        recipientFrameOrigin: "https://pci.m1.example",
        frameId: "frame_pci_1",
        framePath: "iframe[name=pci]",
        frameDocGen: 1,
        fields: {
          panTarget: { kind: "frame", frame: pciFrameForDifferentOrder, selector: "#pan" },
          cvvTarget: { kind: "frame", frame: pciFrameForDifferentOrder, selector: "#cvv" },
          submitTarget: { kind: "frame", frame: pciFrameForDifferentOrder, selector: "#pay" },
        },
      },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean; error?: { code: string; message: string }; result?: { submitted?: boolean } };
    expect(differentOrderPay.ok, JSON.stringify(differentOrderPay.error)).toBe(true);
    expect(differentOrderPay.result?.submitted).toBe(true);
    expect(synthShop.submits).toBe(2);

    const loginOnSameSite = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: sameCheckoutSession,
      method: "vault.login",
      params: {
        credentialId: "cred_shop",
        contextId: "ctx_m1",
        pageId: "page_m1",
        docGen: 1,
        topOrigin: "https://shop.m1.example",
        fields: {
          usernameTarget: { kind: "selector", selector: "#user" },
          passwordTarget: { kind: "selector", selector: "#pass" },
          submitTarget: { kind: "selector", selector: "#login-submit" },
        },
      },
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean; result?: { authenticated?: boolean; submitted?: boolean } };
    expect(loginOnSameSite.ok).toBe(true);
    expect(loginOnSameSite.result).toMatchObject({ authenticated: true, submitted: true });

    // 2c. Unrelated sessions on different merchant origin or different account remain unaffected.
    const otherMerchantList = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: otherCheckoutSession,
      method: "browser.pages",
      params: {},
      account: { accountId: "acct_m1", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean };
    expect(otherMerchantList.ok).toBe(true);

    const otherAccountList = (await client2.call("rpc", {
      rpcVersion: 1,
      sessionId: otherAccountSession,
      method: "browser.pages",
      params: {},
      account: { accountId: "acct_other", agentSessionToken: "t", apiBaseUrl: "https://api.invalid" },
    })) as { ok: boolean };
    expect(otherAccountList.ok).toBe(true);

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
    const cliProfile = join(cliHome, ".trusty-squire", "chrome-profile");
    mkdirSync(cliProfile, { recursive: true });
    writeFileSync(
      join(cliProfile, "trusty-squire-broker-account.json"),
      JSON.stringify({ version: 1, accountId: "acct_m1" }),
    );
    mkdirSync(join(cfgDir, "sessions"), { recursive: true });
    writeFileSync(
      join(cfgDir, "sessions", "acct_m1.json"),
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
      {
        HOME: cliHome,
        XDG_CONFIG_HOME: join(cliHome, ".config"),
        TRUSTY_SQUIRE_PROFILE_DIR: cliProfile,
      },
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
        resolveLoginSecret: async (credentialId) =>
      credentialId === "cred_shop"
        ? { username: "buyer@shop.example", password: "shop-password-1" }
        : null,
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

    // 6. `close: true` MUST skip teardown when a live share-backed CAPTCHA
    //    `needs_owner_action` is active, preserving the session and Telegram link,
    //    while surfacing `detail`, `kind`, and `frameHost`.
    let closeSkippedCalls = 0;
    let shareActive = true;
    const shareUrl = "https://trustysquire.ai/t/attempt_live_captcha_123";
    const captchaCloseRuntime = new ReplToolRuntime({
      ...delayedTransport,
      openReplSession: async () => ({
        sessionId: "sess_captcha_preserve",
        observation: {
          driver: "squirewright",
          status: "needs_owner_action",
          needsOwnerAction: {
            status: "needs_owner_action",
            reason: "captcha_challenge_wall",
            kind: "hcaptcha",
            detail: "vision_unreadable",
            frameHost: "newassets.hcaptcha.com",
            shareUrl,
          },
        },
      }),
      rpc: async (req) => {
        if (req.method === "page.shareStatus") {
          return {
            rpcVersion: 1 as const,
            ok: true,
            result: { active: shareActive, shareUrl },
            receipt: {
              version: 1,
              callId: "rc_share_status",
              method: "page.shareStatus",
              status: "ok",
              principal: { agentId: "a", clientId: "c" },
              startedAt: 0,
              finishedAt: 0,
            },
          };
        }
        return await forwarder.rpc(req);
      },
      closeReplSession: async () => {
        closeSkippedCalls += 1;
        return { closed: true };
      },
    });
    cleanups.push(() => captchaCloseRuntime.closeAll());

    const preserved = await captchaCloseRuntime.execute({
      url: "https://accounts.shopify.com/lookup",
      code: "return 'hit_captcha';",
      close: true,
    });
    expect(preserved.ok).toBe(true);
    expect(preserved.closed).toBe(false);
    expect(closeSkippedCalls).toBe(0);
    expect(preserved.status).toBe("needs_owner_action");
    expect(preserved.needsOwnerAction).toMatchObject({
      status: "needs_owner_action",
      reason: "captcha_challenge_wall",
      kind: "hcaptcha",
      detail: "vision_unreadable",
      frameHost: "newassets.hcaptcha.com",
      shareUrl,
    });

    // Once the live share has already ended (`active: false`), `close: true` proceeds normally.
    shareActive = false;
    const closedAfterShareEnded = await captchaCloseRuntime.execute({
      url: "https://accounts.shopify.com/lookup",
      code: "return 'after_share_ended';",
      close: true,
    });
    expect(closedAfterShareEnded.ok).toBe(true);
    expect(closedAfterShareEnded.closed).toBe(true);
    expect(closeSkippedCalls).toBe(1);

    // 7. A late CAPTCHA appearing during `page.observe()` emits a `needs_owner_action`
    //    receipt so an agent that observes and returns another value with `close: true`
    //    cannot tear down the live share it just announced.
    const observeShareUrl = "https://share.test/s/observe_late_captcha_1234/";
    let observeCloseCalls = 0;
    const observeDriver = {
      listPages: async () => [
        {
          handle: {
            contextId: asOpaqueContextId("ctx_obs"),
            pageId: asOpaquePageId("page_obs"),
            docGen: asDocumentGeneration(1),
          },
          url: "https://accounts.shopify.com/lookup",
          origin: "https://accounts.shopify.com",
        },
      ],
      currentPage: async () => ({
        handle: {
          contextId: asOpaqueContextId("ctx_obs"),
          pageId: asOpaquePageId("page_obs"),
          docGen: asDocumentGeneration(1),
        },
        url: "https://accounts.shopify.com/lookup",
        origin: "https://accounts.shopify.com",
      }),
      newPage: async () => {
        throw new Error("unused");
      },
      closePage: async () => undefined,
      listFrames: async () => [
        {
          frameId: "f_ts",
          framePath: "0",
          frameOrigin: "https://challenges.cloudflare.com",
          frameUrl:
            "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/0x4AAA/auto/fbE/new/normal",
          frameDocGen: asDocumentGeneration(1),
          isMainFrame: false,
          isCrossOrigin: true,
        },
      ],
      resolveFrameInfo: async () => null,
      navigate: async () => undefined,
      observe: async () => ({ elements: [] }),
      click: async () => undefined,
      type: async () => undefined,
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "iVBORw0KGgo=",
      evaluate: async () => null,
      evaluateInFrame: async () => null,
      attemptLocalCaptcha: async () => ({
        status: "needs_owner_action" as const,
        kind: "turnstile",
        reason: "captcha_unsolved" as const,
        attempts: 2,
        frameUrl: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/x",
      }),
    };
    const observePrincipal = { clientId: "client_obs_close", agentId: "agent_obs_close" };
    const observeSessionId = await broker.openReplSession(observePrincipal, {
      driver: observeDriver as unknown as Parameters<typeof broker.openReplSession>[1]["driver"],
      liveShare: {
        startShare: async () => ({
          url: observeShareUrl,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          control: "human" as const,
        }),
        stopShare: async () => ({ stopped: true }),
        isShareLive: () => true,
      },
    });
    const observeRpcTransport = {
      assertRpcV1: async () => undefined,
      createRpcClient: async () => ({
        call: async (_method: string, params: Record<string, unknown>, reqId?: string) =>
          await broker.rpc(
            observePrincipal,
            params as unknown as Parameters<typeof broker.rpc>[1],
            reqId ?? "obs_req",
          ),
        abort: async () => undefined,
      }),
      rpc: async (req: { sessionId?: string; method: string; params: Record<string, unknown> }, reqId?: string) =>
        await broker.rpc(
          observePrincipal,
          { rpcVersion: 1, sessionId: req.sessionId ?? observeSessionId, method: req.method, params: req.params },
          reqId ?? "obs_req",
        ),
      closeReplSession: async () => {
        observeCloseCalls += 1;
        return { closed: true };
      },
      hasSession: (sid: string) => sid === observeSessionId,
    };
    const observeRuntime = new ReplToolRuntime(observeRpcTransport);
    cleanups.push(() => observeRuntime.closeAll());

    const observeTurn = await observeRuntime.execute({
      sessionId: observeSessionId,
      code: "await page.observe(); return 'finished_other_value';",
      close: true,
    });
    expect(observeTurn.ok).toBe(true);
    expect(observeTurn.value).toBe("finished_other_value");
    expect(observeTurn.closed).toBe(false);
    expect(observeCloseCalls).toBe(0);
    expect(observeTurn.status).toBe("needs_owner_action");
    expect(observeTurn.needsOwnerAction).toMatchObject({
      status: "needs_owner_action",
      reason: "captcha_unsolved",
      kind: "turnstile",
      frameHost: "challenges.cloudflare.com",
      shareUrl: observeShareUrl,
    });
    expect(observeTurn.receipts.some((r) => r.method === "page.observe" && r.status === "needs_owner_action")).toBe(
      true,
    );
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
      vaultFetchPolicy: new LocalVaultFetchPolicy({
        defaultPolicy: {
          routes: [{ host: "*.allowed.example", pathPrefixes: ["/v1/"] }],
        },
      }),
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

    // 3b. `mcp fetch` accepts standard HTTP methods (HEAD, OPTIONS) by default and refuses
    //     non-standard methods (M-SEARCH, VERSION-CONTROL) under the default fetch policy
    //     until explicitly allowlisted.
    for (const extraMethod of ["HEAD", "OPTIONS"] as const) {
      const res = await captureCli([
        "fetch",
        "vault://acct_m1/cred_openai",
        "https://api.allowed.example/v1/probe",
        "-X",
        extraMethod,
        "-H",
        "Authorization: Bearer ${SECRET}",
        "--json",
        "--socket",
        sockPath,
      ]);
      expect(res.exitCode, res.stderr || res.stdout).toBe(CLI_EXIT_OK);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.status).toBe(200);
      expect(res.stdout).not.toContain(SYNTHETIC_SECRET);
    }
    for (const nonStandardMethod of ["M-SEARCH", "VERSION-CONTROL"] as const) {
      const denied = await captureCli([
        "fetch",
        "vault://acct_m1/cred_openai",
        "https://api.allowed.example/v1/probe",
        "-X",
        nonStandardMethod,
        "-H",
        "Authorization: Bearer ${SECRET}",
        "--json",
        "--socket",
        sockPath,
      ]);
      expect(denied.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(denied.stdout).error.code).toBe("method_not_allowed");
      expect(denied.stdout).not.toContain(SYNTHETIC_SECRET);
    }

    // 3c. `vault.reveal({ ref, field, reason, approvalId? })` matches Engineering Plan v2 §3.3:
    //     - Passes `field` into approval creation so an invalid field fails BEFORE minting an approval.
    //     - Pending returns structured `{ status: "approval_pending", approvalId, approvalUrl }`.
    //     - First resume consumes the one-use approval and returns ONLY `{ value, receiptId }`.
    //     - Second resume with the same approvalId is denied cleanly (`approval_consumed`).
    const revealFlow = await captureCli([
      "repl",
      "-e",
      `
        let badFieldCode = null;
        try {
          await vault.reveal({
            ref: "vault://acct_m1/cred_openai",
            field: "nonexistent",
            reason: "test typo field before approval",
          });
        } catch (e) {
          badFieldCode = e.code;
        }
        const pending = await vault.reveal({
          ref: "vault://acct_m1/cred_openai",
          field: "api_key",
          reason: "test reveal flow",
        });
        const revealed = await vault.reveal({
          ref: "vault://acct_m1/cred_openai",
          field: "api_key",
          reason: "test reveal flow",
          approvalId: pending.approvalId,
        });
        let replayCode = null;
        try {
          await vault.reveal({
            ref: "vault://acct_m1/cred_openai",
            field: "api_key",
            reason: "test replay consumed approval",
            approvalId: pending.approvalId,
          });
        } catch (e) {
          replayCode = e.code;
        }
        return { badFieldCode, pending, revealed, replayCode };
      `,
      "--json",
      "--socket",
      sockPath,
    ]);
    expect(revealFlow.exitCode, revealFlow.stderr || revealFlow.stdout).toBe(CLI_EXIT_OK);
    const revealJson = JSON.parse(revealFlow.stdout) as {
      ok: boolean;
      value: {
        badFieldCode: string;
        pending: { status: string; approvalId: string; approvalUrl: string };
        revealed: { value: string; receiptId: string };
        replayCode: string;
      };
    };
    expect(revealJson.ok).toBe(true);
    expect(revealJson.value.badFieldCode).toBe("credential_field_not_found");
    expect(mockApi.createCredentialFetchApproval).toHaveBeenCalledWith({
      reference: "vault://acct_m1/cred_openai",
      field: "api_key",
      reason: "test reveal flow",
    });
    expect(revealJson.value.pending).toEqual({
      status: "approval_pending",
      approvalId: "appr_reveal_m1_1",
      approvalUrl: "https://app.trustysquire.invalid/approve/appr_reveal_m1_1",
    });
    expect(revealJson.value.revealed.value).toBe("sk-revealed-single-field");
    expect(revealJson.value.revealed.receiptId).toBeTruthy();
    expect(revealFlow.stdout).not.toContain("do-not-leak-sibling-field");
    expect(revealJson.value.replayCode).toBe("approval_consumed");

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

  it("serializes concurrent retries of the same submit atomically and keeps ephemeral CLI exec sessions alive during a passkey wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-wal-race-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ceremony.sqlite");
    const sockPath = join(dir, "broker.sock");

    // Part A: Concurrent `vault.pay` retries of the SAME submit (`approvalId` / `submitIntentId`)
    // serialize atomically and allow at most ONE submit dispatch.
    let submitCount = 0;
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: dbPath,
      replVaultProviderFactory: () => ({
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async (credentialId) =>
      credentialId === "cred_shop"
        ? { username: "buyer@shop.example", password: "shop-password-1" }
        : null,
        resolveOtpSecret: async () => null,
        resolveCardSecret: async (cardId) =>
          cardId === "card_4242"
            ? { pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV, expMonth: "12", expYear: "2029" }
            : null,
        requestApproval: async (req) => {
          if (req.explicitApprovalId) {
            return { approved: true, approvalId: req.approvalId };
          }
          return {
            approved: false,
            pending: true,
            approvalId: "appr_pending_cli_wait",
            approvalUrl: "https://vouchflow.example/approve/appr_pending_cli_wait",
            message: "Approve purchase on your phone",
          };
        },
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
    cleanups.push(() => clientA.close());

    const agentId = process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent";
    const principalA = { clientId: clientA.welcome!.clientId, agentId };
    const sessA = await broker.openReplSession(principalA, {
      driver,
      vault: makeSyntheticVault(),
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
        approvalId: "appr_race_same",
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

    const pciFrame = {
      frameId: "frame_pci_1",
      framePath: "iframe[name=pci]",
      frameOrigin: "https://pci.m1.example",
      frameUrl: "https://pci.m1.example/card",
      frameDocGen: 1,
    };
    const samePayParams = {
      approvalId: "appr_race_same",
      cardId: "card_4242",
      submitIntentId: "intent_race_same",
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

    const [pay1, pay2] = (await Promise.all([
      clientA.call("rpc", {
        rpcVersion: 1,
        sessionId: sessA,
        method: "vault.pay",
        account: acctRace,
        params: samePayParams,
      }),
      clientA.call("rpc", {
        rpcVersion: 1,
        sessionId: sessA,
        method: "vault.pay",
        account: acctRace,
        params: samePayParams,
      }),
    ])) as [
      { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean } },
      { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean } },
    ];

    // Only ONE submit left the broker: the winning call records `outcome_unknown`, the
    // overlapping concurrent call is fenced (`ceremony_active` or `outcome_unknown`),
    // and any subsequent retry returns `outcome_unknown` with zero duplicate submit.
    expect(submitCount).toBe(1);
    expect(pay1.ok).toBe(false);
    expect(pay2.ok).toBe(false);
    const codes = [pay1.error?.code, pay2.error?.code];
    expect(codes).toContain("outcome_unknown");
    expect(codes.every((c) => c === "outcome_unknown" || c === "ceremony_active")).toBe(true);
    expect([pay1, pay2].some((p) => p.receipt.reconciliationRequired === true)).toBe(true);

    const payRetryAfter = (await clientA.call("rpc", {
      rpcVersion: 1,
      sessionId: sessA,
      method: "vault.pay",
      account: acctRace,
      params: samePayParams,
    })) as { ok: boolean; error?: { code: string }; receipt: { status: string; reconciliationRequired?: boolean } };
    expect(submitCount).toBe(1);
    expect(payRetryAfter.ok).toBe(false);
    expect(payRetryAfter.error?.code).toBe("outcome_unknown");
    expect(payRetryAfter.receipt.reconciliationRequired).toBe(true);

    // Part B: Ephemeral CLI `exec` keeps the broker session alive (hands off instead of closing)
    // when a turn returns a pending passkey approval (`approval_pending`), so a subsequent
    // invocation can resume the SAME session and finish the approval!
    const waitSession = await broker.openReplSession(principalA, {
      driver: makeSyntheticDriver("https://shop.m1.example").driver,
      vault: {
        ...makeSyntheticVault(),
        requestApproval: async (req) => {
          if (req.explicitApprovalId) {
            return { approved: true, approvalId: req.approvalId };
          }
          return {
            approved: false,
            pending: true,
            approvalId: "appr_cli_wait_1",
            approvalUrl: "https://vouchflow.example/approve/appr_cli_wait_1",
            message: "Approve purchase on your phone",
          };
        },
      },
      accountId: "acct_race",
    });
    const initialHandoff = (await clientA.call("handoff", {
      sessionId: waitSession,
      account: acctRace,
    })) as { resumeToken: string };

    // Simulate an ephemeral `--url` exec (closeOnExit=true, explicitClose=false) across THREE
    // separate CLI invocations: (1) pending grant keeps session alive, (2) resumed grant approves
    // and hands off, (3) third CLI process resumes with the carried WAL approval and executes `vault.pay`!
    const waitDriver = makeSyntheticDriver("https://shop.m1.example");
    const openSpy = vi.spyOn(broker, "open").mockImplementationOnce(async (p) => {
      const id = await broker.openReplSession(p, {
        driver: waitDriver.driver,
        vault: {
          ...makeSyntheticVault(),
          requestApproval: async (req) => {
            if (req.explicitApprovalId) {
              return { approved: true, approvalId: req.approvalId };
            }
            return {
              approved: false,
              pending: true,
              approvalId: "appr_cli_wait_ephemeral",
              approvalUrl: "https://vouchflow.example/approve/appr_cli_wait_ephemeral",
              message: "Approve purchase on your phone",
            };
          },
        },
        accountId: "acct_race",
      });
      return { sessionId: id, observation: { session_id: id } as never };
    });
    try {
      const execPending = await captureCli(
        [
          "exec",
          "--url",
          "https://shop.m1.example/checkout",
          "-e",
          `
            const pending = await vault.grant({
              kind: "payment",
              contextId: "ctx_m1",
              pageId: "page_m1",
              docGen: 1,
              topOrigin: "https://shop.m1.example",
              recipientFrameOrigin: "https://pci.m1.example",
              frameId: "frame_pci_1",
              frameDocGen: 1,
            });
            return pending;
          `,
          "--json",
          "--socket",
          sockPath,
        ],
        { guardOverride: makeGuard("acct_race") },
      );
      expect(execPending.exitCode, execPending.stderr || execPending.stdout).toBe(CLI_EXIT_OK);
      const pendingJson = JSON.parse(execPending.stdout) as {
        ok: boolean;
        closed: boolean;
        sessionId: string;
        resumeToken?: string;
        value: { approved: boolean; status: string; approvalId: string; approvalUrl: string };
      };
      expect(pendingJson.ok).toBe(true);
      expect(pendingJson.closed).toBe(false);
      expect(pendingJson.sessionId).toBeTruthy();
      expect(pendingJson.resumeToken).toBeTruthy();
      expect(pendingJson.value).toMatchObject({
        approved: false,
        status: "approval_pending",
        approvalId: "appr_cli_wait_ephemeral",
      });

      // Process 2: resumes kept-alive session, completes approval, and hands off WITHOUT closing!
      const execApproved = await captureCli(
        [
          "exec",
          "--session",
          pendingJson.sessionId,
          "--resume-token",
          pendingJson.resumeToken!,
          "-e",
          `
            return await vault.grant({
              approvalId: "appr_cli_wait_ephemeral",
              kind: "payment",
              contextId: "ctx_m1",
              pageId: "page_m1",
              docGen: 1,
              topOrigin: "https://shop.m1.example",
              recipientFrameOrigin: "https://pci.m1.example",
              frameId: "frame_pci_1",
              frameDocGen: 1,
            });
          `,
          "--json",
          "--socket",
          sockPath,
        ],
        { guardOverride: makeGuard("acct_race") },
      );
      expect(execApproved.exitCode, execApproved.stderr || execApproved.stdout).toBe(CLI_EXIT_OK);
      const approvedJson = JSON.parse(execApproved.stdout) as {
        ok: boolean;
        closed: boolean;
        resumeToken?: string;
        value: { approved: boolean; approvalId: string };
      };
      expect(approvedJson.ok).toBe(true);
      expect(approvedJson.closed).toBe(false);
      expect(approvedJson.resumeToken).toBeTruthy();
      expect(approvedJson.value).toMatchObject({
        approved: true,
        approvalId: "appr_cli_wait_ephemeral",
      });

      // Process 3: resumes with a brand-new clientId after handoff and executes `vault.pay`
      // using the carried WAL approval (must NOT fail with `binding_mismatch`)!
      const execPaid = await captureCli(
        [
          "exec",
          "--session",
          pendingJson.sessionId,
          "--resume-token",
          approvedJson.resumeToken!,
          "-e",
          `
            const pci = {
              frameId: "frame_pci_1",
              framePath: "iframe[name=pci]",
              frameOrigin: "https://pci.m1.example",
              frameUrl: "https://pci.m1.example/card",
              frameDocGen: 1,
            };
            return await vault.pay({
              approvalId: "appr_cli_wait_ephemeral",
              cardId: "card_4242",
              submitIntentId: "intent_cli_wait_paid",
              contextId: "ctx_m1",
              pageId: "page_m1",
              docGen: 1,
              topOrigin: "https://shop.m1.example",
              recipientFrameOrigin: "https://pci.m1.example",
              frameId: "frame_pci_1",
              framePath: "iframe[name=pci]",
              frameDocGen: 1,
              fields: {
                panTarget: { kind: "frame", frame: pci, selector: "#pan" },
                cvvTarget: { kind: "frame", frame: pci, selector: "#cvv" },
                submitTarget: { kind: "frame", frame: pci, selector: "#pay" },
              },
            });
          `,
          "--close",
          "--json",
          "--socket",
          sockPath,
        ],
        { guardOverride: makeGuard("acct_race") },
      );
      expect(execPaid.exitCode, execPaid.stderr || execPaid.stdout).toBe(CLI_EXIT_OK);
      const paidJson = JSON.parse(execPaid.stdout) as {
        ok: boolean;
        closed: boolean;
        value: { submitted: boolean; approvalId: string; dispatchCount: number };
      };
      expect(paidJson.ok).toBe(true);
      expect(paidJson.closed).toBe(true);
      expect(paidJson.value).toMatchObject({
        submitted: true,
        approvalId: "appr_cli_wait_ephemeral",
        dispatchCount: 1,
      });
      expect(waitDriver.submits).toBe(1);
    } finally {
      openSpy.mockRestore();
      // Clean up unused waitSession token
      expect(initialHandoff.resumeToken).toBeTruthy();
    }
  });

  it("resolves both login and username credential shapes through the default broker against the real /v1/vault/browser-fill route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m1-browser-fill-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");

    // MCP-only builds can have API dependencies installed without the workspace
    // builds that Fastify imports. Use the strict fallback server in that case.
    const apiDir = resolve(MCP_PKG_ROOT, "../api");
    const apiTsxBin = join(apiDir, "node_modules", ".bin", "tsx");
    const hasRealApi =
      existsSync(join(apiDir, "node_modules", "fastify")) &&
      existsSync(apiTsxBin) &&
      existsSync(resolve(MCP_PKG_ROOT, "../../packages/vault/dist/index.js")) &&
      existsSync(resolve(MCP_PKG_ROOT, "../../packages/skill-schema/dist/index.js"));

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
