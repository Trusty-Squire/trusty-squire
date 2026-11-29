// The option-building causes of low-confidence stops, and the language-neutral
// credential-change guard. Rows are taken from the traced drives they fixed.
import { describe, expect, it } from "vitest";
import {
  admitsChoice,
  buildDriveQuestions,
  candidateDestinations,
  DRIVE_EMAIL_CODE_QUESTION,
  decideAfterJev,
  driveActionRetry,
  driveTargetSets,
  elementState,
  emailCodeCandidates,
  emptyDriveState,
  isCredentialMutationConfirmRow,
  isCredentialRowControl,
  isSubmitLikeRow,
  pageHasUntriedPendingAction,
  recordUndeliveredDecision,
  recordWaitingDecision,
  stableControlKey,
  waitingFieldsByControl,
  type WireRow,
} from "../operate-drive.js";
import type { JevAnswer } from "../jev-client.js";
import { driveRowsFromSnapshot, type DriveSnapshot } from "../drive-snapshot.js";

function answer(
  criteria: Record<string, string>,
  probabilities: Record<string, number>,
): JevAnswer {
  const full = Object.fromEntries(
    Object.keys(criteria).map((key) => [key, probabilities[key] ?? 0]),
  );
  const [choice, confidence] = Object.entries(full).sort((a, b) => b[1] - a[1])[0]!;
  return { choice, confidence, probabilities: full };
}

function choiceCriteria(
  questions: ReturnType<typeof buildDriveQuestions>,
  name: string,
): Record<string, string> {
  const question = questions[name];
  if (question?.type !== "choice") throw new Error(`missing ${name}`);
  return question.criteria;
}

function slugFor(criteria: Record<string, string>, label: string): string {
  const slug = Object.keys(criteria).find((key) => criteria[key]!.startsWith(label));
  if (slug === undefined) throw new Error(`no option ${label}`);
  return slug;
}

it("retries the form edit when Jev splits between typing and waiting", () => {
  // Captured /signup controls from the live broker's next-click diagnosis.
  const url = "https://100milionseek.top/signup";
  const rows: WireRow[] = [
    ["@e:f0d22", "b", "Create my key|s=d|v=offscreen|a=submit|fm=1"],
    ["@e:f0d18", "l", "Refresh availability|u=https://100milionseek.top/signup?lang=en"],
    [
      "@e:f0d19",
      "t",
      "Email Use an address that can receive mail. We check that its domain has a mail server before the human check. One account per inbox: name+tag and dotted Gmail addresses count as the same inbox. Used only to identify your account.|f=email|s=r|w=254|ph=you@example.com|fm=1",
    ],
    [
      "@e:f0d23",
      "l",
      "Lost your key? Get a new one by email.|f=email|v=offscreen|u=https://100milionseek.top/recover",
    ],
  ];
  const goal = "Reuse the existing account or create one free account with the connected email.";
  const facts = { email: "connected@example.test" };
  const questions = buildDriveQuestions(rows, facts, goal, false, [], url);
  const operations = choiceCriteria(questions, "operation");
  const firstVote = {
    ...answer(operations, {
      WAIT: 0.59,
      TYPE_TEXT: 0.33,
      BLOCKED: 0.03,
      NONE_OF_THESE: 0.01,
      SCROLL: 0.03,
      CLICK: 0.01,
    }),
    confidence: 0.54,
  };
  expect(admitsChoice(operations, firstVote)).toMatchObject({ kind: "low_confidence" });
  const retry = driveActionRetry(questions);
  const criteria = retry!.question.criteria;
  const email = slugFor(criteria, "TYPE_TEXT Email");
  expect(criteria).toHaveProperty("WAIT");
  const secondVote = { ...answer(criteria, { [email]: 0.9, WAIT: 0.1 }), confidence: 0.8 };
  expect(admitsChoice(criteria, secondVote)).toEqual({ ok: true });
});

