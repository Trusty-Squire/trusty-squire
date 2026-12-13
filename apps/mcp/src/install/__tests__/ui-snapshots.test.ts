// rc.6 CLI polish — pins the rendered output of ui.ts helpers with
// colors stripped (chalk level=0) so the test asserts the structural
// content (prefix glyphs, layout, link wrapping) without locking us
// into specific color codes.
//
// What this covers:
//   - Glyph prefixes (▸ ✓ ⚠ ✗ ℹ) match the design system
//   - Section header renders as "N/M · Label"
//   - Divider renders as a hairline `─` run
//   - link() produces OSC 8 escape codes when stdout is TTY, raw
//     URL when piped
//   - panel() emits clack-style linework with the supplied body

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import chalk from "chalk";
import * as ui from "../ui.js";

// Capture lines written via console.warn / console.error so we can
// assert on the rendered text. Vitest mocks reset between tests.
let warned: string[] = [];
let errored: string[] = [];

beforeAll(() => {
  // Strip ANSI so snapshots are deterministic across CI/local + TTY/pipe.
  chalk.level = 0;
});

beforeEach(() => {
  warned = [];
  errored = [];
  vi.spyOn(console, "warn").mockImplementation((msg?: unknown) => {
    warned.push(String(msg ?? ""));
  });
  vi.spyOn(console, "error").mockImplementation((msg?: unknown) => {
    errored.push(String(msg ?? ""));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ui glyph prefixes", () => {
  it("step uses ▸", () => {
    ui.step("Issuing token");
    expect(warned[0]).toBe("▸ Issuing token");
  });

  it("success uses ✓", () => {
    ui.success("done");
    expect(warned[0]).toBe("✓ done");
  });

  it("warn uses ⚠", () => {
    ui.warn("residential proxy not set");
    expect(warned[0]).toBe("⚠ residential proxy not set");
  });

  it("fail uses ✗", () => {
    ui.fail("install aborted");
    expect(warned[0]).toBe("✗ install aborted");
  });

  it("info uses ℹ", () => {
    ui.info("optional advisory");
    expect(warned[0]).toBe("ℹ optional advisory");
  });
});

describe("ui.section — numbered section header", () => {
  it("renders as 'N/M · Label' with a leading blank line", () => {
    ui.section(1, 2, "Account");
    // Two warns: blank, then header
    expect(warned).toEqual(["", "1/2 · Account"]);
  });
});

describe("ui.heading", () => {
  it("renders the title between blank lines", () => {
    ui.heading("Trusty Squire");
    expect(warned).toEqual(["", "Trusty Squire", ""]);
  });
});

describe("ui.divider — hairline rule", () => {
  it("emits a row of ─ characters", () => {
    ui.divider();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^─+$/);
  });
});

describe("ui.link — OSC 8 hyperlinks", () => {
  const originalIsTTY = process.stdout.isTTY;

  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", {
      value: originalIsTTY,
      configurable: true,
    });
  });

  it("returns raw 'label (url)' when stdout is NOT a TTY", () => {
    Object.defineProperty(process.stdout, "isTTY", {
      value: false,
      configurable: true,
    });
    const out = ui.link("https://example.com/x", "Example");
    expect(out).toBe("Example (https://example.com/x)");
  });

  it("returns the raw URL when piped without a label", () => {
    Object.defineProperty(process.stdout, "isTTY", {
      value: false,
      configurable: true,
    });
    const out = ui.link("https://example.com/x");
    expect(out).toBe("https://example.com/x");
  });

  it("wraps in OSC 8 escapes when stdout IS a TTY", () => {
    Object.defineProperty(process.stdout, "isTTY", {
      value: true,
      configurable: true,
    });
    const out = ui.link("https://example.com/x");
    // OSC 8 sequence: \x1b]8;;<url>\x1b\\<text>\x1b]8;;\x1b\\
    expect(out).toContain("\x1b]8;;https://example.com/x\x1b\\");
    expect(out).toContain("https://example.com/x");
    expect(out).toMatch(/\x1b\]8;;\x1b\\$/);
  });
});

