import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Fragment } from "react";
import { JsonLd } from "./components/JsonLd";
import { LandingCopyButton } from "./components/LandingCopyButton";
import { LandingRail } from "./components/LandingRail";
import { SquireMark } from "./components/SquireMark";
import styles from "./landing.module.css";
import { faqPageJsonLd, softwareApplicationJsonLd } from "./lib/structured-data";

const NPM_URL = "https://www.npmjs.com/package/@trusty-squire/mcp";
const GITHUB_URL = "https://github.com/trusty-squire/trusty-squire";

export const metadata: Metadata = {
  alternates: { canonical: "https://trustysquire.ai/" },
};

const HOME_JSON_LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": "https://trustysquire.ai/#organization",
      name: "Trusty Squire",
      url: "https://trustysquire.ai/",
      logo: "https://trustysquire.ai/logo-400.png",
      sameAs: [GITHUB_URL, NPM_URL],
    },
    {
      "@type": "WebSite",
      "@id": "https://trustysquire.ai/#website",
      url: "https://trustysquire.ai/",
      name: "Trusty Squire",
      description:
        "MCP tools that let coding agents provision, ship, and pay on your behalf — keys and card never leave the vault.",
      publisher: { "@id": "https://trustysquire.ai/#organization" },
    },
  ],
};

interface HarnessItem {
  name: string;
  logo: string;
  alt: string;
  invert?: boolean;
}

const HARNESSES: readonly HarnessItem[] = [
  { name: "Grok Bot", logo: "/logos/grok-bot.svg", alt: "Grok Bot logo" },
  { name: "Codex", logo: "/logos/codex.png", alt: "Codex logo" },
  { name: "ChatGPT dots", logo: "/logos/codex.png", alt: "ChatGPT dots logo" },
  { name: "Muse", logo: "/logos/muse.svg", alt: "Muse logo" },
  { name: "Claude Code", logo: "/logos/claude.png", alt: "Claude Code logo" },
  { name: "Cursor", logo: "/logos/cursor.svg", alt: "Cursor logo" },
  { name: "OpenCode", logo: "/logos/opencode.svg", alt: "OpenCode logo" },
  { name: "Goose", logo: "/logos/goose.png", alt: "Goose logo", invert: true },
  { name: "Gemini", logo: "/logos/gemini.png", alt: "Gemini logo" },
];

interface ChoreStep {
  op: "Auth" | "Payment";
  segments: readonly string[];
}

interface ChoreItem {
  prompt: string;
  steps: readonly ChoreStep[];
}

const CHORES: readonly ChoreItem[] = [
  {
    prompt: "“Add Google OAuth to my webapp”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Google Cloud sign-in",
          "Create project",
          "Configure OAuth consent screen",
          "Mint client ID & secret",
          "Vault secret & write config",
        ],
      },
    ],
  },
  {
    prompt: "“Sign up to free video AI providers and make me a birthday video for my wife”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Sign up across free AI video providers",
          "Verify emails & SMS codes",
          "Claim free credits",
          "Generate scenes & export final video",
        ],
      },
    ],
  },
  {
    prompt: "“Publish my mobile apps to the App Store & Play Store”",
    steps: [
      {
        op: "Auth",
        segments: [
          "App Store Connect & Play Console 2FA login",
          "Generate & cross-sign certificates and provisioning profiles",
          "Upload build & submit for review",
        ],
      },
    ],
  },
  {
    prompt: "“Add Stripe payments”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Stripe signup & verification",
          "Developers",
          "API keys & webhook endpoints",
          "Vault secret key & wire publishable key",
        ],
      },
    ],
  },
  {
    prompt: "“Set up Firebase for my project”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Google sign-in",
          "Create Firebase project",
          "Enable Auth, Firestore & Storage",
          "Generate & vault service-account private key",
        ],
      },
    ],
  },
  {
    prompt: "“Run a paid acquisition campaign”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Sign up for Google Ads",
          "Verify business account",
          "Launch keyword campaign",
        ],
      },
      {
        op: "Payment",
        segments: ["Put card on file behind the vault (1 Face ID tap) & tune daily spend caps"],
      },
    ],
  },
  {
    prompt: "“Wire up product analytics and alerts”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Sign up for PostHog & Sentry",
          "Connect Slack OAuth webhook",
          "Vault project keys & route alerts",
        ],
      },
    ],
  },
  {
    prompt: "“Onboard a teammate’s tool stack”",
    steps: [
      {
        op: "Auth",
        segments: [
          "Admin sign-in on GitHub, Linear & Slack",
          "Provision SSO seats & send invites",
        ],
      },
      {
        op: "Payment",
        segments: ["Approve per-seat billing across each tool with one biometric confirmation"],
      },
    ],
  },
];

