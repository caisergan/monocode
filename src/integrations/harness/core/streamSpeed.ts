import type { ToolPreview } from "../../../features/sessions/model/session";
import type { HarnessEvent } from "./types";

/** Sliding window for live speed readings, long enough to smooth bursts. */
export const WINDOW_MS = 3000;
/** Minimum active writing window before a low-token live reading is shown. */
export const MEASURED_MS = 500;
/** Faster live-window threshold once at least `MIN_AVERAGE_TOKENS` tokens arrive. */
export const FAST_MEASURED_MS = 250;
/** Shorter multi-chunk turns still produce an average once enough tokens stream. */
export const MIN_AVERAGE_MS = 200;
/** Silence longer than this is a wait or tool call, not active writing. */
export const IDLE_MS = 1500;

const MIN_AVERAGE_TOKENS = 4;

type SpeedSample = {
  atMs: number;
  tokens: number;
};

/**
 * Estimate streamed token count across Unicode scripts without running a full
 * tokenizer on every delta. Matches `monocode_core::speed::estimate_tokens`.
 */
export function estimateStreamTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x20 ||
      (code >= 0x09 && code <= 0x0d)
    ) {
      tokens += 0.25;
    } else if (code >= 0x21 && code <= 0x7e) {
      tokens += 0.35;
    } else if (code < 0x80) {
      tokens += 0.25;
    } else if (code < 0x2e00) {
      tokens += 0.33;
    } else {
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
        }
      }
      tokens += 0.85;
    }
  }
  return tokens;
}

/** Return `rate` only when it is a finite positive number. */
export function validTokenRate(
  rate: number | null | undefined,
): number | undefined {
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0
    ? rate
    : undefined;
}

function formatCompactCount(value: number): string {
  const n = Math.max(0, Math.round(value));
  const compact = (divisor: number, suffix: string) =>
    `${(n / divisor).toFixed(1).replace(/\.0$/, "")}${suffix}`;
  if (n >= 1e9) return compact(1e9, "B");
  if (n >= 1e6) return compact(1e6, "M");
  if (n >= 1e3) return compact(1e3, "K");
  return String(n);
}

/**
 * Format a positive token rate as a numeric string:
 * - Sub-10 rates keep 1 decimal (`0.04 -> "0.1"`, `0.4 -> "0.4"`, `9.94 -> "9.9"`).
 * - Values rounding to `>= 10` switch to integer rounding (`9.96 -> "10"`), never `"10.0"`.
 * - Values rounding to `>= 10_000` use compact suffixes (`"12.3K"`).
 */
export function formatTokenRateNumber(rate: number): string | undefined {
  const valid = validTokenRate(rate);
  if (valid === undefined) return undefined;
  const tenths = Math.round(valid * 10) / 10;
  if (tenths < 10) {
    return Math.max(0.1, tenths).toFixed(1);
  }
  const rounded = Math.round(valid);
  return rounded < 10_000 ? String(rounded) : formatCompactCount(rounded);
}

/** Format a positive token rate with its `"tok/s"` unit. */
export function formatTokenRateLabel(rate: number): string | undefined {
  const formatted = formatTokenRateNumber(rate);
  return formatted ? `${formatted} tok/s` : undefined;
}

/**
 * Active-writing speed meter matching `monocode_core::speed::StreamSpeed`.
 * Measures only active model writing stretches, excluding pre-first-token
 * latency, idle pauses (`> IDLE_MS`), and explicit tool/approval/question pauses.
 */
export class StreamSpeed {
  private samples: SpeedSample[] = [];
  private shown: number | undefined = undefined;
  private written = 0;
  private writingMs = 0;
  private highWater = 0;
  private lastTokens = 0;

