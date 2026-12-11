import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type ClickMethod,
  type DocumentGeneration,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type PageCapture,
  type ReplDriverBackend,
} from "../../driver/types.js";
import { BrokerAuthority, type BrokerPrincipal } from "../../broker/authority.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import { ProvenPreDispatchMutationError } from "../../mutation-dispatch-evidence.js";
import { loadBetterSqlite3 } from "../../sqlite-native.js";
import { setServingAccountId } from "../../../session-guard.js";
import { runOtpCli } from "../../../cli/otp-cli.js";
import {
  APPLE_COREDATA_EPOCH_MS,
  InMemoryOtpLedger,
  MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV,
  MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV,
  MACOS_MESSAGES_OTP_DB_PATH_ENV,
  MACOS_MESSAGES_OTP_OPT_IN_ENV,
  MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV,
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
const ACME_TRUSTED_SENDERS: Readonly<Record<string, readonly string[]>> = {
  "+18005550199": [LOGIN_ORIGIN],
  "729725": [LOGIN_ORIGIN],
  "Acme Cloud": [LOGIN_ORIGIN],
  Acme: [LOGIN_ORIGIN],
};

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
    account?: string | null;
    accountLogin?: string | null;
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
 * reads uncheckpointed live WAL frames directly.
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
      account_login TEXT,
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
      account TEXT,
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
    "INSERT INTO chat (guid, chat_identifier, display_name, account_login, service_name) VALUES (?, ?, ?, ?, ?)",
  );
  const insertMsg = writer.prepare(
    `INSERT INTO message (guid, text, attributedBody, handle_id, date, is_from_me, service, account, associated_message_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      const chatKey = `${service}:${opts.sender}:${opts.displayName ?? ""}:${opts.accountLogin ?? ""}`;
      let chatId = chatCache.get(chatKey);
      if (chatId === undefined) {
        const res = insertChat.run(
          `${service};-;${opts.sender};${String(seq)}`,
          opts.sender,
          opts.displayName ?? null,
          opts.accountLogin ?? null,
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
        opts.account ?? null,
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
  docGen: DocumentGeneration = asDocumentGeneration(1);
  frameDocGen: DocumentGeneration = asDocumentGeneration(1);
  frameId = "frame_main";
  origin: string;
  url: string;
  readonly typed: Array<{ selector: string; text: string; sealed: boolean }> = [];
  readonly clicked: Array<{ selector: string; method: ClickMethod }> = [];
  onResolveFrame?: (() => void) | undefined;
  onListPages?: (() => void) | undefined;

  constructor(origin = LOGIN_ORIGIN) {
    this.origin = origin;
    this.url = `${origin}/verify`;
  }

  private mainFrame(): OpaqueFrameInfo {
    return {
      frameId: this.frameId,
      framePath: "main",
      frameOrigin: this.origin,
      frameUrl: this.url,
      frameDocGen: this.frameDocGen,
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
    this.onListPages?.();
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
    this.onResolveFrame?.();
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
  delete process.env[MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV];
  delete process.env[MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV];
  delete process.env[MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV];
  setServingAccountId(null);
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

  it("extracts cue-tied verification codes and rejects ordinary messages containing reference/order/badge/zip/error numbers", () => {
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
    expect(extractOtpFromMessageText("Your Google verification code is G-739204.")).toEqual({
      code: "739204",
      format: "numeric",
    });
    expect(extractOtpFromMessageText("Your GitHub authentication code is A7K9P2")).toEqual({
      code: "A7K9P2",
      format: "alphanumeric",
    });
    expect(extractOtpFromMessageText("Use 849201 to verify your login on Acme.")).toEqual({
      code: "849201",
      format: "numeric",
    });
    expect(
      extractOtpFromMessageText("Use 849201 to sign in.\n\n@login.acme-cloud.example #849201"),
    ).toEqual({
      code: "849201",
      format: "numeric",
      webOtpDomain: "login.acme-cloud.example",
    });

    // Ordinary messages with words like confirm/security/access/login, employee IDs,
    // invoices mentioning security services, and numeric identifiers must be rejected.
    expect(extractOtpFromMessageText("Meet me at 1234 Main St around 2026")).toBeNull();
    expect(extractOtpFromMessageText("I sent you $1500 yesterday, call 555-019-2834")).toBeNull();
    expect(extractOtpFromMessageText("Order 982341 shipped today!")).toBeNull();
    expect(
      extractOtpFromMessageText("Please confirm your appointment for order 849201 tomorrow."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Your security deposit for ref 482910 was refunded."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Building access badge 552819 is ready at the front desk."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Confirmation #774120 for your hotel reservation."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Account login alert: support ticket 384920 was opened."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Update your zip code: 94105 or apply promo code 482910."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Security error code 500123 while syncing your account."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Employee ID G-482910 — Google Workspace security onboarding complete."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Google employee identifier G-739204 assigned for building security."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Your Acme Cloud employee identifier is 482910."),
    ).toBeNull();
    expect(
      extractOtpFromMessageText(
        "Invoice #482910 for Acme Security Services (billing code: 551290) is due Friday.",
      ),
    ).toBeNull();
    expect(
      extractOtpFromMessageText(
        "Acme Security Services invoice 774120 — client reference 391842.",
      ),
    ).toBeNull();
    expect(
      extractOtpFromMessageText("Security services billing code 618294 for invoice 992014."),
    ).toBeNull();
    // Bare `code` without an explicit verification cue must never extract an OTP.
    expect(extractOtpFromMessageText("Your Acme locker code is 274819")).toBeNull();
    expect(extractOtpFromMessageText("274819 is your Acme locker code")).toBeNull();
    expect(extractOtpFromMessageText("Acme locker code: 274819")).toBeNull();
    expect(extractOtpFromMessageText("Hotel confirmation code: 774120")).toBeNull();
  });
});

describe("Milestone 5: live WAL chat.db, SQLITE_BUSY retries, binding, reservation & broker vault.otp", () => {
  it("observes an empty live WAL poll before insertion, then reads uncheckpointed WAL row and injects via REPL worker without leaking OTP", async () => {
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

    // Synchronize the live uncheckpointed WAL insert deterministically with the
    // helper's first observed empty live WAL poll so we prove polling started
    // BEFORE the message was inserted.
    let observedEmptyPolls = 0;
    let liveInserted = false;
    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        boundAccountId: "acc_m5_test",
        trustedSenderOrigins: ACME_TRUSTED_SENDERS,
        pollIntervalMs: 25,
        defaultTimeoutMs: 4_000,
        onPollEmpty: () => {
          observedEmptyPolls += 1;
          if (!liveInserted) {
            liveInserted = true;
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
          }
        },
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
    expect(observedEmptyPolls).toBeGreaterThanOrEqual(1);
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
    expect(driver.typed).toHaveLength(1);
  });

  it("enforces positive match evidence, broker-verified account binding, and strict WebOTP host matching", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();

    // 1. Lone unrelated message (score === 0) must NOT be auto-injected:
    //    it is refused with `ambiguous_match` and sanitized owner-selection metadata
    //    (zero OTP digits), so an unrelated code is refused while a legitimate
    //    generic code that omits its service name can still be selected explicitly.
    fixture.insertMessage({
      sender: "+14155550199",
      displayName: "UnrelatedBank",
      text: "Your UnrelatedBank verification code is 441199",
      receivedAtMs: challengeStart + 50,
    });

    const helper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_alice",
      boundAccountIdentifiers: ["alice@acme-cloud.example"],
    });
    cleanupFns.push(() => helper.close());

    let loneErr: unknown;
    try {
      await helper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      });
    } catch (err) {
      loneErr = err;
    }
    expect(loneErr).toBeInstanceOf(MacOsMessagesOtpError);
    expect((loneErr as MacOsMessagesOtpError).code).toBe("ambiguous_match");
    expect((loneErr as MacOsMessagesOtpError).candidates).toHaveLength(1);
    expect((loneErr as MacOsMessagesOtpError).candidates![0]?.senderLabel).toBe("UnrelatedBank");
    expect(JSON.stringify(loneErr)).not.toContain("441199");

    // Caller-supplied `service` or `sourceId` alone MUST NEVER make an unrelated-origin
    // message eligible for automatic injection.
    const unrelatedMessageId = (loneErr as MacOsMessagesOtpError).candidates![0]!.messageId;
    await expect(
      helper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        service: "UnrelatedBank",
        sourceId: unrelatedMessageId,
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "ambiguous_match" });

    // Through the PRODUCTION OperatorBroker (NO custom otpApprovalHandler callback!),
    // a lone generic SMS surfaces sanitized `receipt.otpCandidates`. The REPL caller
    // CANNOT self-approve by retrying with `sourceId` or a forged `approvalId`; ONLY
    // the daemon's built-in mode-0600 token-authenticated owner selection flow
    // (`vault.grant({ kind: "otp" })` + `otp_owner_decide`) bound to the pinned
    // challenge, `challengeStart`, AND recipient field authorizes injection.
    const genericFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => genericFixture.close());
    genericFixture.insertMessage({
      sender: "729725",
      text: "Your verification code is 519283",
      receivedAtMs: challengeStart + 50,
      guid: "msg-generic-519",
    });
    const genericDriver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const ownerTokenPath = join(genericFixture.dir, "otp-owner-approval.token");
    const genericBroker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      ceremonyJournalPath: join(genericFixture.dir, "ceremony.wal.sqlite"),
      ownerApprovalTokenPath: ownerTokenPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: genericFixture.dbPath,
        boundAccountId: "acc_alice",
      },
    });
    cleanupFns.push(() => genericBroker.shutdown());
    expect(statSync(ownerTokenPath).mode & 0o777).toBe(0o600);
    const daemonOwnerToken = readFileSync(ownerTokenPath, "utf8").trim();
    expect(daemonOwnerToken.length).toBeGreaterThanOrEqual(32);

    const genericSessionId = await genericBroker.openReplSession(PRINCIPAL, {
      driver: genericDriver,
      accountId: "acc_alice",
    });

    const ownerChoiceRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_owner_choice_prompt",
    );
    expect(ownerChoiceRes.ok).toBe(false);
    expect(ownerChoiceRes.error?.code).toBe("ambiguous_match");
    expect(ownerChoiceRes.receipt.otpCandidates).toHaveLength(1);
    const chosenMessageId = ownerChoiceRes.receipt.otpCandidates![0]!.messageId;
    expect(chosenMessageId).toBe("msg-generic-519");
    expect(ownerChoiceRes.error?.message).toContain(chosenMessageId);
    expect(JSON.stringify(ownerChoiceRes)).not.toContain("519283");
    expect(genericDriver.typed).toHaveLength(0);

    // REPL caller retrying directly with `sourceId: chosenMessageId` is STILL refused!
    const selfSelectRetryRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          sourceId: chosenMessageId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_self_select_refused",
    );
    expect(selfSelectRetryRes.ok).toBe(false);
    expect(selfSelectRetryRes.error?.code).toBe("ambiguous_match");
    expect(genericDriver.typed).toHaveLength(0);

    // Forged `approvalId` is refused BEFORE polling Messages!
    const forgedApprovalRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          approvalId: "appr_forged_by_repl",
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_forged_approval_refused",
    );
    expect(forgedApprovalRes.ok).toBe(false);
    expect(forgedApprovalRes.error?.code).toBe("approval_required");
    expect(genericDriver.typed).toHaveLength(0);

    // Step 1 of built-in daemon owner selection: `vault.grant({ kind: "otp" })`
    // creates a pending selection bound to `(challengeStart, target)` — NEVER
    // returning `approval_kind_not_supported`!
    const pendingGrantRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.grant",
        params: {
          kind: "otp",
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameDocGen: genericDriver.docGen,
          detail: {
            challengeStart,
            target: { kind: "selector", selector: "#otp" },
          },
        },
      },
      "req_owner_otp_grant_start",
    );
    expect(pendingGrantRes.ok, JSON.stringify(pendingGrantRes.error)).toBe(true);
    expect(pendingGrantRes.result).toMatchObject({
      approved: false,
      status: "approval_pending",
    });
    const otpApprovalId = (pendingGrantRes.result as { approvalId: string }).approvalId;
    expect(JSON.stringify(pendingGrantRes)).not.toContain("519283");
    expect(JSON.stringify(pendingGrantRes)).not.toContain(daemonOwnerToken);

    // Unauthenticated owner decision (wrong token) is strictly refused!
    await expect(
      genericBroker.call(
        PRINCIPAL,
        "otp_owner_decide",
        {
          ownerToken: "wrong-token",
          approvalId: otpApprovalId,
          decision: "approve",
          selectedMessageId: chosenMessageId,
        },
        "req_owner_decide_unauth",
      ),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // Authenticated owner inspects pending selections (zero OTP digits) and approves `chosenMessageId`!
    const pendingList = (await genericBroker.call(
      PRINCIPAL,
      "otp_owner_pending",
      { ownerToken: daemonOwnerToken },
      "req_owner_list_pending",
    )) as { pending: Array<{ approvalId: string; candidates: Array<{ messageId: string }> }> };
    expect(pendingList.pending).toHaveLength(1);
    expect(pendingList.pending[0]?.approvalId).toBe(otpApprovalId);
    expect(pendingList.pending[0]?.candidates[0]?.messageId).toBe(chosenMessageId);
    expect(JSON.stringify(pendingList)).not.toContain("519283");

    // Unknown candidate ID is rejected even with valid owner token!
    await expect(
      genericBroker.call(
        PRINCIPAL,
        "otp_owner_decide",
        {
          ownerToken: daemonOwnerToken,
          approvalId: otpApprovalId,
          decision: "approve",
          selectedMessageId: "msg-nonexistent",
        },
        "req_owner_decide_bad_candidate",
      ),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    const decided = await genericBroker.call(
      PRINCIPAL,
      "otp_owner_decide",
      {
        ownerToken: daemonOwnerToken,
        approvalId: otpApprovalId,
        decision: "approve",
        selectedMessageId: chosenMessageId,
      },
      "req_owner_decide_ok",
    );
    expect(decided).toEqual({
      approvalId: otpApprovalId,
      status: "approved",
      selectedMessageId: chosenMessageId,
    });

    // Resuming `vault.grant` with a changed `challengeStart` or changed `target` is refused!
    const resumeWrongTarget = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.grant",
        params: {
          kind: "otp",
          approvalId: otpApprovalId,
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameDocGen: genericDriver.docGen,
          detail: {
            challengeStart,
            target: { kind: "selector", selector: "#other-field" },
          },
        },
      },
      "req_owner_otp_grant_resume_wrong_target",
    );
    expect(resumeWrongTarget.ok).toBe(false);
    expect(resumeWrongTarget.error?.code).toBe("binding_mismatch");

    // Resuming `vault.grant` with the exact pinned challenge records the approval in CeremonyJournal!
    const grantRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.grant",
        params: {
          kind: "otp",
          approvalId: otpApprovalId,
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameDocGen: genericDriver.docGen,
          detail: {
            challengeStart,
            target: { kind: "selector", selector: "#otp" },
          },
        },
      },
      "req_owner_otp_grant_resume_ok",
    );
    expect(grantRes.ok, JSON.stringify(grantRes.error)).toBe(true);
    expect(grantRes.result).toMatchObject({ approved: true, approvalId: otpApprovalId });

    // WITHIN THE EXACT SAME DOCUMENT (same pageId, docGen=1, origin):
    // 1. Changing `challengeStart` invalidates the approval -> `binding_mismatch`!
    const wrongChallengeStartRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          approvalId: otpApprovalId,
          challengeStart: challengeStart + 1,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_same_doc_wrong_challenge_start",
    );
    expect(wrongChallengeStartRes.ok).toBe(false);
    expect(wrongChallengeStartRes.error?.code).toBe("binding_mismatch");
    expect(genericDriver.typed).toHaveLength(0);

    // 2. Changing the recipient field (`#promo-code` instead of `#otp`) within the
    //    EXACT SAME DOCUMENT invalidates the approval -> `binding_mismatch`!
    const wrongFieldRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          approvalId: otpApprovalId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#promo-code" },
        },
      },
      "req_same_doc_wrong_target_field",
    );
    expect(wrongFieldRes.ok).toBe(false);
    expect(wrongFieldRes.error?.code).toBe("binding_mismatch");
    expect(genericDriver.typed).toHaveLength(0);

    // 3. Using that approval on a DIFFERENT origin (navigated page) fails with `binding_mismatch`!
    genericDriver.origin = "https://evil.attacker.example";
    genericDriver.docGen = asDocumentGeneration(2);
    const wrongOriginApprovalRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: "https://evil.attacker.example",
          approvalId: otpApprovalId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_wrong_origin_approval",
    );
    expect(wrongOriginApprovalRes.ok).toBe(false);
    expect(wrongOriginApprovalRes.error?.code).toBe("binding_mismatch");
    expect(genericDriver.typed).toHaveLength(0);

    // Restoring the exact pinned challenge (same origin, docGen, challengeStart, AND `#otp` field) injects once!
    genericDriver.origin = LOGIN_ORIGIN;
    genericDriver.docGen = asDocumentGeneration(1);
    const approvedChoiceRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          approvalId: otpApprovalId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_owner_choice_approved",
    );
    expect(approvedChoiceRes.ok, JSON.stringify(approvedChoiceRes.error)).toBe(true);
    expect(approvedChoiceRes.result).toEqual({ injected: true, length: 6, submitted: false });
    expect(genericDriver.typed).toEqual([{ selector: "#otp", text: "519283", sealed: true }]);
    expect(JSON.stringify(approvedChoiceRes)).not.toContain("519283");

    // Replaying the same `approvalId` on a subsequent `vault.otp` call is refused!
    const replayApprovalRes = await genericBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: genericSessionId,
        method: "vault.otp",
        params: {
          contextId: genericDriver.contextId,
          pageId: genericDriver.pageId,
          docGen: genericDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          approvalId: otpApprovalId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_replay_approval_refused",
    );
    expect(replayApprovalRes.ok).toBe(false);
    expect(replayApprovalRes.error?.code).toBe("duplicate_submit_blocked");

    // 2. Different broker account must be REFUSED with `permission_denied` (even if a matching message exists).
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      accountLogin: "E:alice@acme-cloud.example",
      text: "Your Acme Cloud verification code is 772255",
      receivedAtMs: challengeStart + 100,
    });

    await expect(
      helper.resolveOtp({
        accountId: "acc_bob",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // Missing/unknown broker account is NOT refused before reading Messages, AND cannot
    // be bypassed by REPL self-selection via `sourceId`; it requires an authenticated
    // owner approval bound to the pinned challenge.
    let unknownAccountErr: unknown;
    try {
      await helper.resolveOtp({
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      });
    } catch (err) {
      unknownAccountErr = err;
    }
    expect(unknownAccountErr).toBeInstanceOf(MacOsMessagesOtpError);
    expect((unknownAccountErr as MacOsMessagesOtpError).code).toBe("ambiguous_match");
    const pickedId = (unknownAccountErr as MacOsMessagesOtpError).candidates![0]!.messageId;
    expect(JSON.stringify(unknownAccountErr)).not.toContain("772255");

    // Retrying with `sourceId: pickedId` without an authenticated owner approval is STILL refused!
    await expect(
      helper.resolveOtp({
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        sourceId: pickedId,
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "ambiguous_match" });

    // Authenticated owner approval via built-in daemon `vault.grant({ kind: "otp" })` +
    // `otp_owner_decide` on an unknown-account session succeeds for the exact pinned challenge!
    const unknownAcctDriver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const unknownAcctTokenPath = join(fixture.dir, "unknown-acct-owner.token");
    const unknownAcctBroker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      ceremonyJournalPath: join(fixture.dir, "unknown-acct-ceremony.wal.sqlite"),
      ownerApprovalTokenPath: unknownAcctTokenPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        boundAccountId: "acc_alice",
      },
    });
    cleanupFns.push(() => unknownAcctBroker.shutdown());
    const unknownAcctOwnerToken = readFileSync(unknownAcctTokenPath, "utf8").trim();
    const unknownAcctSession = await unknownAcctBroker.openReplSession(PRINCIPAL, {
      driver: unknownAcctDriver,
      accountId: null,
    });
    const unknownAcctPending = await unknownAcctBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: unknownAcctSession,
        method: "vault.grant",
        params: {
          kind: "otp",
          contextId: unknownAcctDriver.contextId,
          pageId: unknownAcctDriver.pageId,
          docGen: unknownAcctDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameDocGen: unknownAcctDriver.docGen,
          detail: {
            challengeStart,
            target: { kind: "selector", selector: "#otp" },
          },
        },
      },
      "req_unknown_acct_grant_start",
    );
    expect(unknownAcctPending.ok, JSON.stringify(unknownAcctPending.error)).toBe(true);
    const unknownAcctApprovalId = (unknownAcctPending.result as { approvalId: string }).approvalId;
    await unknownAcctBroker.call(
      PRINCIPAL,
      "otp_owner_decide",
      {
        ownerToken: unknownAcctOwnerToken,
        approvalId: unknownAcctApprovalId,
        decision: "approve",
        selectedMessageId: pickedId,
      },
      "req_unknown_acct_decide",
    );
    const unknownAcctGrant = await unknownAcctBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: unknownAcctSession,
        method: "vault.grant",
        params: {
          kind: "otp",
          approvalId: unknownAcctApprovalId,
          contextId: unknownAcctDriver.contextId,
          pageId: unknownAcctDriver.pageId,
          docGen: unknownAcctDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameDocGen: unknownAcctDriver.docGen,
          detail: {
            challengeStart,
            target: { kind: "selector", selector: "#otp" },
          },
        },
      },
      "req_unknown_acct_grant_resume",
    );
    expect(unknownAcctGrant.ok, JSON.stringify(unknownAcctGrant.error)).toBe(true);
    const unknownAcctApprovedRes = await unknownAcctBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: unknownAcctSession,
        method: "vault.otp",
        params: {
          contextId: unknownAcctDriver.contextId,
          pageId: unknownAcctDriver.pageId,
          docGen: unknownAcctDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          approvalId: unknownAcctApprovalId,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_unknown_acct_otp_approved",
    );
    expect(unknownAcctApprovedRes.ok, JSON.stringify(unknownAcctApprovedRes.error)).toBe(true);
    expect(unknownAcctDriver.typed).toEqual([{ selector: "#otp", text: "772255", sealed: true }]);

    // 3. Message addressed to a different account in chat.db or SMS body must be excluded.
    const accountFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => accountFixture.close());
    accountFixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      accountLogin: "E:bob@other.example",
      text: "Your Acme Cloud verification code for bob@other.example is 998811",
      receivedAtMs: challengeStart + 100,
    });
    const accountHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: accountFixture.dbPath,
      boundAccountId: "acc_alice",
      boundAccountIdentifiers: ["alice@acme-cloud.example"],
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
    });
    cleanupFns.push(() => accountHelper.close());

    await expect(
      accountHelper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });

    // 4. Exact WebOTP host binding & lookalike hostname / brand-mention refusal:
    //    Lookalike hosts (`@login.acme-cloud.example.evil.test`, `@evil-login.acme-cloud.example`),
    //    sibling hosts (`@billing.acme-cloud.example`), parent domain (`@acme-cloud.example`),
    //    and narrower subdomains (`@sub.login.acme-cloud.example`) are ALL strictly rejected!
    const hostFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => hostFixture.close());
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 192837\n\n@billing.acme-cloud.example #192837",
      receivedAtMs: challengeStart + 50,
    });
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 283746\n\n@sub.login.acme-cloud.example #283746",
      receivedAtMs: challengeStart + 60,
    });
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 374655\n\n@login.acme-cloud.example.evil.test #374655",
      receivedAtMs: challengeStart + 70,
    });
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 465564\n\n@evil-login.acme-cloud.example #465564",
      receivedAtMs: challengeStart + 80,
    });
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 556473\n\n@acme-cloud.example #556473",
      receivedAtMs: challengeStart + 85,
    });
    const hostHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: hostFixture.dbPath,
      boundAccountId: "acc_alice",
    });
    cleanupFns.push(() => hostHelper.close());

    await expect(
      hostHelper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });

    // Lookalike hostname substring or brand mention in free-form text from an
    // untrusted sender MUST NOT auto-inject (refused with `ambiguous_match`, zero injection)!
    const lookalikeFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => lookalikeFixture.close());
    lookalikeFixture.insertMessage({
      sender: "+15559990000",
      displayName: "Acme Cloud",
      text: "Your login.acme-cloud.example.evil.test verification code is 444555",
      receivedAtMs: challengeStart + 90,
    });
    const lookalikeHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: lookalikeFixture.dbPath,
      boundAccountId: "acc_alice",
    });
    cleanupFns.push(() => lookalikeHelper.close());
    await expect(
      lookalikeHelper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "ambiguous_match" });

    // Exact WebOTP host (`@login.acme-cloud.example`) IS accepted for automatic injection
    // when the inbox is bound to the active broker account!
    hostFixture.insertMessage({
      sender: "UntrustedSender",
      text: "Your verification code is 654321\n\n@login.acme-cloud.example #654321",
      receivedAtMs: challengeStart + 100,
    });
    const boundMatch = await hostHelper.resolveOtp({
      accountId: "acc_alice",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 0,
    });
    expect(boundMatch.code).toBe("654321");

    // Unbound helper (no `boundAccountId` configured) MUST NOT auto-inject even with
    // exact WebOTP host and a non-empty session `accountId`!
    const unboundHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: hostFixture.dbPath,
    });
    cleanupFns.push(() => unboundHelper.close());
    await expect(
      unboundHelper.resolveOtp({
        accountId: "acc_alice",
        origin: LOGIN_ORIGIN,
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "ambiguous_match" });

    // 5. Caller-supplied `accountHint` is rejected by strict `vaultOtpSchema`.
    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      macosMessagesOtp: { enabled: true, dbPath: fixture.dbPath },
    });
    cleanupFns.push(() => broker.shutdown());
    const sessionId = await broker.openReplSession(PRINCIPAL, {
      driver,
      accountId: "acc_alice",
    });
    const badArgRes = await broker.rpc(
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
          accountHint: "UnrelatedBank",
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_account_hint_rejected",
    );
    expect(badArgRes.ok).toBe(false);
    expect(badArgRes.error?.code).toBe("invalid_arguments");
  });

  it("validates recipient before polling, releases atomic reservation on mid-poll frame replacement, and blocks concurrent reuse", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const secretCode = "839204";
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${secretCode}`,
      receivedAtMs: challengeStart + 50,
    });

    const ledger = new InMemoryOtpLedger();
    const helper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_m5",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      ledger,
    });
    cleanupFns.push(() => helper.close());

    // 1. Concurrent reuse is blocked while an atomic reservation is in flight.
    const firstReservation = await helper.resolveOtp({
      accountId: "acc_m5",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 0,
    });
    expect(firstReservation.code).toBe(secretCode);
    await expect(
      helper.resolveOtp({
        accountId: "acc_m5",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });
    // Releasing the uncommitted reservation allows a clean retry.
    firstReservation.release();

    // 2. Pre-poll stale page / mismatched live topOrigin fails BEFORE reading or consuming the code.
    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      macosMessagesOtp: helper,
    });
    cleanupFns.push(() => broker.shutdown());
    const sessionId = await broker.openReplSession(PRINCIPAL, {
      driver,
      accountId: "acc_m5",
    });

    const stalePrePoll = await broker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: 99, // stale page docGen (live is 1) -> fails pre-poll!
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_prepoll_stale",
    );
    expect(stalePrePoll.ok).toBe(false);
    expect(stalePrePoll.error?.code).toBe("stale_doc_gen");
    expect(driver.typed).toHaveLength(0);
    // Code must NOT have been burned!
    expect(ledger.listRecords()).toHaveLength(0);

    const wrongOriginPrePoll = await broker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          topOrigin: "https://spoofed.acme-cloud.example",
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_prepoll_wrong_origin",
    );
    expect(wrongOriginPrePoll.ok).toBe(false);
    expect(wrongOriginPrePoll.error?.code).toBe("binding_mismatch");
    expect(driver.typed).toHaveLength(0);
    expect(ledger.listRecords()).toHaveLength(0);

    // 3. Mid-poll frame replacement (child iframe mutates AFTER pre-poll validation
    //    & atomic reservation, BEFORE driver.type) fails closed and releases the
    //    reservation so a valid retry succeeds!
    const otpFrameTarget = {
      frameId: "frame_otp",
      framePath: "iframe[name=otp]",
      frameOrigin: LOGIN_ORIGIN,
      frameUrl: `${LOGIN_ORIGIN}/otp-frame`,
      frameDocGen: asDocumentGeneration(1),
    };
    driver.frameId = otpFrameTarget.frameId;
    driver.frameDocGen = asDocumentGeneration(1);
    const origListFrames = driver.listFrames.bind(driver);
    const origResolveFrameInfo = driver.resolveFrameInfo.bind(driver);
    let resolveCount = 0;
    driver.listFrames = async () => [
      ...(await origListFrames()),
      {
        frameId: driver.frameId,
        framePath: otpFrameTarget.framePath,
        frameOrigin: LOGIN_ORIGIN,
        frameUrl: otpFrameTarget.frameUrl,
        frameDocGen: driver.frameDocGen,
        isMainFrame: false,
        isCrossOrigin: false,
      },
    ];
    driver.resolveFrameInfo = async () => {
      resolveCount += 1;
      // 1st call = pre-poll resolveLiveRecipientFrame (passes with frameDocGen=1)
      // 2nd call = post-poll revalidation right before driver.type -> frame replaced!
      if (resolveCount === 2) {
        driver.frameDocGen = asDocumentGeneration(2);
      }
      return {
        frameId: driver.frameId,
        framePath: otpFrameTarget.framePath,
        frameOrigin: LOGIN_ORIGIN,
        frameUrl: otpFrameTarget.frameUrl,
        frameDocGen: driver.frameDocGen,
        isMainFrame: false,
        isCrossOrigin: false,
      };
    };

    const midPollReplaced = await broker.rpc(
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
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameId: otpFrameTarget.frameId,
          framePath: otpFrameTarget.framePath,
          frameDocGen: 1,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: {
            kind: "frame",
            frame: otpFrameTarget,
            selector: "#otp",
          },
        },
      },
      "req_midpoll_replaced",
    );
    expect(midPollReplaced.ok).toBe(false);
    expect(midPollReplaced.error?.code).toBe("frame_replaced_mid_fill");
    expect(driver.typed).toHaveLength(0);
    expect(JSON.stringify(midPollReplaced)).not.toContain(secretCode);
    // Reservation was released cleanly on confirmed pre-injection failure.
    expect(ledger.listRecords()).toHaveLength(0);

    // 4. Failed `driver.type` fill releases the atomic reservation so a good code is never burned!
    driver.resolveFrameInfo = origResolveFrameInfo;
    driver.resolveFrameInfo = async () => ({
      frameId: driver.frameId,
      framePath: otpFrameTarget.framePath,
      frameOrigin: LOGIN_ORIGIN,
      frameUrl: otpFrameTarget.frameUrl,
      frameDocGen: driver.frameDocGen,
      isMainFrame: false,
      isCrossOrigin: false,
    });
    const origType = driver.type.bind(driver);
    let failNextTypePreDispatch = true;
    driver.type = async (target, text, sealed) => {
      if (failNextTypePreDispatch) {
        failNextTypePreDispatch = false;
        // Confirmed pre-write failure: zero characters were dispatched to the DOM.
        throw new ProvenPreDispatchMutationError("stale_ref");
      }
      await origType(target, text, sealed);
    };

    const failedFill = await broker.rpc(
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
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameId: otpFrameTarget.frameId,
          framePath: otpFrameTarget.framePath,
          frameDocGen: 2,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: {
            kind: "frame",
            frame: { ...otpFrameTarget, frameDocGen: asDocumentGeneration(2) },
            selector: "#otp",
          },
        },
      },
      "req_failed_fill",
    );
    expect(failedFill.ok).toBe(false);
    expect(driver.typed).toHaveLength(0);
    expect(JSON.stringify(failedFill)).not.toContain(secretCode);
    // Confirmed pre-write failure released the reservation so the code was NOT wasted!
    expect(ledger.listRecords()).toHaveLength(0);

    // 5. Retry after the confirmed pre-write failure injects once and commits permanently.
    const retryOk = await broker.rpc(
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
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameId: otpFrameTarget.frameId,
          framePath: otpFrameTarget.framePath,
          frameDocGen: 2,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: {
            kind: "frame",
            frame: { ...otpFrameTarget, frameDocGen: asDocumentGeneration(2) },
            selector: "#otp",
          },
        },
      },
      "req_retry_ok",
    );
    expect(retryOk.ok, JSON.stringify(retryOk.error)).toBe(true);
    expect(retryOk.result).toEqual({ injected: true, length: 6, submitted: false });
    expect(driver.typed).toEqual([{ selector: "#otp", text: secretCode, sealed: true }]);
    expect(ledger.listRecords()).toHaveLength(1);
    expect(ledger.listRecords()[0]?.status).toBe("consumed");

    // 6. Write-then-throw: once typing starts and an ordinary exception is thrown
    //    (e.g. partial keystrokes written before CDP disconnect), the reservation
    //    MUST NOT be released — it fails closed as `consumed` so the code cannot be reused!
    const partialWriteCode = "918273";
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${partialWriteCode}`,
      receivedAtMs: challengeStart + 100,
    });
    const partialTypedChars: string[] = [];
    driver.type = async (_target, text) => {
      partialTypedChars.push(text.slice(0, 3));
      throw new Error("cdp_disconnected_after_partial_write");
    };

    const writeThenThrowRes = await broker.rpc(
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
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameId: otpFrameTarget.frameId,
          framePath: otpFrameTarget.framePath,
          frameDocGen: 2,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: {
            kind: "frame",
            frame: { ...otpFrameTarget, frameDocGen: asDocumentGeneration(2) },
            selector: "#otp",
          },
        },
      },
      "req_write_then_throw",
    );
    expect(writeThenThrowRes.ok).toBe(false);
    expect(partialTypedChars).toEqual(["918"]);
    expect(JSON.stringify(writeThenThrowRes)).not.toContain(partialWriteCode);
    expect(
      ledger.listRecords().find((r) => r.codeHash === hashOtpCode(partialWriteCode))?.status,
    ).toBe("consumed");

    // Retrying after a write-then-throw MUST NOT reuse `partialWriteCode`!
    driver.type = origType;
    const reuseAfterPartialWrite = await broker.rpc(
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
          recipientFrameOrigin: LOGIN_ORIGIN,
          frameId: otpFrameTarget.frameId,
          framePath: otpFrameTarget.framePath,
          frameDocGen: 2,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: {
            kind: "frame",
            frame: { ...otpFrameTarget, frameDocGen: asDocumentGeneration(2) },
            selector: "#otp",
          },
        },
      },
      "req_no_reuse_after_partial_write",
    );
    expect(reuseAfterPartialWrite.ok).toBe(false);
    expect(reuseAfterPartialWrite.error?.code).toBe("no_new_code");

    // 7. Ownership-checked `markDelivering`: if a reservation is lost before typing,
    //    `markDelivering()` returns `false` and `match.markDelivering()` throws
    //    `otp_reservation_lost` so typing fails closed instead of silently proceeding!
    const lostOwnerCode = "467190";
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${lostOwnerCode}`,
      receivedAtMs: challengeStart + 150,
    });
    const matchWithLostOwner = await helper.resolveOtp({
      accountId: "acc_m5",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 0,
    });
    // Simulate reservation disappearing before `markDelivering` executes.
    ledger.release(matchWithLostOwner.messageRowId, lostOwnerCode);
    expect(ledger.markDelivering(matchWithLostOwner.messageRowId, lostOwnerCode)).toBe(false);
    expect(() => matchWithLostOwner.markDelivering()).toThrow(/otp_reservation_lost|reservation/i);
  });

  it("persists single-use consumption across OperatorBroker restarts, binds challengeStart to active vault.login, and finds codes in a busy inbox", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());
    const ceremonyJournalPath = join(fixture.dir, "ceremony-journal.wal.sqlite");

    const challengeStart = Date.now();
    const secretCode = "314159";

    // Busy inbox: insert 1 eligible Acme OTP right after challengeStart, followed
    // by 80 newer non-OTP chatter messages (well above any 50-row cap).
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${secretCode}`,
      receivedAtMs: challengeStart + 10,
    });
    for (let i = 1; i <= 80; i += 1) {
      fixture.insertMessage({
        sender: "+15550001111",
        displayName: "Group Chat",
        text: `Chatter message #${String(i)} — see you at lunch!`,
        receivedAtMs: challengeStart + 20 + i,
      });
    }

    // Broker #1 derives a durable `otp-ledger.wal.sqlite` alongside `ceremonyJournalPath`.
    const driver1 = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker1 = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      ceremonyJournalPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        boundAccountId: "acc_restart",
        trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      },
    });
    const session1 = await broker1.openReplSession(PRINCIPAL, {
      driver: driver1,
      accountId: "acc_restart",
    });

    const firstRes = await broker1.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: session1,
        method: "vault.otp",
        params: {
          contextId: driver1.contextId,
          pageId: driver1.pageId,
          docGen: driver1.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 100,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_broker1_otp",
    );
    expect(firstRes.ok, JSON.stringify(firstRes.error)).toBe(true);
    expect(driver1.typed).toEqual([{ selector: "#otp", text: secretCode, sealed: true }]);
    await broker1.shutdown();

    // Broker #2 restarts against the same `ceremonyJournalPath`:
    // 1. Committed `secretCode` MUST NOT replay!
    // 2. A `delivering` row left by a crash AFTER `driver.type` delivered the
    //    code (before `commit()`) MUST be promoted to `consumed` so it cannot
    //    be delivered a second time!
    // 3. A `reserved` row owned by another LIVE broker PID sharing the ledger
    //    MUST be left untouched!
    // 4. An undelivered `reserved` row from a crashed broker IS released at
    //    startup so the good code is not stranded!
    const crashUndeliveredCode = "602214";
    const crashUndeliveredRowId = fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${crashUndeliveredCode}`,
      receivedAtMs: challengeStart + 500,
    });
    const crashAfterDeliveryCode = "719403";
    const crashAfterDeliveryRowId = fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${crashAfterDeliveryCode}`,
      receivedAtMs: challengeStart + 600,
    });
    const livePeerCode = "830512";
    const livePeerRowId = fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${livePeerCode}`,
      receivedAtMs: challengeStart + 700,
    });

    const ledgerPath = join(fixture.dir, "otp-ledger.wal.sqlite");
    const preCrashLedger = new SqliteOtpLedger(ledgerPath, { recoverStaleReservations: false });
    // Undelivered crash: reserved, never reached `markDelivering` / `driver.type`.
    expect(
      preCrashLedger.reserve({
        messageRowId: crashUndeliveredRowId,
        code: crashUndeliveredCode,
        accountId: "acc_restart",
        service: "Acme Cloud",
        origin: LOGIN_ORIGIN,
      }),
    ).toBe(true);
    // Crash after delivery: reserved -> markDelivering (recorded before driver.type),
    // crashed before `commit()`.
    expect(
      preCrashLedger.reserve({
        messageRowId: crashAfterDeliveryRowId,
        code: crashAfterDeliveryCode,
        accountId: "acc_restart",
        service: "Acme Cloud",
        origin: LOGIN_ORIGIN,
      }),
    ).toBe(true);
    preCrashLedger.markDelivering(crashAfterDeliveryRowId, crashAfterDeliveryCode);
    preCrashLedger.close();

    // Live peer broker (distinct alive PID `process.ppid`) holding an active reservation.
    const livePeerPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : process.pid;
    const livePeerLedger = new SqliteOtpLedger(ledgerPath, {
      recoverStaleReservations: false,
      ownerPid: livePeerPid,
    });
    expect(
      livePeerLedger.reserve({
        messageRowId: livePeerRowId,
        code: livePeerCode,
        accountId: "acc_restart",
        service: "Acme Cloud",
        origin: LOGIN_ORIGIN,
      }),
    ).toBe(true);
    cleanupFns.push(() => livePeerLedger.close());

    // Two live `SqliteOtpLedger` handles in the SAME process:
    // Opening a second handle (which runs startup recovery!) MUST preserve a live
    // reservation owned by the first handle in the same process, AND ownership checks
    // prevent handle 2 from transitioning handle 1's reservation!
    const sameProcLiveCode = "941285";
    const sameProcLiveRowId = fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${sameProcLiveCode}`,
      receivedAtMs: challengeStart + 750,
    });
    const sameProcHandle1 = new SqliteOtpLedger(ledgerPath, { recoverStaleReservations: false });
    cleanupFns.push(() => sameProcHandle1.close());
    expect(
      sameProcHandle1.reserve({
        messageRowId: sameProcLiveRowId,
        code: sameProcLiveCode,
        accountId: "acc_restart",
        service: "Acme Cloud",
        origin: LOGIN_ORIGIN,
      }),
    ).toBe(true);
    const sameProcHandle2 = new SqliteOtpLedger(ledgerPath, { recoverStaleReservations: true });
    cleanupFns.push(() => sameProcHandle2.close());
    // Startup recovery on handle 2 preserved handle 1's live reservation!
    expect(sameProcHandle2.isConsumed(sameProcLiveRowId, sameProcLiveCode)).toBe(true);
    // Handle 2 does NOT own handle 1's reservation -> markDelivering MUST return false!
    expect(sameProcHandle2.markDelivering(sameProcLiveRowId, sameProcLiveCode)).toBe(false);
    // Handle 1 STILL owns its reservation -> markDelivering returns true and commits!
    expect(sameProcHandle1.markDelivering(sameProcLiveRowId, sameProcLiveCode)).toBe(true);
    sameProcHandle1.commit(sameProcLiveRowId, sameProcLiveCode);

    // Also verify `broker-bridge.ts` calls `markDelivering` BEFORE `driver.type` executes!
    let statusDuringType: string | undefined;
    const verifyDeliveringFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => verifyDeliveringFixture.close());
    const verifyDeliveringLedgerPath = join(verifyDeliveringFixture.dir, "delivering-check.sqlite");
    const deliveringCheckCode = "551927";
    verifyDeliveringFixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${deliveringCheckCode}`,
      receivedAtMs: challengeStart + 50,
    });
    const deliveringDriver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const origDeliveringType = deliveringDriver.type.bind(deliveringDriver);
    deliveringDriver.type = async (target, text, sealed) => {
      const Sqlite = loadBetterSqlite3();
      const inspector = new Sqlite(verifyDeliveringLedgerPath, { readonly: true });
      try {
        const row = inspector
          .prepare("SELECT status FROM otp_consumed_ledger WHERE code_hash = ?")
          .get(hashOtpCode(deliveringCheckCode)) as { status?: string } | undefined;
        statusDuringType = row?.status;
      } finally {
        inspector.close();
      }
      await origDeliveringType(target, text, sealed);
    };
    const deliveringBroker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      otpLedgerPath: verifyDeliveringLedgerPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: verifyDeliveringFixture.dbPath,
        boundAccountId: "acc_deliv",
        trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      },
    });
    cleanupFns.push(() => deliveringBroker.shutdown());
    const deliveringSession = await deliveringBroker.openReplSession(PRINCIPAL, {
      driver: deliveringDriver,
      accountId: "acc_deliv",
    });
    const deliveringRes = await deliveringBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: deliveringSession,
        method: "vault.otp",
        params: {
          contextId: deliveringDriver.contextId,
          pageId: deliveringDriver.pageId,
          docGen: deliveringDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_verify_delivering_before_type",
    );
    expect(deliveringRes.ok, JSON.stringify(deliveringRes.error)).toBe(true);
    expect(statusDuringType).toBe("delivering");

    const driver2 = new OtpRecordingDriver(LOGIN_ORIGIN);
    const broker2 = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      ceremonyJournalPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        boundAccountId: "acc_restart",
        trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      },
    });
    cleanupFns.push(() => broker2.shutdown());
    const session2 = await broker2.openReplSession(PRINCIPAL, {
      driver: driver2,
      accountId: "acc_restart",
    });

    // Startup recovery:
    // - `crashAfterDeliveryCode` (status='delivering') was promoted to `consumed` (NOT replayed!).
    // - `livePeerCode` (live peer PID reservation) was preserved untouched (NOT stolen!).
    // - ONLY `crashUndeliveredCode` (dead `reserved` that never typed) was freed and injected!
    const recoveredAfterCrash = await broker2.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: session2,
        method: "vault.otp",
        params: {
          contextId: driver2.contextId,
          pageId: driver2.pageId,
          docGen: driver2.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_broker2_recover_crash",
    );
    expect(recoveredAfterCrash.ok, JSON.stringify(recoveredAfterCrash.error)).toBe(true);
    expect(driver2.typed).toEqual([
      { selector: "#otp", text: crashUndeliveredCode, sealed: true },
    ]);

    // Confirm crash-after-delivery code is permanently consumed and NOT replayable!
    const afterRestartRes = await broker2.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: session2,
        method: "vault.otp",
        params: {
          contextId: driver2.contextId,
          pageId: driver2.pageId,
          docGen: driver2.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_broker2_replay",
    );
    expect(afterRestartRes.ok).toBe(false);
    expect(afterRestartRes.error?.code).toBe("no_new_code");
    expect(driver2.typed).toHaveLength(1);
    if (livePeerPid !== process.pid) {
      expect(livePeerLedger.isConsumed(livePeerRowId, livePeerCode)).toBe(true);
    }
    livePeerLedger.commit(livePeerRowId, livePeerCode);

    // Durable SqliteOtpLedger does NOT impose an unrequested 15-minute cap on
    // explicit caller `challengeStart` (a 30-minute-old explicit window is honored).
    const thirtyMinAgo = Date.now() - 30 * 60 * 1_000;
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud verification code is 404999",
      receivedAtMs: thirtyMinAgo + 1_000,
    });
    const oldExplicitRes = await broker2.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: session2,
        method: "vault.otp",
        params: {
          contextId: driver2.contextId,
          pageId: driver2.pageId,
          docGen: driver2.docGen,
          topOrigin: LOGIN_ORIGIN,
          service: "Acme Cloud",
          challengeStart: thirtyMinAgo,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp" },
        },
      },
      "req_broker2_explicit_30m",
    );
    expect(oldExplicitRes.ok, JSON.stringify(oldExplicitRes.error)).toBe(true);
    expect(driver2.typed.at(-1)).toEqual({ selector: "#otp", text: "404999", sealed: true });

    // Active `vault.login` supplies the DEFAULT `challengeStart` when caller omits it,
    // while an explicit caller `challengeStart` (e.g. a phone signup code requested
    // before a same-origin `vault.login`) is still accepted.
    const loginFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => loginFixture.close());
    const authority = new BrokerAuthority();
    const loginSessionId = await authority.open(PRINCIPAL, async () => ({
      targetId: "login-target",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    cleanupFns.push(() => authority.shutdown());
    const loginDriver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const loginHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: loginFixture.dbPath,
      boundAccountId: "acc_login_bind",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
    });
    cleanupFns.push(() => loginHelper.close());
    const loginBridge = new ReplBrokerBridge({
      authority,
      sessionId: loginSessionId,
      principal: PRINCIPAL,
      driver: loginDriver,
      getAccountId: () => "acc_login_bind",
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => ({ username: "alice@acme.example", password: "pw" }),
        resolveCardSecret: async () => null,
        resolveOtpSecret: async (sourceId, topOrigin, ctx) =>
          await loginHelper.resolveOtp({
            origin: topOrigin,
            ...(sourceId !== undefined ? { sourceId } : {}),
            ...(ctx?.accountId !== undefined ? { accountId: ctx.accountId } : {}),
            ...(ctx?.service !== undefined ? { service: ctx.service } : {}),
            ...(ctx?.challengeStart !== undefined ? { challengeStart: ctx.challengeStart } : {}),
            ...(ctx?.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
            ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
          }),
      },
    });
    cleanupFns.push(() => {
      loginBridge.close("test_done");
    });

    const preLoginTime = Date.now() - 5_000;
    loginFixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud verification code is 111000",
      receivedAtMs: preLoginTime,
    });

    const loginRes = await loginBridge.dispatch("call_login", "vault.login", {
      contextId: loginDriver.contextId,
      pageId: loginDriver.pageId,
      docGen: loginDriver.docGen,
      credentialId: "cred_acme",
      topOrigin: LOGIN_ORIGIN,
      fields: {
        usernameTarget: { kind: "selector", selector: "#email" },
        passwordTarget: { kind: "selector", selector: "#password" },
      },
    });
    expect(loginRes.ok, JSON.stringify(loginRes.error)).toBe(true);

    // Omitting `challengeStart` uses the broker-observed login time: pre-login 111000 is ignored!
    const beforePostLoginSms = await loginBridge.dispatch("call_otp_none_yet", "vault.otp", {
      contextId: loginDriver.contextId,
      pageId: loginDriver.pageId,
      docGen: loginDriver.docGen,
      topOrigin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      timeoutMs: 0,
      target: { kind: "selector", selector: "#otp" },
    });
    expect(beforePostLoginSms.ok).toBe(false);
    expect(beforePostLoginSms.error?.code).toBe("no_new_code");

    // Passing an explicit `challengeStart` before `vault.login` IS accepted (e.g. phone signup flow).
    const explicitPreLoginRes = await loginBridge.dispatch("call_otp_explicit_pre", "vault.otp", {
      contextId: loginDriver.contextId,
      pageId: loginDriver.pageId,
      docGen: loginDriver.docGen,
      topOrigin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart: preLoginTime,
      timeoutMs: 0,
      target: { kind: "selector", selector: "#otp" },
    });
    expect(explicitPreLoginRes.ok, JSON.stringify(explicitPreLoginRes.error)).toBe(true);
    expect(loginDriver.typed.at(-1)).toEqual({ selector: "#otp", text: "111000", sealed: true });

    // Post-login SMS is accepted automatically without caller supplying `challengeStart`!
    loginFixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud verification code is 928374",
      receivedAtMs: Date.now() + 25,
    });
    const postLoginOtp = await loginBridge.dispatch("call_otp_post_login", "vault.otp", {
      contextId: loginDriver.contextId,
      pageId: loginDriver.pageId,
      docGen: loginDriver.docGen,
      topOrigin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      timeoutMs: 100,
      target: { kind: "selector", selector: "#otp" },
    });
    expect(postLoginOtp.ok, JSON.stringify(postLoginOtp.error)).toBe(true);
    expect(loginDriver.typed.at(-1)).toEqual({ selector: "#otp", text: "928374", sealed: true });
  });

  it("enforces strict freshness cutoff on second-scale timestamps and bounds challengeStart to replay protection window", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    // Exact whole second boundary: stored second-scale timestamp normalizes to `secMs`.
    const secMs = Math.floor(Date.now() / 1_000) * 1_000;
    fixture.insertMessage({
      sender: "Acme Cloud",
      displayName: "Acme Cloud",
      text: "Your Acme Cloud verification code is 246810",
      receivedAtMs: secMs,
      timestampScale: "s",
    });

    const ledger = new InMemoryOtpLedger({ retentionMs: 60_000 });
    const helper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_fresh",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      ledger,
      maxChallengeAgeMs: 5 * 60_000,
    });
    cleanupFns.push(() => helper.close());

    // 1. Even 1ms after the normalized second-scale timestamp, message is strictly stale!
    await expect(
      helper.resolveOtp({
        accountId: "acc_fresh",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: secMs + 1,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });

    // 2. Arbitrarily old challengeStart outside the ledger's replay horizon is rejected.
    await expect(
      helper.resolveOtp({
        accountId: "acc_fresh",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: Date.now() - 120_000, // older than ledger's 60s retention!
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    // 3. Exact `challengeStart === secMs` (within replay window, normalized >= challengeStart) succeeds.
    const exactMatch = await helper.resolveOtp({
      accountId: "acc_fresh",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart: secMs,
      timeoutMs: 0,
    });
    expect(exactMatch.code).toBe("246810");
  });

  it("handles real WAL SQLITE_BUSY contention, respects absolute timeoutMs deadline, and makes at most one immediate attempt for timeoutMs: 0", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const expectedCode = "528194";

    // Hold a genuine SQLite EXCLUSIVE lock on the WAL database to force real SQLITE_BUSY on readers.
    fixture.writer.pragma("locking_mode = EXCLUSIVE");
    fixture.writer.exec("BEGIN EXCLUSIVE");
    fixture.insertMessage({
      sender: "Acme",
      text: `Acme Cloud verification code: ${expectedCode}`,
      receivedAtMs: challengeStart + 50,
    });

    // 1. Fake-clock deadline tests on locked WAL DB:
    //    - `timeoutMs: 0` makes exactly 1 immediate read attempt and 0 sleeps -> `db_busy`.
    //    - When backoff exceeds remaining budget, shorter waits are scheduled so retries
    //      keep observing strictly BEFORE the deadline while NEVER reading at/after deadline.
    //    - When sleep overshoots to or past the deadline, post-sleep check stops before reading.
    let fakeNow = 10_000;
    const lockedReadTimes: number[] = [];
    const lockedSleeps: number[] = [];
    const fakeClockBusyHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      maxBusyRetries: 10,
      busyRetryBudgetMs: 5_000,
      busyRetryBaseMs: 25,
      pollIntervalMs: 25,
      now: () => fakeNow,
      random: () => 0.5, // jitterFactor = 1.0 (exact backoff = 25, 40, 64, ...)
      sleep: async (ms) => {
        lockedSleeps.push(ms);
        fakeNow += ms;
      },
      onReadAttempt: (t) => {
        lockedReadTimes.push(t);
      },
    });
    cleanupFns.push(() => fakeClockBusyHelper.close());

    // 1a. `timeoutMs: 0` -> exactly 1 immediate attempt at t=10_000, 0 sleeps.
    await expect(
      fakeClockBusyHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: fakeNow - 100,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "db_busy" });
    expect(lockedReadTimes).toEqual([10_000]);
    expect(lockedSleeps).toEqual([]);

    // 1b. `timeoutMs: 25` (deadline = 10_025), first backoff = 25 -> schedules shorter waits
    //     strictly before 10_025 and NEVER issues a read at or after 10_025!
    lockedReadTimes.length = 0;
    lockedSleeps.length = 0;
    const busyStart1b = fakeNow;
    await expect(
      fakeClockBusyHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: busyStart1b - 100,
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ code: "db_busy" });
    expect(lockedReadTimes.length).toBeGreaterThanOrEqual(2);
    expect(lockedReadTimes.every((t) => t < busyStart1b + 25)).toBe(true);
    expect(lockedSleeps.every((ms) => ms > 0)).toBe(true);

    // 1c. `timeoutMs: 50` (deadline = busyStart + 50): every read occurs strictly `< deadline`,
    //     zero reads at or after `deadline`!
    lockedReadTimes.length = 0;
    lockedSleeps.length = 0;
    const busyStart1c = fakeNow;
    await expect(
      fakeClockBusyHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: busyStart1c - 100,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: "db_busy" });
    expect(lockedReadTimes[0]).toBe(busyStart1c);
    expect(lockedReadTimes[1]).toBe(busyStart1c + 25);
    expect(lockedReadTimes.every((t) => t < busyStart1c + 50)).toBe(true);

    // 1d. Sleep overshoot past deadline (sleep advances clock to exact deadline) -> post-sleep
    //     check rejects BEFORE starting a 2nd read at the deadline!
    let overshootNow = 20_000;
    const overshootReads: number[] = [];
    const overshootBusyHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      maxBusyRetries: 10,
      busyRetryBudgetMs: 5_000,
      busyRetryBaseMs: 20,
      now: () => overshootNow,
      random: () => 0.5,
      sleep: async (ms) => {
        // Simulate timer jitter overshooting 20ms sleep by 10ms -> lands exactly on deadline 20_030!
        overshootNow += ms + 10;
      },
      onReadAttempt: (t) => {
        overshootReads.push(t);
      },
    });
    cleanupFns.push(() => overshootBusyHelper.close());
    await expect(
      overshootBusyHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: overshootNow - 100,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({ code: "db_busy" });
    expect(overshootReads).toEqual([20_000]);

    // 2. Fake-clock deadline tests on EMPTY WAL DB (outer poll loop):
    const emptyFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => emptyFixture.close());
    let pollFakeNow = 30_000;
    const emptyReadTimes: number[] = [];
    const emptySleeps: number[] = [];
    const fakeClockPollHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: emptyFixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      pollIntervalMs: 25,
      now: () => pollFakeNow,
      sleep: async (ms) => {
        emptySleeps.push(ms);
        pollFakeNow += ms;
      },
      onReadAttempt: (t) => {
        emptyReadTimes.push(t);
      },
    });
    cleanupFns.push(() => fakeClockPollHelper.close());

    // 2a. `timeoutMs: 0` -> 1 immediate read, 0 sleeps -> `no_new_code`.
    await expect(
      fakeClockPollHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: pollFakeNow,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });
    expect(emptyReadTimes).toEqual([30_000]);
    expect(emptySleeps).toEqual([]);

    // 2b. `timeoutMs: 50`, `pollIntervalMs: 25` -> schedules shorter waits strictly before
    //     deadline and NEVER issues a read at or after deadline!
    emptyReadTimes.length = 0;
    emptySleeps.length = 0;
    const pollStart2b = pollFakeNow;
    await expect(
      fakeClockPollHelper.resolveOtp({
        accountId: "acc_busy",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: pollStart2b,
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: "no_new_code" });
    expect(emptyReadTimes[0]).toBe(pollStart2b);
    expect(emptyReadTimes[1]).toBe(pollStart2b + 25);
    expect(emptyReadTimes.every((t) => t < pollStart2b + 50)).toBe(true);

    // 2c. Short timeout SHORTER than `pollIntervalMs` (`timeoutMs: 120 < pollIntervalMs: 500`):
    //     a message arriving after the first empty read MUST be detected via a shorter wait!
    const shortPollFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => shortPollFixture.close());
    const shortPollStart = Date.now();
    const shortPollCode = "617283";
    let shortPollInserted = false;
    const shortPollHelper = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: shortPollFixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      pollIntervalMs: 500, // Deliberately much larger than timeoutMs!
      onPollEmpty: () => {
        if (!shortPollInserted) {
          shortPollInserted = true;
          shortPollFixture.insertMessage({
            sender: "Acme",
            text: `Your Acme Cloud verification code is ${shortPollCode}`,
            receivedAtMs: shortPollStart + 10,
          });
        }
      },
    });
    cleanupFns.push(() => shortPollHelper.close());
    const shortPollResolved = await shortPollHelper.resolveOtp({
      accountId: "acc_busy",
      origin: LOGIN_ORIGIN,
      challengeStart: shortPollStart,
      timeoutMs: 120,
    });
    expect(shortPollResolved.code).toBe(shortPollCode);
    shortPollResolved.commit();

    // 3. Short timeout SHORTER than `busyRetryBaseMs` (`timeoutMs: 250 < busyRetryBaseMs: 500`):
    //    when the WAL lock clears within the short timeout, the shorter retry wait MUST detect it!
    const releaseTimer = setTimeout(() => {
      fixture.writer.exec("COMMIT");
      fixture.writer.pragma("locking_mode = NORMAL");
      fixture.writer.exec("BEGIN IMMEDIATE; COMMIT;");
    }, 45);
    cleanupFns.push(() => clearTimeout(releaseTimer));

    const busySleepCalls: number[] = [];
    const helperRetrySuccess = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      maxBusyRetries: 8,
      busyRetryBudgetMs: 1_500,
      busyRetryBaseMs: 500, // Deliberately larger than timeoutMs!
      pollIntervalMs: 500,
      defaultTimeoutMs: 2_000,
      sleep: async (ms) => {
        busySleepCalls.push(ms);
        await new Promise((r) => setTimeout(r, ms));
      },
    });
    cleanupFns.push(() => helperRetrySuccess.close());

    const resolved = await helperRetrySuccess.resolveOtp({
      accountId: "acc_busy",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 250,
    });
    expect(resolved.code).toBe(expectedCode);
    expect(busySleepCalls.length).toBeGreaterThanOrEqual(1);
    expect(busySleepCalls[0]).toBeLessThan(250);

    // 4. Hold EXCLUSIVE lock across the ENTIRE bounded retry budget -> typed `db_busy` through ReplBrokerBridge!
    fixture.writer.pragma("locking_mode = EXCLUSIVE");
    fixture.writer.exec("BEGIN EXCLUSIVE");
    fixture.insertMessage({
      sender: "Acme",
      text: "Acme Cloud verification code: 774411",
      receivedAtMs: challengeStart + 200,
    });

    const helperBudgetExhausted = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_busy",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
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
        accountId: "acc_ambig",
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

    // Unprivileged caller `sourceId` or `service` CANNOT make CloudBeta eligible at an
    // unrelated origin!
    const cloudBetaCandidate = ambigErr.candidates!.find((c) => c.senderLabel === "CloudBeta")!;
    await expect(
      helper.resolveOtp({
        accountId: "acc_ambig",
        origin: "https://unrelated-shop.example",
        service: "CloudBeta",
        sourceId: cloudBetaCandidate.messageId,
        challengeStart,
        timeoutMs: 0,
      }),
    ).rejects.toMatchObject({ code: "ambiguous_match" });

    // ONLY a broker-verified `ownerApprovedSelection` disambiguates and selects CloudBeta!
    const selected = await helper.resolveOtp({
      accountId: "acc_ambig",
      origin: "https://unrelated-shop.example",
      ownerApprovedSelection: {
        approvalId: "appr_owner_cloudbeta",
        messageId: cloudBetaCandidate.messageId,
      },
      challengeStart,
      timeoutMs: 0,
    });
    expect(selected.code).toBe(codeBeta);
    expect(selected.senderLabel).toBe("CloudBeta");
  });

  it("selects newest code on same-sender resend and persists hashed single-use consumption in SqliteOtpLedger", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());
    const ledgerPath = join(fixture.dir, "otp-ledger.db");

    const challengeStart = Math.floor(Date.now() / 1_000) * 1_000;
    const firstCode = "100200";
    const latestCode = "718293";

    fixture.insertMessage({
      sender: "729725",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${firstCode}`,
      receivedAtMs: challengeStart,
      timestampScale: "s",
    });
    fixture.insertMessage({
      sender: "729725",
      displayName: "Acme Cloud",
      text: `Your Acme Cloud verification code is ${latestCode}`,
      receivedAtMs: challengeStart + 1_000,
      timestampScale: "s",
    });

    const helper1 = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_durable",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      ledgerPath,
    });
    const resolved = await helper1.resolveOtp({
      accountId: "acc_durable",
      origin: LOGIN_ORIGIN,
      service: "Acme Cloud",
      challengeStart,
      timeoutMs: 100,
    });
    expect(resolved.code).toBe(latestCode);
    resolved.commit();
    // Calling release() after commit() MUST be a no-op!
    resolved.release();
    helper1.close();

    // Verify ledger DB file contains the SHA-256 hash and NEVER the plaintext OTP digits!
    const rawLedgerBytes = readFileSync(ledgerPath).toString("latin1");
    expect(rawLedgerBytes).toContain(hashOtpCode(latestCode));
    expect(rawLedgerBytes).not.toContain(latestCode);

    // Reopen a brand-new helper against the same durable ledger -> latestCode cannot be replayed.
    const helper2 = new MacOsMessagesOtpHelper({
      enabled: true,
      dbPath: fixture.dbPath,
      boundAccountId: "acc_durable",
      trustedSenderOrigins: ACME_TRUSTED_SENDERS,
      ledger: new SqliteOtpLedger(ledgerPath),
    });
    cleanupFns.push(() => helper2.close());

    await expect(
      helper2.resolveOtp({
        accountId: "acc_durable",
        origin: LOGIN_ORIGIN,
        service: "Acme Cloud",
        challengeStart: challengeStart + 1_000,
        timeoutMs: 0,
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
    const sessionId = await defaultBroker.openReplSession(PRINCIPAL, {
      driver,
      accountId: "acc_env",
    });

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

    // 6. Production OperatorBroker env opt-in (`TRUSTY_SQUIRE_MACOS_MESSAGES_OTP=1`):
    //    - Without verified inbox-to-account binding, automatic injection is REFUSED (`ambiguous_match`).
    //    - With verified inbox-to-account binding (`boundAccountId` / `TRUSTY_SQUIRE_MACOS_MESSAGES_ACCOUNT_ID`)
    //      and trusted sender mapping (or exact WebOTP host), a DIFFERENT enrolled account is REFUSED
    //      with `permission_denied`, while the matching enrolled account injects cleanly!
    const envFixture = createMacOsChatDbFixture();
    cleanupFns.push(() => envFixture.close());
    const challengeStart = Date.now();
    envFixture.insertMessage({
      sender: "729725",
      text: "Your Acme Cloud verification code is 826419\n\n@login.acme-cloud.example #826419",
      receivedAtMs: challengeStart + 25,
    });
    process.env[MACOS_MESSAGES_OTP_OPT_IN_ENV] = "1";
    process.env[MACOS_MESSAGES_OTP_DB_PATH_ENV] = envFixture.dbPath;

    // 6a. Unbound production broker (no boundAccountId) MUST refuse automatic injection
    //     even AFTER serving a caller's account (which updates `servingAccountId()`).
    //     Serving an account must NEVER bootstrap an inbox-to-account binding!
    await defaultBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId,
        method: "browser.currentPage",
        params: {},
        account: {
          accountId: "acc_env",
          apiBaseUrl: "http://127.0.0.1:0",
          agentSessionToken: "tok_caller_session",
        },
      },
      "req_serve_caller_account_first",
    );
    const unboundEnvRes = await defaultBroker.rpc(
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
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp-env" },
        },
        account: {
          accountId: "acc_env",
          apiBaseUrl: "http://127.0.0.1:0",
          agentSessionToken: "tok_caller_session",
        },
      },
      "req_env_unbound_after_serving_refused",
    );
    expect(unboundEnvRes.ok).toBe(false);
    expect(unboundEnvRes.error?.code).toBe("ambiguous_match");
    expect(driver.typed).toHaveLength(0);

    // 6b. Production broker bound to enrolled account `acc_env`:
    //     - Different enrolled account `acc_other_enrolled` -> `permission_denied`!
    //     - Bound enrolled account `acc_env` -> injects cleanly!
    const boundEnvBroker = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      boundAccountId: "acc_env",
    });
    cleanupFns.push(() => boundEnvBroker.shutdown());
    const otherAccountDriver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const otherAccountSession = await boundEnvBroker.openReplSession(PRINCIPAL, {
      driver: otherAccountDriver,
      accountId: "acc_other_enrolled",
    });
    const wrongEnrolledRes = await boundEnvBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: otherAccountSession,
        method: "vault.otp",
        params: {
          contextId: otherAccountDriver.contextId,
          pageId: otherAccountDriver.pageId,
          docGen: otherAccountDriver.docGen,
          topOrigin: LOGIN_ORIGIN,
          challengeStart,
          timeoutMs: 0,
          target: { kind: "selector", selector: "#otp-env" },
        },
      },
      "req_env_wrong_enrolled_account",
    );
    expect(wrongEnrolledRes.ok).toBe(false);
    expect(wrongEnrolledRes.error?.code).toBe("permission_denied");
    expect(otherAccountDriver.typed).toHaveLength(0);

    const enrolledSession = await boundEnvBroker.openReplSession(PRINCIPAL, {
      driver,
      accountId: "acc_env",
    });
    const envRes = await boundEnvBroker.rpc(
      PRINCIPAL,
      {
        rpcVersion: 1,
        sessionId: enrolledSession,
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

  it("completes the full owner OTP selection flow over the daemon Unix socket using the `mcp otp` CLI", async () => {
    const fixture = createMacOsChatDbFixture();
    cleanupFns.push(() => fixture.close());

    const challengeStart = Date.now();
    const secretCode = "739154";
    const deniedCode = "294810";
    fixture.insertMessage({
      sender: "729725",
      text: `Your verification code is ${secretCode}`,
      receivedAtMs: challengeStart + 40,
      guid: "msg-daemon-cli-1",
    });
    fixture.insertMessage({
      sender: "+14155550198",
      text: `Your verification code is ${deniedCode}`,
      receivedAtMs: challengeStart + 60,
      guid: "msg-daemon-cli-2",
    });

    const socketDir = mkdtempSync(join(tmpdir(), "squire-m5-sock-"));
    chmodSync(socketDir, 0o700);
    cleanupFns.push(() => rmSync(socketDir, { recursive: true, force: true }));
    const socketPath = join(socketDir, "broker.sock");
    const tokenPath = join(socketDir, "otp-owner-approval.token");
    const journalPath = join(socketDir, "ceremony-journal.wal.sqlite");

    const driver = new OtpRecordingDriver(LOGIN_ORIGIN);
    const operator = new OperatorBroker({
      registryBaseUrl: "http://127.0.0.1:0",
      ceremonyJournalPath: journalPath,
      ownerApprovalTokenPath: tokenPath,
      macosMessagesOtp: {
        enabled: true,
        dbPath: fixture.dbPath,
        boundAccountId: "acc_daemon",
      },
    });
    cleanupFns.push(() => operator.shutdown());

    // Real daemon Unix socket listener matching `daemon.ts` dispatch.
    let connectedAgentPrincipal: BrokerPrincipal | undefined;
    const listener = await listenBroker(socketPath, {
      connected: async (principal, params) => {
        if (params.probe !== true) {
          connectedAgentPrincipal = principal;
        }
        return operator.connected();
      },
      call: async (principal, method, params, id) => {
        if (method === "otp_owner_pending" || method === "otp_owner_decide") {
          return await operator.call(principal, method, params, id);
        }
        return await operator.call(principal, method, params, id);
      },
      abort: (principal, requestId) => operator.cancel(principal, requestId),
      disconnect: async (principal, explicit) => {
        await operator.disconnect(principal, explicit);
      },
    });
    cleanupFns.push(() => listener.close());

    const agentClient = await BrokerClient.connect(socketPath);
    cleanupFns.push(() => agentClient.close());
    expect(connectedAgentPrincipal).toBeDefined();
    const sessionId = await operator.openReplSession(connectedAgentPrincipal!, {
      driver,
      accountId: "acc_daemon",
    });

    const runCliCapture = async (
      args: readonly string[],
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let outText = "";
      let errText = "";
      stdout.on("data", (chunk: Buffer) => {
        outText += chunk.toString("utf8");
      });
      stderr.on("data", (chunk: Buffer) => {
        errText += chunk.toString("utf8");
      });
      const exitCode = await runOtpCli(args, { stdout, stderr, env: {} });
      return { exitCode, stdout: outText, stderr: errText };
    };

    // 1. Agent calls `vault.otp` over the daemon socket -> `ambiguous_match` (sanitized candidates).
    const initialOtp = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.otp",
      params: {
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        challengeStart,
        timeoutMs: 0,
        target: { kind: "selector", selector: "#otp-daemon" },
      },
    })) as {
      ok: boolean;
      error?: { code: string; message: string };
      receipt: { otpCandidates?: Array<{ messageId: string }> };
    };
    expect(initialOtp.ok).toBe(false);
    expect(initialOtp.error?.code).toBe("ambiguous_match");
    expect(initialOtp.receipt.otpCandidates).toHaveLength(2);
    expect(JSON.stringify(initialOtp)).not.toContain(secretCode);
    expect(JSON.stringify(initialOtp)).not.toContain(deniedCode);

    // 2. Agent calls `vault.grant({ kind: "otp" })` over the daemon socket -> `approval_pending`.
    const grantStart = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.grant",
      params: {
        kind: "otp",
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        recipientFrameOrigin: LOGIN_ORIGIN,
        frameDocGen: driver.docGen,
        detail: {
          challengeStart,
          target: { kind: "selector", selector: "#otp-daemon" },
        },
      },
    })) as { ok: boolean; result?: { approved: boolean; status: string; approvalId: string } };
    expect(grantStart.ok).toBe(true);
    expect(grantStart.result?.status).toBe("approval_pending");
    const approvalId = grantStart.result!.approvalId;
    const ownerToken = readFileSync(tokenPath, "utf8").trim();
    expect(JSON.stringify(grantStart)).not.toContain(ownerToken);

    // 3. Wrong owner token file is refused over the daemon socket by the `mcp otp` CLI!
    const badTokenPath = join(socketDir, "wrong.token");
    writeFileSync(badTokenPath, "forged-owner-token", { mode: 0o600 });
    const unauthCli = await runCliCapture([
      "pending",
      "--socket",
      socketPath,
      "--token-file",
      badTokenPath,
      "--json",
    ]);
    expect(unauthCli.exitCode).toBe(1);
    expect(unauthCli.stderr).toContain("permission_denied");

    // 4. Owner inspects pending OTP choices over the daemon socket via `mcp otp pending --json`.
    const pendingCli = await runCliCapture([
      "pending",
      "--socket",
      socketPath,
      "--token-file",
      tokenPath,
      "--json",
    ]);
    expect(pendingCli.exitCode, pendingCli.stderr).toBe(0);
    expect(pendingCli.stdout).not.toContain(secretCode);
    expect(pendingCli.stdout).not.toContain(deniedCode);
    expect(pendingCli.stdout).not.toContain(ownerToken);
    const pendingPayload = JSON.parse(pendingCli.stdout) as {
      pending: Array<{ approvalId: string; candidates: Array<{ messageId: string }> }>;
    };
    expect(pendingPayload.pending).toHaveLength(1);
    expect(pendingPayload.pending[0]?.approvalId).toBe(approvalId);
    expect(pendingPayload.pending[0]?.candidates.map((c) => c.messageId).sort()).toEqual([
      "msg-daemon-cli-1",
      "msg-daemon-cli-2",
    ]);

    // 5. Owner approves `msg-daemon-cli-1` over the daemon socket via `mcp otp approve`.
    const approveCli = await runCliCapture([
      "approve",
      approvalId,
      "msg-daemon-cli-1",
      "--socket",
      socketPath,
      "--token-file",
      tokenPath,
      "--json",
    ]);
    expect(approveCli.exitCode, approveCli.stderr).toBe(0);
    expect(JSON.parse(approveCli.stdout)).toEqual({
      approvalId,
      status: "approved",
      selectedMessageId: "msg-daemon-cli-1",
    });

    // 6. Agent resumes `vault.grant` over the daemon socket -> approved and recorded in CeremonyJournal.
    const grantResumed = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.grant",
      params: {
        kind: "otp",
        approvalId,
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        recipientFrameOrigin: LOGIN_ORIGIN,
        frameDocGen: driver.docGen,
        detail: {
          challengeStart,
          target: { kind: "selector", selector: "#otp-daemon" },
        },
      },
    })) as { ok: boolean; result?: { approved: boolean; approvalId: string } };
    expect(grantResumed.ok).toBe(true);
    expect(grantResumed.result?.approved).toBe(true);

    // 7. Changing the recipient field within the same document is refused over the daemon socket.
    const wrongFieldOverSocket = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.otp",
      params: {
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        approvalId,
        challengeStart,
        timeoutMs: 0,
        target: { kind: "selector", selector: "#other-field" },
      },
    })) as { ok: boolean; error?: { code: string } };
    expect(wrongFieldOverSocket.ok).toBe(false);
    expect(wrongFieldOverSocket.error?.code).toBe("binding_mismatch");
    expect(driver.typed).toHaveLength(0);

    // 8. Exact pinned field over the daemon socket injects `secretCode` sealed once without leaking!
    const injectedOverSocket = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.otp",
      params: {
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        approvalId,
        challengeStart,
        timeoutMs: 0,
        target: { kind: "selector", selector: "#otp-daemon" },
      },
    })) as { ok: boolean; result?: { injected: boolean; length: number; submitted: boolean } };
    expect(injectedOverSocket.ok).toBe(true);
    expect(injectedOverSocket.result).toEqual({ injected: true, length: 6, submitted: false });
    expect(driver.typed).toEqual([{ selector: "#otp-daemon", text: secretCode, sealed: true }]);
    expect(JSON.stringify(injectedOverSocket)).not.toContain(secretCode);

    // 9. Owner denial path over the daemon socket (`mcp otp deny`).
    const grantToDeny = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.grant",
      params: {
        kind: "otp",
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        recipientFrameOrigin: LOGIN_ORIGIN,
        frameDocGen: driver.docGen,
        detail: {
          challengeStart,
          target: { kind: "selector", selector: "#otp-daemon" },
        },
      },
    })) as { ok: boolean; result?: { approvalId: string } };
    expect(grantToDeny.ok).toBe(true);
    const denyApprovalId = grantToDeny.result!.approvalId;
    const denyCli = await runCliCapture([
      "deny",
      denyApprovalId,
      "--reason",
      "not_my_login",
      "--socket",
      socketPath,
      "--token-file",
      tokenPath,
      "--json",
    ]);
    expect(denyCli.exitCode, denyCli.stderr).toBe(0);
    expect(JSON.parse(denyCli.stdout)).toEqual({
      approvalId: denyApprovalId,
      status: "denied",
    });
    const resumedDenied = (await agentClient.call("rpc", {
      rpcVersion: 1,
      sessionId,
      method: "vault.grant",
      params: {
        kind: "otp",
        approvalId: denyApprovalId,
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        topOrigin: LOGIN_ORIGIN,
        recipientFrameOrigin: LOGIN_ORIGIN,
        frameDocGen: driver.docGen,
        detail: {
          challengeStart,
          target: { kind: "selector", selector: "#otp-daemon" },
        },
      },
    })) as { ok: boolean; error?: { code: string; message: string } };
    expect(resumedDenied.ok).toBe(false);
    expect(resumedDenied.error?.code).toBe("approval_denied");
    expect(resumedDenied.error?.message).toContain("not_my_login");
  });
});
