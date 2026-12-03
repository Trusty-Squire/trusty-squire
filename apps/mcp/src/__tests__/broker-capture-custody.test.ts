import type * as SessionLifecycle from "../bot/session/lifecycle.js";
import { fixtureBrokerForwarder } from "./fixture-broker-forwarder.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type * as ProvisionSession from "../bot/provision-session.js";
import type { ApiClient } from "../api-client.js";
import { markOperatorMutationDispatchAttempted } from "../bot/request-cancellation.js";
const session = vi.hoisted(() => ({
  secretSlots: new Map(),
  signupIdentifier: "fixture@example.test",
  browser: { brokerTargetId: async () => "fixture-target", isConnected: () => true },
  pendingThreeDs: null,
  actionTrace: [],
}));
vi.mock("../bot/session/lifecycle.js", async (original) => ({
  ...(await original<typeof SessionLifecycle>()),
  sessionForCall: () => session,
  googleSessionGateForSession: async () => ({ ok: true }),
  withProvisionSessionCall: async (_id: string, call: () => Promise<unknown>) => await call(),
}));
const state = vi.hoisted(() => ({
  action: vi.fn(),
  capture: vi.fn(),
  binding: vi.fn(),
  verify: vi.fn(),
}));
vi.mock("../bot/provision-session.js", async (original) => ({
  ...(await original<typeof ProvisionSession>()),
  withProvisionSessionCall: async (_id: string, call: () => Promise<unknown>) => await call(),
  act: state.action,
  extractDocumentBinding: state.binding,
  verifyCaptureDocumentForSession: state.verify,
  captureCredentialSource: state.capture,
  extractCredentials: async () => ({
    url: "https://app.example.test/keys",
    credentials: { api_key: "fixture-secret" },
  }),
  observedHostsForSession: () => ["example.test"],
  currentProvisionUrl: () => "https://app.example.test/keys",
  finishProvisionSessionWithPreparation: async (
    _sessionId: string,
    prepare: () => Promise<unknown>,
  ) => ({
    finish: {
      session_id: _sessionId,
      operation_id: "fixture-finish",
      execution: "completed",
      mutation: "not_dispatched",
      cleanup: "closed",
      closed: true,
      url: "https://example.test/",
    },
    prepared: await prepare(),
  }),
}));
import { BrokerClient } from "../bot/broker/transport.js";
import { stashSecretSlot } from "../bot/session/slots.js";
import { buildServer } from "../server.js";

