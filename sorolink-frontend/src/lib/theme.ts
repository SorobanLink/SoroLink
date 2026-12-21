// #5 — Shared theme constants (importable from server and client components).

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "sorolink:theme";

/**
 * Inline script run in <head> before first paint so the stored theme, or the
 * OS `prefers-color-scheme` on first load, is applied without a flash.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});if(t!=="light"&&t!=="dark"){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t;}catch(e){}})();`;

/**
 * Issue #279: the prefix shared by every SoroLink-owned localStorage key
 * (theme, favorites, and any future dashboard preference). Used so a
 * "clear preferences" action can remove exactly these keys and nothing
 * else -- report data imported/exported by the user is never stored under
 * this prefix, so it's left untouched by construction.
 */
export const SOROLINK_PREFERENCE_PREFIX = "sorolink:";

export interface ClearPreferencesResult {
  cleared: string[];
  unavailable: boolean;
}

/**
 * Issue #279: remove every localStorage key under the SoroLink preference
 * prefix. Returns which keys were actually removed, and whether storage
 * was unavailable (private browsing, disabled storage, etc.) so the caller
 * can show an honest result rather than claiming success when nothing
 * happened.
 */
export function clearLocalPreferences(storage: Pick<Storage, "key" | "length" | "removeItem"> = typeof localStorage === "undefined" ? (null as unknown as Storage) : localStorage): ClearPreferencesResult {
  if (!storage) return { cleared: [], unavailable: true };
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(SOROLINK_PREFERENCE_PREFIX)) keysToRemove.push(key);
    }
    for (const key of keysToRemove) storage.removeItem(key);
    return { cleared: keysToRemove, unavailable: false };
  } catch {
    return { cleared: [], unavailable: true };
  }
}

export function getInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore storage errors
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}
