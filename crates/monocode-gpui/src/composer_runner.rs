//! A single cached canvas above the transcript and composer, below sheets and
//! deferred menus. Canvas has no GPUI hitbox, focus handle or event listeners.
use crate::{
    composer_snow::ComposerSnow,
    popover::AnchorSlot,
    pulse,
    superhero::{self, Filter, Obstacle, Patrol, Stage},
    transcript::TranscriptView,
};
use gpui::{Bounds, ContentMask, Context, Entity, Pixels, Render, Window, canvas, prelude::*};

pub(crate) struct Runner {
    rim: AnchorSlot,
    transcript: Entity<TranscriptView>,
    snow: Option<Entity<ComposerSnow>>,
    patrol: Patrol,
    last_tick: Option<u64>,
    visibility: Option<gpui::Subscription>,
}

impl Runner {
    pub fn new(
        rim: AnchorSlot,
        transcript: Entity<TranscriptView>,
        filter: Filter,
        seed: usize,
    ) -> Self {
        Self {
            rim,
            transcript,
            snow: None,
            patrol: Patrol::new(filter, seed, false, false),
            last_tick: None,
            visibility: None,
        }
    }

    pub fn configure(
        &mut self,
        busy: bool,
        filter: Filter,
        snow: Option<Entity<ComposerSnow>>,
        cx: &mut Context<Self>,
    ) {
        if self.patrol.configure(filter, busy, snow.is_some()) || self.snow != snow {
            self.snow = snow;
            cx.notify();
        }
    }
}

fn stage(
    bounds: Bounds<Pixels>,
    rim: Bounds<Pixels>,
    button: Option<Bounds<Pixels>>,
) -> Option<Stage> {
    let width = rim.size.width.as_f32();
    let height = (rim.top() - bounds.top()).as_f32();
    if width < 96. || height < 48. || bounds.size.width.as_f32() < 96. {
        return None;
    }
    let obstacle = button
        .filter(|b| {
            b.right() > rim.left()
                && b.left() < rim.right()
                && (rim.top() - b.bottom()).as_f32() <= 48.
                && (b.top() - rim.top()).as_f32() <= 12.
        })
        .map(|b| Obstacle {
            left: (b.left() - rim.left()).as_f32(),
            right: (b.right() - rim.left()).as_f32(),
            height: (rim.top() - b.top()).as_f32().max(28.),
        });
    Some(Stage {
        left: (bounds.left() - rim.left()).as_f32(),
        right: (bounds.right() - rim.left()).as_f32(),
        width,
        height,
        obstacle,
    })
}

impl Render for Runner {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // A hidden cached view has no clock lease to wake it on return.
        self.visibility.get_or_insert_with(|| {
            cx.observe_window_visibility(window, |this, _, _, cx| {
                this.last_tick = None;
                cx.notify_paint();
            })
        });
        let frame = if self.patrol.active() && window.is_visible() && !cx.reduce_motion() {
            // Extra transcript renders between clock ticks can't advance the
            // patrol twice. Bound catch-up after waking a hidden tab.
            let tick = (pulse::elapsed(cx).as_secs_f64() * 30.) as u64;
            let steps = self
                .last_tick
                .replace(tick)
                .map_or(1, |old| tick.saturating_sub(old).min(3));
            let frame = self.patrol.step(steps as f32 / 30.);
            if self.patrol.active() {
                pulse::request(pulse::Rate::Smooth, window, cx);
            }
            frame
        } else {
            self.last_tick = None;
            None
        };
        let rim = self.rim.clone();
        let transcript = self.transcript.clone();
        let snow = self.snow.clone();
        canvas(
            |_, _, _| {},
            move |bounds, _, window, cx| {
                let (Some(frame), Some(rim)) = (frame, rim.get()) else {
                    return;
                };
                if !window.is_visible() || cx.reduce_motion() {
                    return;
                }
                let Some(stage) = stage(bounds, rim, transcript.read(cx).jump_bounds()) else {
                    return;
                };
                window.with_content_mask(Some(ContentMask { bounds }), |window| {
                    superhero::paint(
                        frame,
                        stage,
                        rim.origin,
                        snow.as_ref().map(|s| s.read(cx)),
                        window,
                    );
                });
            },
        )
        .size_full()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px, size};

    #[test]
    fn button_and_wide_pane_share_composer_coordinates() {
        let rect = |x, y, w, h| Bounds::new(point(px(x), px(y)), size(px(w), px(h)));
        let pane = rect(200., 50., 1800., 800.);
        let rim = rect(760., 610., 680., 90.);
        let stage = stage(pane, rim, Some(rect(1080., 568., 40., 32.))).unwrap();
        assert_eq!(
            (stage.left, stage.right, stage.height),
            (-560., 1240., 560.)
        );
        let obstacle = stage.obstacle.unwrap();
        assert_eq!(
            (obstacle.left, obstacle.right, obstacle.height),
            (320., 360., 42.)
        );
    }
}
