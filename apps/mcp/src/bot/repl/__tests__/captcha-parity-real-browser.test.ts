// Real-Chrome synthetic CAPTCHA parity fixtures for Squirewright (stock Chrome,
// `--remote-debugging-pipe`, zero `Runtime.enable`):
// (a) Turnstile-style checkbox inside a CLOSED shadow root in a cross-site OOPIF
//     whose token lands in the PARENT document while the iframe stays mounted.
// (b) Canvas jigsaw slider solved by the pure-TS PNG matcher + humanized drag;
//     a plain `<input type="range">` is never touched.
// (c) Press-and-hold gate solved by the humanized hold (button released).
// (d) 3x3 image-grid challenge solved by a mock vision solver reading the cropped
//     PNG, escalated after 2 wrong waves, and answered by an "agent" through the
//     normal click primitives using the surfaced frame targets.

import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeightenedAuthNotificationInput } from "../../../api-client.js";
import { BrokerAuthority } from "../../broker/authority.js";
import {
  attemptTier1LocalCaptcha,
  createSquirewrightLiveShareProvider,
  decodePng,
  resolveSquirewrightChromeBinary,
  SquirewrightDriver,
  SquirewrightSessionView,
  type CaptchaVisionChallenge,
} from "../../driver/index.js";
import type { CaptchaFrameClassification } from "../../driver/squirewright/captcha-tier1.js";
import type { PageHandle } from "../../driver/types.js";
import { ReplBrokerBridge } from "../broker-bridge.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();
const WIDGET_HOST = "widget.captchafixture.test";

interface LocalServer {
  server: Server;
  port: number;
  origin: string;
  close(): Promise<void>;
}

