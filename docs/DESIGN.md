---
name: Trusty Squire
description: Daylight design system for the zero-touch background browser runtime and Vouchflow-gated vault console.
colors:
  page-bg: "#FAFAFA"
  rail-bg: "#F3F3EF"
  surface: "#FFFFFF"
  surface-muted: "#F5F5F2"
  ink: "#141518"
  ink-hover: "#26282E"
  ink-secondary: "#4B5260"
  ink-faint: "#6B7280"
  border: "#E4E4DE"
  border-subtle: "#EFEFEA"
  border-hover: "#CFCFC8"
  auth-ink: "#1D4ED8"
  auth-bg: "#EFF6FF"
  auth-border: "#BFDBFE"
  payment-ink: "#15803D"
  payment-bg: "#ECFDF5"
  payment-border: "#BBF7D0"
  danger-ink: "#B91C1C"
  danger-bg: "#FEF2F2"
  danger-border: "#FECACA"
  warn-ink: "#B45309"
  warn-bg: "#FFFBEB"
  warn-border: "#FDE68A"
typography:
  display:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "26px"
    fontWeight: 700
    lineHeight: 1.22
    letterSpacing: "-0.025em"
  headline:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.025em"
  title:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: "-0.015em"
  row-title:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14.5px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  body:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14.5px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  nav-active:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  button:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13.5px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  button-sm:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  toast:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "0em"
  label:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "0em"
  op-tag:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "0.02em"
  code:
    fontFamily: "var(--font-mono), ui-monospace, SFMono-Regular, Menlo, Monaco, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "0em"
rounded:
  xs: "4px"
  sm: "5px"
  md: "8px"
  lg: "10px"
  xl: "12px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "32px"
  3xl: "40px"
  4xl: "64px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.surface}"
    typography: "{typography.button}"
    rounded: "{rounded.md}"
    padding: "8px 14px"
  button-primary-hover:
    backgroundColor: "{colors.ink-hover}"
    textColor: "{colors.surface}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.button}"
    rounded: "{rounded.md}"
    padding: "8px 14px"
  button-secondary-hover:
    backgroundColor: "{colors.surface-muted}"
    textColor: "{colors.ink}"
  button-sm:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.button-sm}"
    rounded: "{rounded.md}"
    padding: "6px 11px"
  button-danger:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.danger-ink}"
    typography: "{typography.button}"
    rounded: "{rounded.md}"
    padding: "8px 14px"
  button-danger-sm:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.danger-ink}"
    typography: "{typography.button-sm}"
    rounded: "{rounded.md}"
    padding: "6px 11px"
  button-danger-hover:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-ink}"
  install-chip:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.page-bg}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: "10px 14px"
  tag-auth:
    backgroundColor: "{colors.auth-bg}"
    textColor: "{colors.auth-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  tag-payment:
    backgroundColor: "{colors.payment-bg}"
    textColor: "{colors.payment-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  tag-warn:
    backgroundColor: "{colors.warn-bg}"
    textColor: "{colors.warn-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  tag-danger:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  tag-muted:
    backgroundColor: "{colors.surface-muted}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  nav-item-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-active}"
    rounded: "{rounded.md}"
    padding: "10px 12px"
  toast-banner:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.surface}"
    typography: "{typography.toast}"
    rounded: "{rounded.md}"
    padding: "12px 16px"
---

# Design System: Trusty Squire

> Read this document and [`VISION.md`](../VISION.md) before any visual, layout, copy, or UI change in `apps/web`.
> The YAML frontmatter is the normative token source, extracted directly from [`landing.module.css`](../apps/web/app/landing.module.css), [`console.module.css`](../apps/web/app/vault/console.module.css), [`layout.tsx`](../apps/web/app/layout.tsx), and [`SquireMark.tsx`](../apps/web/app/components/SquireMark.tsx).

## Overview

**Creative North Star: "The Daylight Ledger"**

Trusty Squire is the zero-touch background browser runtime for agents ([`VISION.md`](../VISION.md)). Because agents handle web signups, credential vaulting, and checkouts in the background, the human interface exists for two high-trust moments only: understanding the custody boundary before installing, and inspecting or approving sensitive actions with live Vouchflow biometrics. The visual system reflects that restraint — warm daylight paper, crisp ink, hairline dividers, and strict semantic color reserved solely for real custody categories (`Auth`, `Payment`, `Warn`, `Danger`).

Every visual choice reinforces asymmetric custody: **using** existing credentials and **adding** newly provisioned credentials runs silently, while **spending** money or **reading, editing, or deleting** stored secrets always pauses for live biometric attestation via Vouchflow. The interface never looks like a neon security dashboard or a noisy consumer fintech app. It reads like an audit-ready ledger where nothing competes for attention until the user needs to decide.

### Product Context & Authority