it("offers the editable name in Gemini's form-less Create key dialog", () => {
  const url = "https://aistudio.google.com/apikey";
  const rows: WireRow[] = [
    ["@e:f0d42", "b", "Close dialog"],
    ["@e:f0d43", "t", "Name your key|n=Gemini API Key 3"],
    ["@e:f0d44", "combobox", "Default Gemini Project|a=picker"],
    ["@e:f0d45", "b", "Cancel"],
    ["@e:f0d46", "b", "Create key"],
  ];
  const goal = "Create an API key with the supplied label for the free project.";
  const facts = { label: "grunt" };
  const questions = buildDriveQuestions(rows, facts, goal, false, [], url);
  const operation = answer(choiceCriteria(questions, "operation"), {
    CLICK: 0.29,
    TYPE_TEXT: 0.28,
    WAIT: 0.25,
    NONE_OF_THESE: 0.18,
  });
  const menu = driveActionRetry(questions)!;
  const typeName = slugFor(menu.question.criteria, "TYPE_TEXT Name your key");
  const input = {
    rows,
    facts,
    goal,
    questions,
    pageUrl: url,
    lastFingerprint: null,
    lastActionKey: null,
    fingerprint: "gemini-dialog",
    answers: {
      operation,
      form_value_1: answer(choiceCriteria(questions, "form_value_1"), { label: 1 }),
    },
  };
  expect(decideAfterJev(input)).toMatchObject({ kind: "low_confidence" });
  expect(
    decideAfterJev({
      ...input,
      retry: { menu, answer: answer(menu.question.criteria, { [typeName]: 0.95, WAIT: 0.05 }) },
    }),
  ).toMatchObject({ kind: "act", action: { kind: "type", target: "@e:f0d43", text: "grunt" } });
});

it("uses a separate judgment for one specific Gemini key when the click vote is split", () => {
  const url = "https://aistudio.google.com/api-keys";
  const rows: WireRow[] = [
    ["@e:f0d27", "b", "Copy API key|ctx=Default ...abcd Free tier"],
    ["@e:f0d35", "b", "Copy API key|ctx=Default ...wxyz Free tier"],
    ["@e:f0d19", "b", "Create API key"],
  ];
  const goal = "Reuse one API key on the Free tier.";
  const facts = {};
  const questions = buildDriveQuestions(rows, facts, goal, false, [], url);
  const clicks = choiceCriteria(questions, "CLICK_target");
  const [copyA, copyB, create] = Object.keys(clicks);
  const menu = driveActionRetry(questions)!;
  const key = `CLICK:${copyA}`;
  const input = {
    rows,
    facts,
    goal,
    questions,
    pageUrl: url,
    lastFingerprint: null,
    lastActionKey: null,
    fingerprint: "gemini-keys",
    answers: {
      operation: answer(choiceCriteria(questions, "operation"), { CLICK: 1 }),
      CLICK_target: answer(clicks, { [copyA!]: 0.34, [copyB!]: 0.33, [create!]: 0.33 }),
    },
  };
  const selection = answer(menu.question.criteria, {
    [key]: 0.34,
    [`CLICK:${copyB}`]: 0.33,
    BLOCKED: 0.33,
  });
  expect(decideAfterJev(input)).toMatchObject({ kind: "low_confidence" });
  expect(
    decideAfterJev({
      ...input,
      retry: { menu, answer: selection, proposal: { key, answer: { noul: 0.2 } } },
    }),
  ).toMatchObject({ kind: "low_confidence" });
  expect(
    decideAfterJev({
      ...input,
      retry: { menu, answer: selection, proposal: { key, answer: { noul: 0.9 } } },
    }),
  ).toMatchObject({ kind: "act", action: { kind: "click", target: "@e:f0d27" } });
});

it("offers a recovery action and a stop on Groq's unchanged error page", () => {
  const url = "https://console.groq.com/keys";
  const rows: WireRow[] = [
    ["@e:f0d1", "l", "Groq Status|u=https://groqstatus.com/"],
    ["@e:f0d2", "l", "Return to Dashboard|u=https://console.groq.com/"],
    ["@e:f0d3", "l", "Retry|u=https://console.groq.com/keys"],
  ];
  const goal = "Get an API key for the free organization.";
  const facts = {};
  const sets = driveTargetSets(rows, facts, false, [], url, new Map(), (text) => text, [
    stableControlKey(rows[2]!, url),
  ]);
  const questions = buildDriveQuestions(rows, facts, goal, false, [], url, new Map(), sets);
  const operation = answer(choiceCriteria(questions, "operation"), {
    BLOCKED: 0.29,
    CLICK: 0.28,
    GO_BACK: 0.22,
    NONE_OF_THESE: 0.21,
  });
  const menu = driveActionRetry(questions)!;
  const dashboard = slugFor(menu.question.criteria, "CLICK Return to Dashboard");
  expect(Object.values(menu.question.criteria)).not.toContain("CLICK Retry");
  const input = {
    rows,
    facts,
    goal,
    sets,
    questions,
    pageUrl: url,
    lastFingerprint: "groq-error",
    lastActionKey: "@e:f0d3",
    fingerprint: "groq-error",
    answers: { operation },
  };
  expect(decideAfterJev(input)).toMatchObject({ kind: "low_confidence" });
  expect(
    decideAfterJev({
      ...input,
      retry: { menu, answer: answer(menu.question.criteria, { [dashboard]: 0.9, BLOCKED: 0.1 }) },
    }),
  ).toMatchObject({ kind: "act", action: { kind: "click", target: "@e:f0d2" } });
  expect(
    decideAfterJev({
      ...input,
      retry: { menu, answer: answer(menu.question.criteria, { BLOCKED: 0.9, [dashboard]: 0.1 }) },
    }),
  ).toMatchObject({ kind: "stuck" });
  expect(
    decideAfterJev({
      ...input,
      answers: { ...input.answers, dead_end: { noul: 0.91 } },
      retry: {
        menu,
        answer: answer(menu.question.criteria, { [dashboard]: 0.36, BLOCKED: 0.33, WAIT: 0.31 }),
      },
    }),
  ).toMatchObject({ kind: "stuck", confidence: 0.91 });
});

