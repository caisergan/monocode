//! LiveSpeed: how fast a prompt's reply writes. While the turn runs it reads
//! the stream's own speed; once it ends the turn's average stays until the
//! next prompt, which is measured afresh.
use super::*;
use monocode_core::speed::{StreamSpeed, format_tok_per_sec, valid_rate};
use std::time::{Duration, Instant};

/// The read-out's beat: arrivals land on the spinners' 30 Hz, too fine to read.
const TICK: Duration = Duration::from_millis(250);
/// Minimum cadence between rate-only label updates from high-frequency local
/// worker chunks (~30 Hz). First reading and `Writing <-> Paused` transitions
/// display immediately without delay.
const WORKER_DISPLAY_CADENCE: Duration = Duration::from_millis(200);

#[derive(Clone, Copy, Debug)]
struct WorkerLive {
    shown_rate: f64,
    latest_rate: f64,
    average: Option<f64>,
    actively_writing: bool,
    tool_running: bool,
    shown_at: Instant,
    updated_at: Instant,
}

/// Live/paused/settled state for the composer speed indicator's accessibility label.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SpeedState {
    /// Model is actively streaming output tokens right now.
    Writing,
    /// Turn is still running, but paused on a tool execution, approval,
    /// question, or idle stall (showing the turn average so far).
    Paused,
    /// Turn has settled (showing the last turn's average).
    Finished,
}

impl SpeedState {
    pub(super) fn aria_label(self, shown: &str) -> String {
        match self {
            Self::Writing => format!("Writing {shown}"),
            Self::Paused => format!("Average {shown}"),
            Self::Finished => format!("Last turn {shown}"),
        }
    }
}

/// Sampled on its own beat while a turn runs, in view or not, so the average
/// covers the whole reply and not only what was painted.
#[derive(Default)]
pub(super) struct LiveSpeed {
    speed: StreamSpeed,
    /// Last `live_pause_epoch` observed from `TranscriptView` so sub-`IDLE`
    /// tool completions/outputs and steer boundaries pause immediately.
    pause_epoch: u64,
    /// Last observed cumulative output tokens, used to detect when a running
    /// tool's input arguments have stabilized and tool execution has begun.
    last_tokens: f64,
    /// True once the local runtime worker has pushed live speed updates for
    /// this turn, making worker readings primary over UI polling (which stays
    /// active for remote and synthetic-test turns).
    worker_driven: bool,
    /// Latest worker-pushed `LiveSpeedSnapshot` with display cadence smoothing
    /// for rate-only changes.
    worker_live: Option<WorkerLive>,
    /// Samples while a turn runs.
    timer: Option<gpui::Task<()>>,
}

