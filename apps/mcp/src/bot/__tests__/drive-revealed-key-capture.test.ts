import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import type { ApiClient } from "../../api-client.js";
import { BrowserController } from "../browser.js";
import {
  emptyDriveState,
  revealedKeyCaptureDue,
  runOperateDrive,
  type DriveDependencies,
  type DriveCallContext,
  type WireRow,
} from "../operate-drive.js";
import {
  act,
  awaitVerification,
  finishProvisionSession,
  observe,
  startHarnessProvisionSession,
} from "../provision-session.js";
import { sessionForCall } from "../session/lifecycle.js";

const STORED = { reference: "vault:example:default", service: "example", label: "default" };

describe("revealedKeyCaptureDue", () => {
  const inlineCopy: WireRow = ["@e:copy", "b", "Copy key"];

  it("is due for a key Copy control inside a dialog", () => {
    expect(revealedKeyCaptureDue([["@e:copy", "b", "Copy key|dialog=@e:dialog"]], false)).toBe(
      true,
    );
  });

  it("is due after a recorded Copy click, regardless of the new label", () => {
    expect(revealedKeyCaptureDue([["@e:copy", "b", "Copied!"]], true)).toBe(true);
  });

  it("leaves inline Copy controls to the drive decision", () => {
    expect(revealedKeyCaptureDue([inlineCopy], false)).toBe(false);
  });
});

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
});
afterAll(async () => {
  await browser?.close();
});

const api = { useCredential: vi.fn() } as unknown as ApiClient;
const key = "sk-beat-0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";

async function drive(
  copyScript: string,
  persistCredentials: DriveCallContext["persistCredentials"] | null = async () => STORED,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const url = "https://app.example.test/dashboard/apikeys";
  const body = `<main><div role="dialog" aria-label="Create API key">
    <h1>${key}</h1>
    <button type="button" onclick="${copyScript}">Copy key</button>
    <button type="button">Done</button>
    <button type="button" aria-label="Close">x</button>
  </div></main>`;
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
  await page.goto(url);
  const started = await startHarnessProvisionSession({
    browser: BrowserController.fromHarnessPage(page),
    serviceUrl: url,
    format: "compact",
    initialObservation: "drive",
  });
  const goal = "Get one API key. Finish as soon as that key is in the vault.";
  sessionForCall(started.session_id)!.drive = emptyDriveState(goal, {});
  const askJev = vi.fn<DriveDependencies["askJev"]>(async () => {
    throw new Error("model asked");
  });
  try {
    const result = await runOperateDrive(
      { session_id: started.session_id, goal, max_steps: 3, max_seconds: 10 },
      api,
      { ...(persistCredentials == null ? {} : { persistCredentials }) },
      {
        askJev,
        act,
        observe,
        startSession: async () => {
          throw new Error("existing session");
        },
        awaitVerification,
        injectCard: async () => ({ status: "unused" }),
      },
    );
    return { result, askJev };
  } finally {
    await finishProvisionSession(started.session_id);
    await context.close();
  }
}

it("finishes complete from a revealed key without asking the model", async () => {
  const persistCredentials = vi.fn(async () => STORED);
  const { result, askJev } = await drive(
    `navigator.clipboard.writeText('${key}')`,
    persistCredentials,
  );
  expect(persistCredentials).toHaveBeenCalledWith(
    expect.objectContaining({
      credentials: { api_key: key },
    }),
  );
  expect(result).toMatchObject({ status: "complete", stored: true, stored_credential: STORED });
  expect(askJev).not.toHaveBeenCalled();
}, 15_000);

it("asks the model when the Copy control writes nothing", async () => {
  await expect(drive("")).rejects.toThrow("model asked");
}, 15_000);

it.each(["missing", "rejected", "failed"])(
  "asks the model when storage is %s",
  async (mode) => {
    const persistCredentials =
      mode === "missing"
        ? undefined
        : async () => {
            if (mode === "failed") throw new Error("vault unavailable");
            return null;
          };
    await expect(
      drive(`navigator.clipboard.writeText('${key}')`, persistCredentials ?? null),
    ).rejects.toThrow("model asked");
  },
  15_000,
);