describe("submit detection uses the page's own marker", () => {
  // Darus register form (squire-1.1.58 L160): "Register now" in Indonesian.
  const darus: WireRow[] = [
    ["@e:f0d1", "t", "Nama Anda|s=r|ph=Nama Anda|fm=1"],
    ["@e:f0d2", "t", "username|s=r|fm=1"],
    ["@e:f0d3", "b", "Daftar sekarang|s=d|a=submit|fm=1"],
    ["@e:f0d4", "l", "Daftar|u=https://gateway.darusalfatah.id/masuk?mode=register"],
  ];

  it("counts a form's a=submit control whatever its words", () => {
    expect(isSubmitLikeRow(darus[2]!)).toBe(true);
    expect(isSubmitLikeRow(["@e:x", "b", "Simpan|a=submit|fm=2"])).toBe(true);
  });

  it("does not count a type=submit button outside any form", () => {
    // Fikra's dark-mode toggle (squire-1.1.58 L342) submits nothing.
    expect(isSubmitLikeRow(["@e:f0d2", "b", "☾|a=submit"])).toBe(false);
  });

  it("preserves the existing submit labels without a marker", () => {
    for (const label of ["Submit", "Continue", "Create Account", "Register", "Next", "Pay now"]) {
      expect(isSubmitLikeRow(["@e:x", "b", `${label}|fm=1`])).toBe(true);
    }
  });

  it("keeps navigation and carousel guards ahead of submit markers", () => {
    expect(
      isSubmitLikeRow(["@e:link", "l", "Create Account|u=https://x.test/signup|a=submit|fm=1"]),
    ).toBe(false);
    expect(isSubmitLikeRow(["@e:slide", "b", "Next slide|a=submit|fm=1"])).toBe(false);
  });

  it("offers the hinted fields of a non-English form for typing", () => {
    const url = "https://gateway.darusalfatah.id/masuk?mode=register";
    const facts = { plan: "free", project_name: "grunt" };
    const sets = driveTargetSets(darus, facts, false, [], url);
    expect(sets.operations).toContain("TYPE_TEXT");
    expect(sets.TYPE_TEXT.map((candidate) => candidate.ref)).toEqual(["@e:f0d1", "@e:f0d2"]);
    const questions = buildDriveQuestions(darus, facts, "register grunt", false, [], url);
    expect(Object.keys(questions).filter((name) => name.startsWith("form_value"))).toHaveLength(2);
  });
});

