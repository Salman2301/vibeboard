// Theme: settings.ui.theme (light / dark / system) → data-theme on <html>.
// Owners persist it in settings (shared by every browser); guests keep it locally.
// index.html applies the last theme from localStorage before first paint (no flash).
import { useSyncExternalStore } from "react";
import type { Settings } from "../../../src/shared/types";
import { api } from "../api";
import { getState, setState, useAppStore } from "./store";

export type Theme = Settings["ui"]["theme"];

const META_COLORS = { light: "#f4f4f1", dark: "#0f0f12" };

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  try {
    localStorage.setItem("vibeboard:theme", theme);
  } catch {
    /* private mode */
  }
  // theme-color: one tag per scheme in index.html; pin both to the explicit theme.
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  metas.forEach((m) => {
    const media = m.getAttribute("media") ?? "";
    const scheme = theme === "system" ? (media.includes("dark") ? "dark" : "light") : theme;
    m.setAttribute("content", META_COLORS[scheme]);
  });
  if (getState().theme !== theme) setState({ theme });
}

/** Change the theme; owners save it to settings. */
export async function setTheme(theme: Theme): Promise<void> {
  applyTheme(theme);
  const s = getState();
  if (s.viewer?.role === "owner" && s.settings && s.settings.ui.theme !== theme) {
    setState({ settings: { ...s.settings, ui: { ...s.settings.ui, theme } } });
    try {
      await api.updateSettings({ ui: { theme } });
    } catch {
      /* the local theme still applies */
    }
  }
}

const darkMql = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

/** The theme setting and what it resolves to right now. */
export function useTheme(): { theme: Theme; resolved: "light" | "dark"; setTheme: (t: Theme) => Promise<void>; toggle: () => void } {
  const theme = useAppStore((s) => s.theme);
  const systemDark = useSyncExternalStore(
    (cb) => {
      darkMql?.addEventListener("change", cb);
      return () => darkMql?.removeEventListener("change", cb);
    },
    () => darkMql?.matches ?? false,
  );
  const resolved = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  return { theme, resolved, setTheme, toggle: () => void setTheme(resolved === "dark" ? "light" : "dark") };
}

/** Toggle light/dark from anywhere (command palette, shortcuts). */
export function toggleTheme(): void {
  const t = getState().theme;
  const resolved = t === "system" ? (darkMql?.matches ? "dark" : "light") : t;
  void setTheme(resolved === "dark" ? "light" : "dark");
}