describe("ui.panel", () => {
  it("renders clack-style note linework around the body", () => {
    ui.panel("hello");
    expect(warned).toHaveLength(1);
    const out = warned[0]!;
    expect(out).toContain("┌");
    expect(out).toContain("│");
    expect(out).toContain("└");
    expect(out).toContain("hello");
  });

  it("keeps a setup URL contiguous when output is piped to another process", () => {
    const originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", {
      value: false,
      configurable: true,
    });
    try {
      const token = "x".repeat(43);
      const url = `https://trustysquire.ai/install?token=${token}`;
      ui.panel(`Open this URL to sign in and confirm:\n\n  ${ui.link(url)}`, {
        color: "wine",
        title: "sign in",
      });

      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain(url);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", {
        value: originalIsTTY,
        configurable: true,
      });
    }
  });
});

describe("ui.enableAutoWrap and ui.startTransientSpinner", () => {
  function fakeTtyStream(isTTY: boolean) {
    const writes: string[] = [];
    const cursorTo = vi.fn(() => {
      writes.push("\x1b[1G");
      return true;
    });
    const clearLine = vi.fn(() => {
      writes.push("\x1b[0K");
      return true;
    });
    const moveCursor = vi.fn(() => true);
    const stream = {
      isTTY,
      columns: 80,
      write: vi.fn((chunk: string) => {
        writes.push(chunk);
        return true;
      }),
      ...(isTTY ? { cursorTo, clearLine, moveCursor } : {}),
    } as unknown as NodeJS.WriteStream;
    return { stream, writes, cursorTo, clearLine };
  }

  it("emits DECAWM auto-wrap enable only on enabled TTY streams", () => {
    const tty = fakeTtyStream(true);
    ui.enableAutoWrap({ stream: tty.stream });
    expect(tty.writes).toEqual(["\x1b[?7h"]);

    const disabled = fakeTtyStream(true);
    ui.enableAutoWrap({ stream: disabled.stream, disabled: true });
    expect(disabled.writes).toEqual([]);

    const piped = fakeTtyStream(false);
    ui.enableAutoWrap({ stream: piped.stream });
    expect(piped.writes).toEqual([]);
  });

  it("spins on TTY stderr, clears cleanly on stop(), and writes zero bytes on non-TTY or disabled", () => {
    const piped = fakeTtyStream(false);
    const noOpPiped = ui.startTransientSpinner("Starting sign-in…", { stream: piped.stream });
    noOpPiped.update("Still starting…");
    noOpPiped.stop();
    expect(piped.writes).toEqual([]);

    const jsonDisabled = fakeTtyStream(true);
    const noOpDisabled = ui.startTransientSpinner("Starting sign-in…", {
      stream: jsonDisabled.stream,
      disabled: true,
    });
    noOpDisabled.stop();
    expect(jsonDisabled.writes).toEqual([]);

    const tty = fakeTtyStream(true);
    const beforeSigintCount = process.listenerCount("SIGINT");
    const spinner = ui.startTransientSpinner("Starting sign-in…", { stream: tty.stream });
    expect(process.listenerCount("SIGINT")).toBe(beforeSigintCount + 1);
    expect(tty.writes.join("")).toContain("Starting sign-in…");
    expect(tty.writes.join("")).toContain("\x1b[?25l");
    spinner.stop();
    spinner.stop(); // idempotent
    expect(process.listenerCount("SIGINT")).toBe(beforeSigintCount);
    expect(tty.clearLine).toHaveBeenCalled();
    expect(tty.writes.join("")).toContain("\x1b[?25h");
  });

  it("stops and clears the active spinner on SIGINT and preserves interrupt termination", () => {
    const tty = fakeTtyStream(true);
    const existingListeners = process.listeners("SIGINT");
    // Temporarily detach existing SIGINT listeners so we can verify re-raise behavior safely.
    for (const listener of existingListeners) {
      process.off("SIGINT", listener as () => void);
    }
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      ui.startTransientSpinner("Starting sign-in…", { stream: tty.stream });
      expect(tty.writes.join("")).toContain("Starting sign-in…");
      tty.clearLine.mockClear();

      process.emit("SIGINT");

      expect(tty.clearLine).toHaveBeenCalled();
      expect(tty.writes.join("")).toContain("\x1b[?25h");
      expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGINT");
    } finally {
      killSpy.mockRestore();
      for (const listener of existingListeners) {
        process.on("SIGINT", listener as () => void);
      }
    }
  });
});