async function startServer(handler: RequestListener): Promise<LocalServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function html(res: Parameters<RequestListener>[1], body: string): void {
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${body}`);
}

const TURNSTILE_WIDGET = `<html><body style="margin:0">
  <div id="host"></div>
  <script>
    const root = document.getElementById("host").attachShadow({ mode: "closed" });
    root.innerHTML = '<label style="display:flex;align-items:center;gap:8px;padding:12px;font:14px sans-serif">' +
      '<input id="cb" type="checkbox" style="width:22px;height:22px;margin:0"><span>Verify you are human</span></label>';
    root.getElementById("cb").addEventListener("click", (ev) => {
      parent.postMessage({ turnstileToken: "0.synthetic-parent-token", trusted: ev.isTrusted }, "*");
    });
  </script>
</body></html>`;

/** Turnstile-style widget whose checkbox never passes (the provider refuses the click). */
const REFUSING_TURNSTILE_WIDGET = `<html><body style="margin:0">
  <div id="host"></div>
  <script>
    const root = document.getElementById("host").attachShadow({ mode: "closed" });
    root.innerHTML = '<label style="display:flex;align-items:center;gap:8px;padding:12px;font:14px sans-serif">' +
      '<input id="cb" type="checkbox" style="width:22px;height:22px;margin:0"><span id="msg">Verify you are human</span></label>';
    root.getElementById("cb").addEventListener("click", (ev) => {
      ev.preventDefault();
      window.__clicks = (window.__clicks || 0) + 1;
      root.getElementById("msg").textContent = "Verification failed";
    });
  </script>
</body></html>`;

/** Seeded jigsaw page: canvas background with a darkened cutout and a draggable piece. */
function jigsawPage(gapX: number): string {
  return `<html><body style="margin:0;padding:20px;font:14px sans-serif">
  <div class="slider-captcha" style="position:relative;width:300px">
    <div style="position:relative;width:300px;height:150px">
      <canvas id="bg" width="300" height="150" style="display:block"></canvas>
      <canvas id="piece" class="jigsaw-piece" width="44" height="44" style="position:absolute;left:6px;top:53px"></canvas>
    </div>
    <div class="slider-track" style="position:relative;width:300px;height:40px;margin-top:8px;background:#e8e8e8">
      <div class="slider-btn" style="position:absolute;left:0;top:0;width:44px;height:40px;background:#3a7"></div>
    </div>
    <p id="msg">Slide to complete the puzzle</p>
  </div>
  <script>
    const GAP_X = ${gapX}, PIECE_X0 = 6, Y = 53, S = 44;
    let seed = 1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const bg = document.getElementById("bg").getContext("2d");
    const img = bg.createImageData(300, 150);
    for (let y = 0; y < 150; y++) for (let x = 0; x < 300; x++) {
      const base = 120 + 60 * Math.sin(x / 9) * Math.cos(y / 13);
      const q = (y * 300 + x) * 4;
      img.data[q] = base + (rnd() - 0.5) * 70;
      img.data[q + 1] = base * 0.8 + (rnd() - 0.5) * 70;
      img.data[q + 2] = 200 - base * 0.5 + (rnd() - 0.5) * 70;
      img.data[q + 3] = 255;
    }
    bg.putImageData(img, 0, 0);
    const pieceCtx = document.getElementById("piece").getContext("2d");
    pieceCtx.putImageData(bg.getImageData(GAP_X, Y, S, S), 0, 0);
    pieceCtx.strokeStyle = "rgba(255,255,255,0.9)"; pieceCtx.strokeRect(0.5, 0.5, S - 1, S - 1);
    bg.fillStyle = "rgba(0,0,0,0.55)"; bg.fillRect(GAP_X, Y, S, S);

    const btn = document.querySelector(".slider-btn"), piece = document.getElementById("piece");
    let startX = null, dx = 0;
    btn.addEventListener("mousedown", (e) => { startX = e.clientX; window.__dragMoves = 0; });
    document.addEventListener("mousemove", (e) => {
      if (startX === null) return;
      window.__dragMoves++;
      dx = Math.max(0, Math.min(256, e.clientX - startX));
      btn.style.left = dx + "px"; piece.style.left = (PIECE_X0 + dx) + "px";
    });
    document.addEventListener("mouseup", () => {
      if (startX === null) return;
      startX = null;
      window.__released = true;
      window.__finalPieceX = PIECE_X0 + dx;
      if (Math.abs(PIECE_X0 + dx - GAP_X) <= 5) {
        document.querySelector(".slider-captcha").classList.add("success");
        document.getElementById("msg").textContent = "Verified";
      } else {
        btn.style.left = "0px"; piece.style.left = PIECE_X0 + "px"; dx = 0;
      }
    });
  </script>
  <div class="price-filter" style="margin-top:20px"><input id="price" type="range" min="0" max="100" value="10" style="width:300px"></div>
</body></html>`;
}

const HOLD_PAGE = `<html><body style="margin:0;padding:40px;font:16px sans-serif">
  <div id="gate">
    <p>Before we continue...</p>
    <p>Press &amp; Hold to confirm you are a human (and not a bot).</p>
    <button id="hold" style="width:260px;height:60px">Press &amp; Hold</button>
  </div>
  <script>
    const b = document.getElementById("hold");
    let timer = null;
    window.__holdReleased = false;
    b.addEventListener("mousedown", () => {
      timer = setTimeout(() => { document.getElementById("gate").style.display = "none"; window.__holdDone = true; }, 1500);
    });
    document.addEventListener("mouseup", () => { window.__holdReleased = true; if (timer) clearTimeout(timer); });
  </script>
</body></html>`;

/** 3x3 grid: red-circle tiles change per wave; correct verify hides the challenge iframe. */
const GRID_CHALLENGE = `<html><body style="margin:0;font:14px sans-serif;background:#fff">
  <div class="prompt-text" style="padding:8px 10px;background:#4a90d9;color:#fff">Select all squares with a red circle</div>
  <div id="grid" style="display:grid;grid-template-columns:repeat(3,96px);gap:4px;padding:6px"></div>
  <button id="verify" style="margin:6px 10px;width:90px;height:30px">Verify</button>
  <script>
    const WAVES = [[1, 4, 6], [0, 2, 8], [3, 5, 7]];
    let wave = 0;
    const selected = new Set();
    const grid = document.getElementById("grid");
    function render() {
      grid.innerHTML = "";
      selected.clear();
      for (let i = 0; i < 9; i++) {
        const t = document.createElement("div");
        t.className = "tile";
        t.style.cssText = "width:96px;height:96px;background:#dde3ea;display:flex;align-items:center;justify-content:center;outline-offset:-4px";
        const img = document.createElement("img");
        img.alt = ""; img.width = 60; img.height = 60;
        img.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><circle cx="30" cy="30" r="26" fill="' +
          (WAVES[wave].includes(i) ? "#ff0000" : "#2255ff") + '"/><text x="0" y="8" font-size="1">w' + wave + 't' + i + '</text></svg>');
        t.appendChild(img);
        t.addEventListener("click", () => {
          if (selected.has(i)) { selected.delete(i); t.style.outline = ""; } else { selected.add(i); t.style.outline = "3px solid #0a0"; }
        });
        grid.appendChild(t);
      }
    }
    render();
    document.getElementById("verify").addEventListener("click", () => {
      const want = WAVES[wave];
      const ok = want.length === selected.size && want.every((i) => selected.has(i));
      if (ok) { parent.postMessage({ gridSolved: true }, "*"); return; }
      wave = Math.min(wave + 1, WAVES.length - 1);
      render();
    });
  </script>
