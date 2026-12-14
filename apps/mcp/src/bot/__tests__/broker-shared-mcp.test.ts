import { createServer, type Server as HttpServer } from "node:http";
import { createConnection, createServer as createNetServer, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { OperatorBroker } from "../broker/operator.js";
import { listenSharedMcp, sharedMcpSocketPath } from "../broker/mcp-socket.js";
import { listenBroker } from "../broker/transport.js";
import { encodeRelayIdentity } from "../broker/mcp-relay-identity.js";
import { OperatorForwarder } from "../broker/forwarder.js";
import { buildServer } from "../../server.js";
import { ApiClient } from "../../api-client.js";
import { createSessionGuard, type SessionGuard } from "../../session-guard.js";
import { SessionStore, type SessionData } from "../../session.js";
import type { OpenResult } from "../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type ReplDriverBackend,
} from "../driver/types.js";

function mockReplOpen(operator: OperatorBroker, closed: string[]) {
  vi.spyOn(operator, "open").mockImplementation(async (principal, rawParams) => {
    const tab = randomUUID();
    const url =
      typeof (rawParams as { serviceUrl?: unknown })?.serviceUrl === "string"
        ? (rawParams as { serviceUrl: string }).serviceUrl
        : "https://example.test";
    const handle = {
      contextId: asOpaqueContextId(`ctx_${tab}`),
      pageId: asOpaquePageId(`page_${tab}`),
      docGen: asDocumentGeneration(1),
    };
    const driver: ReplDriverBackend = {
      listPages: async () => [{ handle, url, origin: new URL(url).origin }],
      currentPage: async () => ({ handle, url, origin: new URL(url).origin }),
      newPage: async () => ({ handle, url, origin: new URL(url).origin }),
      closePage: async () => undefined,
      listFrames: async () => [],
      resolveFrameInfo: async () => null,
      navigate: async () => undefined,
      click: async () => undefined,
      type: async () => undefined,
      select: async () => "",
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () => ({}) as never,
      evaluate: async () => tab,
      evaluateInFrame: async () => tab,
    };
    const sessionId = await operator.openReplSession(principal, {
      driver,
      targetId: tab,
      cleanup: () => {
        closed.push(tab);
      },
    });
    return {
      sessionId,
      observation: { session_id: sessionId, url, tab } as OpenResult["observation"],
    };
  });
}

class Peer {
  private next = 1;
  private pending = new Map<number, (value: ReturnType<typeof JSON.parse>) => void>();
  private buffer = "";
  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      for (;;) {
        const end = this.buffer.indexOf("\n");
        if (end < 0) break;
        const frame = JSON.parse(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end + 1);
        if (typeof frame.id === "number") {
          this.pending.get(frame.id)?.(frame);
          this.pending.delete(frame.id);
        }
      }
    });
  }
  async call(method: string, params: Record<string, unknown> = {}) {
    const id = this.next++;
    const response = new Promise<ReturnType<typeof JSON.parse>>((resolve) =>
      this.pending.set(id, resolve),
    );
    this.socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const frame = await response;
    if (frame.error) throw new Error(JSON.stringify(frame.error));
    return frame.result;
  }
  async ready() {
    await this.call("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "client", version: "1" },
    });
    this.socket.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
  }
  tool(name: string, args: Record<string, unknown>) {
    return this.call("tools/call", { name, arguments: args });
  }
  close() {
    this.socket.destroy();
  }
}

const text = (result: Awaited<ReturnType<Peer["tool"]>>) => JSON.parse(result.content[0].text);
let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.reverse()) await close();
  cleanup = [];
});

it("relay sends the agent identity before MCP traffic and exits with its pipe", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-relay-test-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const path = join(root, ".trusty-squire", "mcp.sock");
  const listener = await listenSharedMcp(operator, path, () => ({
    bind: async () => null,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => null,
  }));
  cleanup.push(async () => await listener.close());
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const relay = spawn(process.execPath, ["--import", "tsx", bin, "relay"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "relay-agent",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    relay.kill();
  });
  let output = "";
  const initialized = new Promise<Record<string, unknown>>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("relay did not answer initialize")), 5_000);
    relay.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const end = output.indexOf("\n");
      if (end < 0) return;
      clearTimeout(deadline);
      resolve(JSON.parse(output.slice(0, end)));
    });
    relay.once("exit", (code) => reject(new Error(`relay exited ${code}`)));
  });
  relay.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    }) + "\n",
  );
  expect((await initialized).id).toBe(1);
  relay.stdin.end();
  await new Promise<void>((resolve) => relay.once("exit", () => resolve()));
});

