import assert from "node:assert/strict";

const ALLOWED_TOOLS = new Set(["repl"]);

const READ_ONLY_RPC_METHODS = new Set([
  "browser.pages",
  "browser.currentPage",
  "page.handle",
  "page.observe",
  "page.frames",
  "page.dialogs",
  "page.shareStatus",
  "page.screenshot",
  "vault.list",
  "vault.cards",
]);

function isCeremonyFenceError(result) {
  if (result?.ok !== false) return false;
  const code = result?.error?.code;
  return code === "ceremony_active" || code === "ceremony_drain_timeout";
}

/**
 * Return true ONLY when the broker/host-owned turn-level `dispatchSummary`
 * affirmatively proves that:
 *   1. Zero RPCs remained pending when the turn settled (`pendingRpcCount === 0`),
 *   2. Zero mutating RPCs dispatched during the turn (tracked BEFORE any receipt
 *      truncation could drop earlier receipts, `noMutationDispatched === true`),
 *   3. The broker observed a pre-dispatch `ceremony_active` refusal
 *      (`preDispatchCeremonyFence === true`).
 *
 * When `dispatchSummary` is missing or any returned receipt indicates a
 * mutation or `reconciliationRequired`, this returns false so the driver NEVER
 * replays a mutating turn and instead falls back to `on_fence_resume`
 * observation + capture recovery (or fails closed).
 */
export function provedNoMutationDispatched(result) {
  if (result?.ok !== false) return false;
  if (result?.error?.code !== "ceremony_active") return false;
  const summary = result?.dispatchSummary;
  if (!summary || typeof summary !== "object") return false;
  if (summary.noMutationDispatched !== true) return false;
  if (summary.pendingRpcCount !== 0) return false;
  if (summary.preDispatchCeremonyFence !== true) return false;
  if (Array.isArray(result.receipts)) {
    for (const r of result.receipts) {
      if (!r || typeof r !== "object") return false;
      if (r.reconciliationRequired === true) return false;
      if (r.status === "refused" && r.dispatchCount === 0) continue;
      if (r.status === "ok" && READ_ONLY_RPC_METHODS.has(r.method)) continue;
      return false;
    }
  }
  return true;
}

function interpolate(value, bindings, results) {
  if (typeof value === "string") {
    return value
      .replaceAll("$RUN_LABEL", bindings.run.run_label)
      .replaceAll("$SESSION_ID", bindings.sessionId)
      .replaceAll("$CREDENTIAL_ID", bindings.providerCredential?.id ?? "$CREDENTIAL_ID");
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, bindings, results));
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && value.$from) {
      const resolved = atPath(results.get(value.$from.step), value.$from.path);
      assert.notEqual(
        resolved,
        undefined,
        `Missing argument ${value.$from.step}.${value.$from.path}`,
      );
      return resolved;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolate(item, bindings, results)]),
    );
  }
  return value;
}

function atPath(value, path) {
  return path
    .split(".")
    .filter(Boolean)
    .reduce((current, key) => current?.[key], value);
}

function evidenceValue(spec, results, bindings) {
  if (Object.hasOwn(spec, "literal")) return interpolate(spec.literal, bindings);
  const source = atPath(results.get(spec.step), spec.path);
  assert.notEqual(source, undefined, `Missing evidence ${spec.step}.${spec.path}`);
  if (!spec.pattern) return source;
  const match = new RegExp(spec.pattern, "u").exec(String(source));
  assert.ok(match?.groups?.value, `Observed evidence did not match ${spec.pattern}`);
  return spec.as === "timestamp" ? Date.parse(match.groups.value) : match.groups.value;
}

