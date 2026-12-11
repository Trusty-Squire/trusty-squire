// Hybrid raw-CDP page observation engine for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Supports two observation modes:
// - `mode: "ax"`: fast pruned inventory built strictly from exposed
//   `Accessibility.getFullAXTree` nodes across main + OOPIF sessions (ZERO
//   `DOMSnapshot.captureSnapshot`, ZERO `DOMDebugger.getEventListeners`), with
//   lightweight box-model & isolated-world opacity/visibility verification so
//   CSS-hidden or offscreen controls are never misreported as visible/inViewport.
// - `mode: "full"`: deep capture with `DOMSnapshot.captureSnapshot` (styles,
//   layout rects, paint order) + zero-`Runtime.enable` listener discovery via
//   `DOM.resolveNode` + `DOMDebugger.getEventListeners`.

import type { BrowserUseCapture, BrowserUseListenerScanStatus } from "../../browser-use-capture.js";
import type { InteractiveElement } from "../../browser.js";
import {
  browserUseDynamicsSignature,
  type BrowserUseNode,
  type DOMBounds,
} from "../../browser-use-serializer.js";
import type { ObserveMode } from "../types.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import type { RawCdpClient } from "./cdp-client.js";

const FULL_OBSERVE_STYLES = [
  "display",
  "visibility",
  "opacity",
  "overflow",
  "overflow-x",
  "overflow-y",
  "cursor",
  "pointer-events",
  "position",
  "transform",
  "translate",
  "rotate",
  "scale",
  "perspective",
  "filter",
  "backdrop-filter",
  "contain",
  "will-change",
  "content-visibility",
  "background-color",
];

const STANDARD_CLICK_LISTENER_TYPES = new Set([
  "click",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
]);

const CUSTOM_EXTRA_LISTENER_TYPES = new Set(["keydown", "keyup"]);

const INTERACTIVE_TAGS = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "option",
]);

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const DEFAULT_MAX_LISTENER_MATCHES = 500;
export const DEFAULT_AX_MAX_FIELD_BYTES = 256;
export const DEFAULT_AX_MAX_TOTAL_BYTES = 64 * 1024;
export const DEFAULT_AX_MAX_ELEMENTS = 200;
export const MIN_AX_FIELD_BYTES = 16;
export const MIN_AX_TOTAL_BYTES = 1024;
const DEFAULT_AX_MAX_HEADINGS = 32;
const DEFAULT_AX_MAX_NOTICES = 16;
const DEFAULT_AX_MAX_SELECT_OPTIONS = 8;

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const LIVE_NOTICE_ROLES = new Set(["alert", "status", "log"]);
const CAPTURABLE_SECRET_TAGS = new Set(["code", "pre", "output"]);

// Closed-set enumerated metadata allowlists for restricted observe mode.
// Restricted mode NEVER returns arbitrary page-authored strings (no id, name,
// testId, labels, headings, placeholders, titles, hrefs, values, or text).
const ENUMERATED_HTML_TAGS = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "summary",
  "code",
  "pre",
  "output",
  "form",
  "div",
  "span",
  "label",
  "iframe",
  "body",
  "html",
  "main",
  "section",
  "article",
  "nav",
  "header",
  "footer",
  "dialog",
  "#document",
]);
const ENUMERATED_INPUT_TYPES = new Set([
  "text",
  "password",
  "email",
  "number",
  "tel",
  "url",
  "search",
  "checkbox",
  "radio",
  "submit",
  "button",
  "reset",
  "hidden",
  "file",
  "date",
  "time",
  "textarea",
  "select",
]);
const ENUMERATED_ARIA_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "code",
  "status",
  "alert",
  "region",
  "dialog",
  "form",
  "main",
  "navigation",
  "document",
  "rootwebarea",
  "generic",
]);
const ENUMERATED_AUTOCOMPLETE_TOKENS = new Set([
  "on",
  "off",
  "username",
  "current-password",
  "new-password",
  "one-time-code",
  "email",
  "name",
  "tel",
  "organization",
  "street-address",
  "postal-code",
  "country",
  "cc-number",
  "cc-exp",
  "cc-csc",
]);

function allowlistEnumeratedToken(
  raw: string | null | undefined,
  allowed: ReadonlySet<string>,
): string | null {
  if (raw === null || raw === undefined) return null;
  const lowered = raw.trim().toLowerCase();
  return allowed.has(lowered) ? lowered : null;
}

const SAFE_RESTRICTED_AX_PROPS = new Set([
  "disabled",
  "required",
  "invalid",
  "checked",
  "expanded",
  "selected",
  "readonly",
  "focused",
  "focusable",
  "level",
]);

interface RawDomNode {
  nodeId: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  attributes?: string[];
  children?: RawDomNode[];
  shadowRoots?: RawDomNode[];
  shadowRootType?: string;
  contentDocument?: RawDomNode;
  frameId?: string;
  isScrollable?: boolean;
}

interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface DomLayoutInfo {
  bounds: DOMBounds | null;
  scroll: DOMBounds | null;
  client: DOMBounds | null;
  styles: Record<string, string>;
  paintOrder?: number;
  inputValue?: string;
  checked?: boolean;
}

export interface ObserveFrameDescriptor {
  cdpFrameId: string;
  frameId: string;
  framePath: string;
  frameOrigin: string;
  frameUrl: string;
  cdpSessionId: string;
  isMainFrame: boolean;
}

export interface ObservedBackendNodeBinding {
  observationIdentity: string;
  backendNodeId: number;
  cdpSessionId: string;
  cdpFrameId: string;
  frameId: string;
  framePath: string;
  frameOrigin: string;
  frameUrl: string;
  inClosedShadow: boolean;
  selector: string;
}

export interface SquirewrightObserveInput {
  client: RawCdpClient;
  mainSessionId: string;
  frames: readonly ObserveFrameDescriptor[];
  mode: ObserveMode;
  /** Strip raw values, live-region notices, DOM text nodes, and disallow `mode: "full"`. */
  restricted?: boolean;
  /** Per-field UTF-8 byte cap in AX mode (default 256). */
  maxFieldBytes?: number;
  /** Total UTF-8 byte cap in AX mode (default 65536). */
  maxTotalBytes?: number;
  /** Maximum interactive elements retained in AX mode (default 200). */
  maxElements?: number;
  maxListenerMatches?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional callback to mint a driver-bound opaque target ref per observed element. */
  mintRef?: (binding: ObservedBackendNodeBinding) => string;
  onBindings?: (bindings: readonly ObservedBackendNodeBinding[]) => void;
}

function parseAttributes(attrs?: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (attrs === undefined) return out;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    out[attrs[i]!] = attrs[i + 1]!;
  }
  return out;
}

