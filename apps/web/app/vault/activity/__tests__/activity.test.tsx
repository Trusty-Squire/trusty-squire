// @vitest-environment happy-dom
// Activity timeline — card / payment / grant events render legibly next to
// the credential events, with All / Auth / Payments filter pills and Export JSON.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/vault/activity",
  useParams: () => ({}),
}));
vi.mock("../../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
  timeAgo: () => "1d ago",
}));

import ActivityPage from "../page";

const EVENTS = [
  {
    id: "e1",
    type: "vault.card_stored",
    emitted_at: "2026-07-20T10:00:00.000Z",
    reference: "card://c1",
    requester: "user",
    label: "Personal Visa",
    brand: "Visa",
    last4: "4242",
  },
  {
    id: "e2",
    type: "vault.payment_executed",
    emitted_at: "2026-07-20T11:00:00.000Z",
    reference: "pay://p1",
    requester: "agent",
    merchant: "Synthetic Books",
    amount_cents: 1234,
    currency: "USD",
    last4: "4242",
    payment_status: "approved",
  },
  {
    id: "e3",
    type: "vault.card_deleted",
    emitted_at: "2026-07-20T12:00:00.000Z",
    reference: "card://c1",
    requester: "user",
    label: "Personal Visa",
    last4: "4242",
  },
  {
    id: "e5",
    type: "vault.payment_executed",
    emitted_at: "2026-07-20T12:30:00.000Z",
    reference: "pay://p2",
    requester: "agent",
    merchant: "Japan Flower Shop",
    amount_cents: 9845,
    currency: "JPY",
    last4: "4242",
    payment_status: "approved",
  },
  {
    id: "e4",
    type: "vault.grant_minted",
    emitted_at: "2026-07-20T13:00:00.000Z",
    reference: "vault://a/s/REF",
    requester: "agent",
    service: "openrouter",
    grant_id: "grant_1",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/auth/whoami") {
      return Promise.resolve({
        signed_in: true,
        email: "user@example.test",
        display_name: "Test",
        identities: ["google"],
      });
    }
    if (path.startsWith("/v1/vault/audit")) {
      return Promise.resolve({ events: EVENTS, next_before: null });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
});
afterEach(() => cleanup());

