// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
}));

import LoginPage from "../../login/page";
import InstallPage from "../page";
import InstallDonePage from "../done/page";

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("daylight onboarding pages (/login, /install, /install/done)", () => {
  it("renders /login with bare A1 SquireMark, OAuth links, next param, and error alerts", () => {
    window.history.replaceState({}, "", "/login?error=denied&next=%2Fvault%2Fsettings");
    const { container } = render(<LoginPage />);

    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Sign-in was cancelled.");
    expect(container.textContent).not.toContain("{ }");

    const google = screen.getByRole("link", { name: /Continue with Google/ });
    expect(google.getAttribute("href")).toBe(
      "/v1/auth/oauth/google/start?next=%2Fvault%2Fsettings",
    );
    const github = screen.getByRole("link", { name: /Continue with GitHub/ });
    expect(github.getAttribute("href")).toBe(
      "/v1/auth/oauth/github/start?next=%2Fvault%2Fsettings",
    );
  });

  it("preserves /install wizard state machine, advanced preferences, and Finish flow", async () => {
    window.history.replaceState({}, "", "/install?token=tok_abc");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_abc/state") {
        return Promise.resolve({ status: "claimed", agent_identity: "Claude Code" });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: true, identities: ["google"] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockResolvedValue({ ok: true });

    render(<InstallPage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Set up Trusty Squire" })).toBeTruthy());
    expect(screen.getByText("Connect Claude Code to your account.")).toBeTruthy();
    expect(screen.getByText("Google: connected")).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(screen.getByText("Skipped")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Finish" }));
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith(
        "/v1/mcp/install/tok_abc/finish",
        undefined,
        expect.any(AbortSignal),
      ),
    );
    expect(router.push).toHaveBeenCalledWith("/install/done");
  });

  it("renders /install/done with Connected heading and vault link", () => {
    render(<InstallDonePage />);
    expect(screen.getByRole("heading", { name: "Connected" })).toBeTruthy();
    const vaultLink = screen.getByRole("link", { name: "Open your vault" });
    expect(vaultLink.getAttribute("href")).toBe("/vault");
  });
});
