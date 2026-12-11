import { Buffer } from "node:buffer";
import { browserUsePaintOrder } from "./browser-use-paint-order.js";
import type { InteractiveElement } from "./driver/types.js";

export interface BrowserUseListenerScanStatus {
  complete: boolean;
  truncated: boolean;
  failed: boolean;
  retained: number;
  total: number;
  cap: number;
  errors: Array<{
    framePath: string | null;
    url: string;
    message: string;
  }>;
}

export interface BrowserUseCapture {
  root: BrowserUseNode;
  elements: InteractiveElement[];
  nodeElements: Map<string, InteractiveElement>;
  /** Exact DOM owner for a visually hidden input activated through one visible label. */
  actionProxyNodeIds?: Map<string, string>;
  moreAbove: boolean;
  moreBelow: boolean;
  /** Closed-shadow/iframe/frame-set structural signature (delta change hash). */
  dynamics: string;
  omissions: Array<{
    kind:
      | "frame_binding_failed"
      | "frame_accessibility_failed"
      | "frame_attach_failed"
      | "listener_scan_truncated"
      | "listener_scan_failed";
    framePath: string | null;
    url: string;
    /** Identity of the iframe element that was not read, when resolvable. */
    source?: { src: string | null; id: string | null; name: string | null; title: string | null };
    /** Structured coverage details when listener discovery was truncated or errored. */
    listenerScan?: {
      status: "truncated" | "failed";
      retained: number;
      total?: number;
      cap?: number;
      error?: string;
    };
  }>;
  /** Structured listener discovery status so truncated/failed scans differ from empty results. */
  listenerScan?: BrowserUseListenerScanStatus;
  /** Bounded structural headings (h1-h6 / role="heading") extracted in AX observation. */
  headings?: Array<{ level: number; text: string; framePath?: string }>;
  /** Bounded live-region and validation notices. Always empty when `restricted: true`. */
  notices?: Array<{ role: string; text: string; live?: string; framePath?: string }>;
  /** True when per-field or total byte limits truncated observation output. */
  truncated?: boolean;
  /** True when observation ran in restricted pre-reveal mode (values, live notices, raw text stripped). */
  restricted?: boolean;
}
/**
 * TypeScript port of browser-use 0.13.10's DOMTreeSerializer.
 * Oracle: scripts/capture-browser-use.py; fixtures/browser-use/*.txt.
 * Upstream: https://github.com/browser-use/browser-use (MIT).
 * Identity is supplied by the caller; all rendering retains DOM order.
 */
export interface DOMBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface BrowserUseNode {
  id: string;
  nodeType: number;
  nodeName: string;
  value: string;
  attributes: Record<string, string>;
  visible: boolean;
  rendered?: boolean;
  snapshot: boolean;
  bounds: DOMBounds | null;
  cursor: string | null;
  paintOrder?: number | null;
  computedStyles?: Record<string, string> | null;
  scrollable: boolean;
  /** A vertical scroll box in a live capture, addressable like other controls. */
  scrollTarget?: boolean;
  showScroll: boolean;
  scrollText: string;
  clickListener: boolean;
  /**
   * Production action ownership resolved by the capture adapter. `undefined`
   * keeps the pinned canonical predicate for generated fixtures; a boolean is
   * authoritative for live Squire projections so full DOM and query share one
   * action inventory.
   */
  actionOwned?: boolean;
  formAssociated?: boolean;
  axRole: string | null;
  axProperties: Array<{ name: string; value: unknown }>;
  /** Chrome's own `ignored` verdict for this node's AX representation. */
  axIgnored?: boolean;
  axChildIds: unknown[] | null;
  shadowType: string | null;
  hiddenElements: Array<{
    tag: string;
    text: string;
    pages: number | string;
    interactive?: boolean;
  }>;
  hiddenContent: boolean;
  children: BrowserUseNode[];
  contentDocument: BrowserUseNode | null;
}
interface Simplified {
  original: BrowserUseNode;
  children: Simplified[];
  excluded: boolean;
  interactive: boolean;
  shadowHost: boolean;
  compound: string;
  isNew: boolean;
  code?: string;
  codeActions?: boolean;
  verbatim?: boolean;
}
/**
 * Structural signature of the parts of the tree the canonical DOM string does
 * not render: iframe/frame presence, src and geometry, and every shadow root
 * (open AND closed) with its host geometry and immediate child tags. A challenge
 * widget that swaps its closed-shadow contents or replaces an iframe while the
 * surrounding text stays byte-identical must never be reported as unchanged
 * (docs/observation-model.md §4.1). Pure; bounded by the tree's own size.
 */
