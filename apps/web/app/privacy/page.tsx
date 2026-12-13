import { isThirdPartyVaultsEnabled } from "../lib/feature-flags";
import { MarketingNav, MarketingFooter } from "../components/MarketingChrome";
import { publicMetadata } from "../lib/public-metadata";

const CONTACT = "privacy@trustysquire.ai";

export const metadata = publicMetadata(
  "Privacy policy",
  "How Trusty Squire handles account data, browser sessions, diagnostics, and the credentials you choose to store.",
  "/privacy",
);

export default function PrivacyPage() {
  return (
    <main>
      <MarketingNav />

      <section className="wrap legal">
        <h1>Privacy Policy</h1>
        <p className="legal-meta">Last updated 29 June 2026 · Beta</p>

        <p>
          Trusty Squire is a credential broker: it provisions SaaS accounts on
          your behalf and stores the resulting API keys and secrets in an
          encrypted vault, so your AI agent can use them without ever holding
          the raw values. This policy explains what we collect, how the vault
          works, and the control you have over your data.
        </p>

        <h2>The short version</h2>
        <ul>
          <li>
            Agents can save credentials and use them through the proxy automatically.
            Spending money or reading, editing, or deleting a stored credential
            requires your biometric approval through Vouchflow.
          </li>
          <li>We do not sell your data, and we do not read your stored secrets.</li>
          <li>
            You can permanently delete everything at any time.
          </li>
        </ul>

        <h2>What we collect</h2>
        <ul>
          <li>
            <strong>Account identity.</strong> The email and provider id from
            the Google or GitHub account you sign in with, so your install is
            bound to your account.
          </li>
          <li>
            <strong>Credentials you ask us to vault.</strong> The API keys,
            tokens, and login secrets you store. The Squire vault encrypts these at rest. Audit logs omit secret values.
          </li>
          <li>
            <strong>Audit metadata.</strong> A record of which credential was
            stored, retrieved, rotated, or proxied, and when — with{" "}
            <em>no secret values</em>. This is the &ldquo;who touched my
            keys&rdquo; trail you can read back.
          </li>
          <li>
            <strong>Operational data.</strong> Machine/session tokens that
            authenticate your install, and minimal request logs (method, path,
            status — never headers, bodies, or secrets).
          </li>
        </ul>

        <h2>Email verification reads your own inbox</h2>
        <p>
          When a signup needs an email verification code, the operator reads it
          from <strong>your own signed-in inbox, in your own browser session</strong>,
          behind a just-in-time consent gate you approve per session. We do not
          mint email aliases for you and we do not store your inbox contents.
        </p>

        <h2>How the vault protects your secrets</h2>
        <p>
          The Squire vault uses envelope encryption. When an agent uses a
          credential through the proxy, the proxy injects it into the request
          to the provider. Revealing the raw value is a separate operation
          that requires your biometric approval.
          {isThirdPartyVaultsEnabled() &&
            " You can also configure the host-local broker to use 1Password or Bitwarden."}
        </p>

        <h2>Third parties</h2>
        <ul>
          <li>
            <strong>Hosting</strong> — our API and database run on Fly.io.
          </li>
          <li>
            <strong>The services you provision</strong> — when you ask Trusty
            Squire to sign you up for a service, that account and its data are
            governed by <em>that service&rsquo;s</em> privacy policy and terms.
          </li>
          <li>
            We don&rsquo;t sell or share your data with advertisers or data
            brokers.
          </li>
        </ul>

        <h2>Retention &amp; your rights</h2>
        <p>
          You can <strong>permanently erase</strong> all of your data —
          credentials and the audit trail — from the web vault at any time.
          Operational logs and audit events are retained on a rolling window and
          then deleted automatically.
        </p>

        <h2>Contact</h2>
        <p>
          Questions or a data request? Email{" "}
          <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
        </p>
      </section>

      <MarketingFooter />
    </main>
  );
}
