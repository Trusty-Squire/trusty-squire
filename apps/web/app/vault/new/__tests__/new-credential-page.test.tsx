// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const apiPost = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/vault/new",
}));

vi.mock("../../../lib/api", () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly data?: unknown,
    ) {
      super(message);
      this.name = "ApiError";
    }
  }
  return {
    ApiError,
    apiGet: vi.fn().mockResolvedValue({ billing_enabled: false }),
    apiPost,
  };
});

import { ApiError } from "../../../lib/api";
import NewCredentialPage from "../page";

beforeEach(() => {
  router.push.mockReset();
  router.replace.mockReset();
  apiPost.mockReset();
});

afterEach(() => cleanup());

describe("/vault/new — duplicate (service, label) conflict (R1)", () => {
  it("expands Advanced, focuses Label, shows conflict error on 409, then saves with a distinct label", async () => {
    apiPost
      .mockRejectedValueOnce(
        new ApiError(409, "credential_already_exists", {
          error: "credential_already_exists",
          service: "Lulu.com",
          label: "default",
        }),
      )
      .mockResolvedValueOnce({
        reference: "vault://acct/sub/new",
        service: "Lulu.com",
        label: "prod",
        updated: false,
      });

    render(<NewCredentialPage />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Service"), "Lulu.com");
    await user.type(screen.getByLabelText("Secret"), "prod-secret-value");
    expect(screen.queryByLabelText("Label")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain('A credential for "Lulu.com" with label "default" already exists');
    expect(alert.textContent).toContain("distinct label");
    expect(router.push).not.toHaveBeenCalled();

    const labelInput = screen.getByLabelText("Label") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(labelInput));

    await user.clear(labelInput);
    await user.type(labelInput, "prod");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/vault"));
    expect(apiPost).toHaveBeenNthCalledWith(2, "/v1/vault/credentials/manual", {
      service: "Lulu.com",
      label: "prod",
      value: "prod-secret-value",
    });
  });

  it("reopens Advanced and focuses Label when Advanced is collapsed while save is pending", async () => {
    let rejectRequest!: (err: Error) => void;
    apiPost.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );

    render(<NewCredentialPage />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Service"), "Lulu.com");
    await user.type(screen.getByLabelText("Secret"), "prod-secret-value");

    // Open Advanced before submitting so the submit handler closes over advanced === true.
    const advancedToggle = screen.getByRole("button", { name: /Advanced/i });
    await user.click(advancedToggle);
    expect(screen.getByLabelText("Label")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save" }));

    // Collapse Advanced while the save request is still in flight.
    await user.click(advancedToggle);
    expect(screen.queryByLabelText("Label")).toBeNull();

    rejectRequest(
      new ApiError(409, "credential_already_exists", {
        error: "credential_already_exists",
        service: "Lulu.com",
        label: "default",
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain('A credential for "Lulu.com" with label "default" already exists');
    const labelInput = await screen.findByLabelText("Label");
    await waitFor(() => expect(document.activeElement).toBe(labelInput));
  });
});
