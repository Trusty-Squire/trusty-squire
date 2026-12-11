export interface CeremonyDisplayClip {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CeremonyWindowBounds {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  windowState?: "normal" | "minimized" | "maximized" | "fullscreen";
}

export interface CeremonyWindowCdpClient {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

// The broker's X screen stays desktop sized. Only the Chrome window that
// contains the ceremony tab moves into the portion exposed to noVNC.
export const PHONE_CEREMONY_CLIP: CeremonyDisplayClip = {
  left: 0,
  top: 0,
  // Chrome clamps narrower top-level windows to 500px on Linux.
  width: 500,
  height: 932,
};

export async function resizeCeremonyWindow(
  cdp: CeremonyWindowCdpClient,
  targetId: string,
): Promise<{ clip: CeremonyDisplayClip; restore: () => Promise<void> }> {
  let restore: (() => Promise<void>) | undefined;
  let changed = false;
  try {
    const { windowId, bounds: original } = await cdp.send<{
      windowId: number;
      bounds: CeremonyWindowBounds;
    }>("Browser.getWindowForTarget", {
      targetId,
    });
    let restored = false;
    restore = async () => {
      if (restored) return;
      restored = true;
      // Chrome rejects coordinates together with a non-normal state.
      const bounds =
        original.windowState !== undefined && original.windowState !== "normal"
          ? { windowState: original.windowState }
          : original;
      await cdp.send("Browser.setWindowBounds", { windowId, bounds });
    };
    changed = true;
    if (original.windowState !== undefined && original.windowState !== "normal") {
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    }
    await cdp.send("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "normal", ...PHONE_CEREMONY_CLIP },
    });
    const actual = (
      await cdp.send<{ bounds: CeremonyWindowBounds }>("Browser.getWindowBounds", { windowId })
    ).bounds;
    if (
      actual.left === undefined ||
      actual.top === undefined ||
      actual.width === undefined ||
      actual.height === undefined
    ) {
      throw new Error("ceremony window bounds could not be read after resize");
    }
    return {
      clip: {
        left: actual.left,
        top: actual.top,
        width: actual.width,
        height: actual.height,
      },
      restore,
    };
  } catch (error) {
    if (changed) await restore?.().catch(() => undefined);
    throw error;
  }
}
