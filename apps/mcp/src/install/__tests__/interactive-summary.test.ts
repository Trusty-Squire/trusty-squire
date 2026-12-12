// The connect/settings decision summary must surface the operator
// inbox-OTP consent even when the user never opens advanced setup — it
// defaults ON internally (readInboxConsent() in provision-drive.ts), and a
// setting that's on by default but invisible in the summary is exactly the
// bug this test guards against.

import { describe, expect, it, vi } from "vitest";

const noteCalls: Array<{ message: string }> = [];
const confirmCalls: Array<{ message: string; initialValue?: boolean }> = [];
const confirmAnswers: boolean[] = [];
const textCalls: Array<{
  message: string;
  placeholder?: string;
  initialValue?: string;
  validate?: (value: string) => string | Error | undefined;
}> = [];
const textAnswers: string[] = [];

vi.mock("@clack/prompts", () => ({
  note: (message: string) => {
    noteCalls.push({ message });
  },
  intro: () => {},
  outro: () => {},
  select: () => Promise.resolve("claude-code"),
  confirm: (options: { message: string; initialValue?: boolean }) => {
    confirmCalls.push(options);
    const answer = confirmAnswers.shift();
    if (answer === undefined) throw new Error(`Missing scripted answer for: ${options.message}`);
    return Promise.resolve(answer);
  },
  text: (options: {
    message: string;
    placeholder?: string;
    initialValue?: string;
    validate?: (value: string) => string | Error | undefined;
  }) => {
    textCalls.push(options);
    const answer = textAnswers.shift() ?? "";
    return Promise.resolve(answer);
  },
  password: () => Promise.resolve(""),
  isCancel: () => false,
  cancel: () => {},
}));

import { runSettingsSetup, summarize } from "../interactive.js";
import type { InteractiveConfig } from "../interactive.js";

function baseConfig(overrides: Partial<InteractiveConfig> = {}): InteractiveConfig {
  return {
    target: "claude-code",
    registryEnabled: true,
    advancedConfigured: false,
    ...overrides,
  };
}

