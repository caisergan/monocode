//! AVPlayerView supplies the platform's playback controls for video previews.
use crate::native_view::{Content, NativeView};
use gpui::AnyElement;
use objc2::{
    class, msg_send,
    rc::{Allocated, Retained},
    runtime::AnyObject,
};
use objc2_app_kit::NSView;
use objc2_foundation::{NSRect, NSSize, NSString, NSURL};
use std::{cell::RefCell, rc::Rc};

#[link(name = "AVKit", kind = "framework")]
unsafe extern "C" {}
#[link(name = "AVFoundation", kind = "framework")]
unsafe extern "C" {}

#[derive(Clone, Copy)]
#[repr(C)]
struct MediaTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}
unsafe impl objc2::Encode for MediaTime {
    const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
        "?",
        &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
    );
}
pub(super) struct Video {
    path: String,
    view: NativeView,
    player: Rc<RefCell<Option<Retained<AnyObject>>>>,
}
fn pause(player: &AnyObject) {
    unsafe {
        let _: () = msg_send![player, pause];
    }
}
impl Video {
    pub(super) fn new(path: String) -> Self {
        Self {
            path,
            view: NativeView::new(),
            player: Rc::default(),
        }
    }
    pub(super) fn pause(&self) {
        if let Some(player) = self.player.borrow().as_ref() {
            pause(player);
        }
    }
    #[cfg(test)]
    pub(super) fn painted(&self) -> bool {
        self.view.painted()
    }
    pub(super) fn metadata(&self) -> Option<(u32, u32, f64, bool)> {
        let player = self.player.borrow();
        let player = player.as_ref()?;
        unsafe {
            let item: Option<Retained<AnyObject>> = msg_send![player, currentItem];
            let item = item?;
            let status: isize = msg_send![&item, status];
            if status == 0 {
                return None;
            }
            let size: NSSize = msg_send![&item, presentationSize];
            let time: MediaTime = msg_send![&item, duration];
            Some((
                size.width as u32,
                size.height as u32,
                if time.timescale > 0 {
                    time.value as f64 / time.timescale as f64
                } else {
                    0.
                },
                status == -1,
            ))
        }
    }
    pub(super) fn element(&self) -> AnyElement {
        let path = self.path.clone();
        let slot = self.player.clone();
        self.view.element(
            true,
            move |_| unsafe {
                let allocated: Allocated<NSView> = msg_send![class!(AVPlayerView), alloc];
                let view: Retained<NSView> = msg_send![allocated, initWithFrame: NSRect::ZERO];
                let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
                let player: Retained<AnyObject> = msg_send![class!(AVPlayer), playerWithURL: &*url];
                let _: () = msg_send![&view, setPlayer: &*player];
                let _: () = msg_send![&view, setControlsStyle: 1isize];
                let _: () = msg_send![&view, setShowsFullScreenToggleButton: true];
                let _: () = msg_send![
                    &view,
                    setVideoGravity: &*NSString::from_str("AVLayerVideoGravityResizeAspect")
                ];
                slot.replace(Some(player.clone()));
                Content {
                    view,
                    stop: Box::new(move || pause(&player)),
                }
            },
            |_| {},
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::{Encode, sel};
    #[test]
    fn native_player_metadata_encodings_match_avfoundation() {
        let item = class!(AVPlayerItem);
        for (selector, expected) in [
            (sel!(duration), MediaTime::ENCODING),
            (sel!(presentationSize), NSSize::ENCODING),
            (sel!(status), isize::ENCODING),
        ] {
            let method = item
                .instance_method(selector)
                .expect("AVPlayerItem metadata selector");
            let actual = method.return_type();
            let actual = actual.to_str().unwrap();
            assert!(
                expected.equivalent_to_str(actual),
                "{selector}: expected {expected}, actual {actual}"
            );
        }
    }
}
