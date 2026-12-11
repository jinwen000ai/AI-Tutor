//! The immersive companion room on headset browsers (frontend/xr-room.js).
//!
//! The room draws Xiao Lan and a floating card in WebXR, and the shared web
//! page as a screen while one is open. It mirrors the voice page and asks for
//! the same messages as the page's own buttons, so the rules for recording,
//! review, sending, stopping and the shared page stay the app's. Nothing
//! here opens the microphone, starts a session or moves the camera.
use crate::recording_draft::ReviewKind;
use serde_json::json;
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use web_sys::{Document, Event};
use yew::{Callback, NodeRef};

/// What this browser can open, as `aiTutorXr.support()` reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Support {
    pub vr: bool,
    pub ar: bool,
    /// False when the address is not a secure context (plain http on any
    /// host but localhost): browsers then hide WebXR altogether.
    pub secure: bool,
    /// A headset browser such as PICO or Quest, recognised by its user agent.
    pub headset: bool,
}

impl Support {
    pub fn offers_vr(self) -> bool {
        self.vr
    }
    /// Passthrough MR is offered on headsets only; phones that report
    /// immersive-ar would get a room built for controllers.
    pub fn offers_mr(self) -> bool {
        self.ar && (self.headset || self.vr)
    }
    pub fn available(self) -> bool {
        self.offers_vr() || self.offers_mr()
    }
    /// A headset that could open the room if the page were opened over localhost.
    pub fn needs_localhost(self) -> bool {
        self.headset && !self.secure && !self.available()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Vr,
    Ar,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Vr => "vr",
            Mode::Ar => "ar",
        }
    }
    fn parse(value: &str) -> Self {
        if value == "ar" {
            Mode::Ar
        } else {
            Mode::Vr
        }
    }
}

/// Whether the room is open and what the headset currently shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Presence {
    #[default]
    Off,
    /// The session was requested from a click and is starting.
    Starting,
    Visible,
    /// Shown behind a system dialog; the room gets no input meanwhile.
    Blurred,
    /// The headset shows something else (or was taken off).
    Hidden,
}

impl Presence {
    pub fn parse(value: &str) -> Self {
        match value {
            "starting" => Presence::Starting,
            "visible" => Presence::Visible,
            "blurred" => Presence::Blurred,
            "hidden" => Presence::Hidden,
            _ => Presence::Off,
        }
    }
    pub fn open(self) -> bool {
        self != Presence::Off
    }
    /// The room accepts actions only while the child can see it.
    pub fn shown(self) -> bool {
        matches!(self, Presence::Visible | Presence::Blurred)
    }
    /// Whether the child can see the app: while the room is open the headset
    /// decides, because the page itself is not drawn and browsers may report
    /// it hidden although the room shows the voice page. `None` defers to
    /// the page's own visibility.
    pub fn page_seen(self) -> Option<bool> {
        match self {
            Presence::Off => None,
            Presence::Starting | Presence::Visible | Presence::Blurred => Some(true),
            Presence::Hidden => Some(false),
        }
    }
}

/// The presence that <html data-xr-presence> holds now.
pub fn presence(document: &Document) -> Presence {
    document
        .document_element()
        .and_then(|root| root.get_attribute("data-xr-presence"))
        .map_or(Presence::Off, |value| Presence::parse(&value))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresenceChange {
    pub presence: Presence,
    pub mode: Mode,
    /// Why the room closed or could not open; empty otherwise.
    pub error: String,
}

/// What the child pressed in the room; each maps to a 2D button's message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoomAction {
    TalkStart,
    TalkEnd,
    Send,
    Clear,
    Confirm,
    Redo,
    Adopt,
    Discard,
    Stop,
    WebBack,
    WebForward,
    WebReload,
    WebStop,
    WebClose,
    /// Search the web for the draft.
    WebSearch,
    /// Type the draft into the shared page.
    WebFill,
}

impl RoomAction {
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "talk-start" => RoomAction::TalkStart,
            "talk-end" => RoomAction::TalkEnd,
            "send" => RoomAction::Send,
            "clear" => RoomAction::Clear,
            "confirm" => RoomAction::Confirm,
            "redo" => RoomAction::Redo,
            "adopt" => RoomAction::Adopt,
            "discard" => RoomAction::Discard,
            "stop" => RoomAction::Stop,
            "web-back" => RoomAction::WebBack,
            "web-forward" => RoomAction::WebForward,
            "web-reload" => RoomAction::WebReload,
            "web-stop" => RoomAction::WebStop,
            "web-close" => RoomAction::WebClose,
            "web-search" => RoomAction::WebSearch,
            "web-fill" => RoomAction::WebFill,
            _ => return None,
        })
    }
}

