// Real-browser fixture for operate_drive: a multi-step signup completes in one
// call; a missing fact returns needs_value naming the field; resume with the
// value completes. Jev is mocked so the
// loop's wiring is under test; the credential-gated matrix replay covers live
// Jev confidence.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import type { ApiClient } from "../../api-client.js";
import { BrowserController } from "../browser.js";
import {
  JevRequestError,
  JevUnavailableError,
  askJev,
  type JevCallOutcome,
  type JevQuestion,
} from "../jev-client.js";
import {
  DRIVE_CONFIDENCE_THRESHOLD,
  DRIVE_EMPTY_SNAPSHOT_WAITS,
  DRIVE_FIXED_NONE,
  applyReleasedCardFacts,
  driveApprovalPageTexts,
  paymentArgs,
  matchingFactKeys,
  emptyDriveState,
  runOperateDrive,
  type DriveCallContext,
  type DriveDependencies,
  type WireRow,
} from "../operate-drive.js";
import { operateClickTool, operateScrollTool } from "../../tools/provision-drive-schema.js";
import { storeInventedLogin } from "../../tools/provision-drive.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../provision-session.js";
import type { Observation, ProvisionAction } from "../provision-session.js";
import {
  act,
  observe,
  awaitVerification,
  injectCardIntoSessionTargets,
} from "../provision-session.js";
import {
  captureFrameSnapshot,
  driveRowsFromSnapshot,
  frameDynamicsSignature,
} from "../drive-snapshot.js";
import { dispatchDriveAct } from "../act/act.js";
import { rememberDriveIdentities } from "../act/identity.js";
import { waitForPageReady } from "../page-ready.js";
import type { DriveSnapshot } from "../drive-snapshot.js";
import { sessionForCall } from "../session/lifecycle.js";
import { DriveEvaluateTimeout } from "../drive-evaluate.js";
import { OAuthAwaitingHumanError, OAuthCallerDeadlineError } from "../oauth-login.js";
import { extractTurnstileSitekey, type CaptchaSolveResult } from "../captcha.js";

const SIGNUP_HTML = `<!doctype html><meta charset="utf-8"><title>Signup fixture</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <label>Company <input id="company" name="company" required></label>
    <button type="button" id="continue" onclick="
      const email = document.querySelector('#email').value;
      const company = document.querySelector('#company').value;
      if (!email || !company) return;
      document.querySelector('main').innerHTML = '<p id=done>Account created for '+email+' at '+company+'</p>';
    ">Continue</button>
  </form>
</main>`;

const SCROLL_GATED_TERMS_HTML = `<!doctype html><title>Terms fixture</title>
<style>
  body { min-height: 300vh }
  #terms { height: 100px; overflow-y: auto; scroll-behavior: smooth }
  #unrelated { height: 50px; overflow-y: auto }
</style>
<aside id="unrelated"><div style="height: 300px">Unrelated scroll box</div></aside>
<dialog open>
  <h1>Terms &amp; Content Safety</h1>
  <div id="terms" aria-label="Terms text">
    <button type="button">Terms summary</button>
    <div style="height: 800px">Terms text goes here.</div>
  </div>
  <p>Scroll to the bottom to continue.</p>
  <button id="agree" type="button" disabled>Agree &amp; Continue</button>
</dialog>
<script>
  const terms = document.querySelector('#terms');
  const agree = document.querySelector('#agree');
  terms.addEventListener('scroll', () => {
    if (terms.scrollTop + terms.clientHeight >= terms.scrollHeight - 1) agree.disabled = false;
  });
  agree.addEventListener('click', () => {
    document.querySelector('dialog').outerHTML = '<h1>Terms accepted</h1>';
  });
</script>`;

const PRODUCT_WITH_NEWSLETTER_HTML = `<!doctype html><meta charset="utf-8"><title>The Glow Serum</title>
<style>body { margin: 0; } main { padding-top: 900px; } footer { margin-top: 800px; }</style>
<nav><a href="/">Home</a><a href="/collections">Shop</a><a href="/contact">Contact</a></nav>
<main>
  <h1>The Glow Serum</h1>
  <form id="product-form">
    <button id="product-add-to-cart" type="submit">Add to cart</button>
  </form>
  <span id="cart-count">0</span>
</main>
<footer>
  <h2>Join our email list</h2>
  <form id="newsletter"><label>Email <input name="email" type="email"></label><button>Sign up</button></form>
</footer>
<div aria-hidden="true"><iframe title="Verification challenge" style="width:1px;height:1px;border:0"></iframe></div>
<script>
  document.getElementById('product-form').addEventListener('submit', (event) => {
    event.preventDefault();
    document.getElementById('cart-count').textContent = '1';
  });
</script>`;

const CREATE_PASSWORD_NEXT_HTML = `<!doctype html><meta charset="utf-8"><title>Signup fixture</title>
<main>
  <h1>Create account</h1>
  <button id="continue" type="button">Continue</button>
</main>
<script>
  document.getElementById('continue').addEventListener('click', () => {
    document.querySelector('main').innerHTML =
      '<h1>Secure your account</h1>' +
      '<label>New password <input id=password name=password type=password required></label>' +
      '<button id=create type=button>Create account</button>';
    document.getElementById('create').addEventListener('click', () => {
      document.querySelector('main').innerHTML = '<p id=done>Account created</p>';
    });
  });
</script>`;

const NEW_ACCOUNT_PASSWORD_HTML = `<!doctype html><meta charset="utf-8"><title>Token fixture</title>
<main>
  <h1>Welcome</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email" required></label>
    <p>Username: at most 16 characters. No special characters.</p>
    <p id="password-help">At least 32 characters. Include a special character (!@#).</p>
    <label>Password <input id="password" name="password" type="password" minlength="30" aria-describedby="password-help" required oninput="document.getElementById('confirmation').hidden = false"></label>
    <label id="confirmation" hidden>Confirm password <input id="confirm" name="confirm_password" type="password" required></label>
    <label><input id="age" type="checkbox" required> I confirm that I am at least 18</label>
    <button id="create" type="submit">Create account</button>
  </form>
</main>`;

const SIGN_IN_HTML = `<!doctype html><meta charset="utf-8"><title>Sign in fixture</title>
<main>
  <h1>Welcome back</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email" required></label>
    <label>Password <input id="password" name="password" type="password" required></label>
    <button id="go" type="submit">Sign in</button>
  </form>
</main>`;

const LINK_VERIFY_HTML = `<!doctype html><meta charset="utf-8"><title>Link verify</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <button type="button" id="continue" onclick="
      const email = document.querySelector('#email').value;
      if (!email) return;
      document.querySelector('main').innerHTML = '<p>Check your email</p><a id=home href=/ >Home</a>';
    ">Continue</button>
  </form>
</main>`;

const VERIFIED_HTML = `<!doctype html><meta charset="utf-8"><title>Verified</title>
<main><p id="done">Email confirmed</p></main>`;

const DISABLED_FORM_HTML = `<!doctype html><meta charset="utf-8"><title>Disabled form</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <button type="button" id="continue" onclick="
      const email = document.querySelector('#email');
      const btn = document.getElementById('continue');
      if (!email.value) return;
      email.disabled = true;
      btn.disabled = true;
      setTimeout(() => {
        document.querySelector('main').innerHTML = '<p>Check your email</p><a id=home href=/ >Home</a>';
      }, 1800);
    ">Continue</button>
  </form>
</main>`;

const NOOP_HTML = `<!doctype html><meta charset="utf-8"><title>Noop fixture</title>
<main><button id="noop">Do nothing</button><p id="status">idle</p></main>`;

// Shopify one-page checkout in miniature: contact + a shipping SELECT first,
// then a same-document swap that leaves the snapshot empty before the payment
// stage mounts card, expiry, name-on-card, a delivery date the card expiry
// must never be typed into, and a site-search box the drive never fills. The
// blank window is longer than the readiness module's first 1.5 s content
// window, so it must re-enter without asking the model about zero rows.
const MULTI_STAGE_BLANK_MS = 2000;
const MULTI_STAGE_CHECKOUT_HTML = `<!doctype html><meta charset="utf-8"><title>Checkout fixture</title>
<main>
  <h1>Checkout</h1>
  <form id="f">
    <label>Email <input id="email" name="email" required></label>
    <label>First name <input id="first" name="first_name" required></label>
    <label>Last name <input id="last" name="last_name" required></label>
    <label>State <select id="state" required>
      <option value=""></option><option>NY</option><option>CA</option>
    </select></label>
    <button type="button" id="continue">Continue to payment</button>
  </form>
</main>
<script>
  document.querySelector("#continue").addEventListener("click", () => {
    if (!document.querySelector("#email").value) return;
    if (!document.querySelector("#first").value) return;
    if (!document.querySelector("#last").value) return;
    document.querySelector("main").innerHTML = "";
    setTimeout(() => {
      document.querySelector("main").innerHTML =
        '<label>Card number <input id=pan autocomplete=cc-number></label>' +
        '<label>CVV <input id=cvv autocomplete=cc-csc></label>' +
        '<label>Expiration date (MM / YY) <input id=exp></label>' +
        '<label>Name on card <input id=ncard></label>' +
        '<label>Delivery date <input id=when></label>' +
        '<label>State <select id=state2 required>' +
        '<option value=""></option><option>NY</option><option>CA</option></select></label>' +
        '<label>Phone (optional) <input id=tel name=phone></label>' +
        '<label>Search <input id=q type=search></label>' +
        '<p id=stage>payment</p>';
    }, ${MULTI_STAGE_BLANK_MS});
  });
</script>`;

const STALLED_HTML = `<!doctype html><meta charset="utf-8"><title>Stalled form</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label><input id="terms" type="checkbox" checked> I agree to the terms</label>
    <button type="button" id="create" disabled>Create account</button>
  </form>
  <p id="status">Validating your workspace…</p>
</main>`;

// A submit that never leaves its in-flight state: every settle wait observes
// the same disabled surface, so the settle budget is the only thing that ends
// the wait.
const NEVER_SETTLES_HTML = `<!doctype html><meta charset="utf-8"><title>Never settles</title>
<main>
  <h1>Create account</h1>
  <form id="f"><button type="button" id="create" disabled>Creating…</button></form>
</main>`;

// Filled form whose submit stays disabled behind a gate widget until the
// operate-path solver injects a token. The widget is a generic challenge
// surface, not a named provider.
const CAPTCHA_GATE_HTML = `<!doctype html><meta charset="utf-8"><title>Gate widget</title>
<main>
  <h1>Create account</h1>
  <p id="status">Ready</p>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <iframe id="challenge" title="challenge" src="about:blank" width="300" height="80"></iframe>
    <button type="button" id="continue">Continue</button>
  </form>
</main>
<script>
  document.getElementById("continue").addEventListener("click", () => {
    const email = document.getElementById("email");
    const btn = document.getElementById("continue");
    const status = document.getElementById("status");
    if (!email.value) return;
    if (btn.dataset.unlocked === "1") {
      document.querySelector("main").innerHTML = "<p id=done>Account created</p>";
      return;
    }
    btn.disabled = true;
    btn.dataset.gated = "1";
    status.textContent = "Waiting for challenge";
  });
</script>`;

const CAPTCHA_CONSUMED_MESSAGE_HTML = `<!doctype html><meta charset="utf-8"><title>Consumed token</title>
<main>
  <h1>Create account</h1>
  <p id="status">Ready</p>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <iframe id="challenge" title="image challenge" src="about:blank" width="300" height="80"></iframe>
    <button type="button" id="continue">Continue</button>
  </form>
  <p id="msg" hidden></p>
</main>
<script>
  window.consumeDeliveredToken = function () {
    const email = document.getElementById("email");
    const btn = document.getElementById("continue");
    const msg = document.getElementById("msg");
    email.disabled = true;
    btn.disabled = true;
    btn.textContent = "Creating your account";
    msg.hidden = false;
    msg.setAttribute("role", "alert");
    msg.textContent = "This email address has been used to sign up too recently.";
  };
  document.getElementById("continue").addEventListener("click", () => {
    const email = document.getElementById("email");
    const btn = document.getElementById("continue");
    if (!email.value) return;
    if (btn.dataset.consumed === "1") return;
    btn.disabled = true;
    btn.dataset.gated = "1";
  });
</script>`;

// A checkbox challenge mounted in a CLOSED shadow root — the shape a login
// page's Turnstile embed takes. page.locator cannot see the frame, so the
// widget is only locatable through page.frames() + frameElement(); pressing it
// is a humanized coordinate click. The mock mints a response token and unmounts
// itself on a TRUSTED click, exactly as the real widget does.
const CLOSED_SHADOW_WIDGET_HTML = `<!doctype html><html style="height:100%"><body style="margin:0;height:100%">
<div id="box" role="checkbox" aria-checked="false" aria-label="Verify you are human"
  style="width:100%;height:100%;display:flex;align-items:center;padding-left:12px">Verify you are human</div>
<script>
  document.getElementById("box").addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    document.getElementById("box").setAttribute("aria-checked", "true");
    window.parent.postMessage("ts-mock-checkbox-solved", "*");
  });
</script>
</body></html>`;

const CLOSED_SHADOW_CHALLENGE_HTML = `<!doctype html><meta charset="utf-8"><title>Checkbox challenge</title>
<main>
  <h1>Create account</h1>
  <p id="status">Ready</p>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <div id="widget-host"></div>
    <button type="button" id="continue">Continue</button>
  </form>
</main>
<script>
  const root = document.getElementById("widget-host").attachShadow({ mode: "closed" });
  const frame = document.createElement("iframe");
  frame.id = "cf-chl-widget-fixture";
  frame.title = "Widget containing a security challenge";
  frame.src =
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/f/av0/fixture/normal?lang=en";
  frame.style.width = "300px";
  frame.style.height = "65px";
  root.appendChild(frame);
  window.addEventListener("message", (event) => {
    if (event.data !== "ts-mock-checkbox-solved") return;
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = "cf-turnstile-response";
    input.value = "mock-turnstile-token";
    document.getElementById("f").appendChild(input);
    frame.remove();
  });
  document.getElementById("continue").addEventListener("click", () => {
    const token = document.querySelector('input[name="cf-turnstile-response"]');
    if (token !== null && token.value.length > 0) {
      document.querySelector("main").innerHTML = "<p id=done>Account created</p>";
      return;
    }
    const btn = document.getElementById("continue");
    btn.disabled = true;
    document.getElementById("status").textContent = "Waiting for challenge";
  });
</script>`;

const DROPPED_LAST_CHAR_HTML = `<!doctype html><meta charset="utf-8"><title>Dropped last char</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>First name <input id="first" name="first_name"></label>
    <label>Email <input id="email" name="email" type="email"></label>
    <button type="button" id="continue" onclick="
      const first = document.getElementById('first');
      const email = document.getElementById('email');
      if (!first.value || !email.value) return;
      if (first.value !== 'Squire') return;
      document.querySelector('main').innerHTML = '<p id=done>Account created for '+first.value+'</p>';
    ">Continue</button>
  </form>
</main>
<script>
  const first = document.getElementById("first");
  let dropped = false;
  first.addEventListener("input", () => {
    if (dropped || first.value.length === 0) return;
    dropped = true;
    queueMicrotask(() => {
      if (first.value.length > 0) first.value = first.value.slice(0, -1);
    });
  });
</script>`;

const SLOW_SUBMIT_NEXT_HTML = `<!doctype html><meta charset="utf-8"><title>Slow submit</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <iframe id="challenge" title="image challenge" src="about:blank" width="300" height="80"></iframe>
    <button type="button" id="continue">Continue</button>
  </form>
</main>
<script>
  document.getElementById("continue").addEventListener("click", () => {
    const email = document.getElementById("email");
    const btn = document.getElementById("continue");
    if (!email.value) return;
    email.disabled = true;
    btn.disabled = true;
    btn.textContent = "Creating your account";
    setTimeout(() => {
      document.querySelector("main").innerHTML = "<p id=next>Check your email</p>";
    }, 3000);
  });
</script>`;

const CYCLE_LOGIN_HTML = `<!doctype html><meta charset="utf-8"><title>Log in</title>
<main>
  <h1>Log in</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <button type="button" id="continue">Continue</button>
  </form>
  <a id="to-signup" href="/signup">Create account</a>
</main>`;

const CYCLE_SIGNUP_HTML = `<!doctype html><meta charset="utf-8"><title>Sign up</title>
<main>
  <h1>Create account</h1>
  <form id="f">
    <label>Email <input id="email" name="email" type="email"></label>
    <button type="button" id="continue">Continue</button>
  </form>
  <a id="to-login" href="/login">Log in</a>
</main>`;

// A payment settling behind a blank processor screen: no rows, ever.
const BLANK_PROCESSOR_HTML = `<!doctype html><meta charset="utf-8"><title>Processing</title>
<main></main>`;

const GROWING_HTML = `<!doctype html><meta charset="utf-8"><title>Growing</title>
<main><a href="#keep">Keep</a><div id="sink"></div></main>
<script>
  const sink = document.getElementById("sink");
  setInterval(() => {
    for (let i = 0; i < 200; i += 1) {
      const node = document.createElement("span");
      node.textContent = "n" + i;
      sink.appendChild(node);
    }
  }, 0);
</script>`;

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
});
afterAll(async () => {
  await browser?.close();
});

function api(): ApiClient {
  return { useCredential: vi.fn() } as unknown as ApiClient;
}

/** The `store` persistence operate_drive wires up: a key goal completes only
 * once the captured key is in the vault (#1148). */
function vaultStore() {
  return {
    persistCredentials: vi.fn<NonNullable<DriveCallContext["persistCredentials"]>>(async () => ({
      reference: "vault://ref",
      service: "fixture",
      label: undefined,
    })),
  };
}

// Built by concatenation so no contiguous Stripe-shaped literal sits in this file.
const DRIVE_FIXTURE_KEY = "sk" + "_live_fixtureKey" + "1234567890abcde";

function revealedKeyEntryHtml(title = "payments-api"): string {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<main>
  <h1>${title}</h1>
  <p id="secret">••••••••••••</p>
  <button type="button" id="reveal">Reveal</button>
  <dialog id="key-dialog" aria-label="API key created">
    <button type="button" id="copy" onclick="navigator.clipboard.writeText('${DRIVE_FIXTURE_KEY}')">Copy API key</button>
  </dialog>
</main>
<script>
  document.getElementById("reveal").onclick = () => {
    document.getElementById("secret").textContent = "${DRIVE_FIXTURE_KEY}";
    document.getElementById("key-dialog").show();
    document.getElementById("reveal").remove();
  };
</script>`;
}

function peaked(ids: string[], pick: string, peak = 0.91): Record<string, number> {
  const out: Record<string, number> = {};
  if (ids.length <= 1) {
    if (ids[0] !== undefined) out[ids[0]] = 1;
    return out;
  }
  const rest = (1 - peak) / (ids.length - 1);
  for (const id of ids) out[id] = id === pick ? peak : rest;
  return out;
}

// A close runner-up preserves handback fixtures under clear-winner admission.
function ambiguousOperation(result: JevCallOutcome): void {
  const answer = result.result.answers.operation;
  if (answer === undefined) return;
  const choice = answer.choice!;
  const keys = Object.keys(answer.probabilities!);
  const runnerUp = keys.find((key) => key !== choice)!;
  answer.confidence = 0.41;
  answer.probabilities = Object.fromEntries(
    keys.map((key) => [key, key === choice ? 0.51 : key === runnerUp ? 0.49 : 0]),
  );
}

function jevFromQuestions(
  questions: Record<string, { type?: string; criteria?: Record<string, string> }>,
  preferDone = false,
): JevCallOutcome {
  const answers: Record<
    string,
    { choice?: string; confidence?: number; probabilities?: Record<string, number> }
  > = {};
  const typeKeys = Object.keys(questions.TYPE_TEXT_target?.criteria ?? {});
  const selectKeys = Object.keys(questions.SELECT_target?.criteria ?? {});
  const clickKeys = Object.keys(questions.CLICK_target?.criteria ?? {});
  const pickOp = preferDone
    ? "DONE"
    : typeKeys.length > 0
      ? "TYPE_TEXT"
      : selectKeys.length > 0
        ? "SELECT"
        : clickKeys.length > 0
          ? "CLICK"
          : "DONE";
  for (const [name, question] of Object.entries(questions)) {
    if (question.criteria === undefined) continue;
    const keys = Object.keys(question.criteria);
    const pick =
      name === "operation"
        ? pickOp
        : name === "TYPE_TEXT_target"
          ? (typeKeys[0] ?? keys[0]!)
          : name === "SELECT_target"
            ? (selectKeys[0] ?? keys[0]!)
            : name === "CLICK_target"
              ? (clickKeys[0] ?? keys[0]!)
              : name === "email_code_field" || name === "next_target" || name === "password_setup"
                ? DRIVE_FIXED_NONE
                : keys[0]!;
    answers[name] = {
      choice: pick,
      confidence: 0.93,
      probabilities: peaked(keys, pick),
    };
  }
  return { attempts: 1, elapsedMs: 12, result: { answers } };
}

function jevChoose(
  questions: Record<string, JevQuestion>,
  operation: string,
  targetLabel?: RegExp,
): JevCallOutcome {
  const result = jevFromQuestions(questions);
  const operations = Object.keys(choiceCriteria(questions.operation));
  if (!operations.includes(operation)) throw new Error(`${operation} was not offered`);
  result.result.answers.operation = {
    choice: operation,
    confidence: 0.93,
    probabilities: peaked(operations, operation),
  };
  if (targetLabel !== undefined) {
    const targetName = `${operation}_target`;
    const criteria = choiceCriteria(questions[targetName]);
    const target = Object.keys(criteria).find((key) => targetLabel.test(criteria[key] ?? ""));
    if (target === undefined) throw new Error(`No ${operation} target matched ${targetLabel}`);
    result.result.answers[targetName] = {
      choice: target,
      confidence: 0.93,
      probabilities: peaked(Object.keys(criteria), target),
    };
  }
  return result;
}

/** Types each offered fact field, then answers `then`. Fact fields are the
 * model's to fill since the drive stopped auto-typing before the vote (#1159). */
function jevFillThen(
  questions: Record<string, JevQuestion>,
  then: "DONE" | "BLOCKED" = "DONE",
): JevCallOutcome {
  return Object.keys(choiceCriteria(questions.TYPE_TEXT_target)).length > 0
    ? jevChoose(questions, "TYPE_TEXT")
    : jevChoose(questions, then);
}

function choiceCriteria(question: JevQuestion | undefined): Record<string, string> {
  return question?.type === "choice" ? question.criteria : {};
}

function deps(ask: DriveDependencies["askJev"]): DriveDependencies {
  return {
    // After an inbox read the model picks the mail's value; these fixtures each
    // list one mail, so its first offered value is the one the page sent.
    askJev: async (api, state, questions, signal) =>
      "inbox_value" in questions && !("operation" in questions)
        ? jevFromQuestions(questions)
        : await ask(api, state, questions, signal),
    act,
    observe,
    startSession: async () => {
      throw new Error("fixture uses an existing session");
    },
    awaitVerification,
    injectCard: async () => ({ status: "unused" }),
  };
}

async function openFixture(
  html: string,
  host: string,
  initialObservation: "standard" | "drive" = "standard",
  path = "/",
  humanize = false,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const url = `https://${host}${path}`;
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(url);
  const started = await startHarnessProvisionSession({
    browser: BrowserController.fromHarnessPage(page, { humanize }),
    serviceUrl: url,
    format: "compact",
    initialObservation,
  });
  return { context, page, started };
}

async function actThroughShared(
  sessionId: string,
  action: ProvisionAction,
  snap?: DriveSnapshot | null,
): Promise<Awaited<ReturnType<typeof dispatchDriveAct>>> {
  const session = sessionForCall(sessionId);
  if (session !== undefined && snap !== undefined && snap !== null) {
    session.drive ??= emptyDriveState("fixture", {});
    rememberDriveIdentities(session.drive, snap.elements, snap.url);
  }
  return await dispatchDriveAct(sessionId, action);
}

function refFor(started: { safe_table?: unknown }, label: string): string {
  const rows = started.safe_table;
  if (!Array.isArray(rows)) throw new Error("no safe_table");
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const facts = String(row[2] ?? "");
    if (facts.split("|")[0] === label || facts.includes(label)) return String(row[0]);
  }
  throw new Error(`missing ${label}`);
}

const GITHUB_DEVICE_CODE_HTML = `<style>
  .d-flex { display: flex; }
  .d-none { display: none; }
  .js-user-code-field { width: 2rem; }
</style><main><h1>Device activation</h1>
  <form>
    <label for="user_code">Enter the code displayed in the app or on the device you're signing in to...</label>
    <div class="d-flex">
      <input id="user-code-0" name="user-code-0" maxlength="1" class="form-control js-user-code-field" data-next="user-code-1">
      <input id="user-code-1" name="user-code-1" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-0" data-next="user-code-2">
      <input id="user-code-2" name="user-code-2" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-1" data-next="user-code-3">
      <input id="user-code-3" name="user-code-3" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-2" data-next="user-code-5">
      <span class="text-normal"> - </span>
      <input id="user-code-4" name="user-code-4" class="d-none" value="-" readonly>
      <input id="user-code-5" name="user-code-5" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-3" data-next="user-code-6">
      <input id="user-code-6" name="user-code-6" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-5" data-next="user-code-7">
      <input id="user-code-7" name="user-code-7" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-6" data-next="user-code-8">
      <input id="user-code-8" name="user-code-8" maxlength="1" class="form-control js-user-code-field" data-previous="user-code-7">
    </div>
    <button type="submit">Continue</button>
  </form><output></output>
</main><script>
  for (const field of document.querySelectorAll('.js-user-code-field[data-next]')) {
    field.addEventListener('input', () => {
      if (field.value.length === 1) document.getElementById(field.dataset.next).focus();
    });
  }
  document.querySelector('form').onsubmit = (event) => {
    event.preventDefault();
    document.querySelector('output').textContent = [...new FormData(event.target).values()].join('');
  };
</script>`;