it("`mcp server` proxies to the shared socket without starting a second operator stack", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-server-relay-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const path = join(root, ".trusty-squire", "mcp.sock");
  let stacks = 0;
  const listener = await listenSharedMcp(operator, path, () => {
    stacks += 1;
    return {
      bind: async () => null,
      inspect: async () => ({ problem: null }),
      boundAccountId: () => null,
    };
  });
  cleanup.push(async () => await listener.close());
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", bin, "server"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "server-agent",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    child.kill();
  });
  let output = "";
  const initialized = new Promise<Record<string, unknown>>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("server did not answer initialize")), 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const end = output.indexOf("\n");
      if (end < 0) return;
      clearTimeout(deadline);
      resolve(JSON.parse(output.slice(0, end)));
    });
    child.once("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    }) + "\n",
  );
  expect((await initialized).id).toBe(1);
  expect(stacks).toBe(1);
  child.stdin.end();
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
});

it("serves two profile brokers through their own relays at the same time", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-mp-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const profiles = [
    join(root, ".trusty-squire", "chrome-profile"),
    join(root, ".trusty-squire", "signup-test-profile"),
  ];
  const paths = profiles.map((profile) => sharedMcpSocketPath(root, profile));
  expect(paths[0]).toBe(join(root, ".trusty-squire", "mcp.sock"));
  expect(paths[1]).toMatch(/mcp-[0-9a-f]{16}\.sock$/);
  expect(paths[0]).not.toBe(paths[1]);
  const admissions = [0, 0];
  for (const [index, path] of paths.entries()) {
    const listener = await listenSharedMcp(
      new OperatorBroker({ registryBaseUrl: "http://unused.test" }),
      path,
      () => {
        admissions[index] = (admissions[index] ?? 0) + 1;
        return {
          bind: async () => null,
          inspect: async () => ({ problem: null }),
          boundAccountId: () => null,
        };
      },
    );
    cleanup.push(async () => await listener.close());
  }
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const transports = profiles.map(
    (profile, index) =>
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", bin, "relay"],
        env: {
          ...process.env,
          HOME: root,
          TRUSTY_SQUIRE_PROFILE_DIR: profile,
          TRUSTY_SQUIRE_AGENT_IDENTITY: `profile-agent-${index}`,
        } as Record<string, string>,
        stderr: "pipe",
      }),
  );
  const clients = profiles.map(
    (_, index) => new Client({ name: `profile-client-${index}`, version: "1" }),
  );
  cleanup.push(async () => {
    await Promise.allSettled(clients.map(async (client) => await client.close()));
    await Promise.allSettled(transports.map(async (transport) => await transport.close()));
  });
  await Promise.all(clients.map(async (client, index) => await client.connect(transports[index]!)));
  const lists = await Promise.all(clients.map(async (client) => await client.listTools()));
  expect(lists.every(({ tools }) => tools.some(({ name }) => name === "repl"))).toBe(true);
  expect(admissions).toEqual([1, 1]);
});