</body></html>`;

function gridParent(widgetOrigin: string): string {
  return `<html><body style="margin:0;padding:30px">
    <form><input name="email" value="a@b.example"></form>
    <iframe id="challenge" src="${widgetOrigin}/grid-challenge" style="width:330px;height:420px;border:0"></iframe>
    <script>
      window.addEventListener("message", (e) => {
        if (e.data && e.data.gridSolved) { document.getElementById("challenge").style.display = "none"; window.__gridSolved = true; }
      });
    </script>
  </body></html>`;
}

const syntheticClassify = (url: string): CaptchaFrameClassification => {
  if (url.includes("/ts-widget")) return { isCaptcha: true, checkboxKind: "turnstile" };
  if (url.includes("/grid-challenge")) {
    return { isCaptcha: true, checkboxKind: null, visionProvider: "unknown" };
  }
  return { isCaptcha: false, checkboxKind: null };
};

/** Mock "vision model": find red-circle tiles by sampling the cropped PNG. */
async function redTileSolver(challenge: CaptchaVisionChallenge): Promise<{ tiles: number[] }> {
  const img = decodePng(Buffer.from(challenge.image.base64, "base64"));
  const scale = img.width / challenge.image.width;
  const tiles: number[] = [];
  for (const t of challenge.tiles) {
    const cx = Math.round((t.bounds.x + t.bounds.width / 2) * scale);
    const cy = Math.round((t.bounds.y + t.bounds.height / 2) * scale);
    const q = (cy * img.width + cx) * 4;
    if (img.data[q]! > 200 && img.data[q + 1]! < 80 && img.data[q + 2]! < 80) tiles.push(t.index);
  }
  return { tiles };
}

describe.runIf(CHROME_BINARY !== null)("Squirewright CAPTCHA parity (real Chrome)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
  });

  async function launch(
    extra: Parameters<typeof SquirewrightDriver.launch>[0] = {},
  ): Promise<{ sw: SquirewrightDriver; methods: string[] }> {
    const sw = await SquirewrightDriver.launch({
      ...extra,
      executablePath: CHROME_BINARY!,
      headless: true,
      humanize: true,
      seed: 20261211,
      actionTimeoutMs: 6_000,
      navigationTimeoutMs: 10_000,
      windowSize: { width: 1024, height: 768 },
      extraArgs: ["--site-per-process", `--host-resolver-rules=MAP ${WIDGET_HOST} 127.0.0.1`],
    });
    cleanups.push(() => sw.close());
    const methods: string[] = [];
    const client = sw.client as unknown as { send: (...args: unknown[]) => Promise<unknown> };
    const original = client.send.bind(client);
    client.send = (...args: unknown[]) => {
      methods.push(String(args[0]));
      return original(...args);
    };
    return { sw, methods };
  }

  async function open(sw: SquirewrightDriver, url: string): Promise<PageHandle> {
    const p0 = await sw.currentPage();
    await sw.navigate(url, p0.handle);
    return (await sw.currentPage()).handle;
  }

  function expectNoForbiddenCdp(methods: string[]): void {
    expect(methods.length).toBeGreaterThan(0);
    expect(methods).not.toContain("Runtime.enable");
    expect(methods).not.toContain("Console.enable");
  }

  it("(a) clicks a closed-shadow Turnstile checkbox in an OOPIF and detects the parent-document token", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/ts-widget") return html(res, TURNSTILE_WIDGET);
      html(
        res,
        `<html><body style="margin:0;padding:24px">
          <form><input type="hidden" name="cf-turnstile-response" value=""></form>
          <iframe src="http://${WIDGET_HOST}:${String((req.socket.localPort ?? 0))}/ts-widget" style="width:300px;height:65px;border:0"></iframe>
          <script>
            window.addEventListener("message", (e) => {
              if (e.data && e.data.turnstileToken) {
                document.querySelector('[name="cf-turnstile-response"]').value = e.data.turnstileToken;
                window.__trustedClick = e.data.trusted;
              }
            });
          </script>
        </body></html>`,
      );
    });
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();
    const handle = await open(sw, `${srv.origin}/`);
    // Wait for the OOPIF widget to attach.
    for (let i = 0; i < 40 && !(await sw.listFrames(handle)).some((f) => f.frameUrl.includes("/ts-widget")); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const widget = (await sw.listFrames(handle)).find((f) => f.frameUrl.includes("/ts-widget"));
    expect(widget?.isCrossOrigin).toBe(true);
    const point = await sw.locateFrameCheckbox(handle, widget!.frameId);
    expect(point).not.toBeNull();

    const res = await attemptTier1LocalCaptcha(sw, handle, {
      classifyFrameUrl: syntheticClassify,
      verifyTimeoutMs: 3_000,
    });
    expect(res).toMatchObject({ status: "solved", kind: "turnstile", attempts: 1 });
    // The widget iframe is still mounted; the token landed in the parent form.
    expect((await sw.listFrames(handle)).some((f) => f.frameUrl.includes("/ts-widget"))).toBe(true);
    expect(await sw.evaluate(handle, 'document.querySelector("[name=cf-turnstile-response]").value')).toBe(
      "0.synthetic-parent-token",
    );
    expect(await sw.evaluate(handle, "window.__trustedClick")).toBe(true);
    expectNoForbiddenCdp(methods);
  }, 60_000);

  it("(b) solves a canvas jigsaw slider end-to-end and ignores a plain range input", async () => {
    const srv = await startServer((_req, res) => html(res, jigsawPage(203)));
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();
    const handle = await open(sw, `${srv.origin}/`);

    const res = await attemptTier1LocalCaptcha(sw, handle, { verifyTimeoutMs: 2_000 });
    expect(res).toMatchObject({ status: "solved", kind: "slider" });
    expect(await sw.evaluate(handle, "window.__released")).toBe(true);
    expect(Number(await sw.evaluate(handle, "window.__dragMoves"))).toBeGreaterThan(5);
    expect(Math.abs(Number(await sw.evaluate(handle, "window.__finalPieceX")) - 203)).toBeLessThanOrEqual(5);
    // The unrelated price slider was never dragged.
    expect(await sw.evaluate(handle, 'document.getElementById("price").value')).toBe("10");

    // A page with only a plain range input is not a CAPTCHA.
    const plain = await startServer((_req, r) =>
      html(r, `<html><body><div class="price-filter"><input type="range" value="40" style="width:300px"></div></body></html>`),
    );
    cleanups.push(() => plain.close());
    const plainHandle = await open(sw, `${plain.origin}/`);
    expect(await attemptTier1LocalCaptcha(sw, plainHandle, {})).toEqual({ status: "none" });
    expectNoForbiddenCdp(methods);
  }, 60_000);

  it("(b2) never screenshots a jigsaw while screenshots are blocked", async () => {
    const srv = await startServer((_req, res) => html(res, jigsawPage(150)));
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();
    const handle = await open(sw, `${srv.origin}/`);
    const before = methods.filter((m) => m === "Page.captureScreenshot").length;
    const res = await attemptTier1LocalCaptcha(sw, handle, { screenshotsBlocked: true });
    expect(res).toMatchObject({ status: "needs_owner_action", detail: "restricted_mode_active" });
    expect(methods.filter((m) => m === "Page.captureScreenshot").length).toBe(before);
  }, 60_000);

  it("(c0) ignores an ordinary press-and-hold control on a normal page", async () => {
    const srv = await startServer((_req, res) =>
      html(res, `<html><body><p>Voice notes</p><button>Press and hold to record</button></body></html>`),
    );
    cleanups.push(() => srv.close());
    const { sw } = await launch();
    const handle = await open(sw, `${srv.origin}/`);
    expect(await attemptTier1LocalCaptcha(sw, handle, {})).toEqual({ status: "none" });
  }, 60_000);

  it("(c) holds a press-and-hold gate until it clears and always releases the button", async () => {
    const srv = await startServer((_req, res) => html(res, HOLD_PAGE));
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();
    const handle = await open(sw, `${srv.origin}/`);
    const started = Date.now();
    const res = await attemptTier1LocalCaptcha(sw, handle, { verifyTimeoutMs: 1_500 });
    expect(res).toMatchObject({ status: "solved", kind: "press_hold", attempts: 1 });
    expect(Date.now() - started).toBeLessThan(6_000 + 3_000);
    expect(await sw.evaluate(handle, "window.__holdDone")).toBe(true);
    expect(await sw.evaluate(handle, "window.__holdReleased")).toBe(true);
    expectNoForbiddenCdp(methods);
  }, 60_000);

  it("(d) solves a 3x3 image grid via the vision callback and escalates after 2 wrong waves", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/grid-challenge") return html(res, GRID_CHALLENGE);
      html(res, gridParent(`http://${WIDGET_HOST}:${String(req.socket.localPort ?? 0)}`));
    });
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();

    const handle = await open(sw, `${srv.origin}/`);
    for (let i = 0; i < 40 && !(await sw.listFrames(handle)).some((f) => f.frameUrl.includes("/grid-challenge")); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const seen: CaptchaVisionChallenge[] = [];
    const solved = await attemptTier1LocalCaptcha(sw, handle, {
      classifyFrameUrl: syntheticClassify,
      verifyTimeoutMs: 2_000,
      captchaVisionSolver: async (c) => {
        seen.push(c);
        return await redTileSolver(c);
      },
    });
    expect(solved).toMatchObject({ status: "solved", kind: "image_grid", attempts: 1 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.prompt).toBe("Select all squares with a red circle");
    expect(seen[0]!.tiles).toHaveLength(9);
    expect(seen[0]!.grid).toEqual({ rows: 3, cols: 3 });
    expect(await sw.evaluate(handle, "window.__gridSolved")).toBe(true);

    // Wrong answers: wave 1 and wave 2 fail, wave 3 is never attempted.
    const handle2 = await open(sw, `${srv.origin}/?again=1`);
    for (let i = 0; i < 40 && !(await sw.listFrames(handle2)).some((f) => f.frameUrl.includes("/grid-challenge")); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    let calls = 0;
    const escalated = await attemptTier1LocalCaptcha(sw, handle2, {
      classifyFrameUrl: syntheticClassify,
      verifyTimeoutMs: 1_500,
      captchaVisionSolver: async () => {
        calls += 1;
        return { tiles: [] };
      },
    });
    expect(escalated).toMatchObject({
      status: "needs_owner_action",
      reason: "captcha_challenge_wall",
      detail: "vision_wave_limit",
      attempts: 2,
    });
    expect(calls).toBe(2);
    expectNoForbiddenCdp(methods);
  }, 90_000);

  it("(d2) surfaces the grid to an agent whose normal clicks on the returned targets solve it", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/grid-challenge") return html(res, GRID_CHALLENGE);
      html(res, gridParent(`http://${WIDGET_HOST}:${String(req.socket.localPort ?? 0)}`));
    });
    cleanups.push(() => srv.close());
    const { sw, methods } = await launch();
    const handle = await open(sw, `${srv.origin}/`);
    for (let i = 0; i < 40 && !(await sw.listFrames(handle)).some((f) => f.frameUrl.includes("/grid-challenge")); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const surfaced = await attemptTier1LocalCaptcha(sw, handle, { classifyFrameUrl: syntheticClassify });
    expect(surfaced.status).toBe("vision_challenge");
    if (surfaced.status !== "vision_challenge") return;
    const challenge = surfaced.challenge;
    expect(challenge.attempt).toBe(1);
    expect(challenge.maxAttempts).toBe(2);

    const { tiles } = await redTileSolver(challenge);
    expect(tiles).toEqual([1, 4, 6]);
    for (const i of tiles) {
      await sw.click({ ...challenge.tiles[i]!.target, method: "click" }, handle);
    }
    await sw.click({ ...challenge.verify!.target, method: "click" }, handle);
    const after = await attemptTier1LocalCaptcha(sw, handle, {
      classifyFrameUrl: syntheticClassify,
      lastClick: challenge.verify!.target,
      verifyTimeoutMs: 2_000,
    });
    expect(["solved", "none"]).toContain(after.status);
    expect(await sw.evaluate(handle, "window.__gridSolved")).toBe(true);
    expectNoForbiddenCdp(methods);
  }, 60_000);

  it("(e) hands a Turnstile checkbox that never passes to the owner via live share + notifyHeightenedAuth", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/ts-widget-refused") return html(res, REFUSING_TURNSTILE_WIDGET);
      html(
        res,
        `<html><body style="margin:0;padding:24px">
          <form><input type="hidden" name="cf-turnstile-response" value="">
            <button type="button" disabled>Continue with Google</button></form>
          <iframe src="http://${WIDGET_HOST}:${String(req.socket.localPort ?? 0)}/ts-widget-refused" style="width:300px;height:65px;border:0"></iframe>
        </body></html>`,
      );
    });
    cleanups.push(() => srv.close());
    const { sw } = await launch({
      captchaOptions: { classifyFrameUrl: syntheticClassify, verifyTimeoutMs: 600, maxAttempts: 2 },
    });
    const first = await sw.currentPage();
    const sessionView = new SquirewrightSessionView(sw, first.handle.pageId);

    const authority = new BrokerAuthority();
    const principal = { clientId: "c1", agentId: "a1" };
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const shareUrl = "https://share.test/s/captcha-token/";
    const startShare = vi.fn(async () => ({
      url: shareUrl,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      control: "human" as const,
    }));
    const notified: HeightenedAuthNotificationInput[] = [];
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: sessionView,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => ({ status: "unavailable" as const }),
        resolveCardSecret: async () => null,
      },
      liveShare: { startShare, stopShare: async () => ({ stopped: true }) },
      notifyHeightenedAuth: async (payload) => {
        notified.push(payload);
        return { sent: true };
      },
    });
    cleanups.push(async () => {
      bridge.close();
    });

    const reply = await bridge.dispatch("nav-1", "page.navigate", { url: `${srv.origin}/` });
    expect(reply.ok).toBe(true);
    // Squire's own clicker tried the checkbox and the widget never passed.
    expect(reply.result).toMatchObject({
      status: "needs_owner_action",
      reason: "captcha_unsolved",
      kind: "turnstile",
      attempts: 2,
      shareUrl,
    });
    // Surfaced to the operator agent on the receipt the REPL tool reads.
    expect(reply.receipt).toMatchObject({ status: "needs_owner_action", shareUrl });
    expect(startShare).toHaveBeenCalledTimes(1);
    // Telegram/email go through the existing heightened-auth notify path.
    await vi.waitFor(() => expect(notified).toHaveLength(1));
    expect(notified[0]).toMatchObject({
      service: "127.0.0.1",
      prompt_kind: "captcha",
      share_url: shareUrl,
      digit: null,
    });
    // The session stays on the gated page for the person to finish.
    const page = await sessionView.currentPage();
    expect(page.url.startsWith(srv.origin)).toBe(true);
    expect(await sw.evaluate(page.handle, 'document.querySelector("[name=cf-turnstile-response]").value')).toBe("");
  }, 60_000);

  it("(f) binds the captcha share to the gated tab and keeps one pin per share across repeat escalations", async () => {
    const srv = await startServer((req, res) => {
      if (req.url === "/ts-widget-refused") return html(res, REFUSING_TURNSTILE_WIDGET);
      if (req.url === "/other") return html(res, "<html><body>Another tab</body></html>");
      html(
        res,
        `<html><body style="margin:0;padding:24px">
          <iframe src="http://${WIDGET_HOST}:${String(req.socket.localPort ?? 0)}/ts-widget-refused" style="width:300px;height:65px;border:0"></iframe>
        </body></html>`,
      );
    });
    cleanups.push(() => srv.close());
    const { sw } = await launch({
      captchaOptions: { classifyFrameUrl: syntheticClassify, verifyTimeoutMs: 400, maxAttempts: 1 },
    });
    const liveShare = createSquirewrightLiveShareProvider(sw, async (port) => ({
      url: `http://127.0.0.1:${port}`,
      close: async () => undefined,
    }));
    cleanups.push(async () => {
      await liveShare.stopShare();
    });

    const gated = await sw.currentPage();
    // A share is already open on another tab.
    const other = await sw.newPage({ url: `${srv.origin}/other` });
    let otherEnded = false;
    const otherShare = await liveShare.startShare({
      handle: other.handle,
      onEnded: () => {
        otherEnded = true;
      },
    });

    const sessionView = new SquirewrightSessionView(sw, gated.handle.pageId);
    const authority = new BrokerAuthority();
    const principal = { clientId: "c1", agentId: "a1" };
    const sessionId = await authority.open(principal, async () => ({
      targetId: "t1",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const pins = new Set<string>();
    const notified: HeightenedAuthNotificationInput[] = [];
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal,
      driver: sessionView,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => ({ status: "unavailable" as const }),
        resolveCardSecret: async () => null,
      },
      liveShare,
      notifyHeightenedAuth: async (payload) => {
        notified.push(payload);
        return { sent: true };
      },
      onPinSession: (kind, pinId) => {
        const key = `${kind}:${pinId ?? "anon"}`;
        pins.add(key);
        return () => {
          pins.delete(key);
        };
      },
    });
    cleanups.push(async () => {
      bridge.close();
    });

    const reply = await bridge.dispatch("nav-1", "page.navigate", {
      pageId: gated.handle.pageId,
      url: `${srv.origin}/`,
    });
    expect(reply.ok).toBe(true);
    const result = reply.result as { status: string; shareUrl?: string; pageId: string; docGen: number };
    expect(result.status).toBe("needs_owner_action");
    // The other tab's share was ended and a new one opened for the gated tab.
    expect(otherEnded).toBe(true);
    expect(result.shareUrl).toBeDefined();
    expect(result.shareUrl).not.toBe(otherShare.url);
    expect((await fetch(result.shareUrl!)).status).toBe(200);
    expect(pins.size).toBe(1);

    // Repeated escalation on the same page reuses the share and its single pin.
    const handle = (await sessionView.currentPage()).handle;
    const again = await bridge.escalateCaptchaOwnerAction(
      handle,
      { kind: "turnstile", reason: "captcha_unsolved", pageUrl: `${srv.origin}/` },
      new AbortController().signal,
    );
    expect(again.shareUrl).toBe(result.shareUrl);
    expect(pins.size).toBe(1);

    // Escalating on the other tab, then back on the gated tab: each switch
    // closes the previous share, and the owner gets each fresh link once.
    const otherHandle = (await sw.listPages()).find((p) => p.handle.pageId === other.handle.pageId)!.handle;
    const onOther = await bridge.escalateCaptchaOwnerAction(
      otherHandle,
      { kind: "turnstile", reason: "captcha_unsolved", pageUrl: `${srv.origin}/other` },
      new AbortController().signal,
    );
    expect(onOther.shareUrl).not.toBe(result.shareUrl);
    const back = await bridge.escalateCaptchaOwnerAction(
      handle,
      { kind: "turnstile", reason: "captcha_unsolved", pageUrl: `${srv.origin}/` },
      new AbortController().signal,
    );
    expect(back.shareUrl).not.toBe(result.shareUrl);
    expect(back.shareUrl).not.toBe(onOther.shareUrl);
    expect((await fetch(back.shareUrl!)).status).toBe(200);
    expect(pins.size).toBe(1);
    await bridge.escalateCaptchaOwnerAction(
      handle,
      { kind: "turnstile", reason: "captcha_unsolved", pageUrl: `${srv.origin}/` },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(notified).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(notified.map((n) => n.share_url)).toEqual([result.shareUrl, onOther.shareUrl, back.shareUrl]);
    expect(notified[0]!.challenge_revision).toBe(notified[2]!.challenge_revision);

    // When the share ends, its pin is released.
    await liveShare.stopShare();
    expect(pins.size).toBe(0);
  }, 60_000);
});
