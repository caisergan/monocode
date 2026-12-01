//! GPUI port of AgentMarkdown.tsx and its .agent-markdown CSS.
mod cache;
pub(crate) mod mermaid;
mod search;
use crate::markdown_model::{Block, InlineRun, TableAlign};
use crate::syntax::HighlightedDocument;
use crate::theme::*;
use crate::transcript::selection::TextSelection;
pub(crate) use cache::{PreparedRow, RenderCache};
use gpui::Window;
use gpui::{
    AnyElement, App, ClickEvent, Div, FontStyle, FontWeight, HighlightStyle, InteractiveText,
    MouseButton, Pixels, Point, Role, SharedString, StrikethroughStyle, StyledText, div,
    prelude::*, px, rgb,
};
pub(crate) use search::{mark_row, mark_styles, row_text};

#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = markdown, no_json)]
pub(crate) struct LinkMenu {
    pub url: String,
    pub position: Point<Pixels>,
}

pub(crate) fn link_menu(url: &str, position: Point<Pixels>, window: &mut Window, cx: &mut App) {
    window.dispatch_action(
        Box::new(LinkMenu {
            url: url.into(),
            position,
        }),
        cx,
    );
}

fn activate_link(event: &ClickEvent, selection: Option<&TextSelection>) -> bool {
    event.click_count() == 1
        && !event.modifiers().shift
        && !selection.is_some_and(TextSelection::has_selection)
}
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    ops::Range,
    sync::Arc,
    time::Instant,
};

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Tone {
    Normal,
    Work,
    Reasoning,
}
impl Tone {
    fn prose(self) -> f32 {
        match self {
            Self::Normal => 0.78,
            Self::Work => 0.65,
            Self::Reasoning => 0.48,
        }
    }
    fn strong(self) -> f32 {
        match self {
            Self::Normal => 1.,
            Self::Work => 0.8,
            Self::Reasoning => 0.62,
        }
    }
}
const PART_BYTES: usize = 2048;
pub(crate) const PART_LINES: usize = 24;

#[derive(Clone, PartialEq)]
pub(crate) struct Fence {
    pub code: SharedString,
    pub language: String,
    pub label: String,
    pub path: Option<String>,
    pub start_line: usize,
    pub numbered: bool,
    pub lines: Vec<Range<usize>>,
    pub key: u64,
}
impl Fence {
    fn new(info: &str, code: &str) -> Self {
        let mut words = info.split_whitespace();
        let first = words.next().unwrap_or("");
        let mut language = first.to_owned();
        let mut label = first.to_owned();
        let mut path = None;
        let mut start_line = 1;
        let citation: Vec<_> = first.splitn(3, ':').collect();
        if citation.len() == 3
            && let (Ok(start), Ok(_)) = (citation[0].parse::<usize>(), citation[1].parse::<usize>())
        {
            start_line = start;
            label = citation[2].into();
            path = Some(label.clone());
            language = citation[2].rsplit('.').next().unwrap_or("").into();
        } else if first.contains('/') || first.contains('\\') {
            language = first.rsplit('.').next().unwrap_or("").into();
            path = Some(first.to_owned());
        }

        // Match parseCodeFence: language, optional path/title and startLine.
        for word in words {
            if let Some(value) = word.strip_prefix("startLine=") {
                start_line = value.parse().unwrap_or(1);
            } else if let Some(value) = word
                .strip_prefix("title=")
                .or_else(|| word.strip_prefix("file="))
            {
                label = value.trim_matches(['\'', '"']).to_owned();
                path = Some(label.clone());
            } else if word.contains('/') || word.contains('.') {
                label = word.trim_matches(['\'', '"']).to_owned();
                path = Some(label.clone());
            }
        }
        if matches!(language.as_str(), "" | "text" | "plaintext" | "txt") {
            language = "text".into();
        }
        let mut hash = DefaultHasher::new();
        language.hash(&mut hash);
        code.hash(&mut hash);
        let mut at = 0;
        let mut lines = Vec::new();
        for line in code.split_inclusive('\n') {
            let end = at + line.trim_end_matches(['\n', '\r']).len();
            lines.push(at..end);
            at += line.len();
        }
        if lines.is_empty() {
            lines.push(0..0);
        }
        Self {
            code: code.to_owned().into(),
            language,
            label,
            path,
            start_line,
            numbered: !info.contains("noLineNumbers"),
            lines,
            key: hash.finish(),
        }
    }
}

#[derive(Clone, PartialEq)]
pub(crate) enum Part {
    Text {
        runs: Vec<InlineRun>,
        heading: u8,
    },
    Code {
        fence: Arc<Fence>,
        lines: Range<usize>,
    },
    Mermaid {
        fence: Arc<Fence>,
    },
    Table {
        cells: Vec<Vec<Vec<InlineRun>>>,
        columns: Arc<[f32]>,
        align: Vec<TableAlign>,
        chunk: usize,
        header: bool,
        last: bool,
    },
    Rule,
    Math(String),
    Visual {
        id: String,
        caption: String,
    },
}
#[derive(Clone, PartialEq)]
pub(crate) struct MarkdownRow {
    pub part: Part,
    pub indent: usize,
    pub quote: usize,
    pub marker: Option<String>,
    pub gap: f32,
    pub word_start: usize,
}

pub(crate) fn rows(block: &Block) -> Vec<MarkdownRow> {
    let mut rows = Vec::new();
    flatten(block, 0, 0, None, &mut rows);
    rows
}

/// Flattens a block without splitting code fences or tables into virtualization chunks,
/// for document views that lay out each block as a single container.
pub(crate) fn rows_unsplit(block: &Block) -> Vec<MarkdownRow> {
    let mut out: Vec<MarkdownRow> = Vec::new();
    for row in rows(block) {
        if let Some(previous) = out.last_mut() {
            match (&mut previous.part, &row.part) {
                (
                    Part::Code {
                        fence: prev_fence,
                        lines: prev_lines,
                    },
                    Part::Code { fence, lines },
                ) if Arc::ptr_eq(prev_fence, fence) && prev_lines.end == lines.start => {
                    prev_lines.end = lines.end;
                    continue;
                }
                (
                    Part::Table {
                        cells: prev_cells,
                        columns: prev_columns,
                        last: prev_last,
                        ..
                    },
                    Part::Table {
                        cells,
                        columns,
                        header: false,
                        last,
                        ..
                    },
                ) if Arc::ptr_eq(prev_columns, columns) => {
                    prev_cells.extend(cells.iter().cloned());
                    *prev_last = *last;
                    continue;
                }
                _ => {}
            }
        }
        out.push(row);
    }
    out
}
fn flatten(
    block: &Block,
    indent: usize,
    quote: usize,
    marker: Option<String>,
    out: &mut Vec<MarkdownRow>,
) {
    let first = out.len();
    let mut add = |part, gap| {
        out.push(MarkdownRow {
            part,
            indent,
            quote,
            marker: None,
            gap,
            word_start: 0,
        })
    };
    match block {
        Block::Paragraph { runs } | Block::Heading { runs, .. } => {
            let heading = match block {
                Block::Heading { level, .. } => *level,
                _ => 0,
            };
            for (ix, runs) in split_runs(runs).into_iter().enumerate() {
                add(
                    Part::Text { runs, heading },
                    if ix == 0 {
                        if heading > 0 { 24. } else { 16. }
                    } else {
                        0.
                    },
                );
            }
        }
        Block::CodeBlock { language, code } => {
            let fence = Arc::new(Fence::new(language.as_deref().unwrap_or(""), code));
            if fence.language.eq_ignore_ascii_case("mermaid") {
                add(Part::Mermaid { fence }, 16.);
            } else {
                for at in (0..fence.lines.len()).step_by(PART_LINES) {
                    add(
                        Part::Code {
                            fence: fence.clone(),
                            lines: at..(at + PART_LINES).min(fence.lines.len()),
                        },
                        if at == 0 { 16. } else { 0. },
                    );
                }
            }
        }
        Block::List {
            ordered_start,
            items,
        } => {
            for (ix, children) in items.iter().enumerate() {
                let start = out.len();
                let bullet =
                    ordered_start.map_or_else(|| "•".into(), |n| format!("{}.", n + ix as u64));
                for child in children {
                    flatten(child, indent + 1, quote, None, out);
                }
                if let Some(row) = out.get_mut(start) {
                    row.marker = Some(bullet);
                    row.gap = if ix == 0 { 8. } else { 4. };
                }
            }
        }
        Block::BlockQuote { children } => {
            for child in children {
                flatten(child, indent, quote + 1, None, out);
            }
        }
        Block::Table {
            header,
            rows,
            align,
        } => {
            let all: Vec<_> = std::iter::once(header.clone())
                .chain(rows.iter().cloned())
                .collect();
            let columns = table_column_widths(&all);
            for (ix, cells) in all.chunks(PART_LINES).enumerate() {
                add(
                    Part::Table {
                        cells: cells.to_vec(),
                        columns: columns.clone(),
                        align: align.clone(),
                        chunk: ix,
                        header: ix == 0,
                        last: (ix + 1) * PART_LINES >= all.len(),
                    },
                    if ix == 0 { 16. } else { 0. },
                );
            }
        }
        Block::Rule => add(Part::Rule, 24.),
        Block::Math { tex } => add(Part::Math(tex.clone()), 16.),
        Block::Visual { id, caption } => add(
            Part::Visual {
                id: id.clone(),
                caption: caption.clone(),
            },
            16.,
        ),
    }
    if let Some(row) = out.get_mut(first)
        && marker.is_some()
    {
        row.marker = marker;
    }
}

