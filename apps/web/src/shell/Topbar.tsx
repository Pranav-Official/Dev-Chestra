import { ChevronRight, Search } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { StatusPill } from "../ui/StatusPill.js";
import { useCommandPaletteStore } from "./commandPaletteStore.js";
import { ThemeToggle } from "./ThemeToggle.js";

export interface Crumb {
  label: string;
  to?: string;
}

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
}

export function Topbar({
  crumbs,
  actions,
  status,
  readonly = false,
}: {
  crumbs: Crumb[];
  actions?: ReactNode;
  status?: { value: string; testId?: string };
  readonly?: boolean;
}) {
  const openPalette = useCommandPaletteStore((state) => state.openPalette);
  const shortcutLabel = isMacPlatform() ? "⌘K" : "Ctrl+K";

  return (
    <header className="topbar">
      <nav className="crumbs" aria-label="Breadcrumbs">
        {crumbs.map((crumb, index) => (
          <span key={`${crumb.label}:${crumb.to ?? "current"}`} className="row" style={{ gap: 6 }}>
            {index > 0 ? <ChevronRight size={12} className="faint" aria-hidden="true" /> : null}
            {crumb.to === undefined ? (
              <b aria-current="page">{crumb.label}</b>
            ) : (
              <Link to={crumb.to}>{crumb.label}</Link>
            )}
          </span>
        ))}
      </nav>
      <span className="sp" />
      {status ? (
        <StatusPill
          status={status.value}
          {...(status.testId === undefined ? {} : { testId: status.testId })}
        />
      ) : null}
      {readonly ? (
        <span
          className="readonly-chip"
          title="Snapshots are read-only; stopping a run is still available"
        >
          Read-only
        </span>
      ) : null}
      {actions}
      <button
        type="button"
        className="topbar-cmd-trigger"
        onClick={openPalette}
        aria-label={`Open command palette (${shortcutLabel})`}
        title={`Command palette (${shortcutLabel})`}
        data-testid="command-palette-trigger"
      >
        <Search size={13} aria-hidden="true" />
        <span className="topbar-cmd-label">Search…</span>
        <kbd className="topbar-cmd-kbd">{shortcutLabel}</kbd>
      </button>
      <ThemeToggle />
    </header>
  );
}