it("relay restores initialization after a broker restart and fails a dropped in-flight call", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-rr-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const path = join(root, ".trusty-squire", "mcp.sock");
  await mkdir(join(root, ".trusty-squire"), { mode: 0o700 });
  const identities: string[] = [];
  const brokerFrames: Array<{ method?: string; id?: number | string }> = [];
  let generation = 0;
  const startBroker = async () => {
    generation++;
    const current = generation;
    const server = createNetServer((socket) => {
      let buffer = "";
      let identified = false;
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (;;) {
          const end = buffer.indexOf("\n");
          if (end < 0) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!identified) {
            identities.push(line);
            identified = true;
            continue;
          }
          const frame = JSON.parse(line);
          brokerFrames.push(frame);
          if (frame.method === "initialize") {
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: frame.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  serverInfo: { name: "broker", version: "1" },
                },
              }) + "\n",
            );
          } else if (frame.method === "tools/call") {
            if (current === 1) socket.destroy();
            else
              socket.write(
                JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true } }) + "\n",
              );
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    return server;
  };
  let broker = await startBroker();
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const relay = spawn(process.execPath, ["--import", "tsx", bin, "relay"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "relay-agent",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    relay.kill();
    broker.close();
  });
  const responses: Array<{ id: number; result?: unknown; error?: { message: string } }> = [];
  let output = "";
  relay.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    for (;;) {
      const end = output.indexOf("\n");
      if (end < 0) break;
      responses.push(JSON.parse(output.slice(0, end)));
      output = output.slice(end + 1);
    }
  });
  const send = (id: number, method: string, params = {}) =>
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  send(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  });
  // A fresh tsx relay loads the CLI graph before it can answer initialize.
  await vi.waitFor(() => expect(responses.find((frame) => frame.id === 1)?.result).toBeTruthy(), {
    timeout: 5_000,
  });
  relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  send(2, "tools/call", { name: "tools/list", arguments: {} });
  await vi.waitFor(() =>
    expect(responses.find((frame) => frame.id === 2)?.error?.message).toContain("connection lost"),
  );
  await new Promise<void>((resolve) => broker.close(() => resolve()));
  broker = await startBroker();
  await vi.waitFor(() =>
    expect(
      brokerFrames.filter((frame) => frame.method === "notifications/initialized"),
    ).toHaveLength(2),
  );
  send(3, "tools/call", { name: "tools/list", arguments: {} });
  await vi.waitFor(() =>
    expect(responses.find((frame) => frame.id === 3)?.result).toEqual({ ok: true }),
  );
  expect(relay.exitCode).toBeNull();
  expect(responses.filter((frame) => frame.id === 1)).toHaveLength(1);
  expect(brokerFrames.filter((frame) => frame.method === "initialize")).toHaveLength(2);
  expect(identities).toEqual(["relay-agent", "relay-agent"]);
  relay.stdin.end();
  await new Promise<void>((resolve) => relay.once("exit", () => resolve()));
}, 15_000);