fn table_column_widths(rows: &[Vec<Vec<InlineRun>>]) -> Arc<[f32]> {
    let count = rows.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let mut widths = vec![160_f32; count];
    // These are preferred flex widths, not fixed cell widths. Sample the whole
    // table once so virtualized chunks use the same columns. Short labels keep
    // the stylesheet's 160px minimum; prose receives more of the available room.
    for row in rows {
        for (col, cell) in row.iter().enumerate() {
            let chars = runs_text(cell)
                .lines()
                .map(|line| line.chars().count())
                .max()
                .unwrap_or(0);
            widths[col] = widths[col].max((chars as f32 * 6. + 20.).clamp(160., 480.));
        }
    }
    widths.into()
}

/// Split text while keeping every byte and its inline style; storage boundaries
/// never become paragraph, list, or code-fence boundaries.
fn split_runs(runs: &[InlineRun]) -> Vec<Vec<InlineRun>> {
    let mut parts = Vec::new();
    let mut part = Vec::new();
    let mut bytes = 0;
    let mut lines = 0;
    for run in runs {
        let mut text = run.text.as_str();
        while !text.is_empty() {
            if bytes >= PART_BYTES || lines >= 12 {
                parts.push(std::mem::take(&mut part));
                bytes = 0;
                lines = 0;
            }
            let mut end = text.len().min(PART_BYTES - bytes);
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            if end == 0 {
                parts.push(std::mem::take(&mut part));
                bytes = 0;
                lines = 0;
                continue;
            }
            if let Some((at, _)) = text[..end].match_indices('\n').nth(11 - lines) {
                end = at + 1;
            }
            let slice = &text[..end];
            part.push(InlineRun {
                text: slice.to_owned(),
                style: run.style.clone(),
            });
            bytes += end;
            lines += slice.matches('\n').count();
            text = &text[end..];
        }
    }
    if !part.is_empty() {
        parts.push(part);
    }
    parts
}

