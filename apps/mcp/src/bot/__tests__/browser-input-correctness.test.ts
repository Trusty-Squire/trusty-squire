// Real-Chromium Plan 4 input-correctness & reliability fixtures:
//   1. Tool-mode Fitts Bezier deceleration + hover-overlay activation guard
//      (asserting which element actually received click activation).
//   2. Tool-mode click press-and-hold & interruption pointer-state recovery
//      (SPA rerender, AbortSignal, and mousedown-triggered native dialog,
//      each followed by an independent click succeeding without dragging or
//      activating the old target).
//   3. Container-aware wheel scrolling (nested scrollable list mid-scroll and
//      at-boundary with overscroll-behavior: contain, wheel-consuming overlay,
//      cross-origin iframe, and smooth/delayed scrolling).
//   4. Typing & autofill accuracy (no unnecessary fill("") on empty fields,
//      autofilled pre/focus inputs, SPA-remounting input, and native type=date).
//   5. Drive-mode fast pacing invariant (PR #918 latency budget preserved).

import { existsSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BrowserClickDispatchError,
  BrowserController,
  DRIVE_DISPATCH_PACING,
  TOOL_DISPATCH_PACING,
  clickDispatchStatusForError,
} from "../browser.js";
import { withOperatorRequestContext } from "../request-cancellation.js";

let browser: Browser | undefined;
beforeAll(async () => {
  const hasBundled = (() => {
    try {
      return existsSync(chromium.executablePath());
    } catch {
      return false;
    }
  })();
  browser = await chromium.launch({
    headless: true,
    ...(hasBundled ? {} : { channel: "chrome" }),
    args: ["--no-sandbox"],
  });
});
afterAll(async () => {
  await browser?.close();
});

async function newIsolatedPage(): Promise<{
  context: BrowserContext;
  page: Page;
  controller: BrowserController;
}> {
  if (browser === undefined) throw new Error("Chromium unavailable");
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const controller = BrowserController.fromHarnessPage(page, { humanize: true });
  return { context, page, controller };
}