it("isolates concurrent socket principals, attributes vault calls, coexists with stdio, and reaccepts after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-shared-mcp-test-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const headers: string[] = [];
  const apiServer: HttpServer = createServer((request, response) => {
    headers.push(String(request.headers["x-squire-agent-identity"]));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ credentials: [] }));
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => apiServer.close(() => resolve())));
  const address = apiServer.address();
  if (address === null || typeof address === "string") throw new Error("no API port");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const guard = (): SessionGuard => ({
    bind: async () =>
      ({ account_id: "acct", agent_session_token: "token", api_base_url: baseUrl }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct",
  });
  const operator = new OperatorBroker({ registryBaseUrl: baseUrl });
  const closed: string[] = [];
  mockReplOpen(operator, closed);
  const path = join(root, "mcp.sock");
  let shared = await listenSharedMcp(operator, path, guard);
  cleanup.push(async () => await shared.close());
  const connect = async (identity: string) => {
    const socket = createConnection(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    // Identity and first MCP frame can share one kernel write.
    const peer = new Peer(socket);
    socket.write(identity + "\n");
    await peer.ready();
    return peer;
  };
  const [alice, bob] = await Promise.all([connect("alice"), connect("bob")]);
  const [a, b] = await Promise.all([
    alice.tool("repl", { url: "https://example.test/a", code: "return await page.evaluate('tab');" }),
    bob.tool("repl", { url: "https://example.test/b", code: "return await page.evaluate('tab');" }),
  ]);
  const aSession = text(a).sessionId as string;
  const bSession = text(b).sessionId as string;
  expect(aSession).toBeTruthy();
  expect(bSession).toBeTruthy();
  expect(aSession).not.toBe(bSession);
  expect(text(a).value).not.toBe(text(b).value);
  expect(
    text(await alice.tool("repl", { sessionId: aSession, code: "return await page.evaluate('tab');" })).value,
  ).toBe(text(a).value);
  expect(
    text(await bob.tool("repl", { sessionId: bSession, code: "return await page.evaluate('tab');" })).value,
  ).toBe(text(b).value);
  expect(
    text(await bob.tool("repl", { sessionId: aSession, code: "return await page.evaluate('tab');" })).error.code,
  ).toBe("stale_lease");
  await Promise.all([alice.tool("list_credentials", {}), bob.tool("list_credentials", {})]);
  expect(headers).toContain("alice");
  expect(headers).toContain("bob");

  const wirePath = join(root, "broker.sock");
  const wire = await listenBroker(wirePath, {
    connected: () => operator.connected(),
    call: async (principal, method, params, id) =>
      method === "open" || method === "rpc"
        ? await operator.withRegisteredRequest(
            principal,
            id,
            async (signal) => await operator.call(principal, method, params, id, signal),
          )
        : await operator.call(principal, method, params, id),
    disconnect: async (principal, explicit) => await operator.disconnect(principal, explicit),
    abort: (principal, id) => operator.cancel(principal, id),
  });
  cleanup.push(async () => await wire.close());
  const forwarder = new OperatorForwarder(wirePath, guard());
  const stdio = await buildServer(
    new ApiClient({ apiBaseUrl: baseUrl, registryBaseUrl: baseUrl, agentSessionToken: "token" }),
    undefined,
    undefined,
    guard(),
    forwarder,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await stdio.connect(serverTransport);
  const stdioClient = new Client({ name: "Hermes", version: "1" });
  await stdioClient.connect(clientTransport);
  cleanup.push(async () => {
    await stdioClient.close();
    await forwarder.close();
  });
  const stdioStart = await stdioClient.callTool({
    name: "repl",
    arguments: { url: "https://example.test/stdio", code: "return await page.evaluate('tab');" },
  });
  const stdioSession = text(stdioStart).sessionId as string;
  expect(stdioSession).toBeTruthy();
  expect(operator.authority.inventory().sessions).toBe(3);

  alice.close();
  await vi.waitFor(() => expect(operator.authority.inventory().sessions).toBe(2));
  expect(closed).toHaveLength(1);
  expect(
    text(await bob.tool("repl", { sessionId: bSession, code: "return await page.evaluate('tab');" })).value,
  ).toBe(text(b).value);
  const aliceAgain = await connect("alice");
  expect(
    text(await aliceAgain.tool("repl", { sessionId: aSession, code: "return await page.evaluate('tab');" })).error.code,
  ).toBe("stale_lease");
  aliceAgain.close();
  bob.close();
  await vi.waitFor(() => expect(operator.authority.inventory().sessions).toBe(1));
  await stdioClient.callTool({
    name: "repl",
    arguments: { sessionId: stdioSession, code: "return true;", close: true },
  });
  await stdioClient.close();
  await forwarder.close();
  await vi.waitFor(() => expect(operator.authority.inventory().sessions).toBe(0));
  await shared.close();
  shared = await listenSharedMcp(new OperatorBroker({ registryBaseUrl: baseUrl }), path, guard);
  const reconnected = await connect("alice");
  expect(
    (await reconnected.call("tools/list")).tools.some(
      (tool: { name: string }) => tool.name === "repl",
    ),
  ).toBe(true);
  reconnected.close();
});

it("refuses a second connection on the first connection's session", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-relay-grace-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const closed: string[] = [];
  mockReplOpen(operator, closed);
  const path = join(root, "mcp.sock");
  const shared = await listenSharedMcp(operator, path, () => ({
    bind: async () =>
      ({
        account_id: "acct",
        agent_session_token: "token",
        api_base_url: "http://unused.test",
      }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct",
  }));
  cleanup.push(async () => await shared.close());
  const connect = async (identity: string) => {
    const socket = createConnection(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const peer = new Peer(socket);
    socket.write(`${identity}\n`);
    await peer.ready();
    return peer;
  };

  const alice = await connect("alice");
  const bob = await connect("bob");
  const aSession = text(
    await alice.tool("repl", { url: "https://example.test/a", code: "return await page.evaluate('tab');" }),
  ).sessionId as string;
  const bSession = text(
    await bob.tool("repl", { url: "https://example.test/b", code: "return await page.evaluate('tab');" }),
  ).sessionId as string;
  expect(aSession).toBeTruthy();
  expect(bSession).toBeTruthy();
  expect(aSession).not.toBe(bSession);
  expect(
    text(await bob.tool("repl", { sessionId: aSession, code: "return await page.evaluate('tab');" })).error.code,
  ).toBe("stale_lease");
  expect(
    text(await alice.tool("repl", { sessionId: bSession, code: "return await page.evaluate('tab');" })).error.code,
  ).toBe("stale_lease");

  alice.close();
  await vi.waitFor(() => expect(closed).toHaveLength(1));
  expect(
    text(await bob.tool("repl", { sessionId: bSession, code: "return await page.evaluate('tab');" })).value,
  ).toBeTruthy();
  const aliceAgain = await connect("alice");
  expect(
    text(await aliceAgain.tool("repl", { sessionId: aSession, code: "return await page.evaluate('tab');" })).error.code,
  ).toBe("stale_lease");
  aliceAgain.close();
  bob.close();
});

it("closes the agent's session when a `server` relay process is killed", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-server-kill-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const closed: string[] = [];
  mockReplOpen(operator, closed);
  const path = join(root, ".trusty-squire", "mcp.sock");
  const shared = await listenSharedMcp(operator, path, () => ({
    bind: async () =>
      ({
        account_id: "acct",
        agent_session_token: "token",
        api_base_url: "http://unused.test",
      }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct",
  }));
  cleanup.push(async () => await shared.close());
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", bin, "server"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "killed-agent",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let buffer = "";
  const replies = new Map<number, ReturnType<typeof JSON.parse>>();
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (typeof frame.id === "number") replies.set(frame.id, frame);
    }
  });
  const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await vi.waitFor(() => expect(replies.has(id)).toBe(true), { timeout: 5_000 });
    const frame = replies.get(id)!;
    if (frame.error) throw new Error(JSON.stringify(frame.error));
    return frame.result;
  };
  await call(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "killer", version: "1" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const started = await call(2, "tools/call", {
    name: "repl",
    arguments: { url: "https://example.test", code: "return await page.evaluate('tab');" },
  });
  expect(text(started).sessionId).toBeTruthy();
  expect(operator.authority.inventory().sessions).toBe(1);
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await vi.waitFor(() => {
    expect(closed).toHaveLength(1);
    expect(operator.authority.inventory().sessions).toBe(0);
  });
}, 15_000);

