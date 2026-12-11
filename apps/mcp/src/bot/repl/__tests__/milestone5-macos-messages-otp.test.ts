import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type ClickMethod,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type PageCapture,
  type ReplDriverBackend,
} from "../../driver/types.js";
import { BrokerAuthority, type BrokerPrincipal } from "../../broker/authority.js";
import { OperatorBroker } from "../../broker/operator.js";
import { loadBetterSqlite3 } from "../../sqlite-native.js";
import {
  APPLE_COREDATA_EPOCH_MS,
  MACOS_MESSAGES_OTP_DB_PATH_ENV,
  MACOS_MESSAGES_OTP_OPT_IN_ENV,
  MacOsMessagesOtpError,
  MacOsMessagesOtpHelper,
  SqliteOtpLedger,
  extractOtpFromMessageText,
  extractTextFromAttributedBody,
  hashOtpCode,
  isMessagesPermissionError,
  normalizeAppleCoreDataTimestampMs,
  toAppleCoreDataNanoseconds,
  toAppleCoreDataSeconds,
} from "../../otp/index.js";
import { ReplBrokerBridge, ReplWorkerHost } from "../index.js";

const LOGIN_ORIGIN = "https://login.acme-cloud.example";
const PRINCIPAL: BrokerPrincipal = { clientId: "client-m5", agentId: "agent-m5" };

/**
 * Construct a realistic macOS Ventura/Sonoma/Sequoia `NSArchiver` (`streamtyped`)
 * `attributedBody` binary blob encoding `text` inside `NSAttributedString` -> `NSString`.
 */
function buildMacOsAttributedBodyBlob(text: string): Buffer {
  const utf8 = Buffer.from(text, "utf8");
  const header = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped", "ascii"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString", "ascii"),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from("NSObject", "ascii"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString", "ascii"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]), // `\x01+` typedstream UTF-8 string marker
  ]);

  let lengthPrefix: Buffer;
  if (utf8.byteLength < 0x80) {
    lengthPrefix = Buffer.from([utf8.byteLength]);
  } else if (utf8.byteLength <= 0xffff) {
    lengthPrefix = Buffer.allocUnsafe(3);
    lengthPrefix[0] = 0x81;
    lengthPrefix.writeUInt16LE(utf8.byteLength, 1);
  } else {
    lengthPrefix = Buffer.allocUnsafe(5);
    lengthPrefix[0] = 0x82;
    lengthPrefix.writeUInt32LE(utf8.byteLength, 1);
  }

  const trailer = Buffer.concat([
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x0a, 0x92, 0x84, 0x84, 0x84, 0x0c]),
    Buffer.from("NSDictionary", "ascii"),
    Buffer.from([0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96, 0x1d]),
    Buffer.from("__kIMMessagePartAttributeName", "ascii"),
    Buffer.from([0x86, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSNumber", "ascii"),
    Buffer.from([0x00, 0x84, 0x84, 0x07]),
    Buffer.from("NSValue", "ascii"),
    Buffer.from([0x00, 0x94, 0x84, 0x01, 0x2a, 0x84, 0x99, 0x99, 0x00, 0x86, 0x86, 0x86]),
  ]);

  return Buffer.concat([header, lengthPrefix, utf8, trailer]);
}

interface ChatDbFixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly writer: Database.Database;
  insertMessage(opts: {
    sender: string;
    displayName?: string | null;
    text?: string | null;
    attributedBody?: Buffer | null;
    receivedAtMs: number;
    timestampScale?: "ns" | "s";
    isFromMe?: number;
    associatedMessageType?: number;
    service?: string;
    guid?: string;
  }): number;
  close(): void;
}

/**
 * Create a real WAL-mode SQLite fixture matching the macOS Messages `chat.db`
 * schema (`handle`, `message`, `chat`, `chat_message_join`).
 *
 * Disables automatic WAL checkpointing on the writer (`wal_autocheckpoint = 0`)
 * so newly inserted SMS rows remain live in `chat.db-wal`, proving our helper
 * reads uncheckpointed live WAL frames directly!
 */
