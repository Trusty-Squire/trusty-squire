import { describe, expect, it } from "vitest";
import { verificationCodes, verificationLinks, verificationSite } from "../gmail-verification.js";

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
});