pub(crate) fn word_count(row: &MarkdownRow) -> usize {
    let count = |runs: &[InlineRun]| {
        runs.iter()
            .filter(|r| !r.style.code && !r.style.math && r.style.link.is_none())
            .map(|r| r.text.split_whitespace().count())
            .sum::<usize>()
    };
    match &row.part {
        Part::Text { runs, .. } => count(runs),
        Part::Table { cells, .. } => cells.iter().flatten().map(|r| count(r)).sum(),
        _ => 0,
    }
}
#[allow(clippy::too_many_arguments)]
fn inline_selected(
    runs: &[InlineRun],
    id: SharedString,
    tone: Tone,
    fade: Option<&crate::reveal::WordFades>,
    now: Instant,
    word_base: usize,
    font_size: f32,
    selection: Option<TextSelection>,
    prepared: Option<&cache::PreparedInline>,
) -> AnyElement {
    if uses_rich_inline(runs) {
        return rich_inline(runs, id, tone, fade, now, word_base, font_size, selection);
    }
    let uncached;
    let prepared = if let Some(prepared) = prepared {
        prepared
    } else {
        uncached = cache::PreparedInline::new(runs, false);
        &uncached
    };
    let mut highlights = Vec::new();
    for run in &prepared.runs {
        let style = &run.style;
        let color = if style.link.is_some() {
            accent_color()
        } else if style.bold || style.italic || style.code {
            content(tone.strong())
        } else {
            content(tone.prose())
        };
        let base_opacity = color.a;
        let mut opaque_color = color;
        opaque_color.a = 1.;
        let highlight = HighlightStyle {
            color: Some(opaque_color),
            background_color: style.search.map(search::search_background),
            fade_out: Some(1. - base_opacity),
            font_weight: style.bold.then_some(FontWeight::SEMIBOLD),
            font_style: style.italic.then_some(FontStyle::Italic),
            strikethrough: style.strikethrough.then_some(StrikethroughStyle {
                thickness: px(1.),
                color: None,
            }),
            ..Default::default()
        };
        if fade.is_some_and(|fade| {
            fade.intersects(word_base + run.word_start..word_base + run.word_start + run.words)
        }) {
            for (range, word) in &run.pieces {
                let mut highlight = highlight;
                if let Some(word) = word {
                    let alpha = fade.map_or(1., |fade| fade.opacity(word_base + *word));
                    highlight.fade_out = Some(1. - (1. - highlight.fade_out.unwrap_or(0.)) * alpha);
                }
                highlights.push((range.clone(), highlight));
            }
        } else {
            highlights.push((run.range.clone(), highlight));
        }
    }
    let text = prepared.text.clone();
    let links = prepared.links.clone();
    let urls = prepared.urls.clone();
    let styled = StyledText::new(text.clone())
        .with_highlights(highlights)
        .with_font_family_overrides(prepared.fonts.clone());
    let layout = styled.layout().clone();
    let clicked_selection = selection.clone();
    let clicked_layout = layout.clone();
    let menu_layout = layout.clone();
    let clicked_links = links.clone();
    let menu_links = links.clone();
    let clicked_urls = urls.clone();
    let text_id: SharedString = format!("{id}-text").into();
    let child = div()
        .id(id)
        .child(InteractiveText::new(text_id, styled).on_click(links, |_, _, _| {}))
        .on_click(move |event, window, cx| {
            if !activate_link(event, clicked_selection.as_ref()) {
                return;
            }
            let Ok(byte) = clicked_layout.index_for_position(event.position()) else {
                return;
            };
            if let Some(ix) = clicked_links.iter().position(|range| range.contains(&byte)) {
                // A drag starting on another link must not activate this one.
                if let ClickEvent::Mouse(mouse) = event {
                    let Ok(down) = clicked_layout.index_for_position(mouse.down.position) else {
                        return;
                    };
                    if !clicked_links[ix].contains(&down) {
                        return;
                    }
                }
                open_link(&clicked_urls[ix], window, cx);
            }
        })
        .on_mouse_down(MouseButton::Right, move |event, window, cx| {
            if let Ok(byte) = menu_layout.index_for_position(event.position)
                && let Some(ix) = menu_links.iter().position(|range| range.contains(&byte))
            {
                link_menu(&urls[ix], event.position, window, cx);
                cx.stop_propagation();
            }
        })
        .into_any_element();
    if let Some(selection) = selection {
        selection.wrap(text, layout, child)
    } else {
        child
    }
}
#[allow(clippy::too_many_arguments)]
fn rich_inline(
    runs: &[InlineRun],
    id: SharedString,
    tone: Tone,
    fade: Option<&crate::reveal::WordFades>,
    _now: Instant,
    mut word: usize,
    font_size: f32,
    selection: Option<TextSelection>,
) -> AnyElement {
    let mut children = Vec::new();
    let mut offset = 0;
    for group in inline_groups(runs) {
        match group {
            InlineGroup::Code {
                start: run_ix,
                runs: group,
            }
            | InlineGroup::FileLink {
                start: run_ix,
                runs: group,
            } => {
                let file_link = matches!(group.first(), Some(run) if !run.style.code);
                let link = group.first().and_then(|run| run.style.link.as_deref());
                let text: String = group.iter().map(|run| run.text.as_str()).collect();
                let file_code = !file_link && is_file_chip(&text) && link.is_none_or(is_file_link);
                let show_file_icon = file_link || file_code;
                let icon_source = file_chip_icon_source(&text, link);
                let target = link
                    .map(str::to_owned)
                    .or_else(|| file_code.then(|| text.clone()));
                let clickable = target.is_some();
                let full_search = group
                    .first()
                    .and_then(|run| run.style.search)
                    .filter(|&current| group.iter().all(|run| run.style.search == Some(current)));
                let mut highlights = Vec::new();
                let mut at = 0;
                for run in group {
                    let end = at + run.text.len();
                    let style = &run.style;
                    let background_color = if full_search.is_none() {
                        style.search.map(search::search_background)
                    } else {
                        None
                    };
                    if at < end
                        && (background_color.is_some()
                            || style.bold
                            || style.italic
                            || style.strikethrough)
                    {
                        highlights.push((
                            at..end,
                            HighlightStyle {
                                background_color,
                                font_weight: style.bold.then_some(FontWeight::SEMIBOLD),
                                font_style: style.italic.then_some(FontStyle::Italic),
                                strikethrough: style.strikethrough.then_some(StrikethroughStyle {
                                    thickness: px(1.),
                                    color: None,
                                }),
                                ..Default::default()
                            },
                        ));
                    }
                    at = end;
                }
                let styled = if highlights.is_empty() {
                    StyledText::new(text.clone())
                } else {
                    StyledText::new(text.clone()).with_highlights(highlights)
                };
                let layout = styled.layout().clone();
                let selected = selection.as_ref().map(|s| {
                    let selected = s.offset(offset);
                    if clickable {
                        selected.with_cursor(gpui::CursorStyle::PointingHand)
                    } else {
                        selected
                    }
                });
                let clicked_selection = selected.clone();
                let child = styled.into_any_element();
                let child = if let Some(selected) = selected {
                    selected.wrap(text.clone().into(), layout, child)
                } else {
                    child
                };
                let chip_debug_id = id.clone();
                let icon_debug_id = id.clone();
                let text_debug_id = id.clone();
                children.push(
                    div()
                        .id(SharedString::from(format!("{id}-code-{run_ix}")))
                        .debug_selector(move || format!("{chip_debug_id}-chip-{run_ix}"))
                        .flex()
                        .items_start()
                        .gap_1()
                        .min_h(px(24.))
                        .min_w_0()
                        .max_w_full()
                        .px(px(6.))
                        .rounded(px(6.))
                        .bg(full_search
                            .map(search::search_background)
                            .unwrap_or_else(|| content(0.08)))
                        .font_family(crate::fonts::mono())
                        .text_size(px(font_size * 0.8))
                        .line_height(px(24.))
                        .text_color(content(1.))
                        .when_some(target, |d, path| {
                            let menu_path = path.clone();
                            d.cursor(gpui::CursorStyle::PointingHand)
                                .hover(|s| s.bg(content(0.13)))
                                .on_click(move |event, window, cx| {
                                    if activate_link(event, clicked_selection.as_ref()) {
                                        open_link(&path, window, cx)
                                    }
                                })
                                .on_mouse_down(MouseButton::Right, move |event, window, cx| {
                                    link_menu(&menu_path, event.position, window, cx);
                                    cx.stop_propagation();
                                })
                        })
                        .when(show_file_icon, |d| {
                            d.child(
                                div()
                                    .debug_selector(move || {
                                        format!("{icon_debug_id}-file-icon-{run_ix}")
                                    })
                                    .flex_shrink_0()
                                    .h(px(24.))
                                    .flex()
                                    .items_center()
                                    .child(crate::activity::file_icon(icon_source, 14.)),
                            )
                        })
                        .child(
                            // GPUI measures a text leaf's min-content width unwrapped, so a
                            // bare flex child cannot shrink below its single-line width and
                            // overflows past max_w_full() instead of wrapping inside the chip.
                            div()
                                .debug_selector(move || format!("{text_debug_id}-chip-text-{run_ix}"))
                                .min_w_0()
                                .child(child),
                        )
                        .into_any_element(),
                );
                offset += text.len();
            }
            InlineGroup::Prose { start: run_ix, run } => {
                let style = &run.style;
                for (part_ix, part) in run.text.split_inclusive(char::is_whitespace).enumerate() {
                    let text = part.trim_end_matches(char::is_whitespace);
                    if !text.is_empty() {
                        let alpha = if style.link.is_some() || style.math {
                            1.
                        } else {
                            let value = fade.map_or(1., |fade| fade.opacity(word));
                            word += 1;
                            value
                        };
                        let color = if style.link.is_some() {
                            accent_color()
                        } else if style.bold || style.italic {
                            content(tone.strong())
                        } else {
                            content(tone.prose())
                        };
                        let base_opacity = color.a;
                        let mut opaque_color = color;
                        opaque_color.a = 1.;
                        let highlight = HighlightStyle {
                            color: Some(opaque_color),
                            background_color: style.search.map(search::search_background),
                            fade_out: Some(1. - base_opacity),
                            font_weight: style.bold.then_some(FontWeight::SEMIBOLD),
                            font_style: style.italic.then_some(FontStyle::Italic),
                            strikethrough: style.strikethrough.then_some(StrikethroughStyle {
                                thickness: px(1.),
                                color: None,
                            }),
                            ..Default::default()
                        };
                        let link = style.link.clone();
                        let menu_link = link.clone();
                        let styled = StyledText::new(text.to_owned())
                            .with_highlights([(0..text.len(), highlight)]);
                        let layout = styled.layout().clone();
                        let child = styled.into_any_element();
                        let selected = selection.as_ref().map(|s| {
                            let selected = s.offset(offset);
                            if link.is_some() {
                                selected.with_cursor(gpui::CursorStyle::PointingHand)
                            } else {
                                selected
                            }
                        });
                        let clicked_selection = selected.clone();
                        let child = if let Some(selected) = selected {
                            selected.wrap(text.to_owned().into(), layout, child)
                        } else {
                            child
                        };
                        children.push(
                            div()
                                .id(SharedString::from(format!("{id}-{run_ix}-{part_ix}")))
                                .debug_selector(move || format!("rich-prose-{run_ix}-{part_ix}"))
                                .max_w_full()
                                .text_size(px(font_size))
                                .line_height(px(24.))
                                .opacity(alpha)
                                .when(link.is_some(), |d| {
                                    d.cursor(gpui::CursorStyle::PointingHand)
                                })
                                .child(child)
                                .on_click(move |event, window, cx| {
                                    if let Some(url) = &link
                                        && activate_link(event, clicked_selection.as_ref())
                                    {
                                        open_link(url, window, cx);
                                    }
                                })
                                .on_mouse_down(MouseButton::Right, move |event, window, cx| {
                                    if let Some(url) = &menu_link {
                                        link_menu(url, event.position, window, cx);
                                        cx.stop_propagation();
                                    }
                                })
                                .into_any_element(),
                        );
                    }
                    offset += part.len();
                    if part.ends_with('\n') {
                        children.push(div().w_full().h(px(0.)).into_any_element());
                    } else if part.len() > text.len() {
                        children.push(div().w(px(font_size * 0.25)).h(px(1.)).into_any_element());
                    }
                }
            }
        }
    }
    div()
        .id(id)
        .role(Role::Label)
        .aria_label(runs.iter().map(|run| run.text.as_str()).collect::<String>())
        .w_full()
        .flex()
        .flex_wrap()
        .items_center()
        .children(children)
        .into_any_element()
}
fn is_extensionless_file_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "dockerfile" | "makefile" | "gemfile" | "license"
    )
}

fn is_file_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if is_extensionless_file_name(name) {
        return true;
    }
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !ext.is_empty()
        && ext.len() <= 12
        && ext.as_bytes()[0].is_ascii_alphabetic()
        && ext
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-'))
}

fn is_line_location_suffix(rest: &str) -> bool {
    crate::activity::is_colon_location_suffix(rest)
}

fn is_file_link(url: &str) -> bool {
    if url.is_empty() || url.starts_with(['#', '?']) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
    {
        return false;
    }
    if url.contains("://") {
        return lower.starts_with("file://") || lower.starts_with("remote://");
    }
    if let Some((scheme, rest)) = url.split_once(':')
        && scheme.len() > 1
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
        && !((scheme.contains('.') || is_extensionless_file_name(scheme))
            && is_line_location_suffix(rest))
    {
        return false;
    }
    true
}

fn is_file_chip(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty()
        || text.len() > 240
        || text.chars().any(char::is_whitespace)
        || text.contains("://")
    {
        return false;
    }
    let clean = crate::activity::strip_file_location(text);
    if clean.ends_with(['/', '\\']) {
        return false;
    }
    let Some(name) = clean.rsplit(['/', '\\']).find(|part| !part.is_empty()) else {
        return false;
    };
    is_file_name(name)
}