it("keeps ordinary actions and vaulting usable while a capture is unresolved", async () => {
  const root = await mkdtemp(join(tmpdir(), "broker-capture-"));
  state.action.mockImplementation(async () => {
    await markOperatorMutationDispatchAttempted();
    return { done: true };
  });
  state.capture.mockResolvedValue({ candidate_count: 1, value: "fixture-secret" });
  const storeCredential = vi
    .fn()
    .mockRejectedValueOnce(new Error("storage lost"))
    .mockResolvedValue({
      reference: "vault://new",
      service: "Example",
      label: "fresh",
      field_names: ["value"],
      allowed_hosts: ["example.test"],
      created_at: new Date().toISOString(),
      updated: false,
    });
  const api = {
    setRequestingAgent: vi.fn(),
    storeCredential,
  } as unknown as ApiClient;
  const fixture = await fixtureBrokerForwarder(root, api, "session");
  const { forwarder, sessionId } = fixture;
  const server = await buildServer(api, undefined, undefined, undefined, forwarder);
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  await server.connect(peer);
  const client = new Client({ name: "capture-test", version: "1" });
  await client.connect(transport);
  const capture = { store: { service: "Example", label: "fresh" }, source: { role: "code" } };
  try {
    const first = await client.callTool({
      name: "operate_click",
      arguments: { session_id: sessionId, ref: "@create", capture, deliverCredentials: true },
    });
    expect(first.structuredContent).toMatchObject({ stored: false, retry: "extract_only" });
    const content = first.structuredContent as Record<string, unknown>;
    expect(typeof content.write_id).toBe("string");
    const write_id = content.write_id;
    // An unresolved capture must not wedge unrelated actions: a plain click
    // (no capture) proceeds while the write_id retry stays available.
    const ordinary = await client.callTool({
      name: "operate_click",
      arguments: { session_id: sessionId, ref: "@other" },
    });
    expect(ordinary.isError).not.toBe(true);
    // No custody fence: a repeated vaulting attempt proceeds like any other
    // capture and vaults through the resolved store.
    const repeated = await client.callTool({
      name: "operate_click",
      arguments: { session_id: sessionId, ref: "@create", capture, deliverCredentials: true },
    });
    expect(repeated.isError).not.toBe(true);
    expect(repeated.structuredContent).toMatchObject({ stored: true });
    expect(state.action).toHaveBeenCalledTimes(3); // first capture click + ordinary + repeated
    expect(storeCredential).toHaveBeenCalledTimes(2);
    const read = await client.callTool({
      name: "operate_extract",
      arguments: { session_id: sessionId },
    });
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    expect(read.structuredContent).toMatchObject({ credentials: { api_key: "fixture-secret" } });
    expect(storeCredential).toHaveBeenCalledTimes(2);
    const recovered = await client.callTool({
      name: "operate_extract",
      arguments: { session_id: sessionId, capture: { ...capture, write_id } },
    });
    expect(recovered.structuredContent).toMatchObject({ stored: true });
    // Store #1 = original capture (rejected, recovered later); #2 = the repeated
    // capture's own write; #3 = the write_id recovery of the original.
    const storeWriteIds = storeCredential.mock.calls.map(([input]) => input.write_id);
    expect(storeWriteIds[0]).toBe(write_id);
    expect(storeWriteIds[1]).not.toBe(write_id);
    expect(storeWriteIds[2]).toBe(write_id);
    expect(state.action).toHaveBeenCalledTimes(3);
    // The removed combined finish returns migration guidance without another
    // vault write or a session teardown.
    const finish = await client.callTool({
      name: "operate_finish",
      arguments: { session_id: sessionId, outcome: "credentials", store: { service: "Example" } },
    });
    expect(finish.isError).toBe(true);
    expect(JSON.stringify(finish)).toContain("operate_extract");
    expect(storeCredential).toHaveBeenCalledTimes(3);
    const stored = await client.callTool({
      name: "operate_extract",
      arguments: { session_id: sessionId, store: capture.store, deliverCredentials: true },
    });
    expect(stored.structuredContent).toMatchObject({
      stored_credential: { reference: "vault://new" },
    });
    const prepared = await client.callTool({
      name: "operate_login",
      arguments: { session_id: sessionId, action: "prepare_signup" },
    });
    expect(prepared.isError).not.toBe(true);
    const login = await client.callTool({
      name: "operate_login",
      arguments: {
        session_id: sessionId,
        action: "store_signup",
        service: "Example",
        login_hosts: ["example.test"],
        deliverCredentials: true,
      },
    });
    expect(login.structuredContent).toMatchObject({ reference: "vault://new" });
    const loginFields = storeCredential.mock.calls.at(-1)?.[0].fields;
    expect(loginFields).toMatchObject({
      login: "fixture@example.test",
      password: expect.any(String),
    });
    for (const response of [repeated, recovered, stored, login]) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain("delivered_credentials");
      expect(serialized).not.toContain("fixture-secret");
      expect(serialized).not.toContain(loginFields.password);
    }
  } finally {
    await client.close();
    await server.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("pins custody across commands and delivers only the current signup pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "manual-custody-"));
  const storeCredential = vi.fn();
  const browserFillCredential = vi
    .fn()
    .mockResolvedValue({ reference: "vault://fixture", encrypted_fields: {} });
  const api = {
    setRequestingAgent: vi.fn(),
    storeCredential,
    browserFillCredential,
  } as unknown as ApiClient;
  const fixture = await fixtureBrokerForwarder(root, api, "manual", { deliverCredentials: true });
  const client = await BrokerClient.connect(fixture.socket);
  const invoke = (name: string, args: Record<string, unknown>) =>
    fixture.forwarder.invoke(name, { ...args, session_id: fixture.sessionId });
  const login = { service: "fixture", login_hosts: ["example.test"] };
  try {
    const hosted = (await client.call("open", { serviceUrl: "https://example.test" })) as {
      sessionId: string;
    };
    const account = {
      accountId: "fixture",
      agentSessionToken: "fixture",
      apiBaseUrl: "http://unused.test",
    };
    const loadSaved = { action: "load_saved", reference: "vault://fixture", fields: ["password"] };
    await expect(
      client.call("command", {
        sessionId: hosted.sessionId,
        name: "operate_login",
        account,
        args: { ...loadSaved, session_id: hosted.sessionId },
      }),
    ).resolves.toMatchObject({ result: { slots: {} } });
    await expect(
      client.call("command", {
        sessionId: hosted.sessionId,
        name: "operate_extract",
        args: { session_id: hosted.sessionId, store: { service: "fixture" } },
        deliverCredentials: true,
      }),
    ).rejects.toThrow(/delivery/);
    await expect(
      invoke("operate_login", {
        action: "load_saved",
        reference: "vault://fixture",
        fields: ["password"],
      }),
    ).rejects.toThrow(/Hosted browser fill/);
    expect(browserFillCredential).toHaveBeenCalledTimes(1);
    const local = (await client.call("open", {
      serviceUrl: "https://example.test",
      deliverCredentials: true,
    })) as { sessionId: string };
    const localCommand = (name: string, args: Record<string, unknown>) =>
      client.call("command", {
        sessionId: local.sessionId,
        name,
        args: { ...args, session_id: local.sessionId },
      });
    const store = { service: "fixture" };
    state.capture.mockResolvedValue({ candidate_count: 1, value: "fixture-secret" });
    state.action.mockResolvedValue({ done: true });
    for (const [name, args] of [
      ["operate_click", { ref: "@create", capture: { store, source: { role: "code" } } }],
      ["operate_extract", { capture: { store, source: { role: "code" } } }],
      ["operate_extract", { store }],
      ["operate_extract", {}],
    ] as const) {
      await expect(localCommand(name, args)).resolves.toMatchObject({
        result: { storage: "caller" },
      });
      await expect(invoke(name, args)).resolves.toMatchObject({
        storage: "caller",
        delivered_credentials: [{ fields: { api_key: "fixture-secret" } }],
      });
    }
    state.capture.mockResolvedValue({
      candidate_count: 1,
      value: "fixture-secret",
      resolved_from: "pre_action_only",
    });
    const rejected = await invoke("operate_click", {
      ref: "@create",
      capture: { store, source: { role: "code" } },
    });
    expect(rejected).toMatchObject({ stored: false, error: "capture_pre_action_only" });
    expect(rejected).not.toHaveProperty("delivered_credentials");
    await invoke("operate_login", { action: "prepare_signup" });
    await expect(
      invoke("operate_login", { action: "store_signup", ...login }),
    ).resolves.toMatchObject({
      reference: "caller",
      delivered_credentials: [
        { kind: "login", fields: { login: "fixture@example.test", password: expect.any(String) } },
      ],
    });
    await localCommand("operate_login", { action: "prepare_signup" });
    await expect(
      localCommand("operate_login", { action: "store_signup", ...login }),
    ).resolves.toMatchObject({ result: { reference: "caller" } });
    await invoke("operate_login", {
      action: "prepare_signup",
      login_slot: "new_login",
      password_slot: "new_password",
    });
    await expect(
      invoke("operate_login", { action: "store_signup", ...login, login_slot: "new_login" }),
    ).rejects.toThrow(/prepared signup/);
    await invoke("operate_login", { action: "prepare_signup" });
    state.binding.mockReturnValueOnce({ origin: "https://example.test" });
    state.verify.mockResolvedValueOnce(false);
    const stale = await invoke("operate_extract", { store });
    expect(stale).toMatchObject({ stored: false });
    expect(stale).not.toHaveProperty("delivered_credentials");
    stashSecretSlot("manual", "password", "synthetic-fill", { origin: "vault_fill" });
    await expect(invoke("operate_login", { action: "store_signup", ...login })).rejects.toThrow(
      /prepared signup/,
    );
    expect(storeCredential).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
