import { describe, expect, it } from "vitest";
import {
  gmailSlotBaseUrl,
  readGmailVerification,
  selectGmailVerificationSlots,
  verificationCodes,
  verificationLinks,
  verificationSite,
} from "../gmail-verification.js";
import type { GoogleAccountIdentity } from "../provider-identity.js";

describe("Gmail verification selection", () => {
  it("extracts subject-only and body codes without selecting unlabelled numbers", () => {
    expect(verificationCodes("738162 is your code", "Expires in 15 minutes.")).toEqual(["738162"]);
    expect(verificationCodes("Welcome", "Verification code: 473821\n© 2026")).toEqual(["473821"]);
    expect(verificationCodes("Welcome", "Your verification code is\n\n473821")).toEqual(["473821"]);
    expect(verificationCodes("Welcome", "Building 3191. Last updated in 2026.")).toEqual([]);
    expect(verificationCodes("Code: 123456", "Code: 654321")).toEqual(["123456", "654321"]);
  });

  it("allows provider subdomains and rejects unrelated or lookalike verification URLs", () => {
    const site = verificationSite("https://signup.example.co.uk")!;
    const real = "https://auth.example.co.uk/click/opaque-token";
    expect(
      verificationLinks(
        [
          { url: real, text: "Verify your email" },
          { url: real, text: "Verify email again" },
          { url: "https://example.co.uk.attacker.net/verify", text: "Verify email" },
          { url: "https://example.co.uk@attacker.net/confirm", text: "Verify email" },
          { url: "http://example.co.uk/confirm", text: "Verify email" },
          { url: "https://example.co.uk/unsubscribe?campaign=verify", text: "Unsubscribe" },
          { url: "https://example.co.uk/reset-password", text: "Confirm reset" },
        ],
        site,
      ),
    ).toEqual([real]);
    expect(verificationSite("https://other.github.io")).not.toBe(
      verificationSite("https://signup.github.io"),
    );
  });

  it("resolves Gmail multi-login slots for explicit recipients and latest-signed-in defaults", () => {
    const accounts: GoogleAccountIdentity[] = [
      { email: "old@gmail.com", authUserIndex: 0, isDefault: false },
      { email: "new@gmail.com", authUserIndex: 1, isDefault: true },
    ];
    expect(gmailSlotBaseUrl(1)).toBe("https://mail.google.com/mail/u/1/");
    expect(selectGmailVerificationSlots(accounts, "NEW@gmail.com")).toEqual([1]);
    expect(selectGmailVerificationSlots(accounts, "old@gmail.com")).toEqual([0]);
    expect(selectGmailVerificationSlots(accounts, "missing@gmail.com")).toBe(
      "recipient_not_signed_in",
    );
    expect(selectGmailVerificationSlots(accounts)).toEqual([1, 0]);
    expect(selectGmailVerificationSlots(undefined)).toEqual([0]);
  });

  it("reads verification codes from the matching secondary Google account slot (/mail/u/1/)", async () => {
    const accounts: GoogleAccountIdentity[] = [
      { email: "old@gmail.com", authUserIndex: 0, isDefault: false },
      { email: "new@gmail.com", authUserIndex: 1, isDefault: true },
    ];
    const visited: string[] = [];
    const nowHeader = new Date().toUTCString();
    const tab = {
      navigate: async (url: string) => {
        visited.push(url);
      },
      evaluate: async <T>(fn: () => T): Promise<T> => {
        const last = visited[visited.length - 1] ?? "";
        const src = fn.toString();
        if (src.includes("tr.zA")) {
          if (last.includes("/mail/u/1/")) {
            return {
              retry: false,
              rows: [
                {
                  selector: '[data-ts-mail-row="0"]',
                  sender: "no-reply@acme.example",
                  subject: "Your verification code is 842913",
                  date: nowHeader,
                },
              ],
            } as T;
          }
          return { retry: false, rows: [] } as T;
        }
        if (src.includes(".kv, .kQ")) return 0 as T;
        if (src.includes(".adn")) {
          return [
            {
              sender: "no-reply@acme.example",
              date: nowHeader,
              recipients: ["new@gmail.com"],
              body: "Verification code: 842913",
              links: [],
            },
          ] as T;
        }
        return null as T;
      },
    };

    const result = await readGmailVerification(
      tab,
      "code",
      "https://acme.example/signup",
      { recipient: "new@gmail.com", accounts },
      async () => {},
      AbortSignal.timeout(5_000),
    );
    expect(result).toEqual({ status: "available", value: "842913" });
    expect(visited.every((url) => url.startsWith("https://mail.google.com/mail/u/1/"))).toBe(true);

    // Unknown recipient fails fast without navigating any slot.
    visited.length = 0;
    const missing = await readGmailVerification(
      tab,
      "code",
      "https://acme.example/signup",
      { recipient: "other@gmail.com", accounts },
      async () => {},
      AbortSignal.timeout(5_000),
    );
    expect(missing).toEqual({ status: "unavailable" });
    expect(visited).toEqual([]);
  });

  it("checks the default (latest signed-in) slot first when recipient is omitted and falls back to earlier slots", async () => {
    const accounts: GoogleAccountIdentity[] = [
      { email: "old@gmail.com", authUserIndex: 0, isDefault: false },
      { email: "new@gmail.com", authUserIndex: 1, isDefault: true },
    ];
    const visitedSlots: number[] = [];
    let lastUrl = "";
    const nowHeader = new Date().toUTCString();
    const tab = {
      navigate: async (url: string) => {
        lastUrl = url;
        const m = /\/mail\/u\/(\d+)\//.exec(url);
        if (m?.[1] !== undefined) visitedSlots.push(Number(m[1]));
      },
      evaluate: async <T>(fn: () => T): Promise<T> => {
        const src = fn.toString();
        if (src.includes("tr.zA")) {
          if (lastUrl.includes("/mail/u/0/")) {
            return {
              retry: false,
              rows: [
                {
                  selector: '[data-ts-mail-row="0"]',
                  sender: "no-reply@acme.example",
                  subject: "Confirm your account",
                  date: nowHeader,
                },
              ],
            } as T;
          }
          return { retry: false, rows: [] } as T;
        }
        if (src.includes(".kv, .kQ")) return 0 as T;
        if (src.includes(".adn")) {
          return [
            {
              sender: "no-reply@acme.example",
              date: nowHeader,
              recipients: ["old@gmail.com"],
              body: "Click to verify",
              links: [{ url: "https://acme.example/verify?token=abc", text: "Verify email" }],
            },
          ] as T;
        }
        return null as T;
      },
    };

    const result = await readGmailVerification(
      tab,
      "link",
      "https://acme.example/signup",
      { accounts },
      async () => {},
      AbortSignal.timeout(10_000),
    );
    expect(result).toEqual({ status: "available", value: "https://acme.example/verify?token=abc" });
    expect(visitedSlots[0]).toBe(1);
    expect(visitedSlots).toContain(0);
  });
});
