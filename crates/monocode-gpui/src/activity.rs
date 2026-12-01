//! Direct presentation port of AgentTranscript's ActivityPhaseGroup and PhaseStep.
use gpui::{
    AnyElement, App, Bounds, ContentMask, Element, ElementId, GlobalElementId, InspectorElementId,
    LayoutId, Pixels, StyledText, Window, point, prelude::*,
};
use monocode_core::tool::{ToolCall, ToolState};
use std::collections::HashSet;

/// Shade a fixed glyph layout. Animated StyledText highlights change font-run
/// boundaries (and kerning/ligatures) as neighboring colors become equal.
pub(crate) fn shimmer(text: String, elapsed: f32) -> AnyElement {
    Shimmer {
        text: StyledText::new(text),
        elapsed,
    }
    .into_any_element()
}

struct Shimmer {
    text: StyledText,
    elapsed: f32,
}
impl IntoElement for Shimmer {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}
impl Element for Shimmer {
    type RequestLayoutState = ();
    type PrepaintState = ();
    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }
    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        self.text.request_layout(None, None, window, cx)
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) {
        // The sweep repaints its whole transcript, so it runs at 15fps.
        crate::pulse::request(crate::pulse::Rate::Half, window, cx);
        self.text.prepaint(None, None, bounds, state, window, cx);
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) {
        let layout = self.text.layout();
        let line_height = layout.line_height();
        // Both callers use a single truncated line; retain StyledText's layout
        // so overflow, font fallback and the plain-text geometry stay identical.
        let lines = layout.line_layouts();
        window.paint_layer(bounds, |window| {
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                for wrapped in &lines {
                    let line = &wrapped.unwrapped_layout;
                    let baseline = (line_height - line.ascent - line.descent) / 2. + line.ascent;
                    let width = f32::from(line.width).max(1.);
                    let center = -0.25 + (self.elapsed / 1.6).fract() * 1.5;
                    for run in &line.runs {
                        for glyph in &run.glyphs {
                            let x = f32::from(glyph.position.x + line.font_size * 0.25) / width;
                            let sweep = (1. - (x - center).abs() / (2. / 7.)).max(0.);
                            let origin = bounds.origin
                                + point(glyph.position.x, baseline + glyph.position.y);
                            if glyph.is_emoji {
                                let _ = window.paint_emoji(
                                    origin,
                                    run.font_id,
                                    glyph.id,
                                    line.font_size,
                                );
                            } else {
                                let _ = window.paint_glyph(
                                    origin,
                                    run.font_id,
                                    glyph.id,
                                    line.font_size,
                                    crate::theme::content(0.4 + 0.6 * sweep),
                                );
                            }
                        }
                    }
                }
            });
        });
    }
}

