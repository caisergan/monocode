import type { LiveSpeedInfo } from "@/features/workspace/types";

// Labels as AgentTranscript writes them, so a turn reads the same on both.

/** "Claude Opus worked for 2m 4s", or "Working…" while the clock starts. */
export function formatWorkingDuration(
  elapsedMs: number | null,
  modelName?: string,
  done = false,
): string {
  const who = modelName?.trim();
  const elapsed = formatElapsed(elapsedMs);
  const verb = done ? (who ? "worked" : "Worked") : who ? "working" : "Working";
  if (elapsed == null) {
    if (done) return who ? `${who} ${verb}` : verb;
    return who ? `${who} ${verb}…` : `${verb}…`;
  }
  return who ? `${who} ${verb} for ${elapsed}` : `${verb} for ${elapsed}`;
}

export function formatElapsed(elapsedMs: number | null): string | null {
  if (elapsedMs == null) return null;
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** Wall-clock stamp for a message or a finished turn. */
export function formatClockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** A day separator's two halves: "Today" and "3:42 PM". */
export function dayStamp(at: number, now = Date.now()): [string, string] {
  const date = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  const day =
    date.toDateString() === today.toDateString()
      ? "Today"
      : date.toDateString() === yesterday.toDateString()
        ? "Yesterday"
        : new Intl.DateTimeFormat(undefined, {
            weekday: "short",
            month: "short",
            day: "numeric",
            ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
          }).format(at);
  return [day, formatClockTime(at)];
}

type Metrics = {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitPercent?: number;
  cacheTtlSeconds?: number;
  costUsd?: number;
};

/** Return `rate` only when it is a finite positive number. */
export function validTokenRate(rate: number | null | undefined): number | undefined {
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

/**
 * Format a positive token rate as a numeric string matching desktop & native:
 * `< 10` keeps 1 decimal (`0.04 -> "0.1"`, `0.4 -> "0.4"`, `9.94 -> "9.9"`),
 * values rounding to `>= 10` switch to integer rounding (`9.96 -> "10"`), and
 * `>= 10_000` uses compact suffixes (`"12.3K"`).
 */
export function formatTokenRateNumber(rate: number): string | undefined {
  const valid = validTokenRate(rate);
  if (valid === undefined) return undefined;
  const tenths = Math.round(valid * 10) / 10;
  if (tenths < 10) return Math.max(0.1, tenths).toFixed(1);
  const rounded = Math.round(valid);
  return rounded < 10_000 ? String(rounded) : formatMetricCount(rounded);
}

/**
 * Formats a `LiveSpeedInfo` telemetry sample into a compact `tok/s` readout.
 * Uses the active streaming `rate` while `"writing"` and the settled `average`
 * (falling back to `rate`) while `"paused"` or `"finished"`.
 */
export function formatLiveSpeed(info: LiveSpeedInfo): string | undefined {
  const chosen =
    info.state === "writing"
      ? validTokenRate(info.rate) ?? validTokenRate(info.average)
      : validTokenRate(info.average) ?? validTokenRate(info.rate);
  if (chosen === undefined) return undefined;
  const formatted = formatTokenRateNumber(chosen);
  return formatted != null ? `${formatted} tok/s` : undefined;
}

/** Formats prompt cache TTL seconds for TurnMetricsSheet ("5m", "4m 12s", "Expired"). */
export function formatCacheTtl(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "Expired";
  return formatElapsed(seconds * 1000) ?? "Expired";
}

/** As the desktop's TurnMetricsBadge: whether there is anything to show. */
export function hasTurnMetrics(metrics: Metrics | undefined, outputRate?: number): boolean {
  if (validTokenRate(outputRate) != null) return true;
  return (
    !!metrics &&
    ((metrics.cacheHitPercent != null && Number.isFinite(metrics.cacheHitPercent)) ||
      (metrics.cacheTtlSeconds != null &&
        Number.isFinite(metrics.cacheTtlSeconds) &&
        metrics.cacheTtlSeconds >= 0) ||
      (metrics.inputTokens ?? 0) > 0 ||
      (metrics.outputTokens ?? 0) > 0 ||
      (metrics.reasoningTokens ?? 0) > 0 ||
      (metrics.cacheReadTokens ?? 0) > 0 ||
      (metrics.cacheWriteTokens ?? 0) > 0 ||
      (metrics.costUsd != null && Number.isFinite(metrics.costUsd) && metrics.costUsd >= 0))
  );
}

/** Matching desktop & GPUI list-price cost formatting (`"≈ $0.0047 list"` / `"free"`). */
export function formatTurnCost(dollars: number): string {
  if (dollars >= 0.995) return `≈ $${dollars.toFixed(2)} list`;
  if (dollars >= 0.01) return `≈ $${dollars.toFixed(3)} list`;
  if (dollars > 0) return `≈ $${dollars.toFixed(4)} list`;
  return "free";
}

export type MetricStat = { label: string; value: string; unit?: string };

/**
 * The metrics sheet: the turn's rates up top (cache hit, cache TTL, output
 * speed, how long it took, list cost), then each token count in full.
 */
export function turnMetricsSheet(
  metrics: Metrics | undefined,
  elapsedMs: number | null,
  outputRate?: number,
): { highlights: MetricStat[]; tokens: MetricStat[] } {
  const resolvedOutputRate =
    validTokenRate(outputRate) ??
    (metrics?.outputTokens != null && elapsedMs != null && elapsedMs > 0
      ? validTokenRate(metrics.outputTokens / (elapsedMs / 1000))
      : undefined);
  const formattedRate =
    resolvedOutputRate != null ? formatTokenRateNumber(resolvedOutputRate) : undefined;
  const elapsed = formatElapsed(elapsedMs);
  const highlights: MetricStat[] = [];
  if (metrics?.cacheHitPercent != null && Number.isFinite(metrics.cacheHitPercent)) {
    highlights.push({
      label: "Cache hit",
      value: String(Math.round(metrics.cacheHitPercent)),
      unit: "%",
    });
  }
  if (
    metrics?.cacheTtlSeconds != null &&
    Number.isFinite(metrics.cacheTtlSeconds) &&
    metrics.cacheTtlSeconds >= 0
  ) {
    highlights.push({
      label: "Cache TTL",
      value: formatCacheTtl(metrics.cacheTtlSeconds),
    });
  }
  if (formattedRate != null) {
    highlights.push({ label: "Output speed", value: formattedRate, unit: "tok/s" });
  }
  if (elapsed != null) highlights.push({ label: "Duration", value: elapsed });
  if (metrics?.costUsd != null && Number.isFinite(metrics.costUsd) && metrics.costUsd >= 0) {
    highlights.push({ label: "Cost", value: formatTurnCost(metrics.costUsd) });
  }

  const tokens: MetricStat[] = [];
  const count = (label: string, value: number | undefined) => {
    if (value != null) tokens.push({ label, value: groupDigits(value) });
  };
  count("Input", metrics?.inputTokens);
  count("Output", metrics?.outputTokens);
  if ((metrics?.reasoningTokens ?? 0) > 0) count("Reasoning", metrics?.reasoningTokens);
  count("Cache read", metrics?.cacheReadTokens);
  count("Cache write", metrics?.cacheWriteTokens);
  return { highlights, tokens };
}

/** "1,234,567", without Intl, which Hermes may lack. */
export function groupDigits(value: number): string {
  return String(Math.max(0, Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "950", "12.3K", "1.2M", as Intl's compact notation, which Hermes may lack. */
export function formatMetricCount(value: number): string {
  const n = Math.max(0, Math.round(value));
  const compact = (divisor: number, suffix: string) =>
    `${(n / divisor).toFixed(1).replace(/\.0$/, "")}${suffix}`;
  if (n >= 1e9) return compact(1e9, "B");
  if (n >= 1e6) return compact(1e6, "M");
  if (n >= 1e3) return compact(1e3, "K");
  return String(n);
}
