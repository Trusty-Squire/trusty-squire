// The pure URL-based CAPTCHA widget frame classifier used by Squirewright
// Tier-1 detection: a checkbox frame is pressable, a challenge frame (the
// image grid) is not.

import { describe, expect, it } from "vitest";
import { asDocumentGeneration, type OpaqueFrameInfo } from "../driver/types.js";
import {
  captchaVisionProviderForFrameUrl,
  captchaWidgetKindForFrameUrl,
  detectTier1CaptchaWidgets,
  isCaptchaFrameUrl,
  isPassiveCaptchaAnchorFrameUrl,
  isRecaptchaCheckboxFrameUrl,
} from "../driver/squirewright/captcha-tier1.js";

function childFrame(id: string, url: string): OpaqueFrameInfo {
  return {
    frameId: id,
    framePath: id,
    frameOrigin: new URL(url).origin,
    frameUrl: url,
    frameDocGen: asDocumentGeneration(1),
    isMainFrame: false,
    isCrossOrigin: true,
  };
}

describe("captchaWidgetKindForFrameUrl", () => {
  it("classifies a normal-size anchor frame as the reCAPTCHA checkbox", () => {
    const url =
      "https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Ltestsitekey0000000000000000&hl=en&size=normal";
    expect(isCaptchaFrameUrl(url)).toBe(true);
    expect(isRecaptchaCheckboxFrameUrl(url)).toBe(true);
    expect(captchaWidgetKindForFrameUrl(url)).toBe("recaptcha");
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

  it("classifies Shopify /challenge hCaptcha checkboxes correctly even when the host URL contains 'challenge'", () => {
    const shopifyCheckboxUrl =
      "https://newassets.hcaptcha.com/captcha/v1/abc123/static/hcaptcha.html#frame=checkbox&id=0xyz&host=accounts.shopify.com&origin=https%3A%2F%2Faccounts.shopify.com%2Fchallenge";
    expect(captchaWidgetKindForFrameUrl(shopifyCheckboxUrl)).toBe("hcaptcha");
    expect(captchaVisionProviderForFrameUrl(shopifyCheckboxUrl)).toBeNull();

    const shopifyChallengeUrl =
      "https://newassets.hcaptcha.com/captcha/v1/abc123/static/hcaptcha.html#frame=challenge&id=0xyz&host=accounts.shopify.com&origin=https%3A%2F%2Faccounts.shopify.com%2Fchallenge";
    expect(captchaWidgetKindForFrameUrl(shopifyChallengeUrl)).toBeNull();
    expect(captchaVisionProviderForFrameUrl(shopifyChallengeUrl)).toBe("hcaptcha");

    const detected = detectTier1CaptchaWidgets([childFrame("f-hc-cb", shopifyCheckboxUrl)]);
    expect(detected.checkboxWidgets.map((w) => w.kind)).toEqual(["hcaptcha"]);
    expect(detected.visionChallengeFrames).toHaveLength(0);
    expect(detected.challengeWallFrames).toHaveLength(0);
  });

  it("treats passive invisible anchors and Cloudflare companion frames as non-wall frames", () => {
    const invisibleRecaptcha =
      "https://www.google.com/recaptcha/enterprise/anchor?ar=1&k=6Ltest&size=invisible";
    const invisibleHcaptcha =
      "https://newassets.hcaptcha.com/captcha/v1/abc123/static/hcaptcha.html#frame=checkbox-invisible&id=0xyz&host=accounts.shopify.com";
    const cfCompanion =
      "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/cmg/1";
    const cfTurnstile =
      "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/av0/rch/xyz/light/normal";

    expect(isPassiveCaptchaAnchorFrameUrl(invisibleRecaptcha)).toBe(true);
    expect(isPassiveCaptchaAnchorFrameUrl(invisibleHcaptcha)).toBe(true);
    expect(isPassiveCaptchaAnchorFrameUrl(cfCompanion)).toBe(true);
    expect(captchaWidgetKindForFrameUrl(invisibleHcaptcha)).toBeNull();
    expect(captchaVisionProviderForFrameUrl(invisibleHcaptcha)).toBeNull();

    const detected = detectTier1CaptchaWidgets([
      childFrame("f-inv-rc", invisibleRecaptcha),
      childFrame("f-inv-hc", invisibleHcaptcha),
      childFrame("f-cf-cmg", cfCompanion),
      childFrame("f-cf-ts", cfTurnstile),
    ]);
    expect(detected.challengeWallFrames).toHaveLength(0);
    expect(detected.checkboxWidgets.map((w) => w.kind)).toEqual(["turnstile"]);
  });
});