describe("links to the same place are one answer", () => {
  // LiveKit settings (squire-1.1.57 L1062): .47 / .44 over two links to one page.
  const url = "https://cloud.livekit.io/projects/p_1/settings";
  const rows: WireRow[] = [
    ["@e:a", "l", "Observability|u=https://cloud.livekit.io/projects/p_1/settings/observability"],
    [
      "@e:b",
      "l",
      "Observability settings|v=offscreen|u=https://cloud.livekit.io/projects/p_1/settings/observability",
    ],
    ["@e:c", "l", "Members|u=https://cloud.livekit.io/projects/p_1/settings/members"],
    ["@e:d", "b", "Switch project"],
  ];
  const sets = driveTargetSets(rows, {}, false, [], url);
  const questions = buildDriveQuestions(
    rows,
    {},
    "turn observability off",
    false,
    [],
    url,
    new Map(),
    sets,
  );
  const ops = choiceCriteria(questions, "operation");
  const targets = choiceCriteria(questions, "CLICK_target");
  const split = answer(targets, {
    [slugFor(targets, "Observability settings")]: 0.44,
    [slugFor(targets, "Observability")]: 0.47,
    [slugFor(targets, "Members")]: 0.05,
    [slugFor(targets, "Switch project")]: 0.04,
  });

  it("keeps long destinations distinct through snapshot conversion and admission", () => {
    const prefix = `https://cloud.livekit.io/${"x".repeat(130)}`;
    const snapshot: DriveSnapshot = {
      url,
      title: "Settings",
      headings: [],
      text: "",
      fingerprint: "fp",
      documentEpoch: "1",
      omittedValues: 0,
      scriptMs: 0,
      wallMs: 0,
      elements: [
        {
          ref: "@e:a",
          role: "link",
          label: "First",
          href: `${prefix}/first`,
          operations: ["click"],
          frameOrdinal: 0,
        },
        {
          ref: "@e:b",
          role: "link",
          label: "Second",
          href: `${prefix}/second`,
          operations: ["click"],
          frameOrdinal: 0,
        },
        { ref: "@e:c", role: "button", label: "Other", operations: ["click"], frameOrdinal: 0 },
      ],
    };
    const admission = () => {
      const candidates = driveTargetSets(driveRowsFromSnapshot(snapshot), {}, false, [], url).CLICK;
      const criteria = Object.fromEntries(
        candidates.map((candidate) => [candidate.slug, candidate.row[2]!.split("|")[0]!]),
      );
      const votes = answer(criteria, {
        [slugFor(criteria, "First")]: 0.47,
        [slugFor(criteria, "Second")]: 0.44,
        [slugFor(criteria, "Other")]: 0.09,
      });
      return admitsChoice(criteria, votes, {
        destinations: candidateDestinations(candidates, url),
      });
    };
    expect(admission()).toMatchObject({ kind: "low_confidence" });
    snapshot.elements[1]!.href = snapshot.elements[0]!.href!;
    expect(admission()).toEqual({ ok: true });
  });

  it.each([
    "javascript:void(0)",
    " JavaScript:void(0) ",
    "#",
    "#panel",
    " #panel ",
    url,
    `${url}#`,
    `${url}#panel`,
    "./settings",
    "./settings#panel",
    "mailto:team@example.test",
    "data:text/plain,action",
    "http://[",
    "   ",
  ])("does not merge distinct actions sharing the placeholder %s", (href) => {
    const candidates = sets.CLICK.map((candidate) => ({
      ...candidate,
      row:
        candidate.row[1] === "l"
          ? ([candidate.ref, candidate.row[1], `${candidate.description}|u=${href}`] as WireRow)
          : candidate.row,
    }));
    const votes = answer(targets, {
      [slugFor(targets, "Observability")]: 0.47,
      [slugFor(targets, "Observability settings")]: 0.44,
      [slugFor(targets, "Members")]: 0.09,
    });
    const destinations = candidateDestinations(candidates, url);
    expect(admitsChoice(targets, votes, { destinations })).toMatchObject({
      kind: "low_confidence",
    });
    expect(
      decideAfterJev({
        answers: { operation: answer(ops, { CLICK: 1 }), CLICK_target: votes },
        rows: candidates.map((candidate) => candidate.row),
        facts: {},
        lastFingerprint: null,
        lastActionKey: null,
        fingerprint: "fp",
        goal: "open settings",
        pageUrl: url,
        questions,
        sets: { ...sets, CLICK: candidates },
      }),
    ).toMatchObject({ kind: "low_confidence" });
  });

  it.each([
    "/projects/p_1/observability",
    "https://cloud.livekit.io/other#panel",
    "http://cloud.livekit.io/other",
    `${url}?view=other#panel`,
  ])("keeps equivalent real navigation links to %s", (href) => {
    const candidates = sets.CLICK.map((candidate) => ({
      ...candidate,
      row:
        candidate.row[1] === "l"
          ? ([candidate.ref, candidate.row[1], `${candidate.description}|u=${href}`] as WireRow)
          : candidate.row,
    }));
    expect(
      admitsChoice(targets, split, { destinations: candidateDestinations(candidates, url) }),
    ).toEqual({ ok: true });
  });

  it("ignores a same-destination twin as the runner-up", () => {
    expect(admitsChoice(targets, split)).toMatchObject({ kind: "low_confidence" });
    expect(
      admitsChoice(targets, split, { destinations: candidateDestinations(sets.CLICK, url) }),
    ).toEqual({ ok: true });
  });

  it("acts on the split pick when the operation is sure", () => {
    const decision = decideAfterJev({
      answers: { operation: answer(ops, { CLICK: 0.9, DONE: 0.1 }), CLICK_target: split },
      rows,
      facts: {},
      lastFingerprint: null,
      lastActionKey: null,
      fingerprint: "fp",
      goal: "turn observability off",
      pageUrl: url,
      sets,
      questions,
    });
    expect(decision).toMatchObject({ kind: "act", action: { kind: "click", target: "@e:a" } });
  });

  it("still counts a different destination as the runner-up", () => {
    const destinations = candidateDestinations(sets.CLICK, url);
    destinations[slugFor(targets, "Observability settings")] = "https://cloud.livekit.io/other";
    expect(admitsChoice(targets, split, { destinations })).toMatchObject({
      kind: "low_confidence",
    });
  });
});