describe("activity timeline — Console v4 filters and events", () => {
  it("renders card lifecycle rows with label + last4 and Export JSON link", async () => {
    render(<ActivityPage />);
    await waitFor(() => expect(screen.getByText("Card added")).toBeTruthy());
    expect(screen.getByText("Card removed")).toBeTruthy();
    expect(screen.getAllByText("Personal Visa ··4242")).toHaveLength(2);
    const exportLink = screen.getByRole("link", { name: "Export JSON" });
    expect(exportLink.getAttribute("href")).toBe("/v1/vault/export");
  });

  it("filters events by All, Auth, and Payments", async () => {
    render(<ActivityPage />);
    await waitFor(() => expect(screen.getByRole("button", { name: "All (5)" })).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Auth (1)" }));
    expect(screen.getByText("Grant minted")).toBeTruthy();
    expect(screen.queryByText("Card added")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Payments (4)" }));
    expect(screen.getByText("Card added")).toBeTruthy();
    expect(screen.queryByText("Grant minted")).toBeNull();
  });

  it("renders a payment row with merchant + amount + last4, never a PAN", async () => {
    const { container } = render(<ActivityPage />);
    await waitFor(() => expect(screen.getAllByText("Payment").length).toBeGreaterThanOrEqual(2));
    expect(screen.getByText("Synthetic Books — USD 12.34 ··4242")).toBeTruthy();
    expect(screen.getByText("Japan Flower Shop — JPY 9845 ··4242")).toBeTruthy();
    expect(container.textContent).not.toContain("JPY 98.45");
    expect(container.textContent).not.toMatch(/\d{15,16}/);
  });

  it("renders grant lifecycle rows", async () => {
    render(<ActivityPage />);
    await waitFor(() => expect(screen.getByText("Grant minted")).toBeTruthy());
    expect(screen.getByText("openrouter")).toBeTruthy();
  });

  it("renders an unknown payment outcome as an error", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: null, display_name: null, identities: [] });
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({
          events: [
            {
              ...EVENTS[1],
              id: "unknown-payment",
              payment_status: "payment_outcome_unknown",
            },
          ],
          next_before: null,
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<ActivityPage />);
    await waitFor(() => expect(screen.getByText("Payment payment_outcome_unknown")).toBeTruthy());
    expect(container.querySelector('[data-dot-tone="err"]')).toBeTruthy();
    expect(container.querySelector('[data-dot-tone="payment"]')).toBeNull();
  });

  it("renders legacy authenticated-pending payments as warnings", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: null, display_name: null, identities: [] });
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({
          events: [
            {
              ...EVENTS[1],
              id: "pending-payment",
              payment_status: "payment_3ds_authenticated_pending_order",
            },
          ],
          next_before: null,
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<ActivityPage />);
    await waitFor(() =>
      expect(screen.getByText("Payment pending — manual check required")).toBeTruthy(),
    );
    expect(container.querySelector('[data-dot-tone="warn"]')).toBeTruthy();
    expect(container.querySelector('[data-dot-tone="payment"]')).toBeNull();
    expect(container.querySelector('[data-dot-tone="err"]')).toBeNull();
  });

  it("shows an unreadable checkout total as such instead of USD 0.00", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: null, display_name: null, identities: [] });
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({
          events: [
            {
              ...EVENTS[1],
              id: "unreadable-total",
              amount_cents: 0,
              item: "one hardcover — total not readable",
            },
          ],
          next_before: null,
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<ActivityPage />);
    await waitFor(() =>
      expect(screen.getByText(/Synthetic Books — total not readable/)).toBeTruthy(),
    );
    expect(screen.queryByText(/USD 0\.00/)).toBeNull();
  });

  it("renders a caller-placed order attempt neutrally instead of as a successful payment", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: null, display_name: null, identities: [] });
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({
          events: [
            {
              ...EVENTS[1],
              id: "place-order-attempt",
              payment_status: "payment_place_order_attempted",
            },
          ],
          next_before: null,
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<ActivityPage />);
    await waitFor(() => expect(screen.getByText("Place-order attempted")).toBeTruthy());
    expect(container.querySelector('[data-dot-tone="neutral"]')).toBeTruthy();
    expect(container.querySelector('[data-dot-tone="payment"]')).toBeNull();
  });

  describe("daily successful proxy usage", () => {
    const DAILY = [
      {
        day: "2026-07-21",
        reference: "vault://a/s/REF",
        target_host: "api.openrouter.ai",
        requester: "agent",
        grant_id: "",
        calls: 14,
        status_breakdown: { "200": 12, "201": 2 },
        total_bytes: 4096,
        first_at: "2026-07-21T08:00:00.000Z",
        last_at: "2026-07-21T09:00:00.000Z",
      },
    ];
    const OLDER_DAILY = {
      ...DAILY[0]!,
      day: "2026-07-19",
      target_host: "api.github.com",
      last_at: "2026-07-19T09:00:00.000Z",
    };

    type Handler = (path: string) => Promise<unknown>;
    function mockStreams(audit: Handler, daily: Handler): void {
      api.apiGet.mockImplementation((path: string) => {
        if (path === "/v1/auth/whoami") {
          return Promise.resolve({ signed_in: true, email: null, display_name: null, identities: [] });
        }
        if (path.startsWith("/v1/vault/audit/daily")) return daily(path);
        if (path.startsWith("/v1/vault/audit")) return audit(path);
        return Promise.reject(new Error(`unexpected GET ${path}`));
      });
    }
    const allEvents: Handler = () => Promise.resolve({ events: EVENTS, next_before: null });
    const dailyRequests = (): string[] =>
      api.apiGet.mock.calls
        .map(([p]) => p as string)
        .filter((p) => p.startsWith("/v1/vault/audit/daily"));
    const rowKinds = (root: HTMLElement): (string | null)[] =>
      [...root.querySelectorAll("[data-kind]")].map((n) => n.getAttribute("data-kind"));

    it("puts the newest daily rollup at the top and files it under Auth, not Payments", async () => {
      mockStreams(allEvents, () => Promise.resolve({ totals: DAILY, next_before: null }));
      const { container } = render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());

      const first = container.querySelector("[data-kind]");
      expect(first?.getAttribute("data-kind")).toBe("daily");
      expect(first?.textContent).toContain("Used");
      expect(first?.textContent).toContain("api.openrouter.ai");
      expect(first?.textContent).toContain("14 calls");
      expect(first?.textContent).toContain("HTTP 200 ×12, HTTP 201 ×2");

      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Auth (2)" }));
      expect(screen.getByText("api.openrouter.ai")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Payments (4)" }));
      expect(screen.queryByText("api.openrouter.ai")).toBeNull();
    });

    it("requests daily totals and renders the trail alone when there are none", async () => {
      mockStreams(allEvents, () => Promise.resolve({ totals: [], next_before: null }));
      const { container } = render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (5)" })).toBeTruthy());
      expect(dailyRequests()).toContain("/v1/vault/audit/daily?limit=50");
      expect(container.querySelector('[data-kind="daily"]')).toBeNull();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("still renders the trail when an older API has no daily route (404)", async () => {
      mockStreams(allEvents, () => Promise.reject(new api.ApiError("Not Found", 404)));
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (5)" })).toBeTruthy());
      expect(dailyRequests()).toContain("/v1/vault/audit/daily?limit=50");
      expect(screen.queryByText("Couldn't load activity")).toBeNull();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("redirects to login when the daily route says the session expired", async () => {
      mockStreams(allEvents, () => Promise.reject(new api.ApiError("unauthorized", 401)));
      render(<ActivityPage />);
      await waitFor(() =>
        expect(router.replace).toHaveBeenCalledWith("/login?next=/vault/activity"),
      );
    });

    it("shows a daily rollup older than a full audit page without waiting for Load more", async () => {
      mockStreams(
        () => Promise.resolve({ events: EVENTS, next_before: EVENTS[0]!.emitted_at }),
        () => Promise.resolve({ totals: [OLDER_DAILY], next_before: null }),
      );
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());
      expect(screen.getByText("api.github.com")).toBeTruthy();
    });

    it("shows payments older than a full daily page under Payments", async () => {
      mockStreams(allEvents, () =>
        Promise.resolve({ totals: DAILY, next_before: DAILY[0]!.last_at }),
      );
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "Payments (4)" })).toBeTruthy());
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Payments (4)" }));
      expect(screen.getByText("Card added")).toBeTruthy();
      expect(screen.queryByText("No matching events in this filter.")).toBeNull();
    });

    it("loads the next page of both streams and keeps newest-first order", async () => {
      const olderEvent = { ...EVENTS[4]!, id: "e0", emitted_at: "2026-07-18T09:00:00.000Z" };
      mockStreams(
        (path) =>
          Promise.resolve(
            path.includes("before=")
              ? { events: [olderEvent], next_before: null }
              : { events: EVENTS, next_before: EVENTS[0]!.emitted_at },
          ),
        (path) =>
          Promise.resolve(
            path.includes("before=")
              ? { totals: [OLDER_DAILY], next_before: null }
              : { totals: DAILY, next_before: DAILY[0]!.last_at },
          ),
      );
      const { container } = render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());

      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "All (8)" })).toBeTruthy());
      expect(rowKinds(container)).toEqual([
        "daily",
        "event",
        "event",
        "event",
        "event",
        "event",
        "daily",
        "event",
      ]);
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("keeps Load more after a temporary daily failure and retries the same page", async () => {
      let failNext = true;
      mockStreams(allEvents, (path) => {
        if (!path.includes("before=")) {
          return Promise.resolve({ totals: DAILY, next_before: DAILY[0]!.last_at });
        }
        if (failNext) {
          failNext = false;
          return Promise.reject(new api.ApiError("Service Unavailable", 503));
        }
        return Promise.resolve({ totals: [OLDER_DAILY], next_before: null });
      });
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());

      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() =>
        expect(screen.getByText("Some activity couldn't load. Try again.")).toBeTruthy(),
      );
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "All (7)" })).toBeTruthy());
      expect(screen.getByText("api.github.com")).toBeTruthy();
      const retried = dailyRequests().filter((p) => p.includes("before="));
      expect(retried).toHaveLength(2);
      expect(new Set(retried).size).toBe(1);
    });

    it("retries the first daily page after an initial temporary failure", async () => {
      let up = false;
      mockStreams(allEvents, () =>
        up
          ? Promise.resolve({ totals: DAILY, next_before: null })
          : Promise.reject(new api.ApiError("Service Unavailable", 503)),
      );
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (5)" })).toBeTruthy());
      expect(screen.getByText("Some activity couldn't load. Try again.")).toBeTruthy();

      up = true;
      const before = dailyRequests().length;
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());
      expect(dailyRequests().slice(before)).toEqual(["/v1/vault/audit/daily?limit=50"]);
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("offers a retry instead of the empty state when daily usage fails and the trail is empty", async () => {
      let up = false;
      mockStreams(
        () => Promise.resolve({ events: [], next_before: null }),
        () =>
          up
            ? Promise.resolve({ totals: DAILY, next_before: null })
            : Promise.reject(new api.ApiError("Service Unavailable", 503)),
      );
      render(<ActivityPage />);
      await waitFor(() =>
        expect(screen.getByText("Some activity couldn't load. Try again.")).toBeTruthy(),
      );
      expect(screen.queryByText(/Nothing yet/)).toBeNull();

      up = true;
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "All (1)" })).toBeTruthy());
      expect(screen.getByText("api.openrouter.ai")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("redirects to login when Load more hits an expired session", async () => {
      mockStreams(allEvents, (path) =>
        path.includes("before=")
          ? Promise.reject(new api.ApiError("unauthorized", 401))
          : Promise.resolve({ totals: DAILY, next_before: DAILY[0]!.last_at }),
      );
      render(<ActivityPage />);
      await waitFor(() => expect(screen.getByRole("button", { name: "All (6)" })).toBeTruthy());
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Load more" }));
      await waitFor(() =>
        expect(router.replace).toHaveBeenCalledWith("/login?next=/vault/activity"),
      );
    });
  });
});