function rectFromArray(v: number[] | undefined): DOMBounds | null {
  return v !== undefined && v.length >= 4
    ? { x: v[0]!, y: v[1]!, width: v[2]!, height: v[3]! }
    : null;
}

function quadToBounds(quad: number[]): DOMBounds {
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function escapeCssIdent(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, (ch) => `\\${ch}`);
}

function buildSelectorForRawNode(
  raw: RawDomNode,
  attrs: Record<string, string>,
  inClosedShadow: boolean,
): string {
  if (inClosedShadow) {
    return `backend:${raw.backendNodeId}`;
  }
  const tag = raw.nodeName.toLowerCase();
  if (attrs.id !== undefined && attrs.id.length > 0) {
    return `#${escapeCssIdent(attrs.id)}`;
  }
  const testIdAttr =
    attrs["data-testid"] !== undefined
      ? "data-testid"
      : attrs["data-test"] !== undefined
        ? "data-test"
        : attrs["data-cy"] !== undefined
          ? "data-cy"
          : attrs["data-qa"] !== undefined
            ? "data-qa"
            : null;
  if (testIdAttr !== null) {
    return `[${testIdAttr}="${attrs[testIdAttr]!.replace(/"/g, '\\"')}"]`;
  }
  if (attrs.name !== undefined && attrs.name.length > 0) {
    return `${tag}[name="${attrs.name.replace(/"/g, '\\"')}"]`;
  }
  if (attrs["aria-label"] !== undefined && attrs["aria-label"].length > 0) {
    return `${tag}[aria-label="${attrs["aria-label"].replace(/"/g, '\\"')}"]`;
  }
  return `backend:${raw.backendNodeId}`;
}

function collectTextContent(
  raw: RawDomNode,
  maxChars = 160,
  opts?: { skipCodeAndInputs?: boolean },
): string {
  const parts: string[] = [];
  let len = 0;
  const walk = (n: RawDomNode): void => {
    if (len >= maxChars) return;
    if (n.nodeType === 3) {
      const trimmed = n.nodeValue.replace(/\s+/g, " ").trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
        len += trimmed.length + 1;
      }
      return;
    }
    const tag = n.nodeName.toLowerCase();
    if (tag === "script" || tag === "style") return;
    if (
      opts?.skipCodeAndInputs === true &&
      (tag === "code" || tag === "pre" || tag === "input" || tag === "textarea" || tag === "output")
    ) {
      return;
    }
    for (const child of n.children ?? []) walk(child);
    for (const shadow of n.shadowRoots ?? []) walk(shadow);
  };
  walk(raw);
  return parts.join(" ").trim().slice(0, maxChars);
}

function truncateFieldUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxBytes));
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= limit) return { text: value, truncated: false };
  const ellipsis = "...";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  if (limit <= ellipsisBytes) {
    let slice = buf.subarray(0, limit).toString("utf8");
    while (slice.length > 0 && Buffer.byteLength(slice, "utf8") > limit) {
      slice = slice.slice(0, -1);
    }
    return { text: slice, truncated: true };
  }
  let prefix = buf.subarray(0, limit - ellipsisBytes).toString("utf8");
  while (prefix.length > 0 && Buffer.byteLength(prefix, "utf8") > limit - ellipsisBytes) {
    prefix = prefix.slice(0, -1);
  }
  return { text: prefix + ellipsis, truncated: true };
}

function axPropValue(axNode: RawAxNode | undefined, name: string): unknown {
  if (axNode?.properties === undefined) return undefined;
  return axNode.properties.find((p) => p.name === name)?.value?.value;
}

function extractSelectOptions(
  raw: RawDomNode,
  maxOptions: number,
  boundString: (val: string) => string,
  onTruncated: () => void,
): { options: Array<{ value: string; text: string }>; selectedText: string | null } {
  const options: Array<{ value: string; text: string }> = [];
  let selectedText: string | null = null;
  let totalSeen = 0;

  const walkOptions = (node: RawDomNode): void => {
    for (const child of node.children ?? []) {
      if (child.nodeType !== 1) continue;
      const cTag = child.nodeName.toLowerCase();
      if (cTag === "optgroup") {
        walkOptions(child);
        continue;
      }
      if (cTag !== "option") continue;
      totalSeen += 1;
      const optAttrs = parseAttributes(child.attributes);
      // Read light-DOM text children only (Chrome's pierced DOM duplicates option text inside a UA shadowRoot).
      const lightText = (child.children ?? [])
        .filter((c) => c.nodeType === 3)
        .map((c) => c.nodeValue.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" ")
        .trim();
      const rawText = lightText.length > 0 ? lightText : collectTextContent(child, 256);
      const boundedText = boundString(rawText);
      const rawVal = optAttrs.value !== undefined ? optAttrs.value : rawText;
      const boundedVal = boundString(rawVal);
      if (optAttrs.selected !== undefined && selectedText === null) {
        selectedText = boundedText;
      }
      if (options.length < maxOptions) {
        options.push({ value: boundedVal, text: boundedText });
      }
    }
  };
  walkOptions(raw);
  if (totalSeen > maxOptions) {
    onTruncated();
  }
  if (selectedText === null && options.length > 0) {
    selectedText = options[0]!.text;
  }
  return { options, selectedText };
}

function isCapturableSecretDisplayNode(
  raw: RawDomNode,
  attrs: Record<string, string>,
): boolean {
  if (raw.nodeType !== 1) return false;
  const tag = raw.nodeName.toLowerCase();
  const role = attrs.role?.toLowerCase();
  if (CAPTURABLE_SECRET_TAGS.has(tag) || role === "code") {
    return (
      attrs.id !== undefined ||
      attrs["data-testid"] !== undefined ||
      attrs["data-test"] !== undefined ||
      attrs["aria-label"] !== undefined ||
      role === "code"
    );
  }
  return false;
}

function isAxNodeExposed(axNode: RawAxNode | undefined): boolean {
  if (axNode === undefined || axNode.ignored === true) return false;
  const role = String(axNode.role?.value ?? "").toLowerCase();
  if (role === "" || role === "none" || role === "ignored") return false;
  const hiddenProp = (axNode.properties ?? []).some(
    (p) => p.name === "hidden" && p.value?.value === true,
  );
  return !hiddenProp;
}

