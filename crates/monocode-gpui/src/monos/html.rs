//! Generated HTML lives in an opaque sandbox with no app bridge or network.
//! A local HTML file's preview instead opens the file itself, as a browser
//! would, so its stylesheets, scripts and images load from beside it.
#[cfg(not(target_os = "macos"))]
use gpui::div;
use gpui::{Context, Window, prelude::*};
#[cfg(target_os = "macos")]
use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained,
    runtime::ProtocolObject,
};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSError, NSRect, NSString, NSURL};
#[cfg(target_os = "macos")]
use objc2_foundation::{NSObject, NSObjectProtocol};
#[cfg(target_os = "macos")]
use objc2_web_kit::{
    WKNavigation, WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate,
    WKNavigationType, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
};
#[cfg(target_os = "macos")]
use std::{cell::RefCell, rc::Rc, sync::Arc};
#[cfg(target_os = "macos")]
struct GuardState {
    app: gpui::AsyncApp,
    /// A file preview's folder of readable files, as a `file://` URL prefix.
    root: Option<String>,
    /// Unsaved text that replaces the file once its first load has granted
    /// read access to the folder; a load started at once would race it.
    pending: RefCell<Option<(Retained<NSString>, Retained<NSURL>)>>,
}
#[cfg(target_os = "macos")]
impl GuardState {
    fn load_pending(&self, web: &WKWebView) {
        let pending = self.pending.borrow_mut().take();
        if let Some((text, base)) = pending {
            unsafe { web.loadHTMLString_baseURL(&text, Some(&base)) };
        }
    }
}
#[cfg(target_os = "macos")]
define_class!(
    #[unsafe(super(NSObject))]
    #[name = "MonocodeArtifactNavigation"]
    #[thread_kind=MainThreadOnly]
    #[ivars=GuardState]
    struct NavigationGuard;
    unsafe impl NSObjectProtocol for NavigationGuard {}
    unsafe impl WKNavigationDelegate for NavigationGuard {
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        unsafe fn decide(
            &self,
            _: &WKWebView,
            action: &WKNavigationAction,
            reply: &block2::DynBlock<dyn Fn(WKNavigationActionPolicy)>,
        ) {
            let url = unsafe { action.request().URL() }
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string());
            let web = url
                .as_ref()
                .is_some_and(|url| url.starts_with("https://") || url.starts_with("http://"));
            let link = unsafe { action.navigationType() } == WKNavigationType::LinkActivated;
            if link
                && web
                && let Some(url) = url.as_ref()
            {
                self.ivars().app.clone().update(|cx| cx.open_url(url));
            }
            let state = self.ivars();
            let main = unsafe { action.targetFrame() }.is_none_or(|f| unsafe { f.isMainFrame() });
            let allowed = url.is_none_or(|url| {
                url.starts_with("about:blank")
                    || url.starts_with("about:srcdoc")
                    || state.root.as_ref().is_some_and(|root| {
                        // A file page keeps to its folder, and embeds web
                        // frames as a browser would; web links open outside.
                        url.starts_with(root.as_str())
                            || (!main && !link && (web || url.starts_with("data:")))
                    })
            });
            reply.call((if allowed {
                WKNavigationActionPolicy::Allow
            } else {
                WKNavigationActionPolicy::Cancel
            },));
        }
        #[unsafe(method(webView:didFinishNavigation:))]
        unsafe fn finished(&self, web: &WKWebView, _: Option<&WKNavigation>) {
            self.ivars().load_pending(web);
        }
        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        unsafe fn failed(&self, web: &WKWebView, _: Option<&WKNavigation>, _: &NSError) {
            self.ivars().load_pending(web);
        }
    }
);
#[cfg(target_os = "macos")]
struct Page {
    web: Retained<WKWebView>,
    _guard: Retained<NavigationGuard>,
    markup: Arc<str>,
}
#[cfg(target_os = "macos")]
struct Markup {
    ink: gpui::Hsla,
    accent: gpui::Hsla,
    html: Arc<str>,
}
/// A local HTML file to preview: its path, the folder its page may read
/// from, and whether `body` holds edits not yet on disk.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct LocalFile {
    pub path: std::path::PathBuf,
    pub root: std::path::PathBuf,
    pub unsaved: bool,
}
pub(crate) struct Html {
    body: String,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    file: Option<LocalFile>,
    interactive: bool,
    #[cfg(target_os = "macos")]
    markup: Option<Markup>,
    #[cfg(target_os = "macos")]
    view: crate::native_view::NativeView,
    #[cfg(target_os = "macos")]
    page: Rc<RefCell<Option<Page>>>,
}
fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn sandbox(body: &str) -> String {
    let color = |value: gpui::Hsla| {
        let value: gpui::Rgba = value.into();
        format!(
            "#{:02x}{:02x}{:02x}",
            (value.r * 255.) as u8,
            (value.g * 255.) as u8,
            (value.b * 255.) as u8
        )
    };
    let ink: gpui::Rgba = crate::theme::content(1.).into();
    let foreground = color(crate::theme::content(1.));
    let accent = color(crate::theme::accent_color());
    let light = ink.r * 0.2126 + ink.g * 0.7152 + ink.b * 0.0722 < 0.5;
    let background = if light { "#fafafa" } else { "#141414" };
    let muted = if light { "#737373" } else { "#969696" };
    let surface = if light { "#eeeeee" } else { "#222222" };
    let border = if light { "#d4d4d4" } else { "#383838" };
    let source = format!(
        "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; worker-src blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'\"><meta name=viewport content=\"width=device-width,initial-scale=1\"><style>:root{{--background:{background};--foreground:{foreground};--muted:{muted};--surface:{surface};--border:{border};--accent:{accent};--link:{accent};--positive:#10b981;--negative:#f43f5e;--chart-1:{accent};--chart-2:#10b981;--chart-3:#f59e0b;--chart-4:#f43f5e;--chart-5:#a78bfa;--chart-6:#22d3ee;--font-sans:system-ui;--font-mono:ui-monospace,monospace;--radius:10px;color-scheme:{scheme}}}body{{font:14px var(--font-sans);margin:20px;color:var(--foreground);background:var(--background)}}a{{color:var(--link)}}</style>{body}",
        scheme = if light { "light" } else { "dark" }
    );
    format!(
        "<!doctype html><style>html,body,iframe{{margin:0;border:0;width:100%;height:100%;overflow:hidden;background:{background}}}</style><iframe sandbox=\"allow-scripts\" referrerpolicy=\"no-referrer\" srcdoc=\"{}\"></iframe>",
        escape(&source)
    )
}
impl Html {
    pub(crate) fn new(body: String) -> Self {
        Self {
            body,
            file: None,
            interactive: true,
            #[cfg(target_os = "macos")]
            markup: None,
            #[cfg(target_os = "macos")]
            view: crate::native_view::NativeView::new(),
            #[cfg(target_os = "macos")]
            page: Rc::default(),
        }
    }
    /// A file's preview: the page as written, without the generated
    /// documents' theme or sandbox.
    pub(crate) fn file(body: String, file: LocalFile) -> Self {
        let mut html = Self::new(body);
        html.file = Some(file);
        html
    }
    #[cfg(test)]
    pub(crate) fn local_file(&self) -> Option<&LocalFile> {
        self.file.as_ref()
    }
    #[cfg(target_os = "macos")]
    fn markup(&mut self) -> Arc<str> {
        if self.file.is_some() {
            if self.markup.is_none() {
                self.markup = Some(Markup {
                    ink: gpui::Hsla::default(),
                    accent: gpui::Hsla::default(),
                    html: self.body.as_str().into(),
                });
            }
            return self.markup.as_ref().unwrap().html.clone();
        }
        let ink = crate::theme::content(1.);
        let accent = crate::theme::accent_color();
        if self
            .markup
            .as_ref()
            .is_none_or(|m| m.ink != ink || m.accent != accent)
        {
            self.markup = Some(Markup {
                ink,
                accent,
                html: sandbox(&self.body).into(),
            });
        }
        self.markup.as_ref().unwrap().html.clone()
    }
    pub(super) fn set_interactive(&mut self, interactive: bool) {
        if self.interactive != interactive {
            self.interactive = interactive;
        }
    }
    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn painted(&self) -> bool {
        self.view.painted()
    }
}
/// Pauses the page's video and audio; it cannot be seen or stopped otherwise.
#[cfg(target_os = "macos")]
fn pause_media(web: &WKWebView) {
    unsafe {
        if web.respondsToSelector(objc2::sel!(pauseAllMediaPlaybackWithCompletionHandler:)) {
            let done: Option<&block2::Block<dyn Fn()>> = None;
            let _: () = msg_send![web, pauseAllMediaPlaybackWithCompletionHandler: done];
        }
    }
}
impl gpui::Render for Html {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(target_os = "macos")]
        {
            let html = self.markup();
            let file = self.file.as_ref().map(|file| {
                (
                    file.path.to_string_lossy().into_owned(),
                    file.root.to_string_lossy().into_owned(),
                    file.unsaved,
                )
            });
            let app = cx.to_async();
            let page = self.page.clone();
            let built = page.clone();
            let markup = html.clone();
            self.view.element(
                self.interactive,
                move |mtm| {
                    let page = Page::open(&markup, file, app, mtm);
                    let web = page.web.clone();
                    built.replace(Some(page));
                    crate::native_view::Content {
                        view: Retained::into_super(web.clone()),
                        stop: Box::new(move || pause_media(&web)),
                    }
                },
                move |zoom| {
                    if let Some(page) = page.borrow_mut().as_mut() {
                        page.update(&html, zoom);
                    }
                },
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = cx;
            div().p_4().child(self.body.clone()).into_any_element()
        }
    }
}
#[cfg(target_os = "macos")]
impl Page {
    fn open(
        html: &Arc<str>,
        file: Option<(String, String, bool)>,
        app: gpui::AsyncApp,
        mtm: MainThreadMarker,
    ) -> Self {
        // No message handlers, file base URL,
        // app credentials or persistent website data are installed.
        unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            config
                .preferences()
                .setJavaScriptCanOpenWindowsAutomatically(false);
            config.setWebsiteDataStore(&WKWebsiteDataStore::nonPersistentDataStore(mtm));
            let web = WKWebView::initWithFrame_configuration(
                WKWebView::alloc(mtm),
                NSRect::ZERO,
                &config,
            );
            let urls = file.map(|(path, root, unsaved)| {
                let path = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path), false);
                let root = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&root), true);
                (path, root, unsaved)
            });
            let guard = NavigationGuard::alloc(mtm).set_ivars(GuardState {
                app,
                root: urls
                    .as_ref()
                    .and_then(|(_, root, _)| root.absoluteString().map(|root| root.to_string())),
                pending: RefCell::new(urls.as_ref().and_then(|(path, _, unsaved)| {
                    unsaved.then(|| (NSString::from_str(html), path.clone()))
                })),
            });
            let guard: Retained<NavigationGuard> = msg_send![super(guard), init];
            web.setNavigationDelegate(Some(ProtocolObject::from_ref(&*guard)));
            if let Some((path, root, _)) = &urls {
                web.loadFileURL_allowingReadAccessToURL(path, root);
            } else {
                web.loadHTMLString_baseURL(&NSString::from_str(html), None);
            }
            Self {
                web,
                _guard: guard,
                markup: html.clone(),
            }
        }
    }
    fn update(&mut self, html: &Arc<str>, zoom: f32) {
        unsafe {
            if !Arc::ptr_eq(&self.markup, html) {
                self.web
                    .loadHTMLString_baseURL(&NSString::from_str(html), None);
                self.markup = html.clone();
            }
            if self.web.pageZoom() != f64::from(zoom) {
                self.web.setPageZoom(f64::from(zoom));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generated_markup_cannot_escape_the_opaque_iframe() {
        let html = sandbox("\"><script>window.top.postMessage('x','*')</script>");
        assert!(html.contains("sandbox=\"allow-scripts\""));
        assert!(!html.contains("allow-same-origin"));
        assert!(html.contains("connect-src 'none'"));
        assert!(html.contains("&lt;script&gt;"));
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn file_previews_show_the_page_as_written() {
        let body = "<!doctype html><link rel=stylesheet href=style.css><h1>Page</h1>";
        let mut html = Html::file(
            body.into(),
            LocalFile {
                path: "/project/site/index.html".into(),
                root: "/project".into(),
                unsaved: false,
            },
        );
        assert_eq!(&*html.markup(), body);
    }
}
