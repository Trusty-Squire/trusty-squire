"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "../landing.module.css";
import { SquireMark } from "./SquireMark";

type RailKind = "intent" | "mono" | "auth" | "payment";
type RailSide = "left" | "right";

interface RailItem {
  id: string;
  kind: RailKind;
  before: RailSide;
  after: RailSide;
  op: "Auth" | "Payment" | null;
  blocker: string | null;
  bTxt: string;
  aTxt: string;
  bMaze: readonly string[] | null;
  bSub: string;
  aSub: string;
}

const RAIL_ITEMS: readonly RailItem[] = [
  {
    id: "i",
    kind: "intent",
    before: "right",
    after: "right",
    op: null,
    blocker: null,
    bTxt: "“Launch a Shopify store that sells flowers in my neighborhood.”",
    aTxt: "“Launch a Shopify store that sells flowers in my neighborhood.”",
    bMaze: null,
    bSub: "",
    aSub: "All you send.",
  },
  {
    id: "b1",
    kind: "mono",
    before: "left",
    after: "left",
    op: null,
    blocker: null,
    bTxt: "Generates storefront theme & flower catalog",
    aTxt: "Generates storefront theme & flower catalog",
    bMaze: null,
    bSub: "Ready to deploy — hits login wall",
    aSub: "Runs end to end",
  },
  {
    id: "a1",
    kind: "auth",
    before: "right",
    after: "left",
    op: "Auth",
    blocker: "Please sign up for Shopify and hand over an Admin API key.",
    bTxt: "Sign up on Shopify & mint Admin API token",
    aTxt: "Signs up on Shopify & vaults Admin API token",
    bMaze: [
      "Sign up",
      "Settings",
      "Developers",
      "New app",
      "Access tokens",
      "Generate token",
      "Paste in chat",
    ],
    bSub: "",
    aSub: "Automatic · vaulted",
  },
  {
    id: "p1",
    kind: "payment",
    before: "right",
    after: "left",
    op: "Payment",
    blocker: "Please add your card for the Shopify plan and domain.",
    bTxt: "Enter card for Shopify plan & domain",
    aTxt: "Activates Shopify plan & registers domain",
    bMaze: [
      "Billing",
      "Pick plan",
      "Type 16-digit card & CVC",
      "3-D Secure SMS",
      "Confirm domain",
    ],
    bSub: "",
    aSub: "1 Face ID tap",
  },
  {
    id: "a2",
    kind: "auth",
    before: "right",
    after: "left",
    op: "Auth",
    blocker: "Please log into Cloudflare & Stripe and paste the webhook secret.",
    bTxt: "Connect DNS & Stripe webhook secret",
    aTxt: "Connects Cloudflare DNS & Stripe webhooks",
    bMaze: [
      "Cloudflare 2FA",
      "Add DNS records",
      "Stripe login",
      "Developers",
      "Webhooks",
      "Reveal secret",
      "Paste in chat",
    ],
    bSub: "",
    aSub: "Automatic · 0 tabs",
  },
];

const CROSSING_IDS = RAIL_ITEMS.filter((item) => item.before !== item.after).map((item) => item.id);

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface RailState {
  isAfter: boolean;
  shieldOn: boolean;
  eyesOn: boolean;
  powered: boolean;
  visibleCount: number;
  movedIds: ReadonlySet<string>;
}

const INITIAL_BEFORE_STATE: RailState = {
  isAfter: false,
  shieldOn: false,
  eyesOn: false,
  powered: false,
  visibleCount: RAIL_ITEMS.length,
  movedIds: new Set<string>(),
};

const SETTLED_AFTER_STATE: RailState = {
  isAfter: true,
  shieldOn: true,
  eyesOn: true,
  powered: true,
  visibleCount: RAIL_ITEMS.length,
  movedIds: new Set<string>(CROSSING_IDS),
};