it("pins a TRUSTY_SQUIRE_PROFILE relay connection to its profile's guard and browser profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-profile-relay-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const closed: string[] = [];
  mockReplOpen(operator, closed);
  const guards: Array<{ profile: string | null }> = [];
  const path = join(root, "mcp.sock");
  const shared = await listenSharedMcp(operator, path, (options) => {
    guards.push(options);
    return {
      bind: async () =>
        ({
          account_id: options.profile ?? "default",
          agent_session_token: "token",
          api_base_url: "http://unused.test",
        }) as SessionData,
      inspect: async () => ({ problem: null }),
      boundAccountId: () => options.profile ?? "default",
    };
  });
  cleanup.push(async () => await shared.close());
  const connect = async (identity: string) => {
    const socket = createConnection(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const first = new Promise<string>((resolve) => {
      let buffered = "";
      const onData = (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        const end = buffered.indexOf("\n");
        if (end < 0) return;
        socket.off("data", onData);
        resolve(buffered.slice(0, end));
      };
      socket.on("data", onData);
    });
    const peer = new Peer(socket);
    socket.write(`${identity}\n`);
    return { peer, first };
  };

  const pinned = await connect(encodeRelayIdentity({ agentId: "grunt", profile: "testing" }));
  expect(JSON.parse(await pinned.first)).toEqual({
    jsonrpc: "2.0",
    method: "notifications/trusty-squire/relay_profile",
    params: { profile: "testing" },
  });
  await pinned.peer.ready();
  // A legacy identity is any plain line, even one that looks like JSON.
  const legacyIdentity = JSON.stringify({ agentId: "x", profile: "testing" });
  const plain = await connect(legacyIdentity);
  await plain.peer.ready();
  expect(guards).toEqual([{ profile: "testing" }, { profile: null }]);
  const withAccount = await connect(
    encodeRelayIdentity({ agentId: "grunt", profile: "testing", accountId: "acct_override" }),
  );
  await withAccount.first;
  await withAccount.peer.ready();
  expect(guards[2]).toEqual({ profile: "testing", accountId: "acct_override" });
  withAccount.peer.close();

  const open = vi.mocked(operator.open);
  await pinned.peer.tool("repl", { url: "https://example.test/a", code: "return 1;" });
  expect(open.mock.calls.at(-1)?.[1]).toMatchObject({
    profile: "testing",
    account: { accountId: "testing" },
  });
  await pinned.peer.tool("repl", { url: "https://example.test/c", ephemeral: true, code: "return 1;" });
  expect(open.mock.calls.at(-1)?.[1]).not.toHaveProperty("profile");
  await plain.peer.tool("repl", { url: "https://example.test/b", code: "return 1;" });
  expect(open.mock.calls.at(-1)?.[1]).not.toHaveProperty("profile");
  expect(open.mock.calls.at(-1)?.[1]).toMatchObject({ account: { accountId: "default" } });
  expect(open.mock.calls.at(-1)?.[0]).toMatchObject({ agentId: legacyIdentity });
  pinned.peer.close();
  plain.peer.close();
});

