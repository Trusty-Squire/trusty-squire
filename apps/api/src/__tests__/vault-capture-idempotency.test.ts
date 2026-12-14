import { expect, it } from "vitest";
import { issueAgentSession } from "../auth/agent.js";
import { buildInMemoryDeps } from "../services/deps.js";
import { buildServer } from "../server.js";

it("binds capture writes to an authenticated account and refuses conflicting reuse", async () => {
  const deps = buildInMemoryDeps({ sessionSecret: "isolated-capture-test" });
  const server = await buildServer({ deps });
  const account = await deps.accountStore.createAccount("capture@example.test", "Capture");
  const { raw_token, record } = issueAgentSession({
    account_id: account.id,
    agent_identity: "test",
    agent_version: "test",
    now: new Date(),
  });
  await deps.agentSessionStore.insert(record);
  const secret = ["capture", "test", "value"].join("-");
  const request = {
    method: "POST" as const,
    url: "/v1/vault/credentials",
    headers: { authorization: `Bearer ${raw_token}` },
    payload: {
      service: "example",
      label: "fresh",
      value: secret,
      observed_hosts: ["api.sandbox.example.test"],
      write_id: "capture-one",
    },
  };
  try {
    const first = await server.inject(request);
    const repeat = await server.inject(request);
    expect(first.statusCode).toBe(201);
    expect(repeat.statusCode).toBe(201);
    expect(repeat.json()).toEqual(first.json());
    expect(repeat.body).not.toContain(secret);
    const conflict = await server.inject({
      ...request,
      payload: { ...request.payload, service: "other" },
    });
    expect(conflict.statusCode).toBeGreaterThanOrEqual(400);
    const hostConflict = await server.inject({
      ...request,
      payload: { ...request.payload, observed_hosts: ["api.prod.example.test"] },
    });
    expect(hostConflict.statusCode).toBeGreaterThanOrEqual(400);

    // Editing allowed_hosts on the stored credential must not break exact replays
    // of the original capture request, nor allow reusing write_id with the edited hosts.
    const stored = await deps.credentialStore.findActive(first.json().reference);
    expect(stored).not.toBeNull();
    const updated = await deps.credentialStore.updateMetadata(
      stored!.reference,
      {
        label: stored!.label,
        allowed_hosts: stored!.allowed_hosts,
        metadata: stored!.metadata,
      },
      { allowed_hosts: ["api.edited.example.test"] },
    );
    expect(updated).toBe("updated");

    const replayAfterEdit = await server.inject(request);
    expect(replayAfterEdit.statusCode).toBe(201);
    expect(replayAfterEdit.json().reference).toBe(first.json().reference);
    expect(replayAfterEdit.json().allowed_hosts).toEqual(["api.edited.example.test"]);

    const editedHostReuse = await server.inject({
      ...request,
      payload: { ...request.payload, observed_hosts: ["api.edited.example.test"] },
    });
    expect(editedHostReuse.statusCode).toBeGreaterThanOrEqual(400);

    // Preexisting capture rows without _capture_creation_digest fall back to legacy
    // identity and field checks so a host edit cannot break an exact retry.
    const legacyRequest = {
      ...request,
      payload: { ...request.payload, label: "legacy-row", write_id: "capture-legacy" },
    };
    const legacyCreated = await server.inject(legacyRequest);
    expect(legacyCreated.statusCode).toBe(201);
    const legacyRecord = await deps.credentialStore.findActive(legacyCreated.json().reference);
    expect(legacyRecord).not.toBeNull();
    const legacyMetadata = { ...legacyRecord!.metadata };
    delete legacyMetadata._capture_creation_digest;
    const preservedRecord = await deps.credentialStore.findActive(first.json().reference);
    await deps.credentialStore.purgeAccount(account.id);
    if (preservedRecord) await deps.credentialStore.insert(preservedRecord);
    await deps.credentialStore.insert({
      ...legacyRecord!,
      allowed_hosts: ["api.edited.example.test"],
      metadata: legacyMetadata,
    });
    const legacyReplay = await server.inject(legacyRequest);
    expect(legacyReplay.statusCode).toBe(201);
    expect(legacyReplay.json().reference).toBe(legacyCreated.json().reference);
    expect(legacyReplay.json().allowed_hosts).toEqual(["api.edited.example.test"]);

    const rejected = await server.inject({ ...request, headers: {} });
    expect(rejected.statusCode).toBe(401);
    const current = await deps.credentialStore.findActive(first.json().reference);
    expect(current?.retrieval_count).toBe(0);
    expect(current?.rotated_at).toBeNull();
  } finally {
    await server.close();
  }
});