describe("a confident target derives the operation", () => {
  // Zro API keys (squire-1.1.56 L56): CLICK .53 vs SCROLL .33, "Create key" .89.
  const url = "https://zro.moonmath.ai/api-keys";
  const rows: WireRow[] = [
    ["@e:f0d1", "b", "Create key"],
    ["@e:f0d2", "l", "Overview|u=https://zro.moonmath.ai/"],
    ["@e:f0d3", "l", "Docs|v=offscreen|u=https://zro.moonmath.ai/docs"],
  ];
  const goal = "create one API key for grunt";
  const sets = driveTargetSets(rows, {}, false, [], url);
  const questions = buildDriveQuestions(rows, {}, goal, false, [], url, new Map(), sets);
  const ops = choiceCriteria(questions, "operation");
  const targets = choiceCriteria(questions, "CLICK_target");
  const decide = (operation: Record<string, number>, target = 0.89) =>
    decideAfterJev({
      answers: {
        operation: answer(ops, operation),
        CLICK_target: answer(targets, {
          [slugFor(targets, "Create key")]: target,
          [slugFor(targets, "Overview")]: 1 - target,
        }),
      },
      rows,
      facts: {},
      lastFingerprint: null,
      lastActionKey: null,
      fingerprint: "fp",
      goal,
      pageUrl: url,
      sets,
      questions,
    });

  it("clicks a confident target through a CLICK / SCROLL split", () => {
    expect(ops).toHaveProperty("SCROLL");
    expect(decide({ CLICK: 0.53, SCROLL: 0.33, NONE_OF_THESE: 0.14 })).toMatchObject({
      kind: "act",
      action: { kind: "click", target: "@e:f0d1" },
      confidence: 0.89,
    });
    expect(decide({ SCROLL: 0.46, CLICK: 0.31, NONE_OF_THESE: 0.23 })).toMatchObject({
      kind: "act",
      action: { kind: "click", target: "@e:f0d1" },
    });
  });

  it("keeps the bar on acting at all and on the target", () => {
    // Acting vs stopping is still the question: CLICK + SCROLL under the bar refuses.
    expect(decide({ CLICK: 0.5, NONE_OF_THESE: 0.3, BLOCKED: 0.2 })).toMatchObject({
      kind: "low_confidence",
    });
    expect(decide({ CLICK: 0.53, SCROLL: 0.33, NONE_OF_THESE: 0.14 }, 0.56)).toMatchObject({
      kind: "low_confidence",
    });
    // A fixed choice on top is never derived into a click.
    expect(decide({ DONE: 0.45, CLICK: 0.3, SCROLL: 0.25 })).toMatchObject({
      kind: "low_confidence",
    });
  });
});

