# Trusty Squire Vision

**Trusty Squire is the zero-touch browser runtime for agents.**

Browsing is transitioning from human to agent. Agents will use browsers in the background and curate only the content humans need to see in the interface of their choice. Browsers are shifting from visual interfaces to background agent rails, and websites from storefronts to data APIs.

Websites are still 99% built for humans — and they will not make this transition easy. Storefronts extract rent on human attention; turning a storefront into a data rail compresses margins toward perfectly competitive data pricing. That economic tension is why web browsing stays slow, auth and anti-automation force human involvement, and payments remain manual.

Trusty Squire bridges that gap so humans eventually never have to look at a browser again. Agents can sign up, provision API keys, and make payments without the user visiting the website themselves, while critical decisions remain anchored to the user via biometric Vouchflow device attestation.

As an SDK, Trusty Squire enables products made possible only by continuous automated auth. For example, `grunt.run` can offer near-unlimited free tokens only because it embeds Trusty Squire to sign up for an endless list of free inference providers using the user's delegated OAuth credentials — a product that would be unusable if the user had to return to a browser dozens of times a day.

## What Trusty Squire Is

- **An invisible, browser-location-agnostic runtime and SDK.** One minimal `page` + `vault` runtime (`repl` + CLI/SDK) driving stock Chrome in the background with zero focus stealing. Developers point the SDK at whichever browser endpoint they run — local laptop, self-hosted box, or their own remote browser.
- **Asymmetric, biometric custody via Vouchflow.** **Using** credentials and **adding** newly provisioned credentials runs automatically so agents never stall. **Spending** money or **reading, editing, or deleting** existing credentials requires live biometric permission via Vouchflow device attestation.
- **Pluggable vaults matched to the stakes.** Ship a free, zero-config first-party Squire Vault alongside the vaults users already live in (Google Password Manager, 1Password, Keychain). Support both sealed credential proxying (keeping scarce secrets out of agent context) and exportable or caller-supplied vaults — down to a plain local file — when an SDK app manages non-scarce resources like free-tier API keys.
- **Clean stealth for light resistance, honest handoff for hard walls.** Defeat passive bot checks and light resistance with raw-CDP stealth and a small in-house solver; escalate cleanly to the human when a site enforces heavy anti-abuse gates.

## What Trusty Squire Resists

- **Foreground browser UIs, Chromium forks, or standalone consumer agents.** Squire is infrastructure underneath external coding agents and apps — never another daily-driver browser or competing chat harness.
- **Hosting browser servers.** Developers choose where their browsers run; Trusty Squire does not operate a hosted cloud-browser farm.
- **Breaking down industrial-grade anti-abuse resistance.** Enterprise-grade CAPTCHAs exist for a reason — Squire respects hard resistance and hands off instead of fighting an adversarial solver arms race.
- **Site-specific quirks in the core runtime.** Core stays strictly generic; provider quirks live exclusively in the replaceable hints/skills Registry and playbooks.
- **Crippled half-REPL modes or desktop GUI Computer Use sprawl.** Keep one crisp security architecture (broker isolation, cross-origin PCI iframe isolation, Vouchflow — with enterprise Hardened OS-Principal isolation scoped for a future release) instead of a zero-`evaluate` fallback. Defer desktop GUI Computer Use: as agents shift local workflows toward CLIs, most GUI computer use disappears anyway.

## The Test for Every Future PR

1. Does it make background agent execution **more zero-touch, faster, or more reliable** without adding site-specific quirks to core?
2. Does it uphold the custody line — **use/add automated; spend/read/edit/delete gated by Vouchflow biometrics** — while keeping vault custody pluggable to the stakes?
3. Does it keep Squire a **lean, browser-location-agnostic runtime/SDK** free of hosted browser servers, foreground UI bloat, and adversarial solver arms races?
