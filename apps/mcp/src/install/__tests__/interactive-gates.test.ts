// Onboarding moved to web: `connect` never blocks on terminal Q&A prompts,
// whether invoked by a human in a TTY or by an autonomous agent.

import { describe, expect, it } from "vitest";
import { shouldRunInteractive } from "../interactive.js";

describe("shouldRunInteractive", () => {
  it("never prompts in an interactive terminal because onboarding runs in the browser", () => {
    expect(
      shouldRunInteractive({ hasTty: true, skipBrowser: false, forceRelogin: false }),
    ).toBe(false);
  });

  it("skips the picker when stdin isn't a TTY (CI / piped input)", () => {
    expect(
      shouldRunInteractive({ hasTty: false, skipBrowser: false, forceRelogin: false }),
    ).toBe(false);
  });

  it("skips the picker when --skip-browser is set (implies scripted)", () => {
    expect(
      shouldRunInteractive({ hasTty: true, skipBrowser: true, forceRelogin: false }),
    ).toBe(false);
  });

  it("skips the picker on --force-relogin too", () => {
    expect(
      shouldRunInteractive({ hasTty: true, skipBrowser: false, forceRelogin: true }),
    ).toBe(false);
  });
});
