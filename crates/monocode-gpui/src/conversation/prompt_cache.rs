//! PromptCacheWarning: once a chat's prompt cache lapses, an amber mark beside
//! Send explains what the next message costs, and sending asks first. Where
//! the lapse is only estimated (Antigravity), the mark hedges and Send does
//! not ask.
use super::*;
use monocode_core::prompt_cache;

#[derive(Default)]
pub(super) struct PromptCacheWarning {
    hovered: bool,
    /// A send waits on "Send anyway"; it carries that send's Cmd/Ctrl flip.
    pub(super) confirming: Option<bool>,
    /// The next send was confirmed and skips the question once.
    confirmed: bool,
    /// The user turned the question off for this chat. In memory only.
    skipped: bool,
    /// The confirm's "Don't ask again for this chat" box.
    skip_checked: bool,
    anchor: AnchorSlot,
    /// The mark and Send together, which the confirm opens against.
    pub(super) send_area: AnchorSlot,
    /// Repaints when the cache lapses: its moment and the waiting task.
    timer: Option<(u64, gpui::Task<()>)>,
}

impl Conversation {
    /// The lapsed cache the next message would re-read, if it is worth saying.
    fn expired_prompt_cache(&self, cx: &gpui::App) -> Option<prompt_cache::State> {
        if self.busy || self.stopping {
            return None;
        }
        let state = prompt_cache::state(&self.transcript.read(cx).turns, &self.summary.provider)?;
        (state.expired(monocode_core::time::now_ms())
            && prompt_cache::worth_warning(self.context.map(|usage| usage.used)))
        .then_some(state)
    }
    /// Whether this send stops to ask first; a confirmed send passes once.
    pub(super) fn confirms_expired_cache(&mut self, cx: &gpui::App) -> bool {
        if std::mem::take(&mut self.prompt_cache.confirmed) {
            return false;
        }
        !self.prompt_cache.skipped
            && cx
                .try_global::<crate::settings::Preferences>()
                .is_none_or(|prefs| prefs.confirm_expired_cache_send)
            && (self.input.read(cx).has_message_text() || !self.attachments.is_empty())
            && !self.draft_active(cx)
            && self
                .expired_prompt_cache(cx)
                .is_some_and(|state| !state.estimated)
    }
    /// Answers the open question; the checkbox only counts for a send.
    pub(super) fn answer_cache_confirm(&mut self, send: bool, cx: &mut Context<Self>) {
        let Some(invert) = self.prompt_cache.confirming.take() else {
            return;
        };
        let skip = std::mem::take(&mut self.prompt_cache.skip_checked);
        self.prompt_cache.skipped |= send && skip;
        if send {
            self.prompt_cache.confirmed = true;
            self.send_follow_up(invert, cx);
        }
        cx.notify();
    }
    /// Repaint when the cache lapses, so the mark appears without input.
    fn schedule_cache_mark(&mut self, cx: &mut Context<Self>) {
        let Some(state) =
            prompt_cache::state(&self.transcript.read(cx).turns, &self.summary.provider)
        else {
            return;
        };
        let at = state.warn_at();
        let now = monocode_core::time::now_ms();
        if at <= now
            || self
                .prompt_cache
                .timer
                .as_ref()
                .is_some_and(|(due, _)| *due == at)
        {
            return;
        }
        let delay = std::time::Duration::from_millis(at - now);
        let task = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(delay).await;
            let _ = this.update(cx, |_, cx| cx.notify());
        });
        self.prompt_cache.timer = Some((at, task));
    }
    pub(super) fn prompt_cache_mark(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.schedule_cache_mark(cx);
        let Some(state) = self.expired_prompt_cache(cx) else {
            self.prompt_cache.confirming = None;
            return None;
        };
        let (headline, detail, consequence) = state.tooltip(
            monocode_core::time::now_ms(),
            self.context.map(|usage| usage.used),
        );
        let hovered = self.prompt_cache.hovered && self.prompt_cache.confirming.is_none();
        let amber = tint(AMBER_400, 1.);
        Some(
            div()
                .id("prompt-cache-mark")
                .debug_selector(|| "prompt-cache-mark".into())
                .role(Role::Image)
                .aria_label(format!("{headline}. {detail} {consequence}"))
                .flex_shrink_0()
                .size(px(26.))
                .flex()
                .items_center()
                .justify_center()
                .child(self.prompt_cache.anchor.probe())
                .child(icon("alert-circle", 14.).text_color(amber))
                .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                    this.prompt_cache.hovered = *hovered;
                    cx.notify();
                }))
                .when(hovered, |d| {
                    d.child(
                        popover(
                            "prompt-cache-tooltip",
                            Anchor::Slot(self.prompt_cache.anchor.clone()),
                        )
                        .side(Side::Top)
                        .align(Align::End)
                        .width(288.)
                        .allow_outside_press()
                        .child(
                            div()
                                .px(px(10.))
                                .py(px(6.))
                                .text_size(px(11.))
                                .line_height(px(16.))
                                .text_color(content(0.5))
                                .child(div().text_size(px(12.)).text_color(amber).child(headline))
                                .child(div().mt(px(2.)).child(detail))
                                .child(div().mt_1().child(consequence)),
                        ),
                    )
                })
                .into_any_element(),
        )
    }
    /// PromptCacheSendConfirm: asks before a send re-reads the whole context.
    /// Enter sends anyway; Escape or a press outside cancels.
    pub(super) fn prompt_cache_confirm(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.prompt_cache.confirming?;
        let state = self
            .expired_prompt_cache(cx)
            .filter(|state| !state.estimated)?;
        let (_, detail, consequence) = state.tooltip(
            monocode_core::time::now_ms(),
            self.context.map(|usage| usage.used),
        );
        let skip = self.prompt_cache.skip_checked;
        let accent = crate::theme::accent_color();
        let this = cx.entity().downgrade();
        Some(
            popover(
                "prompt-cache-confirm",
                Anchor::Slot(self.prompt_cache.send_area.clone()),
            )
            .side(Side::Top)
            .align(Align::End)
            .width(300.)
            .padding(12.)
            .on_dismiss(move |_, cx| {
                let _ = this.update(cx, |this, cx| this.answer_cache_confirm(false, cx));
            })
            .child(
                div()
                    .id("prompt-cache-confirm")
                    .debug_selector(|| "prompt-cache-confirm".into())
                    .role(Role::AlertDialog)
                    .aria_label("Prompt cache expired")
                    .flex()
                    .flex_col()
                    .gap_2()
                    .text_size(px(12.))
                    .line_height(px(16.))
                    .text_color(content(1.))
                    .child(
                        div()
                            .child(
                                div()
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .child("Re-read the whole chat?"),
                            )
                            .child(
                                div()
                                    .mt_1()
                                    .text_size(px(11.))
                                    .text_color(content(0.55))
                                    .child(format!("{detail} {consequence}")),
                            ),
                    )
                    .child(
                        div()
                            .id("prompt-cache-skip")
                            .debug_selector(|| "prompt-cache-skip".into())
                            .role(Role::CheckBox)
                            .aria_label("Don't ask again for this chat")
                            .aria_toggled(skip.into())
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_size(px(11.))
                            .text_color(content(0.7))
                            .child(
                                div()
                                    .size(px(13.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .rounded(px(3.))
                                    .border_1()
                                    .map(|d| {
                                        if skip {
                                            d.bg(accent)
                                                .border_color(accent)
                                                .child(icon("check", 10.).text_color(gpui::white()))
                                        } else {
                                            d.border_color(content(0.35))
                                        }
                                    }),
                            )
                            .child("Don't ask again for this chat")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.prompt_cache.skip_checked ^= true;
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(
                                div()
                                    .id("prompt-cache-cancel")
                                    .role(Role::Button)
                                    .cursor_pointer()
                                    .rounded(px(6.))
                                    .px(px(10.))
                                    .py_1()
                                    .hover(|s| s.bg(content(0.08)))
                                    .child("Cancel")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.answer_cache_confirm(false, cx)
                                    })),
                            )
                            .child(
                                div()
                                    .id("prompt-cache-send")
                                    .debug_selector(|| "prompt-cache-send".into())
                                    .role(Role::Button)
                                    .cursor_pointer()
                                    .rounded(px(6.))
                                    .px(px(10.))
                                    .py_1()
                                    .border_1()
                                    .border_color(tint(AMBER_400, 1.))
                                    .bg(tint(AMBER_500, 0.2))
                                    .hover(|s| s.bg(tint(AMBER_500, 0.3)))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(tint(AMBER_400, 1.))
                                    .child("Send anyway")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.answer_cache_confirm(true, cx)
                                    })),
                            ),
                    ),
            )
            .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use monocode_core::agent::{TurnInfo, TurnMetrics};

    #[gpui::test]
    fn the_footer_says_how_fast_the_latest_measured_turn_wrote(cx: &mut gpui::TestAppContext) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("hermes", "/tmp").unwrap();
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|cx| Conversation::new(summary, store.clone(), cx))
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        assert!(
            visual.debug_bounds("turn-speed").is_none(),
            "nothing measured yet"
        );
        let turn = |output_tokens, duration_ms| TurnInfo {
            duration_ms,
            metrics: Some(TurnMetrics {
                output_tokens,
                ..Default::default()
            }),
            ..Default::default()
        };
        window
            .update(visual, |v, _, cx| {
                v.loaded = true;
                v.transcript.update(cx, |t, _| {
                    t.turns.insert(1, turn(9_000, 10_000));
                    t.turns.insert(5, turn(600, 20_000));
                });
                // The latest prompt's own figure: 600 tokens in 20 s.
                assert_eq!(
                    v.speed_read_out(cx),
                    Some((30., live_speed::SpeedState::Finished))
                );
                cx.notify();
            })
            .unwrap();
        visual.run_until_parked();
        assert!(visual.debug_bounds("turn-speed").is_some());
        // A later prompt with no clock has no figure, and an older prompt's
        // is not shown in its place.
        window
            .update(visual, |v, _, cx| {
                v.transcript.update(cx, |t, _| {
                    t.turns.insert(12, turn(50, 0));
                });
                assert_eq!(v.speed_read_out(cx), None);
                cx.notify();
            })
            .unwrap();
        visual.run_until_parked();
        assert!(visual.debug_bounds("turn-speed").is_none());
    }

    #[gpui::test]
    fn an_expired_claude_cache_asks_before_sending_and_can_be_skipped(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store).unwrap().create("claude", "/tmp").unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        let hour_ago = monocode_core::time::now_ms() - 3_700_000;
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.summary.has_messages = true;
            v.context = Some(monocode_core::context::Usage {
                used: 84_000,
                window: Some(200_000),
            });
            v.transcript.update(cx, |t, _| {
                t.turns.insert(
                    1,
                    TurnInfo {
                        completed_at: Some(hour_ago),
                        metrics: Some(TurnMetrics {
                            input_tokens: 10,
                            cache_read_tokens: 80_000,
                            cache_ttl_seconds: Some(3600),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                );
            });
            assert!(v.expired_prompt_cache(cx).is_some());
            v.input
                .update(cx, |i, cx| i.set_text("next question".into(), cx));
            assert!(v.confirms_expired_cache(cx));
            v.prompt_cache.confirming = Some(false);
            // Cancel keeps the message.
            v.answer_cache_confirm(false, cx);
            assert_eq!(v.input.read(cx).content.as_ref(), "next question");
            assert!(v.confirms_expired_cache(cx));
            // A ticked box only counts when the message is sent.
            v.prompt_cache.confirming = Some(false);
            v.prompt_cache.skip_checked = true;
            v.answer_cache_confirm(false, cx);
            assert!(v.confirms_expired_cache(cx));
            // "Don't ask again for this chat" stops asking.
            v.prompt_cache.skipped = true;
            assert!(!v.confirms_expired_cache(cx));
            // A small context is not worth a warning.
            v.prompt_cache.skipped = false;
            v.context = Some(monocode_core::context::Usage {
                used: 12_000,
                window: Some(200_000),
            });
            assert!(!v.confirms_expired_cache(cx));
        });
    }
    #[gpui::test]
    fn an_idle_antigravity_chat_marks_a_maybe_lapsed_cache_without_asking(
        cx: &mut gpui::TestAppContext,
    ) {
        let store = Arc::new(std::sync::Mutex::new(
            monocode_core::store::Store::open(Path::new(":memory:")).unwrap(),
        ));
        let summary = locked(&store)
            .unwrap()
            .create("antigravity", "/tmp")
            .unwrap();
        let view = cx.new(|cx| Conversation::new(summary, store.clone(), cx));
        let idle = monocode_core::time::now_ms() - prompt_cache::GEMINI_IDLE_SECONDS * 1000;
        view.update(cx, |v, cx| {
            v.loaded = true;
            v.summary.has_messages = true;
            v.context = Some(monocode_core::context::Usage {
                used: 132_000,
                window: Some(1_048_576),
            });
            v.transcript.update(cx, |t, _| {
                t.turns.insert(
                    1,
                    TurnInfo {
                        completed_at: Some(idle),
                        // agy names no cache lifetime.
                        metrics: Some(TurnMetrics {
                            input_tokens: 2_185,
                            cache_read_tokens: 129_818,
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                );
            });
            let state = v.expired_prompt_cache(cx).expect("the mark shows");
            assert!(state.estimated);
            v.input
                .update(cx, |i, cx| i.set_text("next question".into(), cx));
            assert!(
                !v.confirms_expired_cache(cx),
                "an estimate does not block Send"
            );
            v.prompt_cache.confirming = Some(false);
            assert!(v.prompt_cache_confirm(cx).is_none());
        });
    }
}