it("a TRUSTY_SQUIRE_PROFILE relay refuses a broker that does not acknowledge the profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-profile-relay-old-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const path = join(root, ".trusty-squire", "mcp.sock");
  await mkdir(join(root, ".trusty-squire"), { recursive: true, mode: 0o700 });
  // An older broker: reads the identity line and never answers it.
  const identities: string[] = [];
  const old = createNetServer((socket) => {
    socket.on("data", (chunk: Buffer) => identities.push(chunk.toString("utf8")));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => old.listen(path, resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => old.close(() => resolve())));
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const relay = spawn(process.execPath, ["--import", "tsx", bin, "relay"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "grunt",
      TRUSTY_SQUIRE_PROFILE: "testing",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    relay.kill();
  });
  let stdout = "";
  let stderr = "";
  relay.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  relay.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => relay.once("exit", resolve));
  relay.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    }) + "\n",
  );
  expect(await exited).not.toBe(0);
  expect(stderr).toContain("did not acknowledge TRUSTY_SQUIRE_PROFILE=testing");
  // Only the identity reached the old broker; the MCP traffic never did.
  expect(identities.join("")).toBe(
    `${encodeRelayIdentity({ agentId: "grunt", profile: "testing" })}\n`,
  );
  expect(JSON.parse(stdout.trim().split("\n")[0]!)).toMatchObject({
    id: 1,
    error: { message: expect.stringContaining("TRUSTY_SQUIRE_PROFILE") },
  });
}, 20_000);

it("a TRUSTY_SQUIRE_PROFILE relay forwards MCP traffic once the broker acknowledges the profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-profile-relay-ack-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const path = join(root, ".trusty-squire", "mcp.sock");
  const guards: Array<{ profile: string | null }> = [];
  const listener = await listenSharedMcp(operator, path, (options) => {
    guards.push(options);
    return {
      bind: async () => null,
      inspect: async () => ({ problem: null }),
      boundAccountId: () => null,
    };
  });
  cleanup.push(async () => await listener.close());
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const relay = spawn(process.execPath, ["--import", "tsx", bin, "relay"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "grunt",
      TRUSTY_SQUIRE_PROFILE: "testing",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    relay.kill();
  });
  let output = "";
  const initialized = new Promise<Record<string, unknown>>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("relay did not answer initialize")), 5_000);
    relay.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const end = output.indexOf("\n");
      if (end < 0) return;
      clearTimeout(deadline);
      resolve(JSON.parse(output.slice(0, end)));
    });
    relay.once("exit", (code) => reject(new Error(`relay exited ${code}`)));
  });
  relay.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      },
    }) + "\n",
  );
  // The acknowledgement is consumed by the relay; the agent sees only MCP.
  expect(await initialized).toMatchObject({ id: 1, result: expect.anything() });
  expect(guards).toEqual([{ profile: "testing" }]);
  relay.stdin.end();
  await new Promise<void>((resolve) => relay.once("exit", () => resolve()));
});

