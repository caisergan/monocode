import { describe, expect, it } from "vitest";
import {
  FAST_MEASURED_MS,
  IDLE_MS,
  MEASURED_MS,
  MIN_AVERAGE_MS,
  StreamSpeed,
  TurnSpeedTracker,
  WINDOW_MS,
  estimateStreamTokens,
  formatTokenRateLabel,
  formatTokenRateNumber,
  validTokenRate,
} from "./streamSpeed";

describe("estimateStreamTokens", () => {
  it("weights ASCII prose/whitespace, ASCII punctuation, Latin-ext/Turkish, and CJK/emoji", () => {
    // 4 ASCII alnum + 1 space = 5 * 0.25 = 1.25
    expect(estimateStreamTokens("abc1 ")).toBeCloseTo(1.25, 6);
    // ASCII punctuation: (){}; => 5 * 0.35 = 1.75
    expect(estimateStreamTokens("(){};")).toBeCloseTo(1.75, 6);
    // Turkish non-ASCII (< 0x2e00): ğüşöçıİ => 7 * 0.33 = 2.31
    expect(estimateStreamTokens("ğüşöçıİ")).toBeCloseTo(2.31, 6);
    // CJK + Emoji (>= 0x2e00): 日本語🚀 (4 Unicode code points; 🚀 is a surrogate pair in UTF-16)
    expect(estimateStreamTokens("日本語🚀")).toBeCloseTo(4 * 0.85, 6);
    // Mixed code + Turkish comment
    expect(estimateStreamTokens("x=1; // ğ")).toBeCloseTo(
      // x(0.25) =(0.35) 1(0.25) ;(0.35) ' '(0.25) /(0.35) /(0.35) ' '(0.25) ğ(0.33)
      0.25 + 0.35 + 0.25 + 0.35 + 0.25 + 0.35 + 0.35 + 0.25 + 0.33,
      6,
    );
  });

  it("handles multi-byte emoji surrogate pairs and lone surrogates accurately", () => {
    // Multi-codepoint emoji sequence: 👨‍👩‍👧‍👦 = 4 surrogate-pair emojis + 3 ZWJ (0x200d < 0x2e00)
    expect(estimateStreamTokens("👨‍👩‍👧‍👦")).toBeCloseTo(
      4 * 0.85 + 3 * 0.33,
      6,
    );
    // Two adjacent surrogate pairs: 🚀🎉 = 2 code points (4 UTF-16 code units)
    expect(estimateStreamTokens("🚀🎉")).toBeCloseTo(2 * 0.85, 6);
    // Lone high surrogate at end of string
    expect(estimateStreamTokens("\ud83d")).toBeCloseTo(0.85, 6);
    // Lone high surrogate followed by ASCII 'a' (must not skip 'a')
    expect(estimateStreamTokens("\ud83da")).toBeCloseTo(0.85 + 0.25, 6);
    // Lone low surrogate followed by valid surrogate pair
    expect(estimateStreamTokens("\ude80🚀")).toBeCloseTo(2 * 0.85, 6);
    // Control chars (< 0x20, non-whitespace) weight 0.25; tab/newline weight 0.25
    expect(estimateStreamTokens("\x00\t\n")).toBeCloseTo(3 * 0.25, 6);
  });
});

