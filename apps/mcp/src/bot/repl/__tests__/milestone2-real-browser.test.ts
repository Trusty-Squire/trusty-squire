import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_EXIT_OK, runReplCli } from "../../../cli/repl-cli.js";
import type { SessionGuard } from "../../../session-guard.js";
import { ReplToolRuntime } from "../../../tools/repl.js";
import {
  installBrokerBrowserCustody,
  resetBrokerBrowserCustodyForTest,
} from "../../broker/custody.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { OperatorBroker } from "../../broker/operator.js";
import { MultiProfileBrokerCustody } from "../../broker/runtime.js";
import { listenBroker } from "../../broker/transport.js";
import { stopOperateShareGateway } from "../../live-share.js";

const MCP_PKG_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DIST_BIN = join(MCP_PKG_ROOT, "dist", "bin.js");

function resolveLocalChromiumExecutable(): string | undefined {
  try {
    const bundled = chromium.executablePath();
    if (existsSync(bundled)) return bundled;
  } catch {
    // Fall through to system browser paths.
  }
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const CHROMIUM_EXECUTABLE = resolveLocalChromiumExecutable();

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
      if (CHROMIUM_EXECUTABLE !== undefined) {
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
      await stopOperateShareGateway().catch(() => undefined);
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
          const builtWork = await spawnCompiledCli([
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
          ]);
          expect(builtWork.exitCode).toBe(CLI_EXIT_OK);
          expect(JSON.parse(builtWork.stdout).value).toEqual({ cookie: "who=work", ls: "work" });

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
  },
);
