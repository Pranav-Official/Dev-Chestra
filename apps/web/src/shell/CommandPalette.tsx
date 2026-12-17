import {
  AlertTriangle,
  CornerDownLeft,
  Download,
  FilePlus2,
  FolderKanban,
  History,
  LayoutGrid,
  Moon,
  Play,
  Plus,
  Save,
  Search,
  Settings,
  Sun,
  Upload,
  Workflow,
  X,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAllRuns, useBootstrap, useProjectWorkflows } from "../api/hooks.js";
import { isExternalSource, sourceLabelFor } from "../api/workflowSources.js";
import { resolveTheme, useUiStore } from "../state/uiStore.js";
import {
  type CommandGroup,
  type CommandIconKind,
  type CommandPaletteAction,
  fuzzyMatch,
  useCommandPaletteStore,
} from "./commandPaletteStore.js";

const GROUP_ORDER: readonly CommandGroup[] = [
  "Editor",
  "Navigation",
  "Workflow Actions",
  "Add Node",
];

function extractProjectId(pathname: string): string | null {
  const match = /^\/p\/([^/]+)/u.exec(pathname);
  return match?.[1] ?? null;
}

function CommandIcon({
  kind,
  resolvedTheme,
}: {
  kind?: CommandIconKind | undefined;
  resolvedTheme: "light" | "dark";
}) {
  switch (kind) {
    case "layout":
      return <LayoutGrid size={15} aria-hidden="true" />;
    case "save":
      return <Save size={15} aria-hidden="true" />;
    case "play":
      return <Play size={15} aria-hidden="true" />;
    case "download":
      return <Download size={15} aria-hidden="true" />;
    case "alert":
      return <AlertTriangle size={15} aria-hidden="true" />;
    case "plus":
      return <Plus size={15} aria-hidden="true" />;
    case "folder":
      return <FolderKanban size={15} aria-hidden="true" />;
    case "workflow":
      return <Workflow size={15} aria-hidden="true" />;
    case "run":
      return <History size={15} aria-hidden="true" />;
    case "settings":
      return <Settings size={15} aria-hidden="true" />;
    case "file-plus":
      return <FilePlus2 size={15} aria-hidden="true" />;
    case "upload":
      return <Upload size={15} aria-hidden="true" />;
    case "theme":
      return resolvedTheme === "dark" ? (
        <Sun size={15} aria-hidden="true" />
      ) : (
        <Moon size={15} aria-hidden="true" />
      );
    default:
      return <Search size={15} aria-hidden="true" />;
  }
}

function HighlightedLabel({ label, indices }: { label: string; indices: readonly number[] }) {
  if (indices.length === 0) return <>{label}</>;
  const matched = new Set(indices);
  const segments: { start: number; text: string; hit: boolean }[] = [];
  for (let i = 0; i < label.length; i += 1) {
    const ch = label[i] ?? "";
    const hit = matched.has(i);
    const prev = segments.at(-1);
    if (prev !== undefined && prev.hit === hit) {
      prev.text += ch;
    } else {
      segments.push({ start: i, text: ch, hit });
    }
  }
  return (
    <>
      {segments.map((seg) =>
        seg.hit ? (
          <mark key={`m-${seg.start}`} className="cmdp-match">
            {seg.text}
          </mark>
        ) : (
          <span key={`t-${seg.start}`}>{seg.text}</span>
        ),
      )}
    </>
  );
}

interface ScoredAction {
  action: CommandPaletteAction;
  score: number;
  labelIndices: number[];
}

