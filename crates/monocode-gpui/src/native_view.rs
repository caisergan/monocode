//! Hosts AppKit views, such as video players and web pages, inside GPUI panes.
//!
//! AppKit keeps a subview on screen, above everything GPUI draws, until it is
//! told otherwise. So each frame settles every host once it has painted: a
//! view the frame left out is hidden and stopped, and one that menus, toasts
//! or peeking panels overlap is cut away beneath them. A view that did not
//! change is left alone, because hiding and showing one resets its hover
//! tracking, controls and keyboard focus.
use gpui::{AnyElement, App, Bounds, HitboxBehavior, HitboxId, Pixels, Window, canvas, prelude::*};
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, class, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, NSObjectProtocol},
};
use objc2_app_kit::{NSView, NSWindowOrderingMode};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    cell::{Cell, RefCell},
    ffi::c_void,
    rc::{Rc, Weak},
};

#[link(name = "QuartzCore", kind = "framework")]
unsafe extern "C" {}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPathCreateMutable() -> *mut CGPath;
    fn CGPathAddRect(path: *mut CGPath, transform: *const c_void, rect: NSRect);
    fn CGPathRelease(path: *mut CGPath);
}
#[repr(C)]
struct CGPath {
    _private: [u8; 0],
}
unsafe impl objc2::RefEncode for CGPath {
    const ENCODING_REF: objc2::Encoding =
        objc2::Encoding::Pointer(&objc2::Encoding::Struct("CGPath", &[]));
}

struct ClipState {
    interactive: Cell<bool>,
    /// The parts not covered by anything GPUI draws above, in own coordinates.
    visible: RefCell<Vec<NSRect>>,
}
define_class!(
    #[unsafe(super(NSView))]
    #[name = "MonocodeNativeClip"]
    #[thread_kind = MainThreadOnly]
    #[ivars = ClipState]
    struct Clip;
    unsafe impl NSObjectProtocol for Clip {}
    impl Clip {
        #[unsafe(method(isFlipped))]
        fn flipped(&self) -> bool { true }

        #[unsafe(method_id(hitTest:))]
        fn hit_test(&self, point: NSPoint) -> Option<Retained<NSView>> {
            let frame = self.frame();
            let superview = unsafe { self.superview() };
            let own = self.convertPoint_fromView(point, superview.as_deref());
            let state = self.ivars();
            let open = state.interactive.get()
                && frame.size.width > 0.
                && state.visible.borrow().iter().any(|r| contains(r, own));
            if open {
                unsafe { msg_send![super(self), hitTest: point] }
            } else {
                None
            }
        }
    }
);
fn contains(rect: &NSRect, at: NSPoint) -> bool {
    at.x >= rect.origin.x
        && at.y >= rect.origin.y
        && at.x < rect.origin.x + rect.size.width
        && at.y < rect.origin.y + rect.size.height
}