describe("rate validation and formatting", () => {
  it("validates finite positive numbers", () => {
    expect(validTokenRate(0)).toBeUndefined();
    expect(validTokenRate(-5)).toBeUndefined();
    expect(validTokenRate(Number.NaN)).toBeUndefined();
    expect(validTokenRate(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(validTokenRate(null)).toBeUndefined();
    expect(validTokenRate(undefined)).toBeUndefined();
    expect(validTokenRate(0.4)).toBe(0.4);
    expect(validTokenRate(42.5)).toBe(42.5);
  });

  it("formats sub-10 rates to 1 decimal and >= 10 as integers without 0 or 10.0", () => {
    expect(formatTokenRateNumber(0)).toBeUndefined();
    expect(formatTokenRateNumber(-1)).toBeUndefined();
    expect(formatTokenRateNumber(Number.NaN)).toBeUndefined();
    expect(formatTokenRateNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(formatTokenRateNumber(0.04)).toBe("0.1");
    expect(formatTokenRateNumber(0.4)).toBe("0.4");
    expect(formatTokenRateNumber(1)).toBe("1.0");
    expect(formatTokenRateNumber(9.94)).toBe("9.9");
    expect(formatTokenRateNumber(9.96)).toBe("10");
    expect(formatTokenRateNumber(10)).toBe("10");
    expect(formatTokenRateNumber(42.6)).toBe("43");
    expect(formatTokenRateNumber(999)).toBe("999");
    expect(formatTokenRateNumber(1250)).toBe("1250");
    expect(formatTokenRateNumber(9_999.4)).toBe("9999");
    expect(formatTokenRateNumber(9_999.6)).toBe("10K");
    expect(formatTokenRateNumber(12_250)).toBe("12.3K");
    expect(formatTokenRateNumber(12_345)).toBe("12.3K");
    expect(formatTokenRateNumber(12_500)).toBe("12.5K");
    expect(formatTokenRateNumber(1_500_000)).toBe("1.5M");

    expect(formatTokenRateLabel(0.4)).toBe("0.4 tok/s");
    expect(formatTokenRateLabel(9.96)).toBe("10 tok/s");
    expect(formatTokenRateLabel(0)).toBeUndefined();
  });
});

describe("StreamSpeed", () => {
  it("exposes exact timing constants matching monocode_core::speed", () => {
    expect(WINDOW_MS).toBe(3000);
    expect(MEASURED_MS).toBe(500);
    expect(FAST_MEASURED_MS).toBe(250);
    expect(MIN_AVERAGE_MS).toBe(200);
    expect(IDLE_MS).toBe(1500);
  });

  it("computes sliding window speed, clears on idle, and retains turn average", () => {
    const speed = new StreamSpeed();
    let t = 1000;
    // Pre-first-token wait does not count.
    speed.sample(0, t);
    t += 5000;
    speed.sample(0, t);
    expect(speed.reading()).toBeUndefined();
    expect(speed.isActivelyWriting()).toBe(false);

    // Stream 100 tok/s for 4 seconds in 250ms ticks (25 tokens/tick).
    let tokens = 0;
    for (let i = 0; i < 16; i += 1) {
      tokens += 25;
      t += 250;
      speed.sample(tokens, t);
    }
    expect(speed.isActivelyWriting()).toBe(true);
    expect(speed.reading()).toBeCloseTo(100, 1);

    // Go idle past IDLE_MS: live reading clears, reading() falls back to average().
    t += IDLE_MS + 100;
    speed.sample(tokens, t);
    expect(speed.isActivelyWriting()).toBe(false);
    expect(speed.reading()).toBeCloseTo(100, 1);

    // Second burst at 200 tok/s for 4 seconds (50 tokens per 250ms tick):
    // sliding window reflects the 200 tok/s burst while average reflects both stretches.
    for (let i = 0; i < 16; i += 1) {
      tokens += 50;
      t += 250;
      speed.sample(tokens, t);
    }
    expect(speed.isActivelyWriting()).toBe(true);
    expect(speed.reading()).toBeCloseTo(200, 1);
    expect(speed.average()).toBeCloseTo(150, 0);
  });

  it("immediately excludes sub-1.5s tool/approval pauses via pause()", () => {
    const speed = new StreamSpeed();
    // Burst 1: 100 tok/s over 600ms (10 -> 70)
    speed.sample(10, 1000);
    speed.sample(40, 1300);
    speed.sample(70, 1600);
    expect(speed.isActivelyWriting()).toBe(true);
    expect(speed.average()).toBeCloseTo(100, 1);

    // Tool call runs for 800ms (< IDLE_MS = 1500ms!)
    speed.pause();
    expect(speed.isActivelyWriting()).toBe(false);
    // Heartbeat sample during pause with no new tokens must not reopen window.
    speed.sample(70, 2000);
    expect(speed.isActivelyWriting()).toBe(false);

    // Burst 2 resumes 800ms after pause, again at 100 tok/s over 600ms (80 -> 140).
    speed.sample(80, 2400);
    speed.sample(110, 2700);
    speed.sample(140, 3000);

    // Without pause(), the 800ms tool gap would have inflated writingMs to 2000ms
    // and dragged the average down to ~65 tok/s. With pause(), it stays 100 tok/s!
    expect(speed.average()).toBeCloseTo(100, 1);
    expect(speed.finish(140, 3000)).toBeCloseTo(100, 1);
    // finish() resets state.
    expect(speed.average()).toBeUndefined();
    expect(speed.reading()).toBeUndefined();
  });

  it("guards against double-counting written when text rewrites or shrinks", () => {
    const speed = new StreamSpeed();
    // Write 10 -> 110 over 1000ms (100 tokens written at 100 tok/s).
    speed.sample(10, 0);
    speed.sample(60, 500);
    speed.sample(110, 1000);
    expect(speed.average()).toBeCloseTo(100, 1);

    // Provider rewrites/shrinks text down to 40, then re-streams back up to 160.
    speed.sample(40, 1100);
    expect(speed.isActivelyWriting()).toBe(false);
    speed.sample(75, 1450);
    speed.sample(110, 1800);
    // Re-streaming up to the old high-water mark (110) must not add to written/writingMs.
    expect(speed.average()).toBeCloseTo(100, 1);

    // New tokens beyond 110 resume counting at 100 tok/s.
    speed.sample(160, 2300);
    expect(speed.average()).toBeCloseTo(100, 1);
  });

  it("produces an average for fast multi-chunk turns >= MIN_AVERAGE_MS with >= 4 tokens", () => {
    const speed = new StreamSpeed();
    speed.sample(2, 1000);
    speed.sample(8, 1120);
    // Sample tail chunk in finish() at +240ms (< MEASURED_MS = 500ms, >= MIN_AVERAGE_MS = 200ms).
    const avg = speed.finish(14, 1240);
    // 12 tokens over 0.24s = 50 tok/s
    expect(avg).toBeCloseTo(50, 1);
  });

  it("shows live speed at FAST_MEASURED_MS (250ms) for >= 4 tokens while tiny dribbles wait for 500ms", () => {
    const fast = new StreamSpeed();
    fast.sample(10, 1000);
    fast.sample(20, 1200); // 200ms < 250ms: average exists, live shown waits for 250ms
    expect(fast.isActivelyWriting()).toBe(false);
    expect(fast.average()).toBeCloseTo(50, 1);

    fast.sample(25, 1250); // 250ms with 15 window tokens -> live reading immediately appears
    expect(fast.isActivelyWriting()).toBe(true);
    expect(fast.reading()).toBeCloseTo(60, 1);

    const dribble = new StreamSpeed();
    dribble.sample(1, 1000);
    dribble.sample(4, 1300); // 3 tokens < 4 at 300ms -> stays hidden until MEASURED_MS (500ms)
    expect(dribble.isActivelyWriting()).toBe(false);
    expect(dribble.reading()).toBeUndefined();
    dribble.sample(4.5, 1500); // 3.5 tokens over 500ms = 7 tok/s
    expect(dribble.isActivelyWriting()).toBe(true);
    expect(dribble.reading()).toBeCloseTo(7, 1);
  });

  it("returns undefined for a single burst or sub-MIN_AVERAGE_MS write", () => {
    const singleBurst = new StreamSpeed();
    singleBurst.sample(0, 0);
    singleBurst.sample(500, 5000);
    expect(singleBurst.finish(500, 5000)).toBeUndefined();

    const tooShort = new StreamSpeed();
    tooShort.sample(1, 1000);
    tooShort.sample(10, 1150); // 150ms < 200ms
    expect(tooShort.finish(10, 1150)).toBeUndefined();

    const tooFewTokens = new StreamSpeed();
    tooFewTokens.sample(1, 1000);
    tooFewTokens.sample(4, 1250); // 3 tokens < 4 and 250ms < 500ms
    expect(tooFewTokens.finish(4, 1250)).toBeUndefined();
  });

  it("interpolates sliding window boundaries without overhang and coalesces same-ms arrivals", () => {
    const speed = new StreamSpeed();
    // Stuttery 1.4s gaps (<= IDLE_MS): window interpolates cleanly to 100 tok/s.
    speed.sample(100, 0);
    speed.sample(240, 1400);
    speed.sample(380, 2800);
    speed.sample(520, 4200);
    expect(speed.isActivelyWriting()).toBe(true);
    expect(speed.reading()).toBeCloseTo(100, 1);

    // Same-ms coalesced burst adds tokens without distorting elapsed time.
    const burst = new StreamSpeed();
    burst.sample(10, 1000);
    burst.sample(60, 1500);
    burst.sample(110, 2000);
    burst.sample(130, 2000); // same-ms arrival adds 20 tokens at t=2000
    expect(burst.average()).toBeCloseTo(120, 1);
  });

  it("does not inflate written or average when Burst 2 opens with same-ms chunks after pause()", () => {
    const speed = new StreamSpeed();
    // Burst 1: 100 tok/s over 1000ms (10 -> 110).
    speed.sample(10, 1000);
    speed.sample(60, 1500);
    speed.sample(110, 2000);
    expect(speed.average()).toBeCloseTo(100, 1);

    // Pause, then open Burst 2 with two same-ms chunks at t=2600 (120 -> 220).
    // Those opening tokens have no measured duration yet and must only advance
    // the Burst 2 anchor without inflating Burst 1's written total.
    speed.pause();
    speed.sample(120, 2600);
    speed.sample(220, 2600);
    expect(speed.average()).toBeCloseTo(100, 1);
    expect(speed.isActivelyWriting()).toBe(false);

    // Subsequent timed writing in Burst 2 at 100 tok/s over 500ms (220 -> 270).
    speed.sample(270, 3100);
    expect(speed.isActivelyWriting()).toBe(true);
    expect(speed.reading()).toBeCloseTo(100, 1);
    expect(speed.average()).toBeCloseTo(100, 1);
  });
});

describe("TurnSpeedTracker", () => {
  it("counts assistant, reasoning, and tool inputs while excluding tool outputs and waits", () => {
    const tracker = new TurnSpeedTracker();
    // 400 ASCII chars = 100 tokens over 1000ms = 100 tok/s
    tracker.observe({ type: "reasoning.delta", text: "a".repeat(80) }, 1000); // 20 tokens (opens window)
    tracker.observe({ type: "message.delta", text: "b".repeat(200) }, 1500); // +50 tokens
    tracker.observe({ type: "message.delta", text: "c".repeat(200) }, 2000); // +50 tokens

    // Tool starts and executes for 900ms (< IDLE_MS) with huge output;
    // output must never count and wait must be paused out.
    tracker.observe(
      {
        type: "tool.started",
        callId: "call-1",
        title: "Read file",
        kind: "read",
        status: "in_progress",
      },
      2000,
    );
    tracker.observe(
      {
        type: "tool.updated",
        callId: "call-1",
        status: "completed",
        detail: "x".repeat(40_000),
        preview: {
          kind: "read",
          output: "y".repeat(40_000),
          lines: [{ kind: "context", text: "z".repeat(40_000) }],
        },
      },
      2900,
    );

    // Approval wait for 800ms must also pause.
    tracker.observe(
      { type: "approval.requested", requestId: 1, title: "Run tests" },
      2950,
    );
    tracker.observe(
      { type: "question.asked", requestId: 2, questions: [] },
      3100,
    );

    // Resume writing at 100 tok/s for 1000ms.
    tracker.observe({ type: "message.delta", text: "d".repeat(80) }, 3800); // opens fresh window
    tracker.observe({ type: "message.delta", text: "e".repeat(400) }, 4800); // +100 tokens over 1000ms

    // Even if finish() arrives 900ms later during teardown, no wait time is charged.
    const rate = tracker.finish(5700);
    expect(rate).toBeGreaterThan(95);
    expect(rate).toBeLessThan(110);
  });

  it("counts write-tool input diff lines but excludes read/context/detail tool outputs", () => {
    const tracker = new TurnSpeedTracker();
    // Open window at t=1000 with reasoning text (20 tokens).
    tracker.observe({ type: "reasoning.delta", text: "a".repeat(80) }, 1000);
    // Model writes an Edit tool call with 400 ASCII chars (100 tokens) in add/del lines over 1000ms.
    tracker.observe(
      {
        type: "tool.started",
        callId: "edit-1",
        title: "Edit",
        kind: "edit",
        status: "pending",
        preview: {
          kind: "write",
          path: "a.ts",
          lines: [
            { kind: "context", text: "ignored".repeat(500) },
            { kind: "del", text: "x".repeat(200) },
            { kind: "add", text: "y".repeat(200) },
          ],
          output: "ignored output".repeat(500),
        },
      },
      2000,
    );
    // Completed edit event with detail must not add tokens or time.
    tracker.observe(
      {
        type: "tool.updated",
        callId: "edit-1",
        status: "completed",
        detail: "applied successfully ".repeat(500),
      },
      2800,
    );

    const rate = tracker.finish(3000);
    // ~102 tokens (title + path + 400 chars add/del) over 1.0s => ~102 tok/s
    expect(rate).toBeGreaterThan(95);
    expect(rate).toBeLessThan(110);
  });

  it("measures streaming Write/Edit tool-call arguments across tool.updated chunks and pauses on output or completion", () => {
    const tracker = new TurnSpeedTracker();
    // Stream Write tool inputs across 3 chunks over 1000ms (~100 tok/s):
    // 200 ASCII chars per 500ms = 50 tokens per 500ms = 100 tok/s.
    const line1 = "a".repeat(80);
    const line2 = "b".repeat(200);
    const line3 = "c".repeat(200);

    tracker.observe(
      {
        type: "tool.started",
        callId: "write-1",
        title: "Write src/demo.ts",
        kind: "edit",
        status: "in_progress",
        preview: {
          kind: "write",
          path: "src/demo.ts",
          lines: [{ kind: "add", text: line1 }],
        },
      },
      1000,
    );
    tracker.observe(
      {
        type: "tool.updated",
        callId: "write-1",
        title: "Write src/demo.ts",
        kind: "edit",
        status: "in_progress",
        preview: {
          kind: "write",
          path: "src/demo.ts",
          lines: [
            { kind: "add", text: line1 },
            { kind: "add", text: line2 },
          ],
        },
      },
      1500,
    );
    expect(tracker.isActivelyWriting()).toBe(true);
    expect(tracker.reading()).toBeCloseTo(100, 1);

    tracker.observe(
      {
        type: "tool.updated",
        callId: "write-1",
        title: "Write src/demo.ts",
        kind: "edit",
        status: "in_progress",
        preview: {
          kind: "write",
          path: "src/demo.ts",
          lines: [
            { kind: "add", text: line1 },
            { kind: "add", text: line2 },
            { kind: "add", text: line3 },
          ],
        },
      },
      2000,
    );
    expect(tracker.isActivelyWriting()).toBe(true);
    expect(tracker.average()).toBeCloseTo(100, 1);

    // Tool starts emitting execution output while still in_progress -> pauses immediately.
    tracker.observe(
      {
        type: "tool.updated",
        callId: "write-1",
        title: "Write src/demo.ts",
        kind: "edit",
        status: "in_progress",
        detail: "Writing file...",
        preview: {
          kind: "write",
          path: "src/demo.ts",
          lines: [
            { kind: "add", text: line1 },
            { kind: "add", text: line2 },
            { kind: "add", text: line3 },
          ],
          output: "ok",
        },
      },
      2400,
    );
    expect(tracker.isActivelyWriting()).toBe(false);

    // Settled completion 500ms later must not add wait time or output tokens.
    tracker.observe(
      {
        type: "tool.updated",
        callId: "write-1",
        status: "completed",
        detail: "Wrote 480 bytes ".repeat(200),
      },
      2900,
    );
    expect(tracker.isActivelyWriting()).toBe(false);

    const rate = tracker.finish(3200);
    expect(rate).toBeCloseTo(100, 1);
  });

  it("pauses on interjection and excludes compaction milestones without counting tokens", () => {
    const tracker = new TurnSpeedTracker();
    // Burst 1: 100 tok/s over 1000ms (20 -> 120).
    tracker.observe({ type: "message.delta", text: "a".repeat(80) }, 1000);
    tracker.observe({ type: "message.delta", text: "b".repeat(200) }, 1500);
    tracker.observe({ type: "message.delta", text: "c".repeat(200) }, 2000);
    expect(tracker.isActivelyWriting()).toBe(true);
    expect(tracker.average()).toBeCloseTo(100, 1);

    // Interjection pauses immediately so the 900ms gap (< IDLE_MS) is excluded.
    tracker.observe(
      {
        type: "interjection",
        text: "Advisor check failed",
        customType: "advisor",
        severity: "concern",
      },
      2000,
    );
    expect(tracker.isActivelyWriting()).toBe(false);

    // Burst 2 resumes 900ms later at 100 tok/s over 1000ms.
    tracker.observe({ type: "message.delta", text: "d".repeat(80) }, 2900);
    tracker.observe({ type: "message.delta", text: "e".repeat(400) }, 3900);
    expect(tracker.average()).toBeCloseTo(100, 1);

    // Synthetic compaction tools (by kind or title) pause and add 0 tokens.
    tracker.observe(
      {
        type: "tool.started",
        callId: "compact-1",
        title: "Compacting conversation context",
        kind: "compaction",
        status: "in_progress",
      },
      3950,
    );
    expect(tracker.isActivelyWriting()).toBe(false);
    tracker.observe(
      {
        type: "tool.started",
        callId: "compact-2",
        title: "contextCompaction",
        status: "in_progress",
      },
      4400,
    );
    expect(tracker.isActivelyWriting()).toBe(false);

    // Burst 3 resumes 800ms after compaction at 100 tok/s over 1000ms.
    tracker.observe({ type: "message.delta", text: "f".repeat(80) }, 5200);
    tracker.observe({ type: "message.delta", text: "g".repeat(400) }, 6200);

    const rate = tracker.finish(6500);
    expect(rate).toBeCloseTo(100, 1);
  });
});
