// Direct `backendNodeId` target resolution, occlusion hit-testing, and action
// dispatch engine for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Most internal JS helpers execute in ephemeral isolated worlds
// (`Page.createIsolatedWorld` + `DOM.resolveNode({ executionContextId })` +
// `Runtime.releaseObjectGroup`). Supports main documents, same-process iframes,
// closed shadow roots, and cross-origin OOPIFs via `DOM.scrollIntoViewIfNeeded`
// -> `DOM.getBoxModel` -> mandatory positive `DOM.getNodeForLocation` hit-test
// -> active-element-bound human-cadence `Input.dispatch*`.

import { BrokerRefusal } from "../../broker/refusal.js";
import type { ClickMethod, FrameTarget, OpaqueDriverTarget, OpaqueTargetRef } from "../types.js";
import type { RawCdpClient } from "./cdp-client.js";
import {
  dispatchHumanClick,
  dispatchHumanType,
  dispatchHumanWheel,
  dispatchKeyPress,
  generateKeystrokeDelays,
  type PointerPoint,
  type RandomSource,
} from "./human-input.js";

export interface LiveFrameRecord {
  readonly cdpFrameId: string;
  readonly frameId: string;
  readonly parentCdpFrameId: string | null;
  readonly cdpSessionId: string;
  readonly url: string;
  readonly origin: string;
  readonly framePath: string;
  readonly frameDocGen: number;
  readonly isMainFrame: boolean;
}

export interface ResolvedTargetRecord {
  readonly backendNodeId: number;
  readonly cdpSessionId: string;
  readonly cdpFrameId: string;
  readonly frame: LiveFrameRecord;
}

export interface ActionContext {
  readonly client: RawCdpClient;
  readonly mainSessionId: string;
  readonly mainCdpFrameId: string;
  readonly humanize: boolean;
  readonly rng?: RandomSource;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  getPointer(): PointerPoint;
  setPointer(next: PointerPoint): void;
  /** Re-validates page handle docGen AND optional pinned frame docGen/origin. */
  revalidate(pinnedFrame?: FrameTarget): void;
  /** Resolve a live frame record by FrameTarget (enforcing pinned docGen/origin). */
  resolveFrame(target: FrameTarget): LiveFrameRecord;
  /** Return the main frame record. */
  getMainFrame(): LiveFrameRecord;
  /** Return a live frame record by CDP frameId. */
  getFrameByCdpId(cdpFrameId: string): LiveFrameRecord | undefined;
  /** Resolve an opaque target ref to its selector/backendNodeId/frame. */
  resolveRef(ref: OpaqueTargetRef): {
    selector: string;
    backendNodeId?: number;
    cdpSessionId?: string;
    cdpFrameId?: string;
    frame?: FrameTarget;
  };
  /** Run an input action with native JS dialog interruption so dialogs never hang. */
  withDialogInterrupt<T>(action: () => Promise<T>): Promise<T>;
}

interface RawDomNodeMinimal {
  nodeId?: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  attributes?: string[];
  children?: RawDomNodeMinimal[];
  shadowRoots?: RawDomNodeMinimal[];
  contentDocument?: RawDomNodeMinimal;
  frameId?: string;
}

function parseNthSelector(selector: string): { css: string; nth: number | null } {
  const match = selector.match(/^(.*?)\s*>>\s*nth=(\d+)\s*$/);
  if (match !== null) {
    return { css: match[1]!.trim(), nth: Number.parseInt(match[2]!, 10) };
  }
  return { css: selector.trim(), nth: null };
}

function parseAttrMap(attrs?: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (attrs === undefined) return out;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    out[attrs[i]!] = attrs[i + 1]!;
  }
  return out;
}

/**
 * Minimal matcher for pierced DOM (including closed shadow roots) when open-DOM
 * `querySelectorAll` cannot see inside a closed shadow tree.
 */