/// The voice page as the room shows it. Keys match `panelModel` in
/// frontend/xr-panel.js; every `can_*` repeats the predicate of the 2D
/// control it stands for.
#[derive(Clone, Default)]
pub struct RoomState<'a> {
    pub mood: &'a str,
    pub status: String,
    pub status_state: &'a str,
    pub session: bool,
    pub can_talk: bool,
    pub recording: bool,
    pub record_start_pending: bool,
    pub transcribing: bool,
    pub draft: &'a str,
    pub can_send: bool,
    pub can_clear: bool,
    pub review: Option<(ReviewKind, &'a str)>,
    pub can_review: bool,
    pub can_stop: bool,
    pub error: &'a str,
    /// This computer can show a shared web page.
    pub web: bool,
    /// A shared page is open and ready for typing.
    pub web_ready: bool,
    pub can_web_search: bool,
    pub can_web_fill: bool,
}

impl RoomState<'_> {
    pub fn to_json(&self) -> String {
        let review = self.review.map(|(kind, text)| {
            json!({
                "kind": match kind {
                    ReviewKind::Transcript => "transcript",
                    ReviewKind::Submission => "submission",
                },
                "text": text,
            })
        });
        json!({
            "mood": self.mood,
            "status": self.status,
            "statusState": self.status_state,
            "session": self.session,
            "canTalk": self.can_talk,
            "recording": self.recording,
            "recordStartPending": self.record_start_pending,
            "transcribing": self.transcribing,
            "draft": self.draft,
            "canSend": self.can_send,
            "canClear": self.can_clear,
            "review": review,
            "canReview": self.can_review,
            "canStop": self.can_stop,
            "error": self.error,
            "web": self.web,
            "webReady": self.web_ready,
            "canWebSearch": self.can_web_search,
            "canWebFill": self.can_web_fill,
        })
        .to_string()
    }
}

fn room_api() -> Option<JsValue> {
    let api = js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("aiTutorXr")).ok()?;
    api.is_object().then_some(api)
}

pub(crate) fn call(target: &JsValue, name: &str, args: &[JsValue]) -> Option<JsValue> {
    let function = js_sys::Reflect::get(target, &JsValue::from_str(name))
        .ok()?
        .dyn_into::<js_sys::Function>()
        .ok()?;
    let args: js_sys::Array = args.iter().collect();
    js_sys::Reflect::apply(&function, target, &args).ok()
}

