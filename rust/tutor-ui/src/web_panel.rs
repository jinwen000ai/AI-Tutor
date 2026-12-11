//! The shared web page: Xiao Lan and the child look at one page together.
//!
//! The computer runs a headless Edge or Chrome only after the child asks for
//! it (backend: shared_browser). The page element (frontend/web-panel.js) and
//! the headset screen (frontend/xr-web.js) draw its picture and carry clicks,
//! scrolling and typing over the shared stream. Opening, history, closing and
//! the draft actions come here as `web-action` events, so the app calls the
//! backend, keeps the draft and shows the errors.
use serde_json::{json, Value};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use web_sys::{Document, Event};
use yew::Callback;

/// Longest address or search the backend accepts (shared_browser::guard::MAX_URL).
pub const MAX_INPUT: usize = 2048;
/// Longest text typed into the page at once (shared_browser::MAX_TEXT).
pub const MAX_TEXT: usize = 500;

/// The page's lifecycle as `/api/state` reports it under `shared_browser`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Off,
    Starting,
    Ready,
    Error,
}

impl Phase {
    pub fn of(status: &Value) -> Self {
        match status["state"].as_str() {
            Some("starting") => Phase::Starting,
            Some("ready") => Phase::Ready,
            Some("error") => Phase::Error,
            _ => Phase::Off,
        }
    }
}

/// Whether this computer has Edge or Chrome to show a page with.
pub fn available(status: &Value) -> bool {
    status["available"].as_bool() == Some(true)
}

/// The page's address while it shows a web page, for opening it again.
fn current_url(status: &Value) -> Option<String> {
    status["url"]
        .as_str()
        .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
        .map(str::to_owned)
}

/// The draft can be searched for (or opened, if it is an address).
pub fn can_search(draft: &str) -> bool {
    let words = draft.trim();
    !words.is_empty() && words.chars().count() <= MAX_INPUT
}

/// The draft can be typed into the page: short, and only text and line breaks.
pub fn can_fill(draft: &str) -> bool {
    let words = draft.trim();
    !words.is_empty()
        && words.chars().count() <= MAX_TEXT
        && !words
            .chars()
            .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
}

/// What the child asked of the shared page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebAction {
    /// Opens an address or a search; None opens the start page, or the
    /// page that was showing when it is opened again after an error.
    Open(Option<String>),
    Back,
    Forward,
    Reload,
    Stop,
    Close,
    /// Searches the web for the text draft.
    SearchDraft,
    /// Types the text draft into the page where its cursor is.
    FillDraft,
}

impl WebAction {
    /// Reads a `web-action` event's detail; anything else is ignored.
    pub fn parse(action: &str, input: Option<String>) -> Option<Self> {
        Some(match action {
            "open" => WebAction::Open(
                input
                    .map(|text| text.trim().to_owned())
                    .filter(|text| !text.is_empty()),
            ),
            "back" => WebAction::Back,
            "forward" => WebAction::Forward,
            "reload" => WebAction::Reload,
            "stop" => WebAction::Stop,
            "close" => WebAction::Close,
            "search-draft" => WebAction::SearchDraft,
            "fill-draft" => WebAction::FillDraft,
            _ => return None,
        })
    }

    /// The name the page element shows as busy while the backend works.
    pub fn busy(&self) -> &'static str {
        match self {
            WebAction::Open(_) | WebAction::SearchDraft => "open",
            WebAction::Back | WebAction::Forward | WebAction::Reload | WebAction::Stop => "history",
            WebAction::Close => "close",
            WebAction::FillDraft => "text",
        }
    }

    /// The backend request, or None when the action cannot apply now. The
    /// draft is only read; it stays in the text box either way.
    pub fn request(&self, status: &Value, draft: &str) -> Option<(&'static str, Value)> {
        let phase = Phase::of(status);
        let ready = phase == Phase::Ready;
        let history =
            |action: &str| ready.then(|| ("/api/browser/history", json!({"action": action})));
        match self {
            WebAction::Open(input) => {
                if !available(status) && phase == Phase::Off {
                    return None;
                }
                let input = input.clone().or_else(|| {
                    (phase == Phase::Error)
                        .then(|| current_url(status))
                        .flatten()
                });
                Some((
                    "/api/browser/open",
                    match input {
                        Some(input) if input.chars().count() <= MAX_INPUT => {
                            json!({"input": input})
                        }
                        Some(_) => return None,
                        None => json!({}),
                    },
                ))
            }
            WebAction::SearchDraft => (available(status) && can_search(draft))
                .then(|| ("/api/browser/open", json!({"input": draft.trim()}))),
            WebAction::FillDraft => (ready && can_fill(draft))
                .then(|| ("/api/browser/text", json!({"text": draft.trim()}))),
            WebAction::Back => history("back"),
            WebAction::Forward => history("forward"),
            WebAction::Reload => history("reload"),
            WebAction::Stop => history("stop"),
            WebAction::Close => Some(("/api/browser/close", json!({}))),
        }
    }
}

const ACTION_EVENT: &str = "web-action";

fn string(value: &JsValue, name: &str) -> Option<String> {
    js_sys::Reflect::get(value, &JsValue::from_str(name))
        .ok()
        .and_then(|value| value.as_string())
}

