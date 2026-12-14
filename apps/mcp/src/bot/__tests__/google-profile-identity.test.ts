import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperatorRpcTransport } from "../../client.js";
import { ReplToolRuntime } from "../../tools/repl.js";
import { OperatorBroker } from "../broker/operator.js";
import { BROKER_CAPABILITIES, type BrokerRpcResponse } from "../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageInfo,
  type SquirewrightDriver,
} from "../driver/index.js";
import {
  countryFromAddress,
  googleIdentityFieldValue,
  readGoogleProfileIdentity,
  selectGoogleProfileAccount,
  type GoogleProfileIdentity,
} from "../google-profile-identity.js";
import type {
  DiscoveredGoogleAccount,
  ProviderIdentityFetchResponse,
} from "../provider-identity.js";

const MY_ACCOUNT = "https://myaccount.google.com";

// Fixtures follow the structure of Google's My Account pages: an account chip
// whose aria-label names the account, a page heading, and one link per row
// holding the row label followed by its value(s). Values here are invented.
function myAccountHtml(input: {
  email: string;
  chipName: string;
  heading: string;
  rows: ReadonlyArray<readonly [string, ...string[]]>;
}): string {
  const rows = input.rows
    .map(
      ([label, ...values]) =>
        `<a href="./row"><div class="r1"><div class="lbl">${label}</div><div class="val">${values
          .map((v) => `<div>${v}</div>`)
          .join("")}</div></div></a><p>Who can see this</p>`,
    )
    .join("\n");
  return `<!doctype html><html><head><title>${input.heading}</title>
<script>AF_initDataCallback({key:'ds:0', data:["Legal name","Script Only"]});</script></head>
<body><header><a class="gb" aria-label="Google Account: ${input.chipName}&#10;(${input.email})" role="button"></a></header>
<c-wiz><h1>${input.heading}</h1>
${rows}
</c-wiz></body></html>`;
}

function profileNamePage(email: string, chipName: string, legalName: string | null): string {
  return myAccountHtml({
    email,
    chipName,
    heading: "Name",
    rows: [
      ["Name", chipName],
      ["Nickname", "No nickname"],
      ...(legalName !== null ? ([["Legal name", legalName]] as const) : []),
    ],
  });
}

function personalInfoPage(
  email: string,
  chipName: string,
  options: { birthday?: string; homeAddress?: string } = {},
): string {
  return myAccountHtml({
    email,
    chipName,
    heading: "Personal info",
    rows: [
      ["Profile picture"],
      ["Name", chipName],
      ["Gender", "Rather not say"],
      ["Email", email],
      ["Phone", "(555) 010-0000"],
      ["Birthday", options.birthday ?? "Not set"],
      ["Language", "English (United States)"],
      ["Home address", options.homeAddress ?? "Not set"],
      ["Work address", "Not set"],
      ["Other addresses"],
    ],
  });
}

interface FixtureAccount {
  readonly email: string;
  readonly chipName: string;
  readonly legalName: string | null;
  readonly birthday?: string;
  readonly homeAddress?: string;
}

/** A cookie-jar fetcher over fixture accounts keyed by `/u/<slot>/`. */
function fixtureFetcher(
  slots: ReadonlyArray<FixtureAccount | null>,
  fetched: string[] = [],
): (url: string) => Promise<ProviderIdentityFetchResponse | null> {
  return async (url) => {
    fetched.push(url);
    const parsed = new URL(url);
    const match = /^\/u\/(\d+)\/(profile\/name|personal-info)$/.exec(parsed.pathname);
    if (parsed.origin !== MY_ACCOUNT || match === null) return null;
    const account = slots[Number(match[1])];
    if (account === undefined || account === null) {
      return {
        status: 200,
        finalUrl: "https://accounts.google.com/v3/signin/identifier?continue=x",
        bodyText: "<html><body>Sign in</body></html>",
      };
    }
    const bodyText =
      match[2] === "profile/name"
        ? profileNamePage(account.email, account.chipName, account.legalName)
        : personalInfoPage(account.email, account.chipName, {
            ...(account.birthday !== undefined ? { birthday: account.birthday } : {}),
            ...(account.homeAddress !== undefined ? { homeAddress: account.homeAddress } : {}),
          });
    return { status: 200, finalUrl: url, bodyText };
  };
}

