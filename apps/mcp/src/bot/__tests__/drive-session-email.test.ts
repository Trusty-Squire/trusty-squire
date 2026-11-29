import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api-client.js";
import {
  emptyDriveState,
  runOperateDrive,
  type DriveDependencies,
  type WireRow,
} from "../operate-drive.js";
import type { Session } from "../session/model.js";
import type { Observation } from "../provision-session.js";
import type * as Lifecycle from "../session/lifecycle.js";

const state = vi.hoisted(() => ({ session: undefined as Session | undefined }));
vi.mock("../session/lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Lifecycle>()),
  sessionForCall: () => state.session,
  liveProviderSessionsForSession: async () => [],
}));

const url = "https://signup.example.test/register";
const goal = "Create an ordinary free account";

describe("drive session email fact", () => {
  it.each([
    {
      profileEmail: "connected@example.test",
      expected: "connected@example.test",
    },
    {
      profileEmail: "connected@example.test",
      callerEmail: "caller@example.test",
      expected: "caller@example.test",
    },
    {
      profileEmail: "connected@example.test",
      savedEmail: "retained@example.test",
      expected: "retained@example.test",
    },
    { profileEmail: null, expected: undefined },
    {
      sessionEmail: "owner@example.test",
      callerEmail: undefined,
      savedEmail: undefined,
      expected: "owner@example.test",
    },
    {
      sessionEmail: "owner@example.test",
      callerEmail: "caller@example.test",
      savedEmail: undefined,
      expected: "caller@example.test",
    },
    {
      sessionEmail: "owner@example.test",
      callerEmail: undefined,
      savedEmail: "retained@example.test",
      expected: "retained@example.test",
    },
    {
      sessionEmail: undefined,
      callerEmail: "caller@example.test",
      savedEmail: undefined,
      expected: "caller@example.test",
    },
    { sessionEmail: undefined, callerEmail: undefined, savedEmail: undefined, expected: undefined },
  ])(
    "types $expected from profile=$profileEmail, session=$sessionEmail, caller=$callerEmail, retained=$savedEmail",
    async ({ profileEmail, sessionEmail, callerEmail, savedEmail, expected }) => {
      const googlePage = {
        goto: vi.fn(async () => undefined),
        url: () =>
          profileEmail ? "https://myaccount.google.com/" : "https://accounts.google.com/",
        locator: () => ({
          evaluateAll: async () => [`Google Account: Connected (${profileEmail})`],
        }),
        close: vi.fn(async () => undefined),
      };
      const context = {
        cookies: vi.fn(async () =>
          profileEmail === undefined
            ? []
            : [{ name: "SID", value: "fixture-session-cookie", domain: ".google.com" }],
        ),
        newPage: vi.fn(async () => googlePage),
      };
      state.session = {
        id: "email-unit",
        userEmail: sessionEmail ?? null,
        browser: { context, page: null, currentUrl: () => url },
        drive: savedEmail === undefined ? null : emptyDriveState(goal, { email: savedEmail }),
        lastElements: [],
        secretSlots: new Map(),
        committedSelectValues: new Map(),
        releasedPaymentCard: null,
        compactV2Secret: Buffer.alloc(32),
      } as unknown as Session;
      let typed: string | undefined;
      let choices = 0;
      const submitted = new Error("unit submit boundary");
      const driveAct = vi.fn<NonNullable<DriveDependencies["driveAct"]>>(async (_id, action) => {
        if (action.kind === "type") {
          expect(action.target).toBe("@email");
          expect(action.text).toBe(expected);
          typed = action.text;
          return { kind: "ok", combobox: false };
        }
        expect(action).toMatchObject({ kind: "click", target: "@submit" });
        expect(typed).toBe(expected);
        throw submitted;
      });
      const observe = vi.fn(
        async () =>
          ({
            session_id: "email-unit",
            url,
            safe_table: [
              ["@email", "t", `Email|f=email|fm=1|s=r${typed === undefined ? "" : `p|n=${typed}`}`],
              ["@submit", "b", "Create account|a=submit|fm=1"],
            ] satisfies WireRow[],
          }) as unknown as Observation,
      );
      const askJev = vi.fn<DriveDependencies["askJev"]>(async (_api, modelState, questions) => {
        choices += 1;
        if (choices === 1) {
          expect(modelState).toMatchObject({ facts: expected === undefined ? [] : ["email"] });
        }
        if (expected !== undefined && typed === undefined) {
          expect(questions.TYPE_TEXT_target).toMatchObject({ type: "choice" });
          expect(state.session!.drive!.facts.email).toBe(expected);
        }
        if (typed !== undefined) {
          const click = questions.CLICK_target;
          expect(
            click?.type === "choice" && Object.values(click.criteria).includes("Create account"),
          ).toBe(true);
        }
        return {
          attempts: 1,
          elapsedMs: 1,
          result: {
            answers: Object.fromEntries(
              Object.entries(questions).map(([name, question]) => {
                if (question.type !== "choice")
                  return [name, { noul: name === "dead_end" ? 0 : 1 }];
                const keys = Object.keys(question.criteria);
                const choice =
                  name === "operation"
                    ? expected === undefined
                      ? "BLOCKED"
                      : typed === undefined
                        ? "TYPE_TEXT"
                        : "CLICK"
                    : name === "email_code_field"
                      ? "none"
                      : name === "CLICK_target"
                        ? (keys.find((key) => question.criteria[key] === "Create account") ??
                          keys[0]!)
                        : keys[0]!;
                return [
                  name,
                  {
                    choice,
                    confidence: 1,
                    probabilities: Object.fromEntries(
                      keys.map((key) => [key, key === choice ? 1 : 0]),
                    ),
                  },
                ];
              }),
            ),
          },
        };
      });
      const run = runOperateDrive(
        {
          session_id: "email-unit",
          goal,
          max_steps: 4,
          max_seconds: 5,
          ...(callerEmail === undefined ? {} : { facts: { email: callerEmail } }),
        },
        {} as ApiClient,
        undefined,
        {
          askJev,
          observe,
          driveAct,
          act: vi.fn(),
          startSession: vi.fn(),
          awaitVerification: vi.fn(),
          injectCard: vi.fn(),
        },
      );
      if (expected === undefined) {
        expect((await run).status).toBe("stuck");
        expect(driveAct).not.toHaveBeenCalled();
        expect(state.session!.drive!.facts.email).toBeUndefined();
      } else {
        await expect(run).rejects.toThrow(submitted);
        expect(driveAct).toHaveBeenCalledTimes(2);
        expect(choices).toBe(2);
      }
      const probed =
        profileEmail !== undefined &&
        sessionEmail === undefined &&
        callerEmail === undefined &&
        savedEmail === undefined;
      expect(context.newPage).toHaveBeenCalledTimes(probed ? 1 : 0);
      expect(googlePage.close).toHaveBeenCalledTimes(probed ? 1 : 0);
    },
  );
});