describe("an offscreen click target takes the SCROLL share", () => {
  // Openference /user/tokens (squire-1.1.61 L69137, §25 v4.1/v5 replay):
  // CLICK .47 vs SCROLL .39, and "Reveal full key" below the fold .58 vs the
  // visible "New Key" .38, so neither the operation nor the target reached .6.
  const url = "https://openference.com/user/tokens";
  const rows: WireRow[] = [
    ["@e:f0d50", "l", "API Keys|u=https://openference.com/user/tokens"],
    ["@e:f0d69", "b", "Copy"],
    ["@e:f0d85", "b", "I've saved my key"],
    ["@e:f0d70", "b", "New Key"],
    ["@e:f0d86", "t", "Search by name...|f=search|v=offscreen|ph=Search by name..."],
    ["@e:f0d87", "b", "Reveal full key|v=offscreen|credential=1"],
    ["@e:f0d88", "b", "Key actions|v=offscreen|credential=1"],
  ];
  const goal = "capture the key named Grunt Free into Squire";
  const sets = driveTargetSets(rows, {}, false, [], url);
  const questions = buildDriveQuestions(rows, {}, goal, false, [], url, new Map(), sets);
  const ops = choiceCriteria(questions, "operation");
  const targets = choiceCriteria(questions, "CLICK_target");
  const decide = (operation: Record<string, number>, target: Record<string, number>) =>
    decideAfterJev({
      answers: {
        operation: answer(ops, operation),
        CLICK_target: answer(
          targets,
          Object.fromEntries(
            Object.entries(target).map(([label, value]) => [slugFor(targets, label), value]),
          ),
        ),
      },
      rows,
      facts: {},
      lastFingerprint: null,
      lastActionKey: null,
      fingerprint: "fp",
      goal,
      pageUrl: url,
      sets,
      questions,
    });

  it("clicks the offscreen target the split operation points at", () => {
    expect(
      decide(
        { CLICK: 0.47, SCROLL: 0.39, WAIT: 0.07, TYPE_TEXT: 0.07 },
        { "Reveal full key": 0.58, "New Key": 0.38, Copy: 0.04 },
      ),
    ).toMatchObject({ kind: "act", action: { kind: "click", target: "@e:f0d87" } });
    expect(
      decide(
        { CLICK: 0.49, SCROLL: 0.33, TYPE_TEXT: 0.09, WAIT: 0.09 },
        { "Reveal full key": 0.51, "New Key": 0.46, Copy: 0.03 },
      ),
    ).toMatchObject({ kind: "act", action: { kind: "click", target: "@e:f0d87" } });
  });

  it("gives a visible target no SCROLL share and keeps the bar on acting", () => {
    // The split target is the visible control: SCROLL voters did not ask for it.
    expect(
      decide(
        { CLICK: 0.47, SCROLL: 0.39, WAIT: 0.14 },
        { "New Key": 0.55, "Reveal full key": 0.4, Copy: 0.05 },
      ),
    ).toMatchObject({ kind: "low_confidence" });
    // CLICK + SCROLL under the bar still refuses.
    expect(
      decide(
        { CLICK: 0.35, SCROLL: 0.2, DONE: 0.45 },
        { "Reveal full key": 0.58, "New Key": 0.38, Copy: 0.04 },
      ),
    ).toMatchObject({ kind: "low_confidence" });
  });
});

describe("a masked field holding a value reads as filled", () => {
  // Token Harbor's code dialog (squire-1.1.61 L69255): the typed code sits in
  // a type=password input, so the row says only s=p. Jev saw an empty field and
  // kept voting INBOX instead of Verify.
  const url = "https://tokenharbor.ai/dashboard/api-keys";
  const rows: WireRow[] = [
    ["@e:f0d44", "t", "Verification code|f=otp|s=p|w=6|pt=[0-9]*|im=numeric|dialog=@e:f0d41"],
    ["@e:f0d42", "b", "Cancel|dialog=@e:f0d41"],
    ["@e:f0d43", "b", "Verify|dialog=@e:f0d41"],
  ];

  it("is no longer offered for the emailed code and tells Jev it is filled", () => {
    expect(emailCodeCandidates(rows, [])).toEqual([]);
    const questions = buildDriveQuestions(rows, {}, "show the key", false, [], url);
    expect(questions).not.toHaveProperty(DRIVE_EMAIL_CODE_QUESTION);
    const field = driveTargetSets(rows, {}, false, [], url).TYPE_TEXT.find(
      (candidate) => candidate.ref === "@e:f0d44",
    );
    expect(field === undefined ? undefined : elementState(field).filled).toBe(true);
    const empty: WireRow = ["@e:x", "t", "Verification code|f=otp|w=6"];
    expect(
      elementState({ ref: "@e:x", role: "t", slug: "x", description: "", row: empty }).filled,
    ).toBeUndefined();
  });
});