const LEGAL: FixtureAccount = {
  email: "pat.example@gmail.com",
  chipName: "Pat",
  legalName: "Patricia Quinn Example",
  birthday: "March 4, 1990",
};

function fieldValues(profile: GoogleProfileIdentity) {
  return {
    first_name: googleIdentityFieldValue(profile, "first_name"),
    last_name: googleIdentityFieldValue(profile, "last_name"),
    full_name: googleIdentityFieldValue(profile, "full_name"),
    birthday: googleIdentityFieldValue(profile, "birthday"),
    country: googleIdentityFieldValue(profile, "country"),
  };
}

describe("Google profile identity reader", () => {
  it("reads the legal name and birthday, and leaves country unset when the home address is not set", async () => {
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([LEGAL]), {
      email: LEGAL.email,
      authUserIndex: 0,
    });
    expect(lookup.status).toBe("ok");
    if (lookup.status !== "ok") return;
    expect(fieldValues(lookup.profile)).toEqual({
      first_name: "Patricia",
      last_name: "Example",
      full_name: "Patricia Quinn Example",
      birthday: "March 4, 1990",
      // Language "English (United States)" must never become a country.
      country: null,
    });
  });

  it("falls back to a single-word display name when the legal name is unset, leaving last_name unknown", async () => {
    const account: FixtureAccount = {
      email: "robin@gmail.com",
      chipName: "Robin",
      legalName: null,
    };
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([account]), {
      email: account.email,
      authUserIndex: 0,
    });
    expect(lookup.status).toBe("ok");
    if (lookup.status !== "ok") return;
    expect(fieldValues(lookup.profile)).toEqual({
      first_name: "Robin",
      last_name: null,
      full_name: "Robin",
      birthday: null,
      country: null,
    });
  });

  it("treats an 'Add legal name' row as unset and decodes HTML entities in names", async () => {
    const withPrompt: FixtureAccount = {
      email: "zoe@gmail.com",
      chipName: "Zo&#235; O&#39;Brien",
      legalName: "Add legal name",
    };
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([withPrompt]), {
      email: withPrompt.email,
      authUserIndex: 0,
    });
    expect(lookup.status).toBe("ok");
    if (lookup.status !== "ok") return;
    expect(lookup.profile.legalName).toBeNull();
    expect(googleIdentityFieldValue(lookup.profile, "full_name")).toBe("Zoë O'Brien");
    expect(googleIdentityFieldValue(lookup.profile, "last_name")).toBe("O'Brien");
  });

  it("reports not_signed_in when the profile page redirects to Google sign-in", async () => {
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([null]), {
      email: LEGAL.email,
      authUserIndex: 0,
    });
    expect(lookup).toEqual({ status: "unavailable", reason: "not_signed_in" });
  });

  it("refuses a profile page that belongs to a different account than the signup's", async () => {
    // Slot 1 serves another account, e.g. after Google reorders multi-login slots.
    const other: FixtureAccount = { ...LEGAL, email: "someone.else@gmail.com" };
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([LEGAL, other]), {
      email: LEGAL.email,
      authUserIndex: 1,
    });
    expect(lookup).toEqual({ status: "unavailable", reason: "account_mismatch" });
  });

  it("reads the requested multi-login slot", async () => {
    const second: FixtureAccount = {
      email: "work@company.com",
      chipName: "Sam",
      legalName: "Samuel Work",
    };
    const fetched: string[] = [];
    const lookup = await readGoogleProfileIdentity(fixtureFetcher([LEGAL, second], fetched), {
      email: second.email,
      authUserIndex: 1,
    });
    expect(lookup.status === "ok" && lookup.profile.legalName).toBe("Samuel Work");
    expect(fetched).toEqual([
      `${MY_ACCOUNT}/u/1/profile/name?hl=en`,
      `${MY_ACCOUNT}/u/1/personal-info?hl=en`,
    ]);
  });

  it("reads a row's value only from inside that row, never from help text or headings around it", async () => {
    const email = "empty.rows@gmail.com";
    const chip = `<a aria-label="Google Account: (${email})" role="button"></a>`;
    const row = (label: string, value = "") =>
      `<a href="#"><div>${label}</div><div>${value}</div></a><p>Who can see this</p>`;
    const pages: Record<string, string> = {
      "/u/0/profile/name": `<html><body>${chip}<h1>Name</h1><div>Changes appear across Google</div>${row("Name", "Robin")}${row("Legal name")}<div>Who can see your legal name</div></body></html>`,
      "/u/0/personal-info": `<html><body>${chip}<h1>Personal info</h1>${row("Birthday")}${row("Home address")}</body></html>`,
    };
    const lookup = await readGoogleProfileIdentity(
      async (url) => {
        const body = pages[new URL(url).pathname];
        return body !== undefined ? { status: 200, finalUrl: url, bodyText: body } : null;
      },
      { email, authUserIndex: 0 },
    );
    expect(lookup).toEqual({
      status: "ok",
      complete: true,
      profile: {
        email,
        legalName: null,
        displayName: "Robin",
        birthday: null,
        country: null,
      },
    });
  });

  it("marks a lookup incomplete when one profile page could not be read", async () => {
    const fetch = fixtureFetcher([LEGAL]);
    const lookup = await readGoogleProfileIdentity(
      async (url) => (url.includes("/profile/name") ? null : await fetch(url)),
      { email: LEGAL.email, authUserIndex: 0 },
    );
    expect(lookup.status === "ok" && lookup.complete).toBe(false);
    expect(lookup.status === "ok" && lookup.profile.legalName).toBeNull();
  });

  it("takes country only from a country the home address names explicitly", () => {
    expect(countryFromAddress(["10 Example Street, London SW1A 2AA, UK"])).toBe("United Kingdom");
    expect(countryFromAddress(["1 Example Ave, Springfield, IL 62704, US"])).toBe("United States");
    // Georgia is also a US state, so it does not name a country on its own.
    expect(countryFromAddress(["1 Peachtree St, Atlanta, Georgia"])).toBeNull();
    expect(countryFromAddress(["1 Rue Exemple", "75001 Paris", "France"])).toBe("France");
    expect(countryFromAddress(["123 Main St, Springfield, IL 62704"])).toBeNull();
    expect(countryFromAddress([])).toBeNull();
  });

  it("selects the signup's Google account and reports ambiguity instead of guessing", () => {
    const accounts: DiscoveredGoogleAccount[] = [
      { email: "a@gmail.com", authUserIndex: 0 },
      { email: "b@gmail.com", authUserIndex: 1 },
    ];
    expect(selectGoogleProfileAccount({ accounts: [] })).toEqual({
      ok: false,
      reason: "not_signed_in",
    });
    expect(selectGoogleProfileAccount({ accounts: accounts.slice(0, 1) })).toEqual({
      ok: true,
      account: accounts[0],
    });
    expect(selectGoogleProfileAccount({ accounts })).toEqual({
      ok: false,
      reason: "ambiguous_account",
    });
    expect(selectGoogleProfileAccount({ accounts, requested: "B@gmail.com" })).toEqual({
      ok: true,
      account: accounts[1],
    });
    expect(selectGoogleProfileAccount({ accounts, requested: "c@gmail.com" })).toEqual({
      ok: false,
      reason: "account_not_signed_in",
    });
    expect(selectGoogleProfileAccount({ accounts, preferredEmail: "b@gmail.com" })).toEqual({
      ok: true,
      account: accounts[1],
    });
    expect(
      selectGoogleProfileAccount({
        accounts,
        signIns: { "a@gmail.com": "2026-12-12T00:00:00Z", "b@gmail.com": "2026-12-11T00:00:00Z" },
      }),
    ).toEqual({ ok: true, account: accounts[0] });
    // Connecting a multi-account profile stamps every account with the same time.
    expect(
      selectGoogleProfileAccount({
        accounts,
        signIns: { "a@gmail.com": "2026-12-12T00:00:00Z", "b@gmail.com": "2026-12-12T00:00:00Z" },
      }),
    ).toEqual({ ok: false, reason: "ambiguous_account" });
  });
});

