// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ConsoleServiceIcon, CredentialDotsIcon, DotsIcon } from "../ConsoleIcons";

afterEach(() => {
  cleanup();
});

describe("ConsoleServiceIcon", () => {
  it.each([
    ["groq", "groq.com", "groq"],
    ["exa", "exa.ai", "exa"],
    ["neon", "neon.tech", "neon"],
    ["OpenAI", "openai.com", "openai"],
    ["anthropic", "anthropic.com", "anthropic"],
    ["supabase", "supabase.co", "supabase"],
    ["vercel", "vercel.com", "vercel"],
    ["resend", "resend.com", "resend"],
    ["linear", "linear.app", "linear"],
    ["fly", "fly.io", "fly"],
    ["stripe", "stripe.com", "stripe"],
    ["github", "github.com", "github"],
  ])("renders an inline SVG mark for %s without calling /api/favicon", (service, domain, expected) => {
    const { container } = render(
      <ConsoleServiceIcon
        service={service}
        domain={domain}
        iconClassName="svc-ico"
        monogramClassName="svc-mono"
      />,
    );
    const badge = container.querySelector(`[data-brand="${expected}"]`);
    expect(badge).not.toBeNull();
    expect(badge?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("does not false-match brand substrings like example.com -> exa or netlify.com -> fly", () => {
    const first = render(
      <ConsoleServiceIcon
        service="example"
        domain="example.com"
        iconClassName="svc-ico"
        monogramClassName="svc-mono"
      />,
    );
    expect(first.container.querySelector("[data-brand]")).toBeNull();
    expect(first.container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/favicon?domain=example.com",
    );
    first.unmount();

    const second = render(
      <ConsoleServiceIcon
        service="netlify"
        domain="netlify.com"
        iconClassName="svc-ico"
        monogramClassName="svc-mono"
      />,
    );
    expect(second.container.querySelector("[data-brand]")).toBeNull();
    expect(second.container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/favicon?domain=netlify.com",
    );
  });

  it("renders same-origin /api/favicon img for unknown brands and falls back to monochrome monogram on error", () => {
    const { container } = render(
      <ConsoleServiceIcon
        service="railway"
        domain="railway.app"
        iconClassName="svc-ico"
        monogramClassName="svc-mono"
      />,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("/api/favicon?domain=railway.app");

    fireEvent.error(img!);
    expect(container.querySelector("img")).toBeNull();
    const monogram = container.querySelector(".svc-mono");
    expect(monogram?.textContent).toBe("R");
  });

  it("renders monochrome monogram directly when no domain is available", () => {
    const { container } = render(
      <ConsoleServiceIcon
        service="acme-internal"
        domain={null}
        iconClassName="svc-ico"
        monogramClassName="svc-mono"
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".svc-mono")?.textContent).toBe("A");
  });

  it("preserves the original DotsIcon glyph for Payment Cards while using the mock glyph for credentials", () => {
    const cardDots = render(<DotsIcon />);
    const cardCircles = Array.from(cardDots.container.querySelectorAll("circle"));
    expect(cardCircles).toHaveLength(3);
    expect(cardCircles.every((c) => c.getAttribute("r") === "2")).toBe(true);
    cardDots.unmount();

    const credDots = render(<CredentialDotsIcon />);
    const credCircles = Array.from(credDots.container.querySelectorAll("circle"));
    expect(credCircles).toHaveLength(3);
    expect(credCircles.every((c) => c.getAttribute("r") === "1.9")).toBe(true);
  });
});
