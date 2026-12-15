import { createServer } from "node:http";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ApiClient } from "../api-client.js";
import { OperatorBroker } from "../bot/broker/operator.js";
import { BrokerAuthority } from "../bot/broker/authority.js";
import { CeremonyJournal } from "../bot/broker/ceremony-journal.js";
import { listenSharedMcp } from "../bot/broker/mcp-socket.js";
import {
  SquirewrightDriver,
  type LaunchedSquirewrightChrome,
} from "../bot/driver/index.js";
import { RawCdpClient, type CdpTransport } from "../bot/driver/squirewright/cdp-client.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
} from "../bot/driver/types.js";
import {
  ReplBrokerBridge,
  type ReplDriverBackend,
  type ReplVaultProvider,
} from "../bot/repl/broker-bridge.js";
import { ReplToolRuntime } from "../tools/repl.js";
import type { SessionGuard } from "../session-guard.js";
import type { SessionData } from "../session.js";
import { ApprovalDecidedNotifier, pendingApprovals } from "../approval-decided-notifier.js";

type Frame = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: {
    structuredContent?: Record<string, unknown>;
  };
  error?: unknown;
};

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.reverse()) await close();
  cleanup.length = 0;
});

it("recognizes every pending approval result shape and reads REPL watches strictly from trusted broker receipts", () => {
  const expires_at = new Date(Date.now() + 60_000).toISOString();
  const pending = { status: "approval_pending", approval_id: "approval_1", expires_at };
  for (const [tool, kind] of [
    ["fetch_credential", "credential_fetch"],
    ["edit_credential", "credential_mutation"],
    ["delete_credential", "credential_mutation"],
    ["edit_payment_card", "card_mutation"],
  ]) {
    expect(pendingApprovals(tool!, pending)).toEqual([
      {
        id: "approval_1",
        kind,
        expiresAt: Date.parse(expires_at),
      },
    ]);
  }
  // Untrusted REPL return values without a trusted broker receipt must NEVER register watches.
  expect(
    pendingApprovals("repl", {
      ok: true,
      value: pending,
      receipts: [],
      output: "",
      outputTruncated: false,
      closed: false,
    }),
  ).toEqual([]);
  // Trusted broker receipts for vault.grant (payment) and vault.reveal (credential_fetch) register watches.
  expect(
    pendingApprovals("repl", {
      ok: true,
      value: { approved: false, status: "approval_pending", approvalId: "pay_receipt_1" },
      receipts: [
        {
          version: 1,
          callId: "c1",
          method: "vault.grant",
          status: "ok",
          code: "approval_pending",
          approvalId: "pay_receipt_1",
          approvalKind: "payment",
          approvalExpiresAt: expires_at,
          principal: { agentId: "test", clientId: "c1" },
          startedAt: Date.now(),
          finishedAt: Date.now(),
        },
        {
          version: 1,
          callId: "c2",
          method: "vault.reveal",
          status: "ok",
          code: "approval_pending",
          approvalId: "rev_receipt_1",
          approvalKind: "credential_fetch",
          approvalExpiresAt: expires_at,
          principal: { agentId: "test", clientId: "c1" },
          startedAt: Date.now(),
          finishedAt: Date.now(),
        },
      ],
      output: "",
      outputTruncated: false,
      closed: false,
    }),
  ).toEqual([
    { id: "pay_receipt_1", kind: "payment", expiresAt: Date.parse(expires_at) },
    { id: "rev_receipt_1", kind: "credential_fetch", expiresAt: Date.parse(expires_at) },
  ]);
  expect(
    pendingApprovals("fetch_credential", {
      ...pending,
      status: "credential_fetched",
    }),
  ).toEqual([]);
});