// --- REPL page.fillIdentity through the operator broker ----------------------

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface TypedCall {
  readonly selector: string;
  readonly text: string;
  readonly via: "type" | "select";
}

function startBroker(slots: ReadonlyArray<FixtureAccount | null>) {
  const root = mkdtempSync(join(tmpdir(), "ts-google-profile-"));
  tempDirs.push(root);
  const defaultDir = join(root, "chrome-profile");
  mkdirSync(defaultDir, { recursive: true });
  vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", defaultDir);
  vi.stubEnv("TRUSTY_SQUIRE_PROFILES_DIR", join(root, "profiles"));

  const typed: TypedCall[] = [];
  const fetched: string[] = [];
  const fetchText = fixtureFetcher(slots, fetched);
  const selectorOf = (target: unknown): string =>
    (target as { selector?: string }).selector ?? JSON.stringify(target);
  let opened = 0;

  const createStubDriver = (): SquirewrightDriver => {
    const ctxId = asOpaqueContextId(`ctx_${opened}`);
    const pageId = asOpaquePageId(`page_${opened}`);
    opened += 1;
    const pageInfo: OpaquePageInfo = {
      handle: { contextId: ctxId, pageId, docGen: asDocumentGeneration(1) },
      url: "https://www.amd.example/en/registration/ai-dev-program-sign-up-form.html",
      origin: "https://www.amd.example",
    };
    return {
      transportKind: "pipe",
      listPages: async () => [pageInfo],
      currentPage: async () => pageInfo,
      newPage: async () => pageInfo,
      closePage: async () => undefined,
      navigate: async () => undefined,
      click: async () => undefined,
      type: async (target: unknown, text: string) => {
        if (selectorOf(target) === "#broken") {
          throw new Error(`target_focus_failed: could not type ${text}`);
        }
        typed.push({ selector: selectorOf(target), text, via: "type" });
      },
      select: async (target: unknown, option: string) => {
        typed.push({ selector: selectorOf(target), text: option, via: "select" });
        return option;
      },
      press: async () => undefined,
      scroll: async () => undefined,
      screenshot: async () => "",
      observe: async () => ({
        root: { id: "m:1", tag: "body", visible: true, children: [] },
        elements: [],
        url: pageInfo.url,
        origin: pageInfo.origin,
        // The page reflects what was typed, as a real form's values would.
        title: `AMD sign-up: ${typed.map((t) => t.text).join(" | ")}`,
        mode: "ax",
        truncated: false,
      }),
      listFrames: async () => [],
      resolveFrameInfo: async () => null,
      evaluate: async () => typed.map((t) => t.text),
      evaluateInFrame: async () => null,
      attemptLocalCaptcha: async () => ({ status: "none" }),
      bindCeremonyGate: () => () => undefined,
      getPageOwnershipInfo: () => ({ targetId: "target_1", openerTargetId: null }),
      drainLineageEvents: () => ({ openedPages: [], closedPages: [] }),
      close: async () => undefined,
      readProviderIdentities: async () => ({
        google: slots.flatMap((account, authUserIndex) =>
          account !== null ? [{ email: account.email, authUserIndex }] : [],
        ),
        github: [],
        activeGitHubUsername: null,
      }),
      readGoogleProfileIdentity: async (account: DiscoveredGoogleAccount) =>
        await readGoogleProfileIdentity(fetchText, account),
    } as unknown as SquirewrightDriver;
  };

  const broker = new OperatorBroker({
    registryBaseUrl: "https://registry.test",
    squirewrightDriverFactory: async () => createStubDriver(),
  });
  const principal = { agentId: "test-agent", clientId: "client-1" };
  const ownedSessions = new Set<string>();
  const transport: OperatorRpcTransport = {
    capabilities: async () => BROKER_CAPABILITIES,
    assertRpcV1: async () => undefined,
    hasSession: (id) => ownedSessions.has(id),
    defaultSessionId: () => [...ownedSessions][0],
    openReplSession: async (url, requestId, signal, _notifyUser, options) => {
      const res = await broker.open(
        principal,
        {
          serviceUrl: url,
          repl: true,
          ...(options?.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}),
        },
        requestId ?? "open-req",
        signal,
      );
      if (res.sessionId !== undefined) ownedSessions.add(res.sessionId);
      return res;
    },
    closeReplSession: async (sessionId, requestId) => {
      ownedSessions.delete(sessionId);
      return await broker.closeSession(principal, { sessionId }, requestId ?? "close-req");
    },
    rpc: async (req, requestId, signal): Promise<BrokerRpcResponse> =>
      await broker.rpc(principal, { rpcVersion: 1, ...req }, requestId ?? "rpc-req", signal),
    abortRpc: async (requestId) => {
      broker.abort(principal, requestId);
    },
    createRpcClient: async () => ({
      call: async (method: string, params: Record<string, unknown>, id?: string) => {
        if (method === "rpc") return await broker.rpc(principal, params, id ?? "repl-call");
        throw new Error(`Unexpected wire call: ${method}`);
      },
      abort: async (requestId: string) => {
        broker.abort(principal, requestId);
      },
    }),
  };
  return { broker, transport, typed, fetched };
}