async function execute(stage, call, sessionId, run, providerCredential) {
  assert.ok(
    Array.isArray(stage.steps) && stage.steps.length <= 12,
    "Driver stage requires at most 12 bounded steps",
  );
  const results = new Map();
  for (const step of stage.steps) {
    assert.ok(ALLOWED_TOOLS.has(step.tool), `Unreviewed driver tool: ${step.tool}`);
    assert.equal(typeof step.id, "string", "Every driver step needs an id");
    assert.ok(!results.has(step.id), `Duplicate driver step id: ${step.id}`);
    if (step.when) {
      const actual = atPath(results.get(step.when.step), step.when.path);
      if (actual !== step.when.equals) continue;
    }
    const rawArgs = interpolate(
      { ...(step.arguments ?? {}), sessionId },
      { run, sessionId, providerCredential },
      results,
    );
    assert.notEqual(rawArgs.close, true, "Driver steps cannot close the owned acceptance session");
    const runReplAttempt = async (args, timeoutMs) => {
      try {
        return await call(step.tool, args, timeoutMs);
      } catch (error) {
        if (!step.continue_on_error || !error?.toolResult) throw error;
        return error.toolResult;
      }
    };
    const maxAttempts = step.tool === "repl" && !step.continue_on_error ? 6 : 1;
    let result;
    let needsFenceResume = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      result = await runReplAttempt(rawArgs, step.timeout_ms ?? 20_000);
      if (step.tool !== "repl" || result?.ok !== false || step.continue_on_error) break;
      if (!isCeremonyFenceError(result)) break;
      if (provedNoMutationDispatched(result)) {
        if (attempt + 1 >= maxAttempts) break;
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      // The broker did NOT prove the mutation never dispatched (e.g., delivery
      // fence or a later RPC fenced after a mutating RPC already ran). Never
      // replay the mutating turn; resume via the read-only/idempotent recovery
      // step if declared, otherwise fail closed.
      needsFenceResume = true;
      break;
    }
    if (needsFenceResume && step.on_fence_resume) {
      assert.ok(
        step.on_fence_resume.arguments && typeof step.on_fence_resume.arguments === "object",
        `Driver step "${step.id}" on_fence_resume requires arguments`,
      );
      const resumeArgs = interpolate(
        { ...step.on_fence_resume.arguments, sessionId },
        { run, sessionId, providerCredential },
        results,
      );
      assert.notEqual(
        resumeArgs.close,
        true,
        "Driver recovery steps cannot close the owned acceptance session",
      );
      const resumeTimeout = step.on_fence_resume.timeout_ms ?? step.timeout_ms ?? 20_000;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise((r) => setTimeout(r, 300));
        result = await runReplAttempt(resumeArgs, resumeTimeout);
        if (result?.ok !== false) break;
        if (!provedNoMutationDispatched(result) || attempt + 1 >= maxAttempts) break;
      }
    }
    if (step.tool === "repl" && result?.ok === false && !step.continue_on_error) {
      throw new Error(
        `Driver step "${step.id}" failed${needsFenceResume ? " (fenced without pre-dispatch proof; refusing to replay mutation)" : ""}: ${JSON.stringify(result.error ?? result)}`,
      );
    }
    const rendered =
      typeof result?.value === "string"
        ? result.value
        : (result?.value?.text ??
          result?.value?.dom ??
          result?.dom ??
          result?.text ??
          result?.output ??
          JSON.stringify(result));
    if (step.require_pattern)
      assert.match(
        rendered,
        new RegExp(
          interpolate(step.require_pattern, { run, sessionId, providerCredential }, results),
          "u",
        ),
      );
    results.set(step.id, result);
  }
  return { results, bindings: { run, sessionId, providerCredential } };
}

export async function captureCredentialBaseline({ call, sessionId, run, service }) {
  const { results, bindings } = await execute(
    service.driverEvidence.baseline,
    call,
    sessionId,
    run,
  );
  const evidence = service.driverEvidence.baseline.evidence;
  return {
    account_id: evidenceValue(evidence.account_id, results, bindings),
    provider_credential_ids: evidence.provider_credential_ids.map((item) =>
      evidenceValue(item, results, bindings),
    ),
    initial_auth_state: evidenceValue(evidence.initial_auth_state, results, bindings),
  };
}

export async function provision({ call, sessionId, run, service }) {
  const { results, bindings } = await execute(
    service.driverEvidence.provision,
    call,
    sessionId,
    run,
  );
  const evidence = service.driverEvidence.provision.evidence;
  return {
    credential_policy: "force_fresh",
    provider_credential: {
      id: evidenceValue(evidence.provider_id, results, bindings),
      label: evidenceValue(evidence.label, results, bindings),
      account_id: evidenceValue(evidence.account_id, results, bindings),
      created_at: evidenceValue(evidence.created_at, results, bindings),
    },
    vault_reference: evidenceValue(evidence.vault_reference, results, bindings),
  };
}

export async function revokeCredential({ call, sessionId, run, service, providerCredential }) {
  assert.ok(
    service.driverEvidence.revoke,
    "Revoke policy requires an explicit bounded revoke stage",
  );
  assert.equal(
    providerCredential.label,
    run.run_label,
    "Revocation requires the run-bound credential",
  );
  assert.equal(
    providerCredential.account_id,
    run.provider_account_id,
    "Revocation account mismatch",
  );
  const stage = service.driverEvidence.revoke;
  for (const key of ["provider_credential_id", "status"]) {
    assert.ok(
      stage.evidence?.[key]?.step && !Object.hasOwn(stage.evidence[key], "literal"),
      "Revocation requires observed cleanup evidence",
    );
  }
  const { results, bindings } = await execute(stage, call, sessionId, run, providerCredential);
  assert.equal(
    evidenceValue(stage.evidence.provider_credential_id, results, bindings),
    providerCredential.id,
    "Revocation credential mismatch",
  );
  assert.equal(
    evidenceValue(stage.evidence.status, results, bindings),
    "revoked",
    "Revocation is not confirmed",
  );
  return {
    policy: "revoke",
    status: "revoked",
    provider_credential_id: providerCredential.id,
    completed_at: Date.now(),
  };
}