  /** Record cumulative generated token count at `nowMs`. */
  sample(totalTokens: number, nowMs: number): void {
    if (
      !Number.isFinite(totalTokens) ||
      totalTokens < 0 ||
      !Number.isFinite(nowMs)
    ) {
      return;
    }

    const last = this.samples[this.samples.length - 1];
    if (!last) {
      // Waiting for first tokens or paused after tool/idle: only open a new
      // burst when tokens actually advance past what was already seen.
      if (totalTokens > this.lastTokens) {
        this.samples.push({ atMs: nowMs, tokens: totalTokens });
        this.lastTokens = totalTokens;
        if (totalTokens > this.highWater) {
          this.highWater = totalTokens;
        }
      } else if (totalTokens < this.lastTokens) {
        // Rewritten shorter while paused; track the new floor without lowering
        // `highWater` or starting a burst until growth resumes.
        this.lastTokens = totalTokens;
      }
      return;
    }

    if (nowMs < last.atMs) {
      return;
    }
    const gap = nowMs - last.atMs;
    if (totalTokens === last.tokens) {
      if (gap > IDLE_MS) {
        this.pause();
      }
      return;
    }

    if (totalTokens < last.tokens) {
      // Text shrank / rewrote: open a fresh sliding window without crediting
      // time or lowering `highWater`.
      this.samples = [];
      this.shown = undefined;
      this.lastTokens = totalTokens;
      if (totalTokens > 0) {
        this.samples.push({ atMs: nowMs, tokens: totalTokens });
      }
      return;
    }

    if (gap > IDLE_MS) {
      // First tokens after an idle pause: when generation resumed is unknown,
      // so anchor a fresh burst without counting the pause gap.
      this.samples = [{ atMs: nowMs, tokens: totalTokens }];
      this.shown = undefined;
      this.lastTokens = totalTokens;
      if (totalTokens > this.highWater) {
        this.highWater = totalTokens;
      }
      return;
    }

    const delta = totalTokens - last.tokens;
    if (gap === 0) {
      if (
        this.samples.length > 1 &&
        this.writingMs > 0 &&
        totalTokens > this.highWater
      ) {
        const fresh =
          last.tokens >= this.highWater
            ? delta
            : totalTokens - this.highWater;
        this.written += fresh;
      }
      if (totalTokens > this.highWater) {
        this.highWater = totalTokens;
      }
      last.tokens = totalTokens;
    } else {
      if (totalTokens > this.highWater) {
        if (last.tokens >= this.highWater) {
          this.written += delta;
          this.writingMs += gap;
        } else {
          const fresh = totalTokens - this.highWater;
          const fraction = Math.min(1, Math.max(0, fresh / delta));
          this.written += fresh;
          this.writingMs += gap * fraction;
        }
        this.highWater = totalTokens;
      }
      this.samples.push({ atMs: nowMs, tokens: totalTokens });
    }
    this.lastTokens = totalTokens;

    // Trim the sliding window so its span never exceeds `WINDOW_MS` (no
    // `WINDOW_MS + IDLE_MS` overhang). Linearly interpolate an anchor when
    // the oldest segment straddles `nowMs - WINDOW_MS`.
    while (
      this.samples.length > 1 &&
      nowMs - this.samples[1].atMs >= WINDOW_MS
    ) {
      this.samples.shift();
    }
    if (this.samples.length > 1) {
      const span = nowMs - this.samples[0].atMs;
      if (span > WINDOW_MS) {
        const cutoff = this.samples[0].atMs + (span - WINDOW_MS);
        const s0 = this.samples[0];
        const s1 = this.samples[1];
        const seg = s1.atMs - s0.atMs;
        const anchorTokens =
          seg > 0
            ? s0.tokens +
              (s1.tokens - s0.tokens) *
                Math.min(1, Math.max(0, (cutoff - s0.atMs) / seg))
            : s1.tokens;
        this.samples[0] = { atMs: cutoff, tokens: anchorTokens };
      }
    }

    const first = this.samples[0];
    const waitedMs = nowMs - first.atMs;
    const windowTokens = totalTokens - first.tokens;
    if (
      (waitedMs >= MEASURED_MS && windowTokens > 0) ||
      (waitedMs >= FAST_MEASURED_MS && windowTokens >= MIN_AVERAGE_TOKENS)
    ) {
      this.shown = validTokenRate(windowTokens / (waitedMs / 1000));
    }
  }

  /**
   * Immediately clear the active sliding window and live reading so sub-1.5s
   * tool runs, approvals, and user questions never add wait time into `writingMs`.
   */
  pause(): void {
    this.samples = [];
    this.shown = undefined;
  }

  /** Whether the meter currently has an active live writing rate. */
  isActivelyWriting(): boolean {
    return this.shown !== undefined;
  }

  /** Turn-wide average active-writing speed, once enough active writing occurred. */
  average(): number | undefined {
    if (
      (this.writingMs >= MEASURED_MS && this.written > 0) ||
      (this.writingMs >= MIN_AVERAGE_MS && this.written >= MIN_AVERAGE_TOKENS)
    ) {
      return validTokenRate(this.written / (this.writingMs / 1000));
    }
    return undefined;
  }

  /** Live window speed while actively writing, falling back to the turn average. */
  reading(): number | undefined {
    return this.shown ?? this.average();
  }

  /**
   * Sample any final tail tokens, capture the turn average, and reset the meter.
   */
  finish(finalTokens?: number, nowMs?: number): number | undefined {
    if (finalTokens !== undefined) {
      this.sample(finalTokens, nowMs ?? Date.now());
    }
    const avg = this.average();
    this.reset();
    return avg;
  }