impl LiveSpeed {
    /// Reset for a new turn, optionally seeding a pre-existing token baseline
    /// (e.g. when attaching to an already-running remote turn) so existing text
    /// is never counted as an instantaneous burst.
    pub(super) fn start(&mut self, baseline_tokens: f64, pause_epoch: u64, now: Instant) {
        self.speed.clear();
        self.pause_epoch = pause_epoch;
        self.last_tokens = 0.0;
        self.worker_driven = false;
        self.worker_live = None;
        if baseline_tokens.is_finite() && baseline_tokens > 0.0 {
            self.speed.sample(baseline_tokens, now);
            self.speed.pause();
            self.last_tokens = baseline_tokens;
        }
    }
    /// Apply a live speed reading pushed by the local worker (`runtime.rs`).
    /// The first valid reading and `Writing <-> Paused` transitions show
    /// immediately; rate-only updates are smoothed at `WORKER_DISPLAY_CADENCE`.
    pub(super) fn observe_worker(
        &mut self,
        reading: Option<crate::runtime::LiveSpeedSnapshot>,
        now: Instant,
    ) {
        self.worker_driven = true;
        let Some(snapshot) = reading else {
            self.worker_live = None;
            return;
        };
        let Some(rate) = valid_rate(snapshot.reading) else {
            return;
        };
        let average = snapshot.average.and_then(valid_rate);
        match &mut self.worker_live {
            Some(worker) => {
                let state_changed = worker.actively_writing != snapshot.actively_writing;
                worker.latest_rate = rate;
                worker.average = average.or(worker.average);
                worker.actively_writing = snapshot.actively_writing;
                worker.tool_running = snapshot.tool_running;
                worker.updated_at = now;
                if state_changed
                    || now.saturating_duration_since(worker.shown_at) >= WORKER_DISPLAY_CADENCE
                {
                    worker.shown_rate = rate;
                    worker.shown_at = now;
                }
            }
            None => {
                self.worker_live = Some(WorkerLive {
                    shown_rate: rate,
                    latest_rate: rate,
                    average,
                    actively_writing: snapshot.actively_writing,
                    tool_running: snapshot.tool_running,
                    shown_at: now,
                    updated_at: now,
                });
            }
        }
    }
    /// True once the local worker owns speed tracking for this turn.
    pub(super) fn is_worker_driven(&self) -> bool {
        self.worker_driven
    }
    /// O(1) timer tick for local `worker_driven` turns: advances tool/idle/user
    /// pause timeouts and cadence flushes without touching `TranscriptView` or
    /// running a duplicate UI `StreamSpeed`.
    pub(super) fn tick_worker(&mut self, waiting_for_user: bool, now: Instant) {
        let Some(worker) = &mut self.worker_live else {
            return;
        };
        let stalled_tool = worker.actively_writing
            && worker.tool_running
            && now.saturating_duration_since(worker.updated_at) >= TICK;
        let stalled_idle = worker.actively_writing
            && now.saturating_duration_since(worker.updated_at) > monocode_core::speed::IDLE;
        if (waiting_for_user && worker.actively_writing) || stalled_tool || stalled_idle {
            let paused_rate = worker.average.unwrap_or(worker.latest_rate);
            worker.actively_writing = false;
            worker.shown_rate = paused_rate;
            worker.latest_rate = paused_rate;
            worker.shown_at = now;
        } else if now.saturating_duration_since(worker.shown_at) >= WORKER_DISPLAY_CADENCE
            && worker.shown_rate != worker.latest_rate
        {
            worker.shown_rate = worker.latest_rate;
            worker.shown_at = now;
        }
    }
    /// Record the turn's cumulative estimated output tokens at `now`.
    pub(super) fn sample(&mut self, total_tokens: f64, now: Instant) {
        self.speed.sample(total_tokens, now);
        if total_tokens.is_finite() && total_tokens >= 0.0 {
            self.last_tokens = total_tokens;
        }
    }
    /// Pause active writing immediately (tool execution, approval, or question).
    pub(super) fn pause(&mut self) {
        self.speed.pause();
        if let Some(worker) = &mut self.worker_live {
            let paused_rate = worker.average.unwrap_or(worker.latest_rate);
            worker.actively_writing = false;
            worker.shown_rate = paused_rate;
            worker.latest_rate = paused_rate;
        }
    }
    /// Fold in any just-arrived tokens at `now` and immediately pause.
    pub(super) fn sample_and_pause(&mut self, total_tokens: f64, now: Instant) {
        self.sample(total_tokens, now);
        self.speed.pause();
        if let Some(worker) = &mut self.worker_live {
            let paused_rate = worker.average.unwrap_or(worker.latest_rate);
            worker.actively_writing = false;
            worker.shown_rate = paused_rate;
            worker.latest_rate = paused_rate;
            worker.shown_at = now;
        }
    }
    /// Advance the UI sampler by one tick, immediately pausing on pending user
    /// approvals/questions, tool completion/output epochs, or stabilized running tools.
    pub(super) fn tick(
        &mut self,
        total_tokens: f64,
        pause_epoch: u64,
        tool_running: bool,
        waiting_for_user: bool,
        now: Instant,
    ) {
        if self.worker_driven {
            self.tick_worker(waiting_for_user, now);
            return;
        }
        if waiting_for_user {
            self.pause_epoch = pause_epoch;
            if total_tokens.is_finite() && total_tokens > self.last_tokens {
                self.sample(total_tokens, now);
                self.speed.pause();
            } else {
                self.speed.pause();
                if total_tokens.is_finite()
                    && total_tokens >= 0.0
                    && total_tokens < self.last_tokens
                {
                    self.sample(total_tokens, now);
                    self.speed.pause();
                }
            }
            return;
        }
        if pause_epoch != self.pause_epoch {
            let was_in_burst = self.speed.has_active_burst();
            self.pause_epoch = pause_epoch;
            if total_tokens.is_finite() && total_tokens > self.last_tokens {
                self.sample(total_tokens, now);
                if was_in_burst || tool_running {
                    self.speed.pause();
                }
            } else {
                self.speed.pause();
                if total_tokens.is_finite()
                    && total_tokens >= 0.0
                    && total_tokens < self.last_tokens
                {
                    self.sample(total_tokens, now);
                }
            }
            return;
        }
        if tool_running && total_tokens <= self.last_tokens {
            self.speed.pause();
            if total_tokens.is_finite() && total_tokens >= 0.0 && total_tokens < self.last_tokens {
                self.sample(total_tokens, now);
            }
            return;
        }
        self.sample(total_tokens, now);
    }
    /// True while a live sliding-window speed is active (`"Writing ..."`).
    pub(super) fn is_actively_writing(&self) -> bool {
        if self.worker_driven {
            return self.worker_live.is_some_and(|worker| worker.actively_writing);
        }
        self.speed.is_actively_writing()
    }
    /// The turn so far: what it wrote over the time it spent writing.
    #[cfg(test)]
    pub(super) fn average(&self) -> Option<f64> {
        self.speed.average()
    }
    /// What the footer reads while the turn runs: the speed now, and the
    /// turn's average while a tool call or a wait holds the writing.
    pub(super) fn reading(&self) -> Option<f64> {
        if self.worker_driven {
            return self
                .worker_live
                .and_then(|worker| valid_rate(worker.shown_rate));
        }
        self.speed.reading()
    }
    /// Finalize the turn, optionally folding in `final_tokens` at `now` before
    /// computing the average and resetting.
    pub(super) fn finish(&mut self, final_tokens: Option<f64>, now: Instant) -> Option<f64> {
        let worker_driven = self.worker_driven;
        let worker = self.worker_live.take();
        self.worker_driven = false;
        self.pause_epoch = 0;
        self.last_tokens = 0.0;
        if worker_driven {
            self.speed.clear();
            return worker.and_then(|worker| worker.average).and_then(valid_rate);
        }
        self.speed.finish(final_tokens, now).and_then(valid_rate)
    }
    #[cfg(test)]
    pub(super) fn clear(&mut self) {
        self.speed.clear();
        self.pause_epoch = 0;
        self.last_tokens = 0.0;
        self.worker_driven = false;
        self.worker_live = None;
    }
}

/// The figure as the footer writes it.
pub(super) fn speed_label(rate: f64) -> String {
    format_tok_per_sec(rate).unwrap_or_default()
}

