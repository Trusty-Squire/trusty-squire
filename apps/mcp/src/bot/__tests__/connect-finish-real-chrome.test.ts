import {
  createServer as createHttpServer,
  request as httpRequest,
  type Server as HttpServer,
} from "node:http";
import { connect as netConnect, createServer } from "node:net";
import type { Duplex } from "node:stream";
import { createRequire } from "node:module";
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseToml } from "smol-toml";
import { launchMobileShareViewer } from "../../../scripts/mobile-share-viewer.mjs";
import { openSessionStorage } from "../../session.js";
import { finalizeCeremonyClaim } from "../../install/ceremony-finalize.js";
import type { CeremonyView } from "../broker/ceremony.js";
import { BrokerClient } from "../broker/transport.js";
import { resolveSquirewrightChromeBinary } from "../driver/index.js";

const SESSION_SECRET = "finish-proof-session-secret";
const PW_HOME = userInfo().homedir;

function defaultSingletonWritable(): boolean {
  const dir = join(PW_HOME, ".trusty-squire", "broker-singleton");
  try {
    accessSync(dirname(dir), constants.W_OK | constants.X_OK);
    return true;
  } catch {
    try {
      accessSync(PW_HOME, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

function bwrapAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const probe = spawnSync(
    "bwrap",
    ["--die-with-parent", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "/bin/true"],
    { stdio: "ignore", timeout: 5_000 },
  );
  return probe.status === 0;
}

function spawnForTest(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] },
  squireDir: string,
): ChildProcess {
  if (defaultSingletonWritable() || !bwrapAvailable()) {
    return spawn(command, args, options);
  }
  return spawn(
    "bwrap",
    [
      "--die-with-parent",
      "--bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--bind",
      squireDir,
      join(PW_HOME, ".trusty-squire"),
      command,
      ...args,
    ],
    options,
  );
}
const webDir = fileURLToPath(new URL("../../../../web/", import.meta.url));
const apiDir = fileURLToPath(new URL("../../../../api/src/", import.meta.url));

let web: ChildProcess | undefined;
let closeApi: (() => Promise<void>) | undefined;
let apiProxy: HttpServer | undefined;
let webProxy: HttpServer | undefined;
let outerVncProxy: HttpServer | undefined;
const trackedUpgradeSockets = new Set<Duplex>();
let outerChrome: Awaited<ReturnType<typeof launchMobileShareViewer>>["browser"] | undefined;
let daemon: ChildProcess | undefined;
let connect: ChildProcess | undefined;
let client: BrokerClient | undefined;
let home: string;
let savedWaylandDisplay: string | undefined;

beforeEach(async () => {
  savedWaylandDisplay = process.env.WAYLAND_DISPLAY;
  // x11vnc detects even an empty WAYLAND_DISPLAY as Wayland; this rig uses Xvfb.
  delete process.env.WAYLAND_DISPLAY;
  home = await mkdtemp(join(tmpdir(), "ts-finish-chrome-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
});

function trackUpgradeSocket(sock: Duplex): void {
  trackedUpgradeSockets.add(sock);
  sock.once("close", () => {
    trackedUpgradeSockets.delete(sock);
  });
}

afterEach(async () => {
  const activeClient = client;
  const activeOuterChrome = outerChrome;
  const activeConnect = connect;
  const activeDaemon = daemon;
  const activeWeb = web;
  const activeOuterVncProxy = outerVncProxy;
  const activeWebProxy = webProxy;
  const activeApiProxy = apiProxy;
  const activeCloseApi = closeApi;
  client = undefined;
  outerChrome = undefined;
  connect = undefined;
  daemon = undefined;
  web = undefined;
  outerVncProxy = undefined;
  webProxy = undefined;
  apiProxy = undefined;
  closeApi = undefined;

  await activeClient?.release().catch(() => undefined);
  await Promise.all([
    activeOuterChrome?.close(),
    stopChild(activeConnect, "SIGTERM", 2_000),
    stopChild(activeDaemon, "SIGINT", 5_000),
    stopChild(activeWeb, "SIGTERM", 3_000),
  ]);
  for (const sock of [...trackedUpgradeSockets]) {
    try {
      sock.destroy();
    } catch {
      // Already destroyed.
    }
  }
  trackedUpgradeSockets.clear();
  const closeServer = async (srv: HttpServer | undefined) => {
    if (srv === undefined) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      timer.unref();
      srv.closeAllConnections?.();
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  await Promise.all([
    closeServer(activeOuterVncProxy),
    closeServer(activeWebProxy),
    closeServer(activeApiProxy),
    activeCloseApi
      ? Promise.race([
          activeCloseApi().catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000);
            timer.unref();
          }),
        ])
      : Promise.resolve(),
  ]);
  vi.unstubAllEnvs();
  if (savedWaylandDisplay !== undefined) process.env.WAYLAND_DISPLAY = savedWaylandDisplay;
  else delete process.env.WAYLAND_DISPLAY;
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 60_000);

async function stopChild(
  child: ChildProcess | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  killAfterMs = 15_000,
): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let forceResolveTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      if (forceResolveTimer !== undefined) clearTimeout(forceResolveTimer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      forceResolveTimer = setTimeout(finish, 2_000);
      forceResolveTimer.unref();
    }, killAfterMs);
    timer.unref();
    child.once("exit", finish);
    try {
      child.kill(signal);
    } catch {
      finish();
    }
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition not reached in time");
}

async function unusedPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("missing address");
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}

function listProcesses(): Array<{ pid: number; args: string }> {
  const output = execFileSync("ps", ["-ww", "-eo", "pid,args"], { encoding: "utf8" });
  const rows: Array<{ pid: number; args: string }> = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(" ");
    if (space < 0) continue;
    const pid = Number(trimmed.slice(0, space));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ pid, args: trimmed.slice(space + 1).trim() });
  }
  return rows;
}

function findOwnedCeremonyProcesses(profileDir: string, testHome: string) {
  const procs = listProcesses();
  return {
    chrome: procs.filter(
      (p) => p.args.includes(`--user-data-dir=${profileDir}`) && !p.args.includes("--type="),
    ),
    xvfb: procs.filter((p) => /\bXvfb\b/.test(p.args) && p.args.includes(testHome)),
    x11vnc: procs.filter((p) => /\bx11vnc\b/.test(p.args) && p.args.includes(testHome)),
    websockify: procs.filter((p) => p.args.includes("websockify") && p.args.includes(testHome)),
  };
}

interface TestDomState {
  url: string;
  hasFinishButton: boolean;
  finishEnabled: boolean;
  retryAlertText: string;
  bodyText?: string;
  errors?: string[];
}

