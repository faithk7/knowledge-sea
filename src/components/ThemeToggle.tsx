"use client";

import { useEffect, useState } from "react";
import {
  applyThemePreference,
  readThemePreference,
  resolveTheme,
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  type ThemePreference,
} from "../lib/theme";

const items: Array<{ value: ThemePreference; label: string; icon: "sun" | "moon" | "system" }> = [
  { value: "light", label: "浅色", icon: "sun" },
  { value: "dark", label: "深色", icon: "moon" },
  { value: "system", label: "跟随系统", icon: "system" },
];

function ThemeIcon({ icon }: { icon: "sun" | "moon" | "system" }) {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {icon === "sun" && (
        <>
          <circle cx="10" cy="10" r="3.2" />
          <path d="M10 2.2v1.8M10 16v1.8M2.2 10h1.8M16 10h1.8M4.5 4.5l1.3 1.3M14.2 14.2l1.3 1.3M15.5 4.5l-1.3 1.3M5.8 14.2l-1.3 1.3" />
        </>
      )}
      {icon === "moon" && <path d="M15.6 12.9A6.4 6.4 0 0 1 7.1 4.4a6.5 6.5 0 1 0 8.5 8.5Z" />}
      {icon === "system" && (
        <>
          <rect x="3" y="4.2" width="14" height="9.6" rx="1.6" />
          <path d="M8 16.8h4M10 13.8v3" />
        </>
      )}
    </svg>
  );
}

export function ThemeToggle() {
  const [preference, setPreference] = useState<ThemePreference>("system");
  const [systemDark, setSystemDark] = useState(false);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const sync = () => {
      setPreference(readThemePreference());
      setSystemDark(Boolean(media?.matches));
    };
    sync();
    media?.addEventListener?.("change", sync);
    window.addEventListener(THEME_CHANGE_EVENT, sync);
    return () => {
      media?.removeEventListener?.("change", sync);
      window.removeEventListener(THEME_CHANGE_EVENT, sync);
    };
  }, []);

  const select = (next: ThemePreference) => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
    applyThemePreference(next, document.documentElement);
    setPreference(next);
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
  };

  const effective = resolveTheme(preference, systemDark);

  return (
    <div className="theme-toggle segments" role="group" aria-label="主题模式">
      {items.map(({ value, label, icon }) => (
        <button
          key={value}
          type="button"
          aria-label={label}
          aria-pressed={preference === value}
          data-effective={value === effective ? "true" : undefined}
          title={label}
          onClick={() => select(value)}
        >
          <ThemeIcon icon={icon} />
          <span className="sr-only">{label}</span>
        </button>
      ))}
    </div>
  );
}
