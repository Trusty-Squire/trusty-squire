// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LandingCopyButton } from "../LandingCopyButton";
import { LandingRail } from "../LandingRail";

function mockMatchMedia(reduced: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mockMatchMedia(false);
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LandingRail", () => {
  it("renders the full Without Squire rows deterministically on initial mount", () => {
    render(<LandingRail />);

    expect(screen.getByRole("button", { name: "Without Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "With Squire" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.getByText("Stalls on auth & cards")).not.toBeNull();
    expect(screen.getByText("Doing browser chores")).not.toBeNull();
    expect(screen.getAllByText("Blocked:").length).toBe(3);
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
  });

  it("toggles cleanly between Without Squire and With Squire", () => {
    render(<LandingRail />);

    fireEvent.click(screen.getByRole("button", { name: "With Squire" }));
    expect(screen.getByRole("button", { name: "With Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.getByText("Unstoppable · 0 detours")).not.toBeNull();
    expect(screen.getByText("Nothing needs you.")).not.toBeNull();
    expect(screen.getByText("Signs up on Shopify & vaults Admin API token")).not.toBeNull();
    expect(screen.getByText("1 Face ID tap")).not.toBeNull();
    expect(screen.queryByText("Blocked:")).toBeNull();

    // Switching back resets immediately and stops the auto-loop.
    fireEvent.click(screen.getByRole("button", { name: "Without Squire" }));
    expect(screen.getByRole("button", { name: "Without Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getAllByText("Blocked:").length).toBe(3);
    expect(screen.queryByText("Nothing needs you.")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
  });

  it("stops auto-looping and snaps transitions immediately under prefers-reduced-motion", () => {
    mockMatchMedia(true);
    render(<LandingRail />);

    // Auto-loop stays stopped under reduced motion.
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.getByRole("button", { name: "Without Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByText("Nothing needs you.")).toBeNull();

    // Clicking With Squire updates immediately without waiting on stagger timers.
    fireEvent.click(screen.getByRole("button", { name: "With Squire" }));
    expect(screen.getByText("Nothing needs you.")).not.toBeNull();
    expect(screen.getByText("Unstoppable · 0 detours")).not.toBeNull();
  });

  it("supports deterministic ?state=after and ?state=before previews", () => {
    window.history.replaceState({}, "", "/?state=after");
    const { unmount } = render(<LandingRail />);

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(screen.getByRole("button", { name: "With Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByText("Nothing needs you.")).not.toBeNull();

    unmount();
    window.history.replaceState({}, "", "/?state=before");
    render(<LandingRail />);

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(screen.getByRole("button", { name: "Without Squire" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
  });
});

describe("LandingCopyButton", () => {
  it("copies the MCP connect command and resets feedback after 1400ms", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      writable: true,
      configurable: true,
      value: { writeText },
    });

    render(<LandingCopyButton ariaLabel="Copy install command" />);
    const btn = screen.getByRole("button", { name: "Copy install command" });

    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("npx @trusty-squire/mcp connect");
    expect(btn.textContent).toContain("Copied");

    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(btn.textContent).not.toContain("Copied");
  });

  it("returns silently without showing Copied when clipboard access is denied", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", {
      writable: true,
      configurable: true,
      value: { writeText },
    });

    render(<LandingCopyButton />);
    const btn = screen.getByRole("button", { name: "Copy install command" });

    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(btn.textContent).not.toContain("Copied");
  });
});