function rawNodeMatchesSimpleSelector(node: RawDomNodeMinimal, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  const attrs = parseAttrMap(node.attributes);
  const tag = node.nodeName.toLowerCase();
  const s = selector.trim();
  if (s === "*") return true;

  if (s.includes(",")) {
    return s.split(",").some((part) => rawNodeMatchesSimpleSelector(node, part));
  }

  let rest = s;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9_-]*)/);
  if (tagMatch !== null) {
    if (tag !== tagMatch[1]!.toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith("#")) {
      const m = rest.match(/^#((?:\\.|[A-Za-z0-9_-])+)/);
      if (m === null) return false;
      const expected = m[1]!.replace(/\\(.)/g, "$1");
      if (attrs.id !== expected) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(".")) {
      const m = rest.match(/^\.((?:\\.|[A-Za-z0-9_-])+)/);
      if (m === null) return false;
      const expected = m[1]!.replace(/\\(.)/g, "$1");
      const classes = (attrs.class ?? "").split(/\s+/).filter(Boolean);
      if (!classes.includes(expected)) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = rest.match(/^\[([^\s=\]]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (m === null) return false;
      const attrName = m[1]!;
      const expected = m[2] ?? m[3] ?? m[4];
      if (!(attrName in attrs)) return false;
      if (expected !== undefined && attrs[attrName] !== expected) return false;
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Query matching `backendNodeId`s for a CSS selector inside a specific frame:
 * 1. First queries in an ephemeral isolated world (standard CSS + open shadow roots).
 * 2. If zero matches are found, falls back to piercing `DOM.getDocument({ depth: -1, pierce: true })`
 *    so elements inside **closed shadow roots** are still directly addressable.
 * 3. Rejects ambiguous selectors (>1 match without `>> nth=N`) with `ambiguous_locator`.
 */
async function resolveSelectorBackendNodeId(
  ctx: ActionContext,
  frame: LiveFrameRecord,
  rawSelector: string,
): Promise<number> {
  const sendOpts = {
    sessionId: frame.cdpSessionId,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };

  if (rawSelector.startsWith("backend:")) {
    const bid = Number.parseInt(rawSelector.slice("backend:".length), 10);
    if (!Number.isInteger(bid) || bid <= 0) {
      throw new Error(`invalid_backend_selector: ${rawSelector}`);
    }
    return bid;
  }

  const { css, nth } = parseNthSelector(rawSelector);
  const objectGroup = `sw-sel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let openMatchIds: number[] = [];
  try {
    const world = await ctx.client.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId: frame.cdpFrameId, worldName: "squirewright-selector" },
      sendOpts,
    );
    const evalRes = await ctx.client.send<{
      result?: { objectId?: string };
      exceptionDetails?: { text?: string };
    }>(
      "Runtime.evaluate",
      {
        contextId: world.executionContextId,
        objectGroup,
        returnByValue: false,
        expression: `(() => {
          const roots = [document];
          const getShadow = Object.getOwnPropertyDescriptor(Element.prototype, "shadowRoot")?.get;
          for (let i = 0; i < roots.length; i++) {
            for (const el of roots[i].querySelectorAll("*")) {
              const sr = getShadow?.call(el);
              if (sr) roots.push(sr);
            }
          }
          const matches = [];
          for (const root of roots) {
            try {
              for (const el of root.querySelectorAll(${JSON.stringify(css)})) {
                matches.push(el);
              }
            } catch {
              // Invalid CSS selector in one root; ignore.
            }
          }
          return matches;
        })()`,
      },
      sendOpts,
    );
    if (evalRes.result?.objectId !== undefined) {
      const props = await ctx.client.send<{
        result: Array<{ name: string; value?: { objectId?: string } }>;
      }>(
        "Runtime.getProperties",
        { objectId: evalRes.result.objectId, ownProperties: true },
        sendOpts,
      );
      const indexed = props.result
        .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId !== undefined)
        .sort((a, b) => Number(a.name) - Number(b.name));

      if (indexed.length > 1 && nth === null) {
        throw new Error(
          `ambiguous_locator: selector ${JSON.stringify(rawSelector)} matched ${indexed.length} elements`,
        );
      }

      const chosen = nth !== null ? indexed[nth] : indexed[0];
      if (chosen?.value?.objectId !== undefined) {
        const desc = await ctx.client.send<{ node: { backendNodeId: number } }>(
          "DOM.describeNode",
          { objectId: chosen.value.objectId },
          sendOpts,
        );
        openMatchIds = [desc.node.backendNodeId];
      }
    }
  } finally {
    await ctx.client
      .send("Runtime.releaseObjectGroup", { objectGroup }, {
        sessionId: frame.cdpSessionId,
        timeoutMs: 2_000,
      })
      .catch(() => undefined);
  }

  if (openMatchIds.length === 1) {
    return openMatchIds[0]!;
  }

  // Pierced DOM fallback (reaches inside closed shadow roots).
  const domRes = await ctx.client.send<{ root: RawDomNodeMinimal }>(
    "DOM.getDocument",
    { depth: -1, pierce: true },
    sendOpts,
  );

  const findFrameRoot = (node: RawDomNodeMinimal): RawDomNodeMinimal | null => {
    if (frame.isMainFrame || frame.cdpSessionId !== ctx.mainSessionId) {
      return domRes.root;
    }
    if (node.frameId === frame.cdpFrameId && node.contentDocument !== undefined) {
      return node.contentDocument;
    }
    for (const c of node.children ?? []) {
      const found = findFrameRoot(c);
      if (found !== null) return found;
    }
    for (const s of node.shadowRoots ?? []) {
      const found = findFrameRoot(s);
      if (found !== null) return found;
    }
    if (node.contentDocument !== undefined) {
      const found = findFrameRoot(node.contentDocument);
      if (found !== null) return found;
    }
    return null;
  };

  const searchRoot = findFrameRoot(domRes.root);
  if (searchRoot === null) {
    throw new Error(`target_not_found: frame ${frame.framePath} document unavailable`);
  }

  const piercedMatches: number[] = [];
  const walkPierced = (node: RawDomNodeMinimal): void => {
    if (rawNodeMatchesSimpleSelector(node, css)) {
      piercedMatches.push(node.backendNodeId);
    }
    for (const c of node.children ?? []) walkPierced(c);
    for (const s of node.shadowRoots ?? []) walkPierced(s);
  };
  walkPierced(searchRoot);

  if (piercedMatches.length === 0) {
    throw new Error(`target_not_found: selector ${JSON.stringify(rawSelector)} matched 0 elements`);
  }
  if (piercedMatches.length > 1 && nth === null) {
    throw new Error(
      `ambiguous_locator: selector ${JSON.stringify(rawSelector)} matched ${piercedMatches.length} elements`,
    );
  }
  const picked = nth !== null ? piercedMatches[nth] : piercedMatches[0];
  if (picked === undefined) {
    throw new Error(
      `target_not_found: selector ${JSON.stringify(rawSelector)} index ${String(nth)} out of range`,
    );
  }
  return picked;
}

/** Resolve any `OpaqueDriverTarget` to its live `(backendNodeId, cdpSessionId, frame)`. */
export async function resolveDriverTarget(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
): Promise<ResolvedTargetRecord> {
  if (target.kind === "ref") {
    ctx.revalidate(target.frame);
    const record = ctx.resolveRef(target.ref);
    const pinnedFrame = target.frame ?? record.frame;
    if (pinnedFrame !== undefined) ctx.revalidate(pinnedFrame);
    const frame =
      pinnedFrame !== undefined
        ? ctx.resolveFrame(pinnedFrame)
        : record.cdpFrameId !== undefined
          ? (ctx.getFrameByCdpId(record.cdpFrameId) ?? ctx.getMainFrame())
          : ctx.getMainFrame();
    if (record.backendNodeId !== undefined && record.cdpSessionId === frame.cdpSessionId) {
      // Verify live DOM node identity before dispatch: if an SPA replaced or
      // detached the element in-place without top-level navigation, reject
      // immediately with `target_stale` instead of acting on a stale or wrong node.
      const isConnected = await verifyBackendNodeConnected(
        ctx.client,
        frame.cdpSessionId,
        frame.cdpFrameId,
        record.backendNodeId,
        {
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
      if (!isConnected) {
        throw new BrokerRefusal(
          "target_stale",
          "Target ref is stale: DOM element was detached or replaced in-place",
        );
      }
      return {
        backendNodeId: record.backendNodeId,
        cdpSessionId: frame.cdpSessionId,
        cdpFrameId: frame.cdpFrameId,
        frame,
      };
    }
    const backendNodeId = await resolveSelectorBackendNodeId(ctx, frame, record.selector);
    return {
      backendNodeId,
      cdpSessionId: frame.cdpSessionId,
      cdpFrameId: frame.cdpFrameId,
      frame,
    };
  }

  if (target.kind === "frame") {
    ctx.revalidate(target.frame);
    const frame = ctx.resolveFrame(target.frame);
    const backendNodeId = await resolveSelectorBackendNodeId(ctx, frame, target.selector);
    return {
      backendNodeId,
      cdpSessionId: frame.cdpSessionId,
      cdpFrameId: frame.cdpFrameId,
      frame,
    };
  }

  ctx.revalidate();
  const mainFrame = ctx.getMainFrame();
  const backendNodeId = await resolveSelectorBackendNodeId(ctx, mainFrame, target.selector);
  return {
    backendNodeId,
    cdpSessionId: mainFrame.cdpSessionId,
    cdpFrameId: mainFrame.cdpFrameId,
    frame: mainFrame,
  };
}

function quadBounds(quad: number[]): { x: number; y: number; width: number; height: number } {
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Resolve an element's viewport bounding box in its own frame coordinates via CDP. */
export async function getElementViewportBox(
  client: RawCdpClient,
  sessionId: string,
  backendNodeId: number,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ x: number; y: number; width: number; height: number }> {
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  try {
    const box = await client.send<{
      model?: { border?: number[]; content?: number[]; width?: number; height?: number };
    }>("DOM.getBoxModel", { backendNodeId }, sendOpts);
    const quad = box.model?.border ?? box.model?.content;
    if (quad !== undefined && quad.length >= 8) {
      return quadBounds(quad);
    }
  } catch {
    // Fall back to getContentQuads for inline/split elements.
  }

  const quadsRes = await client.send<{ quads?: number[][] }>(
    "DOM.getContentQuads",
    { backendNodeId },
    sendOpts,
  );
  const firstQuad = quadsRes.quads?.[0];
  if (firstQuad === undefined || firstQuad.length < 8) {
    throw new Error("element_not_visible: target has no layout box");
  }
  return quadBounds(firstQuad);
}

/**
 * Compute cumulative viewport offset `(offsetX, offsetY)` of `frame` inside the
 * top-level page, plus the immediate top-level `<iframe>` owner `backendNodeId`
 * (for cross-frame occlusion hit-testing).
 */
export async function computeFrameViewportOffset(
  ctx: ActionContext,
  frame: LiveFrameRecord,
): Promise<{ offsetX: number; offsetY: number; topOwnerBackendNodeId: number | null }> {
  let offsetX = 0;
  let offsetY = 0;
  let topOwnerBackendNodeId: number | null = null;
  let cursor: LiveFrameRecord | undefined = frame;

  while (cursor !== undefined && !cursor.isMainFrame && cursor.parentCdpFrameId !== null) {
    const parent = ctx.getFrameByCdpId(cursor.parentCdpFrameId);
    if (parent === undefined) break;
    const ownerRes = await ctx.client.send<{ backendNodeId?: number }>(
      "DOM.getFrameOwner",
      { frameId: cursor.cdpFrameId },
      {
        sessionId: parent.cdpSessionId,
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    if (ownerRes.backendNodeId === undefined) break;
    const ownerBox = await getElementViewportBox(
      ctx.client,
      parent.cdpSessionId,
      ownerRes.backendNodeId,
      {
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    offsetX += ownerBox.x;
    offsetY += ownerBox.y;
    if (parent.isMainFrame) {
      topOwnerBackendNodeId = ownerRes.backendNodeId;
    }
    cursor = parent;
  }

  return { offsetX, offsetY, topOwnerBackendNodeId };
}

/**
 * Check whether `hitBackendNodeId` is the target `targetBackendNodeId` or lies
 * within its composed subtree (descendants + open/closed shadow roots) or is a
 * label associated with it.
 */
async function isHitNodeSameOrDescendant(
  client: RawCdpClient,
  sessionId: string,
  targetBackendNodeId: number,
  hitBackendNodeId: number,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (hitBackendNodeId === targetBackendNodeId) return true;
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  try {
    const desc = await client.send<{ node: RawDomNodeMinimal }>(
      "DOM.describeNode",
      { backendNodeId: targetBackendNodeId, depth: -1, pierce: true },
      sendOpts,
    );
    const contains = (node: RawDomNodeMinimal): boolean => {
      if (node.backendNodeId === hitBackendNodeId) return true;
      for (const c of node.children ?? []) {
        if (contains(c)) return true;
      }
      for (const s of node.shadowRoots ?? []) {
        if (contains(s)) return true;
      }
      return false;
    };
    if (contains(desc.node)) return true;
  } catch {
    // Fall through to label check.
  }

  try {
    const hitDesc = await client.send<{ node: RawDomNodeMinimal }>(
      "DOM.describeNode",
      { backendNodeId: hitBackendNodeId, depth: 4, pierce: true },
      sendOpts,
    );
    if (hitDesc.node.nodeName.toLowerCase() === "label") {
      const containsTarget = (node: RawDomNodeMinimal): boolean => {
        if (node.backendNodeId === targetBackendNodeId) return true;
        for (const c of node.children ?? []) {
          if (containsTarget(c)) return true;
        }
        return false;
      };
      if (containsTarget(hitDesc.node)) return true;
    }
  } catch {
    // Ignore.
  }

  return false;
}

/**
 * Read the layout-viewport scroll offset (`pageX`, `pageY`) for a CDP session.
 * `DOM.getBoxModel` / `DOM.getContentQuads` return viewport-relative CSS
 * coordinates, whereas `DOM.getNodeForLocation` expects document-space
 * coordinates (`viewport + scrollOffset`). Falls back to `{ pageX: 0, pageY: 0 }`
 * when a minimal test stub does not implement `Page.getLayoutMetrics`.
 */
async function getSessionScrollOffset(
  client: RawCdpClient,
  sessionId: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ pageX: number; pageY: number }> {
  try {
    const metrics = await client.send<{
      cssLayoutViewport?: { pageX?: number; pageY?: number };
      layoutViewport?: { pageX?: number; pageY?: number };
    }>("Page.getLayoutMetrics", undefined, {
      sessionId,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const rawX = metrics?.cssLayoutViewport?.pageX ?? metrics?.layoutViewport?.pageX;
    const rawY = metrics?.cssLayoutViewport?.pageY ?? metrics?.layoutViewport?.pageY;
    const pageX = typeof rawX === "number" && Number.isFinite(rawX) ? rawX : 0;
    const pageY = typeof rawY === "number" && Number.isFinite(rawY) ? rawY : 0;
    return { pageX, pageY };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return { pageX: 0, pageY: 0 };
  }
}

/**
 * Scroll target into view, resolve its viewport box, translate across frames,
 * and verify a MANDATORY POSITIVE hit-test via `DOM.getNodeForLocation`.
 * Fails closed on occlusion, missing hit-test nodes, or hit-test protocol errors.
 */
export async function resolveActionablePoint(
  ctx: ActionContext,
  resolved: ResolvedTargetRecord,
  pinnedFrame?: FrameTarget,
): Promise<{ pagePoint: PointerPoint; framePoint: PointerPoint }> {
  ctx.revalidate(pinnedFrame);
  const sendOpts = {
    sessionId: resolved.cdpSessionId,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };

  await ctx.client
    .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: resolved.backendNodeId }, sendOpts)
    .catch(() => undefined);

  const box = await getElementViewportBox(
    ctx.client,
    resolved.cdpSessionId,
    resolved.backendNodeId,
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    },
  );
  if (box.width <= 0 || box.height <= 0) {
    throw new Error("element_not_visible: target has zero dimensions");
  }

  const framePoint: PointerPoint = {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };

  // In Chrome CDP, `DOM.getBoxModel` on the main session ALREADY returns
  // top-level viewport coordinates for same-process child iframes. Only
  // cross-process OOPIF sessions return frame-local coordinates that need
  // cumulative ancestor iframe offsets added.
  const isOopifChild =
    !resolved.frame.isMainFrame && resolved.cdpSessionId !== ctx.mainSessionId;

  let pagePoint: PointerPoint = framePoint;
  let topOwnerBackendNodeId: number | null = null;
  if (isOopifChild) {
    const off = await computeFrameViewportOffset(ctx, resolved.frame);
    pagePoint = {
      x: framePoint.x + off.offsetX,
      y: framePoint.y + off.offsetY,
    };
    topOwnerBackendNodeId = off.topOwnerBackendNodeId;
  }

  // Mandatory positive hit-test inside the target's own session (fail closed on
  // missing backendNodeId OR protocol error). `DOM.getNodeForLocation` operates
  // in document coordinates, so add the session's layout-viewport scroll offset
  // while keeping returned `pagePoint`/`framePoint` in viewport coordinates.
  const sessionHitPoint = isOopifChild ? framePoint : pagePoint;
  const sessionScroll = await getSessionScrollOffset(
    ctx.client,
    resolved.cdpSessionId,
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    },
  );
  const sessionHitX = Math.round(sessionHitPoint.x + sessionScroll.pageX);
  const sessionHitY = Math.round(sessionHitPoint.y + sessionScroll.pageY);
  let hit: { backendNodeId?: number };
  try {
    hit = await ctx.client.send<{ backendNodeId?: number }>(
      "DOM.getNodeForLocation",
      {
        x: sessionHitX,
        y: sessionHitY,
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false,
      },
      sendOpts,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`target_hit_test_failed: ${detail}`);
  }

  if (hit.backendNodeId === undefined) {
    throw new Error(
      `target_hit_test_failed: DOM.getNodeForLocation returned no node at (${sessionHitX}, ${sessionHitY})`,
    );
  }

  const ok = await isHitNodeSameOrDescendant(
    ctx.client,
    resolved.cdpSessionId,
    resolved.backendNodeId,
    hit.backendNodeId,
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    },
  );
  if (!ok) {
    throw new BrokerRefusal(
      "target_occluded",
      `target_occluded: hit-test at (${sessionHitX}, ${sessionHitY}) intercepted by backendNodeId ${hit.backendNodeId}`,
      { dispatched: false },
    );
  }

  // For OOPIF child frames, ALSO require a positive hit-test on the top-level
  // page session to guarantee no top-level modal/backdrop occludes the iframe.
  if (isOopifChild) {
    if (topOwnerBackendNodeId === null) {
      throw new Error("target_hit_test_failed: unable to resolve top-level OOPIF owner");
    }
    const topScroll = await getSessionScrollOffset(
      ctx.client,
      ctx.mainSessionId,
      {
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    const topHitX = Math.round(pagePoint.x + topScroll.pageX);
    const topHitY = Math.round(pagePoint.y + topScroll.pageY);
    let topHit: { backendNodeId?: number };
    try {
      topHit = await ctx.client.send<{ backendNodeId?: number }>(
        "DOM.getNodeForLocation",
        {
          x: topHitX,
          y: topHitY,
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone: false,
        },
        {
          sessionId: ctx.mainSessionId,
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`target_hit_test_failed: top-page OOPIF hit-test failed: ${detail}`);
    }
    if (topHit.backendNodeId === undefined) {
      throw new Error("target_hit_test_failed: top-page OOPIF hit-test returned no node");
    }
    const ownerOk = await isHitNodeSameOrDescendant(
      ctx.client,
      ctx.mainSessionId,
      topOwnerBackendNodeId,
      topHit.backendNodeId,
      {
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    if (!ownerOk) {
      throw new BrokerRefusal(
        "target_occluded",
        `target_occluded: iframe occluded on top page at (${topHitX}, ${topHitY}) by backendNodeId ${topHit.backendNodeId}`,
        { dispatched: false },
      );
    }
  }

  ctx.revalidate(pinnedFrame);
  return { pagePoint, framePoint };
}

/**
 * Run an internal helper function on a resolved `backendNodeId` strictly inside
 * an ephemeral isolated world (`Page.createIsolatedWorld` +
 * `DOM.resolveNode({ executionContextId })` + `Runtime.releaseObjectGroup`).
 * Zero `Runtime.enable`, zero main-world JS execution.
 */
export async function callFunctionOnBackendNodeIsolated<T = unknown>(
  client: RawCdpClient,
  sessionId: string,
  cdpFrameId: string,
  backendNodeId: number,
  functionDeclaration: string,
  args: unknown[] = [],
  options: { timeoutMs?: number; signal?: AbortSignal; worldName?: string } = {},
): Promise<T> {
  const sendOpts = {
    sessionId,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  const objectGroup = `sw-iso-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const world = await client.send<{ executionContextId: number }>(
    "Page.createIsolatedWorld",
    {
      frameId: cdpFrameId,
      worldName: options.worldName ?? "squirewright-action",
      grantUniveralAccess: false,
    },
    sendOpts,
  );
  try {
    const resolved = await client.send<{ object?: { objectId?: string } }>(
      "DOM.resolveNode",
      {
        backendNodeId,
        executionContextId: world.executionContextId,
        objectGroup,
      },
      sendOpts,
    );
    const objectId = resolved.object?.objectId;
    if (objectId === undefined) {
      throw new Error("stale_ref: target node could not be resolved in isolated world");
    }
    const callRes = await client.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      },
      sendOpts,
    );
    if (callRes.exceptionDetails !== undefined) {
      throw new Error(
        callRes.exceptionDetails.exception?.description ??
          callRes.exceptionDetails.text ??
          "call_function_on_failed",
      );
    }
    return callRes.result?.value as T;
  } finally {
    await client
      .send("Runtime.releaseObjectGroup", { objectGroup }, {
        sessionId,
        timeoutMs: 2_000,
      })
      .catch(() => undefined);
  }
}

/**
 * Verify in an ephemeral isolated world that `backendNodeId` still resolves to a
 * live, connected DOM node belonging to the frame's current `document`.
 * Returns `false` if the element was detached or replaced in-place by an SPA.
 */
export async function verifyBackendNodeConnected(
  client: RawCdpClient,
  sessionId: string,
  cdpFrameId: string,
  backendNodeId: number,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  try {
    const connected = await callFunctionOnBackendNodeIsolated<boolean>(
      client,
      sessionId,
      cdpFrameId,
      backendNodeId,
      `function() {
        return Boolean(this && this.isConnected === true && this.ownerDocument === document);
      }`,
      [],
      {
        timeoutMs: options.timeoutMs ?? 3_000,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        worldName: "squirewright-node-check",
      },
    );
    return connected === true;
  } catch {
    return false;
  }
}

/**
 * Read a credential value from a single resolved DOM node inside an ephemeral
 * isolated world (zero `Runtime.enable`, never reads unrelated page text).
 */
export async function performReadCaptureElement(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
): Promise<{ value: string; tag: string }> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  ctx.revalidate(pinnedFrame);
  const read = await callFunctionOnBackendNodeIsolated<{
    connected: boolean;
    value: string;
    tag: string;
  }>(
    ctx.client,
    resolved.cdpSessionId,
    resolved.cdpFrameId,
    resolved.backendNodeId,
    `function() {
      if (!this || this.isConnected !== true || this.ownerDocument !== document) {
        return { connected: false, value: "", tag: "" };
      }
      const tag = (this.localName || this.nodeName || "").toLowerCase();
      let raw = "";
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        raw = typeof this.value === "string" ? this.value : "";
      } else if (this instanceof HTMLElement) {
        raw = typeof this.innerText === "string" && this.innerText.length > 0
          ? this.innerText
          : (this.textContent || "");
      } else {
        raw = this.textContent || "";
      }
      const trimmed = raw.trim();
      return {
        connected: true,
        value: trimmed.length <= 8192 ? trimmed : "",
        tag,
      };
    }`,
    [],
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      worldName: "squirewright-capture-read",
    },
  );
  if (!read?.connected) {
    throw new BrokerRefusal(
      "target_stale",
      "Capture target element was detached or replaced before reading",
    );
  }
  ctx.revalidate(pinnedFrame);
  return { value: read.value, tag: read.tag };
}

/**
 * Read the exact untrimmed current value of a pinned input/textarea/editable
 * target strictly inside an isolated world (used by split-OTP rollback to
 * restore pre-existing field values instead of blanking them).
 */
export async function performReadInputValue(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
): Promise<string> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  ctx.revalidate(pinnedFrame);

  const read = await callFunctionOnBackendNodeIsolated<{
    connected: boolean;
    value: string;
  }>(
    ctx.client,
    resolved.cdpSessionId,
    resolved.cdpFrameId,
    resolved.backendNodeId,
    `function() {
      if (!this || this.isConnected !== true || this.ownerDocument !== document) {
        return { connected: false, value: "" };
      }
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        return { connected: true, value: typeof this.value === "string" ? this.value : "" };
      }
      return { connected: true, value: typeof this.textContent === "string" ? this.textContent : "" };
    }`,
    [],
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      worldName: "squirewright-input-snapshot",
    },
  );
  if (!read?.connected) {
    throw new BrokerRefusal(
      "target_stale",
      "Target input element was detached or replaced before reading",
    );
  }
  ctx.revalidate(pinnedFrame);
  return read.value;
}

