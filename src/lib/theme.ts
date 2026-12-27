export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "knowledge-sea-theme";
export const THEME_CHANGE_EVENT = "knowledge-sea-theme-change";

export function readThemePreference(storage?: Pick<Storage, "getItem">): ThemePreference {
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(THEME_STORAGE_KEY);
    if (value == null) return "light";
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}

export function applyThemePreference(preference: ThemePreference, root: HTMLElement) {
  if (preference === "system") delete root.dataset.theme;
  else root.dataset.theme = preference;
  root.style.colorScheme = preference === "system" ? "light dark" : preference;
}

export function documentTheme(win: Window): ResolvedTheme {
  const explicit = win.document.documentElement.dataset.theme;
  if (explicit === "dark" || explicit === "light") return explicit;
  return win.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