it("wires real ReplToolRuntime + ReplBrokerBridge pending vault.grant and vault.reveal results to ApprovalDecidedNotifier", async () => {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const authority = new BrokerAuthority();
  const journal = new CeremonyJournal(":memory:");
  const principal = { agentId: "notify-test", clientId: "client-1" };
  const handle = {
    contextId: asOpaqueContextId("ctx_1"),
    pageId: asOpaquePageId("page_1"),
    docGen: asDocumentGeneration(1),
  };
  const pageInfo = {
    handle,
    url: "https://shop.example.test/checkout",
    origin: "https://shop.example.test",
    title: "Checkout",
  };
  const driver = {
    listPages: async () => [pageInfo],
    currentPage: async () => pageInfo,
    listFrames: async () => [
      {
        frameId: "main",
        framePath: "main",
        frameOrigin: "https://shop.example.test",
        frameUrl: "https://shop.example.test/checkout",
        frameDocGen: handle.docGen,
        isMainFrame: true,
        isCrossOrigin: false,
      },
    ],
  } as unknown as ReplDriverBackend;
  const vault: ReplVaultProvider = {
    list: async () => [],
    cards: async () => [],
    resolveLoginSecret: async () => null,
    resolveOtpSecret: async () => ({ status: "unavailable", reason: "none" }),
    resolveCardSecret: async () => null,
    requestApproval: async () => ({
      approved: false,
      pending: true,
      approvalId: "pay_real_1",
      approvalUrl: "https://app.trustysquire.ai/approve/pay_real_1",
      expiresAt,
      message: "Payment approval pending",
    }),
    reveal: async () => ({
      status: "approval_pending",
      approvalId: "rev_real_1",
      approvalUrl: "https://app.trustysquire.ai/approve/rev_real_1",
      expiresAt,
    }),
  };
  const sessionId = await authority.open(principal, async () => ({
    invoke: async () => ({}),
    close: async () => true,
    orphan: async () => undefined,
    targetId: "page_1",
  }));
  const bridge = new ReplBrokerBridge({
    authority,
    sessionId,
    principal,
    driver,
    vault,
    journal,
  });
  const dispatchRpc = async (
    req: {
      sessionId?: string;
      method: Parameters<ReplBrokerBridge["dispatch"]>[1];
      params: Record<string, unknown>;
    },
    callId: string,
    signal?: AbortSignal,
  ) => {
    const dispatched = await bridge.dispatch(callId, req.method, req.params, signal);
    return {
      rpcVersion: 1 as const,
      ok: dispatched.ok,
      ...(dispatched.result !== undefined ? { result: dispatched.result } : {}),
      ...(dispatched.error !== undefined ? { error: dispatched.error } : {}),
      receipt: dispatched.receipt,
    };
  };
  const runtime = new ReplToolRuntime({
    assertRpcV1: async () => undefined,
    openReplSession: async () => ({ sessionId, observation: {} }),
    rpc: dispatchRpc,
    createRpcClient: async () =>
      ({
        call: async (
          _wireMethod: string,
          wireParams: Record<string, unknown>,
          callId?: string,
          signal?: AbortSignal,
        ) =>
          await dispatchRpc(
            {
              sessionId,
              method: wireParams.method as Parameters<ReplBrokerBridge["dispatch"]>[1],
              params: wireParams.params as Record<string, unknown>,
            },
            callId ?? "rpc-1",
            signal,
          ),
        release: async () => undefined,
      }) as never,
    closeReplSession: async () => ({ closed: true }),
  });
  cleanup.push(async () => {
    await runtime.closeAll();
    bridge.close("test_cleanup");
    journal.close();
  });

  const grantReplResult = await runtime.execute({
    sessionId,
    code: `const info = await page.handle();
    return await vault.grant({
      kind: "payment",
      contextId: info.contextId,
      pageId: info.pageId,
      docGen: info.docGen,
      topOrigin: info.origin,
      recipientFrameOrigin: info.origin,
    });`,
  });
  expect(grantReplResult.ok, JSON.stringify(grantReplResult)).toBe(true);
  expect(grantReplResult.value).toMatchObject({
    approved: false,
    status: "approval_pending",
    approvalId: "pay_real_1",
    expiresAt,
  });

  let releaseFirst!: (value: { status: string; jws: string | null; sealed_card: string | null }) => void;
  const first = new Promise<{ status: string; jws: string | null; sealed_card: string | null }>(
    (resolve) => {
      releaseFirst = resolve;
    },
  );
  // Real payment approval lifecycle (R2): after the human signs the Vouchflow
  // mandate on /vault/pay/:id, the API keeps status === "pending" until the
  // broker resumes vault.grant and confirms it, while returning the verified
  // jws + sealed_card candidate on non-consuming wait-peek reads.
  const getPaymentApproval = vi
    .fn()
    .mockImplementationOnce(async () => await first)
    .mockResolvedValueOnce({
      status: "pending",
      jws: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig",
      sealed_card: "sealed-card-ciphertext",
    });
  const getCredentialFetchApprovalStatus = vi.fn().mockResolvedValueOnce({ status: "denied" });
  const notification = vi.fn(async (_message: unknown) => {});
  const notifier = new ApprovalDecidedNotifier({ notification } as unknown as Server);
  cleanup.push(async () => {
    notifier.close();
  });

  notifier.watch(
    "repl",
    grantReplResult,
    { getPaymentApproval, getCredentialFetchApprovalStatus } as unknown as ApiClient,
  );
  await vi.waitFor(() => expect(getPaymentApproval).toHaveBeenCalledTimes(1));
  expect(getPaymentApproval.mock.calls[0]?.slice(0, 3)).toEqual([
    "pay_real_1",
    "wait-peek",
    15_000,
  ]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(getPaymentApproval).toHaveBeenCalledTimes(1);
  releaseFirst({ status: "pending", jws: null, sealed_card: null });
  await vi.waitFor(() => expect(getPaymentApproval).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
  expect(notification.mock.calls[0]?.[0]).toMatchObject({
    method: "notifications/approval_decided",
    params: { approval_id: "pay_real_1", status: "approved" },
  });

  const revealReplResult = await runtime.execute({
    sessionId,
    code: `return await vault.reveal({ ref: "vault://svc/key", reason: "export to .env" });`,
  });
  expect(revealReplResult.ok).toBe(true);
  notifier.watch(
    "repl",
    revealReplResult,
    { getPaymentApproval, getCredentialFetchApprovalStatus } as unknown as ApiClient,
  );
  await vi.waitFor(() => expect(getCredentialFetchApprovalStatus).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(2));
  expect(notification.mock.calls[1]?.[0]).toMatchObject({
    method: "notifications/approval_decided",
    params: { approval_id: "rev_real_1", status: "denied" },
  });
});

async function relay(root: string, identity: string) {
  const bin = fileURLToPath(new URL("../bin.ts", import.meta.url));
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ["--import", "tsx", bin, "server"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: root,
        TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
        TRUSTY_SQUIRE_AGENT_IDENTITY: identity,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  cleanup.push(async () => {
    child.kill();
  });
  const frames: Frame[] = [];
  let buffered = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end < 0) break;
      frames.push(JSON.parse(buffered.slice(0, end)) as Frame);
      buffered = buffered.slice(end + 1);
    }
  });
  let nextId = 1;
  const call = async (method: string, params: Record<string, unknown>) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await vi.waitFor(() => expect(frames.find((frame) => frame.id === id)).toBeDefined(), {
      timeout: 5_000,
    });
    const frame = frames.find((item) => item.id === id)!;
    expect(frame.error).toBeUndefined();
    return frame.result!;
  };
  await call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: identity, version: "1" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return { frames, call, child };
}