// The AMD AI Developer Program form asks for first name, last name and country.
const AMD_FORM_CODE = `
  const sel = (selector) => ({ kind: "selector", selector });
  return {
    first: await page.fillIdentity(sel("#firstName"), "first_name"),
    last: await page.fillIdentity(sel("#lastName"), "last_name"),
    country: await page.fillIdentity(sel("#country"), "country", { select: true }),
  };
`;

describe("page.fillIdentity over the REPL", () => {
  it("fills an AMD-shaped signup form's name fields from the Google profile and returns needs_value for country (Reproduction amd-identity stand-in)", async () => {
    const { broker, transport, typed, fetched } = startBroker([LEGAL]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/en/registration/ai-dev-program-sign-up-form.html",
        code: AMD_FORM_CODE,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(turn.value).toEqual({
        first: { status: "filled", field: "first_name", source: "google_profile" },
        last: { status: "filled", field: "last_name", source: "google_profile" },
        country: { status: "needs_value", field: "country", reason: "not_in_profile" },
      });
      expect(typed).toEqual([
        { selector: "#firstName", text: "Patricia", via: "type" },
        { selector: "#lastName", text: "Example", via: "type" },
      ]);
      // Both profile pages are read once and cached for the session.
      expect(fetched).toHaveLength(2);
      // Profile values never reach the model: not in the value, output or receipts.
      const visible = JSON.stringify(turn);
      for (const secret of ["Patricia", "Example", "March 4, 1990", "Quinn"]) {
        expect(visible).not.toContain(secret);
      }
      expect(
        turn.receipts.filter((r) => r.method === "page.fillIdentity").map((r) => r.status),
      ).toEqual(["ok", "ok", "ok"]);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });

  it("keeps filled profile values out of later observe, evaluate and error output", async () => {
    const short: FixtureAccount = { ...LEGAL, legalName: "Al Example" };
    const { broker, transport, typed } = startBroker([short]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/signup",
        code: `
          const sel = (selector) => ({ kind: "selector", selector });
          await page.fillIdentity(sel("#lastName"), "last_name");
          await page.fillIdentity(sel("#fullName"), "full_name");
          const observed = await page.observe();
          const evaluated = await page.evaluate("1");
          let failure = null;
          try {
            await page.fillIdentity(sel("#broken"), "first_name");
          } catch (err) {
            failure = String(err && err.message);
          }
          return { title: observed.title, evaluated, failure };
        `,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(typed.map((t) => t.text)).toEqual(["Example", "Al Example"]);
      const value = turn.value as { title: string; evaluated: unknown; failure: string | null };
      expect(value.title).toContain("AMD sign-up:");
      expect(value.failure).toContain("target_focus_failed");
      const visible = JSON.stringify(turn);
      expect(visible).not.toContain("Example");
      // "Al" is too short for the output scrubber; the error path still redacts it.
      expect(value.failure).not.toMatch(/\bAl\b/);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });

  it("rejects a blank account instead of reusing the default account's profile", async () => {
    const { broker, transport, typed } = startBroker([LEGAL]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/signup",
        code: `
          const sel = { kind: "selector", selector: "#firstName" };
          await page.fillIdentity(sel, "first_name");
          try {
            return await page.fillIdentity(sel, "first_name", { account: "   " });
          } catch (err) {
            return { rejected: true };
          }
        `,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(turn.value).toEqual({ rejected: true });
      expect(typed).toHaveLength(1);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });

  it("types a caller-supplied value instead of the profile value", async () => {
    const { broker, transport, typed, fetched } = startBroker([LEGAL]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/signup",
        code: `return await page.fillIdentity({ kind: "selector", selector: "#firstName" }, "first_name", { value: "Callerchosen" });`,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(turn.value).toEqual({ status: "filled", field: "first_name", source: "caller" });
      expect(typed).toEqual([{ selector: "#firstName", text: "Callerchosen", via: "type" }]);
      expect(fetched).toEqual([]);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });

  it("returns needs_value instead of guessing when several Google accounts are signed in", async () => {
    const second: FixtureAccount = {
      email: "work@company.com",
      chipName: "Sam",
      legalName: "Sam Work",
    };
    const { broker, transport, typed } = startBroker([LEGAL, second]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/signup",
        code: `
          const sel = { kind: "selector", selector: "#firstName" };
          return {
            guessed: await page.fillIdentity(sel, "first_name"),
            chosen: await page.fillIdentity(sel, "first_name", { account: "work@company.com" }),
          };
        `,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(turn.value).toEqual({
        guessed: { status: "needs_value", field: "first_name", reason: "ambiguous_account" },
        chosen: { status: "filled", field: "first_name", source: "google_profile" },
      });
      expect(typed).toEqual([{ selector: "#firstName", text: "Sam", via: "type" }]);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });

  it("returns needs_value in an ephemeral context, which has no Google sign-in", async () => {
    const { broker, transport, typed, fetched } = startBroker([LEGAL]);
    const runtime = new ReplToolRuntime(transport);
    try {
      const turn = await runtime.execute({
        url: "https://www.amd.example/signup",
        ephemeral: true,
        code: `return await page.fillIdentity({ kind: "selector", selector: "#lastName" }, "last_name");`,
        close: true,
      });
      expect(turn.ok).toBe(true);
      expect(turn.value).toEqual({
        status: "needs_value",
        field: "last_name",
        reason: "ephemeral_context",
      });
      expect(typed).toEqual([]);
      expect(fetched).toEqual([]);
    } finally {
      await runtime.closeAll();
      await broker.shutdown();
    }
  });
});