async function expectDriveToCaptureRelabeledCopy(display: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const url = "https://app.example.test/keys";
  const opaqueKey = "Ab3kZ9";
  const copy = `<button onclick="navigator.clipboard.writeText('${opaqueKey}');this.textContent='Copied!'">`;
  const body =
    display === "dialog"
      ? `<main><dialog open aria-label="API key created"><p>${opaqueKey}</p>
       ${copy}Copy</button></dialog></main>`
      : `<main><h1>API key created</h1><div><pre><code>${opaqueKey}</code></pre>
       ${copy}Copy key</button></div></main>`;
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
  await page.goto(url);
  const started = await startHarnessProvisionSession({
    browser: BrowserController.fromHarnessPage(page),
    serviceUrl: url,
    format: "compact",
    initialObservation: "drive",
  });
  const askJev = vi.fn<DriveDependencies["askJev"]>(async (_api, _state, questions) => {
    if (askJev.mock.calls.length > 1) throw new Error("model asked after Copy");
    return {
      attempts: 1,
      elapsedMs: 1,
      result: {
        answers: Object.fromEntries(
          Object.entries(questions).flatMap(([name, question]) => {
            if (question.type !== "choice") return [];
            const keys = Object.keys(question.criteria);
            const choice =
              name === "operation"
                ? "CLICK"
                : name === "CLICK_target"
                  ? keys.find((key) => /copy/i.test(question.criteria[key]!))!
                  : keys[0]!;
            return [
              [
                name,
                {
                  choice,
                  confidence: 1,
                  probabilities: Object.fromEntries(
                    keys.map((key) => [key, key === choice ? 1 : 0]),
                  ),
                },
              ],
            ];
          }),
        ),
      },
    };
  });
  const persistCredentials = vi.fn(async () => STORED);
  try {
    const result = await runOperateDrive(
      {
        session_id: started.session_id,
        goal: "Get an API key and store it in the vault",
        max_steps: 3,
        max_seconds: 10,
      },
      api,
      { persistCredentials },
      {
        askJev,
        act,
        observe,
        awaitVerification,
        startSession: async () => {
          throw new Error("existing session");
        },
        injectCard: async () => ({ status: "unused" }),
      },
    );
    expect(await page.getByRole("button").textContent()).toBe("Copied!");
    expect(persistCredentials).toHaveBeenCalledTimes(1);
    expect(persistCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: { api_key: opaqueKey },
      }),
    );
    expect(askJev).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("complete");
  } finally {
    await finishProvisionSession(started.session_id);
    await context.close();
  }
}

it.each(["dialog", "pre"])(
  "stores an opaque key from %s after Copy relabels itself without another model decision",
  expectDriveToCaptureRelabeledCopy,
  15_000,
);

describe("a key shown as plain text with no Copy control", () => {
  async function driveToPlainKey(pointAt: "key" | "none") {
    const context = await browser.newContext();
    const page = await context.newPage();
    const url = "https://app.example.test/keys";
    const body = `<main><h1>Dashboard</h1>
      <button type="button" onclick="document.querySelector('#created').hidden = false; this.remove()">Create my key</button>
      <section id="created" hidden><h2>Your new key</h2><pre>${key}</pre></section>
      <section><h2>Invite friends</h2><code>INVITE-7Q2X</code></section></main>`;
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "drive",
    });
    const pointedQuestions: Record<string, string>[] = [];
    const answer = (keys: string[], choice: string) => {
      const rest = keys.length > 1 ? 0.05 / (keys.length - 1) : 0;
      return {
        choice,
        confidence: 0.95,
        probabilities: Object.fromEntries(
          keys.map((k) => [k, k === choice ? 1 - rest * (keys.length - 1) : rest]),
        ),
      };
    };
    const askJev = vi.fn<DriveDependencies["askJev"]>(async (_api, _state, questions) => {
      const answers: Record<string, ReturnType<typeof answer>> = {};
      const display = questions.key_display;
      if (display?.type === "choice") {
        pointedQuestions.push(display.criteria);
        const keys = Object.keys(display.criteria);
        const pick =
          pointAt === "none"
            ? "none"
            : keys.find((k) => display.criteria[k]!.startsWith(`"${key.slice(0, 6)}`))!;
        answers.key_display = answer(keys, pick);
      }
      for (const [name, question] of Object.entries(questions)) {
        if (question.type !== "choice" || name === "key_display") continue;
        const keys = Object.keys(question.criteria);
        const created = !(await page.locator("#created").isHidden());
        const choice =
          name === "operation"
            ? created
              ? "DONE"
              : "CLICK"
            : name === "CLICK_target"
              ? (keys.find((k) => /create my key/i.test(question.criteria[k]!)) ?? keys[0]!)
              : keys[0]!;
        answers[name] = answer(keys, choice);
      }
      return { attempts: 1, elapsedMs: 1, result: { answers } };
    });
    const persistCredentials = vi.fn(async () => STORED);
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Create an API key and store it in the vault",
          max_steps: 4,
          max_seconds: 15,
        },
        api,
        { persistCredentials },
        {
          askJev,
          act,
          observe,
          awaitVerification,
          startSession: async () => {
            throw new Error("existing session");
          },
          injectCard: async () => ({ status: "unused" }),
        },
      );
      return { result, persistCredentials, pointedQuestions };
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }

  it("stores the text of the element the model points at", async () => {
    const { result, persistCredentials, pointedQuestions } = await driveToPlainKey("key");
    expect(persistCredentials).toHaveBeenCalledTimes(1);
    expect(persistCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { api_key: key } }),
    );
    expect(result).toMatchObject({ status: "complete", stored_credential: STORED });
    // The model is offered every displayed value, but never a long value in full.
    expect(pointedQuestions.length).toBeGreaterThan(0);
    expect(
      Object.values(pointedQuestions.at(-1)!).some((text) => text.includes("INVITE-7Q2X")),
    ).toBe(true);
    expect(JSON.stringify(pointedQuestions)).not.toContain(key);
  }, 20_000);

  it("stores nothing when the model points at no displayed value", async () => {
    const { result, persistCredentials, pointedQuestions } = await driveToPlainKey("none");
    expect(pointedQuestions.length).toBeGreaterThan(0);
    expect(persistCredentials).not.toHaveBeenCalled();
    expect(result.stored_credential).toBeUndefined();
  }, 20_000);
});