// Resolve the node in the default world so the wrappers are visible to the
// clicked document. The controller itself is reachable only by its CDP handle.
const createClipboardWriteCapture = `function() {
  const target = this;
  const view = target.ownerDocument.defaultView;
  const root = target.getRootNode();
  const listenerTarget = root === target.ownerDocument ? view : root;
  const arm = event => {
    if (installed && event.isTrusted && event.composedPath().includes(target)) active = true;
  };
  let captured = null;
  let active = false;
  let clipboard;
  let originalPrototype;
  let temporaryPrototype;
  let installed = false;
  const ownRestorers = [];
  const setPrototype = Object.setPrototypeOf;
  function record(text) {
    if (active && typeof text === "string" && text.length > 0 && text.length <= 8192) {
      captured = text;
    }
  }
  async function recordItem(item) {
    try {
      const blob = await item.getType("text/plain");
      if (active && blob.size <= 8192 * 4) record(await blob.text());
    } catch {}
  }
  return {
    install() {
      clipboard = view.navigator.clipboard;
      if (!clipboard || Object.isFrozen(clipboard)) return;
      // Shadow inherited methods on a detachable prototype. An instance
      // method needs its own descriptor restored unless the page replaces it.
      originalPrototype = Object.getPrototypeOf(clipboard);
      temporaryPrototype = Object.create(originalPrototype);
      listenerTarget.addEventListener("pointerdown", arm, true);
      listenerTarget.addEventListener("click", arm, true);
      for (const name of ["writeText", "write"]) {
        const own = Object.getOwnPropertyDescriptor(clipboard, name);
        const desc = own ?? (originalPrototype && Object.getOwnPropertyDescriptor(originalPrototype, name));
        if (!desc || typeof desc.value !== "function") continue;
        if (own && !desc.configurable && !desc.writable) continue;
        if (!own && (!desc.configurable || !Object.isExtensible(clipboard))) continue;
        const original = desc.value;
        const value = function(...args) {
          // A page listener registered earlier on window can run before arm.
          // Accept that first write only inside the pinned target's trusted input.
          if (installed && !active && this === clipboard) {
            const event = view.event;
            if (event?.type === "pointerdown" || event?.type === "click") arm(event);
          }
          if (active && this === clipboard) {
            if (name === "writeText") record(args[0]);
            else if (Array.isArray(args[0])) {
              try {
                for (const item of args[0]) void recordItem(item);
              } catch {}
            }
          }
          return Reflect.apply(original, this, args);
        };
        try {
          if (own && !own.configurable) {
            Object.defineProperty(clipboard, name, { value });
            ownRestorers.push(() => {
              if (Object.getOwnPropertyDescriptor(clipboard, name)?.value === value) {
                Object.defineProperty(clipboard, name, { value: original });
              }
            });
            continue;
          }
          const get = function() {
            if (installed) return value;
            return own ? original : Reflect.get(originalPrototype, name, this);
          };
          const replacement = { configurable: true, enumerable: desc.enumerable, get };
          if (desc.writable) {
            replacement.set = function(assigned) {
              Object.defineProperty(this, name, {
                value: assigned, writable: true, configurable: true,
                enumerable: own && this === clipboard ? desc.enumerable : true,
              });
            };
          }
          Object.defineProperty(own ? clipboard : temporaryPrototype, name, replacement);
          if (own) {
            ownRestorers.push(() => {
              if (Object.getOwnPropertyDescriptor(clipboard, name)?.get === get) {
                Object.defineProperty(clipboard, name, own);
              }
            });
          }
        } catch {}
      }
      if (Reflect.ownKeys(temporaryPrototype).length > 0) {
        setPrototype(clipboard, temporaryPrototype);
      }
      installed = true;
    },
    read() { return captured; },
    cleanup() {
      const wasInstalled = installed;
      installed = false;
      active = false;
      captured = null;
      listenerTarget.removeEventListener("pointerdown", arm, true);
      listenerTarget.removeEventListener("click", arm, true);
      let restored = true;
      for (const restore of ownRestorers) {
        try { restore(); } catch { restored = false; }
      }
      ownRestorers.length = 0;
      if (wasInstalled && Object.getPrototypeOf(clipboard) === temporaryPrototype) {
        try { setPrototype(clipboard, originalPrototype); } catch { restored = false; }
      }
      return restored;
    },
  };
}`;

