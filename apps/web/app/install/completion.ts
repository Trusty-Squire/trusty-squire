const COMPLETION_PROVIDER_STORAGE_PREFIX = "ts-install-completion-provider:";
type InstallCompletionProvider = "google" | "github";
const INSTALL_COMPLETION_PROVIDERS: readonly InstallCompletionProvider[] = ["google", "github"];
const FINISH_ATTEMPTS = 3;
const FINISH_RETRY_MS = 1_000;

export function clearInstallCompletionProviders(token: string): void {
  if (typeof window === "undefined") return;
  try {
    for (const provider of INSTALL_COMPLETION_PROVIDERS) {
      window.sessionStorage.removeItem(`${COMPLETION_PROVIDER_STORAGE_PREFIX}${token}:${provider}`);
    }
  } catch {
    // Best-effort cleanup after Finish.
  }
}

export function recordInstallCompletionProvider(
  token: string,
  provider: InstallCompletionProvider,
): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${COMPLETION_PROVIDER_STORAGE_PREFIX}${token}:${provider}`, "1");
  } catch {
    // The current page can still report its in-memory completion state.
  }
}

export function readInstallCompletionProviders(token: string): InstallCompletionProvider[] {
  if (typeof window === "undefined") return [];
  try {
    return INSTALL_COMPLETION_PROVIDERS.filter(
      (provider) =>
        window.sessionStorage.getItem(
          `${COMPLETION_PROVIDER_STORAGE_PREFIX}${token}:${provider}`,
        ) === "1",
    );
  } catch {
    return [];
  }
}

export async function finishInstallCeremony(
  token: string,
  navigateDone: (handoffUrl?: string) => void,
  post: (path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  const path = `/v1/mcp/install/${encodeURIComponent(token)}/finish`;
  for (let attempt = 1; attempt <= FINISH_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    let response: unknown;
    try {
      response = await post(path, undefined, controller.signal);
    } catch {
      if (attempt < FINISH_ATTEMPTS) await sleep(FINISH_RETRY_MS);
      continue;
    } finally {
      clearTimeout(timeout);
    }
    const handoffUrl =
      response !== null &&
      typeof response === "object" &&
      "handoff_url" in response &&
      typeof (response as { handoff_url?: unknown }).handoff_url === "string"
        ? (response as { handoff_url: string }).handoff_url
        : undefined;
    navigateDone(handoffUrl);
    return true;
  }
  return false;
}