  /** Reset all state for the next turn. */
  reset(): void {
    this.samples = [];
    this.shown = undefined;
    this.written = 0;
    this.writingMs = 0;
    this.highWater = 0;
    this.lastTokens = 0;
  }
}

function isSettledToolStatus(status?: string): boolean {
  const key = status?.toLowerCase() ?? "";
  return (
    key === "completed" ||
    key === "success" ||
    key === "failed" ||
    key === "error" ||
    key === "cancelled" ||
    key === "canceled"
  );
}

function isCompactionTool(kind?: string, title?: string): boolean {
  return kind === "compaction" || title === "contextCompaction";
}

function estimateToolInputTokens(
  title?: string,
  preview?: ToolPreview,
): number {
  let tokens = 0;
  if (title) tokens += estimateStreamTokens(title);
  if (preview) {
    if (preview.path && (!title || !title.includes(preview.path))) {
      tokens += estimateStreamTokens(preview.path);
    }
    if (preview.query && (!title || !title.includes(preview.query))) {
      tokens += estimateStreamTokens(preview.query);
    }
    // Count only model-authored write/edit payloads; never read/search/shell output.
    if (preview.kind === "write" && preview.lines?.length) {
      for (const line of preview.lines) {
        if (line.kind === "add" || line.kind === "del") {
          tokens += estimateStreamTokens(line.text);
        }
      }
    }
  }
  return tokens;
}

/**
 * Per-turn `HarnessEvent` adapter for `StreamSpeed` shared by Host and Web/Tauri
 * runners. Counts model-generated output (assistant text, reasoning, plans, and
 * streaming tool call name/input arguments — never tool execution outputs or
 * compaction milestones) and pauses immediately on tool outputs/completion,
 * approvals, questions, interjections, and background waits.
 */
export class TurnSpeedTracker {
  private readonly speed = new StreamSpeed();
  private totalTokens = 0;
  private readonly toolTokens = new Map<string, number>();
  private readonly compactionCalls = new Set<string>();
  private readonly planTokens = new Map<string, number>();

  observe(event: HarnessEvent, nowMs = Date.now()): void {
    switch (event.type) {
      case "message.delta":
      case "reasoning.delta": {
        if (!event.text) return;
        this.totalTokens += estimateStreamTokens(event.text);
        this.speed.sample(this.totalTokens, nowMs);
        return;
      }
      case "plan": {
        if (!event.text) return;
        const key = event.key?.trim() || "__default__";
        if (event.append) {
          const added = estimateStreamTokens(event.text);
          this.planTokens.set(key, (this.planTokens.get(key) ?? 0) + added);
          this.totalTokens += added;
        } else {
          const next = estimateStreamTokens(event.text);
          const prev = this.planTokens.get(key) ?? 0;
          if (next > prev) {
            this.planTokens.set(key, next);
            this.totalTokens += next - prev;
          }
        }
        this.speed.sample(this.totalTokens, nowMs);
        return;
      }
      case "tool.started":
      case "tool.updated": {
        if (
          isCompactionTool(event.kind, event.title) ||
          this.compactionCalls.has(event.callId)
        ) {
          this.compactionCalls.add(event.callId);
          this.speed.pause();
          return;
        }
        const settled = isSettledToolStatus(event.status);
        const hasOutput = Boolean(
          (event.type === "tool.updated" && event.detail) ||
            event.preview?.output,
        );
        if (!settled) {
          const next = estimateToolInputTokens(event.title, event.preview);
          const prev = this.toolTokens.get(event.callId) ?? 0;
          if (next > prev) {
            this.toolTokens.set(event.callId, next);
            this.totalTokens += next - prev;
            this.speed.sample(this.totalTokens, nowMs);
            if (hasOutput) {
              this.speed.pause();
            }
          } else {
            this.speed.pause();
          }
        } else {
          this.speed.pause();
        }
        return;
      }
      case "approval.requested":
      case "question.asked":
      case "interjection": {
        this.speed.pause();
        return;
      }
      case "background.updated": {
        if (event.tasks.length > 0) this.speed.pause();
        return;
      }
      default:
        return;
    }
  }

  pause(): void {
    this.speed.pause();
  }

  isActivelyWriting(): boolean {
    return this.speed.isActivelyWriting();
  }

  average(): number | undefined {
    return this.speed.average();
  }

  reading(): number | undefined {
    return this.speed.reading();
  }

  finish(nowMs = Date.now()): number | undefined {
    const rate = this.speed.finish(this.totalTokens, nowMs);
    this.totalTokens = 0;
    this.toolTokens.clear();
    this.compactionCalls.clear();
    this.planTokens.clear();
    return rate;
  }

  reset(): void {
    this.speed.reset();
    this.totalTokens = 0;
    this.toolTokens.clear();
    this.compactionCalls.clear();
    this.planTokens.clear();
  }
}