export function browserUseDynamicsSignature(root: BrowserUseNode): string {
  const parts: string[] = [];
  const geo = (b: DOMBounds | null): string =>
    b
      ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)}`
      : "none";
  const digest = (node: BrowserUseNode, depth: number): string => {
    const tags: string[] = [];
    const walk = (n: BrowserUseNode, d: number): void => {
      if (d < 0) return;
      for (const child of n.children) {
        if (child.nodeType === 1) tags.push(child.nodeName.toLowerCase());
        walk(child, d - 1);
      }
    };
    walk(node, depth);
    return tags.sort().join(",") || "leaf";
  };
  const visit = (node: BrowserUseNode, hostBounds: DOMBounds | null): void => {
    const t = node.nodeName.toLowerCase();
    if (node.nodeType === 1 && (t === "iframe" || t === "frame")) {
      parts.push(
        `frame\u001f${t}\u001f${node.attributes.src ?? ""}\u001f${geo(node.bounds)}\u001f${
          node.contentDocument === null ? "nodoc" : digest(node.contentDocument, 1)
        }`,
      );
    }
    if (node.nodeType === 11 && node.shadowType !== null) {
      parts.push(
        `shadow\u001f${node.shadowType.toLowerCase()}\u001f${geo(hostBounds ?? node.bounds)}\u001f${digest(node, 1)}`,
      );
    }
    const childHost = node.bounds ?? hostBounds;
    for (const child of node.children) visit(child, childHost);
    if (node.contentDocument !== null) visit(node.contentDocument, node.bounds);
  };
  visit(root, null);
  return parts.sort().join("\u0000") || "empty";
}

export const DEFAULT_CONTAINMENT_THRESHOLD = 0.99;
const DISABLED = new Set(["style", "script", "head", "meta", "link", "title"]);
const SVG = new Set([
  "path",
  "rect",
  "g",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "use",
  "defs",
  "clipPath",
  "mask",
  "pattern",
  "image",
  "text",
  "tspan",
]);
const ATTRIBUTES = new Set([
  "title",
  "type",
  "checked",
  "id",
  "name",
  "role",
  "value",
  "placeholder",
  "data-date-format",
  "alt",
  "aria-label",
  "aria-expanded",
  "data-state",
  "aria-checked",
  "aria-valuemin",
  "aria-valuemax",
  "aria-valuenow",
  "aria-placeholder",
  "pattern",
  "min",
  "max",
  "minlength",
  "maxlength",
  "step",
  "accept",
  "multiple",
  "inputmode",
  "autocomplete",
  "aria-autocomplete",
  "list",
  "data-mask",
  "data-inputmask",
  "data-datepicker",
  "format",
  "expected_format",
  "contenteditable",
  "pseudo",
  "selected",
  "expanded",
  "pressed",
  "disabled",
  "invalid",
  "invalid-source",
  "card-validity-source",
  "card-empty",
  "card-complete",
  "card-valid",
  "valuemin",
  "valuemax",
  "valuenow",
  "keyshortcuts",
  "haspopup",
  "multiselectable",
  "required",
  "valuetext",
  "level",
  "busy",
  "live",
  "ax_name",
]);
const tag = (n: BrowserUseNode): string => (n.nodeType === 1 ? n.nodeName.toLowerCase() : "");
const formTags = new Set(["input", "select", "textarea"]);
const broadContextTags = new Set([
  "article",
  "aside",
  "body",
  "footer",
  "header",
  "html",
  "main",
  "nav",
  "section",
]);
const interactiveRoles = new Set([
  "button",
  "link",
  "menuitem",
  "option",
  "radio",
  "checkbox",
  "tab",
  "textbox",
  "combobox",
  "slider",
  "spinbutton",
  "search",
  "searchbox",
  "row",
  "cell",
  "gridcell",
]);
const customInteractiveRoles = new Set(
  [...interactiveRoles].filter((role) => !["row", "cell", "gridcell", "search"].includes(role)),
);
const cap = (s: string, n = 100): string =>
  Array.from(s).length <= n ? s : Array.from(s).slice(0, n).join("") + "...";
const pyString = (v: unknown): string =>
  v === null ? "None" : typeof v === "boolean" ? (v ? "True" : "False") : String(v);

/**
 * Chrome's own accessibility description of an operable control (C1),
 * resolved structurally instead of by role name. A node is operable when the
 * AX tree presents it as unignored, not hidden, and focusable (or disabled —
 * still a widget the tree announces) AND it has no operable descendant: the
 * INNERMOST operable node is the control, its container is not. Whether "this
 * node is not the click target, its children are" is a property of the TREE,
 * which Chrome already gives us (children, contentDocument) — not of a role
 * name. Composite-widget containers (radiogroup, menu, tablist, tree, grid,
 * toolbar…) fall out because their items/tabs/cells are emitted individually;
 * document/page surfaces fall out because their content is; a collapsed
 * combobox with no operable children, an unfamiliar role, and a focusable
 * `<img tabindex="0">` acting as a button all come through. CSS presentation
 * such as `opacity:0` behind a styled label (Oura's payment-method chooser)
 * must not remove a control from the observation. The browser's AX verdict
 * decides what counts as a control — there is no role-name set anywhere in
 * this predicate.
 */
export function browserUseAxOperable(n: BrowserUseNode): boolean {
  return axSelfOperable(n) && !hasOperableAxDescendant(n);
}

/** The AX verdict for a single node, without the descendant check. */
function axSelfOperable(n: Pick<BrowserUseNode, "axRole" | "axProperties" | "axIgnored">): boolean {
  return (
    n.axRole !== null &&
    n.axIgnored !== true &&
    !n.axProperties.some((p) => p.name === "hidden" && p.value) &&
    (n.axProperties.some((p) => p.name === "focusable" && p.value === true) ||
      n.axProperties.some((p) => p.name === "disabled" && p.value === true))
  );
}

const operableDescendantCache = new WeakMap<BrowserUseNode, boolean>();

/**
 * Whether any AX-backed descendant of `n` would itself count as operable.
 * Frame documents count through `contentDocument` (a frame's fields make the
 * frame host a container, not a control); shadow-root children are ordinary
 * `children`. Memoized per node — capture node objects are immutable
 * projections of one snapshot, so a WeakMap is safe to share across captures.
 */
function hasOperableAxDescendant(n: BrowserUseNode): boolean {
  const cached = operableDescendantCache.get(n);
  if (cached !== undefined) return cached;
  // Set before recursing: the DOM/AX projection is acyclic, and the
  // placeholder makes a malformed tree fail closed (no emission) not loop.
  operableDescendantCache.set(n, false);
  let found = false;
  const children = n.contentDocument ? [...n.children, n.contentDocument] : n.children;
  for (const child of children) {
    if (axSelfOperable(child) || hasOperableAxDescendant(child)) {
      found = true;
      break;
    }
  }
  operableDescendantCache.set(n, found);
  return found;
}

export function browserUseInteractive(n: BrowserUseNode, canonical = false): boolean {
  const t = tag(n),
    a = n.attributes;
  if (n.nodeType !== 1 || t === "html" || t === "body") return false;
  if (!canonical && n.actionOwned !== undefined) return n.actionOwned;
  // Production action authority comes only from executable/semantic evidence.
  // Keep the pinned browser-use predicate available under `canonical`, but do
  // not let presentation (pointer cursor, icon geometry, search-like classes,
  // or focusability alone) manufacture an operator target.
  if (!canonical) {
    if ("inert" in a || n.axProperties.some((p) => p.name === "hidden" && p.value)) return false;
    if (t === "label" && a.for) return false;
    const native =
      ["button", "select", "textarea", "details", "summary", "option", "optgroup"].includes(t) ||
      (t === "a" && "href" in a) ||
      (t === "input" && (a.type ?? "").toLowerCase() !== "hidden");
    return (
      native ||
      n.clickListener ||
      n.formAssociated === true ||
      [
        "onclick",
        "onmousedown",
        "onmouseup",
        "onpointerdown",
        "onpointerup",
        "onkeydown",
        "onkeyup",
      ].some((key) => key in a) ||
      ["command", "commandfor", "popovertarget"].some((key) => key in a) ||
      customInteractiveRoles.has(a.role ?? "") ||
      // The AX conjunct reuses browserUseAxOperable's verdict (unignored, not
      // hidden, focusable-or-disabled, no operable descendant), so a node the
      // browser presents as operable (treeitem, menuitemcheckbox,
      // ToggleButton…) is not re-filtered here by an allow-list two lines
      // later. The authored-attribute allow-list is a deliberate supplement,
      // not a contradiction: it reaches mouse-operable widgets whose role the
      // author declared but which Chrome marks non-focusable (invisible to
      // keyboard operation and therefore outside the AX charter).
      browserUseAxOperable(n) ||
      n.axRole === "listbox" ||
      n.axProperties.some((p) => ["editable", "settable"].includes(p.name) && p.value === true)
    );
  }
  if (n.clickListener) return true;
  if (
    (t === "iframe" || t === "frame") &&
    n.bounds &&
    n.bounds.width > 100 &&
    n.bounds.height > 100
  )
    return true;
  const hasForm = (node: BrowserUseNode, depth: number): boolean =>
    depth > 0 &&
    node.children.some((c) => c.nodeType === 1 && (formTags.has(tag(c)) || hasForm(c, depth - 1)));
  if (t === "label" && a.for) return false;
  if ((t === "label" || t === "span") && hasForm(n, 2)) return true;
  const search = [
    "search",
    "magnify",
    "glass",
    "lookup",
    "find",
    "query",
    "search-icon",
    "search-btn",
    "search-button",
    "searchbox",
  ];
  if (
    [
      a.class ?? "",
      a.id ?? "",
      ...Object.entries(a)
        .filter(([k]) => k.startsWith("data-"))
        .map(([, v]) => v),
    ].some((v) => search.some((s) => v.toLowerCase().includes(s)))
  )
    return true;
  for (const p of n.axProperties) {
    if (["disabled", "hidden"].includes(p.name) && p.value) return false;
    if (
      ["focusable", "editable", "settable", "required", "autocomplete", "keyshortcuts"].includes(
        p.name,
      ) &&
      p.value
    )
      return true;
    if (["checked", "expanded", "pressed", "selected"].includes(p.name)) return true;
  }
  if (
    [
      "button",
      "input",
      "select",
      "textarea",
      "a",
      "details",
      "summary",
      "option",
      "optgroup",
    ].includes(t)
  )
    return true;
  if (
    ["onclick", "onmousedown", "onmouseup", "onkeydown", "onkeyup", "tabindex"].some((k) => k in a)
  )
    return true;
  if (
    interactiveRoles.has(a.role ?? "") ||
    interactiveRoles.has(n.axRole ?? "") ||
    n.axRole === "listbox"
  )
    return true;
  if (
    n.bounds &&
    n.bounds.width >= 10 &&
    n.bounds.width <= 50 &&
    n.bounds.height >= 10 &&
    n.bounds.height <= 50 &&
    ["class", "role", "onclick", "data-action", "aria-label"].some((k) => k in a)
  )
    return true;
  return n.cursor === "pointer";
}
export function browserUseLocalContextContainer(
  n: BrowserUseNode,
  hasActionableDescendant: boolean,
): boolean {
  const t = tag(n);
  return (
    ["tr", "li", "fieldset", "label"].includes(t) ||
    n.attributes.role === "row" ||
    (hasActionableDescendant && !broadContextTags.has(t))
  );
}
export function browserUseBoundedContextText(n: BrowserUseNode, limit: number): string | null {
  const characters: string[] = [];
  let textStarted = false,
    pendingSpace = false,
    traversed = 0;
  const append = (character: string): boolean => {
    if (++traversed > limit) return false;
    if (/\s/.test(character)) {
      pendingSpace ||= textStarted;
      return true;
    }
    if (pendingSpace) {
      characters.push(" ");
      pendingSpace = false;
    }
    characters.push(character);
    textStarted = true;
    return characters.length <= limit;
  };
  const rendered = (current: BrowserUseNode): boolean => {
    if (![1, 3].includes(current.nodeType)) return true;
    const styles = current.computedStyles;
    return (
      current.snapshot &&
      !DISABLED.has(tag(current)) &&
      styles?.display !== "none" &&
      styles?.visibility !== "hidden" &&
      !(Number(styles?.opacity ?? "1") <= 0)
    );
  };
  const visit = (current: BrowserUseNode): boolean => {
    if (!rendered(current)) return true;
    if (current.nodeType === 3) {
      for (const character of current.value) if (!append(character)) return false;
      return true;
    }
    let sawChild = false;
    for (const child of current.children) {
      if (!rendered(child)) continue;
      if (sawChild && textStarted) pendingSpace = true;
      sawChild = true;
      if (!visit(child)) return false;
    }
    return true;
  };
  return visit(n) ? characters.join("") : null;
}
export function browserUseBoundedRawText(n: BrowserUseNode, limit: number): string {
  const characters: string[] = [];
  const visit = (current: BrowserUseNode): boolean => {
    if (current.nodeType === 3) {
      for (const character of current.value) {
        if (characters.length === limit) return false;
        characters.push(character);
      }
      return true;
    }
    for (const child of current.children) if (!visit(child)) return false;
    return true;
  };
  return visit(n) ? characters.join("") : characters.join("") + "...";
}
export function browserUseOrderedHeadingContext<T>(
  children: readonly T[],
  enclosing: string,
  heading: (node: T) => string | null,
  visit: (node: T, context: string) => string | null,
): string | null {
  let context = enclosing,
    lastHeading: string | null = null;
  for (const child of children) {
    const directHeading = heading(child);
    const nestedHeading = visit(child, directHeading || context);
    if (nestedHeading) {
      context = nestedHeading;
      lastHeading = nestedHeading;
    }
  }
  return lastHeading;
}
function propagates(n: BrowserUseNode): boolean {
  const t = tag(n),
    r = n.attributes.role;
  return (
    t === "a" ||
    t === "button" ||
    ((t === "div" || t === "span") && (r === "button" || r === "combobox")) ||
    (t === "input" && r === "combobox")
  );
}
export function browserUseContained(child: DOMBounds, parent: DOMBounds): boolean {
  const area = child.width * child.height;
  return (
    area > 0 &&
    (Math.max(
      0,
      Math.min(child.x + child.width, parent.x + parent.width) - Math.max(child.x, parent.x),
    ) *
      Math.max(
        0,
        Math.min(child.y + child.height, parent.y + parent.height) - Math.max(child.y, parent.y),
      )) /
      area >=
      DEFAULT_CONTAINMENT_THRESHOLD
  );
}
function exclude(n: BrowserUseNode, bounds: DOMBounds): boolean {
  const t = tag(n),
    a = n.attributes;
  return (
    n.nodeType !== 3 &&
    n.bounds !== null &&
    browserUseContained(n.bounds, bounds) &&
    !["input", "select", "textarea", "label"].includes(t) &&
    !propagates(n) &&
    !("onclick" in a) &&
    !(a["aria-label"] ?? "").trim() &&
    !["button", "link", "checkbox", "radio", "tab", "menuitem", "option"].includes(a.role ?? "")
  );
}
function attributes(n: BrowserUseNode, localState = false): string {
  const a: Record<string, string> = {};
  for (const [k, v] of Object.entries(n.attributes))
    if (
      (ATTRIBUTES.has(k) || (localState && ["aria-pressed", "aria-selected"].includes(k))) &&
      v.trim()
    )
      a[k] = v.trim();
  const t = tag(n),
    type = (n.attributes.type ?? "").toLowerCase();
  const formats: Record<string, string> = {
    date: "YYYY-MM-DD",
    time: "HH:MM",
    "datetime-local": "YYYY-MM-DDTHH:MM",
    month: "YYYY-MM",
    week: "YYYY-W##",
  };
  if (t === "input") {
    if (formats[type]) a.format = formats[type]!;
    if (!("placeholder" in a)) {
      if (formats[type]) a.placeholder = formats[type]!;
      else if (type === "tel" && !a.pattern) a.placeholder = "123-456-7890";
      else if (type === "text" || !type) {
        const attrs = n.attributes;
        if ("uib-datepicker-popup" in attrs) {
          if (attrs["uib-datepicker-popup"])
            a.expected_format = a.format = attrs["uib-datepicker-popup"]!;
        } else if (
          ["datepicker", "datetimepicker", "daterangepicker"].some((s) =>
            (attrs.class ?? "").toLowerCase().includes(s),
          ) ||
          "data-datepicker" in attrs
        )
          a.placeholder = a.format = attrs["data-date-format"] || "mm/dd/yyyy";
      }
    }
  }
  const password = t === "input" && type === "password";
  for (const p of n.axProperties)
    if (
      ATTRIBUTES.has(p.name) &&
      p.value !== null &&
      !(password && ["value", "valuetext"].includes(p.name))
    ) {
      const v = typeof p.value === "boolean" ? String(p.value) : pyString(p.value).trim();
      if (v) a[p.name] = v;
    }
  if (formTags.has(t)) {
    if (password) delete a.value;
    else
      for (const p of n.axProperties)
        if (["valuetext", "value"].includes(p.name) && p.value && pyString(p.value).trim()) {
          a.value = pyString(p.value).trim();
          break;
        }
  }
  const seen = new Set<string>();
  for (const k of ATTRIBUTES)
    if (k in a && a[k]!.length > 5) {
      if (
        seen.has(a[k]!) &&
        ![
          "format",
          "expected_format",
          "placeholder",
          "value",
          "aria-label",
          "title",
          "card-empty",
          "card-complete",
          "card-valid",
        ].includes(k)
      )
        delete a[k];
      else seen.add(a[k]!);
    }
  if (n.axRole && n.nodeName === n.axRole) delete a.role;
  if (a.type?.toLowerCase() === n.nodeName.toLowerCase()) delete a.type;
  if (a.invalid?.toLowerCase() === "false") delete a.invalid;
  if (["false", "0", "no"].includes(a.required?.toLowerCase() ?? "")) delete a.required;
  if ("expanded" in a && "aria-expanded" in a) delete a["aria-expanded"];
  return Object.entries(a)
    .map(([k, v]) => {
      return `${k}=${cap(v) || "''"}`;
    })
    .join(" ");
}
function compounds(n: BrowserUseNode): string {
  const t = tag(n),
    type = n.attributes.type,
    a = n.attributes;
  if (
    !["input", "select", "details", "audio", "video"].includes(t) ||
    (t !== "input" && !n.axChildIds?.length)
  )
    return "";
  const c = (name: string, role: string, tail = ""): string => `(name=${name},role=${role}${tail})`;
  const number = (s: string | undefined, fallback?: number): string | undefined => {
    const x = s?.trim() ? Number(s) : fallback;
    return x === undefined || !Number.isFinite(x)
      ? fallback === undefined
        ? undefined
        : fallback.toFixed(1)
      : Number.isInteger(x)
        ? x.toFixed(1)
        : String(x);
  };
  const bounds = (min?: string, max?: string): string =>
    `${min === undefined ? "" : ",min=" + min}${max === undefined ? "" : ",max=" + max}`;
  if (t === "input") {
    if (type === "range") return c("Value", "slider", bounds(number(a.min, 0), number(a.max, 100)));
    if (type === "number")
      return [
        c("Increment", "button"),
        c("Decrement", "button"),
        c("Value", "textbox", bounds(number(a.min), number(a.max))),
      ].join(",");
    if (type === "color") return [c("Hex Value", "textbox"), c("Color Picker", "button")].join(",");
    if (type === "file") {
      let value = "None";
      for (const p of n.axProperties) {
        if (
          p.name === "valuetext" &&
          p.value &&
          !["", "no file chosen", "no file selected"].includes(String(p.value).trim().toLowerCase())
        ) {
          value = String(p.value).trim();
          break;
        }
        if (p.name === "value" && p.value) {
          value = String(p.value).trim().split(/[\\/]/).pop()!;
          break;
        }
      }
      return [
        c("Browse Files", "button"),
        c("multiple" in a ? "Files Selected" : "File Selected", "textbox", `,current=${value}`),
      ].join(",");
    }
    return "";
  }
  if (t === "select") {
    const opts: Array<{ text: string; value: string }> = [];
    const walk = (x: BrowserUseNode): void => {
      if (tag(x) === "option") {
        const text = x.children
          .filter((k) => k.nodeType === 3)
          .map((k) => k.value.trim())
          .join(" ")
          .trim();
        const value = (x.attributes.value ?? "").trim() || text;
        if (text || value) opts.push({ text, value });
      } else x.children.forEach(walk);
    };
    n.children.forEach(walk);
    let tail = "";
    if (opts.length) {
      tail = `,count=${opts.length},options=${opts
        .slice(0, 4)
        .map((o) => cap(o.text || o.value, 30))
        .join("|")}`;
      if (opts.length >= 2) {
        const v = opts
          .slice(0, 5)
          .map((o) => o.value)
          .filter(Boolean);
        const format = v.every((s) => /^\d+$/.test(s))
          ? "numeric"
          : v.every((s) => s.length === 2 && s.toUpperCase() === s && s.toLowerCase() !== s)
            ? "country/state codes"
            : v.every((s) => /[/-]/.test(s))
              ? "date/path format"
              : v.some((s) => s.includes("@"))
                ? "email addresses"
                : "";
        if (format) tail += `,format=${format}`;
      }
    }
    return [c("Dropdown Toggle", "button"), c("Options", "listbox", tail)].join(",");
  }
  if (t === "details")
    return [c("Toggle Disclosure", "button"), c("Content Area", "region")].join(",");
  return [
    c("Play/Pause", "button"),
    c("Progress", "slider", ",min=0,max=100"),
    c("Mute", "button"),
    c("Volume", "slider", ",min=0,max=100"),
    ...(t === "video" ? [c("Fullscreen", "button")] : []),
  ].join(",");
}
function imageContext(n: Simplified): string {
  const result: string[] = [];
  let visited = 0;
  const walk = (s: Simplified, root = false): void => {
    if ((!root && ++visited > 100) || result.length >= 3) return;
    const o = s.original,
      a = o.attributes;
    if (tag(o) === "img") {
      const parts: string[] = [];
      for (const [key, name] of [
        ["alt", "image_alt"],
        ["title", "image_title"],
        ["aria-label", "image_label"],
      ] as const)
        if ((a[key] ?? "").length <= 4096 && a[key]?.trim())
          parts.push(`${name}=${cap(a[key]!.trim())}`);
      let src = a.src ?? "";
      if (src.length <= 4096) {
        src = src.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
        if (!src.toLowerCase().startsWith("data:")) {
          src = src.split("?")[0]!.split("#")[0]!.replace(/\/+$/, "").split("/").pop()!;
          if (src) parts.push(`image_src=${cap(src)}`);
        }
      }
      if (parts.length) result.push(parts.join(" "));
    }
    for (const c of s.children) {
      if (visited >= 100 || result.length >= 3) break;
      walk(c);
    }
  };
  walk(n, true);
  return result.join(" ");
}

function codeAction(c: BrowserUseNode): boolean {
  const plainMarkup =
    ["pre", "code", "span", "div"].includes(tag(c)) &&
    Object.keys(c.attributes).every((k) => ["class", "style", "id"].includes(k));
  const actual = plainMarkup ? { ...c, bounds: null } : c;
  return (
    c.nodeType === 11 ||
    browserUseInteractive(actual) ||
    c.scrollable ||
    c.shadowType !== null ||
    c.contentDocument !== null
  );
}

/** Syntax markup is presentation. Explicit action semantics always win. */
function codeText(
  n: BrowserUseNode,
  paintedOver?: ReadonlySet<BrowserUseNode>,
): { value: string; actionable: boolean } | null {
  if (!["pre", "code"].includes(tag(n)) || !n.visible) return null;
  let actionable = false;
  const collect = (c: BrowserUseNode, root = false): string => {
    if (c.nodeType === 3)
      return !paintedOver?.has(c) && (c.visible || /^\s*$/.test(c.value)) ? c.value : "";
    if (c.nodeType === 11) actionable = true;
    if (c.nodeType !== 1 || DISABLED.has(tag(c))) return "";
    if (!root && paintedOver?.has(c)) return "";
    if (codeAction(c)) actionable = true;
    return c.children.map((child) => collect(child)).join("");
  };
  const value = collect(n, true);
  return { value, actionable };
}

/** No text budget or reordering: filtering preserves the original DOM sequence. */
export function serializeBrowserUseDOM(
  root: BrowserUseNode,
  options: {
    ref?: (
      node: BrowserUseNode,
    ) => string | { ref: string; targetable: boolean; reason?: string; actionableRef?: string };
    previous?: ReadonlySet<string>;
    /** Oracle comparison only: omit local byte filters/reachability exceptions. */
    canonical?: boolean;
  } = {},
): { dom: string; refs: string[] } {
  const efficient = !options.canonical;
  const isInteractive = (n: BrowserUseNode): boolean =>
    browserUseInteractive(n, !!options.canonical);
  const targets = new Map<
    Simplified,
    { ref: string; targetable: boolean; reason?: string; actionableRef?: string }
  >();
  const actionDescendants = new Map<BrowserUseNode, boolean>();
  const containsAction = (node: BrowserUseNode): boolean => {
    if (!actionDescendants.has(node))
      actionDescendants.set(node, isInteractive(node) || node.children.some(containsAction));
    return actionDescendants.get(node)!;
  };
  const simplify = (
    n: BrowserUseNode,
    preserveActionText = false,
    insideCode = false,
  ): Simplified | null => {
    if (n.nodeType === 9) {
      for (const c of n.children) {
        const s = simplify(c, preserveActionText, insideCode);
        if (s) return s;
      }
      return null;
    }
    if (n.nodeType === 3)
      return n.snapshot &&
        (n.visible || (preserveActionText && /^\s*$/.test(n.value))) &&
        (preserveActionText || n.value.trim().length > 1)
        ? {
            original: n,
            children: [],
            excluded: false,
            interactive: false,
            shadowHost: false,
            compound: "",
            isNew: false,
            verbatim: preserveActionText,
          }
        : null;
    if (n.nodeType !== 1 && n.nodeType !== 11) return null;
    const t = tag(n);
    if (
      DISABLED.has(t) ||
      (SVG.has(t) && !(efficient && containsAction(n))) ||
      n.attributes["data-browser-use-exclude"]?.toLowerCase() === "true"
    )
      return null;
    const code = efficient && !insideCode && !isInteractive(n) ? codeText(n) : null;
    let children = (
      (t === "iframe" || t === "frame") && n.contentDocument
        ? n.contentDocument.children
        : n.children
    )
      .map((child) =>
        simplify(
          child,
          preserveActionText || (efficient && (code?.actionable === true || isInteractive(n))),
          insideCode || code !== null,
        ),
      )
      .filter((c): c is Simplified => c !== null);
    const actionContent = (s: Simplified): Simplified | null => {
      if (codeAction(s.original)) return s;
      const actionChildren = s.children
        .map(actionContent)
        .filter((child): child is Simplified => child !== null);
      return actionChildren.length ? { ...s, children: actionChildren } : null;
    };
    if (code?.actionable)
      children = children.map(actionContent).filter((child): child is Simplified => child !== null);
    const shadowHost = n.children.some((c) => c.nodeType === 11);
    if (
      !(
        (n.snapshot && n.visible) ||
        n.scrollable ||
        (efficient && browserUseAxOperable(n)) ||
        children.length ||
        (t === "input" && n.attributes.type === "file")
      )
    )
      return null;
    return {
      original: n,
      children,
      excluded: false,
      interactive: false,
      shadowHost,
      ...(code === null ? {} : { code: code.value, codeActions: code.actionable }),
      compound: compounds(n),
      isNew: false,
    };
  };
  const tree = simplify(root);
  if (!tree)
    return { dom: "Empty DOM tree (you might have to wait for the page to load)", refs: [] };
  const filter = (n: Simplified, active: DOMBounds | null): void => {
    n.excluded =
      active !== null &&
      exclude(n.original, active) &&
      !(efficient && tag(n.original).includes("-") && isInteractive(n.original));
    const next = propagates(n.original) && n.original.bounds ? n.original.bounds : active;
    n.children.forEach((c) => filter(c, next));
  };
  filter(tree, null);
  const paintedOver = browserUsePaintOrder(tree);
  const refs: string[] = [];
  const hasInteractive = (n: Simplified): boolean =>
    n.children.some((c) => isInteractive(c.original) || hasInteractive(c));
  const assign = (n: Simplified, inShadow: boolean): void => {
    const o = n.original,
      t = tag(o),
      a = o.attributes;
    if (n.code === undefined && !n.excluded && (!paintedOver.has(o) || efficient)) {
      if (o.scrollable)
        n.interactive =
          o.scrollTarget === true ||
          ["listbox", "menu", "combobox", "menubar", "tree", "grid"].includes(a.role ?? "") ||
          t === "select" ||
          (a.class ?? "")
            .split(/\s+/)
            .some((c) => ["dropdown", "dropdown-menu", "select-menu"].includes(c)) ||
          ((a.class ?? "").split(/\s+/).includes("ui") && (a.class ?? "").includes("dropdown")) ||
          !hasInteractive(n);
      else
        n.interactive =
          isInteractive(o) &&
          ((o.snapshot && o.visible) ||
            (efficient && browserUseAxOperable(o)) ||
            (t === "input" && a.type === "file") ||
            (!o.snapshot &&
              inShadow &&
              ["input", "button", "select", "textarea", "a"].includes(t)));
    }
    if (n.interactive) {
      const resolved = options.ref?.(o) ?? o.id;
      const target = typeof resolved === "string" ? { ref: resolved, targetable: true } : resolved;
      targets.set(n, target);
      const ref = target.ref;
      if (!refs.includes(ref)) refs.push(ref);
      n.isNew = !!n.compound || (!!options.previous?.size && !options.previous.has(ref));
    }
    if (n.code === undefined || n.codeActions)
      n.children.forEach((c) => assign(c, inShadow || o.nodeType === 11));
  };
  assign(tree, false);
  // Compare unscreened content, never let redaction make different rows identical.
  // "Near identical" is deliberately limited to whitespace differences; numbers,
  // names, prices, and statuses remain meaningful differences.
  const protectedCache = new Map<Simplified, boolean>();
  const protectedTree = (n: Simplified): boolean => {
    if (!protectedCache.has(n))
      protectedCache.set(
        n,
        n.interactive ||
          isInteractive(n.original) ||
          n.original.scrollable ||
          n.original.nodeType === 11 ||
          ["iframe", "frame"].includes(tag(n.original)) ||
          n.children.some(protectedTree),
      );
    return protectedCache.get(n)!;
  };
  const keyCache = new Map<Simplified, number>();
  const structures = new Map<string, number>();
  const repetitionKey = (n: Simplified): number => {
    if (!keyCache.has(n)) {
      const signature = JSON.stringify([
        n.code,
        n.original.nodeType,
        n.original.nodeName,
        n.original.value.replace(/\s+/g, " ").trim(),
        Object.entries(n.original.attributes)
          .filter(([key]) => !["id", "class", "style"].includes(key))
          .sort(([a], [b]) => a.localeCompare(b)),
        n.original.visible,
        n.original.axRole,
        n.original.axProperties,
        paintedOver.has(n.original),
        n.children.map(repetitionKey),
      ]);
      const key = structures.get(signature) ?? structures.size;
      structures.set(signature, key);
      keyCache.set(n, key);
    }
    return keyCache.get(n)!;
  };
  const contexts = new Map<Simplified, string>();
  const genericContextMaxChars = 120;
  const containsActionableDescendant = (n: Simplified): boolean =>
    n.children.some((child) => containsAction(child.original));
  const headingContext = (n: Simplified): string | null =>
    /^h[1-6]$/.test(tag(n.original))
      ? browserUseBoundedContextText(n.original, genericContextMaxChars)
      : null;
  const contextualize = (n: Simplified, enclosing = ""): string | null => {
    const o = n.original,
      t = tag(o);
    const eligible = browserUseLocalContextContainer(o, containsActionableDescendant(n));
    const text = eligible ? browserUseBoundedContextText(o, genericContextMaxChars) : null;
    const container = eligible && text !== null;
    const directHeading = headingContext(n);
    let context = container ? text || enclosing : directHeading || enclosing;
    contexts.set(n, context);
    if (["iframe", "frame"].includes(t)) context = "";
    const nestedHeading = browserUseOrderedHeadingContext(
      n.children,
      context,
      headingContext,
      contextualize,
    );
    return directHeading || nestedHeading;
  };
  if (efficient) contextualize(tree);
  const emittedTargets = new Set<string>();
  const stateIconCache = new Map<BrowserUseNode, string[]>();
  const selectionToken = (value: string | undefined): boolean =>
    /(?:^|[-_\s])(?:check(?:ed|mark)?|selected|tick)(?:$|[-_\s])/i.test(value ?? "");
  const stateIconEvidence = (child: BrowserUseNode): string | null => {
    const namedEvidence = [
      child.attributes["aria-label"],
      child.attributes["data-icon"],
      child.attributes.class,
    ].find(selectionToken);
    if (namedEvidence) return namedEvidence;
    const ariaState = ["aria-checked", "aria-pressed", "aria-selected"]
      .map((attribute) => [attribute, child.attributes[attribute]?.trim()] as const)
      .find(([, value]) => value);
    if (ariaState) return `${ariaState[0]}=${ariaState[1]}`;
    const dataState = child.attributes["data-state"]?.trim();
    if (selectionToken(dataState)) return `data-state=${dataState}`;
    const glyph = browserUseBoundedContextText(child, 4)?.replace(/\s+/g, "");
    return glyph && /^[✓✔☑✅]+$/.test(glyph) ? glyph : null;
  };
  const stateIcons = (node: BrowserUseNode): string[] => {
    if (!stateIconCache.has(node)) {
      const icons: string[] = [];
      const collect = (child: BrowserUseNode): void => {
        if (!child.visible || child.contentDocument) return;
        if (isInteractive(child)) return;
        const evidence = stateIconEvidence(child);
        if (evidence) {
          icons.push(evidence);
          return;
        }
        child.children.forEach(collect);
      };
      node.children.forEach(collect);
      stateIconCache.set(node, icons);
    }
    return stateIconCache.get(node)!;
  };
  const selectionClass = (node: BrowserUseNode): string | null => {
    const className = node.attributes.class?.trim();
    return /(?:^|[-_\s])(?:selected|checked|tick)(?:$|[-_\s])/i.test(className ?? "")
      ? className!
      : null;
  };
  const selectionEvidence = (node: BrowserUseNode) => ({
    className: selectionClass(node),
    icons: stateIcons(node),
    state: ["aria-checked", "aria-pressed", "aria-selected", "data-state"].some((attribute) =>
      node.attributes[attribute]?.trim(),
    ),
  });
  // Structural grouping is only a presentation container: differing names,
  // prices, attributes and every action still render in their original order.
  // Inside it, identical inert custom subtrees can refer to one local example.
  const shapeCache = new Map<Simplified, number>();
  const shapes = new Map<string, number>();
  const shapeKey = (n: Simplified): number => {
    if (!shapeCache.has(n)) {
      const signature = JSON.stringify([
        n.original.nodeType,
        n.original.nodeName,
        n.children.map(shapeKey),
      ]);
      const key = shapes.get(signature) ?? shapes.size;
      shapes.set(signature, key);
      shapeCache.set(n, key);
    }
    return shapeCache.get(n)!;
  };
  let sharedSubtrees: Map<number, number> | null = null;
  let nextSharedSubtree = 1;
  let groupingEnabled = true;
  const render = (n: Simplified, depth: number): string => {
    const eligible = sharedSubtrees && tag(n.original).includes("-") && !protectedTree(n);
    const key = eligible ? repetitionKey(n) : null;
    const previous = key === null ? undefined : sharedSubtrees!.get(key);
    if (previous !== undefined) return "\t".repeat(depth) + `[same subtree ${previous}]`;
    const boundary = n.original.nodeType === 11 || ["iframe", "frame"].includes(tag(n.original));
    const enclosingShared = sharedSubtrees;
    if (boundary) sharedSubtrees = null;
    const value = renderNode(n, depth);
    if (boundary) sharedSubtrees = enclosingShared;
    if (key !== null && value.length >= 40) {
      const id = nextSharedSubtree++;
      sharedSubtrees!.set(key, id);
      return value + ` [subtree ${id}]`;
    }
    return value;
  };
  const renderNode = (n: Simplified, depth: number): string => {
    const o = n.original,
      t = tag(o),
      indent = "\t".repeat(depth);
    if (n.code !== undefined) {
      const code = codeText(o, paintedOver)?.value || (paintedOver.has(o) ? "" : n.code);
      const actions = n.codeActions
        ? n.children
            .map((child) => render(child, depth + 1))
            .filter(Boolean)
            .join("\n")
        : "";
      if (!code) return actions;
      return [`${indent}<${t}> ${JSON.stringify(code)}`, actions].filter(Boolean).join("\n");
    }
    // A duplicate binding cannot add reachability. Only omit an empty form row
    // when its exact action identity was already emitted; never infer equivalence
    // from matching labels, checked state, values or position.
    const target = targets.get(n);
    if (
      efficient &&
      target?.targetable &&
      formTags.has(t) &&
      n.children.length === 0 &&
      !["aria-label", "title", "placeholder", "name", "id"].some((key) =>
        o.attributes[key]?.trim(),
      ) &&
      emittedTargets.has(target.ref)
    )
      return "";
    if (target) emittedTargets.add(target.ref);
    if (n.excluded)
      return n.children
        .map((c) => render(c, depth))
        .filter(Boolean)
        .join("\n");
    const lines: string[] = [];
    let next = depth;
    const shadow = n.shadowHost
      ? `|SHADOW(${n.children.some((c) => c.original.shadowType?.toLowerCase() === "closed") ? "closed" : "open"})|`
      : "";
    const marker = n.interactive
      ? `${n.isNew ? "*" : ""}${o.showScroll && t !== "svg" ? "|scroll element[" : "["}${targets.get(n)!.ref}]`
      : "";
    if (o.nodeType === 1) {
      let attrs = attributes(o, efficient);
      if (efficient && n.interactive) {
        const evidence = selectionEvidence(o);
        if (evidence.className || evidence.icons.length || evidence.state) {
          if (evidence.className)
            attrs += (attrs ? " " : "") + `state_class=${JSON.stringify(evidence.className)}`;
          if (evidence.icons.length)
            attrs += (attrs ? " " : "") + `state_icons=${JSON.stringify(evidence.icons)}`;
        }
      }
      if (
        efficient &&
        n.interactive &&
        contexts.get(n) &&
        !["aria-label", "title", "placeholder", "ax_name"].some(
          (key) => (o.attributes[key] ?? "").length > 0,
        ) &&
        browserUseBoundedRawText(o, 1) === ""
      )
        attrs += (attrs ? " " : "") + `context=${cap(contexts.get(n)!)}`;
      if (n.interactive && target?.targetable === false) {
        attrs += (attrs ? " " : "") + "not-targetable=true";
        if (target.reason) attrs += ` not-targetable-reason=${JSON.stringify(target.reason)}`;
        attrs += ` actionable-ref=${target.actionableRef ?? "none"}`;
      }
      if (t === "svg" && !(efficient && hasInteractive(n)))
        return efficient &&
          !n.interactive &&
          (paintedOver.has(o) ||
            !(o.attributes["aria-label"] || o.attributes.alt || o.attributes.title)?.trim())
          ? ""
          : `${indent}${shadow}${marker}<svg${attrs ? " " + attrs : ""} /> <!-- SVG content collapsed -->`;
      if (n.interactive || o.scrollable || t === "iframe" || t === "frame") {
        next++;
        if (n.interactive) {
          const img = imageContext(n);
          if (img) attrs += (attrs ? " " : "") + img;
        }
        if (n.compound) attrs += (attrs ? " " : "") + `compound_components=${n.compound}`;
        const prefix =
          o.showScroll && !n.interactive
            ? "|scroll element|"
            : n.interactive
              ? marker
              : t === "iframe"
                ? "|IFRAME|"
                : t === "frame"
                  ? "|FRAME|"
                  : "";
        lines.push(
          `${indent}${shadow}${prefix}<${t}${attrs ? " " + attrs : ""} />${o.showScroll && o.scrollText ? " (" + o.scrollText + ")" : ""}`,
        );
      }
    } else if (o.nodeType === 11) {
      lines.push(
        indent + (o.shadowType?.toLowerCase() === "closed" ? "Closed Shadow" : "Open Shadow"),
      );
      next++;
    } else if (
      o.nodeType === 3 &&
      o.snapshot &&
      (o.visible || n.verbatim) &&
      !paintedOver.has(o) &&
      (n.verbatim || o.value.trim().length > 1)
    )
      lines.push(indent + (n.verbatim ? o.value : o.value.trim()));
    for (let i = 0; i < n.children.length; i++) {
      const child = n.children[i]!;
      if (
        efficient &&
        groupingEnabled &&
        sharedSubtrees === null &&
        tag(child.original).includes("-") &&
        protectedTree(child)
      ) {
        const shape = shapeKey(child);
        let count = 1;
        while (i + count < n.children.length && shapeKey(n.children[i + count]!) === shape) count++;
        if (count >= 3) {
          const emittedBefore = new Set(emittedTargets);
          sharedSubtrees = new Map();
          const grouped = [`${"\t".repeat(next)}<${tag(child.original)} repeated ×${count}>`];
          for (let offset = 0; offset < count; offset++) {
            grouped.push(
              `${"\t".repeat(next)}[item ${offset + 1}]\n${render(n.children[i + offset]!, next)}`,
            );
          }
          sharedSubtrees = null;
          // Do not make a small listing larger merely to announce repetition.
          // Rendering only changes the emitted-ref set; restore it before the
          // comparison so exact-binding dedup behaves identically in both forms.
          emittedTargets.clear();
          for (const ref of emittedBefore) emittedTargets.add(ref);
          groupingEnabled = false;
          const plain = n.children
            .slice(i, i + count)
            .map((item) => render(item, next))
            .filter(Boolean)
            .join("\n");
          groupingEnabled = true;
          const compact = grouped.join("\n");
          lines.push(
            Buffer.byteLength(compact, "utf8") < Buffer.byteLength(plain, "utf8") ? compact : plain,
          );
          i += count - 1;
          continue;
        }
      }
      const line = render(child, next);
      if (!line) continue;
      let count = 1;
      if (efficient && !protectedTree(child)) {
        const key = repetitionKey(child);
        while (
          i + count < n.children.length &&
          !protectedTree(n.children[i + count]!) &&
          repetitionKey(n.children[i + count]!) === key
        )
          count++;
      }
      if (count > 1) {
        const compact = line + ` [repeated ×${count}]`;
        const plain = [
          line,
          ...n.children
            .slice(i + 1, i + count)
            .map((item) => render(item, next))
            .filter(Boolean),
        ].join("\n");
        lines.push(
          Buffer.byteLength(compact, "utf8") < Buffer.byteLength(plain, "utf8") ? compact : plain,
        );
      } else lines.push(line);
      i += count - 1;
    }
    if (o.nodeType === 11 && n.children.length) lines.push(indent + "Shadow End");
    if (t === "iframe" || t === "frame") {
      const hidden = o.hiddenElements.filter(
        (e) =>
          !efficient ||
          e.interactive !== false ||
          (e.text.trim() !== "" && e.text.trim() !== "(no label)"),
      );
      if (hidden.length) {
        lines.push(`${indent}... (${hidden.length} more elements below - scroll to reveal):`);
        for (const e of hidden)
          lines.push(`${indent}    <${e.tag}> "${cap(e.text, 40)}" ~${e.pages} pages down`);
      } else if (o.hiddenContent)
        lines.push(`${indent}... (more content below viewport - scroll to reveal)`);
    }
    return lines.join("\n");
  };
  return { dom: render(tree, 0), refs };
}