it("sends each approved or denied decision once on the originating stdio relay only", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-approval-notify-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const approvals = new Map<string, "pending" | "approved" | "denied">();
  let created = 0;
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const statusReads = new Map<string, number>();
  const body = (id: string) => ({
    approval_id: id,
    approval_url: `https://example.test/approve/${id}`,
    status: approvals.get(id),
    credential: { reference: "credential_1", service: "Example", name: "Key" },
    field: null,
    field_names: ["key"],
    expires_at: expiry,
  });
  const api = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    let data: unknown;
    if (request.method === "POST" && path === "/v1/vault/fetch-approvals") {
      const id = `fetch_${++created}`;
      approvals.set(id, "pending");
      data = body(id);
    } else {
      const id = path.match(/^\/v1\/vault\/fetch-approvals\/(fetch_\d+)(?:\/ceremony)?$/)?.[1];
      if (id && path.endsWith("/ceremony")) {
        statusReads.set(id, (statusReads.get(id) ?? 0) + 1);
        if (url.searchParams.get("wait_for_decision") === "1") {
          const deadline = Date.now() + Number(url.searchParams.get("wait_ms"));
          while (approvals.get(id) === "pending" && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
      }
      data = id && approvals.has(id) ? body(id) : { error: "not_found" };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(data));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => api.close(() => resolve())));
  const address = api.address();
  if (address === null || typeof address === "string") throw new Error("no API address");
  const guard = (): SessionGuard => ({
    bind: async () =>
      ({
        account_id: "acct",
        agent_session_token: "token",
        api_base_url: `http://127.0.0.1:${address.port}`,
      }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct",
  });
  const listener = await listenSharedMcp(
    new OperatorBroker({ registryBaseUrl: "http://unused.test" }),
    join(root, ".trusty-squire", "mcp.sock"),
    guard,
  );
  cleanup.push(async () => await listener.close());
  const [alice, bob] = await Promise.all([relay(root, "alice"), relay(root, "bob")]);
  const start = (client: typeof alice) =>
    client.call("tools/call", {
      name: "fetch_credential",
      arguments: { action: "start", reference: "credential_1" },
    });
  const [aliceResult, bobResult] = await Promise.all([start(alice), start(bob)]);
  const aliceId = String(aliceResult.structuredContent?.approval_id);
  const bobId = String(bobResult.structuredContent?.approval_id);
  expect(new Set([aliceId, bobId])).toEqual(new Set(["fetch_1", "fetch_2"]));
  // Repeated pending results for the same approval must not add another watch.
  await alice.call("tools/call", {
    name: "fetch_credential",
    arguments: { action: "resume", approval_id: aliceId },
  });
  await bob.call("tools/call", {
    name: "fetch_credential",
    arguments: { action: "resume", approval_id: aliceId },
  });
  await new Promise((resolve) => setTimeout(resolve, 3_300));
  expect(statusReads.get(aliceId)).toBeLessThanOrEqual(2);
  expect(statusReads.get(bobId)).toBeLessThanOrEqual(2);
  approvals.set(aliceId, "approved");
  await vi.waitFor(
    () =>
      expect(
        alice.frames.filter((frame) => frame.method === "notifications/approval_decided"),
      ).toEqual([
        {
          jsonrpc: "2.0",
          method: "notifications/approval_decided",
          params: { approval_id: aliceId, status: "approved" },
        },
      ]),
    { timeout: 5_000 },
  );
  expect(bob.frames.filter((frame) => frame.method === "notifications/approval_decided")).toEqual(
    [],
  );
  approvals.set(bobId, "denied");
  await vi.waitFor(
    () =>
      expect(
        bob.frames.filter((frame) => frame.method === "notifications/approval_decided"),
      ).toEqual([
        {
          jsonrpc: "2.0",
          method: "notifications/approval_decided",
          params: { approval_id: bobId, status: "denied" },
        },
      ]),
    { timeout: 5_000 },
  );
  expect(
    alice.frames.filter((frame) => frame.method === "notifications/approval_decided"),
  ).toHaveLength(1);
}, 15_000);

