import { EXTRA_ICONS_PATH } from "./route.js";

/** BB gives a content script ten seconds; the built-in icons wait for it too. */
const TIMEOUT_MS = 5000;

/** The text of the setting, or null when it cannot be read in time. */
export async function loadExtraIcons(
  pluginId: string,
  signal: AbortSignal,
): Promise<string | null> {
  const limit = new AbortController();
  const stop = () => limit.abort();
  const timer = setTimeout(stop, TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const response = await fetch(
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${EXTRA_ICONS_PATH}`,
      { signal: limit.signal },
    );
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    const text = (body as { extraIcons?: unknown }).extraIcons;
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