- **Product thesis & custody line:** [`VISION.md`](../VISION.md) is the authority. Every screen must uphold its three-question PR test: zero-touch background execution without site quirks in core, asymmetric Vouchflow custody with pluggable vaults matched to the stakes, and a lean browser-location-agnostic runtime free of hosted browser farms.
- **Vault provider distinctions:**
  - **`VISION.md` examples:** Names the free, zero-config first-party **Squire Vault** alongside illustrative external vaults users already live in (such as Google Password Manager, 1Password, and OS keychains) plus caller-supplied/exportable vaults for SDK apps.
  - **Registered broker providers in this checkout (`apps/mcp/src/bot/vault/`):** `VaultProviderRouter` registers three concrete providers — **`squire`** (`vault://`, default and pinned payment-card provider), **`1password`** (`op://`, host-local CLI), and **`bitwarden`** (`bw://`, host-local CLI). OS-native keychain adapters are intentionally not registered in the broker to keep the vault stack OS-agnostic, and **Google Password Manager** works via signed-in Chrome profile autofill rather than a broker read API.
- **Security boundary:** [`SECURITY.md`](../SECURITY.md#client-encrypted-card-data) owns client-encrypted card sealing and the never-rendered CVV boundary on saved-card detail views.

### Brand Mark

- **Approved standard:** The bare A1 diagonal-cut shield implemented in [`SquireMark.tsx`](../apps/web/app/components/SquireMark.tsx) (`viewBox="0 0 100 100"`, three solid `currentColor` paths forming a crisp shield bisected by a diagonal slash).
- **Wordmark lockup:** Bare `SquireMark` paired with lowercase **`trusty squire.`** in `DM Sans` Bold (`700`, `-0.03em` tracking): `24px` icon + `24px` type on the landing header (`18px` in the footer); `21px` icon + `19px` type in the console sidebar.
- **Dark-surface knockout:** When placed over a dark avatar, badge, or high-contrast dark surface, pass `outlined` on `SquireMark` to apply the built-in `#FFFFFF` outer knockout stroke (`strokeWidth={14}`, `strokeLinejoin="round"`, `paintOrder="stroke"`) with `#111317` fill.
- **Strict exclusivity:** Never enclose `SquireMark` in a circle, pill, or square container, and never introduce retired brace marks or thin-stroke shields on new or migrated surfaces.

### Surface Modes & Migration Scope

Surface modes define the **design guidance** for how visual ambition scales to the visitor's task. Today, the daylight `DM Sans` + bare A1 `SquireMark` system ships on `/` (`landing.module.css`) and the migrated Console v4 routes (`/vault`, `/vault/activity`, `/vault/settings` via `console.module.css`). All other routes listed below are **migration targets** that currently inherit global styling (`globals.css`) and/or the legacy `Shield` component and must converge onto these daylight tokens when touched rather than extending legacy stylesheets:

- **Persuade:**
  - *Shipped daylight:* `/` ([`landing.module.css`](../apps/web/app/landing.module.css)). Full editorial clarity with one interactive focal artifact — the 2-state `LandingRail` demonstrating how auth and payment blockers move from the human to the agent — followed by concise MCP harness, SDK showcase, web-chore, benchmark ledger, and FAQ bands.
- **Operate:**
  - *Shipped daylight:* `/vault`, `/vault/activity`, `/vault/settings` ([`console.module.css`](../apps/web/app/vault/console.module.css), scoped via `CONSOLE_V4_ROUTES` in [`AppShell.tsx`](../apps/web/app/components/AppShell.tsx)). High-scanability daylight utility UI with a fixed left rail, hairline-ruled lists, explicit biometric gates, and zero decorative motion.
  - *Migration targets:* `/vault/card`, `/vault/new`, `/agents`, `/billing`, `/login`, `/install` (still uses legacy `Shield`), and the Vouchflow approval routes (`/vault/pay/[id]`, `/vault/fetch/[id]`, `/vault/mutate/[id]`, `/vault/mutate-card/[id]`).
- **Read:**
  - *Design guidance (all routes currently migration targets):* `/start` (still uses legacy `Shield` and inherits `globals.css`), `/services`, `/guides`, `/compare`, `/use-cases`, `/integrations`, `/blog`, `/privacy`, and `/terms`. Target comprehension-first documentation and reference pages with narrow reading measures (`60ch`–`68ch`), tabular specs, monospace install snippets, and daylight paper contrast.

**Key Characteristics:**
- Warm daylight paper canvas (`#FAFAFA`) with subtle stone rail (`#F3F3EF`) and crisp white surfaces (`#FFFFFF`).
- Monochrome ink chrome (`#141518`) paired with strict semantic hues: `Auth` cobalt (`#1D4ED8`), `Payment` green (`#15803D`), `Danger` crimson (`#B91C1C`), and `Warn` amber (`#B45309`).
- `DM Sans` (`--font-dm-sans`) for UI and editorial copy on shipped daylight routes; `--font-mono` strictly for machine values, commands, hosts, and code.
- Bare A1 `SquireMark` + lowercase `trusty squire.` lockup as the approved brand standard.
- Flat, hairline-ruled list architecture with security invariants (`30s` credential reveal auto-hide and best-effort clipboard clear, zero third-party console favicons, never-rendered CVV in saved-card detail views, strict nonce CSP) built into the component grammar.

## Colors

A disciplined daylight monochrome palette where ink carries all primary actions and navigation, and hue appears only to classify real custody states and operational domains.

### Primary

- **Charcoal Ink** (`#141518` · `--l-ink`, `--c-ink`): Primary text, active navigation badges, primary filled buttons, install copy chips, dark CLI/SDK code blocks, and toast banners. Hover fills step up to **Charcoal Hover** (`#26282E`).

### Semantic

- **Auth Cobalt** (`#1D4ED8` ink on `#EFF6FF` wash, `#BFDBFE` hairline border · `--l-auth-*`, `--c-auth-*`): Exclusively marks authentication operations, vaulted credential rows, and auth audit events.
- **Payment Green** (`#15803D` ink on `#ECFDF5` wash, `#BBF7D0` hairline border · `--l-pay-*`, `--c-pay-*`): Exclusively marks payment operations, saved payment cards, confirmed spend audit events, and active/connected/enrolled security states (`Connected`, `Passkey enrolled`, `Default · Active`, `Linked`).
- **Danger Crimson** (`#B91C1C` ink on `#FEF2F2` wash, `#FECACA` hairline border · `--c-danger-*`): Exclusively marks destructive controls (`Delete card`, `Delete account`), inline auth/verification alerts, blocked proxy hosts, and revoked/failed events.
- **Warn Amber** (`#B45309` ink on `#FFFBEB` wash, `#FDE68A` hairline border · `--c-warn-*`): Exclusively marks advisory warnings (`Rotate` stale credential badge, manual-check payment states, soft-deleted/stale audit dots).

### Neutral

- **Daylight Paper** (`#FAFAFA` · `--l-bg`, `--c-bg`): Primary viewport canvas across landing and migrated console routes.
- **Warm Rail** (`#F3F3EF` · `--c-rail-bg`): Left navigation sidebar plane in the migrated console.
- **Pure Surface** (`#FFFFFF` · `--l-surface`, `--c-surface`): Active nav item pill, secondary buttons, inline reveal strips, PM jump bar, empty states, showcase cards, and popover menus.
- **Muted Well** (`#F5F5F2` · `--l-surface-muted`, `--c-surface-muted`): Segmented toggle tracks, neutral status tags, inline code pills, service monograms, and secondary button hover fills.
- **Slate Secondary** (`#4B5260` · `--l-ink-secondary`, `--c-ink-secondary`): Subtitles, row metadata, inactive nav links, table headers, and explanatory copy.
- **Faint Meta** (`#6B7280`): Tertiary console metadata bridged for shared components.
- **Warm Hairline** (`#E4E4DE` · `--l-border`, `--c-border`): Structural row dividers, section rules, button outlines, and sidebar seam. Hover outlines tighten to **Border Hover** (`#CFCFC8`).
- **Subtle Hairline** (`#EFEFEA` · `--l-border-subtle`, `--c-border-subtle`): Low-contrast inner separators inside cards and actor headers.

### Named Rules

**The Strict Hue Rule.** Only four semantic hues exist in the system (`Auth` cobalt, `Payment` green, `Danger` crimson, `Warn` amber). Never invent purple, indigo, cyan, or decorative marketing gradients.

**The Monochrome Chrome Rule.** Buttons, active toggles, focus rings (`2px solid #141518`), and text selections (`#141518` fill, `#FAFAFA` text) stay strictly monochrome ink so semantic tags pop immediately when scanning a vault or audit log.

## Typography

**Display & UI Font:** `DM Sans` (`--font-dm-sans`, loaded via `next/font/google` in [`layout.tsx`](../apps/web/app/layout.tsx), fallback `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`) — active on `/` and the migrated console routes (`/vault`, `/vault/activity`, `/vault/settings`).
**Code & Machine Font:** `--font-mono` (loaded via `next/font/google` in [`layout.tsx`](../apps/web/app/layout.tsx), fallback `ui-monospace, SFMono-Regular, Menlo, Monaco, monospace`).

**Character:** `DM Sans` brings geometric clarity and crisp daylight legibility with `font-optical-sizing: auto` and tight negative display tracking (`-0.025em` to `-0.03em`). Monospace is reserved strictly for literal machine output — CLI commands, hostnames, `vault://` refs, SDK code, and revealed secrets.

### Hierarchy

- **Display / Landing Section Title** (`700`, `26px` desktop / `22px` mobile, `1.22` line-height, `-0.025em` tracking, `text-wrap: balance`): Major editorial headings on `/` (`.secTitle`).
- **Headline / Page Title** (`700`, `24px` desktop / `21px` mobile, `1.25` line-height, `-0.025em` tracking): Authenticated console headings (`.pageTitle`: `Vault`, `Activity`, `Connections & Settings`) and the `24px` landing wordmark (`-0.03em` tracking, `1.1` line-height; `19px` in console sidebar).
- **Card & Pillar Title** (`700`, `18px`, `1.25`–`1.3` line-height, `-0.02em` tracking): SDK showcase brands (`.showcaseBrand`, `1.25`) and architecture pillar headings (`.pillarTitle`, `1.3`).
- **Title / Block Heading** (`700`, `16px`, `1.35` line-height, `-0.015em` tracking): Console section headers (`.blockTitle`: `Payment Cards`, `Credentials`, `External Password Managers`), actor labels, and `600`-weight FAQ summaries (`1.4` line-height).
- **Row Title** (`600`, `14.5px`, `1.4` line-height, `0` tracking): Vault, activity, and settings row titles (`.rowTitle`).
- **Body & Section Lead** (`400`, `14.5px` console prose at `1.5` line-height via `.pageSub`; `15.5px` landing leads at `1.55` line-height via `.secLead`; `1.45` base line-height on `.page` and `.shell`): Primary copy. Constrain prose blocks to `58ch`–`68ch` max width with `text-wrap: pretty`.
- **Navigation & Controls** (`14px` `.navBtn` at `500` rest / `600` active, `1.4` line-height; `13.5px` `.btn` at `600`, `1.4` line-height; `13px` `.btnSm` at `600`, `1.4` line-height; `13.5px` `.toast` at `400`, `1.45` line-height).
- **Secondary Meta** (`400`–`500`, `13px`–`13.5px`, `1.4`–`1.45` line-height, `#4B5260`): Row subtitles (`.rowSub`, `13px` / `1.45`), timestamps, and top nav links (`13.5px` / `1.4`).
- **Label / Semantic Tag** (`600`, `12px`, `1.35` line-height): Console `.tag` (`0` tracking, `2px 8px` padding) and landing `.opTag` (`0.02em` tracking, `1px 7px` padding) for `Auth`, `Payment`, `Warn`, `Danger`, and `Muted` tags, plus tabular sidebar counters (`font-variant-numeric: tabular-nums`).
- **Code / Secret** (`400`–`500`, `--font-mono`): Landing install chip (`12.5px`, `1.4` line-height), inline host pills and revealed secret values (`12.5px`, `user-select: all`), CLI setup drawers (`12px`, `1.6` line-height), and SDK code blocks (`13px`, `1.6` line-height).

### Named Rules

**The Tabular Ledger Rule.** Every numeric counter, countdown timer (`30s` credential reveal meter), currency amount, and benchmark column uses `font-variant-numeric: tabular-nums` so numbers align cleanly and never jitter while ticking.

**The Machine-Only Mono Rule.** Use `--font-mono` exclusively for literal machine strings (commands, domains, `vault://` refs, field names, secrets, code). Never style prose headings or decorative eyebrows in monospace.

## Layout

Two disciplined spatial architectures keep marketing persuasion and operational vault management distinct while sharing the same daylight tokens.

### Persuade Layout (`/` — shipped daylight)

- **Container:** Centered single column, `max-width: 960px`, page padding `28px 24px 64px` desktop (`20px 16px 48px` at `<= 720px`).
- **Header:** Flex topbar (`margin-bottom: 28px`) pairing the bare A1 wordmark + tagline on the left with compact nav links (`16px` gap) and the dark install command button on the right.
- **Split Hero Rail:** 3-column grid (`minmax(0, 1fr) 24px minmax(0, 1fr)` desktop; `16px` center spine at `<= 720px`) separating Agent (left) and Human (right) across a `1.5px` (`2px` when powered) central spine.
- **Editorial Bands:** Separated by `1px solid #E4E4DE` top hairlines with `64px` top margin and `40px` top padding (`44px` / `28px` mobile). Multi-column grids step down cleanly at `<= 720px`: MCP harnesses `3 → 2` columns, SDK showcase `2 → 1`, architecture pillars `3 → 1`.

### Operate Layout (Migrated Console & Target Operate Routes)

- **Console Shell (`/vault`, `/vault/activity`, `/vault/settings` — shipped daylight):** 2-column desktop CSS grid (`236px minmax(0, 1fr)`): left `#F3F3EF` navigation sidebar with `1px solid #E4E4DE` right seam, and fluid `.main` column capped at `max-width: 920px` with `32px 40px 64px` padding.
- **Hairline List Model:** Content sections (`36px` bottom margin) render inside flat vertical lists separated by `1px solid #E4E4DE` borders (`14px 0` row padding). Nested reveal strips, setup drawers, inline alerts, and edit boxes indent `34px` on desktop to align visually with row copy past the `22px` service icon + `12px` gap.
- **Mobile Collapse (`<= 820px`):** Grid collapses to 1 column; sidebar turns into a compact top bar with a 2-column nav grid and inline `Sign out` button; `.main` padding tightens to `20px 16px 48px`; nested strips reset left indent to `0`; row actions wrap cleanly below row titles.
- **Vouchflow Approval Sheets (`/vault/pay/[id]`, `/vault/fetch/[id]`, `/vault/mutate/[id]`, `/vault/mutate-card/[id]` — migration target):** Rendered via [`ApprovalFrame.tsx`](../apps/web/app/components/ApprovalFrame.tsx) in standalone anonymous mode or chromeless `embed=sheet` mode inside an allowlisted host app. When a host iframe blocks WebAuthn passkeys or needs a signed-in web session, `ApprovalFrame` displays an inline banner with a `Continue in a new window` button; clicking that button opens a `480×720` Trusty Squire popup (or posts `approval.fallback` to the host if the popup is blocked), and while the popup is open the sheet polls every `2s` until settled.

### Read Layout (`/start`, `/services`, `/guides`, docs — migration target)

- Narrow single-column reading measure (`60ch`–`68ch`), `1px` hairline section breaks, high-contrast daylight ink on `#FAFAFA`, and copyable dark mono command blocks as these routes migrate off `globals.css`.

### Spacing Rhythm

Built on a `4px` base step (`4 / 8 / 12 / 16 / 24 / 32 / 40 / 64px`). Keep console controls compact (`6px`–`12px` internal gaps) and reserve `40px`–`64px` rhythm for major section boundaries.

## Elevation & Depth

Surfaces are **flat by default**. Depth is communicated through three subtle daylight paper tones (`#F3F3EF` rail → `#FAFAFA` canvas → `#FFFFFF` active surface) and crisp `1px solid #E4E4DE` hairlines rather than drop shadows or glassmorphism.

### Shadow Vocabulary

Only two restrained charcoal shadows exist in the daylight stylesheets:

- **Focal Intent Lift** (`box-shadow: 0 4px 12px rgba(20, 21, 24, 0.06)`): Applied exclusively to the user's focal prompt card on the landing rail alongside a `1.5px solid #141518` border.
- **Floating Popover** (`box-shadow: 0 8px 24px rgba(20, 21, 24, 0.1)`): Applied exclusively to elevated transient menus (such as the vault row `⋯` overflow popover).

### Named Rules

**The Flat-By-Default Rule.** Resting cards, vault rows, navigation rails, and inline drawers carry `box-shadow: none`. Never add ambient glows, colored halos, or card elevation shadows to static containers.

## Shapes

Crisp, technical corners that feel tailored to a developer ledger rather than soft consumer pills.

- **Micro (`4px`):** Inline code chips, focus outlines on text links.
- **Tag & Icon (`5px`):** Semantic tags (`Auth`, `Payment`, `Warn`, `Danger`, `Muted`), `22px` service icons, monochrome monograms, harness brand tiles.
- **Small Control (`6px`–`7px`):** Popover menu items (`6px`), showcase logos (`6px`), inline form inputs (`7px`), mobile sign-out button (`7px`).
- **Standard Control (`8px`):** Primary/secondary/danger buttons, sidebar nav items, install command chip, inline reveal/alert/edit boxes, dark CLI drawers, toast banners.
- **Container (`10px`–`12px`):** Rail cards, harness grid tiles, PM jump bar, empty-state boxes, overflow popovers (`10px`), SDK showcase cards (`12px`).
- **Pill (`999px`):** Landing 2-state segmented toggle, activity filter tabs, sidebar count badges, `8px`/`10px` status dots.
- **Border Grammar:** Solid `1px #E4E4DE` for structural seams; `1px #EFEFEA` for subtle inner partitions; `1.5px #141518` for the landing focal prompt; `1px dashed #C7C7BF` strictly for blocked human-wait cards in the landing "before" state.

## Components

### Buttons

Restrained, high-contrast rectangular controls (`8px` radius, `600` weight, `1.4` line-height: `13.5px` and `8px 14px` padding at default `.btn` size; `13px` and `6px 11px` padding in compact `.btnSm`).

- **Primary (`.btn.btnPrimary`):** Solid Charcoal Ink (`#141518`), white text (`#FFFFFF`). Hover lightens to `#26282E`. Reserved for the single focal action per view (`+ Add credential`, `Save`, `Approve`).
- **Secondary / Default (`.btn`):** Pure Surface (`#FFFFFF`), `#141518` text, `1px solid #E4E4DE` border. Hover fills `#F5F5F2` with `#CFCFC8` border. Used for `+ Add card`, `Show`, `Copy`, `Setup guide`, `Export`, and `Cancel`.
- **Danger (`.btn.btnDanger`, typically paired with `.btnSm`):** Pure Surface (`#FFFFFF`), crimson text (`#B91C1C`), `1px solid #FECACA` border. Hover washes `#FEF2F2`. Used for `Delete card` and `Delete account`.
- **Install Chip (`.install` on `/`):** Solid Charcoal Ink (`#141518`), `#FAFAFA` monospace text (`12.5px`, `1.4` line-height, `$ npx @trusty-squire/mcp connect`), `10px 14px` padding, subtle copy icon that swaps to `Copied` for `1400ms` via `aria-live="polite"`.
- **Focus & Disabled:** `2px solid #141518` focus ring with `2px` offset (`3px` on install chip); disabled state drops to `opacity: 0.55` with default cursor.

### Semantic Tags & Filter Pills

- **Semantic Tags (`5px` radius, `12px` `600` weight, `1.35` line-height):** Strict 3-token sets (`bg` + `ink` + `1px` `border`) for `Auth` (cobalt), `Payment` (green), `Warn` (amber), `Danger` (crimson), and `Muted` (neutral stone). Console `.tag` uses `2px 8px` padding with `0` tracking; landing `.opTag` uses `1px 7px` padding with `0.02em` tracking.
- **Filter Tabs (`.ftab`, `999px` radius, `6px 13px` padding, `13px`):** White surface with `#4B5260` ink at rest; solid `#141518` fill with `#FFFFFF` ink when active (`All`, `Auth`, `Payment` on Activity).
- **2-State Segmented Toggle (`.toggle` on `/`):** `#F5F5F2` pill track (`3px` padding, `1px solid #E4E4DE`) containing transparent `13.5px` buttons; active segment switches to solid `#141518` pill with `#FFFFFF` text (`200ms ease`).

### Vault Rows (Cards & Credentials)

Flat hairline-ruled rows (`14px 0` padding, `1px solid #E4E4DE` dividers) with zero card chrome.

- **Payment Card Row:** Leads with a green `Payment` tag, brand + masked `•••• last4` title button, muted label tag, completed-spend attribution subtitle (formatted with currency-aware `Intl.NumberFormat`), and a `⋯` overflow menu (`View details`, `Rename card`, `Delete card`).
  - **Expand vs. Reveal:** Clicking the card title or `View details` expands [`CardDetails`](../apps/web/app/components/CardDetails.tsx) inline showing **masked** particulars (`•••• •••• •••• last4` + added date) with an explicit `reveal` button. Clicking **`reveal`** runs the local WebAuthn PRF passkey ceremony to decrypt and display PAN, cardholder name, expiry, and billing address (and toggles to `hide`).
  - **CVV boundary:** In the saved-card detail view (`CardDetails`), CVV is discarded at decrypt time and never rendered in the DOM or component state — owner included ([`SECURITY.md`](../SECURITY.md#client-encrypted-card-data)). By contrast, the card-add form ([`CardEntry.tsx`](../apps/web/app/components/CardEntry.tsx)) and the authorized card-edit approval form (`/vault/mutate-card/[id]`) legitimately include a CVV form input so cards can be sealed or re-encrypted with a valid CVV (never shown as plain text outside the form field).
  - **Deletion:** Deleting a card requires inline confirmation + a live Vouchflow passkey ceremony (`deleteCardWithVouchflow`).
- **Credential Row:** Leads with a `22px` inline brand icon (`ConsoleServiceIcon` for Shopify, Stripe, Google, Cloudflare, GitHub) or a `22px` monochrome monogram tile (`#F5F5F2` fill, `1px solid #E4E4DE`, bold uppercase initial) — **never** fetches third-party favicons so vaulted domain names never leak over the network. Displays service name (`14.5px`, `600`, `1.4` line-height), cobalt `Auth` tag, optional muted label tag, amber `Rotate` tag when stale, inline mono host chip + usage count + relative last-used time, and right-aligned `Show`, `Copy`, and `⋯` (`Edit credential`, `Rotate secret`, `Check health`, `Delete`) actions.

### Credential Inline 30s Reveal Strip & Auto-Clear Clipboard

Implemented specifically for the **console credential row `Show` and `Copy` flow** ([`vault/page.tsx`](../apps/web/app/vault/page.tsx) + [`lib/console.ts`](../apps/web/app/lib/console.ts)):

- **Biometric Gate:** Every primary `Show` or `Copy` click runs a fresh live Vouchflow fetch-approval ceremony (`/v1/vault/fetch-approvals` → `ceremony` → WebAuthn passkey sign → `approve` → single-use decrypt + audit log). Unenrolled browsers surface an inline crimson `.inlineAlert` linking directly to `/vault/settings#biometric-approval`.
- **30s Reveal Strip:** White surface (`#FFFFFF`), `1px solid #E4E4DE`, `8px` radius, `10px 12px` padding, `34px` left indent on desktop (`0` mobile). Renders field names and `user-select: all` values in `12.5px` mono alongside a live `tabular-nums` countdown (`REVEAL_TIMEOUT_SECONDS = 30`). Uses an elapsed-time deadline checked every `250ms` and on `visibilitychange` so background tab throttling can never extend credential visibility past `30s`.
- **30s Best-Effort Auto-Clear Clipboard:** `copySecretWithAutoClear` uses memoized `ClipboardItem` promise registration (preserving Safari/Firefox transient activation) and schedules a module-scoped `30s` best-effort clipboard wipe (`CLIPBOARD_CLEAR_MS = 30_000`) that survives navigation. If a browser expires activation after Face ID, the credential row opens the `30s` reveal strip with an explicit one-tap `Copy now` button.

### Vouchflow Biometric Approval Sheets

- **Routes:** `/vault/pay/[id]`, `/vault/fetch/[id]`, `/vault/mutate/[id]`, and `/vault/mutate-card/[id]` (rendered via [`ApprovalFrame.tsx`](../apps/web/app/components/ApprovalFrame.tsx); currently migration targets for daylight styling).
- **Auth & Ceremony Behavior:** Approval links can open directly from Telegram or inside an allowlisted host app's `embed=sheet` iframe. Signing an approval is anchored to the owning account's registered Vouchflow passkey (`device_token`), with single-use consumption preventing replay. Specific operations — such as JIT card binding or denying a payment approval on `/vault/pay/[id]`, editing a card on `/vault/mutate-card/[id]`, or recovering a `401` — can still require a signed-in Trusty Squire web session.
- **Embed Fallback:** When an embedded sheet cannot run passkeys or requires web sign-in, `ApprovalFrame` reveals an inline status banner with a **`Continue in a new window`** button. Clicking that button opens a `480×720` popup (or sends `approval.fallback` to the host if the popup is blocked), and while open the sheet polls every `2s` to report the final decision back to the host.

### External Password Manager Quick-Jump Bar & Host-Local Setup Guides

- **Vault Jump Bar (`.pmBar`):** Compact white container (`10px` radius, `13px 16px` padding, `1px solid #E4E4DE`) above the credentials list offering quick-jump chips (`8px` radius, `#F5F5F2` fill, inline `16px` brand SVGs) to `/vault/settings?pm=...` for `1Password`, `Bitwarden`, and `Google Passwords`.
- **Settings PM Section ([`vault/settings/page.tsx`](../apps/web/app/vault/settings/page.tsx)):** Lists **`Squire Vault`** (`Default · Active`, green tag — routes `vault://` refs and holds all passkey-sealed payment cards) alongside expandable dark CLI drawers (`.cliBlock`, `#141518` fill, `#FAFAFA` `12px` mono at `1.6` line-height, `#9CA3AF` comments, `#86EFAC` checkmarks) with zero cloud mirroring:
  - **`1Password` (`op://`) and `Bitwarden` (`bw://`):** In this checkout, the host-local broker (`apps/mcp/src/bot/vault/`) **already registers both `1password` and `bitwarden` `VaultProvider` adapters** via `VaultProviderRouter`. The currently shipped Settings page UI copy still renders the muted status tag **`Host CLI · Not yet in broker`** and setup-drawer notes describing direct `op://` / `bw://` routing as pending — treat that label as shipped UI copy awaiting a copy sync, not as an absence of broker provider support.
  - **`Google Password Manager`:** Displays the muted tag **`Chrome profile autofill`**, explaining accurately that Google Passwords has no public read API and works via browser autofill when the broker attaches to a signed-in Chrome profile.

### Navigation, Activity Stream & Toasts

- **Console Sidebar:** `236px` `#F3F3EF` rail with bare A1 wordmark, three top-level destinations (`Vault`, `Activity`, `Connections & Settings`) using white active pills (`14px` `600`, `1.4` line-height, `10px 12px` padding) + live `tabular-nums` count badges (inverted `#141518` pill when active), and a bottom account footer with `Agents`, `Services`, optional `Billing`, and `Sign out`.
- **Activity Audit Stream:** Hairline rows led by `8px` circular semantic dots (`#1D4ED8` auth, `#15803D` payment, `#B45309` warn, `#B91C1C` danger/blocked, `#4B5260` neutral), filterable by `All`, `Auth`, and `Payment`, with cursor pagination (`Load older`).
- **Toast Banner (`.toast`):** Dark Charcoal Ink (`#141518`), white text (`13.5px`, `400`, `1.45` line-height), `8px` radius, `12px 16px` padding, `role="status"` + `aria-live="polite"`. Soft-deleted credentials surface an `8s` toast with an inline `Undo` restore button.

### Landing Rail & Motion

- **Operate Motion:** Strictly utilitarian — `150ms–160ms ease` on hover/border/background changes only. No page-load stagger, no bouncy springs.
- **Persuade Motion (`LandingRail`):** `200ms–320ms ease` for toggle and spine emphasis; `420ms cubic-bezier(0.16, 1, 0.3, 1)` for bare A1 shield attachment; `640ms cubic-bezier(0.16, 1, 0.3, 1)` synchronous FLIP `translate3d` as Auth and Payment cards cross from Human to Agent.
- **Reduced Motion:** `@media (prefers-reduced-motion: reduce)` collapses all rail transitions to `1ms` with `0ms` delay and snaps `LandingRail` directly to its settled state without timers or FLIP animation.

## Do's and Don'ts

### Do:

- **Do** read [`VISION.md`](../VISION.md) before designing any new surface so every control honors the asymmetric custody boundary (automated use/add; Vouchflow biometric spend/read/edit/delete).
- **Do** use the bare A1 [`SquireMark`](../apps/web/app/components/SquireMark.tsx) component (`currentColor`, `outlined` only over dark backdrops) with lowercase `trusty squire.` as the brand lockup on all daylight and newly migrated routes.
- **Do** keep all chrome monochrome (`#141518`, `#4B5260`, `#FAFAFA`, `#F3F3EF`, `#FFFFFF`, `#E4E4DE`) and restrict color strictly to the four semantic roles (`Auth` cobalt, `Payment` green, `Danger` crimson, `Warn` amber).
- **Do** use `DM Sans` (`--font-dm-sans`) for UI/prose and `--font-mono` strictly for machine values, with `font-variant-numeric: tabular-nums` on every counter, timer, and financial/benchmark figure.
- **Do** enforce the `30s` elapsed-time reveal countdown (with `visibilitychange` sync) and `30s` module-scoped best-effort clipboard auto-clear on the console credential `Show` and `Copy` flow.
- **Do** render known service icons inline (`ConsoleServiceIcon`) with a monochrome monogram fallback so the console never leaks vaulted hostnames to external favicon services.
- **Do** preserve the strict per-request nonce Content Security Policy in [`apps/web/proxy.ts`](../apps/web/proxy.ts) (`script-src 'self' 'nonce-<nonce>' 'strict-dynamic'`, `object-src 'none'`, `frame-ancestors 'none'` everywhere except allowlisted `embed=sheet` approval routes).
- **Do** keep external password manager messaging accurate about zero cloud mirroring and distinguish host-local broker support (`squire`, `1password`, `bitwarden`) from browser-profile autofill (`Google Password Manager`).

### Don't:

- **Don't** introduce dark-theme backgrounds, ambient radial glows, neon indigo/purple accents, or glossy card shadows on daylight surfaces or newly migrated routes.
- **Don't** wrap `SquireMark` in a circle, square badge, or glow, and don't add retired brace marks or legacy `Shield` SVGs to new or migrated routes.
- **Don't** render, store in React state, or offer a reveal toggle for card CVV in the saved-card detail view (`CardDetails`) — owner included ([`SECURITY.md`](../SECURITY.md#client-encrypted-card-data)).
- **Don't** bypass Vouchflow passkey verification on credential `Show`/`Copy`, edit, delete, or spend actions, or reuse an already-revealed credential for a fresh primary `Copy`.
- **Don't** add inline `<script>` tags, external font/icon CDNs, or broad `frame-ancestors` relaxations that weaken the CSP in [`apps/web/proxy.ts`](../apps/web/proxy.ts).
- **Don't** claim unsupported cloud-syncing of external password managers or removed OS-native bridges (such as OS-keychain adapters or macOS Messages SMS bridges) in UI copy.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-05-30 | Initial web design system created | Established token-based CSS architecture (dropped unused Tailwind utilities) and hairline-ruled vault list pattern. |
| 2026-05-31 | Editorial landing & `/start` install surface | Replaced zig-zag marketing cards with a flat editorial landing, copyable CLI install chip, and dedicated `/start` onboarding route. |
| 2026-12-11 | Daylight v3 landing & bare A1 `SquireMark` (PR #1244) | Replaced the prior dark theme on `/` with the daylight `#FAFAFA` / `DM Sans` system, approved bare A1 diagonal-cut shield logo, `Auth` cobalt + `Payment` green semantic grammar, and interactive `LandingRail` aligned to `VISION.md`. |
| 2026-12-11 | Console v4 daylight redesign & strict CSP (PR #1245) | Shipped daylight `#F3F3EF` rail + `#FAFAFA` console across `/vault`, `/vault/activity`, and `/vault/settings`, added Vouchflow-gated `30s` credential reveal/clipboard auto-clear, inline privacy-preserving service icons, host-local PM guides, and per-request nonce CSP. |
| 2026-12-11 | Authoritative `DESIGN.md` rewrite via `impeccable` | Rebuilt `docs/DESIGN.md` from live CSS/TSX tokens in official `DESIGN.md` format, grounded in `VISION.md`, explicitly scoped shipped daylight routes vs. migration targets, and linked both authorities in `AGENTS.md`, `apps/web/AGENTS.md`, and `CLAUDE.md`. |
