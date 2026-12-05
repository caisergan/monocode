//! ProjectMascot / SubagentMascot: the React transcript's two-frame pixel faces.
use crate::{
    project_settings::{MASCOT_BEAT, REST_SPRITES, paint_mascot},
    theme::content,
};
use gpui::{AnyElement, Hsla, SharedString, canvas, div, prelude::*, px, rgb};
use monocode_core::tool::{ToolState, tasks::RunState};

/// A 12px sprite centered in the same 14px icon slot as the React row.
/// Activity is independent of state: a pending run can already have settled.
pub(super) fn subagent_mascot(name: &str, state: &ToolState, active: bool) -> AnyElement {
    let color = match state {
        ToolState::Failed | ToolState::Cancelled => rgb(0xf87171).into(),
        ToolState::Running => content(0.70),
        ToolState::Completed => content(0.45),
    };
    div()
        .size(px(14.))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .text_color(color)
        .child(project_mascot(name, active, 12.))
        .into_any_element()
}

/// SubagentFace: the run's face, hopping while it works, faded once it stopped.
pub(crate) fn subagent_face(name: &str, state: RunState, side: f32) -> AnyElement {
    let color: Hsla = match state {
        RunState::Failed => rgb(0xf87171).into(),
        RunState::Running => content(0.75),
        RunState::Done | RunState::Stopped => content(0.40),
    };
    div()
        .size(px(side))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .text_color(color)
        .child(project_mascot(name, state == RunState::Running, side))
        .into_any_element()
}

fn project_mascot(name: &str, active: bool, side: f32) -> AnyElement {
    // JavaScript charCodeAt iterates UTF-16 code units, rather than UTF-8 bytes
    // or Unicode scalars. Wrapping u32 arithmetic mirrors `>>> 0` exactly.
    let hash = name.encode_utf16().fold(0u32, |hash, ch| {
        hash.wrapping_mul(131).wrapping_add(u32::from(ch))
    });
    let index = hash as usize % REST_SPRITES.len();
    let slot = div().size(px(side)).flex_shrink_0();
    if active {
        // Two poses, so the low clock rate is plenty. Reduced motion holds
        // the first pose and stops asking for frames.
        crate::pulse::looping(
            SharedString::from(format!("subagent-mascot-{name}")),
            MASCOT_BEAT,
            crate::pulse::Rate::Low,
            move |phase| slot.child(sprite(index, phase >= 0.5)),
        )
        .into_any_element()
    } else {
        slot.child(sprite(index, false)).into_any_element()
    }
}

fn sprite(index: usize, talk: bool) -> AnyElement {
    canvas(
        |_, window, _| window.text_style().color,
        move |bounds, color, window, _| {
            paint_mascot(bounds, index, talk, color, window);
        },
    )
    .size_full()
    .into_any_element()
}