/// A work icon by name. `monocode` is the app's own logo, for its tools.
pub(crate) fn glyph(name: &'static str, side: f32) -> gpui::Div {
    if name == "monocode" {
        return gpui::div()
            .size(gpui::px(side))
            .flex_shrink_0()
            .child(gpui::img("monocode.png").size(gpui::px(side)));
    }
    gpui::div()
        .size(gpui::px(side))
        .flex_shrink_0()
        .child(crate::theme::icon(name, side))
}
fn parse_ascii_digits(value: &str) -> Option<usize> {
    (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
        .then(|| value.parse::<usize>().ok())
        .flatten()
}

fn parse_hash_line_location(fragment: &str) -> Option<(usize, usize)> {
    let rest = fragment.strip_prefix('L')?;
    if let Some((start, end)) = rest.split_once('-') {
        let line = parse_ascii_digits(start)?;
        let end = end.strip_prefix('L').unwrap_or(end);
        parse_ascii_digits(end)?;
        return Some((line.max(1), 1));
    }
    if let Some((line, col)) = rest.split_once('C').or_else(|| rest.split_once(':')) {
        let line = parse_ascii_digits(line)?;
        let col = parse_ascii_digits(col.strip_prefix('C').unwrap_or(col))?;
        return Some((line.max(1), col.max(1)));
    }
    let line = parse_ascii_digits(rest)?;
    Some((line.max(1), 1))
}

fn parse_colon_range_or_line(part: &str) -> Option<usize> {
    if let Some(rest) = part.strip_prefix('L') {
        if let Some((start, end)) = rest.split_once('-') {
            let line = parse_ascii_digits(start)?;
            let end = end.strip_prefix('L').unwrap_or(end);
            parse_ascii_digits(end)?;
            return Some(line.max(1));
        }
        return parse_ascii_digits(rest).map(|line| line.max(1));
    }
    if let Some((start, end)) = part.split_once('-') {
        let line = parse_ascii_digits(start)?;
        parse_ascii_digits(end)?;
        return Some(line.max(1));
    }
    parse_ascii_digits(part).map(|line| line.max(1))
}

fn parse_colon_line(part: &str) -> Option<usize> {
    parse_ascii_digits(part.strip_prefix('L').unwrap_or(part)).map(|line| line.max(1))
}

/// True when the portion after `:` is a line/range/column location suffix such as
/// `42`, `42:1`, `10-20`, `L42`, `L10-L20`, `L10-20`, `L42:5`, or `L42:C5`.
pub(crate) fn is_colon_location_suffix(rest: &str) -> bool {
    if parse_colon_range_or_line(rest).is_some() {
        return true;
    }
    if let Some((line, col)) = rest.split_once(':') {
        let col = if line.starts_with('L') {
            col.strip_prefix('C').unwrap_or(col)
        } else {
            col
        };
        return parse_colon_line(line).is_some() && parse_ascii_digits(col).is_some();
    }
    false
}

/// Split a file path/URL into its path without trailing location suffixes and
/// an optional one-based `(line, column)` location.
/// Recognizes `#L10`, `#L10-L20`, `#L10-20`, `#L10C4`, `#section`, `:10`,
/// `:10:4`, `:10-20`, `:L10`, `:L10-L20`, `:L10-20`, `:L10:4`, and `:L10:C4`.
pub(crate) fn split_file_location(path: &str) -> (&str, Option<(usize, usize)>) {
    let mut path = path.strip_prefix("file://").unwrap_or(path);
    let mut location = None;
    if let Some(hash) = path.rfind('#')
        && !path[..hash].is_empty()
        && !path[..hash].ends_with(['/', '\\'])
    {
        location = parse_hash_line_location(&path[hash + 1..]);
        path = &path[..hash];
    }
    if let Some((prefix, last)) = path.rsplit_once(':')
        && !prefix.is_empty()
    {
        if let Some(col_digits) = last.strip_prefix('C').and_then(parse_ascii_digits) {
            if let Some((file, line)) = prefix.rsplit_once(':')
                && !file.is_empty()
                && line.starts_with('L')
                && let Some(line) = parse_colon_line(line)
            {
                return (file, location.or(Some((line, col_digits.max(1)))));
            }
        } else if let Some(last_digits) = parse_ascii_digits(last) {
            if let Some((file, line)) = prefix.rsplit_once(':')
                && !file.is_empty()
                && let Some(line) = parse_colon_line(line)
            {
                return (file, location.or(Some((line, last_digits.max(1)))));
            }
            return (prefix, location.or(Some((last_digits.max(1), 1))));
        } else if let Some(line) = parse_colon_range_or_line(last) {
            return (prefix, location.or(Some((line, 1))));
        }
    }
    (path, location)
}

/// Strip a trailing `:line`, `:line:col`, `:line-line`, `:Lline`,
/// `:Lline-Lline`, `:Lline:Ccol`, or `#...` location suffix so
/// `file_icon_name` sees the real filename and extension.
pub(crate) fn strip_file_location(path: &str) -> &str {
    split_file_location(path).0
}

pub(crate) fn file_icon_filename(path: &str) -> std::borrow::Cow<'_, str> {
    let path = strip_file_location(path).trim_end_matches(['/', '\\']);
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    if !name.contains('%') {
        return std::borrow::Cow::Borrowed(name);
    }
    let bytes = name.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%'
            && at + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[at + 1..at + 3])
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            decoded.push(byte);
            at += 3;
        } else {
            decoded.push(bytes[at]);
            at += 1;
        }
    }
    std::borrow::Cow::Owned(String::from_utf8_lossy(&decoded).into_owned())
}