fn is_file_link_chip_text(text: &str, url: &str) -> bool {
    if !is_file_link(url) {
        return false;
    }
    if is_file_chip(text) {
        return true;
    }
    let trimmed = text.trim();
    let (label, location) = crate::activity::split_file_location(trimmed);
    if label.is_empty() || label.ends_with(['/', '\\']) {
        return false;
    }
    let target_name = crate::activity::file_icon_filename(url);
    let target_is_file = is_file_name(target_name.as_ref())
        || crate::file_icons::file_icon_name(target_name.as_ref()) != "file";
    if !target_is_file {
        return false;
    }
    let label_name = label.rsplit(['/', '\\']).next().unwrap_or(label);
    if label_name.eq_ignore_ascii_case(target_name.as_ref()) {
        return true;
    }
    location.is_some()
        && trimmed.len() <= 240
        && !trimmed.chars().any(char::is_whitespace)
        && !trimmed.contains("://")
}

fn is_file_link_chip_runs(runs: &[InlineRun], url: &str) -> bool {
    match runs {
        [] => false,
        [run] => is_file_link_chip_text(&run.text, url),
        _ => {
            let text: String = runs.iter().map(|run| run.text.as_str()).collect();
            is_file_link_chip_text(&text, url)
        }
    }
}

#[cfg(test)]
fn is_file_link_chip(run: &InlineRun) -> bool {
    if run.style.code {
        return false;
    }
    let Some(url) = run.style.link.as_deref() else {
        return false;
    };
    is_file_link_chip_text(&run.text, url)
}