describe("identically labeled controls name their own row", () => {
  // Pollinations /keys (squire-1.1.61 L1): two "Edit secret key" and two
  // "Delete secret key" buttons, one pair per key card, and no key name on
  // either. Openference's key overlay (L69136) has two plain "Copy" buttons.
  const element = (ref: string, label: string, rowContext?: string) => ({
    ref,
    role: "button",
    label,
    operations: ["click" as const],
    frameOrdinal: 0,
    ...(rowContext === undefined ? {} : { rowContext }),
  });
  const snapshot = (elements: DriveSnapshot["elements"]): DriveSnapshot => ({
    url: "https://enter.pollinations.ai/keys",
    title: "Keys",
    headings: [],
    text: "",
    fingerprint: "fp",
    documentEpoch: "1|https://enter.pollinations.ai/keys",
    elements,
    omittedValues: 0,
    scriptMs: 0,
    wallMs: 0,
  });
  const first = "Secret key grunt-free-pollinations sk_8Qm Created: 2d Used: never";
  const second = "Secret key Default sk_Zt4 Created: 9d Used: 3h";
  const rows = driveRowsFromSnapshot(
    snapshot([
      element("@e:f0d28", "Create"),
      element("@e:f0d29", "Edit secret key", first),
      element("@e:f0d30", "Delete secret key", first),
      element("@e:f0d31", "Edit secret key", second),
      element("@e:f0d32", "Delete secret key", second),
    ]),
  );
  const url = "https://enter.pollinations.ai/keys";
  const goal = "Edit the key named grunt-free-pollinations and save it";

  it("labels each twin with the words only its row has", () => {
    const questions = buildDriveQuestions(rows, {}, goal, false, [], url);
    const targets = choiceCriteria(questions, "CLICK_target");
    const labels = Object.values(targets);
    expect(labels).toContain("Edit secret key (row: grunt-free-pollinations sk_8Qm 2d never)");
    expect(labels).toContain("Edit secret key (row: Default sk_Zt4 9d 3h)");
    expect(new Set(labels).size).toBe(labels.length);
    // The Jev state's candidate descriptions name the row too.
    const sets = driveTargetSets(rows, {}, false, [], url);
    expect(sets.CLICK.find((c) => c.ref === "@e:f0d31")?.description).toBe(
      'click the button labeled "Edit secret key" in the row "Default sk_Zt4 9d 3h"',
    );
  });

  it("adds nothing when the rows do not tell the twins apart", () => {
    const same = driveRowsFromSnapshot(
      snapshot([
        element("@e:a", "Copy", "Key shown once"),
        element("@e:b", "Copy", "Key shown once"),
      ]),
    );
    expect(same.map((row) => row[2])).toEqual(["Copy", "Copy"]);
    const unique = driveRowsFromSnapshot(snapshot([element("@e:c", "Create", "Keys")]));
    expect(unique[0]?.[2]).toBe("Create");
  });
});

describe("a guard-refused submit stays offered", () => {
  // Fikra sign-up (squire-1.1.59 L102): the submit was refused for the empty
  // email field and then vanished from every later question.
  const url = "https://fikraapi.co.ke/account/signup";
  const rows: WireRow[] = [
    ["@e:f0d1", "t", "you@example.com|s=r|ph=you@example.com|fm=1"],
    ["@e:f0d7", "b", "Create Account with $0.50 free-model credit|a=submit|fm=1"],
    ["@e:f0d2", "b", "☾|a=submit"],
    ["@e:f0d3", "l", "Sign In|u=https://fikraapi.co.ke/account/login"],
  ];
  const decision = { action: { kind: "click" }, actionKey: "@e:f0d7", confidence: 0.9 };
  const reason =
    "decided submit was not executed because required field you@example.com is still empty";

  it("marks the submit with the field it waits on and offers that field", () => {
    const drive = emptyDriveState("sign up", {});
    recordWaitingDecision(drive, rows, decision, url, rows[0]!, reason);
    expect(drive.failedActionKeys).toEqual([]);
    const waitingFields = waitingFieldsByControl(drive.waitingControls!, rows, [], url);
    const sets = driveTargetSets(rows, {}, false, [], url, new Map(), (text) => text, [], {
      failedKeys: drive.failedActionKeys!,
      waitingFields,
    });
    const submit = sets.CLICK.find((candidate) => candidate.ref === "@e:f0d7");
    expect(submit?.waitsFor).toBe("you@example.com");
    expect(sets.TYPE_TEXT.map((candidate) => candidate.ref)).toContain("@e:f0d1");
    const questions = buildDriveQuestions(rows, {}, "sign up", false, [], url, new Map(), sets);
    expect(choiceCriteria(questions, "CLICK_target")[submit!.slug]).toBe(
      "Create Account with $0.50 free-model credit (waits for the empty you@example.com field)",
    );
  });

  it("stops waiting once the field holds a value", () => {
    const drive = emptyDriveState("sign up", {});
    recordWaitingDecision(drive, rows, decision, url, rows[0]!, reason);
    expect(waitingFieldsByControl(drive.waitingControls!, rows, ["@e:f0d1"], url).size).toBe(0);
    const typed: WireRow[] = [
      ["@e:f0d1", "t", "you@example.com|s=rp|n=a@b.co|fm=1"],
      ...rows.slice(1),
    ];
    expect(waitingFieldsByControl(drive.waitingControls!, typed, [], url).size).toBe(0);
    expect(pageHasUntriedPendingAction(typed, drive, url, "sign up")).toBe(true);
    drive.filledRefs.push("@e:f0d1");
    expect(pageHasUntriedPendingAction(rows, drive, url, "sign up")).toBe(true);
    expect(pageHasUntriedPendingAction(rows.slice(1), drive, url, "sign up")).toBe(true);
  });

  it("keeps repeated refusals waiting on the same empty field", () => {
    const drive = emptyDriveState("sign up", {});
    recordWaitingDecision(drive, rows, decision, url, rows[0]!, reason);
    recordWaitingDecision(drive, rows, decision, url, rows[0]!, reason);
    expect(drive.waitingControls).toEqual([
      { control: stableControlKey(rows[1]!, url), field: stableControlKey(rows[0]!, url) },
    ]);
  });

  it("is not untried work while it waits", () => {
    const drive = emptyDriveState("sign up", {});
    expect(pageHasUntriedPendingAction(rows, drive, url, "sign up")).toBe(true);
    recordWaitingDecision(drive, rows, decision, url, rows[0]!, reason);
    expect(pageHasUntriedPendingAction(rows, drive, url, "sign up")).toBe(false);
  });

  it("offers a waiting native select only through SELECT", () => {
    const select: WireRow = ["@e:country", "s", "Country|s=r|fm=1"];
    const formRows = [select, rows[1]!];
    const drive = emptyDriveState("sign up", {});
    recordWaitingDecision(drive, formRows, decision, url, select, reason);
    const waitingFields = waitingFieldsByControl(drive.waitingControls!, formRows, [], url);
    const sets = driveTargetSets(
      formRows,
      {},
      false,
      [],
      url,
      new Map([[select[0], ["Canada", "Japan"]]]),
      (text) => text,
      [],
      { waitingFields },
    );
    expect(sets.TYPE_TEXT.some((candidate) => candidate.ref === select[0])).toBe(false);
    expect(
      sets.SELECT.filter((candidate) => candidate.ref === select[0]).map(
        (candidate) => candidate.option,
      ),
    ).toEqual(expect.arrayContaining(["Canada", "Japan"]));
    expect(sets.CLICK.find((candidate) => candidate.ref === decision.actionKey)?.waitsFor).toBe(
      "Country",
    );
  });

  it("still removes a control refused for any other reason", () => {
    const drive = emptyDriveState("sign up", {});
    recordUndeliveredDecision(drive, rows, decision, url, "decided control was no longer bound");
    const sets = driveTargetSets(rows, {}, false, [], url, new Map(), (text) => text, [], {
      failedKeys: drive.failedActionKeys!,
    });
    expect(sets.CLICK.map((candidate) => candidate.ref)).not.toContain("@e:f0d7");
  });
});

