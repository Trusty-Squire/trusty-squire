// Tool descriptions and the server instructions are the ONLY steering the
// model gets before it picks a route. They are product surface, so they are
// pinned: a snapshot catches any unreviewed drift, and targeted assertions pin
// the things that must stay true of the text.

import { describe, expect, it } from "vitest";
import { replTool } from "../repl.js";
import { useCredentialTool } from "../use-credential.js";
import { fetchCredentialTool } from "../fetch-credential.js";
import { storeCredentialTool } from "../store-credential.js";
import { listCredentialsTool } from "../list-credentials.js";
import { grantAppAccessTool } from "../grant-app-access.js";
import { editAppAccessTool, listAppAccessTool, revokeAppAccessTool } from "../revoke-app-access.js";
import { SERVER_INSTRUCTIONS } from "../../server.js";

const STEERING_SURFACE = [
  replTool,
  useCredentialTool,
  fetchCredentialTool,
  listCredentialsTool,
];

describe("agent-facing steering text", () => {
  for (const tool of STEERING_SURFACE) {
    it(`${tool.name} description is unchanged`, () => {
      expect(tool.description).toMatchSnapshot();
    });
  }

  it("server instructions are unchanged", () => {
    expect(SERVER_INSTRUCTIONS).toMatchSnapshot();
  });

  it("stays inside the ~2KB system-prompt budget", () => {
    expect(Buffer.byteLength(SERVER_INSTRUCTIONS, "utf8")).toBeLessThanOrEqual(2048);
  });
});

it("steers standing apps toward reuse and scripts toward expiry", () => {
  expect(grantAppAccessTool.description).toContain("reuse them");
  expect(grantAppAccessTool.description).toContain("backend secret storage");
  expect(grantAppAccessTool.description).toContain("expires_in_seconds");
  expect(grantAppAccessTool.description).toContain("edit_app_access");
  expect(listAppAccessTool.description).toContain("active_only: true");
  expect(editAppAccessTool.description).toContain("keeping its base URL and token");
  expect(grantAppAccessTool.description).toContain("`spend_cap_usd` is metadata for reference only");
  expect(editAppAccessTool.description).toContain("spend_cap_usd is metadata for reference only");
  expect(revokeAppAccessTool.description).toContain("retire a");
});

// fetch_credential is the one tool whose correct use is mostly "don't". The
// steering has to say so in every place the model might reach for it.
describe("the raw-value path is steered as the last resort", () => {
  it("store and fetch steer grants to the existing credential", () => {
    for (const description of [storeCredentialTool.description, fetchCredentialTool.description]) {
      expect(description).toContain("Do not re-store a fetched value");
      expect(description).toContain("grant_app_access");
      expect(description).toContain("use_credential");
    }
  });

  it("fetch_credential names the cost, the approval, and the cheaper route", () => {
    const description = fetchCredentialTool.description;
    expect(description).toContain("transcript");
    expect(description).toContain("passkey approval");
    expect(description).toMatch(/Prefer `use_credential`/);
  });

  it("use_credential is described as the default for calling an API", () => {
    expect(useCredentialTool.description).toContain("NEVER crosses to this agent");
    expect(useCredentialTool.description).toContain("Prefer this");
  });

  it("the server instructions gate the raw value behind the approval", () => {
    expect(SERVER_INSTRUCTIONS).toContain("fetch_credential");
    expect(SERVER_INSTRUCTIONS).toContain("passkey approval");
    expect(SERVER_INSTRUCTIONS).toContain("use_credential");
    expect(SERVER_INSTRUCTIONS).not.toMatch(/There is NO way to extract a raw secret value/);
  });
});

describe("v2.0 repl and payment guidance survives cleanup", () => {
  it("states the minor-unit rule on the server payment instructions", () => {
    expect(SERVER_INSTRUCTIONS).toContain("smallest unit");
    expect(SERVER_INSTRUCTIONS).toContain("USD $12.34 -> 1234");
    expect(SERVER_INSTRUCTIONS).toContain("JPY ¥65,800 -> 65800 (do not multiply by 100)");
    expect(SERVER_INSTRUCTIONS).toContain("KRW works like JPY");
  });

  it("documents repl browser and vault primitives without legacy operate_* names", () => {
    expect(SERVER_INSTRUCTIONS).toContain("repl");
    expect(SERVER_INSTRUCTIONS).toContain("vault.pay");
    expect(SERVER_INSTRUCTIONS).not.toMatch(/operate_start|operate_drive|inject_card/);
    expect(replTool.description).toContain("`login(params)`");
    expect(replTool.description).toContain("`pay(params)`");
  });

  it("keeps repl always loaded and proactively routes website signup/provisioning through repl", () => {
    expect(replTool.meta).toMatchObject({ "anthropic/alwaysLoad": true });
    expect(SERVER_INSTRUCTIONS).toContain("list_credentials");
    expect(SERVER_INSTRUCTIONS).toContain("vault.captureFromPage");
    expect(SERVER_INSTRUCTIONS).toContain("vault.enrollTotp");
    expect(SERVER_INSTRUCTIONS).toContain("vault.otp");
    expect(SERVER_INSTRUCTIONS).toContain("page.share");
    expect(SERVER_INSTRUCTIONS).toMatch(/signup|provisioning|OAuth/i);
    expect(SERVER_INSTRUCTIONS).toMatch(/do NOT ask them to do it manually/i);
  });

  it("documents captureFromPage, dialogs, and observe page metadata on the repl tool", () => {
    const description = replTool.description;
    expect(description).toContain("`dialogs()`");
    expect(description).toContain("`answerDialog(action");
    expect(description).toContain("`identities()`");
    expect(description).toMatch(
      /`captureFromPage\(\{ contextId, pageId, docGen, expectedOrigin, target, strategy\?, name, label\?, kind\?, fieldName\?, authShape\?, operationId \}\)`/,
    );
    expect(description).toContain("`page.observe()` returns `contextId`, `pageId`, `docGen`, `origin`");
    expect(description).toContain("return `url` as the origin only and omit `title`");
    expect(description).not.toMatch(/operate_start|operate_drive|inject_card/);
  });
});

describe("descriptions do not promise removed guards", () => {
  const DEAD_CLAIMS: Array<[string, RegExp]> = [
    ["screenshot refusal", /never refused because the page is showing/i],
    ["screened labels", /never screened for content/i],
    ["withheld verification code", /never emits the raw code/i],
    ["screened URL", /screened origin/i],
    ["sealed context", /sealed context/i],
    ["money fence", /money[- ]fence/i],
  ];
  for (const tool of STEERING_SURFACE) {
    for (const [label, pattern] of DEAD_CLAIMS) {
      it(`${tool.name} does not claim ${label}`, () => {
        expect(tool.description).not.toMatch(pattern);
      });
    }
  }
});