/// What a host shows, and how to stop it once it leaves the screen.
pub(crate) struct Content {
    pub view: Retained<NSView>,
    /// Pauses playback. The view may be shown again afterwards.
    pub stop: Box<dyn Fn()>,
}
struct Hosted {
    clip: Retained<Clip>,
    content: Content,
    /// Whether the last frame painted it, even if a dialog then hid it.
    open: Cell<bool>,
}
impl Hosted {
    fn new(content: Content, mtm: MainThreadMarker) -> Self {
        let clip = Clip::alloc(mtm).set_ivars(ClipState {
            interactive: Cell::new(true),
            visible: RefCell::default(),
        });
        let clip: Retained<Clip> = unsafe { msg_send![super(clip), initWithFrame: NSRect::ZERO] };
        clip.setWantsLayer(true);
        clip.setClipsToBounds(true);
        clip.setHidden(true);
        clip.addSubview(&content.view);
        Self {
            clip,
            content,
            open: Cell::new(false),
        }
    }
    fn leave(&self) {
        if self.open.replace(false) {
            (self.content.stop)();
            self.clip.setHidden(true);
        }
    }
    fn settle(&self, placement: &Placement, covers: &[Bounds<Pixels>], zoom: f32) {
        let clip = &self.clip;
        self.open.set(true);
        clip.ivars().interactive.set(placement.interactive);
        if clip.frame() != placement.frame {
            clip.setFrame(placement.frame);
        }
        if self.content.view.frame() != placement.content {
            self.content.view.setFrame(placement.content);
        }
        let visible: Vec<NSRect> = uncovered(placement.clipped, covers)
            .into_iter()
            .map(|part| {
                let part = part.map(|v| v * zoom);
                let origin = placement.clipped.origin.map(|v| v * zoom);
                rect(part - origin)
            })
            .collect();
        if *clip.ivars().visible.borrow() != visible {
            let full = NSRect::new(NSPoint::ZERO, placement.frame.size);
            set_mask(clip, (visible != [full]).then_some(&visible));
            clip.ivars().visible.replace(visible);
        }
        // Covered, it keeps playing: the preview is still open underneath.
        let hidden = clip.ivars().visible.borrow().is_empty();
        if clip.isHidden() != hidden {
            clip.setHidden(hidden);
        }
    }
}
fn rect(bounds: Bounds<Pixels>) -> NSRect {
    NSRect::new(
        NSPoint::new(bounds.origin.x.into(), bounds.origin.y.into()),
        NSSize::new(bounds.size.width.into(), bounds.size.height.into()),
    )
}
/// Shows only `parts` of the clip, or all of it. A flipped view's layer is
/// flipped too, so the mask shares the view's top-left coordinates.
fn set_mask(clip: &Clip, parts: Option<&Vec<NSRect>>) {
    unsafe {
        let layer: Option<Retained<AnyObject>> = msg_send![clip, layer];
        let Some(layer) = layer else { return };
        let mask: Option<Retained<AnyObject>> = parts.map(|parts| {
            let mask: Retained<AnyObject> = msg_send![class!(CAShapeLayer), layer];
            let path = CGPathCreateMutable();
            for part in parts {
                CGPathAddRect(path, std::ptr::null(), *part);
            }
            let _: () = msg_send![&mask, setPath: path.cast_const()];
            CGPathRelease(path);
            mask
        });
        let _: () = msg_send![&layer, setMask: mask.as_deref()];
    }
}
/// `area` less every cover, as rectangles that do not overlap.
fn uncovered(area: Bounds<Pixels>, covers: &[Bounds<Pixels>]) -> Vec<Bounds<Pixels>> {
    let mut parts = vec![area];
    for cover in covers {
        parts = parts
            .into_iter()
            .flat_map(|part| {
                let hole = part.intersect(cover);
                if hole.is_empty() {
                    return vec![part];
                }
                let (left, right) = (part.left(), part.right());
                [
                    (left, part.top(), right, hole.top()),
                    (left, hole.bottom(), right, part.bottom()),
                    (left, hole.top(), hole.left(), hole.bottom()),
                    (hole.right(), hole.top(), right, hole.bottom()),
                ]
                .into_iter()
                .map(|(l, t, r, b)| Bounds::from_corners(gpui::point(l, t), gpui::point(r, b)))
                .filter(|part| !part.is_empty())
                .collect()
            })
            .collect();
    }
    parts
}

struct Placement {
    /// Identifies the view's place in the frame's paint order.
    hitbox: HitboxId,
    /// The part inside GPUI's content mask, in GPUI's pixels.
    clipped: Bounds<Pixels>,
    /// The clip's frame in the window, in points.
    frame: NSRect,
    /// The content's full frame within the clip, in points.
    content: NSRect,
    interactive: bool,
}
#[derive(Default)]
struct Slot {
    hosted: RefCell<Option<Hosted>>,
    /// Where the current frame painted the view, if it did.
    placement: RefCell<Option<Placement>>,
    painted: Cell<bool>,
}
thread_local! {
    static LIVE: RefCell<Vec<Weak<Slot>>> = const { RefCell::new(Vec::new()) };
    /// Whether the current frame painted a scrim over the whole window.
    static SCRIM: Cell<bool> = const { Cell::new(false) };
}

