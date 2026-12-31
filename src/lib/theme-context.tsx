import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

type Theme = "light" | "dark";
const KEY = "ym_theme";

/** Colour palettes for light mode. "warm" is the default (the :root values). */
export type Palette = "warm" | "brown" | "clean";
export const PALETTES: { id: Palette; label: string; hint: string }[] = [
  { id: "warm", label: "Warm light", hint: "Lighter warm brown with gold accents (default)" },
  { id: "brown", label: "Current brown", hint: "The darker brown the app has used so far" },
  { id: "clean", label: "Clean light", hint: "White cards, dark text, blue accent" },
];
const PALETTE_KEY = "ym_palette";

function readPalette(): Palette {
  if (typeof window === "undefined") return "warm";
  const v = localStorage.getItem(PALETTE_KEY);
  return v === "brown" || v === "clean" ? v : "warm";
}

interface ThemeContextValue {
  theme: Theme;
  setTheme: (t: Theme) => void;
  toggle: () => void;
  palette: Palette;
  setPalette: (p: Palette) => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => {
    if (typeof window === "undefined") return "light";
    return (localStorage.getItem(KEY) as Theme | null) ?? "light";
  });

  const [palette, setPaletteState] = useState<Palette>(readPalette);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.palette = palette;
  }, [palette]);

  const setPalette = (p: Palette) => {
    setPaletteState(p);
    if (typeof window !== "undefined") localStorage.setItem(PALETTE_KEY, p);
  };

  const setTheme = (t: Theme) => {
    setThemeState(t);
    if (typeof window !== "undefined") {
      localStorage.setItem(KEY, t);
      document.documentElement.classList.toggle("dark", t === "dark");
    }
  };

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggle: () => setTheme(theme === "dark" ? "light" : "dark"), palette, setPalette }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used inside ThemeProvider");
  return ctx;
}