pub(crate) fn file_icon(path: &str, side: f32) -> AnyElement {
    let name = file_icon_filename(path);
    crate::file_icons::file_type_icon(&name, false, false, side)
}
pub(crate) fn summary(tools: &[ToolCall], live: bool) -> (String, &'static str) {
    let mut order = Vec::new();
    let mut reads = HashSet::new();
    let mut edits = HashSet::new();
    let mut searches = 0;
    let mut read_calls = 0;
    let mut edit_calls = 0;
    let mut commands = 0;
    let mut agents = 0;
    let mut failed_agents = 0;
    let mut others = 0;
    let mut charts = 0;
    let mut chart_steps = 0;
    let mut current = "think";
    for tool in tools {
        let (action, target) = tool.summary();
        let visual = tool.visual_step();
        let kind = match action.as_str() {
            _ if visual.is_some() => "visual",
            "Read" | "List" | "Search" | "Find" => "research",
            "Edit" | "Write" => "edit",
            "Run" => "run",
            "Agent" => "agent",
            _ => "other",
        };
        if !order.contains(&kind) {
            order.push(kind);
        }
        if live {
            current = kind;
        }
        if let Some(step) = visual {
            chart_steps += 1;
            if step == monocode_core::tool::VisualStep::Show {
                charts += 1;
            }
            continue;
        }
        match action.as_str() {
            "Read" => {
                read_calls += 1;
                reads.insert(target);
            }
            "Edit" | "Write" => {
                edit_calls += 1;
                edits.insert(target);
            }
            "Search" | "Find" | "List" => searches += 1,
            "Run" => commands += 1,
            "Agent" => {
                agents += 1;
                if matches!(tool.state, ToolState::Failed | ToolState::Cancelled) {
                    failed_agents += 1;
                }
            }
            _ => others += 1,
        }
    }
    if failed_agents > 0 {
        return (
            if failed_agents == 1 {
                "Subagent failed".into()
            } else {
                format!("{failed_agents} subagents failed")
            },
            "bot",
        );
    }
    let file_label = |paths: &HashSet<String>| {
        if paths.len() == 1 {
            paths
                .iter()
                .next()
                .unwrap()
                .rsplit('/')
                .next()
                .unwrap_or("")
                .to_owned()
        } else {
            format!("{} files", paths.len())
        }
    };
    let title = order
        .iter()
        .map(|kind| {
            let live = *kind == current;
            match *kind {
                "research" if searches > 0 && !reads.is_empty() => if live {
                    "Exploring the project"
                } else {
                    "Explored the project"
                }
                .into(),
                "research" if !reads.is_empty() => format!(
                    "{} {}",
                    if live { "Reading" } else { "Read" },
                    file_label(&reads)
                ),
                "research" => if live {
                    "Searching the project"
                } else {
                    "Searched the project"
                }
                .into(),
                "edit" => format!(
                    "{} {}",
                    if live { "Editing" } else { "Edited" },
                    file_label(&edits)
                ),
                "run" => format!(
                    "{} {}",
                    if live { "Running" } else { "Ran" },
                    if commands == 1 {
                        "a command".into()
                    } else {
                        format!("{commands} commands")
                    }
                ),
                "visual" if charts == 0 => if live {
                    "Planning a chart"
                } else {
                    "Planned a chart"
                }
                .into(),
                "visual" => format!(
                    "{} {}",
                    if live { "Drawing" } else { "Drew" },
                    if charts == 1 {
                        "a chart".into()
                    } else {
                        format!("{charts} charts")
                    }
                ),
                "agent" => format!(
                    "{} {}",
                    if live { "Running" } else { "Ran" },
                    if agents == 1 {
                        "a subagent".into()
                    } else {
                        format!("{agents} subagents")
                    }
                ),
                _ => format!(
                    "{} {}",
                    if live { "Running" } else { "Ran" },
                    if others == 1 {
                        "a tool".into()
                    } else {
                        format!("{others} tools")
                    }
                ),
            }
        })
        .collect::<Vec<String>>()
        .join(" · ");
    // React breaks equal call counts towards edit, run, agent, then research.
    let mut dominant = "terminal";
    let mut most = 0;
    for (count, icon) in [
        (edit_calls, "pencil-line"),
        (commands, "terminal"),
        (agents, "bot"),
        (read_calls + searches, "search"),
        (others, "terminal"),
        (chart_steps, "monocode"),
    ] {
        if count > most {
            most = count;
            dominant = icon;
        }
    }
    (title, dominant)
}
/// CSS .zen-phase-step: left 6px spine, 8px quarter curve, 20px content inset.
pub(crate) fn rail(last: bool) -> impl IntoElement {
    rail_branch(last, true)
}
pub(crate) fn rail_branch(last: bool, branch: bool) -> impl IntoElement {
    rail_branch_at(last, branch, 0.)
}
/// The same rail for a step whose content sits `offset` lower, as the
/// sidebar's `.orchestration-tree-step` does with its 2px padding.
pub(crate) fn rail_branch_at(last: bool, branch: bool, offset: f32) -> impl IntoElement {
    let color = crate::theme::rail_color();
    gpui::div()
        .absolute()
        .top_0()
        .left(gpui::px(6.))
        .w(gpui::px(9.))
        .h_full()
        .child(
            gpui::div()
                .absolute()
                .top_0()
                .left_0()
                .w(gpui::px(1.))
                .map(|d| {
                    if last {
                        d.h(gpui::px(7. + offset))
                    } else {
                        d.h_full()
                    }
                })
                .bg(color),
        )
        .when(branch, |d| {
            d.child(
                gpui::svg()
                    .path("tool-branch")
                    .absolute()
                    .left_0()
                    .top(gpui::px(6. + offset))
                    .size(gpui::px(9.))
                    .text_color(color),
            )
        })
}

