import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { CLI_EXIT_OK, CLI_EXIT_RUNTIME_ERROR, runReplCli } from "../../../cli/repl-cli.js";
import { openSessionStorage } from "../../../session.js";
import type { SessionGuard } from "../../../session-guard.js";
import { ReplToolRuntime } from "../../../tools/repl.js";
import {
  installBrokerBrowserCustody,
  resetBrokerBrowserCustodyForTest,
} from "../../broker/custody.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BROKER_CAPABILITIES } from "../../broker/protocol.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  MultiProfileBrokerCustody,
  PROFILE_BROKER_OWNER_FILE,
  type ProfileBrokerOwnerMetadata,
} from "../../broker/runtime.js";
import { listenBroker } from "../../broker/transport.js";
import { resolveSquirewrightChromeBinary, SquirewrightDriver } from "../../driver/index.js";
import { createOperatorBrowserMarker, OPERATOR_BROWSER_MARKER_ENV } from "../../browser-launch-marker.js";
import {
  acquireProfileOperationGuard,
  OPERATOR_BROWSER_MARKER_FLAG,
  readLockHolder,
  resolveNamedProfileDir,
  type ProfileOperationLease,
} from "../../profile.js";

const MCP_PKG_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DIST_BIN = join(MCP_PKG_ROOT, "dist", "bin.js");
const CHROMIUM_EXECUTABLE = resolveSquirewrightChromeBinary();

async function listenTestServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/set") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Isolation Fixture</title></head>" +
          "<body><h1 id='heading'>Milestone 2 Fixture</h1>" +
          "<button id='btn'>OK</button></body></html>",
      );
      return;
    }
    if (path === "/login") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Login Fixture</title></head>" +
          "<body><form><input id='user' name='user' /><input id='pass' name='pass' type='password' /></form></body></html>",
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body><h1>Home</h1></body></html>");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

function spawnCompiledCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("exit", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

const testGuard: SessionGuard = {
  bind: async () => ({
    account_id: "acct_m2_real",
    agent_session_token: "tok_m2_real",
    api_base_url: "https://api.m2.test",
    saved_at: new Date().toISOString(),
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "acct_m2_real",
} as unknown as SessionGuard;

function captureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return {
    stream,
    read: () => Buffer.concat(chunks).toString("utf8"),
  };
}

describe.skipIf(!CHROMIUM_EXECUTABLE)(
  "Milestone 2: real Chromium multi-profile isolation, ephemeral contexts, restart recovery, and live page.share",
  () => {
    let workRoot: string;
    let fixtureServer: Server;
    let fixtureOrigin: string;
    let custody: MultiProfileBrokerCustody | undefined;
    let broker: OperatorBroker | undefined;
    let listener: Awaited<ReturnType<typeof listenBroker>> | undefined;
    let forwarder: OperatorForwarder | undefined;
    let replRuntime: ReplToolRuntime | undefined;

    beforeEach(async () => {
      workRoot = mkdtempSync(join(tmpdir(), "ts-m2-real-"));
      if (CHROMIUM_EXECUTABLE !== null) {
        vi.stubEnv("UNIVERSAL_BOT_CHANNEL", "chrome");
        vi.stubEnv("UNIVERSAL_BOT_CHROME_BINARY", CHROMIUM_EXECUTABLE);
      }
      vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", join(workRoot, "default-profile"));
      vi.stubEnv("TRUSTY_SQUIRE_PROFILES_DIR", join(workRoot, "profiles"));
      const srv = await listenTestServer();
      fixtureServer = srv.server;
      fixtureOrigin = srv.origin;
    });

    afterEach(async () => {
      await replRuntime?.closeAll().catch(() => undefined);
      replRuntime = undefined;
      await forwarder?.close().catch(() => undefined);
      forwarder = undefined;
      await listener?.close().catch(() => undefined);
      listener = undefined;
      await broker?.shutdown().catch(() => undefined);
      broker = undefined;
      if (custody !== undefined) {
        await custody.close().catch(() => undefined);
        custody = undefined;
      }
      resetBrokerBrowserCustodyForTest(undefined);
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
      vi.unstubAllEnvs();
      rmSync(workRoot, { recursive: true, force: true });
    });

    it(
      "isolates cookies and localStorage across concurrent personal, work, ephemeral, default, and browser.newContext sessions, persists durable profiles across restart, and runs page.share + stopShare + CLI handoff",
      async () => {
        const defaultProfileDir = join(workRoot, "default-profile");
        const profilesRootDir = join(workRoot, "profiles");
        const socketPath = join(workRoot, "broker.sock");

        custody = new MultiProfileBrokerCustody({
          defaultProfileDir,
          profilesRootDir,
        });
        installBrokerBrowserCustody(custody);

        broker = new OperatorBroker({
          registryBaseUrl: "https://registry.m2.test",
          profilesRootDir,
          shareTunnelFactory: async (port) => ({
            url: `http://127.0.0.1:${port}`,
            close: async () => undefined,
          }),
        });
        const currentBroker = broker;
        listener = await listenBroker(socketPath, {
          connected: () => currentBroker.connected(),
          call: (principal, method, params, id) => currentBroker.call(principal, method, params, id),
          abort: (principal, id) => currentBroker.cancel(principal, id),
          disconnect: (principal, explicit) => currentBroker.disconnect(principal, explicit),
        });

        forwarder = new OperatorForwarder(socketPath, testGuard);
        replRuntime = new ReplToolRuntime(forwarder);

        const fixtureUrl = `${fixtureOrigin}/set`;

        // 1. Concurrent `personal`, `work`, ephemeral, and default (1.2.xx backward-compat) sessions.
        const [personalRes, workRes, ephemeralRes, defaultRes] = await Promise.all([
          replRuntime.execute({
            profile: "personal",
            url: fixtureUrl,
            code: `
              await page.evaluate("document.cookie = 'who=personal; path=/; Max-Age=3600'; localStorage.setItem('bucket', 'personal');");
              return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");
            `,
          }),
          replRuntime.execute({
            profile: "work",
            url: fixtureUrl,
            code: `
              await page.evaluate("document.cookie = 'who=work; path=/; Max-Age=3600'; localStorage.setItem('bucket', 'work');");
              return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");
            `,
          }),
          replRuntime.execute({
            ephemeral: true,
            url: fixtureUrl,
            code: `
              const before = await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");
              await page.evaluate("document.cookie = 'who=ephemeral; path=/; Max-Age=3600'; localStorage.setItem('bucket', 'ephemeral');");
              const after = await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");
              return { before, after };
            `,
          }),
          replRuntime.execute({
            url: fixtureUrl,
            code: `
              await page.evaluate("document.cookie = 'who=default; path=/; Max-Age=3600'; localStorage.setItem('bucket', 'default');");
              return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");
            `,
          }),
        ]);

        expect(personalRes.ok).toBe(true);
        expect(workRes.ok).toBe(true);
        expect(ephemeralRes.ok).toBe(true);
        expect(defaultRes.ok).toBe(true);

        expect(personalRes.value).toEqual({ cookie: "who=personal", ls: "personal" });
        expect(workRes.value).toEqual({ cookie: "who=work", ls: "work" });
        expect(ephemeralRes.value).toEqual({
          before: { cookie: "", ls: null },
          after: { cookie: "who=ephemeral", ls: "ephemeral" },
        });
        expect(defaultRes.value).toEqual({ cookie: "who=default", ls: "default" });

        // Re-read each concurrent session to prove zero cross-profile or cross-context leakage.
        const [rePersonal, reWork, reDefault] = await Promise.all([
          replRuntime.execute({
            sessionId: personalRes.sessionId!,
            code: `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          }),
          replRuntime.execute({
            sessionId: workRes.sessionId!,
            code: `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          }),
          replRuntime.execute({
            sessionId: defaultRes.sessionId!,
            code: `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          }),
        ]);
        expect(rePersonal.value).toEqual({ cookie: "who=personal", ls: "personal" });
        expect(reWork.value).toEqual({ cookie: "who=work", ls: "work" });
        expect(reDefault.value).toEqual({ cookie: "who=default", ls: "default" });

        // 2. `browser.newContext({ ephemeral: true, url })` inside `work` gets clean isolated cookies/localStorage.
        const childCtxRes = await replRuntime.execute({
          sessionId: workRes.sessionId!,
          code: `
            const child = await browser.newContext({ ephemeral: true, url: ${JSON.stringify(fixtureUrl)} });
            const childState = await page.evaluate(
              "({ cookie: document.cookie, ls: localStorage.getItem('bucket') })",
              { contextId: child.contextId, pageId: child.pageId, docGen: child.docGen }
            );
            await browser.closePage(child.pageId);
            return { child, childState };
          `,
        });
        expect(childCtxRes.ok).toBe(true);
        const childPayload = childCtxRes.value as {
          child: { contextId: string; pageId: string; ephemeral: boolean };
          childState: { cookie: string; ls: string | null };
        };
        expect(childPayload.child.ephemeral).toBe(true);
        expect(childPayload.child.contextId).toMatch(/^ctx_/);
        expect(childPayload.childState).toEqual({ cookie: "", ls: null });

        // 3. `page.share` -> real LiveShare viewer 200 OK + typed `needs_owner_action` -> `page.stopShare` -> closed.
        const shareStart = await replRuntime.execute({
          sessionId: workRes.sessionId!,
          code: `return await page.share({ reason: "Solve interactive OAuth challenge" });`,
        });
        expect(shareStart.ok).toBe(true);
        expect(shareStart.status).toBe("needs_owner_action");
        expect(shareStart.needsOwnerAction).toMatchObject({
          status: "needs_owner_action",
          reason: "Solve interactive OAuth challenge",
        });
        const shareUrl = shareStart.needsOwnerAction?.shareUrl;
        expect(typeof shareUrl).toBe("string");
        expect(shareStart.receipts.some((r) => r.status === "needs_owner_action")).toBe(true);

        const viewerResp = await fetch(shareUrl!);
        expect(viewerResp.status).toBe(200);
        const viewerBody = await viewerResp.text();
        expect(viewerBody.toLowerCase()).toContain("html");

        const shareStop = await replRuntime.execute({
          sessionId: workRes.sessionId!,
          code: `return await page.stopShare();`,
        });
        expect(shareStop.ok).toBe(true);
        expect(shareStop.value).toMatchObject({ stopped: true });

        let afterStopAlive = false;
        try {
          const resp = await fetch(shareUrl!);
          afterStopAlive = resp.status === 200;
        } catch {
          afterStopAlive = false;
        }
        expect(afterStopAlive).toBe(false);

        // 4. Start `page.share` and close session WITHOUT `page.stopShare` -> teardown stops share cleanly.
        const shareBeforeClose = await replRuntime.execute({
          sessionId: ephemeralRes.sessionId!,
          code: `return await page.share({ reason: "Verify teardown cleanup" });`,
          close: true,
        });
        expect(shareBeforeClose.ok).toBe(true);
        expect(shareBeforeClose.closed).toBe(true);
        const closedShareUrl = shareBeforeClose.needsOwnerAction!.shareUrl!;
        let closedShareAlive = false;
        try {
          const resp = await fetch(closedShareUrl);
          closedShareAlive = resp.status === 200;
        } catch {
          closedShareAlive = false;
        }
        expect(closedShareAlive).toBe(false);

        // 5. CLI `mcp exec --ephemeral` with `page.share` keeps session alive via handoff (`resumeToken` + `needsOwnerAction`).
        const cliOut = captureStream();
        const cliErr = captureStream();
        const cliCode = await runReplCli(
          [
            "exec",
            "--socket",
            socketPath,
            "--ephemeral",
            "--url",
            fixtureUrl,
            "--json",
            "-e",
            `return await page.share({ reason: "CLI OS passkey handoff" });`,
          ],
          { stdout: cliOut.stream, stderr: cliErr.stream, isTTY: false, guard: testGuard },
        );
        expect(cliCode).toBe(CLI_EXIT_OK);
        const cliPayload = JSON.parse(cliOut.read()) as {
          ok: boolean;
          status: string;
          sessionId: string;
          resumeToken?: string;
          closed: boolean;
          needsOwnerAction?: { status: string; reason: string; shareUrl?: string; receiptId: string };
        };
        expect(cliPayload.ok).toBe(true);
        expect(cliPayload.status).toBe("needs_owner_action");
        expect(cliPayload.closed).toBe(false);
        expect(cliPayload.resumeToken).toBeTruthy();
        expect(cliPayload.needsOwnerAction?.reason).toBe("CLI OS passkey handoff");
        expect(cliPayload.needsOwnerAction?.shareUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);

        const cliCloseOut = captureStream();
        const cliCloseErr = captureStream();
        const cliCloseCode = await runReplCli(
          [
            "exec",
            "--socket",
            socketPath,
            "--session",
            cliPayload.sessionId,
            "--resume-token",
            cliPayload.resumeToken!,
            "--close",
            "--json",
            "-e",
            `return await page.stopShare();`,
          ],
          { stdout: cliCloseOut.stream, stderr: cliCloseErr.stream, isTTY: false, guard: testGuard },
        );
        expect(cliCloseCode).toBe(CLI_EXIT_OK);
        expect(JSON.parse(cliCloseOut.read()).closed).toBe(true);

        // 5b. Exercise the built `dist/bin.js` binary directly against the live broker with `--profile work` and `--ephemeral`.
        if (existsSync(DIST_BIN)) {
          // A different account connected last. The CLI must still use work's binding.
          const storage = await openSessionStorage();
          for (const account_id of ["acct_m2_real", "acct_personal"]) {
            await storage.write({
              account_id,
              agent_session_token: "test-" + account_id,
              api_base_url: "https://api.m2.test",
              saved_at: new Date().toISOString(),
            });
          }
          const workArgs = [
            "exec",
            "--socket",
            socketPath,
            "--profile",
            "work",
            "--url",
            fixtureUrl,
            "--json",
            "-e",
            `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          ];
          const profileEnv = {
            TRUSTY_SQUIRE_PROFILES_DIR: profilesRootDir,
            TRUSTY_SQUIRE_ACCOUNT_ID: "",
          };
          const builtWork = await spawnCompiledCli(workArgs, profileEnv);
          const withStaleAccount = await spawnCompiledCli(workArgs, {
            ...profileEnv,
            TRUSTY_SQUIRE_ACCOUNT_ID: "acct_personal",
          });
          for (const result of [builtWork, withStaleAccount]) {
            expect(result.exitCode, result.stderr || result.stdout).toBe(CLI_EXIT_OK);
            expect(JSON.parse(result.stdout).value).toEqual({ cookie: "who=work", ls: "work" });
          }

          const builtEph = await spawnCompiledCli([
            "exec",
            "--socket",
            socketPath,
            "--ephemeral",
            "--url",
            fixtureUrl,
            "--json",
            "-e",
            `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          ]);
          expect(builtEph.exitCode).toBe(CLI_EXIT_OK);
          expect(JSON.parse(builtEph.stdout).value).toEqual({ cookie: "", ls: null });

          // Compiled CLI: resumable owner-action flow (page.share -> resume -> page.stopShare).
          const builtShare = await spawnCompiledCli([
            "exec",
            "--socket",
            socketPath,
            "--ephemeral",
            "--url",
            fixtureUrl,
            "--json",
            "-e",
            `return await page.share({ reason: "Compiled CLI owner handoff" });`,
          ]);
          expect(builtShare.exitCode).toBe(CLI_EXIT_OK);
          const builtSharePayload = JSON.parse(builtShare.stdout) as {
            ok: boolean;
            status: string;
            sessionId: string;
            resumeToken?: string;
            closed: boolean;
            needsOwnerAction?: { status: string; reason: string; shareUrl?: string };
          };
          expect(builtSharePayload.ok).toBe(true);
          expect(builtSharePayload.status).toBe("needs_owner_action");
          expect(builtSharePayload.closed).toBe(false);
          expect(builtSharePayload.resumeToken).toBeTruthy();
          expect(builtSharePayload.needsOwnerAction?.reason).toBe("Compiled CLI owner handoff");
          expect((await fetch(builtSharePayload.needsOwnerAction!.shareUrl!)).status).toBe(200);

          const builtResumeStop = await spawnCompiledCli([
            "exec",
            "--socket",
            socketPath,
            "--session",
            builtSharePayload.sessionId,
            "--resume-token",
            builtSharePayload.resumeToken!,
            "--close",
            "--json",
            "-e",
            `return await page.stopShare();`,
          ]);
          expect(builtResumeStop.exitCode).toBe(CLI_EXIT_OK);
          const builtResumePayload = JSON.parse(builtResumeStop.stdout) as {
            ok: boolean;
            status?: string;
            resumeToken?: string;
            closed: boolean;
            needsOwnerAction?: unknown;
          };
          expect(builtResumePayload.ok).toBe(true);
          expect(builtResumePayload.closed).toBe(true);
          expect(builtResumePayload.status).toBeUndefined();
          expect(builtResumePayload.resumeToken).toBeUndefined();
          expect(builtResumePayload.needsOwnerAction).toBeUndefined();

          // Compiled CLI: share-then-stop in one turn MUST NOT trigger handoff from the earlier share receipt.
          const builtShareThenStop = await spawnCompiledCli([
            "exec",
            "--socket",
            socketPath,
            "--ephemeral",
            "--url",
            fixtureUrl,
            "--json",
            "-e",
            `const s = await page.share({ reason: "Temporary share" }); await page.stopShare(); return s;`,
          ]);
          expect(builtShareThenStop.exitCode).toBe(CLI_EXIT_OK);
          const builtShareStopPayload = JSON.parse(builtShareThenStop.stdout) as {
            ok: boolean;
            status?: string;
            resumeToken?: string;
            closed: boolean;
            needsOwnerAction?: unknown;
          };
          expect(builtShareStopPayload.ok).toBe(true);
          expect(builtShareStopPayload.closed).toBe(true);
          expect(builtShareStopPayload.status).toBeUndefined();
          expect(builtShareStopPayload.resumeToken).toBeUndefined();
          expect(builtShareStopPayload.needsOwnerAction).toBeUndefined();
        }

        // 6. Close remaining sessions & shut down custody, then verify durable `personal` profile survives broker restart.
        await replRuntime.execute({
          sessionId: personalRes.sessionId!,
          code: "return true;",
          close: true,
        });
        await replRuntime.execute({
          sessionId: workRes.sessionId!,
          code: "return true;",
          close: true,
        });
        await replRuntime.execute({
          sessionId: defaultRes.sessionId!,
          code: "return true;",
          close: true,
        });
        await replRuntime.closeAll();
        await forwarder.close();
        await listener.close();
        await broker.shutdown();
        expect(await custody.close()).toBe(true);
        resetBrokerBrowserCustodyForTest(undefined);

        const restartedSocket = join(workRoot, "broker-restarted.sock");
        custody = new MultiProfileBrokerCustody({
          defaultProfileDir,
          profilesRootDir,
        });
        installBrokerBrowserCustody(custody);
        broker = new OperatorBroker({
          registryBaseUrl: "https://registry.m2.test",
          profilesRootDir,
        });
        const restartedBroker = broker;
        listener = await listenBroker(restartedSocket, {
          connected: () => restartedBroker.connected(),
          call: (principal, method, params, id) =>
            restartedBroker.call(principal, method, params, id),
          abort: (principal, id) => restartedBroker.cancel(principal, id),
          disconnect: (principal, explicit) => restartedBroker.disconnect(principal, explicit),
        });
        forwarder = new OperatorForwarder(restartedSocket, testGuard);
        replRuntime = new ReplToolRuntime(forwarder);

        const afterRestart = await replRuntime.execute({
          profile: "personal",
          url: fixtureUrl,
          code: `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          close: true,
        });
        expect(afterRestart.ok).toBe(true);
        expect(afterRestart.value).toEqual({ cookie: "who=personal", ls: "personal" });

        const freshEphemeral = await replRuntime.execute({
          ephemeral: true,
          url: fixtureUrl,
          code: `return await page.evaluate("({ cookie: document.cookie, ls: localStorage.getItem('bucket') })");`,
          close: true,
        });
        expect(freshEphemeral.ok).toBe(true);
        expect(freshEphemeral.value).toEqual({ cookie: "", ls: null });
      },
      120_000,
    );

    it(
      "recovers a named profile after a simulated broker crash with live Chrome, while refusing a live foreign Chrome with profile_busy",
      async () => {
        const defaultProfileDir = join(workRoot, "default-profile");
        const profilesRootDir = join(workRoot, "profiles");
        const capturedLeases: ProfileOperationLease[] = [];

        const launchSquirewrightCell = (profileDir: string) =>
          custody!.acquireExternalCell<SquirewrightDriver>({
            profileDir,
            background: true,
            launch: async ({ launchMarker, onProcessSpawned, onSpawned }) => {
              const sw = await SquirewrightDriver.launch({
                profileDir,
                headless: true,
                background: true,
                launchMarker,
                onProcessSpawned,
                onChromeSpawned: onSpawned,
                humanize: false,
              });
              return {
                driver: sw,
                proxyKey: null,
                isClosed: () => sw.client.isClosed,
                isProcessExited: () => sw.isProcessExited,
                chromeIdentity: () => sw.chromeIdentity,
                close: () => sw.close(),
              };
            },
          });

        // 1. Launch real Chrome on `crash-recovery` through MultiProfileBrokerCustody.
        const crashedCustody = new MultiProfileBrokerCustody({
          defaultProfileDir,
          profilesRootDir,
          acquireProfileLease: (dir) => {
            const lease = acquireProfileOperationGuard(dir);
            capturedLeases.push(lease);
            return lease;
          },
        });
        const crashProfileDir = resolveNamedProfileDir("crash-recovery", { profilesRootDir });
        await crashedCustody.acquireExternalCell<SquirewrightDriver>({
          profileDir: crashProfileDir,
          background: true,
          launch: async ({ launchMarker, onProcessSpawned, onSpawned }) => {
            const sw = await SquirewrightDriver.launch({
              profileDir: crashProfileDir,
              headless: true,
              background: true,
              launchMarker,
              onProcessSpawned,
              onChromeSpawned: onSpawned,
              humanize: false,
            });
            return {
              driver: sw,
              proxyKey: null,
              isClosed: () => sw.client.isClosed,
              isProcessExited: () => sw.isProcessExited,
              chromeIdentity: () => sw.chromeIdentity,
              close: () => sw.close(),
            };
          },
        });
        const ownerFile = join(crashProfileDir, PROFILE_BROKER_OWNER_FILE);
        expect(existsSync(ownerFile)).toBe(true);
        const recorded = JSON.parse(readFileSync(ownerFile, "utf8")) as ProfileBrokerOwnerMetadata;
        expect(recorded.chrome).toBeDefined();
        expect(typeof recorded.chrome?.pid).toBe("number");
        expect(recorded.chrome!.pid).toBeGreaterThan(0);

        // Simulate broker crash with Chrome STILL ALIVE:
        // Release the SQLite OS lease (as the OS kernel does on broker crash) without closing Chrome,
        // and stamp a dead broker PID in owner metadata while preserving Chrome's verified live identity.
        for (const lease of capturedLeases) lease.release();
        writeFileSync(
          ownerFile,
          JSON.stringify({
            ...recorded,
            host: hostname(),
            pid: 2147483640,
            start_time: "99999999",
          }),
        );

        // 2. Fresh custody reopens `crash-recovery`: MUST fence surviving Chrome, wait for exit, and reopen cleanly.
        custody = new MultiProfileBrokerCustody({
          defaultProfileDir,
          profilesRootDir,
        });
        const recovered = await launchSquirewrightCell(crashProfileDir);
        expect(recovered.driver.client.isClosed).toBe(false);
        const page = await recovered.driver.currentPage();
        await recovered.driver.navigate(`${fixtureOrigin}/set`, page.handle);
        expect((await recovered.driver.currentPage()).url).toContain("/set");
        const recoveredMeta = JSON.parse(
          readFileSync(ownerFile, "utf8"),
        ) as ProfileBrokerOwnerMetadata;
        expect(recoveredMeta.chrome?.pid).toBeDefined();
        expect(recoveredMeta.chrome!.pid).not.toBe(recorded.chrome!.pid);
        await recovered.release();

        // 3. Live foreign Chrome (no matching stale broker metadata) MUST be refused with `profile_busy`.
        const foreignDir = join(profilesRootDir, "foreign-live");
        mkdirSync(foreignDir, { recursive: true });
        const foreignBrowser = spawn(
          CHROMIUM_EXECUTABLE!,
          [
            `--user-data-dir=${foreignDir}`,
            "--headless=new",
            "--no-sandbox",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "about:blank",
          ],
          { stdio: "ignore" },
        );
        try {
          const deadline = Date.now() + 10_000;
          let holder = readLockHolder(foreignDir);
          while ((holder === null || holder.stale) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            holder = readLockHolder(foreignDir);
          }
          expect(holder).not.toBeNull();
          expect(holder!.stale).toBe(false);

          await expect(launchSquirewrightCell(foreignDir)).rejects.toMatchObject({
            code: "profile_busy",
          });
        } finally {
          foreignBrowser.kill("SIGKILL");
          await new Promise<void>((resolveExit) => {
            foreignBrowser.once("exit", () => resolveExit());
            setTimeout(resolveExit, 2_000);
          });
        }

        // 4. Crash DURING Chrome startup BEFORE `chrome` PID was recorded (only `launch_marker` persisted):
        //    fresh custody MUST recognize the marked Chrome via its launch marker, fence it, and reopen cleanly.
        const startupCrashDir = join(profilesRootDir, "startup-crash");
        mkdirSync(startupCrashDir, { recursive: true });
        const crashMarker = createOperatorBrowserMarker();
        writeFileSync(
          join(startupCrashDir, PROFILE_BROKER_OWNER_FILE),
          JSON.stringify({
            version: 1,
            host: hostname(),
            pid: 2147483640,
            start_time: "99999999",
            launch_marker: crashMarker,
            updated_at: new Date().toISOString(),
          }),
        );
        const midStartChrome = spawn(
          CHROMIUM_EXECUTABLE!,
          [
            `--user-data-dir=${startupCrashDir}`,
            `${OPERATOR_BROWSER_MARKER_FLAG}${crashMarker}`,
            "--headless=new",
            "--no-sandbox",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "about:blank",
          ],
          {
            env: { ...process.env, [OPERATOR_BROWSER_MARKER_ENV]: crashMarker },
            stdio: "ignore",
          },
        );
        try {
          const lockDeadline = Date.now() + 10_000;
          let lockHolder = readLockHolder(startupCrashDir);
          while ((lockHolder === null || lockHolder.stale) && Date.now() < lockDeadline) {
            await new Promise((r) => setTimeout(r, 50));
            lockHolder = readLockHolder(startupCrashDir);
          }
          expect(lockHolder).not.toBeNull();
          expect(lockHolder!.stale).toBe(false);

          const recoveredMidStart = await launchSquirewrightCell(startupCrashDir);
          expect(recoveredMidStart.driver.client.isClosed).toBe(false);
          await recoveredMidStart.release();
        } finally {
          try {
            midStartChrome.kill("SIGKILL");
          } catch {
            // Already fenced and exited.
          }
        }
      },
      60_000,
    );

    it(
      "ends an active live-share viewer before ceremony secret fill, releases pins on tunnel loss, and preserves broker open owner-action refusal in compiled CLI",
      async () => {
        const defaultProfileDir = join(workRoot, "default-profile");
        const profilesRootDir = join(workRoot, "profiles");
        const socketPath = join(workRoot, "broker-share.sock");

        let tunnelAlive = true;
        custody = new MultiProfileBrokerCustody({
          defaultProfileDir,
          profilesRootDir,
        });
        installBrokerBrowserCustody(custody);

        broker = new OperatorBroker({
          registryBaseUrl: "https://registry.m2.test",
          profilesRootDir,
          shareTunnelFactory: async (port) => ({
            url: `http://127.0.0.1:${port}`,
            alive: () => tunnelAlive,
            close: async () => undefined,
          }),
          replVaultProviderFactory: () => ({
            list: async () => [],
            cards: async () => [],
            resolveLoginSecret: async () => ({
              username: "alice@example.com",
              password: "super-secret-password",
            }),
            resolveOtpSecret: async () => null,
            resolveCardSecret: async () => null,
          }),
        });
        const currentBroker = broker;
        listener = await listenBroker(socketPath, {
          connected: () => currentBroker.connected(),
          call: (principal, method, params, id) => currentBroker.call(principal, method, params, id),
          abort: (principal, id) => currentBroker.cancel(principal, id),
          disconnect: (principal, explicit) => currentBroker.disconnect(principal, explicit),
        });

        forwarder = new OperatorForwarder(socketPath, testGuard);
        replRuntime = new ReplToolRuntime(forwarder);

        // 1. Open session on /login, start page.share, connect real WebSocket viewer via
        //    ShareGateway's single-use cookie + Origin handshake, verify same-session vault.login
        //    refuses fail-closed during human takeover, and verify an exclusive ceremony on
        //    another session immediately closes the active viewer before secret fill.
        const loginUrl = `${fixtureOrigin}/login`;
        const opened = await replRuntime.execute({
          ephemeral: true,
          url: loginUrl,
          code: `return await page.share({ reason: "Viewer connected before login ceremony" });`,
        });
        expect(opened.ok).toBe(true);
        const shareUrl = opened.needsOwnerAction!.shareUrl!;
        const ticketRes = await fetch(shareUrl);
        expect(ticketRes.status).toBe(200);
        const shareCookie = (ticketRes.headers.get("set-cookie") ?? "").split(";")[0]!;
        expect(shareCookie).toContain("ts_share_session=");
        expect((await fetch(shareUrl)).status).toBe(410);

        const wsUrl = shareUrl.replace(/^http:/, "ws:") + "stream";
        const viewer = new WebSocket(wsUrl, {
          headers: {
            cookie: shareCookie,
            origin: new URL(shareUrl).origin,
          },
        });
        let viewerClosed = false;
        const viewerClosedPromise = new Promise<void>((resolveClose) => {
          viewer.once("close", () => {
            viewerClosed = true;
            resolveClose();
          });
        });
        await new Promise<void>((resolveOpen, rejectOpen) => {
          viewer.once("open", () => resolveOpen());
          viewer.once("error", rejectOpen);
        });
        // Wait for initial control message from LiveShare.
        await new Promise<void>((resolveMsg) => {
          viewer.once("message", () => resolveMsg());
        });

        // Same-session vault.login during active human takeover MUST refuse fail-closed.
        const sameSessionLogin = await replRuntime.execute({
          sessionId: opened.sessionId!,
          code: `
            const h = await page.handle();
            return await vault.login({
              contextId: h.contextId,
              pageId: h.pageId,
              docGen: h.docGen,
              credentialId: "cred_login",
              topOrigin: ${JSON.stringify(fixtureOrigin)},
              fields: {
                usernameTarget: { kind: "selector", selector: "#user" },
                passwordTarget: { kind: "selector", selector: "#pass" },
              },
            });
          `,
        });
        expect(sameSessionLogin.ok).toBe(false);
        expect(sameSessionLogin.error?.code).toBe("human_control_active");
        expect(viewerClosed).toBe(false);

        // Start a secret-bearing vault.login ceremony on another session: broker-wide
        // ceremonyGate MUST end the active live-share viewer before secret fill!
        const loginTurn = await replRuntime.execute({
          ephemeral: true,
          url: loginUrl,
          code: `
            const h = await page.handle();
            const res = await vault.login({
              contextId: h.contextId,
              pageId: h.pageId,
              docGen: h.docGen,
              credentialId: "cred_login",
              topOrigin: ${JSON.stringify(fixtureOrigin)},
              fields: {
                usernameTarget: { kind: "selector", selector: "#user" },
                passwordTarget: { kind: "selector", selector: "#pass" },
              },
            });
            return res;
          `,
          close: true,
        });
        expect(loginTurn.ok).toBe(true);
        await Promise.race([
          viewerClosedPromise,
          new Promise<void>((r) => setTimeout(r, 3_000)),
        ]);
        expect(viewerClosed).toBe(true);
        await replRuntime.execute({
          sessionId: opened.sessionId!,
          code: "return true;",
          close: true,
        });

        // 2. Tunnel loss on an ephemeral session releases the share pin so idle expiry reaps the broker session.
        tunnelAlive = true;
        const principal = { agentId: "agent_tunnel_loss", clientId: "client_tunnel_loss" };
        const ephOpen = await currentBroker.open(
          principal,
          {
            serviceUrl: `${fixtureOrigin}/set`,
            initialObservation: "drive",
            ephemeral: true,
            ephemeralIdleTtlMs: 250,
            background: true,
          },
          "req_tunnel_open",
        );
        expect(ephOpen.sessionId).toBeTruthy();
        const shareRpc = await currentBroker.rpc(
          principal,
          {
            rpcVersion: 1,
            sessionId: ephOpen.sessionId!,
            method: "page.share",
            params: { reason: "Tunnel loss test" },
          },
          "req_tunnel_share",
        );
        expect(shareRpc.ok).toBe(true);
        // Wait past idle TTL while tunnel is alive -> session MUST remain open!
        await new Promise((r) => setTimeout(r, 450));
        expect(currentBroker.authority.inventory().sessions).toBe(1);

        // Simulate tunnel loss -> LiveShare detects dead tunnel (250ms poll), stops, unpins, and reaper tears down session!
        tunnelAlive = false;
        const reapDeadline = Date.now() + 3_000;
        while (currentBroker.authority.inventory().sessions > 0 && Date.now() < reapDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(currentBroker.authority.inventory().sessions).toBe(0);

        // 3. Compiled CLI: tunnel dies BEFORE turn completes -> exec MUST NOT report needs_owner_action,
        //    MUST NOT return a resumeToken, and MUST close the session cleanly!
        if (existsSync(DIST_BIN)) {
          const dyingTunnelSocket = join(workRoot, "broker-dying-tunnel.sock");
          let dyingTunnelAlive = true;
          let dyingTunnelLaunches = 0;
          const dyingBroker = new OperatorBroker({
            registryBaseUrl: "https://registry.m2.test",
            profilesRootDir,
            shareTunnelFactory: async (port) => {
              dyingTunnelLaunches += 1;
              if (dyingTunnelLaunches > 1) {
                throw new Error("tunnel_recovery_unavailable");
              }
              dyingTunnelAlive = true;
              setTimeout(() => {
                dyingTunnelAlive = false;
              }, 80);
              return {
                url: `http://127.0.0.1:${port}`,
                alive: () => dyingTunnelAlive,
                close: async () => undefined,
              };
            },
          });
          const dyingListener = await listenBroker(dyingTunnelSocket, {
            connected: () => dyingBroker.connected(),
            call: (p, m, params, id) => dyingBroker.call(p, m, params, id),
            abort: (p, id) => dyingBroker.cancel(p, id),
            disconnect: (p, explicit) => dyingBroker.disconnect(p, explicit),
          });
          try {
            const endedShareCli = await spawnCompiledCli([
              "exec",
              "--socket",
              dyingTunnelSocket,
              "--ephemeral",
              "--url",
              `${fixtureOrigin}/set`,
              "--json",
              "-e",
              `await page.share({ reason: "Tunnel dies mid-turn" }); await new Promise((r) => setTimeout(r, 250)); return "finished";`,
            ]);
            expect(endedShareCli.exitCode).toBe(CLI_EXIT_OK);
            const endedPayload = JSON.parse(endedShareCli.stdout) as {
              ok: boolean;
              value: string;
              status?: string;
              resumeToken?: string;
              closed: boolean;
              needsOwnerAction?: unknown;
            };
            expect(endedPayload.ok).toBe(true);
            expect(endedPayload.value).toBe("finished");
            expect(endedPayload.closed).toBe(true);
            expect(endedPayload.status).toBeUndefined();
            expect(endedPayload.resumeToken).toBeUndefined();
            expect(endedPayload.needsOwnerAction).toBeUndefined();
            expect(dyingBroker.authority.inventory().sessions).toBe(0);
          } finally {
            await dyingListener.close();
            await dyingBroker.shutdown();
          }

          // 3b. Compiled CLI with real Chrome: tunnel dies AND ephemeral session expires BEFORE the turn completes!
          //     CLI MUST treat `stale_lease` on shareStatus as terminal, clear needs_owner_action, skip handoff,
          //     and report `sessionExpired: true` + `closed: true` with exit code 0!
          const expiringCustody = new MultiProfileBrokerCustody({
            defaultProfileDir: join(workRoot, "expiring-default"),
            profilesRootDir: join(workRoot, "expiring-profiles"),
            defaultEphemeralIdleTtlMs: 180,
          });
          resetBrokerBrowserCustodyForTest(expiringCustody);
          const expiringSocket = join(workRoot, "broker-expiring-share.sock");
          let expiringTunnelAlive = true;
          let expiringTunnelLaunches = 0;
          const expiringBroker = new OperatorBroker({
            registryBaseUrl: "https://registry.m2.test",
            profilesRootDir: join(workRoot, "expiring-profiles"),
            shareTunnelFactory: async (port) => {
              expiringTunnelLaunches += 1;
              if (expiringTunnelLaunches > 1) {
                throw new Error("tunnel_recovery_unavailable");
              }
              expiringTunnelAlive = true;
              setTimeout(() => {
                expiringTunnelAlive = false;
              }, 60);
              return {
                url: `http://127.0.0.1:${port}`,
                alive: () => expiringTunnelAlive,
                close: async () => undefined,
              };
            },
          });
          const expiringListener = await listenBroker(expiringSocket, {
            connected: () => expiringBroker.connected(),
            call: (p, m, params, id) => expiringBroker.call(p, m, params, id),
            abort: (p, id) => expiringBroker.cancel(p, id),
            disconnect: (p, explicit) => expiringBroker.disconnect(p, explicit),
          });
          try {
            const expiredShareCli = await spawnCompiledCli([
              "exec",
              "--socket",
              expiringSocket,
              "--ephemeral",
              "--url",
              `${fixtureOrigin}/set`,
              "--json",
              "-e",
              `await page.share({ reason: "Expires before turn ends" }); await new Promise((r) => setTimeout(r, 700)); return "finished_after_expiry";`,
            ]);
            expect(expiredShareCli.exitCode).toBe(CLI_EXIT_OK);
            const expiredPayload = JSON.parse(expiredShareCli.stdout) as {
              ok: boolean;
              value: string;
              status?: string;
              resumeToken?: string;
              handoffError?: unknown;
              closed: boolean;
              sessionExpired?: boolean;
              needsOwnerAction?: unknown;
            };
            expect(expiredPayload.ok).toBe(true);
            expect(expiredPayload.value).toBe("finished_after_expiry");
            expect(expiredPayload.closed).toBe(true);
            expect(expiredPayload.sessionExpired).toBe(true);
            expect(expiredPayload.status).toBeUndefined();
            expect(expiredPayload.resumeToken).toBeUndefined();
            expect(expiredPayload.handoffError).toBeUndefined();
            expect(expiredPayload.needsOwnerAction).toBeUndefined();
            expect(expiringBroker.authority.inventory().sessions).toBe(0);
          } finally {
            await expiringListener.close();
            await expiringBroker.shutdown();
            await expiringCustody.close().catch(() => undefined);
            resetBrokerBrowserCustodyForTest(custody);
          }

          // 4. Compiled CLI preserves broker typed owner-action refusal on open (`google_session`, NOT generic `needs_user`).
          const wallSocket = join(workRoot, "broker-wall.sock");
          const wallListener = await listenBroker(wallSocket, {
            connected: () => ({ capabilities: BROKER_CAPABILITIES }),
            call: async (_p, method) => {
              if (method === "open") {
                return {
                  observation: {
                    session_id: "sess_google_wall",
                    needs_user: {
                      wall: "google_session",
                      message: "Sign in to Google to continue",
                      resume: "connect",
                    },
                  },
                };
              }
              throw new BrokerRefusal("unknown_method", method);
            },
            abort: () => false,
            disconnect: async () => undefined,
          });
          try {
            const wallOut = await spawnCompiledCli([
              "exec",
              "--socket",
              wallSocket,
              "--url",
              "https://example.com",
              "--json",
              "-e",
              "return 1;",
            ]);
            expect(wallOut.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
            const wallPayload = JSON.parse(wallOut.stdout) as {
              ok: boolean;
              status: string;
              error: { code: string; message: string };
              needsOwnerAction: { status: string; reason: string; receiptId: string };
            };
            expect(wallPayload.ok).toBe(false);
            expect(wallPayload.status).toBe("needs_owner_action");
            expect(wallPayload.error).toEqual({
              code: "google_session",
              message: "Sign in to Google to continue",
            });
            expect(wallPayload.needsOwnerAction).toEqual({
              status: "needs_owner_action",
              reason: "Sign in to Google to continue",
              receiptId: "sess_google_wall",
            });
          } finally {
            await wallListener.close();
          }
        }
      },
      60_000,
    );
  },
);