enum InlineGroup<'a> {
    Code { start: usize, runs: &'a [InlineRun] },
    FileLink { start: usize, runs: &'a [InlineRun] },
    Prose { start: usize, run: &'a InlineRun },
}

fn same_link_group(a: &InlineRun, b: &InlineRun) -> bool {
    a.style.link.is_some() && a.style.link == b.style.link && a.style.link_id == b.style.link_id
}

fn same_code_group(a: &InlineRun, b: &InlineRun) -> bool {
    a.style.code
        && b.style.code
        && a.style.code_id == b.style.code_id
        && a.style.link == b.style.link
        && a.style.link_id == b.style.link_id
}

fn inline_groups(runs: &[InlineRun]) -> Vec<InlineGroup<'_>> {
    let mut groups = Vec::with_capacity(runs.len());
    let mut i = 0;
    while i < runs.len() {
        let run = &runs[i];
        if let Some(url) = run.style.link.as_deref() {
            let mut j = i + 1;
            while j < runs.len() && same_link_group(run, &runs[j]) {
                j += 1;
            }
            let link_runs = &runs[i..j];
            if !link_runs.iter().any(|r| r.style.code) && is_file_link_chip_runs(link_runs, url) {
                groups.push(InlineGroup::FileLink {
                    start: i,
                    runs: link_runs,
                });
            } else {
                let mut k = i;
                while k < j {
                    if runs[k].style.code {
                        let mut end = k + 1;
                        while end < j && same_code_group(&runs[k], &runs[end]) {
                            end += 1;
                        }
                        groups.push(InlineGroup::Code {
                            start: k,
                            runs: &runs[k..end],
                        });
                        k = end;
                    } else {
                        groups.push(InlineGroup::Prose {
                            start: k,
                            run: &runs[k],
                        });
                        k += 1;
                    }
                }
            }
            i = j;
            continue;
        }
        if run.style.code {
            let mut j = i + 1;
            while j < runs.len() && same_code_group(run, &runs[j]) {
                j += 1;
            }
            groups.push(InlineGroup::Code {
                start: i,
                runs: &runs[i..j],
            });
            i = j;
            continue;
        }
        groups.push(InlineGroup::Prose { start: i, run });
        i += 1;
    }
    groups
}

fn file_chip_icon_source<'a>(text: &'a str, link: Option<&'a str>) -> &'a str {
    if let Some(link) = link
        && is_file_link(link)
    {
        let name = crate::activity::file_icon_filename(link);
        if crate::file_icons::file_icon_name(&name) != "file" {
            return link;
        }
    }
    text
}

pub(super) fn uses_rich_inline(runs: &[InlineRun]) -> bool {
    inline_groups(runs)
        .into_iter()
        .any(|group| !matches!(group, InlineGroup::Prose { .. }))
}

/// Bind preview links to their document, independent of the focused pane.
pub(crate) fn resolve_file_links(row: &mut MarkdownRow, base: &str) {
    fn resolve(runs: &mut [InlineRun], base: &str) {
        for run in runs {
            let target =
                run.style.link.clone().or_else(|| {
                    (run.style.code && is_file_chip(&run.text)).then(|| run.text.clone())
                });
            if let Some(target) = target
                && is_file_link(&target)
            {
                let (path, location) = crate::file_editor::file_location(&target, base);
                run.style.link = Some(location.map_or_else(
                    || path.clone(),
                    |(line, col)| format!("{path}:{line}:{col}"),
                ));
            }
        }
    }
    match &mut row.part {
        Part::Text { runs, .. } => resolve(runs, base),
        Part::Table { cells, .. } => {
            for runs in cells.iter_mut().flatten() {
                resolve(runs, base);
            }
        }
        _ => {}
    }
}

fn open_link(url: &str, window: &mut Window, cx: &mut App) {
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
    {
        cx.open_url(url);
    } else if is_file_link(url) {
        window.dispatch_action(Box::new(crate::file_editor::OpenPath(url.into())), cx);
    }
}

pub(crate) fn body(
    row: &MarkdownRow,
    id: SharedString,
    tone: Tone,
    fade: Option<&crate::reveal::WordFades>,
    now: Instant,
) -> AnyElement {
    body_selected(row, id, tone, fade, now, None, None, None)
}
pub(crate) fn body_selected(
    row: &MarkdownRow,
    id: SharedString,
    tone: Tone,
    fade: Option<&crate::reveal::WordFades>,
    now: Instant,
    selection: Option<TextSelection>,
    prepared: Option<&PreparedRow>,
    horizontal_scroll: Option<gpui::ScrollHandle>,
) -> AnyElement {
    // Share one logical row across its styled fragments. Selection boundaries
    // then span inline code and formatting without scanning transcript history.
    let selection = selection.map(|selection| {
        selection.with_text(prepared.map_or_else(
            || selection_text(row).into(),
            |prepared| prepared.selection.clone(),
        ))
    });
    let mut body = div()
        .w_full()
        .min_w_0()
        .text_size(px(14.))
        .line_height(px(24.));
    match &row.part {
        Part::Text { runs, heading } => {
            let mut runs = std::borrow::Cow::Borrowed(runs.as_slice());
            if *heading > 0 && prepared.and_then(|p| p.inline.as_ref()).is_none() {
                for run in runs.to_mut() {
                    run.style.bold = true;
                }
            }
            let heading = if tone == Tone::Work { 0 } else { *heading };
            if heading > 0 {
                body = body
                    .text_size(px(match heading {
                        1 => 22.,
                        2 => 18.,
                        _ => 16.,
                    }))
                    .font_weight(FontWeight::SEMIBOLD)
                    .line_height(px(if heading == 1 { 30. } else { 27. }));
            }
            body.child(inline_selected(
                &runs,
                id,
                tone,
                fade,
                now,
                row.word_start,
                match heading {
                    1 => 22.,
                    2 => 18.,
                    0 => 14.,
                    _ => 16.,
                },
                selection,
                prepared.and_then(|prepared| prepared.inline.as_ref()),
            ))
            .into_any_element()
        }
        Part::Rule => body
            .py_2()
            .child(div().w_full().h(px(1.)).bg(content(0.1)))
            .into_any_element(),
        // Only the transcript can draw a session's visuals; elsewhere the
        // caption stands in for it.
        Part::Visual { caption, .. } => body
            .text_color(content(0.5))
            .child(if caption.is_empty() {
                "Visual".to_owned()
            } else {
                caption.clone()
            })
            .into_any_element(),
        Part::Math(tex) => {
            let styled = StyledText::new(tex.clone());
            let layout = styled.layout().clone();
            let child = styled.into_any_element();
            let child = if let Some(selection) = selection {
                selection.wrap(tex.clone().into(), layout, child)
            } else {
                child
            };
            body.font_family(crate::fonts::mono())
                .text_color(content(0.78))
                .child(child)
                .into_any_element()
        }
        Part::Table {
            cells,
            columns,
            align,
            header,
            last,
            ..
        } => body
            .id(id.clone())
            .overflow_x_scroll()
            .restrict_scroll_to_axis()
            .when_some(horizontal_scroll, |d, handle| {
                let stop = handle.clone();
                d.track_scroll(&handle).on_scroll_wheel(
                    move |event: &gpui::ScrollWheelEvent, window, cx| {
                        let delta = event.delta.pixel_delta(window.line_height());
                        if stop.max_offset().x > px(0.) && delta.x.abs() > delta.y.abs() {
                            cx.stop_propagation();
                        }
                    },
                )
            })
            .rounded_t(px(if *header { 10. } else { 0. }))
            .rounded_b(px(if *last { 10. } else { 0. }))
            .border_x_1()
            .when(*header, |d| d.border_t_1())
            .when(*last, |d| d.border_b_1())
            .border_color(content(0.1))
            .bg(content(0.06))
            .child(
                div()
                    .w_full()
                    .min_w(px(columns.len() as f32 * 160.))
                    .flex()
                    .flex_col()
                    .children(cells.iter().enumerate().map(|(ix, cells)| {
                        div()
                            .w_full()
                            .flex()
                            .when(ix > 0 || !*header, |d| {
                                d.border_t_1().border_color(content(0.05))
                            })
                            .children(columns.iter().enumerate().map(|(col, width)| {
                                let cell = cells.get(col).map(Vec::as_slice).unwrap_or_default();
                                div()
                                    .w(px(*width))
                                    .min_w(px(160.))
                                    .flex_grow(*width)
                                    .flex_shrink_1()
                                    .px(px(10.))
                                    .py_2()
                                    .text_size(px(12.))
                                    .line_height(px(18.))
                                    .when(*header && ix == 0, |d| {
                                        d.font_weight(FontWeight::SEMIBOLD)
                                    })
                                    .when(align.get(col) == Some(&TableAlign::Center), |d| {
                                        d.text_center()
                                    })
                                    .when(align.get(col) == Some(&TableAlign::Right), |d| {
                                        d.text_right()
                                    })
                                    .child(inline_selected(
                                        cell,
                                        format!("{id}-{ix}-{col}").into(),
                                        tone,
                                        None,
                                        now,
                                        0,
                                        12.,
                                        selection.as_ref().map(|selection| {
                                            selection.offset(table_offset(&row.part, ix, col))
                                        }),
                                        None,
                                    ))
                            }))
                    })),
            )
            .into_any_element(),
        Part::Code { .. } => body.into_any_element(),
        Part::Mermaid { fence } => body
            .child(mermaid::Diagram {
                id,
                fence: fence.clone(),
                selection,
            })
            .into_any_element(),
    }
}

pub(crate) fn code_lines(
    fence: &Fence,
    range: Range<usize>,
    highlighted: Option<&HighlightedDocument>,
    query: &str,
    current: bool,
) -> Div {
    code_lines_selected(fence, range, highlighted, query, current, None)
}
pub(crate) fn code_lines_selected(
    fence: &Fence,
    range: Range<usize>,
    highlighted: Option<&HighlightedDocument>,
    query: &str,
    current: bool,
    selection: Option<TextSelection>,
) -> Div {
    let selection = selection.map(|selection| {
        selection.with_text(
            range
                .clone()
                .map(|ix| fence.code[fence.lines[ix].clone()].to_owned())
                .collect::<Vec<_>>()
                .join("\n")
                .into(),
        )
    });
    let start = range.start;
    let longest = fence
        .lines
        .iter()
        .map(|r| fence.code[r.clone()].chars().count())
        .max()
        .unwrap_or(0);
    div()
        .w(px(longest as f32 * 7.3 + 48.))
        .min_w_full()
        .flex()
        .flex_col()
        .children(range.map(|ix| {
            let line = &fence.code[fence.lines[ix].clone()];
            let styles = highlighted
                .and_then(|h| h.lines.get(ix))
                .into_iter()
                .flatten()
                .map(|span| {
                    (
                        span.range.clone(),
                        HighlightStyle {
                            color: Some(rgb(span.color).into()),
                            ..Default::default()
                        },
                    )
                })
                .collect();
            let styles = mark_styles(line, styles, query, current);
            let text: SharedString = if line.is_empty() {
                " ".into()
            } else {
                line.to_owned().into()
            };
            let styled = StyledText::new(text.clone()).with_highlights(styles);
            let layout = styled.layout().clone();
            let child = styled.into_any_element();
            let child = if let Some(selection) = selection.as_ref() {
                let offset = (start..ix).map(|line| fence.lines[line].len() + 1).sum();
                selection.offset(offset).wrap(text, layout, child)
            } else {
                child
            };
            div()
                .flex()
                .min_w_full()
                .line_height(px(20.))
                .text_size(px(12.))
                .font_family(crate::fonts::mono())
                .when(fence.numbered, |d| {
                    d.child(
                        div()
                            .w(px(24.))
                            .mr_2()
                            .flex_shrink_0()
                            .text_right()
                            .text_size(px(10.))
                            .text_color(content(0.35))
                            .child((ix + fence.start_line).to_string()),
                    )
                })
                .when(!fence.numbered, |d| d.pl(px(10.)))
                .child(child)
        }))
}

fn table_offset(part: &Part, row: usize, col: usize) -> usize {
    let Part::Table { cells, .. } = part else {
        return 0;
    };
    cells
        .iter()
        .take(row)
        .map(|row| {
            row.iter().map(|cell| runs_text(cell).len()).sum::<usize>()
                + row.len().saturating_sub(1)
                + 1
        })
        .sum::<usize>()
        + cells[row]
            .iter()
            .take(col)
            .map(|cell| runs_text(cell).len() + 1)
            .sum::<usize>()
}
fn runs_text(runs: &[InlineRun]) -> String {
    let rich = uses_rich_inline(runs);
    runs.iter()
        .map(|run| {
            format!(
                "{}{}",
                if rich {
                    String::new()
                } else {
                    run.style.task.as_ref().map_or(String::new(), |task| {
                        if task.checked {
                            "☑ ".into()
                        } else {
                            "☐ ".into()
                        }
                    })
                },
                run.text
            )
        })
        .collect()
}
pub(crate) fn selection_text(row: &MarkdownRow) -> String {
    match &row.part {
        Part::Text { runs, .. } => runs_text(runs),
        Part::Table { cells, .. } => cells
            .iter()
            .map(|row| {
                row.iter()
                    .map(|cell| runs_text(cell))
                    .collect::<Vec<_>>()
                    .join("\t")
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => row_text(row),
    }
}

#[cfg(test)]
mod file_link_tests {
    use super::*;
    use crate::markdown_model::InlineStyle;
    #[test]
    fn preview_links_keep_their_document_base_and_display_text() {
        let runs = vec![
            InlineRun {
                text: "source".into(),
                style: InlineStyle {
                    link: Some("../main.rs:5".into()),
                    ..Default::default()
                },
            },
            InlineRun {
                text: "src/lib.rs".into(),
                style: InlineStyle {
                    code: true,
                    ..Default::default()
                },
            },
            InlineRun {
                text: "web".into(),
                style: InlineStyle {
                    link: Some("https://example.com".into()),
                    ..Default::default()
                },
            },
        ];
        let mut row = rows(&Block::Paragraph { runs }).remove(0);
        resolve_file_links(&mut row, "/project/docs");
        let Part::Text { runs, .. } = row.part else {
            panic!()
        };
        assert_eq!(runs[0].text, "source");
        assert_eq!(runs[0].style.link.as_deref(), Some("/project/main.rs:5:1"));
        assert_eq!(runs[1].text, "src/lib.rs");
        assert_eq!(
            runs[1].style.link.as_deref(),
            Some("/project/docs/src/lib.rs")
        );
        assert_eq!(runs[2].style.link.as_deref(), Some("https://example.com"));
    }

    #[test]
    fn file_links_with_filename_labels_become_file_chips_while_prose_and_web_links_stay_links() {
        let agy_link = InlineRun {
            text: "follow_up.rs".into(),
            style: InlineStyle {
                link: Some("file:///repo/crates/monocode-gpui/src/conversation/follow_up.rs#L10-L20".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&agy_link));
        assert!(uses_rich_inline(std::slice::from_ref(&agy_link)));
        assert_eq!(
            crate::file_icons::file_icon_name(&crate::activity::file_icon_filename(
                file_chip_icon_source(&agy_link.text, agy_link.style.link.as_deref())
            )),
            "rust"
        );

        let resolved_agy_link = InlineRun {
            text: "follow_up.rs".into(),
            style: InlineStyle {
                link: Some("/repo/crates/monocode-gpui/src/conversation/follow_up.rs:10:1".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&resolved_agy_link));
        assert!(uses_rich_inline(&[resolved_agy_link]));

        let ranged_label = InlineRun {
            text: "follow_up.rs:10-20".into(),
            style: InlineStyle {
                link: Some("file:///repo/src/follow_up.rs#L10-L20".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&ranged_label));

        let spaced_file = InlineRun {
            text: "my file.rs".into(),
            style: InlineStyle {
                link: Some("file:///repo/my%20file.rs#L3".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&spaced_file));

        let known_extensionless = InlineRun {
            text: "Justfile".into(),
            style: InlineStyle {
                link: Some("file:///repo/Justfile".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&known_extensionless));

        let remote_file = InlineRun {
            text: "agents.rs".into(),
            style: InlineStyle {
                link: Some("remote://box/repo/src/agents.rs:42:1".into()),
                ..Default::default()
            },
        };
        assert!(is_file_link_chip(&remote_file));

        // `:L...` line ranges and shortened file-line citations (as emitted by orchestrator agents).
        for (text, url, expected_icon) in [
            (
                "outcomes.py:L1337-L1372",
                "file:///repo/outcomes.py#L1337-L1372",
                "python",
            ),
            (
                "shared/database.py:L7376-L7436",
                "shared/database.py:L7376-L7436",
                "python",
            ),
            (
                "docs/research/trade-failure-2026-10/README.md:L36",
                "file:///repo/docs/research/trade-failure-2026-10/README.md#L36",
                "readme",
            ),
            (
                "roadmap:L415",
                "file:///repo/docs/ROADMAP.md#L415",
                "roadmap",
            ),
            ("v2.1:L42", "file:///repo/prompts/v2.1.md#L42", "markdown"),
        ] {
            let run = InlineRun {
                text: text.into(),
                style: InlineStyle {
                    link: Some(url.into()),
                    ..Default::default()
                },
            };
            assert!(
                is_file_link_chip(&run),
                "expected file link chip for [{text}]({url})"
            );
            assert_eq!(
                crate::file_icons::file_icon_name(&crate::activity::file_icon_filename(
                    file_chip_icon_source(&run.text, run.style.link.as_deref())
                )),
                expected_icon,
                "unexpected icon for [{text}]({url})"
            );
        }

        // Prose links, web links, anchors, and non-file schemes must stay plain links.
        for (text, url) in [
            ("source", "../main.rs:5"),
            ("the contributing guide", "CONTRIBUTING.md"),
            ("follow_up.rs", "https://github.com/org/repo/blob/main/follow_up.rs"),
            ("outcomes.py:L1337-L1372", "https://github.com/org/repo/blob/main/outcomes.py#L1337-L1372"),
            ("roadmap:L415", "https://example.com/roadmap#L415"),
            ("follow_up.rs", "#follow-up"),
            ("follow_up.rs", "mailto:dev@example.com"),
            ("follow_up.rs", "conversation://abc-123"),
            ("follow_up.rs", "javascript:alert(1)"),
        ] {
            let run = InlineRun {
                text: text.into(),
                style: InlineStyle {
                    link: Some(url.into()),
                    ..Default::default()
                },
            };
            assert!(
                !is_file_link_chip(&run),
                "unexpected file chip for [{text}]({url})"
            );
        }

        // Inline code detection accepts real file references and rejects method calls / versions.
        assert!(is_file_chip("follow_up.rs"));
        assert!(is_file_chip("src/main.rs:12:3"));
        assert!(is_file_chip("outcomes.py:L1337-L1372"));
        assert!(is_file_chip("docs/README.md:L36"));
        assert!(is_file_chip("Dockerfile"));
        assert!(is_file_chip(".gitignore"));
        assert!(!is_file_chip("cx.notify()"));
        assert!(!is_file_chip("1.5.18"));
        assert!(!is_file_chip("https://example.com/main.rs"));
        assert!(!is_file_chip("src/"));
    }
}

#[cfg(test)]
mod fence_highlight_tests {
    use super::Fence;
    use crate::syntax::{HighlightRequest, highlight};

    #[test]
    fn prose_fences_do_not_carry_regex_or_string_colors_after_paths() {
        let source = "Don't open ~/Library, or docs/ROADMAP.md.\nThe owner's next step.\n";
        for tag in ["", "text", "plaintext", "txt"] {
            let fence = Fence::new(tag, source);
            assert_eq!(fence.language, "text");
            let result = highlight(HighlightRequest {
                source,
                path: None,
                fence_tag: Some(&fence.language),
            })
            .unwrap();
            assert_eq!(result.lines.len(), 2);
            for line in result.lines {
                assert!(!line.is_empty());
                assert!(line.iter().all(|span| span.color == 0xD4D4D4));
            }
        }
        assert_eq!(Fence::new("javascript", source).language, "javascript");
    }
}

#[cfg(test)]
mod rich_wrap_tests {
    use super::*;
    use crate::markdown_model::InlineStyle;
    use gpui::{Context, TestAppContext};

    struct Fixture;
    impl gpui::Render for Fixture {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let runs = vec![
                InlineRun {
                    text: "メモには".into(),
                    style: InlineStyle::default(),
                },
                InlineRun {
                    text: "example".into(),
                    style: InlineStyle {
                        code: true,
                        ..Default::default()
                    },
                },
                InlineRun {
                    text: "午後は近所を散歩してから部屋に戻り夕方まで穏やかな時間を過ごしました"
                        .repeat(4),
                    style: InlineStyle::default(),
                },
            ];
            div()
                .w(px(220.))
                .debug_selector(|| "rich-wrap".into())
                .child(rich_inline(
                    &runs,
                    "fixture".into(),
                    Tone::Normal,
                    None,
                    Instant::now(),
                    0,
                    14.,
                    None,
                ))
        }
    }
    #[gpui::test]
    fn cjk_prose_with_inline_code_wraps_within_column(cx: &mut TestAppContext) {
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| cx.new(|_| Fixture))
                .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();
        let bounds = visual.debug_bounds("rich-wrap").unwrap();
        let prose = visual.debug_bounds("rich-prose-2-0").unwrap();
        assert!(
            prose.right() <= bounds.right(),
            "prose {prose:?} exceeds {bounds:?}"
        );
        assert!(
            prose.size.height > px(24.),
            "long prose did not wrap: {prose:?}"
        );
    }

    struct FileLinkFixture {
        focus: gpui::FocusHandle,
        opened: std::rc::Rc<std::cell::RefCell<Vec<String>>>,
        cache: RenderCache,
        row: Arc<MarkdownRow>,
    }
    impl FileLinkFixture {
        fn new(markdown: &'static str, window: &mut Window, cx: &mut Context<Self>) -> Self {
            let focus = cx.focus_handle();
            window.focus(&focus, cx);
            let tree = crate::markdown_model::parse_full(markdown);
            let row = Arc::new(rows(&tree.blocks[0].block).remove(0));
            Self {
                focus,
                opened: std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
                cache: RenderCache::default(),
                row,
            }
        }
    }
    impl gpui::Render for FileLinkFixture {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let base = Some("/repo".to_owned());
            self.cache.begin_frame(&base, &None);
            let prepared = self.cache.get((0, 0), &self.row);
            let opened = self.opened.clone();
            div()
                .w(px(520.))
                .track_focus(&self.focus)
                .on_action(cx.listener(
                    move |_, action: &crate::file_editor::OpenPath, _, _| {
                        opened.borrow_mut().push(action.0.clone());
                    },
                ))
                .child(body_selected(
                    &prepared.row,
                    "agy".into(),
                    Tone::Normal,
                    None,
                    Instant::now(),
                    None,
                    Some(&prepared),
                    None,
                ))
        }
    }

    #[gpui::test]
    fn agy_file_links_render_with_file_icons_and_open_on_click(cx: &mut TestAppContext) {
        let md = "Added three GPUI tests in [follow_up.rs](file:///repo/crates/monocode-gpui/src/conversation/follow_up.rs#L10-L20):";
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |window, cx| {
                cx.new(|cx| FileLinkFixture::new(md, window, cx))
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let chip = visual
            .debug_bounds("agy-chip-1")
            .expect("agy file link should render as a chip even without backticks");
        let icon = visual
            .debug_bounds("agy-file-icon-1")
            .expect("agy file link chip should render a file symbol");
        assert!(icon.size.width > px(0.) && icon.size.height > px(0.));

        // PreparedInline must be skipped so cached transcript rows enter rich_inline.
        window
            .update(visual, |view, _, _| {
                let prepared = view.cache.get((0, 0), &view.row);
                assert!(prepared.inline.is_none());
                assert_eq!(
                    prepared.selection.as_ref(),
                    "Added three GPUI tests in follow_up.rs:"
                );
            })
            .unwrap();

        visual.simulate_click(chip.center(), gpui::Modifiers::none());
        visual.run_until_parked();
        let opened = window
            .update(visual, |view, _, _| view.opened.borrow().clone())
            .unwrap();
        assert_eq!(
            opened,
            vec!["/repo/crates/monocode-gpui/src/conversation/follow_up.rs:10:1"]
        );
    }

    #[gpui::test]
    fn colon_l_range_and_alias_file_links_render_with_icons_in_tables_and_lists(
        cx: &mut TestAppContext,
    ) {
        let md = "| Risk | Evidence |\n| --- | --- |\n| Gate | See [outcomes.py:L1337-L1372](file:///repo/outcomes.py#L1337-L1372) and [roadmap:L415](file:///repo/docs/ROADMAP.md#L415) and [v2.1:L42](file:///repo/prompts/v2.1.md#L42) |";
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |window, cx| {
                cx.new(|cx| FileLinkFixture::new(md, window, cx))
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let py_chip = visual
            .debug_bounds("agy-1-1-chip-1")
            .expect("outcomes.py:L1337-L1372 in table cell should render as a file chip");
        assert!(visual.debug_bounds("agy-1-1-file-icon-1").is_some());
        let roadmap_chip = visual
            .debug_bounds("agy-1-1-chip-3")
            .expect("roadmap:L415 in table cell should render as a file chip");
        assert!(visual.debug_bounds("agy-1-1-file-icon-3").is_some());
        assert!(visual.debug_bounds("agy-1-1-file-icon-5").is_some());

        visual.simulate_click(py_chip.center(), gpui::Modifiers::none());
        visual.simulate_click(roadmap_chip.center(), gpui::Modifiers::none());
        visual.run_until_parked();
        let opened = window
            .update(visual, |view, _, _| view.opened.borrow().clone())
            .unwrap();
        assert_eq!(
            opened,
            vec!["/repo/outcomes.py:1337:1", "/repo/docs/ROADMAP.md:415:1"]
        );
    }

    #[gpui::test]
    fn prose_and_web_links_do_not_render_file_icons(cx: &mut TestAppContext) {
        let md = "See [source](file:///repo/src/main.rs#L5) and [main.rs](https://example.com/main.rs).";
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |window, cx| {
                cx.new(|cx| FileLinkFixture::new(md, window, cx))
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        assert!(visual.debug_bounds("agy-file-icon-1").is_none());
        assert!(visual.debug_bounds("agy-file-icon-3").is_none());
        window
            .update(visual, |view, _, _| {
                let prepared = view.cache.get((0, 0), &view.row);
                assert!(prepared.inline.is_some());
            })
            .unwrap();
    }

    struct InlineCodeWrapFixture {
        width: Pixels,
        runs: Vec<InlineRun>,
    }
    impl gpui::Render for InlineCodeWrapFixture {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
                .w(self.width)
                .debug_selector(|| "code-wrap".into())
                .child(rich_inline(
                    &self.runs,
                    "code".into(),
                    Tone::Normal,
                    None,
                    Instant::now(),
                    0,
                    14.,
                    None,
                ))
        }
    }

    #[gpui::test]
    fn long_inline_code_wraps_within_column(cx: &mut TestAppContext) {
        let runs = vec![
            InlineRun {
                text: "CARGO_PROFILE_DEV_DEBUG=0 cargo test --manifest-path crates/monocode-gpui/Cargo.toml -p monocode-core -- app_access mono::bridge::capability_tests::remote_relays"
                    .into(),
                style: InlineStyle {
                    code: true,
                    ..Default::default()
                },
            },
            InlineRun {
                text: " → 74 passed; 0 failed".into(),
                style: InlineStyle::default(),
            },
        ];
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| InlineCodeWrapFixture {
                    width: px(460.),
                    runs,
                })
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let column = visual.debug_bounds("code-wrap").unwrap();
        let chip = visual.debug_bounds("code-chip-0").unwrap();
        let chip_text = visual.debug_bounds("code-chip-text-0").unwrap();
        assert!(
            chip.right() <= column.right(),
            "inline code chip {chip:?} exceeds column {column:?}"
        );
        assert!(
            chip_text.right() <= chip.right(),
            "inline code text {chip_text:?} overflows chip {chip:?}"
        );
        assert!(
            chip.size.height > px(24.),
            "long inline code chip did not wrap: {chip:?}"
        );
        assert!(
            chip_text.size.height > px(24.),
            "long inline code text did not wrap: {chip_text:?}"
        );
    }

    #[gpui::test]
    fn long_unspaced_file_chip_wraps_within_column_with_icon(cx: &mut TestAppContext) {
        let runs = vec![InlineRun {
            text: "crates/monocode-gpui/src/conversation/very_long_directory_name/extremely_long_file_name_for_wrapping.rs"
                .into(),
            style: InlineStyle {
                code: true,
                ..Default::default()
            },
        }];
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| InlineCodeWrapFixture {
                    width: px(280.),
                    runs,
                })
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let column = visual.debug_bounds("code-wrap").unwrap();
        let chip = visual.debug_bounds("code-chip-0").unwrap();
        let chip_text = visual.debug_bounds("code-chip-text-0").unwrap();
        let icon = visual.debug_bounds("code-file-icon-0").unwrap();
        assert!(
            chip.right() <= column.right(),
            "file chip {chip:?} exceeds column {column:?}"
        );
        assert!(
            chip_text.right() <= chip.right(),
            "file chip text {chip_text:?} overflows chip {chip:?}"
        );
        assert!(
            chip_text.left() >= icon.right(),
            "file chip text {chip_text:?} overlaps icon {icon:?}"
        );
        assert!(
            chip.size.height > px(24.),
            "long file chip did not wrap: {chip:?}"
        );
        assert!(
            icon.size.width > px(0.) && icon.size.height > px(0.),
            "file icon collapsed: {icon:?}"
        );
        assert!(
            icon.top() >= chip.top() && icon.bottom() <= chip.top() + px(24.),
            "file icon {icon:?} did not stay aligned with the first line of {chip:?}"
        );
    }

    #[gpui::test]
    fn short_inline_code_stays_compact_on_one_line(cx: &mut TestAppContext) {
        let runs = vec![
            InlineRun {
                text: "monocode-core".into(),
                style: InlineStyle {
                    code: true,
                    ..Default::default()
                },
            },
            InlineRun {
                text: " tests:".into(),
                style: InlineStyle::default(),
            },
        ];
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| InlineCodeWrapFixture {
                    width: px(520.),
                    runs,
                })
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let chip = visual.debug_bounds("code-chip-0").unwrap();
        assert!(
            chip.size.height <= px(24.),
            "short inline code wrapped unexpectedly: {chip:?}"
        );
        assert!(
            chip.size.width < px(200.),
            "short inline code expanded unexpectedly: {chip:?}"
        );
    }

    #[gpui::test]
    fn long_inline_code_after_prose_wraps_within_column(cx: &mut TestAppContext) {
        let runs = vec![
            InlineRun {
                text: "Run ".into(),
                style: InlineStyle::default(),
            },
            InlineRun {
                text: "CARGO_PROFILE_DEV_DEBUG=0 cargo test --manifest-path crates/monocode-gpui/Cargo.toml -p monocode-gpui -- orchestration remote_agents mobile app_commands rails agents"
                    .into(),
                style: InlineStyle {
                    code: true,
                    ..Default::default()
                },
            },
            InlineRun {
                text: " → 99 passed".into(),
                style: InlineStyle::default(),
            },
        ];
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |_, cx| {
                cx.new(|_| InlineCodeWrapFixture {
                    width: px(460.),
                    runs,
                })
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        let column = visual.debug_bounds("code-wrap").unwrap();
        let chip = visual.debug_bounds("code-chip-1").unwrap();
        let chip_text = visual.debug_bounds("code-chip-text-1").unwrap();
        assert_eq!(
            chip.left(),
            column.left(),
            "long inline code chip after prose should move to its own full-width line: {chip:?}"
        );
        assert!(
            chip.right() <= column.right(),
            "inline code chip {chip:?} exceeds column {column:?}"
        );
        assert!(
            chip_text.right() <= chip.right(),
            "inline code text {chip_text:?} overflows chip {chip:?}"
        );
        assert!(
            chip.size.height > px(24.),
            "long inline code chip after prose did not wrap: {chip:?}"
        );
    }

    #[gpui::test]
    fn long_inline_code_wraps_inside_transcript_list_with_selection(cx: &mut TestAppContext) {
        let md = "2. `monocode-core` tests:\n   - `CARGO_PROFILE_DEV_DEBUG=0 cargo test --manifest-path crates/monocode-gpui/Cargo.toml -p monocode-core -- app_access mono::bridge::capability_tests::remote_relays` → **74 passed; 0 failed**";
        let window = cx.update(|cx| {
            cx.open_window(
                gpui::WindowOptions {
                    window_bounds: Some(gpui::WindowBounds::Windowed(gpui::Bounds::centered(
                        None,
                        gpui::size(px(640.), px(400.)),
                        cx,
                    ))),
                    ..Default::default()
                },
                |_, cx| {
                    cx.new(|cx| {
                        let mut view = crate::transcript::TranscriptView::new();
                        view.patch(
                            0,
                            vec![monocode_core::transcript::Row {
                                role: "assistant".into(),
                                text: md.into(),
                                first: true,
                                sent_at: None,
                            }],
                            cx,
                        );
                        view
                    })
                },
            )
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        // Find the rendered chip for the long nested-list command row.
        const SELECTORS: [(&str, &str); 6] = [
            ("md-0-chip-0", "md-0-chip-text-0"),
            ("md-1-chip-0", "md-1-chip-text-0"),
            ("md-2-chip-0", "md-2-chip-text-0"),
            ("md-3-chip-0", "md-3-chip-text-0"),
            ("md-4-chip-0", "md-4-chip-text-0"),
            ("md-5-chip-0", "md-5-chip-text-0"),
        ];
        let (chip, chip_text) = SELECTORS
            .into_iter()
            .find_map(|(chip_id, text_id)| {
                let chip = visual.debug_bounds(chip_id)?;
                let text = visual.debug_bounds(text_id)?;
                (chip.size.width > px(300.)).then_some((chip, text))
            })
            .expect("expected long inline code chip in nested transcript list");
        assert!(
            chip.right() <= px(640.),
            "nested list chip {chip:?} exceeded viewport width"
        );
        assert!(
            chip_text.right() <= chip.right(),
            "nested list chip text {chip_text:?} overflowed chip {chip:?}"
        );
        assert!(
            chip.size.height > px(24.),
            "nested list inline code chip did not wrap with selection: {chip:?}"
        );
        assert!(
            chip_text.size.height > px(24.),
            "nested list inline code text did not wrap with selection: {chip_text:?}"
        );
    }

    #[gpui::test]
    fn leading_underscore_and_escaped_file_links_render_as_single_chips(cx: &mut TestAppContext) {
        let md = "- [models/_layout.tsx](file:///repo/mobile/app/models/_layout.tsx), [models/index.tsx](file:///repo/mobile/app/models/index.tsx), [_layout.tsx](file:///repo/mobile/app/_layout.tsx): Wired `ModalSheet`";
        let window = cx.update(|cx| {
            cx.open_window(Default::default(), |window, cx| {
                cx.new(|cx| FileLinkFixture::new(md, window, cx))
            })
            .unwrap()
        });
        let visual = &mut gpui::VisualTestContext::from_window(window.into(), cx);
        visual.run_until_parked();
        visual.refresh().unwrap();

        // Each file link must stay a single chip (indices 0, 2, 4), with no split
        // prose run rendered before `layout.tsx`.
        let first = visual
            .debug_bounds("agy-chip-0")
            .expect("models/_layout.tsx must render as one file chip");
        assert!(visual.debug_bounds("agy-file-icon-0").is_some());
        assert!(visual.debug_bounds("rich-prose-0-0").is_none());

        assert!(visual.debug_bounds("agy-chip-2").is_some());
        assert!(visual.debug_bounds("agy-file-icon-2").is_some());

        let third = visual
            .debug_bounds("agy-chip-4")
            .expect("_layout.tsx must render as one file chip");
        assert!(visual.debug_bounds("agy-file-icon-4").is_some());
        assert!(visual.debug_bounds("rich-prose-4-0").is_none());

        visual.simulate_click(first.center(), gpui::Modifiers::none());
        visual.simulate_click(third.center(), gpui::Modifiers::none());
        visual.run_until_parked();
        let opened = window
            .update(visual, |view, _, _| view.opened.borrow().clone())
            .unwrap();
        assert_eq!(
            opened,
            vec![
                "/repo/mobile/app/models/_layout.tsx",
                "/repo/mobile/app/_layout.tsx",
            ]
        );
    }

    #[test]
    fn fragmented_and_styled_file_links_keep_chip_identity() {
        // Unescaped and escaped leading underscores, brackets, and bold filename parts.
        for (md, expected_text, expected_url) in [
            (
                "[models/_layout.tsx](file:///repo/models/_layout.tsx)",
                "models/_layout.tsx",
                "file:///repo/models/_layout.tsx",
            ),
            (
                "[_layout.tsx](file:///repo/_layout.tsx)",
                "_layout.tsx",
                "file:///repo/_layout.tsx",
            ),
            (
                r"[models/\_layout.tsx](file:///repo/models/_layout.tsx)",
                "models/_layout.tsx",
                "file:///repo/models/_layout.tsx",
            ),
            (
                "[app/[id]/page.tsx](file:///repo/app/[id]/page.tsx)",
                "app/[id]/page.tsx",
                "file:///repo/app/[id]/page.tsx",
            ),
            (
                r"[app/\[id\]/page.tsx](file:///repo/app/[id]/page.tsx)",
                "app/[id]/page.tsx",
                "file:///repo/app/[id]/page.tsx",
            ),
        ] {
            let tree = crate::markdown_model::parse_full(md);
            let Block::Paragraph { runs } = &tree.blocks[0].block else {
                panic!("expected paragraph for {md}");
            };
            assert_eq!(
                runs.len(),
                1,
                "expected one coalesced run for {md}: {runs:?}"
            );
            assert_eq!(runs[0].text, expected_text);
            assert_eq!(runs[0].style.link.as_deref(), Some(expected_url));
            assert!(is_file_link_chip(&runs[0]), "expected file chip for {md}");
        }

        // Prose link with bold filename must stay a plain prose link, not split into a chip.
        let prose_tree = crate::markdown_model::parse_full(
            "[See **ModelPicker.tsx**](file:///repo/ModelPicker.tsx)",
        );
        let Block::Paragraph { runs } = &prose_tree.blocks[0].block else {
            panic!("expected paragraph");
        };
        assert!(
            !uses_rich_inline(runs),
            "prose link with bold filename should not become a partial file chip: {runs:?}"
        );

        // Two adjacent links sharing the same URL must remain separate runs.
        let adjacent_tree =
            crate::markdown_model::parse_full("[a.rs](file:///repo/a.rs)[b.rs](file:///repo/a.rs)");
        let Block::Paragraph { runs } = &adjacent_tree.blocks[0].block else {
            panic!("expected paragraph");
        };
        assert_eq!(runs.len(), 2, "adjacent links must not merge: {runs:?}");
        assert_eq!(runs[0].text, "a.rs");
        assert_eq!(runs[1].text, "b.rs");

        // Styled file link parts stay grouped into a single file-link chip.
        let styled_tree = crate::markdown_model::parse_full(
            "[models/**_layout.tsx**](file:///repo/models/_layout.tsx)",
        );
        let Block::Paragraph { runs } = &styled_tree.blocks[0].block else {
            panic!("expected paragraph");
        };
        let groups = inline_groups(runs);
        assert_eq!(groups.len(), 1);
        assert!(matches!(groups[0], InlineGroup::FileLink { .. }));

        // Mixed code and prose inside one link only chips the code span, never the prose.
        let mixed_tree =
            crate::markdown_model::parse_full("[`code` file.rs](file:///repo/file.rs)");
        let Block::Paragraph { runs } = &mixed_tree.blocks[0].block else {
            panic!("expected paragraph");
        };
        let groups = inline_groups(runs);
        assert_eq!(groups.len(), 2);
        assert!(matches!(groups[0], InlineGroup::Code { .. }));
        assert!(matches!(groups[1], InlineGroup::Prose { .. }));

        // Search highlighting must not split file link chips or inline code chips.
        let search_tree = crate::markdown_model::parse_full(
            "[models/_layout.tsx](file:///repo/models/_layout.tsx) and `models/_layout.tsx`",
        );
        let mut row = rows(&search_tree.blocks[0].block).remove(0);
        resolve_file_links(&mut row, "/repo");
        mark_row(&mut row, "layout", true);
        let Part::Text { runs, .. } = &row.part else {
            panic!("expected text row");
        };
        let groups = inline_groups(runs);
        assert_eq!(
            groups.len(),
            3,
            "search splits must stay grouped inside each chip"
        );
        assert!(matches!(groups[0], InlineGroup::FileLink { .. }));
        assert!(matches!(groups[1], InlineGroup::Prose { .. }));
        assert!(matches!(groups[2], InlineGroup::Code { .. }));
    }
}