export function CommandPalette() {
  const open = useCommandPaletteStore((s) => s.open);
  const contextualActions = useCommandPaletteStore((s) => s.contextualActions);
  const closePalette = useCommandPaletteStore((s) => s.closePalette);
  const togglePalette = useCommandPaletteStore((s) => s.togglePalette);

  const navigate = useNavigate();
  const location = useLocation();
  const mode = useUiStore((s) => s.mode);
  const setMode = useUiStore((s) => s.setMode);
  const resolvedTheme = resolveTheme(mode);

  const bootstrap = useBootstrap();
  const projects = bootstrap.data?.projects ?? [];
  const routeProjectId = extractProjectId(location.pathname);
  const activeProject =
    projects.find((p) => p.id === routeProjectId) ?? projects.find((p) => !p.missing) ?? null;
  const activeProjectId = activeProject?.id ?? "";

  const workflowsQuery = useProjectWorkflows(
    activeProjectId,
    open && activeProject !== null && !activeProject.missing,
  );
  const runsQuery = useAllRuns();

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Global Cmd/Ctrl + K shortcut
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        togglePalette();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePalette]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const allActions = useMemo<CommandPaletteAction[]>(() => {
    const list: CommandPaletteAction[] = [...contextualActions];

    // Workflow Actions
    if (activeProject !== null && !activeProject.missing) {
      list.push({
        id: "action:create-workflow",
        group: "Workflow Actions",
        label: "Create new workflow",
        description: `Open Blueprint Gallery in ${activeProject.name}`,
        keywords: ["new", "blueprint", "template", "gallery"],
        icon: "file-plus",
        run: () => navigate(`/p/${activeProject.id}/workflows?create=gallery`),
      });
      list.push({
        id: "action:import-workflow",
        group: "Workflow Actions",
        label: "Import workflow JSON",
        description: `Upload or paste workflow JSON in ${activeProject.name}`,
        keywords: ["import", "json", "upload", "paste"],
        icon: "upload",
        run: () => navigate(`/p/${activeProject.id}/workflows?create=import`),
      });
    }

    list.push({
      id: "action:toggle-theme",
      group: "Workflow Actions",
      label: resolvedTheme === "dark" ? "Switch to Light theme" : "Switch to Dark theme",
      description: `Current mode: ${mode}`,
      keywords: ["theme", "dark", "light", "appearance", "color"],
      icon: "theme",
      run: () => setMode(resolvedTheme === "dark" ? "light" : "dark"),
    });

    // Navigation: top-level
    list.push({
      id: "nav:home",
      group: "Navigation",
      label: "Projects home",
      description: "View registered projects and approval inbox",
      keywords: ["home", "projects", "inbox"],
      icon: "folder",
      run: () => navigate("/"),
    });
    list.push({
      id: "nav:settings",
      group: "Navigation",
      label: "Global Settings",
      description: "Providers, model tiers, execution, workflow sources and usage",
      keywords: ["settings", "providers", "models", "preferences"],
      icon: "settings",
      run: () => navigate("/settings/providers"),
    });

    // Active project workflows
    for (const wf of workflowsQuery.data?.items ?? []) {
      if (activeProject === null) continue;
      const external = isExternalSource(wf);
      const sourceBindingId = external ? (wf.sourceBindingId ?? null) : null;
      const sourceLabel = external ? sourceLabelFor(wf) : "Project";
      const path =
        sourceBindingId === null
          ? `/p/${activeProject.id}/w/${wf.id}`
          : `/p/${activeProject.id}/w/${wf.id}?sourceBindingId=${encodeURIComponent(sourceBindingId)}`;
      list.push({
        id:
          sourceBindingId === null
            ? `nav:workflow:${activeProject.id}:${wf.id}`
            : `nav:workflow:${activeProject.id}:${sourceBindingId}:${wf.id}`,
        group: "Navigation",
        label: sourceBindingId === null ? wf.name : `${sourceLabel}:${wf.name}`,
        description: `Workflow · ${activeProject.name} · ${sourceLabel} · ${wf.id}`,
        keywords: ["workflow", "open", "edit", wf.id, activeProject.name, sourceLabel],
        icon: "workflow",
        run: () => navigate(path),
      });
    }

    // Registered projects: Workflows / Runs / Settings
    for (const proj of projects) {
      list.push({
        id: `nav:project:${proj.id}:workflows`,
        group: "Navigation",
        label: `${proj.name} · Workflows`,
        description: proj.path,
        keywords: ["project", "workflows", proj.name, proj.id],
        icon: "folder",
        run: () => navigate(`/p/${proj.id}/workflows`),
      });
      list.push({
        id: `nav:project:${proj.id}:runs`,
        group: "Navigation",
        label: `${proj.name} · Runs`,
        description: `Run history for ${proj.name}`,
        keywords: ["project", "runs", "history", proj.name, proj.id],
        icon: "run",
        run: () => navigate(`/p/${proj.id}/runs`),
      });
      list.push({
        id: `nav:project:${proj.id}:settings`,
        group: "Navigation",
        label: `${proj.name} · Settings`,
        description: `Project settings for ${proj.name}`,
        keywords: ["project", "settings", proj.name, proj.id],
        icon: "settings",
        run: () => navigate(`/p/${proj.id}/settings/providers`),
      });
    }

    // Recent runs
    for (const run of (runsQuery.data?.items ?? []).slice(0, 8)) {
      const title = run.workflowName ?? run.workflowId;
      list.push({
        id: `nav:run:${run.id}`,
        group: "Navigation",
        label: `Run #${run.runNumber} · ${title}`,
        description: `${run.status} · ${run.projectName} · ${run.id.slice(0, 10)}`,
        keywords: ["run", run.workflowId, title, run.projectName, run.status, run.id],
        icon: "run",
        run: () => navigate(`/p/${run.projectId}/r/${run.id}`),
      });
    }

    return list;
  }, [
    contextualActions,
    activeProject,
    resolvedTheme,
    mode,
    setMode,
    navigate,
    workflowsQuery.data,
    projects,
    runsQuery.data,
  ]);

  const filtered = useMemo<ScoredAction[]>(() => {
    const trimmed = query.trim();
    if (trimmed === "") {
      return allActions.map((action) => ({ action, score: 0, labelIndices: [] }));
    }
    const matches: ScoredAction[] = [];
    for (const action of allActions) {
      const labelMatch = fuzzyMatch(trimmed, action.label);
      if (labelMatch !== null) {
        matches.push({ action, score: labelMatch.score + 20, labelIndices: labelMatch.indices });
        continue;
      }
      const haystack = [action.description ?? "", action.group, ...(action.keywords ?? [])].join(
        " ",
      );
      const secondary = fuzzyMatch(trimmed, haystack);
      if (secondary !== null) {
        matches.push({ action, score: secondary.score, labelIndices: [] });
      }
    }
    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return GROUP_ORDER.indexOf(a.action.group) - GROUP_ORDER.indexOf(b.action.group);
    });
    return matches;
  }, [allActions, query]);

  const grouped = useMemo(() => {
    const map = new Map<CommandGroup, { item: ScoredAction; flatIndex: number }[]>();
    const isSearching = query.trim() !== "";
    if (!isSearching) {
      let flat = 0;
      for (const group of GROUP_ORDER) {
        const entries = filtered.filter((entry) => entry.action.group === group);
        if (entries.length === 0) continue;
        map.set(
          group,
          entries.map((item) => ({ item, flatIndex: flat++ })),
        );
      }
      return map;
    }
    // Preserve group headings while respecting top-scored order within each group.
    const orderedGroups: CommandGroup[] = [];
    for (const entry of filtered) {
      if (!orderedGroups.includes(entry.action.group)) orderedGroups.push(entry.action.group);
    }
    let flat = 0;
    for (const group of orderedGroups) {
      const entries = filtered.filter((entry) => entry.action.group === group);
      map.set(
        group,
        entries.map((item) => ({ item, flatIndex: flat++ })),
      );
    }
    return map;
  }, [filtered, query]);

  const flatItems = useMemo(() => {
    const items: ScoredAction[] = [];
    for (const entries of grouped.values()) {
      for (const entry of entries) items.push(entry.item);
    }
    return items;
  }, [grouped]);

  useEffect(() => {
    if (activeIndex >= flatItems.length) {
      setActiveIndex(Math.max(0, flatItems.length - 1));
    }
  }, [activeIndex, flatItems.length]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-cmd-index="${activeIndex}"]`,
    );
    if (typeof activeEl?.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open]);

  const executeItem = (item: ScoredAction | undefined): void => {
    if (item === undefined || item.action.disabled) return;
    closePalette();
    item.action.run();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
      return;
    }
    if (flatItems.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((idx) => (idx + 1) % flatItems.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((idx) => (idx - 1 + flatItems.length) % flatItems.length);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(flatItems.length - 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      executeItem(flatItems[activeIndex]);
    }
  };

  if (!open) return null;

  return (
    <div className="cmdp-backdrop">
      <button
        type="button"
        className="cmdp-backdrop-dismiss"
        aria-label="Close command palette"
        tabIndex={-1}
        data-testid="command-palette-backdrop"
        onMouseDown={closePalette}
        onClick={closePalette}
      />
      <div
        className="cmdp-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="command-palette"
        onKeyDown={handleKeyDown}
      >
        <div className="cmdp-input-row">
          <Search size={16} className="cmdp-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="cmdp-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="Type a command or search workflows, projects, runs…"
            aria-label="Search commands"
            aria-controls="cmdp-results"
            aria-activedescendant={
              flatItems[activeIndex] !== undefined
                ? `cmdp-opt-${flatItems[activeIndex].action.id}`
                : undefined
            }
            data-testid="command-palette-input"
          />
          {query !== "" ? (
            <button
              type="button"
              className="btn icon sm ghost"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
          <kbd className="cmdp-kbd">Esc</kbd>
        </div>

        <div
          ref={listRef}
          id="cmdp-results"
          className="cmdp-results"
          role="listbox"
          aria-label="Command results"
        >
          {flatItems.length === 0 ? (
            <div className="cmdp-empty" data-testid="command-palette-empty">
              No commands match “{query}”.
            </div>
          ) : (
            [...grouped.entries()].map(([group, entries]) => (
              <fieldset key={group} className="cmdp-group">
                <legend className="cmdp-group-heading">{group}</legend>
                {entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.action.id}
                      id={`cmdp-opt-${item.action.id}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      disabled={item.action.disabled}
                      data-cmd-index={flatIndex}
                      data-testid={`cmdp-item-${item.action.id}`}
                      className={`cmdp-item${isActive ? " active" : ""}`}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => executeItem(item)}
                    >
                      <span className="cmdp-item-icon">
                        <CommandIcon kind={item.action.icon} resolvedTheme={resolvedTheme} />
                      </span>
                      <span className="cmdp-item-copy">
                        <span className="cmdp-item-label">
                          <HighlightedLabel label={item.action.label} indices={item.labelIndices} />
                        </span>
                        {item.action.description !== undefined ? (
                          <span className="cmdp-item-desc">{item.action.description}</span>
                        ) : null}
                      </span>
                      {item.action.shortcut !== undefined ? (
                        <kbd className="cmdp-kbd">{item.action.shortcut}</kbd>
                      ) : null}
                    </button>
                  );
                })}
              </fieldset>
            ))
          )}
        </div>

        <div className="cmdp-foot" aria-hidden="true">
          <span>
            <kbd className="cmdp-kbd">↑↓</kbd> navigate
          </span>
          <span>
            <kbd className="cmdp-kbd">
              <CornerDownLeft size={10} />
            </kbd>{" "}
            run
          </span>
          <span>
            <kbd className="cmdp-kbd">Esc</kbd> close
          </span>
          <span className="sp" />
          <span className="faint">{flatItems.length} commands</span>
        </div>
      </div>
    </div>
  );
}
