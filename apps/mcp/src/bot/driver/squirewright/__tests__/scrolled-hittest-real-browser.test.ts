import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSquirewrightChromeBinary, SquirewrightDriver } from "../../index.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();

interface LocalServer {
  server: Server;
  origin: string;
  close(): Promise<void>;
}

async function startFixtureServer(): Promise<LocalServer> {
  const server = createServer((req, res) => {
    if (req.url === "/iframe.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
        <html>
          <body style="margin: 0; padding: 16px; font-family: sans-serif;">
            <label for="iframe-code">Invite Code</label>
            <input id="iframe-code" type="text" style="display:block; width:260px; height:32px; margin-top:8px;" />
            <button id="iframe-confirm" type="button" style="margin-top:12px; padding:8px 14px;">Confirm</button>
            <script>
              window.__confirmed = 0;
              document.getElementById("iframe-confirm").addEventListener("click", () => {
                window.__confirmed += 1;
                window.parent.postMessage({ type: "iframe-confirmed", code: document.getElementById("iframe-code").value, count: window.__confirmed }, "*");
              });
            </script>
          </body>
        </html>`);
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <html>
        <body style="margin: 0; padding: 32px; font-family: sans-serif;">
          <section style="height: 620px; border: 1px solid #ccc; padding: 24px;">
            <p><strong id="above-fold-banner">Above the fold banner content</strong></p>
            <p>Spacer content forcing the iframe and terms checkbox below the initial fold.</p>
          </section>
          <section style="margin-top: 24px; padding: 24px; border: 1px solid #ccc;">
            <iframe id="shield-frame" src="/iframe.html" style="width: 480px; height: 180px; border: 1px solid #888;"></iframe>
            <div style="margin-top: 24px;">
              <label><input id="terms" type="checkbox" /> Accept terms</label>
            </div>
            <div style="height: 600px;"></div>
          </section>
          <script>
            window.__iframeEvents = [];
            window.addEventListener("message", (ev) => {
              if (ev.data && ev.data.type === "iframe-confirmed") {
                window.__iframeEvents.push(ev.data);
              }
            });
          </script>
        </body>
      </html>`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe.runIf(CHROME_BINARY !== null)(
  "Squirewright scrolled-page hit-test regression (scroll-hittest-1)",
  { timeout: 45_000 },
  () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!().catch(() => undefined);
      }
    });

    it("types into a same-origin iframe input and clicks a top-level checkbox after scrolling down", async () => {
      const srv = await startFixtureServer();
      cleanups.push(() => srv.close());

      const driver = await SquirewrightDriver.launch({
        executablePath: CHROME_BINARY!,
        headless: true,
        humanize: false,
        windowSize: { width: 1024, height: 768 },
      });
      cleanups.push(() => driver.close());

      const initial = await driver.currentPage();
      await driver.navigate(srv.origin, initial.handle);
      const { handle: page } = await driver.currentPage();

      await driver.scroll("down", page);
      const scrollY = (await driver.evaluate(page, "window.scrollY")) as number;
      expect(scrollY).toBeGreaterThan(200);

      const frames = await driver.listFrames(page);
      const iframe = frames.find((f) => f.frameUrl.includes("/iframe.html"));
      expect(iframe).toBeDefined();

      await driver.type(
        {
          kind: "frame",
          frame: {
            framePath: iframe!.framePath,
            frameOrigin: iframe!.frameOrigin,
            frameUrl: iframe!.frameUrl,
          },
          selector: "#iframe-code",
        },
        "SHIELD-2026",
        false,
        page,
      );

      await driver.click(
        {
          kind: "frame",
          frame: {
            framePath: iframe!.framePath,
            frameOrigin: iframe!.frameOrigin,
            frameUrl: iframe!.frameUrl,
          },
          selector: "#iframe-confirm",
          method: "click",
        },
        page,
      );

      await driver.click({ kind: "selector", selector: "#terms", method: "click" }, page);

      const state = (await driver.evaluate(
        page,
        `({
          termsChecked: Boolean(document.getElementById("terms")?.checked),
          iframeEvents: window.__iframeEvents,
        })`,
      )) as {
        termsChecked: boolean;
        iframeEvents: Array<{ type: string; code: string; count: number }>;
      };

      expect(state.termsChecked).toBe(true);
      expect(state.iframeEvents).toEqual([{ type: "iframe-confirmed", code: "SHIELD-2026", count: 1 }]);
    });
  },
);