function isNodeInteractiveFull(
  raw: RawDomNode,
  attrs: Record<string, string>,
  axNode: RawAxNode | undefined,
  hasClickListener: boolean,
): boolean {
  if (raw.nodeType !== 1) return false;
  const tag = raw.nodeName.toLowerCase();
  if (tag === "input" && attrs.type?.toLowerCase() === "hidden") return false;
  if (INTERACTIVE_TAGS.has(tag)) return true;
  if (hasClickListener) return true;
  const roleAttr = attrs.role?.toLowerCase();
  if (roleAttr !== undefined && INTERACTIVE_AX_ROLES.has(roleAttr)) return true;
  if (attrs.contenteditable === "" || attrs.contenteditable === "true") return true;
  if (isAxNodeExposed(axNode)) {
    const axRole = String(axNode!.role?.value ?? "").toLowerCase();
    if (INTERACTIVE_AX_ROLES.has(axRole)) return true;
  }
  return false;
}

function isNodeInteractiveAx(
  raw: RawDomNode,
  attrs: Record<string, string>,
  axNode: RawAxNode | undefined,
): boolean {
  if (raw.nodeType !== 1) return false;
  if (!isAxNodeExposed(axNode)) return false;
  const tag = raw.nodeName.toLowerCase();
  if (tag === "input" && attrs.type?.toLowerCase() === "hidden") return false;
  const axRole = String(axNode!.role?.value ?? "").toLowerCase();
  if (INTERACTIVE_AX_ROLES.has(axRole)) return true;
  const focusable = (axNode!.properties ?? []).some(
    (p) => p.name === "focusable" && p.value?.value === true,
  );
  if (focusable && (INTERACTIVE_TAGS.has(tag) || attrs.role !== undefined)) return true;
  return false;
}

function boundsIntersectViewport(
  bounds: DOMBounds | null,
  viewport: { width: number; height: number } | null,
): boolean {
  if (bounds === null || bounds.width <= 0 || bounds.height <= 0) return false;
  if (viewport === null) return true;
  return (
    bounds.x < viewport.width &&
    bounds.x + bounds.width > 0 &&
    bounds.y < viewport.height &&
    bounds.y + bounds.height > 0
  );
}

/**
 * Capture a page observation via raw CDP in either `"ax"` (fast pruned AX
 * without `DOMSnapshot.captureSnapshot`) or `"full"` (deep layout + paint
 * order + zero-`Runtime.enable` listener discovery) mode.
 */