export function LandingRail() {
  const [state, setState] = useState<RailState>(INITIAL_BEFORE_STATE);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const manualLockRef = useRef(false);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const pendingFlipRef = useRef<Map<string, DOMRect>>(new Map());
  const stateRef = useRef<RailState>(INITIAL_BEFORE_STATE);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const clearTimers = useCallback(() => {
    while (timersRef.current.length > 0) {
      const id = timersRef.current.pop();
      if (id !== undefined) clearTimeout(id);
    }
  }, []);

  const wait = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms);
    timersRef.current.push(id);
  }, []);

  // Apply FLIP transform synchronously before paint whenever a crossing card moves sides.
  useLayoutEffect(() => {
    if (pendingFlipRef.current.size === 0) return;
    const reduced = prefersReducedMotion();
    const entries = Array.from(pendingFlipRef.current.entries());
    pendingFlipRef.current.clear();

    if (reduced) return;

    for (const [id, first] of entries) {
      const el = cardRefs.current.get(id);
      if (!el) continue;
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (dx === 0 && dy === 0) continue;
      el.style.transition = "none";
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      void el.offsetWidth;
      el.style.transition = "transform 640ms cubic-bezier(0.16, 1, 0.3, 1)";
      el.style.transform = "translate3d(0, 0, 0)";
    }
  }, [state.movedIds]);

  const resetToBefore = useCallback(
    (stepByStep: boolean) => {
      clearTimers();
      pendingFlipRef.current.clear();
      const reduced = prefersReducedMotion();
      if (!stepByStep || reduced) {
        setState(INITIAL_BEFORE_STATE);
        return;
      }
      setState({
        isAfter: false,
        shieldOn: false,
        eyesOn: false,
        powered: false,
        visibleCount: 0,
        movedIds: new Set<string>(),
      });
      RAIL_ITEMS.forEach((_, idx) => {
        wait(() => {
          setState((prev) => ({
            ...prev,
            visibleCount: Math.max(prev.visibleCount, idx + 1),
          }));
        }, 120 + idx * 380);
      });
    },
    [clearTimers, wait],
  );

  const flipToAfter = useCallback(
    (onSettled?: () => void) => {
      clearTimers();
      const reduced = prefersReducedMotion();

      if (reduced) {
        setState(SETTLED_AFTER_STATE);
        if (onSettled) onSettled();
        return;
      }

      setState((prev) => ({
        ...prev,
        isAfter: true,
        shieldOn: true,
        visibleCount: RAIL_ITEMS.length,
      }));

      wait(() => {
        setState((prev) => ({ ...prev, eyesOn: true }));
      }, 280);

      wait(() => {
        setState((prev) => ({ ...prev, powered: true }));

        CROSSING_IDS.forEach((id, moveIdx) => {
          wait(() => {
            const el = cardRefs.current.get(id);
            if (el) {
              pendingFlipRef.current.set(id, el.getBoundingClientRect());
            }
            setState((prev) => {
              if (prev.movedIds.has(id)) return prev;
              const nextMoved = new Set(prev.movedIds);
              nextMoved.add(id);
              return { ...prev, movedIds: nextMoved };
            });
          }, moveIdx * 130);
        });

        if (onSettled) {
          wait(onSettled, 5400);
        }
      }, 620);
    },
    [clearTimers, wait],
  );

  useEffect(() => {
    const queryState = new URLSearchParams(window.location.search).get("state");

    if (queryState === "before") {
      manualLockRef.current = true;
      return () => clearTimers();
    }

    if (queryState === "after") {
      manualLockRef.current = true;
      wait(() => {
        setState(SETTLED_AFTER_STATE);
      }, 0);
      return () => clearTimers();
    }

    if (prefersReducedMotion()) {
      return () => clearTimers();
    }

    const scheduleCycle = (isFirstCycle: boolean) => {
      if (manualLockRef.current) return;
      if (!isFirstCycle) {
        resetToBefore(true);
      }
      wait(() => {
        if (manualLockRef.current) return;
        flipToAfter(() => {
          if (!manualLockRef.current) {
            scheduleCycle(false);
          }
        });
      }, 3000);
    };

    scheduleCycle(true);

    return () => clearTimers();
  }, [clearTimers, flipToAfter, resetToBefore, wait]);

  const handleSelectBefore = () => {
    manualLockRef.current = true;
    resetToBefore(false);
  };

  const handleSelectAfter = () => {
    manualLockRef.current = true;
    if (stateRef.current.powered) return;
    flipToAfter();
  };

  const stageClassName = [
    styles.stage,
    state.shieldOn ? styles.shieldOn : "",
    state.eyesOn ? styles.eyesOn : "",
    state.powered ? styles.powered : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <div className={styles.toggleRow}>
        <div className={styles.toggle} role="group" aria-label="Compare agent workflow">
          <button
            className={`${styles.tbtn} ${!state.isAfter ? styles.tbtnActive : ""}`}
            type="button"
            aria-pressed={!state.isAfter}
            onClick={handleSelectBefore}
          >
            Without Squire
          </button>
          <button
            className={`${styles.tbtn} ${state.isAfter ? styles.tbtnActive : ""}`}
            type="button"
            aria-pressed={state.isAfter}
            onClick={handleSelectAfter}
          >
            With Squire
          </button>
        </div>
      </div>

      <section className={stageClassName} aria-label="Workflow comparison">
        <div className={styles.actors}>
          <div className={`${styles.act} ${styles.actL}`}>
            <div className={styles.actMeta}>
              <div className={styles.actNameRow}>
                <span className={styles.actName}>Agent</span>
                <span className={styles.squirePlus}>+ Squire</span>
              </div>
              <div className={styles.actSub}>
                {state.powered ? "Unstoppable · 0 detours" : "Stalls on auth & cards"}
              </div>
            </div>
            <div className={styles.avSlot}>
              <svg viewBox="0 0 64 64" width="50" height="50" aria-hidden="true">
                <defs>
                  <radialGradient id="squireEyeHalo" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
                    <stop offset="45%" stopColor="#E5E7EB" stopOpacity="0.85" />
                    <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
                  </radialGradient>
                </defs>
                <circle cx="32" cy="34" r="24" fill="#141518" />
                <circle className={styles.eyeGlow} cx="25" cy="32" r="9.5" fill="url(#squireEyeHalo)" />
                <circle className={styles.eyeGlow} cx="39" cy="32" r="9.5" fill="url(#squireEyeHalo)" />
                <ellipse className={styles.eye} cx="25" cy="32" rx="2.5" ry="4.6" fill="#6F7684" />
                <ellipse className={styles.eye} cx="39" cy="32" rx="2.5" ry="4.6" fill="#6F7684" />
              </svg>
              <div className={styles.bareA1}>
                <SquireMark size={24} outlined />
              </div>
            </div>
          </div>

          <div />

          <div className={`${styles.act} ${styles.actR}`}>
            <div className={styles.avSlot}>
              <svg
                viewBox="0 0 64 64"
                width="50"
                height="50"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <circle cx="32" cy="32" r="24" fill="#F3F3EF" stroke="#D8D8D2" strokeWidth="1.6" />
                <circle cx="32" cy="25" r="6.2" fill="#18191D" />
                <path
                  d="M 19.5 46 C 20.5 37.8 25.5 34.5 32 34.5 C 38.5 34.5 43.5 37.8 44.5 46"
                  fill="#18191D"
                />
              </svg>
            </div>
            <div className={styles.actMeta}>
              <div className={styles.actNameRow}>
                <span className={styles.actName}>You</span>
              </div>
              <div className={styles.actSub}>
                {state.powered ? "Nothing needs you" : "Doing browser chores"}
              </div>
            </div>
          </div>
        </div>

        <div className={styles.rail}>
          <div className={styles.spine} />
          <div className={styles.rows}>
            {RAIL_ITEMS.map((item, idx) => {
              const crosses = item.before !== item.after;
              const isMoved = crosses && state.movedIds.has(item.id);
              const inAfterCopy = crosses ? isMoved : state.powered;
              const side: RailSide = isMoved ? item.after : item.before;
              const showBlocker = !isMoved && item.blocker !== null;
              const hasLeftCard = side === "left" || showBlocker;
              const hasRightCard = side === "right";
              const isVisible = idx < state.visibleCount;

              const dotClassName = [
                styles.ndot,
                item.kind === "intent" ? styles.ndotIntent : "",
                item.kind === "auth" ? styles.ndotAuth : "",
                item.kind === "payment" ? styles.ndotPayment : "",
              ]
                .filter(Boolean)
                .join(" ");

              const sub = inAfterCopy ? item.aSub : item.bSub;

              const mainCard = (
                <div
                  ref={(el) => {
                    if (el) cardRefs.current.set(item.id, el);
                    else cardRefs.current.delete(item.id);
                  }}
                  className={`${styles.card} ${item.kind === "intent" ? styles.cardIntent : ""}`}
                >
                  {item.op ? (
                    <div className={styles.cTop}>
                      <span
                        className={`${styles.opTag} ${
                          item.kind === "payment" ? styles.opPayment : styles.opAuth
                        }`}
                      >
                        {item.op}
                      </span>
                    </div>
                  ) : null}
                  <div className={styles.cTxt}>{inAfterCopy ? item.aTxt : item.bTxt}</div>
                  {!inAfterCopy && item.bMaze ? (
                    <div className={styles.cMaze}>
                      {item.bMaze.map((step, stepIdx) => (
                        <Fragment key={step}>
                          {stepIdx > 0 ? (
                            <>
                              {" "}
                              <span className={styles.arr}>→</span>{" "}
                            </>
                          ) : null}
                          {step}
                        </Fragment>
                      ))}
                    </div>
                  ) : null}
                  {sub ? <div className={styles.cSub}>{sub}</div> : null}
                </div>
              );

              return (
                <div
                  key={item.id}
                  data-rail-id={item.id}
                  className={`${styles.railRow} ${isVisible ? styles.railRowVisible : ""}`}
                >
                  <div
                    className={`${styles.cell} ${styles.cellL} ${hasLeftCard ? styles.hasCard : ""}`}
                  >
                    {showBlocker ? (
                      <div className={`${styles.card} ${styles.cardBlocker}`}>
                        <div className={styles.cTxt}>
                          <span className={styles.cBlockedLabel}>Blocked:</span> {item.blocker}
                        </div>
                      </div>
                    ) : null}
                    {side === "left" ? mainCard : null}
                  </div>

                  <div className={styles.dotCol}>
                    <span className={dotClassName} />
                  </div>

                  <div
                    className={`${styles.cell} ${styles.cellR} ${hasRightCard ? styles.hasCard : ""}`}
                  >
                    {side === "right" ? mainCard : null}
                    {idx === 2 && isMoved ? (
                      <div className={styles.quietSlot}>
                        <b>Nothing needs you.</b>
                        <p>Auth and payments moved to your agent. Zero Chrome tabs.</p>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>
    </>
  );
}
