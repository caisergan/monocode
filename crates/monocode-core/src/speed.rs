//! UI-independent, deterministic streaming token-rate engine and formatters.
//!
//! `StreamSpeed` measures how fast a model writes tokens while actively
//! streaming, excluding time-to-first-token (TTFT), idle stalls, tool
//! executions, and approval/question pauses.
use std::{
    borrow::Cow,
    collections::VecDeque,
    time::{Duration, Instant},
};

/// Sliding window for the live reading: long enough to smooth bursty arrivals,
/// short enough that rate changes show promptly.
pub const WINDOW: Duration = Duration::from_millis(3000);
/// Minimum active writing span before the live sliding-window reading appears
/// for low-token streams.
pub const MEASURED: Duration = Duration::from_millis(500);
/// Shorter live sliding-window threshold once at least `MIN_AVERAGE_TOKENS`
/// tokens have arrived, so fast 250–490ms thought/tool bursts show live speed.
pub const FAST_MEASURED: Duration = Duration::from_millis(250);
/// Minimum active writing span for a completed turn average when at least
/// `MIN_AVERAGE_TOKENS` tokens were measured across multiple samples.
pub const MIN_AVERAGE: Duration = Duration::from_millis(200);
/// Quiet gap beyond which the stream is treated as paused (tool call or wait).
pub const IDLE: Duration = Duration::from_millis(1500);

const MIN_AVERAGE_TOKENS: f64 = 4.0;

/// Unicode- and code-aware token estimator counted per Unicode scalar value.
///
/// Avoids the UTF-8 byte-length distortion that inflates multi-byte scripts
/// (e.g. Turkish, Cyrillic, Arabic, CJK, emoji) when dividing bytes by 4.
pub fn estimate_tokens(text: &str) -> f64 {
    let mut tokens = 0.0;
    for ch in text.chars() {
        tokens += if ch.is_ascii() {
            if ch.is_ascii_punctuation() {
                0.35
            } else {
                0.25
            }
        } else if ch < '\u{2E00}' {
            0.33
        } else {
            0.85
        };
    }
    tokens
}

/// Lightweight summary of a serialized `tool` transcript row needed for token
/// speed accounting and live pause detection.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ToolSpeedInfo {
    pub tokens: f64,
    pub running: bool,
    pub is_compaction: bool,
    pub has_output: bool,
}

/// Extract `ToolSpeedInfo` directly from a materialized `ToolCall`.
pub fn tool_speed_info(tool: &crate::tool::ToolCall) -> ToolSpeedInfo {
    let is_compaction = tool.is_compaction();
    ToolSpeedInfo {
        tokens: if is_compaction {
            0.0
        } else {
            estimate_tokens(&tool.name) + estimate_tokens(&tool.input)
        },
        running: tool.state == crate::tool::ToolState::Running,
        is_compaction,
        has_output: !tool.output.is_empty(),
    }
}

fn deserialize_non_empty_str<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct NonEmptyStrVisitor;

    impl<'de> serde::de::Visitor<'de> for NonEmptyStrVisitor {
        type Value = bool;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a string or null")
        }

        fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(!v.is_empty())
        }

        fn visit_borrowed_str<E>(self, v: &'de str) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(!v.is_empty())
        }

        fn visit_none<E>(self) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(false)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(false)
        }

        fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            deserializer.deserialize_str(self)
        }
    }

    deserializer.deserialize_option(NonEmptyStrVisitor)
}

#[derive(serde::Deserialize)]
struct ToolSpeedRow<'a> {
    #[serde(borrow, default)]
    name: Cow<'a, str>,
    #[serde(borrow, default)]
    input: Cow<'a, str>,
    state: crate::tool::ToolState,
    #[serde(
        default,
        rename = "output",
        deserialize_with = "deserialize_non_empty_str"
    )]
    has_output: bool,
}

/// Extract `ToolSpeedInfo` from a serialized `ToolCall` JSON row without
/// allocating `output`, `id`, `panel`, or `display`.
pub fn parse_tool_speed_info(json: &str) -> Option<ToolSpeedInfo> {
    let row: ToolSpeedRow<'_> = serde_json::from_str(json).ok()?;
    let is_compaction = row.name == "contextCompaction";
    let tokens = if is_compaction {
        0.0
    } else {
        estimate_tokens(&row.name) + estimate_tokens(&row.input)
    };
    Some(ToolSpeedInfo {
        tokens,
        running: row.state == crate::tool::ToolState::Running,
        is_compaction,
        has_output: row.has_output,
    })
}