function buildTestDriverJs(): string {
  // Test-only harness observer appended by the test's local webProxy to the
  // install page JS chunk (leaving SSR HTML 100% byte-for-byte untouched) so
  // the test can click the real Finish button and read the real retry alert
  // without Playwright and without any CDP TCP port backdoor on production Chrome.
  return `
;(() => {
  if (typeof window === "undefined" || window.__tsFinishHarnessInstalled) return;
  window.__tsFinishHarnessInstalled = true;
  const findFinish = () =>
    [...document.querySelectorAll("button")].find((b) => {
      const label = (b.textContent || "").trim();
      return (
        b.dataset.installFinish === "true" ||
        label === "Finish" ||
        label.startsWith("Skip & continue") ||
        label.startsWith("Continue to Approvals & Alerts")
      );
    }) || null;
  const findRetryAlert = () => {
    const alerts = [...document.querySelectorAll('[role="alert"]')];
    const match = alerts.find((el) =>
      /Please try again|Please press Finish to retry/i.test(el.textContent || ""),
    );
    return match ? (match.textContent || "") : "";
  };
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const btn = findFinish();
      await fetch("/__test/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: location.href,
          hasFinishButton: btn !== null,
          finishEnabled: btn !== null && !btn.disabled,
          retryAlertText: findRetryAlert(),
          bodyText: (document.body?.innerText || "").slice(0, 300),
        }),
      });
      const res = await fetch("/__test/action");
      if (res.ok) {
        const data = await res.json();
        if (data && data.action === "click_finish") {
          const target = findFinish();
          if (target && !target.disabled) target.click();
        }
      }
    } catch {
      // Page may be navigating or closing.
    } finally {
      busy = false;
    }
  }, 150);
})();
`;
}

function buildOuterChannelsObserverJs(): string {
  return `
;(() => {
  if (typeof window === "undefined" || window.__tsOuterChannelsObserver) return;
  window.__tsOuterChannelsObserver = true;
  let busy = false;
  setInterval(async () => {
    if (busy || location.pathname !== "/install/channels") return;
    busy = true;
    try {
      await fetch("/__test/outer-state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: location.href,
          bodyText: (document.body?.innerText || "").slice(0, 2000),
        }),
      });
    } catch {
      // Ignore navigation/teardown blips.
    } finally {
      busy = false;
    }
  }, 150);
})();
`;
}