/** Capture explicit copy-event and async clipboard writes in the pinned
 * document during a click. Neither capture path reads the OS clipboard. */
export async function performCaptureDocumentCopyWrite(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
): Promise<{ value: string } | null> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  ctx.revalidate(pinnedFrame);

  const sendOpts = {
    sessionId: resolved.cdpSessionId,
    timeoutMs: Math.min(3_000, ctx.timeoutMs),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
  const objectGroup = `sw-copycap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  // Create an isolated world pinned strictly to the resolved target frame.
  const world = await ctx.client.send<{ executionContextId: number }>(
    "Page.createIsolatedWorld",
    {
      frameId: resolved.cdpFrameId,
      worldName: "squirewright-copy-capture",
      grantUniveralAccess: false,
    },
    sendOpts,
  );

  // Install a bubble-phase isolated-world DOM "copy" listener on `window` and return
  // a private RemoteObject handle. We ONLY capture an explicit, trusted clipboard write
  // populated on `ev.clipboardData` (e.g. `ev.clipboardData.setData("text/plain", ...)`
  // by the page's own copy listener). We NEVER fall back to `window.getSelection()`,
  // `document.activeElement.value`, or the ambient OS clipboard.
  const mainGroup = objectGroup + "-main";
  const handles: string[] = [];
  const cleanupOpts = { sessionId: resolved.cdpSessionId, timeoutMs: 2_000 };
  try {
    const isoInstall = await ctx.client.send<{ result?: { objectId?: string } }>(
      "Runtime.evaluate",
      {
        contextId: world.executionContextId,
        objectGroup,
        returnByValue: false,
        expression: `(() => {
          let captured = null;
          const record = (text) => {
            if (typeof text === "string" && text.length > 0 && text.length <= 8192) {
              captured = text;
            }
          };
          const onCopy = (ev) => {
            try {
              if (!ev || ev.isTrusted !== true) return;
              const cd = ev.clipboardData;
              if (!cd) return;
              const plain = typeof cd.getData === "function" ? cd.getData("text/plain") : "";
              if (typeof plain === "string" && plain.length > 0) {
                record(plain);
                return;
              }
              const textFallback = typeof cd.getData === "function" ? cd.getData("text") : "";
              if (typeof textFallback === "string" && textFallback.length > 0) {
                record(textFallback);
              }
            } catch {}
          };
          window.addEventListener("copy", onCopy, false);
          return {
            read() { return captured; },
            cleanup() {
              try { window.removeEventListener("copy", onCopy, false); } catch {}
            },
          };
        })()`,
      },
      cleanupOpts,
    );
    const isoHandleId = isoInstall.result?.objectId;
    if (!isoHandleId) return null;
    handles.push(isoHandleId);

    const node = await ctx.client.send<{ object: { objectId?: string } }>(
      "DOM.resolveNode",
      { backendNodeId: resolved.backendNodeId, objectGroup: mainGroup },
      sendOpts,
    );
    let mainHandleId: string | undefined;
    if (node.object.objectId) {
      const controller = await ctx.client.send<{ result: { objectId?: string } }>(
        "Runtime.callFunctionOn",
        { objectId: node.object.objectId, functionDeclaration: createClipboardWriteCapture, objectGroup: mainGroup },
        sendOpts,
      );
      mainHandleId = controller.result.objectId;
      if (mainHandleId) handles.push(mainHandleId);
    }
    ctx.revalidate(pinnedFrame);
    await performClick(ctx, { ...target, method: "click" }, {
      onBeforeClickDispatch: async () => {
        ctx.revalidate(pinnedFrame);
        if (mainHandleId) {
          await ctx.client.send("Runtime.callFunctionOn", {
            objectId: mainHandleId,
            functionDeclaration: "function() { this.install(); }",
          }, sendOpts);
        }
        ctx.revalidate(pinnedFrame);
      },
    });
    const deadline = Date.now() + 300;
    for (;;) {
      ctx.revalidate(pinnedFrame);
      for (const objectId of handles) {
        const res = await ctx.client.send<{ result?: { value?: string | null } }>(
          "Runtime.callFunctionOn",
          { objectId, functionDeclaration: "function() { return this.read(); }", returnByValue: true },
          sendOpts,
        );
        ctx.revalidate(pinnedFrame);
        const captured = res.result?.value;
        if (typeof captured !== "string") continue;
        const value = objectId === isoHandleId ? captured.trim() : captured;
        if (value.length > 0) return { value };
      }
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 25));
    }
  } finally {
    let restorationFailed = false;
    for (const objectId of handles.reverse()) {
      const cleanup = await ctx.client.send<{ result?: { value?: boolean }; exceptionDetails?: unknown }>(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: "function() { return this.cleanup(); }", returnByValue: true },
        cleanupOpts,
      ).catch(() => undefined);
      if (!cleanup || cleanup.result?.value === false || cleanup.exceptionDetails) restorationFailed = true;
    }
    for (const group of [mainGroup, objectGroup]) {
      await ctx.client.send("Runtime.releaseObjectGroup", { objectGroup: group }, cleanupOpts)
        .catch(() => undefined);
    }
    if (restorationFailed) {
      ctx.revalidate(pinnedFrame);
      throw new BrokerRefusal("capture_unavailable", "Could not restore document clipboard capture");
    }
  }
}

/**
 * Verify in an isolated world that the resolved target `backendNodeId` is still
 * connected AND holds the active keyboard focus all the way up through any
 * enclosing open/closed shadow hosts. Prevents focus-redirection attacks where
 * a page `focus` listener diverts sealed secrets to another field.
 */
async function assertFocusedNodeMatches(
  ctx: ActionContext,
  resolved: ResolvedTargetRecord,
  pinnedFrame?: FrameTarget,
  signal?: AbortSignal,
): Promise<void> {
  ctx.revalidate(pinnedFrame);
  const effectiveSignal = signal ?? ctx.signal;
  const focused = await callFunctionOnBackendNodeIsolated<boolean>(
    ctx.client,
    resolved.cdpSessionId,
    resolved.cdpFrameId,
    resolved.backendNodeId,
    `function() {
      if (!this || !this.isConnected) return false;
      let node = this;
      while (node) {
        const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
        if (!root || root.activeElement !== node) return false;
        if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
          node = root.host;
        } else {
          break;
        }
      }
      return true;
    }`,
    [],
    {
      timeoutMs: ctx.timeoutMs,
      ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
      worldName: "squirewright-focus-check",
    },
  );
  if (focused !== true) {
    throw new Error(
      "focus_redirected: active element no longer matches the resolved target recipient",
    );
  }
  ctx.revalidate(pinnedFrame);
}

export async function performClick(
  ctx: ActionContext,
  target: OpaqueDriverTarget & { method: ClickMethod },
  options?: { onBeforeClickDispatch?: () => void | Promise<void> },
): Promise<void> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);

  if (target.method === "js_click") {
    ctx.revalidate(pinnedFrame);
    await ctx.withDialogInterrupt(async () => {
      await options?.onBeforeClickDispatch?.();
      await callFunctionOnBackendNodeIsolated(
        ctx.client,
        resolved.cdpSessionId,
        resolved.cdpFrameId,
        resolved.backendNodeId,
        `function() {
          if (typeof this.click === "function") this.click();
          else this.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        }`,
        [],
        {
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
    });
    return;
  }

  const { pagePoint } = await resolveActionablePoint(ctx, resolved, pinnedFrame);
  await ctx.withDialogInterrupt(async () => {
    ctx.revalidate(pinnedFrame);
    const nextPtr = await dispatchHumanClick(
      ctx.client,
      ctx.mainSessionId,
      ctx.getPointer(),
      pagePoint,
      {
        humanize: ctx.humanize,
        ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(options?.onBeforeClickDispatch !== undefined
          ? { onBeforePress: options.onBeforeClickDispatch }
          : {}),
      },
    );
    ctx.setPointer(nextPtr);
  });
}

export async function performType(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
  text: string,
  sealed = false,
): Promise<void> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  const { pagePoint } = await resolveActionablePoint(ctx, resolved, pinnedFrame);

  // Mid-fill abort guard: abort immediately if the target frame or page
  // navigates or detaches at any point between resolution and the last character.
  const midFillAbort = new AbortController();
  const onParentAbort = (): void => midFillAbort.abort(ctx.signal?.reason);
  ctx.signal?.addEventListener("abort", onParentAbort, { once: true });

  const offFrameNav = ctx.client.onEvent("Page.frameNavigated", (params, sessionId) => {
    const fid = (params.frame as { id?: string } | undefined)?.id;
    if (
      (sessionId === resolved.cdpSessionId && fid === resolved.cdpFrameId) ||
      (sessionId === ctx.mainSessionId && fid === ctx.mainCdpFrameId)
    ) {
      midFillAbort.abort(new Error("frame_replaced_mid_fill: target frame navigated during type"));
    }
  });
  const offFrameDetached = ctx.client.onEvent("Page.frameDetached", (params, sessionId) => {
    const fid = typeof params.frameId === "string" ? params.frameId : undefined;
    if (sessionId === resolved.cdpSessionId && fid === resolved.cdpFrameId) {
      midFillAbort.abort(new Error("frame_replaced_mid_fill: target frame detached during type"));
    }
  });
  const offTargetDetached = ctx.client.onEvent("Target.detachedFromTarget", (params) => {
    const sid = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (sid === resolved.cdpSessionId || sid === ctx.mainSessionId) {
      midFillAbort.abort(new Error("frame_replaced_mid_fill: target session detached during type"));
    }
  });

  const throwIfMidFillAborted = (): void => {
    if (midFillAbort.signal.aborted) {
      const reason = midFillAbort.signal.reason;
      throw reason instanceof Error ? reason : new Error("frame_replaced_mid_fill");
    }
    ctx.revalidate(pinnedFrame);
  };

  try {
    if (sealed) {
      await callFunctionOnBackendNodeIsolated(
        ctx.client,
        resolved.cdpSessionId,
        resolved.cdpFrameId,
        resolved.backendNodeId,
        `function() {
          if (typeof this.setAttribute === "function") {
            this.setAttribute("data-ts-sealed-payment", "1");
          }
        }`,
        [],
        { timeoutMs: ctx.timeoutMs, signal: midFillAbort.signal },
      );
    }

    throwIfMidFillAborted();

    // Focus via real pointer click on the hit-tested center (routes keyboard
    // focus into OOPIFs and closed shadow roots) followed by explicit `DOM.focus`.
    const nextPtr = await dispatchHumanClick(
      ctx.client,
      ctx.mainSessionId,
      ctx.getPointer(),
      pagePoint,
      {
        humanize: ctx.humanize,
        ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
        timeoutMs: ctx.timeoutMs,
        signal: midFillAbort.signal,
      },
    );
    ctx.setPointer(nextPtr);

    throwIfMidFillAborted();

    // Never swallow `DOM.focus` failures — a detached or unfocusable node must fail closed.
    try {
      await ctx.client.send(
        "DOM.focus",
        { backendNodeId: resolved.backendNodeId },
        {
          sessionId: resolved.cdpSessionId,
          timeoutMs: ctx.timeoutMs,
          signal: midFillAbort.signal,
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`target_focus_failed: ${detail}`);
    }

    // Bind focus strictly to the resolved node BEFORE clearing or typing!
    // Catches focus-redirection handlers (`focus` listener moving focus elsewhere).
    await assertFocusedNodeMatches(ctx, resolved, pinnedFrame, midFillAbort.signal);

    if (sealed) {
      // Atomic node-bound sealed delivery: NEVER rely on mutable `activeElement`
      // across separate CDP commands (`assertFocusedNodeMatches` + `Input.insertText`).
      // Every write executes directly against `resolved.backendNodeId` in an
      // ephemeral isolated world and checks node connectivity, document identity,
      // origin, and shadow-pierced activeElement atomically at the point of write.
      const chars = Array.from(text);
      const delays =
        ctx.humanize && chars.length > 0
          ? generateKeystrokeDelays(chars.length, {
              humanize: true,
              ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
            })
          : [];
      const expectedOrigin = pinnedFrame?.frameOrigin ?? "";

      const writeSealedChunk = async (
        chunk: string,
        clearBefore: boolean,
        emitChange: boolean,
      ): Promise<boolean> => {
        throwIfMidFillAborted();
        const res = await callFunctionOnBackendNodeIsolated<{
          ok: boolean;
          reason?: string;
          mutated?: boolean;
        }>(
          ctx.client,
          resolved.cdpSessionId,
          resolved.cdpFrameId,
          resolved.backendNodeId,
          `function(chunk, clearBefore, emitChange, expectedOrigin) {
            const isFormControl = typeof this.value === "string";
            const checkRecipientAndEditable = () => {
              if (!this || !this.isConnected || this.ownerDocument !== document) {
                return "frame_replaced_mid_fill";
              }
              if (expectedOrigin && window.location && window.location.origin !== expectedOrigin) {
                return "frame_replaced_mid_fill";
              }
              let node = this;
              while (node) {
                const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
                if (!root || root.activeElement !== node) {
                  return "focus_redirected";
                }
                if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
                  node = root.host;
                } else {
                  break;
                }
              }
              if (this.disabled === true) {
                return "target_disabled";
              }
              if (isFormControl) {
                if (
                  this.readOnly === true ||
                  (typeof this.hasAttribute === "function" && this.hasAttribute("readonly"))
                ) {
                  return "target_readonly";
                }
              } else if (!this.isContentEditable) {
                return "target_not_editable";
              }
              return null;
            };

            const preErr = checkRecipientAndEditable();
            if (preErr !== null) {
              return { ok: false, reason: preErr };
            }

            const dispatchBeforeInput = (data, inputType) => {
              try {
                const ev = new InputEvent("beforeinput", {
                  bubbles: true,
                  cancelable: true,
                  data,
                  inputType,
                });
                const notCancelled = this.dispatchEvent(ev);
                return notCancelled && !ev.defaultPrevented;
              } catch {
                return true;
              }
            };
            const dispatchInput = (data, inputType) => {
              try {
                this.dispatchEvent(
                  new InputEvent("input", {
                    bubbles: true,
                    cancelable: false,
                    data,
                    inputType,
                  }),
                );
              } catch {
                this.dispatchEvent(new Event("input", { bubbles: true }));
              }
            };
            const setFormValue = (val) => {
              const proto =
                this instanceof HTMLTextAreaElement
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, "value");
              if (desc && typeof desc.set === "function") {
                desc.set.call(this, val);
              } else {
                this.value = val;
              }
              try {
                if (typeof this.setSelectionRange === "function") {
                  this.setSelectionRange(val.length, val.length);
                }
              } catch {}
            };

            let mutated = false;
            if (isFormControl) {
              if (chunk.length === 0) {
                if (clearBefore && this.value.length > 0) {
                  if (!dispatchBeforeInput(null, "deleteContentBackward")) {
                    return { ok: true, mutated: false };
                  }
                  const postErr = checkRecipientAndEditable();
                  if (postErr !== null) {
                    return { ok: false, reason: postErr };
                  }
                  setFormValue("");
                  mutated = true;
                  dispatchInput(null, "deleteContentBackward");
                }
              } else {
                const maxLen = typeof this.maxLength === "number" ? this.maxLength : -1;
                const baseLen = clearBefore ? 0 : this.value.length;
                let allowedChunk = chunk;
                if (maxLen >= 0) {
                  const remaining = maxLen - baseLen;
                  if (remaining <= 0) {
                    return { ok: true, mutated: false };
                  }
                  allowedChunk = chunk.slice(0, remaining);
                }
                // Check cancellation BEFORE changing or clearing any existing value.
                if (!dispatchBeforeInput(allowedChunk, "insertText")) {
                  return { ok: true, mutated: false };
                }
                // Revalidate recipient identity and editability AFTER the event handler runs.
                const postErr = checkRecipientAndEditable();
                if (postErr !== null) {
                  return { ok: false, reason: postErr };
                }
                const postMaxLen = typeof this.maxLength === "number" ? this.maxLength : -1;
                const postBase = clearBefore ? "" : this.value;
                let finalChunk = allowedChunk;
                if (postMaxLen >= 0) {
                  const postRem = postMaxLen - postBase.length;
                  if (postRem <= 0) {
                    return { ok: true, mutated: false };
                  }
                  finalChunk = allowedChunk.slice(0, postRem);
                }
                setFormValue(postBase + finalChunk);
                mutated = true;
                dispatchInput(finalChunk, "insertText");
              }
            } else {
              if (chunk.length === 0) {
                if (clearBefore && (this.textContent || "").length > 0) {
                  if (!dispatchBeforeInput(null, "deleteContentBackward")) {
                    return { ok: true, mutated: false };
                  }
                  const postErr = checkRecipientAndEditable();
                  if (postErr !== null) {
                    return { ok: false, reason: postErr };
                  }
                  this.textContent = "";
                  mutated = true;
                  dispatchInput(null, "deleteContentBackward");
                }
              } else {
                // Check cancellation BEFORE changing or clearing any existing text.
                if (!dispatchBeforeInput(chunk, "insertText")) {
                  return { ok: true, mutated: false };
                }
                // Revalidate recipient identity and editability AFTER the event handler runs.
                const postErr = checkRecipientAndEditable();
                if (postErr !== null) {
                  return { ok: false, reason: postErr };
                }
                this.textContent = clearBefore ? chunk : (this.textContent || "") + chunk;
                mutated = true;
                dispatchInput(chunk, "insertText");
              }
            }
            if (emitChange && mutated) {
              this.dispatchEvent(new Event("change", { bubbles: true }));
            }
            return { ok: true, mutated };
          }`,
          [chunk, clearBefore, emitChange, expectedOrigin],
          {
            timeoutMs: ctx.timeoutMs,
            signal: midFillAbort.signal,
            worldName: "squirewright-sealed-write",
          },
        );
        if (!res?.ok) {
          throw new Error(
            `${res?.reason ?? "focus_redirected"}: sealed recipient rejected write`,
          );
        }
        throwIfMidFillAborted();
        return res.mutated === true;
      };

      if (chars.length === 0) {
        await writeSealedChunk("", true, true);
      } else {
        let anyMutated = false;
        let pendingReplace = true;
        for (let i = 0; i < chars.length; i++) {
          if (i > 0 && ctx.humanize) {
            const delayMs = delays[i] ?? 0;
            if (delayMs > 0) {
              await new Promise<void>((resolve, reject) => {
                if (midFillAbort.signal.aborted) {
                  reject(midFillAbort.signal.reason ?? new Error("frame_replaced_mid_fill"));
                  return;
                }
                const onAbort = (): void => {
                  clearTimeout(timer);
                  reject(midFillAbort.signal.reason ?? new Error("frame_replaced_mid_fill"));
                };
                const timer = setTimeout(() => {
                  midFillAbort.signal.removeEventListener("abort", onAbort);
                  resolve();
                }, delayMs);
                midFillAbort.signal.addEventListener("abort", onAbort, { once: true });
              });
            }
          }
          const mutated = await writeSealedChunk(chars[i]!, pendingReplace, false);
          if (mutated) {
            anyMutated = true;
            pendingReplace = false;
          }
        }
        if (anyMutated) {
          await callFunctionOnBackendNodeIsolated(
            ctx.client,
            resolved.cdpSessionId,
            resolved.cdpFrameId,
            resolved.backendNodeId,
            `function() {
              if (this && this.isConnected) {
                this.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }`,
            [],
            {
              timeoutMs: ctx.timeoutMs,
              signal: midFillAbort.signal,
              worldName: "squirewright-sealed-write",
            },
          ).catch(() => undefined);
        }
      }
      return;
    }

    // Select any pre-existing content on `<input>`, `<textarea>`, OR `contenteditable`
    // so replacement semantics match Playwright `fill` (`"old"` -> `"new"`, never `"oldnew"`).
    const clearAction = await callFunctionOnBackendNodeIsolated<"select" | "empty">(
      ctx.client,
      resolved.cdpSessionId,
      resolved.cdpFrameId,
      resolved.backendNodeId,
      `function() {
        if (typeof this.value === "string") {
          if (this.value.length > 0) {
            if (typeof this.select === "function") this.select();
            return "select";
          }
          return "empty";
        }
        if (this.isContentEditable) {
          const currentText = this.textContent || "";
          if (currentText.length > 0) {
            const doc = this.ownerDocument;
            const sel = doc && doc.getSelection ? doc.getSelection() : null;
            if (sel && doc.createRange) {
              const range = doc.createRange();
              range.selectNodeContents(this);
              sel.removeAllRanges();
              sel.addRange(range);
            }
            return "select";
          }
          return "empty";
        }
        return "empty";
      }`,
      [],
      { timeoutMs: ctx.timeoutMs, signal: midFillAbort.signal },
    );

    throwIfMidFillAborted();

    if (clearAction === "select") {
      await assertFocusedNodeMatches(ctx, resolved, pinnedFrame, midFillAbort.signal);
      await dispatchKeyPress(ctx.client, ctx.mainSessionId, "Backspace", {
        humanize: false,
        timeoutMs: ctx.timeoutMs,
        signal: midFillAbort.signal,
      });
    }

    // Verify exact recipient focus & live document generation immediately prior
    // to delivering unsealed text.
    const chars = Array.from(text);
    if (!ctx.humanize) {
      await assertFocusedNodeMatches(ctx, resolved, pinnedFrame, midFillAbort.signal);
      await dispatchHumanType(ctx.client, ctx.mainSessionId, text, {
        humanize: false,
        timeoutMs: ctx.timeoutMs,
        signal: midFillAbort.signal,
      });
    } else {
      for (const ch of chars) {
        await assertFocusedNodeMatches(ctx, resolved, pinnedFrame, midFillAbort.signal);
        await dispatchHumanType(ctx.client, ctx.mainSessionId, ch, {
          humanize: true,
          ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
          timeoutMs: ctx.timeoutMs,
          signal: midFillAbort.signal,
        });
        throwIfMidFillAborted();
      }
    }
  } finally {
    offFrameNav();
    offFrameDetached();
    offTargetDetached();
    ctx.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function performSelect(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
  optionMatcher?: string,
): Promise<string> {
  const pinnedFrame =
    target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  ctx.revalidate(pinnedFrame);

  const selected = await callFunctionOnBackendNodeIsolated<{
    ok: boolean;
    text?: string;
    error?: string;
  }>(
    ctx.client,
    resolved.cdpSessionId,
    resolved.cdpFrameId,
    resolved.backendNodeId,
    `function(matcher) {
      let el = this;
      if (el && el.tagName && el.tagName.toLowerCase() === "label") {
        if (el.control && el.control.tagName && el.control.tagName.toLowerCase() === "select") {
          el = el.control;
        } else {
          const nested = el.querySelector("select");
          if (nested) el = nested;
        }
      }
      if (!el || !el.tagName || el.tagName.toLowerCase() !== "select") {
        return { ok: false, error: "select_target_not_select" };
      }
      const options = Array.from(el.options).filter((o) => !o.disabled);
      if (options.length === 0) {
        return { ok: false, error: "select_no_options" };
      }
      let match = null;
      if (typeof matcher === "string" && matcher.length > 0) {
        const needle = matcher.trim().toLowerCase();
        match =
          options.find((o) => o.value === matcher) ||
          options.find((o) => o.text.trim() === matcher.trim()) ||
          options.find((o) => o.text.trim().toLowerCase() === needle) ||
          options.find((o) => o.value.toLowerCase() === needle) ||
          options.find((o) => o.text.trim().toLowerCase().includes(needle)) ||
          null;
        if (!match) {
          return { ok: false, error: "select_option_not_found: " + matcher };
        }
      } else {
        match = options.find((o) => o.value !== "") || options[0];
      }
      el.value = match.value;
      match.selected = true;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, text: match.text.trim() || match.value };
    }`,
    [optionMatcher ?? null],
    {
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    },
  );

  if (!selected.ok) {
    throw new Error(selected.error ?? "select_failed");
  }
  return selected.text ?? "";
}

export async function performPress(ctx: ActionContext, key: string): Promise<void> {
  ctx.revalidate();
  await ctx.withDialogInterrupt(async () => {
    await dispatchKeyPress(ctx.client, ctx.mainSessionId, key, {
      humanize: ctx.humanize,
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
  });
}

interface ElementScrollProbe {
  status: "stale_ref" | "no_scrollable_ancestor" | "at_boundary" | "ready";
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  remaining?: number;
  isRootScroller?: boolean;
  canWheel?: boolean;
  wheelX?: number;
  wheelY?: number;
}

interface PageScrollMetrics {
  innerWidth: number;
  innerHeight: number;
  scrollY: number;
  scrollHeight: number;
}

export async function performScroll(
  ctx: ActionContext,
  direction: "up" | "down" | "top" | "bottom",
  element?: OpaqueDriverTarget,
): Promise<void> {
  const rng = ctx.rng ?? Math.random;

  if (element !== undefined) {
    const pinnedFrame =
      element.kind === "frame" ? element.frame : element.kind === "ref" ? element.frame : undefined;
    const resolved = await resolveDriverTarget(ctx, element);
    ctx.revalidate(pinnedFrame);

    const runElementScrollToFallback = async (): Promise<void> => {
      const result = await callFunctionOnBackendNodeIsolated<string>(
        ctx.client,
        resolved.cdpSessionId,
        resolved.cdpFrameId,
        resolved.backendNodeId,
        `function(dir) {
          if (!this.isConnected) return "stale_ref";
          const doc = this.ownerDocument;
          let current = this;
          while (current !== null) {
            const rootScroller = current === doc.scrollingElement;
            const style = getComputedStyle(current);
            if (
              current.scrollHeight > current.clientHeight &&
              (rootScroller
                ? !["hidden", "clip"].includes(style.overflowY) &&
                  !["hidden", "clip"].includes(getComputedStyle(doc.body || current).overflowY)
                : ["auto", "scroll", "overlay"].includes(style.overflowY))
            ) {
              const step = current.clientHeight * 0.8;
              const top =
                dir === "top"
                  ? 0
                  : dir === "bottom"
                    ? current.scrollHeight
                    : current.scrollTop + (dir === "down" ? step : -step);
              current.scrollTo({ top, behavior: "instant" });
              return "scrolled";
            }
            const root = current.getRootNode();
            current =
              current.assignedSlot ||
              current.parentElement ||
              (root instanceof ShadowRoot ? root.host : null);
          }
          return "no_scrollable_ancestor";
        }`,
        [direction],
        {
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
      if (result !== "scrolled") {
        throw new Error(result);
      }
    };

    if (direction === "top" || direction === "bottom") {
      await runElementScrollToFallback();
      return;
    }

    const jitterRatioX = ctx.humanize ? (rng() - 0.5) * 0.35 : 0;
    const jitterRatioY = ctx.humanize ? (rng() - 0.5) * 0.35 : 0;

    const probe = await callFunctionOnBackendNodeIsolated<ElementScrollProbe>(
      ctx.client,
      resolved.cdpSessionId,
      resolved.cdpFrameId,
      resolved.backendNodeId,
      `function(dir, jxRatio, jyRatio) {
        if (!this.isConnected) return { status: "stale_ref" };
        const doc = this.ownerDocument;
        const win = doc.defaultView;
        const viewportWidth = win ? win.innerWidth : 0;
        const viewportHeight = win ? win.innerHeight : 0;
        const deepElementFromPoint = (root, x, y) => {
          let hit = typeof root.elementFromPoint === "function" ? root.elementFromPoint(x, y) : null;
          const seen = new Set();
          while (
            hit &&
            !seen.has(hit) &&
            hit.shadowRoot &&
            typeof hit.shadowRoot.elementFromPoint === "function"
          ) {
            seen.add(hit);
            const inner = hit.shadowRoot.elementFromPoint(x, y);
            if (!inner || inner === hit) break;
            hit = inner;
          }
          return hit;
        };
        const isTargetOrDescendant = (target, node) => {
          let cursor = node;
          while (cursor !== null) {
            if (cursor === target) return true;
            const root = cursor.getRootNode();
            cursor =
              cursor.assignedSlot ||
              cursor.parentElement ||
              (root instanceof ShadowRoot ? root.host : null);
          }
          return false;
        };
        let current = this;
        while (current !== null) {
          const rootScroller = current === doc.scrollingElement;
          const style = getComputedStyle(current);
          if (
            current.scrollHeight > current.clientHeight &&
            (rootScroller
              ? !["hidden", "clip"].includes(style.overflowY) &&
                !["hidden", "clip"].includes(getComputedStyle(doc.body || current).overflowY)
              : ["auto", "scroll", "overlay"].includes(style.overflowY))
          ) {
            const scrollTop = current.scrollTop;
            const scrollHeight = current.scrollHeight;
            const clientHeight = current.clientHeight;
            const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
            const remaining =
              dir === "down" ? Math.max(0, maxScrollTop - scrollTop) : Math.max(0, scrollTop);
            if (remaining < 1) {
              return { status: "at_boundary" };
            }
            const rect = rootScroller
              ? { left: 0, top: 0, width: viewportWidth, height: viewportHeight }
              : current.getBoundingClientRect();
            const visLeft = Math.max(0, rect.left);
            const visTop = Math.max(0, rect.top);
            const visRight = Math.min(viewportWidth, rect.left + rect.width);
            const visBottom = Math.min(viewportHeight, rect.top + rect.height);
            const visW = visRight - visLeft;
            const visH = visBottom - visTop;
            let canWheel = false;
            let wheelX = 0;
            let wheelY = 0;
            if (visW >= 4 && visH >= 4) {
              const jx = Math.max(-24, Math.min(24, visW * jxRatio));
              const jy = Math.max(-24, Math.min(24, visH * jyRatio));
              wheelX = Math.round(visLeft + visW / 2 + jx);
              wheelY = Math.round(visTop + visH / 2 + jy);
              if (rootScroller) {
                canWheel = true;
              } else {
                const hit = deepElementFromPoint(doc, wheelX, wheelY);
                canWheel = hit !== null && isTargetOrDescendant(current, hit);
              }
            }
            return {
              status: "ready",
              scrollTop,
              scrollHeight,
              clientHeight,
              remaining,
              isRootScroller: rootScroller,
              canWheel,
              wheelX,
              wheelY,
            };
          }
          const root = current.getRootNode();
          current =
            current.assignedSlot ||
            current.parentElement ||
            (root instanceof ShadowRoot ? root.host : null);
        }
        return { status: "no_scrollable_ancestor" };
      }`,
      [direction, jitterRatioX, jitterRatioY],
      {
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );

    if (probe.status === "at_boundary") {
      return;
    }
    if (probe.status !== "ready") {
      throw new Error(probe.status);
    }

    const beforeScrollTop = probe.scrollTop ?? 0;
    const clientHeight = probe.clientHeight ?? 0;
    const remaining = Math.floor(probe.remaining ?? 0);
    if (remaining < 1) {
      return;
    }

    const desiredStep = Math.max(1, Math.round(clientHeight * 0.8));
    const step = Math.min(desiredStep, remaining);
    const deltaY = direction === "down" ? step : -step;

    let canWheel = probe.canWheel === true;
    let targetPoint: PointerPoint = {
      x: Math.round(probe.wheelX ?? 0),
      y: Math.round(probe.wheelY ?? 0),
    };

    if (canWheel && !resolved.frame.isMainFrame) {
      const frameOffset = await computeFrameViewportOffset(ctx, resolved.frame);
      targetPoint = {
        x: Math.round(targetPoint.x + frameOffset.offsetX),
        y: Math.round(targetPoint.y + frameOffset.offsetY),
      };
      if (frameOffset.topOwnerBackendNodeId !== null) {
        try {
          const topScroll = await getSessionScrollOffset(
            ctx.client,
            ctx.mainSessionId,
            {
              timeoutMs: ctx.timeoutMs,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            },
          );
          const topHit = await ctx.client.send<{ backendNodeId?: number }>(
            "DOM.getNodeForLocation",
            {
              x: Math.round(targetPoint.x + topScroll.pageX),
              y: Math.round(targetPoint.y + topScroll.pageY),
              includeUserAgentShadowDOM: true,
              ignorePointerEventsNone: false,
            },
            {
              sessionId: ctx.mainSessionId,
              timeoutMs: ctx.timeoutMs,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            },
          );
          if (typeof topHit.backendNodeId !== "number") {
            canWheel = false;
          } else if (topHit.backendNodeId !== frameOffset.topOwnerBackendNodeId) {
            const desc = await ctx.client.send<{ node: RawDomNodeMinimal }>(
              "DOM.describeNode",
              {
                backendNodeId: frameOffset.topOwnerBackendNodeId,
                depth: -1,
                pierce: true,
              },
              {
                sessionId: ctx.mainSessionId,
                timeoutMs: ctx.timeoutMs,
                ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
              },
            );
            const containsHit = (node: RawDomNodeMinimal | undefined): boolean => {
              if (node === undefined) return false;
              if (node.backendNodeId === topHit.backendNodeId) return true;
              if (containsHit(node.contentDocument)) return true;
              for (const c of node.children ?? []) {
                if (containsHit(c)) return true;
              }
              for (const s of node.shadowRoots ?? []) {
                if (containsHit(s)) return true;
              }
              return false;
            };
            if (!containsHit(desc.node)) canWheel = false;
          }
        } catch {
          canWheel = false;
        }
      }
    }

    if (canWheel) {
      await ctx.withDialogInterrupt(async () => {
        ctx.revalidate(pinnedFrame);
        const nextPtr = await dispatchHumanWheel(
          ctx.client,
          ctx.mainSessionId,
          ctx.getPointer(),
          targetPoint,
          deltaY,
          {
            humanize: ctx.humanize,
            ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
            timeoutMs: ctx.timeoutMs,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          },
        );
        ctx.setPointer(nextPtr);
      });

      const afterScrollTop = await callFunctionOnBackendNodeIsolated<number | null>(
        ctx.client,
        resolved.cdpSessionId,
        resolved.cdpFrameId,
        resolved.backendNodeId,
        `function() {
          return new Promise((resolve) => {
            const readOffset = () => {
              if (!this.isConnected) {
                resolve(null);
                return;
              }
              const doc = this.ownerDocument;
              let current = this;
              while (current !== null) {
                const rootScroller = current === doc.scrollingElement;
                const style = getComputedStyle(current);
                if (
                  current.scrollHeight > current.clientHeight &&
                  (rootScroller
                    ? !["hidden", "clip"].includes(style.overflowY) &&
                      !["hidden", "clip"].includes(getComputedStyle(doc.body || current).overflowY)
                    : ["auto", "scroll", "overlay"].includes(style.overflowY))
                ) {
                  resolve(current.scrollTop);
                  return;
                }
                const root = current.getRootNode();
                current =
                  current.assignedSlot ||
                  current.parentElement ||
                  (root instanceof ShadowRoot ? root.host : null);
              }
              resolve(null);
            };
            let settled = false;
            const done = () => {
              if (!settled) {
                settled = true;
                readOffset();
              }
            };
            setTimeout(done, 60);
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => requestAnimationFrame(done));
            }
          });
        }`,
        [],
        {
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );

      if (afterScrollTop !== null && Math.abs(afterScrollTop - beforeScrollTop) >= 1) {
        return;
      }
    }

    await runElementScrollToFallback();
    return;
  }

  ctx.revalidate();
  if (direction === "top" || direction === "bottom") {
    await ctx.client.evaluateInIsolatedWorld({
      sessionId: ctx.mainSessionId,
      frameId: ctx.mainCdpFrameId,
      worldName: "squirewright-scroll",
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      expression: `(() => {
        const dir = ${JSON.stringify(direction)};
        if (dir === "top") {
          window.scrollTo(0, 0);
        } else {
          window.scrollTo(0, Math.max(document.body?.scrollHeight ?? 0, document.documentElement?.scrollHeight ?? 0));
        }
      })()`,
    });
    return;
  }

  const metrics = await ctx.client.evaluateInIsolatedWorld<PageScrollMetrics>({
    sessionId: ctx.mainSessionId,
    frameId: ctx.mainCdpFrameId,
    worldName: "squirewright-scroll",
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    expression: `(() => {
      const se = document.scrollingElement || document.documentElement || document.body;
      return {
        innerWidth: window.innerWidth || 0,
        innerHeight: window.innerHeight || 0,
        scrollY: typeof window.scrollY === "number" ? window.scrollY : (se ? se.scrollTop : 0),
        scrollHeight: Math.max(
          se ? se.scrollHeight : 0,
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0,
        ),
      };
    })()`,
  });

  const vw = Math.max(100, metrics?.innerWidth || 1280);
  const vh = Math.max(100, metrics?.innerHeight || 1024);
  const beforeScrollY = metrics?.scrollY ?? 0;
  const scrollHeight = metrics?.scrollHeight ?? 0;
  const step = Math.max(120, Math.round(vh * 0.8));
  const deltaY = direction === "down" ? step : -step;
  const canScroll =
    direction === "down"
      ? scrollHeight > vh + 1 && beforeScrollY + vh < scrollHeight - 1
      : beforeScrollY > 0;

  const jitterX = ctx.humanize ? Math.round((rng() - 0.5) * 48) : 0;
  const jitterY = ctx.humanize ? Math.round((rng() - 0.5) * 48) : 0;
  const wheelPoint: PointerPoint = {
    x: Math.max(20, Math.min(vw - 20, Math.round(vw * 0.5) + jitterX)),
    y: Math.max(20, Math.min(vh - 20, Math.round(vh * 0.5) + jitterY)),
  };

  await ctx.withDialogInterrupt(async () => {
    ctx.revalidate();
    const nextPtr = await dispatchHumanWheel(
      ctx.client,
      ctx.mainSessionId,
      ctx.getPointer(),
      wheelPoint,
      deltaY,
      {
        humanize: ctx.humanize,
        ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    );
    ctx.setPointer(nextPtr);
  });

  if (!canScroll) {
    return;
  }

  const afterScrollY = await ctx.client.evaluateInIsolatedWorld<number>({
    sessionId: ctx.mainSessionId,
    frameId: ctx.mainCdpFrameId,
    worldName: "squirewright-scroll",
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    expression: `new Promise((resolve) => {
      const readY = () => {
        const se = document.scrollingElement || document.documentElement || document.body;
        resolve(typeof window.scrollY === "number" ? window.scrollY : (se ? se.scrollTop : 0));
      };
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          readY();
        }
      };
      setTimeout(done, 60);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(done));
      }
    })`,
  });

  if (typeof afterScrollY === "number" && Math.abs(afterScrollY - beforeScrollY) >= 1) {
    return;
  }

  await ctx.client.evaluateInIsolatedWorld({
    sessionId: ctx.mainSessionId,
    frameId: ctx.mainCdpFrameId,
    worldName: "squirewright-scroll",
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    expression: `(() => {
      window.scrollBy(0, ${JSON.stringify(deltaY)});
    })()`,
  });
}

/**
 * Document-bound atomic OTP fill for 1..N targets in the same frame/document.
 *
 * Guarantees:
 * - Resolves every target in the same CDP session/frame and verifies all boxes are
 *   connected, same-document, same-origin, enabled, writable, and accept the value.
 * - Tests cancelable `beforeinput` across ALL boxes BEFORE mutating ANY DOM value
 *   or emitting ANY `input`/`change` event, so a canceled `beforeinput` leaves
 *   zero partial mutations and zero partial events.
 * - Writes all box values via the native setter and verifies every box matches its
 *   expected value BEFORE dispatching `input`/`change` events across the group.
 * - Re-verifies all boxes after event dispatch; if a page handler rejects, clears,
 *   or corrupts any box, restores every box's previous value (verifying restoration)
 *   and throws a typed `BrokerRefusal` (`otp_fill_rejected` or
 *   `otp_partial_fill_rollback_failed`).
 */
export async function performFillOtpGroup(
  ctx: ActionContext,
  targets: readonly OpaqueDriverTarget[],
  values: readonly string[],
  expectedOrigin: string,
): Promise<void> {
  if (targets.length === 0 || targets.length !== values.length) {
    throw new BrokerRefusal(
      "otp_length_mismatch",
      `OTP value count (${values.length}) does not match target count (${targets.length})`,
    );
  }

  const resolvedList: Array<Awaited<ReturnType<typeof resolveDriverTarget>>> = [];
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    const pinnedFrame =
      target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
    const resolved = await resolveDriverTarget(ctx, target);
    ctx.revalidate(pinnedFrame);
    if (
      i > 0 &&
      (resolved.cdpSessionId !== resolvedList[0]!.cdpSessionId ||
        resolved.cdpFrameId !== resolvedList[0]!.cdpFrameId)
    ) {
      throw new BrokerRefusal(
        "binding_mismatch",
        `Split-box OTP target[${i}] is in a different frame/document than target[0]`,
      );
    }
    resolvedList.push(resolved);
  }

  const first = resolvedList[0]!;
  const sendOpts = {
    sessionId: first.cdpSessionId,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
  const objectGroup = `sw-otpgroup-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const world = await ctx.client.send<{ executionContextId: number }>(
    "Page.createIsolatedWorld",
    {
      frameId: first.cdpFrameId,
      worldName: "squirewright-otp-group",
      grantUniveralAccess: false,
    },
    sendOpts,
  );

  try {
    const nodeObjectIds: string[] = [];
    for (let i = 0; i < resolvedList.length; i += 1) {
      const nodeRes = await ctx.client.send<{ object?: { objectId?: string } }>(
        "DOM.resolveNode",
        {
          backendNodeId: resolvedList[i]!.backendNodeId,
          executionContextId: world.executionContextId,
          objectGroup,
        },
        sendOpts,
      );
      const oid = nodeRes.object?.objectId;
      if (oid === undefined) {
        throw new BrokerRefusal(
          "target_stale",
          `OTP target[${i}] could not be resolved in the live document`,
        );
      }
      nodeObjectIds.push(oid);
    }

    const holder = await ctx.client.send<{ result?: { objectId?: string } }>(
      "Runtime.evaluate",
      {
        contextId: world.executionContextId,
        objectGroup,
        returnByValue: false,
        expression: "[]",
      },
      sendOpts,
    );
    const holderId = holder.result?.objectId;
    if (holderId === undefined) {
      throw new BrokerRefusal("otp_fill_rejected", "Failed to initialize OTP group ceremony");
    }
    for (const oid of nodeObjectIds) {
      await ctx.client.send(
        "Runtime.callFunctionOn",
        {
          objectId: holderId,
          functionDeclaration: "function(el) { this.push(el); }",
          arguments: [{ objectId: oid }],
          returnByValue: true,
        },
        sendOpts,
      );
    }

    const res = await ctx.client.send<{
      result?: {
        value?: {
          ok: boolean;
          code?: string;
          message?: string;
          rollbackFailures?: number[];
        };
      };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId: holderId,
        functionDeclaration: `function(values, expectedOrigin) {
          const els = this;
          if (!Array.isArray(els) || els.length !== values.length) {
            return { ok: false, code: "otp_length_mismatch", message: "Target count mismatch" };
          }
          if (expectedOrigin && window.location && window.location.origin !== expectedOrigin) {
            return { ok: false, code: "binding_mismatch", message: "Document origin changed before OTP fill" };
          }

          const isFormControl = (el) =>
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
          const readVal = (el) =>
            isFormControl(el)
              ? (typeof el.value === "string" ? el.value : "")
              : (typeof el.textContent === "string" ? el.textContent : "");
          const writeVal = (el, val) => {
            if (isFormControl(el)) {
              const proto =
                el instanceof HTMLTextAreaElement
                  ? HTMLTextAreaElement.prototype
                  : HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, "value");
              if (desc && typeof desc.set === "function") {
                desc.set.call(el, val);
              } else {
                el.value = val;
              }
            } else {
              el.textContent = val;
            }
          };
          const checkEditable = (el) => {
            if (!el || el.isConnected !== true || el.ownerDocument !== document) {
              return "target_stale";
            }
            if (el.disabled === true) return "target_disabled";
            if (isFormControl(el)) {
              if (
                el.readOnly === true ||
                (typeof el.hasAttribute === "function" && el.hasAttribute("readonly"))
              ) {
                return "target_readonly";
              }
              const maxLen = typeof el.maxLength === "number" ? el.maxLength : -1;
              return maxLen;
            }
            if (!el.isContentEditable) return "target_not_editable";
            return -1;
          };

          // Stage 1: Atomic pre-flight across every box (zero mutations, zero events).
          const seen = new Set();
          const prevValues = [];
          for (let i = 0; i < els.length; i += 1) {
            const el = els[i];
            if (seen.has(el)) {
              return { ok: false, code: "invalid_arguments", message: "Duplicate OTP target element at index " + i };
            }
            seen.add(el);
            const editCheck = checkEditable(el);
            if (typeof editCheck === "string") {
              return { ok: false, code: editCheck, message: "OTP target[" + i + "] failed pre-flight: " + editCheck };
            }
            if (editCheck >= 0 && values[i].length > editCheck) {
              return {
                ok: false,
                code: "otp_fill_rejected",
                message: "OTP target[" + i + "] maxLength (" + editCheck + ") cannot fit value",
              };
            }
            prevValues.push(readVal(el));
          }

          const restoreAll = () => {
            const failures = [];
            for (let i = els.length - 1; i >= 0; i -= 1) {
              const el = els[i];
              try {
                if (!el || el.isConnected !== true || el.ownerDocument !== document) {
                  failures.push(i);
                  continue;
                }
                if (el.disabled === true || (isFormControl(el) && (el.readOnly === true || el.hasAttribute("readonly")))) {
                  if (readVal(el) !== prevValues[i]) failures.push(i);
                  continue;
                }
                writeVal(el, prevValues[i]);
                if (readVal(el) !== prevValues[i]) {
                  failures.push(i);
                }
              } catch {
                failures.push(i);
              }
            }
            return failures;
          };

          // Stage 2: Check cancelable beforeinput across ALL boxes BEFORE mutating ANY value
          // or emitting ANY input/change event.
          for (let i = 0; i < els.length; i += 1) {
            const el = els[i];
            try {
              if (typeof el.setAttribute === "function") {
                el.setAttribute("data-ts-sealed-payment", "1");
              }
              if (typeof el.focus === "function") el.focus();
            } catch {}
            let allowed = true;
            try {
              const bi = new InputEvent("beforeinput", {
                bubbles: true,
                cancelable: true,
                data: values[i],
                inputType: "insertText",
              });
              allowed = el.dispatchEvent(bi) && !bi.defaultPrevented;
            } catch {
              allowed = true;
            }
            if (!allowed) {
              return {
                ok: false,
                code: "otp_fill_rejected",
                message: "OTP target[" + i + "] rejected input via canceled beforeinput",
              };
            }
            const postBi = checkEditable(el);
            if (typeof postBi === "string") {
              return {
                ok: false,
                code: "otp_fill_rejected",
                message: "OTP target[" + i + "] became uneditable during beforeinput (" + postBi + ")",
              };
            }
          }

          // Stage 3: Write ALL box values and verify EVERY write BEFORE emitting input/change events.
          for (let i = 0; i < els.length; i += 1) {
            const el = els[i];
            const preWrite = checkEditable(el);
            if (typeof preWrite === "string") {
              const rf = restoreAll();
              return rf.length > 0
                ? { ok: false, code: "otp_partial_fill_rollback_failed", message: "Rollback failed after write pre-check", rollbackFailures: rf }
                : { ok: false, code: "otp_fill_rejected", message: "OTP target[" + i + "] became uneditable before write (" + preWrite + ")" };
            }
            writeVal(el, values[i]);
          }
          for (let i = 0; i < els.length; i += 1) {
            if (readVal(els[i]) !== values[i]) {
              const rf = restoreAll();
              return rf.length > 0
                ? { ok: false, code: "otp_partial_fill_rollback_failed", message: "Rollback failed after unverified write", rollbackFailures: rf }
                : { ok: false, code: "otp_fill_rejected", message: "OTP target[" + i + "] value did not match written digit" };
            }
          }

          // Stage 4: Emit input/change events only after the entire group holds verified values,
          // then re-verify that no page handler cleared or corrupted any box.
          for (let i = 0; i < els.length; i += 1) {
            const el = els[i];
            try {
              el.dispatchEvent(
                new InputEvent("input", {
                  bubbles: true,
                  cancelable: false,
                  data: values[i],
                  inputType: "insertText",
                }),
              );
            } catch {
              try { el.dispatchEvent(new Event("input", { bubbles: true })); } catch {}
            }
            try { el.dispatchEvent(new Event("change", { bubbles: true })); } catch {}
          }

          for (let i = 0; i < els.length; i += 1) {
            const el = els[i];
            if (!el || el.isConnected !== true || el.ownerDocument !== document || readVal(el) !== values[i]) {
              const rf = restoreAll();
              return rf.length > 0
                ? {
                    ok: false,
                    code: "otp_partial_fill_rollback_failed",
                    message: "OTP page handler rejected/corrupted target[" + i + "] and rollback failed on indices [" + rf.join(", ") + "]",
                    rollbackFailures: rf,
                  }
                : {
                    ok: false,
                    code: "otp_fill_rejected",
                    message: "OTP page handler rejected or altered target[" + i + "] after input",
                  };
            }
          }

          return { ok: true };
        }`,
        arguments: [{ value: [...values] }, { value: expectedOrigin }],
        returnByValue: true,
      },
      sendOpts,
    );

    const outcome = res.result?.value;
    if (!outcome?.ok) {
      throw new BrokerRefusal(
        outcome?.code ?? "otp_fill_rejected",
        outcome?.message ?? "OTP group fill failed verification",
      );
    }
    ctx.revalidate(
      targets[0]!.kind === "frame"
        ? targets[0]!.frame
        : targets[0]!.kind === "ref"
          ? targets[0]!.frame
          : undefined,
    );
  } finally {
    await ctx.client
      .send("Runtime.releaseObjectGroup", { objectGroup }, sendOpts)
      .catch(() => undefined);
  }
}
