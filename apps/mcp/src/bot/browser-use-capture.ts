import { randomBytes } from "node:crypto";
import type { CDPSession, Frame, Page } from "playwright";
interface RawNode {
  nodeId: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  attributes?: string[];
  children?: RawNode[];
  shadowRoots?: RawNode[];
  shadowRootType?: string;
  contentDocument?: RawNode;
  frameId?: string;
  isScrollable?: boolean;
}
interface FrameTree {
  frame: { id: string; url: string; loaderId: string };
  childFrames?: FrameTree[];
}
import type { InteractiveElement } from "./browser.js";
import { isFrameworkRandomDomId } from "./element-fingerprint.js";
import {
  browserUseAxOperable,
  browserUseBoundedContextText,
  browserUseDynamicsSignature,
  browserUseInteractive,
  browserUseLocalContextContainer,
  browserUseOrderedHeadingContext,
  type BrowserUseNode,
  type DOMBounds,
} from "./browser-use-serializer.js";

// Frame object identity prevents backend IDs from crossing renderer/frame scopes.
// Kept outside the page; authored DOM attributes cannot forge this namespace.
const frameIdentities = new WeakMap<Frame, string>();
function frameIdentity(frame: Frame): string {
  let identity = frameIdentities.get(frame);
  if (identity === undefined) {
    identity = randomBytes(32).toString("base64url");
    frameIdentities.set(frame, identity);
  }
  return identity;
}

/**
 * Map every out-of-process (site-isolated) child frame's CDP frameId to its
 * Playwright Frame. `Page.getFrameTree` on the page session only lists frames
 * in the page's own renderer process, so OOPIF children — hosted card fields
 * served from a different registrable domain (e.g. Shopify's
 * checkout.pci.shopifyinc.com) are a different SITE, hence a different
 * process — are invisible to the top session's DOM walk and silently dropped.
 * `Target.getTargets` names the iframe targets; each candidate Playwright
 * Frame's own CDP session reports its real frame-tree root, and a root that
 * differs from the main frame id identifies a cross-process frame. Frames
 * without an iframe target (same-process children) are already bound by the
 * local frame tree and never probed.
 */
async function outOfProcessFramesByCdpId(page: Page, cdp: CDPSession): Promise<Map<string, Frame>> {
  const frames = new Map<string, Frame>();
  let rootId: string | null = null;
  try {
    const targets = await cdp.send("Target.getTargets");
    const oopifUrls = new Set(
      targets.targetInfos
        .filter((target) => target.type === "iframe" && target.url !== "")
        .map((target) => target.url),
    );
    if (oopifUrls.size === 0) return frames;
    const tree = await cdp.send("Page.getFrameTree");
    rootId = tree.frameTree.frame.id;
    for (const frame of page.frames()) {
      if (frame === page.mainFrame() || frame.isDetached()) continue;
      if (!oopifUrls.has(frame.url())) continue;
      let session: CDPSession | null = null;
      try {
        session = await page.context().newCDPSession(frame);
        const childTree = await session.send("Page.getFrameTree");
        const id = childTree.frameTree.frame.id;
        if (id !== rootId) frames.set(id, frame);
      } catch {
        // Frame mid-navigation or already torn down; the DOM walk still sees
        // it and reports an explicit omission if it cannot be captured.
      } finally {
        await session?.detach().catch(() => undefined);
      }
    }
  } catch {
    // Target enumeration unavailable; the local frame tree still captures
    // every same-process frame.
  }
  return frames;
}

const STYLES = [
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
const iframeHintContextMaxChars = 40;
interface Layout {
  bounds: DOMBounds | null;
  scroll: DOMBounds | null;
  client: DOMBounds | null;
  styles: Record<string, string>;
  paintOrder?: number | undefined;
  inputValue?: string;
  checked?: boolean;
}
const STANDARD_CLICK_LISTENER_TYPES = new Set([
  "click",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
]);
const CUSTOM_EXTRA_LISTENER_TYPES = new Set(["keydown", "keyup"]);
export const DEFAULT_MAX_LISTENER_MATCHES = 500;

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

export interface CaptureBrowserUseDOMOptions {
  /** Maximum deduplicated listener-bearing elements retained per CDP session. */
  maxListenerMatches?: number;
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
const rect = (v: number[] | undefined): DOMBounds | null =>
  v && v.length >= 4 ? { x: v[0]!, y: v[1]!, width: v[2]!, height: v[3]! } : null;

/**
 * A frame whose navigation has not committed. Chrome reports the CDP frame-tree
 * url as ":" (empty scheme, no committed URL) while Playwright reports "" —
 * observed pairing; see browser-frame-binding.test.ts. A committed URL never
 * takes either form on either side.
 */
const isUncommittedFrameUrl = (url: string): boolean => url === "" || url === ":";

/**
 * The origin an element reports for the frame it lives in. An uncommitted
 * frame's document is the initial empty document, whose origin has no
 * serializable spelling — the same opaque `"null"` an about:blank frame
 * already reports. The whole observation fails if this throws, so every
 * caller goes through here rather than parsing a frame url itself.
 */
export function frameOriginOf(frame: { url(): string }): string {
  try {
    return new URL(frame.url()).origin;
  } catch {
    return "null";
  }
}

/**
 * Pair a parent's CDP frame-tree children with the Playwright child frames
 * they denote, returning one entry per CDP child (undefined = no pairing).
 *
 * The URL pass runs over the WHOLE list first. A committed frame is
 * identified by its URL, so that pass claims every sibling that has one —
 * including a hosted-field OOPIF, which matters because the two lists are
 * not index-aligned: `Page.getFrameTree` on the page session omits
 * out-of-process children (see outOfProcessFramesByCdpId above) while
 * `childFrames()` includes them, so a checkout page with a committed
 * hosted field ahead of its pending frames has a SHORTER CDP list.
 *
 * What is left are the frames whose navigation has not committed. Those have
 * no stable URL to match on — the CDP tree reports ":" where Playwright
 * reports "" — so string equality failed on every capture for as long as the
 * navigation stayed pending, and a merchant iframe that renders before its
 * navigation commits (ad/analytics frames, a 3-D Secure challenge) reported
 * frame_binding_failed for the whole session while its siblings bound. They
 * are paired in order against the still-unclaimed pending siblings: their
 * documents are all the initial empty document, so the pairing has no
 * observable effect, and once a navigation commits the next capture re-binds
 * by the real URL.
 *
 * That in-order pairing is only meaningful while the two remainders describe
 * the same set of frames, so it is applied ONLY when they are the same size.
 * They can disagree — a frame whose CDP and Playwright urls diverge (a
 * document.write'd frame reports its parent's url to CDP), or a frame-tree
 * snapshot that went stale mid-capture. Pairing across a size mismatch would
 * bind a CDP frame to a DIFFERENT document and report its elements under
 * another frame's path with no error. Leaving them unpaired instead yields
 * the frame_binding_failed omission this capture already knows how to make
 * legible, and the next capture re-binds from a fresh tree.
 */
export function pairFrameChildren<T extends { url(): string }>(
  cdpChildUrls: readonly string[],
  playwrightChildren: readonly T[],
): Array<T | undefined> {
  const available = new Set(playwrightChildren);
  const paired = cdpChildUrls.map((url) => {
    if (isUncommittedFrameUrl(url)) return undefined;
    for (const candidate of available)
      if (candidate.url() === url) {
        available.delete(candidate);
        return candidate;
      }
    return undefined;
  });
  const pendingChildren = cdpChildUrls.flatMap((url, index) =>
    isUncommittedFrameUrl(url) ? [index] : [],
  );
  const pendingSiblings = playwrightChildren.filter(
    (child) => available.has(child) && child.url() === "",
  );
  if (pendingChildren.length !== pendingSiblings.length) return paired;
  pendingChildren.forEach((index, order) => (paired[index] = pendingSiblings[order]));
  return paired;
}

type BrowserUseOmission = BrowserUseCapture["omissions"][number];
type FrameOmissionKind =
  | "frame_binding_failed"
  | "frame_accessibility_failed"
  | "frame_attach_failed";

/** The one definition of "which iframe element this omission is about". */
const iframeSource = (n: BrowserUseNode): NonNullable<BrowserUseOmission["source"]> => ({
  src: n.attributes.src ?? null,
  id: n.attributes.id ?? null,
  name: n.attributes.name ?? null,
  title: n.attributes.title ?? null,
});

const frameFailureReason: Record<FrameOmissionKind, string> = {
  frame_binding_failed: "binding failed",
  frame_accessibility_failed: "accessibility failed",
  frame_attach_failed: "attach failed",
};

function rawAttr(raw: RawNode, name: string): string | undefined {
  const attrs = raw.attributes;
  if (!attrs) return undefined;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === name) return attrs[i + 1];
  }
  return undefined;
}

function hasRawAttr(raw: RawNode, name: string): boolean {
  const attrs = raw.attributes;
  if (!attrs) return false;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === name) return true;
  }
  return false;
}

/**
 * Row text replacing "(scroll)" on a frame that produced an omission. Such a
 * frame contributed no elements to the inventory, so nothing inside it can be
 * acted on — that is the fact the caller needs, and it holds whether or not
 * its document reached the tree. Which of the two happened decides the
 * wording only: `pierce: true` builds every same-process document into the
 * tree regardless of binding, so its content is visible (and serialized)
 * while being unusable, and claiming it was "not read" there would be false.
 */
const unreadFrameMarker = (kind: FrameOmissionKind, contentInTree: boolean): string =>
  `frame content ${contentInTree ? "not actionable" : "not read"} — ${frameFailureReason[kind]}`;

