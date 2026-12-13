//! Paint the display's picture inside an opaque window. No screen capture.
use gpui::{Context, DisplayId, Div, ObjectFit, Resource, Window, div, img, prelude::*};
use objc2_app_kit::NSWorkspace;

#[derive(Default)]
pub(super) struct Wallpaper {
    display: Option<DisplayId>,
    source: Option<Resource>,
    expanded: Option<bool>,
}

impl Wallpaper {
    pub(super) fn invalidate(&mut self) {
        self.expanded = None;
    }

    fn remember(&mut self, display: Option<DisplayId>, source: Option<Resource>, expanded: bool) {
        // A native full-screen Space may have no desktop of its own. Keep the
        // URL obtained in windowed mode, but never borrow another screen's.
        if source.is_some() || !expanded || self.display != display {
            self.source = source;
        }
        self.display = display;
        self.expanded = Some(expanded);
    }

    pub(super) fn layer(
        &mut self,
        expanded: bool,
        window: &mut Window,
        cx: &mut Context<super::Shell>,
    ) -> Option<Div> {
        let refresh = self.expanded != Some(expanded);
        if refresh {
            let display = window.display(cx).map(|d| d.id());
            let source = crate::traffic_lights::ns_window(window)
                .and_then(|w| w.screen())
                .and_then(|screen| NSWorkspace::sharedWorkspace().desktopImageURLForScreen(&screen))
                .and_then(|url| url.to_file_path())
                .map(Resource::from);
            self.remember(display, source, expanded);
        }
        if !expanded {
            return None;
        }
        let source = self.source.as_ref()?;
        let view = cx.entity_id();
        let image = crate::image_memory::images(cx)
            .update(cx, |cache, cx| {
                if refresh {
                    cache.retry_failed(source);
                }
                cache.load_for_view(source, view, cx)
            })?
            .ok()?;
        Some(
            div()
                .debug_selector(|| "desktop-wallpaper".into())
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .overflow_hidden()
                .child(
                    img(image)
                        .size_full()
                        .object_fit(ObjectFit::Cover)
                        .opacity(0.24),
                ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{inset_chrome_wash, inset_pane_fill, pane_fill, shell_fill};

    fn fixture() -> Resource {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("assets/monocode.png")
            .into()
    }

    #[test]
    fn fullscreen_space_uses_only_its_own_displays_picture() {
        let mut wallpaper = Wallpaper::default();
        let display = Some(DisplayId::from(1u64));
        wallpaper.remember(display, Some(fixture()), false);
        wallpaper.invalidate();
        wallpaper.remember(display, None, true);
        assert_eq!(wallpaper.source, Some(fixture()));
        wallpaper.remember(Some(DisplayId::from(2u64)), None, true);
        assert!(wallpaper.source.is_none());
    }

    #[gpui::test]
    fn unavailable_image_never_exposes_desktop_and_restore_returns_glass(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, _, _) = super::super::tests::window(cx);
        for expanded in [true, false] {
            window
                .update(cx, |_, window, cx| {
                    window.toggle_fullscreen();
                    cx.notify();
                })
                .unwrap();
            cx.refresh().unwrap();
            cx.run_until_parked();
            window
                .update(cx, |shell, _, _| {
                    assert_eq!(shell.window_glass, Some(!expanded));
                    assert_eq!(shell_fill().a == 1., expanded);
                    assert_eq!(crate::theme::wallpaper_active(), expanded);
                    assert_eq!(inset_chrome_wash().a == 0., expanded);
                })
                .unwrap();
        }
    }

    #[gpui::test]
    fn wallpaper_covers_chrome_and_replaces_pane_artwork(cx: &mut gpui::TestAppContext) {
        let (window, _, _) = super::super::tests::window(cx);
        let size = window
            .update(cx, |shell, window, cx| {
                window.toggle_fullscreen();
                shell.wallpaper.remember(None, Some(fixture()), true);
                let p = &mut shell.workspace.preferences;
                p.chat_background = Some("ignored.png".into());
                p.sidebar_opacity = 100;
                p.body_glass = false;
                cx.notify();
                window.viewport_size()
            })
            .unwrap();
        cx.refresh().unwrap();
        cx.run_until_parked();
        window
            .update(cx, |shell, _, _| {
                assert_eq!(shell.window_glass, Some(false));
                assert!(shell.backgrounds.is_empty());
                assert_eq!(shell_fill().a, 1.);
                assert_eq!(pane_fill().a, 0.);
                assert_eq!(inset_pane_fill().a, 0.);
                assert_eq!(inset_chrome_wash().a, 0.);
            })
            .unwrap();
        let mut visual = gpui::VisualTestContext::from_window(window.into(), cx);
        let bounds = visual.debug_bounds("desktop-wallpaper").unwrap();
        assert_eq!(bounds.origin, gpui::Point::default());
        assert_eq!(bounds.size, size);
    }
}