pub(crate) fn flag(value: &JsValue, name: &str) -> bool {
    js_sys::Reflect::get(value, &JsValue::from_str(name))
        .ok()
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

pub(crate) fn string(value: &JsValue, name: &str) -> String {
    js_sys::Reflect::get(value, &JsValue::from_str(name))
        .ok()
        .and_then(|value| value.as_string())
        .unwrap_or_default()
}

/// Asks the browser what it can open; resolves to "nothing" when WebXR or
/// the room module is missing.
pub async fn support() -> Support {
    let Some(promise) = room_api()
        .and_then(|api| call(&api, "support", &[]))
        .and_then(|value| value.dyn_into::<js_sys::Promise>().ok())
    else {
        return Support::default();
    };
    match wasm_bindgen_futures::JsFuture::from(promise).await {
        Ok(value) => Support {
            vr: flag(&value, "vr"),
            ar: flag(&value, "ar"),
            secure: flag(&value, "secure"),
            headset: flag(&value, "headset"),
        },
        Err(_) => Support::default(),
    }
}

/// Opens the room. Call it from the click itself: WebXR starts a session
/// only inside a user gesture. Progress and failure arrive as presence
/// changes; false means the element could not even be asked.
pub fn enter(room: &NodeRef, mode: Mode) -> bool {
    room.get()
        .and_then(|element| call(&element, "enter", &[JsValue::from_str(mode.as_str())]))
        .is_some()
}

/// Runs `callback` after the next frame the headset draws, while the room is
/// open. Returns the request id, or None when the page should use its own
/// animation frames.
pub fn request_frame(callback: &JsValue) -> Option<f64> {
    let id = call(&room_api()?, "requestFrame", &[callback.clone()])?.as_f64()?;
    (id > 0.0).then_some(id)
}

pub fn cancel_frame(id: f64) {
    if let Some(api) = room_api() {
        call(&api, "cancelFrame", &[JsValue::from_f64(id)]);
    }
}

const ACTION_EVENT: &str = "xr-action";
const PRESENCE_EVENT: &str = "ai-tutor-xr-presence";

/// Document listeners for the room's actions and presence. The room's
/// events bubble, so these keep working while the element itself comes and
/// goes with the voice page.
pub struct RoomEvents {
    document: Document,
    action: Closure<dyn FnMut(Event)>,
    presence: Closure<dyn FnMut(Event)>,
}

impl RoomEvents {
    pub fn new(
        on_action: Callback<RoomAction>,
        on_presence: Callback<PresenceChange>,
    ) -> Option<Self> {
        let document = web_sys::window()?.document()?;
        let action = Closure::wrap(Box::new(move |event: Event| {
            let detail = js_sys::Reflect::get(&event, &JsValue::from_str("detail"))
                .unwrap_or(JsValue::UNDEFINED);
            if let Some(action) = RoomAction::parse(&string(&detail, "action")) {
                on_action.emit(action);
            }
        }) as Box<dyn FnMut(Event)>);
        let presence = Closure::wrap(Box::new(move |event: Event| {
            let detail = js_sys::Reflect::get(&event, &JsValue::from_str("detail"))
                .unwrap_or(JsValue::UNDEFINED);
            on_presence.emit(PresenceChange {
                presence: Presence::parse(&string(&detail, "presence")),
                mode: Mode::parse(&string(&detail, "mode")),
                error: string(&detail, "error"),
            });
        }) as Box<dyn FnMut(Event)>);
        let events = Self {
            document,
            action,
            presence,
        };
        events
            .document
            .add_event_listener_with_callback(
                ACTION_EVENT,
                events.action.as_ref().unchecked_ref(),
            )
            .ok()?;
        events
            .document
            .add_event_listener_with_callback(
                PRESENCE_EVENT,
                events.presence.as_ref().unchecked_ref(),
            )
            .ok()?;
        Some(events)
    }
}

impl Drop for RoomEvents {
    fn drop(&mut self) {
        let _ = self.document.remove_event_listener_with_callback(
            ACTION_EVENT,
            self.action.as_ref().unchecked_ref(),
        );
        let _ = self.document.remove_event_listener_with_callback(
            PRESENCE_EVENT,
            self.presence.as_ref().unchecked_ref(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn actions_parse_only_the_room_vocabulary() {
        assert_eq!(RoomAction::parse("talk-start"), Some(RoomAction::TalkStart));
        assert_eq!(RoomAction::parse("talk-end"), Some(RoomAction::TalkEnd));
        assert_eq!(RoomAction::parse("discard"), Some(RoomAction::Discard));
        assert_eq!(RoomAction::parse("web-search"), Some(RoomAction::WebSearch));
        assert_eq!(RoomAction::parse("web-close"), Some(RoomAction::WebClose));
        assert_eq!(RoomAction::parse("exit"), None);
        assert_eq!(RoomAction::parse("web-open"), None);
        assert_eq!(RoomAction::parse("record"), None);
        assert_eq!(RoomAction::parse(""), None);
    }

    #[test]
    fn presence_decides_visibility_only_while_the_room_is_open() {
        assert_eq!(Presence::parse("visible").page_seen(), Some(true));
        assert_eq!(Presence::parse("blurred").page_seen(), Some(true));
        assert_eq!(Presence::parse("starting").page_seen(), Some(true));
        assert_eq!(Presence::parse("hidden").page_seen(), Some(false));
        assert_eq!(Presence::parse("off").page_seen(), None);
        assert_eq!(Presence::parse("anything").page_seen(), None);
        assert!(Presence::Blurred.shown());
        assert!(!Presence::Starting.shown());
        assert!(!Presence::Hidden.shown());
    }

    #[test]
    fn passthrough_is_offered_on_headsets_only() {
        let phone = Support {
            ar: true,
            secure: true,
            ..Support::default()
        };
        assert!(!phone.available());
        assert!(Support {
            headset: true,
            ..phone
        }
        .offers_mr());
        assert!(Support { vr: true, ..phone }.offers_mr());
    }

    #[test]
    fn localhost_hint_is_only_for_headsets_without_webxr() {
        let headset = Support {
            headset: true,
            ..Support::default()
        };
        assert!(headset.needs_localhost());
        assert!(!Support {
            secure: true,
            ..headset
        }
        .needs_localhost());
        assert!(!Support {
            vr: true,
            ..headset
        }
        .needs_localhost());
        assert!(!Support::default().needs_localhost());
    }

    #[test]
    fn state_uses_the_keys_the_room_reads() {
        let state = RoomState {
            mood: "listening",
            status: "松开结束".into(),
            status_state: "recording",
            session: true,
            can_talk: true,
            recording: true,
            draft: "  ",
            review: Some((ReviewKind::Submission, "海豚为什么会跳？")),
            can_stop: true,
            ..RoomState::default()
        };
        let value: Value = serde_json::from_str(&state.to_json()).unwrap();
        assert_eq!(value["mood"], "listening");
        assert_eq!(value["statusState"], "recording");
        assert_eq!(value["canTalk"], true);
        assert_eq!(value["recordStartPending"], false);
        assert_eq!(value["review"]["kind"], "submission");
        assert_eq!(value["review"]["text"], "海豚为什么会跳？");
        assert_eq!(value["canStop"], true);
        assert_eq!(value["canSend"], false);
        assert_eq!(value["web"], false);
        assert_eq!(value["webReady"], false);
        let browsing = RoomState {
            draft: "蓝鲸",
            web: true,
            web_ready: true,
            can_web_search: true,
            can_web_fill: true,
            ..RoomState::default()
        };
        let value: Value = serde_json::from_str(&browsing.to_json()).unwrap();
        assert_eq!(value["web"], true);
        assert_eq!(value["webReady"], true);
        assert_eq!(value["canWebSearch"], true);
        assert_eq!(value["canWebFill"], true);
        let none: Value = serde_json::from_str(&RoomState::default().to_json()).unwrap();
        assert!(none["review"].is_null());
    }
}