/// A native view owned by a GPUI view. Dropping it removes the native view.
pub(crate) struct NativeView {
    slot: Rc<Slot>,
}
impl NativeView {
    pub(crate) fn new() -> Self {
        let slot = Rc::new(Slot::default());
        LIVE.with(|live| live.borrow_mut().push(Rc::downgrade(&slot)));
        Self { slot }
    }
    /// Fills its parent with the view, created by `build` when first painted.
    /// `update` runs with every later paint, given the interface zoom. The
    /// element must paint in every frame that shows it, so no ancestor below
    /// the window's root may be cached.
    pub(crate) fn element(
        &self,
        interactive: bool,
        build: impl FnOnce(MainThreadMarker) -> Content + 'static,
        update: impl FnOnce(f32) + 'static,
    ) -> AnyElement {
        let slot = self.slot.clone();
        canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal).id,
            move |bounds, hitbox, window, _| {
                let clipped = bounds.intersect(&window.content_mask().bounds);
                if clipped.is_empty() {
                    return;
                }
                slot.painted.set(true);
                let Ok(handle) = HasWindowHandle::window_handle(window) else {
                    return;
                };
                let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
                    return;
                };
                let Some(mtm) = MainThreadMarker::new() else {
                    return;
                };
                // GPUI keeps its AppKit content view alive throughout paint.
                let parent = unsafe { &*handle.ns_view.as_ptr().cast::<NSView>() };
                let mut hosted = slot.hosted.borrow_mut();
                let hosted = hosted.get_or_insert_with(|| Hosted::new(build(mtm), mtm));
                // AppKit frames are in window points; GPUI's are divided by
                // the interface zoom.
                let zoom = window.content_zoom();
                update(zoom);
                let mut frame = rect(clipped.map(|v| v * zoom));
                if !parent.isFlipped() {
                    frame.origin.y =
                        parent.bounds().size.height - frame.origin.y - frame.size.height;
                }
                // The content keeps its full layout size while its clip
                // follows GPUI's moving content mask.
                let content = rect((bounds - clipped.origin).map(|v| v * zoom));
                slot.placement.replace(Some(Placement {
                    hitbox,
                    clipped,
                    frame,
                    content,
                    interactive,
                }));
                if unsafe { hosted.clip.superview() }
                    .as_deref()
                    .is_none_or(|view| !std::ptr::eq(view, parent))
                {
                    parent.addSubview_positioned_relativeTo(
                        &hosted.clip,
                        NSWindowOrderingMode::Above,
                        None,
                    );
                }
            },
        )
        .size_full()
        .into_any_element()
    }
    #[cfg(test)]
    pub(crate) fn painted(&self) -> bool {
        self.slot.painted.get()
    }
}
impl Drop for NativeView {
    fn drop(&mut self) {
        if let Some(hosted) = self.slot.hosted.borrow_mut().take() {
            (hosted.content.stop)();
            hosted.clip.removeFromSuperview();
        }
    }
}

/// Marks the frame as showing a dialog over the whole window. Its card alone
/// blocks the mouse, so the frame's hitboxes do not reveal its scrim.
pub(crate) fn scrim_marker() -> impl IntoElement {
    canvas(|_, _, _| {}, |_, _, _, _| SCRIM.set(true))
        .absolute()
        .size_0()
}

