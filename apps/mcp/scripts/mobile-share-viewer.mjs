// Playwright drives only the phone viewer in browser acceptance tests.
import { chromium } from "playwright";

export async function launchMobileShareViewer(executablePath) {
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    return { browser, page };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
