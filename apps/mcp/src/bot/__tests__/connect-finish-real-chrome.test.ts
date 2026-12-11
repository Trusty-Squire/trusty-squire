import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseToml } from "smol-toml";
import { openSessionStorage } from "../../session.js";
import {
  BrokerCeremonyHost,
  operatorCeremonyTab,
  pollInstallStatus,
  type CeremonyView,
} from "../broker/ceremony.js";
import {
  installBrokerBrowserCustody,
  resetBrokerBrowserCustodyForTest,
} from "../broker/custody.js";
import { BrokerClientRegistry } from "../broker/daemon.js";
import { listenSharedMcp } from "../broker/mcp-socket.js";
import { sharedMcpSocketPath } from "../broker/mcp-socket-path.js";
import { OperatorBroker, brokerVaultFetchPolicyPath } from "../broker/operator.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { MultiProfileBrokerCustody } from "../broker/runtime.js";
import { brokerBusyStatus } from "../broker/status.js";
import { BrokerClient, listenBroker } from "../broker/transport.js";
import {
  acquireProfileOperationGuard,
  profilePathIdentity,
  readLockHolder,
  type ProfileOperationLease,
} from "../profile.js";
import {
  detectProviderSessionsFromProfile,
  exposeSharedBrokerCeremonyDisplay,
  logoutProvidersThroughSession,
} from "../google-login.js";
import { namedTunnelConfig } from "../remote-login-display.js";
import {
  finalizeCeremonyClaim,
  writeCeremonyAgentConfigs,
} from "../../install/ceremony-finalize.js";
import { resolveSquirewrightChromeBinary, type SquirewrightDriver } from "../driver/index.js";

const TEST_ACCOUNT = "01TESTACCOUNTFINISHPROOF00";
const SESSION_SECRET = "finish-proof-session-secret";
const webDir = fileURLToPath(new URL("../../../../web/", import.meta.url));
const apiDir = fileURLToPath(new URL("../../../../api/src/", import.meta.url));

let web: ChildProcess | undefined;
let closeApi: (() => Promise<void>) | undefined;
let apiProxy: HttpServer | undefined;
let brokerListener: Awaited<ReturnType<typeof listenBroker>> | undefined;
let mcpListener: Awaited<ReturnType<typeof listenSharedMcp>> | undefined;
let operator: OperatorBroker | undefined;
let custody: MultiProfileBrokerCustody | undefined;
let profileElection: ProfileOperationLease | undefined;
let ceremony: BrokerCeremonyHost | undefined;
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

afterEach(async () => {
  await client?.release().catch(() => undefined);
  client = undefined;
  await stopChild(connect);
  connect = undefined;
  await ceremony?.call({ action: "cancel" }).catch(() => undefined);
  ceremony = undefined;
  await mcpListener?.close().catch(() => undefined);
  mcpListener = undefined;
  await brokerListener?.close().catch(() => undefined);
  brokerListener = undefined;
  await operator?.shutdown().catch(() => undefined);
  operator = undefined;
  await custody?.close().catch(() => undefined);
  custody = undefined;
  try {
    profileElection?.release();
  } catch {
    // Best-effort lease release.
  }
  profileElection = undefined;
  resetBrokerBrowserCustodyForTest(undefined);
  await stopChild(web);
  web = undefined;
  if (apiProxy !== undefined) {
    await new Promise<void>((resolve) => {
      apiProxy!.closeAllConnections?.();
      apiProxy!.close(() => resolve());
    });
    apiProxy = undefined;
  }
  await closeApi?.();
  closeApi = undefined;
  vi.unstubAllEnvs();
  if (savedWaylandDisplay !== undefined) process.env.WAYLAND_DISPLAY = savedWaylandDisplay;
  else delete process.env.WAYLAND_DISPLAY;
  await rm(home, { recursive: true, force: true });
});

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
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

function getCeremonyDriver(op: OperatorBroker): SquirewrightDriver {
  const bridges = (
    op as unknown as {
      replBridges: Map<string, { ceremonyDriver?: SquirewrightDriver }>;
    }
  ).replBridges;
  for (const entry of bridges.values()) {
    if (entry.ceremonyDriver !== undefined) return entry.ceremonyDriver;
  }
  throw new Error("Ceremony SquirewrightDriver not found on OperatorBroker");
}

