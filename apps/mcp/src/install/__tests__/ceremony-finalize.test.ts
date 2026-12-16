import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGENTS, bundledSkillPath } from "../agents.js";
import {
  ceremonyFinalizePlanSchema,
  finalizeCeremonyClaim,
  storeTwoCaptchaKey,
  writeAgentConfig,
  writeCeremonyAgentConfigs,
} from "../ceremony-finalize.js";
import { readProfileSignInRecord } from "../../bot/provider-identity.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ts-finalize-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

it("writes the caller's resolved OpenCode destination after its environment is gone", async () => {
  const destination = join(home, "custom", "opencode.json");
  vi.stubEnv("OPENCODE_CONFIG", destination);
  const plan = { target: "opencode" as const, configPath: AGENTS.opencode.config_path() };
  vi.stubEnv("OPENCODE_CONFIG", "");
  await writeAgentConfig(plan, {
    api_base_url: "https://api.invalid",
    saved_at: "t",
    account_id: "account-1",
  });
  const config = JSON.parse(await readFile(destination, "utf8"));
  expect(config.mcp.squire.environment.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("account-1");
  await expect(readFile(AGENTS.opencode.config_path())).rejects.toMatchObject({ code: "ENOENT" });
  // Custom configPath without explicit skillPath does not touch the default HOME skill dir.
  await expect(readFile(AGENTS.opencode.skill_path())).rejects.toMatchObject({ code: "ENOENT" });
});

it("writes both OpenCode config and skill when plan carries resolved configPath and skillPath after OPENCODE_CONFIG is cleared", async () => {
  const customDir = join(home, "custom-opencode");
  const destination = join(customDir, "opencode.json");
  vi.stubEnv("OPENCODE_CONFIG", destination);
  const plan = {
    target: "opencode" as const,
    configPath: AGENTS.opencode.config_path(),
    skillPath: AGENTS.opencode.skill_path(),
  };
  vi.stubEnv("OPENCODE_CONFIG", "");
  await writeAgentConfig(plan, {
    api_base_url: "https://api.invalid",
    saved_at: "t",
    account_id: "account-1",
  });
  const config = JSON.parse(await readFile(destination, "utf8"));
  expect(config.mcp.squire.environment.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("account-1");
  expect(await readFile(join(customDir, "skills", "trusty-squire", "SKILL.md"), "utf8")).toBe(
    await readFile(bundledSkillPath(), "utf8"),
  );
  await expect(readFile(AGENTS.opencode.config_path())).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(AGENTS.opencode.skill_path())).rejects.toMatchObject({ code: "ENOENT" });
});

it("installs SKILL.md for standard HOME-isolated connect plans and explicit skillPath", async () => {
  const expectedSkill = await readFile(bundledSkillPath(), "utf8");
  const session = {
    api_base_url: "https://api.invalid",
    saved_at: "t",
    account_id: "account-1",
  };

  // Default plan without configPath (e.g. `settings` path)
  await writeAgentConfig({ target: "codex" }, session);
  expect(await readFile(AGENTS.codex.skill_path(), "utf8")).toBe(expectedSkill);

  // Real `connect` plan passing resolved default configPath
  await writeAgentConfig(
    { target: "claude-code", configPath: AGENTS["claude-code"].config_path() },
    session,
  );
  expect(await readFile(AGENTS["claude-code"].skill_path(), "utf8")).toBe(expectedSkill);

  // Custom configPath without skillPath skips default HOME skill_path
  const customCursorConfig = join(home, "custom", "cursor-mcp.json");
  await writeAgentConfig({ target: "cursor", configPath: customCursorConfig }, session);
  await expect(readFile(AGENTS.cursor.skill_path())).rejects.toMatchObject({ code: "ENOENT" });

  // Custom configPath WITH explicit skillPath writes to that exact skillPath
  const customSkill = join(home, "custom", "skills", "trusty-squire", "SKILL.md");
  await writeAgentConfig(
    { target: "cursor", configPath: customCursorConfig, skillPath: customSkill },
    session,
  );
  expect(await readFile(customSkill, "utf8")).toBe(expectedSkill);
});

it("treats an unwritable skills directory as non-fatal during writeAgentConfig", async () => {
  // Block ~/.hermes/skills with a regular file so mkdir(recursive: true) fails even as root.
  const skillsBlocker = dirname(dirname(AGENTS.hermes.skill_path()));
  await mkdir(dirname(skillsBlocker), { recursive: true });
  await writeFile(skillsBlocker, "not-a-directory", "utf8");

  await expect(
    writeAgentConfig(
      { target: "hermes" },
      {
        api_base_url: "https://api.invalid",
        saved_at: "t",
        account_id: "account-1",
      },
    ),
  ).resolves.toBeUndefined();

  // MCP config was still written cleanly despite the skill-install failure.
  const hermesConfig = await readFile(AGENTS.hermes.config_path(), "utf8");
  expect(hermesConfig).toContain("squire");
});

it.each([
  ["account", { TRUSTY_SQUIRE_ACCOUNT_ID: "account-other" }],
  ["profile", { TRUSTY_SQUIRE_PROFILE_DIR: "/profiles/other" }],
] as const)(
  "refreshes SKILL.md but keeps the MCP binding on a preserved %s conflict",
  async (_kind, binding) => {
    const env = { TRUSTY_SQUIRE_AGENT_IDENTITY: "cursor", ...binding };
    await AGENTS.cursor.writeConfig({ command: "npx", args: ["server"], env });
    const before = await readFile(AGENTS.cursor.config_path(), "utf8");
    await mkdir(dirname(AGENTS.cursor.skill_path()), { recursive: true });
    await writeFile(AGENTS.cursor.skill_path(), "outdated skill");

    await writeCeremonyAgentConfigs(
      [
        {
          target: "cursor",
          configPath: AGENTS.cursor.config_path(),
          skillPath: AGENTS.cursor.skill_path(),
          profileDir: "/profiles/mine",
          preserveExistingBinding: true,
        },
      ],
      { api_base_url: "https://api.invalid", saved_at: "t", account_id: "account-1" },
      { quiet: true },
    );

    expect(await readFile(AGENTS.cursor.config_path(), "utf8")).toBe(before);
    expect(await readFile(AGENTS.cursor.skill_path(), "utf8")).toBe(
      await readFile(bundledSkillPath(), "utf8"),
    );
  },
);

it("bounds a vault POST whose server never responds", { timeout: 10_000 }, async () => {
  const server = createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("missing address");
  try {
    await expect(
      storeTwoCaptchaKey("test-key", {
        api_base_url: `http://127.0.0.1:${address.port}`,
        saved_at: "t",
        agent_session_token: "test-token",
      }),
    ).resolves.toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("records profile sign-in recency when finalizing a ceremony claim", async () => {
  const profileDir = join(home, "profiles", "work");
  const session = await finalizeCeremonyClaim(
    {
      baseSession: {
        api_base_url: "https://api.invalid",
        saved_at: "2026-12-11T00:00:00.000Z",
      },
      applyServerPrefs: false,
      agentConfigs: [],
    },
    { token: "tok_test", account_id: "acct_work" },
    profileDir,
  );
  const record = await readProfileSignInRecord(profileDir);
  expect(record).toEqual({
    version: 1,
    signedInAt: session.saved_at,
    accountId: "acct_work",
  });
});

it("tolerates legacy consent_skillify_telemetry in CeremonyFinalizePlan and ignores it", async () => {
  const parsed = ceremonyFinalizePlanSchema.parse({
    baseSession: {
      api_base_url: "https://api.invalid",
      saved_at: "2026-12-11T00:00:00.000Z",
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: false,
    },
    applyServerPrefs: false,
    agentConfigs: [],
  });
  const profileDir = join(home, "profiles", "legacy");
  const session = await finalizeCeremonyClaim(
    parsed,
    { token: "tok_legacy", account_id: "acct_legacy" },
    profileDir,
  );
  expect(session.consent_operator_inbox_otp).toBe(false);
  expect(session).not.toHaveProperty("consent_skillify_telemetry");
});