function createMacOsChatDbFixture(): ChatDbFixture {
  const dir = mkdtempSync(join(tmpdir(), "squire-m5-chatdb-"));
  const dbPath = join(dir, "chat.db");
  const Sqlite = loadBetterSqlite3();
  const writer = new Sqlite(dbPath);
  writer.pragma("journal_mode = WAL");
  writer.pragma("synchronous = NORMAL");
  writer.pragma("wal_autocheckpoint = 0");

  writer.exec(`
    CREATE TABLE handle (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      service TEXT DEFAULT 'SMS'
    );
    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT UNIQUE,
      chat_identifier TEXT,
      display_name TEXT,
      service_name TEXT DEFAULT 'SMS'
    );
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT UNIQUE NOT NULL,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER DEFAULT 0,
      date INTEGER NOT NULL,
      is_from_me INTEGER DEFAULT 0,
      service TEXT DEFAULT 'SMS',
      associated_message_type INTEGER DEFAULT 0
    );
    CREATE TABLE chat_message_join (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    );
  `);

  let seq = 0;
  const handleCache = new Map<string, number>();
  const chatCache = new Map<string, number>();

  const insertHandle = writer.prepare("INSERT INTO handle (id, service) VALUES (?, ?)");
  const insertChat = writer.prepare(
    "INSERT INTO chat (guid, chat_identifier, display_name, service_name) VALUES (?, ?, ?, ?)",
  );
  const insertMsg = writer.prepare(
    `INSERT INTO message (guid, text, attributedBody, handle_id, date, is_from_me, service, associated_message_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertJoin = writer.prepare(
    "INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)",
  );

  return {
    dir,
    dbPath,
    writer,
    insertMessage(opts) {
      seq += 1;
      const service = opts.service ?? "SMS";
      const handleKey = `${service}:${opts.sender}`;
      let handleId = handleCache.get(handleKey);
      if (handleId === undefined) {
        const res = insertHandle.run(opts.sender, service);
        handleId = Number(res.lastInsertRowid);
        handleCache.set(handleKey, handleId);
      }
      const chatKey = `${service}:${opts.sender}:${opts.displayName ?? ""}`;
      let chatId = chatCache.get(chatKey);
      if (chatId === undefined) {
        const res = insertChat.run(
          `${service};-;${opts.sender};${String(seq)}`,
          opts.sender,
          opts.displayName ?? null,
          service,
        );
        chatId = Number(res.lastInsertRowid);
        chatCache.set(chatKey, chatId);
      }

      const rawDate =
        opts.timestampScale === "s"
          ? toAppleCoreDataSeconds(opts.receivedAtMs)
          : toAppleCoreDataNanoseconds(opts.receivedAtMs);
      const guid = opts.guid ?? `p:0/msg-${String(seq)}`;
      const msgRes = insertMsg.run(
        guid,
        opts.text ?? null,
        opts.attributedBody ?? null,
        handleId,
        rawDate,
        opts.isFromMe ?? 0,
        service,
        opts.associatedMessageType ?? 0,
      );
      const rowId = Number(msgRes.lastInsertRowid);
      insertJoin.run(chatId, rowId);
      return rowId;
    },
    close() {
      if (writer.open) {
        try {
          writer.pragma("locking_mode = NORMAL");
        } catch {
          // ignore
        }
        writer.close();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

class OtpRecordingDriver implements ReplDriverBackend {
  readonly contextId = asOpaqueContextId("ctx_m5_0");
  readonly pageId = asOpaquePageId("page_m5_0");
  readonly docGen = asDocumentGeneration(1);
  readonly origin: string;
  readonly url: string;
  readonly typed: Array<{ selector: string; text: string; sealed: boolean }> = [];
  readonly clicked: Array<{ selector: string; method: ClickMethod }> = [];

  constructor(origin = LOGIN_ORIGIN) {
    this.origin = origin;
    this.url = `${origin}/verify`;
  }

  private mainFrame(): OpaqueFrameInfo {
    return {
      frameId: "frame_main",
      framePath: "main",
      frameOrigin: this.origin,
      frameUrl: this.url,
      frameDocGen: this.docGen,
      isMainFrame: true,
      isCrossOrigin: false,
    };
  }

  private pageInfo(): OpaquePageInfo {
    return {
      handle: {
        contextId: this.contextId,
        pageId: this.pageId,
        docGen: this.docGen,
      },
      url: this.url,
      origin: this.origin,
      title: "Verify login",
    };
  }

  async listPages(): Promise<OpaquePageInfo[]> {
    return [this.pageInfo()];
  }
  async currentPage(): Promise<OpaquePageInfo> {
    return this.pageInfo();
  }
  async newPage(): Promise<OpaquePageInfo> {
    return this.pageInfo();
  }
  async closePage(): Promise<void> {}
  async navigate(): Promise<void> {}
  async click(target: OpaqueDriverTarget & { method?: ClickMethod }): Promise<void> {
    this.clicked.push({
      selector: target.kind === "selector" || target.kind === "frame" ? target.selector : target.ref,
      method: target.method ?? "click",
    });
  }
  async type(target: OpaqueDriverTarget, text: string, sealed?: boolean): Promise<void> {
    this.typed.push({
      selector: target.kind === "selector" || target.kind === "frame" ? target.selector : target.ref,
      text,
      sealed: sealed === true,
    });
  }
  async select(): Promise<string> {
    return "";
  }
  async press(): Promise<void> {}
  async scroll(): Promise<void> {}
  async screenshot(): Promise<string> {
    return "";
  }
  async observe(): Promise<PageCapture> {
    return {
      root: null,
      elements: [],
      nodeElements: new Map(),
      moreAbove: false,
      moreBelow: false,
      viewportWidth: 1280,
      viewportHeight: 720,
      scrollX: 0,
      scrollY: 0,
      documentHeight: 720,
    } as unknown as PageCapture;
  }
  async listFrames(): Promise<OpaqueFrameInfo[]> {
    return [this.mainFrame()];
  }
  async resolveFrameInfo(): Promise<OpaqueFrameInfo | null> {
    return this.mainFrame();
  }
  async evaluate(): Promise<unknown> {
    return null;
  }
  async evaluateInFrame(): Promise<unknown> {
    return null;
  }
}

const cleanupFns: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
  delete process.env[MACOS_MESSAGES_OTP_OPT_IN_ENV];
  delete process.env[MACOS_MESSAGES_OTP_DB_PATH_ENV];
});

describe("Milestone 5: macOS Messages OTP parser & timestamp normalization", () => {
  it("normalizes Apple CoreData nanosecond (BigInt & number) and second timestamps accurately", () => {
    const targetMs = Date.UTC(2026, 11, 10, 19, 30, 45, 678);
    const appleNs = toAppleCoreDataNanoseconds(targetMs);
    expect(appleNs > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(normalizeAppleCoreDataTimestampMs(appleNs)).toBe(targetMs);
    expect(normalizeAppleCoreDataTimestampMs(Number(appleNs))).toBe(targetMs);

    const targetWholeSecMs = Date.UTC(2026, 11, 10, 19, 30, 45, 0);
    const appleSec = toAppleCoreDataSeconds(targetWholeSecMs);
    expect(appleSec).toBeGreaterThan(700_000_000);
    expect(appleSec).toBeLessThan(1_000_000_000_000);
    expect(normalizeAppleCoreDataTimestampMs(appleSec)).toBe(targetWholeSecMs);
    expect(normalizeAppleCoreDataTimestampMs(BigInt(appleSec))).toBe(targetWholeSecMs);
    expect(normalizeAppleCoreDataTimestampMs(0)).toBe(APPLE_COREDATA_EPOCH_MS);
    expect(normalizeAppleCoreDataTimestampMs(null)).toBeNull();
  });

  it("extracts UTF-8 text from macOS Ventura/Sonoma/Sequoia attributedBody blobs (short <128B and long >=128B 0x81 length)", () => {
    const shortMsg = "Your Acme Cloud verification code is 482910. Expires in 5 minutes.";
    const shortBlob = buildMacOsAttributedBodyBlob(shortMsg);
    expect(extractTextFromAttributedBody(shortBlob)).toBe(shortMsg);

    const longMsg =
      "Acme Cloud Security Alert: Please enter verification code 917-402 to confirm sign-in on Chrome for macOS. " +
      "Never share this one-time passcode with anyone — Acme support will never ask for it. Ref: login-session-check.";
    expect(Buffer.byteLength(longMsg, "utf8")).toBeGreaterThan(128);
    const longBlob = buildMacOsAttributedBodyBlob(longMsg);
    expect(extractTextFromAttributedBody(longBlob)).toBe(longMsg);

    const unicodeMsg = "\uFFFCAcme \uD83D\uDD10 verification code: A7K9P2";
    expect(extractTextFromAttributedBody(buildMacOsAttributedBodyBlob(unicodeMsg))).toBe(
      "Acme \uD83D\uDD10 verification code: A7K9P2",
    );
  });

  it("extracts verification codes across formats and rejects non-OTP personal messages", () => {
    expect(extractOtpFromMessageText("Your Stripe verification code is 482910.")).toEqual({
      code: "482910",
      format: "numeric",
    });
    expect(extractOtpFromMessageText("Acme: 482-910 is your login code.")).toEqual({
      code: "482910",
      format: "numeric",
    });
    expect(extractOtpFromMessageText("G-739204 is your Google verification code.")).toEqual({
      code: "739204",
      format: "numeric",
    });
    expect(extractOtpFromMessageText("Your GitHub authentication code is A7K9P2")).toEqual({
      code: "A7K9P2",
      format: "alphanumeric",
    });
    expect(
      extractOtpFromMessageText("Use 849201 to sign in.\n\n@login.acme-cloud.example #849201"),
    ).toEqual({
      code: "849201",
      format: "numeric",
      webOtpDomain: "login.acme-cloud.example",
    });

    // Personal texts without OTP context must never be extracted as codes.
    expect(extractOtpFromMessageText("Meet me at 1234 Main St around 2026")).toBeNull();
    expect(extractOtpFromMessageText("I sent you $1500 yesterday, call 555-019-2834")).toBeNull();
    expect(extractOtpFromMessageText("Order 982341 shipped today!")).toBeNull();
  });
});

describe("Milestone 5: live WAL chat.db, SQLITE_BUSY retries, single-use ledger & broker vault.otp", () => {
  it("reads a live uncheckpointed WAL insert while polling and injects via ReplBrokerBridge + REPL worker without leaking OTP to JS", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const secretOtp = "649281";

    // Pre-existing stale code before challengeStart must be ignored.
    fixture.insertMessage({
      sender: "Acme",
      text: "Your Acme Cloud verification code is 111222",
      receivedAtMs: challengeStart - 15_000,
    });

    // Outbound message and Tapback reaction after challengeStart must be ignored.
    fixture.insertMessage({
      sender: "Acme",
      text: "Your Acme Cloud verification code is 333444",
      receivedAtMs: challengeStart + 10,
      isFromMe: 1,
    });
    fixture.insertMessage({
      sender: "Acme",
      text: 'Liked "Your Acme Cloud verification code is 555666"',
      receivedAtMs: challengeStart + 20,
      associatedMessageType: 2000,
    });

    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        pollIntervalMs: 30,
        defaultTimeoutMs: 4_000,
      },
    });
    cleanupFns.push(() => broker.shutdown());

    const sessionId = await broker.openReplSession(PRINCIPAL, {
      driver,
      accountId: "acc_m5_test",
    });

    const host = new ReplWorkerHost({
      dispatchRpc: async (callId, method, params) => {
        const res = await broker.rpc(
          PRINCIPAL,
          {
            rpcVersion: 1,
            sessionId,
            method,
            params,
          },
          callId,
        );
        return {
          ok: res.ok,
          ...(res.ok ? { result: res.result } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          receipt: res.receipt,
        };
      },
    });
    cleanupFns.push(() => host.close());

    // Insert live uncheckpointed WAL SMS row 120ms AFTER vault.otp() begins polling,
    // using `attributedBody` ONLY (`message.text = NULL`) + CoreData nanoseconds!
    const insertTimer = setTimeout(() => {
      fixture.insertMessage({
        sender: "+18005550199",
        displayName: "Acme Cloud",
        text: null,
        attributedBody: buildMacOsAttributedBodyBlob(
          `Your Acme Cloud verification code is ${secretOtp}. Do not share.`,
        ),
        receivedAtMs: challengeStart + 150,
        timestampScale: "ns",
      });
    }, 120);
    cleanupFns.push(() => clearTimeout(insertTimer));

    const turn = await host.eval(`
      const p = await browser.currentPage();
      const res = await vault.otp({
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: p.origin,
        service: "Acme Cloud",
        channel: "macos_messages",
        challengeStart: ${String(challengeStart)},
        timeoutMs: 3000,
        target: { kind: "selector", selector: "#otp-input" },
        submitTarget: { kind: "selector", selector: "#otp-submit" },
      });
      return res;
    `);

    expect(turn.ok, JSON.stringify(turn.error)).toBe(true);
    expect(turn.value).toEqual({
      injected: true,
      length: secretOtp.length,
      submitted: true,
    });

    // Verify broker injected the exact plaintext OTP via sealed driver.type and clicked submit.
    expect(driver.typed).toEqual([
      { selector: "#otp-input", text: secretOtp, sealed: true },
    ]);
    expect(driver.clicked).toEqual([{ selector: "#otp-submit", method: "click" }]);

    // Plaintext OTP MUST NEVER appear in REPL worker return value, output, or broker receipts!
    expect(JSON.stringify(turn)).not.toContain(secretOtp);
    expect(JSON.stringify(turn.receipts)).not.toContain(secretOtp);

    // Second vault.otp() call with the same challengeStart MUST NOT replay the consumed code!
    const replayTurn = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.otp({
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: p.origin,
          service: "Acme Cloud",
          channel: "macos_messages",
          challengeStart: ${String(challengeStart)},
          timeoutMs: 80,
          target: { kind: "selector", selector: "#otp-input" },
        });
        return { replayed: true };
      } catch (e) {
        return { replayed: false, code: e.code, message: e.message };
      }
    `);

    expect(replayTurn.ok).toBe(true);
    expect(replayTurn.value).toMatchObject({
      replayed: false,
      code: "no_new_code",
    });
    expect(JSON.stringify(replayTurn)).not.toContain(secretOtp);
    // Driver typed count must remain 1 (no replay injection).
    expect(driver.typed).toHaveLength(1);
  });

  it("handles real WAL SQLITE_BUSY contention: succeeds on transient lock release and returns typed db_busy when budget exhausts", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const expectedCode = "528194";

    // Hold a genuine SQLite EXCLUSIVE lock on the WAL database to force real SQLITE_BUSY on readers.
    fixture.writer.pragma("locking_mode = EXCLUSIVE");
    fixture.writer.exec("BEGIN EXCLUSIVE");
    fixture.insertMessage({
      sender: "Acme",
      text: `Acme Cloud code: ${expectedCode}`,
      receivedAtMs: challengeStart + 50,
    });

    // Release the exclusive lock after 90ms so bounded retries recover cleanly.
    const releaseTimer = setTimeout(() => {
      fixture.writer.exec("COMMIT");
      fixture.writer.pragma("locking_mode = NORMAL");
      // In SQLite WAL mode, switching back from EXCLUSIVE to NORMAL releases the
      // exclusive WAL file lock once a write transaction (or connection close) completes.
      fixture.writer.exec("BEGIN IMMEDIATE; COMMIT;");
    }, 90);
    cleanupFns.push(() => clearTimeout(releaseTimer));

    const busySleepCalls: number[] = [];
    const helperRetrySuccess = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      maxBusyRetries: 8,
      busyRetryBudgetMs: 1_500,
      busyRetryBaseMs: 25,
      pollIntervalMs: 30,
      defaultTimeoutMs: 2_000,
      sleep: async (ms) => {
        busySleepCalls.push(ms);
        await new Promise((r) => setTimeout(r, ms));
      },
    });
    cleanupFns.push(() => helperRetrySuccess.close());

    const resolved = await helperRetrySuccess.resolveOtp({
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 2_000,
    });
    expect(resolved.code).toBe(expectedCode);
    // Confirm the reader actually encountered SQLITE_BUSY and retried before succeeding.
    expect(busySleepCalls.length).toBeGreaterThanOrEqual(1);

    // Now hold EXCLUSIVE lock across the ENTIRE bounded retry budget -> typed `db_busy`!
    fixture.writer.pragma("locking_mode = EXCLUSIVE");
    fixture.writer.exec("BEGIN EXCLUSIVE");
    fixture.insertMessage({
      sender: "Acme",
      text: "Acme Cloud code: 774411",
      receivedAtMs: challengeStart + 200,
    });

    const helperBudgetExhausted = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      maxBusyRetries: 3,
      busyRetryBudgetMs: 120,
      busyRetryBaseMs: 20,
      defaultTimeoutMs: 500,
    });
    cleanupFns.push(() => helperBudgetExhausted.close());

    const authority = new BrokerAuthority();
    const busySessionId = await authority.open(PRINCIPAL, async () => ({
      targetId: "busy-target",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    cleanupFns.push(() => authority.shutdown());
    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId: busySessionId,
      principal: PRINCIPAL,
      driver,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveCardSecret: async () => null,
        resolveOtpSecret: async (sourceId, topOrigin, ctx) =>
          await helperBudgetExhausted.resolveOtp({
            origin: topOrigin,
            ...(sourceId !== undefined ? { sourceId } : {}),
            ...(ctx?.service !== undefined ? { service: ctx.service } : {}),
            ...(ctx?.challengeStart !== undefined ? { challengeStart: ctx.challengeStart } : {}),
            ...(ctx?.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
            ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
          }),
      },
    });
    cleanupFns.push(() => {
      bridge.close("test_done");
    });

    try {
      const dispatch = await bridge.dispatch("call_busy", "vault.otp", {
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 500,
        target: { kind: "selector", selector: "#otp" },
      });

      expect(dispatch.ok).toBe(false);
      expect(dispatch.error?.code).toBe("db_busy");
      expect(dispatch.receipt.code).toBe("db_busy");
      expect(JSON.stringify(dispatch)).not.toContain("774411");
      expect(driver.typed).toHaveLength(0);
    } finally {
      fixture.writer.exec("ROLLBACK");
      fixture.writer.pragma("locking_mode = NORMAL");
      fixture.writer.exec("BEGIN IMMEDIATE; COMMIT;");
    }
  });

  it("returns typed ambiguous_match with sanitized sender metadata and zero code leakage when concurrent unmatched codes arrive", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const codeAlpha = "394817";
    const codeBeta = "905162";

    fixture.insertMessage({
      sender: "+14155550101",
      displayName: "BankAlpha",
      text: `BankAlpha security code is ${codeAlpha}`,
      receivedAtMs: challengeStart + 100,
    });
    fixture.insertMessage({
      sender: "+14155550102",
      displayName: "CloudBeta",
      text: `CloudBeta verification code is ${codeBeta}`,
      receivedAtMs: challengeStart + 200,
    });

    const helper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
    });
    cleanupFns.push(() => helper.close());

    // Neither BankAlpha nor CloudBeta matches "UnrelatedShop" -> must fail with `ambiguous_match`
    let caught: unknown;
    try {
      await helper.resolveOtp({
        origin: "https://unrelated-shop.example",
        service: "UnrelatedShop",
        challengeStart,
        timeoutMs: 200,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MacOsMessagesOtpError);
    const ambigErr = caught as MacOsMessagesOtpError;
    expect(ambigErr.code).toBe("ambiguous_match");
    expect(ambigErr.candidates).toHaveLength(2);
    expect(ambigErr.candidates!.map((c) => c.senderLabel).sort()).toEqual([
      "BankAlpha",
      "CloudBeta",
    ]);
    for (const c of ambigErr.candidates!) {
      expect(typeof c.relativeAgeMs).toBe("number");
      expect(c.relativeAgeMs).toBeGreaterThanOrEqual(0);
    }

    // Critical invariant: ZERO OTP digits and ZERO SMS body snippets leak in error or candidates!
    const serialized = JSON.stringify({
      code: ambigErr.code,
      message: ambigErr.message,
      candidates: ambigErr.candidates,
    });
    expect(serialized).not.toContain(codeAlpha);
    expect(serialized).not.toContain(codeBeta);
    expect(serialized).not.toContain("security code is");
    expect(serialized).not.toContain("verification code is");

    // Disambiguating via `sourceId` (or `service`) resolves cleanly without leaking!
    const selected = await helper.resolveOtp({
      origin: "https://unrelated-shop.example",
      sourceId: "CloudBeta",
      challengeStart,
      timeoutMs: 200,
    });
    expect(selected.code).toBe(codeBeta);
    expect(selected.senderLabel).toBe("CloudBeta");
  });

  it("enforces WebOTP @domain mismatch exclusion and selects newest code on same-sender resend", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    // Wrong-origin WebOTP code must be rejected even if it's the only message!
    fixture.insertMessage({
      sender: "OtherBank",
      text: "Your code is 192837\n\n@otherbank.example #192837",
      receivedAtMs: challengeStart + 50,
    });

    const helper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
    });
    cleanupFns.push(() => helper.close());

    await expect(
      helper.resolveOtp({
        origin: LOGIN_ORIGIN,
        challengeStart,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });

    // Same sender resends a fresher code -> picks the newest instead of failing ambiguous_match.
    fixture.insertMessage({
      sender: "729725",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud code is 100200",
      receivedAtMs: challengeStart + 100,
    });
    fixture.insertMessage({
      sender: "729725",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud code is 300400",
      receivedAtMs: challengeStart + 250,
    });

    const latest = await helper.resolveOtp({
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 100,
    });
    expect(latest.code).toBe("300400");
  });

  it("persists hashed single-use consumption in SqliteOtpLedger without storing plaintext digits", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());
    const ledgerPath = join(fixture.dir, "otp-ledger.db");

    const challengeStart = Date.now();
    const secretCode = "718293";
    fixture.insertMessage({
      sender: "Acme",
      text: `Your Acme Cloud verification code is ${secretCode}`,
      receivedAtMs: challengeStart + 50,
      timestampScale: "s",
    });

    const helper1 = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      ledgerPath,
    });
    const first = await helper1.resolveOtp({
      accountId: "acc_durable",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 100,
    });
    expect(first.code).toBe(secretCode);
    helper1.close();

    // Verify ledger DB file contains the SHA-256 hash and NEVER the plaintext OTP digits!
    const rawLedgerBytes = readFileSync(ledgerPath).toString("latin1");
    expect(rawLedgerBytes).toContain(hashOtpCode(secretCode));
    expect(rawLedgerBytes).not.toContain(secretCode);

    // Reopen a brand-new helper against the same durable ledger -> replay must fail `no_new_code`.
    const helper2 = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      ledger: new SqliteOtpLedger(ledgerPath),
    });
    cleanupFns.push(() => helper2.close());

    await expect(
      helper2.resolveOtp({
        accountId: "acc_durable",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });
  });

  it("degrades gracefully with typed permission_denied (ENOENT/EACCES/EPERM) and otp_opt_in_required when opt-in is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "squire-m5-perm-"));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Opt-in disabled on helper directly -> `otp_opt_in_required`
    const disabledHelper = new MacOsMessagesOtpHelper({
      enabled: false,
      dbPath: join(dir, "missing-chat.db"),
    });
    await expect(
      disabledHelper.resolveOtp({ origin: LOGIN_ORIGIN, timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: "otp_opt_in_required" });

    // 2. Missing chat.db (ENOENT) -> `permission_denied` with Full Disk Access guidance
    const missingHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: join(dir, "does-not-exist-chat.db"),
    });
    let enoentErr: unknown;
    try {
      await missingHelper.resolveOtp({ origin: LOGIN_ORIGIN, timeoutMs: 50 });
    } catch (err) {
      enoentErr = err;
    }
    expect(enoentErr).toBeInstanceOf(MacOsMessagesOtpError);
    expect((enoentErr as MacOsMessagesOtpError).code).toBe("permission_denied");
    expect((enoentErr as MacOsMessagesOtpError).message).toContain("Full Disk Access");

    // 3. Unreadable file (EACCES) -> `permission_denied` (skipped only if running as root)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const lockedPath = join(dir, "unreadable-chat.db");
      writeFileSync(lockedPath, "placeholder");
      chmodSync(lockedPath, 0o000);
      cleanupFns.push(() => {
        try {
          chmodSync(lockedPath, 0o600);
        } catch {
          // ignore
        }
      });
      const unreadableHelper = new MacOsMessagesOtpHelper({
        enabled: true,
        dbPath: lockedPath,
      });
      await expect(
        unreadableHelper.resolveOtp({ origin: LOGIN_ORIGIN, timeoutMs: 50 }),
      ).rejects.toMatchObject({ code: "permission_denied" });
    }

    // 4. Verify EPERM & SQLITE_CANTOPEN classification directly
    expect(isMessagesPermissionError(Object.assign(new Error("EPERM"), { code: "EPERM" }))).toBe(
      true,
    );
    expect(
      isMessagesPermissionError(
        Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" }),
      ),
    ).toBe(true);

    // 5. OperatorBroker default vault provider with opt-in OFF:
    //    - Generic vault.otp() preserves `vault_otp_not_supported`
    //    - Explicit `channel: "macos_messages"` emits `otp_opt_in_required`
    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const defaultBroker = new OperatorBroker({ registryBaseUrl: "http://127.0.0.1:0" });
    cleanupFns.push(() => defaultBroker.shutdown());
    const sessionId = await defaultBroker.openReplSession(PRINCIPAL, { driver });

    const genericRes = await defaultBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          topOrigin: LOGIN_ORIGIN,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_generic_off",
    );
    expect(genericRes.ok).toBe(false);
    expect(genericRes.error?.code).toBe("vault_otp_not_supported");

    const explicitChannelRes = await defaultBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          topOrigin: LOGIN_ORIGIN,
          channel: "macos_messages",
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_explicit_off",
    );
    expect(explicitChannelRes.ok).toBe(false);
    expect(explicitChannelRes.error?.code).toBe("otp_opt_in_required");

    // 6. OperatorBroker env opt-in (`TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1` + DB path) works end-to-end
    const envFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => envFixture.close());
    const challengeStart = Date.now();
    envFixture.insertMessage({
      sender: "Acme",
      text: "Your Acme Cloud verification code is 826419",
      receivedAtMs: challengeStart + 25,
    });
    process.env[MACOS_MESSAGES_OTP_OPT_IN_ENV] = "1";
    process.env[MACOS_MESSAGES_OTP_DB_PATH_ENV] = envFixture.dbPath;

    const envRes = await defaultBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 500,
          target: { kind: "selector", selector: "#otp-env" },
        },
      },
      "req_env_on",
    );
    expect(envRes.ok, JSON.stringify(envRes.error)).toBe(true);
    expect(envRes.result).toEqual({ injected: true, length: 6, submitted: false });
    expect(JSON.stringify(envRes)).not.toContain("826419");
    expect(driver.typed).toEqual([{ selector: "#otp-env", text: "826419", sealed: true }]);
  });
});