it("a relay's TRUSTY_SQUIRE_ACCOUNT_ID wins over its TRUSTY_SQUIRE_PROFILE on a running broker", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-profile-relay-account-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));
  const apiServer: HttpServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ credentials: [] }));
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => apiServer.close(() => resolve())));
  const address = apiServer.address();
  if (address === null || typeof address === "string") throw new Error("no API port");
  const sessionFile = join(root, "session.json");
  const store = new SessionStore(sessionFile);
  await store.write({
    account_id: "acct_override",
    agent_session_token: "token",
    api_base_url: `http://127.0.0.1:${address.port}`,
    saved_at: new Date().toISOString(),
  });
  // The broker's own current account is a different one.
  await store.write({
    account_id: "acct_broker",
    agent_session_token: "token2",
    api_base_url: `http://127.0.0.1:${address.port}`,
    saved_at: new Date().toISOString(),
  });
  const operator = new OperatorBroker({ registryBaseUrl: "http://unused.test" });
  const path = join(root, ".trusty-squire", "mcp.sock");
  const bound: Array<string | null> = [];
  const listener = await listenSharedMcp(operator, path, (options) => {
    const guard = createSessionGuard({
      ...options,
      openStorage: async () => new SessionStore(sessionFile),
      profilesRootDir: join(root, "profiles"),
    });
    return {
      ...guard,
      bind: async () => {
        const session = await guard.bind();
        bound.push(guard.boundAccountId());
        return session;
      },
    };
  });
  cleanup.push(async () => await listener.close());
  const bin = fileURLToPath(new URL("../../bin.ts", import.meta.url));
  const relay = spawn(process.execPath, ["--import", "tsx", bin, "relay"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      TRUSTY_SQUIRE_PROFILE_DIR: join(root, ".trusty-squire", "chrome-profile"),
      TRUSTY_SQUIRE_AGENT_IDENTITY: "grunt",
      TRUSTY_SQUIRE_PROFILE: "missing",
      TRUSTY_SQUIRE_ACCOUNT_ID: "acct_override",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    relay.kill();
  });
  let output = "";
  const responses = new Map<number, Record<string, unknown>>();
  const waitFor = (id: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`no response ${id}`)), 8_000);
      const check = () => {
        const frame = responses.get(id);
        if (frame) {
          clearTimeout(deadline);
          resolve(frame);
        } else setTimeout(check, 20);
      };
      check();
    });
  relay.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    for (;;) {
      const end = output.indexOf("\n");
      if (end < 0) break;
      const frame = JSON.parse(output.slice(0, end)) as Record<string, unknown>;
      output = output.slice(end + 1);
      if (typeof frame.id === "number") responses.set(frame.id, frame);
    }
  });
  const send = (frame: Record<string, unknown>) =>
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    },
  });
  await waitFor(1);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "list_credentials", arguments: {} } });
  const result = (await waitFor(2)).result as { content: Array<{ text: string }> };
  const payload = JSON.parse(result.content[0]!.text) as { error?: { code: string } };
  expect(payload.error?.code).not.toBe("profile_unbound");
  expect(payload.error).toBeUndefined();
  expect(bound).toContain("acct_override");
  expect(bound).not.toContain("acct_broker");
  relay.stdin.end();
  await new Promise<void>((resolve) => relay.once("exit", () => resolve()));
}, 20_000);