/** Capture the three canonical Chrome trees. No page mutation and no Python runtime. */
export async function captureBrowserUseDOM(
  page: Page,
  existing: readonly InteractiveElement[],
  framePath: (frame: Frame) => string | null,
  options?: CaptureBrowserUseDOMOptions,
): Promise<BrowserUseCapture> {
  const nodeElements = new Map<string, InteractiveElement>();
  const actionProxyNodeIds = new Map<string, string>();
  const omissions: BrowserUseCapture["omissions"] = [];
  const maxListenerMatches = Math.max(
    1,
    Math.floor(options?.maxListenerMatches ?? DEFAULT_MAX_LISTENER_MATCHES),
  );
  const listenerScan: BrowserUseListenerScanStatus = {
    complete: true,
    truncated: false,
    failed: false,
    retained: 0,
    total: 0,
    cap: maxListenerMatches,
    errors: [],
  };
  // Rows whose frame produced an omission. The marker is decided only once the
  // whole tree exists: a same-process frame's document is pierced into the tree
  // regardless of binding, and an unbound out-of-process frame can still be
  // attached afterwards — in both cases its content WAS read.
  const unreadFrameRows: Array<{ node: BrowserUseNode; kind: FrameOmissionKind }> = [];
  const renderedNodes = new Map<string, boolean>();
  const frameViews = new Map<Frame, { width: number; height: number; x: number; y: number }>();
  const viewMetadata = new Map<
    string,
    {
      layout: Layout | undefined;
      name: string;
      frame?: Frame;
      frameId?: string;
    }
  >();
  let moreAbove = false,
    moreBelow = false;
  // Every frame Playwright can reach is captured; a frame is excluded only
  // when its own CDP attach/accessibility capture fails below, and each such
  // failure is recorded in `omissions` — never silently dropped.
  const inventory = existing.map((e) => ({ ...e }));
  const elements: InteractiveElement[] = [];
  const cdp = await page.context().newCDPSession(page);
  const sessions: CDPSession[] = [cdp];
  // Cross-process (site-isolated) child frames are invisible to the page
  // session's frame tree and DOM walk; this map lets the walk resolve an
  // iframe node's frameId to its real Playwright Frame so attachFrames can
  // open that frame's own CDP session.
  const outOfProcessFrames = await outOfProcessFramesByCdpId(page, cdp);
  let nextSyntheticIndex = Math.max(-1, ...inventory.map((element) => element.index)) + 1;
  const capture = async (
    client: CDPSession,
    prefix: string,
    owningFrame: Frame,
  ): Promise<BrowserUseNode> => {
    const [dom, snapshot, ax, frames] = await Promise.all([
      client.send("DOM.getDocument", { depth: -1, pierce: true }),
      client.send("DOMSnapshot.captureSnapshot", {
        computedStyles: STYLES,
        includeDOMRects: true,
        includePaintOrder: true,
      }),
      client.send("Accessibility.getFullAXTree"),
      client.send("Page.getFrameTree"),
    ]);
    const layouts = new Map<number, Layout>();
    for (const document of snapshot.documents) {
      const nodes = document.nodes,
        layout = document.layout;
      const layoutIndices = new Map<number, number>();
      layout.nodeIndex.forEach((n, i) => {
        if (!layoutIndices.has(n)) layoutIndices.set(n, i);
      });
      const inputs = new Map<number, string>();
      for (const values of [nodes.inputValue, nodes.textValue])
        values?.index.forEach((n, i) => inputs.set(n, snapshot.strings[values.value[i]!]!));
      const checked = new Set(nodes.inputChecked?.index ?? []);
      nodes.backendNodeId?.forEach((id, i) => {
        const li = layoutIndices.get(i);
        layouts.set(id, {
          paintOrder: li === undefined ? undefined : layout.paintOrders?.[li],
          bounds: li === undefined ? null : rect(layout.bounds[li]),
          client: li === undefined ? null : rect(layout.clientRects?.[li]),
          scroll: li === undefined ? null : rect(layout.scrollRects?.[li]),
          styles:
            li === undefined
              ? {}
              : Object.fromEntries(
                  (layout.styles[li] ?? []).map((s, j) => [STYLES[j]!, snapshot.strings[s]!]),
                ),
          ...(inputs.has(i) ? { inputValue: inputs.get(i)! } : {}),
          ...(nodes.inputChecked ? { checked: checked.has(i) } : {}),
        });
      });
    }
    const axs = new Map(
      ax.nodes.filter((n) => n.backendDOMNodeId !== undefined).map((n) => [n.backendDOMNodeId!, n]),
    );
    const hasCustomElements = (node: RawNode): boolean =>
      (node.nodeType === 1 && node.nodeName.includes("-")) ||
      (node.children ?? []).some(hasCustomElements) ||
      (node.shadowRoots ?? []).some(hasCustomElements) ||
      (node.contentDocument !== undefined && hasCustomElements(node.contentDocument));
    const containsCustomElements = hasCustomElements(dom.root);
    const frameIds: string[] = [];
    const frameById = new Map<string, Frame>();
    const framePathById = new Map<string, string | null>();
    const unboundFrames = new Set<Frame>();
    const isFrameUnbound = (frame: Frame | null): boolean => {
      if (frame === null) return true;
      let current: Frame | null = frame;
      while (current !== null) {
        if (unboundFrames.has(current)) return true;
        current = current.parentFrame();
      }
      return false;
    };
    const unboundOmissions = new Map<string, BrowserUseOmission & { kind: FrameOmissionKind }>();
    // A CDP frame we could not pair has no known Playwright counterpart, so it
    // is attributed by its own CDP identity alone. Naming one by sibling index
    // would re-commit the index-alignment error pairFrameChildren exists to
    // avoid: it would hand this failure another frame's framePath, and that
    // frame may have bound perfectly well. `source` still names the region,
    // resolved post-build from this frame id.
    const markUnboundFrameTree = (tree: FrameTree): void => {
      const omission = {
        kind: "frame_binding_failed" as const,
        framePath: null,
        url: tree.frame.url,
      };
      omissions.push(omission);
      unboundOmissions.set(tree.frame.id, omission);
      for (const child of tree.childFrames ?? []) markUnboundFrameTree(child);
    };
    const documentLoaders = new Map<Frame, string>();
    const bindFrames = (tree: FrameTree, frame: Frame): void => {
      documentLoaders.set(frame, tree.frame.loaderId);
      frameIds.push(tree.frame.id);
      frameById.set(tree.frame.id, frame);
      framePathById.set(tree.frame.id, frame === page.mainFrame() ? null : framePath(frame));
      const children = tree.childFrames ?? [];
      const siblings = frame.childFrames();
      const paired = pairFrameChildren(
        children.map((child) => child.frame.url),
        siblings,
      );
      for (const [index, child] of children.entries()) {
        const matched = paired[index];
        if (matched) bindFrames(child, matched);
        else markUnboundFrameTree(child);
      }
    };
    bindFrames(frames.frameTree, owningFrame);
    const forgetFrame = (frameId: string): void => {
      const frame = frameById.get(frameId);
      if (frame) unboundFrames.add(frame);
      const path = framePathById.get(frameId);
      const belongsToFailedFrame = (candidate: string | null | undefined): boolean =>
        path === null ? true : candidate === path || candidate?.startsWith(`${path}/`) === true;
      for (let i = inventory.length - 1; i >= 0; i -= 1)
        if (belongsToFailedFrame(inventory[i]!.framePath)) inventory.splice(i, 1);
    };
    for (const frameId of frameIds.slice(1)) {
      try {
        const tree = await client.send("Accessibility.getFullAXTree", { frameId });
        for (const n of tree.nodes)
          if (n.backendDOMNodeId !== undefined) axs.set(n.backendDOMNodeId, n);
      } catch {
        const failed = frameById.get(frameId);
        const omission = {
          kind: "frame_accessibility_failed" as const,
          framePath: framePathById.get(frameId) ?? null,
          url: failed?.url() ?? "",
        };
        omissions.push(omission);
        unboundOmissions.set(frameId, omission);
        forgetFrame(frameId);
      }
    }
    const listeners = new Set<number>();
    const formAssociatedTags = new Map<Frame, Set<string>>();
    const bindings = new Map<number, InteractiveElement>();
    // Per-control native validity flags (same selection as `bindings`), so the
    // C7 readout can tell Chrome's constraint-validation fold-in apart from a
    // page verdict. See the C7 block below for why this is load-bearing.
    const validityByBackendNode = new Map<number, string>();
    const valueStateByBackendNode = new Map<number, { empty: boolean; valid: boolean | null }>();
    const hostedStateByFramePath = new Map<string, "empty" | "valid" | "invalid">();
    const baseUris = new Map<Frame, string>();
    const baseTargets = new Map<Frame, string>();
    const formOwners = new Map<number, number | null>();
    const rootFrameId = frameIds[0];
    for (const frameId of frameIds) {
      const frame = frameById.get(frameId);
      if (!frame) continue;
      if (isFrameUnbound(frame)) continue;
      const path = framePathById.get(frameId)!;
      if (path !== null) {
        const hostedState = await frame
          .frameElement()
          .then((handle) =>
            handle.evaluate((iframe) => {
              for (
                let node: Element | null = iframe as Element;
                node !== null;
                node = node.parentElement
              ) {
                if (node.classList.contains("braintree-hosted-fields-empty")) return "empty";
                if (node.classList.contains("braintree-hosted-fields-valid")) return "valid";
                if (node.classList.contains("braintree-hosted-fields-invalid")) return "invalid";
              }
              return null;
            }),
          )
          .catch(() => null);
        if (hostedState !== null) hostedStateByFramePath.set(path, hostedState);
      }
      const candidates = inventory.filter((e) => (e.framePath ?? null) === path);
      const frameBindings = new Map<number, InteractiveElement>();
      const validitySelections = new Map<number, string>();
      const valueStateSelections = new Map<number, { empty: boolean; valid: boolean | null }>();
      let formAssociated = new Set<string>();
      if (containsCustomElements)
        try {
          formAssociated = new Set(
            await frame.evaluate(() => {
              const names = new Set<string>();
              const roots: Array<Document | ShadowRoot> = [document];
              const getShadowRoot = Object.getOwnPropertyDescriptor(
                Element.prototype,
                "shadowRoot",
              )?.get;
              for (let i = 0; i < roots.length; i++)
                for (const el of Array.from(roots[i]!.querySelectorAll("*"))) {
                  const name = el.localName;
                  if (name.includes("-")) {
                    let constructor = customElements.get(name) as Function | undefined;
                    while (constructor) {
                      const descriptor = Object.getOwnPropertyDescriptor(
                        constructor,
                        "formAssociated",
                      );
                      if (descriptor) {
                        if ("value" in descriptor && descriptor.value === true) names.add(name);
                        break;
                      }
                      constructor = Object.getPrototypeOf(constructor) as Function | undefined;
                    }
                  }
                  const shadowRoot = getShadowRoot?.call(el);
                  if (shadowRoot) roots.push(shadowRoot);
                }
              return [...names];
            }),
          );
        } catch {}
      formAssociatedTags.set(frame, formAssociated);
      try {
        const context = await client.send("Page.createIsolatedWorld", {
          frameId,
          worldName: "trusty-squire-observation",
        });
        // Return exact DOM objects. describeNode binds existing action selectors to
        // backend identities without guessing from tag names or accessible names.
        const selectors = candidates.map((e) => e.selector);
        const objects = await client.send("Runtime.evaluate", {
          expression: `(() => { const roots=[document],getShadowRoot=Object.getOwnPropertyDescriptor(Element.prototype,'shadowRoot')?.get; for(let i=0;i<roots.length;i++) for(const e of roots[i].querySelectorAll('*')) { const shadowRoot=getShadowRoot?.call(e); if(shadowRoot) roots.push(shadowRoot); } const found=${JSON.stringify(selectors)}.map(s => { const p=s.split(' >> nth='); const matches=roots.flatMap(r=>{try{return [...r.querySelectorAll(p[0])]}catch{return []}}); return matches[Number(p[1]||0)] || null; }); const formOwners=roots.flatMap(r=>[...r.querySelectorAll('[form]')]).flatMap(e=>[e,e.form||null]); const validity=found.map(el => { const v=el&&el.validity; return v ? [v.valueMissing,v.typeMismatch,v.patternMismatch,v.tooLong,v.tooShort,v.rangeOverflow,v.rangeUnderflow,v.stepMismatch,v.badInput].map(f=>f?1:0).join('') : null; }); const valueState=found.map(el => el&&typeof el.value==='string' ? {empty:el.value.length===0,valid:el.validity?.valid??null} : null); return Object.assign(found,{viewport:JSON.stringify({width:innerWidth,height:innerHeight,x:scrollX,y:scrollY}),baseURI:document.baseURI,baseTarget:document.querySelector('base[target]')?.getAttribute('target'),formOwners,validity,valueState:JSON.stringify(valueState)}); })()`,
          contextId: context.executionContextId,
          objectGroup: "ts-observation",
        });
        if (objects.result.objectId) {
          const props = await client.send("Runtime.getProperties", {
            objectId: objects.result.objectId,
            ownProperties: true,
          });
          const viewport = props.result.find((p) => p.name === "viewport")?.value?.value;
          if (typeof viewport === "string") frameViews.set(frame, JSON.parse(viewport));
          const baseUri = props.result.find((p) => p.name === "baseURI")?.value?.value;
          baseUris.set(frame, typeof baseUri === "string" ? baseUri : frame.url());
          const baseTarget = props.result.find((p) => p.name === "baseTarget")?.value?.value;
          if (typeof baseTarget === "string") baseTargets.set(frame, baseTarget);
          const validityObjects = props.result.find((p) => p.name === "validity")?.value?.objectId;
          const valueStateJson = props.result.find((p) => p.name === "valueState")?.value?.value;
          if (typeof valueStateJson === "string") {
            const states = JSON.parse(valueStateJson) as Array<{
              empty: boolean;
              valid: boolean | null;
            } | null>;
            states.forEach((state, index) => {
              if (state !== null) valueStateSelections.set(index, state);
            });
          }
          if (validityObjects) {
            const validityProps = await client.send("Runtime.getProperties", {
              objectId: validityObjects,
              ownProperties: true,
            });
            for (const p of validityProps.result)
              if (/^\d+$/.test(p.name) && typeof p.value?.value === "string")
                validitySelections.set(Number(p.name), p.value.value);
          }
          const ownerObjects = props.result.find((p) => p.name === "formOwners")?.value?.objectId;
          if (ownerObjects) {
            const ownerProps = await client.send("Runtime.getProperties", {
              objectId: ownerObjects,
              ownProperties: true,
            });
            const ownerValues = new Map(
              ownerProps.result
                .filter((p) => /^\d+$/.test(p.name))
                .map((p) => [Number(p.name), p.value]),
            );
            for (let i = 0; ownerValues.has(i); i += 2) {
              const control = ownerValues.get(i);
              if (!control?.objectId) continue;
              const controlNode = await client.send("DOM.describeNode", {
                objectId: control.objectId,
              });
              const owner = ownerValues.get(i + 1);
              if (!owner?.objectId) {
                formOwners.set(controlNode.node.backendNodeId, null);
                continue;
              }
              const ownerNode = await client.send("DOM.describeNode", { objectId: owner.objectId });
              formOwners.set(controlNode.node.backendNodeId, ownerNode.node.backendNodeId);
            }
          }
          const indexed = props.result.filter((p) => /^\d+$/.test(p.name) && p.value?.objectId);
          for (let i = 0; i < indexed.length; i += 8)
            await Promise.all(
              indexed.slice(i, i + 8).map(async (p) => {
                const d = await client.send("DOM.describeNode", { objectId: p.value!.objectId! });
                const el = candidates[Number(p.name)];
                if (el) frameBindings.set(d.node.backendNodeId, el);
                const validity = validitySelections.get(Number(p.name));
                if (validity) validityByBackendNode.set(d.node.backendNodeId, validity);
                const valueState = valueStateSelections.get(Number(p.name));
                if (valueState) valueStateByBackendNode.set(d.node.backendNodeId, valueState);
              }),
            );
        }
        for (const [backendNodeId, element] of frameBindings) bindings.set(backendNodeId, element);
      } catch {
        const failed = frameById.get(frameId);
        const omission = {
          kind: "frame_accessibility_failed" as const,
          framePath: framePathById.get(frameId) ?? null,
          url: failed?.url() ?? "",
        };
        omissions.push(omission);
        unboundOmissions.set(frameId, omission);
        forgetFrame(frameId);
      }
    }
    // Discover main-world click/pointer listeners (plus keydown/keyup on custom
    // elements) via DOM.resolveNode(dom.root.backendNodeId) +
    // DOMDebugger.getEventListeners({ depth: -1, pierce: true }).
    // Resolving dom.root via DOM.resolveNode binds the document handle in its
    // own main-world context without enabling the CDP Runtime domain (avoiding
    // both the Runtime.enable serialization trap and the Chrome 148 renderer
    // crash triggered when passing an isolated-world objectId to pierced
    // DOMDebugger.getEventListeners).
    if (rootFrameId !== undefined && !isFrameUnbound(owningFrame)) {
      const rootFramePath = framePathById.get(rootFrameId) ?? null;
      const recordListenerFailure = (message: string): void => {
        listenerScan.complete = false;
        listenerScan.failed = true;
        listenerScan.errors.push({
          framePath: rootFramePath,
          url: owningFrame.url(),
          message,
        });
        omissions.push({
          kind: "listener_scan_failed",
          framePath: rootFramePath,
          url: owningFrame.url(),
          listenerScan: {
            status: "failed",
            retained: 0,
            error: message,
          },
        });
      };
      let rootDocObjectId: string | undefined;
      try {
        // Omit objectGroup so Chrome does not wrap and serialize handler /
        // originalHandler RemoteObjects (and their source text) for every
        // listener on the page; backendNodeId is still returned directly.
        const resolvedRoot = await client.send("DOM.resolveNode", {
          backendNodeId: dom.root.backendNodeId,
        });
        rootDocObjectId = resolvedRoot.object.objectId;
        if (rootDocObjectId === undefined) {
          recordListenerFailure("Root document handle unavailable for listener scan");
        } else {
          const events = await client.send("DOMDebugger.getEventListeners", {
            objectId: rootDocObjectId,
            depth: -1,
            pierce: true,
          });
          interface IndexedDomNode {
            raw: RawNode;
            frame: Frame | null;
            domOrder: number;
            inInertOrHiddenSubtree: boolean;
          }
          const indexedDomNodes = new Map<number, IndexedDomNode>();
          let domOrder = 0;
          const indexDom = (raw: RawNode, frame: Frame | null, ancestorInactive: boolean): void => {
            const layout = layouts.get(raw.backendNodeId);
            const selfInactive =
              ancestorInactive ||
              hasRawAttr(raw, "inert") ||
              hasRawAttr(raw, "hidden") ||
              rawAttr(raw, "aria-hidden") === "true" ||
              layout?.styles.display === "none" ||
              layout?.styles.visibility === "hidden" ||
              layout?.styles.visibility === "collapse" ||
              Number(layout?.styles.opacity ?? "1") <= 0;
            indexedDomNodes.set(raw.backendNodeId, {
              raw,
              frame,
              domOrder: domOrder++,
              inInertOrHiddenSubtree: selfInactive,
            });
            for (const child of raw.children ?? []) indexDom(child, frame, selfInactive);
            for (const shadow of raw.shadowRoots ?? []) indexDom(shadow, frame, selfInactive);
            if (raw.contentDocument) {
              const contentFrame = raw.frameId ? (frameById.get(raw.frameId) ?? null) : null;
              indexDom(raw.contentDocument, contentFrame, selfInactive);
            }
          };
          indexDom(dom.root, owningFrame, false);

          const matchedNodes = new Map<number, IndexedDomNode>();
          for (const listener of events.listeners) {
            const backendNodeId = listener.backendNodeId;
            if (backendNodeId === undefined || matchedNodes.has(backendNodeId)) continue;
            const entry = indexedDomNodes.get(backendNodeId);
            if (!entry || entry.raw.nodeType !== 1) continue;
            if (entry.frame === null || isFrameUnbound(entry.frame)) continue;
            const tag = entry.raw.nodeName.toLowerCase();
            if (tag === "html" || tag === "body") continue;
            const isCustom = tag.includes("-");
            if (
              !STANDARD_CLICK_LISTENER_TYPES.has(listener.type) &&
              !(isCustom && CUSTOM_EXTRA_LISTENER_TYPES.has(listener.type))
            )
              continue;
            matchedNodes.set(backendNodeId, entry);
          }

          const totalMatched = matchedNodes.size;
          listenerScan.total += totalMatched;
          if (totalMatched <= maxListenerMatches) {
            for (const backendNodeId of matchedNodes.keys()) listeners.add(backendNodeId);
            listenerScan.retained += totalMatched;
          } else {
            // Prioritize visible/actionable controls over hidden/inert nodes so
            // late-in-DOM visible buttons are never starved when hitting the cap.
            const tier0: Array<{ id: number; order: number }> = [];
            const tier1: Array<{ id: number; order: number }> = [];
            const tier2: Array<{ id: number; order: number }> = [];
            for (const [backendNodeId, entry] of matchedNodes) {
              const raw = entry.raw;
              const disabled =
                hasRawAttr(raw, "disabled") || rawAttr(raw, "aria-disabled") === "true";
              const layout = layouts.get(backendNodeId);
              const rendered =
                !entry.inInertOrHiddenSubtree &&
                !!layout?.bounds &&
                layout.bounds.width > 1 &&
                layout.bounds.height > 1;
              const view = entry.frame === null ? undefined : frameViews.get(entry.frame);
              const inViewport =
                rendered &&
                (!view ||
                  (layout!.bounds!.x - view.x < view.width &&
                    layout!.bounds!.x + layout!.bounds!.width > view.x &&
                    layout!.bounds!.y - view.y < view.height &&
                    layout!.bounds!.y + layout!.bounds!.height > view.y));
              const axNode = axs.get(backendNodeId);
              const axOperable =
                axNode !== undefined &&
                axNode.ignored !== true &&
                !(axNode.properties ?? []).some((p) => p.name === "hidden" && p.value?.value) &&
                (axNode.properties ?? []).some(
                  (p) =>
                    (p.name === "focusable" || p.name === "disabled") && p.value?.value === true,
                );
              const item = { id: backendNodeId, order: entry.domOrder };
              if (!disabled && !hasRawAttr(raw, "inert") && (inViewport || axOperable))
                tier0.push(item);
              else if (!disabled && rendered) tier1.push(item);
              else tier2.push(item);
            }
            const byOrder = (a: { order: number }, b: { order: number }) => a.order - b.order;
            tier0.sort(byOrder);
            tier1.sort(byOrder);
            tier2.sort(byOrder);
            const kept = [...tier0, ...tier1, ...tier2].slice(0, maxListenerMatches);
            for (const item of kept) listeners.add(item.id);
            listenerScan.retained += kept.length;
            listenerScan.complete = false;
            listenerScan.truncated = true;
            omissions.push({
              kind: "listener_scan_truncated",
              framePath: rootFramePath,
              url: owningFrame.url(),
              listenerScan: {
                status: "truncated",
                retained: kept.length,
                total: totalMatched,
                cap: maxListenerMatches,
              },
            });
          }
        }
      } catch (error) {
        recordListenerFailure(error instanceof Error ? error.message : String(error));
      } finally {
        if (rootDocObjectId !== undefined) {
          await client
            .send("Runtime.releaseObject", { objectId: rootDocObjectId })
            .catch(() => undefined);
        }
      }
    }
    const liveBackendNodeIds = new Set<number>();
    try {
      const liveSnapshot = await client.send("DOMSnapshot.captureSnapshot", {
        computedStyles: [],
      });
      for (const document of liveSnapshot.documents)
        for (const backendNodeId of document.nodes.backendNodeId ?? [])
          liveBackendNodeIds.add(backendNodeId);
    } catch {}
    await client
      .send("Runtime.releaseObjectGroup", { objectGroup: "ts-observation" })
      .catch(() => undefined);
    const rawById = new Map<string, RawNode>();
    const nodeFrame = new Map<string, Frame | null>();
    const selectorsById = new Map<string, string>();
    const build = (
      raw: RawNode,
      parents: Array<{ raw: RawNode; layout: Layout }>,
      parent: BrowserUseNode | null,
      selector: string,
      frame: Frame | null,
    ): BrowserUseNode => {
      const l = layouts.get(raw.backendNodeId),
        a = Object.fromEntries(
          Array.from({ length: (raw.attributes?.length ?? 0) / 2 }, (_, i) => [
            raw.attributes![2 * i]!,
            raw.attributes![2 * i + 1]!,
          ]),
        );
      const axNode = axs.get(raw.backendNodeId),
        t = raw.nodeName.toLowerCase();
      if (["input", "textarea"].includes(t) && l) {
        if (l.inputValue !== undefined) a.value = l.inputValue;
        if (l.checked) a.checked = "true";
        else delete a.checked;
      }
      const id = prefix + raw.backendNodeId;
      let rendered =
        !!l?.bounds &&
        l.bounds.width > 0 &&
        l.bounds.height > 0 &&
        l.styles.display !== "none" &&
        l.styles.visibility !== "hidden" &&
        l.styles.visibility !== "collapse" &&
        !(Number(l.styles.opacity ?? "1") <= 0) &&
        !parents.some((p) => Number(p.layout.styles.opacity ?? "1") <= 0);
      let visible = rendered;
      const view = frame === null ? undefined : frameViews.get(frame);
      if (view && l?.bounds) {
        const b = l.bounds;
        visible &&=
          b.x - view.x < view.width &&
          b.x + b.width > view.x &&
          b.y - view.y < view.height &&
          b.y + b.height > view.y;
      }
      const chain = [...parents];
      if (l) chain.push({ raw, layout: l });
      if (l?.bounds) {
        let x = l.bounds.x,
          y = l.bounds.y;
        let positioned = l.styles.position;
        for (const p of [...chain].reverse()) {
          if (p.raw === raw) continue;
          const styles = p.layout.styles;
          const establishesContainingBlock =
            [
              "transform",
              "translate",
              "rotate",
              "scale",
              "perspective",
              "filter",
              "backdrop-filter",
            ].some((key) => styles[key] !== undefined && styles[key] !== "none") ||
            /(?:layout|paint|strict|content)/.test(styles.contain ?? "") ||
            /(?:transform|translate|rotate|scale|perspective|filter|contain)/.test(
              styles["will-change"] ?? "",
            ) ||
            styles["content-visibility"] === "auto";
          const escapes =
            (positioned === "fixed" && !establishesContainingBlock) ||
            (positioned === "absolute" &&
              !establishesContainingBlock &&
              styles.position === "static");
          const b = p.layout.bounds;
          if (!escapes && b && !["IFRAME", "FRAME"].includes(p.raw.nodeName)) {
            for (const axis of ["x", "y"] as const) {
              const overflow = p.layout.styles[`overflow-${axis}`] ?? p.layout.styles.overflow;
              const start = axis === "x" ? x : y;
              const size = axis === "x" ? "width" : "height";
              const outside = start >= b[axis] + b[size] || start + l.bounds[size] <= b[axis];
              if (outside && ["hidden", "clip", "auto", "scroll"].includes(overflow ?? "")) {
                visible = false;
                if (["hidden", "clip"].includes(overflow!)) rendered = false;
              }
            }
          }
          if (!escapes) positioned = styles.position;
          if (["IFRAME", "FRAME"].includes(p.raw.nodeName) && p.layout.bounds) {
            positioned = styles.position;
            x += p.layout.bounds.x;
            y += p.layout.bounds.y;
          }
          if (p.raw.nodeName === "HTML" && p.layout.client && p.layout.scroll) {
            const c = p.layout.client,
              s = p.layout.scroll;
            if (
              !(
                x - s.x < c.width &&
                x - s.x + l.bounds.width > 0 &&
                y - s.y < c.height &&
                y - s.y + l.bounds.height > 0
              )
            )
              visible = false;
            x -= s.x;
            y -= s.y;
          }
        }
      }
      renderedNodes.set(id, rendered);
      const overflow = l?.styles ?? {};
      const scrollable =
        raw.isScrollable === true ||
        (!!l?.scroll &&
          !!l.client &&
          (l.scroll.height > l.client.height + 1 || l.scroll.width > l.client.width + 1) &&
          ["overflow", "overflow-x", "overflow-y"].some((k) =>
            ["auto", "scroll", "overlay"].includes(overflow[k] ?? "visible"),
          ));
      const showScroll =
        t === "iframe" || (scrollable && (["html", "body"].includes(t) || !parent?.scrollable));
      const scrollTarget =
        t !== "html" &&
        t !== "body" &&
        !!l?.scroll &&
        !!l.client &&
        l.scroll.height > l.client.height &&
        ["auto", "scroll", "overlay"].includes(overflow["overflow-y"] ?? "visible");
      const scrollParts: string[] = [];
      if (scrollable && l?.scroll && l.client) {
        const s = l.scroll,
          c = l.client;
        if (s.height > c.height)
          scrollParts.push(
            `${(Math.max(0, s.y) / (c.height || 1)).toFixed(1)} pages above, ${(Math.max(0, s.height - c.height - s.y) / (c.height || 1)).toFixed(1)} pages below`,
          );
        if (s.width > c.width)
          scrollParts.push(`horizontal ${((s.x / (s.width - c.width)) * 100).toFixed(0)}%`);
        moreAbove ||= s.y > 0;
        moreBelow ||= s.height - c.height - s.y > 0;
      }
      const n: BrowserUseNode = {
        id,
        nodeType: raw.nodeType,
        nodeName: raw.nodeName,
        value: raw.nodeValue,
        attributes: a,
        visible,
        ...(l === undefined ? {} : { rendered }),
        snapshot: l?.bounds !== null,
        bounds: l?.bounds ?? null,
        cursor: l?.styles.cursor ?? null,
        paintOrder: l?.paintOrder ?? null,
        computedStyles: l?.styles ?? null,
        scrollable,
        ...(scrollTarget ? { scrollTarget: true } : {}),
        showScroll,
        scrollText: t === "iframe" ? "scroll" : scrollParts.join(" "),
        clickListener: listeners.has(raw.backendNodeId),
        formAssociated: frame !== null && formAssociatedTags.get(frame)?.has(t) === true,
        axRole: axNode?.role?.value ?? null,
        axIgnored: axNode?.ignored ?? false,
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
      const boundFrame =
        raw.frameId === undefined
          ? undefined
          : (frameById.get(raw.frameId) ?? outOfProcessFrames.get(raw.frameId));
      viewMetadata.set(id, {
        layout: l,
        name: String(axNode?.name?.value ?? ""),
        ...(boundFrame === undefined ? {} : { frameId: raw.frameId, frame: boundFrame }),
      });
      rawById.set(id, raw);
      nodeFrame.set(id, frame);
      selectorsById.set(id, selector);
      const childList = raw.children ?? [];
      const shadowIds = new Set(raw.shadowRoots?.map((s) => s.nodeId));
      const tagTotals = new Map<string, number>();
      for (const s of childList) tagTotals.set(s.nodeName, (tagTotals.get(s.nodeName) ?? 0) + 1);
      const tagIndices = new Map<string, number>();
      const builtChildren: BrowserUseNode[] = [];
      for (const c of childList) {
        const index = (tagIndices.get(c.nodeName) ?? 0) + 1;
        tagIndices.set(c.nodeName, index);
        if (shadowIds.has(c.nodeId)) continue;
        const part =
          c.nodeType === 1
            ? `${c.nodeName.toLowerCase()}${(tagTotals.get(c.nodeName) ?? 0) > 1 ? `:nth-of-type(${index})` : ""}`
            : "";
        builtChildren.push(
          build(
            c,
            chain,
            n,
            part
              ? (selector ? selector + (selector.endsWith("=") ? "" : " > ") : "") + part
              : selector,
            frame,
          ),
        );
      }
      n.children = builtChildren;
      for (const shadow of raw.shadowRoots ?? [])
        n.children.push(build(shadow, chain, n, selector + " >> css=", frame));
      if (raw.contentDocument) {
        const contentFrame = raw.frameId ? (frameById.get(raw.frameId) ?? null) : null;
        n.contentDocument = build(raw.contentDocument, chain, n, "", contentFrame);
      }
      return n;
    };
    const root = build(dom.root, [], null, "", owningFrame);
    type FormIntent = {
      identity: string;
      action: string | null;
      enctype: string;
      method: string;
      noValidate: boolean;
      signature: string;
      target: string;
    };
    const formIntents = new Map<number, FormIntent>();
    const effectiveDestination = (
      frame: Frame | null | undefined,
      value: string | undefined,
      fallback: string | null = null,
    ): string | null => {
      if (value === undefined) return fallback;
      try {
        return new URL(value, baseUris.get(frame!) ?? frame?.url()).href;
      } catch {
        return value;
      }
    };
    const effectiveSubmissionDestination = (
      frame: Frame | null | undefined,
      value: string | undefined,
    ): string | null =>
      value === undefined || value.trim() === ""
        ? (frame?.url() ?? null)
        : effectiveDestination(frame, value);
    const effectiveMethod = (value: string | undefined): string => {
      const method = value?.trim().toLowerCase();
      return method === "post" || method === "dialog" ? method : "get";
    };
    const effectiveTarget = (value: string | undefined, fallback: string): string => {
      const target = (value === undefined ? fallback : value).trim();
      const keyword = target.toLowerCase();
      return ["_self", "_blank", "_parent", "_top"].includes(keyword) ? keyword : target;
    };
    const effectiveEnctype = (value: string | undefined): string => {
      const enctype = value?.trim().toLowerCase();
      return ["multipart/form-data", "text/plain"].includes(enctype ?? "")
        ? enctype!
        : "application/x-www-form-urlencoded";
    };
    const formIntent = (n: BrowserUseNode): FormIntent => {
      const frame = nodeFrame.get(n.id);
      const action = effectiveSubmissionDestination(frame, n.attributes.action);
      const method = effectiveMethod(n.attributes.method);
      const target = effectiveTarget(n.attributes.target, baseTargets.get(frame!) ?? "_self");
      const enctype = effectiveEnctype(n.attributes.enctype);
      const noValidate = n.attributes.novalidate !== undefined;
      return {
        action,
        method,
        target,
        enctype,
        noValidate,
        identity: n.id,
        signature: JSON.stringify([
          syntheticScreenPath(n),
          n.attributes.name,
          action,
          method,
          target,
          enctype,
          noValidate,
        ]),
      };
    };
    const isSubmitter = (n: BrowserUseNode): boolean => {
      const type = n.attributes.type?.toLowerCase();
      return (
        (n.nodeName === "BUTTON" && (type === undefined || type === "submit")) ||
        (n.nodeName === "INPUT" && (type === "submit" || type === "image"))
      );
    };
    const submissionIntent = (
      n: BrowserUseNode,
      frame: Frame,
      owners: readonly FormIntent[],
    ): Array<
      [string | null, string, string, string, boolean, string | undefined, string | undefined]
    > | null => {
      if (!isSubmitter(n) || owners.length === 0) return null;
      return owners.map((owner) => [
        n.attributes.formaction === undefined
          ? owner.action
          : effectiveSubmissionDestination(frame, n.attributes.formaction),
        n.attributes.formmethod === undefined
          ? owner.method
          : effectiveMethod(n.attributes.formmethod),
        n.attributes.formtarget === undefined
          ? owner.target
          : effectiveTarget(n.attributes.formtarget, baseTargets.get(frame) ?? "_self"),
        n.attributes.formenctype === undefined
          ? owner.enctype
          : effectiveEnctype(n.attributes.formenctype),
        owner.noValidate || n.attributes.formnovalidate !== undefined,
        n.attributes.name,
        n.attributes.value,
      ]);
    };
    const collectForms = (n: BrowserUseNode): void => {
      if (n.nodeName === "FORM") formIntents.set(rawById.get(n.id)!.backendNodeId, formIntent(n));
      n.children.forEach(collectForms);
      if (n.contentDocument) collectForms(n.contentDocument);
    };
    type LabelScope = {
      nodeByDomId: Map<string, BrowserUseNode>;
      labelsFor: Map<string, BrowserUseNode[]>;
    };
    const labelScopeFor = new Map<BrowserUseNode, LabelScope>();
    const parentByNode = new Map<BrowserUseNode, BrowserUseNode>();
    const rootScope: LabelScope = { nodeByDomId: new Map(), labelsFor: new Map() };
    const indexLabels = (
      n: BrowserUseNode,
      parent: BrowserUseNode | undefined,
      scope: LabelScope,
    ): void => {
      if (parent) parentByNode.set(n, parent);
      const ownScope =
        n !== root && (n.nodeType === 9 || n.shadowType !== null)
          ? { nodeByDomId: new Map(), labelsFor: new Map() }
          : scope;
      labelScopeFor.set(n, ownScope);
      const domId = n.attributes.id;
      if (domId && !ownScope.nodeByDomId.has(domId)) ownScope.nodeByDomId.set(domId, n);
      const controlId = n.attributes.for;
      if (n.nodeName === "LABEL" && controlId) {
        const labels = ownScope.labelsFor.get(controlId) ?? [];
        labels.push(n);
        ownScope.labelsFor.set(controlId, labels);
      }
      n.children.forEach((child) => indexLabels(child, n, ownScope));
      if (n.contentDocument) indexLabels(n.contentDocument, n, ownScope);
    };
    indexLabels(root, undefined, rootScope);
    // A visible <label for> is a positive browser-owned activation proxy for
    // its checkbox/radio. Collapse that pair onto the visible label only when
    // the native control is itself visually hidden and exactly one visible
    // label owns it. Similar names or geometry never establish this relation.
    const proxyTargets = new Map<BrowserUseNode, BrowserUseNode>();
    const proxyOwners = new Map<BrowserUseNode, BrowserUseNode>();
    const cssVisible = (n: BrowserUseNode): boolean => {
      const layout = viewMetadata.get(n.id)?.layout;
      return (
        n.nodeType === 1 &&
        renderedNodes.get(n.id) === true &&
        layout?.bounds !== null &&
        layout?.bounds !== undefined &&
        layout.bounds.width > 1 &&
        layout.bounds.height > 1 &&
        layout.styles.display !== "none" &&
        layout.styles.visibility !== "hidden" &&
        Number(layout.styles.opacity ?? "1") > 0
      );
    };
    const indexPositiveLabelProxies = (n: BrowserUseNode): void => {
      if (n.nodeName === "INPUT" && ["checkbox", "radio"].includes(n.attributes.type ?? "")) {
        const scope = labelScopeFor.get(n);
        const labels = n.attributes.id ? (scope?.labelsFor.get(n.attributes.id) ?? []) : [];
        const visibleLabels = labels.filter(cssVisible);
        if (!cssVisible(n) && visibleLabels.length === 1) {
          proxyTargets.set(visibleLabels[0]!, n);
          proxyOwners.set(n, visibleLabels[0]!);
          actionProxyNodeIds.set(n.id, visibleLabels[0]!.id);
        }
      }
      n.children.forEach(indexPositiveLabelProxies);
      if (n.contentDocument) indexPositiveLabelProxies(n.contentDocument);
    };
    indexPositiveLabelProxies(root);
    const labelText = (n: BrowserUseNode): string | null => {
      const text = (node: BrowserUseNode): string =>
        node.nodeType === 3 ? node.value : node.children.map(text).join(" ");
      const value = text(n).replace(/\s+/g, " ").trim();
      return value.length === 0 ? null : value.slice(0, 120);
    };
    const rawText = (n: BrowserUseNode): string =>
      n.nodeType === 3 ? n.value : n.children.map(rawText).join(" ");
    const visibleText = (n: BrowserUseNode, inUserAgentShadow = false): string => {
      if (n.nodeType === 3) return inUserAgentShadow ? "" : n.value;
      return n.children
        .map((child) => visibleText(child, inUserAgentShadow || n.shadowType === "user-agent"))
        .join(" ");
    };
    const labelledByText = (n: BrowserUseNode): string | null => {
      const scope = labelScopeFor.get(n);
      if (!scope) return null;
      const ids = n.attributes["aria-labelledby"]?.trim().split(/\s+/) ?? [];
      const parts = ids
        .map((id) => scope.nodeByDomId.get(id))
        .map((node) => (node ? labelText(node) : null))
        .filter((value): value is string => value !== null);
      return parts.length === 0 ? null : parts.join(" ").slice(0, 120);
    };
    const associatedLabelText = (n: BrowserUseNode): string | null => {
      const scope = labelScopeFor.get(n);
      if (!scope) return null;
      const labels = n.attributes.id ? scope.labelsFor.get(n.attributes.id) : undefined;
      const explicit = labels?.map(labelText).find((value) => value !== null);
      if (explicit) return explicit;
      let parent = parentByNode.get(n);
      while (parent && labelScopeFor.get(parent) === scope) {
        if (parent.nodeName === "LABEL") return labelText(parent);
        parent = parentByNode.get(parent);
      }
      return null;
    };
    const nativeContainerKinds = new Map([
      ["section", "section"],
      ["nav", "navigation"],
      ["form", "form"],
      ["fieldset", "fieldset"],
      ["main", "main"],
      ["aside", "aside"],
      ["article", "article"],
      ["dialog", "dialog"],
    ]);
    const ariaContainerKinds = new Map([
      ["banner", "banner"],
      ["complementary", "aside"],
      ["contentinfo", "contentinfo"],
      ["form", "form"],
      ["main", "main"],
      ["navigation", "navigation"],
      ["region", "section"],
      ["search", "search"],
      ["dialog", "dialog"],
      ["alertdialog", "dialog"],
    ]);
    const syntheticContainer = (n: BrowserUseNode): string | null => {
      let scope = labelScopeFor.get(n);
      let child = n;
      let parent = parentByNode.get(child);
      while (parent) {
        if (labelScopeFor.get(parent) !== scope) {
          if (child.shadowType?.toLowerCase() !== "open") return null;
          scope = labelScopeFor.get(parent);
        }
        const tag = parent.nodeName.toLowerCase();
        const kind =
          nativeContainerKinds.get(tag) ??
          ariaContainerKinds.get(parent.attributes.role?.toLowerCase() ?? "");
        if (kind) {
          const heading = parent.children
            .filter((child) => /^H[1-6]$/.test(child.nodeName))
            .map(labelText)
            .find((value) => value !== null);
          const label =
            parent.attributes["aria-label"]?.trim() || labelledByText(parent) || heading;
          return label ? `${kind}:${label}` : null;
        }
        child = parent;
        parent = parentByNode.get(child);
      }
      return null;
    };
    const syntheticScreenPath = (n: BrowserUseNode): string => {
      const path: unknown[] = [];
      let current: BrowserUseNode | undefined = n;
      while (current && current.nodeType !== 9) {
        const id = current.attributes.id;
        path.push([
          current.nodeName,
          current.shadowType,
          id && !isFrameworkRandomDomId(id) ? id : null,
          current.attributes.role,
          current.attributes["aria-label"],
        ]);
        current = parentByNode.get(current);
      }
      return JSON.stringify(path.reverse());
    };
    collectForms(root);
    const iconLabel = (n: BrowserUseNode): string | null => {
      const find = (node: BrowserUseNode): string | null => {
        const value = node.attributes.alt ?? node.attributes.title ?? node.attributes["aria-label"];
        if (value?.trim()) return value.trim().slice(0, 120);
        for (const child of node.children) {
          const descendant = find(child);
          if (descendant) return descendant;
        }
        return null;
      };
      return n.children.map(find).find((value) => value !== null) ?? null;
    };
    const ownedLabels = new Map<string, string>();
    const ownedControl = (n: BrowserUseNode): { count: number; sole?: BrowserUseNode } => {
      if (
        n.computedStyles?.display === "none" ||
        n.computedStyles?.visibility === "hidden" ||
        Number(n.computedStyles?.opacity ?? "1") <= 0 ||
        "inert" in n.attributes ||
        "disabled" in n.attributes ||
        n.attributes["aria-disabled"] === "true" ||
        n.axProperties.some((p) => p.name === "disabled" && Boolean(p.value))
      )
        return { count: 0 };
      if (n.contentDocument) ownedControl(n.contentDocument);
      const descendants = n.children.map(ownedControl);
      const descendantCount = descendants.reduce((sum, child) => sum + child.count, 0);
      const descendantSole =
        descendantCount === 1 ? descendants.find((child) => child.count === 1)?.sole : undefined;
      const custom = n.nodeName.includes("-");
      const nativeTag =
        ["BUTTON", "SELECT", "TEXTAREA"].includes(n.nodeName) ||
        (n.nodeName === "A" && "href" in n.attributes) ||
        (n.nodeName === "INPUT" && n.attributes.type?.toLowerCase() !== "hidden");
      const explicit =
        n.clickListener ||
        [
          "onclick",
          "onmousedown",
          "onmouseup",
          "onpointerdown",
          "onpointerup",
          "onkeydown",
          "onkeyup",
        ].some((key) => key in n.attributes) ||
        [
          "button",
          "link",
          "checkbox",
          "radio",
          "combobox",
          "textbox",
          "menuitem",
          "option",
          "tab",
        ].includes(n.attributes.role ?? n.axRole ?? "");
      const self = nativeTag || explicit || (custom && browserUseInteractive(n));
      const count = descendantCount + Number(self);
      const sole = count === 1 ? (self ? n : descendantSole) : undefined;
      const label = n.attributes["aria-label"]?.trim() || n.attributes.title?.trim();
      if (custom && label && sole && !ownedLabels.has(sole.id)) ownedLabels.set(sole.id, label);
      return { count, ...(sole ? { sole } : {}) };
    };
    if (containsCustomElements) ownedControl(root);
    const visit = (n: BrowserUseNode, inClosedShadow = false, form?: FormIntent): void => {
      if (n.nodeName === "FORM") form = formIntent(n);
      if (["IFRAME", "FRAME"].includes(n.nodeName)) form = undefined;
      const raw = rawById.get(n.id)!,
        frame = nodeFrame.get(n.id)!;
      const proxyTarget = proxyTargets.get(n);
      const bound = bindings.get(raw.backendNodeId);
      const interactive = browserUseInteractive(n);
      const scrollOnly = n.scrollTarget === true && !interactive && proxyTarget === undefined;
      const ownsAction =
        proxyTarget !== undefined ||
        (proxyOwners.get(n) === undefined &&
          (interactive ||
            n.scrollTarget === true ||
            (bound !== undefined && ["IFRAME", "FRAME"].includes(n.nodeName))));
      n.actionOwned = ownsAction;
      let el = bound;
      // The browser's AX description outranks CSS presentation: a control
      // Chrome presents as operable (unignored, focusable, interactive role)
      // survives an opacity:0 style-hidden treatment (Oura's payment-method
      // chooser), where the old rendered gate silently dropped it.
      if (el && (!ownsAction || (renderedNodes.get(n.id) !== true && !browserUseAxOperable(n))))
        el = undefined;
      // Playwright selectors cannot enter closed shadow roots. Preserve their
      // nodes for display, but do not manufacture an unusable action binding.
      if (
        !el &&
        liveBackendNodeIds.has(raw.backendNodeId) &&
        frame !== null &&
        !isFrameUnbound(frame) &&
        !inClosedShadow &&
        n.nodeType === 1 &&
        ownsAction
      ) {
        const l = layouts.get(raw.backendNodeId),
          cssVisible =
            !!l?.bounds &&
            l.styles.display !== "none" &&
            l.styles.visibility !== "hidden" &&
            !(Number(l.styles.opacity ?? "1") <= 0);
        if (
          (cssVisible && renderedNodes.get(n.id) === true) ||
          browserUseAxOperable(n) ||
          (n.nodeName === "INPUT" && n.attributes.type === "file")
        ) {
          const a = n.attributes,
            t = n.nodeName.toLowerCase(),
            selector = selectorsById.get(n.id)!;
          const path = frame === page.mainFrame() ? null : framePath(frame);
          el = {
            index: nextSyntheticIndex++,
            tag: t,
            type: proxyTarget?.attributes.type ?? a.type ?? null,
            id: a.id ?? null,
            name: proxyTarget?.attributes.name ?? a.name ?? null,
            placeholder: proxyTarget?.attributes.placeholder ?? a.placeholder ?? null,
            ariaLabel: proxyTarget?.attributes["aria-label"] ?? a["aria-label"] ?? null,
            role:
              proxyTarget?.attributes.role ??
              (proxyTarget === undefined
                ? (a.role ??
                  n.axRole ??
                  (["a", "button", "input", "select", "textarea"].includes(t) ? null : "generic"))
                : (proxyTarget.attributes.type ?? "button")),
            labelText: null,
            visibleText: scrollOnly ? null : rawText(n).trim() || null,
            selector,
            visible: true,
            inViewport: n.visible,
            inConsentWidget: false,
            href: a.href ?? null,
            title: a.title ?? null,
            value: a.value ?? null,
            cardMaskKind:
              a["data-ts-card-mask"] === "pan" || a["data-ts-card-mask"] === "cvv"
                ? a["data-ts-card-mask"]
                : null,
            frameOrigin: frame === page.mainFrame() ? null : frameOriginOf(frame),
            frameUrl: frame === page.mainFrame() ? null : frame.url(),
            framePath: path,
            screenPath: syntheticScreenPath(n),
          };
        }
      }
      if (el && frame && documentLoaders.get(frame) && liveBackendNodeIds.has(raw.backendNodeId)) {
        const submitter = isSubmitter(n);
        const explicitOwner = submitter ? formOwners.get(raw.backendNodeId) : undefined;
        const owners = !submitter
          ? []
          : n.attributes.form === undefined
            ? form === undefined
              ? []
              : [form]
            : explicitOwner === undefined || explicitOwner === null
              ? []
              : [formIntents.get(explicitOwner)].filter(
                  (owner): owner is FormIntent => owner !== undefined,
                );
        el.observationIdentity = `${frameIdentity(frame)}:${documentLoaders.get(frame)}:${raw.backendNodeId}`;
        // Include destinations and form ownership even when the visible name
        // stays the same. State/value and surrounding text are not identity.
        el.observationOwnership = JSON.stringify([
          proxyTarget === undefined ? null : rawById.get(proxyTarget.id)?.backendNodeId,
          owners.map((owner) => owner.identity),
        ]);
        el.observationIntent = JSON.stringify([
          ...(proxyTarget === undefined
            ? []
            : [
                "label-proxy",
                syntheticScreenPath(proxyTarget),
                proxyTarget.attributes.role,
                proxyTarget.attributes.type,
                proxyTarget.attributes.name,
              ]),
          n.nodeName,
          n.axRole,
          scrollOnly ? null : viewMetadata.get(n.id)?.name,
          n.attributes.type,
          n.attributes.role,
          n.attributes.name,
          n.attributes["aria-label"],
          n.attributes["aria-labelledby"],
          n.attributes.title,
          n.attributes.placeholder,
          n.attributes.href,
          effectiveDestination(frame, n.attributes.href),
          ["A", "AREA"].includes(n.nodeName)
            ? effectiveTarget(n.attributes.target, baseTargets.get(frame) ?? "_self")
            : null,
          ["A", "AREA"].includes(n.nodeName) ? n.attributes.download : null,
          submitter ? n.attributes.form : null,
          owners.map((owner) => owner.signature),
          submissionIntent(n, frame, owners),
          n.attributes.autocomplete,
          n.attributes["data-field-role"],
        ]);
        if (submitter && n.attributes.form !== undefined && !formOwners.has(raw.backendNodeId)) {
          delete el.observationIdentity;
          delete el.observationIntent;
          delete el.observationOwnership;
        }
      }
      if (el) {
        el.inViewport = n.visible;
        if (scrollOnly) {
          el.role = "scroll";
          el.visibleText = null;
        }
        if (renderedNodes.get(n.id) !== true) {
          // Recovered by the browser's accessibility description rather than
          // layout: carry Chrome's accessible name so queries and the full DOM
          // can find the control by the name the browser gives it.
          const axName = viewMetadata.get(n.id)?.name.trim();
          if (axName) n.attributes.ax_name ??= axName;
        }
        const semanticNode = proxyTarget ?? n;
        const stateClass = semanticNode.attributes.class ?? "";
        el.disabled =
          el.disabled === true ||
          "disabled" in semanticNode.attributes ||
          semanticNode.attributes["aria-disabled"] === "true" ||
          /(?:^|[-_\s])disabled(?:$|[-_\s])/i.test(stateClass);
        el.selected =
          semanticNode.attributes["aria-selected"] === "true" ||
          /(?:^|[-_\s])selected(?:$|[-_\s])/i.test(stateClass);
        if (proxyTarget !== undefined) {
          el.type = proxyTarget.attributes.type ?? null;
          el.role = proxyTarget.attributes.role ?? proxyTarget.attributes.type ?? "button";
          el.disabled =
            el.disabled === true ||
            "disabled" in proxyTarget.attributes ||
            proxyTarget.attributes["aria-disabled"] === "true";
          el.required =
            "required" in proxyTarget.attributes ||
            proxyTarget.attributes["aria-required"] === "true";
        }
        const checkable =
          ["checkbox", "radio"].includes(el.type ?? "") ||
          ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(
            el.role ?? "",
          );
        if (checkable) {
          const aria = semanticNode.attributes["aria-checked"];
          const ax = semanticNode.axProperties.find((p) => p.name === "checked")?.value;
          if (aria === "true" || aria === "false") el.checked = aria === "true";
          else if (typeof el.checked !== "boolean" && semanticNode.nodeName === "INPUT")
            el.checked = semanticNode.attributes.checked === "true";
          else if (typeof el.checked !== "boolean" && typeof ax === "boolean") el.checked = ax;
        }
        const ownedLabel = ownedLabels.get(n.id);
        if (ownedLabel && !el.ariaLabel && !n.attributes["aria-labelledby"]) {
          el.ariaLabel = ownedLabel;
          n.attributes.ax_name ??= ownedLabel;
        }
        // C7 — per-field validation state straight from the browser: an
        // authored aria-invalid, or Chrome's AX `invalid` property, which
        // folds native constraint validation in. Only "true" is captured so
        // the fact stays sparse; absence means not invalid, not unknown.
        // Reads the semantic node (proxyTarget ?? n), the same convention as
        // every other semantic fact below — `n` alone is the proxy owner (the
        // visible <label>) when a label proxy is in play, and the invalid
        // state lives on the labeled input.
        //
        // The AX fold-in is NOT how Braintree hosted fields report a bad
        // card: their client keeps validation internal (a valid/invalid class
        // toggle over its own model) and never authors aria-invalid. What the
        // fold-in DOES carry for them is structural noise — Braintree's
        // default number input authors pattern="\d*" and its own formatter
        // rewrites the value with spaces, so patternMismatch fires on every
        // well-formed number, typed by a human or injected, and Chrome
        // reports invalid=true however good the write was. Measured matrix
        // (apps/mcp/scripts/ax-invalid-matrix.mjs): Chrome folds only
        // patternMismatch and typeMismatch into AX invalid, never
        // valueMissing. So the fold-in is surfaced unless the element's own
        // validity says patternMismatch is the sole failing flag — exactly
        // the formatter-artifact signature; a genuine email/url type mismatch
        // (no pattern defeated) still surfaces, and an authored aria-invalid
        // always does. Elements we hold no validity readout for (not among
        // the interactive candidates) keep the conservative fold-in.
        const authoredInvalid = semanticNode.attributes["aria-invalid"] === "true";
        const semanticRaw = semanticNode === n ? raw : rawById.get(semanticNode.id);
        const validity = semanticRaw
          ? validityByBackendNode.get(semanticRaw.backendNodeId)
          : undefined;
        const valueState = semanticRaw
          ? valueStateByBackendNode.get(semanticRaw.backendNodeId)
          : undefined;
        let axInvalid = semanticNode.axProperties.some(
          (p) => p.name === "invalid" && (p.value === true || p.value === "true"),
        );
        if (axInvalid && validity && /^001000000$/.test(validity)) axInvalid = false;
        if (authoredInvalid || axInvalid) {
          el.invalid = true;
          n.attributes.invalid ??= "true";
          el.invalidSource = authoredInvalid
            ? "aria_invalid"
            : valueState?.valid === false
              ? "native_input"
              : "browser_ax_invalid";
          n.attributes["invalid-source"] = el.invalidSource;
        }
        const cardSignal = [
          semanticNode.attributes.autocomplete,
          semanticNode.attributes.name,
          semanticNode.attributes.id,
          semanticNode.attributes["aria-label"],
          el.ariaLabel,
        ]
          .filter(Boolean)
          .join(" ");
        if (
          /\b(?:cc-(?:number|exp|csc)|card[-_ ]?(?:number|expiry|expiration|security|cvv|cvc)|credit[-_ ]card[-_ ]number|expir(?:y|ation)[-_ ]?(?:month|year|date)|exp[-_ ](?:month|year)|(?:cvv|cvc|csc|security[-_ ]code))\b/i.test(
            cardSignal,
          )
        ) {
          const hostedState =
            hostedStateByFramePath.get(framePath(frame) ?? "") ??
            (/(?:^|\s)braintree-hosted-fields-(?:empty|valid|invalid)(?:\s|$)/.test(stateClass)
              ? (stateClass.match(
                  /(?:^|\s)braintree-hosted-fields-(empty|valid|invalid)(?:\s|$)/,
                )?.[1] as "empty" | "valid" | "invalid" | undefined)
              : undefined);
          el.cardValidation =
            hostedState === undefined
              ? {
                  source: "native_input",
                  empty: valueState?.empty ?? null,
                  complete: valueState?.empty === true ? false : null,
                  valid: valueState?.valid ?? null,
                }
              : {
                  source: "braintree_hosted_fields",
                  empty: hostedState === "empty" ? true : (valueState?.empty ?? null),
                  complete: hostedState === "valid" ? true : hostedState === "empty" ? false : null,
                  valid:
                    hostedState === "valid"
                      ? true
                      : hostedState === "invalid" || hostedState === "empty"
                        ? false
                        : null,
                };
          n.attributes["card-validity-source"] = el.cardValidation.source;
          for (const key of ["empty", "complete", "valid"] as const) {
            const value = el.cardValidation[key];
            n.attributes[`card-${key}`] = value === null ? "unknown" : String(value);
          }
        }
        el.compactNames = {
          ariaLabel: semanticNode.attributes["aria-label"]?.trim() || ownedLabel || null,
          labelledByText: labelledByText(semanticNode),
          accessibleName: scrollOnly
            ? null
            : viewMetadata.get(semanticNode.id)?.name.trim() ||
              (proxyTarget === undefined ? null : labelText(n)),
          labelText:
            proxyTarget === undefined ? associatedLabelText(n) : associatedLabelText(proxyTarget),
          visibleText: scrollOnly ? null : visibleText(n).trim() || null,
          alt: semanticNode.attributes.alt ?? null,
          iconLabel: scrollOnly ? null : iconLabel(n),
          title: semanticNode.attributes.title ?? null,
          placeholder: semanticNode.attributes.placeholder ?? null,
          name: semanticNode.attributes.name ?? null,
          value: semanticNode.attributes.value ?? null,
          container: syntheticContainer(n),
        };
        if (!elements.includes(el)) elements.push(el);
        nodeElements.set(n.id, el);
      }
      const closed = inClosedShadow || n.shadowType?.toLowerCase() === "closed";
      n.children.forEach((child) => visit(child, closed, child.shadowType ? undefined : form));
      if (n.contentDocument) visit(n.contentDocument, closed, undefined);
    };
    visit(root);
    // Name what was not read. A frame that failed to bind (or whose
    // accessibility tree could not be fetched) leaves its iframe element in
    // the tree looking exactly like a bound-but-empty frame, so an unreadable
    // region and a genuinely empty one are indistinguishable from the
    // observation alone. Attach the iframe element's identity to the omission
    // and put the fact on the row itself so the caller cannot miss it.
    const resolveUnreadFrames = (n: BrowserUseNode): void => {
      const tag = n.nodeName.toLowerCase();
      if (tag === "iframe" || tag === "frame") {
        const raw = rawById.get(n.id);
        const omission = raw?.frameId === undefined ? undefined : unboundOmissions.get(raw.frameId);
        if (omission && omission.source === undefined) {
          omission.source = iframeSource(n);
          unreadFrameRows.push({ node: n, kind: omission.kind });
        }
      }
      for (const child of n.children) resolveUnreadFrames(child);
      if (n.contentDocument !== null) resolveUnreadFrames(n.contentDocument);
    };
    if (unboundOmissions.size > 0) resolveUnreadFrames(root);
    return root;
  };
  try {
    const root = await capture(cdp, "main:", page.mainFrame());
    const visited = new Set<Frame>([page.mainFrame()]);
    const attachFrames = async (n: BrowserUseNode, depth = 0): Promise<void> => {
      // Attachment is decided by layout, not viewport visibility. Shopify's
      // hosted card fields render below the fold at /checkout; clipping to the
      // viewport here silently dropped every offscreen OOPIF (no elements, no
      // omissions). A rendered iframe with real bounds is capturable wherever
      // it sits; only display:none / never-laid-out frames (rendered === false
      // or bounds null) stay unattached, and hidden content is collapsed by
      // the serializer rather than reported as an observation omission.
      if (
        ["IFRAME", "FRAME"].includes(n.nodeName) &&
        !n.contentDocument &&
        n.rendered !== false &&
        n.bounds &&
        n.bounds.width >= 10 &&
        n.bounds.height >= 10 &&
        depth < 5 &&
        visited.size <= 100
      ) {
        const meta = viewMetadata.get(n.id);
        const frame = meta?.frame;
        if (frame && !frame.isDetached() && !visited.has(frame)) {
          visited.add(frame);
          try {
            const child = await page.context().newCDPSession(frame);
            sessions.push(child);
            n.contentDocument = await capture(child, `${framePath(frame)}:`, frame);
          } catch {
            omissions.push({
              kind: "frame_attach_failed",
              framePath: framePath(frame),
              url: frame.url(),
              source: iframeSource(n),
            });
            n.contentDocument = null;
            n.scrollText = unreadFrameMarker("frame_attach_failed", false);
          }
        } else if (frame === undefined) {
          // A rendered iframe whose child document never reached the capture
          // and whose CDP frame could not be resolved — the OOPIF probe
          // failed, so no frameId was ever bound to this node (a failed probe
          // and a failed attach must both land here; never a silent drop).
          omissions.push({
            kind: "frame_attach_failed",
            framePath: null,
            url: n.attributes.src ?? "",
            source: iframeSource(n),
          });
          n.scrollText = unreadFrameMarker("frame_attach_failed", false);
        }
      }
      for (const c of n.children) await attachFrames(c, depth);
      if (n.contentDocument) await attachFrames(n.contentDocument, depth + 1);
    };
    await attachFrames(root);
    for (const { node, kind } of unreadFrameRows)
      node.scrollText = unreadFrameMarker(kind, node.contentDocument !== null);
    const hints = async (n: BrowserUseNode): Promise<void> => {
      if (["IFRAME", "FRAME"].includes(n.nodeName) && n.contentDocument) {
        const viewportHeight = viewMetadata.get(n.id)?.layout?.client?.height ?? 0;
        let anyHidden = false;
        const isHidden = (c: BrowserUseNode): boolean => {
          const l = viewMetadata.get(c.id)?.layout;
          return (
            !c.visible &&
            !!l?.bounds &&
            l.styles.display !== "none" &&
            l.styles.visibility !== "hidden" &&
            !(Number(l.styles.opacity ?? "1") <= 0)
          );
        };
        const actionableDescendants = new Map<BrowserUseNode, boolean>();
        const actionableDescendant = (c: BrowserUseNode): boolean => {
          if (!actionableDescendants.has(c))
            actionableDescendants.set(
              c,
              c.children.some(
                (child) => browserUseInteractive(child) || actionableDescendant(child),
              ),
            );
          return actionableDescendants.get(c)!;
        };
        const localContext = (c: BrowserUseNode): string | null => {
          if (!browserUseLocalContextContainer(c, actionableDescendant(c))) return null;
          return browserUseBoundedContextText(c, iframeHintContextMaxChars);
        };
        const headingContext = (c: BrowserUseNode): string | null =>
          /^H[1-6]$/.test(c.nodeName)
            ? browserUseBoundedContextText(c, iframeHintContextMaxChars)
            : null;
        const collect = (c: BrowserUseNode, context = ""): string | null => {
          const meta = viewMetadata.get(c.id);
          const hidden = isHidden(c);
          anyHidden ||= hidden;
          if (hidden && browserUseInteractive(c))
            n.hiddenElements.push({
              tag: c.nodeName.toLowerCase(),
              interactive: true,
              text:
                meta?.name ||
                c.attributes.placeholder ||
                c.attributes.title ||
                c.attributes["aria-label"] ||
                context ||
                "(no label)",
              pages: viewportHeight > 0 ? (c.bounds!.y / viewportHeight).toFixed(1) : 0,
            });
          const directHeading = headingContext(c);
          const nearby = localContext(c) || directHeading || context;
          const nestedHeading = browserUseOrderedHeadingContext(
            c.children,
            nearby,
            headingContext,
            collect,
          );
          return directHeading || nestedHeading;
        };
        collect(n.contentDocument);
        n.hiddenElements.sort((a, b) => Number(a.pages) - Number(b.pages));
        n.hiddenElements = n.hiddenElements.slice(0, 10);
        n.hiddenContent = n.hiddenElements.length === 0 && anyHidden;
      }
      for (const child of n.children) await hints(child);
      if (n.contentDocument) await hints(n.contentDocument);
    };
    await hints(root);
    const scroll = await page.evaluate(() => ({
      above: window.scrollY > 0,
      below: document.documentElement.scrollHeight - window.innerHeight - window.scrollY > 0,
    }));
    const frameUrls = page
      .frames()
      .map((frame) => frame.url())
      .sort();
    const dynamics = [
      browserUseDynamicsSignature(root),
      `frames\u001f${frameUrls.join("\u001f")}`,
    ].join("\u0000");
    return {
      root,
      elements,
      nodeElements,
      actionProxyNodeIds,
      moreAbove: moreAbove || scroll.above,
      moreBelow: moreBelow || scroll.below,
      dynamics,
      omissions,
      listenerScan,
    };
  } finally {
    await Promise.all(sessions.map((s) => s.detach().catch(() => undefined)));
  }
}
