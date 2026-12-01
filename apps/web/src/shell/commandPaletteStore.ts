import { create } from "zustand";

export type CommandIconKind =
  | "layout"
  | "save"
  | "play"
  | "download"
  | "alert"
  | "plus"
  | "folder"
  | "workflow"
  | "run"
  | "settings"
  | "theme"
  | "file-plus"
  | "upload";

export type CommandGroup = "Editor" | "Add Node" | "Workflow Actions" | "Navigation";

export interface CommandPaletteAction {
  id: string;
  group: CommandGroup;
  label: string;
  description?: string;
  keywords?: readonly string[];
  shortcut?: string;
  icon?: CommandIconKind;
  disabled?: boolean;
  run: () => void;
}

export interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

/**
 * Case-insensitive subsequence matcher with word-boundary and consecutive-run
 * bonuses. Returns `null` when `query` is not a subsequence of `text`.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatchResult | null {
  const q = query.trim().toLowerCase();
  if (q === "") return { score: 0, indices: [] };
  const t = text.toLowerCase();
  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  let prevMatch = -2;

  for (let qi = 0; qi < q.length; qi += 1) {
    const ch = q[qi];
    if (ch === undefined) continue;
    let found = -1;
    // Prefer matching at a word boundary when multiple positions exist ahead.
    for (let i = ti; i < t.length; i += 1) {
      if (t[i] !== ch) continue;
      if (found === -1) found = i;
      const isBoundary =
        i === 0 ||
        t[i - 1] === " " ||
        t[i - 1] === "-" ||
        t[i - 1] === "_" ||
        t[i - 1] === "/" ||
        t[i - 1] === "·";
      if (i === prevMatch + 1 || isBoundary) {
        found = i;
        break;
      }
    }
    if (found === -1) return null;
    indices.push(found);
    score += 10;
    if (found === prevMatch + 1) score += 8;
    if (
      found === 0 ||
      t[found - 1] === " " ||
      t[found - 1] === "-" ||
      t[found - 1] === "_" ||
      t[found - 1] === "/" ||
      t[found - 1] === "·"
    ) {
      score += 6;
    }
    if (found === qi) score += 4;
    prevMatch = found;
    ti = found + 1;
  }

  // Prefer shorter, tighter matches.
  score -= Math.min(text.length * 0.1, 8);
  return { score, indices };
}

interface CommandPaletteState {
  open: boolean;
  contextualActions: readonly CommandPaletteAction[];
  openPalette: () => void;
  closePalette: () => void;
  togglePalette: () => void;
  setContextualActions: (actions: readonly CommandPaletteAction[]) => void;
  clearContextualActions: () => void;
}

export const useCommandPaletteStore = create<CommandPaletteState>((set) => ({
  open: false,
  contextualActions: [],
  openPalette: () => set({ open: true }),
  closePalette: () => set({ open: false }),
  togglePalette: () => set((state) => ({ open: !state.open })),
  setContextualActions: (actions) => set({ contextualActions: actions }),
  clearContextualActions: () => set({ contextualActions: [] }),
}));
