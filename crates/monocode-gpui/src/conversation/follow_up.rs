//! Composer.tsx / MessageQueue.tsx's durable follow-ups and saved user draft.
use super::*;
use monocode_core::follow_up::{Message, State};

#[derive(Default)]
pub(super) struct FollowUps {
    pub state: State,
    pub motion: super::composer_shelf::Motion,
    pub persisted: u64,
    pub sending: Option<String>,
    pub requested: Option<String>,
    pub continuations: std::collections::VecDeque<String>,
    pub resuming: bool,
    pub ready: bool,
    pub draft_selected: bool,
    pub edit: Option<QueueEdit>,
    /// Send later: the time the composer's next message waits for.
    pub armed: Option<u64>,
    pub schedule: Option<super::schedule::Open>,
    pub schedule_timer: Option<gpui::Task<()>>,
    /// The time label of the queued row whose time menu is open.
    pub time_anchor: crate::popover::AnchorSlot,
}
pub(super) struct QueueEdit {
    id: String,
    input: Entity<input::Input>,
    _submit: Subscription,
}

impl Conversation {
    pub(super) fn draft_active(&self, cx: &gpui::App) -> bool {
        self.follow_ups.draft_selected
            || monocode_core::composer::consume_command(&self.input.read(cx).content, "draft")
                .is_some()
    }
    pub(super) fn message(
        &mut self,
        text: String,
        attachments: Vec<std::path::PathBuf>,
        mode: Option<String>,
        cx: &gpui::App,
    ) -> Message {
        static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let prepared = self.completion.read(cx).prepare_prompt(&text);
        Message {
            prepared_prompt: (prepared != text).then_some(prepared),
            id: format!(
                "composer-{}-{}-{}",
                self.summary.id,
                monocode_core::time::now_ms(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ),
            text,
            attachments,
            mode,
            ..Default::default()
        }
    }
    pub(super) fn save_follow_ups(&mut self, cx: &mut Context<Self>) {
        self.follow_ups.state.revision += 1;
        let mut snapshot = self.follow_ups.state.clone();
        let revision = snapshot.revision;
        let store = self.store.clone();
        let id = self.summary.id;
        let work = cx.background_executor().spawn(async move {
            let directory = locked(&store)?.data_dir().map(Path::to_path_buf);
            snapshot.retain_attachments(id, directory.as_deref())?;
            locked(&store)?.save_follow_ups(id, &snapshot)?;
            // Chats that are not open still send: the shell reads this index.
            let earliest = snapshot.messages.iter().filter_map(|m| m.send_at).min();
            let _ = locked(&store)?.set_scheduled_send(id, earliest);
            Ok::<_, String>(snapshot)
        });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(snapshot) => {
                        if this.follow_ups.state.revision == revision {
                            this.follow_ups.state = snapshot;
                            let draft = this.follow_ups.state.draft.clone();
                            this.transcript
                                .update(cx, |view, cx| view.set_saved_draft(draft, cx));
                        }
                        this.follow_ups.persisted = this.follow_ups.persisted.max(revision);
                        this.pump_follow_ups(cx);
                        this.arm_schedule(cx);
                    }
                    Err(error) if this.follow_ups.state.revision == revision => {
                        this.follow_ups.state.paused = true;
                        this.status = format!("Could not save messages: {error}");
                        if let Some(head) = this.follow_ups.state.messages.first_mut() {
                            head.error = Some(this.status.clone());
                        }
                    }
                    Err(_) => {}
                }
                cx.emit(SessionChanged);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    pub(super) fn enqueue_follow_up(
        &mut self,
        prompt: String,
        mode: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.enqueue_follow_up_inverted(prompt, mode, false, cx);
    }
    /// Whether a plain follow-up sent now steers the turn rather than queuing;
    /// `invert` flips the preference, as Cmd+Enter does.
    pub(super) fn steers_follow_up(&self, invert: bool, cx: &gpui::App) -> bool {
        let prefers_steer = cx
            .try_global::<crate::settings::Preferences>()
            .is_none_or(|prefs| prefs.follow_up == "steer");
        // Once the agent has answered and only background work is left, which
        // may never end (a dev server), queuing would park the message behind
        // it, so hand it to the agent now.
        (prefers_steer != invert || !self.background.tasks.is_empty()) && self.turn_takes_steer()
    }
    /// `invert` flips the follow-up preference for this message (Cmd+Enter).
    pub(super) fn enqueue_follow_up_inverted(
        &mut self,
        prompt: String,
        mode: Option<String>,
        invert: bool,
        cx: &mut Context<Self>,
    ) {
        self.enqueue_follow_up_as(prompt, mode, invert, false, cx);
    }
    /// A pause holds unscheduled follow-ups; once none remain, clear it so the
    /// next mid-turn message is not held behind an empty queue.
    pub(super) fn clear_empty_pause(&mut self) -> bool {
        !self.unscheduled_follow_ups()
            && std::mem::replace(&mut self.follow_ups.state.paused, false)
    }
    /// Deliver `id` ahead of paused messages, in FIFO order with any other
    /// explicit continuations.
    pub(super) fn request_continuation(&mut self, id: String) {
        if !self
            .follow_ups
            .continuations
            .iter()
            .any(|existing| existing == &id)
        {
            self.follow_ups.continuations.push_back(id);
        }
        if self.follow_ups.requested.is_none() {
            self.follow_ups.requested = self.follow_ups.continuations.front().cloned();
        }
    }
    fn blocks_steering(&self, cx: &gpui::App) -> bool {
        self.questions
            .iter()
            .any(|(card, _)| card.read(cx).blocks_steering())
    }
    /// `queued` holds the message until the running turn finishes, whatever
    /// the follow-up setting says, as `/queue` does.
    pub(super) fn enqueue_follow_up_as(
        &mut self,
        prompt: String,
        mode: Option<String>,
        invert: bool,
        queued: bool,
        cx: &mut Context<Self>,
    ) {
        let attachments = std::mem::take(&mut self.attachments);
        let mut message = self.message(prompt, attachments, mode, cx);
        // Hermes takes a steer as `/steer <text>` only. A message with files
        // would go as a second prompt, which Hermes queues behind the turn
        // where Stop cannot reach it: it waits for the turn here instead.
        let steerable =
            Kind::from_id(&self.summary.provider) != Kind::Hermes || message.attachments.is_empty();
        message.steer =
            !queued && steerable && message.can_steer() && self.steers_follow_up(invert, cx);
        if self.busy && message.steer {
            if invert {
                self.follow_ups.requested = Some(message.id.clone());
            } else if self.follow_ups.state.paused && !self.blocks_steering(cx) {
                self.request_continuation(message.id.clone());
            }
        }
        self.follow_ups.motion.insert(
            &message.id,
            self.follow_ups.state.messages.is_empty(),
            !cx.reduce_motion(),
        );
        self.follow_ups.state.messages.push(message);
        self.save_follow_ups(cx);
    }
    /// Queue an orchestration update on a running lead. When the running turn's
    /// provider supports steering and its turn is ready, the update steers
    /// mid-turn; otherwise it stays in the queue and lands as its own internal
    /// turn when the running turn ends. It takes no composer attachments and
    /// leaves the user's draft untouched.
    pub(crate) fn enqueue_coordinator_report(&mut self, prompt: String, cx: &mut Context<Self>) {
        let mut message = self.message(prompt, Vec::new(), Some("orchestrator".into()), cx);
        message.internal = true;
        message.steer = self.turn_takes_steer();
        if self.busy && message.steer && self.follow_ups.state.paused && !self.blocks_steering(cx) {
            self.request_continuation(message.id.clone());
        }
        self.follow_ups.motion.insert(
            &message.id,
            self.follow_ups.state.messages.is_empty(),
            !cx.reduce_motion(),
        );
        self.follow_ups.state.messages.push(message);
        self.save_follow_ups(cx);
    }
    /// Whether an orchestration update is already queued and unsent, so a new
    /// one would stack instead of waiting its turn.
    pub(crate) fn has_pending_coordinator_report(&self) -> bool {
        self.follow_ups
            .state
            .messages
            .iter()
            .any(|m| m.internal && m.sent_at.is_none())
    }
    pub(super) fn save_message_draft(&mut self, cx: &mut Context<Self>) {
        if self.is_remote() {
            self.remote_save_draft(cx);
            return;
        }
        if self.needs_history_restore() {
            self.defer_history_action(|this, cx| this.save_message_draft(cx), cx);
            return;
        }
        if self.busy
            || self.follow_ups.state.draft.is_some()
            || !self.loaded
            || self.attaching
            || self.input.read(cx).is_composing()
        {
            return;
        }
        let raw = self.input.read(cx).content.to_string();
        let text = monocode_core::composer::consume_command(&raw, "draft")
            .unwrap_or(&raw)
            .to_owned();
        if text.trim().is_empty() && self.attachments.is_empty() {
            return;
        }
        self.input.update(cx, |i, cx| i.set_text(String::new(), cx));
        let attachments = std::mem::take(&mut self.attachments);
        let mut message = self.message(text, attachments, None, cx);
        message.at = self.transcript.read(cx).source_rows().len();
        if self.summary.title.starts_with("New ") {
            self.summary.title = message
                .label()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(42)
                .collect();
            let (store, id, title) = (
                self.store.clone(),
                self.summary.id,
                self.summary.title.clone(),
            );
            cx.background_executor()
                .spawn(async move {
                    let _ = locked(&store).and_then(|s| s.title(id, &title));
                })
                .detach();
        }
        if !self.summary.has_messages {
            self.composer_motion.capture(self.composer_anchor.get());
        }
        self.summary.has_messages = true;
        self.follow_ups.draft_selected = false;
        self.settings.plan = false;
        self.settings.operator = false;
        self.settings.orchestrator = false;
        self.save_settings(cx);
        self.follow_ups.state.draft = Some(message.clone());
        self.transcript
            .update(cx, |view, cx| view.introduce_saved_draft(message, cx));
        self.completion
            .update(cx, |completion, cx| completion.dismiss(cx));
        self.save_follow_ups(cx);
        cx.emit(SessionChanged);
    }
    pub(super) fn draft_action(&mut self, send: bool, cx: &mut Context<Self>) {
        if self.is_remote() {
            self.remote_draft_action(send, cx);
            return;
        }
        if self.needs_history_restore() {
            self.defer_history_action(move |this, cx| this.draft_action(send, cx), cx);
            return;
        }
        if send && (!self.loaded || self.preparing_worktree) {
            return;
        }
        let Some(mut message) = self.follow_ups.state.draft.take() else {
            return;
        };
        if send {
            message.steer = cx
                .try_global::<crate::settings::Preferences>()
                .is_none_or(|prefs| prefs.follow_up == "steer")
                && self.turn_takes_steer();
            if !self.busy {
                self.follow_ups.requested = Some(message.id.clone());
            } else if message.steer && self.follow_ups.state.paused && !self.blocks_steering(cx) {
                self.request_continuation(message.id.clone());
            }
            self.follow_ups.motion.insert(
                &message.id,
                self.follow_ups.state.messages.is_empty(),
                !cx.reduce_motion(),
            );
            self.follow_ups.state.messages.push(message);
        }
        self.summary.has_messages = !self.transcript.read(cx).source_rows().is_empty() || send;
        self.transcript
            .update(cx, |view, cx| view.set_saved_draft(None, cx));
        self.save_follow_ups(cx);
        cx.emit(SessionChanged);
    }
    pub(super) fn follow_up_delivered(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.follow_ups.sending.as_deref() == Some(id) {
            self.follow_ups.sending = None;
        }
        if self.follow_ups.requested.as_deref() == Some(id) {
            self.follow_ups.requested = None;
        }
        self.follow_ups
            .continuations
            .retain(|message| message != id);
        if self.follow_ups.requested.is_none() {
            self.follow_ups.requested = self.follow_ups.continuations.front().cloned();
        }
        let before = self.follow_ups.state.messages.len();
        self.follow_ups
            .state
            .messages
            .retain(|message| message.id != id);
        let unpaused = self.clear_empty_pause();
        if before != self.follow_ups.state.messages.len() || unpaused {
            self.save_follow_ups(cx);
        }
    }
    /// A mid-turn message the turn ended before taking: it stays in the queue,
    /// without an error or a pause, and goes as the next turn.
    pub(super) fn defer_follow_up(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.follow_ups.sending.as_deref() == Some(id) {
            self.follow_ups.sending = None;
        }
        if self.follow_ups.requested.as_deref() == Some(id) {
            self.follow_ups.requested = None;
        }
        self.follow_ups
            .continuations
            .retain(|message| message != id);
        if self.follow_ups.requested.is_none() {
            self.follow_ups.requested = self.follow_ups.continuations.front().cloned();
        }
        if let Some(message) = self
            .follow_ups
            .state
            .messages
            .iter_mut()
            .find(|m| m.id == id)
        {
            message.steer = false;
            message.error = None;
            self.save_follow_ups(cx);
        }
    }
    /// A remote send that found its host already running a turn this desktop
    /// had not seen yet: the message goes first in the queue and steers that
    /// turn when it can, or follows it.
    pub(super) fn requeue_remote_send(
        &mut self,
        text: String,
        attachments: Vec<std::path::PathBuf>,
        internal: bool,
        cx: &mut Context<Self>,
    ) {
        if text.trim().is_empty() && attachments.is_empty() {
            return;
        }
        let mut message = self.message(text, attachments, None, cx);
        message.internal = internal;
        message.steer = if internal {
            self.turn_takes_steer()
        } else {
            message.can_steer() && self.steers_follow_up(false, cx)
        };
        self.follow_ups.motion.insert(
            &message.id,
            self.follow_ups.state.messages.is_empty(),
            !cx.reduce_motion(),
        );
        self.follow_ups.state.messages.insert(0, message);
        self.save_follow_ups(cx);
    }
    pub(super) fn fail_follow_up(&mut self, id: &str, error: String, cx: &mut Context<Self>) {
        if let Some(message) = self
            .follow_ups
            .state
            .messages
            .iter_mut()
            .find(|m| m.id == id)
        {
            message.error = Some(error);
            self.follow_ups.state.paused = true;
            if self
                .follow_ups
                .continuations
                .iter()
                .any(|message| message == id)
            {
                self.follow_ups.continuations.clear();
            }
            if self.follow_ups.sending.as_deref() == Some(id) {
                self.follow_ups.sending = None;
            }
            if self.follow_ups.requested.as_deref() == Some(id) {
                self.follow_ups.requested = None;
            }
            self.save_follow_ups(cx);
        }
    }
    pub(super) fn pump_follow_ups(&mut self, cx: &mut Context<Self>) {
        if self.editing_last_turn.pending() || self.stopping {
            return;
        }
        if !self.history_ready() {
            // Persistence callbacks can arrive while a hidden history reloads.
            // The load completion pumps the durable queue after restoring rows.
            return;
        }
        if self.settings.usage_limit.is_some()
            || self.settings.worktree_removed
            || self.account_switching
            || self.settings.mono.is_some()
            || !self.loaded
            || self.preparing_worktree
            || (self.follow_ups.state.paused && self.follow_ups.requested.is_none())
            || self.follow_ups.sending.is_some()
            || self.follow_ups.resuming
            || self.follow_ups.persisted < self.follow_ups.state.revision
        {
            return;
        }
        let message = self
            .follow_ups
            .requested
            .as_ref()
            .and_then(|id| self.follow_ups.state.messages.iter().find(|m| &m.id == id))
            .or_else(|| {
                self.busy
                    .then(|| {
                        self.follow_ups
                            .state
                            .messages
                            .iter()
                            .find(|m| m.steer && !m.scheduled())
                    })
                    .flatten()
            })
            // Scheduled messages wait for their time; the rest go in order.
            .or_else(|| {
                self.follow_ups
                    .state
                    .messages
                    .iter()
                    .find(|m| !m.scheduled())
            });
        let Some(message) = message.cloned() else {
            return;
        };
        if self
            .follow_ups
            .edit
            .as_ref()
            .is_some_and(|edit| edit.id == message.id)
        {
            return;
        }
        if self.busy {
            let requested = self.follow_ups.requested.as_deref() == Some(message.id.as_str());
            if self.settings.pending_provider_switch.is_some() {
                if requested {
                    self.stop(cx);
                    self.follow_ups.requested = Some(message.id.clone());
                    self.follow_ups.continuations.push_back(message.id);
                }
                return;
            }
            if !message.steer
                || !self.turn_takes_steer()
                || !message.can_steer()
                || !self.follow_ups.ready
                || (!requested && self.blocks_steering(cx))
            {
                return;
            }
            if let Some(controls) = &self.controls {
                if controls
                    .send(Control {
                        id: message.id.clone(),
                        decision: Decision::Steer(message.clone()),
                    })
                    .is_ok()
                {
                    self.follow_ups.sending = Some(message.id);
                } else if self.is_remote() {
                    // The host turn's observer just ended; the message goes
                    // as the next turn once this one settles.
                    self.defer_follow_up(&message.id, cx);
                } else {
                    self.fail_follow_up(
                        &message.id,
                        "The provider disconnected before accepting this message".into(),
                        cx,
                    );
                }
            }
        } else {
            if self.settings.new_worktree && self.settings.worktree_cwd.is_none() {
                self.prepare_worktree(cx);
                return;
            }
            self.follow_ups.sending = Some(message.id.clone());
            let message_id = message.id.clone();
            self.settings.mono_message_id = Some(message.id.clone());
            self.launch_message(message, cx);
            self.settings.mono_message_id = None;
            if !self.busy {
                self.fail_follow_up(&message_id, self.status.clone(), cx);
            }
        }
        cx.notify();
    }
    /// Starts `message` with its own one-shot mode, attachments and prompt.
    /// The user's next composer selection must not change a message already
    /// queued, and the message must not take the composer's.
    pub(super) fn launch_message(&mut self, message: Message, cx: &mut Context<Self>) {
        let previous = (
            self.settings.plan,
            self.settings.operator,
            self.settings.orchestrator,
        );
        self.settings.plan = message.mode.as_deref() == Some("plan");
        self.settings.operator = message.mode.as_deref() == Some("operator");
        self.settings.orchestrator = message.mode.as_deref() == Some("orchestrator");
        let composer_attachments = std::mem::take(&mut self.attachments);
        self.settings.attachments = message.attachments;
        let previous_prepared = self.settings.prepared_prompt.take();
        self.settings.prepared_prompt = message.prepared_prompt;
        self.settings.message_sender = message.sender;
        self.settings.message_access = message.access;
        let previous_internal = self.settings.internal_message;
        self.settings.internal_message = message.internal;
        self.launch_prompt(message.text, cx);
        self.settings.internal_message = previous_internal;
        self.settings.message_sender = None;
        self.settings.message_access = None;
        self.settings.prepared_prompt = previous_prepared;
        self.attachments = composer_attachments;
        self.settings.attachments.clear();
        (
            self.settings.plan,
            self.settings.operator,
            self.settings.orchestrator,
        ) = previous;
    }
    fn resume_queue(&mut self, cx: &mut Context<Self>) {
        if self.stopping {
            self.defer_history_action(|this, cx| this.resume_queue(cx), cx);
            return;
        }
        if self.busy || !self.follow_ups.state.paused || !self.unscheduled_follow_ups() {
            return;
        }
        // Resume the interrupted provider turn before releasing its outbox,
        // matching App.tsx's queueStatus = "resuming" continuation.
        self.follow_ups.resuming = true;
        self.launch_prompt("Continue from where you left off.".into(), cx);
        if !self.busy {
            self.follow_ups.resuming = false;
        }
        cx.notify();
    }
    fn edit_queued(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.follow_ups.sending.as_ref() == Some(&id) {
            return;
        }
        let Some(message) = self
            .follow_ups
            .state
            .messages
            .iter()
            .find(|message| message.id == id)
        else {
            return;
        };
        let text = message.text.clone();
        let input = cx.new(|cx| {
            let mut input = input::Input::queued_message(cx);
            input.set_text(text, cx);
            input
        });
        let submit = cx.subscribe_in(
            &input,
            window,
            |this, _, _: &input::Submitted, window, cx| this.finish_queue_edit(true, window, cx),
        );
        window.focus(&input.focus_handle(cx), cx);
        self.follow_ups.edit = Some(QueueEdit {
            id,
            input,
            _submit: submit,
        });
        cx.notify();
    }
    fn finish_queue_edit(&mut self, save: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(edit) = &self.follow_ups.edit else {
            return;
        };
        if edit.input.read(cx).is_composing() {
            return;
        }
        if save {
            let text = edit.input.read(cx).content.to_string();
            let prepared = self.completion.read(cx).prepare_prompt(&text);
            if let Some(message) = self
                .follow_ups
                .state
                .messages
                .iter_mut()
                .find(|m| m.id == edit.id)
            {
                if text.trim().is_empty() && message.attachments.is_empty() {
                    return;
                }
                message.replace_text(text, prepared);
                message.error = None;
            }
        }
        self.follow_ups.edit = None;
        window.focus(&self.input.focus_handle(cx), cx);
        if save {
            self.save_follow_ups(cx);
        } else {
            self.pump_follow_ups(cx);
        }
        cx.notify();
    }
    pub(super) fn message_queue(&self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let width = self.composer_anchor.get().map(|bounds| bounds.size.width);
        self.follow_ups.motion.retain(
            self.follow_ups
                .state
                .messages
                .iter()
                .map(|message| message.id.as_str()),
            !cx.reduce_motion() && width.is_some(),
        );
        if self.follow_ups.state.messages.is_empty() {
            return div().into_any_element();
        }
        let card_width = (width.unwrap_or_default() - px(16.)).max(px(0.));
        let row_width = (card_width - px(22.)).max(px(0.));
        let failed = self
            .follow_ups
            .state
            .messages
            .iter()
            .any(|m| m.error.is_some());
        let now = monocode_core::time::now_ms();
        let accent = accent_color();
        let amber: gpui::Hsla = gpui::rgb(0xffb900).into();
        let time_target = self
            .follow_ups
            .schedule
            .as_ref()
            .and_then(|open| match &open.target {
                super::schedule::Target::Queued(id) => Some(id.clone()),
                super::schedule::Target::Composer => None,
            });
        // Scheduled messages wait on their own; only the rest can be paused.
        let held = self.follow_ups.state.paused && self.unscheduled_follow_ups();
        let card = composer_shelf::card("message-queue-card", self.classic_layout)
            .when(held && !self.follow_ups.resuming, |d| d.child(
                div().h(px(28.)).flex().items_center().gap_2().border_b_1().border_color(content(0.1))
                    .child(icon("queue-pause", 14.))
                    .child(div().flex_1().min_w_0().truncate().child(if failed { "A message couldn't be sent" } else { "Queue paused because you interrupted" }))
                    .child(queue_button("queue-resume", if failed { "Retry queue" } else { "Resume queue" }, "queue-play").w_auto().px(px(6.)).gap(px(6.)).child(if failed { "Retry" } else { "Resume" }).on_click(cx.listener(|this, _, _, cx| this.resume_queue(cx))))
            ))
            .children(self.follow_ups.state.messages.iter().enumerate().map(|(index, message)| {
                let id = message.id.clone();
                let editing = self.follow_ups.edit.as_ref().filter(|edit| edit.id == id);
                let sending = self.follow_ups.sending.as_ref() == Some(&id);
                div().id(SharedString::from(format!("queued-{id}"))).role(Role::Group).aria_label(format!("Queued message: {}", message.label())).min_h(px(32.)).flex().items_center().gap(px(10.)).when(index > 0, |d| d.border_t_1().border_color(content(0.05)))
                    .child(match message.send_at {
                        Some(at) => icon("clock", 14.).text_color(if monocode_core::schedule::missed(at, now) { amber } else { accent }),
                        None => icon("queue-list", 14.).text_color(content(0.35)),
                    })
                    .map(|row| if let Some(edit) = editing {
                        row.child(div().flex_1().min_w_0().px(px(6.)).py(px(2.)).rounded_md().border_1().border_color(content(0.3)).bg(content(0.05)).on_action(cx.listener(|this, _: &crate::shell::DismissMenu, window, cx| { this.finish_queue_edit(false, window, cx); cx.stop_propagation(); })).child(edit.input.clone()))
                            .child(queue_button("queue-save", "Save queued message", "check").on_click(cx.listener(|this, _, window, cx| this.finish_queue_edit(true, window, cx))))
                            .child(queue_button("queue-cancel", "Cancel queued message edit", "close").on_click(cx.listener(|this, _, window, cx| this.finish_queue_edit(false, window, cx))))
                    } else {
                        let (steer, edit, remove) = (id.clone(), id.clone(), id);
                        let (retime, release) = (steer.clone(), steer.clone());
                        let anchored = time_target.as_deref() == Some(steer.as_str());
                        row.child(div().flex_1().min_w_0().py_1().child(div().id("queued-message-text").role(Role::Label).aria_label(message.label()).truncate().text_color(content(0.75)).child(message.label())).when_some(message.error.clone(), |d, error| d.child(div().id("queue-error").role(Role::Alert).text_color(gpui::rgb(0xf87171)).child(error))))
                            .when_some(message.send_at, |d, at| {
                                let missed = monocode_core::schedule::missed(at, now);
                                let label = if missed {
                                    format!("Missed · {}", monocode_core::schedule::short_now(at))
                                } else {
                                    format!("{} · {}", monocode_core::schedule::label_now(at), monocode_core::schedule::countdown(at, now))
                                };
                                let color = if missed { amber } else { accent };
                                d.child(div().id("queue-send-at").role(Role::Button).aria_label(format!("Scheduled for {label}. Change time")).relative().flex_shrink_0().h(px(24.)).px(px(6.)).rounded_md().flex().items_center().text_size(px(12.)).text_color(color).hover(|s| s.bg(content(0.08)))
                                    .when(anchored, |d| d.bg(content(0.08)).child(self.follow_ups.time_anchor.probe()))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .child(label)
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        let anchor = crate::popover::Anchor::Slot(this.follow_ups.time_anchor.clone());
                                        this.open_schedule(super::schedule::Target::Queued(retime.clone()), anchor, window, cx);
                                    })))
                                    .child(queue_button("queue-send-now", "Send scheduled message now", "queue-play").w_auto().px_2().gap(px(6.)).opacity(if sending { 0.4 } else { 1. }).child("Send now").on_click(cx.listener(move |this, _, _, cx| {
                                        if !sending {
                                            this.send_scheduled_now(&release, cx);
                                        }
                                    })))
                            })
                            .when(message.send_at.is_none() && self.turn_takes_steer(), |d| d.child(queue_button("queue-steer", "Steer queued message", "queue-steer").w_auto().px_2().gap(px(6.)).opacity(if sending { 0.4 } else { 1. }).child("Steer").on_click(cx.listener(move |this, _, _, cx| {
                                let can_steer = this.turn_takes_steer();
                                if !sending && let Some(message) = this.follow_ups.state.messages.iter_mut().find(|m| m.id == steer) {
                                    if (!message.can_steer() || !can_steer) && this.busy { return; }
                                    message.steer = can_steer;
                                    message.error = None;
                                    this.follow_ups.requested = Some(steer.clone());
                                    this.save_follow_ups(cx);
                                }
                            }))))
                            .child(queue_button("queue-edit", "Edit queued message", "pencil-edit").opacity(if sending { 0.4 } else { 1. }).on_click(cx.listener(move |this, _, window, cx| { if !sending { this.edit_queued(edit.clone(), window, cx); } })))
                            .child(queue_button("queue-remove", "Remove queued message", "trash").opacity(if sending { 0.4 } else { 1. }).on_click(cx.listener(move |this, _, _, cx| {
                                if !sending {
                                    this.follow_ups.state.messages.retain(|m| m.id != remove);
                                    this.follow_ups.continuations.retain(|id| id != &remove);
                                    if this.follow_ups.requested.as_ref() == Some(&remove) { this.follow_ups.requested = this.follow_ups.continuations.front().cloned(); }
                                    this.clear_empty_pause();
                                    this.save_follow_ups(cx);
                                }
                            })))
                    })
                    .map(|row| self.follow_ups.motion.row(&message.id, row, row_width, window))
            }));
        composer_shelf::shelf("message-queue")
            .child(self.follow_ups.motion.card(card, card_width, window))
            .into_any_element()
    }
}