/// A document listener for the page element's toolbar. Its events bubble
/// out of the shadow root, so this keeps working while the element comes
/// and goes with the voice page.
pub struct WebEvents {
    document: Document,
    action: Closure<dyn FnMut(Event)>,
}

impl WebEvents {
    pub fn new(on_action: Callback<WebAction>) -> Option<Self> {
        let document = web_sys::window()?.document()?;
        let action = Closure::wrap(Box::new(move |event: Event| {
            let detail = js_sys::Reflect::get(&event, &JsValue::from_str("detail"))
                .unwrap_or(JsValue::UNDEFINED);
            let Some(name) = string(&detail, "action") else {
                return;
            };
            if let Some(action) = WebAction::parse(&name, string(&detail, "input")) {
                on_action.emit(action);
            }
        }) as Box<dyn FnMut(Event)>);
        document
            .add_event_listener_with_callback(ACTION_EVENT, action.as_ref().unchecked_ref())
            .ok()?;
        Some(Self { document, action })
    }
}

impl Drop for WebEvents {
    fn drop(&mut self) {
        let _ = self.document.remove_event_listener_with_callback(
            ACTION_EVENT,
            self.action.as_ref().unchecked_ref(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(state: &str) -> Value {
        json!({"state": state, "available": true, "url": "https://www.bing.com/search?q=%E9%B2%B8", "title": "鲸"})
    }

    #[test]
    fn only_the_page_vocabulary_is_read() {
        assert_eq!(WebAction::parse("back", None), Some(WebAction::Back));
        assert_eq!(
            WebAction::parse("close", Some("x".into())),
            Some(WebAction::Close)
        );
        assert_eq!(
            WebAction::parse("open", Some("  鲸鱼  ".into())),
            Some(WebAction::Open(Some("鲸鱼".into())))
        );
        assert_eq!(
            WebAction::parse("open", Some("   ".into())),
            Some(WebAction::Open(None))
        );
        assert_eq!(
            WebAction::parse("navigate", Some("https://example.com".into())),
            None
        );
        assert_eq!(WebAction::parse("", None), None);
    }

    #[test]
    fn nothing_opens_where_the_computer_has_no_browser() {
        let none = json!({"state": "off", "available": false});
        assert_eq!(WebAction::Open(None).request(&none, ""), None);
        assert_eq!(WebAction::SearchDraft.request(&none, "鲸鱼"), None);
        let off = json!({"state": "off", "available": true});
        assert_eq!(
            WebAction::Open(None).request(&off, ""),
            Some(("/api/browser/open", json!({})))
        );
        assert_eq!(
            WebAction::SearchDraft.request(&off, "  蓝鲸有多大？ "),
            Some(("/api/browser/open", json!({"input": "蓝鲸有多大？"})))
        );
        // Closing always reaches the backend, even when nothing seems open.
        assert_eq!(
            WebAction::Close.request(&none, ""),
            Some(("/api/browser/close", json!({})))
        );
    }

    #[test]
    fn page_actions_need_a_ready_page() {
        for phase in ["off", "starting", "error"] {
            assert_eq!(WebAction::Back.request(&status(phase), ""), None);
            assert_eq!(WebAction::FillDraft.request(&status(phase), "鲸"), None);
        }
        let ready = status("ready");
        assert_eq!(
            WebAction::Reload.request(&ready, ""),
            Some(("/api/browser/history", json!({"action": "reload"})))
        );
        assert_eq!(
            WebAction::FillDraft.request(&ready, " 鲸鱼会唱歌吗 \n"),
            Some(("/api/browser/text", json!({"text": "鲸鱼会唱歌吗"})))
        );
    }

    #[test]
    fn reopening_after_an_error_returns_to_the_same_page() {
        assert_eq!(
            WebAction::Open(None).request(&status("error"), ""),
            Some((
                "/api/browser/open",
                json!({"input": "https://www.bing.com/search?q=%E9%B2%B8"})
            ))
        );
        let mut blank = status("error");
        blank["url"] = json!("about:blank");
        assert_eq!(
            WebAction::Open(None).request(&blank, ""),
            Some(("/api/browser/open", json!({})))
        );
        assert_eq!(
            WebAction::Open(Some("恐龙".into())).request(&status("error"), ""),
            Some(("/api/browser/open", json!({"input": "恐龙"})))
        );
    }

    #[test]
    fn drafts_are_bounded_before_they_reach_the_page() {
        assert!(can_search("鲸鱼"));
        assert!(!can_search("   "));
        assert!(!can_search(&"鲸".repeat(MAX_INPUT + 1)));
        assert!(can_fill("第一行\n第二行"));
        assert!(!can_fill(&"鲸".repeat(MAX_TEXT + 1)));
        assert!(!can_fill("响铃\u{7}"));
        assert_eq!(
            WebAction::FillDraft.request(&status("ready"), &"鲸".repeat(MAX_TEXT + 1)),
            None
        );
        assert_eq!(
            WebAction::Open(Some("鲸".repeat(MAX_INPUT + 1))).request(&status("ready"), ""),
            None
        );
    }

    #[test]
    fn busy_names_match_the_page_element() {
        assert_eq!(WebAction::Open(None).busy(), "open");
        assert_eq!(WebAction::SearchDraft.busy(), "open");
        assert_eq!(WebAction::Stop.busy(), "history");
        assert_eq!(WebAction::Close.busy(), "close");
        assert_eq!(WebAction::FillDraft.busy(), "text");
    }
}