describe.runIf(process.platform === "linux" && resolveSquirewrightChromeBinary() !== null)(
  "production install Finish in real Chrome",
  () => {
    it(
      "enrolls via CLI connect against the production broker daemon, retries 3x 503 Finish and a stalled first /handoff, redirects the outer ShareGateway viewer tab to /install/channels, and cleans up Chrome/Xvfb with zero noVNC helpers",
      {
        timeout: 180_000,
      },
      async () => {
        const { buildServer } = await import(`${apiDir}server.ts`);
        const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
          `${apiDir}auth/session.ts`
        );

        const nextPort = await unusedPort();
        const nextOrigin = `http://127.0.0.1:${nextPort}`;

        // Local test reverse proxy in front of Next dev so:
        // 1. First visit to `/install?token=<code>` simulates the OAuth return by setting
        //    the real session cookie and redirecting to `/install?token=<code>&claim=1`.
        // 2. The test can click the real Finish button and read the real retry alert on
        //    the live Chrome page without Playwright or a CDP TCP debug port.
        let latestDomState: TestDomState | null = null;
        let outerDomState: { url: string; bodyText: string } | null = null;
        let outerChannelsGetSeen = false;
        const pendingActions: string[] = [];

        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        const testAccount = await deps.accountStore.createAccount(
          "finish@example.test",
          "Finish Proof",
        );
        const testAccountId = testAccount.id;
        await deps.oauthIdentityStore.create({
          account_id: testAccountId,
          provider: "google",
          provider_user_id: "finish-proof-google",
          email: "finish@example.test",
        });
        const { record, jwt } = issueSession({
          account_id: testAccountId,
          ip: null,
          user_agent: null,
          now: new Date(),
        });
        await deps.sessionStore.insert(record);
        const signedCookie = signSessionJwt(jwt, SESSION_SECRET);

        webProxy = createHttpServer((req, res) => {
          const urlPath = req.url ?? "/";
          if (req.method === "POST" && urlPath === "/__test/state") {
            const chunks: Buffer[] = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              try {
                latestDomState = JSON.parse(Buffer.concat(chunks).toString("utf8")) as TestDomState;
              } catch {
                // Ignore malformed partial writes.
              }
              res.writeHead(204);
              res.end();
            });
            return;
          }
          if (req.method === "POST" && urlPath === "/__test/outer-state") {
            const chunks: Buffer[] = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              try {
                outerDomState = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                  url: string;
                  bodyText: string;
                };
              } catch {
                // Ignore malformed partial writes.
              }
              res.writeHead(204);
              res.end();
            });
            return;
          }
          if (req.method === "GET" && urlPath === "/__test/action") {
            const action = pendingActions.shift() ?? null;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ action }));
            return;
          }
          // Simulate OAuth sign-in completion on the initial unauthenticated visit to `/install?token=...`.
          const parsedUrl = new URL(urlPath, "http://127.0.0.1");
          const cookieHeader = req.headers.cookie ?? "";
          if (
            req.method === "GET" &&
            parsedUrl.pathname === "/install/channels" &&
            parsedUrl.searchParams.has("handoff") &&
            !cookieHeader.includes(`${SESSION_COOKIE_NAME}=`)
          ) {
            outerChannelsGetSeen = true;
          }
          if (
            req.method === "GET" &&
            parsedUrl.pathname === "/install" &&
            parsedUrl.searchParams.has("token") &&
            !cookieHeader.includes(`${SESSION_COOKIE_NAME}=`)
          ) {
            const token = parsedUrl.searchParams.get("token")!;
            res.writeHead(302, {
              "set-cookie": `${SESSION_COOKIE_NAME}=${signedCookie}; Path=/; HttpOnly; SameSite=Lax`,
              location: `/install?token=${encodeURIComponent(token)}&claim=1`,
            });
            res.end();
            return;
          }

          const isInstallChunk =
            req.method === "GET" && urlPath.includes("apps_web_app_install_page_tsx_");
          const isChannelsChunk =
            req.method === "GET" && urlPath.includes("apps_web_app_install_channels_page_tsx_");
          const headers = { ...req.headers };
          if (isInstallChunk || isChannelsChunk) {
            delete headers["accept-encoding"];
          }
          const upstreamReq = httpRequest(
            {
              hostname: "127.0.0.1",
              port: nextPort,
              path: urlPath,
              method: req.method ?? "GET",
              headers,
            },
            (upstreamRes) => {
              const contentType = String(upstreamRes.headers["content-type"] ?? "");
              if ((isInstallChunk || isChannelsChunk) && contentType.includes("javascript")) {
                const chunks: Buffer[] = [];
                upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
                upstreamRes.on("end", () => {
                  const injected = isInstallChunk
                    ? buildTestDriverJs()
                    : buildOuterChannelsObserverJs();
                  const buf = Buffer.concat([Buffer.concat(chunks), Buffer.from(injected, "utf8")]);
                  const respHeaders = { ...upstreamRes.headers };
                  delete respHeaders["transfer-encoding"];
                  delete respHeaders["content-encoding"];
                  respHeaders["content-length"] = String(buf.length);
                  res.writeHead(upstreamRes.statusCode ?? 200, respHeaders);
                  res.end(buf);
                });
                return;
              }
              res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
              upstreamRes.pipe(res);
            },
          );
          upstreamReq.on("error", (err) => {
            if (!res.headersSent) {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: String(err) }));
            } else {
              res.destroy(err);
            }
          });
          req.pipe(upstreamReq);
        });
        webProxy.on("upgrade", (req, socket, head) => {
          trackUpgradeSocket(socket);
          const upstream = netConnect(nextPort, "127.0.0.1", () => {
            const rawHeaders: string[] = [];
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
              rawHeaders.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
            }
            upstream.write(
              `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`,
            );
            if (head.length > 0) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          trackUpgradeSocket(upstream);
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
          upstream.on("close", () => socket.destroy());
          socket.on("close", () => upstream.destroy());
        });
        await new Promise<void>((resolve) => webProxy!.listen(0, "127.0.0.1", resolve));
        const webProxyAddr = webProxy.address();
        if (webProxyAddr === null || typeof webProxyAddr === "string") {
          throw new Error("missing webProxy address");
        }
        const webProxyOrigin = `http://127.0.0.1:${webProxyAddr.port}`;

        const app = await buildServer({
          deps,
          installBaseUrl: `${webProxyOrigin}/install`,
        });
        closeApi = async () => {
          app.server.closeAllConnections?.();
          await app.close();
        };
        const apiOrigin = await app.listen({ port: 0, host: "127.0.0.1" });

        // Local HTTP reverse proxy in front of Fastify so we can inject:
        // 1. A 3x 503 outage on `POST /v1/mcp/install/<code>/finish`
        // 2. A STALLED first `POST /v1/mcp/install/<code>/handoff` request (never responds)
        //    to prove the broker bounds each attempt by the remaining install window, aborts
        //    the stall, and succeeds on retry through the outer noVNC viewer.
        let failFinishPosts = false;
        let failedPosts = 0;
        let finishSuffix = "";
        let handoffSuffix = "";
        let claimRequestPending = false;
        let releaseClaim!: () => void;
        const claimGate = new Promise<void>((resolve) => {
          releaseClaim = resolve;
        });
        let handoffAttempts = 0;
        let stalledFirstHandoffAborted = false;
        let outerExchangeSuccess = 0;
        apiProxy = createHttpServer((req, res) => {
          const urlPath = req.url ?? "/";
          if (
            failFinishPosts &&
            finishSuffix.length > 0 &&
            req.method === "POST" &&
            urlPath.startsWith(finishSuffix)
          ) {
            failedPosts += 1;
            req.resume();
            res.writeHead(503, { "content-type": "application/json" });
            res.end('{"error":"temporary outage"}');
            return;
          }
          if (
            handoffSuffix.length > 0 &&
            req.method === "POST" &&
            urlPath.startsWith(handoffSuffix)
          ) {
            handoffAttempts += 1;
            if (handoffAttempts === 1) {
              // Deliberately stall the first /handoff request indefinitely so only a
              // bounded per-attempt timeout can abort it and trigger retry #2.
              req.resume();
              req.on("close", () => {
                stalledFirstHandoffAborted = true;
              });
              return;
            }
          }
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
              if (v === undefined || k.toLowerCase() === "host") continue;
              headers[k] = Array.isArray(v) ? v.join(", ") : v;
            }
            const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
            const waitForClaim =
              req.method === "POST" && /^\/v1\/mcp\/install\/[^/]+\/claim$/.test(urlPath);
            if (waitForClaim) claimRequestPending = true;
            void (waitForClaim ? claimGate : Promise.resolve())
              .then(() =>
                fetch(`${apiOrigin}${urlPath}`, {
                  method: req.method ?? "GET",
                  headers,
                  ...(body !== undefined && req.method !== "GET" && req.method !== "HEAD"
                    ? { body }
                    : {}),
                  redirect: "manual",
                }),
              )
              .then(async (upstream) => {
                const respHeaders: Record<string, string | string[]> = {};
                upstream.headers.forEach((value, key) => {
                  if (key.toLowerCase() === "transfer-encoding") return;
                  if (key.toLowerCase() === "set-cookie") {
                    const prev = respHeaders[key];
                    respHeaders[key] = Array.isArray(prev)
                      ? [...prev, value]
                      : prev !== undefined
                        ? [prev, value]
                        : [value];
                  } else {
                    respHeaders[key] = value;
                  }
                });
                if (urlPath === "/v1/mcp/install/handoff/exchange" && upstream.status === 200) {
                  outerExchangeSuccess += 1;
                }
                const buf = Buffer.from(await upstream.arrayBuffer());
                res.writeHead(upstream.status, respHeaders);
                res.end(buf);
              })
              .catch((err) => {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: String(err) }));
              });
          });
        });
        await new Promise<void>((resolve) => apiProxy!.listen(0, "127.0.0.1", resolve));
        const proxyAddr = apiProxy.address();
        if (proxyAddr === null || typeof proxyAddr === "string") {
          throw new Error("missing proxy address");
        }
        const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;

        const requireWeb = createRequire(join(webDir, "package.json"));
        let webLogs = "";
        web = spawn(
          process.execPath,
          [
            requireWeb.resolve("next/dist/bin/next"),
            "dev",
            "--hostname",
            "127.0.0.1",
            "--port",
            String(nextPort),
          ],
          {
            cwd: webDir,
            env: {
              ...process.env,
              NODE_ENV: "development",
              API_PROXY_TARGET: proxyOrigin,
              NEXT_TELEMETRY_DISABLED: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        web.stdout!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        web.stderr!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        await waitFor(async () => {
          if (web!.exitCode !== null) throw new Error(webLogs);
          return fetch(`${nextOrigin}/install`)
            .then((res) => res.ok)
            .catch(() => false);
        }, 120_000);

        const profileDir = join(home, ".trusty-squire", "chrome-profile");
        const socket = join(home, "broker.sock");
        const testTmp = join(home, "tmp");
        await mkdir(join(home, ".trusty-squire"), { recursive: true, mode: 0o700 });
        await mkdir(profileDir, { recursive: true, mode: 0o700 });
        await mkdir(testTmp, { recursive: true, mode: 0o700 });

        // Spawn the REAL production broker daemon entry point (`bin.ts broker`).
        const requireMcp = createRequire(import.meta.url);
        const binTs = fileURLToPath(new URL("../../bin.ts", import.meta.url));
        const daemonEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: "test",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          TMPDIR: testTmp,
          DISPLAY: "",
          BOT_CDP_ENDPOINT: "",
          XDG_SESSION_TYPE: "x11",
          TRUSTY_SQUIRE_BROKER_UNIT: "",
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: socket,
          TRUSTY_SQUIRE_SHARE_LOCAL_ONLY: "1",
          UNIVERSAL_BOT_CHANNEL: "chrome",
          DBUS_SESSION_BUS_ADDRESS: "",
          XDG_RUNTIME_DIR: join(home, "runtime"),
        };
        delete daemonEnv.WAYLAND_DISPLAY;
        delete daemonEnv.TRUSTY_SQUIRE_ACCOUNT_ID;
        delete daemonEnv.TS_LOGIN_PUBLIC_HOSTNAME;
        delete daemonEnv.TS_LOGIN_LOCAL_PORT;

        let daemonLogs = "";
        daemon = spawnForTest(
          process.execPath,
          ["--import", requireMcp.resolve("tsx"), binTs, "broker"],
          {
            env: daemonEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
          join(home, ".trusty-squire"),
        );
        daemon.stdout!.on("data", (chunk) => {
          daemonLogs += String(chunk);
        });
        daemon.stderr!.on("data", (chunk) => {
          daemonLogs += String(chunk);
        });

        await waitFor(async () => {
          if (daemon!.exitCode !== null) throw new Error(`Broker exited early:\n${daemonLogs}`);
          try {
            client = await BrokerClient.connect(socket);
            return true;
          } catch {
            return false;
          }
        }, 30_000);

        // Fresh CLI enrollment: let `bin.ts connect --target=codex --json` initiate the
        // install token and start the ceremony on the production daemon itself.
        const evidenceDir = process.env.TS_FINISH_EVIDENCE_DIR;
        let connectStdout = "";
        let connectStderr = "";
        const connectEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: "test",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          TMPDIR: testTmp,
          DISPLAY: "",
          XDG_SESSION_TYPE: "x11",
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: socket,
          TRUSTY_SQUIRE_API_BASE: proxyOrigin,
          DBUS_SESSION_BUS_ADDRESS: "",
          XDG_RUNTIME_DIR: join(home, "runtime"),
        };
        delete connectEnv.WAYLAND_DISPLAY;
        delete connectEnv.TRUSTY_SQUIRE_ACCOUNT_ID;
        delete connectEnv.TS_LOGIN_PUBLIC_HOSTNAME;
        delete connectEnv.TS_LOGIN_LOCAL_PORT;

        connect = spawnForTest(
          process.execPath,
          ["--import", requireMcp.resolve("tsx"), binTs, "connect", "--target=codex", "--json"],
          {
            env: connectEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
          join(home, ".trusty-squire"),
        );
        connect.stdout!.on("data", (chunk) => {
          connectStdout += String(chunk);
        });
        connect.stderr!.on("data", (chunk) => {
          connectStderr += String(chunk);
        });
        await waitFor(() => connect!.exitCode !== null || connect!.signalCode !== null, 60_000);
        const connectOutput = `${connectStdout}${connectStderr}`;
        expect(connect.exitCode, `${connectOutput}\n--- daemon ---\n${daemonLogs}`).toBe(0);

        const reports = connectStdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const terminalReport = reports.at(-1);
        expect(terminalReport, connectOutput).toMatchObject({
          terminal: true,
          state: "needs-sign-in",
          browser_location: { kind: "virtual" },
        });
        const confirmUrl = String(terminalReport?.sign_in_url ?? "");
        expect(confirmUrl).toContain(`${webProxyOrigin}/install?token=`);
        const code = new URL(confirmUrl).searchParams.get("token");
        expect(code).toBeTruthy();
        if (!code) throw new Error(`missing setup code in ${confirmUrl}`);
        finishSuffix = `/v1/mcp/install/${encodeURIComponent(code)}/finish`;
        handoffSuffix = `/v1/mcp/install/${encodeURIComponent(code)}/handoff`;
        const returnPage = await fetch(`${nextOrigin}/install?token=${encodeURIComponent(code)}&claim=1`);
        expect(returnPage.ok).toBe(true);
        const returnMarkup = await returnPage.text();
        expect(returnMarkup).toContain("Loading setup");
        expect(returnMarkup).not.toContain("Invalid install link");

        const browserLocation = terminalReport?.browser_location as { kind: string; url?: string };
        expect(browserLocation.url).toMatch(
          new RegExp(`^${webProxyOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/c/[A-Za-z0-9]{10}$`),
        );
        // HEAD on the short ceremony URL must fail closed (405) without redirecting so
        // link previewers cannot burn the single-use ShareGateway ticket.
        const shortHead = await fetch(browserLocation.url!, {
          method: "HEAD",
          redirect: "manual",
        });
        expect(shortHead.status).toBe(405);
        expect(shortHead.headers.get("location")).toBeNull();
        // GET on the short ceremony URL resolves via 303 to the live ShareGateway ticket URL.
        const shortGet = await fetch(browserLocation.url!, { redirect: "manual" });
        expect(shortGet.status).toBe(303);
        const resolvedShareUrl = shortGet.headers.get("location") ?? "";
        expect(resolvedShareUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+\/$/);
        const shareParsedUrl = new URL(resolvedShareUrl);
        const sharePort = Number(shareParsedUrl.port);
        const sharePath = shareParsedUrl.pathname;
        const shareOrigin = shareParsedUrl.origin;
        if (evidenceDir) await writeFile(join(evidenceDir, "finish-connect.txt"), connectOutput);

        // Verify the production daemon spawned real Chrome and private Xvfb with ZERO x11vnc/websockify processes.
        const liveProcs = findOwnedCeremonyProcesses(profileDir, home);
        expect(liveProcs.chrome.length, daemonLogs).toBe(1);
        expect(liveProcs.xvfb.length, daemonLogs).toBeGreaterThanOrEqual(1);
        expect(liveProcs.x11vnc.length, daemonLogs).toBe(0);
        expect(liveProcs.websockify.length, daemonLogs).toBe(0);

        // Unauthenticated handoff fetch without the viewer cookie must fail closed (401).
        const unauthHandoff = await fetch(`${shareOrigin}${sharePath}handoff`, {
          redirect: "manual",
        });
        expect(unauthHandoff.status).toBe(401);

        // Open the REAL outer ShareGateway viewer page in a separate real Chrome (empty
        // profile, zero cookies) through a lightweight local proxy so we can observe
        // the WebSocket /stream connect + cookie-authenticated /handoff 302 redirect
        // to /install/channels after the broker retries the failed first /handoff call.
        let outerWsConnected = false;
        let outerHandoffRedirectServed = false;
        outerVncProxy = createHttpServer((req, res) => {
          const reqPath = req.url ?? "/";
          const upstreamReq = httpRequest(
            {
              hostname: "127.0.0.1",
              port: sharePort,
              path: reqPath,
              method: req.method ?? "GET",
              headers: { ...req.headers, host: `127.0.0.1:${sharePort}` },
            },
            (upstreamRes) => {
              if (reqPath.endsWith("/handoff") && (upstreamRes.statusCode ?? 0) === 302) {
                outerHandoffRedirectServed = true;
              }
              res.writeHead(upstreamRes.statusCode ?? 200, upstreamRes.headers);
              upstreamRes.pipe(res);
            },
          );
          upstreamReq.on("error", () => {
            if (!res.headersSent) {
              res.writeHead(502);
              res.end();
            } else {
              res.destroy();
            }
          });
          req.pipe(upstreamReq);
        });
        outerVncProxy.on("upgrade", (req, socket, head) => {
          trackUpgradeSocket(socket);
          if ((req.url ?? "").split("?")[0]?.endsWith("/stream")) {
            outerWsConnected = true;
          }
          const upstream = netConnect(sharePort, "127.0.0.1", () => {
            const rawHeaders: string[] = [];
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
              const name = req.rawHeaders[i]!;
              let value = req.rawHeaders[i + 1]!;
              if (name.toLowerCase() === "host") value = `127.0.0.1:${sharePort}`;
              if (name.toLowerCase() === "origin") value = shareOrigin;
              rawHeaders.push(`${name}: ${value}`);
            }
            upstream.write(
              `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}\r\n${rawHeaders.join("\r\n")}\r\n\r\n`,
            );
            if (head.length > 0) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          trackUpgradeSocket(upstream);
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
          upstream.on("close", () => socket.destroy());
          socket.on("close", () => upstream.destroy());
        });
        await new Promise<void>((resolve) => outerVncProxy!.listen(0, "127.0.0.1", resolve));
        const outerShareAddr = outerVncProxy.address();
        if (outerShareAddr === null || typeof outerShareAddr === "string") {
          throw new Error("missing outerVncProxy address");
        }
        const outerShareUrl = `http://127.0.0.1:${outerShareAddr.port}${sharePath}`;
        const { browser, page: phone } = await launchMobileShareViewer(resolveSquirewrightChromeBinary()!);
        outerChrome = browser;
        let remoteChannelsPaints = 0;
        await phone.exposeBinding("recordRemoteChannelsPaint", () => {
          remoteChannelsPaints++;
        });
        await phone.addInitScript(() => {
          const draw = CanvasRenderingContext2D.prototype.drawImage;
          CanvasRenderingContext2D.prototype.drawImage = function (...args: unknown[]) {
            Reflect.apply(draw, this, args);
            const remoteUrl = document.getElementById("origin-bar")?.title;
            if (
              this.canvas.id === "canvas" &&
              remoteUrl?.startsWith("http") &&
              new URL(remoteUrl).pathname === "/install/channels"
            ) {
              void (
                window as unknown as { recordRemoteChannelsPaint: () => Promise<void> }
              ).recordRemoteChannelsPaint();
            }
          };
        });
        await phone.goto(outerShareUrl);
        await waitFor(() => outerWsConnected, 20_000);
        await phone.locator("#canvas.has-frame").waitFor({ state: "visible" });

        try {
          const claimScreen = () => latestDomState?.bodyText ?? "";
          await waitFor(() =>
            claimRequestPending && /Confirming setup|Agree & Continue with Google/.test(claimScreen()),
          );
          expect(claimScreen()).toContain("Confirming setup");
          expect(claimScreen()).not.toContain("Agree & Continue with Google");
          const claimProof = process.env.TRUSTY_SQUIRE_CLAIM_PROOF_PATH;
          if (claimProof) await phone.screenshot({ path: claimProof });
        } finally {
          releaseClaim();
        }

        // Wait for the real wizard in Chrome to claim the install and the production
        // daemon to persist the claimed session, while keeping the ceremony open until Finish.
        try {
          await waitFor(
            async () => (await (await openSessionStorage()).read(testAccountId)) !== null,
            30_000,
          );
        } catch (err) {
          const tokenRec = await deps.pairingTokenStore.find(code);
          throw new Error(
            `Session was not persisted in time: dom=${JSON.stringify(latestDomState)} token=${JSON.stringify(tokenRec)} daemonLogs=${daemonLogs}`,
            { cause: err },
          );
        }
        await waitFor(() => latestDomState?.finishEnabled === true, 30_000);
        // Single-use URL ticket replay without the viewer cookie returns 410 Gone while live.
        expect((await fetch(browserLocation.url!)).status).toBe(410);

        // After foreground connect exits, a second client joining gets the live ceremony.
        await client!.release();
        client = await BrokerClient.connect(socket);
        const joined = (await client.call("ceremony", {
          action: "join",
          agentConfigs: [{ target: "hermes" }],
        })) as CeremonyView;
        expect(joined).toMatchObject({
          state: "live",
          confirm_url: confirmUrl,
          reused: true,
        });

        // Simulate a 3x 503 transport outage on `/v1/mcp/install/<code>/finish`.
        failFinishPosts = true;
        pendingActions.push("click_finish");
        await waitFor(
          () =>
            /Please try again|Please press Finish to retry/i.test(
              latestDomState?.retryAlertText ?? "",
            ) && latestDomState?.finishEnabled === true,
          30_000,
        );
        expect(failedPosts).toBe(3);
        expect(new URL(latestDomState!.url).pathname).toBe("/install");
        expect(new URL(latestDomState!.url).searchParams.get("token")).toBe(code);
        expect((await deps.pairingTokenStore.find(code)).finished_at).toBeNull();
        expect(latestDomState!.finishEnabled).toBe(true);

        // Clear the outage and retry Finish via the real Continue button.
        failFinishPosts = false;
        pendingActions.push("click_finish");

        // Verify Continue routes to /install/channels in real Chrome before teardown.
        await waitFor(() => {
          if (!latestDomState?.url) return false;
          try {
            return new URL(latestDomState.url).pathname === "/install/channels";
          } catch {
            return false;
          }
        }, 30_000);

        await phone.getByText("Opening Approvals & Alerts…").waitFor({ state: "visible" });
        expect(await phone.locator("#canvas").isVisible()).toBe(false);

        // Verify the broker aborted the stalled first /handoff request, retried
        // inside the owning bot Chrome session, published the one-time handoff
        // server-side on ShareGateway, broadcast zero-URL { type: "handoff" } over WS,
        // and the outer ShareGateway viewer tab automatically redirected to
        // /install/channels and exchanged the handoff without prompting for Google.
        await waitFor(
          () => handoffAttempts >= 2 && stalledFirstHandoffAborted && outerHandoffRedirectServed,
          30_000,
        );
        expect(handoffAttempts).toBe(2);
        expect(stalledFirstHandoffAborted).toBe(true);
        await phone.waitForURL(
          (url) => url.origin === webProxyOrigin && url.pathname === "/install/channels",
        );
        expect(remoteChannelsPaints).toBe(0);
        await waitFor(
          () =>
            outerChannelsGetSeen &&
            outerExchangeSuccess === 1 &&
            outerDomState !== null &&
            outerDomState.bodyText.includes("Set up approvals"),
          30_000,
        );
        expect(outerDomState!.bodyText).toContain("finish@example.test");
        expect(outerDomState!.bodyText).not.toContain("Sign in to continue");

        await waitFor(async () => {
          const state = (await client!.call("ceremony", { action: "get" })) as CeremonyView;
          return state.state === "none";
        }, 30_000);
        // After Finish, the short ceremony redirect returns 410 Gone and the
        // ShareGateway route is unregistered (404) while the production broker
        // daemon stays alive with zero noVNC helpers.
        const postFinishShort = await fetch(browserLocation.url!, { redirect: "manual" });
        expect(postFinishShort.status).toBe(410);
        await waitFor(async () =>
          fetch(resolvedShareUrl)
            .then((r) => r.status === 404)
            .catch(() => true),
        );
        const postFinishProcs = findOwnedCeremonyProcesses(profileDir, home);
        expect(postFinishProcs.x11vnc.length).toBe(0);
        expect(postFinishProcs.websockify.length).toBe(0);
        expect(daemon.exitCode).toBeNull();
        expect((await deps.pairingTokenStore.find(code)).finished_at).toBeInstanceOf(Date);
        // Fresh install keeps registry contribution OFF (consent_skillify_telemetry: false).
        expect(await (await openSessionStorage()).read(testAccountId)).toMatchObject({
          account_id: testAccountId,
          agent_session_token: expect.any(String),
          consent_skillify_telemetry: false,
          consent_operator_inbox_otp: true,
        });
        const codex = parseToml(await readFile(join(home, ".codex", "config.toml"), "utf8")) as {
          mcp_servers?: { squire?: { env?: Record<string, string> } };
        };
        expect(codex.mcp_servers?.squire?.env).toMatchObject({
          TRUSTY_SQUIRE_ACCOUNT_ID: testAccountId,
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
        });
        expect(codex.mcp_servers?.squire?.env).not.toHaveProperty("TRUSTY_SQUIRE_REGISTRY_URL");

        // Stop the production daemon cleanly and verify Chrome and Xvfb
        // are ALL torn down with zero surviving processes.
        await client.release();
        client = undefined;
        await stopChild(daemon, "SIGINT");
        daemon = undefined;
        await waitFor(() => {
          const after = findOwnedCeremonyProcesses(profileDir, home);
          return (
            after.chrome.length === 0 &&
            after.xvfb.length === 0 &&
            after.x11vnc.length === 0 &&
            after.websockify.length === 0
          );
        }, 15_000);
      },
    );

    it(
      "exchanges handoff in real Chrome on /install/channels without reverting to Sign in to continue when a signed-out whoami arrives late",
      { timeout: 120_000 },
      async () => {
        const { buildServer } = await import(`${apiDir}server.ts`);
        const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
          `${apiDir}auth/session.ts`
        );

        const nextPort = await unusedPort();
        const nextOrigin = `http://127.0.0.1:${nextPort}`;
        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        const account = await deps.accountStore.createAccount(
          "handoff-chrome@example.test",
          "Handoff User",
        );
        const { record, jwt } = issueSession({
          account_id: account.id,
          ip: null,
          user_agent: null,
          now: new Date(),
        });
        await deps.sessionStore.insert(record);
        const ownerCookie = `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;

        const app = await buildServer({
          deps,
          installBaseUrl: `${nextOrigin}/install`,
        });
        await app.listen({ host: "127.0.0.1", port: 0 });
        closeApi = async () => {
          app.server.closeAllConnections?.();
          await app.close();
        };
        const apiAddr = app.server.address();
        if (apiAddr === null || typeof apiAddr === "string") throw new Error("missing api addr");
        const apiOrigin = `http://127.0.0.1:${apiAddr.port}`;

        // Issue, claim, and finish an install to obtain a real single-use handoff URL.
        const initRes = await app.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          payload: {},
        });
        const { setup_code } = initRes.json() as { setup_code: string };
        const claimRes = await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${setup_code}/claim`,
          headers: { cookie: ownerCookie },
          payload: {
            tos_version: "2026-12",
            registry_enabled: true,
            consent_operator_inbox_otp: true,
            consent_captcha_solver: true,
          },
        });
        expect(claimRes.statusCode).toBe(200);
        const finishRes = await app.inject({
          method: "POST",
          url: `/v1/mcp/install/${setup_code}/finish`,
          headers: { cookie: ownerCookie },
        });
        expect(finishRes.statusCode).toBe(200);
        const { handoff_url } = finishRes.json() as { ok: boolean; handoff_url: string };
        expect(handoff_url).toContain("/install/channels?handoff=");

        let exchangeCount = 0;
        let whoamiCount = 0;
        let tgLinkSuccess = 0;
        apiProxy = createHttpServer((req, res) => {
          const path = req.url ?? "/";
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = Buffer.concat(chunks);
            const isUnauthedWhoami =
              req.method === "GET" &&
              path.startsWith("/v1/auth/whoami") &&
              !(req.headers.cookie ?? "").includes(`${SESSION_COOKIE_NAME}=`);
            const run = async () => {
              if (isUnauthedWhoami) {
                whoamiCount += 1;
                // Deliberately delay any signed-out whoami so it would arrive
                // after the handoff exchange finishes if it ever fired.
                await new Promise((r) => setTimeout(r, 500));
              }
              const headers = new Headers();
              for (const [k, v] of Object.entries(req.headers)) {
                if (v === undefined || k === "host" || k === "content-length") continue;
                headers.set(k, Array.isArray(v) ? v.join(", ") : v);
              }
              const upstream = await fetch(`${apiOrigin}${path}`, {
                method: req.method ?? "GET",
                headers,
                ...(req.method !== "GET" && req.method !== "HEAD" && body.length > 0
                  ? { body }
                  : {}),
              });
              if (path === "/v1/mcp/install/handoff/exchange" && upstream.status === 200) {
                exchangeCount += 1;
              }
              if (path === "/v1/telegram/link" && upstream.status === 201) {
                tgLinkSuccess += 1;
              }
              const respBuf = Buffer.from(await upstream.arrayBuffer());
              const outHeaders: Record<string, string | string[]> = {};
              const setCookies =
                typeof upstream.headers.getSetCookie === "function"
                  ? upstream.headers.getSetCookie()
                  : [];
              upstream.headers.forEach((value, key) => {
                if (
                  key === "content-length" ||
                  key === "transfer-encoding" ||
                  key === "set-cookie"
                ) {
                  return;
                }
                outHeaders[key] = value;
              });
              if (setCookies.length > 0) outHeaders["set-cookie"] = setCookies;
              outHeaders["content-length"] = String(respBuf.length);
              res.writeHead(upstream.status, outHeaders);
              res.end(respBuf);
            };
            void run().catch((err) => {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: String(err) }));
            });
          });
        });
        await new Promise<void>((resolve) => apiProxy!.listen(0, "127.0.0.1", resolve));
        const proxyAddr = apiProxy.address();
        if (proxyAddr === null || typeof proxyAddr === "string") throw new Error("missing proxy");
        const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;

        const requireWeb = createRequire(join(webDir, "package.json"));
        let webLogs = "";
        web = spawn(
          process.execPath,
          [
            requireWeb.resolve("next/dist/bin/next"),
            "dev",
            "--hostname",
            "127.0.0.1",
            "--port",
            String(nextPort),
          ],
          {
            cwd: webDir,
            env: {
              ...process.env,
              NODE_ENV: "development",
              API_PROXY_TARGET: proxyOrigin,
              NEXT_TELEMETRY_DISABLED: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        web.stdout!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        web.stderr!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        await waitFor(async () => {
          if (web!.exitCode !== null) throw new Error(webLogs);
          return fetch(`${nextOrigin}/install/channels`)
            .then((r) => r.ok)
            .catch(() => false);
        }, 120_000);

        const chromeBin = resolveSquirewrightChromeBinary()!;
        const freshProfile = join(home, "clean-real-browser-profile");
        await mkdir(freshProfile, { recursive: true, mode: 0o700 });
        const { stdout: dom } = await execFileAsync(
          chromeBin,
          [
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            `--user-data-dir=${freshProfile}`,
            "--virtual-time-budget=6000",
            "--dump-dom",
            handoff_url,
          ],
          { encoding: "utf8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
        );
        expect(exchangeCount).toBe(1);
        expect(whoamiCount).toBe(0);
        expect(tgLinkSuccess).toBeGreaterThanOrEqual(1);
        expect(dom).toContain("Set up approvals");
        expect(dom).toContain("handoff-chrome@example.test");
        expect(dom).not.toContain("Sign in to continue");
      },
    );

    it(
      "recovers from a concurrent opt-out during /install claim in real Chrome so the CLI receives its session and the opt-out survives",
      { timeout: 120_000 },
      async () => {
        const { buildServer } = await import(`${apiDir}server.ts`);
        const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
          `${apiDir}auth/session.ts`
        );

        const nextPort = await unusedPort();
        const nextOrigin = `http://127.0.0.1:${nextPort}`;
        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        const account = await deps.accountStore.createAccount(
          "claim-optout-chrome@example.test",
          "Claim OptOut User",
        );
        await deps.oauthIdentityStore.create({
          account_id: account.id,
          provider: "google",
          provider_user_id: "google-sub-claim-optout",
          email: "claim-optout-chrome@example.test",
        });
        const { record, jwt } = issueSession({
          account_id: account.id,
          ip: null,
          user_agent: null,
          now: new Date(),
        });
        await deps.sessionStore.insert(record);
        const ownerCookie = `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;

        const app = await buildServer({
          deps,
          installBaseUrl: `${nextOrigin}/install`,
        });
        await app.listen({ host: "127.0.0.1", port: 0 });
        closeApi = async () => {
          app.server.closeAllConnections?.();
          await app.close();
        };
        const apiAddr = app.server.address();
        if (apiAddr === null || typeof apiAddr === "string") throw new Error("missing api addr");
        const apiOrigin = `http://127.0.0.1:${apiAddr.port}`;

        // Initiate two installs:
        //  1) code1 exercises a live concurrent opt-out landing inside recordOnboardingConsent.
        //  2) code2 exercises the browser page itself receiving a 409 revision_conflict
        //     and retrying with the latest revision while omitting preferences.
        const init1 = await app.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          payload: { agent_identity: "claude-code" },
        });
        const code1 = (init1.json() as { setup_code: string }).setup_code;
        const init2 = await app.inject({
          method: "POST",
          url: "/v1/mcp/install/initiate",
          payload: { agent_identity: "claude-code" },
        });
        const code2 = (init2.json() as { setup_code: string }).setup_code;

        const origRecordOnboarding = deps.accountStore.recordOnboardingConsent!.bind(
          deps.accountStore,
        );
        let liveRaceTriggered = false;
        deps.accountStore.recordOnboardingConsent = async (
          accountId: string,
          patch: unknown,
          expectedRevision: number,
        ) => {
          if (!liveRaceTriggered && accountId === account.id) {
            liveRaceTriggered = true;
            const optOutRes = await app.inject({
              method: "PUT",
              url: "/v1/mcp/install/preferences",
              headers: { cookie: ownerCookie },
              payload: { expected_revision: expectedRevision, consent_operator_inbox_otp: false },
            });
            expect(optOutRes.statusCode).toBe(200);
          }
          return origRecordOnboarding(accountId, patch, expectedRevision);
        };

        let code2ConflictInjected = false;
        const code2ClaimBodies: Array<Record<string, unknown>> = [];
        apiProxy = createHttpServer((req, res) => {
          const path = req.url ?? "/";
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = Buffer.concat(chunks);
            const run = async () => {
              if (req.method === "POST" && path === `/v1/mcp/install/${code2}/claim`) {
                const parsedBody = JSON.parse(body.toString("utf8") || "{}") as Record<
                  string,
                  unknown
                >;
                code2ClaimBodies.push(parsedBody);
                if (!code2ConflictInjected) {
                  code2ConflictInjected = true;
                  // Owner opts out of registry on the live API (advancing revision)
                  // and returns 409 revision_conflict to the browser so Chrome must
                  // retry with the newer revision without resubmitting preferences.
                  const currentAcc = await deps.accountStore.findAccountById(account.id);
                  const rev = currentAcc?.preferences_revision ?? 0;
                  const optInThenOut = await app.inject({
                    method: "PUT",
                    url: "/v1/mcp/install/preferences",
                    headers: { cookie: ownerCookie },
                    payload: { expected_revision: rev, registry_enabled: true },
                  });
                  expect(optInThenOut.statusCode).toBe(200);
                  const regOptOut = await app.inject({
                    method: "PUT",
                    url: "/v1/mcp/install/preferences",
                    headers: { cookie: ownerCookie },
                    payload: { expected_revision: rev + 1, registry_enabled: false },
                  });
                  expect(regOptOut.statusCode).toBe(200);
                  const latestPrefs = (regOptOut.json() as { preferences: unknown }).preferences;
                  const conflictBuf = Buffer.from(
                    JSON.stringify({ error: "revision_conflict", preferences: latestPrefs }),
                  );
                  res.writeHead(409, {
                    "content-type": "application/json",
                    "content-length": String(conflictBuf.length),
                  });
                  res.end(conflictBuf);
                  return;
                }
              }
              const headers = new Headers();
              for (const [k, v] of Object.entries(req.headers)) {
                if (v === undefined || k === "host" || k === "content-length") continue;
                headers.set(k, Array.isArray(v) ? v.join(", ") : v);
              }
              if (!headers.has("cookie")) {
                headers.set("cookie", ownerCookie);
              }
              const upstream = await fetch(`${apiOrigin}${path}`, {
                method: req.method ?? "GET",
                headers,
                ...(req.method !== "GET" && req.method !== "HEAD" && body.length > 0
                  ? { body }
                  : {}),
              });
              const respBuf = Buffer.from(await upstream.arrayBuffer());
              const outHeaders: Record<string, string | string[]> = {};
              upstream.headers.forEach((value, key) => {
                if (key === "content-length" || key === "transfer-encoding") return;
                outHeaders[key] = value;
              });
              outHeaders["content-length"] = String(respBuf.length);
              res.writeHead(upstream.status, outHeaders);
              res.end(respBuf);
            };
            void run().catch((err) => {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: String(err) }));
            });
          });
        });
        await new Promise<void>((resolve) => apiProxy!.listen(0, "127.0.0.1", resolve));
        const proxyAddr = apiProxy.address();
        if (proxyAddr === null || typeof proxyAddr === "string") throw new Error("missing proxy");
        const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;

        const requireWeb = createRequire(join(webDir, "package.json"));
        let webLogs = "";
        web = spawn(
          process.execPath,
          [
            requireWeb.resolve("next/dist/bin/next"),
            "dev",
            "--hostname",
            "127.0.0.1",
            "--port",
            String(nextPort),
          ],
          {
            cwd: webDir,
            env: {
              ...process.env,
              NODE_ENV: "development",
              API_PROXY_TARGET: proxyOrigin,
              NEXT_TELEMETRY_DISABLED: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        web.stdout!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        web.stderr!.on("data", (chunk) => {
          webLogs += String(chunk);
        });
        await waitFor(async () => {
          if (web!.exitCode !== null) throw new Error(webLogs);
          return fetch(`${nextOrigin}/install`)
            .then((r) => r.ok)
            .catch(() => false);
        }, 120_000);

        const chromeBin = resolveSquirewrightChromeBinary()!;
        const chromeProfile1 = join(home, "claim-race-chrome-1");
        await mkdir(chromeProfile1, { recursive: true, mode: 0o700 });
        const { stdout: dom1 } = await execFileAsync(
          chromeBin,
          [
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            `--user-data-dir=${chromeProfile1}`,
            "--virtual-time-budget=6000",
            "--dump-dom",
            `${nextOrigin}/install?token=${encodeURIComponent(code1)}&claim=1`,
          ],
          { encoding: "utf8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
        );
        expect(liveRaceTriggered).toBe(true);
        expect(dom1).toContain('data-install-finish="true"');
        expect(dom1).not.toContain("revision_conflict");

        // CLI receives its session token and the surviving inbox OTP opt-out.
        const status1 = await app.inject({
          method: "GET",
          url: `/v1/mcp/install/${code1}/status`,
        });
        expect(status1.statusCode).toBe(200);
        const body1 = status1.json() as {
          status: string;
          agent_session_token: string;
          account_id: string;
          install_preferences: {
            registry_enabled: boolean;
            consent_operator_inbox_otp: boolean;
            revision: number;
          };
        };
        expect(body1.status).toBe("claimed");
        expect(body1.agent_session_token).toMatch(/^mcp_session_/);
        expect(body1.install_preferences).toEqual({
          registry_enabled: false,
          consent_operator_inbox_otp: false,
          revision: 1,
        });

        // Finalize through the real CLI session writer and verify the saved session.
        const origHome = process.env.HOME;
        const origXdg = process.env.XDG_CONFIG_HOME;
        process.env.HOME = home;
        process.env.XDG_CONFIG_HOME = join(home, ".config");
        try {
          const saved1 = await finalizeCeremonyClaim(
            {
              baseSession: {
                api_base_url: apiOrigin,
                saved_at: new Date().toISOString(),
              },
              applyServerPrefs: true,
              agentConfigs: [],
            },
            {
              token: body1.agent_session_token,
              account_id: body1.account_id,
              preferences: body1.install_preferences,
            },
            chromeProfile1,
          );
          expect(saved1.agent_session_token).toBe(body1.agent_session_token);
          expect(saved1.consent_operator_inbox_otp).toBe(false);
          expect(saved1.preferences_revision).toBe(1);
          const stored1 = await (await openSessionStorage()).read(account.id);
          expect(stored1?.agent_session_token).toBe(body1.agent_session_token);
          expect(stored1?.consent_operator_inbox_otp).toBe(false);
          expect(stored1?.preferences_revision).toBe(1);
        } finally {
          if (origHome === undefined) delete process.env.HOME;
          else process.env.HOME = origHome;
          if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
          else process.env.XDG_CONFIG_HOME = origXdg;
        }

        // Now verify Chrome recovering from a wire 409 revision_conflict by
        // retrying /claim with the latest revision and omitting preferences.
        const chromeProfile2 = join(home, "claim-race-chrome-2");
        await mkdir(chromeProfile2, { recursive: true, mode: 0o700 });
        const { stdout: dom2 } = await execFileAsync(
          chromeBin,
          [
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            `--user-data-dir=${chromeProfile2}`,
            "--virtual-time-budget=6000",
            "--dump-dom",
            `${nextOrigin}/install?token=${encodeURIComponent(code2)}&claim=1`,
          ],
          { encoding: "utf8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
        );
        expect(code2ClaimBodies).toHaveLength(2);
        expect(code2ClaimBodies[1]).toMatchObject({
          tos_version: "2026-12",
          consent_captcha_solver: true,
          expected_revision: 3,
        });
        expect(code2ClaimBodies[1]).not.toHaveProperty("consent_operator_inbox_otp");
        expect(code2ClaimBodies[1]).not.toHaveProperty("registry_enabled");
        expect(dom2).toContain('data-install-finish="true"');
        expect(dom2).not.toContain("revision_conflict");

        const status2 = await app.inject({
          method: "GET",
          url: `/v1/mcp/install/${code2}/status`,
        });
        expect(status2.statusCode).toBe(200);
        expect(status2.json()).toMatchObject({
          status: "claimed",
          account_id: account.id,
          install_preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: false,
            revision: 3,
          },
        });
        expect(typeof status2.json().agent_session_token).toBe("string");
        const finalAccount = await deps.accountStore.findAccountById(account.id);
        expect(finalAccount?.consent_inbox_otp).toBe(false);
        expect(finalAccount?.consent_registry_enabled).toBe(false);
        expect(finalAccount?.preferences_revision).toBe(3);
      },
    );
  },
);