it("delivers notifications/approval_decided to the originating MCP connection for a real repl vault.grant pending payment over HTTP without consuming the candidate (R2)", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-pay-approval-e2e-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  type PayApprovalState = {
    id: string;
    status: "pending" | "approved" | "denied";
    merchant: string;
    checkoutOrigin: string;
    amountCents: number;
    currency: string;
    cardRef: string;
    operatorPubkey: string;
    jws: string | null;
    sealedCard: string | null;
    peekQueries: string[];
    consumingReads: number;
  };
  const payApprovals = new Map<string, PayApprovalState>();
  let createdCount = 0;

  const apiServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (request.method === "GET" && path === "/v1/pay/config") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ vouchflow_audience: "https://trustysquire.ai" }));
      return;
    }
    if (request.method === "POST" && path === "/v1/pay/approvals") {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const payload = JSON.parse(body) as {
        merchant: string;
        checkout_origin: string;
        amount_cents: number;
        currency: string;
        card_ref: string;
        operator_pubkey: string;
      };
      const id = `pay_e2e_${++createdCount}`;
      payApprovals.set(id, {
        id,
        status: "pending",
        merchant: payload.merchant,
        checkoutOrigin: payload.checkout_origin,
        amountCents: payload.amount_cents,
        currency: payload.currency,
        cardRef: payload.card_ref,
        operatorPubkey: payload.operator_pubkey,
        jws: null,
        sealedCard: null,
        peekQueries: [],
        consumingReads: 0,
      });
      response.writeHead(201, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id,
          nonce: `nonce_${id}`,
          agent: "alice",
          account_binding: "acct_binding_1",
          expires_at: expiresAt,
        }),
      );
      return;
    }
    const getMatch = path.match(/^\/v1\/pay\/approvals\/([^/]+)$/);
    if (request.method === "GET" && getMatch?.[1]) {
      const state = payApprovals.get(getMatch[1]);
      if (!state) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "payment_approval_not_found" }));
        return;
      }
      state.peekQueries.push(url.search);
      if (url.searchParams.get("peek_submission") !== "1") {
        state.consumingReads += 1;
      }
      if (url.searchParams.get("wait_for_submission") === "1") {
        const deadline =
          Date.now() + Math.min(Number(url.searchParams.get("wait_ms") ?? 15_000), 3_000);
        while (state.status === "pending" && state.jws === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: state.id,
          status: state.status,
          merchant: state.merchant,
          checkout_origin: state.checkoutOrigin,
          amount_cents: state.amountCents,
          currency: state.currency,
          nonce: `nonce_${state.id}`,
          card_ref: state.cardRef,
          operator_pubkey: state.operatorPubkey,
          account_binding: "acct_binding_1",
          jws: state.jws,
          sealed_card: state.sealedCard,
          expires_at: expiresAt,
        }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => apiServer.close(() => resolve())));
  const address = apiServer.address();
  if (address === null || typeof address === "string") throw new Error("no API address");

  const createMockDriver = async (): Promise<SquirewrightDriver> => {
    class MockCdpTransport implements CdpTransport {
      private onMsg: ((msg: string) => void) | null = null;
      private onCls: ((err?: Error) => void) | null = null;
      closed = false;

      send(message: string): void {
        const parsed = JSON.parse(message) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof parsed.id !== "number") return;
        let result: Record<string, unknown> = {};
        if (parsed.method === "Target.getTargets") {
          result = {
            targetInfos: [
              {
                targetId: "target_1",
                type: "page",
                url: "https://whitejade.xyz/checkout",
                title: "Checkout",
              },
            ],
          };
        } else if (parsed.method === "Target.attachToTarget") {
          result = { sessionId: `sess_${String(parsed.params?.targetId ?? "1")}` };
        } else if (parsed.method === "Page.getFrameTree") {
          result = {
            frameTree: {
              frame: {
                id: "frame_main",
                url: "https://whitejade.xyz/checkout",
              },
            },
          };
        }
        queueMicrotask(() => {
          if (!this.closed) this.onMsg?.(JSON.stringify({ id: parsed.id, result }));
        });
      }

      onMessage(handler: (message: string) => void): void {
        this.onMsg = handler;
      }

      onClose(handler: (error?: Error) => void): void {
        this.onCls = handler;
      }

      async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.onCls?.();
      }
    }
    const client = new RawCdpClient(new MockCdpTransport());
    let exited = false;
    const launcher: LaunchedSquirewrightChrome = {
      client,
      process: null,
      profileDir: null,
      chromeIdentity: null,
      locale: "en-US",
      timezoneId: "UTC",
      egressGeo: null,
      proxy: null,
      transportKind: "pipe",
      isProcessExited: () => exited,
      close: async () => {
        exited = true;
        await client.close();
      },
    };
    return await SquirewrightDriver.createFromLauncher(launcher);
  };

  const guard = (): SessionGuard => ({
    bind: async () =>
      ({
        account_id: "acct_1",
        agent_session_token: "agent_token",
        api_base_url: `http://127.0.0.1:${address.port}`,
      }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct_1",
  });

  const operator = new OperatorBroker({
    registryBaseUrl: "http://unused.test",
    ceremonyJournalPath: join(root, "journal.sqlite"),
    squirewrightDriverFactory: createMockDriver,
  });
  cleanup.push(async () => await operator.shutdown());

  const listener = await listenSharedMcp(
    operator,
    join(root, ".trusty-squire", "mcp.sock"),
    guard,
  );
  cleanup.push(async () => await listener.close());

  const [alice, bob] = await Promise.all([relay(root, "alice"), relay(root, "bob")]);

  const startPaymentGrant = (client: typeof alice, item: string) =>
    client.call("tools/call", {
      name: "repl",
      arguments: {
        url: "https://whitejade.xyz/checkout",
        ephemeral: true,
        code: `
          const p = await page.handle();
          return await vault.grant({
            kind: "payment",
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            topOrigin: p.origin,
            recipientFrameOrigin: "https://checkout.pci.shopifyinc.com",
            detail: {
              merchant: "whitejade.xyz",
              amountCents: 1200,
              currency: "USD",
              cardId: "card_1",
              item: ${JSON.stringify(item)},
              reason: "Checkout order",
            },
          });
        `,
      },
    });

  const [aliceRes, bobRes] = await Promise.all([
    startPaymentGrant(alice, "Jade Tea"),
    startPaymentGrant(bob, "Ceramic Cup"),
  ]);

  const aliceVal = aliceRes.structuredContent?.value as {
    approved: boolean;
    status: string;
    approvalId: string;
  };
  const bobVal = bobRes.structuredContent?.value as {
    approved: boolean;
    status: string;
    approvalId: string;
  };
  expect(aliceRes.structuredContent?.ok).toBe(true);
  expect(bobRes.structuredContent?.ok).toBe(true);
  expect(aliceVal).toMatchObject({ approved: false, status: "approval_pending" });
  expect(bobVal).toMatchObject({ approved: false, status: "approval_pending" });
  const aliceId = aliceVal.approvalId;
  const bobId = bobVal.approvalId;
  expect(aliceId).not.toBe(bobId);

  // Wait until both non-consuming wait-peek polls are active against the HTTP server.
  await vi.waitFor(
    () => {
      expect(payApprovals.get(aliceId)!.peekQueries.length).toBeGreaterThanOrEqual(1);
      expect(payApprovals.get(bobId)!.peekQueries.length).toBeGreaterThanOrEqual(1);
    },
    { timeout: 5_000 },
  );
  expect(payApprovals.get(aliceId)!.peekQueries[0]).toContain("wait_for_submission=1");
  expect(payApprovals.get(aliceId)!.peekQueries[0]).toContain("peek_submission=1");
  expect(alice.frames.filter((f) => f.method === "notifications/approval_decided")).toEqual([]);
  expect(bob.frames.filter((f) => f.method === "notifications/approval_decided")).toEqual([]);

  // Human approves Alice's payment vouch: server keeps status === "pending" and stores jws + sealed_card.
  const aliceState = payApprovals.get(aliceId)!;
  aliceState.jws = "eyJhbGciOiJFUzI1NiJ9.eyJjb250ZXh0IjoicHVyY2hhc2UifQ.sig";
  aliceState.sealedCard = "sealed_card_ciphertext";

  await vi.waitFor(
    () =>
      expect(alice.frames.filter((f) => f.method === "notifications/approval_decided")).toEqual([
        {
          jsonrpc: "2.0",
          method: "notifications/approval_decided",
          params: { approval_id: aliceId, status: "approved" },
        },
      ]),
    { timeout: 5_000 },
  );
  // Only Alice received the wakeup; candidate was never consumed.
  expect(bob.frames.filter((f) => f.method === "notifications/approval_decided")).toEqual([]);
  expect(aliceState.status).toBe("pending");
  expect(aliceState.consumingReads).toBe(0);

  // Human denies Bob's payment vouch: only Bob receives the denial wakeup.
  payApprovals.get(bobId)!.status = "denied";
  await vi.waitFor(
    () =>
      expect(bob.frames.filter((f) => f.method === "notifications/approval_decided")).toEqual([
        {
          jsonrpc: "2.0",
          method: "notifications/approval_decided",
          params: { approval_id: bobId, status: "denied" },
        },
      ]),
    { timeout: 5_000 },
  );
  expect(alice.frames.filter((f) => f.method === "notifications/approval_decided")).toHaveLength(1);
}, 20_000);