const FAQS = [
  {
    question: "Can an agent see my passwords, API keys, or card numbers?",
    answer:
      "No. Credentials and payment cards stay sealed in the vault and are injected directly by the privileged broker into the verified browser frame or HTTPS proxy boundary. Raw secrets never enter the agent’s context window or JavaScript sandbox.",
  },
  {
    question: "What stops an agent from spending money or editing secrets without asking?",
    answer:
      "Custody is strictly asymmetric. Using existing logins and saving newly provisioned credentials runs automatically so agents never stall. Spending money, or reading, editing, or deleting any stored secret always pauses for a live biometric Vouchflow approval (Face ID / Touch ID) bound to the exact verified origin.",
  },
  {
    question: "Does Trusty Squire run on hosted cloud servers or my own machine?",
    answer:
      "Your own machine — or whichever Chrome endpoint you point the SDK at. Trusty Squire does not run a hosted browser farm. Driving real stock Chrome on your hardware and IP preserves authentic TLS, GPU, and residential signals while keeping your browser profiles local.",
  },
  {
    question: "What happens when a site throws a hard CAPTCHA or hardware 2FA prompt?",
    answer:
      "Passive bot checks and light challenges clear automatically in the background. If a site enforces an enterprise CAPTCHA, hardware passkey, or human-only decision, Squire stops honestly and opens a 1-click live handoff so you can clear the gate and hand the session right back.",
  },
  {
    question: "Can I bring 1Password or my existing password manager?",
    answer:
      "Yes. Trusty Squire includes a free, zero-config first-party vault and supports pluggable local vault adapters (1Password, OS Keychain, Bitwarden) so you can match vault custody to the stakes of each workflow.",
  },
  {
    question: "How is this different from Playwright or cloud browser APIs?",
    answer:
      "Playwright is a QA testing tool that leaks automation tells and leaves auth, credential custody, and payments as your problem. Trusty Squire is a complete zero-touch browser and vault runtime for agents: raw-CDP stealth, persistent named profiles, a sandboxed page + vault REPL, and Vouchflow biometric approvals built in.",
  },
] as const;

