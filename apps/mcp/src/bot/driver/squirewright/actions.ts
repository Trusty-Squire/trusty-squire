// Direct `backendNodeId` target resolution, occlusion hit-testing, and action
// dispatch engine for Squirewright.
//
// Zero Patchright/Playwright imports. Zero `Runtime.enable` / `Console.enable`.
// Supports main documents, same-process iframes, closed shadow roots, and
// cross-origin OOPIFs via `DOM.scrollIntoViewIfNeeded` -> `DOM.getBoxModel` ->
// `DOM.getNodeForLocation` hit-test -> human-cadence `Input.dispatch*`.

import type { ClickMethod, FrameTarget, OpaqueDriverTarget, OpaqueTargetRef } from "../types.js";
import type { RawCdpClient } from "./cdp-client.js";
import {
  dispatchHumanClick,
  dispatchHumanType,
  dispatchKeyPress,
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
 * Supports `#id`, `[attr="val"]`, `[attr]`, `.class`, `tag`, `tag#id`,
 * `tag[attr="val"]`, `tag.class`.
 */
function rawNodeMatchesSimpleSelector(node: RawDomNodeMinimal, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  const attrs = parseAttrMap(node.attributes);
  const tag = node.nodeName.toLowerCase();
  const s = selector.trim();
  if (s === "*") return true;

  // Support comma-separated selector lists.
  if (s.includes(",")) {
    return s.split(",").some((part) => rawNodeMatchesSimpleSelector(node, part));
  }

  // Extract optional leading tag name.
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
 *    so elements inside **closed shadow roots** are still directly addressable!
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

  // Step 1: Isolated world querySelectorAll across document + open shadow roots.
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

  // Step 2: Pierced DOM fallback (reaches inside closed shadow roots!).
  const domRes = await ctx.client.send<{ root: RawDomNodeMinimal }>(
    "DOM.getDocument",
    { depth: -1, pierce: true },
    sendOpts,
  );

  // Locate the starting document root for this frame within the session.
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

  // Describe target subtree (piercing shadow roots) and see if hitBackendNodeId is inside.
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

  // Also check if hit node is a <label> wrapping or referencing target.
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
 * Scroll target into view, resolve its viewport box, translate across frames,
 * and verify hit-test via `DOM.getNodeForLocation` (failing closed on overlay
 * occlusion).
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

  // Ensure layout is up-to-date and element is scrolled into view.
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

  // Hit-test inside the target's own session (catches in-frame modals/overlays).
  // `includeUserAgentShadowDOM: false` ensures `<input>` elements resolve to
  // the `<input>` node itself rather than Blink's private UA `#inner-editor`.
  const sessionHitPoint = isOopifChild ? framePoint : pagePoint;

  try {
    const hit = await ctx.client.send<{ backendNodeId?: number }>(
      "DOM.getNodeForLocation",
      {
        x: Math.round(sessionHitPoint.x),
        y: Math.round(sessionHitPoint.y),
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false,
      },
      sendOpts,
    );
    if (hit.backendNodeId !== undefined) {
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
        throw new Error(
          `target_occluded: hit-test at (${Math.round(sessionHitPoint.x)}, ${Math.round(sessionHitPoint.y)}) intercepted by backendNodeId ${hit.backendNodeId}`,
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("target_occluded")) {
      throw err;
    }
    // Some headless/off-viewport hit tests return protocol error when coordinates
    // are temporarily out of layout bounds; re-throw if occluded, otherwise continue.
  }

  // For OOPIF child frames, ALSO hit-test the top-level page session to ensure
  // no top-level modal/backdrop occludes the iframe itself!
  if (isOopifChild && topOwnerBackendNodeId !== null) {
    try {
      const topHit = await ctx.client.send<{ backendNodeId?: number }>(
        "DOM.getNodeForLocation",
        {
          x: Math.round(pagePoint.x),
          y: Math.round(pagePoint.y),
          includeUserAgentShadowDOM: false,
          ignorePointerEventsNone: false,
        },
        {
          sessionId: ctx.mainSessionId,
          timeoutMs: ctx.timeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        },
      );
      if (topHit.backendNodeId !== undefined) {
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
          throw new Error(
            `target_occluded: iframe occluded on top page at (${Math.round(pagePoint.x)}, ${Math.round(pagePoint.y)}) by backendNodeId ${topHit.backendNodeId}`,
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("target_occluded")) {
        throw err;
      }
    }
  }

  // Final revalidation immediately prior to input dispatch.
  ctx.revalidate(pinnedFrame);
  return { pagePoint, framePoint };
}

/** Run a function on a resolved `backendNodeId` without enabling `Runtime.enable`. */
async function callFunctionOnBackendNode<T = unknown>(
  ctx: ActionContext,
  sessionId: string,
  backendNodeId: number,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<T> {
  const sendOpts = {
    sessionId,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
  const resolved = await ctx.client.send<{ object?: { objectId?: string } }>(
    "DOM.resolveNode",
    { backendNodeId },
    sendOpts,
  );
  const objectId = resolved.object?.objectId;
  if (objectId === undefined) {
    throw new Error("stale_ref: target node could not be resolved");
  }
  try {
    const callRes = await ctx.client.send<{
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
    await ctx.client
      .send("Runtime.releaseObject", { objectId }, { sessionId, timeoutMs: 2_000 })
      .catch(() => undefined);
  }
}

export async function performClick(
  ctx: ActionContext,
  target: OpaqueDriverTarget & { method: ClickMethod },
): Promise<void> {
  const pinnedFrame = target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);

  if (target.method === "js_click") {
    ctx.revalidate(pinnedFrame);
    await ctx.withDialogInterrupt(async () => {
      await callFunctionOnBackendNode(
        ctx,
        resolved.cdpSessionId,
        resolved.backendNodeId,
        `function() {
          if (typeof this.click === "function") this.click();
          else this.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        }`,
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
  const pinnedFrame = target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  const { pagePoint } = await resolveActionablePoint(ctx, resolved, pinnedFrame);

  if (sealed) {
    await callFunctionOnBackendNode(
      ctx,
      resolved.cdpSessionId,
      resolved.backendNodeId,
      `function() {
        if (typeof this.setAttribute === "function") {
          this.setAttribute("data-ts-sealed-payment", "1");
        }
      }`,
    ).catch(() => undefined);
  }

  ctx.revalidate(pinnedFrame);

  // Focus via real pointer click on the hit-tested center (routes keyboard
  // focus properly into OOPIFs and closed shadow roots) plus `DOM.focus`.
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
    },
  );
  ctx.setPointer(nextPtr);

  await ctx.client
    .send(
      "DOM.focus",
      { backendNodeId: resolved.backendNodeId },
      {
        sessionId: resolved.cdpSessionId,
        timeoutMs: ctx.timeoutMs,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      },
    )
    .catch(() => undefined);

  // Select any pre-existing content so replacement typing matches Playwright `fill`
  // semantics cleanly across inputs, textareas, contenteditables, closed shadow
  // DOM, and OOPIFs.
  const hasExistingValue = await callFunctionOnBackendNode<boolean>(
    ctx,
    resolved.cdpSessionId,
    resolved.backendNodeId,
    `function() {
      if (typeof this.value === "string" && this.value.length > 0) {
        if (typeof this.select === "function") this.select();
        return true;
      }
      return false;
    }`,
  ).catch(() => false);

  ctx.revalidate(pinnedFrame);

  if (hasExistingValue) {
    await dispatchKeyPress(ctx.client, ctx.mainSessionId, "Backspace", {
      humanize: false,
      timeoutMs: ctx.timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
  }

  // Revalidate immediately before dispatching text so mid-fill frame replacement
  // delivers ZERO bytes to any replacement frame.
  ctx.revalidate(pinnedFrame);

  await dispatchHumanType(ctx.client, ctx.mainSessionId, text, {
    humanize: ctx.humanize,
    ...(ctx.rng !== undefined ? { rng: ctx.rng } : {}),
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });
}

export async function performSelect(
  ctx: ActionContext,
  target: OpaqueDriverTarget,
  optionMatcher?: string,
): Promise<string> {
  const pinnedFrame = target.kind === "frame" ? target.frame : target.kind === "ref" ? target.frame : undefined;
  const resolved = await resolveDriverTarget(ctx, target);
  ctx.revalidate(pinnedFrame);

  const selected = await callFunctionOnBackendNode<{ ok: boolean; text?: string; error?: string }>(
    ctx,
    resolved.cdpSessionId,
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

export async function performScroll(
  ctx: ActionContext,
  direction: "up" | "down" | "top" | "bottom",
  element?: OpaqueDriverTarget,
): Promise<void> {
  if (element !== undefined) {
    const pinnedFrame =
      element.kind === "frame" ? element.frame : element.kind === "ref" ? element.frame : undefined;
    const resolved = await resolveDriverTarget(ctx, element);
    ctx.revalidate(pinnedFrame);
    const result = await callFunctionOnBackendNode<string>(
      ctx,
      resolved.cdpSessionId,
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
    );
    if (result !== "scrolled") {
      throw new Error(result);
    }
    return;
  }

  ctx.revalidate();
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
      } else if (dir === "bottom") {
        window.scrollTo(0, Math.max(document.body?.scrollHeight ?? 0, document.documentElement?.scrollHeight ?? 0));
      } else {
        const delta = Math.round(window.innerHeight * 0.8) * (dir === "down" ? 1 : -1);
        window.scrollBy(0, delta);
      }
    })()`,
  });
}