describe("credential changes are caught by structure", () => {
  const url = "https://kenari.id/keys";

  it.each(["Cabut key", "Ganti key", "Ganti", "任意"])(
    "refuses an existing credential row's %s control",
    (label) => {
      expect(isCredentialRowControl(["@e:x", "b", `${label}|credential=1`])).toBe(true);
      expect(isCredentialRowControl(["@e:x", "s", `${label}|credential=1`])).toBe(true);
      expect(isCredentialRowControl(["@e:x", "b", label])).toBe(false);
    },
  );

  it("leaves controls outside credential rows available, whatever their words", () => {
    for (const label of ["Create key", "Buat API Key", "Ganti workspace", "Salin", "Reveal key"]) {
      expect(isCredentialRowControl(["@e:x", "b", label])).toBe(false);
    }
  });

  it.each(["b", "button", "l", "link", "m", "menuitem", "s"])(
    "leaves a %s in a credential row to the model's judgment, whatever its words",
    (role) => {
      for (const label of ["Copy", "Reveal key", "Show plaintext key", "Cabut key", "Ganti"]) {
        expect(isCredentialRowControl(["@e:x", role, `${label}|credential=1`])).toBe(true);
      }
    },
  );

  it("guards a following dialog regardless of the confirmation's words", () => {
    const pressed = { url, credentialRow: true };
    for (const label of ["Ganti", "Proceed", "任意"]) {
      expect(
        isCredentialMutationConfirmRow(["@e:y", "b", `${label}|dialog=@e:dialog`], url, pressed),
      ).toBe(true);
    }
    expect(isCredentialMutationConfirmRow(["@e:y", "b", "Ganti"], url, pressed)).toBe(false);
    expect(
      isCredentialMutationConfirmRow(["@e:y", "b", "Ganti|dialog=@e:dialog"], url, { url }),
    ).toBe(false);
    expect(
      isCredentialMutationConfirmRow(
        ["@e:y", "b", "Ganti|dialog=@e:dialog"],
        "https://kenari.id/other",
        pressed,
      ),
    ).toBe(false);
  });
});
