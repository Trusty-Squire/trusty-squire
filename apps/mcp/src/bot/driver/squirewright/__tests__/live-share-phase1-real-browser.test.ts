/**
 * Model B Phase 1 — Real-Chrome acceptance tests.
 *
 * Proves the live end-to-end browser invariants against real stock Chrome:
 * 1. Viewer (`share.html`) in real Chrome: native Cmd/Ctrl+C/X/V shortcuts are
 *    never suppressed, Paste delivers clipboard text into the remote browser,
 *    transient WS disconnect auto-reconnects within the grace period without
 *    manual reload, and zero-URL `{type:"handoff"}` navigates to `/install/channels`.
 * 2. Cookie journal & flush hold across a REAL Chrome restart: session-only
 *    cookies recover after restart, clearing/logging out overwrites the journal
 *    so cleared cookies are never resurrected, and the flush hold defers idle
 *    custody teardown.
 * 3. Two simultaneous dedicated-window live shares on one shared Chrome profile
 *    both stream live frames concurrently through the single `ShareGateway`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchMobileShareViewer } from "../../../../../scripts/mobile-share-viewer.mjs";
import {
  createSquirewrightLiveShareProvider,
  resolveSquirewrightChromeBinary,
  ShareGateway,
  SquirewrightDriver,
} from "../../index.js";
import {
  CookieFlushHoldTracker,
  loadCookieJournal,
  saveCookieJournal,
} from "../../../cookie-journal.js";
import { MultiProfileBrokerCustody } from "../../../broker/runtime.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();

async function startFixtureServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const srv: Server = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

describe.runIf(CHROME_BINARY !== null)(
  "Model B Phase 1 — Real-Chrome acceptance proof",
  () => {
    const cleanups: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    });

    it("liveshare-mobile-settle: paints the phone viewport at full DPR and keeps channels off the canvas", async () => {
      let deferredRequested = false;
      let releaseDeferred!: () => void;
      const deferredScript = new Promise<void>((resolve) => {
        releaseDeferred = resolve;
      });
      const fixture = await startFixtureServer((req, res) => {
        const path = new URL(req.url!, "http://localhost").pathname;
        if (path === "/delayed.js") {
          deferredRequested = true;
          void deferredScript.then(() => {
            res.writeHead(200, { "Content-Type": "text/javascript" });
            res.end("");
          });
          return;
        }
        const channels = path === "/install/channels";
        const noViewport = path === "/no-viewport";
        const popup = path === "/popup";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
            ${noViewport ? '<script defer src="/delayed.js"></script>' : '<meta name="viewport" content="width=device-width, initial-scale=1">'}
            <style>
              body { margin: 0; background: ${channels ? "#ff00ff" : "#ff0000"}; }
              @media (max-width: 500px) { body.install { background: ${popup ? "#ffff00" : noViewport ? "#00ffff" : "#00ff00"}; } }
              a { display: grid; place-items: center; width: 100vw; height: 100vh; }
            </style>
            ${channels
              ? "<h1>Approvals &amp; Alerts</h1>"
              : '<body class="install">' + (popup
                ? '<a href="#" onclick="window.close(); return false">Close popup</a>'
                : '<a href="/install/channels">Finish</a>')}`);
      });
      cleanups.push(fixture.close);
      const target = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
      });
      cleanups.push(() => target.close());
      await target.navigate(`${fixture.origin}/install`, (await target.currentPage()).handle);
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const reachedChannels = vi.fn();
      const shareOptions = {
        gateway,
        handoffBaseUrl: fixture.origin,
        onHandoffPageReached: reachedChannels,
      };
      const provider = createSquirewrightLiveShareProvider(target, shareOptions);
      cleanups.push(async () => {
        await provider.stopShare();
      });
      const share = await provider.startShare({
        handle: (await target.currentPage()).handle,
        mode: "takeover",
      });
      const commands = vi.spyOn(target.client, "send");
      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      await phone.addInitScript(() => {
        const paints: Array<{ width: number; height: number; color: number[] }> = [];
        const blanks: Array<{ opacity: string; pointerEvents: string }> = [];
        Object.assign(window, { paints, blanks });
        const clear = CanvasRenderingContext2D.prototype.clearRect;
        CanvasRenderingContext2D.prototype.clearRect = function (...args) {
          clear.apply(this, args);
          if (this.canvas.id === "canvas" && paints.length > 0) {
            const { opacity, pointerEvents } = getComputedStyle(this.canvas);
            blanks.push({ opacity, pointerEvents });
          }
        };
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (...args: unknown[]) {
          Reflect.apply(draw, this, args);
          const { width, height, id } = this.canvas;
          if (id === "canvas") {
            paints.push({ width, height, color: Array.from(this.getImageData(10, 10, 1, 1).data) });
          }
        };
      });
      const paints = () =>
        phone.evaluate(
          () =>
            (
              window as unknown as {
                paints: Array<{ width: number; height: number; color: number[] }>;
              }
            ).paints,
        );
      await phone.goto(share.url);
      const canvas = phone.locator("#canvas");
      await vi.waitFor(async () => expect(await paints()).not.toHaveLength(0));
      const stage = (await canvas.boundingBox())!;
      const expectedSize = { width: stage.width * 3, height: stage.height * 3 };
      const first = (await paints())[0]!;
      expect.soft(first).toMatchObject(expectedSize);
      expect.soft(first.color[1]).toBeGreaterThan(245);
      expect
        .soft(commands.mock.calls)
        .toContainEqual([
          "Page.captureScreenshot",
          { format: "jpeg", quality: 85, captureBeyondViewport: false, fromSurface: true },
          expect.objectContaining({ sessionId: expect.any(String) }),
        ]);
      const paintCount = (await paints()).length;
      await phone.setViewportSize({ width: 375, height: 700 });
      await phone.waitForFunction(() => document.body.clientHeight === 700);
      const resized = (await canvas.boundingBox())!;
      const resizedSize = { width: resized.width * 3, height: resized.height * 3 };
      await vi.waitFor(async () => {
        expect((await paints()).slice(paintCount)).toContainEqual(
          expect.objectContaining(resizedSize),
        );
      });
      await target.evaluate(
        (await target.currentPage()).handle,
        'document.body.style.backgroundColor = "#0000ff"',
      );
      await vi.waitFor(async () => {
        const updated = (await paints()).find(({ color }) => color[0]! < 10 && color[2]! > 245);
        expect(updated).toMatchObject(resizedSize);
      });
      const beforeNavigation = (await paints()).length;
      const countBlanks = () => phone.evaluate(() =>
        (window as unknown as { blanks: unknown[] }).blanks.length,
      );
      expect.soft(await countBlanks(), "liveshare-blink-1: resize").toBe(0);
      const beforeNavigationBlanks = await countBlanks();
      await Promise.all([
        target.navigate(`${fixture.origin}/no-viewport`, (await target.currentPage()).handle),
        (async () => {
          try {
            await vi.waitFor(async () => {
              expect(deferredRequested).toBe(true);
              const firstPaint = (await paints()).slice(beforeNavigation).find(({ color }) =>
                color[0]! < 10 && color[1]! > 245 && color[2]! > 245,
              );
              expect(firstPaint).toMatchObject(resizedSize);
            }, { timeout: 4_000 });
            const red = (await paints()).slice(beforeNavigation).filter(({ color }) =>
              color[0]! > 245 && color[1]! < 10 && color[2]! < 10,
            );
            expect(red).toEqual([]);
          } finally {
            releaseDeferred();
          }
        })(),
      ]);
      expect.soft(await countBlanks(), "liveshare-blink-1: navigation").toBe(beforeNavigationBlanks);
      const opener = (await target.currentPage()).handle;
      const beforePopup = (await paints()).length;
      await target.evaluate(opener, `document.querySelector("a").addEventListener("click", (event) => {
        event.preventDefault();
        window.open("/popup", "approval-popup");
      }, { once: true })`);
      await canvas.click({ timeout: 4_000 });
      await vi.waitFor(async () => {
        expect(await phone.locator("#origin-bar").getAttribute("title")).toContain("/popup");
        const popup = (await paints()).slice(beforePopup).find(({ color }) =>
          color[0]! > 245 && color[1]! > 245 && color[2]! < 10,
        );
        expect(popup).toMatchObject(resizedSize);
      }, { timeout: 5_000 });
      const beforePopupClose = (await paints()).length;
      await canvas.click();
      await vi.waitFor(async () => {
        const returned = (await paints()).slice(beforePopupClose).find(({ color }) => color[0]! < 10 &&
          color[1]! > 245 && color[2]! > 245);
        expect(returned).toMatchObject(resizedSize);
      });
      expect.soft(await countBlanks(), "liveshare-blink-1: popup and return").toBe(beforeNavigationBlanks);
      await canvas.click();
      await vi.waitFor(
        async () => {
          const remoteChannels = (await paints()).some(
            ({ color }) => color[0]! > 245 && color[2]! > 245,
          );
          expect(
            remoteChannels || (await phone.getByText("Opening Approvals & Alerts…").isVisible()),
          ).toBe(true);
        },
        { timeout: 5_000 },
      );
      expect.soft(await canvas.isVisible()).toBe(false);
      expect.soft(reachedChannels).toHaveBeenCalledTimes(1);
      // Leave handoff pending beyond a fallback tick, as with a slow broker request.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect
        .soft((await paints()).filter(({ color }) => color[0]! > 245 && color[2]! > 245))
        .toEqual([]);
      const screenshotPath = process.env.TRUSTY_SQUIRE_HANDOFF_PROOF_PATH;
      if (screenshotPath) await phone.screenshot({ path: screenshotPath });
      provider.sendHandoff();
      await phone.waitForURL(`${fixture.origin}/install/channels`);
      expect(await phone.getByRole("heading", { name: "Approvals & Alerts" }).isVisible()).toBe(true);
    }, 25_000);

    it("liveshare-kbd-occlude-1: keeps a tapped or late-focused field visible above the phone keyboard", async () => {
      const fixture = await startFixtureServer((req, res) => {
        const lateFocus = req.url === "/password";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            body { margin: 0; min-height: 1800px; background: #fff; }
            input { position: absolute; left: 30px; top: 640px; width: 230px;
              height: 40px; border: 0; background: #00ff00; font-size: 18px; }
            #tapped { top: 274px; background: #ff00ff; }
          </style>
          <input id="field">
          <input id="tapped" oninput="this.style.top = '1200px'">
          <script>
            document.addEventListener("click", (event) => {
              document.body.dataset.clicked = event.target.id;
            });
            document.querySelector("#tapped").onclick = (event) => {
              event.target.style.top = "1020px";
            };
          </script>
          ${lateFocus ? `
            <script>
              window.addEventListener("load", () => setTimeout(() => {
                document.querySelector("#field").focus({ preventScroll: true });
              }, 650));
            </script>
          ` : `
            <script>
              document.querySelector("#field").focus({ preventScroll: true });
            </script>
          `}`);
      });
      cleanups.push(fixture.close);
      const target = await SquirewrightDriver.launch({ executablePath: CHROME_BINARY!, headless: true });
      cleanups.push(() => target.close());
      await target.navigate(fixture.origin, (await target.currentPage()).handle);
      const handle = (await target.currentPage()).handle;
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(target, { gateway });
      cleanups.push(async () => { await provider.stopShare(); });
      const share = await provider.startShare({ handle, mode: "takeover" });
      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      await phone.addInitScript(() => {
        // Model Android's visual viewport shrinking while its layout viewport stays put.
        const viewport = window.visualViewport!;
        const height = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!.get!;
        Object.defineProperty(viewport, "height", {
          get: () => height.call(viewport) - (document.documentElement.dataset.keyboard === "open" ? 350 : 0),
        });
        const blanks: number[] = [];
        Object.assign(window, { blanks });
        const clear = CanvasRenderingContext2D.prototype.clearRect;
        CanvasRenderingContext2D.prototype.clearRect = function (...args) {
          if (this.canvas.id === "canvas" && this.canvas.width === 1170) blanks.push(performance.now());
          clear.apply(this, args);
        };
      });
      await phone.goto(share.url);
      const canvas = phone.locator("#canvas.has-frame");
      const keyboard = phone.locator("#keyboard");
      await canvas.waitFor();
      await phone.locator("#focus").tap();
      await canvas.tap({ position: { x: 80, y: 650 } });
      expect.soft(await keyboard.evaluate((el) => document.activeElement === el), "focus during keyboard animation").toBe(true);
      await vi.waitFor(async () =>
        expect(await target.evaluate(handle, "document.body.dataset.clicked")).toBe("field"),
      );
      await phone.locator("#focus").tap();
      const resizeKeyboard = (open: boolean) => phone.evaluate((open) => {
        document.documentElement.dataset.keyboard = open ? "open" : "closed";
        window.visualViewport!.dispatchEvent(new Event("resize"));
      }, open);
      await resizeKeyboard(true);

      async function expectPaintedField(id: string, color: number[]) {
        const page = (await target.currentPage()).handle;
        await vi.waitFor(async () => {
          const field = await target.evaluate(page, `(() => {
            const { left, width, top, bottom } = document.activeElement.getBoundingClientRect();
            return { id: document.activeElement.id, x: left + width - 10, top, bottom, height: innerHeight };
          })()`) as { id: string; x: number; top: number; bottom: number; height: number };
          expect(field).toMatchObject({ id, height: 410 });
          expect(field.top).toBeGreaterThanOrEqual(0);
          expect(field.bottom).toBeLessThanOrEqual(field.height);
          const pixel = await canvas.evaluate((el, { x, y, height }) => {
            const bitmap = el as HTMLCanvasElement;
            if (bitmap.height !== height * 3) return [];
            return Array.from(bitmap.getContext("2d")!.getImageData(x * 3, y * 3, 1, 1).data);
          }, { x: field.x, y: (field.top + field.bottom) / 2, height: field.height });
          expect(pixel.map((value) => value > 128 ? 255 : 0)).toEqual(color);
        }, { timeout: 3500 });
      }
      await expectPaintedField("field", [0, 255, 0, 255]);
      await target.navigate(`${fixture.origin}/password`, handle);
      await expectPaintedField("field", [0, 255, 0, 255]);
      const passwordPage = (await target.currentPage()).handle;
      // Bring the tap target into view without changing the active field.
      await target.evaluate(passwordPage, 'document.querySelector("#tapped").style.top = (scrollY + 280) + "px"');
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => {
          const ctx = (el as HTMLCanvasElement).getContext("2d")!;
          return Array.from(ctx.getImageData(240, 900, 1, 1).data).map((value) => value > 128 ? 255 : 0);
        })).toEqual([255, 0, 255, 255]);
      });
      await canvas.tap({ position: { x: 80, y: 300 } });
      await expectPaintedField("tapped", [255, 0, 255, 255]);
      await keyboard.press("x");
      await vi.waitFor(async () => expect(await target.evaluate(passwordPage, 'document.querySelector("#tapped").value')).toBe("x"));
      await expectPaintedField("tapped", [255, 0, 255, 255]);
      await phone.locator("#hide-keyboard").tap();
      await resizeKeyboard(false);
      await vi.waitFor(async () => expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(750 * 3));
      expect(await phone.evaluate(() => (window as unknown as { blanks: number[] }).blanks)).toEqual([]);
    }, 25_000);

    it("liveshare-kb-shrink-1: keeps stale mobile frames full width and top-pinned across keyboard open/close without affecting width resizes", async () => {
      const fixture = await startFixtureServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            * { box-sizing: border-box; }
            body { margin: 0; min-height: 1200px; background: #ffffff; }
            #header {
              height: 60px;
              width: 100%;
              background: #22c55e;
              border-left: 24px solid #3b82f6;
              border-right: 24px solid #ef4444;
            }
            #action {
              position: absolute;
              left: 40px;
              top: 120px;
              width: 310px;
              height: 60px;
              border: 0;
              background: #2563eb;
              color: #ffffff;
            }
          </style>
          <div id="header"></div>
          <button id="action" type="button" onclick="window.__actionClicks = (window.__actionClicks || 0) + 1">Tap</button>`);
      });
      cleanups.push(fixture.close);
      const target = await SquirewrightDriver.launch({ executablePath: CHROME_BINARY!, headless: true });
      cleanups.push(() => target.close());
      await target.navigate(fixture.origin, (await target.currentPage()).handle);
      const handle = (await target.currentPage()).handle;
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(target, { gateway });
      cleanups.push(async () => { await provider.stopShare(); });
      const share = await provider.startShare({ handle, mode: "takeover" });
      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      await phone.addInitScript(() => {
        const viewport = window.visualViewport!;
        const height = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!.get!;
        Object.defineProperty(viewport, "height", {
          get: () => height.call(viewport) - (document.documentElement.dataset.keyboard === "open" ? 350 : 0),
        });
        const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
        let holding = false;
        let held: (() => void) | undefined;
        Object.assign(window, {
          holdFrame: () => { holding = true; },
          frameHeld: () => !!held,
          releaseFrame: () => {
            holding = false;
            held?.();
            held = undefined;
          },
        });
        Object.defineProperty(HTMLImageElement.prototype, "src", {
          ...src,
          set(value: string) {
            if (holding && value.startsWith("data:image/jpeg;base64,")) {
              held = () => src.set!.call(this, value);
            } else {
              src.set!.call(this, value);
            }
          },
        });
      });

      const framing = () => phone.evaluate(() => {
        const stage = document.getElementById("screen")!.getBoundingClientRect();
        const canvas = document.getElementById("canvas") as HTMLCanvasElement;
        const box = canvas.getBoundingClientRect();
        const style = getComputedStyle(canvas);
        const imageRatio = canvas.width / canvas.height;
        const boxRatio = box.width / box.height;
        const width = style.objectFit === "contain" && boxRatio > imageRatio
          ? box.height * imageRatio
          : box.width;
        const height = style.objectFit === "contain" && boxRatio < imageRatio
          ? box.width / imageRatio
          : box.height;
        const left = box.left + (box.width - width) / 2;
        const top = box.top + (box.height - height) / 2;
        return {
          pinWidth: canvas.classList.contains("pin-width"),
          stage: { left: stage.left, top: stage.top, width: stage.width, height: stage.height },
          rendered: { left, top, width, height },
        };
      });

      const sampleCompositedPixels = async (points: Array<{ x: number; y: number }>) => {
        const pngBase64 = (await phone.screenshot()).toString("base64");
        return phone.evaluate(async ({ base64, pts }) => {
          const res = await fetch("data:image/png;base64," + base64);
          const bitmap = await createImageBitmap(await res.blob());
          const off = document.createElement("canvas");
          off.width = bitmap.width;
          off.height = bitmap.height;
          const ctx = off.getContext("2d")!;
          ctx.drawImage(bitmap, 0, 0);
          const dpr = window.devicePixelRatio;
          return pts.map(({ x, y }) =>
            Array.from(ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data.slice(0, 3)),
          );
        }, { base64: pngBase64, pts: points });
      };

      const resizeKeyboard = (open: boolean) => phone.evaluate((isOpen) => {
        document.documentElement.dataset.keyboard = isOpen ? "open" : "closed";
        window.visualViewport!.dispatchEvent(new Event("resize"));
      }, open);

      await phone.goto(share.url);
      const canvas = phone.locator("#canvas.has-frame");
      await canvas.waitFor();
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => [
          (el as HTMLCanvasElement).width,
          (el as HTMLCanvasElement).height,
        ])).toEqual([390 * 3, 750 * 3]);
      });
      const initial = await framing();
      expect(initial.pinWidth).toBe(false);
      expect(initial.rendered).toEqual(initial.stage);

      // Keyboard opens: hold the resized frame and verify full-width 1:1 framing (no pillarbox).
      await phone.locator("#focus").tap();
      await phone.evaluate("holdFrame()");
      await resizeKeyboard(true);
      await phone.waitForFunction(() => document.body.classList.contains("keyboard-open"));
      await phone.waitForFunction("frameHeld()");

      const openStale = await framing();
      expect(openStale.pinWidth).toBe(true);
      expect(openStale.stage.height).toBe(410);
      expect(openStale.rendered.width).toBeCloseTo(openStale.stage.width, 1);
      expect(openStale.rendered.left).toBeCloseTo(openStale.stage.left, 1);
      expect(openStale.rendered.top).toBeCloseTo(openStale.stage.top, 1);
      expect(openStale.rendered.height).toBeCloseTo(750, 1);

      const [openLeftEdge, openCenter, openRightEdge] = await sampleCompositedPixels([
        { x: 12, y: openStale.stage.top + 30 },
        { x: 195, y: openStale.stage.top + 30 },
        { x: 378, y: openStale.stage.top + 30 },
      ]);
      // Left blue edge (#3b82f6), green center (#22c55e), right red edge (#ef4444) stay flush at full width.
      expect(openLeftEdge![2]).toBeGreaterThan(200);
      expect(openCenter![1]).toBeGreaterThan(170);
      expect(openRightEdge![0]).toBeGreaterThan(200);

      // Release resized frame: steady-state object-fit: contain resumes and taps map accurately.
      await phone.evaluate("releaseFrame()");
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(410 * 3);
      });
      const openSteady = await framing();
      expect(openSteady.pinWidth).toBe(false);
      expect(openSteady.rendered).toEqual(openSteady.stage);
      await canvas.tap({ position: { x: 195, y: 150 } });
      await vi.waitFor(async () => expect(await target.evaluate(handle, "window.__actionClicks")).toBe(1));

      // Keyboard closes: hold the taller frame and verify 1:1 full-width top-pinned framing (no zoom-crop or vertical jump).
      await phone.evaluate("holdFrame()");
      await phone.locator("#hide-keyboard").tap();
      await resizeKeyboard(false);
      await phone.waitForFunction(() => !document.body.classList.contains("keyboard-open"));
      await phone.waitForFunction("frameHeld()");

      const closeStale = await framing();
      expect(closeStale.pinWidth).toBe(true);
      expect(closeStale.stage.height).toBe(750);
      expect(closeStale.rendered.width).toBeCloseTo(closeStale.stage.width, 1);
      expect(closeStale.rendered.height).toBeCloseTo(410, 1);
      expect(closeStale.rendered.left).toBeCloseTo(closeStale.stage.left, 1);
      expect(closeStale.rendered.top).toBeCloseTo(closeStale.stage.top, 1);

      const [closeLeftEdge, closeCenter, closeRightEdge] = await sampleCompositedPixels([
        { x: 12, y: closeStale.stage.top + 30 },
        { x: 195, y: closeStale.stage.top + 30 },
        { x: 378, y: closeStale.stage.top + 30 },
      ]);
      expect(closeLeftEdge![2]).toBeGreaterThan(200);
      expect(closeCenter![1]).toBeGreaterThan(170);
      expect(closeRightEdge![0]).toBeGreaterThan(200);

      await phone.evaluate("releaseFrame()");
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(750 * 3);
      });
      expect((await framing()).pinWidth).toBe(false);

      // Width-changing resize on mobile (390 -> 500) and desktop orientation (720x390) must NOT width-pin.
      await phone.evaluate("holdFrame()");
      await phone.setViewportSize({ width: 500, height: 400 });
      await phone.waitForFunction(() => document.getElementById("screen")!.clientWidth === 500);
      expect((await framing()).pinWidth).toBe(false);

      await phone.setViewportSize({ width: 720, height: 390 });
      await phone.waitForFunction(() => document.getElementById("screen")!.clientWidth > 640);
      expect((await framing()).pinWidth).toBe(false);
      await phone.evaluate("releaseFrame()");
    }, 25_000);

    it("liveshare-touch-slowscroll-1: coalesces mobile swipe backlog, absorbs 5px tap jitter, prevents focus scroll yank, and pastes directly from clipboard", async () => {
      const innerFixture = await startFixtureServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <style>
            body { margin: 0; min-height: 900px; background: #fef3c7; }
            #nested-field {
              position: absolute;
              left: 12px;
              top: 70px;
              width: 240px;
              height: 40px;
              font-size: 16px;
            }
          </style>
          <input id="nested-field" type="text" value="nested">`);
      });
      cleanups.push(innerFixture.close);
      const outerFixture = await startFixtureServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <style>
            body { margin: 0; min-height: 900px; background: #e0f2fe; }
            #inner-xorigin {
              position: absolute;
              left: 12px;
              top: 120px;
              width: 300px;
              height: 180px;
              border: 0;
            }
          </style>
          <iframe id="inner-xorigin" src="${innerFixture.origin}/inner"></iframe>`);
      });
      cleanups.push(outerFixture.close);
      const outerCrossOriginUrl = outerFixture.origin.replace("127.0.0.1", "localhost");

      const fixture = await startFixtureServer((req, res) => {
        const path = new URL(req.url!, "http://localhost").pathname;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if (path === "/challenge") {
          res.end(`<!doctype html>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              body { margin: 0; padding: 24px; font: 18px sans-serif; background: #fff; }
              #challenge-input { display: block; width: 100%; height: 44px; margin-top: 16px; font-size: 16px; }
              #challenge-opt { width: 100%; height: 64px; margin-top: 24px; background: #2563eb; color: #fff; border: 0; font-size: 18px; }
            </style>
            <h1>Choose how you want to sign in</h1>
            <input id="challenge-input" type="text" autofocus>
            <button id="challenge-opt" type="button" onclick="window.__challengeClicks = (window.__challengeClicks || 0) + 1">Use backup code</button>
            <script>document.getElementById("challenge-input").focus();</script>`);
          return;
        }
        if (path === "/frame") {
          res.end(`<!doctype html>
            <style>
              body { margin: 0; min-height: 900px; background: #eef2ff; }
              #frame-field {
                position: absolute;
                left: 16px;
                top: 120px;
                width: 260px;
                height: 40px;
                font-size: 16px;
              }
            </style>
            <input id="frame-field" type="text" value="frame">`);
          return;
        }
        res.end(`<!doctype html>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            * { box-sizing: border-box; }
            body { margin: 0; min-height: 2400px; background: #f8fafc; font: 16px sans-serif; }
            #email {
              position: absolute;
              left: 24px;
              top: 40px;
              width: 342px;
              height: 44px;
              font-size: 16px;
            }
            #stay-btn {
              position: absolute;
              left: 24px;
              top: 220px;
              width: 342px;
              height: 52px;
              background: #0f766e;
              color: #fff;
              border: 0;
              font-size: 16px;
            }
            #other-way {
              position: absolute;
              left: 24px;
              top: 640px;
              width: 342px;
              height: 64px;
              background: #2563eb;
              color: #fff;
              border: 0;
              font-size: 18px;
            }
            #child-frame {
              position: absolute;
              left: 24px;
              top: 1100px;
              width: 342px;
              height: 240px;
              border: 0;
            }
            #outer-xorigin {
              position: absolute;
              left: 24px;
              top: 1500px;
              width: 342px;
              height: 280px;
              border: 0;
            }
          </style>
          <input id="email" type="email" value="">
          <button id="stay-btn" type="button" onmousedown="event.preventDefault()" ontouchstart="event.preventDefault()" onclick="window.__stayClicks = (window.__stayClicks || 0) + 1">Keep focus</button>
          <button id="other-way" type="button" onclick="window.__otherWayClicks = (window.__otherWayClicks || 0) + 1">Try another way</button>
          <iframe id="child-frame" src="/frame"></iframe>
          <iframe id="outer-xorigin" src="${outerCrossOriginUrl}/outer"></iframe>`);
      });
      cleanups.push(fixture.close);

      const target = await SquirewrightDriver.launch({ executablePath: CHROME_BINARY!, headless: true });
      cleanups.push(() => target.close());
      await target.navigate(`${fixture.origin}/`, (await target.currentPage()).handle);
      const handle = (await target.currentPage()).handle;
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(target, { gateway });
      cleanups.push(async () => {
        await provider.stopShare();
      });
      const share = await provider.startShare({ handle, mode: "takeover" });

      const recordedTouch: Array<{ type: string; y: number | undefined; at: number }> = [];
      const recordedMouse: Array<{
        type: string;
        x: number | undefined;
        y: number | undefined;
      }> = [];
      const sendRaw = target.client.send.bind(target.client);
      let touchLatencyMs = 30;
      vi.spyOn(target.client, "send").mockImplementation(async (method, params, opts) => {
        if (method === "Input.dispatchTouchEvent") {
          const p = params as { type?: string; touchPoints?: Array<{ y?: number }> } | undefined;
          if (touchLatencyMs > 0) await new Promise((r) => setTimeout(r, touchLatencyMs));
          const result = await sendRaw(method, params, opts);
          recordedTouch.push({
            type: String(p?.type ?? ""),
            y: p?.touchPoints?.[0]?.y,
            at: Date.now(),
          });
          return result;
        }
        if (method === "Input.dispatchMouseEvent") {
          const p = params as { type?: string; x?: number; y?: number } | undefined;
          const result = await sendRaw(method, params, opts);
          recordedMouse.push({
            type: String(p?.type ?? ""),
            x: p?.x,
            y: p?.y,
          });
          return result;
        }
        return sendRaw(method, params, opts);
      });

      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      await phone.addInitScript(() => {
        const viewport = window.visualViewport!;
        const height = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!.get!;
        Object.defineProperty(viewport, "height", {
          get: () => {
            const shrink = Number(document.documentElement.dataset.keyboardShrink || "0");
            return height.call(viewport) - shrink;
          },
        });
        // Hold only the very first `navigation` message so the test can tap #paste-toggle
        // while the socket is open but before the server's initial documentId arrives.
        let holdingInitialNav = true;
        const heldNavEvents: Array<() => void> = [];
        Object.assign(window, {
          __initialNavHeld: false,
          __releaseInitialNav: () => {
            holdingInitialNav = false;
            while (heldNavEvents.length > 0) heldNavEvents.shift()?.();
          },
        });
        const NativeWebSocket = window.WebSocket;
        const WrappedWebSocket = function (this: unknown, url: string | URL, protocols?: string | string[]) {
          const ws =
            protocols !== undefined
              ? new NativeWebSocket(url, protocols)
              : new NativeWebSocket(url);
          let userOnMessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null;
          Object.defineProperty(ws, "onmessage", {
            configurable: true,
            get: () => userOnMessage,
            set: (fn: ((this: WebSocket, ev: MessageEvent) => unknown) | null) => {
              userOnMessage = fn;
              ws.addEventListener("message", (ev) => {
                if (!userOnMessage) return;
                if (holdingInitialNav && typeof ev.data === "string") {
                  try {
                    const parsed = JSON.parse(ev.data) as { type?: string };
                    if (parsed.type === "navigation") {
                      (window as unknown as { __initialNavHeld: boolean }).__initialNavHeld = true;
                      heldNavEvents.push(() => userOnMessage?.call(ws, ev));
                      return;
                    }
                  } catch {
                    // ignore non-JSON
                  }
                }
                userOnMessage.call(ws, ev);
              });
            },
          });
          return ws;
        } as unknown as typeof WebSocket;
        WrappedWebSocket.prototype = NativeWebSocket.prototype;
        Object.assign(WrappedWebSocket, {
          CONNECTING: NativeWebSocket.CONNECTING,
          OPEN: NativeWebSocket.OPEN,
          CLOSING: NativeWebSocket.CLOSING,
          CLOSED: NativeWebSocket.CLOSED,
        });
        window.WebSocket = WrappedWebSocket;
      });
      const setKeyboardShrink = (px: number) =>
        phone.evaluate((shrink) => {
          document.documentElement.dataset.keyboardShrink = String(shrink);
          window.visualViewport!.dispatchEvent(new Event("resize"));
        }, px);

      await phone.goto(share.url);
      // Before the first server `navigation` delivers a documentId, Paste must stay unavailable
      // and never read the clipboard or send unbound text.
      await phone.waitForFunction(
        () => (window as unknown as { __initialNavHeld?: boolean }).__initialNavHeld === true,
      );
      await phone.evaluate(() => {
        (window as unknown as { __prematurePasteCalls: number }).__prematurePasteCalls = 0;
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            readText: async () => {
              (window as unknown as { __prematurePasteCalls: number }).__prematurePasteCalls++;
              return "PREMATURE-UNBOUND-PASTE";
            },
          },
        });
      });
      await phone.locator("#paste-toggle").tap();
      expect(
        await phone.evaluate(
          () => (window as unknown as { __prematurePasteCalls: number }).__prematurePasteCalls,
        ),
      ).toBe(0);
      expect(await target.evaluate(handle, "document.getElementById('email').value")).toBe("");
      await phone.evaluate(() => {
        (window as unknown as { __releaseInitialNav?: () => void }).__releaseInitialNav?.();
      });

      const canvas = phone.locator("#canvas.has-frame");
      await canvas.waitFor();
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => [
          (el as HTMLCanvasElement).width,
          (el as HTMLCanvasElement).height,
        ])).toEqual([390 * 3, 750 * 3]);
      });

      // 1. Frame-paced 40-move touch swipe (10 frames x 4 moves/frame, then brief finger settle before lift)
      //    with realistic 30ms CDP latency: moves coalesce cleanly with no slow-scroll replay after pointerup.
      recordedTouch.length = 0;
      const swipeUpAt = await phone.evaluate(async () => {
        const el = document.getElementById("canvas")!;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const startY = r.top + 580;
        const endY = r.top + 180;
        const totalMoves = 40;
        const frames = 10;
        const movesPerFrame = totalMoves / frames;
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId: 11,
            pointerType: "touch",
            button: 0,
            buttons: 1,
            clientX: cx,
            clientY: startY,
            bubbles: true,
            cancelable: true,
          }),
        );
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
        let step = 0;
        for (let f = 0; f < frames; f++) {
          for (let m = 0; m < movesPerFrame; m++) {
            step++;
            const y = startY + ((endY - startY) * step) / totalMoves;
            el.dispatchEvent(
              new PointerEvent("pointermove", {
                pointerId: 11,
                pointerType: "touch",
                button: 0,
                buttons: 1,
                clientX: cx,
                clientY: y,
                bubbles: true,
                cancelable: true,
              }),
            );
          }
          await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
        }
        // Hold briefly at the final swipe point before lifting so Chrome stops without fling coasting.
        await new Promise((resolve) => setTimeout(resolve, 60));
        el.dispatchEvent(
          new PointerEvent("pointerup", {
            pointerId: 11,
            pointerType: "touch",
            button: 0,
            buttons: 0,
            clientX: cx,
            clientY: endY,
            bubbles: true,
            cancelable: true,
          }),
        );
        return Date.now();
      });

      await vi.waitFor(
        () => {
          expect(recordedTouch.some((e) => e.type === "touchEnd")).toBe(true);
        },
        { timeout: 3_000 },
      );
      const touchEndEvent = recordedTouch.find((e) => e.type === "touchEnd")!;
      const swipeMoves = recordedTouch.filter((e) => e.type === "touchMove");
      expect(swipeMoves.length).toBeGreaterThanOrEqual(1);
      expect(swipeMoves.length).toBeLessThanOrEqual(12);
      expect(touchEndEvent.at - swipeUpAt).toBeLessThan(1_000);

      // 2. Immediately after swipe lift (without resetting remote scroll), tap "Try another way"
      //    at its scrolled viewport position with 5px jitter: delivers touchStart -> touchEnd with
      //    zero touchMove, clicks the button, and preserves final scroll position.
      await target.evaluate(
        handle,
        "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))",
      );
      const scrolledTarget = (await target.evaluate(
        handle,
        `(() => {
          const r = document.getElementById("other-way").getBoundingClientRect();
          return {
            scrollY: window.scrollY,
            cx: r.left + r.width / 2,
            cy: r.top + r.height / 2,
          };
        })()`,
      )) as { scrollY: number; cx: number; cy: number };
      expect(scrolledTarget.scrollY).toBeGreaterThanOrEqual(80);
      expect(scrolledTarget.cy).toBeGreaterThan(50);
      expect(scrolledTarget.cy).toBeLessThan(700);

      recordedTouch.length = 0;
      await phone.evaluate(
        ({ cx, cy }) => {
          const el = document.getElementById("canvas")!;
          const r = el.getBoundingClientRect();
          const x = r.left + cx;
          const y = r.top + cy;
          el.dispatchEvent(
            new PointerEvent("pointerdown", {
              pointerId: 12,
              pointerType: "touch",
              button: 0,
              buttons: 1,
              clientX: x,
              clientY: y,
              bubbles: true,
              cancelable: true,
            }),
          );
          el.dispatchEvent(
            new PointerEvent("pointermove", {
              pointerId: 12,
              pointerType: "touch",
              button: 0,
              buttons: 1,
              clientX: x + 3,
              clientY: y + 4, // 5px jitter <= 8px tap slop
              bubbles: true,
              cancelable: true,
            }),
          );
          el.dispatchEvent(
            new PointerEvent("pointerup", {
              pointerId: 12,
              pointerType: "touch",
              button: 0,
              buttons: 0,
              clientX: x + 3,
              clientY: y + 4,
              bubbles: true,
              cancelable: true,
            }),
          );
        },
        { cx: scrolledTarget.cx, cy: scrolledTarget.cy },
      );
      await vi.waitFor(async () => {
        expect(await target.evaluate(handle, "window.__otherWayClicks")).toBe(1);
      });
      expect(recordedTouch.map((e) => e.type)).toEqual(["touchStart", "touchEnd"]);
      expect(await target.evaluate(handle, "window.scrollY")).toBe(scrolledTarget.scrollY);

      // 3. Desktop mouse drag (4px) is NOT suppressed by touch tap slop and flushes move before up.
      touchLatencyMs = 0;
      recordedMouse.length = 0;
      await phone.evaluate(() => {
        const el = document.getElementById("canvas")!;
        const r = el.getBoundingClientRect();
        const x = r.left + 100;
        const y = r.top + 150;
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerId: 21,
            pointerType: "mouse",
            button: 0,
            buttons: 1,
            clientX: x,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }),
        );
        el.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId: 21,
            pointerType: "mouse",
            button: 0,
            buttons: 1,
            clientX: x + 4,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }),
        );
        el.dispatchEvent(
          new PointerEvent("pointerup", {
            pointerId: 21,
            pointerType: "mouse",
            button: 0,
            buttons: 0,
            clientX: x + 4,
            clientY: y,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await vi.waitFor(() => {
        expect(recordedMouse.map((e) => e.type)).toEqual([
          "mousePressed",
          "mouseMoved",
          "mouseReleased",
        ]);
      });

      // 4. Focus visibility checks:
      //    (a) watchKeyboardFocus does not yank scroll on clicks when focused input is already visible;
      //    (b) resizing while keyboard is ALREADY open does not force-recenter a visible field;
      //    (c) a visible iframe field is not recentered either, while a clipped one is scrolled into view.
      await target.evaluate(handle, "window.scrollTo(0, 0)");
      await target.evaluate(handle, "document.getElementById('email').focus({ preventScroll: true })");
      await phone.locator("#focus").tap();
      await setKeyboardShrink(350);
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(410 * 3);
      });
      // Scroll slightly so #email (top:40..84) stays fully visible inside 0..410, not centered.
      await target.evaluate(handle, "window.scrollTo(0, 30)");
      expect(await target.evaluate(handle, "window.scrollY")).toBe(30);
      await target.evaluate(handle, "document.getElementById('stay-btn').click()");
      await new Promise((r) => setTimeout(r, 350));
      expect(await target.evaluate(handle, "window.__stayClicks")).toBe(1);
      expect(await target.evaluate(handle, "window.scrollY")).toBe(30);

      // Resize while keyboard is already open (410 -> 380): #email (top:10..54) is still visible,
      // so scrollY must NOT be force-recentered.
      await setKeyboardShrink(380);
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(380 * 3);
      });
      expect(await target.evaluate(handle, "window.scrollY")).toBe(30);

      // Visible iframe field: position parent and iframe so #frame-field is fully visible in both
      // child viewport and parent viewport (not centered); focusing and resizing while keyboard is
      // already open must NOT yank either window's scroll position.
      await target.evaluate(
        handle,
        `(() => {
          const frame = document.getElementById("child-frame");
          window.scrollTo(0, 1080);
          frame.contentWindow.scrollTo(0, 80);
          frame.contentDocument.getElementById("frame-field").focus({ preventScroll: true });
        })()`,
      );
      await new Promise((r) => setTimeout(r, 350));
      expect(
        await target.evaluate(
          handle,
          `[window.scrollY, document.getElementById("child-frame").contentWindow.scrollY]`,
        ),
      ).toEqual([1080, 80]);
      await setKeyboardShrink(350);
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(410 * 3);
      });
      expect(
        await target.evaluate(
          handle,
          `[window.scrollY, document.getElementById("child-frame").contentWindow.scrollY]`,
        ),
      ).toEqual([1080, 80]);

      // Clipped iframe field: scroll parent so #frame-field is pushed above the top viewport,
      // then resize while keyboard is open -> must scroll back into view.
      await target.evaluate(handle, "window.scrollTo(0, 1220)");
      await setKeyboardShrink(370);
      await vi.waitFor(async () => {
        const visible = await target.evaluate(
          handle,
          `(() => {
            const frame = document.getElementById("child-frame");
            const fr = frame.getBoundingClientRect();
            const r = frame.contentDocument.getElementById("frame-field").getBoundingClientRect();
            const top = fr.top + r.top;
            const bottom = fr.top + r.bottom;
            return r.top >= 0 && r.bottom <= frame.clientHeight && top >= 0 && bottom <= window.innerHeight;
          })()`,
        );
        expect(visible).toBe(true);
      });

      // Nested cross-origin iframes (127.0.0.1 -> localhost -> 127.0.0.1:otherPort):
      // Scroll main so outer's top is clipped (-100..180 in main, so outer's visible top is 100),
      // while inner sits at outer y=120..300 (main y=20..200) and #nested-field sits at inner y=20..60
      // (main y=40..80 — fully visible through all 3 frames, NOT centered!).
      // Without per-level bound translation, inner's top=20 would be compared against outer's top=100
      // and falsely recentered.
      const nestedFrames = await target.listFrames(handle);
      const outerFrame = nestedFrames.find((f) => f.frameUrl.includes("/outer"));
      const innerFrame = nestedFrames.find((f) => f.frameUrl.includes("/inner"));
      expect(outerFrame).toBeDefined();
      expect(innerFrame).toBeDefined();
      await target.evaluate(handle, "window.scrollTo(0, 1600)");
      await target.probeFrameIsolatedWorld(handle, outerFrame!.frameId, "window.scrollTo(0, 0)");
      await target.probeFrameIsolatedWorld(
        handle,
        innerFrame!.frameId,
        "window.scrollTo(0, 50); document.getElementById('nested-field').focus({ preventScroll: true });",
      );
      await new Promise((r) => setTimeout(r, 350));
      expect(await target.evaluate(handle, "window.scrollY")).toBe(1600);
      expect(await target.probeFrameIsolatedWorld(handle, innerFrame!.frameId, "window.scrollY")).toBe(50);
      await setKeyboardShrink(350);
      await vi.waitFor(async () => {
        expect(await canvas.evaluate((el) => (el as HTMLCanvasElement).height)).toBe(410 * 3);
      });
      expect(await target.evaluate(handle, "window.scrollY")).toBe(1600);
      expect(await target.probeFrameIsolatedWorld(handle, innerFrame!.frameId, "window.scrollY")).toBe(50);

      // Now scroll main so #nested-field is pushed above main's top viewport (clipped across two
      // cross-origin boundaries), then resize while keyboard is open -> must scroll back into view.
      await target.evaluate(handle, "window.scrollTo(0, 1680)");
      await setKeyboardShrink(370);
      await vi.waitFor(async () => {
        const mainScrollY = (await target.evaluate(handle, "window.scrollY")) as number;
        expect(mainScrollY).toBeLessThan(1650);
      });

      await setKeyboardShrink(0);
      await vi.waitFor(async () => expect(await target.evaluate(handle, "window.innerHeight")).toBe(750));

      // 5. Direct clipboard paste via #paste-toggle touch tap (zero #paste-panel overlay),
      //    permission denial notice, same-URL #keyboard persistence, URL-change #keyboard blur,
      //    and discarding a delayed clipboard read that resolves after navigation.
      expect(await phone.locator("#paste-panel").count()).toBe(0);
      expect(await phone.locator("#paste-input").count()).toBe(0);
      expect(await phone.locator("#paste-send").count()).toBe(0);
      expect(await phone.locator("#paste-close").count()).toBe(0);

      await target.evaluate(handle, "const e = document.getElementById('email'); e.value = ''; e.focus();");
      await phone.locator("#focus").tap();
      await phone.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { readText: async () => "hello@example.com" },
        });
      });
      await phone.locator("#paste-toggle").tap();
      await vi.waitFor(async () => {
        expect(await target.evaluate(handle, "document.getElementById('email').value")).toBe(
          "hello@example.com",
        );
      });
      expect(await phone.locator("#paste-panel").count()).toBe(0);
      expect(
        await phone.evaluate(() => document.activeElement === document.getElementById("keyboard")),
      ).toBe(true);

      // Denied clipboard read surfaces a brief non-blocking status notice with zero invented input bar.
      await phone.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            readText: async () => {
              throw new DOMException("Clipboard permission denied", "NotAllowedError");
            },
          },
        });
      });
      await phone.locator("#paste-toggle").tap();
      await vi.waitFor(async () => {
        const notice = await phone.evaluate(() => ({
          text: document.getElementById("state")?.textContent || "",
          statusNotice: document.body.dataset.statusNotice || "",
          pastePanelCount: document.querySelectorAll("#paste-panel, #paste-input").length,
        }));
        expect(notice.text).toContain("Clipboard unavailable");
        expect(notice.statusNotice).toBe("1");
        expect(notice.pastePanelCount).toBe(0);
      });

      // Same-document history.replaceState must NOT blur #keyboard or invalidate a pending Paste read.
      await target.evaluate(handle, "const e = document.getElementById('email'); e.value = ''; e.focus();");
      await phone.locator("#focus").tap();
      expect(
        await phone.evaluate(() => document.activeElement === document.getElementById("keyboard")),
      ).toBe(true);
      await phone.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            readText: () =>
              new Promise<string>((resolve) => {
                (window as unknown as { __resolveSameDocPaste?: (v: string) => void }).__resolveSameDocPaste =
                  resolve;
              }),
          },
        });
      });
      await phone.locator("#paste-toggle").tap();
      await phone.waitForFunction(
        () =>
          typeof (window as unknown as { __resolveSameDocPaste?: unknown }).__resolveSameDocPaste ===
          "function",
      );
      await target.evaluate(handle, "history.replaceState(null, '', location.href)");
      await new Promise((r) => setTimeout(r, 200));
      expect(
        await phone.evaluate(() => document.activeElement === document.getElementById("keyboard")),
      ).toBe(true);
      await phone.evaluate(() => {
        (window as unknown as { __resolveSameDocPaste?: (v: string) => void }).__resolveSameDocPaste?.(
          "SAME-DOC-OK",
        );
      });
      await vi.waitFor(async () => {
        expect(await target.evaluate(handle, "document.getElementById('email').value")).toBe(
          "SAME-DOC-OK",
        );
      });

      // Same-URL reload creates a replacement document: #keyboard stays focused because the
      // verified URL did not change, while a delayed clipboard read started before reload MUST
      // still be discarded via documentId so stale text never lands in the reloaded field.
      await phone.locator("#focus").tap();
      await phone.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            readText: () =>
              new Promise<string>((resolve) => {
                (window as unknown as { __resolveReloadPaste?: (v: string) => void }).__resolveReloadPaste =
                  resolve;
              }),
          },
        });
      });
      await phone.locator("#paste-toggle").tap();
      await phone.waitForFunction(
        () =>
          typeof (window as unknown as { __resolveReloadPaste?: unknown }).__resolveReloadPaste ===
          "function",
      );
      await target.evaluate(handle, "location.reload()");
      await vi.waitFor(async () => {
        const reloaded = (await target.currentPage()).handle;
        expect(await target.evaluate(reloaded, "performance.getEntriesByType('navigation')[0]?.type")).toBe(
          "reload",
        );
      });
      const reloadedHandle = (await target.currentPage()).handle;
      await target.evaluate(
        reloadedHandle,
        "const e = document.getElementById('email'); e.value = ''; e.focus();",
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(
        await phone.evaluate(() => document.activeElement === document.getElementById("keyboard")),
      ).toBe(true);
      await phone.evaluate(() => {
        (window as unknown as { __resolveReloadPaste?: (v: string) => void }).__resolveReloadPaste?.(
          "STALE-RELOAD-SECRET",
        );
      });
      await new Promise((r) => setTimeout(r, 250));
      expect(await target.evaluate(reloadedHandle, "document.getElementById('email').value")).toBe("");

      // Delayed clipboard read started on `/` must also be discarded if it resolves AFTER navigating
      // to `/challenge` (leaving the new page's active input completely empty), and navigation blurs #keyboard.
      await phone.locator("#focus").tap();
      await phone.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            readText: () =>
              new Promise<string>((resolve) => {
                (window as unknown as { __resolveDelayedPaste?: (v: string) => void }).__resolveDelayedPaste =
                  resolve;
              }),
          },
        });
      });
      await phone.locator("#paste-toggle").tap();
      await phone.waitForFunction(
        () =>
          typeof (window as unknown as { __resolveDelayedPaste?: unknown }).__resolveDelayedPaste ===
          "function",
      );

      await target.navigate(`${fixture.origin}/challenge`, reloadedHandle);
      await vi.waitFor(async () => {
        expect(await phone.locator("#origin-bar").getAttribute("title")).toContain("/challenge");
        expect(
          await phone.evaluate(() => document.activeElement === document.getElementById("keyboard")),
        ).toBe(false);
      });

      await phone.evaluate(() => {
        (window as unknown as { __resolveDelayedPaste?: (v: string) => void }).__resolveDelayedPaste?.(
          "STALE-SECRET-DO-NOT-PASTE",
        );
      });
      await new Promise((r) => setTimeout(r, 250));
      const challengeHandle = (await target.currentPage()).handle;
      expect(await target.evaluate(challengeHandle, "document.getElementById('challenge-input').value")).toBe(
        "",
      );
    }, 35_000);

    it.each(["resize", "navigation"])("liveshare-stale-tap-1: rejects a retained frame's tap during %s", async (transition) => {
      const fixture = await startFixtureServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            button { position: absolute; left: 20%; width: 60%; height: 20%; border: 0; }
            #green { top: 15%; background: lime; }
            #red { top: 65%; background: red; }
            @media (max-height: 500px) { #green { top: 65%; } #red { top: 15%; } }
            body.next #green { top: 65%; }
            body.next #red { top: 15%; }
          </style>
          <body class="${req.url === "/next" ? "next" : ""}">
            <button id="green">Green</button><button id="red">Red</button>
            <script>
              window.clicks = [];
              document.addEventListener("click", event => window.clicks.push(event.target.id));
            </script>
          </body>`);
      });
      cleanups.push(fixture.close);
      const target = await SquirewrightDriver.launch({ executablePath: CHROME_BINARY!, headless: true });
      cleanups.push(() => target.close());
      await target.navigate(fixture.origin, (await target.currentPage()).handle);
      const handle = (await target.currentPage()).handle;
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(target, { gateway });
      cleanups.push(async () => { await provider.stopShare(); });
      const share = await provider.startShare({ handle, mode: "takeover" });
      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      let streamedRevision: number | undefined;
      phone.on("websocket", (ws) => {
        ws.on("framereceived", ({ payload }) => {
          const message = JSON.parse(String(payload)) as { type: string; frameRevision?: number };
          if (message.type === "frame") streamedRevision = message.frameRevision;
        });
      });
      await phone.addInitScript(() => {
        const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
        let holding = false;
        let held: (() => void) | undefined;
        Object.assign(window, {
          holdFrame: () => { holding = true; },
          frameHeld: () => !!held,
          releaseFrame: () => {
            holding = false;
            held?.();
            held = undefined;
          },
        });
        Object.defineProperty(HTMLImageElement.prototype, "src", {
          ...src,
          set(value: string) {
            if (holding && value.startsWith("data:image/jpeg;base64,")) {
              held = () => src.set!.call(this, value);
            } else {
              src.set!.call(this, value);
            }
          },
        });
      });
      await phone.goto(share.url);
      const canvas = phone.locator("#canvas.has-frame");
      const topColor = () => canvas.evaluate((el) => {
        const bitmap = el as HTMLCanvasElement;
        const data = bitmap.getContext("2d")!.getImageData(
          bitmap.width * 0.4, bitmap.height * 0.25, 1, 1,
        ).data;
        return Array.from(data.slice(0, 3), (channel) => channel > 128 ? 255 : 0);
      });
      await vi.waitFor(async () => expect(await topColor()).toEqual([0, 255, 0]));
      const originalRevision = streamedRevision;
      expect(originalRevision).toBeTypeOf("number");
      await phone.evaluate("holdFrame()");
      if (transition === "resize") {
        await phone.setViewportSize({ width: 390, height: 500 });
        await vi.waitFor(async () => expect(await target.evaluate(handle, "innerHeight")).toBe(406));
      } else {
        await target.navigate(`${fixture.origin}/next`, handle);
      }
      await phone.waitForFunction("frameHeld()");
      await vi.waitFor(() => expect(streamedRevision).not.toBe(originalRevision), { timeout: 5000 });
      expect(await topColor()).toEqual([0, 255, 0]);
      const tapAt = async (fraction: number) => {
        const bounds = (await canvas.boundingBox())!;
        await canvas.tap({
          position: { x: bounds.width * 0.4, y: bounds.height * fraction },
        });
      };
      await tapAt(0.25);
      await phone.evaluate("releaseFrame()");
      await vi.waitFor(async () => expect(await topColor()).toEqual([255, 0, 0]), { timeout: 5000 });
      await tapAt(0.75);
      const active = (await target.currentPage()).handle;
      await vi.waitFor(async () => expect(await target.evaluate(active, "window.clicks")).toEqual(["green"]));
    }, 20_000);

    it.each(["page-managed", "native"])("liveshare-stale-drag-1: ends a %s mouse drag during resize and accepts a fresh click", async (kind) => {
      const native = kind === "native";
      const fixture = await startFixtureServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            #surface, #replacement, #fresh {
              position: absolute; left: 20%; width: 60%; height: 20%; border: 0;
            }
            #surface { top: 15%; background: lime; user-select: none; }
            #replacement { display: none; top: 15%; background: red; }
            #fresh { top: 65%; }
            @media (max-height: 500px) {
              #surface { left: 5%; top: 65%; width: 24%; }
              #replacement { display: block; }
            }
          </style>
          <div id="surface" ${native ? 'draggable="true"' : ""}>Drag here</div>
          <button id="replacement">Replacement control</button>
          <button id="fresh">Fresh click</button>
          <script>
            window.dragging = false;
            window.clicks = [];
            window.releases = 0;
            window.drops = 0;
            const surface = document.querySelector("#surface");
            const endDrag = () => {
              if (window.dragging) window.releases++;
              window.dragging = false;
            };
            ${native ? `
              surface.addEventListener("dragstart", () => { window.dragging = true; });
              surface.addEventListener("dragend", endDrag);
              window.addEventListener("dragover", event => event.preventDefault());
              window.addEventListener("drop", () => window.drops++);
            ` : `
              surface.addEventListener("pointerdown", event => {
                surface.setPointerCapture(event.pointerId);
                window.dragging = true;
              });
              window.addEventListener("mouseup", endDrag);
            `}
            window.addEventListener("click", event => {
              window.clicks.push(event.target.id || event.target.tagName);
            });
          </script>`);
      });
      cleanups.push(fixture.close);
      const target = await SquirewrightDriver.launch({ executablePath: CHROME_BINARY!, headless: true });
      cleanups.push(() => target.close());
      await target.navigate(fixture.origin, (await target.currentPage()).handle);
      const handle = (await target.currentPage()).handle;
      const gateway = new ShareGateway({ env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" } });
      cleanups.push(() => gateway.close());
      const provider = createSquirewrightLiveShareProvider(target, { gateway });
      cleanups.push(async () => { await provider.stopShare(); });
      const share = await provider.startShare({ handle, mode: "takeover" });
      const { browser, page: phone } = await launchMobileShareViewer(CHROME_BINARY!);
      cleanups.push(() => browser.close());
      await phone.goto(share.url);
      const canvas = phone.locator("#canvas.has-frame");
      await canvas.waitFor();
      const position = async (fraction: number) => {
        const bounds = (await canvas.boundingBox())!;
        return { x: bounds.x + bounds.width * 0.4, y: bounds.y + bounds.height * fraction };
      };
      const start = await position(0.25);
      await phone.mouse.move(start.x, start.y);
      await phone.mouse.down();
      await phone.mouse.move(start.x + 30, start.y);
      await vi.waitFor(async () => expect(await target.evaluate(handle, "window.dragging")).toBe(true));

      await phone.setViewportSize({ width: 390, height: 500 });
      await vi.waitFor(async () => expect(
        await canvas.evaluate((el) => (el as HTMLCanvasElement).height),
      ).toBe(406 * 3));
      const replacement = await position(0.25);
      await phone.mouse.move(replacement.x, replacement.y);
      await phone.mouse.up();
      await vi.waitFor(async () => expect(
        await target.evaluate(handle, "[window.dragging, window.releases, window.drops, window.clicks]"),
      ).toEqual([false, 1, 0, []]));
      const fresh = await position(0.75);
      await phone.mouse.click(fresh.x, fresh.y);
      await vi.waitFor(async () => expect(
        await target.evaluate(handle, "window.clicks"),
      ).toEqual(["fresh"]));
    }, 20_000);

    it("real Chrome viewer: supports clipboard, reconnect, phone keyboard, history, handback and zero-URL handoff", async () => {
      const fixture = await startFixtureServer((req, res) => {
        if (req.url === "/install/channels") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><h1>Channels Handoff OK</h1></body></html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html>${req.url === "/next" ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">'}<body style="margin:0;padding:110px 24px 24px;background:#fff;font:16px sans-serif">
            <button id="top-action" type="button" onclick="window.__topActionClicks = (window.__topActionClicks || 0) + 1" style="position:fixed;top:0;left:0;width:100vw;height:96px;background:#e5e7eb;border:none;font-size:18px">Top action</button>
            <h1>Target App</h1>
            <input id="otp" type="text" autofocus style="width:260px;height:36px;font-size:18px" />
          </body></html>`,
        );
      });
      cleanups.push(() => fixture.close());

      // Launch target Chrome being shared AND viewer Chrome opening `share.html`.
      const targetChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
      });
      cleanups.push(() => targetChrome.close());
      const initialTargetPage = await targetChrome.currentPage();
      await targetChrome.navigate(`${fixture.origin}/`, initialTargetPage.handle);
      const targetPage = await targetChrome.currentPage();

      const gateway = new ShareGateway({
        env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" },
      });
      cleanups.push(() => gateway.close());

      const provider = createSquirewrightLiveShareProvider(targetChrome, {
        gateway,
        handoffBaseUrl: fixture.origin,
        disconnectGraceMs: 10_000,
      });
      cleanups.push(async () => {
        await provider.stopShare();
      });

      const started = await provider.startShare({
        handle: targetPage.handle,
        mode: "takeover",
      });

      const viewerChrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
      });
      cleanups.push(() => viewerChrome.close());
      const initialViewerPage = await viewerChrome.currentPage();
      await viewerChrome.navigate(started.url, initialViewerPage.handle);
      const viewerPage = await viewerChrome.currentPage();

      // Wait until the viewer renders verified origin and receives a live frame.
      await vi.waitFor(
        async () => {
          const state = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              origin: document.getElementById("origin-bar")?.textContent || "",
              status: document.getElementById("state")?.textContent || "",
              wsState: document.body.dataset.wsState || "",
              sized: document.getElementById("canvas").width === document.getElementById("canvas").clientWidth &&
                document.getElementById("canvas").height === document.getElementById("canvas").clientHeight
            })`,
          )) as { origin: string; status: string; wsState: string; sized: boolean };
          expect(state.origin).toBe(fixture.origin);
          expect(state.status).toContain("controlling");
          expect(state.wsState).toBe("live");
          expect(state.sized).toBe(true);
        },
        { timeout: 10_000 },
      );

      // 1. Verify Cmd/Ctrl+C, Cmd/Ctrl+X, and Cmd/Ctrl+V are NOT defaultPrevented on #canvas,
      //    while a non-clipboard shortcut (Ctrl+A) IS forwarded (defaultPrevented).
      const shortcutResults = (await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          const canvas = document.getElementById("canvas");
          canvas.focus();
          const check = (key) => {
            const ev = new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true, bubbles: true });
            canvas.dispatchEvent(ev);
            return ev.defaultPrevented;
          };
          return { c: check("c"), x: check("x"), v: check("v"), a: check("a") };
        })()`,
      )) as { c: boolean; x: boolean; v: boolean; a: boolean };
      expect(shortcutResults).toEqual({ c: false, x: false, v: false, a: true });

      // 2. Verify #paste-toggle reads clipboard directly and delivers text into the remote target input with zero #paste-panel.
      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { readText: async () => "OTP-948271" },
          });
          document.getElementById("paste-toggle").click();
        })()`,
      );
      await vi.waitFor(
        async () => {
          const val = await targetChrome.evaluate(
            targetPage.handle,
            `document.getElementById("otp").value`,
          );
          expect(val).toBe("OTP-948271");
        },
        { timeout: 5_000 },
      );
      expect(
        await viewerChrome.evaluate(viewerPage.handle, `document.getElementById("paste-panel")`),
      ).toBeNull();

      // 2b. Verify floating #render-notice is pointer-transparent: a real mouse click at
      //     #render-notice's coordinates passes through to #canvas and clicks the remote button.
      const noticePoint = (await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          const notice = document.getElementById("render-notice");
          const noticeText = document.getElementById("render-notice-text");
          noticeText.textContent = "Blank frame notice";
          notice.hidden = false;
          const r = notice.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return { cx, cy, hitId: hit?.id || "" };
        })()`,
      )) as { cx: number; cy: number; hitId: string };
      expect(noticePoint.hitId).toBe("canvas");
      const viewerSid = viewerChrome.getPageCdpSessionId(viewerPage.handle);
      await viewerChrome.client.send(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x: noticePoint.cx, y: noticePoint.cy, button: "left", clickCount: 1 },
        { sessionId: viewerSid },
      );
      await viewerChrome.client.send(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: noticePoint.cx, y: noticePoint.cy, button: "left", clickCount: 1 },
        { sessionId: viewerSid },
      );
      await vi.waitFor(
        async () => {
          const clicks = (await targetChrome.evaluate(
            targetPage.handle,
            `window.__topActionClicks || 0`,
          )) as number;
          expect(clicks).toBeGreaterThanOrEqual(1);
        },
        { timeout: 5_000 },
      );
      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => { document.getElementById("render-notice").hidden = true; })()`,
      );
      await targetChrome.evaluate(targetPage.handle, `document.getElementById("otp").focus()`);

      // 3. Simulate a transient mobile WS drop (non-1000 close) at 390x844 mobile width
      //    and prove #state becomes visibly rendered with the Reconnecting text while
      //    #bar stays single-row (with zero #paste-panel), then auto-reconnects WITHOUT reloading!
      await viewerChrome.client.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
        { sessionId: viewerSid },
      );
      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          window.__viewerMarker = "no-reload";
          window.__mobileReconnectSnapshot = null;
          window.__mismatchedPhonePaints = [];
          const draw = CanvasRenderingContext2D.prototype.drawImage;
          CanvasRenderingContext2D.prototype.drawImage = function (...args) {
            Reflect.apply(draw, this, args);
            const { id, width, height, clientWidth, clientHeight } = this.canvas;
            if (id === "canvas" && (width !== clientWidth * devicePixelRatio ||
                height !== clientHeight * devicePixelRatio)) {
              window.__mismatchedPhonePaints.push([width, height, clientWidth, clientHeight]);
            }
          };
          const observer = new MutationObserver(() => {
            if (document.body.dataset.wsState === "reconnecting") {
              const st = document.getElementById("state");
              const bar = document.getElementById("bar");
              const sr = st.getBoundingClientRect();
              const cs = getComputedStyle(st);
              window.__mobileReconnectSnapshot = {
                text: st.textContent || "",
                role: st.getAttribute("role"),
                ariaLive: st.getAttribute("aria-live"),
                width: sr.width,
                height: sr.height,
                pastePanelExists: document.getElementById("paste-panel") !== null,
                display: cs.display,
                pointerEvents: cs.pointerEvents,
                barHeight: bar.getBoundingClientRect().height
              };
            }
          });
          observer.observe(document.body, { attributes: true, attributeFilter: ["data-ws-state"] });
        })()`,
      );
      const activeRoutes = (
        gateway as unknown as {
          routes: Map<
            string,
            { controllingSocket: { close: (code?: number) => void; readyState: number } | null }
          >;
        }
      ).routes;
      const routeEntry = [...activeRoutes.values()][0]!;
      const firstSocket = routeEntry.controllingSocket;
      expect(firstSocket).not.toBeNull();
      // Force-drop the controlling socket with transient close code 1012 (network/mobile blip).
      firstSocket!.close(1012);
      await viewerChrome.client.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 410, height: 800, deviceScaleFactor: 2, mobile: true },
        { sessionId: viewerSid },
      );

      // Wait until the viewer opens a BRAND-NEW WebSocket automatically without reloading.
      await vi.waitFor(
        () => {
          expect(routeEntry.controllingSocket).not.toBeNull();
          expect(routeEntry.controllingSocket).not.toBe(firstSocket);
          expect(routeEntry.controllingSocket!.readyState).toBe(1);
        },
        { timeout: 8_000 },
      );

      // Viewer must stay on the same document (no reload), expose Reconnecting visibly at
      // 390px during the drop while keeping #bar single-row, and return to controlling state.
      await vi.waitFor(
        async () => {
          const info = (await viewerChrome.evaluate(
            viewerPage.handle,
            `({
              marker: window.__viewerMarker,
              status: document.getElementById("state")?.textContent || "",
              wsState: document.body.dataset.wsState || "",
              reconnect: window.__mobileReconnectSnapshot
            })`,
          )) as {
            marker: string;
            status: string;
            wsState: string;
            reconnect: {
              text: string;
              role: string | null;
              ariaLive: string | null;
              width: number;
              height: number;
              pastePanelExists: boolean;
              display: string;
              pointerEvents: string;
              barHeight: number;
            } | null;
          };
          expect(info.marker).toBe("no-reload");
          expect(info.status).toContain("controlling");
          expect(info.wsState).toBe("live");
          expect(info.reconnect).not.toBeNull();
          expect(info.reconnect!.text).toContain("Reconnecting");
          expect(info.reconnect!.role).toBe("status");
          expect(info.reconnect!.ariaLive).toBe("polite");
          expect(info.reconnect!.width).toBeGreaterThan(40);
          expect(info.reconnect!.height).toBeGreaterThan(16);
          expect(info.reconnect!.pastePanelExists).toBe(false);
          expect(info.reconnect!.display).not.toBe("none");
          expect(info.reconnect!.pointerEvents).toBe("none");
          expect(info.reconnect!.barHeight).toBeLessThanOrEqual(56);
        },
        { timeout: 5_000 },
      );
      // Also verify the ended state surfaces visibly at 390px while #bar stays single-row.
      const mobileEnded = (await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          const prevState = document.body.dataset.wsState;
          const st = document.getElementById("state");
          const prevText = st.textContent;
          document.body.dataset.wsState = "ended";
          st.textContent = "Live view ended";
          const sr = st.getBoundingClientRect();
          const barHeight = document.getElementById("bar").getBoundingClientRect().height;
          const out = {
            text: st.textContent,
            width: sr.width,
            height: sr.height,
            barHeight
          };
          document.body.dataset.wsState = prevState;
          st.textContent = prevText;
          return out;
        })()`,
      )) as {
        text: string;
        width: number;
        height: number;
        barHeight: number;
      };
      expect(mobileEnded.text).toBe("Live view ended");
      expect(mobileEnded.width).toBeGreaterThan(40);
      expect(mobileEnded.height).toBeGreaterThan(16);
      expect(mobileEnded.barHeight).toBeLessThanOrEqual(56);
      await viewerChrome.client.send(
        "Emulation.clearDeviceMetricsOverride",
        {},
        { sessionId: viewerSid },
      );
      expect(provider.getControlState()).toBe("human");

      // Send input after auto-reconnect via direct clipboard paste to prove live input works again!
      await viewerChrome.evaluate(
        viewerPage.handle,
        `(() => {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { readText: async () => "-OK" },
          });
          document.getElementById("paste-toggle").click();
        })()`,
      );
      await vi.waitFor(
        async () => {
          const val = await targetChrome.evaluate(
            targetPage.handle,
            `document.getElementById("otp").value`,
          );
          expect(val).toBe("OTP-948271-OK");
        },
        { timeout: 5_000 },
      );

      const view = (expression: string) => viewerChrome.evaluate(viewerPage.handle, expression);
      const target = async (expression: string) =>
        targetChrome.evaluate((await targetChrome.currentPage()).handle, expression);
      const resizePhone = (height: number) =>
        viewerChrome.client.send(
          "Emulation.setDeviceMetricsOverride",
          { width: 390, height, deviceScaleFactor: 2, mobile: true },
          { sessionId: viewerSid },
        );
      await resizePhone(844);
      await vi.waitFor(
        async () => {
          expect(await target("[innerWidth,innerHeight,devicePixelRatio]")).toEqual([390, 750, 2]);
          expect(await view("document.querySelector('#dock').offsetHeight")).toBe(46);
        },
        { timeout: 5000 },
      );
      await target(`(() => {
          const input = document.querySelector("#otp");
          input.style.cssText = "display:block;margin:320px 0 500px;height:40px";
          input.focus({preventScroll:true});
        })()`);
      await view("document.querySelector('#focus').click()");
      await resizePhone(420);
      await vi.waitFor(
        async () => {
          expect(await view("document.querySelector('#dock').offsetHeight")).toBe(36);
          expect(
            await target(`(() => {
            const field = document.activeElement.getBoundingClientRect();
            return innerHeight === 336 && document.activeElement.id === 'otp' && field.top >= 96 &&
              field.bottom <= innerHeight && Math.abs(field.top + field.height / 2 - innerHeight / 2) < 2;
          })()`),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      await view("document.querySelector('#hide-keyboard').click()");
      await resizePhone(844);

      // The top document sees the iframe as active. Only the child can center its field.
      await vi.waitFor(async () => expect(await target("innerHeight")).toBe(750), { timeout: 5000 });
      expect(await view("window.__mismatchedPhonePaints")).toEqual([]);
      await target(`(() => {
          document.querySelector("#otp").remove();
          const frame = document.createElement("iframe");
          frame.style.cssText = "width:100%;height:230px;margin:220px 0 500px;border:none";
          document.body.append(frame);
          frame.contentDocument.body.innerHTML = '<label style="display:block;margin:480px 0">Recovery email<input style="display:block;height:40px;font-size:18px"></label>';
          frame.contentDocument.querySelector("input").focus({preventScroll:true});
        })()`);
      await view("document.querySelector('#focus').click()");
      await resizePhone(420);
      await vi.waitFor(
        async () => {
          const focus = await target(`(() => {
            const frame = document.activeElement;
            const field = frame.contentDocument?.activeElement.getBoundingClientRect();
            const y = field && frame.getBoundingClientRect().top + field.top;
            return { height: innerHeight, visible: !!field && field.top >= 0 &&
              field.bottom <= frame.clientHeight && y >= 96 && y + field.height <= innerHeight };
          })()`);
          expect(focus, JSON.stringify(await view(`({
            keyboardOpen, human, measuredViewport, viewportId, focused: document.activeElement.id
          })`))).toEqual({ height: 336, visible: true });
        },
        { timeout: 3000 },
      );
      expect(
        await view(`(() => {
          const back = document.querySelector("[data-nav=back]").getBoundingClientRect();
          const paste = document.querySelector("#paste-toggle").getBoundingClientRect();
          const hide = document.querySelector("#hide-keyboard").getBoundingClientRect();
          return paste.left >= back.right && paste.left - back.right <= 8 && hide.right >= innerWidth - 12;
        })()`),
      ).toBe(true);
      await view("document.querySelector('#hide-keyboard').click()");
      await resizePhone(844);
      await vi.waitFor(async () => expect(await target("innerHeight")).toBe(750), { timeout: 5000 });

      // Exercise both history boundaries and an actual document reload.
      const targetSid = targetChrome.getPageCdpSessionId(targetPage.handle);
      await targetChrome.client.send("Page.resetNavigationHistory", {}, { sessionId: targetSid });
      await targetChrome.navigate(fixture.origin + "/next", targetPage.handle);
      const checkHistory = async (path: string, back: boolean, forward: boolean) => {
        await vi.waitFor(
          async () => {
            expect(await target("location.pathname")).toBe(path);
            expect(
              await view("Array.from(document.querySelectorAll('[data-nav]'), b => !b.disabled)"),
            ).toEqual([back, forward, true]);
          },
          { timeout: 5000 },
        );
      };
      await checkHistory("/next", true, false);
      // No viewport meta tag. Chrome's default mobile layout would shrink this field.
      await vi.waitFor(
        async () => {
          expect(await target("[innerWidth,visualViewport.scale]")).toEqual([390, 1]);
        },
        { timeout: 3000 },
      );
      await target(`(() => {
          const input = document.querySelector("#otp");
          input.blur();
          input.style.cssText = "position:fixed;top:480px;left:180px;width:160px;height:44px;background:lime";
        })()`);
      // Wait for the green field to reach the actual screencast before tapping it.
      await vi.waitFor(
        async () => {
          expect(
            await view(`(() => {
            const canvas = document.querySelector("#canvas");
            const pixel = canvas.getContext("2d").getImageData(
              Math.round(canvas.width * 260 / 390), Math.round(canvas.height * 502 / 750), 1, 1
            ).data;
            return pixel[1] > 200 && pixel[0] < 50 && pixel[2] < 50;
          })()`),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      const tap = (await view(`(() => {
          const r = document.querySelector("#canvas").getBoundingClientRect();
          return { x: r.left + 260, y: r.top + 502 };
        })()`)) as { x: number; y: number };
      await viewerChrome.client.send(
        "Input.dispatchTouchEvent",
        { type: "touchStart", touchPoints: [tap] },
        { sessionId: viewerSid },
      );
      await viewerChrome.client.send(
        "Input.dispatchTouchEvent",
        { type: "touchEnd", touchPoints: [] },
        { sessionId: viewerSid },
      );
      await vi.waitFor(async () => expect(await target("document.activeElement.id")).toBe("otp"));

      await view("document.querySelector('[data-nav=back]').click()");
      await checkHistory("/", false, true);
      await view("document.querySelector('[data-nav=forward]').click()");
      await checkHistory("/next", true, false);
      await view("document.querySelector('[data-nav=reload]').click()");
      await vi.waitFor(
        async () => {
          expect(await target("performance.getEntriesByType('navigation')[0].type")).toBe("reload");
        },
        { timeout: 5000 },
      );
      await view("document.querySelector('#handback').click()");
      await vi.waitFor(async () => {
        expect(provider.getControlState()).toBe("agent");
        expect(await target("innerWidth")).not.toBe(390);
        expect(await view("document.querySelectorAll('[data-nav]:enabled').length")).toBe(0);
      });

      // 4. Zero-URL `{type:"handoff"}` navigates the viewer to `/install/channels` on handoffBaseUrl.
      expect(provider.sendHandoff()).toBe(true);
      await vi.waitFor(
        async () => {
          const liveViewerPage = await viewerChrome.currentPage();
          const text = await viewerChrome.evaluate(
            liveViewerPage.handle,
            `document.body.textContent || ""`,
          );
          expect(text).toContain("Channels Handoff OK");
        },
        { timeout: 8_000 },
      );
    }, 60_000);

    it("real Chrome cookie journal: restores session cookies across restart, respects logout clearing, and defers idle teardown during flush hold", async () => {
      const profileDir = mkdtempSync(join(tmpdir(), "squire-real-cookie-profile-"));
      cleanups.push(() => rmSync(profileDir, { recursive: true, force: true }));

      const fixture = await startFixtureServer((req, res) => {
        if (req.url === "/login") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": [
              "ts_session_only=alive_sso_123; Path=/; HttpOnly",
              "ts_persistent=persist_456; Path=/; Max-Age=86400",
            ],
          });
          res.end("<html><body>Logged in</body></html>");
          return;
        }
        if (req.url === "/logout") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": [
              "ts_session_only=; Path=/; Max-Age=0",
              "ts_persistent=; Path=/; Max-Age=0",
            ],
          });
          res.end("<html><body>Logged out</body></html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cookie: req.headers.cookie ?? "" }));
      });
      cleanups.push(() => fixture.close());

      // Launch 1: set session-only + persistent cookies, then snapshot on handback and close.
      const chrome1 = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        profileDir,
      });
      const p1 = await chrome1.currentPage();
      await chrome1.navigate(`${fixture.origin}/login`, p1.handle);
      const exported1 = await chrome1.exportCookies();
      saveCookieJournal(profileDir, exported1);
      await chrome1.close();

      // Journal saved ONLY session-only cookie (never persistent).
      const journal1 = loadCookieJournal(profileDir);
      expect(journal1).not.toBeNull();
      expect(journal1!.cookies.map((c) => c.name)).toContain("ts_session_only");
      expect(journal1!.cookies.map((c) => c.name)).not.toContain("ts_persistent");

      // Launch 2: restore session cookies from journal; verify session cookie survived restart!
      const chrome2 = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        profileDir,
      });
      await chrome2.restoreCookies(journal1!.cookies);
      const p2Init = await chrome2.currentPage();
      await chrome2.navigate(`${fixture.origin}/whoami`, p2Init.handle);
      const p2 = await chrome2.currentPage();
      const whoami2 = JSON.parse(
        String(await chrome2.evaluate(p2.handle, `document.body.textContent`)),
      ) as { cookie: string };
      expect(whoami2.cookie).toContain("ts_session_only=alive_sso_123");

      // Now user logs out (clears both cookies) -> snapshot overwrites journal with empty session list!
      await chrome2.navigate(`${fixture.origin}/logout`, p2.handle);
      const exported2 = await chrome2.exportCookies();
      saveCookieJournal(profileDir, exported2);
      await chrome2.close();

      const journal2 = loadCookieJournal(profileDir);
      expect(journal2).not.toBeNull();
      expect(journal2!.cookies).toEqual([]);

      // Launch 3: restore empty journal -> cleared cookies MUST NOT be resurrected!
      const chrome3 = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        profileDir,
      });
      cleanups.push(() => chrome3.close());
      if (journal2!.cookies.length > 0) {
        await chrome3.restoreCookies(journal2!.cookies);
      }
      const p3Init = await chrome3.currentPage();
      await chrome3.navigate(`${fixture.origin}/whoami`, p3Init.handle);
      const p3 = await chrome3.currentPage();
      const whoami3 = JSON.parse(
        String(await chrome3.evaluate(p3.handle, `document.body.textContent`)),
      ) as { cookie: string };
      expect(whoami3.cookie).not.toContain("ts_session_only");
      expect(whoami3.cookie).not.toContain("ts_persistent");
      await chrome3.close();

      // Flush hold defers MultiProfileBrokerCustody idle teardown right after handback.
      const holdProfile = mkdtempSync(join(tmpdir(), "squire-flush-hold-custody-"));
      cleanups.push(() => rmSync(holdProfile, { recursive: true, force: true }));
      const flushHold = new CookieFlushHoldTracker({ holdMs: 250 });
      const custody = new MultiProfileBrokerCustody({ defaultProfileDir: holdProfile });
      let closedAt = 0;
      const cellHandle = await custody.acquireExternalCell({
        profileDir: holdProfile,
        deferIdleTeardownMs: (dir) => flushHold.remainingHoldMs(dir),
        launch: async () => ({
          driver: { ok: true },
          proxyKey: null,
          isClosed: () => closedAt > 0,
          isProcessExited: () => closedAt > 0,
          close: async () => {
            closedAt = Date.now();
          },
        }),
      });
      const handbackAt = Date.now();
      flushHold.markHandback(holdProfile);
      await cellHandle.release();
      // Immediately after release, Chrome must STILL be alive (deferred by flush hold)!
      expect(closedAt).toBe(0);
      expect(custody.hasActiveExternalProfile(holdProfile)).toBe(true);
      // After the hold expires, idle teardown completes cleanly.
      await vi.waitFor(() => expect(closedAt).toBeGreaterThanOrEqual(handbackAt + 200), {
        timeout: 2_000,
      });
      await custody.close();
    }, 60_000);

    it("real Chrome dedicated windows: streams two simultaneous live shares on one shared Chrome without starving each other", async () => {
      const fixture = await startFixtureServer((req, res) => {
        const label = req.url === "/two" ? "WINDOW_TWO" : "WINDOW_ONE";
        const bg = req.url === "/two" ? "#0f766e" : "#1d4ed8";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><body style="margin:0;padding:40px;background:${bg};color:#fff;font:32px sans-serif">
            <h1 id="lbl">${label}</h1>
            <div id="tick">0</div>
            <script>
              let n = 0;
              setInterval(() => { document.getElementById("tick").textContent = String(++n); }, 80);
            </script>
          </body></html>`,
        );
      });
      cleanups.push(() => fixture.close());

      const chrome = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
      });
      cleanups.push(() => chrome.close());

      const page1Init = await chrome.currentPage();
      await chrome.navigate(`${fixture.origin}/one`, page1Init.handle);
      const page1 = await chrome.currentPage();
      // Concurrent session opens in its own dedicated top-level Chrome window (`newWindow: true`).
      const page2 = await chrome.newPage({ url: `${fixture.origin}/two`, newWindow: true });

      const gateway = new ShareGateway({
        env: { TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1" },
      });
      cleanups.push(() => gateway.close());

      const share1 = createSquirewrightLiveShareProvider(chrome, { gateway });
      const share2 = createSquirewrightLiveShareProvider(chrome, { gateway });
      cleanups.push(async () => {
        await share1.stopShare();
        await share2.stopShare();
      });

      const started1 = await share1.startShare({ handle: page1.handle, mode: "takeover" });
      const started2 = await share2.startShare({ handle: page2.handle, mode: "takeover" });
      expect(started1.url).not.toBe(started2.url);
      expect(gateway.activeShareCount()).toBe(2);

      // Connect two independent viewers simultaneously and verify BOTH receive live JPEG frames!
      const openAndCollectFrames = async (url: string) => {
        const res = await fetch(url);
        expect(res.status).toBe(200);
        const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
        const wsUrl = new URL("stream", url);
        wsUrl.protocol = "ws:";
        const { WebSocket: WsClient } = await import("ws");
        const ws = new WsClient(wsUrl.toString(), {
          headers: { cookie, origin: new URL(url).origin },
        });
        cleanups.push(() => ws.close());
        const frames: string[] = [];
        const navs: string[] = [];
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string; data?: string; url?: string };
          if (msg.type === "frame" && typeof msg.data === "string" && msg.data.length > 0) {
            frames.push(msg.data);
          }
          if (msg.type === "navigation" && typeof msg.url === "string") {
            navs.push(msg.url);
          }
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        return { frames, navs };
      };

      const [v1, v2] = await Promise.all([
        openAndCollectFrames(started1.url),
        openAndCollectFrames(started2.url),
      ]);

      await vi.waitFor(
        () => {
          expect(v1.frames.length).toBeGreaterThanOrEqual(2);
          expect(v2.frames.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10_000 },
      );
      expect(v1.navs.some((u) => u.endsWith("/one"))).toBe(true);
      expect(v2.navs.some((u) => u.endsWith("/two"))).toBe(true);
      // Distinct frames prove each window streamed its own pixels.
      expect(v1.frames[0]).not.toBe(v2.frames[0]);
    }, 60_000);
  },
);