describe("operate_drive real-browser fixture", () => {
  it("uses an observed element or descendant ref to scroll, returns a delta, and clicks Agree", async () => {
    const { context, page, started } = await openFixture(
      SCROLL_GATED_TERMS_HTML,
      "manual-terms-scroll.test",
    );
    try {
      const scroll = (direction: string, ref?: string) =>
        operateScrollTool.handler(
          operateScrollTool.inputSchema.parse({ session_id: started.session_id, direction, ref }),
          null,
        );
      const terms = refFor(started, "@terms-text");
      const summary = refFor(started, "@terms-summary");
      const agree = refFor(started, "@agree-continue");
      const scrollTop = () => page.locator("#terms").evaluate((node) => node.scrollTop);
      expect(await page.locator("#agree").isDisabled()).toBe(true);

      await scroll("bottom");
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      expect(await scrollTop()).toBe(0);
      await scroll("top");
      await scroll("down", terms);
      const down = await scrollTop();
      expect(down).toBeGreaterThan(0);
      await scroll("up", terms);
      expect(await scrollTop()).toBeLessThan(down);
      await scroll("down", terms);
      await scroll("top", terms);
      expect(await scrollTop()).toBe(0);

      const delta = await scroll("bottom", summary);
      expect(delta).toMatchObject({ delta: true });
      expect(delta).toHaveProperty(
        "safe_table",
        expect.arrayContaining([
          expect.arrayContaining([agree, "b", expect.not.stringMatching(/s=[^|]*d/)]),
        ]),
      );
      expect(await scrollTop()).toBe(
        await page.locator("#terms").evaluate((node) => node.scrollHeight - node.clientHeight),
      );
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await page.locator("#agree").isEnabled()).toBe(true);
      await operateClickTool.handler(
        operateClickTool.inputSchema.parse({ session_id: started.session_id, ref: agree }),
        null,
      );
      expect(await page.getByRole("heading", { name: "Terms accepted" }).count()).toBe(1);
      await expect(scroll("bottom", terms)).rejects.toThrow("stale_ref");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("scrolls the terms pane before offering the disabled Agree control to Jev", async () => {
    const { context, page, started } = await openFixture(
      SCROLL_GATED_TERMS_HTML,
      "drive-terms-scroll.test",
      "drive",
    );
    try {
      expect(await page.locator("#agree").isDisabled()).toBe(true);
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "accept the terms and continue" },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          if (await page.getByRole("heading", { name: "Terms accepted" }).count()) {
            return jevChoose(questions, "DONE");
          }
          expect(await page.locator("#agree").isEnabled()).toBe(true);
          return jevChoose(questions, "CLICK", /^Agree & Continue$/);
        }),
      );
      expect(handoff.status).toBe("complete");
      expect(handoff.trajectory.map((step) => step.action)).toEqual(["scroll", "click"]);
      expect(await page.getByRole("heading", { name: "Terms accepted" }).count()).toBe(1);
      expect(await page.locator("#unrelated").evaluate((node) => node.scrollTop)).toBe(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);
  it.each([
    {
      site: "100milionseek.top",
      path: "/signup",
      next: "/recover",
      goal: "Get an API key for the existing account without joining a paid plan.",
      target: "Lost your key? Get a new one by email.",
      // Drive trace L8591 and L8598.
      html: `<header><a href="/pass">No free spot this hour? Join right now with a pass →</a></header>
        <main><h1>Get started</h1><a href="/signup?refresh=1">Refresh availability</a>
          <form><label>Email <input type="email" value="person@example.test"></label>
          <button disabled>Create my key</button></form>
          <a href="/recover">Lost your key? Get a new one by email.</a></main>`,
    },
    {
      site: "tokenharbor.ai",
      path: "/dashboard/api-keys",
      next: "/dashboard/api-keys?reveal=1",
      goal: "Reveal the existing API key. Do not create or change a key.",
      target: "Show plaintext key",
      // The existing key and adjacent controls in drive trace L8576.
      html: `<main><h1>API keys</h1><button>+ New key</button>
        <table><tr><td>Default</td><td><button>Edit</button><button>Revoke</button>
          <button onclick="location.search = 'reveal=1'">Show plaintext key</button></td></tr></table></main>`,
    },
  ])(
    "gets a model-selected next click on $site when operation judgment is split",
    async (fixture) => {
      const { context, page, started } = await openFixture(
        fixture.html,
        fixture.site,
        "drive",
        fixture.path,
      );
      try {
        const ask: DriveDependencies["askJev"] = async (_api, _state, questions) => {
          const decision = jevFromQuestions(questions);
          if (questions.next_target === undefined) {
            ambiguousOperation(decision);
            return decision;
          }
          const criteria = choiceCriteria(questions.next_target);
          const choice = Object.keys(criteria).find((key) => criteria[key] === fixture.target);
          expect(choice).toBeDefined();
          expect(criteria).toHaveProperty("none");
          decision.result.answers.next_target = {
            choice: choice!,
            confidence: 0.93,
            probabilities: peaked(Object.keys(criteria), choice!),
          };
          return decision;
        };
        const result = await runOperateDrive(
          { session_id: started.session_id, goal: fixture.goal, max_steps: 1 },
          api(),
          undefined,
          deps(ask),
        );
        expect(result.trajectory.map((step) => step.action)).toContain("click");
        expect(page.url()).toBe(`https://${fixture.site}${fixture.next}`);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
  );

  it.each(["AB12-CD34", "AB12CD34"])(
    "can address GitHub's partially populated device-code fields individually for %s",
    async (code) => {
      const { context, page, started } = await openFixture(
        GITHUB_DEVICE_CODE_HTML.replace('id="user-code-0"', 'id="user-code-0" value="A"'),
        "github.com",
        "drive",
        "/login/device",
      );
      const requests: number[] = [];
      try {
        const ask = vi.fn<DriveDependencies["askJev"]>(async (_api, _state, questions) => {
          // The platform route refuses more than 12 questions with 413 too_many_questions.
          if (Object.keys(questions).length > 12) {
            throw new JevRequestError("jev_request_failed: HTTP 413 too_many_questions", 413);
          }
          requests.push(Object.keys(questions).length);
          if (!("operation" in questions)) {
            // A later batch of the same step: answer only what it asks.
            return jevFromQuestions(questions);
          }
          if ((await page.locator("output").textContent()) === "AB12-CD34") {
            return jevChoose(questions, "DONE");
          }
          const fields = choiceCriteria(questions.TYPE_TEXT_target);
          const next = Object.entries(fields)
            .map(([key, label]) => ({ key, box: Number(/field (\d+) of 8/.exec(label)?.[1]) }))
            .sort((a, b) => a.box - b.box)[0];
          if (next === undefined) return jevChoose(questions, "CLICK", /^Continue$/);
          const result = jevChoose(questions, "TYPE_TEXT");
          result.result.answers.TYPE_TEXT_target = {
            choice: next.key,
            confidence: 0.93,
            probabilities: peaked(Object.keys(fields), next.key),
          };
          return result;
        });
        // Each field's own value question lands in whichever batch carries it.
        const valueAnswers = (questions: Record<string, JevQuestion>) => {
          const answers: Record<
            string,
            { choice: string; confidence: number; probabilities: Record<string, number> }
          > = {};
          for (const [name, question] of Object.entries(questions)) {
            if (!name.startsWith("form_value_") || question.type !== "choice") continue;
            const box = Number(/field (\d+) of 8/.exec(question.instructions)?.[1]);
            const position = [...code].map((_, i) => i).filter((i) => code[i] !== "-")[box - 1]!;
            const key = `user_code_${position + 1}`;
            expect(question.criteria).toEqual({
              [key]: code[position],
              none: "no supplied value belongs in this field",
            });
            answers[name] = {
              choice: key,
              confidence: 0.93,
              probabilities: peaked(Object.keys(question.criteria), key),
            };
          }
          return answers;
        };
        const askWithValues: DriveDependencies["askJev"] = async (
          api,
          state,
          questions,
          signal,
        ) => {
          const outcome = await ask(api, state, questions, signal);
          Object.assign(outcome.result.answers, valueAnswers(questions));
          return outcome;
        };
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "Enter the device code, press Continue, and finish when the code is accepted.",
            // Free-Pi's signup carried ordinary acquisition facts alongside
            // the device code. Repeating each fact's chars for every box
            // crowded later boxes' own chars out of the decision budget.
            facts: {
              plan: "free",
              project_name: "grunt",
              key_name: "grunt",
              user_code: code,
            },
            max_steps: 12,
          },
          api(),
          undefined,
          deps(askWithValues),
        );
        expect(result.status).toBe("complete");
        expect(await page.locator("output").textContent()).toBe("AB12-CD34");
        const typed = result.trajectory.filter((step) => step.action === "type");
        expect(typed).toHaveLength(8);
        // Eight one-character fields ask more than 12 questions; each request stays within it.
        expect(Math.max(...requests)).toBeLessThanOrEqual(12);
        expect(
          ask.mock.calls.filter(([, , questions]) => !("operation" in questions)).length,
        ).toBeGreaterThan(0);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    60_000,
  );

  it("enters a model-selected complete device code across the captured GitHub fields", async () => {
    const { context, page, started } = await openFixture(
      GITHUB_DEVICE_CODE_HTML.replace(
        "document.querySelector('output').textContent = [...new FormData(event.target).values()].join('');",
        `const code = [...new FormData(event.target).values()].join('');
        const output = document.querySelector('output');
        output.textContent = code;
        if (code === 'AB12-CD34') {
          event.target.remove();
          setTimeout(() => {
            output.insertAdjacentHTML('afterend', '<button>Authorize</button>');
          }, 100);
        }`,
      ),
      "github.com",
      "drive",
      "/login/device",
      true,
    );
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Enter the supplied device code and continue until Authorize is offered.",
          facts: { plan: "free", user_code: "AB12-CD34", device_code: "AB12-CD34" },
          max_steps: 10,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          if (!("operation" in questions)) return jevFromQuestions(questions);
          const fields = choiceCriteria(questions.TYPE_TEXT_target);
          const sequence = Object.entries(fields).find(([, label]) =>
            label.includes("8 one-character fields"),
          );
          if (await page.getByRole("button", { name: "Authorize" }).count()) {
            return jevChoose(questions, "DONE");
          }
          if (sequence === undefined) {
            return Object.values(choiceCriteria(questions.CLICK_target)).includes("Continue")
              ? jevChoose(questions, "CLICK", /^Continue$/)
              : jevChoose(questions, "WAIT");
          }
          expect(Object.keys(fields)).toEqual([sequence[0]]);
          const outcome = jevChoose(questions, "TYPE_TEXT", /8 one-character fields/);
          const question = Object.entries(questions).find(
            ([name, value]) =>
              name.startsWith("form_value_") &&
              value.type === "choice" &&
              value.instructions.includes("8 one-character fields"),
          )!;
          const criteria = choiceCriteria(question[1]);
          const sequences = Object.keys(criteria).filter((key) => criteria[key] === "AB12CD34");
          expect(sequences).toHaveLength(1);
          expect(Object.keys(criteria)).toHaveLength(2);
          const choice = sequences[0]!;
          outcome.result.answers[question[0]] = {
            choice,
            confidence: 0.93,
            probabilities: peaked(Object.keys(criteria), choice),
          };
          return outcome;
        }),
      );
      expect(result.status).toBe("complete");
      expect(await page.locator("output").textContent()).toBe("AB12-CD34");
      expect(result.trajectory.filter((step) => step.action === "type")).toHaveLength(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  });

  it("asks a form with more than 12 fields in batches the platform accepts", async () => {
    const names = Array.from({ length: 14 }, (_, i) => `Answer ${i + 1}`);
    const html = `<main><h1>Survey</h1><form>${names
      .map((name) => `<label>${name} <input name="a${name.slice(7)}"></label>`)
      .join("")}<button type="submit">Send</button></form></main>`;
    const { context, page, started } = await openFixture(html, "survey.test", "drive");
    const sizes: number[] = [];
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Answer the first survey question with the supplied reply.",
          facts: { reply: "yes" },
          max_steps: 1,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          if (Object.keys(questions).length > 12) {
            throw new JevRequestError("jev_request_failed: HTTP 413 too_many_questions", 413);
          }
          sizes.push(Object.keys(questions).length);
          if (!("operation" in questions)) return jevFromQuestions(questions);
          return jevChoose(questions, "TYPE_TEXT");
        }),
      );
      expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThan(12);
      expect(result.status).not.toBe("jev_unavailable");
      expect(await page.locator('input[name="a1"]').inputValue()).toBe("yes");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("toggles a covered native checkbox using its associated text label", async () => {
    const html = `<style>
      .box { position: relative; display: inline-block; width: 24px; height: 24px; }
      .box input, .box span { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; }
      .box input { opacity: 0; pointer-events: none; }
      .box span { background: lightgray; }
      </style><main><h1>Key settings</h1><div>
      <label class="box"><input id="quest" type="checkbox"><span aria-hidden="true"></span></label>
      <label for="quest">Quest balance only</label>
      <output id="changes">0</output>
      </div></main><script>
      document.querySelector('input').addEventListener('change', () => {
        const count = document.querySelector('#changes');
        count.value = Number(count.value) + 1;
      });</script>`;
    const { context, page, started } = await openFixture(html, "quest-checkbox.test", "drive");
    try {
      const input = page.locator("#quest");
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "Check Quest balance only", max_steps: 3 },
        api(),
        undefined,
        deps(async (_api, _state, questions) =>
          (await input.isChecked())
            ? jevChoose(questions, "DONE")
            : jevChoose(questions, "CLICK", /Quest balance only/),
        ),
      );
      expect(await input.isChecked()).toBe(true);
      expect(await page.locator("#changes").textContent()).toBe("1");
      expect(result.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("reads Shopify's total after its shipping rate finishes loading", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Checkout</title>
      <main><h1>Checkout</h1><p>Subtotal $68.00</p>
      <label>Shipping <input type="radio" name="shipping_rate" id="loading" disabled>Loading</label>
      <p id="total">Total $68.00 USD</p></main>
      <script>setTimeout(() => {
        document.querySelector('#loading').disabled = false;
        document.querySelector('#total').textContent = 'Total $76.00 USD';
      }, 250);</script>`;
    const { context, page, started } = await openFixture(html, "whitejade-shipping.test");
    try {
      const texts = await driveApprovalPageTexts(
        { browser: { page }, activePayment: null, releasedPaymentCard: null },
        "Subtotal $68.00\nTotal $68.00 USD",
      );
      expect(texts[0]).toContain("Total $76.00 USD");
      const args = paymentArgs(
        { id: started.session_id, activePayment: null, releasedPaymentCard: null },
        { card_ref: "card-1" },
        "buy serum",
        page.url(),
        [
          ["@e:pan", "t", "Card number|f=payment"],
          ["@e:cvv", "t", "Security code"],
        ],
        texts,
      );
      expect(args?.amount_cents).toBe(7600);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  });

  it("adds a product to cart before touching the footer newsletter field", async () => {
    const { context, page, started } = await openFixture(
      PRODUCT_WITH_NEWSLETTER_HTML,
      "whitejade-fixture.test",
      "standard",
      "/products/the-glow-serum",
    );
    try {
      await page.setViewportSize({ width: 800, height: 600 });
      const dependencies = deps(async (_api, _state, questions) => {
        if ((await page.locator("#cart-count").textContent()) === "1") {
          return jevChoose(questions, "DONE");
        }
        const result = jevChoose(questions, "CLICK", /^Add to cart$/i);
        result.result.answers.operation!.confidence = 0.41;
        result.result.answers.CLICK_target!.confidence = 0.4;
        return result;
      });
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Add The Glow Serum to the cart; done when cart count is 1",
          facts: { email: "buyer@example.test" },
          max_steps: 4,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#cart-count").textContent()).toBe("1");
      expect(await page.locator("#newsletter input").inputValue()).toBe("");
      expect(result.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("stops low-score clicks after three unchanged-page strikes", async () => {
    const html = `<main>${Array.from(
      { length: 6 },
      (_, i) => `<button onclick="window.hits=(window.hits||0)+1">Action ${i}</button>`,
    ).join("")}</main>`;
    const { context, page, started } = await openFixture(html, "clear-winner-no-change.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevChoose(questions, "CLICK");
        result.result.answers.operation!.confidence = 0.4;
        const target = result.result.answers.CLICK_target!;
        target.confidence = 0.4;
        target.probabilities = peaked(Object.keys(target.probabilities!), target.choice!, 0.4);
        return result;
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "try these actions", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("no_progress");
      expect(result.trajectory).toHaveLength(3);
      expect(result.trajectory.every((step) => step.confidence === 0.4)).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { hits: number }).hits)).toBe(3);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps card release pending after a low-score payment-entry click", async () => {
    const html = `<main><h1>Checkout</h1><p>Total $1.00 USD</p>
      <button id="new-card" onclick="this.outerHTML='<label>Card number <input id=pan autocomplete=cc-number></label><label>Security code <input id=cvv autocomplete=cc-csc></label>'">Use a new card</button>
      <button id="pay" onclick="window.paid=true">Pay now</button></main>`;
    const { context, page, started } = await openFixture(
      html,
      "clear-winner-card.test",
      "standard",
      "/checkout",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if (sessionForCall(started.session_id)!.releasedPaymentCard != null)
          return jevChoose(questions, "DONE");
        const result = jevChoose(questions, "CLICK", /Use a new card/i);
        result.result.answers.operation!.confidence = 0.4;
        result.result.answers.CLICK_target!.confidence = 0.4;
        return result;
      });
      let approved = false;
      const card = {
        pan: "4111111111111111",
        cvv: "739",
        exp_month: "12",
        exp_year: "2030",
        name: "Ada",
        billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
      };
      // The release adapter stands in for the separately tested passkey approval.
      const inject = vi.fn<DriveDependencies["injectCard"]>(async (session, args) => {
        if (!approved)
          return { status: "approval_pending", approval_url: "https://approval.test/pending" };
        const fields = await injectCardIntoSessionTargets(session.id, card, args.fields);
        session.releasedPaymentCard = {
          approvalId: "approved",
          approvalUrl: "https://approval.test/pending",
          checkout: {
            merchant: "fixture.test",
            checkout_origin: "https://clear-winner-card.test",
            amount_cents: 100,
            currency: "USD",
          },
          cardRef: "card-1",
          last4: "1111",
          deadline: Date.now() + 60_000,
          card,
        };
        return { status: "card_injected", complete: true, fields };
      });
      dependencies.injectCard = inject;
      const input = {
        session_id: started.session_id,
        goal: "enter the payment card",
        facts: { card_ref: "card-1", merchant: "fixture.test" },
        max_steps: 4,
      };
      const pending = await runOperateDrive(input, api(), undefined, dependencies);
      expect(pending.status).toBe("pending_approval");
      expect(pending.trajectory[0]).toMatchObject({ action: "click", confidence: 0.4 });
      expect(await page.locator("#pan").inputValue()).toBe("");
      expect(await page.locator("#cvv").inputValue()).toBe("");
      expect(
        await page.evaluate(() => (window as unknown as { paid?: boolean }).paid),
      ).toBeUndefined();
      approved = true;
      const released = await runOperateDrive(input, api(), undefined, dependencies);
      expect(released.status).toBe("complete");
      expect(inject).toHaveBeenCalledTimes(2);
      expect(await page.locator("#pan").inputValue()).toBe(card.pan);
      expect(await page.locator("#cvv").inputValue()).toBe(card.cvv);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers the product submit on a low-confidence handback", async () => {
    const { context, page, started } = await openFixture(
      PRODUCT_WITH_NEWSLETTER_HTML,
      "whitejade-handoff.test",
      "standard",
      "/products/the-glow-serum",
    );
    try {
      await page.setViewportSize({ width: 800, height: 600 });
      const dependencies = deps(async (_api, _state, questions) => {
        if (questions.next_target !== undefined) return jevFromQuestions(questions);
        const answer = jevChoose(questions, "CLICK", /^Add to cart$/i);
        ambiguousOperation(answer);
        return answer;
      });
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Add The Glow Serum to the cart",
          facts: { email: "buyer@example.test" },
          max_steps: 4,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("low_confidence");
      expect(Object.values(result.options ?? {})).toContain("Add to cart");
      expect(await page.locator("#cart-count").textContent()).toBe("0");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not report the hidden verification frame as a blocker after add to cart", async () => {
    const { context, page, started } = await openFixture(
      PRODUCT_WITH_NEWSLETTER_HTML,
      "whitejade-blocker.test",
      "standard",
      "/products/the-glow-serum",
    );
    try {
      await page.locator("#product-add-to-cart").click();
      const observation = await observe(started.session_id, "compact");
      expect(await page.locator("#cart-count").textContent()).toBe("1");
      expect(
        (observation.semantic?.blockers ?? []).filter((blocker) => blocker.kind === "challenge"),
      ).toEqual([]);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps a product form submit when navigation exceeds the snapshot cap", async () => {
    const links = Array.from(
      { length: 260 },
      (_, index) => `<a href="/collection/${index}">Collection ${index}</a>`,
    ).join("");
    const html = PRODUCT_WITH_NEWSLETTER_HTML.replace("<nav>", `<nav>${links}`);
    const { context, page, started } = await openFixture(html, "whitejade-many-links.test");
    try {
      await page.setViewportSize({ width: 800, height: 600 });
      const snapshot = await captureFrameSnapshot(page, [], 0, true);
      expect(snapshot?.elements.map((element) => element.label)).toContain("Add to cart");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers checkout links to the model after card release", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Checkout</title>
      <main><h1>Checkout</h1><a id="review" href="#review">Review order</a>
      <p id="stage">Payment details entered</p></main>
      <script>document.getElementById('review').onclick = (event) => {
        event.preventDefault();
        document.getElementById('stage').textContent = 'Review order';
      };</script>`;
    const { context, page, started } = await openFixture(
      html,
      "checkout-link-fixture.test",
      "standard",
      "/checkout",
    );
    try {
      const session = sessionForCall(started.session_id)!;
      session.releasedPaymentCard = {
        approvalId: "approved",
        approvalUrl: "https://approval.test",
        checkout: {
          merchant: "checkout-link-fixture.test",
          checkout_origin: "https://checkout-link-fixture.test",
          amount_cents: 100,
          currency: "USD",
        },
        cardRef: "card-1",
        last4: "1111",
        deadline: Date.now() + 60_000,
        card: {
          pan: "4111111111111111",
          cvv: "739",
          exp_month: "12",
          exp_year: "2030",
          name: "Ada",
          billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
        },
      };
      const dependencies = deps(async (_api, _state, questions) =>
        (await page.locator("#stage").textContent()) === "Review order"
          ? jevChoose(questions, "DONE")
          : jevChoose(questions, "CLICK", /^Review order$/i),
      );
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Open the review order step",
          facts: { card_ref: "card-1" },
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#stage").textContent()).toBe("Review order");
      expect(result.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.skipIf(process.env.DRIVE_WHITEJADE_STARTUP_AB !== "1")(
    "measures Whitejade drive startup with the general bypass kept versus deleted",
    async () => {
      const samples: Array<{ variant: string; elapsedMs: number; startupCaptures: number }> = [];
      for (let run = 0; run < 3; run += 1) {
        for (const variant of run % 2 === 0 ? ["kept", "deleted"] : ["deleted", "kept"]) {
          const context = await browser.newContext();
          const page = await context.newPage();
          const controller = BrowserController.fromHarnessPage(page);
          const original = controller.extractBrowserUseObservation.bind(controller);
          let starting = false;
          let startupCaptures = 0;
          vi.spyOn(controller, "extractBrowserUseObservation").mockImplementation(
            async (source, settle) => {
              if (starting) startupCaptures += 1;
              return await original(source, starting && variant === "kept" ? false : settle);
            },
          );
          let sessionId: string | undefined;
          try {
            const dependencies = deps(async (_api, _state, questions) =>
              jevFromQuestions(questions, true),
            );
            dependencies.startSession = async (options) => {
              starting = true;
              try {
                const started = await startHarnessProvisionSession({
                  ...options,
                  browser: controller,
                });
                sessionId = started.session_id;
                return started;
              } finally {
                starting = false;
              }
            };
            const begin = performance.now();
            const result = await runOperateDrive(
              {
                url: "https://whitejade.xyz/products/the-recovery-creme?variant=53574851297391",
                goal: "inspect the product page",
              },
              api(),
              undefined,
              dependencies,
            );
            const elapsedMs = performance.now() - begin;
            expect(result.status).toBe("complete");
            expect(result.observation?.url).toContain("whitejade.xyz");
            expect(startupCaptures).toBe(0);
            samples.push({ variant, elapsedMs, startupCaptures });
          } finally {
            if (sessionId !== undefined) await finishProvisionSession(sessionId);
            await context.close();
          }
        }
      }
      const median = (variant: string) =>
        samples
          .filter((sample) => sample.variant === variant)
          .map((sample) => sample.elapsedMs)
          .sort((a, b) => a - b)[1];
      writeFileSync(
        "../../drive-startup-review-evidence.json",
        JSON.stringify(
          {
            measuredAt: new Date().toISOString(),
            scope:
              "Live Whitejade product startup and DONE, mocked Jev; not a full checkout timing",
            comparison:
              "Kept variant forces startup general captures to skip settling; deleted uses normal settling",
            landed: "deleted",
            reason: "Drive startup never calls general observation in either variant",
            samples,
            mediansMs: { kept: median("kept"), deleted: median("deleted") },
          },
          null,
          2,
        ) + "\n",
      );
    },
    180_000,
  );

  it("keeps the full general readiness wait for ordinary startup", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html", body: NOOP_HTML }),
    );
    const controller = BrowserController.fromHarnessPage(page);
    const capture = vi.spyOn(controller, "extractBrowserUseObservation");
    let sessionId: string | undefined;
    try {
      const startedAt = Date.now();
      const started = await startHarnessProvisionSession({
        browser: controller,
        serviceUrl: "https://ordinary-start.test/",
        format: "compact",
      });
      sessionId = started.session_id;
      expect(capture).toHaveBeenCalledWith(undefined);
      expect(started.page_readiness).toBeUndefined();
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
    } finally {
      if (sessionId !== undefined) await finishProvisionSession(sessionId);
      await context.close();
    }
  }, 30_000);

  it("starts URL-owned drives with deferred general perception and snapshots directly", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html", body: SIGNUP_HTML }),
    );
    let started: Awaited<ReturnType<typeof startHarnessProvisionSession>> | undefined;
    try {
      const startSession = vi.fn(
        async (options: Parameters<DriveDependencies["startSession"]>[0]) => {
          started = await startHarnessProvisionSession({
            ...options,
            browser: BrowserController.fromHarnessPage(page),
          });
          expect(started).not.toHaveProperty("safe_table");
          expect(started).not.toHaveProperty("dom");
          expect(sessionForCall(started.session_id)?.initializing).toBe(false);
          return started;
        },
      );
      const observeSpy = vi.fn(async () => {
        throw new Error("drive startup should not call the general observation");
      });
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.startSession = startSession;
      dependencies.observe = observeSpy;

      const handoff = await runOperateDrive(
        {
          url: "https://signup-direct-start.test/",
          goal: "inspect this signup",
          facts: { email: "ada@fixture.test", company: "Acme" },
        },
        api(),
        undefined,
        dependencies,
      );

      expect(handoff.status).toBe("complete");
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({ initialObservation: "drive", format: "compact" }),
      );
      expect(observeSpy).not.toHaveBeenCalled();
      expect(handoff.observation?.safe_table).toBeDefined();
      expect(JSON.stringify(handoff.observation?.safe_table)).toContain("@email");
      expect(JSON.stringify(handoff.observation?.safe_table)).toContain("@company");
    } finally {
      if (started !== undefined) await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("dismisses a cookie banner on a drive start before its first snapshot", async () => {
    const html = `<main><form><label>Search <input type="search" name="q"></label></form></main>
      <div id="consent" style="position:fixed;inset:0;background:white;z-index:10">
        <button onclick="document.querySelector('#consent').remove()">Accept all cookies</button>
      </div>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    let sessionId: string | undefined;
    try {
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.startSession = async (options) => {
        const started = await startHarnessProvisionSession({
          ...options,
          browser: BrowserController.fromHarnessPage(page),
        });
        sessionId = started.session_id;
        return started;
      };
      await runOperateDrive(
        { url: "https://consent-drive.test/", goal: "inspect the page" },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#consent").count()).toBe(0);
    } finally {
      if (sessionId !== undefined) await finishProvisionSession(sessionId);
      await context.close();
    }
  }, 30_000);

  it("submits a search field with Enter after typing on a drive start", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<form onsubmit="event.preventDefault();document.querySelector('#result').textContent='submitted'">
          <label>Search <input type="search" name="q"></label></form><p id="result"></p>`,
      }),
    );
    let sessionId: string | undefined;
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      dependencies.startSession = async (options) => {
        const started = await startHarnessProvisionSession({
          ...options,
          browser: BrowserController.fromHarnessPage(page),
        });
        sessionId = started.session_id;
        return started;
      };
      await runOperateDrive(
        {
          url: "https://search-drive.test/",
          goal: "search for widgets",
          facts: { q: "widgets", search: "widgets" },
          max_steps: 2,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator('input[name="q"]').inputValue()).toBe("widgets");
      expect(await page.locator("#result").textContent()).toBe("submitted");
    } finally {
      if (sessionId !== undefined) await finishProvisionSession(sessionId);
      await context.close();
    }
  }, 30_000);

  it("ends the drive on the Google wall an act hands back", async () => {
    const html = `<main><button id="google">Continue with Google</button></main>`;
    const { context, started } = await openFixture(html, "google-wall.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const actions: ProvisionAction[] = [];
      // OAuth is the drive's own action now: it goes through the drive
      // executor, not the tools fallback. Record it and run the real dispatch
      // so the provider wall is produced by the real session gate.
      dependencies.driveAct = async (sessionId, action, deadline) => {
        actions.push(action);
        return await dispatchDriveAct(sessionId, action, deadline);
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "sign in with Google" },
        api(),
        undefined,
        dependencies,
      );
      expect(actions).toEqual([
        expect.objectContaining({ kind: "oauth_login", provider: "google" }),
      ]);
      expect(result.status).toBe("needs_value");
      expect(result.field).toBe("google_session");
      expect(result.question).toContain("connect");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("invokes oauth_login on a provider link without treating the miss as fatal", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Signup</title>
<main>
  <h1>Create account</h1>
  <a id="google" href="/oauth/google">Continue with Google</a>
  <a id="github" href="/oauth/github">Continue with GitHub</a>
</main>`;
    const { context, started } = await openFixture(html, "oauth-links.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const actions: ProvisionAction[] = [];
      dependencies.driveAct = async (sessionId, action, deadline) => {
        actions.push(action);
        return await dispatchDriveAct(sessionId, action, deadline);
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account" },
        api(),
        undefined,
        dependencies,
      );
      expect(actions).toEqual([
        expect.objectContaining({ kind: "oauth_login", provider: "google" }),
      ]);
      expect(result.status).toBe("needs_value");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each(["preflight", "execution"])(
    "preserves OAuth retry state when the budget expires during %s",
    async (stage) => {
      const { context, page, started } = await openFixture(
        `<main><h1>Create account</h1><a href="/oauth/google">Continue with Google</a></main>`,
        "oauth-retry-budget.test",
      );
      let restoreEvaluate = () => {};
      let finishRead = () => {};
      let armed = false;
      const dependencies = deps(async (_api, _state, questions) => {
        const answer = jevFromQuestions(questions);
        if (stage === "preflight" && !armed) {
          armed = true;
          const evaluate = vi.spyOn(page, "evaluate").mockImplementation(
            () =>
              new Promise<never>((_resolve, reject) => {
                finishRead = () => reject(new Error("preflight released"));
              }),
          );
          restoreEvaluate = () => evaluate.mockRestore();
        }
        return answer;
      });
      const dispatch = vi.fn<NonNullable<DriveDependencies["driveAct"]>>(
        async (_sessionId, _action, deadline) => {
          deadline!.dispatchAttempted = true;
          if (stage === "preflight") throw new OAuthCallerDeadlineError("execution expired");
          return await new Promise<never>((_resolve, reject) => {
            finishRead = () => reject(new OAuthAwaitingHumanError("execution released"));
          });
        },
      );
      dependencies.driveAct = dispatch;
      const input = {
        session_id: started.session_id,
        goal: "create an account",
        max_seconds: 2,
      };
      try {
        expect((await runOperateDrive(input, api(), undefined, dependencies)).status).toBe(
          "budget",
        );
        const drive = sessionForCall(started.session_id)!.drive!;
        if (stage === "preflight") {
          expect(dispatch).not.toHaveBeenCalled();
          expect(drive.consumedActionKey).toBeNull();
          restoreEvaluate();
          finishRead();
          expect((await runOperateDrive(input, api(), undefined, dependencies)).status).toBe(
            "budget",
          );
          expect(dispatch).toHaveBeenCalledOnce();
        } else {
          expect(dispatch).toHaveBeenCalledOnce();
          expect(drive.consumedActionKey).not.toBeNull();
        }
      } finally {
        restoreEvaluate();
        finishRead();
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    15_000,
  );

  it.each(["fallback", "readiness", "snapshot"])(
    "ends OAuth within the call budget when %s stalls",
    async (stage) => {
      const html = `<!doctype html><main><h1>Create account</h1>
        <a href="/oauth/google">Continue with Google</a></main>`;
      const { context, page, started } = await openFixture(html, "oauth-budget.test");
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      let snapshots = 0;
      let dispatched = false;
      let fallback = false;
      let finishRead = () => {};
      let restoreEvaluate = () => {};
      try {
        dependencies.driveAct = async (_sessionId, action) => {
          expect(action.kind).toBe("oauth_login");
          dispatched = true;
          if (stage === "fallback") return { kind: "unsupported" };
          if (stage === "readiness") {
            const evaluate = vi
              .spyOn(page, "evaluate")
              .mockImplementation(() => new Promise<never>(() => {}));
            restoreEvaluate = () => evaluate.mockRestore();
          }
          // The dispatch changes the page so readiness settles at once and the
          // stall is the post-dispatch snapshot's, not the change watch's.
          if (stage === "snapshot") {
            await page.evaluate(() => document.body.append("Signing in…"));
          }
          return { kind: "ok", combobox: false };
        };
        dependencies.act = async () => {
          fallback = true;
          return await new Promise<Observation>((resolve) => {
            finishRead = () => resolve({ url: page.url() } as Observation);
          });
        };
        dependencies.onSnapshot = async () => {
          snapshots += 1;
          if (stage === "snapshot" && dispatched) {
            await new Promise<void>((resolve) => {
              finishRead = resolve;
            });
          }
        };
        const startedAt = Date.now();
        const result = await runOperateDrive(
          { session_id: started.session_id, goal: "create an account", max_seconds: 2 },
          api(),
          undefined,
          dependencies,
        );
        expect(result.status).toBe("budget");
        expect(dispatched).toBe(true);
        expect(fallback).toBe(stage === "fallback");
        if (stage === "snapshot") expect(snapshots).toBeGreaterThan(1);
        expect(Date.now() - startedAt).toBeLessThan(5_000);
      } finally {
        restoreEvaluate();
        finishRead();
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    15_000,
  );

  it("lets the model block a third-party-only signup when the goal excludes those links", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Signup</title>
<main>
  <h1>Create account</h1>
  <a id="google" href="/oauth/google">Continue with Google</a>
  <a id="github" href="/oauth/github">Continue with GitHub</a>
</main>`;
    const { context, started } = await openFixture(html, "oauth-links-excluded.test");
    try {
      const offered: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        offered.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        return jevChoose(questions, "BLOCKED");
      });
      dependencies.act = async () => {
        throw new Error("oauth_login must not run when the goal excludes third-party sign-in");
      };
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account with email, not Google or GitHub",
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("stuck");
      expect(offered.some((value) => /Google/.test(value))).toBe(true);
      expect(offered.some((value) => /GitHub/.test(value))).toBe(true);
      expect(result.steps).toBeLessThanOrEqual(4);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("records a failed oauth_login as a step instead of aborting the drive", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Signup</title>
<main>
  <h1>Create account</h1>
  <a id="google" href="/oauth/google">Continue with Google</a>
  <a id="github" href="/oauth/github">Continue with GitHub</a>
</main>`;
    const { context, started } = await openFixture(html, "oauth-links-failed.test");
    try {
      let attempts = 0;
      const dependencies = deps(async (_api, _state, questions) =>
        attempts > 0 ? jevChoose(questions, "BLOCKED") : jevFromQuestions(questions),
      );
      // Force the drive executor to hand the OAuth act back, so the tools
      // fallback runs and refuses. The refusal must be recorded as a failed
      // step, never confused with the unchanged page.
      dependencies.driveAct = async (sessionId, action, deadline) => {
        if (action.kind === "oauth_login") {
          attempts += 1;
          return { kind: "unsupported" as const };
        }
        return await dispatchDriveAct(sessionId, action, deadline);
      };
      dependencies.act = async () => {
        throw new Error(
          'oauth_login: no element matched target "@e:f0d2". Re-observe and use the OAuth button ref.',
        );
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "sign up with Google", max_steps: 4 },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("stuck");
      expect(result.trajectory.some((step) => step.action === "oauth_login")).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers a nav link and a filter with the same goal noun", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav><a id="keys" href="/keys">API Keys</a></nav>
<label>All API keys
  <select id="filter"><option>All API keys</option><option>Mine</option></select>
</label>`;
    const { context, page, started } = await openFixture(
      html,
      "keys-filter.test",
      "standard",
      "/dashboard",
    );
    try {
      const seen: Array<Record<string, string>> = [];
      const dependencies = deps(async (_api, _state, questions) => {
        seen.push(choiceCriteria(questions.SELECT_target));
        return page.url().includes("/keys")
          ? jevChoose(questions, "DONE")
          : jevChoose(questions, "CLICK", /API Keys/);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "sign up and extract an API key", max_steps: 6 },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).toMatch(/\/keys/);
      expect(result.status).toBe("complete");
      expect(
        seen.some((options) => Object.values(options).some((value) => /All API keys/.test(value))),
      ).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("lets the model open a section tab and follow the resulting key link", async () => {
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<nav><a id="settings" href="/settings">Settings</a></nav>
<div role="tablist">
  <button type="button" role="tab" id="billing">billing</button>
  <button type="button" role="tab" id="account">account</button>
  <button type="button" role="tab" id="apps">apps</button>
</div>
<section id="panel"></section>
<script>
  const panels = {
    billing: "<p>Plan</p>",
    account: "<p>Profile</p>",
    apps: '<a id="keys" href="/keys">API Keys</a>',
  };
  const show = (name) => { document.getElementById("panel").innerHTML = panels[name]; };
  document.getElementById("billing").onclick = () => show("billing");
  document.getElementById("account").onclick = () => show("account");
  document.getElementById("apps").onclick = () => show("apps");
</script>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/keys") ? keysHtml : settingsHtml,
      });
    });
    const url = "https://settings-tabs.test/settings";
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if (page.url().includes("/keys")) return jevChoose(questions, "DONE");
        const click = choiceCriteria(questions.CLICK_target);
        if (Object.values(click).some((value) => /API Keys/.test(value))) {
          return jevChoose(questions, "CLICK", /API Keys/);
        }
        return jevChoose(questions, "CLICK", /apps/i);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).toMatch(/\/keys/);
      expect(result.trajectory.filter((step) => step.action === "click").length).toBe(2);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("lets the model reach a key section while logo and anchors remain offered", async () => {
    const dashboardHtml = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<a id="logo" href="/">Acme</a>
<a id="primitives" href="#primitives">Primitives</a>
<nav><a id="settings" href="/settings">Settings</a></nav>
<section id="primitives"><p>Product primitives</p></section>`;
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<nav><a id="keys" href="/keys">API Keys</a></nav>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    const hits: string[] = [];
    await page.route("**/*", (route) => {
      const url = route.request().url();
      hits.push(new URL(url).pathname);
      const body = url.includes("/keys")
        ? keysHtml
        : url.includes("/settings")
          ? settingsHtml
          : dashboardHtml;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://section-key.test/dashboard";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      let jevCalls = 0;
      const offered: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        jevCalls += 1;
        offered.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        if (page.url().includes("/keys")) return jevChoose(questions, "DONE");
        return jevChoose(
          questions,
          "CLICK",
          page.url().includes("/settings") ? /API Keys/ : /Settings/,
        );
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).toMatch(/\/keys/);
      expect(hits.filter((path) => path === "/").length).toBe(0);
      expect(offered.some((value) => /Acme/.test(value))).toBe(true);
      expect(offered.some((value) => /Primitives/.test(value))).toBe(true);
      expect(
        result.trajectory.filter((step) => step.action === "click").length,
      ).toBeLessThanOrEqual(3);
      expect(jevCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("ends an A-B-A-B two-link page with no_progress in a handful of steps", async () => {
    const alphaHtml = `<!doctype html><meta charset="utf-8"><title>Alpha</title>
<nav>
  <a id="logo" href="/">Acme</a>
  <a id="beta" href="/beta">Beta</a>
</nav>`;
    const betaHtml = `<!doctype html><meta charset="utf-8"><title>Beta</title>
<nav>
  <a id="logo" href="/">Acme</a>
  <a id="alpha" href="/alpha">Alpha</a>
</nav>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/beta") ? betaHtml : alphaHtml,
      });
    });
    const startUrl = "https://section-cycle.test/alpha";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 16 },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("no_progress");
      expect(result.steps).toBeLessThanOrEqual(8);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps driving past a page-level notice after navigation", async () => {
    const dashHtml = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav><a id="settings" href="/settings">Settings</a></nav>`;
    const noticeHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<main><p role="alert">Your account needs more information to be reactivated.</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/settings") ? noticeHtml : dashHtml,
      });
    });
    const startUrl = "https://section-notice.test/dashboard";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 6 },
        api(),
        undefined,
        dependencies,
      );
      // The notice is page evidence for the model, not a stop.
      expect(page.url()).toMatch(/\/settings/);
      expect(result.status).not.toBe("stuck");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers both API Keys links and follows the one the model chooses", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav><a id="keys" href="/keys">API Keys</a></nav>
<aside><a id="docs" href="/docs/api-keys">API keys</a></aside>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const docsHtml = `<!doctype html><meta charset="utf-8"><title>Docs</title>
<main><button type="button" id="sample">POST Create API key</button></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const body = url.includes("/docs/") ? docsHtml : url.includes("/keys") ? keysHtml : html;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://in-app-keys.test/dashboard";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const seen: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        seen.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        return page.url().includes("/keys")
          ? jevChoose(questions, "DONE")
          : jevChoose(questions, "CLICK", /^API Keys$/);
      });
      await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "open the API Keys page from the left navigation, create an API key",
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).toMatch(/\/keys/);
      expect(page.url()).not.toMatch(/\/docs\//);
      expect(seen.filter((value) => /^API Keys$/i.test(value))).toHaveLength(2);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not click a reminted ordinal after navigation", async () => {
    const decoys = Array.from(
      { length: 5 },
      (_, i) => `<a id="d${i}" href="#d${i}">Decoy ${i}</a>`,
    ).join("");
    const startHtml = `<!doctype html><meta charset="utf-8"><title>Start</title>
<nav>${decoys}<a id="go" href="/next">Continue</a></nav>`;
    const nextHtml = `<!doctype html><meta charset="utf-8"><title>Next</title>
<nav>${decoys}<a id="trap" href="/trap">Create app</a><a id="keys" href="/keys">API Keys</a></nav>`;
    const trapHtml = `<!doctype html><meta charset="utf-8"><title>Trap</title><p>trapped</p>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const body = url.includes("/trap")
        ? trapHtml
        : url.includes("/keys")
          ? keysHtml
          : url.includes("/next")
            ? nextHtml
            : startHtml;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://stale-ref.test/start";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    let staleRef: string | undefined;
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const click = questions.CLICK_target;
        const criteria = click?.type === "choice" ? click.criteria : {};
        if (staleRef === undefined) {
          staleRef = Object.keys(criteria).find((key) => /continue/i.test(criteria[key] ?? ""));
        }
        const pick = staleRef ?? Object.keys(criteria)[0];
        const outcome = jevFromQuestions(questions);
        if (pick !== undefined && outcome.result.answers.CLICK_target !== undefined) {
          outcome.result.answers.CLICK_target = {
            choice: pick,
            confidence: 0.93,
            probabilities: peaked(Object.keys(criteria), pick),
          };
        }
        return outcome;
      });
      await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).not.toMatch(/\/trap/);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("opens an existing entry or fills the name before Create", async () => {
    const listHtml = `<!doctype html><meta charset="utf-8"><title>Apps</title>
<section>
  <a id="one" href="/apps/one">payments-api</a>
  <a id="two" href="/apps/two">billing-api</a>
  <a id="new" href="/apps/new">+ New app</a>
</section>`;
    const entryHtml = `<!doctype html><meta charset="utf-8"><title>App</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const createHtml = `<!doctype html><meta charset="utf-8"><title>New app</title>
<main>
  <label>App name <input id="name" name="name" required></label>
  <button type="button" id="create" onclick="
    const name = document.getElementById('name').value;
    if (!name) { document.getElementById('err').textContent = 'Name is required'; return; }
    location.href = '/apps/one';
  ">Create</button>
  <p id="err"></p>
</main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const body = url.includes("/apps/new")
        ? createHtml
        : url.includes("/apps/")
          ? entryHtml
          : listHtml;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://listed-entry.test/apps";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "extract an API key",
          facts: { company: "Acme" },
          max_steps: 8,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(page.url()).toMatch(/\/apps\/(?:one|two)/);
      const firstClick = result.trajectory.find((step) => step.action === "click");
      expect(firstClick?.jev_ms).toBeGreaterThan(0);
      if (page.url().includes("/apps/new")) {
        expect(await page.locator("#name").inputValue()).not.toBe("");
      }
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers listed entries and section navigation on settings", async () => {
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<nav>
  <a id="settings" href="/settings">Settings</a>
  <a id="reputation" href="/reputation">Reputation</a>
</nav>
<section>
  <a id="one" href="/apps/one">payments-api</a>
  <a id="two" href="/apps/two">billing-api</a>
  <a id="new" href="/apps/new">+ New app</a>
</section>`;
    const entryHtml = `<!doctype html><meta charset="utf-8"><title>App</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const reputationHtml = `<!doctype html><meta charset="utf-8"><title>Reputation</title>
<nav>
  <a id="settings" href="/settings">Settings</a>
  <a id="reputation" href="/reputation">Reputation</a>
</nav>
<p>scores</p>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const body = url.includes("/reputation")
        ? reputationHtml
        : url.includes("/apps/")
          ? entryHtml
          : settingsHtml;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://settings-entries.test/settings";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const offered: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        offered.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        return page.url().includes("/apps/")
          ? jevChoose(questions, "DONE")
          : jevChoose(questions, "CLICK", /payments-api/);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      const firstClick = result.trajectory.find((step) => step.action === "click");
      expect(firstClick?.jev_ms).toBeGreaterThan(0);
      expect(offered.some((value) => /Reputation/.test(value))).toBe(true);
      expect(offered.some((value) => /payments-api/.test(value))).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers INBOX on a pre-existing verification page and follows the model's choice", async () => {
    const registerHtml = `<!doctype html><meta charset="utf-8"><title>Register</title>
<main>
  <label>Email <input id="email" name="email" type="email"></label>
  <button type="button" id="go">Create account</button>
</main>`;
    const verifyHtml = `<!doctype html><meta charset="utf-8"><title>Verify</title>
<main>
  <h1>Check your email</h1>
  <a id="logout" href="/logged-out">Log out</a>
</main>`;
    const outHtml = `<!doctype html><meta charset="utf-8"><title>Out</title><p>signed out</p>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    let signedIn = true;
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url.includes("/logged-out")) {
        signedIn = false;
        return route.fulfill({ contentType: "text/html", body: outHtml });
      }
      if (url.includes("/register") && signedIn) {
        return route.fulfill({ contentType: "text/html", body: verifyHtml });
      }
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/register") ? registerHtml : verifyHtml,
      });
    });
    const startUrl = "https://preexisting-session.test/register";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const offered: string[][] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        const operation = questions.operation;
        if (operation?.type === "choice") offered.push(Object.keys(operation.criteria));
        const result = signedIn
          ? jevChoose(questions, "CLICK", /Log out/)
          : jevChoose(questions, "NONE_OF_THESE");
        const emailCode = questions.email_code_field;
        if (emailCode?.type === "choice") {
          result.result.answers.email_code_field = {
            choice: "none",
            confidence: 0.93,
            probabilities: peaked(Object.keys(emailCode.criteria), "none"),
          };
        }
        return result;
      });
      const startedAt = Date.now();
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "sign up, complete email verification, and extract an API key",
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(offered[0] ?? []).toContain("INBOX");
      expect(result.trajectory.some((step) => step.action === "inbox")).toBe(false);
      expect(signedIn).toBe(false);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("continues an OAuth-goal drive that starts on a signed-in dashboard", async () => {
    const dashHtml = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav>
  <a id="settings" href="/settings">Settings</a>
  <a id="keys" href="/keys">API Keys</a>
  <a id="verify" href="/verifications">Verify email</a>
  <a id="logout" href="/logged-out">Log out</a>
</nav>
<p>Welcome back</p>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">sk_live_fixture</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/keys") ? keysHtml : dashHtml,
      });
    });
    const startUrl = "https://signed-in-dash.test/dashboard";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "use Continue with Google with the account already signed in to this browser and extract an API key",
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(result.reason ?? "").not.toMatch(/already signed in as another account/i);
      expect(result.steps).toBeGreaterThan(0);
      expect(page.url()).toMatch(/\/keys/);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each([undefined, "card-1"])(
    "does not treat an off-checkout email code page as a wallet sign-in (card_ref=%s)",
    async (cardRef) => {
      const html = `<!doctype html><meta charset="utf-8"><title>Verify your email</title>
<main>
  <h1>Check your inbox</h1>
  <p>We sent a verification code to your email, or use the magic link.</p>
  <label>Code <input id="code" name="code"></label>
  <button type="button" id="close" onclick="document.title='closed'">Close</button>
</main>`;
      const { context, page, started } = await openFixture(
        html,
        "magic-link.test",
        "drive",
        "/verify",
      );
      try {
        let asked = 0;
        const dependencies = deps(async (_api, _state, questions) => {
          asked += 1;
          return jevFromQuestions(questions, true);
        });
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "verify the email",
            max_steps: 2,
            ...(cardRef === undefined ? {} : { facts: { card_ref: cardRef } }),
          },
          api(),
          undefined,
          dependencies,
        );
        expect(asked).toBeGreaterThan(0);
        expect(await page.title()).toBe("Verify your email");
        expect(result.trajectory.some((step) => step.action === "press")).toBe(false);
        expect(result.reason ?? "").not.toMatch(/wallet sign-in/);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("ends a budget-exhausted drive as budget, carrying the submit response", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Register</title>
<main>
  <label>Email <input id="email" name="email" type="email"></label>
  <button type="button" id="go" onclick="document.getElementById('msg').textContent='We are reviewing your request.'">Register</button>
  <p id="msg"></p>
</main>`;
    const { context, started } = await openFixture(
      html,
      "budget-response.test",
      "standard",
      "/register",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_steps: 1 },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("budget");
      expect(result.reason ?? "").toMatch(/reviewing your request/i);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps driving after a same-URL field error on submit", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Register</title>
<main>
  <label>Email <input id="email" name="email" type="email"></label>
  <button type="button" id="go">Register</button>
  <p id="email-error" hidden></p>
</main>
<script>
  document.getElementById("go").onclick = () => {
    const input = document.getElementById("email");
    const err = document.getElementById("email-error");
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-errormessage", "email-error");
    err.hidden = false;
    err.textContent = "You are prohibited of registering an account. (Error: A1)";
    const payload = document.getElementById("page-data") ?? document.createElement("script");
    payload.id = "page-data";
    payload.type = "application/json";
    payload.textContent = JSON.stringify({
      props: { errors: { email: "You are prohibited of registering an account. (Error: A1)" } },
    });
    document.body.appendChild(payload);
  };
</script>`;
    const { context, page, started } = await openFixture(
      html,
      "field-error.test",
      "standard",
      "/register",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      // The invalid field is page evidence for the model, not a stop.
      expect(page.url()).toMatch(/\/register/);
      expect(result.status).not.toBe("stuck");
      expect(await page.locator("#email-error").textContent()).toMatch(
        /prohibited of registering/i,
      );
      expect(result.reason ?? "").not.toMatch(/did not respond/i);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("re-snapshots after a same-URL tab click swaps the panel", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<div role="tablist">
  <button type="button" role="tab" id="account">Account</button>
  <button type="button" role="tab" id="apps">Apps</button>
</div>
<section id="panel"><p id="apps-panel">payments-api</p></section>
<script>
  document.getElementById("account").onclick = () => {
    setTimeout(() => {
      document.getElementById("panel").innerHTML =
        '<label>Name <input id="name" value="Ada"></label><p id="billing-email">billing@example.test</p>';
    }, 120);
  };
</script>`;
    const { context, page, started } = await openFixture(
      html,
      "tab-swap.test",
      "standard",
      "/settings",
    );
    try {
      const seen: string[] = [];
      const dependencies = deps(async (_api, state, questions) => {
        seen.push(JSON.stringify(state));
        return jevFromQuestions(questions);
      });
      await runOperateDrive(
        { session_id: started.session_id, goal: "open the account section", max_steps: 4 },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#billing-email").count()).toBe(1);
      expect(seen.some((text) => /Name|Ada|billing@example\.test/i.test(text))).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("opens a listed entry and reveals its key", async () => {
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<div role="tablist">
  <button type="button" role="tab" id="apps">Apps</button>
  <button type="button" role="tab" id="account">Account</button>
</div>
<section>
  <a id="one" href="/settings/apps/one">payments-api</a>
  <a id="two" href="/settings/apps/two">billing-api</a>
  <a id="new" href="/settings/apps/new">+ New app</a>
</section>`;
    const entryHtml = revealedKeyEntryHtml();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/settings/apps/") ? entryHtml : settingsHtml,
      });
    });
    const startUrl = "https://reveal-entry.test/settings";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, (await page.locator("#copy:visible").count()) > 0),
      );
      const store = vaultStore();
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        store,
        dependencies,
      );
      expect(page.url()).toMatch(/\/settings\/apps\//);
      expect(await page.locator("#secret").innerText()).toBe(DRIVE_FIXTURE_KEY);
      // DONE extracts from the visible dialog's Copy source.
      expect(result.status).toBe("complete");
      expect(store.persistCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { api_key: DRIVE_FIXTURE_KEY } }),
      );
      expect(await sessionForCall(started.session_id)!.browser.readClipboard(page)).toBe(
        DRIVE_FIXTURE_KEY,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("lets the model open a listed entry while section tabs stay offered", async () => {
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<div role="tablist">
  <button type="button" role="tab" id="apps">Apps</button>
  <button type="button" role="tab" id="billing">Billing</button>
  <button type="button" role="tab" id="account">Account</button>
</div>
<section id="panel">
  <a id="one" href="/settings/apps/one">payments-api</a>
  <a id="two" href="/settings/apps/two">billing-api</a>
  <a id="three" href="/settings/apps/three">alerts-api</a>
  <a id="four" href="/settings/apps/four">usage-api</a>
  <a id="five" href="/settings/apps/five">audit-api</a>
  <a id="new" href="/settings/apps/new">+ New app</a>
</section>
<script>
  const panel = document.getElementById("panel");
  const appsHtml = panel.innerHTML;
  const noteTab = (name) => {
    const prev = JSON.parse(sessionStorage.getItem("tabClicks") || "[]");
    prev.push(name);
    sessionStorage.setItem("tabClicks", JSON.stringify(prev));
  };
  document.getElementById("account").onclick = () => {
    noteTab("account");
    panel.innerHTML = '<label>Name <input id="name" value="Ada"></label><p id="billing-email">billing@example.test</p>';
  };
  document.getElementById("billing").onclick = () => {
    noteTab("billing");
    panel.innerHTML = "<p>Plan</p>";
  };
  document.getElementById("apps").onclick = () => {
    noteTab("apps");
    panel.innerHTML = appsHtml;
  };
</script>`;
    const entryHtml = revealedKeyEntryHtml();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/settings/apps/") ? entryHtml : settingsHtml,
      });
    });
    const startUrl = "https://entries-before-tabs.test/settings";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const offered: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        offered.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        if (!page.url().includes("/settings/apps/")) {
          return jevChoose(questions, "CLICK", /payments-api/);
        }
        return (await page.locator("#reveal").count()) > 0
          ? jevChoose(questions, "CLICK", /Reveal/)
          : jevChoose(questions, "DONE");
      });
      const store = vaultStore();
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        store,
        dependencies,
      );
      const tabClicks = await page.evaluate(
        () => JSON.parse(sessionStorage.getItem("tabClicks") || "[]") as string[],
      );
      expect(tabClicks).toHaveLength(0);
      expect(offered.some((value) => /Apps/.test(value))).toBe(true);
      expect(offered.some((value) => /payments-api/.test(value))).toBe(true);
      expect(page.url()).toMatch(/\/settings\/apps\//);
      expect(await page.locator("#secret").innerText()).toBe(DRIVE_FIXTURE_KEY);
      expect(result.status).toBe("complete");
      expect(store.persistCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { api_key: DRIVE_FIXTURE_KEY } }),
      );
      expect(await sessionForCall(started.session_id)!.browser.readClipboard(page)).toBe(
        DRIVE_FIXTURE_KEY,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("offers Docs, Settings, and the environment picker to the model", async () => {
    const dashHtml = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav>
  <a id="docs" href="/docs">Docs</a>
  <a id="settings" href="/settings">Settings</a>
  <a id="logo" href="/">Logo</a>
</nav>
<label>Environment <select id="env"><option>Production</option><option>Sandbox</option></select></label>`;
    const settingsHtml = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<nav>
  <a id="docs" href="/docs">Docs</a>
  <a id="settings" href="/settings">Settings</a>
</nav>
<div role="tablist">
  <button type="button" role="tab" id="account">Account</button>
  <button type="button" role="tab" id="billing">Billing</button>
</div>
<section>
  <a id="one" href="/settings/apps/one">payments-api</a>
  <a id="two" href="/settings/apps/two">billing-api</a>
  <a id="three" href="/settings/apps/three">alerts-api</a>
  <a id="new" href="/settings/apps/new">+ New app</a>
</section>`;
    const docsHtml = `<!doctype html><meta charset="utf-8"><title>Docs</title>
<main>
  <h1>Documentation</h1>
  <a id="enroll" href="/docs/enrollment">Enrollment</a>
</main>`;
    const entryHtml = revealedKeyEntryHtml();
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const body = url.includes("/docs")
        ? docsHtml
        : url.includes("/settings/apps/")
          ? entryHtml
          : url.includes("/settings")
            ? settingsHtml
            : dashHtml;
      return route.fulfill({ contentType: "text/html", body });
    });
    const startUrl = "https://shape-candidates.test/dashboard";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const offered: string[] = [];
      const selectOffered: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        offered.push(...Object.values(choiceCriteria(questions.CLICK_target)));
        selectOffered.push(...Object.values(choiceCriteria(questions.SELECT_target)));
        if (page.url().includes("/settings/apps/")) {
          return (await page.locator("#reveal").count()) > 0
            ? jevChoose(questions, "CLICK", /Reveal/)
            : jevChoose(questions, "DONE");
        }
        return jevChoose(
          questions,
          "CLICK",
          page.url().includes("/settings") ? /payments-api/ : /Settings/,
        );
      });
      const store = vaultStore();
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        store,
        dependencies,
      );
      expect(page.url()).not.toMatch(/\/docs/);
      expect(offered.some((value) => /Docs/.test(value))).toBe(true);
      expect(selectOffered.some((value) => /Production|Sandbox/.test(value))).toBe(true);
      expect(page.url()).toMatch(/\/settings\/apps\//);
      expect(await page.locator("#secret").innerText()).toBe(DRIVE_FIXTURE_KEY);
      expect(result.status).toBe("complete");
      expect(store.persistCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { api_key: DRIVE_FIXTURE_KEY } }),
      );
      expect(await sessionForCall(started.session_id)!.browser.readClipboard(page)).toBe(
        DRIVE_FIXTURE_KEY,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not treat a signed-in /verifications product page as a pre-existing session", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Verifications</title>
<nav>
  <a id="keys" href="/keys">API Keys</a>
  <a id="logout" href="/logged-out">Log out</a>
</nav>
<main>
  <h1>Identity verifications</h1>
  <p>Review verification requests for this app.</p>
</main>`;
    const keysHtml = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<main><h1>API Keys</h1><p id="key">ready</p></main>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/keys") ? keysHtml : html,
      });
    });
    const startUrl = "https://verifications-section.test/verifications";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "extract an API key",
          max_steps: 4,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(result.reason ?? "").not.toMatch(/already signed in as another account/i);
      expect(result.status).not.toBe("stuck");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("starts a new goal on the same session without inheriting cycle memory", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Settings</title>
<nav><a id="settings" href="/settings">Settings</a></nav>
<div role="tablist">
  <button type="button" role="tab" id="billing">billing</button>
  <button type="button" role="tab" id="account">account</button>
  <button type="button" role="tab" id="apps">apps</button>
</div>
<section id="panel"></section>
<script>
  const panels = {
    billing: "<p>Plan</p>",
    account: "<p>Profile</p>",
    apps: '<p id="apps-panel">Your apps</p>',
  };
  const show = (name) => { document.getElementById("panel").innerHTML = panels[name]; };
  document.getElementById("billing").onclick = () => show("billing");
  document.getElementById("account").onclick = () => show("account");
  document.getElementById("apps").onclick = () => show("apps");
</script>`;
    const { context, started } = await openFixture(
      html,
      "goal-reset.test",
      "standard",
      "/settings",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const first = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 2 },
        api(),
        undefined,
        dependencies,
      );
      expect(first.trajectory.length).toBeGreaterThan(0);
      const second = await runOperateDrive(
        { session_id: started.session_id, goal: "open the apps section", max_steps: 4 },
        api(),
        undefined,
        dependencies,
      );
      expect(second.trajectory.length).toBeGreaterThan(0);
      expect(second.steps).toBeGreaterThan(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not write a company fact into an email field named by its placeholder", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Billing</title>
<main>
  <input id="bill" type="email" placeholder="billing@yourcompany.com">
  <button type="button" id="save">Save</button>
</main>`;
    const { context, page, started } = await openFixture(html, "email-placeholder.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "save billing contact",
          facts: { company: "Acme", email: "ada@fixture.test" },
          max_steps: 6,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#bill").inputValue()).toBe("ada@fixture.test");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("advances a whole-purchase goal across the empty snapshot into the payment stage", async () => {
    const { context, page, started } = await openFixture(
      MULTI_STAGE_CHECKOUT_HTML,
      "multi-stage-checkout.test",
      "standard",
      "/checkouts/cn1",
    );
    try {
      const session = sessionForCall(started.session_id)!;
      const card = {
        pan: "4111111111111111",
        cvv: "739",
        exp_month: "12",
        exp_year: "2030",
        name: "A L Byron",
        billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
      };
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      let injections = 0;
      const atInject: Record<string, string> = {};
      dependencies.injectCard = async (_session, args) => {
        injections += 1;
        for (const id of ["exp", "ncard", "when", "q", "state2", "tel"]) {
          atInject[id] = await page.locator(`#${id}`).inputValue();
        }
        const fields = await injectCardIntoSessionTargets(started.session_id, card, args.fields);
        session.releasedPaymentCard = {
          approvalId: "approved",
          approvalUrl: "https://approval.test",
          checkout: {
            merchant: "fixture.test",
            checkout_origin: "https://multi-stage-checkout.test",
            amount_cents: 100,
            currency: "USD",
          },
          cardRef: "card-1",
          last4: "1111",
          deadline: Date.now() + 60_000,
          card,
        };
        return { status: "card_injected", complete: true, fields };
      };
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Buy one item: fill the contact and shipping details, pay with the saved card, and stop when the order is confirmed",
          facts: {
            email: "ada@fixture.test",
            first_name: "Ada",
            last_name: "Lovelace",
            state: "NY",
            phone: "2125550100",
            card_ref: "card-1",
            merchant: "fixture.test",
          },
          max_steps: 24,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).not.toBe("stuck");
      // Readiness spends the blank window inside its bounded step, without
      // recording a model WAIT or asking Jev about an empty snapshot.
      const waits = result.trajectory.filter((step) => step.action === "wait").length;
      expect(waits).toBe(0);
      expect(await page.locator("#stage").textContent()).toBe("payment");

      // The card is released only once every fact-backed fill is done, the
      // required State dropdown included: resolving it afterwards would make
      // the merchant re-cost the order and remount the card frames. The
      // site-search box the drive has no fact for is not a fill and must not
      // hold the card back — gating on it would deadlock the purchase. Expiry
      // and name-on-card stay untouched until the card is released.
      expect(injections).toBe(1);
      expect(atInject.state2).toBe("NY");
      // An optional but fact-backed delivery field is still an address edit.
      // Releasing the card with it pending means the merchant re-costs the
      // order afterwards and remounts the card frames, wiping the PAN.
      expect(atInject.tel).toBe("2125550100");
      expect({ exp: atInject.exp, ncard: atInject.ncard, when: atInject.when }).toEqual({
        exp: "",
        ncard: "",
        when: "",
      });
      expect(await page.locator("#pan").inputValue()).toBe(card.pan);
      expect(await page.locator("#cvv").inputValue()).toBe(card.cvv);

      // After release the expiry and the cardholder name belong to the card
      // controls alone — "Name on card" takes the card's own name, not the
      // shipping name synthesized from first_name + last_name.
      expect(await page.locator("#exp").inputValue()).toBe("12/30");
      expect(await page.locator("#ncard").inputValue()).toBe("A L Byron");
      expect(await page.locator("#last").count()).toBe(0);
      expect(await page.locator("#when").inputValue()).toBe("");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  const CONFIRMATION_HTML = `<!doctype html><meta charset="utf-8"><title>Blank</title><main><p>Your order is confirmed. #1042</p></main>`;

  it("re-observes a second blank window after a fill re-renders the stage", async () => {
    // The Shopify shape: a stage swap blanks the snapshot, the next stage
    // mounts carrying one outstanding fact-backed fill, and writing it makes
    // the merchant re-render — blanking the snapshot a second time. The
    // re-observation budget belongs to each blank window, so the second one
    // must still be waited through rather than ruled on with zero rows.
    const html = `<!doctype html><meta charset="utf-8"><title>Two blanks</title>
<main aria-busy="true"><p>loading</p></main>
<script>
  setTimeout(() => {
    document.querySelector("main").setAttribute("aria-busy", "false");
    document.querySelector("main").innerHTML = '<label>Email <input id=email name=email></label>';
  }, 4000);
  document.addEventListener("input", (event) => {
    if (event.target.id !== "email") return;
    document.querySelector("main").innerHTML = "";
    document.querySelector("main").setAttribute("aria-busy", "true");
    setTimeout(() => {
      document.querySelector("main").innerHTML = "<p>ready to submit</p>";
      document.querySelector("main").setAttribute("aria-busy", "false");
    }, 2000);
  }, true);
</script>`;
    const { context, started } = await openFixture(html, "two-blank-windows.test");
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "reach the ready state",
          facts: { email: "ada@fixture.test" },
          max_seconds: 40,
        },
        api(),
        undefined,
        deps(async (_api, state, questions) => {
          // The model types the email fact the next stage mounts with.
          if (Object.keys(choiceCriteria(questions.TYPE_TEXT_target)).length > 0) {
            return jevChoose(questions, "TYPE_TEXT");
          }
          const text = (state as { page?: { text?: string } }).page?.text ?? "";
          const keys = Object.keys(
            questions.operation?.type === "choice" ? questions.operation.criteria : {},
          );
          const pick = text.includes("ready to submit") ? "DONE" : "BLOCKED";
          return {
            attempts: 1,
            elapsedMs: 5,
            result: {
              answers: {
                operation: { choice: pick, confidence: 0.9, probabilities: peaked(keys, pick) },
              },
            },
          };
        }),
      );
      // Both blank windows must resolve before the model sees the next stage.
      expect(result.status).toBe("complete");
      expect(result.trajectory.filter((step) => step.action === "type")).toHaveLength(1);
      expect(result.trajectory.filter((step) => step.action === "wait")).toHaveLength(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it.each([
    { answer: "BLOCKED", status: "stuck" },
    { answer: "DONE", status: "complete" },
  ])(
    "asks one terminal-only question on a control-free page and honours $answer",
    async ({ answer, status }) => {
      const { context, started } = await openFixture(CONFIRMATION_HTML, "blank-snapshot.test");
      try {
        const asked: Array<{ names: string[]; operationCriteria: string[]; pageText: string }> = [];
        const criteriaOf = (question: JevQuestion | undefined): string[] =>
          question?.type === "choice" ? Object.keys(question.criteria) : [];
        const result = await runOperateDrive(
          { session_id: started.session_id, goal: "buy one item" },
          api(),
          undefined,
          deps(async (_api, state, questions) => {
            const keys = criteriaOf(questions.operation);
            asked.push({
              names: Object.keys(questions),
              operationCriteria: keys,
              pageText: (state as { page?: { text?: string } }).page?.text ?? "",
            });
            return {
              attempts: 1,
              elapsedMs: 5,
              result: {
                answers: {
                  operation: {
                    choice: answer,
                    confidence: 0.9,
                    probabilities: peaked(keys, answer),
                  },
                },
              },
            };
          }),
        );
        expect(result.status).toBe(status);
        // Exactly one question, carrying no action operation and no target to
        // choose — there is nothing on the page to act on or name.
        expect(asked).toHaveLength(1);
        expect([...asked[0]!.names].sort()).toEqual([
          "dead_end",
          "last_action_worked",
          "operation",
        ]);
        expect([...asked[0]!.operationCriteria].sort()).toEqual([
          "BLOCKED",
          "DONE",
          "GO_BACK",
          "INBOX",
          "NONE_OF_THESE",
          "WAIT",
        ]);
        // The question says to judge from the page text, so the prose that
        // carries the only confirmation evidence has to be in it. The document
        // has no heading — title and headings alone would say nothing.
        expect(asked[0]!.pageText).toContain("Your order is confirmed. #1042");
        expect(result.trajectory.filter((step) => step.action === "wait")).toHaveLength(0);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("keeps re-observing a control-free page while the terminal answer is WAIT", async () => {
    // A processor/3-D Secure screen stays blank well past the three-wait
    // budget, then settles into the order confirmation.
    const SETTLING_HTML = `<!doctype html><meta charset="utf-8"><title>Blank</title>
<main><p id="body">Processing…</p></main>
<script>
  setTimeout(() => {
    document.querySelector("#body").textContent = "Your order is confirmed. #1042";
  }, 9000);
</script>`;
    const { context, started } = await openFixture(SETTLING_HTML, "settling.test");
    try {
      const seen: string[] = [];
      const criteriaOf = (question: JevQuestion | undefined): string[] =>
        question?.type === "choice" ? Object.keys(question.criteria) : [];
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "buy one item", max_seconds: 40 },
        api(),
        undefined,
        deps(async (_api, state, questions) => {
          const keys = criteriaOf(questions.operation);
          const text = (state as { page?: { text?: string } }).page?.text ?? "";
          seen.push(text);
          const pick = text.includes("Your order is confirmed") ? "DONE" : "WAIT";
          return {
            attempts: 1,
            elapsedMs: 5,
            result: {
              answers: {
                operation: { choice: pick, confidence: 0.9, probabilities: peaked(keys, pick) },
              },
            },
          };
        }),
      );
      // The drive kept settling past the 4.5s re-observation budget instead of
      // forcing a verdict, and completed once the confirmation rendered.
      expect(result.status).toBe("complete");
      expect(seen.length).toBeGreaterThan(1);
      expect(seen[0]).toContain("Processing…");
      expect(seen.at(-1)).toContain("Your order is confirmed. #1042");
      expect(result.trajectory.filter((step) => step.action === "wait").length).toBeGreaterThan(
        DRIVE_EMPTY_SNAPSHOT_WAITS,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("does not accept a terminal DONE once the page moved under the decision", async () => {
    // The thank-you page renders while the terminal answer is in flight, so
    // the blank snapshot the answer was formed against is already stale.
    const LATE_HTML = `<!doctype html><meta charset="utf-8"><title>Blank</title>
<main><p id="body">Processing…</p></main>`;
    const { context, page, started } = await openFixture(LATE_HTML, "late-swap.test");
    try {
      let calls = 0;
      const criteriaOf = (question: JevQuestion | undefined): string[] =>
        question?.type === "choice" ? Object.keys(question.criteria) : [];
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "buy one item", max_seconds: 30 },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          calls += 1;
          const keys = criteriaOf(questions.operation);
          if (calls === 1) {
            await page.evaluate(() => {
              document.querySelector("main")!.innerHTML =
                '<p id="body">Your order is confirmed. #1042</p><button id="again">Buy again</button>';
            });
          }
          const pick = "DONE";
          return {
            attempts: 1,
            elapsedMs: 5,
            result: {
              answers: {
                operation: { choice: pick, confidence: 0.9, probabilities: peaked(keys, pick) },
              },
            },
          };
        }),
      );
      expect(result.status).toBe("complete");
      // The first DONE was refused against the fresh snapshot, so the drive
      // asked again rather than reporting the stale control-free page.
      expect(calls).toBeGreaterThan(1);
      expect(result.observation?.safe_table?.length ?? 0).toBeGreaterThan(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("reports a malformed DONE on a control-free page as invalid_answer, not stuck", async () => {
    const { context, started } = await openFixture(CONFIRMATION_HTML, "blank-unbacked.test");
    try {
      let calls = 0;
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "buy one item" },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          calls += 1;
          const keys = Object.keys(choiceCriteria(questions.operation));
          const rest = 0.3 / Math.max(1, keys.length - 1);
          const probabilities: Record<string, number> = {};
          for (const key of keys) probabilities[key] = key === "BLOCKED" ? 0.7 : rest;
          // argmax is BLOCKED; validateChoiceReason rejects this as
          // choice_not_argmax everywhere else in the drive.
          return {
            attempts: 1,
            elapsedMs: 5,
            result: {
              answers: {
                operation: { choice: "DONE", confidence: 0.9, probabilities },
              },
            },
          };
        }),
      );
      // A purchase that was never submitted must not be reported complete, and
      // a model that answered garbage is not a blocking page: the host's
      // recovery for the two differs.
      expect(result.status).toBe("invalid_answer");
      expect(result.reason).toBe("choice_not_argmax");
      expect(calls).toBe(2);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("reports a DONE carrying no probabilities as invalid_answer", async () => {
    const { context, started } = await openFixture(CONFIRMATION_HTML, "blank-noprob.test");
    try {
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "buy one item" },
        api(),
        undefined,
        deps(async () => ({
          attempts: 1,
          elapsedMs: 5,
          result: { answers: { operation: { choice: "DONE", confidence: 0.9 } } },
        })),
      );
      expect(result.status).toBe("invalid_answer");
      expect(result.reason).toBe("missing_probabilities");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("refuses a DONE when a control-free page changed only its text", async () => {
    // The optimistic interstitial is replaced by the real PSP result while the
    // answer is in flight. Both snapshots are control-free at the same URL, so
    // only the text can say the page moved.
    const INTERSTITIAL_HTML = `<!doctype html><meta charset="utf-8"><title>Blank</title>
<main><p id="body">Thank you! We're placing your order…</p></main>`;
    const { context, page, started } = await openFixture(INTERSTITIAL_HTML, "decline-swap.test");
    try {
      const seen: string[] = [];
      let calls = 0;
      const criteriaOf = (question: JevQuestion | undefined): string[] =>
        question?.type === "choice" ? Object.keys(question.criteria) : [];
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "buy one item", max_seconds: 30 },
        api(),
        undefined,
        deps(async (_api, state, questions) => {
          calls += 1;
          seen.push((state as { page?: { text?: string } }).page?.text ?? "");
          if (calls === 1) {
            await page.evaluate(() => {
              document.querySelector("#body")!.textContent =
                "Payment declined — your card was not charged.";
            });
          }
          const keys = criteriaOf(questions.operation);
          const pick = calls === 1 ? "DONE" : "BLOCKED";
          return {
            attempts: 1,
            elapsedMs: 5,
            result: {
              answers: {
                operation: { choice: pick, confidence: 0.9, probabilities: peaked(keys, pick) },
              },
            },
          };
        }),
      );
      // The DONE was formed against the interstitial; by the time it landed the
      // page said the payment failed, so it must not be reported complete.
      expect(result.status).not.toBe("complete");
      expect(calls).toBeGreaterThan(1);
      expect(seen[0]).toContain("Thank you! We're placing your order");
      expect(seen.at(-1)).toContain("Payment declined");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("checks DONE against a fresh snapshot even on an unchanged page", async () => {
    const { context, started } = await openFixture(NOOP_HTML, "done-unchanged.test");
    try {
      let snapshots = 0;
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.onSnapshot = () => {
        snapshots += 1;
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "confirm the page is open" },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("complete");
      expect(result.jev_calls).toBe(1);
      expect(snapshots).toBe(2);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("recaptures when the page changes while DONE is being decided", async () => {
    const { context, page, started } = await openFixture(NOOP_HTML, "done-changing.test");
    try {
      let snapshots = 0;
      let decisions = 0;
      const dependencies = deps(async (_api, _state, questions) => {
        decisions += 1;
        if (decisions === 1) {
          await page.evaluate(() => {
            document.querySelector("#status")!.textContent = "changed";
          });
        }
        return jevFromQuestions(questions, true);
      });
      dependencies.onSnapshot = () => {
        snapshots += 1;
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "confirm the page is open" },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("complete");
      expect(result.jev_calls).toBe(1);
      expect(snapshots).toBe(2);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each(["checked", "disabled", "url", "frame"])(
    "reconsiders DONE when %s changes during the decision",
    async (change) => {
      const html = `<main><label>Notifications <input id="setting" type="checkbox" checked></label>
        <iframe srcdoc='<label>Frame setting <input value=original></label>'></iframe></main>`;
      const { context, page, started } = await openFixture(html, "done-state.test");
      try {
        let decisions = 0;
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "inspect settings",
            ...(change === "frame" ? { facts: { card_ref: "fixture-card" } } : {}),
          },
          api(),
          undefined,
          deps(async (_api, _state, questions) => {
            decisions += 1;
            if (decisions === 1) {
              if (change === "frame") {
                await page.frames()[1]!.evaluate(() => {
                  document.querySelector<HTMLInputElement>("input")!.value = "updated";
                });
              } else {
                await page.evaluate((kind) => {
                  const setting = document.querySelector<HTMLInputElement>("#setting")!;
                  if (kind === "checked") setting.checked = false;
                  if (kind === "disabled") setting.disabled = true;
                  if (kind === "url") history.pushState({}, "", "/updated");
                }, change);
              }
            }
            return jevFromQuestions(questions, true);
          }),
        );
        expect(result.status).toBe("complete");
        expect(decisions).toBe(2);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("retries an identical snapshot when content moves after capture", async () => {
    const { context, page, started } = await openFixture(NOOP_HTML, "capture-race.test");
    try {
      let snapshots = 0;
      let decisions = 0;
      const dependencies = deps(async (_api, state, questions) => {
        decisions += 1;
        if (decisions === 2) expect(JSON.stringify(state)).toMatch(/ready.now/i);
        return jevFromQuestions(questions, decisions > 1);
      });
      dependencies.onSnapshot = async () => {
        snapshots += 1;
        if (snapshots === 2) {
          await page.evaluate(() => {
            document.querySelector("button")!.textContent = "Ready now";
          });
        }
      };
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "click and inspect" },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).toBe("complete");
      expect(decisions).toBe(2);
      expect(snapshots).toBe(4);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("adopts a popup whose initial response takes 150ms", async () => {
    const html = `<main><a href="/destination" target="_blank">Open destination</a></main>`;
    const { context, started } = await openFixture(html, "delayed-popup.test");
    try {
      await context.route("**/destination", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await route.fulfill({ contentType: "text/html", body: "<main>Destination ready</main>" });
      });
      let decisions = 0;
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "open destination" },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          decisions += 1;
          return jevFromQuestions(questions, decisions > 1);
        }),
      );
      expect(result.status).toBe("complete");
      expect(result.observation?.url).toBe("https://delayed-popup.test/destination");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("completes a multi-step signup in one call", async () => {
    const { context, page, started } = await openFixture(SIGNUP_HTML, "signup-complete.test");
    try {
      let round = 0;
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test", company: "Acme" },
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          round += 1;
          return jevFromQuestions(questions, round > 3);
        }),
      );
      expect(handoff.status).toBe("complete");
      expect(await page.locator("#done").textContent()).toContain("ada@fixture.test");
      expect(handoff.trajectory.length).toBeGreaterThanOrEqual(3);
      expect(handoff.observation?.session_id).toBe(started.session_id);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("rewrites a rejected two-digit expiry with the four-digit year", async () => {
    // The control states no year length anywhere the drive can read, so the
    // first write is the two-digit form. It then refuses that value, which is
    // the only thing that can escalate to the four-digit year.
    const html = `<!doctype html><meta charset="utf-8"><title>Long expiry</title>
<main>
  <label>Card number <input id="pan" autocomplete="cc-number"></label>
  <label>CVV <input id="cvv" autocomplete="cc-csc"></label>
  <label>Expiration date <input id="exp" required></label>
  <p id="writes" hidden></p>
</main>
<script>
  const exp = document.getElementById("exp");
  const writes = document.getElementById("writes");
  exp.addEventListener("input", () => {
    writes.textContent = writes.textContent + exp.value + ";";
    if (!/^\\d{2}\\/\\d{4}$/.test(exp.value)) exp.value = "";
  });
</script>`;
    const { context, page, started } = await openFixture(html, "expiry-rewrite.test");
    try {
      const session = sessionForCall(started.session_id)!;
      const card = {
        pan: "4111111111111111",
        cvv: "739",
        exp_month: "12",
        exp_year: "2030",
        name: "Ada",
        billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
      };
      session.releasedPaymentCard = {
        approvalId: "approved",
        approvalUrl: "https://approval.test",
        checkout: {
          merchant: "fixture.test",
          checkout_origin: "https://expiry-rewrite.test",
          amount_cents: 100,
          currency: "USD",
        },
        cardRef: "card-1",
        last4: "1111",
        deadline: Date.now() + 60_000,
        card,
      };
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "fill the card expiry",
          facts: { card_ref: "card-1" },
          max_steps: 4,
        },
        api(),
        undefined,
        // The model types the expiry fact; the drive rewrites a rejected short form.
        deps(async (_api, _state, questions) => jevFillThen(questions)),
      );
      expect(result.status).not.toBe("stuck");
      expect(await page.locator("#writes").textContent()).toBe("12/30;12/2030;");
      expect(await page.locator("#exp").inputValue()).toBe("12/2030");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps the four-digit expiry rewrite available after a stale act typed nothing", async () => {
    // A rewrite the act never performed must not consume the one-shot: the
    // remounted-frame stale result used to leave the control empty for the
    // rest of the session with no path back.
    const html = `<!doctype html><meta charset="utf-8"><title>Long expiry stale</title>
<main>
  <label>Card number <input id="pan" autocomplete="cc-number"></label>
  <label>CVV <input id="cvv" autocomplete="cc-csc"></label>
  <label>Expiration date <input id="exp" required></label>
  <p id="writes" hidden></p>
</main>
<script>
  const exp = document.getElementById("exp");
  const writes = document.getElementById("writes");
  exp.addEventListener("input", () => {
    writes.textContent = writes.textContent + exp.value + ";";
    if (!/^\\d{2}\\/\\d{4}$/.test(exp.value)) exp.value = "";
  });
</script>`;
    const { context, page, started } = await openFixture(html, "expiry-rewrite-stale.test");
    try {
      const session = sessionForCall(started.session_id)!;
      session.releasedPaymentCard = {
        approvalId: "approved",
        approvalUrl: "https://approval.test",
        checkout: {
          merchant: "fixture.test",
          checkout_origin: "https://expiry-rewrite-stale.test",
          amount_cents: 100,
          currency: "USD",
        },
        cardRef: "card-1",
        last4: "1111",
        deadline: Date.now() + 60_000,
        card: {
          pan: "4111111111111111",
          cvv: "739",
          exp_month: "12",
          exp_year: "2030",
          name: "Ada",
          billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
        },
      };
      // The expiry rewrite is an automatic correction. Jev ends each call
      // once the drive has exhausted the available correction step.
      const dependencies = deps(async (_api, _state, questions) => jevFillThen(questions));
      let staled = 0;
      dependencies.driveAct = async (_sessionId, action) => {
        if (action.kind === "type" && action.text === "12/2030" && staled === 0) {
          staled += 1;
          return {
            kind: "stale",
            reason: "card frame remounted",
          };
        }
        return await actThroughShared(started.session_id, action);
      };
      const drive = async (maxSteps: number) =>
        await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "fill the card expiry",
            facts: { card_ref: "card-1" },
            max_steps: maxSteps,
          },
          api(),
          undefined,
          dependencies,
        );
      await drive(3);
      expect(staled).toBe(1);
      expect(await page.locator("#writes").textContent()).toBe("12/30;");
      expect(await page.locator("#exp").inputValue()).toBe("");

      await drive(2);
      expect(await page.locator("#writes").textContent()).toBe("12/30;12/2030;");
      expect(await page.locator("#exp").inputValue()).toBe("12/2030");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("rewrites a rejected two-digit expiry written by an earlier operate_drive call", async () => {
    // The short write and the rewrite land in separate calls, so the read-back
    // correction has to survive the call that wrote the two-digit form.
    const html = `<!doctype html><meta charset="utf-8"><title>Long expiry resume</title>
<main>
  <label>Card number <input id="pan" autocomplete="cc-number"></label>
  <label>CVV <input id="cvv" autocomplete="cc-csc"></label>
  <label>Expiration date <input id="exp" required></label>
  <p id="writes" hidden></p>
</main>
<script>
  const exp = document.getElementById("exp");
  const writes = document.getElementById("writes");
  exp.addEventListener("input", () => {
    writes.textContent = writes.textContent + exp.value + ";";
    if (!/^\\d{2}\\/\\d{4}$/.test(exp.value)) exp.value = "";
  });
</script>`;
    const { context, page, started } = await openFixture(html, "expiry-rewrite-resume.test");
    try {
      const session = sessionForCall(started.session_id)!;
      session.releasedPaymentCard = {
        approvalId: "approved",
        approvalUrl: "https://approval.test",
        checkout: {
          merchant: "fixture.test",
          checkout_origin: "https://expiry-rewrite-resume.test",
          amount_cents: 100,
          currency: "USD",
        },
        cardRef: "card-1",
        last4: "1111",
        deadline: Date.now() + 60_000,
        card: {
          pan: "4111111111111111",
          cvv: "739",
          exp_month: "12",
          exp_year: "2030",
          name: "Ada",
          billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
        },
      };
      const drive = async (maxSteps: number) =>
        await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "fill the card expiry",
            facts: { card_ref: "card-1" },
            max_steps: maxSteps,
          },
          api(),
          undefined,
          deps(async (_api, _state, questions) => jevFillThen(questions)),
        );
      await drive(1);
      expect(await page.locator("#writes").textContent()).toBe("12/30;");
      expect(await page.locator("#exp").inputValue()).toBe("");

      await drive(2);
      expect(await page.locator("#writes").textContent()).toBe("12/30;12/2030;");
      expect(await page.locator("#exp").inputValue()).toBe("12/2030");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("carries a real control's maxlength through the snapshot into the expiry write", async () => {
    // A split year input that can only hold two digits. Written with "2030" the
    // browser keeps "20", the gateway declines, and nothing in the drive
    // records a reason — so the width has to reach the fact routing.
    const SPLIT_EXPIRY_HTML = `<!doctype html><meta charset="utf-8"><title>Split expiry</title>
<main>
  <label>Card number <input id="pan" autocomplete="cc-number"></label>
  <label>Expiration month <input id="m" maxlength="2"></label>
  <label>Expiration year <input id="y" maxlength="2"></label>
  <label>Name <input id="n"></label>
</main>`;
    const { context, page, started } = await openFixture(SPLIT_EXPIRY_HTML, "split-expiry.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      expect(snap).not.toBeNull();
      if (snap === null) return;
      const rows = driveRowsFromSnapshot(snap) as unknown as WireRow[];
      const yearRow = rows.find((row) => (row[2] ?? "").includes("Expiration year"));
      const nameRow = rows.find((row) => (row[2] ?? "").includes("Name"));
      expect(yearRow).toBeDefined();
      expect(nameRow).toBeDefined();
      if (yearRow === undefined || nameRow === undefined) return;
      // The declared width reaches the row; a control without one carries none.
      expect(yearRow[2]).toContain("w=2");
      expect(nameRow[2]).not.toContain("w=");

      const facts = applyReleasedCardFacts(
        { card_ref: "card-1" },
        { exp_month: "12", exp_year: "2030", name: "Ada" },
      );
      const key = matchingFactKeys(facts, yearRow)[0];
      expect(key).toBeDefined();
      const value = facts[key!]!;
      expect(value).toBe("30");

      const typed = await actThroughShared(
        started.session_id,
        { kind: "type", target: yearRow[0], text: value },
        snap,
      );
      expect(typed.kind).toBe("ok");
      await waitForPageReady(page, {
        kind: "drive-action",
        combobox: typed.kind === "ok" && typed.combobox,
      });
      expect(await page.locator("#y").inputValue()).toBe("30");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("snapshots visible-text labels and all headings, then acts through the registry", async () => {
    const { context, page, started } = await openFixture(SIGNUP_HTML, "signup-snapshot.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      expect(snap).not.toBeNull();
      if (snap === null) return;
      expect(snap.headings).toEqual(expect.arrayContaining(["Create account"]));
      expect(snap.elements.some((element) => element.label.includes("Email"))).toBe(true);
      expect(snap.elements.some((element) => element.label.includes("Continue"))).toBe(true);
      expect(JSON.stringify(snap.elements)).not.toContain("zurich-largest-city");
      const rows = driveRowsFromSnapshot(snap);
      expect(rows.some((row) => (row[2] ?? "").includes("Email"))).toBe(true);
      const email = snap.elements.find((element) => element.label.includes("Email"));
      expect(email).toBeDefined();
      if (email === undefined) return;
      const typed = await actThroughShared(
        started.session_id,
        {
          kind: "type",
          target: email.ref,
          text: "ada@fixture.test",
        },
        snap,
      );
      expect(typed.kind).toBe("ok");
      await waitForPageReady(page, {
        kind: "drive-action",
        combobox: typed.kind === "ok" && typed.combobox,
      });
      expect(await page.locator("#email").inputValue()).toBe("ada@fixture.test");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("follows a verification link after submit when no OTP field is listed", async () => {
    const host = "link-verify.test";
    const context = await browser.newContext();
    const page = await context.newPage();
    const url = `https://${host}/`;
    await page.route("**/*", (route) => {
      const requested = route.request().url();
      const body = requested.includes("/verified") ? VERIFIED_HTML : LINK_VERIFY_HTML;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, state, questions) => {
        const pageUrl =
          typeof state === "object" &&
          state !== null &&
          "page" in state &&
          typeof (state as { page?: { url?: string } }).page?.url === "string"
            ? (state as { page: { url: string } }).page.url
            : "";
        if (pageUrl.includes("/verified")) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevChoose(
          questions,
          (await page.getByText("Check your email").count()) > 0 ? "INBOX" : "WAIT",
        );
      });
      dependencies.awaitVerification = async (sessionId) => ({
        session_id: sessionId,
        found: true,
        code: null,
        link: `https://${host}/verified`,
      });
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account and confirm the email",
          facts: { email: "ada@fixture.test" },
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.trajectory.some((step) => step.action === "goto_verify")).toBe(true);
      expect(handoff.status).toBe("complete");
      expect(await page.locator("#done").textContent()).toContain("Email confirmed");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("polls an empty inbox then follows the verification link", async () => {
    const host = "inbox-poll.test";
    const context = await browser.newContext();
    const page = await context.newPage();
    const url = `https://${host}/`;
    await page.route("**/*", (route) => {
      const requested = route.request().url();
      const body = requested.includes("/verified") ? VERIFIED_HTML : LINK_VERIFY_HTML;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, state, questions) => {
        const pageUrl =
          typeof state === "object" &&
          state !== null &&
          "page" in state &&
          typeof (state as { page?: { url?: string } }).page?.url === "string"
            ? (state as { page: { url: string } }).page.url
            : "";
        if (pageUrl.includes("/verified")) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevChoose(
          questions,
          (await page.getByText("Check your email").count()) > 0 ? "INBOX" : "WAIT",
        );
      });
      let inboxReads = 0;
      dependencies.awaitVerification = async (sessionId) => {
        inboxReads += 1;
        if (inboxReads < 2) {
          return { session_id: sessionId, found: false, code: null, link: null };
        }
        return {
          session_id: sessionId,
          found: true,
          code: null,
          link: `https://${host}/verified`,
        };
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account and confirm the email",
          facts: { email: "ada@fixture.test" },
        },
        api(),
        undefined,
        dependencies,
      );
      expect(inboxReads).toBeGreaterThanOrEqual(2);
      expect(handoff.status).not.toBe("needs_value");
      expect(handoff.trajectory.some((step) => step.action === "goto_verify")).toBe(true);
      expect(handoff.status).toBe("complete");
      expect(await page.locator("#done").textContent()).toContain("Email confirmed");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("waits on a disabled post-submit form, then follows the verification link", async () => {
    const host = "disabled-form.test";
    const context = await browser.newContext();
    const page = await context.newPage();
    const url = `https://${host}/`;
    await page.route("**/*", (route) => {
      const requested = route.request().url();
      const body = requested.includes("/verified") ? VERIFIED_HTML : DISABLED_FORM_HTML;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, state, questions) => {
        const pageUrl =
          typeof state === "object" &&
          state !== null &&
          "page" in state &&
          typeof (state as { page?: { url?: string } }).page?.url === "string"
            ? (state as { page: { url: string } }).page.url
            : "";
        if (pageUrl.includes("/verified")) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevChoose(
          questions,
          (await page.getByText("Check your email").count()) > 0 ? "INBOX" : "WAIT",
        );
      });
      dependencies.awaitVerification = async (sessionId) => ({
        session_id: sessionId,
        found: true,
        code: null,
        link: `https://${host}/verified`,
      });
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account and confirm the email",
          facts: { email: "ada@fixture.test" },
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.trajectory.some((step) => step.action === "wait")).toBe(true);
      expect(handoff.trajectory.some((step) => step.action === "goto_verify")).toBe(true);
      expect(handoff.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("invokes the captcha solver on a disabled submit and continues after injection", async () => {
    const host = "captcha-gate.test";
    const { context, page, started } = await openFixture(CAPTCHA_GATE_HTML, host);
    try {
      let nowMs = 0;
      const solverCalls: string[] = [];
      const dependencies = deps(async (_api, state, questions) => {
        const pageUrl =
          typeof state === "object" &&
          state !== null &&
          "page" in state &&
          typeof (state as { page?: { url?: string } }).page?.url === "string"
            ? (state as { page: { url: string } }).page.url
            : "";
        if (pageUrl.includes("done") || (await page.locator("#done").count()) > 0) {
          return jevFromQuestions(questions, true);
        }
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        const waiting = jevFromQuestions(questions);
        if ("WAIT" in choiceCriteria(questions.operation)) {
          waiting.result.answers.operation = {
            choice: "WAIT",
            confidence: 0.93,
            probabilities: peaked(Object.keys(choiceCriteria(questions.operation)), "WAIT"),
          };
        }
        return waiting;
      });
      dependencies.now = () => nowMs;
      dependencies.awaitVerification = async (sessionId) => {
        nowMs += 45_000;
        return { session_id: sessionId, found: false, code: null, link: null };
      };
      dependencies.attemptCaptchaAutoSolve = async (_session, target) => {
        solverCalls.push("solve");
        // First call is the post-submit refresh (fetch still running).
        // Inject on the widget-unready retry, which is the stuck-branch hook.
        if (solverCalls.length === 1) return "fetch_started";
        const unlock = target ?? page;
        const gated = await unlock.evaluate(() => {
          const btn = document.getElementById("continue") as HTMLButtonElement | null;
          if (btn === null || btn.dataset.gated !== "1") return false;
          btn.disabled = false;
          btn.dataset.unlocked = "1";
          return true;
        });
        return gated ? "injected" : "no_challenge";
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_seconds: 120,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(solverCalls.length).toBeGreaterThanOrEqual(1);
      expect(handoff.status).toBe("complete");
      expect(handoff.reason ?? "").not.toMatch(/gate widget/);
      expect(await page.locator("#done").count()).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("finishes with the page message after a delivered captcha, without a second solve", async () => {
    const host = "captcha-consumed.test";
    const { context, page, started } = await openFixture(CAPTCHA_CONSUMED_MESSAGE_HTML, host);
    try {
      const solverCalls: string[] = [];
      const dependencies = deps(async (_api, _state, questions) => {
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevFromQuestions(questions, true);
      });
      dependencies.attemptCaptchaAutoSolve = async () => {
        solverCalls.push("solve");
        await page.evaluate(() => {
          const consume = (window as unknown as { consumeDeliveredToken?: () => void })
            .consumeDeliveredToken;
          consume?.();
        });
        return "injected";
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_seconds: 20,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(solverCalls).toEqual(["solve"]);
      expect(handoff.status).not.toBe("budget");
      expect(handoff.reason ?? "").toContain(
        "This email address has been used to sign up too recently.",
      );
      expect(handoff.seconds).toBeLessThan(15);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  // The DOM value is the oracle: a display row may shorten it or replace pipes.
  // A correct fill must not be retried merely because that display is lossy.
  it.each(["Ada | Lovelace", "A".repeat(100)])(
    "accepts a full typed value despite lossy display text: %s",
    async (value) => {
      const { context, page, started } = await openFixture(
        '<main><label>Company<input id="company" name="company" oninput="window.writes = (window.writes || 0) + 1"></label></main>',
        "typed-display.test",
        "drive",
      );
      try {
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "fill the company field",
            facts: { company: value },
            max_steps: 1,
          },
          api(),
          undefined,
          deps(async (_api, _state, questions) => jevChoose(questions, "TYPE_TEXT")),
        );
        expect(await page.locator("#company").inputValue()).toBe(value);
        expect(await page.evaluate(() => (window as unknown as { writes: number }).writes)).toBe(1);
        expect(result.status).toBe("budget");
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("retypes a field whose first entry dropped the last character", async () => {
    const { context, page, started } = await openFixture(
      DROPPED_LAST_CHAR_HTML,
      "typed-retry.test",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if ((await page.locator("#done").count()) > 0) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevFromQuestions(questions, true);
      });
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { first_name: "Squire", email: "ada@fixture.test" },
          max_seconds: 20,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("complete");
      expect(handoff.reason ?? "").not.toMatch(/typed First name/);
      expect(await page.locator("#done").textContent()).toContain("Squire");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("waits out a slow submit instead of finishing stuck on already_settled", async () => {
    const { context, page, started } = await openFixture(SLOW_SUBMIT_NEXT_HTML, "slow-submit.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if ((await page.locator("#next").count()) > 0) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevFromQuestions(questions, true);
      });
      dependencies.attemptCaptchaAutoSolve = async () => "already_settled";
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_seconds: 20,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.reason ?? "").not.toMatch(/already_settled/);
      expect(handoff.status).not.toBe("stuck");
      expect(await page.locator("#next").count()).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("bounds a two-page no-op loop before a later DONE choice", async () => {
    const host = "cycle.test";
    const context = await browser.newContext();
    const page = await context.newPage();
    const url = `https://${host}/login`;
    await page.route("**/*", (route) => {
      const requested = new URL(route.request().url());
      const body = requested.pathname.includes("signup") ? CYCLE_SIGNUP_HTML : CYCLE_LOGIN_HTML;
      return route.fulfill({ contentType: "text/html", body });
    });
    await page.goto(url);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return jevFromQuestions(questions);
      });
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_steps: 12,
          max_seconds: 20,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("no_progress");
      expect(handoff.steps).toBeLessThanOrEqual(8);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("stops on a required field with no matching fact, then resume with the fact completes", async () => {
    const { context, page, started } = await openFixture(SIGNUP_HTML, "signup-missing.test");
    try {
      const companyRef = refFor(started, "@company");
      const missing = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          // Company has no fact, so it is never offered as a fill: once the
          // email is typed the model has nothing to type and reports blocked.
          const result = jevFillThen(questions, "BLOCKED");
          for (const [name, question] of Object.entries(questions)) {
            if (
              !(
                name.startsWith("form_value_") ||
                name === "TYPE_TEXT_value" ||
                name === "email_code_field"
              ) ||
              question.type !== "choice"
            )
              continue;
            result.result.answers[name] = {
              choice: "none",
              confidence: 0.93,
              probabilities: peaked(Object.keys(question.criteria), "none"),
            };
          }
          return result;
        }),
      );
      expect(missing.status).toBe("stuck");
      expect(await page.locator("#email").inputValue()).toBe("ada@fixture.test");
      expect(await page.locator("#company").inputValue()).toBe("");
      expect(await page.locator("#done").count()).toBe(0);
      let round = 0;
      const resumed = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test", company: "Acme" },
          answer: companyRef,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          round += 1;
          return jevFromQuestions(questions, round > 2);
        }),
      );
      expect(resumed.status).toBe("complete");
      expect(await page.locator("#done").textContent()).toContain("Acme");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("stops at a create-password step reached after resume without typing or submitting", async () => {
    const { context, page, started } = await openFixture(
      CREATE_PASSWORD_NEXT_HTML,
      "signup-password-missing.test",
      "standard",
      "/signup",
    );
    try {
      const first = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_steps: 1 },
        api(),
        undefined,
        deps(async (_api, _state, questions) => jevChoose(questions, "CLICK", /Continue/)),
      );
      expect(["budget", "stuck"]).toContain(first.status);
      expect(await page.locator("#password").count()).toBe(1);

      const resumed = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_steps: 4 },
        api(),
        undefined,
        // With no password to type, the model reports the step blocked.
        deps(async (_api, _state, questions) => jevFillThen(questions, "BLOCKED")),
      );
      expect(resumed.status).toBe("stuck");
      expect(await page.locator("#password").inputValue()).toBe("");
      expect(await page.locator("#done").count()).toBe(0);
      expect(sessionForCall(started.session_id)?.drive?.facts.password).toBeUndefined();
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it.each([
    '<label>Password<input id="password" type="password" required></label><small>At least 32 characters</small>',
    '<div><small>At least 32 characters</small><label>Password<input id="password" type="password" required></label></div>',
    '<div><label>Password<input id="password" type="password" required></label><div><span>At least 32 characters</span></div></div>',
    '<label for="password">Password</label><input id="password" type="password" required><small>At least 32 characters</small>',
    '<label for="password">Password</label><small>At least 32 characters</small><input id="password" type="password" required>',
    '<label for="password">Password</label><small>At least 32 characters</small><button type="button">Show password</button><input id="password" type="password" required>',
    '<label for="password">Password</label><div><small>At least 32 characters</small></div><input id="password" type="password" required>',
    '<div><label>Password<input id="password" type="password" required></label><button type="button">Show password</button><small>At least 32 characters</small></div>',
    '<label>Password<input id="password" type="password" required></label><button type="button" aria-label="Show password">Eye</button><small>At least 32 characters</small>',
  ])(
    "honors adjacent password help without reading other fields: %s",
    async (passwordField) => {
      const html = `<!doctype html><form>
      <label>Email<input id="email" type="email" required></label>
      <small>At most 16 characters. No special characters.</small>
      ${passwordField}
      <label>Display name<input id="display-name" type="text"></label>
      <small>At most 8 characters. No special characters.</small>
      <button type="submit">Create account</button>
    </form>`;
      const { context, page, started } = await openFixture(
        html,
        "password-help.test",
        "standard",
        "/signup",
      );
      const persistLogin = vi.fn(async () => true);
      try {
        await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "create a new account",
            facts: { email: "ada@fixture.test" },
            max_steps: 3,
          },
          api(),
          { persistLogin },
          deps(async (_api, _state, questions) => jevFillThen(questions)),
        );
        const password = await page.locator("#password").inputValue();
        expect(password.length).toBeGreaterThanOrEqual(32);
        expect(password).toMatch(/[^A-Za-z0-9]/);
        expect(persistLogin).toHaveBeenCalledOnce();
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    60_000,
  );

  it.each([
    ["Reset password", "Reset password"],
    ["Sign in", "Get started"],
  ])(
    "does not invent an unrequested password on a %s form with a %s submit",
    async (heading, submit) => {
      const html = `<!doctype html><h1>${heading}</h1><form>
      <label>Email<input type="email" value="ada@fixture.test" required></label>
      <label>New password<input id="password" type="password" required></label>
      <label>Confirm password<input id="confirm" type="password" required></label>
      <button type="submit">${submit}</button>
    </form>`;
      const { context, page, started } = await openFixture(
        html,
        "non-signup-password.test",
        "standard",
        "/login",
      );
      const persistLogin = vi.fn(async () => true);
      try {
        await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "continue",
            facts: { email: "ada@fixture.test" },
            max_steps: 3,
          },
          api(),
          { persistLogin },
          deps(async (_api, _state, questions) => {
            if (questions.password_setup !== undefined) return jevFromQuestions(questions);
            return jevChoose(questions, "DONE");
          }),
        );
        expect(persistLogin).not.toHaveBeenCalled();
        expect(await page.locator("#password").inputValue()).toBe("");
        expect(await page.locator("#confirm").inputValue()).toBe("");
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    60_000,
  );

  it("delivers and fills a model-approved new password on the Darus reset form", async () => {
    // Drive trace L8658: one required password and a disabled Reset password submit.
    const html = `<!doctype html><main><h1>Reset password</h1>
      <form onsubmit="event.preventDefault(); document.querySelector('main').textContent = 'Password updated'">
        <input id="password" name="password" required type="password" minlength="12"
          placeholder="Min. 12 karakter, kuat" oninput="this.form.querySelector('[type=submit]').disabled = !this.validity.valid">
        <button type="submit" disabled>Reset password</button>
      </form></main>`;
    const { context, page, started } = await openFixture(
      html,
      "darus-fixture.test",
      "drive",
      "/lupa-password?token=fixture-token",
    );
    const login = "existing@example.test";
    const persisted = vi.fn(async (invented: { login: string; password: string; url: string }) => {
      expect(await page.locator("#password").inputValue()).toBe("");
      expect(invented.login).toBe(login);
      expect(invented.url).toBe("https://darus-fixture.test/lupa-password");
      expect(invented.password).toHaveLength(24);
      return true;
    });
    const modelInputs: string[] = [];
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Reset the existing account's password from the verified link.",
          facts: { email: login },
          max_steps: 5,
        },
        api(),
        { persistLogin: persisted },
        deps(async (_api, state, questions) => {
          modelInputs.push(JSON.stringify({ state, questions }));
          if (questions.password_setup !== undefined) {
            const decision = jevFromQuestions(questions);
            decision.result.answers.password_setup = {
              choice: "generate",
              confidence: 0.93,
              probabilities: peaked(
                Object.keys(choiceCriteria(questions.password_setup)),
                "generate",
              ),
            };
            return decision;
          }
          return (await page.locator("form").count())
            ? jevChoose(questions, "CLICK", /^Reset password$/)
            : jevChoose(questions, "DONE");
        }),
      );
      expect(result.status).toBe("complete");
      expect(await page.locator("main").textContent()).toBe("Password updated");
      expect(persisted).toHaveBeenCalledOnce();
      const password = persisted.mock.calls[0]![0].password;
      expect(JSON.stringify(result)).not.toContain(password);
      expect(modelInputs.join("\n")).not.toContain(password);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  });

  it("invalidates iframe signatures on password population without retaining values", async () => {
    const html = `<!doctype html><iframe srcdoc='<form>
      <label>Password<input id="password" name="password" type="password"></label>
      <label>Confirm password<input id="confirm" name="confirm_password" type="password"></label>
    </form>'></iframe>`;
    const { context, page, started } = await openFixture(
      html,
      "password-cache.test",
      "standard",
      "/signup",
    );
    try {
      await page.frameLocator("iframe").locator("#confirm").waitFor();
      const frame = await (await page.locator("iframe").elementHandle())!.contentFrame();
      expect(frame).not.toBeNull();
      const empty = await frameDynamicsSignature(frame!);
      for (const field of ["#password", "#confirm"]) {
        await frame!.locator(field).fill("First-password-value");
        const populated = await frameDynamicsSignature(frame!);
        expect(populated).not.toBe(empty);
        await frame!.locator(field).fill("Different-secret-of-another-length");
        expect(await frameDynamicsSignature(frame!)).toBe(populated);
        await frame!.locator(field).fill("");
        expect(await frameDynamicsSignature(frame!)).toBe(empty);
      }
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it.each(["primary", "confirmation", "autofilled confirmation"])(
    "preserves a populated %s password control",
    async (scenario) => {
      const html = `<!doctype html><form>
        <label>Email<input id="email" type="email" value="ada@fixture.test" required></label>
        <label>Password<input id="password" type="password" required></label>
        <label>Confirm password<input id="confirm" type="password" required></label>
        <button type="submit">Create account</button>
      </form>`;
      const { context, page, started } = await openFixture(
        html,
        "populated-password.test",
        "standard",
        "/signup",
      );
      const persistLogin = vi.fn(async () => true);
      const existing = "Existing-password-867";
      try {
        if (scenario === "autofilled confirmation") {
          await page.locator("#password").evaluate((element, value) => {
            element.addEventListener("input", () => {
              (document.getElementById("confirm") as HTMLInputElement).value = value;
            });
          }, existing);
        } else {
          await page.locator(scenario === "primary" ? "#password" : "#confirm").fill(existing);
        }
        await runOperateDrive(
          { session_id: started.session_id, goal: "create a new account", max_steps: 3 },
          api(),
          { persistLogin },
          deps(async (_api, _state, questions) => jevChoose(questions, "DONE")),
        );
        if (scenario === "primary") {
          expect(await page.locator("#password").inputValue()).toBe(existing);
          expect(await page.locator("#confirm").inputValue()).toBe("");
          expect(persistLogin).not.toHaveBeenCalled();
        } else {
          expect(await page.locator("#confirm").inputValue()).toBe(existing);
          expect(await page.locator("#password").inputValue()).not.toBe("");
          expect(persistLogin).toHaveBeenCalledOnce();
        }
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    60_000,
  );

  it.each(
    [
      { name: "maximum", attributes: 'maxlength="20"', help: "", oracle: /^[\s\S]{12,20}$/ },
      { name: "minimum", attributes: 'minlength="30"', help: "", oracle: /^[\s\S]{30,64}$/ },
      {
        name: "pattern",
        attributes: 'pattern="[A-Za-z0-9]{12,20}"',
        help: "",
        oracle: /^[A-Za-z0-9]{12,20}$/,
      },
      {
        name: "local text",
        attributes: "",
        help: "At most 18 characters. No special characters",
        oracle: /^[A-Za-z0-9]{12,18}$/,
      },
    ].flatMap((test) => [true, false].map((visible) => ({ ...test, visible }))),
  )(
    "checks $name confirmation constraints (visible=$visible)",
    async ({ attributes, help, oracle, visible }) => {
      const html = `<!doctype html><form>
        <label>Email<input type="email" value="ada@fixture.test" required></label>
        <label>Password<input id="password" type="password" minlength="12" maxlength="64" required
          oninput="document.getElementById('confirmation').hidden=false"></label>
        <div id="confirmation" ${visible ? "" : "hidden"}>
          <label>Confirm password<input id="confirm" type="password" ${attributes} required></label>
          <small>${help}</small>
        </div>
        <button type="submit">Create account</button>
      </form>`;
      const { context, page, started } = await openFixture(
        html,
        "confirmation-limits.test",
        "standard",
        "/signup",
      );
      const persistLogin = vi.fn(async () => true);
      try {
        await runOperateDrive(
          { session_id: started.session_id, goal: "create a new account", max_steps: 3 },
          api(),
          { persistLogin },
          deps(async (_api, _state, questions) => jevChoose(questions, "DONE")),
        );
        const primary = await page.locator("#password").inputValue();
        expect(persistLogin).toHaveBeenCalledOnce();
        if (visible) {
          expect(primary).toMatch(oracle);
          expect(await page.locator("#confirm").inputValue()).toBe(primary);
        } else {
          expect(await page.locator("#confirm").inputValue()).toBe("");
          expect(primary).not.toMatch(oracle);
        }
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    60_000,
  );

  it("saves an embedded signup for its own frame host and form", async () => {
    const main = `<!doctype html><h1>Sign in</h1><form>
      <label>Email<input id="email" type="email" value="merchant@fixture.test"></label>
      <label>Password<input id="confirm" type="password" required></label>
      <button type="submit">Sign in</button>
    </form>`;
    const embedded = `<!doctype html><h1>Create account</h1><form>
      <label>Email<input id="email" type="email" value="provider@fixture.test"></label>
      <label>Password<input id="password" type="password" required
        oninput="document.getElementById('confirmation').hidden=false"></label>
      <label id="confirmation" hidden>Confirm password<input id="confirm" type="password" required></label>
      <button type="submit">Create account</button>
    </form>`;
    // operate_drive's own start reads the page with the drive snapshot. The
    // standard observation's raw CDP Runtime session leaves an iframe attached
    // after it unreadable under plain Playwright, which this test is not about.
    const { context, page, started } = await openFixture(
      main,
      "merchant.test",
      "drive",
      "/checkout",
    );
    const stored: Array<Record<string, unknown>> = [];
    const vault = {
      storeCredential: async (input: Record<string, unknown>) => {
        stored.push(input);
        return { reference: "vault://embedded", service: input.service, label: input.label };
      },
    } as unknown as ApiClient;
    try {
      await page.route("https://accounts.provider.test/**", (route) =>
        route.fulfill({ contentType: "text/html", body: embedded }),
      );
      await page.evaluate(() => {
        const frame = document.createElement("iframe");
        frame.src = "https://accounts.provider.test/signup";
        frame.width = "600";
        frame.height = "400";
        document.body.append(frame);
      });
      const frame = page.frameLocator("iframe");
      await frame.locator("#password").waitFor();
      await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create a new account",
          facts: { card_ref: "fixture-card" },
          max_steps: 4,
        },
        api(),
        { persistLogin: (login) => storeInventedLogin(vault, login) },
        deps(async (_api, _state, questions) => jevChoose(questions, "DONE")),
      );
      const password = await frame.locator("#password").inputValue();
      expect(password).not.toBe("");
      expect(await frame.locator("#confirm").inputValue()).toBe(password);
      expect(await page.locator("#confirm").inputValue()).toBe("");
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        service: "provider.test",
        login_hosts: ["accounts.provider.test", "provider.test"],
        fields: { login: "provider@fixture.test", password },
      });
      expect(sessionForCall(started.session_id)?.drive?.inventedLogin?.host).toBe(
        "accounts.provider.test",
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("invents a sign-up password, vaults the login first, and fills the confirm field", async () => {
    const { context, page, started } = await openFixture(
      NEW_ACCOUNT_PASSWORD_HTML,
      "invent-password.test",
      "standard",
      "/login",
    );
    const traceDir = mkdtempSync(join(tmpdir(), "drive-password-trace-"));
    const tracePath = join(traceDir, "trace.jsonl");
    const priorTrace = process.env.DRIVE_TRACE_PATH;
    process.env.DRIVE_TRACE_PATH = tracePath;
    const identifier = `${"a".repeat(55)}|tag@${"b".repeat(30)}.test`;
    const stored: Array<Record<string, unknown>> = [];
    const vault = {
      listCredentials: vi.fn(async () => ({ credentials: [] })),
      storeCredential: vi.fn(async (input: Record<string, unknown>) => {
        // The login is saved before anything is typed into the page.
        expect(await page.locator("#password").inputValue()).toBe("");
        stored.push(input);
        return { reference: "vault://ref", service: input.service, label: input.label };
      }),
    } as unknown as ApiClient;
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create a new account",
          facts: { email: identifier },
          max_steps: 4,
        },
        api(),
        { persistLogin: async (invented) => storeInventedLogin(vault, invented) },
        deps(async (_api, _state, questions) => jevFillThen(questions)),
      );
      const password = await page.locator("#password").inputValue();
      expect(password.length).toBeGreaterThanOrEqual(32);
      expect(password).toMatch(/[!@#]/);
      expect(await page.locator("#confirm").inputValue()).toBe(password);
      expect(await page.locator("#email").inputValue()).toBe(identifier);

      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        service: "invent-password.test",
        label: expect.stringMatching(/ [a-f0-9-]{36}$/),
        write_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
        fields: { login: identifier, password },
        type: "username_password",
        auth_strategy: "username_password",
        login_hosts: ["invent-password.test"],
      });

      expect(JSON.stringify(result)).not.toContain(password);
      expect(readFileSync(tracePath, "utf8")).not.toContain(password);
      const drive = sessionForCall(started.session_id)?.drive;
      expect(drive?.facts.password).toBeUndefined();
      expect(JSON.stringify(drive?.history ?? [])).not.toContain(password);
      expect(JSON.stringify(drive?.trajectory ?? [])).not.toContain(password);
    } finally {
      if (priorTrace === undefined) delete process.env.DRIVE_TRACE_PATH;
      else process.env.DRIVE_TRACE_PATH = priorTrace;
      rmSync(traceDir, { recursive: true, force: true });
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("does not type an invented password whose login could not be saved", async () => {
    const { context, page, started } = await openFixture(
      NEW_ACCOUNT_PASSWORD_HTML,
      "invent-password-unsaved.test",
      "standard",
      "/signup",
    );
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create a new account",
          facts: { email: "ada@fixture.test" },
          max_steps: 4,
        },
        api(),
        { persistLogin: async () => false },
        // With no password to type, the model reports the step blocked.
        deps(async (_api, _state, questions) => jevFillThen(questions, "BLOCKED")),
      );
      expect(result.status).toBe("stuck");
      expect(await page.locator("#email").inputValue()).toBe("ada@fixture.test");
      expect(await page.locator("#password").inputValue()).toBe("");
      expect(sessionForCall(started.session_id)?.secretSlots.size).toBe(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("never invents the password of a sign-in form", async () => {
    const { context, page, started } = await openFixture(
      SIGN_IN_HTML,
      "invent-password-signin.test",
      "standard",
      "/login",
    );
    const persistLogin = vi.fn(async () => true);
    try {
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "sign in",
          facts: { email: "ada@fixture.test" },
          max_steps: 4,
        },
        api(),
        { persistLogin },
        deps(async (_api, _state, questions) => jevFillThen(questions, "BLOCKED")),
      );
      expect(result.status).toBe("stuck");
      expect(await page.locator("#email").inputValue()).toBe("ada@fixture.test");
      expect(persistLogin).not.toHaveBeenCalled();
      expect(await page.locator("#password").inputValue()).toBe("");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("trusts the model's DONE answer after a no-op action", async () => {
    const { context, started } = await openFixture(NOOP_HTML, "signup-noop.test");
    try {
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "click the button that does nothing",
          max_steps: 5,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => jevFromQuestions(questions)),
      );
      expect(handoff.status).toBe("complete");
      expect(handoff.trajectory.length).toBeGreaterThanOrEqual(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("never reports complete on a stalled form the planner cannot act on", async () => {
    const { context, page, started } = await openFixture(STALLED_HTML, "signup-stalled.test");
    try {
      const offered: string[][] = [];
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          max_steps: 4,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          const operations = Object.keys(choiceCriteria(questions.operation));
          offered.push(operations);
          // A planner that would rather wait out the server than claim success.
          const pick = operations.includes("WAIT") ? "WAIT" : operations[0]!;
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: pick,
                  confidence: 0.93,
                  probabilities: peaked(operations, pick),
                },
              },
            },
          };
        }),
      );
      expect(offered.length).toBeGreaterThanOrEqual(1);
      for (const operations of offered) expect(operations).not.toEqual(["DONE"]);
      expect(handoff.status).not.toBe("complete");
      expect(await page.locator("#create").isDisabled()).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("bounds the settle wait on a form that never settles", async () => {
    const { context, started } = await openFixture(NEVER_SETTLES_HTML, "signup-never-settles.test");
    try {
      const offered: string[][] = [];
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          max_steps: 8,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          const operations = Object.keys(choiceCriteria(questions.operation));
          offered.push(operations);
          const pick = operations.includes("BLOCKED") ? "BLOCKED" : operations[0]!;
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: pick,
                  confidence: 0.93,
                  probabilities: peaked(operations, pick),
                },
              },
            },
          };
        }),
      );
      const waits = handoff.trajectory.filter((step) => step.action === "wait");
      expect(waits.length).toBeLessThanOrEqual(DRIVE_EMPTY_SNAPSHOT_WAITS);
      expect(handoff.status).not.toBe("budget");
      expect(handoff.status).not.toBe("complete");
      expect(offered).toHaveLength(1);
      expect([...offered[0]!].sort()).toEqual(["BLOCKED", "DONE", "GO_BACK", "NONE_OF_THESE"]);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("does not ask the model to act on a permanently blank page", async () => {
    const { context, started } = await openFixture(
      BLANK_PROCESSOR_HTML,
      "blank-processor.test",
      "standard",
      "/checkouts/cn9",
    );
    try {
      const offered: string[][] = [];
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "complete the purchase",
          max_steps: 5,
          max_seconds: 6,
        },
        api(),
        undefined,
        deps(async (_api, _state, questions) => {
          const operations = Object.keys(choiceCriteria(questions.operation));
          offered.push(operations);
          const pick = operations.includes("WAIT") ? "WAIT" : operations[0]!;
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: pick,
                  confidence: 0.93,
                  probabilities: peaked(operations, pick),
                },
              },
            },
          };
        }),
      );
      expect(offered).toHaveLength(0);
      expect(handoff.status).toBe("budget");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 20_000);

  it("returns jev_unavailable when the client budget is exhausted", async () => {
    const { context, started } = await openFixture(NOOP_HTML, "signup-jev.test");
    try {
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "anything",
        },
        api(),
        undefined,
        deps(async () => {
          throw new JevUnavailableError("jev_unavailable: retried 503/503", [503, 503], 2, 400);
        }),
      );
      expect(handoff.status).toBe("jev_unavailable");
      expect(handoff.jev_retried).toContain("503");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each([
    ["non-JSON", "<html>oops</html>"],
    ["wrong-shape", '{"model":"jev-latest"}'],
  ])(
    "returns resumable jev_unavailable for a %s Jev reply",
    async (_kind, body) => {
      const { context, started } = await openFixture(NOOP_HTML, "signup-jev-invalid.test");
      const jevApi = {
        listCredentials: vi.fn().mockResolvedValue({ credentials: [] }),
        decide: vi.fn().mockResolvedValue({ status: 200, body }),
      } as unknown as ApiClient;
      try {
        const handoff = await runOperateDrive(
          { session_id: started.session_id, goal: "anything" },
          jevApi,
          undefined,
          deps(askJev),
        );
        expect(handoff.status).toBe("jev_unavailable");
        expect(handoff.reason).toContain("jev_invalid_response");
        expect(handoff.reason).toContain(body);
        expect(handoff.session_id).toBe(started.session_id);
        expect(jevApi.decide).toHaveBeenCalledTimes(1);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("refuses a second in-flight drive as busy", async () => {
    const { context, started } = await openFixture(NOOP_HTML, "signup-busy.test");
    try {
      const { sessionForCall } = await import("../session/lifecycle.js");
      const session = sessionForCall(started.session_id);
      expect(session).toBeDefined();
      if (session === undefined) return;
      session.drive = {
        running: true,
        goal: "already running",
        facts: {},
        trajectory: [],
        history: [],
        filledRefs: [],
        expiryShortWrittenRefs: [],
        expiryLongAttemptedRefs: [],
        lastQuestion: null,
        lastActionKey: null,
        lastFingerprint: null,
        jevCalls: 1,
        staleNonWait: 0,
        boundFingerprint: null,
        consumedActionKey: null,
        lastActProfile: null,
      };
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "another drive" },
        api(),
      );
      expect(handoff.status).toBe("busy");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("scrolls an offscreen Country combobox into view then acts", async () => {
    // Storefront and checkout themes commonly set smooth scrolling. A scroll
    // that honours it animates asynchronously, so the guard would measure the
    // pre-scroll rect and burn the attempt it scrolled to save.
    const html = `<!doctype html><title>Country picker</title>
<style>html { scroll-behavior: smooth }</style>
<main style="padding-top:1800px;padding-bottom:120px">
  <div role="combobox" aria-label="Country" id="country" tabindex="0"
    style="width:200px;height:40px" onclick="document.querySelector('#options').hidden=false">Choose country</div>
  <div id="options" hidden><button onclick="
    document.querySelector('#country').textContent='Canada';
    document.querySelector('#options').hidden=true;
  ">Canada</button></div>
</main>`;
    const { context, page, started } = await openFixture(html, "country-offscreen-scroll.test");
    const outcomes: string[] = [];
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const head = questions.CLICK_target;
        const target =
          head?.type === "choice"
            ? Object.keys(head.criteria).find((key) => head.criteria[key] === "Canada")
            : undefined;
        if (target === undefined) return jevFromQuestions(questions, true);
        const result = jevFromQuestions(questions);
        for (const [name, pick] of [
          ["operation", "CLICK"],
          ["CLICK_target", target],
        ] as const) {
          const question = questions[name];
          if (question?.type !== "choice") throw new Error(`missing ${name}`);
          result.result.answers[name] = {
            choice: pick,
            confidence: 0.93,
            probabilities: peaked(Object.keys(question.criteria), pick),
          };
        }
        return result;
      });
      dependencies.driveAct = async (_sessionId, action) => {
        const result = await actThroughShared(started.session_id, action);
        outcomes.push(result.kind);
        return result;
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Choose Canada as the country",
          facts: { country: "Canada" },
          max_steps: 8,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("complete");
      expect(outcomes[0]).toBe("ok");
      expect(outcomes).not.toContain("stale");
      expect(await page.locator("#country").textContent()).toBe("Canada");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("yields an occluded Country combobox to model recovery before retrying", async () => {
    const html = `<!doctype html><title>Country picker</title>
<main>
  <div role="combobox" aria-label="Country" id="country" tabindex="0"
    style="width:200px;height:40px" onclick="document.querySelector('#options').hidden=false">Choose country</div>
  <div id="options" hidden><button onclick="
    document.querySelector('#country').textContent='Canada';
    document.querySelector('#options').hidden=true;
  ">Canada</button></div>
</main>
<div id="cover" style="position:absolute;top:0;left:0;width:220px;height:60px"></div>
<button style="margin-top:80px" onclick="document.querySelector('#cover').remove();this.remove()">Dismiss</button>`;
    const { context, page, started } = await openFixture(html, "country-occluded.test");
    const outcomes: string[] = [];
    let modelCalls = 0;
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        modelCalls += 1;
        if (modelCalls > 2) return jevFromQuestions(questions, true);
        if (modelCalls === 1) {
          expect(outcomes).toEqual(["stale"]);
          expect(await page.locator("#options").isVisible()).toBe(false);
        } else {
          expect(outcomes).toEqual(["stale", "ok", "ok"]);
          expect(await page.locator("#options").isVisible()).toBe(true);
        }
        const head = questions.CLICK_target;
        if (head?.type !== "choice") throw new Error("missing CLICK recovery");
        const target = Object.keys(head.criteria).find(
          (key) => head.criteria[key] === (modelCalls === 1 ? "Dismiss" : "Canada"),
        );
        if (target === undefined) throw new Error("missing recovery target");
        const result = jevFromQuestions(questions);
        for (const [name, pick] of [
          ["operation", "CLICK"],
          ["CLICK_target", target],
        ] as const) {
          const question = questions[name];
          if (question?.type !== "choice") throw new Error(`missing ${name}`);
          result.result.answers[name] = {
            choice: pick,
            confidence: 0.93,
            probabilities: peaked(Object.keys(question.criteria), pick),
          };
        }
        return result;
      });
      dependencies.driveAct = async (_sessionId, action) => {
        const result = await actThroughShared(started.session_id, action);
        outcomes.push(result.kind);
        if (outcomes.length === 1) {
          expect(result.kind).toBe("stale");
          await page.locator("#country").evaluate((element) => {
            element.setAttribute("aria-label", "Country choice");
          });
        }
        return result;
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Choose Canada as the country",
          facts: { country: "Canada" },
          max_steps: 8,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("complete");
      expect(modelCalls).toBe(3);
      expect(outcomes).toEqual(["stale", "ok", "ok", "ok"]);
      expect(await page.locator("#country").textContent()).toBe("Canada");
      expect(handoff.trajectory[0]?.action).toBe("click");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each(["button", "option"])(
    "yields Billing Country's Canada %s without marking Shipping Country filled",
    async (role) => {
      const { context, page, started } = await openFixture(
        `<!doctype html><title>Shipping and billing</title>
<div id="shipping" role="combobox" aria-label="Shipping Country" tabindex="0"
  onclick="window.shippingClicks=(window.shippingClicks||0)+1">United States</div>
<div id="billing" role="combobox" aria-label="Billing Country" aria-controls="billing-menu"
  aria-expanded="true" tabindex="0">United States</div>
<div id="billing-menu" role="listbox"><div role="${role}" tabindex="0" onclick="
  document.querySelector('#billing').textContent='Canada';
  document.querySelector('#billing-menu').hidden=true;
">Canada</div></div>`,
        `country-ownership-${role}.test`,
      );
      const ask = vi.fn<DriveDependencies["askJev"]>(async (_api, _state, questions) => {
        expect(await page.locator("#shipping").textContent()).toBe("United States");
        expect(await page.locator("#billing").textContent()).toBe("United States");
        expect(await page.evaluate("window.shippingClicks || 0")).toBe(0);
        expect(sessionForCall(started.session_id)?.drive?.filledRefs).toEqual([]);
        return jevFromQuestions(questions, true);
      });
      try {
        const handoff = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "Choose Canada for Shipping Country",
            facts: { country: "Canada" },
            max_steps: 1,
          },
          api(),
          undefined,
          deps(ask),
        );
        expect(ask).toHaveBeenCalledOnce();
        expect(handoff.trajectory).toEqual([]);
        expect(sessionForCall(started.session_id)?.drive?.filledRefs).toEqual([]);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("attempts an unchanged fact-backed combobox only once before asking the model", async () => {
    const { context, page, started } = await openFixture(
      `<!doctype html><title>Country picker</title>
<div role="combobox" aria-label="Country" tabindex="0" onclick="window.clicks=(window.clicks||0)+1">Choose country</div>`,
      "country-noop.test",
    );
    const ask = vi.fn<DriveDependencies["askJev"]>(async (_api, _state, questions) => {
      expect(await page.evaluate("window.clicks")).toBe(1);
      return jevFromQuestions(questions, true);
    });
    try {
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "Choose Canada as the country",
          facts: { country: "Canada" },
          max_steps: 5,
        },
        api(),
        undefined,
        deps(ask),
      );
      expect(ask).toHaveBeenCalledOnce();
      expect(handoff.status).toBe("complete");
      expect(await page.evaluate("window.clicks")).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps offscreen fields and drops offscreen buttons off a checkout", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Picker viewport</title>
<main style="min-height:4000px">
  <label>Departure <input id="dep" aria-haspopup="dialog"></label>
  <label>Company <input id="company" style="position:absolute;top:5000px"></label>
  <button type="button" id="done">Done</button>
  <div id="days">${Array.from(
    { length: 40 },
    (_, i) =>
      `<button type="button" style="position:absolute;top:${3000 + i * 40}px">Day ${i + 1}</button>`,
  ).join("")}</div>
</main>`;
    const { context, page, started } = await openFixture(html, "picker-viewport.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      expect(snap).not.toBeNull();
      if (snap === null) return;
      const labels = snap.elements.map((element) => element.label);
      expect(labels.some((label) => label.includes("Departure"))).toBe(true);
      expect(labels.some((label) => label.includes("Company"))).toBe(true);
      expect(labels).toContain("Done");
      expect(labels.filter((label) => /^Day \d+$/.test(label))).toEqual([]);
      const company = snap.elements.find((element) => element.label.includes("Company"));
      expect(company?.offscreen).toBe(true);
      expect(company?.role).toBe("textbox");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("keeps an offscreen checkout submit button whatever its language", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Checkout</title>
<main style="min-height:4000px">
  <label>Card number <input id="pan"></label>
  <button type="button" id="pay" style="position:absolute;top:1458px">Payer maintenant</button>
</main>`;
    const { context, page, started } = await openFixture(
      html,
      "whitejade.xyz",
      "standard",
      "/checkouts/cn/hWNH38PujD9hoKo3tgk00iw6/fr",
    );
    try {
      const snap = await captureFrameSnapshot(page, [], 0, true);
      expect(snap).not.toBeNull();
      if (snap === null) return;
      const pay = snap.elements.find((element) => element.label === "Payer maintenant");
      expect(pay?.offscreen).toBe(true);
      expect(pay?.role).toBe("button");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("types into the remounted overlay input a picker click focused", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Origin picker</title>
<label>Where from? <input id="from" role="combobox" aria-haspopup="listbox" value="Philadelphia"></label>
<div id="overlay"></div>
<script>
  document.getElementById("from").addEventListener("click", () => {
    setTimeout(() => {
      const input = document.createElement("input");
      input.id = "else";
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-label", "Where else?");
      input.value = "Philadelphia";
      const list = document.createElement("div");
      list.setAttribute("role", "listbox");
      const option = document.createElement("div");
      option.setAttribute("role", "option");
      option.textContent = "Philadelphia, Pennsylvania";
      list.appendChild(option);
      document.getElementById("overlay").replaceChildren(input, list);
      input.focus();
      input.select();
      input.addEventListener("input", () => {
        const typed = input.value;
        setTimeout(() => {
          option.textContent = typed.includes("Zurich")
            ? "Zurich Airport (ZRH)"
            : "Philadelphia, Pennsylvania";
        }, 80);
      });
    }, 80);
  });
</script>`;
    const { context, page, started } = await openFixture(html, "picker-overlay-type.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      const from = snap?.elements.find((element) => element.label.includes("Where from?"));
      expect(from).toBeDefined();
      if (from === undefined) return;
      const typed = await actThroughShared(
        started.session_id,
        {
          kind: "type",
          target: from.ref,
          text: "Zurich",
        },
        snap,
      );
      expect(typed.kind).toBe("ok");
      expect(await page.locator("#else").inputValue()).toBe("Zurich");
      await expect
        .poll(async () => page.locator('[role="option"]').textContent())
        .toBe("Zurich Airport (ZRH)");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("waits for date-grid cells after a click-open", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Date picker</title>
<label>Departure <input id="dep" aria-haspopup="dialog" readonly></label>
<div id="cal"></div>
<script>
  document.getElementById("dep").addEventListener("click", () => {
    setTimeout(() => {
      const grid = document.createElement("div");
      grid.setAttribute("role", "grid");
      const cell = document.createElement("button");
      cell.setAttribute("role", "gridcell");
      cell.textContent = "Sunday, September 20, 2026";
      grid.appendChild(cell);
      document.getElementById("cal").appendChild(grid);
    }, 80);
  });
</script>`;
    const { context, page, started } = await openFixture(html, "date-settle.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      const departure = snap?.elements.find((element) => element.label.includes("Departure"));
      expect(departure).toBeDefined();
      if (departure === undefined) return;
      const acted = await actThroughShared(
        started.session_id,
        { kind: "click", target: departure.ref },
        snap,
      );
      expect(acted.kind).toBe("ok");
      if (acted.kind !== "ok") return;
      expect(acted.combobox).toBe(true);
      const waited = (
        await waitForPageReady(page, { kind: "drive-action", combobox: acted.combobox })
      ).elapsedMs;
      expect(waited).toBeGreaterThan(0);
      expect(await page.locator('[role="gridcell"]').count()).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("returns a snapshot on a lazily-growing DOM instead of walking forever", async () => {
    // Exercise drive capture without first walking the growing DOM through
    // general observation during fixture setup.
    const { context, page, started } = await openFixture(GROWING_HTML, "growing.test", "drive");
    try {
      await page.waitForTimeout(50);
      const startedAt = Date.now();
      const snapshot = await captureFrameSnapshot(page, [], 0);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(snapshot).not.toBeNull();
      expect(snapshot?.timedOut).not.toBe(true);
      expect(snapshot?.elements.some((element) => element.label === "Keep")).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not finish on a dialog that shows only a masked secret and creates at most once", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Keys</title>
<main>
  <button type="button" id="create">Create API key</button>
  <dialog id="dlg" open>
    <label>API key <input id="key" value="tvly-dev-****abcd"></label>
    <button type="button" id="copy">Copy</button>
    <button type="button" id="close">Close</button>
  </dialog>
</main>
<script>
  window.createClicks = 0;
  document.getElementById("create").onclick = () => { window.createClicks += 1; };
</script>`;
    const { context, page, started } = await openFixture(html, "dialog-key.test", "drive");
    try {
      const dependencies = deps(async (_api, _state, questions) => jevFromQuestions(questions));
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 6 },
        api(),
        undefined,
        dependencies,
      );
      // A masked value is not an unmasked secret: the drive must not report
      // complete, and must not loop creating keys.
      const createClicks = await page.evaluate(
        () => (window as unknown as { createClicks: number }).createClicks,
      );
      expect(createClicks).toBeLessThanOrEqual(1);
      expect(result.status).not.toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("dismisses a fixed consent overlay before checking the box under it", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Signup</title>
<main>
  <form>
    <label><input type="checkbox" id="terms"> I agree to the terms</label>
    <button type="button" id="join">Create account</button>
  </form>
</main>
<div id="overlay" style="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:40;display:flex;align-items:center;justify-content:center">
  <div style="background:#fff;padding:24px">
    <p>We use cookies</p>
    <button type="button" id="accept">Accept all</button>
  </div>
</div>
<script>
  document.getElementById("accept").onclick = () => document.getElementById("overlay").remove();
  document.getElementById("join").onclick = () => {
    if (!document.getElementById("terms").checked) return;
    document.querySelector("main").innerHTML = "<p id=done>Account created</p>";
  };
</script>`;
    const { context, page, started } = await openFixture(html, "overlay-consent.test", "drive");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if (Object.keys(choiceCriteria(questions.CLICK_target)).length === 0) {
          return jevFromQuestions(questions);
        }
        // Checked controls stay offered: choosing the first click repeatedly
        // would only toggle the terms checkbox instead of submitting the form.
        return jevChoose(
          questions,
          "CLICK",
          (await page.locator("#terms").isChecked()) ? /Create account/ : /I agree to the terms/,
        );
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#overlay").count()).toBe(0);
      expect(await page.locator("#done").count()).toBe(1);
      expect(result.status).not.toBe("no_progress");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("preserves credential-shaped page text and choices in the handback", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Tokens</title>
<p id="token">API key ${DRIVE_FIXTURE_KEY}</p>
<label>Token <select id="tok"><option>choose</option><option>${DRIVE_FIXTURE_KEY}</option></select></label>`;
    const { context, started } = await openFixture(html, "secret-option.test", "drive");
    try {
      let shown = false;
      const dependencies = deps(async (_api, state, questions) => {
        if (JSON.stringify({ state, questions }).includes(DRIVE_FIXTURE_KEY)) shown = true;
        return jevFromQuestions(questions, true);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 3 },
        api(),
        undefined,
        dependencies,
      );
      expect(shown).toBe(true);
      expect(JSON.stringify(result)).toContain(`API key ${DRIVE_FIXTURE_KEY}`);
      expect(JSON.stringify(result)).toContain(DRIVE_FIXTURE_KEY);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("clicks Create key after leaving and re-entering the keys page", async () => {
    const dash = `<!doctype html><meta charset="utf-8"><title>Dashboard</title>
<nav><a id="keys" href="/settings/keys">API Keys</a></nav>
<p>Dashboard</p>`;
    const keys = `<!doctype html><meta charset="utf-8"><title>API Keys</title>
<div role="tablist">
  <button type="button" role="tab" id="keys">API Keys</button>
  <button type="button" role="tab" id="general">General</button>
</div>
<section id="panel">
  <button type="button" id="create">Create key</button>
</section>
<script>
  document.getElementById("general").onclick = () => {
    document.getElementById("panel").innerHTML = "<p>Profile</p>";
  };
  document.getElementById("keys").onclick = () => {
    document.getElementById("panel").innerHTML =
      '<button type="button" id="create">Create key</button>';
    document.getElementById("create").onclick = () => {
      document.getElementById("panel").innerHTML = '<p id="secret">${DRIVE_FIXTURE_KEY}</p>';
    };
  };
  document.getElementById("create").onclick = () => {
    document.getElementById("panel").innerHTML = '<p id="secret">${DRIVE_FIXTURE_KEY}</p>';
  };
</script>`;
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/settings/keys") ? keys : dash,
      });
    });
    await page.goto("https://reenter-keys.test/dashboard");
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: "https://reenter-keys.test/dashboard",
      format: "compact",
      initialObservation: "drive",
    });
    try {
      let leftKeys = false;
      const dependencies = deps(async (_api, _state, questions) => {
        const revealed = (await page.locator("#secret").count()) > 0;
        const result = jevFromQuestions(questions, revealed);
        const click = questions.CLICK_target;
        if (click?.type !== "choice" || revealed) return result;
        const wanted = page.url().includes("/settings/keys")
          ? (await page.locator("#create").count()) === 0
            ? "API Keys"
            : leftKeys
              ? "Create key"
              : "General"
          : "API Keys";
        const target = Object.keys(click.criteria).find((key) => click.criteria[key] === wanted);
        if (target !== undefined) {
          if (wanted === "General") leftKeys = true;
          result.result.answers.operation = {
            choice: "CLICK",
            confidence: 0.93,
            probabilities: peaked(Object.keys(choiceCriteria(questions.operation)), "CLICK"),
          };
          result.result.answers.CLICK_target = {
            choice: target,
            confidence: 0.93,
            probabilities: peaked(Object.keys(click.criteria), target),
          };
        }
        return result;
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 10 },
        api(),
        undefined,
        dependencies,
      );
      expect(result.status).not.toBe("no_progress");
      expect(result.reason ?? "").not.toMatch(/^API Keys$/);
      expect(await page.locator("#secret").count()).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("stops after one retry when OAuth returns to the same login page", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Login</title>
<main>
  <h1>Sign in</h1>
  <button type="button" id="google">Continue with Google</button>
</main>
<script>
  document.getElementById("google").onclick = () => {
    history.replaceState({}, "", "/login?state=" + Math.random().toString(36).slice(2));
  };
</script>`;
    const { context, page, started } = await openFixture(
      html,
      "oauth-bounce.test",
      "drive",
      "/login",
    );
    try {
      const dependencies = deps(async (_api, _state, questions) =>
        page.url().includes("state=")
          ? jevChoose(questions, "BLOCKED")
          : jevFromQuestions(questions),
      );
      dependencies.driveAct = async (sessionId, action, deadline) => {
        if (action.kind === "oauth_login") {
          await page.evaluate(() => {
            history.replaceState({}, "", `/login?state=${Math.random().toString(36).slice(2)}`);
          });
          return { kind: "ok", combobox: false } as const;
        }
        return await dispatchDriveAct(sessionId, action, deadline);
      };
      const result = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "sign up with Google using the account already signed in to this browser",
          max_steps: 8,
        },
        api(),
        undefined,
        dependencies,
      );
      const oauthSteps = result.trajectory.filter((step) => step.action === "oauth_login");
      expect(oauthSteps.length).toBeLessThanOrEqual(2);
      expect(result.status).toBe("stuck");
      expect(
        sessionForCall(started.session_id)?.drive?.outcomeTrail?.map((entry) => entry.outcome),
      ).toContain("bounced_back");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);
});

describe("coverage-matrix constant", () => {
  it("stays in the measured gap between wrong and correct answers", () => {
    expect(DRIVE_CONFIDENCE_THRESHOLD).toBeGreaterThan(0.41);
    expect(DRIVE_CONFIDENCE_THRESHOLD).toBeLessThanOrEqual(0.65);
  });
});

describe("drive review regressions", () => {
  it("masks dropdown choices and traces while selecting their original labels", async () => {
    const { context, page, started } = await openFixture(
      `<p>API key ${DRIVE_FIXTURE_KEY}</p><label>Saved method<select id="method"><option>Choose</option><option value="visa">Visa 41111111****1111</option></select></label>`,
      "masked-options.test",
    );
    const dir = mkdtempSync(join(process.cwd(), ".drive-trace-test-"));
    const tracePath = join(dir, "trace.jsonl");
    const previousTrace = process.env.DRIVE_TRACE_PATH;
    process.env.DRIVE_TRACE_PATH = tracePath;
    try {
      sessionForCall(started.session_id)!.browser.registerCardValueOutputMask({
        pan: "4111111111111111",
        cvv: "739",
      });
      let calls = 0;
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "choose saved method", max_steps: 1 },
        api(),
        undefined,
        deps(async (_api, state, questions) => {
          calls++;
          expect(JSON.stringify({ state, questions })).not.toContain("41111111");
          const question = questions.SELECT_target;
          if (question?.type !== "choice") throw new Error("missing SELECT choices");
          const pick = Object.keys(question.criteria).find((key) =>
            question.criteria[key]!.includes("[card number]"),
          )!;
          expect(pick).toBeDefined();
          const outcome = jevFromQuestions(questions);
          outcome.result.answers.SELECT_target = {
            choice: pick,
            confidence: 0.93,
            probabilities: peaked(Object.keys(question.criteria), pick),
          };
          return outcome;
        }),
      );
      expect(calls).toBe(1);
      expect(result.status).toBe("budget");
      expect(JSON.stringify(result)).toContain(DRIVE_FIXTURE_KEY);
      expect(await page.locator("#method").inputValue()).toBe("visa");
      const trace = readFileSync(tracePath, "utf8");
      expect(trace).not.toContain("41111111");
      expect(trace).not.toContain(DRIVE_FIXTURE_KEY);
      expect(trace).toContain("[card number]");
    } finally {
      if (previousTrace === undefined) delete process.env.DRIVE_TRACE_PATH;
      else process.env.DRIVE_TRACE_PATH = previousTrace;
      rmSync(dir, { recursive: true, force: true });
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each(["type", "select"])(
    "does not retain a completed %s ref after navigation",
    async (action) => {
      const html =
        action === "type"
          ? '<form action="/next"><label>Search <input id="field" type="search" name="q" oninput="location.href=\'/next\'"></label></form>'
          : '<label>Country <select id="field" onchange="location.href=\'/next\'"><option value="">Choose</option><option>Canada</option></select></label>';
      const { context, page, started } = await openFixture(html, "fill-navigation.test");
      try {
        await page.route("**/next*", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<label>Email <input id="email" type="email" required></label>',
          }),
        );
        const dependencies = deps(async (_api, _state, questions) => {
          // The Email field on /next has no fact, so it is never offered as a
          // fill and the model reports the page blocked.
          const result = page.url().includes("/next")
            ? jevChoose(questions, "BLOCKED")
            : jevFromQuestions(questions);
          if (page.url().includes("/next")) {
            for (const [name, question] of Object.entries(questions)) {
              if (
                !(
                  name.startsWith("form_value_") ||
                  name === "TYPE_TEXT_value" ||
                  name === "email_code_field"
                ) ||
                question.type !== "choice"
              )
                continue;
              result.result.answers[name] = {
                choice: "none",
                confidence: 0.93,
                probabilities: peaked(Object.keys(question.criteria), "none"),
              };
            }
          }
          return result;
        });
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "open form",
            facts: action === "type" ? { query: "hello" } : { country: "Canada" },
          },
          api(),
          undefined,
          dependencies,
        );
        expect(result.status).toBe("stuck");
        expect(page.url()).toContain("/next");
        expect(await page.locator("#email").inputValue()).toBe("");
        expect(sessionForCall(started.session_id)!.drive!.filledRefs).toEqual([]);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it.each(["same-origin", "cross-origin", "same-url", "srcdoc"])(
    "keeps reused hosted-field selectors frame-scoped (%s)",
    async (frameKind) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      let sessionId: string | undefined;
      try {
        const panUrl = "https://provider.test/pan";
        const cvvUrl =
          frameKind === "cross-origin"
            ? "https://cvv-provider.test/cvv"
            : "https://provider.test/cvv";
        await page.route(panUrl, (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<label>Card number <input id="field" autocomplete="cc-number"></label>',
          }),
        );
        await page.route(cvvUrl, (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<label>CVV <input id="field" autocomplete="cc-csc"></label>',
          }),
        );
        let frameMarkup = `<iframe id="pan" src="${panUrl}"></iframe><iframe id="cvv" src="${cvvUrl}"></iframe>`;
        if (frameKind === "same-url") {
          const shared = "https://provider.test/shared";
          await page.route(shared, (route) =>
            route.fulfill({
              contentType: "text/html",
              body: `<label><span id="label"></span><input id="field"></label><script>document.querySelector('#label').textContent = window.name === 'pan' ? 'Card number' : 'CVV';</script>`,
            }),
          );
          frameMarkup = `<iframe id="pan" name="pan" src="${shared}"></iframe><iframe id="cvv" name="cvv" src="${shared}"></iframe>`;
        } else if (frameKind === "srcdoc") {
          frameMarkup = `<iframe id="pan" srcdoc="<label>Card number <input id='field'></label>"></iframe><iframe id="cvv" srcdoc="<label>CVV <input id='field'></label>"></iframe>`;
        }
        const url = "https://hosted-checkout.test/checkout";
        await page.route(url, (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<input id="field" aria-label="Unrelated" value="unchanged">${frameMarkup}`,
          }),
        );
        await page.goto(url);
        const started = await startHarnessProvisionSession({
          browser: BrowserController.fromHarnessPage(page),
          serviceUrl: url,
          format: "compact",
        });
        sessionId = started.session_id;
        const card = {
          pan: "4111111111111111",
          cvv: "739",
          exp_month: "12",
          exp_year: "2030",
          name: "Ada",
          billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
        };
        const dependencies = deps(async () => {
          throw new Error("card fill should not call Jev");
        });
        const extraction = vi.spyOn(
          sessionForCall(started.session_id)!.browser,
          "extractInteractiveElements",
        );
        let injections = 0;
        dependencies.injectCard = async (_session, args) => {
          injections += 1;
          expect(args.fields.pan?.ref).not.toBe(args.fields.cvv?.ref);
          expect(args.fields.pan?.ref).toMatch(/^@e:[A-Za-z0-9_-]{22}$/);
          expect(args.fields.cvv?.ref).toMatch(/^@e:[A-Za-z0-9_-]{22}$/);
          const fields = await injectCardIntoSessionTargets(started.session_id, card, args.fields);
          expect(fields).toEqual({ pan: { status: "filled" }, cvv: { status: "filled" } });
          return { status: "card_injected", complete: true, fields };
        };
        const result = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "fill card",
            facts: { card_ref: "card" },
            max_steps: 1,
          },
          api(),
          undefined,
          dependencies,
        );
        expect(result.status).toBe("budget");
        expect(injections).toBe(1);
        expect(extraction).not.toHaveBeenCalled();
        expect(await page.frameLocator("#pan").locator("#field").inputValue()).toBe(card.pan);
        expect(await page.frameLocator("#cvv").locator("#field").inputValue()).toBe(card.cvv);
        expect(await page.locator("#field").inputValue()).toBe("unchanged");
      } finally {
        if (sessionId !== undefined) await finishProvisionSession(sessionId);
        await context.close();
      }
    },
    30_000,
  );

  it("acts on a page whose drive snapshot fell back to the tools observation", async () => {
    // The in-page snapshot refuses a document whose body it cannot read, so the
    // loop runs on rows the drive's own identity map never recorded. Those refs
    // belong to the tools' observation and must still reach the page: reporting
    // a live control stale here loses the provision with an empty trajectory.
    const html = `<!doctype html><meta charset="utf-8"><title>Fallback</title>
<main><button id="go" onclick="document.querySelector('#status').textContent='clicked'">Accept and continue</button>
<p id="status">idle</p></main>
<script>Object.defineProperty(document, "body", { get: () => null, configurable: true });</script>`;
    const { context, page, started } = await openFixture(html, "snapshot-fallback.test");
    try {
      expect(await captureFrameSnapshot(page, [], 0)).toBeNull();
      let decisions = 0;
      const dependencies = deps(async (_api, _state, questions) => {
        decisions += 1;
        return jevFromQuestions(questions, decisions > 1);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "accept and continue" },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#status").textContent()).toBe("clicked");
      expect(result.status).toBe("complete");
      expect(result.trajectory).toHaveLength(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("keeps re-deciding when the page changes under the decision instead of ending the drive", async () => {
    // A page that changes between the snapshot and the act must never end the
    // drive: the act was never dispatched, so no-progress is a false reason to
    // stop. The old three-strike bound ended this run on the third change; the
    // re-decide path is now excluded from no-progress accounting entirely, so
    // the run keeps deciding until the page settles and still reaches the goal.
    const html = `<!doctype html><meta charset="utf-8"><title>Live control</title>
<main>
  <a id="go" href="/details">Show details</a>
  <input id="agree" type="checkbox" disabled aria-label="Live agreement">
</main>`;
    const { context, page, started } = await openFixture(html, "redecide.test");
    try {
      // The link's destination is the real outcome the drive must still reach
      // after re-deciding through more changes than the old bound allowed.
      await page.route("**/details", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><meta charset="utf-8"><title>Details</title><main><h1>Details</h1><p id="done">Here are the details</p></main>',
        }),
      );
      // The change is made by the decider's own turn, after the snapshot the
      // decision came from: exactly the window the pre-act check watches. It is
      // a control-state change (checked), not a value or a page-text tick, so
      // only a real page change re-decides.
      let decisions = 0;
      // More page changes than the old three-strike bound allowed (which ended
      // the drive on the third).
      const changes = 3;
      const dependencies = deps(async (_api, _state, questions) => {
        decisions += 1;
        if (decisions <= changes) {
          await page.evaluate(() => {
            const box = document.querySelector("#agree");
            if (box instanceof HTMLInputElement) box.checked = !box.checked;
          });
        }
        return jevFromQuestions(questions, decisions > changes + 1);
      });
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "show details" },
        api(),
        undefined,
        dependencies,
      );
      // More changes than the old bound allowed is only meaningful evidence if
      // the loop actually re-decided on them: a run that skipped the guard
      // would decide twice (click, then DONE), not once per change plus the act.
      expect(decisions).toBeGreaterThanOrEqual(changes + 1);
      expect(page.url()).toContain("/details");
      expect(result.status).toBe("complete");
      const clicks = result.trajectory.filter((step) => step.action === "click");
      expect(clicks).toHaveLength(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("registers compact injection refs and retries after four incomplete fills", async () => {
    const { context, page, started } = await openFixture(
      '<label>Card number <input id="pan" autocomplete="cc-number"></label><label>CVV <input id="cvv" autocomplete="cc-csc"></label>',
      "checkout.test",
    );
    try {
      await page.goto("https://checkout.test/checkout");
      const session = sessionForCall(started.session_id)!;
      expect(session.compactV2Active).toBe(true);
      const card = {
        pan: "4111111111111111",
        cvv: "739",
        exp_month: "12",
        exp_year: "2030",
        name: "Ada",
        billing: { line1: "1 Main St", city: "Boston", postal_code: "02110", country: "US" },
      };
      let attempts = 0;
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.injectCard = async (_session, args) => {
        attempts += 1;
        const fields = await injectCardIntoSessionTargets(started.session_id, card, args.fields);
        expect(fields).toEqual({ pan: { status: "filled" }, cvv: { status: "filled" } });
        session.releasedPaymentCard = {
          approvalId: "approved",
          approvalUrl: "https://approval.test",
          checkout: {
            merchant: "test",
            checkout_origin: "https://checkout.test",
            amount_cents: 100,
            currency: "USD",
          },
          cardRef: "card",
          last4: "1111",
          deadline: Date.now() + 60_000,
          card,
        };
        return { status: "card_injected", complete: attempts > 4, fields };
      };
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const result = await runOperateDrive(
          { session_id: started.session_id, goal: "fill card", facts: { card_ref: "card" } },
          api(),
          undefined,
          dependencies,
        );
        expect(result.status).toBe(attempt <= 4 ? "card_incomplete" : "complete");
      }
      expect(attempts).toBe(5);
      expect(await page.locator("#pan").inputValue()).toBe(card.pan);
      expect(await page.locator("#cvv").inputValue()).toBe(card.cvv);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it.each([
    "4111111111111111",
    "4111+1111+1111+1111",
    "4111%201111%201111%201111",
    "4111%C2%B71111%C2%B71111%C2%B71111",
  ])(
    "masks GET query card values before Jev and handoff serialization: %s",
    async (encodedPan) => {
      const { context, page, started } = await openFixture(NOOP_HTML, "card-query.test");
      try {
        const pan = "4111111111111111";
        sessionForCall(started.session_id)!.browser.registerCardValueOutputMask({
          pan,
          cvv: "739",
        });
        await page.goto(`https://card-query.test/?pan=${encodedPan}`);
        const urls: string[] = [];
        const dependencies = deps(async (_api, state, questions) => {
          const serialized = JSON.stringify(state);
          expect(serialized).not.toContain(pan);
          expect(
            new URL((state as { page: { url: string } }).page.url).searchParams.get("pan"),
          ).toBe("[card number]");
          urls.push((state as { page: { url: string } }).page.url);
          return jevFromQuestions(questions, true);
        });
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = await runOperateDrive(
            { session_id: started.session_id, goal: "read page" },
            api(),
            undefined,
            dependencies,
          );
          expect(result.status).toBe("complete");
          expect(JSON.stringify(result)).not.toContain(pan);
          expect(new URL(result.observation!.url).searchParams.get("pan")).toBe("[card number]");
        }
        expect(urls).toHaveLength(2);
        expect(urls[0]).toBe(urls[1]);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("does not type when the target is gone at act time", async () => {
    const { context, page, started } = await openFixture(
      '<label>Email <input id="email" value="original"></label><input id="other">',
      "reselect.test",
    );
    try {
      const snapshot = await captureFrameSnapshot(page, [], 0);
      const target = snapshot!.elements.find((element) => element.label.includes("Email"))!;
      await page.evaluate(() => document.querySelector("#email")?.remove());
      const result = await actThroughShared(
        started.session_id,
        { kind: "type", target: target.ref, text: "new value" },
        snapshot,
      );
      expect(result.kind).toBe("stale");
      expect(await page.locator("#other").inputValue()).toBe("");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not type when the in-page identity read times out", async () => {
    const { context, page, started } = await openFixture(
      '<label>Email <input id="email" value="original"></label><input id="other">',
      "reselect-timeout.test",
    );
    try {
      const snapshot = await captureFrameSnapshot(page, [], 0);
      const target = snapshot!.elements.find((element) => element.label.includes("Email"))!;
      const frame = page.mainFrame();
      const spy = vi
        .spyOn(frame, "evaluate")
        .mockRejectedValueOnce(new DriveEvaluateTimeout(1) as never);
      try {
        const result = await actThroughShared(
          started.session_id,
          { kind: "type", target: target.ref, text: "new value" },
          snapshot,
        );
        expect(result.kind).toBe("stale");
      } finally {
        spy.mockRestore();
      }
      expect(await page.locator("#other").inputValue()).toBe("");
      expect(await page.locator("#email").inputValue()).toBe("original");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);
});

describe("operate_drive feedback loop", () => {
  it.each(["snapshot capture", "the pre-act check"])(
    "opens a control remounted after %s",
    async (phase) => {
      const { context, page, started } = await openFixture(
        `<main><h1>Search results</h1>
        <div id="overlay"><button id="dismiss" onclick="document.body.dataset.wrong = 'yes'">Dismiss</button></div>
      </main>`,
        "remounted-overlay.test",
        "drive",
      );
      try {
        const outcomes: string[] = [];
        let remounted = false;
        const remount = async () => {
          remounted = true;
          await page.locator("#overlay").evaluate((overlay) => {
            overlay.innerHTML = '<button id="dismiss">Dismiss</button>';
            overlay.firstElementChild!.addEventListener("click", () => {
              overlay.outerHTML = '<p id="source">Official gameplay guide</p>';
            });
          });
        };
        if (phase === "snapshot capture") {
          const evaluate = page.evaluate.bind(page);
          vi.spyOn(page, "evaluate").mockImplementation(async (fn, arg) => {
            const value = await evaluate(fn, arg);
            if (!remounted && typeof fn === "function" && fn.name === "inPageSnapshot") {
              await remount();
            }
            return value;
          });
        }
        const dependencies = deps(async (_api, _state, questions) => {
          const criteria = choiceCriteria(questions.CLICK_target);
          if (await page.locator("#source").count()) return jevChoose(questions, "DONE");
          return Object.values(criteria).includes("Dismiss")
            ? jevChoose(questions, "CLICK", /^Dismiss$/)
            : jevChoose(questions, "BLOCKED");
        });
        dependencies.driveAct = async (sessionId, action) => {
          if (phase === "the pre-act check" && !remounted) {
            // Replace the overlay after Drive's pre-act check, before the real
            // dispatcher resolves the selected ref. The URL and label stay put.
            await remount();
          }
          const outcome = await dispatchDriveAct(sessionId, action);
          outcomes.push(outcome.kind);
          return outcome;
        };
        const handoff = await runOperateDrive(
          {
            session_id: started.session_id,
            goal: "dismiss the overlay and read the gameplay guide",
          },
          api(),
          undefined,
          dependencies,
        );
        expect(handoff.status).toBe("complete");
        expect(outcomes).toEqual(phase === "snapshot capture" ? ["ok"] : ["stale", "ok"]);
        expect(await page.locator("#source").textContent()).toBe("Official gameplay guide");
        expect(await page.locator("body").getAttribute("data-wrong")).toBeNull();
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("gives a public read distinct destinations for unlabeled links", async () => {
    const { context, page, started } = await openFixture(
      `<main><h1>Siege Up</h1>
        <div style="height: 900px"></div>
        <a href="/news"><img alt="" width="100" height="35"></a>
        <a href="/gameplay"><img alt="" width="100" height="35"></a>
        <a href="/community"><img alt="" width="100" height="35"></a>
      </main>`,
      "public-gameplay.test",
      "drive",
    );
    try {
      await page.route("**/gameplay", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<main><h1>Gameplay</h1><p>Build a base, gather resources, and fight skirmishes.</p></main>",
        }),
      );
      let decisions = 0;
      const dependencies = deps(async (_api, state, questions) => {
        decisions += 1;
        if (decisions === 1) return jevChoose(questions, "SCROLL", /^scroll down$/);
        if (JSON.stringify(state).includes("fight skirmishes")) return jevChoose(questions, "DONE");
        const labels = Object.values(choiceCriteria(questions.CLICK_target));
        if (labels.some((label) => label.includes("public-gameplay.test/gameplay"))) {
          return jevChoose(questions, "CLICK", /public-gameplay\.test\/gameplay/);
        }
        const result = jevChoose(questions, "BLOCKED");
        ambiguousOperation(result);
        return result;
      });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "read the official description of core gameplay" },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("complete");
      expect(handoff.trajectory.map((step) => step.action)).toEqual(["scroll", "click"]);
      expect(page.url()).toBe("https://public-gameplay.test/gameplay");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  function setChoice(
    questions: Record<string, JevQuestion>,
    name: string,
    pick: string,
    result: JevCallOutcome,
  ): void {
    const question = questions[name];
    if (question?.type !== "choice") return;
    if (!(pick in question.criteria)) return;
    result.result.answers[name] = {
      choice: pick,
      confidence: 0.93,
      probabilities: peaked(Object.keys(question.criteria), pick),
    };
  }

  function pickByLabel(
    questions: Record<string, JevQuestion>,
    name: string,
    label: string,
    result: JevCallOutcome,
  ): boolean {
    const question = questions[name];
    if (question?.type !== "choice") return false;
    const pick = Object.keys(question.criteria).find((key) => question.criteria[key] === label);
    if (pick === undefined) return false;
    result.result.answers[name] = {
      choice: pick,
      confidence: 0.93,
      probabilities: peaked(Object.keys(question.criteria), pick),
    };
    return true;
  }

  async function driveRef(page: Page, label: string): Promise<string> {
    const snapshot = await captureFrameSnapshot(page, [], 0);
    if (snapshot === null) throw new Error("no drive snapshot");
    const rows = driveRowsFromSnapshot(snapshot);
    const row = rows.find((entry) => {
      const facts = String(entry[2] ?? "");
      return facts.split("|")[0] === label || facts.includes(label);
    });
    if (row === undefined) throw new Error(`missing ${label}`);
    return row[0];
  }

  it("records a never-executed click as not_executed and keeps it offered", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Workspace</title>
<main>
  <h1>Workspace</h1>
  <button id="broken">Broken</button>
  <button id="works" onclick="document.querySelector('main').innerHTML='<p id=done>Opened</p>'">Works</button>
</main>`;
    const { context, page, started } = await openFixture(html, "trail-not-executed.test");
    const seen: Array<{ state: Record<string, unknown>; questions: Record<string, JevQuestion> }> =
      [];
    try {
      const brokenRef = await driveRef(page, "Broken");
      const dependencies = deps(async (_api, state, questions) => {
        seen.push({
          state: state as Record<string, unknown>,
          questions: questions as Record<string, JevQuestion>,
        });
        const result = jevFromQuestions(questions, true);
        const wanted = seen.length === 1 ? "Broken" : "Works";
        if (pickByLabel(questions, "CLICK_target", wanted, result)) {
          setChoice(questions, "operation", "CLICK", result);
        }
        return result;
      });
      dependencies.driveAct = async (_sessionId, action) => {
        if (action.kind === "click" && action.target === brokenRef) {
          return { kind: "stale", reason: "occluded" };
        }
        return await actThroughShared(started.session_id, action);
      };
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "open the workspace", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(seen.length).toBeGreaterThanOrEqual(2);
      const trail = seen[1]!.state.trail as Array<{ outcome: string }>;
      expect(trail.at(-1)?.outcome).toMatch(/^not_executed:/);
      const elements = seen[1]!.state.elements as Array<{ description: string; tried?: boolean }>;
      // A press refused for occlusion is not evidence about the control, so
      // it is never marked tried.
      expect(
        elements.some((element) => element.description === "Broken" && element.tried === true),
      ).toBe(false);
      // Still offered, so Jev may choose it again after the layer is gone.
      const click = seen[1]!.questions.CLICK_target;
      const labels = click?.type === "choice" ? Object.values(click.criteria) : [];
      expect(labels).toContain("Broken");
      expect(handoff.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("never counts the drive's own refusal toward a dead end", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Workspace</title>
<main><h1>Workspace</h1><button id="advance">Continue</button></main>`;
    const { context, started } = await openFixture(html, "refused-act.test", "drive");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions);
        // Once the control is withdrawn after the refusal, answer NONE_OF_THESE
        // so the drive reports why it stopped instead of inventing a DONE.
        const clickKeys = Object.keys(choiceCriteria(questions.CLICK_target));
        const operation = questions.operation;
        if (
          clickKeys.length === 0 &&
          operation?.type === "choice" &&
          operation.criteria.NONE_OF_THESE !== undefined
        ) {
          result.result.answers.operation = {
            choice: "NONE_OF_THESE",
            confidence: 0.93,
            probabilities: peaked(Object.keys(operation.criteria), "NONE_OF_THESE"),
          };
        }
        return result;
      });
      // The drive's OWN executor refuses every act before it reaches the page.
      dependencies.driveAct = async () => ({ kind: "stale", reason: "occluded" });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "open the workspace", max_steps: 6 },
        api(),
        undefined,
        dependencies,
      );
      // The refusal is recorded as a not-executed step, never as progress.
      const trail = sessionForCall(started.session_id)?.drive?.outcomeTrail ?? [];
      expect(trail.some((entry) => entry.outcome === "not_executed:covered")).toBe(true);
      // Repeated occlusion refusals re-plan instead of ending the drive, and
      // never read as an unchanged page or an exhausted-action tally.
      expect(handoff.status).not.toBe("stuck");
      expect(handoff.reason ?? "").not.toMatch(
        /nothing on the page can advance the goal|no change after/,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("records an OAuth hand-off that returns to the same path as bounced_back", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Sign in</title>
<main><h1>Sign in</h1><a id="google" href="/oauth/google">Continue with Google</a></main>`;
    const { context, page, started } = await openFixture(
      html,
      "oauth-bounce-trail.test",
      "standard",
      "/login",
    );
    let bounce = 0;
    try {
      const dependencies = deps(async (_api, _state, questions) =>
        bounce > 0 ? jevChoose(questions, "BLOCKED") : jevFromQuestions(questions),
      );
      dependencies.driveAct = async (sessionId, action, deadline) => {
        if (action.kind === "oauth_login") {
          bounce += 1;
          await page.goto(`https://oauth-bounce-trail.test/login?state=s${bounce}`);
          return { kind: "ok", combobox: false } as const;
        }
        return await dispatchDriveAct(sessionId, action, deadline);
      };
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "sign in", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("stuck");
      expect(bounce).toBe(1);
      const trail = sessionForCall(started.session_id)?.drive?.outcomeTrail ?? [];
      expect(trail.map((entry) => entry.outcome)).toContain("bounced_back");
      expect(trail.every((entry) => !entry.page.includes("state="))).toBe(true);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("lets the model stop when a dashboard has only a masked placeholder", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Overview</title>
<main>
  <h1>Overview</h1>
  <label>API key <input id="key" readonly placeholder="re_xxxxxxxxxxxxxxxxxxxxxxxx"></label>
  <button id="copy" onclick="window.copyClicks=(window.copyClicks||0)+1">Copy</button>
</main>`;
    const { context, page, started } = await openFixture(html, "placeholder-dashboard.test");
    const seen: Array<Record<string, unknown>> = [];
    let attemptedDone = false;
    try {
      const dependencies = deps(async (_api, state, questions) => {
        seen.push(state as Record<string, unknown>);
        const result = jevFromQuestions(questions);
        const emailCode = questions.email_code_field;
        if (emailCode?.type === "choice") {
          result.result.answers.email_code_field = {
            choice: "none",
            confidence: 0.93,
            probabilities: peaked(Object.keys(emailCode.criteria), "none"),
          };
        }
        if (attemptedDone) {
          const criteria = choiceCriteria(questions.operation);
          const stop = "BLOCKED" in criteria ? "BLOCKED" : "NONE_OF_THESE";
          result.result.answers.operation = {
            choice: stop,
            confidence: 0.93,
            probabilities: peaked(Object.keys(criteria), stop),
          };
        }
        attemptedDone = true;
        return result;
      });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      // The model sees the empty field, tries Copy, then reports that no full
      // credential appeared. The drive honors that judgment.
      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(handoff.status).not.toBe("complete");
      expect(handoff.status).toBe("stuck");
      expect(await page.locator("#key").inputValue()).toBe("");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("re-plans on NONE_OF_THESE instead of forcing a click", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Welcome</title>
<main><h1>Welcome</h1><a id="learn" href="/docs">Learn more</a></main>`;
    const { context, started } = await openFixture(html, "none-of-these.test");
    const clicks: ProvisionAction[] = [];
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions, true);
        setChoice(questions, "operation", "NONE_OF_THESE", result);
        return result;
      });
      dependencies.driveAct = async (_sessionId, action) => {
        clicks.push(action);
        return { kind: "stale", reason: "detached" };
      };
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      // NONE_OF_THESE re-plans once, then ends as resumable no_progress.
      expect(handoff.status).toBe("no_progress");
      expect(handoff.reason).toMatch(/nothing on the page can advance the goal/i);
      expect(clicks).toEqual([]);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("hands a low-confidence choice back with the page and reason", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Welcome</title>
<main><h1>Welcome</h1><a href="/docs">Learn more</a></main>`;
    const { context, started } = await openFixture(html, "low-confidence.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions);
        setChoice(questions, "operation", "CLICK", result);
        ambiguousOperation(result);
        return result;
      });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 8 },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("low_confidence");
      expect(handoff.reason).toContain("https://low-confidence.test/");
      expect(handoff.reason).toMatch(/model confidence is below/i);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it.each(["BLOCKED", "NONE_OF_THESE"])(
    "ends a low-confidence resume when the operator answers %s",
    async (answer) => {
      const html = `<!doctype html><meta charset="utf-8"><title>Challenge</title>
<main><h1>Complete verification</h1><button>Go back</button></main>`;
      const { context, started } = await openFixture(html, "blocked-resume.test");
      try {
        const dependencies = deps(async (_api, _state, questions) => {
          const result = jevFromQuestions(questions);
          setChoice(questions, "operation", "CLICK", result);
          ambiguousOperation(result);
          return result;
        });
        const snapshots = vi.fn();
        dependencies.onSnapshot = snapshots;
        const input = {
          session_id: started.session_id,
          goal: "Complete verification",
          max_steps: 4,
        };
        const low = await runOperateDrive(input, api(), undefined, dependencies);
        expect(low.status).toBe("low_confidence");
        expect(low.options).toHaveProperty(answer);
        const beforeResume = snapshots.mock.calls.length;
        const handback = await runOperateDrive(
          { ...input, answer },
          api(),
          undefined,
          dependencies,
        );
        expect(handback.status).toBe("stuck");
        expect(handback.question).toBeUndefined();
        expect(handback.options).toBeUndefined();
        expect(handback.reason).toMatch(/operator|blocked|taking over/i);
        expect(handback.observation?.url).toBe("https://blocked-resume.test/");
        expect(handback.steps).toBe(0);
        expect(snapshots).toHaveBeenCalledTimes(beforeResume);
        const repeated = await runOperateDrive(
          { ...input, answer },
          api(),
          undefined,
          dependencies,
        );
        expect(repeated.status).toBe("stuck");
        expect(repeated.question).toBeUndefined();
        expect(repeated.options).toBeUndefined();
        expect(snapshots).toHaveBeenCalledTimes(beforeResume);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it.each(["BLOCKED", "NONE_OF_THESE"])(
    "ends a stuck-schema resume when the operator answers %s",
    async (answer) => {
      const html = `<!doctype html><meta charset="utf-8"><title>Challenge</title>
<main><h1>Complete verification</h1><button>Go back</button></main>`;
      const { context, started } = await openFixture(html, "stuck-resume.test");
      try {
        const dependencies = deps(async (_api, _state, questions) =>
          jevChoose(questions, "BLOCKED"),
        );
        const input = {
          session_id: started.session_id,
          goal: "Complete verification",
          max_steps: 4,
        };
        const stuck = await runOperateDrive(input, api(), undefined, dependencies);
        expect(stuck.status).toBe("stuck");
        expect(stuck.question).toBeDefined();
        expect(stuck.options).toHaveProperty(answer);
        const handback = await runOperateDrive(
          { ...input, answer },
          api(),
          undefined,
          dependencies,
        );
        expect(handback.status).toBe("stuck");
        expect(handback.question).toBeUndefined();
        expect(handback.options).toBeUndefined();
        expect(handback.steps).toBe(0);
      } finally {
        await finishProvisionSession(started.session_id);
        await context.close();
      }
    },
    30_000,
  );

  it("reissues an unchanged low-confidence prompt with its options", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Challenge</title>
<main><h1>Complete verification</h1><button>Go back</button></main>`;
    const { context, page, started } = await openFixture(html, "repeat-prompt.test");
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions);
        setChoice(questions, "operation", "CLICK", result);
        ambiguousOperation(result);
        return result;
      });
      const input = { session_id: started.session_id, goal: "Complete verification", max_steps: 4 };
      const first = await runOperateDrive(input, api(), undefined, dependencies);
      expect(first.status).toBe("low_confidence");
      // The host keeps the option list it needs in order to act.
      const repeated = await runOperateDrive(input, api(), undefined, dependencies);
      expect(repeated.status).toBe("low_confidence");
      expect(repeated.question).toBe(first.question);
      expect(repeated.options).toEqual(first.options);
      await page.getByRole("button").evaluate((button) => {
        button.textContent = "Continue";
      });
      const changed = await runOperateDrive(input, api(), undefined, dependencies);
      expect(changed.status).toBe("low_confidence");
      expect(changed.options).not.toEqual(first.options);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("includes a Google GSI button frame without payment or an overlay", async () => {
    const { context, page, started } = await openFixture(
      '<main><label>Email<input></label><button>Log in</button><iframe id="google" width="300" height="80"></iframe></main>',
      "google-button-parent.test",
    );
    try {
      const url = "https://accounts.google.com/gsi/button?client_id=fixture";
      await page.route(url, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<button onclick=\"document.body.dataset.clicked='yes'\">Continue with Google</button>",
        }),
      );
      await page.locator("#google").evaluate((frame, url) => {
        (frame as HTMLIFrameElement).src = url;
      }, url);
      await page.frameLocator("#google").getByRole("button").waitFor();
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions);
        setChoice(questions, "operation", "CLICK", result);
        ambiguousOperation(result);
        return result;
      });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "Continue with Google", max_steps: 1 },
        api(),
        undefined,
        dependencies,
      );
      const target = refFor(handoff.observation ?? {}, "continue-with-google");
      expect(JSON.stringify(handoff.observation?.safe_table)).toMatch(/continue-with-google.*x=x/);
      await act(started.session_id, { kind: "click", target });
      expect(await page.frameLocator("#google").locator("body").getAttribute("data-clicked")).toBe(
        "yes",
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("includes a cross-origin hCaptcha iframe in drive's handback observation", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Challenge</title>
<main><h1>Complete verification</h1><button>Go back</button>
<iframe id="captcha" title="hCaptcha" src="about:blank" width="300" height="80"></iframe></main>`;
    const { context, page, started } = await openFixture(html, "captcha-parent.test");
    try {
      const childUrl = "https://newassets.hcaptcha.com/captcha/v1/fixture";
      await page.route(childUrl, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><label><input type="checkbox" aria-label="I am human">I am human</label>',
        }),
      );
      await page.locator("#captcha").evaluate((frame, url) => {
        (frame as HTMLIFrameElement).src = url;
      }, childUrl);
      await page.frameLocator("#captcha").getByRole("checkbox").waitFor();
      const ordinary = await observe(started.session_id, "compact");
      expect(JSON.stringify(ordinary.safe_table)).toContain("i-am-human");
      const dependencies = deps(async (_api, _state, questions) => {
        const result = jevFromQuestions(questions);
        setChoice(questions, "operation", "CLICK", result);
        ambiguousOperation(result);
        return result;
      });
      dependencies.pressCheckboxChallenge = async () => ({ found: false });
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "Complete verification", max_steps: 4 },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.status).toBe("low_confidence");
      expect(JSON.stringify(handoff.observation?.safe_table)).toMatch(/i-am-human.*x=x/);
      await page
        .frameLocator("#captcha")
        .getByRole("checkbox")
        .evaluate((checkbox) => {
          checkbox.setAttribute("aria-label", "Verify challenge");
          checkbox.parentElement!.lastChild!.textContent = "Verify challenge";
        });
      const updated = await runOperateDrive(
        { session_id: started.session_id, goal: "Complete verification", max_steps: 4 },
        api(),
        undefined,
        dependencies,
      );
      expect(updated.observation?.dom).toContain("Verify challenge");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);
});

describe("capture flow key evidence", () => {
  it("does not click a reminted ordinal that now belongs to another control", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Remint</title>
<nav id="nav">
  <a id="rep" href="/reputation">Reputation</a>
  <a id="set" href="/settings">Settings</a>
</nav>
<p id="hit">none</p>
<script>
  Array.from(document.querySelectorAll("a")).forEach(function (a) {
    a.addEventListener("click", function (event) {
      event.preventDefault();
      document.getElementById("hit").textContent = a.id;
    });
  });
</script>`;
    const { context, page, started } = await openFixture(html, "remint-ordinal.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      const reputation = snap?.elements.find((element) => element.label === "Reputation");
      expect(reputation?.ref).toMatch(/^@e:f0d\d+$/);
      await page.evaluate(() => {
        const nav = document.getElementById("nav")!;
        nav.innerHTML =
          '<a id="new" href="/new">Create app</a><a id="set" href="/settings">Settings</a>';
        Array.from(nav.querySelectorAll("a")).forEach((a) => {
          a.addEventListener("click", (event: Event) => {
            event.preventDefault();
            document.getElementById("hit")!.textContent = a.id;
          });
        });
      });
      const result = await actThroughShared(
        started.session_id,
        { kind: "click", target: reputation!.ref },
        snap,
      );
      expect(result.kind).toBe("stale");
      expect(await page.locator("#hit").textContent()).toBe("none");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("does not act on a ref after navigation away from the decided page", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Nav</title>
<a id="rep" href="/reputation">Reputation</a>
<p id="hit">none</p>`;
    const { context, page, started } = await openFixture(html, "nav-stale.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      const reputation = snap?.elements.find((element) => element.label === "Reputation");
      expect(reputation).toBeDefined();
      await page.route("**/next", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><title>Next</title><a id="rep" href="/other">Other</a><p id="hit">none</p>`,
        }),
      );
      await page.goto("https://nav-stale.test/next");
      const result = await actThroughShared(
        started.session_id,
        { kind: "click", target: reputation!.ref },
        snap,
      );
      expect(result.kind).toBe("stale");
      expect(await page.locator("#hit").textContent()).toBe("none");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("drive and operate_click agree on page result and staleness", async () => {
    const html = `<!doctype html><meta charset="utf-8"><title>Parity</title>
<button id="go" type="button">Continue</button>
<p id="hit">none</p>
<script>
  document.getElementById("go").addEventListener("click", () => {
    document.getElementById("hit").textContent = "clicked";
  });
</script>`;
    const { context, page, started } = await openFixture(html, "act-parity.test");
    try {
      const snap = await captureFrameSnapshot(page, [], 0);
      const go = snap?.elements.find((element) => element.label === "Continue");
      expect(go).toBeDefined();
      const toolRef = refFor(started, "@continue");
      const driveClick = await actThroughShared(
        started.session_id,
        { kind: "click", target: go!.ref },
        snap,
      );
      expect(driveClick.kind).toBe("ok");
      expect(await page.locator("#hit").textContent()).toBe("clicked");

      await page.evaluate(() => {
        document.getElementById("hit")!.textContent = "none";
      });
      await act(started.session_id, { kind: "click", target: toolRef });
      expect(await page.locator("#hit").textContent()).toBe("clicked");

      await page.evaluate(() => {
        document.getElementById("go")?.remove();
        const next = document.createElement("button");
        next.id = "other";
        next.textContent = "Create app";
        next.addEventListener("click", () => {
          document.getElementById("hit")!.textContent = "trap";
        });
        document.body.appendChild(next);
        document.getElementById("hit")!.textContent = "none";
      });
      const driveStale = await actThroughShared(
        started.session_id,
        { kind: "click", target: go!.ref },
        snap,
      );
      expect(driveStale.kind).toBe("stale");
      let toolStale = "";
      try {
        await act(started.session_id, { kind: "click", target: toolRef });
      } catch (error) {
        toolStale = error instanceof Error ? error.message : String(error);
      }
      expect(toolStale).toMatch(/stale_ref|reobserve_required|target_stale/);
      expect(await page.locator("#hit").textContent()).toBe("none");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);

  it("presses a checkbox challenge framed inside a closed shadow root and continues", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    // The widget's frame keeps its provider URL so the frame-URL classifier is
    // exercised for real; only its document is a deterministic mock.
    await page.route("**/*", (route) =>
      route.request().url().includes("challenges.cloudflare.com")
        ? route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: CLOSED_SHADOW_WIDGET_HTML,
          })
        : route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: CLOSED_SHADOW_CHALLENGE_HTML,
          }),
    );
    const url = "https://closed-shadow-challenge.test/";
    await page.goto(url);
    expect(await page.locator('iframe[src*="challenges.cloudflare.com"]').count()).toBe(0);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: url,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) => {
        if ((await page.locator("#done").count()) > 0) return jevFromQuestions(questions, true);
        const typeKeys = Object.keys(choiceCriteria(questions.TYPE_TEXT_target));
        if (typeKeys.length > 0) return jevFromQuestions(questions);
        const clickCriteria = choiceCriteria(questions.CLICK_target);
        const continueKey = Object.keys(clickCriteria).find((key) =>
          (clickCriteria[key] ?? "").toLowerCase().includes("continue"),
        );
        const opKeys = Object.keys(choiceCriteria(questions.operation));
        if (continueKey !== undefined) {
          return {
            attempts: 1,
            elapsedMs: 12,
            result: {
              answers: {
                operation: {
                  choice: "CLICK",
                  confidence: 0.93,
                  probabilities: peaked(opKeys, "CLICK"),
                },
                CLICK_target: {
                  choice: continueKey,
                  confidence: 0.93,
                  probabilities: peaked(Object.keys(clickCriteria), continueKey),
                },
              },
            },
          };
        }
        return {
          attempts: 1,
          elapsedMs: 12,
          result: {
            answers: {
              operation: {
                choice: "BLOCKED",
                confidence: 0.93,
                probabilities: peaked(opKeys, "BLOCKED"),
              },
            },
          },
        };
      });
      dependencies.attemptCaptchaAutoSolve = async () => "no_challenge";
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_seconds: 120,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(handoff.steps).toBeGreaterThan(0);
      // The drive pressed the widget and carried the form through: the mock's
      // submit only completes once the minted response token is present, so the
      // done page IS the proof the checkbox was pressed and settled.
      expect(await page.locator("#done").count()).toBe(1);
      expect(await page.locator('iframe[src*="challenges.cloudflare.com"]').count()).toBe(0);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("dismisses the layer covering a chosen control, then presses it", async () => {
    const overviewHtml = `<!doctype html><meta charset="utf-8"><title>Overview</title>
<main>
  <h1>Overview</h1>
  <a id="keys" href="/settings/keys">Create API Key</a>
</main>
<div id="modal" style="position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10">
  <button type="button" id="dismiss">Dismiss</button>
</div>
<script>
  document.getElementById("dismiss").onclick = () => document.getElementById("modal").remove();
</script>`;
    const keysHtml = revealedKeyEntryHtml("API keys");
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route("**/*", (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: "text/html",
        body: url.includes("/settings/keys") ? keysHtml : overviewHtml,
      });
    });
    const startUrl = "https://covered-control.test/overview";
    await page.goto(startUrl);
    const started = await startHarnessProvisionSession({
      browser: BrowserController.fromHarnessPage(page),
      serviceUrl: startUrl,
      format: "compact",
      initialObservation: "standard",
    });
    try {
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, (await page.locator("#copy:visible").count()) > 0),
      );
      const store = vaultStore();
      const result = await runOperateDrive(
        { session_id: started.session_id, goal: "extract an API key", max_steps: 12 },
        api(),
        store,
        dependencies,
      );
      // The covering layer was dismissed and the same control was offered
      // again, so the drive reached the key surface it had chosen.
      expect(await page.locator("#modal").count()).toBe(0);
      expect(page.url()).toMatch(/\/settings\/keys/);
      expect(await page.locator("#secret").innerText()).toBe(DRIVE_FIXTURE_KEY);
      expect(result.status).toBe("complete");
      expect(store.persistCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ credentials: { api_key: DRIVE_FIXTURE_KEY } }),
      );
      expect(await sessionForCall(started.session_id)!.browser.readClipboard(page)).toBe(
        DRIVE_FIXTURE_KEY,
      );
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 30_000);
});

// Turnstile gates whose widget iframe sits in a CLOSED shadow root: no selector
// reaches it, but the frame is attached and its URL carries the sitekey.
const FIXTURE_TURNSTILE_SITEKEY = "0x4AAAAAAAFixtureKey000000";
const FIXTURE_TURNSTILE_URL = `https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc12/${FIXTURE_TURNSTILE_SITEKEY}/light/fbE/new/normal`;
const FIXTURE_MANAGED_URL =
  "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv0/0/abc12/light/fbE/new/normal";

/** Mounts the widget iframe in a closed shadow root when the test calls
 * window.mountWidget(url), after the challenge route exists. */
const CLOSED_SHADOW_MOUNT = `<script>
  window.mountWidget = (src) => {
    const host = document.getElementById('cf-host');
    const root = host.attachShadow({ mode: 'closed' });
    const frame = document.createElement('iframe');
    frame.src = src;
    frame.style.cssText = 'width:300px;height:65px;border:0';
    root.appendChild(frame);
    return new Promise((resolve) => frame.addEventListener('load', () => resolve(true)));
  };
</script>`;

const TURNSTILE_SIGNUP_HTML = `<!doctype html><meta charset="utf-8"><title>Sign up</title>
<main>
  <h1>Create account</h1>
  <form id="f" onsubmit="event.preventDefault()">
    <label>Email <input id="email" name="email" type="email" required></label>
    <div id="cf-host"></div>
    <button id="go" type="button" disabled data-gated="1" onclick="
      document.querySelector('main').innerHTML = '<p id=done>Account created</p>';
    ">Sign up</button>
  </form>
</main>${CLOSED_SHADOW_MOUNT}`;

const CLOUDFLARE_INTERSTITIAL_HTML = `<!doctype html><meta charset="utf-8"><title>Just a moment...</title>
<main>
  <h1>openference.test</h1>
  <p>Verify you are human by completing the action below.</p>
  <p>openference.test needs to review the security of your connection before proceeding.</p>
  <div id="cf-host"></div>
</main>${CLOSED_SHADOW_MOUNT}`;

const OAUTH_TURNSTILE_LOGIN_HTML = `<!doctype html><meta charset="utf-8"><title>Log in</title>
<main>
  <h1>Welcome back</h1>
  <button id="google" type="button">Continue with Google</button>
  <form id="f" onsubmit="event.preventDefault()">
    <label>Email <input id="email" name="email" type="email"></label>
    <div id="cf-host"></div>
    <button id="go" type="button" disabled>Continue</button>
  </form>
</main>${CLOSED_SHADOW_MOUNT}`;

async function mountClosedShadowWidget(page: Page, src: string): Promise<void> {
  await page.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><body><div>Verify you are human</div></body>",
    }),
  );
  await page.evaluate(
    (url) =>
      (window as unknown as { mountWidget: (u: string) => Promise<boolean> }).mountWidget(url),
    src,
  );
}

describe("drive escalates an unsolved Turnstile gate to the token solver", () => {
  const unsolvedPress = async (): Promise<CaptchaSolveResult> => ({
    found: true,
    solved: false,
    kind: "turnstile",
  });

  it("solves a closed-shadow Turnstile on a filled form before any submit", async () => {
    const { context, page, started } = await openFixture(
      TURNSTILE_SIGNUP_HTML,
      "turnstile-signup.test",
    );
    try {
      await mountClosedShadowWidget(page, FIXTURE_TURNSTILE_URL);
      // A light-DOM query cannot see the widget; the frame tree can.
      expect(await page.locator('iframe[src*="challenges.cloudflare.com"]').count()).toBe(0);
      const solverCalls: Array<string | null> = [];
      let presses = 0;
      const dependencies = deps(async (_api, _state, questions) => {
        if ((await page.locator("#done").count()) > 0) return jevFromQuestions(questions, true);
        if (Object.keys(choiceCriteria(questions.TYPE_TEXT_target)).length > 0) {
          return jevChoose(questions, "TYPE_TEXT");
        }
        const enabled = await page.locator("#go:not([disabled])").count();
        if (enabled > 0) return jevChoose(questions, "CLICK", /sign up/i);
        return jevChoose(questions, "WAIT");
      });
      dependencies.pressCheckboxChallenge = async () => {
        presses += 1;
        return unsolvedPress();
      };
      dependencies.attemptCaptchaAutoSolve = async (session, target) => {
        solverCalls.push(await extractTurnstileSitekey(session.browser, target ?? page));
        if (solverCalls.length === 1) return "fetch_started";
        const unlocked = await page.evaluate(() => {
          const go = document.getElementById("go") as HTMLButtonElement | null;
          if (go === null || !go.disabled) return false;
          go.disabled = false;
          return true;
        });
        return unlocked ? "injected" : "no_challenge";
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test" },
          max_seconds: 60,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(presses).toBeGreaterThanOrEqual(1);
      expect(solverCalls.length).toBeGreaterThanOrEqual(1);
      expect(solverCalls[0]).toBe(FIXTURE_TURNSTILE_SITEKEY);
      expect(await page.locator("#done").count()).toBe(1);
      expect(handoff.status).toBe("complete");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("presses, then token-solves, an empty Cloudflare interstitial", async () => {
    const { context, page, started } = await openFixture(
      CLOUDFLARE_INTERSTITIAL_HTML,
      "openference.test",
      "standard",
      "/register",
    );
    try {
      await mountClosedShadowWidget(page, FIXTURE_TURNSTILE_URL);
      const solverCalls: Array<string | null> = [];
      let presses = 0;
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.pressCheckboxChallenge = async () => {
        presses += 1;
        return unsolvedPress();
      };
      dependencies.attemptCaptchaAutoSolve = async (session, target) => {
        solverCalls.push(await extractTurnstileSitekey(session.browser, target ?? page));
        if (solverCalls.length === 1) return "fetch_started";
        await page.evaluate(() => {
          document.querySelector("main")!.innerHTML = "<h1 id=done>Register</h1>";
        });
        return "injected";
      };
      await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_seconds: 60 },
        api(),
        undefined,
        dependencies,
      );
      expect(presses).toBe(1);
      expect(solverCalls).toEqual([FIXTURE_TURNSTILE_SITEKEY, FIXTURE_TURNSTILE_SITEKEY]);
      expect(await page.locator("#done").count()).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("reports a missing sitekey on a managed interstitial instead of polling", async () => {
    const { context, page, started } = await openFixture(
      CLOUDFLARE_INTERSTITIAL_HTML,
      "managed-gate.test",
    );
    try {
      await mountClosedShadowWidget(page, FIXTURE_MANAGED_URL);
      const solverCalls: string[] = [];
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.pressCheckboxChallenge = unsolvedPress;
      dependencies.attemptCaptchaAutoSolve = async () => {
        solverCalls.push("solve");
        return "fetch_started";
      };
      const handoff = await runOperateDrive(
        { session_id: started.session_id, goal: "create an account", max_seconds: 30 },
        api(),
        undefined,
        dependencies,
      );
      expect(solverCalls).toEqual([]);
      expect(handoff.status).toBe("stuck");
      expect(handoff.reason).toContain("missing_sitekey");
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("does not buy a token on an untouched OAuth login page with a Turnstile widget", async () => {
    const { context, page, started } = await openFixture(
      OAUTH_TURNSTILE_LOGIN_HTML,
      "oauth-turnstile.test",
    );
    try {
      await mountClosedShadowWidget(page, FIXTURE_TURNSTILE_URL);
      const solverCalls: string[] = [];
      const dependencies = deps(async (_api, _state, questions) =>
        jevFromQuestions(questions, true),
      );
      dependencies.pressCheckboxChallenge = unsolvedPress;
      dependencies.attemptCaptchaAutoSolve = async () => {
        solverCalls.push("solve");
        return "fetch_started";
      };
      await runOperateDrive(
        { session_id: started.session_id, goal: "log in", max_steps: 6, max_seconds: 30 },
        api(),
        undefined,
        dependencies,
      );
      expect(solverCalls).toEqual([]);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);

  it("adds no checkbox press or solver call on an ordinary form", async () => {
    const { context, page, started } = await openFixture(SIGNUP_HTML, "plain-signup.test");
    try {
      let solverCalls = 0;
      let presses = 0;
      const dependencies = deps(async (_api, _state, questions) =>
        (await page.locator("#done").count()) > 0
          ? jevFromQuestions(questions, true)
          : jevFromQuestions(questions),
      );
      dependencies.pressCheckboxChallenge = async () => {
        presses += 1;
        return { found: false };
      };
      dependencies.attemptCaptchaAutoSolve = async () => {
        solverCalls += 1;
        return "no_challenge";
      };
      const handoff = await runOperateDrive(
        {
          session_id: started.session_id,
          goal: "create an account",
          facts: { email: "ada@fixture.test", company: "Fixture Co" },
          max_seconds: 30,
        },
        api(),
        undefined,
        dependencies,
      );
      expect(await page.locator("#done").count()).toBe(1);
      expect(handoff.status).toBe("complete");
      expect(presses).toBe(0);
      // Only the drive's existing post-submit check, the same count as before
      // Turnstile escalation existed; nothing new runs on an ordinary page.
      expect(solverCalls).toBe(1);
    } finally {
      await finishProvisionSession(started.session_id);
      await context.close();
    }
  }, 60_000);
});