/// Estimated tokens the model wrote to invoke `tool`: its name and input
/// arguments only. Never counts tool output, panels, or display metadata, and
/// returns `0.0` for synthetic compaction milestones.
pub fn tool_input_tokens(tool: &crate::tool::ToolCall) -> f64 {
    tool_speed_info(tool).tokens
}

/// Estimated model output tokens represented by a single transcript row.
pub fn row_output_tokens(row: &crate::transcript::Row) -> f64 {
    match row.role.as_str() {
        "assistant" | "reasoning" => estimate_tokens(&row.text),
        "tool" => parse_tool_speed_info(&row.text)
            .map(|info| info.tokens)
            .unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Estimated model output tokens across a slice of transcript rows.
pub fn rows_output_tokens(rows: &[crate::transcript::Row]) -> f64 {
    rows.iter().map(row_output_tokens).sum()
}

/// Validates a token-rate reading: finite and strictly positive.
pub fn valid_rate(rate: f64) -> Option<f64> {
    (rate.is_finite() && rate > 0.0).then_some(rate)
}

fn format_compact_rate(rounded: f64) -> String {
    let compact = |divisor: f64, suffix: &str| {
        // Round half away from zero to 1 decimal place to match JS `toFixed(1)`
        // (Rust's `format!("{:.1}")` uses ties-to-even).
        let scaled = (rounded / divisor * 10.0).round() / 10.0;
        let formatted = format!("{scaled:.1}");
        let trimmed = formatted.strip_suffix(".0").unwrap_or(&formatted);
        format!("{trimmed}{suffix}")
    };
    if rounded >= 1e9 {
        compact(1e9, "B")
    } else if rounded >= 1e6 {
        compact(1e6, "M")
    } else if rounded >= 1e3 {
        compact(1e3, "K")
    } else {
        format!("{rounded:.0}")
    }
}

/// Formats a token rate as a compact number string without unit suffix.
///
/// Rates that round to `< 10.0` at one decimal place format with one decimal
/// (`"0.1"`..`"9.9"`, clamped up from tiny positive values like `0.04` to
/// `"0.1"`). Rates that round to `10..10_000` (including `9.96`) format as
/// whole integers (`"10"`, `"42"`, `"1250"`), never `"10.0"`. Rates rounding
/// to `>= 10_000` use compact suffixes (`"12.5K"`, `"1.5M"`), matching Web &
/// Mobile `formatTokenRateNumber`.
pub fn format_rate_number(rate: f64) -> Option<String> {
    let rate = valid_rate(rate)?;
    let tenths = (rate * 10.0).round() / 10.0;
    if tenths < 10.0 {
        Some(format!("{:.1}", tenths.max(0.1)))
    } else {
        let rounded = rate.round();
        if rounded < 10_000.0 {
            Some(format!("{rounded:.0}"))
        } else {
            Some(format_compact_rate(rounded))
        }
    }
}

/// Formats a token rate as `"{n} tok/s"`.
pub fn format_tok_per_sec(rate: f64) -> Option<String> {
    format_rate_number(rate).map(|n| format!("{n} tok/s"))
}

/// Formats a token rate as `"Output {n} tok/s"`.
pub fn format_output_tok_per_sec(rate: f64) -> Option<String> {
    format_rate_number(rate).map(|n| format!("Output {n} tok/s"))
}

/// Deterministic streaming token-rate tracker for a single turn.
#[derive(Clone, Debug, Default)]
pub struct StreamSpeed {
    /// `(timestamp, cumulative_tokens)` inside the active writing burst,
    /// oldest first with strictly increasing timestamps and span `<= WINDOW`.
    samples: VecDeque<(Instant, f64)>,
    /// Live sliding-window rate while actively writing, or `None` while idle /
    /// paused / warming up.
    shown: Option<f64>,
    /// Cumulative tokens written across active writing intervals in this turn.
    written: f64,
    /// Cumulative active writing duration in this turn (excludes TTFT & pauses).
    writing: Duration,
    /// Highest cumulative token count observed in this turn so rewrites that
    /// shrink and re-grow never double-count into `written`.
    high_water: f64,
    /// Most recently observed token count, preserved across `pause()` so
    /// unchanged ticks during a tool/approval wait do not reopen a burst.
    last_tokens: f64,
}

impl StreamSpeed {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record the turn's cumulative output tokens at `now`.
    pub fn sample(&mut self, total_tokens: f64, now: Instant) {
        if !total_tokens.is_finite() || total_tokens < 0.0 {
            return;
        }
        let Some(&(at, seen)) = self.samples.back() else {
            // Waiting for first tokens or paused after tool/idle: only open a
            // new burst when tokens actually advance past what was already seen.
            if total_tokens > self.last_tokens {
                self.samples.push_back((now, total_tokens));
                self.last_tokens = total_tokens;
                if total_tokens > self.high_water {
                    self.high_water = total_tokens;
                }
            } else if total_tokens < self.last_tokens {
                // Rewritten shorter while paused; track the new floor without
                // lowering `high_water` or starting a burst until growth resumes.
                self.last_tokens = total_tokens;
            }
            return;
        };
        if now < at {
            return;
        }
        let gap = now.duration_since(at);
        if total_tokens == seen {
            if gap > IDLE {
                self.pause();
            }
            return;
        }
        if total_tokens < seen {
            // Text shrank / rewrote: open a fresh sliding window without
            // crediting time or lowering `high_water`.
            self.samples.clear();
            self.shown = None;
            self.last_tokens = total_tokens;
            if total_tokens > 0.0 {
                self.samples.push_back((now, total_tokens));
            }
            return;
        }
        if gap > IDLE {
            // First tokens after an idle pause: when generation resumed is
            // unknown, so anchor a fresh burst without counting the pause gap.
            self.samples.clear();
            self.shown = None;
            self.samples.push_back((now, total_tokens));
            self.last_tokens = total_tokens;
            if total_tokens > self.high_water {
                self.high_water = total_tokens;
            }
            return;
        }

        let delta = total_tokens - seen;
        if gap.is_zero() {
            if self.samples.len() > 1
                && self.writing > Duration::ZERO
                && total_tokens > self.high_water
            {
                let fresh = if seen >= self.high_water {
                    delta
                } else {
                    total_tokens - self.high_water
                };
                self.written += fresh;
            }
            if total_tokens > self.high_water {
                self.high_water = total_tokens;
            }
            if let Some(back) = self.samples.back_mut() {
                back.1 = total_tokens;
            }
        } else {
            if total_tokens > self.high_water {
                if seen >= self.high_water {
                    self.written += delta;
                    self.writing += gap;
                } else {
                    let fresh = total_tokens - self.high_water;
                    let fraction = (fresh / delta).clamp(0.0, 1.0);
                    self.written += fresh;
                    self.writing += gap.mul_f64(fraction);
                }
                self.high_water = total_tokens;
            }
            self.samples.push_back((now, total_tokens));
        }
        self.last_tokens = total_tokens;

        // Trim the sliding window so its span never exceeds `WINDOW` (no
        // `WINDOW + IDLE` overhang). When the oldest segment straddles the
        // `now - WINDOW` boundary, linearly interpolate the anchor at the exact
        // boundary to avoid both overhang and sudden window shrinkage.
        while self.samples.len() > 1 && now.duration_since(self.samples[1].0) >= WINDOW {
            self.samples.pop_front();
        }
        if self.samples.len() > 1 {
            let span = now.duration_since(self.samples[0].0);
            if span > WINDOW {
                let cutoff = self.samples[0].0 + (span - WINDOW);
                let (t0, v0) = self.samples[0];
                let (t1, v1) = self.samples[1];
                let seg = t1.duration_since(t0).as_secs_f64();
                let anchor_tokens = if seg > 0.0 {
                    let frac = (cutoff.duration_since(t0).as_secs_f64() / seg).clamp(0.0, 1.0);
                    v0 + (v1 - v0) * frac
                } else {
                    v1
                };
                self.samples[0] = (cutoff, anchor_tokens);
            }
        }

        let (first, start) = self.samples[0];
        let waited = now.duration_since(first);
        let window_tokens = total_tokens - start;
        if (waited >= MEASURED && window_tokens > 0.0)
            || (waited >= FAST_MEASURED && window_tokens >= MIN_AVERAGE_TOKENS)
        {
            self.shown = valid_rate(window_tokens / waited.as_secs_f64());
        }
    }

    /// Mark the stream paused immediately (e.g. tool execution, approval, or
    /// question wait) so sub-`IDLE` waits never enter `writing`.
    pub fn pause(&mut self) {
        self.samples.clear();
        self.shown = None;
    }

    /// True while an active burst window is open (at least one sample recorded
    /// since the turn started or the last `pause()`).
    pub fn has_active_burst(&self) -> bool {
        !self.samples.is_empty()
    }

    /// True while a live sliding-window speed is active (`"Writing X tok/s"`),
    /// false while warming up or paused (`"Average X tok/s"`).
    pub fn is_actively_writing(&self) -> bool {
        self.shown.is_some()
    }

    /// Turn average over active writing time only.
    pub fn average(&self) -> Option<f64> {
        let measured = (self.writing >= MEASURED && self.written > 0.0)
            || (self.writing >= MIN_AVERAGE && self.written >= MIN_AVERAGE_TOKENS);
        if !measured {
            return None;
        }
        valid_rate(self.written / self.writing.as_secs_f64())
    }

    /// Current live rate while actively writing, or the turn's running average
    /// while paused.
    pub fn reading(&self) -> Option<f64> {
        self.shown.or_else(|| self.average())
    }

    /// Finalize the turn: optionally fold in `final_tokens` at `now` so the
    /// last sub-tick tail is not lost, compute the average, and reset state.
    pub fn finish(&mut self, final_tokens: Option<f64>, now: Instant) -> Option<f64> {
        if let Some(tokens) = final_tokens {
            self.sample(tokens, now);
        }
        let average = self.average();
        self.clear();
        average
    }

    /// Reset all state for the next turn.
    pub fn clear(&mut self) {
        self.samples.clear();
        self.shown = None;
        self.written = 0.0;
        self.writing = Duration::ZERO;
        self.high_water = 0.0;
        self.last_tokens = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        tool::{ToolCall, ToolState},
        transcript::Row,
    };

    const TICK: Duration = Duration::from_millis(250);

    fn stream(speed: &mut StreamSpeed, from: f64, to: f64, at: &mut Instant, step: f64) {
        let mut tokens = from;
        while tokens < to {
            tokens = (tokens + step).min(to);
            *at += TICK;
            speed.sample(tokens, *at);
        }
    }

    #[test]
    fn estimate_tokens_distinguishes_ascii_punctuation_latin_ext_and_cjk_emoji() {
        assert_eq!(estimate_tokens(""), 0.0);
        // 4 ASCII alnum/space chars -> 1.0 token.
        assert!((estimate_tokens("abcd") - 1.0).abs() < 1e-9);
        assert!((estimate_tokens("a b\n") - 1.0).abs() < 1e-9);
        // ASCII punctuation -> 0.35 each.
        assert!((estimate_tokens("{};=") - 1.4).abs() < 1e-9);
        // Turkish letters (< U+2E00) -> 0.33 each (not UTF-8 byte / 4 = 0.5).
        assert!((estimate_tokens("şğüöçıİ") - 7.0 * 0.33).abs() < 1e-9);
        // Cyrillic & Arabic (< U+2E00) -> 0.33 each.
        assert!((estimate_tokens("Привет") - 6.0 * 0.33).abs() < 1e-9);
        assert!((estimate_tokens("مرحبا") - 5.0 * 0.33).abs() < 1e-9);
        // CJK, Kana, Hangul, Emoji (>= U+2E00) -> 0.85 each.
        assert!((estimate_tokens("漢字かな한글🙂") - 7.0 * 0.85).abs() < 1e-9);
    }

    #[test]
    fn tool_and_row_estimators_count_only_model_output_and_skip_compaction() {
        let mut call = ToolCall::new("c1", "Edit");
        call.input = r#"{"file_path":"src/lib.rs","old_string":"a","new_string":"b"}"#.into();
        call.output = "x".repeat(50_000);
        call.display = Some(serde_json::json!({"huge": "y".repeat(50_000)}));
        call.state = ToolState::Completed;

        let expected = estimate_tokens(&call.name) + estimate_tokens(&call.input);
        assert!((tool_input_tokens(&call) - expected).abs() < 1e-9);
        assert!(expected < 100.0, "must never count tool output or display");

        let compaction = ToolCall::new("c2", "contextCompaction");
        assert_eq!(tool_input_tokens(&compaction), 0.0);

        let assistant = Row {
            role: "assistant".into(),
            text: "Hello world!".into(),
            first: true,
            sent_at: None,
        };
        let reasoning = Row {
            role: "reasoning".into(),
            text: "Thinking...".into(),
            first: true,
            sent_at: None,
        };
        let user = Row {
            role: "user".into(),
            text: "Ignore this prompt".into(),
            first: true,
            sent_at: None,
        };
        let tool_row = Row {
            role: "tool".into(),
            text: serde_json::to_string(&call).unwrap(),
            first: true,
            sent_at: None,
        };
        let bad_tool_row = Row {
            role: "tool".into(),
            text: "not json".into(),
            first: true,
            sent_at: None,
        };
        assert!((row_output_tokens(&assistant) - estimate_tokens(&assistant.text)).abs() < 1e-9);
        assert!((row_output_tokens(&reasoning) - estimate_tokens(&reasoning.text)).abs() < 1e-9);
        assert_eq!(row_output_tokens(&user), 0.0);
        assert!((row_output_tokens(&tool_row) - expected).abs() < 1e-9);
        assert_eq!(row_output_tokens(&bad_tool_row), 0.0);
        assert!(
            (rows_output_tokens(&[user, assistant.clone(), reasoning.clone(), tool_row])
                - (estimate_tokens(&assistant.text)
                    + estimate_tokens(&reasoning.text)
                    + expected))
                .abs()
                < 1e-9
        );
    }

    #[test]
    fn rate_formatting_handles_boundaries_and_invalid_values() {
        assert_eq!(valid_rate(f64::NAN), None);
        assert_eq!(valid_rate(f64::INFINITY), None);
        assert_eq!(valid_rate(f64::NEG_INFINITY), None);
        assert_eq!(valid_rate(0.0), None);
        assert_eq!(valid_rate(-3.5), None);
        assert_eq!(valid_rate(0.01), Some(0.01));

        assert_eq!(format_rate_number(f64::NAN), None);
        assert_eq!(format_rate_number(f64::INFINITY), None);
        assert_eq!(format_rate_number(0.0), None);
        assert_eq!(format_rate_number(-1.0), None);
        assert_eq!(format_rate_number(0.04).as_deref(), Some("0.1"));
        assert_eq!(format_rate_number(0.4).as_deref(), Some("0.4"));
        assert_eq!(format_rate_number(9.94).as_deref(), Some("9.9"));
        assert_eq!(format_rate_number(9.96).as_deref(), Some("10"));
        assert_eq!(format_rate_number(10.0).as_deref(), Some("10"));
        assert_eq!(format_rate_number(42.4).as_deref(), Some("42"));
        assert_eq!(format_rate_number(42.5).as_deref(), Some("43"));
        assert_eq!(format_rate_number(999.0).as_deref(), Some("999"));
        assert_eq!(format_rate_number(1250.0).as_deref(), Some("1250"));
        assert_eq!(format_rate_number(9_999.4).as_deref(), Some("9999"));
        assert_eq!(format_rate_number(9_999.6).as_deref(), Some("10K"));
        assert_eq!(format_rate_number(12_250.0).as_deref(), Some("12.3K"));
        assert_eq!(format_rate_number(12_345.0).as_deref(), Some("12.3K"));
        assert_eq!(format_rate_number(12_500.0).as_deref(), Some("12.5K"));
        assert_eq!(format_rate_number(1_500_000.0).as_deref(), Some("1.5M"));

        assert_eq!(format_tok_per_sec(9.96).as_deref(), Some("10 tok/s"));
        assert_eq!(format_tok_per_sec(12_500.0).as_deref(), Some("12.5K tok/s"));
        assert_eq!(
            format_output_tok_per_sec(4.24).as_deref(),
            Some("Output 4.2 tok/s")
        );
        assert_eq!(format_tok_per_sec(0.0), None);
    }

    #[test]
    fn sub_idle_pause_excludes_tool_execution_time_from_average() {
        let mut speed = StreamSpeed::new();
        let mut at = Instant::now();
        // 100 tok/s for 1 second (4 ticks of 25 tokens -> 75 measured over 750ms).
        stream(&mut speed, 0.0, 100.0, &mut at, 25.0);
        assert!(speed.is_actively_writing());
        let before = speed.average().unwrap();
        assert!((before - 100.0).abs() < 1e-6, "got {before}");

        // Tool runs for 800ms (< IDLE 1500ms); pause() prevents the wait from
        // entering `writing` even while 250ms ticks keep sampling unchanged tokens.
        speed.pause();
        assert!(!speed.is_actively_writing());
        assert_eq!(speed.reading(), speed.average());
        for _ in 0..3 {
            at += TICK;
            speed.sample(100.0, at);
            assert!(!speed.is_actively_writing());
        }
        // Resume writing at 100 tok/s after 800ms total wait.
        at += Duration::from_millis(50);
        speed.sample(125.0, at);
        stream(&mut speed, 125.0, 225.0, &mut at, 25.0);
        assert!(speed.is_actively_writing());

        let avg = speed.average().unwrap();
        assert!(
            (avg - 100.0).abs() < 1e-6,
            "sub-1.5s tool pause leaked into average: got {avg}"
        );
    }

    #[test]
    fn fast_multi_chunk_reply_in_200_to_499ms_produces_average() {
        let mut speed = StreamSpeed::new();
        let t0 = Instant::now();
        // 5s TTFT waiting at 0 tokens.
        speed.sample(0.0, t0);
        let t1 = t0 + Duration::from_secs(5);
        speed.sample(8.0, t1);
        assert_eq!(speed.average(), None);
        // 250ms later, 12 more tokens arrive and the turn finishes.
        let t2 = t1 + Duration::from_millis(250);
        let rate = speed.finish(Some(20.0), t2).expect("fast reply average");
        assert!((rate - 48.0).abs() < 1e-6, "got {rate}");
        // Cleared after finish, second finish returns None.
        assert_eq!(speed.finish(None, t2), None);
        assert_eq!(speed.reading(), None);
    }

    #[test]
    fn single_chunk_reply_and_sub_threshold_reply_have_no_speed() {
        let mut speed = StreamSpeed::new();
        let t0 = Instant::now();
        speed.sample(0.0, t0);
        speed.sample(500.0, t0 + Duration::from_secs(3));
        assert_eq!(speed.finish(Some(500.0), t0 + Duration::from_secs(4)), None);

        // 250ms with only 2 tokens (< 4.0) stays None.
        let mut tiny = StreamSpeed::new();
        tiny.sample(1.0, t0);
        assert_eq!(tiny.finish(Some(3.0), t0 + Duration::from_millis(250)), None);
    }

    #[test]
    fn fast_burst_shows_live_reading_at_250ms_while_tiny_dribble_waits_for_500ms() {
        let mut speed = StreamSpeed::new();
        let t0 = Instant::now();
        speed.sample(10.0, t0);
        // 200ms (< FAST_MEASURED = 250ms): not yet actively writing live `shown`,
        // even though `average()` is already available for >= 4 tokens.
        speed.sample(20.0, t0 + Duration::from_millis(200));
        assert!(!speed.is_actively_writing());
        assert!((speed.average().unwrap() - 50.0).abs() < 1e-6);

        // 250ms (>= FAST_MEASURED) with >= 4 window tokens: live reading appears immediately.
        speed.sample(25.0, t0 + Duration::from_millis(250));
        assert!(speed.is_actively_writing());
        assert!((speed.reading().unwrap() - 60.0).abs() < 1e-6);

        // Tiny dribble (< 4 tokens) waits until MEASURED (500ms) before showing.
        let mut dribble = StreamSpeed::new();
        dribble.sample(1.0, t0);
        dribble.sample(4.0, t0 + Duration::from_millis(300)); // 3 tokens < 4
        assert!(!dribble.is_actively_writing());
        assert_eq!(dribble.reading(), None);
        dribble.sample(4.5, t0 + Duration::from_millis(500)); // 3.5 tokens over 500ms = 7 tok/s
        assert!(dribble.is_actively_writing());
        assert!((dribble.reading().unwrap() - 7.0).abs() < 1e-6);
    }

    #[test]
    fn rewrite_shrink_and_regrow_does_not_double_count_or_dilute_average() {
        let mut speed = StreamSpeed::new();
        let mut at = Instant::now();
        // Write 100 tokens at 100 tok/s (1 opening + 3 intervals = 75 tokens / 0.75s).
        stream(&mut speed, 0.0, 100.0, &mut at, 25.0);
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);

        // Snapshot shrinks back to 40 tokens, then re-grows through 100 up to 165
        // at the same 100 tok/s (crossing high_water mid-tick from 90 -> 115).
        at += TICK;
        speed.sample(40.0, at);
        assert!(!speed.is_actively_writing());
        stream(&mut speed, 40.0, 165.0, &mut at, 25.0);

        // Only the 65 new tokens above high_water (100 -> 165) were added.
        assert!(
            (speed.written - 140.0).abs() < 1e-9,
            "double-counted rewritten text: written={}",
            speed.written
        );
        let avg = speed.average().unwrap();
        assert!((avg - 100.0).abs() < 1e-6, "rewrote diluted rate: {avg}");
    }

    #[test]
    fn sliding_window_never_overhangs_past_window_duration() {
        let mut speed = StreamSpeed::new();
        let t0 = Instant::now();
        // Stuttery arrivals with 1.4s gaps (<= IDLE): naive pruning stretches to
        // WINDOW + 1.4s = 4.4s. Verify window span stays <= WINDOW (3.0s) and
        // rate reflects the true 100 tok/s stream.
        speed.sample(100.0, t0);
        speed.sample(240.0, t0 + Duration::from_millis(1400));
        speed.sample(380.0, t0 + Duration::from_millis(2800));
        let now = t0 + Duration::from_millis(4200);
        speed.sample(520.0, now);

        let span = now.duration_since(speed.samples.front().unwrap().0);
        assert!(span <= WINDOW, "window overhang: {span:?} > {WINDOW:?}");
        let rate = speed.shown.expect("live sliding window rate");
        assert!((rate - 100.0).abs() < 1e-6, "got {rate}");
    }

    #[test]
    fn invalid_inputs_and_idle_pauses_are_handled_cleanly() {
        let mut speed = StreamSpeed::new();
        let mut at = Instant::now();
        speed.sample(f64::NAN, at);
        speed.sample(f64::INFINITY, at);
        speed.sample(-10.0, at);
        assert_eq!(speed.reading(), None);

        stream(&mut speed, 0.0, 200.0, &mut at, 25.0);
        assert!(speed.is_actively_writing());
        // Wait > IDLE without pause(): shown clears, average remains.
        at += IDLE + Duration::from_millis(100);
        speed.sample(200.0, at);
        assert!(!speed.is_actively_writing());
        assert!((speed.reading().unwrap() - 100.0).abs() < 1e-6);

        // Resume after idle pause: new burst is measured cleanly.
        stream(&mut speed, 200.0, 400.0, &mut at, 25.0);
        assert!(speed.is_actively_writing());
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);
    }

    #[test]
    fn zero_gap_on_burst_opening_after_pause_does_not_inflate_average() {
        let mut speed = StreamSpeed::new();
        let mut at = Instant::now();

        // Burst 1: 100 tok/s across 4 ticks (75 written over 750ms).
        stream(&mut speed, 0.0, 100.0, &mut at, 25.0);
        assert!((speed.written - 75.0).abs() < 1e-9);
        assert_eq!(speed.writing, Duration::from_millis(750));
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);

        // Pause clears `samples` while preserving `writing > 0` from Burst 1.
        speed.pause();
        at += Duration::from_millis(500);

        // Burst 2 opens with two chunks at the exact same Instant `t_resume`.
        let t_resume = at;
        speed.sample(120.0, t_resume);
        speed.sample(200.0, t_resume);

        assert_eq!(speed.samples.len(), 1);
        assert_eq!(speed.samples.back(), Some(&(t_resume, 200.0)));
        assert!(
            (speed.written - 75.0).abs() < 1e-9,
            "same-timestamp burst opening must not credit untimed tokens: written={}",
            speed.written
        );
        assert_eq!(speed.writing, Duration::from_millis(750));
        assert!((speed.high_water - 200.0).abs() < 1e-9);
        assert!(
            (speed.average().unwrap() - 100.0).abs() < 1e-6,
            "average spiked after pause: got {:?}",
            speed.average()
        );

        // Once Burst 2 has multiple samples (samples.len() > 1), a subsequent
        // same-timestamp chunk coalesces into the back sample and credits tokens.
        let t_next = t_resume + TICK;
        speed.sample(225.0, t_next);
        assert_eq!(speed.samples.len(), 2);
        assert!((speed.written - 100.0).abs() < 1e-9);
        assert_eq!(speed.writing, Duration::from_millis(1000));
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);

        speed.sample(250.0, t_next);
        assert_eq!(speed.samples.len(), 2);
        assert_eq!(speed.samples.back(), Some(&(t_next, 250.0)));
        assert!((speed.written - 125.0).abs() < 1e-9);
        assert_eq!(speed.writing, Duration::from_millis(1000));
        assert!((speed.average().unwrap() - 125.0).abs() < 1e-6);
    }

    #[test]
    fn parse_tool_speed_info_matches_tool_speed_info_across_states_and_payloads() {
        use crate::tool::tasks::{Panel, Task, TaskList, TaskStatus};

        // 1. Running tool with escaped JSON input (`\"`, `\n`) and empty output.
        let mut running_call = ToolCall::new("c-run", "Bash");
        running_call.input = "{\"command\":\"printf \\\"hello\\nworld\\\"\\n\"}".into();
        running_call.output = String::new();
        running_call.state = ToolState::Running;
        let running_json = serde_json::to_string(&running_call).unwrap();
        let running_parsed = parse_tool_speed_info(&running_json).expect("running tool");
        let running_direct = tool_speed_info(&running_call);
        assert_eq!(running_parsed, running_direct);
        assert!(running_parsed.running);
        assert!(!running_parsed.is_compaction);
        assert!(!running_parsed.has_output);
        assert!((running_parsed.tokens - tool_input_tokens(&running_call)).abs() < 1e-9);
        assert!(running_parsed.tokens > 0.0);

        // 2. Completed / Failed / Cancelled tools with 64 KB output (including
        // escapes), large display JSON, and a structured panel.
        let huge_output = "line \"quoted\"\n".repeat(5_000); // > 64 KB
        assert!(huge_output.len() > 64 * 1024);
        for state in [
            ToolState::Completed,
            ToolState::Failed,
            ToolState::Cancelled,
        ] {
            let mut call = ToolCall::new("c-done", "Edit");
            call.input = r#"{"file_path":"crates/monocode-core/src/speed.rs","old_string":"a\nb","new_string":"c\"d"}"#.into();
            call.output = huge_output.clone();
            call.state = state;
            call.panel = Some(Panel::Tasks(TaskList {
                items: vec![Task {
                    id: Some("t1".into()),
                    text: "Optimize speed parser".into(),
                    status: TaskStatus::Completed,
                }],
                explanation: "Task panel metadata".into(),
            }));
            call.display = Some(serde_json::json!({
                "title": "Edit speed.rs",
                "blob": "z".repeat(32_768),
                "nested": { "items": [1, 2, 3] }
            }));

            let json = serde_json::to_string(&call).unwrap();
            let parsed = parse_tool_speed_info(&json).expect("finished tool");
            let direct = tool_speed_info(&call);
            assert_eq!(parsed, direct);
            assert!(!parsed.running);
            assert!(!parsed.is_compaction);
            assert!(parsed.has_output);
            assert!((parsed.tokens - tool_input_tokens(&call)).abs() < 1e-9);
            assert!(
                parsed.tokens < 100.0,
                "must never count output/panel/display"
            );
        }

        // 3. Synthetic contextCompaction milestone always yields 0.0 tokens.
        let mut compaction = ToolCall::new("c-compact", "contextCompaction");
        compaction.input = r#"{"reason":"auto","tokens":120000}"#.into();
        compaction.output = "Compacted conversation history".into();
        compaction.state = ToolState::Completed;
        let compaction_json = serde_json::to_string(&compaction).unwrap();
        let compaction_parsed = parse_tool_speed_info(&compaction_json).expect("compaction tool");
        let compaction_direct = tool_speed_info(&compaction);
        assert_eq!(compaction_parsed, compaction_direct);
        assert!(compaction_parsed.is_compaction);
        assert_eq!(compaction_parsed.tokens, 0.0);
        assert!(!compaction_parsed.running);
        assert!(compaction_parsed.has_output);
        let compaction_row = Row {
            role: "tool".into(),
            text: compaction_json,
            first: true,
            sent_at: None,
        };
        assert_eq!(row_output_tokens(&compaction_row), 0.0);

        // 4. Null / omitted output yields `has_output == false`.
        let null_output = parse_tool_speed_info(
            r#"{"name":"Read","input":"a.rs","state":"completed","output":null}"#,
        )
        .expect("null output");
        assert!(!null_output.has_output);
        assert!(!null_output.running);
        let missing_output =
            parse_tool_speed_info(r#"{"name":"Read","input":"a.rs","state":"running"}"#)
                .expect("omitted output");
        assert!(!missing_output.has_output);
        assert!(missing_output.running);

        // 5. Malformed JSON and non-tool JSON missing or invalid `state` return None.
        assert_eq!(parse_tool_speed_info("not json"), None);
        assert_eq!(parse_tool_speed_info("{}"), None);
        assert_eq!(parse_tool_speed_info("[]"), None);
        assert_eq!(
            parse_tool_speed_info(r#"{"id":"1","name":"Bash","input":"ls","output":""}"#),
            None
        );
        assert_eq!(
            parse_tool_speed_info(
                r#"{"id":"1","name":"Bash","input":"ls","output":"","state":"unknown"}"#
            ),
            None
        );
    }
}
