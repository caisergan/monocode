import { describe, expect, it } from "vitest";

import {
  formatCacheTtl,
  formatLiveSpeed,
  formatTokenRateNumber,
  hasTurnMetrics,
  turnMetricsSheet,
  validTokenRate,
} from "@/features/sessions/transcriptFormat";

describe("mobile transcriptFormat token rate parity", () => {
  it("validates and formats rates identically to desktop and native", () => {
    expect(validTokenRate(0)).toBeUndefined();
    expect(validTokenRate(-3)).toBeUndefined();
    expect(validTokenRate(Number.NaN)).toBeUndefined();
    expect(validTokenRate(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(validTokenRate(0.4)).toBe(0.4);

    expect(formatTokenRateNumber(0)).toBeUndefined();
    expect(formatTokenRateNumber(-1)).toBeUndefined();
    expect(formatTokenRateNumber(Number.NaN)).toBeUndefined();
    expect(formatTokenRateNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(formatTokenRateNumber(0.04)).toBe("0.1");
    expect(formatTokenRateNumber(0.4)).toBe("0.4");
    expect(formatTokenRateNumber(9.94)).toBe("9.9");
    expect(formatTokenRateNumber(9.96)).toBe("10");
    expect(formatTokenRateNumber(10.0)).toBe("10");
    expect(formatTokenRateNumber(42.6)).toBe("43");
    expect(formatTokenRateNumber(999)).toBe("999");
    expect(formatTokenRateNumber(1250)).toBe("1250");
    expect(formatTokenRateNumber(12_345)).toBe("12.3K");
    expect(formatTokenRateNumber(12_500)).toBe("12.5K");
  });

  it("prefers measured outputRate over wall-clock rate and surfaces Reasoning tokens", () => {
    const sheet = turnMetricsSheet(
      {
        inputTokens: 1_500,
        outputTokens: 200,
        reasoningTokens: 320,
        cacheReadTokens: 900,
        cacheHitPercent: 60.4,
      },
      20_000,
      87.6,
    );

    expect(sheet.highlights).toEqual([
      { label: "Cache hit", value: "60", unit: "%" },
      { label: "Output speed", value: "88", unit: "tok/s" },
      { label: "Duration", value: "20s" },
    ]);
    expect(sheet.tokens).toEqual([
      { label: "Input", value: "1,500" },
      { label: "Output", value: "200" },
      { label: "Reasoning", value: "320" },
      { label: "Cache read", value: "900" },
    ]);
  });

  it("falls back to wall-clock with 1-decimal sub-10 formatting when outputRate is absent", () => {
    const slow = turnMetricsSheet({ outputTokens: 4 }, 10_000);
    expect(slow.highlights).toEqual([
      { label: "Output speed", value: "0.4", unit: "tok/s" },
      { label: "Duration", value: "10s" },
    ]);

    const boundary = turnMetricsSheet({ outputTokens: 996 }, 100_000);
    expect(boundary.highlights[0]).toEqual({
      label: "Output speed",
      value: "10",
      unit: "tok/s",
    });
  });

  it("supports rate-only turns without provider usage metrics", () => {
    expect(hasTurnMetrics(undefined, 0)).toBe(false);
    expect(hasTurnMetrics(undefined, 14.2)).toBe(true);
    expect(hasTurnMetrics({ reasoningTokens: 50 })).toBe(true);

    const sheet = turnMetricsSheet(undefined, 4_000, 0.4);
    expect(sheet.highlights).toEqual([
      { label: "Output speed", value: "0.4", unit: "tok/s" },
      { label: "Duration", value: "4s" },
    ]);
    expect(sheet.tokens).toEqual([]);
  });

  it("renders list cost in turnMetricsSheet including cost-only turns", () => {
    expect(hasTurnMetrics({ costUsd: 0.0047 })).toBe(true);
    expect(hasTurnMetrics({ costUsd: -1 })).toBe(false);
    expect(hasTurnMetrics({ costUsd: Number.NaN })).toBe(false);

    const costOnly = turnMetricsSheet({ costUsd: 0.0047 }, null);
    expect(costOnly.highlights).toEqual([{ label: "Cost", value: "≈ $0.0047 list" }]);
    expect(costOnly.tokens).toEqual([]);

    const freeTurn = turnMetricsSheet({ costUsd: 0 }, null);
    expect(freeTurn.highlights).toEqual([{ label: "Cost", value: "free" }]);
  });

  it("formats LiveSpeedInfo readouts for writing, paused, and finished states", () => {
    expect(formatLiveSpeed({ rate: 84.2, average: 60.5, state: "writing" })).toBe("84 tok/s");
    expect(formatLiveSpeed({ rate: 8.44, state: "writing" })).toBe("8.4 tok/s");
    expect(formatLiveSpeed({ rate: 84.2, average: 60.5, state: "paused" })).toBe("61 tok/s");
    expect(formatLiveSpeed({ rate: 84.2, average: 72.1, state: "finished" })).toBe("72 tok/s");
    expect(formatLiveSpeed({ rate: 41.2, state: "finished" })).toBe("41 tok/s");
    expect(formatLiveSpeed({ rate: 0, state: "writing" })).toBeUndefined();
    expect(formatLiveSpeed({ rate: Number.NaN, state: "paused" })).toBeUndefined();
  });

  it("surfaces cacheTtlSeconds in hasTurnMetrics and turnMetricsSheet", () => {
    expect(formatCacheTtl(0)).toBe("Expired");
    expect(formatCacheTtl(-5)).toBe("Expired");
    expect(formatCacheTtl(45)).toBe("45s");
    expect(formatCacheTtl(252)).toBe("4m 12s");
    expect(formatCacheTtl(300)).toBe("5m");

    expect(hasTurnMetrics({ cacheTtlSeconds: 252 })).toBe(true);
    const sheet = turnMetricsSheet(
      { cacheHitPercent: 94, cacheTtlSeconds: 252 },
      159_000,
      84.2,
    );
    expect(sheet.highlights).toEqual([
      { label: "Cache hit", value: "94", unit: "%" },
      { label: "Cache TTL", value: "4m 12s" },
      { label: "Output speed", value: "84", unit: "tok/s" },
      { label: "Duration", value: "2m 39s" },
    ]);
  });
});
