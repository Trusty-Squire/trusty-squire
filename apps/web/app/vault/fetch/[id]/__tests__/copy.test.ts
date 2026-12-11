import { describe, expect, it } from "vitest";
import {
  revealEffect,
  fieldLabel,
  formatExpiryRemaining,
  humanizeFieldKey,
  revealTarget,
} from "../copy";

describe("humanizeFieldKey", () => {
  it("title-cases a single word", () => {
    expect(humanizeFieldKey("password")).toBe("Password");
  });

  it("keeps known acronyms and lowercases the rest after the first word", () => {
    expect(humanizeFieldKey("account_sid")).toBe("Account SID");
    expect(humanizeFieldKey("api_key")).toBe("API key");
  });

  it("splits on hyphens as well as underscores", () => {
    expect(humanizeFieldKey("secret-access-key")).toBe("Secret access key");
  });
});

describe("fieldLabel", () => {
  it("prefers the named field over the field list", () => {
    expect(fieldLabel("account_sid", ["account_sid", "auth_token"])).toBe("Account SID");
  });

  it("humanizes the credential's only field when none was named", () => {
    expect(fieldLabel(null, ["api_key"])).toBe("API key");
  });

  it("names every field released by an unscoped approval", () => {
    expect(fieldLabel(null, ["email", "password"])).toBe("Email and Password");
  });
});

describe("revealTarget", () => {
  const twilio = { service: "Twilio", name: "default" };

  it("names the service and humanized field", () => {
    expect(revealTarget(twilio, "account_sid", ["account_sid"])).toBe(
      "Twilio · Account SID",
    );
  });

  it("uses a generic credential label when no name or service is set", () => {
    expect(revealTarget({ service: null, name: "default" }, "password", ["password"])).toBe(
      "Credential · Password",
    );
  });

  it("names the credential rather than the pseudo-field a lone secret is stored under", () => {
    expect(revealTarget({ service: "OpenAI", name: "default" }, null, ["value"])).toBe(
      "OpenAI",
    );
    expect(revealTarget({ service: "OpenAI", name: "default" }, "value", ["value"])).toBe(
      "OpenAI",
    );
    expect(revealTarget({ service: null, name: "default" }, null, ["value"])).toBe(
      "Credential",
    );
  });

  it("still labels a field a human named `value` alongside others", () => {
    expect(revealTarget(twilio, "value", ["value", "checksum"])).toBe(
      "Twilio · Value",
    );
  });

  it("names the label that tells two credentials of one service apart", () => {
    expect(
      revealTarget({ service: "AWS", name: "prod" }, "secret_access_key", ["secret_access_key"]),
    ).toBe("AWS (prod) · Secret access key");
    expect(revealTarget({ service: "OpenAI", name: "staging" }, null, ["value"])).toBe(
      "OpenAI (staging)",
    );
  });

  it("names both fields of a website login", () => {
    expect(revealTarget({ service: "Beeline", name: "login" }, null, ["email", "password"])).toBe(
      "Beeline (login) · Email and Password",
    );
  });
});

describe("formatExpiryRemaining", () => {
  const now = Date.parse("2026-09-05T12:00:00.000Z");

  it("names whole minutes left", () => {
    expect(formatExpiryRemaining("2026-09-05T12:10:00.000Z", now)).toBe("10 minutes");
    expect(formatExpiryRemaining("2026-09-05T12:01:00.000Z", now)).toBe("1 minute");
  });

  it("names seconds when less than a minute remains", () => {
    expect(formatExpiryRemaining("2026-09-05T12:00:45.000Z", now)).toBe("45 seconds");
    expect(formatExpiryRemaining("2026-09-05T12:00:01.000Z", now)).toBe("1 second");
  });

  it("does not go negative after expiry", () => {
    expect(formatExpiryRemaining("2026-09-05T11:59:00.000Z", now)).toBe("0 seconds");
  });
});

describe("revealEffect", () => {
  it("states that the agent receives the raw value once", () => {
    expect(revealEffect(1)).toBe("The raw value is sent to this agent once and enters its chat.");
  });

  it("uses plural wording when one approval releases two fields", () => {
    expect(revealEffect(2)).toBe("The raw values are sent to this agent once and enter its chat.");
  });
});