export async function observeSquirewrightPage(
  input: SquirewrightObserveInput,
): Promise<BrowserUseCapture> {
  const { client, mainSessionId, frames, mode } = input;
  const restricted = input.restricted === true;
  if (restricted && mode === "full") {
    throw new Error(
      'restricted_observe_blocks_full: mode "full" is disallowed when restricted observe is active',
    );
  }
  if (
    input.maxFieldBytes !== undefined &&
    (!Number.isInteger(input.maxFieldBytes) || input.maxFieldBytes < MIN_AX_FIELD_BYTES)
  ) {
    throw new BrokerRefusal(
      "invalid_arguments",
      `maxFieldBytes must be an integer >= ${MIN_AX_FIELD_BYTES} (received ${String(input.maxFieldBytes)})`,
    );
  }
  if (
    input.maxTotalBytes !== undefined &&
    (!Number.isInteger(input.maxTotalBytes) || input.maxTotalBytes < MIN_AX_TOTAL_BYTES)
  ) {
    throw new BrokerRefusal(
      "invalid_arguments",
      `maxTotalBytes must be an integer >= ${MIN_AX_TOTAL_BYTES} (received ${String(input.maxTotalBytes)})`,
    );
  }
  if (
    input.maxElements !== undefined &&
    (!Number.isInteger(input.maxElements) || input.maxElements < 1)
  ) {
    throw new BrokerRefusal(
      "invalid_arguments",
      `maxElements must be an integer >= 1 (received ${String(input.maxElements)})`,
    );
  }
  const maxFieldBytes = input.maxFieldBytes ?? DEFAULT_AX_MAX_FIELD_BYTES;
  const maxTotalBytes = input.maxTotalBytes ?? DEFAULT_AX_MAX_TOTAL_BYTES;
  const maxElements = input.maxElements ?? DEFAULT_AX_MAX_ELEMENTS;
  const maxListenerMatches = input.maxListenerMatches ?? DEFAULT_MAX_LISTENER_MATCHES;
  const baseSendOpts = {
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  };

  const frameByCdpId = new Map<string, ObserveFrameDescriptor>();
  const sessions = new Map<string, ObserveFrameDescriptor[]>();
  for (const frame of frames) {
    frameByCdpId.set(frame.cdpFrameId, frame);
    let list = sessions.get(frame.cdpSessionId);
    if (list === undefined) {
      list = [];
      sessions.set(frame.cdpSessionId, list);
    }
    list.push(frame);
  }
  const mainFrame =
    frames.find((f) => f.isMainFrame) ??
    frames[0] ?? {
      cdpFrameId: "main",
      frameId: "frame_main",
      framePath: "main",
      frameOrigin: "null",
      frameUrl: "about:blank",
      cdpSessionId: mainSessionId,
      isMainFrame: true,
    };

  const elements: InteractiveElement[] = [];
  const nodeElements = new Map<string, InteractiveElement>();
  const bindings: ObservedBackendNodeBinding[] = [];
  const headings: Array<{ level: number; text: string; framePath?: string }> = [];
  const notices: Array<{ role: string; text: string; live?: string; framePath?: string }> = [];
  const seenNotices = new Set<string>();
  const omissions: BrowserUseCapture["omissions"] = [];
  const listenerScan: BrowserUseListenerScanStatus = {
    complete: true,
    truncated: false,
    failed: false,
    retained: 0,
    total: 0,
    cap: maxListenerMatches,
    errors: [],
  };
  let moreAbove = false;
  let moreBelow = false;
  let nextIndex = 0;
  let truncated = false;
  let axAccumulatedBytes = 0;

  const boundField = (value: string | null): string | null => {
    if (value === null) return null;
    if (mode !== "ax") return value;
    const res = truncateFieldUtf8(value, maxFieldBytes);
    if (res.truncated) truncated = true;
    return res.text;
  };
  const boundRequiredString = (value: string): string => {
    if (mode !== "ax") return value;
    const res = truncateFieldUtf8(value, maxFieldBytes);
    if (res.truncated) truncated = true;
    return res.text;
  };

  const capturedSessionRoots = new Map<string, BrowserUseNode>();

  const captureSession = async (
    sessionId: string,
    sessionFrames: ObserveFrameDescriptor[],
    prefix: string,
  ): Promise<BrowserUseNode> => {
    const sendOpts = { ...baseSendOpts, sessionId };
    const owningFrame = sessionFrames[0] ?? mainFrame;

    // 1. Always fetch pierced DOM + AX tree + viewport metrics; ONLY call
    //    DOMSnapshot.captureSnapshot in "full" mode.
    const [domRes, axRes, metricsRes, snapshotRes] = await Promise.all([
      client.send<{ root: RawDomNode }>("DOM.getDocument", { depth: -1, pierce: true }, sendOpts),
      client.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree", undefined, sendOpts),
      client
        .send<{
          cssLayoutViewport?: { clientWidth: number; clientHeight: number; pageX?: number; pageY?: number };
          layoutViewport?: { clientWidth: number; clientHeight: number };
        }>("Page.getLayoutMetrics", undefined, sendOpts)
        .catch(() => null),
      mode === "full"
        ? client.send<{
            documents: Array<{
              nodes: {
                backendNodeId?: number[];
                inputValue?: { index: number[]; value: number[] };
                textValue?: { index: number[]; value: number[] };
                inputChecked?: { index: number[] };
              };
              layout: {
                nodeIndex: number[];
                bounds: number[][];
                styles: number[][];
                clientRects?: number[][];
                scrollRects?: number[][];
                paintOrders?: number[];
              };
            }>;
            strings: string[];
          }>(
            "DOMSnapshot.captureSnapshot",
            {
              computedStyles: FULL_OBSERVE_STYLES,
              includeDOMRects: true,
              includePaintOrder: true,
            },
            sendOpts,
          )
        : Promise.resolve(null),
    ]);

    const vpRaw = metricsRes?.cssLayoutViewport ?? metricsRes?.layoutViewport;
    const viewport =
      vpRaw !== undefined && vpRaw.clientWidth > 0 && vpRaw.clientHeight > 0
        ? { width: vpRaw.clientWidth, height: vpRaw.clientHeight }
        : null;

    const axByBackendId = new Map<number, RawAxNode>();
    for (const node of axRes.nodes) {
      if (node.backendDOMNodeId !== undefined) {
        axByBackendId.set(node.backendDOMNodeId, node);
      }
    }
    for (const childFrame of sessionFrames.slice(1)) {
      try {
        const childAx = await client.send<{ nodes: RawAxNode[] }>(
          "Accessibility.getFullAXTree",
          { frameId: childFrame.cdpFrameId },
          sendOpts,
        );
        for (const node of childAx.nodes) {
          if (node.backendDOMNodeId !== undefined) {
            axByBackendId.set(node.backendDOMNodeId, node);
          }
        }
      } catch {
        omissions.push({
          kind: "frame_accessibility_failed",
          framePath: childFrame.framePath,
          url: childFrame.frameUrl,
        });
      }
    }

    const layouts = new Map<number, DomLayoutInfo>();
    if (snapshotRes !== null) {
      for (const doc of snapshotRes.documents) {
        const layoutIndices = new Map<number, number>();
        doc.layout.nodeIndex.forEach((n, i) => {
          if (!layoutIndices.has(n)) layoutIndices.set(n, i);
        });
        const inputs = new Map<number, string>();
        for (const values of [doc.nodes.inputValue, doc.nodes.textValue]) {
          values?.index.forEach((n, i) => {
            inputs.set(n, snapshotRes.strings[values.value[i]!] ?? "");
          });
        }
        const checkedSet = new Set(doc.nodes.inputChecked?.index ?? []);
        doc.nodes.backendNodeId?.forEach((backendId, i) => {
          const li = layoutIndices.get(i);
          const styles: Record<string, string> = {};
          if (li !== undefined) {
            const rawStyles = doc.layout.styles[li] ?? [];
            for (let j = 0; j < rawStyles.length; j++) {
              const key = FULL_OBSERVE_STYLES[j];
              if (key !== undefined) {
                styles[key] = snapshotRes.strings[rawStyles[j]!] ?? "";
              }
            }
          }
          const paintOrder = li === undefined ? undefined : doc.layout.paintOrders?.[li];
          layouts.set(backendId, {
            bounds: li === undefined ? null : rectFromArray(doc.layout.bounds[li]),
            client: li === undefined ? null : rectFromArray(doc.layout.clientRects?.[li]),
            scroll: li === undefined ? null : rectFromArray(doc.layout.scrollRects?.[li]),
            styles,
            ...(paintOrder !== undefined ? { paintOrder } : {}),
            ...(inputs.has(i) ? { inputValue: inputs.get(i)! } : {}),
            ...(doc.nodes.inputChecked !== undefined ? { checked: checkedSet.has(i) } : {}),
          });
        });
      }
    }

    // In `mode: "ax"`, verify geometry + CSS visibility (opacity/display/visibility)
    // ONLY for exposed interactive AX nodes (bounded, zero DOMSnapshot).
    const axVisibility = new Map<
      number,
      { bounds: DOMBounds | null; rendered: boolean; inViewport: boolean }
    >();
    if (mode === "ax") {
      const exposedCandidates: Array<{ backendNodeId: number; cdpFrameId: string }> = [];
      const collectAxCandidates = (raw: RawDomNode, currentFrame: ObserveFrameDescriptor): void => {
        const attrs = parseAttributes(raw.attributes);
        const axNode = axByBackendId.get(raw.backendNodeId);
        if (
          isNodeInteractiveAx(raw, attrs, axNode) ||
          (restricted && isCapturableSecretDisplayNode(raw, attrs))
        ) {
          exposedCandidates.push({
            backendNodeId: raw.backendNodeId,
            cdpFrameId: currentFrame.cdpFrameId,
          });
        }
        for (const c of raw.children ?? []) collectAxCandidates(c, currentFrame);
        for (const s of raw.shadowRoots ?? []) collectAxCandidates(s, currentFrame);
        if (raw.contentDocument !== undefined) {
          const subFrame =
            raw.frameId !== undefined
              ? (frameByCdpId.get(raw.frameId) ?? currentFrame)
              : currentFrame;
          collectAxCandidates(raw.contentDocument, subFrame);
        }
      };
      collectAxCandidates(domRes.root, owningFrame);

      // Create one isolated world per distinct frame to verify computed CSS
      // visibility/opacity for exposed AX nodes without touching main world.
      const worldByFrame = new Map<string, number>();
      const objectGroup = `sw-ax-vis-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      try {
        const uniqueFrames = new Set(exposedCandidates.map((c) => c.cdpFrameId));
        await Promise.all(
          [...uniqueFrames].map(async (fid) => {
            const w = await client
              .send<{ executionContextId: number }>(
                "Page.createIsolatedWorld",
                { frameId: fid, worldName: "squirewright-ax-visibility" },
                sendOpts,
              )
              .catch(() => null);
            if (w !== null) worldByFrame.set(fid, w.executionContextId);
          }),
        );

        await Promise.all(
          exposedCandidates.map(async ({ backendNodeId, cdpFrameId }) => {
            let bounds: DOMBounds | null = null;
            try {
              const box = await client.send<{
                model?: { border?: number[]; content?: number[] };
              }>("DOM.getBoxModel", { backendNodeId }, sendOpts);
              const quad = box.model?.border ?? box.model?.content;
              if (quad !== undefined && quad.length >= 8) {
                bounds = quadToBounds(quad);
              }
            } catch {
              // Element has no box model (e.g. display:none / unrendered).
              axVisibility.set(backendNodeId, { bounds: null, rendered: false, inViewport: false });
              return;
            }

            if (bounds === null || bounds.width <= 0 || bounds.height <= 0) {
              axVisibility.set(backendNodeId, { bounds, rendered: false, inViewport: false });
              return;
            }

            let cssVisible = true;
            const worldId = worldByFrame.get(cdpFrameId);
            if (worldId !== undefined) {
              try {
                const resolved = await client.send<{ object?: { objectId?: string } }>(
                  "DOM.resolveNode",
                  { backendNodeId, executionContextId: worldId, objectGroup },
                  sendOpts,
                );
                if (resolved.object?.objectId !== undefined) {
                  const res = await client.send<{ result?: { value?: boolean } }>(
                    "Runtime.callFunctionOn",
                    {
                      objectId: resolved.object.objectId,
                      returnByValue: true,
                      functionDeclaration: `function() {
                        let el = this;
                        while (el && el.nodeType === 1) {
                          const s = getComputedStyle(el);
                          if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse" || Number(s.opacity) <= 0) {
                            return false;
                          }
                          const root = el.getRootNode ? el.getRootNode() : null;
                          el = el.parentElement || (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot ? root.host : null);
                        }
                        return true;
                      }`,
                    },
                    sendOpts,
                  );
                  if (res.result?.value === false) cssVisible = false;
                }
              } catch {
                // Keep box-model verdict if isolated-world style check fails.
              }
            }

            const rendered = cssVisible;
            const inViewport = rendered && boundsIntersectViewport(bounds, viewport);
            axVisibility.set(backendNodeId, { bounds, rendered, inViewport });
          }),
        );
      } finally {
        await client
          .send("Runtime.releaseObjectGroup", { objectGroup }, {
            sessionId,
            timeoutMs: 2_000,
          })
          .catch(() => undefined);
      }
    }

    // 2. Zero-Runtime.enable listener discovery (ONLY in "full" mode).
    const clickListenerNodes = new Set<number>();
    if (mode === "full") {
      let rootObjectId: string | undefined;
      try {
        const resolved = await client.send<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: domRes.root.backendNodeId },
          sendOpts,
        );
        rootObjectId = resolved.object?.objectId;
        if (rootObjectId !== undefined) {
          const ev = await client.send<{
            listeners: Array<{ type: string; backendNodeId?: number }>;
          }>(
            "DOMDebugger.getEventListeners",
            { objectId: rootObjectId, depth: -1, pierce: true },
            sendOpts,
          );
          const rawTags = new Map<number, string>();
          const indexTags = (n: RawDomNode): void => {
            if (n.nodeType === 1) rawTags.set(n.backendNodeId, n.nodeName.toLowerCase());
            for (const c of n.children ?? []) indexTags(c);
            for (const s of n.shadowRoots ?? []) indexTags(s);
            if (n.contentDocument !== undefined) indexTags(n.contentDocument);
          };
          indexTags(domRes.root);

          const matched: number[] = [];
          const seen = new Set<number>();
          for (const listener of ev.listeners) {
            const bid = listener.backendNodeId;
            if (bid === undefined || seen.has(bid)) continue;
            const tag = rawTags.get(bid);
            if (tag === undefined || tag === "html" || tag === "body") continue;
            const isCustom = tag.includes("-");
            if (
              !STANDARD_CLICK_LISTENER_TYPES.has(listener.type) &&
              !(isCustom && CUSTOM_EXTRA_LISTENER_TYPES.has(listener.type))
            ) {
              continue;
            }
            seen.add(bid);
            matched.push(bid);
          }
          listenerScan.total += matched.length;
          if (matched.length <= maxListenerMatches) {
            for (const bid of matched) clickListenerNodes.add(bid);
            listenerScan.retained += matched.length;
          } else {
            for (const bid of matched.slice(0, maxListenerMatches)) {
              clickListenerNodes.add(bid);
            }
            listenerScan.retained += maxListenerMatches;
            listenerScan.complete = false;
            listenerScan.truncated = true;
            omissions.push({
              kind: "listener_scan_truncated",
              framePath: owningFrame.isMainFrame ? null : owningFrame.framePath,
              url: owningFrame.frameUrl,
              listenerScan: {
                status: "truncated",
                retained: maxListenerMatches,
                total: matched.length,
                cap: maxListenerMatches,
              },
            });
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        listenerScan.complete = false;
        listenerScan.failed = true;
        listenerScan.errors.push({
          framePath: owningFrame.isMainFrame ? null : owningFrame.framePath,
          url: owningFrame.frameUrl,
          message,
        });
        omissions.push({
          kind: "listener_scan_failed",
          framePath: owningFrame.isMainFrame ? null : owningFrame.framePath,
          url: owningFrame.frameUrl,
          listenerScan: {
            status: "failed",
            retained: 0,
            error: message,
          },
        });
      } finally {
        if (rootObjectId !== undefined) {
          await client
            .send("Runtime.releaseObject", { objectId: rootObjectId }, {
              sessionId,
              timeoutMs: 2_000,
            })
            .catch(() => undefined);
        }
      }
    }

    // Pre-index <label for="..."> text and aria-errormessage target IDs so AX
    // enrichment and restricted observe can resolve labels & validation notices
    // without touching secret input values.
    const labelByForId = new Map<string, string>();
    const errorMessageTargetIds = new Set<string>();
    const preIndexLabels = (n: RawDomNode): void => {
      if (n.nodeType === 1) {
        const t = n.nodeName.toLowerCase();
        const a = parseAttributes(n.attributes);
        if (t === "label" && a.for !== undefined && a.for.length > 0) {
          const labelTxt = collectTextContent(n, 256, { skipCodeAndInputs: true });
          if (labelTxt.length > 0) labelByForId.set(a.for, labelTxt);
        }
        if (a["aria-errormessage"] !== undefined) {
          for (const errId of a["aria-errormessage"].split(/\s+/).filter(Boolean)) {
            errorMessageTargetIds.add(errId);
          }
        }
      }
      for (const c of n.children ?? []) preIndexLabels(c);
      for (const s of n.shadowRoots ?? []) preIndexLabels(s);
    };
    preIndexLabels(domRes.root);

    // 3. Build BrowserUseNode tree and InteractiveElement inventory.
    let axRootNodeBudget = mode === "ax" ? Math.max(64, maxElements * 4) : Number.POSITIVE_INFINITY;
    const buildNode = (
      raw: RawDomNode,
      currentFrame: ObserveFrameDescriptor,
      inClosedShadow: boolean,
    ): BrowserUseNode => {
      const attrs = parseAttributes(raw.attributes);
      const layout = layouts.get(raw.backendNodeId);
      const axNode = axByBackendId.get(raw.backendNodeId);
      const tag = raw.nodeName.toLowerCase();
      const id = `${prefix}${raw.backendNodeId}`;
      const isClosedShadowRoot =
        raw.nodeType === 11 && raw.shadowRootType?.toLowerCase() === "closed";
      const childClosedShadow = inClosedShadow || isClosedShadowRoot;

      if (!restricted && (tag === "input" || tag === "textarea") && layout !== undefined) {
        if (layout.inputValue !== undefined) attrs.value = layout.inputValue;
        if (layout.checked === true) attrs.checked = "true";
      }

      const exposedAx = isAxNodeExposed(axNode);
      let bounds: DOMBounds | null = layout?.bounds ?? null;
      let rendered = false;
      let inViewport = false;

      if (mode === "full") {
        rendered =
          layout !== undefined &&
          layout.bounds !== null &&
          layout.bounds.width > 0 &&
          layout.bounds.height > 0 &&
          layout.styles.display !== "none" &&
          layout.styles.visibility !== "hidden" &&
          layout.styles.visibility !== "collapse" &&
          !(Number(layout.styles.opacity ?? "1") <= 0);
        inViewport = rendered && boundsIntersectViewport(layout?.bounds ?? null, viewport);
      } else {
        const axVis = axVisibility.get(raw.backendNodeId);
        if (axVis !== undefined) {
          bounds = axVis.bounds;
          rendered = axVis.rendered;
          inViewport = axVis.inViewport;
        } else {
          rendered = exposedAx;
          inViewport = exposedAx;
        }
      }

      const scrollable =
        raw.isScrollable === true ||
        (layout?.scroll !== null &&
          layout?.scroll !== undefined &&
          layout?.client !== null &&
          layout?.client !== undefined &&
          (layout.scroll.height > layout.client.height + 1 ||
            layout.scroll.width > layout.client.width + 1));

      if (scrollable && layout?.scroll && layout?.client) {
        if (layout.scroll.y > 0) moreAbove = true;
        if (layout.scroll.height - layout.client.height - layout.scroll.y > 0) moreBelow = true;
      }

      const hasClickListener = clickListenerNodes.has(raw.backendNodeId);
      const axRole = axNode?.role?.value !== undefined ? String(axNode.role.value) : null;
      const axName = axNode?.name?.value !== undefined ? String(axNode.name.value) : "";

      // Collect bounded headings & live-region/validation notices in AX mode.
      // In restricted mode, NEVER emit page-authored heading or notice text (unknown
      // secrets can appear in headings or notices and cannot be pattern-redacted reliably).
      if (mode === "ax" && !restricted && raw.nodeType === 1 && rendered) {
        const lowerRole = (attrs.role ?? axRole ?? "").toLowerCase();
        const isHeading = HEADING_TAGS.has(tag) || lowerRole === "heading";
        if (isHeading) {
          const rawHeadingText = collectTextContent(raw, maxFieldBytes * 2) || axName || null;
          if (rawHeadingText !== null && rawHeadingText.length > 0) {
            if (headings.length >= DEFAULT_AX_MAX_HEADINGS) {
              truncated = true;
            } else {
              const boundedText = boundRequiredString(rawHeadingText);
              const levelFromTag = HEADING_TAGS.has(tag) ? Number.parseInt(tag.slice(1), 10) : NaN;
              const levelFromAttr = Number.parseInt(
                attrs["aria-level"] ?? String(axPropValue(axNode, "level") ?? ""),
                10,
              );
              const level = Number.isInteger(levelFromTag)
                ? levelFromTag
                : Number.isInteger(levelFromAttr) && levelFromAttr >= 1 && levelFromAttr <= 6
                  ? levelFromAttr
                  : 2;
              const entry = {
                level,
                text: boundedText,
                ...(currentFrame.isMainFrame
                  ? {}
                  : { framePath: boundRequiredString(currentFrame.framePath) }),
              };
              const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
              if (axAccumulatedBytes + entryBytes <= maxTotalBytes) {
                axAccumulatedBytes += entryBytes;
                headings.push(entry);
              } else {
                truncated = true;
              }
            }
          }
        }

        const ariaLive = attrs["aria-live"]?.toLowerCase();
        const isLiveNotice =
          LIVE_NOTICE_ROLES.has(lowerRole) ||
          ariaLive === "polite" ||
          ariaLive === "assertive" ||
          (attrs.id !== undefined && errorMessageTargetIds.has(attrs.id));
        if (isLiveNotice) {
          const noticeRaw = collectTextContent(raw, maxFieldBytes * 2) || axName;
          if (noticeRaw.length > 0) {
            const boundedNotice = boundRequiredString(noticeRaw);
            const dedupeKey = `${lowerRole}:${boundedNotice}`;
            if (!seenNotices.has(dedupeKey)) {
              if (notices.length >= DEFAULT_AX_MAX_NOTICES) {
                truncated = true;
              } else {
                const entry = {
                  role: boundRequiredString(lowerRole || "status"),
                  text: boundedNotice,
                  ...(ariaLive !== undefined && ariaLive !== "off" ? { live: ariaLive } : {}),
                  ...(currentFrame.isMainFrame
                    ? {}
                    : { framePath: boundRequiredString(currentFrame.framePath) }),
                };
                const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
                if (axAccumulatedBytes + entryBytes <= maxTotalBytes) {
                  axAccumulatedBytes += entryBytes;
                  seenNotices.add(dedupeKey);
                  notices.push(entry);
                } else {
                  truncated = true;
                }
              }
            }
          }
        }
      }

      // In restricted mode, return ZERO page-authored attributes or string AX properties.
      const nodeAttributes: Record<string, string> = restricted
        ? {}
        : mode === "ax"
          ? Object.fromEntries(
              Object.entries(attrs).map(([k, v]) => [k, boundRequiredString(v)]),
            )
          : attrs;

      const nodeValue = restricted
        ? ""
        : mode === "ax" && raw.nodeType === 3 && raw.nodeValue.length > maxFieldBytes
          ? boundRequiredString(raw.nodeValue)
          : raw.nodeValue;

      const nodeAxProperties = (axNode?.properties ?? [])
        .filter(
          (p) =>
            !restricted ||
            (SAFE_RESTRICTED_AX_PROPS.has(p.name) &&
              (typeof p.value?.value === "boolean" || typeof p.value?.value === "number")),
        )
        .map((p) => ({
          name: p.name,
          value:
            mode === "ax" && typeof p.value?.value === "string"
              ? boundRequiredString(p.value.value)
              : (p.value?.value ?? null),
        }));

      const node: BrowserUseNode = {
        id,
        nodeType: raw.nodeType,
        nodeName: raw.nodeName,
        value: nodeValue,
        attributes: nodeAttributes,
        visible: rendered && inViewport,
        rendered,
        snapshot: bounds !== null,
        bounds,
        cursor: layout?.styles.cursor ?? null,
        paintOrder: layout?.paintOrder ?? null,
        computedStyles: layout?.styles ?? null,
        scrollable,
        showScroll: tag === "iframe" || scrollable,
        scrollText: tag === "iframe" ? "scroll" : "",
        clickListener: hasClickListener,
        axRole,
        axIgnored: axNode?.ignored ?? !exposedAx,
        axProperties: nodeAxProperties,
        axChildIds: axNode?.childIds ?? null,
        shadowType: raw.shadowRootType ?? null,
        hiddenElements: [],
        hiddenContent: false,
        children: [],
        contentDocument: null,
      };

      const isSecretDisplay = restricted && isCapturableSecretDisplayNode(raw, attrs) && rendered;
      const interactive =
        mode === "ax"
          ? (isNodeInteractiveAx(raw, attrs, axNode) && rendered) || isSecretDisplay
          : isNodeInteractiveFull(raw, attrs, axNode, hasClickListener);

      if (interactive) {
        const selector = buildSelectorForRawNode(raw, attrs, childClosedShadow);
        const explicitLabelForInput =
          attrs.id !== undefined ? (labelByForId.get(attrs.id) ?? null) : null;

        // In restricted mode, strip ALL page-authored free text (visibleText, ariaLabel,
        // labelText, placeholder, title, href, value, selectOptions) and retain ONLY
        // allowlisted structural metadata so unknown secret formats can never leak.
        const rawVisibleText = restricted
          ? null
          : collectTextContent(raw, mode === "ax" ? maxFieldBytes * 2 : 160) || axName || null;
        const rawAriaLabel = restricted
          ? null
          : (attrs["aria-label"] ?? (axName.length > 0 ? axName : null));
        const rawLabelText = restricted
          ? null
          : axName.length > 0
            ? axName
            : explicitLabelForInput;

        const inputType =
          tag === "input"
            ? (attrs.type ?? "text").toLowerCase()
            : tag === "textarea"
              ? "textarea"
              : tag === "select"
                ? "select"
                : (attrs.type ?? null);

        const requiredFlag =
          attrs.required !== undefined ||
          attrs["aria-required"] === "true" ||
          axPropValue(axNode, "required") === true
            ? true
            : null;

        const axInvalidProp = axPropValue(axNode, "invalid");
        const invalidFlag =
          attrs["aria-invalid"] === "true" ||
          axInvalidProp === true ||
          (typeof axInvalidProp === "string" && axInvalidProp !== "false")
            ? true
            : null;

        const disabledFlag =
          attrs.disabled !== undefined ||
          attrs["aria-disabled"] === "true" ||
          axPropValue(axNode, "disabled") === true
            ? true
            : null;

        let selectOptions: Array<{ value: string; text: string }> | null = null;
        let selectedOptionText: string | null = null;
        if (tag === "select" && !restricted) {
          const extracted = extractSelectOptions(
            raw,
            DEFAULT_AX_MAX_SELECT_OPTIONS,
            boundRequiredString,
            () => {
              truncated = true;
            },
          );
          selectOptions = extracted.options;
          selectedOptionText = extracted.selectedText;
        }

        const rawValue = restricted
          ? null
          : (layout?.inputValue ??
              (axNode?.value?.value !== undefined ? String(axNode.value.value) : null) ??
              attrs.value ??
              null);

        const binding: ObservedBackendNodeBinding = {
          observationIdentity: id,
          backendNodeId: raw.backendNodeId,
          cdpSessionId: currentFrame.cdpSessionId,
          cdpFrameId: currentFrame.cdpFrameId,
          frameId: currentFrame.frameId,
          framePath: currentFrame.framePath,
          frameOrigin: currentFrame.frameOrigin,
          frameUrl: currentFrame.frameUrl,
          inClosedShadow: childClosedShadow,
          selector,
        };
        const mintedRef = input.mintRef?.(binding);

        const safeRestrictedTag = allowlistEnumeratedToken(tag, ENUMERATED_HTML_TAGS) ?? "element";

        const element: InteractiveElement = {
          observationIdentity: boundRequiredString(id),
          ...(mintedRef !== undefined ? { ref: mintedRef } : {}),
          index: nextIndex,
          tag: boundRequiredString(restricted ? safeRestrictedTag : tag),
          type: boundField(
            restricted
              ? allowlistEnumeratedToken(attrs.type ?? null, ENUMERATED_INPUT_TYPES)
              : (attrs.type ?? null),
          ),
          inputType: boundField(
            restricted
              ? allowlistEnumeratedToken(inputType, ENUMERATED_INPUT_TYPES)
              : inputType,
          ),
          // Restricted mode NEVER returns page-authored ids, names, testIds, labels,
          // placeholders, titles, hrefs, or text — only broker-generated refs and
          // closed-set enumerated HTML/ARIA metadata.
          id: restricted ? null : boundField(attrs.id ?? null),
          name: restricted ? null : boundField(attrs.name ?? null),
          placeholder: restricted ? null : boundField(attrs.placeholder ?? null),
          ariaLabel: boundField(rawAriaLabel),
          role: boundField(
            restricted
              ? allowlistEnumeratedToken(attrs.role ?? axRole, ENUMERATED_ARIA_ROLES)
              : (attrs.role ?? axRole),
          ),
          labelText: boundField(rawLabelText),
          visibleText: boundField(rawVisibleText),
          selector: boundRequiredString(restricted ? safeRestrictedTag : selector),
          visible: rendered,
          inViewport,
          inConsentWidget: false,
          href: restricted ? null : boundField(attrs.href ?? null),
          title: restricted ? null : boundField(attrs.title ?? null),
          testId: restricted
            ? null
            : boundField(
                attrs["data-testid"] ??
                  attrs["data-test"] ??
                  attrs["data-cy"] ??
                  attrs["data-qa"] ??
                  null,
              ),
          autocomplete: boundField(
            restricted
              ? allowlistEnumeratedToken(attrs.autocomplete ?? null, ENUMERATED_AUTOCOMPLETE_TOKENS)
              : (attrs.autocomplete ?? null),
          ),
          value: boundField(rawValue),
          checked: layout?.checked ?? (attrs.checked !== undefined ? true : null),
          disabled: disabledFlag,
          ...(requiredFlag !== null ? { required: requiredFlag } : {}),
          ...(invalidFlag !== null ? { invalid: invalidFlag } : {}),
          ...(selectOptions !== null ? { selectOptions, selectedOptionText } : {}),
          ...(currentFrame.isMainFrame
            ? {}
            : {
                frameOrigin: boundRequiredString(currentFrame.frameOrigin),
                frameUrl: boundRequiredString(
                  restricted ? currentFrame.frameOrigin : currentFrame.frameUrl,
                ),
                framePath: boundRequiredString(currentFrame.framePath),
              }),
        };

        if (mode === "ax") {
          const elemBytes = Buffer.byteLength(JSON.stringify(element), "utf8");
          if (elements.length >= maxElements || axAccumulatedBytes + elemBytes > maxTotalBytes) {
            truncated = true;
          } else {
            axAccumulatedBytes += elemBytes;
            nextIndex += 1;
            elements.push(element);
            nodeElements.set(id, element);
            bindings.push(binding);
          }
        } else {
          nextIndex += 1;
          elements.push(element);
          nodeElements.set(id, element);
          bindings.push(binding);
        }
      }

      for (const child of raw.children ?? []) {
        if (mode === "ax") {
          if (axRootNodeBudget <= 0) {
            truncated = true;
            break;
          }
          if (child.nodeType === 1) {
            const childTag = child.nodeName.toLowerCase();
            if (
              childTag === "script" ||
              childTag === "style" ||
              childTag === "meta" ||
              childTag === "link"
            ) {
              continue;
            }
          }
          axRootNodeBudget -= 1;
        }
        node.children.push(buildNode(child, currentFrame, childClosedShadow));
      }
      for (const shadow of raw.shadowRoots ?? []) {
        if (mode === "ax" && axRootNodeBudget <= 0) {
          truncated = true;
          break;
        }
        node.children.push(buildNode(shadow, currentFrame, childClosedShadow));
      }
      if (raw.contentDocument !== undefined) {
        const subFrame =
          raw.frameId !== undefined
            ? (frameByCdpId.get(raw.frameId) ?? currentFrame)
            : currentFrame;
        node.contentDocument = buildNode(raw.contentDocument, subFrame, false);
      } else if (raw.frameId !== undefined) {
        const oopifRoot = capturedSessionRoots.get(raw.frameId);
        if (oopifRoot !== undefined) {
          node.contentDocument = oopifRoot;
        }
      }

      return node;
    };

    return buildNode(domRes.root, owningFrame, false);
  };

  let sessionIdx = 1;
  for (const [sessionId, sessionFrames] of sessions) {
    if (sessionId === mainSessionId) continue;
    const prefix = `s${sessionIdx++}:`;
    try {
      const root = await captureSession(sessionId, sessionFrames, prefix);
      for (const f of sessionFrames) {
        capturedSessionRoots.set(f.cdpFrameId, root);
      }
    } catch {
      const target = sessionFrames[0];
      const safeFramePath =
        target?.framePath !== undefined && /^(?:main|\d+(?:\/\d+)*)$/.test(target.framePath)
          ? target.framePath
          : null;
      omissions.push({
        kind: "frame_attach_failed",
        framePath: safeFramePath,
        url: restricted ? (target?.frameOrigin ?? "") : (target?.frameUrl ?? ""),
      });
    }
  }

  const mainSessionFrames = sessions.get(mainSessionId) ?? [mainFrame];
  const rawRoot = await captureSession(mainSessionId, mainSessionFrames, "m:");
  // In restricted mode, NEVER compute or return `dynamics` because it embeds
  // raw tag names from frame and shadow trees (including custom element tags).
  let dynamics = restricted ? "" : browserUseDynamicsSignature(rawRoot);

  // In `mode: "ax"` or `restricted` mode, replace the full DOM mirror with a
  // compact structural root stub containing ZERO page-authored node names or
  // attributes so the complete serialized capture respects `maxTotalBytes` and
  // cannot leak unknown-format markers.
  const finalRoot: BrowserUseNode =
    mode === "ax" || restricted
      ? {
          id: restricted ? "0" : rawRoot.id,
          nodeType: restricted ? 9 : rawRoot.nodeType,
          nodeName: restricted ? "#document" : rawRoot.nodeName,
          value: "",
          attributes: {},
          visible: restricted ? true : rawRoot.visible,
          ...(restricted ? {} : rawRoot.rendered !== undefined ? { rendered: rawRoot.rendered } : {}),
          snapshot: false,
          bounds: null,
          cursor: null,
          paintOrder: null,
          computedStyles: null,
          scrollable: restricted ? false : rawRoot.scrollable,
          showScroll: false,
          scrollText: "",
          clickListener: false,
          axRole: restricted ? "RootWebArea" : rawRoot.axRole,
          ...(restricted ? {} : rawRoot.axIgnored !== undefined ? { axIgnored: rawRoot.axIgnored } : {}),
          axProperties: [],
          axChildIds: null,
          shadowType: null,
          hiddenElements: [],
          hiddenContent: false,
          children: [],
          contentDocument: null,
        }
      : rawRoot;

  const finalHeadings = restricted ? [] : headings;
  const finalNotices = restricted ? [] : notices;

  const buildCaptureResult = (): BrowserUseCapture => ({
    root: finalRoot,
    elements,
    nodeElements,
    moreAbove,
    moreBelow,
    dynamics,
    omissions,
    ...(mode === "full" ? { listenerScan } : {}),
    ...(mode === "ax" ? { headings: finalHeadings, notices: finalNotices, truncated } : {}),
    ...(restricted ? { restricted: true } : {}),
  });

  if (mode === "ax") {
    const serializedBytes = (): number => Buffer.byteLength(JSON.stringify(buildCaptureResult()), "utf8");
    while (serializedBytes() > maxTotalBytes) {
      truncated = true;
      if (finalNotices.length > 0) {
        finalNotices.pop();
        continue;
      }
      if (finalHeadings.length > 0) {
        finalHeadings.pop();
        continue;
      }
      if (elements.length > 0) {
        const dropped = elements.pop()!;
        nodeElements.delete(dropped.observationIdentity ?? String(dropped.index));
        bindings.pop();
        continue;
      }
      if (omissions.length > 0) {
        omissions.pop();
        continue;
      }
      if (dynamics.length > 0) {
        dynamics = "";
        continue;
      }
      break;
    }
    const finalBytes = serializedBytes();
    if (finalBytes > maxTotalBytes) {
      throw new BrokerRefusal(
        "observe_budget_exceeded",
        `Serialized AX observation (${finalBytes} bytes) exceeds requested maxTotalBytes (${maxTotalBytes})`,
      );
    }
  }

  input.onBindings?.(bindings);
  return buildCaptureResult();
}