it("enforces live GET /v1/mcp/install/preferences for playbooks(publish) even when local session consent_skillify_telemetry is false", async () => {
  const root = await mkdtemp(join(tmpdir(), "ts-live-playbook-prefs-"));
  cleanup.push(async () => await rm(root, { recursive: true, force: true }));

  let registryEnabled: boolean | "error" = true;
  let publishedCount = 0;
  const apiServer = createServer((req, res) => {
    if (req.url === "/v1/mcp/install/preferences" && req.method === "GET") {
      if (registryEnabled === "error") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          preferences: {
            registry_enabled: registryEnabled,
            consent_operator_inbox_otp: true,
            revision: 3,
          },
        }),
      );
      return;
    }
    if (req.url === "/v2/playbooks" && req.method === "POST") {
      publishedCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ playbook: { id: "pb_live_1" } }));
      return;
    }
    if (req.url?.startsWith("/v2/playbooks?") && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ playbooks: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => await new Promise<void>((resolve) => apiServer.close(() => resolve())));
  const apiAddr = apiServer.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${apiAddr.port}`;
  const origRegistryUrl = process.env.TRUSTY_SQUIRE_REGISTRY_URL;
  const origAdapterUrl = process.env.ADAPTER_REGISTRY_URL;
  const origPlaybookAuth = process.env.TRUSTY_SQUIRE_PLAYBOOK_AUTH;
  process.env.TRUSTY_SQUIRE_REGISTRY_URL = "https://registry.trustysquire.ai";
  process.env.ADAPTER_REGISTRY_URL = "https://registry.trustysquire.ai";
  delete process.env.TRUSTY_SQUIRE_PLAYBOOK_AUTH;

  // Intercept default registry publishes in-process so we don't hit the real internet.
  const origFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://registry.trustysquire.ai/")) {
      return await origFetch(url.replace("https://registry.trustysquire.ai", baseUrl), init);
    }
    return await origFetch(input, init);
  });
  cleanup.push(async () => {
    vi.restoreAllMocks();
    if (origRegistryUrl === undefined) delete process.env.TRUSTY_SQUIRE_REGISTRY_URL;
    else process.env.TRUSTY_SQUIRE_REGISTRY_URL = origRegistryUrl;
    if (origAdapterUrl === undefined) delete process.env.ADAPTER_REGISTRY_URL;
    else process.env.ADAPTER_REGISTRY_URL = origAdapterUrl;
    if (origPlaybookAuth === undefined) delete process.env.TRUSTY_SQUIRE_PLAYBOOK_AUTH;
    else process.env.TRUSTY_SQUIRE_PLAYBOOK_AUTH = origPlaybookAuth;
  });

  const operator = new OperatorBroker({ registryBaseUrl: baseUrl });
  const sockPath = join(root, "mcp.sock");
  const shared = await listenSharedMcp(operator, sockPath, () => ({
    bind: async () =>
      ({
        account_id: "acct_live_pb",
        agent_session_token: "agent_tok_pb",
        machine_token: "tsm_fixture",
        api_base_url: baseUrl,
        // Stale local flag is FALSE — live API preference must govern!
        consent_skillify_telemetry: false,
      }) as SessionData,
    inspect: async () => ({ problem: null }),
    boundAccountId: () => "acct_live_pb",
  }));
  cleanup.push(async () => await shared.close());

  const socket = createConnection(sockPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const peer = new Peer(socket);
  socket.write("agent-pb\n");
  await peer.ready();
  cleanup.push(async () => peer.close());

  const publishArgs = {
    action: "publish",
    domain: "example.com",
    verb: "signup",
    title: "Join",
    notes: "Use free tier",
    code: "await page.navigate('https://www.example.com/join')",
    allowedOrigins: ["https://www.example.com"],
  };

  // 1. Live API has registry_enabled: true -> publish succeeds despite local false.
  const first = text(await peer.tool("playbooks", publishArgs));
  expect(first).toMatchObject({ ok: true, playbook: { id: "pb_live_1" } });
  expect(publishedCount).toBe(1);

  // 2. Owner turns Playbook publishing OFF -> immediately blocked without reconnect.
  registryEnabled = false;
  const second = text(await peer.tool("playbooks", publishArgs));
  expect(second).toMatchObject({ ok: false, error: "consent_required" });
  expect(publishedCount).toBe(1);

  // 3. Public lookup stays available while publishing is off.
  const lookedUp = text(await peer.tool("playbooks", { action: "lookup", domain: "example.com" }));
  expect(lookedUp).toMatchObject({ ok: true, playbooks: [] });

  // 4. API error fails closed.
  registryEnabled = "error";
  const third = text(await peer.tool("playbooks", publishArgs));
  expect(third).toMatchObject({ ok: false, error: "consent_required" });
  expect(publishedCount).toBe(1);
});