describe.runIf(resolveSquirewrightChromeBinary() !== null)(
  "production install Finish in real Chrome (Squirewright, zero Playwright)",
  () => {
    it(
      "saves the claimed session and closes sign-in after the production Finish button",
      {
        timeout: 180_000,
      },
      async () => {
        const { buildServer } = await import(`${apiDir}server.ts`);
        const { buildInMemoryDeps } = await import(`${apiDir}services/deps.ts`);
        const { issueSession, signSessionJwt, SESSION_COOKIE_NAME } = await import(
          `${apiDir}auth/session.ts`
        );
        const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
        await deps.oauthIdentityStore.create({
          account_id: TEST_ACCOUNT,
          provider: "google",
          provider_user_id: "finish-proof-google",
          email: "finish@example.test",
        });
        const { record, jwt } = issueSession({
          account_id: TEST_ACCOUNT,
          ip: null,
          user_agent: null,
          now: new Date(),
        });
        await deps.sessionStore.insert(record);
        const app = await buildServer({ deps });
        closeApi = () => app.close();
        const apiOrigin = await app.listen({ port: 0, host: "127.0.0.1" });

        const initiate = await fetch(`${apiOrigin}/v1/mcp/install/initiate`, { method: "POST" });
        expect(initiate.status).toBe(201);
        const { setup_code: code } = (await initiate.json()) as { setup_code: string };

        // Local HTTP reverse proxy between Next dev and Fastify to inject the
        // 3x 503 outage on `/v1/mcp/install/${code}/finish` without Playwright.
        let failFinishPosts = false;
        let failedPosts = 0;
        const finishSuffix = `/v1/mcp/install/${encodeURIComponent(code)}/finish`;
        apiProxy = createHttpServer((req, res) => {
          const urlPath = req.url ?? "/";
          if (failFinishPosts && req.method === "POST" && urlPath.startsWith(finishSuffix)) {
            failedPosts += 1;
            req.resume();
            res.writeHead(503, { "content-type": "application/json" });
            res.end('{"error":"temporary outage"}');
            return;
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
            void fetch(`${apiOrigin}${urlPath}`, {
              method: req.method ?? "GET",
              headers,
              ...(body !== undefined && req.method !== "GET" && req.method !== "HEAD"
                ? { body }
                : {}),
              redirect: "manual",
            })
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

        const port = await unusedPort();
        const origin = `http://127.0.0.1:${port}`;
        const requireWeb = createRequire(join(webDir, "package.json"));
        let logs = "";
        web = spawn(
          process.execPath,
          [
            requireWeb.resolve("next/dist/bin/next"),
            "dev",
            "--hostname",
            "127.0.0.1",
            "--port",
            String(port),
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
          logs += String(chunk);
        });
        web.stderr!.on("data", (chunk) => {
          logs += String(chunk);
        });
        await waitFor(async () => {
          if (web!.exitCode !== null) throw new Error(logs);
          return fetch(`${origin}/install`)
            .then((res) => res.ok)
            .catch(() => false);
        }, 120_000);

        const profileDir = join(home, ".trusty-squire", "chrome-profile");
        const socket = join(home, "broker.sock");
        const vncPort = await unusedPort();
        await mkdir(join(home, ".trusty-squire"), { recursive: true, mode: 0o700 });
        await mkdir(profileDir, { recursive: true, mode: 0o700 });

        vi.stubEnv("DISPLAY", "");
        vi.stubEnv("BOT_CDP_ENDPOINT", "");
        vi.stubEnv("XDG_SESSION_TYPE", "x11");
        vi.stubEnv("TRUSTY_SQUIRE_BROKER_UNIT", "");
        vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", profileDir);
        vi.stubEnv("TRUSTY_SQUIRE_BROKER_SOCKET", socket);
        vi.stubEnv("TS_LOGIN_PUBLIC_HOSTNAME", "finish-proof.invalid");
        vi.stubEnv("TS_LOGIN_LOCAL_PORT", String(vncPort));
        vi.stubEnv("UNIVERSAL_BOT_CHANNEL", "chrome");
        vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "");
        vi.stubEnv("XDG_RUNTIME_DIR", join(home, "runtime"));

        // Production broker daemon wiring (SQLite profile election + MultiProfileBrokerCustody +
        // OperatorBroker + BrokerCeremonyHost + Unix socket listener), running real Squirewright
        // Chrome over --remote-debugging-pipe on an owned Xvfb display + real x11vnc/noVNC.
        profileElection = acquireProfileOperationGuard(profileDir);
        custody = new MultiProfileBrokerCustody({
          defaultProfileDir: profileDir,
          preAcquiredProfiles: [profileDir],
        });
        installBrokerBrowserCustody(custody);
        custody.claimProfile(profileDir);
        operator = new OperatorBroker({
          registryBaseUrl: "https://registry.trustysquire.ai",
          defaultProfileDir: profileDir,
          ceremonyJournalPath: join(home, ".trusty-squire", "ceremony-journal.wal.sqlite"),
          vaultFetchPolicyPath: brokerVaultFetchPolicyPath(profileDir),
        });
        let daemonLogs = "";
        ceremony = new BrokerCeremonyHost({
          profileDir,
          openTab: operatorCeremonyTab(operator),
          logoutProviders: logoutProvidersThroughSession,
          expose: async ({
            profileDir: dir,
            callerHasDisplay,
            namedTunnel,
            onExpired,
            windowControl,
          }) =>
            await exposeSharedBrokerCeremonyDisplay(
              dir,
              onExpired,
              windowControl,
              callerHasDisplay,
              namedTunnel ?? namedTunnelConfig(),
            ),
          pollStatus: async (apiBase, setupCode) => await pollInstallStatus(apiBase, setupCode),
          finalize: finalizeCeremonyClaim,
          writeAgentConfigs: writeCeremonyAgentConfigs,
          detectProviders: detectProviderSessionsFromProfile,
          log: (line) => {
            daemonLogs += `${line}\n`;
          },
        });
        const clients = new BrokerClientRegistry();
        brokerListener = await listenBroker(socket, {
          connected: async (principal, params) => {
            clients.admit(principal.clientId, params.probe === true);
            return operator!.connected();
          },
          call: async (principal, method, params, id) => {
            if (clients.counts(principal.clientId)) clients.touch(principal.clientId);
            if (method === "close" && typeof params.sessionId !== "string") {
              return { closed: true };
            }
            if (method === "status") {
              return brokerBusyStatus({
                maintenanceOwned: false,
                ...custody!.custodyStatus(),
                profileHolder: readLockHolder(profilePathIdentity(profileDir)),
              });
            }
            if (method === "ceremony") return await ceremony!.call(params);
            if (method === "open" || method === "close" || method === "rpc" || method === "handoff") {
              return await operator!.call(principal, method, params, id);
            }
            throw new BrokerRefusal("unknown_method", `Unknown broker method: ${method}`);
          },
          abort: (principal, id) => operator!.cancel(principal, id),
          disconnect: async (principal, explicit) => {
            clients.retire(principal.clientId);
            await operator!.disconnect(principal, explicit);
          },
        });
        mcpListener = await listenSharedMcp(operator, sharedMcpSocketPath(home, profileDir));

        client = await BrokerClient.connect(socket);
        const confirmUrl = `${origin}/install?token=${code}&claim=1`;
        const view = await client.call("ceremony", {
          action: "start",
          confirmUrl,
          setupCode: code,
          apiBase: apiOrigin,
          ttlMs: 120_000,
          callerHasDisplay: false,
          finalize: {
            baseSession: {
              api_base_url: apiOrigin,
              saved_at: new Date().toISOString(),
              machine_token: "tsm_finish_proof",
              consent_operator_inbox_otp: true,
            },
            applyServerPrefs: true,
            agentConfigs: [{ target: "codex", profileDir, agentIdentity: "codex" }],
          },
        });
        expect(view, daemonLogs).toMatchObject({
          state: "live",
          browser_location: { kind: "virtual" },
        });
        const evidenceDir = process.env.TS_FINISH_EVIDENCE_DIR;
        const requireMcp = createRequire(import.meta.url);
        let connectOutput = "";
        const connectEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: "test",
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: socket,
          TRUSTY_SQUIRE_API_BASE: apiOrigin,
          DBUS_SESSION_BUS_ADDRESS: "",
          XDG_RUNTIME_DIR: join(home, "runtime"),
        };
        delete connectEnv.TRUSTY_SQUIRE_ACCOUNT_ID;
        connect = spawn(
          process.execPath,
          [
            "--import",
            requireMcp.resolve("tsx"),
            fileURLToPath(new URL("../../bin.ts", import.meta.url)),
            "connect",
            "--target=codex",
            "--json",
          ],
          {
            env: connectEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        connect.stdout!.on("data", (chunk) => {
          connectOutput += String(chunk);
        });
        connect.stderr!.on("data", (chunk) => {
          connectOutput += String(chunk);
        });
        await waitFor(() => connect!.exitCode !== null || connect!.signalCode !== null);
        expect(connect.exitCode, connectOutput).toBe(0);
        const vncUrl = (view as Extract<CeremonyView, { state: "live" }>).browser_location;
        if (vncUrl.kind !== "virtual") throw new Error("missing noVNC URL");
        expect(connectOutput).toContain(vncUrl.url);
        if (evidenceDir) await writeFile(join(evidenceDir, "finish-connect.txt"), connectOutput);

        // Drive the real Squirewright ceremony tab directly via raw CDP (zero Playwright, zero TCP port).
        const driver = getCeremonyDriver(operator);
        const findCeremonyPage = async () =>
          (await driver.listPages()).find((candidate) =>
            candidate.url.includes(`/install?token=${code}`),
          );
        const ceremonyPage = await findCeremonyPage();
        expect(ceremonyPage, daemonLogs).toBeDefined();
        if (ceremonyPage === undefined) throw new Error(daemonLogs);

        const cdpSessionId = driver.getPageCdpSessionId(ceremonyPage.handle);
        await driver.client.send(
          "Network.setCookie",
          {
            name: SESSION_COOKIE_NAME,
            value: signSessionJwt(jwt, SESSION_SECRET),
            url: origin,
          },
          { sessionId: cdpSessionId },
        );
        await driver.navigate(confirmUrl, ceremonyPage.handle);

        await waitFor(async () => (await (await openSessionStorage()).read(TEST_ACCOUNT)) !== null);
        expect(await findCeremonyPage()).toBeDefined();
        const noVncOrigin = `http://127.0.0.1:${vncPort}`;
        expect((await fetch(noVncOrigin)).ok).toBe(true);

        // The foreground client may exit before the person presses Finish. The
        // daemon must retain both the ceremony and the persisted claim on its own.
        await client.release();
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
        expect(
          (await driver.listPages()).filter((candidate) =>
            candidate.url.includes(`/install?token=${code}`),
          ),
        ).toHaveLength(1);

        const activePage = (await findCeremonyPage())!;
        const waitForFinishButton = async () => {
          await waitFor(async () => {
            const p = await findCeremonyPage();
            if (p === undefined) return false;
            return Boolean(
              await driver.evaluate(
                p.handle,
                `(() => {
                  const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Finish");
                  if (!btn || btn.disabled) return false;
                  btn.setAttribute("data-ts-finish-btn", "1");
                  return true;
                })()`,
              ),
            );
          }, 15_000);
        };

        await waitForFinishButton();
        if (evidenceDir) {
          const shot = await driver.screenshot((await findCeremonyPage())!.handle);
          await writeFile(join(evidenceDir, "finish-ready.png"), Buffer.from(shot, "base64"));
        }

        // Simulate a transport outage at the API boundary, using the real wizard
        // and its retry UI. No acknowledgement means no success navigation and
        // no server-side completion; retry must still reach the real route.
        failFinishPosts = true;
        await driver.click(
          { kind: "selector", selector: 'button[data-ts-finish-btn="1"]', method: "click" },
          (await findCeremonyPage())!.handle,
        );

        let retryAlertText = "";
        await waitFor(async () => {
          const p = await findCeremonyPage();
          if (p === undefined) return false;
          const text = await driver.evaluate(
            p.handle,
            `(() => {
              const alerts = [...document.querySelectorAll('[role="alert"]')];
              const match = alerts.find((el) => (el.textContent || "").includes("Please press Finish to retry"));
              return match ? (match.textContent || "") : "";
            })()`,
          );
          if (typeof text === "string" && text.includes("Please press Finish to retry")) {
            retryAlertText = text;
            return true;
          }
          return false;
        }, 30_000);

        expect(retryAlertText).toContain("Please press Finish to retry");
        expect(failedPosts).toBe(3);
        const afterFailurePage = (await findCeremonyPage())!;
        expect(new URL(afterFailurePage.url).pathname).toBe("/install");
        expect(new URL(afterFailurePage.url).searchParams.get("token")).toBe(code);
        expect((await deps.pairingTokenStore.find(code)).finished_at).toBeNull();
        const finishEnabled = await driver.evaluate(
          afterFailurePage.handle,
          `(() => {
            const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "Finish");
            if (!btn) return false;
            btn.setAttribute("data-ts-finish-btn", "1");
            return !btn.disabled;
          })()`,
        );
        expect(finishEnabled).toBe(true);
        if (evidenceDir) {
          const shot = await driver.screenshot(afterFailurePage.handle);
          await writeFile(join(evidenceDir, "finish-retry.png"), Buffer.from(shot, "base64"));
        }

        failFinishPosts = false;
        await driver.click(
          { kind: "selector", selector: 'button[data-ts-finish-btn="1"]', method: "click" },
          afterFailurePage.handle,
        );
        await waitFor(
          async () =>
            !(await driver.listPages()).some((p) => p.handle.pageId === activePage.handle.pageId),
          30_000,
        );
        expect((await client.call("ceremony", { action: "get" })) as CeremonyView).toEqual({
          state: "none",
        });
        await waitFor(async () =>
          fetch(noVncOrigin)
            .then(() => false)
            .catch(() => true),
        );
        expect((await deps.pairingTokenStore.find(code)).finished_at).toBeInstanceOf(Date);
        // The wizard was completed without touching its advanced settings.
        expect(await (await openSessionStorage()).read(TEST_ACCOUNT)).toMatchObject({
          account_id: TEST_ACCOUNT,
          agent_session_token: expect.any(String),
          machine_token: "tsm_finish_proof",
          consent_operator_inbox_otp: true,
        });
        const codex = parseToml(await readFile(join(home, ".codex", "config.toml"), "utf8")) as {
          mcp_servers?: { squire?: { env?: Record<string, string> } };
        };
        expect(codex.mcp_servers?.squire?.env).toMatchObject({
          TRUSTY_SQUIRE_ACCOUNT_ID: TEST_ACCOUNT,
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
        });
        if (evidenceDir)
          await writeFile(
            join(evidenceDir, "finish-result.json"),
            JSON.stringify(
              {
                observedAt: new Date().toISOString(),
                surface:
                  "production broker wiring, Squirewright Chrome, Xvfb/noVNC, Next install wizard and Fastify install route; disposable in-memory account",
                foregroundClientDisconnectedBeforeFinish: true,
                connectExitBeforeClaim: connect.exitCode,
                reused: joined.state === "live" && joined.reused,
                failedFinishPosts: failedPosts,
                retryAlert: retryAlertText,
                serverFinishedAt: (await deps.pairingTokenStore.find(code)).finished_at,
                signInPageClosed: !(await driver.listPages()).some(
                  (p) => p.handle.pageId === activePage.handle.pageId,
                ),
                ceremony: await client.call("ceremony", { action: "get" }),
                noVncReachable: await fetch(noVncOrigin)
                  .then(() => true)
                  .catch(() => false),
                savedAccount: (await (await openSessionStorage()).read(TEST_ACCOUNT))?.account_id,
                codexAccount: codex.mcp_servers?.squire?.env?.TRUSTY_SQUIRE_ACCOUNT_ID,
              },
              null,
              2,
            ),
          );
      },
    );
  },
);