#[cfg(test)]
mod shimmer_tests {
    use super::*;
    use gpui::{Context, Render, TestAppContext, canvas, div, px};
    use std::{cell::RefCell, rc::Rc};

    struct Preview {
        elapsed: f32,
        geometry: Rc<RefCell<Option<(Pixels, String)>>>,
    }
    impl Render for Preview {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let elapsed = self.elapsed;
            let geometry = self.geometry.clone();
            div()
                .text_size(px(14.))
                .line_height(px(20.))
                .truncate()
                .child(
                    canvas(
                        move |_, window, cx| {
                            let text = "GPT-6.1-Sol working for 29s · office AV café 漢字";
                            let shimmer = Shimmer {
                                text: StyledText::new(text),
                                elapsed,
                            };
                            let layout = shimmer.text.layout().clone();
                            let mut shimmer = shimmer.into_any_element();
                            let available = gpui::size(
                                gpui::AvailableSpace::Definite(px(220.)),
                                gpui::AvailableSpace::MinContent,
                            );
                            let measured = shimmer.layout_as_root(available, window, cx);
                            let plain = StyledText::new(text);
                            let plain_layout = plain.layout().clone();
                            let plain = plain
                                .into_any_element()
                                .layout_as_root(available, window, cx);
                            assert_eq!(measured, plain);
                            let glyphs = |layout: &gpui::TextLayout| {
                                layout
                                    .line_layouts()
                                    .iter()
                                    .map(|line| format!("{:?}", line.unwrapped_layout.runs))
                                    .collect::<String>()
                            };
                            assert_eq!(glyphs(&layout), glyphs(&plain_layout));
                            *geometry.borrow_mut() = Some((measured.width, glyphs(&layout)));
                        },
                        |_, _, _, _| {},
                    )
                    .w_full()
                    .h(px(20.)),
                )
        }
    }
    #[gpui::test]
    fn sweep_preserves_plain_text_kerning_ligatures_and_glyph_positions(cx: &mut TestAppContext) {
        let geometry = Rc::new(RefCell::new(None));
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| Preview {
                    elapsed: 0.,
                    geometry: geometry.clone(),
                })
            })
            .unwrap()
        });
        let mut first = None;
        for elapsed in [0., 0.2, 0.6, 1., 1.59, 1.6] {
            window
                .update(cx, |view, _, cx| {
                    view.elapsed = elapsed;
                    cx.notify();
                })
                .unwrap();
            cx.refresh().unwrap();
            cx.run_until_parked();
            let current = geometry.borrow().clone().expect("shimmer was measured");
            if let Some(first) = &first {
                assert_eq!(first, &current);
            } else {
                first = Some(current);
            }
        }
    }

    #[test]
    fn file_icon_filename_strips_file_scheme_and_locations() {
        assert_eq!(
            file_icon_filename("file:///Users/me/repo/src/follow_up.rs#L10-L20"),
            "follow_up.rs"
        );
        assert_eq!(
            crate::file_icons::file_icon_name(&file_icon_filename(
                "file:///Users/me/repo/src/follow_up.rs#L10-L20"
            )),
            "rust"
        );
        assert_eq!(
            file_icon_filename("/Users/me/repo/src/follow_up.rs:42:1"),
            "follow_up.rs"
        );
        assert_eq!(file_icon_filename("src/follow_up.rs:42"), "follow_up.rs");
        assert_eq!(file_icon_filename("follow_up.rs:10-20"), "follow_up.rs");
        assert_eq!(
            file_icon_filename("file:///Users/me/my%20file.rs#L3"),
            "my file.rs"
        );
        assert_eq!(
            file_icon_filename("README.md#installation"),
            "README.md"
        );
        assert_eq!(file_icon_filename("/tmp/#autosave.rs"), "#autosave.rs");
        assert_eq!(file_icon_filename("C:\\repo\\main.rs:12:4"), "main.rs");
        assert_eq!(
            file_icon_filename("outcomes.py:L1337-L1372"),
            "outcomes.py"
        );
        assert_eq!(
            crate::file_icons::file_icon_name(&file_icon_filename(
                "shared/database.py:L7376-L7436"
            )),
            "python"
        );
        assert_eq!(
            file_icon_filename("docs/research/trade-failure-2026-10/README.md:L36"),
            "README.md"
        );
        assert_eq!(file_icon_filename("main.rs:L42:C5"), "main.rs");
        assert_eq!(file_icon_filename("main.rs:L42:5"), "main.rs");
        assert_eq!(
            split_file_location("outcomes.py:L1337-L1372"),
            ("outcomes.py", Some((1337, 1)))
        );
        assert_eq!(
            split_file_location("docs/README.md:L36"),
            ("docs/README.md", Some((36, 1)))
        );
        assert_eq!(
            split_file_location("main.rs:L42:C5"),
            ("main.rs", Some((42, 5)))
        );
        assert_eq!(
            split_file_location("main.rs:10-20"),
            ("main.rs", Some((10, 1)))
        );
        assert_eq!(
            split_file_location("roadmap:L415"),
            ("roadmap", Some((415, 1)))
        );
        assert_eq!(
            split_file_location("v2.1:L42"),
            ("v2.1", Some((42, 1)))
        );
        assert!(is_colon_location_suffix("L1337-L1372"));
        assert!(is_colon_location_suffix("L36"));
        assert!(is_colon_location_suffix("L42:C5"));
        assert!(is_colon_location_suffix("10-20"));
        assert!(!is_colon_location_suffix("C5"));
    }
}