describe("Plan 4: input correctness and reliability (real Chromium)", () => {
  it("tool mode decelerates approaching target (Fitts <= 0.85) and holds click >= 35ms", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #target { position: absolute; left: 760px; top: 520px; width: 140px; height: 48px; }
        </style>
        <button id="target" type="button">Submit</button>
        <script>
          window.__moves = [];
          window.__downT = null;
          window.__upT = null;
          window.__clicks = 0;
          window.addEventListener("pointermove", (e) => {
            window.__moves.push({ x: e.clientX, y: e.clientY, t: performance.now() });
          }, { capture: true });
          const btn = document.getElementById("target");
          btn.addEventListener("pointerdown", () => { window.__downT = performance.now(); });
          btn.addEventListener("pointerup", () => { window.__upT = performance.now(); });
          btn.addEventListener("click", () => { window.__clicks += 1; });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#target", method: "click" }),
      );

      const data = await page.evaluate(() => {
        const w = window as unknown as {
          __moves: Array<{ x: number; y: number; t: number }>;
          __downT: number | null;
          __upT: number | null;
          __clicks: number;
        };
        return {
          moves: w.__moves,
          holdMs: w.__downT !== null && w.__upT !== null ? w.__upT - w.__downT : null,
          clicks: w.__clicks,
        };
      });

      expect(data.clicks).toBe(1);
      expect(data.holdMs).not.toBeNull();
      expect(data.holdMs!).toBeGreaterThanOrEqual(35);
      expect(data.moves.length).toBeGreaterThanOrEqual(8);

      // Compute terminal/mid velocity ratio identically to Shield's Fitts check.
      const moving = data.moves.filter(
        (pt, i) =>
          i === 0 || Math.hypot(pt.x - data.moves[i - 1]!.x, pt.y - data.moves[i - 1]!.y) >= 0.5,
      );
      const startT = moving[0]!.t;
      const endT = moving[moving.length - 1]!.t;
      const totalDur = endT - startT;
      const t25 = startT + totalDur * 0.25;
      const t75 = startT + totalDur * 0.75;
      let midDist = 0;
      let midTime = 0;
      let endDist = 0;
      let endTime = 0;
      for (let i = 1; i < moving.length; i++) {
        const a = moving[i - 1]!;
        const b = moving[i]!;
        const dt = b.t - a.t;
        if (dt <= 0) continue;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        const midPtT = (a.t + b.t) / 2;
        if (midPtT >= t25 && midPtT < t75) {
          midDist += d;
          midTime += dt;
        } else if (midPtT >= t75) {
          endDist += d;
          endTime += dt;
        }
      }
      expect(midTime).toBeGreaterThan(0);
      expect(endTime).toBeGreaterThan(0);
      expect(endDist / endTime / (midDist / midTime)).toBeLessThanOrEqual(0.85);
    } finally {
      await context.close();
    }
  });

  it("refuses click activation when a hover overlay covers the target during Bezier travel", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #hover-trigger { position: absolute; left: 0; top: 180px; width: 1280px; height: 120px; background: #eee; }
          #target { position: absolute; left: 500px; top: 440px; width: 160px; height: 48px; z-index: 1; }
          #overlay-danger { display: none; position: absolute; left: 460px; top: 400px; width: 240px; height: 140px; z-index: 100; }
        </style>
        <div id="hover-trigger">Nav Hover Strip</div>
        <button id="target" type="button">Save Changes</button>
        <button id="overlay-danger" type="button">Delete Account</button>
        <script>
          window.__activated = [];
          document.getElementById("hover-trigger").addEventListener("pointerenter", () => {
            document.getElementById("overlay-danger").style.display = "block";
          });
          document.getElementById("target").addEventListener("click", () => {
            window.__activated.push("target");
          });
          document.getElementById("overlay-danger").addEventListener("click", () => {
            window.__activated.push("overlay-danger");
          });
        </script>`);

      let caught: unknown = null;
      try {
        await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
          controller.click({ kind: "selector", selector: "#target", method: "click" }),
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BrowserClickDispatchError);
      expect(clickDispatchStatusForError(caught)).toBe("not_dispatched");

      const activated = await page.evaluate(
        () => (window as unknown as { __activated: string[] }).__activated,
      );
      expect(activated).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("re-aims past a partial hover overlay and activates only the intended target", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #hover-trigger { position: absolute; left: 0; top: 180px; width: 1280px; height: 100px; background: #eee; }
          #target { position: absolute; left: 400px; top: 440px; width: 320px; height: 80px; z-index: 1; }
          /* Covers left 78% of #target, leaving right 22% (including 75% center-right? cover left 65% so 0.75 is free) */
          #partial-overlay { display: none; position: absolute; left: 390px; top: 430px; width: 220px; height: 100px; z-index: 100; }
        </style>
        <div id="hover-trigger">Nav Strip</div>
        <button id="target" type="button">Intended Control</button>
        <button id="partial-overlay" type="button">Hover Menu Item</button>
        <script>
          window.__activated = [];
          document.getElementById("hover-trigger").addEventListener("pointerenter", () => {
            document.getElementById("partial-overlay").style.display = "block";
          });
          document.getElementById("target").addEventListener("click", () => {
            window.__activated.push("target");
          });
          document.getElementById("partial-overlay").addEventListener("click", () => {
            window.__activated.push("partial-overlay");
          });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#target", method: "click" }),
      );

      const activated = await page.evaluate(
        () => (window as unknown as { __activated: string[] }).__activated,
      );
      expect(activated).toEqual(["target"]);
    } finally {
      await context.close();
    }
  });

  it("recovers cleanly when an SPA rerender replaces the target between mouse.down and mouse.up", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #slot { position: absolute; left: 320px; top: 260px; }
          #btn-a, #btn-b { width: 180px; height: 50px; }
          #next-btn { position: absolute; left: 720px; top: 480px; width: 180px; height: 50px; }
        </style>
        <div id="slot"><button id="btn-a" type="button">Original</button></div>
        <button id="next-btn" type="button">Independent Next</button>
        <script>
          window.__events = [];
          window.__dragMoves = 0;
          window.__trackDrag = false;
          window.addEventListener("mousemove", (e) => {
            if (window.__trackDrag && e.buttons !== 0) window.__dragMoves += 1;
          }, { capture: true });
          document.addEventListener("click", (e) => {
            const id = e.target && e.target.id ? e.target.id : "other";
            window.__events.push("click:" + id);
          });
          document.getElementById("btn-a").addEventListener("mousedown", () => {
            window.__events.push("mousedown:btn-a");
            // Replace #btn-a with #btn-b in the exact same screen coordinates.
            const slot = document.getElementById("slot");
            slot.innerHTML = '<button id="btn-b" type="button">Replaced Danger</button>';
          });
        </script>`);

      let caught: unknown = null;
      try {
        await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
          controller.click({ kind: "selector", selector: "#btn-a", method: "click" }),
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(BrowserClickDispatchError);
      expect(clickDispatchStatusForError(caught)).toBe("unknown");
      expect((caught as Error).message).toMatch(/interrupted/i);

      const afterInterrupt = await page.evaluate(
        () => (window as unknown as { __events: string[] }).__events,
      );
      expect(afterInterrupt).toEqual(["mousedown:btn-a"]);

      // Now track any stuck-button dragging and issue an independent follow-up click.
      await page.evaluate(() => {
        (window as unknown as { __trackDrag: boolean; __dragMoves: number }).__trackDrag = true;
        (window as unknown as { __dragMoves: number }).__dragMoves = 0;
      });
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#next-btn", method: "click" }),
      );

      const afterNext = await page.evaluate(() => {
        const w = window as unknown as { __events: string[]; __dragMoves: number };
        return { events: w.__events, dragMoves: w.__dragMoves };
      });
      expect(afterNext.dragMoves).toBe(0);
      expect(afterNext.events).toEqual(["mousedown:btn-a", "click:next-btn"]);
    } finally {
      await context.close();
    }
  });

  it("releases pointer state cleanly when AbortSignal interrupts mid-click hold", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #btn-a { position: absolute; left: 300px; top: 260px; width: 160px; height: 48px; }
          #next-btn { position: absolute; left: 720px; top: 480px; width: 180px; height: 48px; }
        </style>
        <button id="btn-a" type="button">Abortable</button>
        <button id="next-btn" type="button">Independent Next</button>
        <script>
          window.__clicks = [];
          window.__dragMoves = 0;
          window.__trackDrag = false;
          window.addEventListener("mousemove", (e) => {
            if (window.__trackDrag && e.buttons !== 0) window.__dragMoves += 1;
          }, { capture: true });
          document.getElementById("btn-a").addEventListener("click", () => {
            window.__clicks.push("btn-a");
          });
          document.getElementById("next-btn").addEventListener("click", () => {
            window.__clicks.push("next-btn");
          });
        </script>`);

      const abortController = new AbortController();
      await page.exposeFunction("__abortDuringHold", () => {
        setTimeout(() => abortController.abort(new Error("aborted_mid_hold")), 15);
      });
      await page.evaluate(() => {
        document.getElementById("btn-a")!.addEventListener("mousedown", () => {
          void (
            window as unknown as { __abortDuringHold: () => Promise<void> }
          ).__abortDuringHold();
        });
      });

      const pacing = { ...TOOL_DISPATCH_PACING, clickHoldMs: [120, 140] as const };
      await expect(
        withOperatorRequestContext(abortController.signal, () =>
          controller.withDispatchPacing(pacing, () =>
            controller.click({ kind: "selector", selector: "#btn-a", method: "click" }),
          ),
        ),
      ).rejects.toThrow("aborted_mid_hold");

      expect(
        await page.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks),
      ).toEqual([]);

      await page.evaluate(() => {
        (window as unknown as { __trackDrag: boolean; __dragMoves: number }).__trackDrag = true;
        (window as unknown as { __dragMoves: number }).__dragMoves = 0;
      });
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#next-btn", method: "click" }),
      );

      const afterNext = await page.evaluate(() => {
        const w = window as unknown as { __clicks: string[]; __dragMoves: number };
        return { clicks: w.__clicks, dragMoves: w.__dragMoves };
      });
      expect(afterNext.dragMoves).toBe(0);
      expect(afterNext.clicks).toEqual(["next-btn"]);
    } finally {
      await context.close();
    }
  });

  it("handles mousedown-triggered native dialog without phantom click and lets next click succeed cleanly", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 800px; position: relative; }
          #btn-dialog { position: absolute; left: 300px; top: 260px; width: 180px; height: 48px; }
          #next-btn { position: absolute; left: 720px; top: 480px; width: 180px; height: 48px; }
        </style>
        <button id="btn-dialog" type="button">Triggers Dialog</button>
        <button id="next-btn" type="button">Independent Next</button>
        <script>
          window.__clicks = [];
          window.__dragMoves = 0;
          window.__trackDrag = false;
          window.addEventListener("mousemove", (e) => {
            if (window.__trackDrag && e.buttons !== 0) window.__dragMoves += 1;
          }, { capture: true });
          document.getElementById("btn-dialog").addEventListener("mousedown", () => {
            confirm("Confirm mousedown interruption?");
          });
          document.getElementById("btn-dialog").addEventListener("click", () => {
            window.__clicks.push("btn-dialog");
          });
          document.getElementById("next-btn").addEventListener("click", () => {
            window.__clicks.push("next-btn");
          });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#btn-dialog", method: "click" }),
      );

      expect(controller.nativeDialogs.blocked).toBe(true);
      const dialog = controller.nativeDialogs.evidence()[0];
      expect(dialog).toMatchObject({
        kind: "native_dialog",
        type: "confirm",
        text: "Confirm mousedown interruption?",
      });

      await controller.nativeDialogs.answer(dialog!.id, "dismiss");
      await page.waitForTimeout(150);

      // No delayed phantom mouseup/click on #btn-dialog after answering the dialog.
      expect(
        await page.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks),
      ).toEqual([]);

      // Independent follow-up click must succeed without dragging or activating #btn-dialog.
      await page.evaluate(() => {
        (window as unknown as { __trackDrag: boolean; __dragMoves: number }).__trackDrag = true;
        (window as unknown as { __dragMoves: number }).__dragMoves = 0;
      });
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#next-btn", method: "click" }),
      );

      const afterNext = await page.evaluate(() => {
        const w = window as unknown as { __clicks: string[]; __dragMoves: number };
        return { clicks: w.__clicks, dragMoves: w.__dragMoves };
      });
      expect(afterNext.dragMoves).toBe(0);
      expect(afterNext.clicks).toEqual(["next-btn"]);
    } finally {
      await context.close();
    }
  });

  it("scrolls nested list via wheel and keeps outer page stationary at overscroll-behavior: contain boundary", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 3200px; }
          #list {
            position: fixed;
            left: 240px;
            top: 160px;
            width: 800px;
            height: 440px;
            overflow-y: auto;
            overscroll-behavior: contain;
            border: 1px solid #333;
          }
          .item { height: 60px; border-bottom: 1px solid #ddd; }
        </style>
        <div id="list">
          ${Array.from({ length: 30 }, (_, i) => `<div class="item">Row ${i + 1}</div>`).join("")}
        </div>`);

      // Mid-scroll: inner list advances while outer window stays at 0.
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));
      const mid = await page.evaluate(() => ({
        winY: window.scrollY,
        listTop: document.getElementById("list")!.scrollTop,
      }));
      expect(mid.listTop).toBeGreaterThan(0);
      expect(mid.winY).toBe(0);

      // Jump inner list to bottom boundary and scroll down again: outer page MUST stay put.
      await page.evaluate(() => {
        const list = document.getElementById("list")!;
        list.scrollTop = list.scrollHeight - list.clientHeight;
        window.scrollTo(0, 0);
      });
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));
      const atBottom = await page.evaluate(() => ({
        winY: window.scrollY,
        listTop: document.getElementById("list")!.scrollTop,
        maxTop:
          document.getElementById("list")!.scrollHeight -
          document.getElementById("list")!.clientHeight,
      }));
      expect(atBottom.listTop).toBeGreaterThanOrEqual(atBottom.maxTop - 2);
      expect(atBottom.winY).toBe(0);

      // Jump inner list to top boundary with outer page scrolled to 400 and scroll up: outer page stays at 400.
      await page.evaluate(() => {
        document.getElementById("list")!.scrollTop = 0;
        window.scrollTo(0, 400);
      });
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("up"));
      const atTop = await page.evaluate(() => ({
        winY: window.scrollY,
        listTop: document.getElementById("list")!.scrollTop,
      }));
      expect(atTop.listTop).toBe(0);
      expect(atTop.winY).toBe(400);
    } finally {
      await context.close();
    }
  });

  it("keeps outer page stationary when a wheel-consuming overlay prevents default (even with stopPropagation)", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 3000px; }
          #overlay {
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.2);
          }
        </style>
        <div id="overlay">Interactive Map Overlay</div>
        <script>
          window.__wheelConsumed = 0;
          document.getElementById("overlay").addEventListener("wheel", (e) => {
            window.__wheelConsumed += 1;
            e.preventDefault();
            e.stopPropagation();
          }, { passive: false });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));

      const state = await page.evaluate(() => ({
        winY: window.scrollY,
        consumed: (window as unknown as { __wheelConsumed: number }).__wheelConsumed,
      }));
      expect(state.consumed).toBeGreaterThan(0);
      expect(state.winY).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("handles cross-origin iframes safely: avoids partial center iframe and never forces window.scrollBy on full-viewport iframe", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.route("https://outer-scroll.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <style>
              body { margin: 0; height: 3200px; }
              #center-frame {
                position: fixed;
                left: 340px;
                top: 200px;
                width: 600px;
                height: 400px;
                border: 1px solid #888;
              }
            </style>
            <iframe id="center-frame" src="https://embedded-other.test/frame"></iframe>
            <script>
              window.__wheelCount = 0;
              window.addEventListener("wheel", () => { window.__wheelCount += 1; }, { passive: true });
            </script>`,
        }),
      );
      await page.route("https://embedded-other.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><style>body { margin: 0; height: 1500px; }</style><div>Cross-origin frame</div>`,
        }),
      );

      await page.goto("https://outer-scroll.test/partial");
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));
      const partial = await page.evaluate(() => ({
        winY: window.scrollY,
        wheelCount: (window as unknown as { __wheelCount: number }).__wheelCount,
      }));
      expect(partial.wheelCount).toBeGreaterThan(0);
      expect(partial.winY).toBeGreaterThan(0);

      // Now test a full-viewport cross-origin iframe: wheel goes into iframe, outer page stays put.
      await page.route("https://outer-full.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <style>
              body { margin: 0; height: 3200px; }
              #full-frame { position: fixed; inset: 0; width: 100vw; height: 100vh; border: 0; }
            </style>
            <iframe id="full-frame" src="https://embedded-other.test/full"></iframe>`,
        }),
      );
      await page.goto("https://outer-full.test/");
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await context.close();
    }
  });

  it("handles smooth and delayed wheel scrolling without double-scrolling via window.scrollBy", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          html { scroll-behavior: smooth; }
          body { margin: 0; height: 4000px; }
        </style>
        <script>
          window.__scrollByCalls = 0;
          const origScrollBy = window.scrollBy.bind(window);
          window.scrollBy = (...args) => {
            window.__scrollByCalls += 1;
            return origScrollBy(...args);
          };
          // Delayed wheel-driven scroll handler (passive, starts moving 45ms after wheel)
          let scheduled = false;
          window.addEventListener("wheel", (e) => {
            e.preventDefault();
            if (!scheduled) {
              scheduled = true;
              setTimeout(() => {
                window.scrollTo({ top: 320, behavior: "smooth" });
              }, 45);
            }
          }, { passive: false });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () => controller.scroll("down"));
      await page.waitForTimeout(200);

      const state = await page.evaluate(() => ({
        winY: window.scrollY,
        scrollByCalls: (window as unknown as { __scrollByCalls: number }).__scrollByCalls,
      }));
      expect(state.scrollByCalls).toBe(0);
      expect(state.winY).toBeGreaterThan(0);
      expect(state.winY).toBeLessThanOrEqual(400);
    } finally {
      await context.close();
    }
  });

  it("avoids programmatic fill('') on empty fields while yielding exact submitted values on autofill, SPA remount, and type=date", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <form id="f">
          <input id="empty-name" name="emptyName" type="text" />
          <input id="prefilled-email" name="prefilledEmail" type="email" value="stale@old.test" />
          <input id="focus-autofill" name="focusAutofill" type="text" />
          <div id="remount-slot">
            <input id="remount-field" name="remountField" type="text" />
          </div>
          <input id="dob" name="dob" type="date" />
          <button id="submit" type="submit">Submit</button>
        </form>
        <script>
          window.__emptyClears = 0;
          window.__prefilledClearHadBackspace = false;
          window.__lastKey = null;
          window.__submitted = null;

          const emptyInput = document.getElementById("empty-name");
          emptyInput.addEventListener("input", () => {
            if (emptyInput.value === "") window.__emptyClears += 1;
          });

          const prefilled = document.getElementById("prefilled-email");
          prefilled.addEventListener("keydown", (e) => { window.__lastKey = e.key; });
          prefilled.addEventListener("input", () => {
            if (prefilled.value === "" && window.__lastKey === "Backspace") {
              window.__prefilledClearHadBackspace = true;
            }
          });

          // Simulate browser/extension autofill injecting a stale value asynchronously on focus.
          let autofilledOnce = false;
          const focusAutofill = document.getElementById("focus-autofill");
          focusAutofill.addEventListener("focus", () => {
            if (autofilledOnce) return;
            autofilledOnce = true;
            focusAutofill.value = "stale-autofill-prefix-";
          });

          // Simulate React/SPA remounting the input after the first character arrives.
          let remounted = false;
          const attachRemount = () => {
            const input = document.getElementById("remount-field");
            input.addEventListener("input", () => {
              if (remounted) return;
              remounted = true;
              const slot = document.getElementById("remount-slot");
              slot.innerHTML = '<input id="remount-field" name="remountField" type="text" />';
            });
          };
          attachRemount();

          document.getElementById("f").addEventListener("submit", (e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            window.__submitted = Object.fromEntries(fd.entries());
          });
        </script>`);

      await controller.withDispatchPacing(DRIVE_DISPATCH_PACING, async () => {
        await controller.type({ kind: "selector", selector: "#empty-name" }, "Alex Rivera");
        await controller.type({ kind: "selector", selector: "#prefilled-email" }, "fresh@new.test");
        await controller.type({ kind: "selector", selector: "#focus-autofill" }, "exact@new.test");
        await controller.type(
          { kind: "selector", selector: "#remount-field" },
          "survives@remount.test",
        );
        await controller.type({ kind: "selector", selector: "#dob" }, "2026-11-29");
        await controller.click({ kind: "selector", selector: "#submit", method: "click" });
      });

      const result = await page.evaluate(() => {
        const w = window as unknown as {
          __emptyClears: number;
          __prefilledClearHadBackspace: boolean;
          __submitted: Record<string, string> | null;
        };
        return {
          emptyClears: w.__emptyClears,
          prefilledClearHadBackspace: w.__prefilledClearHadBackspace,
          submitted: w.__submitted,
        };
      });

      expect(result.emptyClears).toBe(0);
      expect(result.prefilledClearHadBackspace).toBe(true);
      expect(result.submitted).toEqual({
        emptyName: "Alex Rivera",
        prefilledEmail: "fresh@new.test",
        focusAutofill: "exact@new.test",
        remountField: "survives@remount.test",
        dob: "2026-11-29",
      });
    } finally {
      await context.close();
    }
  }, 15_000);

  it("types a 6-box one-time-code form with no maxlength once and preserves all six digits", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <form id="otp-form">
          ${Array.from({ length: 6 }, (_, i) => `<input id="otp-${i + 1}" name="otp-${i + 1}" type="text" />`).join("")}
        </form>
        <script>
          window.__keydowns = 0;
          const boxes = Array.from(document.querySelectorAll("#otp-form input"));
          boxes.forEach((box, idx) => {
            box.addEventListener("keydown", () => { window.__keydowns += 1; });
            box.addEventListener("input", () => {
              // Keep only the last character and auto-advance focus without maxlength.
              if (box.value.length > 1) box.value = box.value.slice(-1);
              if (box.value.length === 1 && idx + 1 < boxes.length) {
                boxes[idx + 1].focus();
              }
            });
          });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.type({ kind: "selector", selector: "#otp-1" }, "123456"),
      );

      const state = await page.evaluate(() => ({
        values: Array.from(document.querySelectorAll<HTMLInputElement>("#otp-form input")).map(
          (el) => el.value,
        ),
        keydowns: (window as unknown as { __keydowns: number }).__keydowns,
      }));
      expect(state.values).toEqual(["1", "2", "3", "4", "5", "6"]);
      expect(state.keydowns).toBe(6);
    } finally {
      await context.close();
    }
  }, 15_000);

  it("types uppercasing and +1 phone prefix-mask inputs once without redundant clear or retype", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <form id="fmt-form">
          <input id="upper-code" name="upperCode" type="text" />
          <input id="phone-mask" name="phoneMask" type="tel" />
          <button id="submit" type="submit">Submit</button>
        </form>
        <script>
          window.__upperKeydowns = 0;
          window.__upperClears = 0;
          window.__phoneKeydowns = 0;
          window.__phoneClears = 0;
          window.__submitted = null;

          const upper = document.getElementById("upper-code");
          upper.addEventListener("keydown", () => { window.__upperKeydowns += 1; });
          upper.addEventListener("input", () => {
            if (upper.value === "") window.__upperClears += 1;
            upper.value = upper.value.toUpperCase();
          });

          const phone = document.getElementById("phone-mask");
          phone.addEventListener("keydown", () => { window.__phoneKeydowns += 1; });
          phone.addEventListener("input", () => {
            if (phone.value === "") window.__phoneClears += 1;
            const digits = phone.value.replace(/^\\+1\\s*/, "").replace(/\\D/g, "").slice(0, 10);
            if (digits.length === 0) {
              phone.value = "";
            } else if (digits.length <= 3) {
              phone.value = "+1 " + digits;
            } else if (digits.length <= 6) {
              phone.value = "+1 " + digits.slice(0, 3) + "-" + digits.slice(3);
            } else {
              phone.value = "+1 " + digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6);
            }
          });

          document.getElementById("fmt-form").addEventListener("submit", (e) => {
            e.preventDefault();
            window.__submitted = Object.fromEntries(new FormData(e.currentTarget).entries());
          });
        </script>`);

      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, async () => {
        await controller.type({ kind: "selector", selector: "#upper-code" }, "ab12cd");
        await controller.type({ kind: "selector", selector: "#phone-mask" }, "5551234567");
        await controller.click({ kind: "selector", selector: "#submit", method: "click" });
      });

      const state = await page.evaluate(() => {
        const w = window as unknown as {
          __upperKeydowns: number;
          __upperClears: number;
          __phoneKeydowns: number;
          __phoneClears: number;
          __submitted: Record<string, string> | null;
        };
        return {
          upperKeydowns: w.__upperKeydowns,
          upperClears: w.__upperClears,
          phoneKeydowns: w.__phoneKeydowns,
          phoneClears: w.__phoneClears,
          submitted: w.__submitted,
        };
      });

      expect(state.submitted).toEqual({
        upperCode: "AB12CD",
        phoneMask: "+1 555-123-4567",
      });
      // Typed once only: exact character count, zero clear/retype retries.
      expect(state.upperKeydowns).toBe(6);
      expect(state.upperClears).toBe(0);
      expect(state.phoneKeydowns).toBe(10);
      expect(state.phoneClears).toBe(0);
    } finally {
      await context.close();
    }
  }, 15_000);

  it("keeps DRIVE_DISPATCH_PACING fast without Bezier, hover pause, or click hold", async () => {
    const { context, page, controller } = await newIsolatedPage();
    try {
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; height: 2400px; position: relative; }
          #fast-btn { position: absolute; left: 680px; top: 440px; width: 120px; height: 40px; }
        </style>
        <button id="fast-btn" type="button">Fast Click</button>
        <script>
          window.__clicks = 0;
          window.__moves = [];
          window.__downT = null;
          window.__upT = null;
          window.addEventListener("pointermove", (e) => {
            window.__moves.push({ x: e.clientX, y: e.clientY, t: performance.now() });
          }, { capture: true });
          const btn = document.getElementById("fast-btn");
          btn.addEventListener("pointerdown", () => { window.__downT = performance.now(); });
          btn.addEventListener("pointerup", () => { window.__upT = performance.now(); });
          btn.addEventListener("click", () => { window.__clicks += 1; });
        </script>`);

      const driveStarted = performance.now();
      await controller.withDispatchPacing(DRIVE_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#fast-btn", method: "click" }),
      );
      const driveElapsedMs = performance.now() - driveStarted;

      const driveState = await page.evaluate(() => {
        const w = window as unknown as {
          __clicks: number;
          __moves: Array<{ x: number; y: number; t: number }>;
          __downT: number | null;
          __upT: number | null;
        };
        const lastMoveT = w.__moves.length > 0 ? w.__moves[w.__moves.length - 1]!.t : null;
        return {
          clicks: w.__clicks,
          moveCount: w.__moves.length,
          hoverMs: w.__downT !== null && lastMoveT !== null ? w.__downT - lastMoveT : null,
          holdMs: w.__downT !== null && w.__upT !== null ? w.__upT - w.__downT : null,
        };
      });
      expect(driveState.clicks).toBe(1);
      // Direct move (no 14-24 step Bezier arc), no 80-300ms hover dwell, no 45-95ms click hold.
      expect(driveState.moveCount).toBeLessThanOrEqual(2);
      expect(driveState.hoverMs).not.toBeNull();
      expect(driveState.hoverMs!).toBeLessThan(40);
      expect(driveState.holdMs).not.toBeNull();
      expect(driveState.holdMs!).toBeLessThan(30);

      // Move pointer away and verify tool mode spends the full humanized trajectory + hold budget.
      controller.mouseX = 100;
      controller.mouseY = 100;
      const toolStarted = performance.now();
      await controller.withDispatchPacing(TOOL_DISPATCH_PACING, () =>
        controller.click({ kind: "selector", selector: "#fast-btn", method: "click" }),
      );
      const toolElapsedMs = performance.now() - toolStarted;
      expect(driveElapsedMs).toBeLessThan(toolElapsedMs);
    } finally {
      await context.close();
    }
  });
});
