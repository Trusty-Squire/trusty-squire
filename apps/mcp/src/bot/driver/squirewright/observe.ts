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
  maxListenerMatches?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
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

function collectTextContent(raw: RawDomNode, maxChars = 160): string {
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
    for (const child of n.children ?? []) walk(child);
    for (const shadow of n.shadowRoots ?? []) walk(shadow);
  };
  walk(raw);
  return parts.join(" ").trim().slice(0, maxChars);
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
        if (isNodeInteractiveAx(raw, attrs, axNode)) {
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

    // 3. Build BrowserUseNode tree and InteractiveElement inventory.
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

      if ((tag === "input" || tag === "textarea") && layout !== undefined) {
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

      const node: BrowserUseNode = {
        id,
        nodeType: raw.nodeType,
        nodeName: raw.nodeName,
        value: raw.nodeValue,
        attributes: attrs,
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
        axProperties: (axNode?.properties ?? []).map((p) => ({
          name: p.name,
          value: p.value?.value ?? null,
        })),
        axChildIds: axNode?.childIds ?? null,
        shadowType: raw.shadowRootType ?? null,
        hiddenElements: [],
        hiddenContent: false,
        children: [],
        contentDocument: null,
      };

      const interactive =
        mode === "ax"
          ? isNodeInteractiveAx(raw, attrs, axNode) && rendered
          : isNodeInteractiveFull(raw, attrs, axNode, hasClickListener);

      if (interactive) {
        const selector = buildSelectorForRawNode(raw, attrs, childClosedShadow);
        const visibleText = collectTextContent(raw) || axName || null;
        const element: InteractiveElement = {
          observationIdentity: id,
          index: nextIndex++,
          tag,
          type: attrs.type ?? null,
          id: attrs.id ?? null,
          name: attrs.name ?? null,
          placeholder: attrs.placeholder ?? null,
          ariaLabel: attrs["aria-label"] ?? (axName.length > 0 ? axName : null),
          role: attrs.role ?? axRole,
          labelText: axName.length > 0 ? axName : null,
          visibleText,
          selector,
          visible: rendered,
          inViewport,
          inConsentWidget: false,
          href: attrs.href ?? null,
          title: attrs.title ?? null,
          testId:
            attrs["data-testid"] ??
            attrs["data-test"] ??
            attrs["data-cy"] ??
            attrs["data-qa"] ??
            null,
          autocomplete: attrs.autocomplete ?? null,
          value:
            layout?.inputValue ??
            (axNode?.value?.value !== undefined ? String(axNode.value.value) : null) ??
            attrs.value ??
            null,
          checked: layout?.checked ?? (attrs.checked !== undefined ? true : null),
          disabled:
            attrs.disabled !== undefined || attrs["aria-disabled"] === "true" ? true : null,
          ...(currentFrame.isMainFrame
            ? {}
            : {
                frameOrigin: currentFrame.frameOrigin,
                frameUrl: currentFrame.frameUrl,
                framePath: currentFrame.framePath,
              }),
        };
        elements.push(element);
        nodeElements.set(id, element);
        bindings.push({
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
        });
      }

      for (const child of raw.children ?? []) {
        if (mode === "ax" && child.nodeType === 1) {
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
        node.children.push(buildNode(child, currentFrame, childClosedShadow));
      }
      for (const shadow of raw.shadowRoots ?? []) {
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
      omissions.push({
        kind: "frame_attach_failed",
        framePath: target?.framePath ?? null,
        url: target?.frameUrl ?? "",
      });
    }
  }

  const mainSessionFrames = sessions.get(mainSessionId) ?? [mainFrame];
  const root = await captureSession(mainSessionId, mainSessionFrames, "m:");

  input.onBindings?.(bindings);

  return {
    root,
    elements,
    nodeElements,
    moreAbove,
    moreBelow,
    dynamics: browserUseDynamicsSignature(root),
    omissions,
    ...(mode === "full" ? { listenerScan } : {}),
  };
}
