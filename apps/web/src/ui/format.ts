export function formatTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Compact high-precision duration for waterfall timelines and run deltas (e.g. "420ms", "12.4s", "1m 14s"). */
export function formatDurationCompact(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const sec = ms / 1_000;
    return sec >= 10 ? `${sec.toFixed(1)}s` : `${sec.toFixed(2).replace(/\.?0+$/u, "")}s`;
  }
  const totalSec = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSec / 60);
  if (minutes < 60) return `${minutes}m ${totalSec % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function formatSignedDuration(deltaMs: number | null | undefined): string {
  if (deltaMs === null || deltaMs === undefined || !Number.isFinite(deltaMs)) return "—";
  if (Math.abs(deltaMs) < 1) return "0ms";
  const sign = deltaMs > 0 ? "+" : "−";
  return `${sign}${formatDurationCompact(Math.abs(deltaMs))}`;
}

export function formatSignedCost(deltaUsd: number | null | undefined): string {
  if (deltaUsd === null || deltaUsd === undefined || !Number.isFinite(deltaUsd)) return "—";
  if (Math.abs(deltaUsd) < 0.00005) return "$0.00";
  const sign = deltaUsd > 0 ? "+" : "−";
  const abs = Math.abs(deltaUsd);
  return `${sign}$${abs.toFixed(abs < 0.01 ? 4 : 2)}`;
}

export function formatSignedTokens(deltaTokens: number | null | undefined): string {
  if (deltaTokens === null || deltaTokens === undefined || !Number.isFinite(deltaTokens)) {
    return "—";
  }
  if (deltaTokens === 0) return "0";
  const sign = deltaTokens > 0 ? "+" : "−";
  return `${sign}${formatTokens(Math.abs(deltaTokens))}`;
}

export function formatPctDelta(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return "";
  if (Math.abs(pct) < 0.5) return "0%";
  const sign = pct > 0 ? "+" : "−";
  return `${sign}${Math.round(Math.abs(pct))}%`;
}

export function formatCost(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `$${value.toFixed(value < 0.01 && value > 0 ? 4 : 2)}`;
}

export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function shortSha(value: string | null | undefined): string {
  if (value === null || value === undefined || value.length === 0) return "—";
  return value.slice(0, 12);
}

export function jsonText(value: unknown): string {
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