fn queue_button(
    id: &'static str,
    label: &'static str,
    glyph: &'static str,
) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .debug_selector(move || id.into())
        .role(Role::Button)
        .aria_label(label)
        .size(px(24.))
        .flex_shrink_0()
        .rounded_md()
        .flex()
        .items_center()
        .justify_center()
        .text_color(content(0.5))
        .hover(|s| s.bg(content(0.08)).text_color(content(0.9)))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(icon(glyph, 14.))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{TestAppContext, WindowHandle};
    use monocode_core::store::Store;
    use std::sync::Mutex;

    fn conversation(cx: &mut TestAppContext) -> WindowHandle<Conversation> {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let summary = store.create("codex", "/tmp").unwrap();
        cx.update(|cx| {
            input::bind(cx);
            cx.set_global(crate::settings::Preferences {
                follow_up: "queue".into(),
                ..Default::default()
            });
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| {
                    let mut view = Conversation::new(summary, Arc::new(Mutex::new(store)), cx);
                    view.loaded = true;
                    view
                })
            })
            .unwrap()
        })
    }

    #[gpui::test]
    fn queue_entrances_slide_above_a_stationary_composer_for_the_first_and_later_messages(
        cx: &mut TestAppContext,
    ) {
        use std::time::Duration;
        let window = conversation(cx);
        cx.run_until_parked();
        window
            .update(cx, |view, _, cx| {
                view.summary.has_messages = true;
                view.busy = true;
                view.follow_ups.state.paused = true;
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();
        let bounds = |window: WindowHandle<Conversation>, cx: &mut TestAppContext| {
            window
                .update(cx, |view, window, _| {
                    let composer = window
                        .painted_quads()
                        .into_iter()
                        .find(|quad| {
                            (quad.corner_radii.top_left.0 / window.scale_factor() - 12.).abs() < 0.1
                                && quad.bounds.size.width.0 / window.scale_factor() > 300.
                        })
                        .expect("the composer surface must be painted");
                    (
                        f32::from(view.composer_anchor.get().unwrap().top()),
                        composer.bounds.top().0 / window.scale_factor(),
                    )
                })
                .unwrap()
        };
        let (mut queue_top, input_top) = bounds(window, cx);
        for (index, text) in ["First queued message", "A second queued message"]
            .into_iter()
            .enumerate()
        {
            window
                .update(cx, |view, _, cx| {
                    view.enqueue_follow_up(text.into(), None, cx);
                    view.follow_ups.motion.elapsed(Duration::ZERO);
                    cx.notify();
                })
                .unwrap();
            cx.refresh().unwrap();
            let (starting, composer) = bounds(window, cx);
            assert!(
                (composer - input_top).abs() < 1.,
                "the input must stay still"
            );
            assert!(
                (starting - queue_top).abs() < 8.,
                "the entrance starts behind the input"
            );

            window
                .update(cx, |view, _, cx| {
                    view.follow_ups.motion.elapsed(Duration::from_millis(40));
                    cx.notify();
                })
                .unwrap();
            cx.refresh().unwrap();
            let (middle, composer) = bounds(window, cx);
            assert!((composer - input_top).abs() < 1.);
            assert!(middle < starting - 5., "the queue must slide upward");

            window
                .update(cx, |view, _, cx| {
                    view.follow_ups.motion.elapsed(Duration::from_secs(1));
                    cx.notify();
                })
                .unwrap();
            cx.refresh().unwrap();
            let (settled, composer) = bounds(window, cx);
            assert!((composer - input_top).abs() < 1.);
            assert!(
                settled < middle - 5.,
                "the spring must settle into the full row height"
            );
            assert!(queue_top - settled >= if index == 0 { 60. } else { 30. });
            queue_top = settled;
        }
        cx.update(|cx| cx.set_reduce_motion(true));
        window
            .update(cx, |view, _, cx| {
                view.enqueue_follow_up("Reduced motion".into(), None, cx);
                cx.notify();
            })
            .unwrap();
        cx.refresh().unwrap();
        let (settled, composer) = bounds(window, cx);
        assert!((composer - input_top).abs() < 1.);
        assert!(
            queue_top - settled >= 30.,
            "Reduce Motion must reveal the full row immediately"
        );
    }

    #[gpui::test]
    fn submitted_modes_clear_after_queueing_and_do_not_leak_into_the_next_message(
        cx: &mut TestAppContext,
    ) {
        for mode in ["operator", "orchestrator", "plan"] {
            let window = conversation(cx);
            cx.run_until_parked();
            window
                .update(cx, |view, _, cx| {
                    view.busy = true;
                    view.follow_ups.state.paused = true;
                    view.toggle_mode(mode, cx);
                    let selected = view.input.read(cx).content.clone();
                    view.send(cx);
                    assert_eq!(
                        view.input.read(cx).content,
                        selected,
                        "an empty submission keeps its mode"
                    );
                    view.input
                        .update(cx, |i, cx| i.set_text(format!("/{mode} first message"), cx));
                    view.send(cx);
                    assert!(view.input.read(cx).content.is_empty());
                    assert!(
                        !view.settings.plan
                            && !view.settings.operator
                            && !view.settings.orchestrator
                    );
                    view.input
                        .update(cx, |i, cx| i.set_text("ordinary follow-up".into(), cx));
                    view.send(cx);
                    let messages = &view.follow_ups.state.messages;
                    assert_eq!(messages[0].mode.as_deref(), Some(mode));
                    assert_eq!(messages[0].text, "first message");
                    assert_eq!(messages[1].mode, None);
                    assert_eq!(messages[1].text, "ordinary follow-up");
                })
                .unwrap();
            cx.run_until_parked();
            window
                .update(cx, |view, _, _| {
                    let store = locked(&view.store).unwrap();
                    let saved = store.agent_settings(view.summary.id).unwrap().unwrap();
                    assert!(!saved.plan && !saved.operator && !saved.orchestrator);
                    let queue = store.follow_ups(view.summary.id).unwrap();
                    assert_eq!(queue.messages[0].mode.as_deref(), Some(mode));
                    assert_eq!(queue.messages[1].mode, None);
                })
                .unwrap();
        }
    }

    #[gpui::test]
    fn busy_sends_keep_their_order_attachments_and_edits_until_accepted(cx: &mut TestAppContext) {
        let window = conversation(cx);
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.controls = Some(controls);
                view.input
                    .update(cx, |i, cx| i.set_text("first".into(), cx));
                view.attachments.push("/tmp/image.png".into());
                view.send(cx);
                view.input
                    .update(cx, |i, cx| i.set_text("second".into(), cx));
                view.send(cx);
                assert!(view.input.read(cx).content.is_empty());
                assert_eq!(
                    view.follow_ups
                        .state
                        .messages
                        .iter()
                        .map(|m| m.text.as_str())
                        .collect::<Vec<_>>(),
                    ["first", "second"]
                );
            })
            .unwrap();
        cx.run_until_parked();
        assert!(received.try_recv().is_err());
        window
            .update(cx, |view, w, cx| {
                let id = view.follow_ups.state.messages[0].id.clone();
                view.edit_queued(id, w, cx);
                view.follow_ups
                    .edit
                    .as_ref()
                    .unwrap()
                    .input
                    .update(cx, |i, cx| i.set_text("edited 🙂\nwith detail".into(), cx));
                view.follow_ups.ready = true;
                view.follow_ups.state.messages[0].steer = true;
                view.pump_follow_ups(cx);
                assert!(
                    received.try_recv().is_err(),
                    "editing the head must block delivery"
                );
                view.finish_queue_edit(true, w, cx);
            })
            .unwrap();
        cx.run_until_parked();
        let control = received.try_recv().unwrap();
        let Decision::Steer(message) = control.decision else {
            panic!("expected steering");
        };
        assert_eq!(message.text, "edited 🙂\nwith detail");
        assert_eq!(
            message.attachments,
            [std::path::PathBuf::from("/tmp/image.png")]
        );
        window
            .update(cx, |view, _, cx| {
                assert_eq!(
                    view.follow_ups.state.messages.len(),
                    2,
                    "a write to the control channel is not an acceptance"
                );
                view.follow_up_delivered(&message.id, cx);
                assert_eq!(view.follow_ups.state.messages[0].text, "second");
                assert!(view.follow_ups.sending.is_none());
            })
            .unwrap();
    }

    #[gpui::test]
    fn stop_pauses_the_queue_and_retires_its_controls(cx: &mut TestAppContext) {
        let window = conversation(cx);
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.controls = Some(controls);
                view.input
                    .update(cx, |input, cx| input.set_text("keep this".into(), cx));
                view.send(cx);
                view.stop(cx);
                assert!(view.stopping);
                assert!(view.follow_ups.state.paused);
                assert!(!view.follow_ups.ready);
                assert!(view.controls.is_none());
                assert_eq!(view.follow_ups.state.messages[0].text, "keep this");
            })
            .unwrap();
        cx.run_until_parked();
        assert!(matches!(
            received.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Disconnected)
        ));
    }

    #[gpui::test]
    fn a_rejected_steer_keeps_its_text_for_retry(cx: &mut TestAppContext) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            });
        });
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.controls = Some(controls);
                view.follow_ups.ready = true;
                view.input
                    .update(cx, |input, cx| input.set_text("keep this".into(), cx));
                view.send(cx);
            })
            .unwrap();
        cx.run_until_parked();
        let id = received.try_recv().unwrap().id;
        window
            .update(cx, |view, _, cx| {
                view.fail_follow_up(&id, "Rejected by provider".into(), cx);
                assert!(view.follow_ups.state.paused);
                assert_eq!(view.follow_ups.state.messages[0].text, "keep this");
                assert_eq!(
                    view.follow_ups.state.messages[0].error.as_deref(),
                    Some("Rejected by provider")
                );
            })
            .unwrap();
    }

    fn alternate_send(cx: &mut TestAppContext, follow_up: &str, text: &str) -> bool {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = follow_up.into()
            })
        });
        window
            .update(cx, |view, window, cx| {
                view.busy = true;
                view.input
                    .update(cx, |input, cx| input.set_text(text.into(), cx));
                window.focus(&view.input.focus_handle(cx), cx);
            })
            .unwrap();
        cx.run_until_parked();
        let modifier = if cfg!(target_os = "macos") {
            "cmd"
        } else {
            "ctrl"
        };
        cx.simulate_keystrokes(window.into(), &format!("{modifier}-enter"));
        cx.run_until_parked();
        window
            .update(cx, |view, _, cx| {
                assert!(view.input.read(cx).content.is_empty());
                let messages = &view.follow_ups.state.messages;
                assert_eq!(messages.len(), 1);
                assert!(text.ends_with(messages[0].text.as_str()));
                messages[0].steer
            })
            .unwrap()
    }

    #[gpui::test]
    fn the_submit_icon_shows_whether_enter_steers_or_queues(cx: &mut TestAppContext) {
        let window = conversation(cx);
        let action = |cx: &mut TestAppContext, follow_up: &str, alternate: bool| {
            cx.update(|cx| {
                cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                    prefs.follow_up = follow_up.into()
                })
            });
            window
                .update(cx, |view, _, cx| view.follow_up_action(alternate, cx))
                .unwrap()
                .map(|(label, _)| label)
        };
        assert_eq!(action(cx, "steer", false), None, "idle sends start a turn");
        window.update(cx, |view, _, _| view.busy = true).unwrap();
        assert_eq!(action(cx, "steer", false), Some("Steer"));
        assert_eq!(action(cx, "steer", true), Some("Queue"));
        assert_eq!(action(cx, "queue", false), Some("Queue"));
        assert_eq!(action(cx, "queue", true), Some("Steer"));
        window
            .update(cx, |view, _, _| view.settings.plan = true)
            .unwrap();
        assert_eq!(
            action(cx, "queue", true),
            Some("Queue"),
            "modes always queue"
        );
    }

    #[gpui::test]
    fn alternate_steer_delivers_past_queued_message(cx: &mut TestAppContext) {
        let window = conversation(cx);
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.controls = Some(controls);
                view.follow_ups.ready = true;
                view.input
                    .update(cx, |input, cx| input.set_text("queued".into(), cx));
                view.send(cx);
                view.input
                    .update(cx, |input, cx| input.set_text("steering".into(), cx));
                view.send_follow_up(true, cx);
            })
            .unwrap();
        cx.run_until_parked();
        let control = received
            .try_recv()
            .expect("steering message must be delivered");
        let Decision::Steer(message) = control.decision else {
            panic!("expected steering")
        };
        assert_eq!(message.text, "steering");
        window
            .update(cx, |view, _, cx| {
                view.follow_up_delivered(&message.id, cx);
                assert_eq!(view.follow_ups.state.messages[0].text, "queued");
            })
            .unwrap();
    }

    #[gpui::test]
    fn plain_steer_delivers_past_queued_message(cx: &mut TestAppContext) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            })
        });
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.controls = Some(controls);
                view.follow_ups.ready = true;
                view.input
                    .update(cx, |input, cx| input.set_text("queued".into(), cx));
                view.send_follow_up(true, cx);
                view.input
                    .update(cx, |input, cx| input.set_text("steering".into(), cx));
                view.send(cx);
            })
            .unwrap();
        cx.run_until_parked();
        let control = received
            .try_recv()
            .expect("steering message must be delivered");
        let Decision::Steer(message) = control.decision else {
            panic!("expected steering")
        };
        assert_eq!(message.text, "steering");
        window
            .update(cx, |view, _, cx| {
                view.follow_up_delivered(&message.id, cx);
                assert_eq!(view.follow_ups.state.messages[0].text, "queued");
            })
            .unwrap();
    }

    #[gpui::test]
    fn modifier_click_inverts_both_follow_up_preferences(cx: &mut TestAppContext) {
        for (preference, expected) in [("steer", false), ("queue", true)] {
            let window = conversation(cx);
            cx.update(|cx| {
                cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                    prefs.follow_up = preference.into()
                })
            });
            window
                .update(cx, |view, _, cx| {
                    view.summary.has_messages = true;
                    view.busy = true;
                    view.input
                        .update(cx, |input, cx| input.set_text("message".into(), cx));
                    cx.notify();
                })
                .unwrap();
            let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
            visual.refresh().unwrap();
            let bounds = visual.debug_bounds("send-or-stop").unwrap();
            let modifiers = gpui::Modifiers {
                platform: cfg!(target_os = "macos"),
                control: !cfg!(target_os = "macos"),
                ..Default::default()
            };
            visual.simulate_click(bounds.center(), modifiers);
            visual.run_until_parked();
            window
                .update(visual, |view, _, _| {
                    assert_eq!(view.follow_ups.state.messages[0].steer, expected)
                })
                .unwrap();
        }
    }

    #[gpui::test]
    fn queue_commands_hold_the_message_even_when_follow_ups_steer(cx: &mut TestAppContext) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            })
        });
        window
            .update(cx, |view, _, cx| {
                view.summary.has_messages = true;
                view.busy = true;
                view.input.update(cx, |input, cx| {
                    input.set_text("/queue after this".into(), cx)
                });
                assert_eq!(
                    view.follow_up_action(false, cx),
                    Some(("Add to queue", "queue-list"))
                );
                view.send(cx);
                let messages = &view.follow_ups.state.messages;
                assert_eq!(messages.len(), 1);
                assert_eq!(messages[0].text, "after this");
                assert!(!messages[0].steer);
                view.input
                    .update(cx, |input, cx| input.set_text("change course".into(), cx));
                view.send(cx);
                assert!(view.follow_ups.state.messages[1].steer);
            })
            .unwrap();
    }

    #[gpui::test]
    fn cmd_enter_queues_when_follow_ups_steer(cx: &mut TestAppContext) {
        assert!(!alternate_send(cx, "steer", "after this turn"));
    }

    #[gpui::test]
    fn cmd_enter_steers_when_follow_ups_queue(cx: &mut TestAppContext) {
        assert!(alternate_send(cx, "queue", "change course"));
    }

    #[gpui::test]
    fn cmd_enter_cannot_steer_a_mode_turn(cx: &mut TestAppContext) {
        assert!(!alternate_send(cx, "queue", "/plan sketch it first"));
    }

    #[gpui::test]
    fn draft_commands_save_without_starting_an_agent_and_remove_restores_a_blank(
        cx: &mut TestAppContext,
    ) {
        let window = conversation(cx);
        window
            .update(cx, |view, _, cx| {
                view.input.update(cx, |i, cx| {
                    i.set_text(" /DRAFT Explore this later".into(), cx)
                });
                view.attachments.push("/tmp/note.txt".into());
                view.send(cx);
                assert!(!view.busy);
                assert!(view.summary.has_messages);
                assert!(
                    view.transcript.read(cx).source_rows().is_empty(),
                    "saved drafts must never enter provider history"
                );
                assert_eq!(
                    view.follow_ups.state.draft.as_ref().unwrap().text,
                    "Explore this later"
                );
                assert!(view.input.read(cx).content.is_empty());
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |view, _, cx| {
                let saved = locked(&view.store)
                    .unwrap()
                    .follow_ups(view.summary.id)
                    .unwrap();
                assert_eq!(
                    saved.draft.unwrap().attachments,
                    [std::path::PathBuf::from("/tmp/note.txt")]
                );
                view.input
                    .update(cx, |i, cx| i.set_text("my next message".into(), cx));
                view.draft_action(false, cx);
                assert!(!view.summary.has_messages);
                assert_eq!(view.input.read(cx).content, "my next message");
            })
            .unwrap();
        cx.run_until_parked();
        window
            .update(cx, |view, _, _| {
                assert!(!locked(&view.store).unwrap().sessions().unwrap()[0].has_messages);
            })
            .unwrap();
    }

    #[gpui::test]
    fn sending_a_saved_draft_preserves_the_new_composer(cx: &mut TestAppContext) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            })
        });
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.input
                    .update(cx, |i, cx| i.set_text("/draft send later".into(), cx));
                view.send(cx);
                view.busy = true;
                view.follow_ups.ready = true;
                view.controls = Some(controls);
                view.input
                    .update(cx, |i, cx| i.set_text("keep typing".into(), cx));
                view.attachments.push("/tmp/new-file.txt".into());
                view.draft_action(true, cx);
            })
            .unwrap();
        cx.run_until_parked();
        let control = received.try_recv().unwrap();
        let Decision::Steer(message) = control.decision else {
            panic!("expected saved draft");
        };
        assert_eq!(message.text, "send later");
        assert!(message.attachments.is_empty());
        window
            .update(cx, |view, _, cx| {
                assert_eq!(view.input.read(cx).content, "keep typing");
                assert_eq!(
                    view.attachments,
                    [std::path::PathBuf::from("/tmp/new-file.txt")]
                );
                assert!(view.follow_ups.state.draft.is_none());
            })
            .unwrap();
    }

    #[gpui::test]
    fn draft_action_gates_steer_by_turn_takes_steer(cx: &mut TestAppContext) {
        for (provider, expected_steer) in [("codex", true), ("antigravity", true), ("grok", false)]
        {
            let window = conversation(cx);
            cx.update(|cx| {
                cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                    prefs.follow_up = "steer".into()
                })
            });
            window
                .update(cx, |view, _, cx| {
                    view.summary.provider = provider.into();
                    view.input
                        .update(cx, |i, cx| i.set_text("/draft send later".into(), cx));
                    view.send(cx);
                    view.busy = true;
                    view.follow_ups.state.paused = true;
                    assert_eq!(view.turn_takes_steer(), expected_steer);
                    view.draft_action(true, cx);
                    assert_eq!(view.follow_ups.state.messages.len(), 1);
                    assert_eq!(view.follow_ups.state.messages[0].steer, expected_steer);
                })
                .unwrap();
        }
    }

    #[gpui::test]
    fn message_queue_steer_button_and_enqueue_follow_remote_steer_providers(
        cx: &mut TestAppContext,
    ) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            });
            cx.set_reduce_motion(true);
        });
        window
            .update(cx, |view, _, cx| {
                view.summary.cwd = "remote://remote-test/home/me/project".into();
                view.summary.has_messages = true;
                view.remote_state.online = true;
                view.busy = true;
                view.follow_ups.state.paused = true;
                assert!(
                    !view.turn_takes_steer(),
                    "remote codex must not steer without host capability and steerProviders"
                );
                view.input
                    .update(cx, |i, cx| i.set_text("queued remote follow-up".into(), cx));
                assert_eq!(
                    view.follow_up_action(false, cx),
                    Some(("Queue", "queue-list"))
                );
                view.send(cx);
                assert_eq!(view.follow_ups.state.messages.len(), 1);
                assert!(!view.follow_ups.state.messages[0].steer);
                cx.notify();
            })
            .unwrap();
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();
        assert!(
            visual.debug_bounds("queue-edit").is_some(),
            "queued message row must be rendered"
        );
        assert!(
            visual.debug_bounds("queue-steer").is_none(),
            "Steer button must stay hidden when host lacks sessions.steer"
        );

        // Capability alone without this provider in steer_providers still hides Steer.
        window
            .update(visual, |view, _, cx| {
                view.remote_state
                    .capabilities
                    .insert("sessions.steer".into());
                view.remote_state.steer_providers.insert("claude".into());
                assert!(!view.turn_takes_steer());
                cx.notify();
            })
            .unwrap();
        visual.refresh().unwrap();
        assert!(
            visual.debug_bounds("queue-steer").is_none(),
            "Steer button must stay hidden when codex is absent from steer_providers"
        );

        // Adding codex to steer_providers reveals Steer and lets it mark the queued message.
        window
            .update(visual, |view, _, cx| {
                view.remote_state.steer_providers.insert("codex".into());
                assert!(view.turn_takes_steer());
                assert_eq!(
                    view.follow_up_action(false, cx),
                    Some(("Steer", "queue-steer"))
                );
                cx.notify();
            })
            .unwrap();
        visual.refresh().unwrap();
        let steer_bounds = visual
            .debug_bounds("queue-steer")
            .expect("Steer button must appear when host steers codex");
        visual.simulate_click(steer_bounds.center(), Default::default());
        visual.run_until_parked();
        window
            .update(visual, |view, _, _| {
                let message = &view.follow_ups.state.messages[0];
                assert!(message.steer);
                assert_eq!(
                    view.follow_ups.requested.as_deref(),
                    Some(message.id.as_str())
                );
            })
            .unwrap();

        // Remote Antigravity and a locally non-steerable provider (grok) follow host steer_providers.
        for provider in ["antigravity", "grok"] {
            window
                .update(visual, |view, _, cx| {
                    view.summary.provider = provider.into();
                    assert!(!view.turn_takes_steer());
                    cx.notify();
                })
                .unwrap();
            visual.refresh().unwrap();
            assert!(
                visual.debug_bounds("queue-steer").is_none(),
                "Steer button must stay hidden for remote {provider} when unlisted"
            );

            window
                .update(visual, |view, _, cx| {
                    view.remote_state.steer_providers.insert(provider.into());
                    assert!(view.turn_takes_steer());
                    cx.notify();
                })
                .unwrap();
            visual.refresh().unwrap();
            assert!(
                visual.debug_bounds("queue-steer").is_some(),
                "Steer button must show for remote {provider} when host lists it"
            );
        }
    }

    #[gpui::test]
    fn driven_message_returns_steer_or_queued_from_turn_takes_steer(cx: &mut TestAppContext) {
        let window = conversation(cx);
        window
            .update(cx, |view, _, cx| {
                view.busy = true;
                view.follow_ups.state.paused = true;

                // Local steerable provider (codex): steer=true steers, steer=false queues.
                assert!(view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("steer local".into(), true, None, None, cx),
                    Ok(agents::Delivery::Steer)
                );
                assert!(view.follow_ups.state.messages.last().unwrap().steer);
                assert_eq!(
                    view.driven_message("queue local".into(), false, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                // Local steerable provider (antigravity): steer=true steers, steer=false queues.
                view.summary.provider = "antigravity".into();
                assert!(view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("steer local antigravity".into(), true, None, None, cx),
                    Ok(agents::Delivery::Steer)
                );
                assert!(view.follow_ups.state.messages.last().unwrap().steer);
                assert_eq!(
                    view.driven_message("queue local antigravity".into(), false, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                // Local non-steerable provider (grok): always queues.
                view.summary.provider = "grok".into();
                assert!(!view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("local grok".into(), true, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                // Remote codex: queues unless host advertises sessions.steer + codex.
                view.summary.provider = "codex".into();
                view.summary.cwd = "remote://remote-test/home/me/project".into();
                assert!(!view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("remote no cap".into(), true, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                view.remote_state
                    .capabilities
                    .insert("sessions.steer".into());
                assert!(!view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("remote unlisted".into(), true, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                view.remote_state.steer_providers.insert("codex".into());
                assert!(view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("remote codex steer".into(), true, None, None, cx),
                    Ok(agents::Delivery::Steer)
                );
                assert!(view.follow_ups.state.messages.last().unwrap().steer);

                // Remote antigravity follows steer_providers rather than local Kind::can_steer().
                view.summary.provider = "antigravity".into();
                assert!(!view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("remote antigravity queued".into(), true, None, None, cx),
                    Ok(agents::Delivery::Queued)
                );
                assert!(!view.follow_ups.state.messages.last().unwrap().steer);

                view.remote_state
                    .steer_providers
                    .insert("antigravity".into());
                assert!(view.turn_takes_steer());
                assert_eq!(
                    view.driven_message("remote antigravity steer".into(), true, None, None, cx),
                    Ok(agents::Delivery::Steer)
                );
                assert!(view.follow_ups.state.messages.last().unwrap().steer);
            })
            .unwrap();
    }

    #[gpui::test]
    fn emptying_a_paused_queue_clears_pause_so_future_steers_deliver_automatically(
        cx: &mut TestAppContext,
    ) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            });
            cx.set_reduce_motion(true);
        });
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.summary.provider = "antigravity".into();
                view.summary.has_messages = true;
                view.busy = true;
                view.input
                    .update(cx, |i, cx| i.set_text("interrupted steer".into(), cx));
                view.send(cx);
                view.stop(cx);
                assert!(view.follow_ups.state.paused);
                // Delivering the only paused message clears the pause.
                let id = view.follow_ups.state.messages[0].id.clone();
                view.follow_up_delivered(&id, cx);
                assert!(!view.follow_ups.state.paused);
                assert!(view.follow_ups.state.messages.is_empty());

                // A later mid-turn message now auto-steers without pressing Steer.
                view.stopping = false;
                view.busy = true;
                view.follow_ups.ready = true;
                view.controls = Some(controls);
                view.input
                    .update(cx, |i, cx| i.set_text("auto steer now".into(), cx));
                view.send(cx);
            })
            .unwrap();
        cx.run_until_parked();
        let control = received
            .try_recv()
            .expect("mid-turn message must auto-steer once the paused queue emptied");
        let Decision::Steer(message) = control.decision else {
            panic!("expected steering");
        };
        assert_eq!(message.text, "auto steer now");

        // Removing the last paused message via trash also clears pause, while
        // removing one of two keeps the remaining message paused.
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "queue".into()
            });
            cx.set_reduce_motion(true);
        });
        window
            .update(cx, |view, _, cx| {
                view.summary.provider = "antigravity".into();
                view.summary.has_messages = true;
                view.busy = true;
                view.input
                    .update(cx, |i, cx| i.set_text("first held".into(), cx));
                view.send(cx);
                view.input
                    .update(cx, |i, cx| i.set_text("second held".into(), cx));
                view.send(cx);
                view.stop(cx);
                assert!(view.follow_ups.state.paused);
                cx.notify();
            })
            .unwrap();
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();
        let remove_bounds = visual
            .debug_bounds("queue-remove")
            .expect("remove button must be rendered");
        visual.simulate_click(remove_bounds.center(), Default::default());
        visual.run_until_parked();
        window
            .update(visual, |view, _, _| {
                assert_eq!(view.follow_ups.state.messages.len(), 1);
                assert!(
                    view.follow_ups.state.paused,
                    "pause must stay while another unscheduled message remains"
                );
            })
            .unwrap();
        visual.refresh().unwrap();
        let remove_bounds = visual
            .debug_bounds("queue-remove")
            .expect("remove button must still be rendered for the last row");
        visual.simulate_click(remove_bounds.center(), Default::default());
        visual.run_until_parked();
        window
            .update(visual, |view, _, _| {
                assert!(view.follow_ups.state.messages.is_empty());
                assert!(
                    !view.follow_ups.state.paused,
                    "removing the last paused message must clear pause"
                );
            })
            .unwrap();
    }

    #[gpui::test]
    fn plain_enter_steers_past_a_paused_queue_while_keeping_older_messages_held(
        cx: &mut TestAppContext,
    ) {
        let window = conversation(cx);
        cx.update(|cx| {
            cx.update_global::<crate::settings::Preferences, _>(|prefs, _| {
                prefs.follow_up = "steer".into()
            });
        });
        let (controls, received) = std::sync::mpsc::channel();
        window
            .update(cx, |view, _, cx| {
                view.summary.provider = "antigravity".into();
                view.busy = true;
                view.input
                    .update(cx, |i, cx| i.set_text("older paused steer".into(), cx));
                view.send(cx);
                view.stop(cx);
                assert!(view.follow_ups.state.paused);

                // Starting a new busy turn must not auto-send the older paused message.
                view.stopping = false;
                view.busy = true;
                view.follow_ups.ready = true;
                view.controls = Some(controls);
                view.pump_follow_ups(cx);
            })
            .unwrap();
        cx.run_until_parked();
        assert!(
            received.try_recv().is_err(),
            "older paused message must stay held"
        );

        // Fresh plain-Enter steers deliver in FIFO order right past the paused message.
        window
            .update(cx, |view, _, cx| {
                view.input
                    .update(cx, |i, cx| i.set_text("redirect one".into(), cx));
                view.send(cx);
                view.input
                    .update(cx, |i, cx| i.set_text("redirect two".into(), cx));
                view.send(cx);
            })
            .unwrap();
        cx.run_until_parked();
        let first = match received
            .try_recv()
            .expect("first fresh steer must dispatch immediately")
            .decision
        {
            Decision::Steer(message) => message,
            _ => panic!("expected steer"),
        };
        assert_eq!(first.text, "redirect one");
        assert!(
            received.try_recv().is_err(),
            "second steer waits until the first is accepted"
        );

        window
            .update(cx, |view, _, cx| {
                view.follow_up_delivered(&first.id, cx);
                assert!(view.follow_ups.state.paused);
            })
            .unwrap();
        cx.run_until_parked();
        let second = match received
            .try_recv()
            .expect("second fresh steer must dispatch next")
            .decision
        {
            Decision::Steer(message) => message,
            _ => panic!("expected steer"),
        };
        assert_eq!(second.text, "redirect two");

        window
            .update(cx, |view, _, cx| {
                view.follow_up_delivered(&second.id, cx);
                assert!(view.follow_ups.state.paused);
                assert_eq!(view.follow_ups.state.messages.len(), 1);
                assert_eq!(view.follow_ups.state.messages[0].text, "older paused steer");
            })
            .unwrap();
        cx.run_until_parked();
        assert!(
            received.try_recv().is_err(),
            "older paused message must still remain held after fresh steers finish"
        );

        // An open blocking question card still holds plain-Enter steers even when paused.
        window
            .update(cx, |view, _, cx| {
                let card = cx.new(|cx| {
                    crate::questions::QuestionCard::new(
                        monocode_core::agent::Question {
                            id: "q1".into(),
                            title: "Choose".into(),
                            auto_resolve_at: None,
                            items: vec![monocode_core::agent::QuestionItem {
                                id: "item".into(),
                                prompt: "Which?".into(),
                                multiple: false,
                                allow_custom: false,
                                options: vec![],
                            }],
                        },
                        cx,
                    )
                });
                view.questions.push_back((card, Vec::new()));
                view.input
                    .update(cx, |i, cx| i.set_text("blocked by question".into(), cx));
                view.send(cx);
            })
            .unwrap();
        cx.run_until_parked();
        assert!(
            received.try_recv().is_err(),
            "plain-Enter steer must not bypass a blocking question card"
        );
    }

    #[gpui::test]
    fn launch_prompt_clears_stale_pause_only_when_no_unscheduled_messages_wait(
        cx: &mut TestAppContext,
    ) {
        let window = conversation(cx);
        window
            .update(cx, |view, _, cx| {
                view.summary.provider = "fixture".into();
                view.follow_ups.state.paused = true;
                view.launch_prompt("fresh turn".into(), cx);
                assert!(
                    !view.follow_ups.state.paused,
                    "stale pause on an empty queue must clear when starting a fresh turn"
                );
            })
            .unwrap();

        let window = conversation(cx);
        window
            .update(cx, |view, _, cx| {
                view.summary.provider = "fixture".into();
                let held = view.message("keep paused".into(), Vec::new(), None, cx);
                view.follow_ups.state.messages.push(held);
                view.follow_ups.state.paused = true;
                view.launch_prompt("fresh turn with held queue".into(), cx);
                assert!(
                    view.follow_ups.state.paused,
                    "pause must stay when older unscheduled messages remain in the queue"
                );
            })
            .unwrap();
    }
}