export default async function Page() {
  await connection();
  return (
    <main className={styles.page}>
      <JsonLd data={HOME_JSON_LD} />
      <JsonLd data={softwareApplicationJsonLd} />
      <JsonLd data={faqPageJsonLd(FAQS)} />

      <div className={styles.wrap}>
        {/* HEADER */}
        <header className={styles.topbar}>
          <div className={styles.brand}>
            <Link className={styles.wordmark} href="/">
              <SquireMark size={24} />
              <span>trusty squire.</span>
            </Link>
            <p className={styles.tagline}>The browser runtime for unstoppable agents.</p>
          </div>

          <div className={styles.topActions}>
            <nav className={styles.topNav} aria-label="Primary">
              <Link className={styles.topNavLink} href="/services">
                Services
              </Link>
              <Link className={styles.topNavLink} href="/guides">
                Guides
              </Link>
              <Link className={styles.topNavLink} href="/start">
                Start
              </Link>
              <Link className={styles.topNavLink} href="/login">
                Sign in
              </Link>
            </nav>
            <LandingCopyButton ariaLabel="Copy install command" />
          </div>
        </header>

        {/* HERO: QUIET 2-STATE TOGGLE + ANIMATED RAIL */}
        <LandingRail />

        {/* SECTION 2: MCP WITH REAL HARNESS LOGOS */}
        <section className={`${styles.sec} ${styles.secFirst}`} aria-labelledby="mcp-heading">
          <div className={styles.mcpTop}>
            <div className={styles.secHead}>
              <h2 id="mcp-heading" className={styles.secTitle}>
                MCP for every agent harness.
              </h2>
              <p className={styles.secLead}>
                Plug Trusty Squire into any harness that speaks MCP. Your existing agents
                immediately gain background auth, vaulted keys, and biometric spend approval.
              </p>
            </div>
            <LandingCopyButton ariaLabel="Copy MCP connect command" />
          </div>

          <div className={styles.harnessGrid} aria-label="Compatible MCP harnesses">
            {HARNESSES.map((harness) => (
              <div className={styles.harness} key={harness.name}>
                {/* Local static brand mark in public/logos — plain <img> avoids runtime optimizer overhead. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  className={`${styles.harnessLogo} ${harness.invert ? styles.logoInvert : ""}`}
                  src={harness.logo}
                  width={22}
                  height={22}
                  alt={harness.alt}
                />
                <span>{harness.name}</span>
              </div>
            ))}
          </div>
        </section>

        {/* SECTION 3: SDK WITH REAL PRODUCT LOGOS */}
        <section className={styles.sec} aria-labelledby="sdk-heading">
          <div className={styles.secHead}>
            <h2 id="sdk-heading" className={styles.secTitle}>
              SDK for apps built on continuous auth.
            </h2>
            <p className={styles.secLead}>
              Embed <code className={styles.inlineCode}>@trusty-squire/sdk</code> to ship products
              that depend on automated signups, delegated OAuth, and background web execution —
              without forcing users back into a browser.
            </p>
          </div>

          <div className={styles.sdkGrid}>
            <article className={styles.showcase}>
              <div className={styles.showcaseHead}>
                <div className={styles.showcaseBrand}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    className={styles.showcaseLogo}
                    src="/logos/grunt.svg"
                    width={26}
                    height={26}
                    alt="Grunt logo"
                  />
                  <span>Grunt</span>
                </div>
                <span className={styles.showcaseDomain}>grunt.run</span>
              </div>
              <p className={styles.showcaseCopy}>
                Offers near-unlimited free inference tokens by embedding Trusty Squire to
                continuously sign up across free LLM providers with delegated OAuth and vault each
                new API key — a product that breaks if users had to click through signups dozens of
                times a day.
              </p>
              <div className={styles.showcaseOps}>
                <span className={`${styles.opTag} ${styles.opAuth}`}>Auth</span>
                <span>Delegated OAuth signups &amp; continuous free-tier API key rotation</span>
              </div>
            </article>

            <article className={styles.showcase}>
              <div className={styles.showcaseHead}>
                <div className={styles.showcaseBrand}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    className={styles.showcaseLogo}
                    src="/logos/beeline.png"
                    width={26}
                    height={26}
                    alt="Beeline logo"
                  />
                  <span>Beeline</span>
                </div>
                <span className={styles.showcaseDomain}>usebeeline.app</span>
              </div>
              <p className={styles.showcaseCopy}>
                Runs autonomous multi-agent engineering threads that provision cloud projects,
                configure OAuth &amp; DNS, and complete deploys end to end in background Chrome —
                keeping humans in chat instead of juggling tabs and secrets.
              </p>
              <div className={styles.showcaseOps}>
                <span className={`${styles.opTag} ${styles.opAuth}`}>Auth</span>
                <span className={`${styles.opTag} ${styles.opPayment}`}>Payment</span>
                <span>Console logins, secret vaulting &amp; biometric spend approval</span>
              </div>
            </article>
          </div>

          <pre className={styles.codeBlock}>
            <code>
              <span className={styles.codeDim}>
                {"// Call an API with a vaulted key — Squire injects it; your app never sees it"}
              </span>
              {"\n"}
              {'import { Squire } from "@trusty-squire/sdk";\n\n'}
              {'const squire = new Squire({ token: userSquireToken, agentName: "My App" });\n'}
              {"await squire.credentials.use({\n"}
              {'  service: "stripe",\n'}
              {"  http: {\n"}
              {'    method: "GET",\n'}
              {'    url: "https://api.stripe.com/v1/balance",\n'}
              {'    headers: { authorization: "Bearer ${SECRET}" },\n'}
              {"  },\n"}
              {"});"}
            </code>
          </pre>
        </section>

        {/* SECTION 4: ANNOYING TASKS IT SAVES YOU FROM */}
        <section className={styles.sec} aria-labelledby="tasks-heading">
          <div className={styles.secHead}>
            <h2 id="tasks-heading" className={styles.secTitle}>
              Annoying web chores, handled in one prompt.
            </h2>
            <p className={styles.secLead}>
              Every auth wall, console click-maze, and checkout form that normally stops an agent
              cold — handled in the background.
            </p>
          </div>

          <div className={styles.taskList}>
            {CHORES.map((chore) => (
              <div className={styles.taskItem} key={chore.prompt}>
                <div className={styles.taskPrompt}>{chore.prompt}</div>
                <div className={styles.taskSteps}>
                  {chore.steps.map((step) => (
                    <div className={styles.taskStepRow} key={`${chore.prompt}-${step.op}`}>
                      <span
                        className={`${styles.opTag} ${
                          step.op === "Payment" ? styles.opPayment : styles.opAuth
                        }`}
                      >
                        {step.op}
                      </span>
                      <span className={styles.taskStepText}>
                        {step.segments.map((segment, segIdx) => (
                          <Fragment key={segment}>
                            {segIdx > 0 ? (
                              <>
                                {" "}
                                <span className={styles.arr}>→</span>{" "}
                              </>
                            ) : null}
                            {segment}
                          </Fragment>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* SECTION 5: UNDETECTABLE, FAST, AND UNDER YOUR CONTROL */}
        <section className={styles.sec} aria-labelledby="control-heading">
          <div className={styles.secHead}>
            <h2 id="control-heading" className={styles.secTitle}>
              Undetectable, fast, and under your control.
            </h2>
            <p className={styles.secLead}>
              Built from the ground up on raw Chrome DevTools Protocol, an in-process JS REPL, and
              hardware-attested biometric approvals.
            </p>
          </div>

          <div className={styles.pillars}>
            <div className={styles.pillar}>
              <h3 className={styles.pillarTitle}>Undetectable</h3>
              <p className={styles.pillarBody}>
                Drives real stock Chrome on your own hardware and IP — never a datacenter browser
                farm or patched Chromium fork.
              </p>
              <ul className={styles.pillarFacts}>
                <li>
                  Zero <code className={styles.inlineCode}>Runtime.enable</code> CDP traps
                </li>
                <li>Zero HTML or CSP rewriting, zero JS spoofing</li>
                <li>Warm persistent profiles &amp; human-cadence input</li>
              </ul>
            </div>

            <div className={styles.pillar}>
              <h3 className={styles.pillarTitle}>Fast</h3>
              <p className={styles.pillarBody}>
                Agents run multi-step JS inside one persistent REPL turn instead of round-tripping
                the model for every click and form field.
              </p>
              <ul className={styles.pillarFacts}>
                <li>AX-first pruning cuts fixture capture payload by 99%</li>
                <li>
                  Direct <code className={styles.inlineCode}>backendNodeId</code> targeting
                  (pierces closed shadow DOM)
                </li>
                <li>Sub-3 ms local 2-field form batches in one turn</li>
              </ul>
            </div>

            <div className={styles.pillar}>
              <h3 className={styles.pillarTitle}>Under your control</h3>
              <p className={styles.pillarBody}>
                Asymmetric custody backed by Vouchflow biometric attestation on your phone. Keys and
                cards never enter agent context.
              </p>
              <ul className={styles.pillarFacts}>
                <li>Use &amp; add credentials run silently</li>
                <li>Spend, read, edit &amp; delete pause for Face ID</li>
                <li>Origin-bound single-use approvals &amp; audit receipts</li>
              </ul>
            </div>
          </div>

          <div className={styles.bench}>
            <div className={styles.benchHead}>
              <span className={styles.benchTitle}>
                Capture-strategy benchmark on local stock Chrome
              </span>
              <span className={styles.benchNote}>
                Fixture-level comparison · 797-node checkout page · 20-run median · Chrome 148
                Linux headless-new
              </span>
            </div>
            <div className={styles.benchTableWrap}>
              <table className={styles.benchTable}>
                <thead>
                  <tr>
                    <th>Operation</th>
                    <th className={styles.num}>Full DOM + snapshot</th>
                    <th className={styles.num}>AX-first raw CDP</th>
                    <th className={styles.num}>Delta</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Capture latency (median)</td>
                    <td className={styles.num}>28.6 ms</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>17.2 ms</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>1.7× faster</td>
                  </tr>
                  <tr>
                    <td>Serialized payload size</td>
                    <td className={styles.num}>703.5 KB</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>5.7 KB</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>99% smaller</td>
                  </tr>
                  <tr>
                    <td>
                      2-field form batch (<code className={styles.inlineCode}>backendNodeId</code>)
                    </td>
                    <td className={styles.num}>2 tool round-trips</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>2.7 ms local</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>1 turn</td>
                  </tr>
                  <tr>
                    <td>
                      CDP commands per capture (0{" "}
                      <code className={styles.inlineCode}>Runtime.enable</code>)
                    </td>
                    <td className={styles.num}>4 commands</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>1 command</td>
                    <td className={`${styles.num} ${styles.valStrong}`}>4× fewer</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* SECTION 6: FAQ */}
        <section className={styles.sec} aria-labelledby="faq-heading">
          <div className={styles.secHead}>
            <h2 id="faq-heading" className={styles.secTitle}>
              Frequently asked questions.
            </h2>
          </div>

          <div className={styles.faqList}>
            {FAQS.map((faq, idx) => (
              <details className={styles.faqItem} open={idx === 0} key={faq.question}>
                <summary>
                  <span>{faq.question}</span>
                  <span className={styles.faqPlus} aria-hidden="true" />
                </summary>
                <p className={styles.faqAnswer}>
                  {idx === FAQS.length - 1 ? (
                    <>
                      Playwright is a QA testing tool that leaks automation tells and leaves auth,
                      credential custody, and payments as your problem. Trusty Squire is a complete
                      zero-touch browser and vault runtime for agents: raw-CDP stealth, persistent
                      named profiles, a sandboxed <code className={styles.inlineCode}>page</code> +{" "}
                      <code className={styles.inlineCode}>vault</code> REPL, and Vouchflow biometric
                      approvals built in.
                    </>
                  ) : (
                    faq.answer
                  )}
                </p>
              </details>
            ))}
          </div>
        </section>

        {/* FOOTER */}
        <footer className={styles.foot}>
          <div className={styles.footTop}>
            <Link className={styles.footBrand} href="/">
              <SquireMark size={18} />
              <span>trusty squire.</span>
            </Link>
            <span>Use &amp; add run silently · spend, read, edit &amp; delete pause for Face ID</span>
          </div>
          <nav className={styles.footLinks} aria-label="Footer">
            <Link href="/services">Services</Link>
            <Link href="/guides">Guides</Link>
            <Link href="/compare">Compare</Link>
            <Link href="/use-cases">Use cases</Link>
            <Link href="/integrations">Agents</Link>
            <Link href="/blog">Blog</Link>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
            <a href={NPM_URL}>npm</a>
            <a href={GITHUB_URL}>GitHub</a>
          </nav>
        </footer>
      </div>
    </main>
  );
}