describe("summarize (setup summary)", () => {
  it("surfaces Email OTP as allowed-by-default when the user never opened advanced setup", () => {
    noteCalls.length = 0;
    summarize(baseConfig({ advancedConfigured: false }));
    const message = noteCalls.at(-1)?.message ?? "";
    expect(message).toContain("Email OTP:");
    expect(message.toLowerCase()).toContain("allowed");
  });

  it("shows Email OTP as allowed when the user explicitly opted in during advanced setup", () => {
    noteCalls.length = 0;
    summarize(baseConfig({ consentOperatorInboxOtp: true, advancedConfigured: true }));
    const message = noteCalls.at(-1)?.message ?? "";
    expect(message).toContain("Email OTP:    allowed");
  });

  it("shows Email OTP as off when the user explicitly opted out during advanced setup", () => {
    noteCalls.length = 0;
    summarize(baseConfig({ consentOperatorInboxOtp: false, advancedConfigured: true }));
    const message = noteCalls.at(-1)?.message ?? "";
    expect(message).toContain("Email OTP:    off");
  });

  it("offers and returns the default-on Email OTP setting through interactive settings", async () => {
    noteCalls.length = 0;
    confirmCalls.length = 0;
    confirmAnswers.length = 0;
    textCalls.length = 0;
    textAnswers.length = 0;
    // Registry, Email OTP, then Save; blank browser proxy keeps direct.
    confirmAnswers.push(false, true, true);
    textAnswers.push("");

    const settings = await runSettingsSetup({ initialTarget: "claude-code" });

    expect(
      confirmCalls.find((call) => call.message.includes("managed skill registry")),
    ).toMatchObject({ initialValue: false });
    expect(
      confirmCalls.find((call) => call.message.includes("matching OTP/verification emails")),
    ).toMatchObject({ initialValue: true });
    expect(settings.registryEnabled).toBe(false);
    expect(settings.consentOperatorInboxOtp).toBe(true);
    expect(settings.proxy).toBeNull();
    expect(settings.proxyUpdate).toEqual({ kind: "keep" });
    expect(noteCalls.at(-1)?.message).toContain("Email OTP:    allowed");
    expect(noteCalls.at(-1)?.message).toContain("Browser proxy:");
    expect(noteCalls.at(-1)?.message).toContain("direct (none)");
  });

  it("redacts credentialed proxies in summary and preserves them on blank submit", async () => {
    noteCalls.length = 0;
    confirmCalls.length = 0;
    confirmAnswers.length = 0;
    textCalls.length = 0;
    textAnswers.length = 0;
    confirmAnswers.push(true, true, true);
    textAnswers.push("");

    const existing = {
      server: "http://proxy.example.com:8080",
      username: "alice",
      password: "super-secret-password",
    };

    const settings = await runSettingsSetup({
      initialTarget: "claude-code",
      initialProxy: existing,
    });

    const prompt = textCalls.at(-1)!;
    expect(prompt.message).toContain("http://proxy.example.com:8080 (authenticated)");
    expect(prompt.message).not.toContain("alice");
    expect(prompt.message).not.toContain("super-secret-password");
    expect(prompt.initialValue).toBeUndefined();
    expect(prompt.placeholder ?? "").not.toContain("super-secret-password");

    expect(settings.proxy).toEqual(existing);
    expect(settings.proxyUpdate).toEqual({ kind: "keep" });
    const summary = noteCalls.at(-1)?.message ?? "";
    expect(summary).toContain("http://proxy.example.com:8080 (authenticated)");
    expect(summary).not.toContain("alice");
    expect(summary).not.toContain("super-secret-password");
  });

  it.each(["none", "direct", "NONE"])(
    "clears an existing proxy when the user submits %s in TUI settings",
    async (clearWord) => {
      noteCalls.length = 0;
      confirmCalls.length = 0;
      confirmAnswers.length = 0;
      textCalls.length = 0;
      textAnswers.length = 0;
      confirmAnswers.push(true, true, true);
      textAnswers.push(clearWord);

      const settings = await runSettingsSetup({
        initialTarget: "claude-code",
        initialProxy: {
          server: "http://proxy.example.com:8080",
          username: "alice",
          password: "secret",
        },
      });

      expect(settings.proxy).toBeNull();
      expect(settings.proxyUpdate).toEqual({ kind: "clear" });
      expect(noteCalls.at(-1)?.message).toContain("direct (none)");
    },
  );

  it("validates proxy URLs in the TUI prompt without echoing credentials", async () => {
    noteCalls.length = 0;
    confirmCalls.length = 0;
    confirmAnswers.length = 0;
    textCalls.length = 0;
    textAnswers.length = 0;
    confirmAnswers.push(true, true, true);
    textAnswers.push("socks5://donymac:1080");

    const settings = await runSettingsSetup({ initialTarget: "claude-code" });
    const validate = textCalls.at(-1)?.validate;
    expect(validate).toBeTypeOf("function");

    expect(validate!("")).toBeUndefined();
    expect(validate!("none")).toBeUndefined();
    expect(validate!("direct")).toBeUndefined();
    expect(validate!("socks5://donymac:1080")).toBeUndefined();
    expect(validate!("http://u:p@host:8080")).toBeUndefined();

    const missingScheme = validate!("donymac:1080");
    expect(typeof missingScheme).toBe("string");

    const badScheme = validate!("ftp://alice:top-secret-pw@host:21");
    expect(typeof badScheme).toBe("string");
    expect(String(badScheme)).not.toContain("top-secret-pw");
    expect(String(badScheme)).not.toContain("alice");

    expect(settings.proxy).toEqual({ server: "socks5://donymac:1080" });
    expect(settings.proxyUpdate).toEqual({ kind: "set", url: "socks5://donymac:1080" });
    expect(noteCalls.at(-1)?.message).toContain("socks5://donymac:1080");
  });
});