impl Conversation {
    /// The figure the footer shows, and its live/paused/finished state: the
    /// running reply's speed while a prompt is answered, that prompt's average
    /// once it is, until the next prompt.
    pub(super) fn speed_read_out(&self, cx: &Context<Self>) -> Option<(f64, SpeedState)> {
        if self.responding() {
            let rate = self.live_speed.reading().and_then(valid_rate)?;
            let state = if self.live_speed.is_actively_writing() && !self.needs_approval() {
                SpeedState::Writing
            } else {
                SpeedState::Paused
            };
            return Some((rate, state));
        }
        // A message steered into a turn has a receipt of its own with no
        // clock: the turn it joined is the one that was measured.
        let transcript = self.transcript.read(cx);
        let (at, turn) = transcript
            .turns
            .iter()
            .filter(|(_, turn)| turn.joined_turn.is_none())
            .max_by_key(|(at, _)| **at)?;
        transcript
            .turn_output_rate(*at, turn)
            .map(|rate| (rate, SpeedState::Finished))
    }
    /// A prompt went out (or attached mid-turn): measure its reply on the
    /// read-out's own beat, seeding any pre-existing partial output as baseline.
    pub(super) fn begin_live_speed(&mut self, cx: &mut Context<Self>) {
        let (baseline, pause_epoch) = {
            let transcript = self.transcript.read(cx);
            (transcript.live_output_tokens(), transcript.live_pause_epoch())
        };
        self.live_speed.start(baseline, pause_epoch, Instant::now());
        self.live_speed.timer = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                let running = this
                    .update(cx, |this, cx| {
                        if !this.responding() {
                            return false;
                        }
                        let before = (
                            this.live_speed.reading().map(speed_label),
                            this.live_speed.is_actively_writing(),
                        );
                        let visible = if this.live_speed.is_worker_driven() {
                            this.live_speed
                                .tick_worker(this.needs_approval(), Instant::now());
                            this.transcript.read(cx).visible
                        } else {
                            let (tokens, pause_epoch, tool_running, visible) = {
                                let transcript = this.transcript.read(cx);
                                (
                                    transcript.live_output_tokens(),
                                    transcript.live_pause_epoch(),
                                    transcript.live_tool_running(),
                                    transcript.visible,
                                )
                            };
                            this.live_speed.tick(
                                tokens,
                                pause_epoch,
                                tool_running,
                                this.needs_approval(),
                                Instant::now(),
                            );
                            visible
                        };
                        let after = (
                            this.live_speed.reading().map(speed_label),
                            this.live_speed.is_actively_writing(),
                        );
                        if after != before && visible {
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false);
                if !running {
                    break;
                }
            }
        }));
    }
    /// The turn ended: optionally fold in `final_tokens` sampled before
    /// `streaming(false)`, return its average, and clear live state + timer.
    pub(super) fn end_live_speed(&mut self, final_tokens: Option<f64>) -> Option<f64> {
        let average = self.live_speed.finish(final_tokens, Instant::now());
        self.live_speed.timer = None;
        average
    }
    /// Keeps the turn's measured average on its receipt, preferring an exact
    /// worker-measured `worker_rate` when available and otherwise using the UI
    /// sampler's average. Returns `true` when a valid rate was recorded.
    pub(super) fn record_live_speed(
        &mut self,
        worker_rate: Option<f64>,
        final_tokens: Option<f64>,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.live_speed.is_worker_driven() {
            let pause_changed =
                self.transcript.read(cx).live_pause_epoch() != self.live_speed.pause_epoch;
            if pause_changed
                && final_tokens.is_none_or(|tokens| {
                    !tokens.is_finite() || tokens <= self.live_speed.last_tokens
                })
            {
                self.live_speed.pause();
            }
        }
        let ui_rate = self.end_live_speed(final_tokens).and_then(valid_rate);
        let Some(rate) = worker_rate.and_then(valid_rate).or(ui_rate) else {
            return false;
        };
        let mut recorded = false;
        self.transcript.update(cx, |view, _| {
            if let Some(turn) = view.active_turn()
                && let Some(info) = view.turns.get_mut(&turn)
            {
                info.output_rate = Some(rate);
                recorded = true;
            }
        });
        recorded
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use monocode_core::{
        agent::{Approval, TurnInfo, TurnMetrics},
        speed::{IDLE, estimate_tokens, tool_input_tokens},
        tool::{ToolCall, ToolState},
        transcript::Row,
    };

    /// Feeds tokens the way the sampler sees a stream: a little, every tick.
    fn stream(speed: &mut LiveSpeed, from: f64, to: f64, at: &mut Instant, step: f64) {
        let mut tokens = from;
        while tokens < to {
            tokens = (tokens + step).min(to);
            *at += TICK;
            speed.sample(tokens, *at);
        }
    }

    fn text_row(role: &str, text: &str) -> Row {
        Row {
            role: role.into(),
            text: text.into(),
            first: true,
            sent_at: None,
        }
    }

    fn tool_row(id: &str, name: &str, input: &str, output: &str, state: ToolState) -> Row {
        let mut call = ToolCall::new(id, name);
        call.input = input.into();
        call.output = output.into();
        call.state = state;
        Row {
            role: "tool".into(),
            text: serde_json::to_string(&call).unwrap(),
            first: true,
            sent_at: None,
        }
    }

    #[test]
    fn the_rate_is_the_window_and_a_pause_hides_it() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        // 250 tokens a second for 4 seconds (62.5 tokens per 250 ms tick).
        stream(&mut speed, 0.0, 1_000.0, &mut at, 62.5);
        assert!(speed.is_actively_writing());
        let rate = speed.reading().expect("a window of arrivals");
        assert!((235. ..=265.).contains(&rate), "got {rate}");
        let last_growth = at;
        // A tool call writes nothing, so once IDLE passes the live figure clears
        // and stays cleared on every beat of the pause.
        for _ in 0..12 {
            at += TICK;
            speed.sample(1_000.0, at);
            if at.duration_since(last_growth) > IDLE {
                assert!(
                    !speed.is_actively_writing(),
                    "a stale live writing flag came back in the pause"
                );
            }
        }
        assert!(!speed.is_actively_writing());
        // The turn's average holds the footer meanwhile.
        let average = speed.reading().expect("the turn so far");
        assert!((235. ..=265.).contains(&average), "got {average}");
        // Writing again reads the new burst, not the pause before it.
        stream(&mut speed, 1_000.0, 1_750.0, &mut at, 62.5);
        assert!(speed.is_actively_writing());
        let rate = speed.reading().expect("the second burst");
        assert!((235. ..=265.).contains(&rate), "got {rate}");
    }

    #[test]
    fn the_average_is_writing_time_and_each_prompt_starts_over() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        // Five seconds before the first token, then 250 tok/s for four seconds.
        for _ in 0..20 {
            at += TICK;
            speed.sample(0.0, at);
        }
        assert_eq!(speed.reading(), None, "waiting is not a speed");
        stream(&mut speed, 0.0, 1_000.0, &mut at, 62.5);
        // A thirty second tool call, then a slower stretch: 125 tok/s for four seconds.
        for _ in 0..120 {
            at += TICK;
            speed.sample(1_000.0, at);
        }
        stream(&mut speed, 1_000.0, 1_500.0, &mut at, 31.25);
        let average = speed.average().expect("a measured turn");
        assert!((170. ..=200.).contains(&average), "got {average}");
        // The next prompt is measured from nothing.
        speed.clear();
        assert_eq!(speed.reading(), None);
        assert_eq!(speed.average(), None);
        stream(&mut speed, 0.0, 500.0, &mut at, 31.25);
        let average = speed.average().expect("the new prompt's own figure");
        assert!((115. ..=135.).contains(&average), "got {average}");
    }

    #[test]
    fn a_reply_that_comes_whole_has_no_speed() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        at += TICK;
        speed.sample(0.0, at);
        at += Duration::from_secs(8);
        speed.sample(2_250.0, at);
        at += TICK;
        speed.sample(2_250.0, at);
        assert_eq!(speed.reading(), None);
        assert_eq!(speed.average(), None);
    }

    #[test]
    fn sub_idle_tool_pause_and_epoch_exclude_tool_wait_from_average() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        // Stream 100 tok/s for 1 second.
        stream(&mut speed, 0.0, 100.0, &mut at, 25.0);
        assert!(speed.is_actively_writing());
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);

        // Tool begins running and input stabilizes; sub-1.5s wait (750ms) pauses
        // immediately on the first stabilized tick instead of entering `writing`.
        for _ in 0..3 {
            at += TICK;
            speed.tick(100.0, 0, true, false, at);
            assert!(!speed.is_actively_writing());
        }
        // Tool completes (pause_epoch -> 1) and assistant resumes at 100 tok/s.
        at += TICK;
        speed.tick(125.0, 1, false, false, at);
        for tokens in [150.0, 175.0, 200.0] {
            at += TICK;
            speed.tick(tokens, 1, false, false, at);
        }
        assert!(speed.is_actively_writing());
        let avg = speed.average().unwrap();
        assert!((avg - 100.0).abs() < 1e-6, "tool wait leaked: got {avg}");
    }

    #[test]
    fn pause_epoch_while_tool_still_running_does_not_open_burst_during_execution() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        // Stream 100 tok/s for 1 second (75 tokens over 0.75s).
        stream(&mut speed, 0.0, 100.0, &mut at, 25.0);
        assert!((speed.average().unwrap() - 100.0).abs() < 1e-6);

        // Tool adds +10 input tokens over this 250ms tick AND starts producing output
        // (epoch -> 1) while still running. Tick must fold the +10 tokens before pausing
        // and must NOT leave an active burst open during the subsequent 800ms execution.
        at += TICK;
        speed.tick(110.0, 1, true, false, at);
        assert!(!speed.is_actively_writing());

        // Tool runs for 800ms (< IDLE), then finishes and assistant streams at 100 tok/s
        // (+75 tokens over 0.75s).
        at += Duration::from_millis(800);
        speed.tick(135.0, 2, false, false, at);
        for tokens in [160.0, 185.0, 210.0] {
            at += TICK;
            speed.tick(tokens, 2, false, false, at);
        }
        // Expected: (75 + 10 + 75) / (0.75 + 0.25 + 0.75) = 160 / 1.75 (~91.43 tok/s).
        // If the 800ms tool run had leaked, average would drop to ~72.55 tok/s.
        let expected = 160.0 / 1.75;
        let avg = speed.average().unwrap();
        assert!(
            (avg - expected).abs() < 1e-6,
            "tool run after epoch leaked into average: got {avg}, expected {expected}"
        );
    }

    #[test]
    fn burst_followed_by_pause_epoch_records_writing_and_exposes_paused_reading() {
        let mut speed = LiveSpeed::default();
        let mut at = Instant::now();
        // Tick 1: thought/text burst starts (20 tokens), no tool yet.
        at += TICK;
        speed.tick(20.0, 0, false, false, at);
        assert_eq!(speed.reading(), None, "single sample cannot divide yet");

        // Tick 2: burst wrote +30 more tokens (50 total) and immediately entered a
        // tool call (`pause_epoch` 0 -> 1). Must credit the 30 tokens over 250ms
        // BEFORE pausing so `writing > 0` and `reading()` exposes 120 tok/s (Paused).
        at += TICK;
        speed.tick(50.0, 1, true, false, at);
        assert!(!speed.is_actively_writing());
        let paused_rate = speed
            .reading()
            .expect("burst before pause_epoch must expose paused live reading");
        assert!((paused_rate - 120.0).abs() < 1e-6, "got {paused_rate}");

        // During 3 seconds of silent tool execution, reading stays visible and Paused.
        for _ in 0..12 {
            at += TICK;
            speed.tick(50.0, 1, true, false, at);
            assert!(!speed.is_actively_writing());
            assert!((speed.reading().unwrap() - 120.0).abs() < 1e-6);
        }

        // Same order invariant for `waiting_for_user` arriving right after a fresh burst.
        let mut approval_speed = LiveSpeed::default();
        let mut t = Instant::now();
        t += TICK;
        approval_speed.tick(10.0, 0, false, false, t);
        t += TICK;
        approval_speed.tick(35.0, 0, false, true, t);
        assert!(!approval_speed.is_actively_writing());
        let rate = approval_speed
            .reading()
            .expect("burst before waiting_for_user must be credited before pause");
        assert!((rate - 100.0).abs() < 1e-6, "got {rate}");
    }

    #[test]
    fn formatting_boundaries_and_non_finite_defense() {
        assert_eq!(speed_label(9.96), "10 tok/s");
        assert_eq!(speed_label(9.94), "9.9 tok/s");
        assert_eq!(speed_label(0.4), "0.4 tok/s");
        assert_eq!(speed_label(0.04), "0.1 tok/s");
        assert_eq!(speed_label(f64::NAN), "");
        assert_eq!(speed_label(f64::INFINITY), "");
        assert_eq!(speed_label(0.0), "");
        assert_eq!(speed_label(-4.0), "");
        assert_eq!(SpeedState::Writing.aria_label("42 tok/s"), "Writing 42 tok/s");
        assert_eq!(SpeedState::Paused.aria_label("42 tok/s"), "Average 42 tok/s");
        assert_eq!(
            SpeedState::Finished.aria_label("42 tok/s"),
            "Last turn 42 tok/s"
        );
    }

    #[gpui::test]
    fn the_footer_keeps_a_prompts_average_until_the_next_prompt(cx: &mut gpui::TestAppContext) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("hermes", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        let row = |role: &str, bytes: usize| Row {
            role: role.into(),
            text: "x".repeat(bytes),
            first: true,
            sent_at: None,
        };
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.busy = true;
            // The provider starts before its prompt arrives.
            v.transcript.update(cx, |t, cx| {
                t.streaming(true, cx);
                t.patch(0, vec![row("user", 10)], cx);
            });
            // A turn that just began has nothing to divide yet.
            assert!(v.speed_read_out(cx).is_none());
            let mut at = Instant::now();
            for step in 2..=16 {
                at += TICK;
                v.live_speed.sample(step as f64 * 62.5, at);
            }
            let (rate, state) = v.speed_read_out(cx).expect("a figure while it writes");
            assert_eq!(state, SpeedState::Writing, "the running reply's own speed");
            assert!((235. ..=265.).contains(&rate), "got {rate}");
            // The turn ends: its average goes on its receipt and stays.
            v.busy = false;
            v.transcript.update(cx, |t, cx| {
                t.patch(1, vec![row("assistant", 4_000)], cx);
                t.streaming(false, cx);
            });
            assert!(v.record_live_speed(None, None, cx));
            let (average, state) = v.speed_read_out(cx).expect("the finished prompt's average");
            assert_eq!(state, SpeedState::Finished);
            assert!((235. ..=265.).contains(&average), "got {average}");
            // Ending twice, as a stop and then the provider's own end do,
            // does not wipe it.
            assert!(!v.record_live_speed(None, None, cx));
            assert_eq!(v.speed_read_out(cx), Some((average, SpeedState::Finished)));
            // A message steered into that turn has a clockless receipt after
            // it: the footer still reads the turn that was measured.
            v.transcript.update(cx, |t, _| {
                let root = *t.turns.keys().max().unwrap();
                t.turns.insert(
                    root + 5,
                    TurnInfo {
                        joined_turn: Some(root),
                        ..Default::default()
                    },
                );
            });
            assert_eq!(v.speed_read_out(cx), Some((average, SpeedState::Finished)));
            // The next prompt starts from nothing, whatever the last one read.
            v.busy = true;
            v.begin_live_speed(cx);
            assert!(v.speed_read_out(cx).is_none());
            v.busy = false;
            // A turn nobody measured as it streamed is counted by its provider:
            // output over the run.
            v.transcript.update(cx, |t, _| {
                t.turns.clear();
                t.turns.insert(
                    1,
                    TurnInfo {
                        duration_ms: 20_000,
                        metrics: Some(TurnMetrics {
                            output_tokens: 5_000,
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                );
            });
            assert_eq!(v.speed_read_out(cx), Some((250., SpeedState::Finished)));
            // And one with no metrics by the text it wrote: 4,000 ASCII chars = 1,000 tokens in 4 s.
            v.transcript.update(cx, |t, _| {
                t.turns.insert(
                    1,
                    TurnInfo {
                        duration_ms: 4_000,
                        ..Default::default()
                    },
                );
            });
            assert_eq!(v.speed_read_out(cx), Some((250., SpeedState::Finished)));
        });
    }

    #[gpui::test]
    fn final_tail_before_streaming_false_records_fast_reply_and_prefers_worker_rate(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.busy = true;
            v.transcript.update(cx, |t, cx| {
                t.streaming(true, cx);
                t.patch(
                    0,
                    vec![
                        text_row("user", "Quick question"),
                        text_row("assistant", &"a".repeat(32)),
                    ],
                    cx,
                );
            });
            // Simulate an initial sample 250ms ago (8 tokens), then final tail arrives
            // (< 500ms total writing, >= 200ms and >= 4 more tokens) right before finish.
            let started = Instant::now() - Duration::from_millis(250);
            let initial_tokens = v.transcript.read(cx).live_output_tokens();
            assert!((initial_tokens - 8.0).abs() < 1e-6);
            v.live_speed.sample(initial_tokens, started);

            v.transcript.update(cx, |t, cx| {
                t.patch(1, vec![text_row("assistant", &"a".repeat(80))], cx);
            });
            // Must sample final_tokens BEFORE streaming(false) zeroes live_output_tokens().
            let final_tokens = v.transcript.read(cx).live_output_tokens();
            assert!((final_tokens - 20.0).abs() < 1e-6);
            v.busy = false;
            v.transcript.update(cx, |t, cx| {
                t.streaming(false, cx);
                assert_eq!(t.live_output_tokens(), 0.0);
                // Force a huge wall-clock duration to prove we recorded active rate, not wall-clock.
                t.turns.get_mut(&1).unwrap().duration_ms = 60_000;
            });
            assert!(v.record_live_speed(None, Some(final_tokens), cx));
            let (rate, state) = v.speed_read_out(cx).expect("fast reply rate recorded");
            assert_eq!(state, SpeedState::Finished);
            assert!(
                rate > 20.0,
                "expected active writing rate (~48 tok/s), not wall-clock: got {rate}"
            );

            // When worker_rate is present, worker_rate takes precedence over UI rate.
            v.busy = true;
            v.transcript.update(cx, |t, cx| {
                t.streaming(true, cx);
                t.patch(
                    2,
                    vec![
                        text_row("user", "Second question"),
                        text_row("assistant", &"a".repeat(80)),
                    ],
                    cx,
                );
            });
            v.live_speed
                .sample(8.0, Instant::now() - Duration::from_millis(600));
            let tail = v.transcript.read(cx).live_output_tokens();
            v.busy = false;
            v.transcript.update(cx, |t, cx| t.streaming(false, cx));
            assert!(v.record_live_speed(Some(91.5), Some(tail), cx));
            assert_eq!(
                v.speed_read_out(cx),
                Some((91.5, SpeedState::Finished))
            );
        });
    }

    #[gpui::test]
    fn pause_and_approval_flip_aria_state_to_average_and_invalid_rates_are_ignored(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.busy = true;
            let mut at = Instant::now();
            stream(&mut v.live_speed, 0.0, 200.0, &mut at, 25.0);
            let (_, state) = v.speed_read_out(cx).unwrap();
            assert_eq!(state, SpeedState::Writing);

            // Pending approval must report Paused ("Average ..."), never "Writing ...".
            v.approvals.push_back(Approval {
                id: "req-1".into(),
                title: "Run cargo test".into(),
                detail: String::new(),
                can_remember: false,
                remembers: Vec::new(),
            });
            let (_, state) = v.speed_read_out(cx).unwrap();
            assert_eq!(state, SpeedState::Paused);
            assert_eq!(state.aria_label("100 tok/s"), "Average 100 tok/s");
            v.approvals.clear();

            // Explicit pause (e.g. tool execution) also reports Paused ("Average ...").
            v.live_speed.pause();
            let (_, state) = v.speed_read_out(cx).unwrap();
            assert_eq!(state, SpeedState::Paused);

            // Non-finite / zero / negative persisted rates are rejected cleanly.
            v.busy = false;
            for bad in [f64::NAN, f64::INFINITY, 0.0, -12.0] {
                v.transcript.update(cx, |t, _| {
                    t.turns.clear();
                    t.turns.insert(
                        1,
                        TurnInfo {
                            output_rate: Some(bad),
                            duration_ms: 0,
                            ..Default::default()
                        },
                    );
                });
                assert_eq!(v.speed_read_out(cx), None, "bad rate {bad:?} leaked");
            }
        });
    }

    #[gpui::test]
    fn transcript_token_estimation_boundaries_tool_inputs_and_tooltip_parity(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            // 1. UTF-8 Turkish, CJK, emoji, code punctuation, and tool inputs (ignoring output/compaction).
            let edit_input = r#"{"file_path":"src/lib.rs","old":"a","new":"b"}"#;
            let huge_output = "z".repeat(40_000);
            let mut edit_call = ToolCall::new("t1", "Edit");
            edit_call.input = edit_input.into();
            edit_call.output = huge_output.clone();
            edit_call.state = ToolState::Completed;

            v.transcript.update(cx, |t, cx| {
                t.streaming(true, cx);
                t.patch(
                    0,
                    vec![
                        text_row("user", "Prompt one"),
                        text_row("assistant", "şğüöçıİ 漢字かな한글🙂 {};="),
                        tool_row("t1", "Edit", edit_input, &huge_output, ToolState::Completed),
                        tool_row("t2", "contextCompaction", "ignored", "ignored", ToolState::Completed),
                    ],
                    cx,
                );
                let expected = estimate_tokens("şğüöçıİ 漢字かな한글🙂 {};=")
                    + tool_input_tokens(&edit_call);
                assert!((t.live_output_tokens() - expected).abs() < 1e-9);
                assert!(
                    t.live_pause_epoch() > 0,
                    "completed tool / compaction must advance live_pause_epoch"
                );
                t.streaming(false, cx);

                // 2. turn_output_tokens includes joined steer, stops at next user turn & mono_post.
                t.patch(
                    4,
                    vec![
                        text_row("user", "Steer inside turn 1"),
                        text_row("assistant", "abcd"),
                        text_row("user", "Turn 2 prompt"),
                        text_row("assistant", &"w".repeat(400)),
                        text_row("mono-system", "[Scheduled Mono report]"),
                        text_row("assistant", &"m".repeat(400)),
                    ],
                    cx,
                );
                t.turns.insert(
                    5,
                    TurnInfo {
                        joined_turn: Some(1),
                        ..Default::default()
                    },
                );
                t.turns.insert(7, TurnInfo::default());
                let turn1_tokens = t.turn_output_tokens(1);
                assert!(
                    (turn1_tokens - (expected + 1.0)).abs() < 1e-9,
                    "turn 1 must include steer output (1.0) and stop before turn 2 / mono_post: got {turn1_tokens}"
                );
                let turn2_tokens = t.turn_output_tokens(7);
                assert!(
                    (turn2_tokens - 100.0).abs() < 1e-9,
                    "turn 2 must stop before mono_post: got {turn2_tokens}"
                );

                // 3. Tooltip headline & footer parity (0.4 -> "Output 0.4 tok/s", 9.96 -> "Output 10 tok/s",
                //    and fallback to turn_output_tokens when metrics.output_tokens == 0).
                let info_small = TurnInfo {
                    output_rate: Some(0.4),
                    ..Default::default()
                };
                assert_eq!(
                    t.turn_metrics_headline(1, &info_small, TurnMetrics::default()),
                    "Output 0.4 tok/s"
                );
                let info_round = TurnInfo {
                    output_rate: Some(9.96),
                    ..Default::default()
                };
                assert_eq!(
                    t.turn_metrics_headline(
                        1,
                        &info_round,
                        TurnMetrics {
                            cache_hit_percent: Some(80.0),
                            ..Default::default()
                        }
                    ),
                    "Cache hit 80% · Output 10 tok/s"
                );
                // NaN output_rate falls back cleanly to turn_output_tokens / duration_ms.
                let info_fallback = TurnInfo {
                    output_rate: Some(f64::NAN),
                    duration_ms: 10_000,
                    ..Default::default()
                };
                assert_eq!(
                    t.turn_metrics_headline(7, &info_fallback, TurnMetrics::default()),
                    "Output 10 tok/s"
                );
                assert_eq!(t.turn_output_rate(7, &info_fallback), Some(10.0));
            });
        });
    }

    #[gpui::test]
    fn worker_pushed_live_speed_updates_readout_with_cadence_smoothing(
        cx: &mut gpui::TestAppContext,
    ) {
        use crate::runtime::LiveSpeedSnapshot;

        let snap = |reading: f64, average: Option<f64>, actively_writing: bool, tool_running: bool| {
            LiveSpeedSnapshot {
                reading,
                average,
                actively_writing,
                tool_running,
            }
        };
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("antigravity", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.busy = true;
            let t0 = Instant::now();

            // Pre-reading worker update (`None`) marks turn worker-driven with no readout yet.
            v.live_speed.observe_worker(None, t0);
            assert!(v.live_speed.is_worker_driven());
            assert_eq!(v.speed_read_out(cx), None);

            // First worker reading displays immediately without delay.
            let t1 = t0 + Duration::from_millis(260);
            v.live_speed
                .observe_worker(Some(snap(52.5, Some(52.5), true, false)), t1);
            assert_eq!(v.speed_read_out(cx), Some((52.5, SpeedState::Writing)));

            // Rapid 30Hz chunks (< 200ms) while staying in Writing do not thrash the label.
            v.live_speed.observe_worker(
                Some(snap(60.0, Some(55.0), true, false)),
                t1 + Duration::from_millis(33),
            );
            v.live_speed.observe_worker(
                Some(snap(64.0, Some(57.0), true, false)),
                t1 + Duration::from_millis(66),
            );
            v.live_speed.observe_worker(
                Some(snap(70.0, Some(59.0), true, false)),
                t1 + Duration::from_millis(100),
            );
            assert_eq!(v.speed_read_out(cx), Some((52.5, SpeedState::Writing)));

            // Once >= 200ms elapses, the refreshed rate appears.
            let t2 = t1 + WORKER_DISPLAY_CADENCE;
            v.live_speed
                .observe_worker(Some(snap(75.0, Some(61.0), true, false)), t2);
            assert_eq!(v.speed_read_out(cx), Some((75.0, SpeedState::Writing)));

            // State transition Writing -> Paused shows immediately (< 200ms), never delayed.
            let t3 = t2 + Duration::from_millis(33);
            v.live_speed
                .observe_worker(Some(snap(58.0, Some(58.0), false, true)), t3);
            assert_eq!(v.speed_read_out(cx), Some((58.0, SpeedState::Paused)));

            // State transition Paused -> Writing also shows immediately (< 200ms).
            let t4 = t3 + Duration::from_millis(33);
            v.live_speed
                .observe_worker(Some(snap(82.0, Some(64.0), true, false)), t4);
            assert_eq!(v.speed_read_out(cx), Some((82.0, SpeedState::Writing)));

            // A throttled rate update flushes on tick_worker once >= 200ms has passed.
            let t5 = t4 + Duration::from_millis(50);
            v.live_speed
                .observe_worker(Some(snap(90.0, Some(68.0), true, true)), t5);
            assert_eq!(v.speed_read_out(cx), Some((82.0, SpeedState::Writing)));
            v.live_speed
                .tick_worker(false, t4 + WORKER_DISPLAY_CADENCE);
            assert_eq!(v.speed_read_out(cx), Some((90.0, SpeedState::Writing)));

            // Stabilized running tool on tick_worker transitions Writing -> Paused and falls back
            // to the turn average (68.0), not the 3s sliding-window reading (90.0).
            v.live_speed.tick_worker(false, t5 + TICK);
            assert_eq!(v.speed_read_out(cx), Some((68.0, SpeedState::Paused)));
        });
    }

    #[gpui::test]
    fn worker_driven_tick_worker_and_finish_use_worker_average_without_ui_stream_speed(
        cx: &mut gpui::TestAppContext,
    ) {
        use crate::runtime::LiveSpeedSnapshot;

        let snap = |reading: f64, average: Option<f64>, actively_writing: bool, tool_running: bool| {
            LiveSpeedSnapshot {
                reading,
                average,
                actively_writing,
                tool_running,
            }
        };
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("codex", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.busy = true;
            let t0 = Instant::now();

            // 1. stalled_tool pause switches to worker.average and stays there across later ticks.
            v.live_speed
                .observe_worker(Some(snap(140.0, Some(72.0), true, true)), t0);
            assert_eq!(v.speed_read_out(cx), Some((140.0, SpeedState::Writing)));
            v.live_speed.tick_worker(false, t0 + TICK);
            assert_eq!(v.speed_read_out(cx), Some((72.0, SpeedState::Paused)));
            v.live_speed
                .tick_worker(false, t0 + TICK + WORKER_DISPLAY_CADENCE);
            assert_eq!(
                v.speed_read_out(cx),
                Some((72.0, SpeedState::Paused)),
                "cadence flush while paused must not resurrect stale sliding-window spike"
            );

            // 2. waiting_for_user pause also displays worker.average (not latest_rate).
            let t1 = t0 + Duration::from_secs(1);
            v.live_speed
                .observe_worker(Some(snap(150.0, Some(78.0), true, false)), t1);
            assert_eq!(v.speed_read_out(cx), Some((150.0, SpeedState::Writing)));
            v.live_speed
                .tick_worker(true, t1 + Duration::from_millis(50));
            assert_eq!(v.speed_read_out(cx), Some((78.0, SpeedState::Paused)));

            // 3. stalled_idle pause (> IDLE) also displays worker.average.
            let t2 = t1 + Duration::from_secs(1);
            v.live_speed
                .observe_worker(Some(snap(160.0, Some(80.0), true, false)), t2);
            v.live_speed
                .tick_worker(false, t2 + IDLE + Duration::from_millis(50));
            assert_eq!(v.speed_read_out(cx), Some((80.0, SpeedState::Paused)));

            // 4. UI StreamSpeed was never ticked, and finish() returns worker.average (not latest_rate).
            let t3 = t2 + Duration::from_secs(3);
            v.live_speed
                .observe_worker(Some(snap(180.0, Some(84.5), true, false)), t3);
            assert_eq!(v.live_speed.average(), None);
            let finished = v.live_speed.finish(Some(9_999.0), t3 + TICK);
            assert_eq!(finished, Some(84.5));
            assert!(!v.live_speed.is_worker_driven());
            assert_eq!(v.live_speed.average(), None);

            // 5. Local Conversation::stop() on a worker_driven turn records worker.average (68.5),
            //    never the sliding-window spike (145.0).
            v.transcript.update(cx, |t, cx| {
                t.streaming(true, cx);
                t.patch(
                    0,
                    vec![
                        text_row("user", "Stop mid-turn"),
                        text_row("assistant", &"a".repeat(400)),
                    ],
                    cx,
                );
            });
            v.busy = true;
            v.stopping = false;
            v.live_speed
                .observe_worker(Some(snap(145.0, Some(68.5), true, false)), Instant::now());
            v.stop(cx);
            assert_eq!(v.speed_read_out(cx), Some((68.5, SpeedState::Finished)));
        });
    }

    #[gpui::test]
    fn incremental_live_stats_and_cached_turn_output_tokens_stay_exact(
        cx: &mut gpui::TestAppContext,
    ) {
        let view = cx.new(|_| TranscriptView::new());
        view.update(cx, |t, cx| {
            t.streaming(true, cx);
            assert_eq!(t.live_output_tokens(), 0.0);
            assert!(!t.live_tool_running());

            // Patch prompt + assistant + reasoning + two concurrent running tools.
            let edit_input = r#"{"file_path":"a.rs","old":"x","new":"y"}"#;
            let bash_input = r#"{"command":"cargo test"}"#;
            t.patch(
                0,
                vec![
                    text_row("user", "Run checks"),
                    text_row("assistant", "Checking now."),
                    text_row("reasoning", "Plan the edits."),
                    tool_row("t1", "Edit", edit_input, "", ToolState::Running),
                    tool_row("t2", "Bash", bash_input, "", ToolState::Running),
                ],
                cx,
            );
            let expected_live = monocode_core::speed::rows_output_tokens(t.history_rows());
            assert!((t.live_output_tokens() - expected_live).abs() < 1e-9);
            assert!(t.live_tool_running());
            let epoch_before = t.live_pause_epoch();

            // Complete tool 1 with 64 KB output: tool 2 still keeps live_tool_running true.
            let huge_output = "z".repeat(65_536);
            t.patch(
                3,
                vec![tool_row(
                    "t1",
                    "Edit",
                    edit_input,
                    &huge_output,
                    ToolState::Completed,
                )],
                cx,
            );
            assert!((t.live_output_tokens() - expected_live).abs() < 1e-9);
            assert!(t.live_tool_running());
            assert!(t.live_pause_epoch() > epoch_before);

            // Grow tool 2 input while running (must NOT advance pause epoch), then complete it.
            let epoch_mid = t.live_pause_epoch();
            let longer_bash = r#"{"command":"cargo test --profile native-dev"}"#;
            t.patch(
                4,
                vec![tool_row("t2", "Bash", longer_bash, "", ToolState::Running)],
                cx,
            );
            assert_eq!(t.live_pause_epoch(), epoch_mid);
            assert!(t.live_tool_running());
            let expected_grown = monocode_core::speed::rows_output_tokens(t.history_rows());
            assert!((t.live_output_tokens() - expected_grown).abs() < 1e-9);

            t.patch(
                4,
                vec![
                    tool_row("t2", "Bash", longer_bash, "passed", ToolState::Completed),
                    tool_row(
                        "c1",
                        "contextCompaction",
                        "ignored",
                        "ignored",
                        ToolState::Completed,
                    ),
                ],
                cx,
            );
            assert!(!t.live_tool_running());
            assert!((t.live_output_tokens() - expected_grown).abs() < 1e-9);
            assert!(t.live_pause_epoch() > epoch_mid);

            // streaming(false) zeroes live stats.
            t.streaming(false, cx);
            assert_eq!(t.live_output_tokens(), 0.0);
            assert!(!t.live_tool_running());

            // Cached turn_output_tokens matches, stays cached, and invalidates on patch/set_turns.
            let turn1_initial = t.turn_output_tokens(1);
            assert!((turn1_initial - expected_grown).abs() < 1e-9);
            assert!((t.turn_output_tokens(1) - expected_grown).abs() < 1e-9);

            // Append a steered prompt + assistant row and link via set_turns -> cache invalidates.
            t.patch(
                6,
                vec![
                    text_row("user", "Follow up"),
                    text_row("assistant", "abcd"), // +1.0 token
                ],
                cx,
            );
            assert!((t.turn_output_tokens(1) - expected_grown).abs() < 1e-9);
            let mut turns = std::collections::HashMap::new();
            turns.insert(1, TurnInfo::default());
            turns.insert(
                7,
                TurnInfo {
                    joined_turn: Some(1),
                    ..Default::default()
                },
            );
            t.set_turns(turns);
            assert!((t.turn_output_tokens(1) - (expected_grown + 1.0)).abs() < 1e-9);

            // attach_live_turn() on an already-in-progress turn recomputes live_output_tokens & live_tool_running.
            t.patch(
                8,
                vec![
                    text_row("user", "Mid-turn attach"),
                    text_row("assistant", &"a".repeat(80)), // 20 tokens
                    tool_row("t3", "Read", r#"{"path":"x"}"#, "", ToolState::Running),
                ],
                cx,
            );
            t.streaming(true, cx);
            t.attach_live_turn();
            let attach_expected = monocode_core::speed::rows_output_tokens(&t.history_rows()[8..]);
            assert!((t.live_output_tokens() - attach_expected).abs() < 1e-9);
            assert!(t.live_tool_running());
            t.patch(
                10,
                vec![tool_row(
                    "t3",
                    "Read",
                    r#"{"path":"x"}"#,
                    "contents",
                    ToolState::Completed,
                )],
                cx,
            );
            assert!(!t.live_tool_running());
            assert!((t.live_output_tokens() - attach_expected).abs() < 1e-9);
        });
    }
}
