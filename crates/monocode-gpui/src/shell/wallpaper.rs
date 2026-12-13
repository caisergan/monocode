//! The current display's wallpaper, without capturing windows or Finder icons.
use gpui::{Context, Div, ObjectFit, Resource, Window, div, img, prelude::*};
use objc2_app_kit::NSWorkspace;

#[derive(Default)]
pub(super) enum Wallpaper {
    #[default]
    Unresolved,
    Unavailable,
    Image(Resource),
}

impl Wallpaper {
    // Resolve once per window geometry or activation change, including negative
    // results. NSWorkspace can return no file for a dynamic desktop.
    fn resolve(
        &mut self,
        expanded: bool,
        lookup: impl FnOnce() -> Option<Resource>,
    ) -> Option<&Resource> {
        if !expanded {
            *self = Self::Unresolved;
            return None;
        }
        if matches!(self, Self::Unresolved) {
            *self = lookup().map_or(Self::Unavailable, Self::Image);
        }
        match self {
            Self::Image(resource) => Some(resource),
            _ => None,
        }
    }

    pub(super) fn layer(
        &mut self,
        enabled: bool,
        window: &mut Window,
        cx: &mut Context<super::Shell>,
    ) -> Option<Div> {
        let expanded = enabled
            && (window.is_fullscreen() || window.is_simple_fullscreen() || window.is_maximized());
        let source = self.resolve(expanded, || {
            let screen = crate::traffic_lights::ns_window(window)?.screen()?;
            NSWorkspace::sharedWorkspace()
                .desktopImageURLForScreen(&screen)?
                .to_file_path()
                .map(Resource::from)
        })?;
        let view = cx.entity_id();
        let image = crate::image_memory::images(cx)
            .update(cx, |cache, cx| cache.load_for_view(source, view, cx))?
            .ok()?;
        Some(
            div()
                .absolute()
                .size_full()
                .overflow_hidden()
                .child(
                    img(image)
                        .absolute()
                        .size_full()
                        .object_fit(ObjectFit::Cover),
                )
                .child(div().absolute().size_full().bg(crate::theme::shell_fill())),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_once_until_restored_and_retries_unavailable_desktops() {
        let mut wallpaper = Wallpaper::default();
        assert!(wallpaper.resolve(false, || panic!()).is_none());
        assert!(wallpaper.resolve(true, || None).is_none());
        assert!(wallpaper.resolve(true, || panic!()).is_none());
        assert!(wallpaper.resolve(false, || panic!()).is_none());
        let file = Resource::from(std::path::PathBuf::from("desktop.jpg"));
        assert_eq!(wallpaper.resolve(true, || Some(file.clone())), Some(&file));
        assert_eq!(wallpaper.resolve(true, || panic!()), Some(&file));
        assert!(wallpaper.resolve(false, || panic!()).is_none());
    }

    #[gpui::test]
    fn fullscreen_replaces_blur_only_until_restore_or_custom_background(
        cx: &mut gpui::TestAppContext,
    ) {
        let (window, _, _) = super::super::tests::window(cx);
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/monocode.png");
        let refresh = |cx: &mut gpui::TestAppContext, glass: bool| {
            cx.refresh().unwrap();
            cx.run_until_parked();
            window
                .update(cx, |shell, _, _| {
                    assert_eq!(shell.window_glass, Some(glass))
                })
                .unwrap();
        };
        refresh(cx, true);
        window
            .update(cx, |shell, window, cx| {
                window.toggle_fullscreen();
                shell.wallpaper = Wallpaper::Image(file.clone().into());
                cx.notify();
            })
            .unwrap();
        refresh(cx, false);
        window
            .update(cx, |shell, window, cx| {
                window.toggle_fullscreen();
                assert!(matches!(shell.wallpaper, Wallpaper::Image(_)));
                cx.notify();
            })
            .unwrap();
        refresh(cx, true);
        window
            .update(cx, |shell, window, cx| {
                window.toggle_fullscreen();
                shell.wallpaper = Wallpaper::Image(file.clone().into());
                shell.workspace.preferences.chat_background =
                    Some(file.to_string_lossy().into_owned());
                cx.notify();
            })
            .unwrap();
        refresh(cx, true);
    }
}
