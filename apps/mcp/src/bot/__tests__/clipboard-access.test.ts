import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import {
  ensureOriginClipboardPermission,
  readPageClipboardResult,
  writeDocumentBoundClipboard,
  type CaptureDocumentBinding,
} from "../clipboard-access.js";

function mockPage(options: {
  url?: string;
  isClosed?: boolean;
  permissionSequence?: Array<{
    ok: boolean;
    clipboardRead: string;
    clipboardWrite: string;
    geolocation: string;
    origin: string;
  }>;
  grantPermissions?: ReturnType<typeof vi.fn>;
  evaluateImpl?: (fn: unknown, arg?: unknown) => Promise<unknown>;
}) {
  const grantPermissions = options.grantPermissions ?? vi.fn(async () => undefined);
  let permCall = 0;
  const sequence = options.permissionSequence ?? [
    {
      ok: true,
      clipboardRead: "prompt",
      clipboardWrite: "prompt",
      geolocation: "prompt",
      origin: "https://app.example.test",
    },
    {
      ok: true,
      clipboardRead: "granted",
      clipboardWrite: "granted",
      geolocation: "prompt",
      origin: "https://app.example.test",
    },
  ];
  const evaluate = vi.fn(async (fn: unknown, arg?: unknown) => {
    if (options.evaluateImpl !== undefined) {
      return await options.evaluateImpl(fn, arg);
    }
    const next = sequence[Math.min(permCall, sequence.length - 1)]!;
    permCall += 1;
    return next;
  });
  const page = {
    url: () => options.url ?? "https://app.example.test/keys",
    isClosed: () => options.isClosed ?? false,
    bringToFront: vi.fn(async () => undefined),
    context: () => ({ grantPermissions }),
    evaluate,
  } as unknown as Page;
  return { page, grantPermissions, evaluate };
}

describe("ensureOriginClipboardPermission", () => {
  it("returns early only when BOTH clipboard-read and clipboard-write are granted", async () => {
    const { page, grantPermissions } = mockPage({
      permissionSequence: [
        {
          ok: true,
          clipboardRead: "granted",
          clipboardWrite: "granted",
          geolocation: "prompt",
          origin: "https://app.example.test",
        },
      ],
    });
    const result = await ensureOriginClipboardPermission(page);
    expect(result).toEqual({ granted: true, origin: "https://app.example.test" });
    expect(grantPermissions).not.toHaveBeenCalled();
  });

  it("does NOT return early when clipboard-read is granted but clipboard-write is prompt", async () => {
    const { page, grantPermissions } = mockPage({
      permissionSequence: [
        {
          ok: true,
          clipboardRead: "granted",
          clipboardWrite: "prompt",
          geolocation: "prompt",
          origin: "https://app.example.test",
        },
        {
          ok: true,
          clipboardRead: "granted",
          clipboardWrite: "granted",
          geolocation: "prompt",
          origin: "https://app.example.test",
        },
      ],
    });
    const result = await ensureOriginClipboardPermission(page);
    expect(result).toEqual({ granted: true, origin: "https://app.example.test" });
    expect(grantPermissions).toHaveBeenCalledTimes(1);
    expect(grantPermissions).toHaveBeenCalledWith(["clipboard-read", "clipboard-write"], {
      origin: "https://app.example.test",
    });
  });

  it("preserves geolocation when already granted while scoping to the page origin", async () => {
    const { page, grantPermissions } = mockPage({
      permissionSequence: [
        {
          ok: true,
          clipboardRead: "prompt",
          clipboardWrite: "prompt",
          geolocation: "granted",
          origin: "https://app.example.test",
        },
        {
          ok: true,
          clipboardRead: "granted",
          clipboardWrite: "granted",
          geolocation: "granted",
          origin: "https://app.example.test",
        },
      ],
    });
    const result = await ensureOriginClipboardPermission(page);
    expect(result).toEqual({ granted: true, origin: "https://app.example.test" });
    expect(grantPermissions).toHaveBeenCalledWith(
      ["clipboard-read", "clipboard-write", "geolocation"],
      { origin: "https://app.example.test" },
    );
  });

  it("returns granted: false when grantPermissions rejects", async () => {
    const grantPermissions = vi.fn(async () => {
      throw new Error("denied by policy");
    });
    const { page } = mockPage({ grantPermissions });
    const result = await ensureOriginClipboardPermission(page);
    expect(result.granted).toBe(false);
    expect(result.reason).toContain("grant_denied");
  });

  it("returns granted: false when permissions stay denied after grantPermissions", async () => {
    const { page } = mockPage({
      permissionSequence: [
        {
          ok: true,
          clipboardRead: "prompt",
          clipboardWrite: "prompt",
          geolocation: "prompt",
          origin: "https://app.example.test",
        },
        {
          ok: true,
          clipboardRead: "denied",
          clipboardWrite: "granted",
          geolocation: "prompt",
          origin: "https://app.example.test",
        },
      ],
    });
    const result = await ensureOriginClipboardPermission(page);
    expect(result).toEqual({
      granted: false,
      origin: "https://app.example.test",
      reason: "permission_denied",
    });
  });

  it("rejects opaque origins without calling grantPermissions", async () => {
    const { page, grantPermissions } = mockPage({ url: "about:blank" });
    const result = await ensureOriginClipboardPermission(page);
    expect(result).toEqual({ granted: false, reason: "opaque_origin" });
    expect(grantPermissions).not.toHaveBeenCalled();
  });
});

describe("readPageClipboardResult & writeDocumentBoundClipboard", () => {
  const binding: CaptureDocumentBinding = {
    token: "doc-token-a",
    origin: "https://origin-a.example.test",
  };

  it("aborts immediately on cross-origin document change without granting or reading", async () => {
    const grantPermissions = vi.fn(async () => undefined);
    const evaluateImpl = vi.fn(async () => ({ ok: true, text: "should-not-run" }));
    const { page } = mockPage({
      url: "https://origin-b.example.test/other",
      grantPermissions,
      evaluateImpl,
    });
    const read = await readPageClipboardResult(page, {
      grantPermission: true,
      focusPage: false,
      expectedDocument: binding,
    });
    expect(read).toEqual({ ok: false, reason: "document_changed" });
    expect(grantPermissions).not.toHaveBeenCalled();
    expect(evaluateImpl).not.toHaveBeenCalled();

    const write = await writeDocumentBoundClipboard(page, binding, "prior-clipboard");
    expect(write).toEqual({ ok: false, reason: "document_changed" });
    expect(evaluateImpl).not.toHaveBeenCalled();
  });

  it("reports document_changed when evaluation fails due to navigation", async () => {
    const { page } = mockPage({
      url: "https://origin-a.example.test/keys",
      evaluateImpl: async () => {
        throw new Error("Execution context was destroyed, most likely because of a navigation.");
      },
    });
    const read = await readPageClipboardResult(page, {
      grantPermission: false,
      focusPage: false,
    });
    expect(read).toEqual({ ok: false, reason: "document_changed" });
  });
});
