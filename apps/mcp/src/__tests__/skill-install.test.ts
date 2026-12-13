import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENTS, bundledSkillPath, writeAgentSkill, type AgentTarget } from "../install/agents.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOT_SKILL_PATH = path.join(REPO_ROOT, "skills", "trusty-squire", "SKILL.md");

describe("canonical SKILL.md and bundled MCP asset", () => {
  it("keeps skills/trusty-squire/SKILL.md byte-for-byte identical to apps/mcp/assets/skill/SKILL.md", async () => {
    const rootSkill = await fs.readFile(ROOT_SKILL_PATH, "utf8");
    const assetSkill = await fs.readFile(bundledSkillPath(), "utf8");
    expect(assetSkill).toBe(rootSkill);
    expect(rootSkill.length).toBeGreaterThan(200);
  });

  it("documents the v2 repl + vault surface with zero retired operate_* or inject_card references", async () => {
    const skill = await fs.readFile(ROOT_SKILL_PATH, "utf8");
    expect(skill).not.toMatch(/operate_[a-z_]+|inject_card/);
    expect(skill).not.toMatch(/sole approval-gated raw-value path/i);
    expect(skill).not.toMatch(/`page\.evaluate\(\)` are blocked/i);
    expect(skill).not.toMatch(/item\?.*reason\?/);

    for (const token of [
      "repl",
      "browser",
      "page",
      "vault",
      "page.share",
      "page.stopShare",
      "preRevealFence",
      "restricted: true",
      "vault.captureFromPage",
      "vault.reveal",
      "approvalId",
      'action: "start"',
      'action: "resume"',
      "approval_id",
      "vault.grant",
      "detail: { merchant, amountCents, currency, cardId, item, reason }",
      "vault.pay",
      "submitIntentId",
      "cardId",
      "3-D Secure",
      "three_ds",
      "list_credentials",
      "store_credential",
      "use_credential",
      "edit_credential",
      "delete_credential",
      "fetch_credential",
      "grant_app_access",
      "list_app_access",
      "edit_app_access",
      "revoke_app_access",
      "audit_log",
      "list_payment_cards",
      "edit_payment_card",
    ]) {
      expect(skill, `SKILL.md should document ${token}`).toContain(token);
    }
  });
});

describe("writeAgentSkill", () => {
  let originalHome: string | undefined;
  let originalXdgConfigHome: string | undefined;
  let originalOpenCodeConfig: string | undefined;
  let tmpHome: string;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    originalOpenCodeConfig = process.env.OPENCODE_CONFIG;
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "ts-skill-install-"));
    process.env.HOME = tmpHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.OPENCODE_CONFIG;
  });

  afterEach(async () => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalXdgConfigHome !== undefined) process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    else delete process.env.XDG_CONFIG_HOME;
    if (originalOpenCodeConfig !== undefined) process.env.OPENCODE_CONFIG = originalOpenCodeConfig;
    else delete process.env.OPENCODE_CONFIG;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("installs SKILL.md to the expected path for every harness under HOME and XDG_CONFIG_HOME", async () => {
    const xdgDir = path.join(tmpHome, "xdg-config");
    process.env.XDG_CONFIG_HOME = xdgDir;

    const expectedPaths: Record<AgentTarget, string> = {
      "claude-code": path.join(tmpHome, ".claude", "skills", "trusty-squire", "SKILL.md"),
      codex: path.join(tmpHome, ".codex", "skills", "trusty-squire", "SKILL.md"),
      cursor: path.join(tmpHome, ".cursor", "skills", "trusty-squire", "SKILL.md"),
      opencode: path.join(xdgDir, "opencode", "skills", "trusty-squire", "SKILL.md"),
      goose: path.join(xdgDir, "goose", "skills", "trusty-squire", "SKILL.md"),
      hermes: path.join(tmpHome, ".hermes", "skills", "trusty-squire", "SKILL.md"),
      cline: path.join(tmpHome, ".cline", "skills", "trusty-squire", "SKILL.md"),
      continue: path.join(tmpHome, ".continue", "skills", "trusty-squire", "SKILL.md"),
    };

    const canonical = await fs.readFile(bundledSkillPath(), "utf8");
    for (const [target, expectedPath] of Object.entries(expectedPaths) as [AgentTarget, string][]) {
      expect(AGENTS[target].skill_path()).toBe(expectedPath);
      const writtenPath = await writeAgentSkill(target);
      expect(writtenPath).toBe(expectedPath);
      expect(await fs.readFile(writtenPath, "utf8")).toBe(canonical);
    }
  });

  it("derives opencode skill_path from OPENCODE_CONFIG when set", async () => {
    const customDir = path.join(tmpHome, "custom-opencode");
    process.env.OPENCODE_CONFIG = path.join(customDir, "opencode.jsonc");
    const writtenPath = await writeAgentSkill("opencode");
    expect(writtenPath).toBe(path.join(customDir, "skills", "trusty-squire", "SKILL.md"));
  });

  it("atomically refreshes stale v1 SKILL.md on re-install and leaves no temp files", async () => {
    const dest = AGENTS["claude-code"].skill_path();
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, "legacy operate_drive inject_card skill\n", "utf8");

    await writeAgentSkill("claude-code");
    await writeAgentSkill("claude-code");

    const canonical = await fs.readFile(bundledSkillPath(), "utf8");
    expect(await fs.readFile(dest, "utf8")).toBe(canonical);
    expect(await fs.readdir(path.dirname(dest))).toEqual(["SKILL.md"]);
  });
});
