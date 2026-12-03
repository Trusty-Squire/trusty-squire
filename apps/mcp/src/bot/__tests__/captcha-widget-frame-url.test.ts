// The frame-URL classifier that lets the drive find a checkbox challenge the
// row map deliberately omits — including one mounted in a CLOSED shadow root,
// where no selector can reach the frame. The rule is about the widget family a
// frame hosts, never about a site: a checkbox frame is pressable, a challenge
// frame (the image grid) is not.

import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import {
  captchaWidgetKindForFrameUrl,
  hasCaptchaWidgetFrame,
  hasCloudflareChallengeFrame,
  isCloudflareChallengeDocumentUrl,
  turnstileSitekeyFromFrameUrl,
} from "../captcha.js";

const TURNSTILE_FRAME =
  "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc12/0x4AAAAAAAFixtureKey000000/light/fbE/new/normal?lang=auto";

/** A Page stand-in whose evaluate must never run: the frame checks read only
 * Playwright's local frame list. */
function framePage(mainUrl: string, childUrls: string[]): { page: Page; evaluate: () => never } {
  const evaluate = (): never => {
    throw new Error("page.evaluate must not run");
  };
  const frame = (url: string) => ({ url: () => url, isDetached: () => false, evaluate });
  const main = frame(mainUrl);
  const frames = [main, ...childUrls.map(frame)];
  const page = { mainFrame: () => main, frames: () => frames, evaluate } as unknown as Page;
  return { page, evaluate };
}

describe("captchaWidgetKindForFrameUrl", () => {
  it("classifies a normal-size anchor frame as the reCAPTCHA checkbox", () => {
    expect(
      captchaWidgetKindForFrameUrl(
        "https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Ltestsitekey0000000000000000&hl=en&size=normal",
      ),
    ).toBe("recaptcha");
  });

  it("refuses a score-mode anchor and the image-grid challenge frame", () => {
    expect(
      captchaWidgetKindForFrameUrl(
        "https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Ltestsitekey0000000000000000&size=invisible",
      ),
    ).toBeNull();
    expect(
      captchaWidgetKindForFrameUrl(
        "https://www.google.com/recaptcha/api2/bframe?ar=1&k=6Ltestsitekey0000000000000000&hl=en",
      ),
    ).toBeNull();
  });

  it("classifies a checkbox frame and refuses a challenge frame for the other widget families", () => {
    expect(
      captchaWidgetKindForFrameUrl(
        "https://newassets.hcaptcha.com/captcha/v1/abc/frame?frame=checkbox",
      ),
    ).toBe("hcaptcha");
    expect(
      captchaWidgetKindForFrameUrl(
        "https://newassets.hcaptcha.com/captcha/v1/abc/frame?frame=challenge",
      ),
    ).toBeNull();
    expect(
      captchaWidgetKindForFrameUrl(
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/av0/rch/xyz/light/normal?lang=en",
      ),
    ).toBe("turnstile");
    expect(
      captchaWidgetKindForFrameUrl(
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/other/frame",
      ),
    ).toBeNull();
  });

  it("returns null for anything that is not a captcha widget frame", () => {
    expect(captchaWidgetKindForFrameUrl("https://example.test/embed")).toBeNull();
    expect(captchaWidgetKindForFrameUrl("about:blank")).toBeNull();
    expect(captchaWidgetKindForFrameUrl("not a url")).toBeNull();
  });
});

describe("turnstileSitekeyFromFrameUrl", () => {
  it("reads the 0x path segment or sitekey param off a Cloudflare challenge frame", () => {
    expect(turnstileSitekeyFromFrameUrl(TURNSTILE_FRAME)).toBe("0x4AAAAAAAFixtureKey000000");
    expect(
      turnstileSitekeyFromFrameUrl(
        "https://challenges.cloudflare.com/turnstile/v0/frame?sitekey=0x4AAAAAAAQueryKey00000000",
      ),
    ).toBe("0x4AAAAAAAQueryKey00000000");
  });

  it("returns null off Cloudflare or without a key", () => {
    expect(
      turnstileSitekeyFromFrameUrl("https://example.test/0x4AAAAAAAFixtureKey000000/frame"),
    ).toBeNull();
    expect(
      turnstileSitekeyFromFrameUrl(
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv0/0/abc12/light/fbE/new/normal",
      ),
    ).toBeNull();
    expect(turnstileSitekeyFromFrameUrl("about:blank")).toBeNull();
  });
});

describe("frame-tree captcha checks", () => {
  it("answer from the frame list alone on an ordinary page", () => {
    const { page } = framePage("https://shop.example.test/signup", [
      "https://shop.example.test/embed",
      "about:blank",
    ]);
    expect(hasCaptchaWidgetFrame(page)).toBe(false);
    expect(hasCloudflareChallengeFrame(page)).toBe(false);
  });

  it("see a Turnstile frame and a Cloudflare challenge document", () => {
    expect(hasCaptchaWidgetFrame(framePage("https://a.test/", [TURNSTILE_FRAME]).page)).toBe(true);
    expect(hasCloudflareChallengeFrame(framePage("https://a.test/", [TURNSTILE_FRAME]).page)).toBe(
      true,
    );
    expect(
      hasCloudflareChallengeFrame(framePage("https://a.test/register?__cf_chl_rt_tk=abc", []).page),
    ).toBe(true);
    expect(isCloudflareChallengeDocumentUrl("https://a.test/register")).toBe(false);
    expect(hasCaptchaWidgetFrame(null)).toBe(false);
  });
});