/// Called as the window's root renders, which it does for every frame. Once
/// the frame has painted, each native view is shown where it was painted, or
/// hidden and stopped if it was not.
pub(crate) fn begin_frame(window: &Window, cx: &mut App) {
    let slots = LIVE.with(|live| {
        let mut live = live.borrow_mut();
        live.retain(|slot| slot.strong_count() > 0);
        live.clone()
    });
    if slots.is_empty() {
        return;
    }
    SCRIM.set(false);
    for slot in slots.iter().filter_map(Weak::upgrade) {
        slot.painted.set(false);
        slot.placement.take();
    }
    // Effects run once the draw that called this has finished.
    window.defer(cx, |window, _| {
        let slots = LIVE.with(|live| live.borrow().clone());
        for slot in slots.iter().filter_map(Weak::upgrade) {
            let hosted = slot.hosted.borrow();
            let Some(hosted) = hosted.as_ref() else {
                continue;
            };
            let placement = slot.placement.borrow();
            let Some(placement) = placement.as_ref() else {
                hosted.leave();
                continue;
            };
            let covers = if SCRIM.get() {
                vec![placement.clipped]
            } else if placement.interactive {
                window.occluders(placement.hitbox)
            } else {
                // A page sliding away is under its own mouse shield.
                Vec::new()
            };
            hosted.settle(placement, &covers, window.content_zoom());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{Context, Entity, TestAppContext, deferred, div, point, px, size};

    fn area(x: f32, y: f32, w: f32, h: f32) -> Bounds<Pixels> {
        Bounds::new(point(px(x), px(y)), size(px(w), px(h)))
    }
    fn total(parts: &[Bounds<Pixels>]) -> f32 {
        parts
            .iter()
            .map(|b| b.size.width.as_f32() * b.size.height.as_f32())
            .sum()
    }

    /// Stands in for a panel whose menu opens over a native view beside it.
    struct Panel {
        menu: bool,
        renders: usize,
    }
    impl Render for Panel {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            self.renders += 1;
            div().size_full().when(self.menu, |d| {
                d.child(deferred(
                    div()
                        .absolute()
                        .top(px(20.))
                        .left(px(150.))
                        .size(px(100.))
                        .occlude(),
                ))
            })
        }
    }
    struct Root {
        panel: Entity<Panel>,
        view: Rc<Cell<Option<HitboxId>>>,
    }
    impl Render for Root {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let view = self.view.clone();
            div()
                .size_full()
                .child(
                    canvas(
                        move |bounds, window, _| {
                            let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
                            view.set(Some(hitbox.id));
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .top_0()
                    .left(px(200.))
                    .size(px(200.)),
                )
                .child(
                    self.panel
                        .clone()
                        .cached(gpui::StyleRefinement::default().w(px(200.)).h(px(200.))),
                )
        }
    }
    #[gpui::test]
    fn a_menu_from_a_reused_panel_still_covers_the_view(cx: &mut TestAppContext) {
        let window = cx.add_window(|_, cx| Root {
            panel: cx.new(|_| Panel {
                menu: false,
                renders: 0,
            }),
            view: Rc::default(),
        });
        let covers = |cx: &mut TestAppContext| {
            cx.run_until_parked();
            window
                .update(cx, |root, window, _| {
                    window.occluders(root.view.get().unwrap())
                })
                .unwrap()
        };
        assert!(covers(cx).is_empty());
        let panel = window
            .root(cx)
            .unwrap()
            .read_with(cx, |r, _| r.panel.clone());
        panel.update(cx, |panel, cx| {
            panel.menu = true;
            cx.notify();
        });
        assert_eq!(covers(cx), [area(150., 20., 100., 100.)]);
        // Another part of the window redraws; the panel's frame is replayed.
        let renders = panel.read_with(cx, |p, _| p.renders);
        window.update(cx, |_, _, cx| cx.notify()).unwrap();
        assert_eq!(covers(cx), [area(150., 20., 100., 100.)]);
        assert_eq!(panel.read_with(cx, |p, _| p.renders), renders);
        panel.update(cx, |panel, cx| {
            panel.menu = false;
            cx.notify();
        });
        assert!(covers(cx).is_empty());
    }

    #[test]
    fn covers_cut_away_only_what_they_overlap() {
        let view = area(100., 100., 200., 100.);
        assert_eq!(uncovered(view, &[]), [view]);
        // Beside the view, touching its edge.
        assert_eq!(uncovered(view, &[area(0., 100., 100., 100.)]), [view]);
        // A menu in the middle, and a submenu overlapping it.
        let menu = area(150., 120., 40., 40.);
        let submenu = area(180., 130., 40., 40.);
        let parts = uncovered(view, &[menu, submenu]);
        assert_eq!(total(&parts), 20_000. - (1_600. + 1_600. - 10. * 30.));
        for (ix, part) in parts.iter().enumerate() {
            assert!(part.intersect(&menu).is_empty());
            assert!(part.intersect(&submenu).is_empty());
            assert!(parts[ix + 1..].iter().all(|b| b.intersect(part).is_empty()));
        }
        // A menu hanging over the corner, and a dialog over everything.
        assert_eq!(
            total(&uncovered(view, &[area(0., 0., 150., 150.)])),
            17_500.
        );
        assert!(uncovered(view, &[area(0., 0., 900., 900.)]).is_empty());
    }
}
