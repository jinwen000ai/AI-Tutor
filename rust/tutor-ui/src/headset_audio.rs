//! Headset sound (frontend/headset-audio.js): on a headset browser the user
//! talks into the headset's own microphone and hears Xiao Lan in the
//! headset, instead of through the computer's microphone and speakers.
//!
//! The page module keeps one signed-in socket to the workstation
//! (`/api/audio/headset`). While it is connected the workstation speaks into
//! it, and a push-to-talk recording started with `input: "headset"` and this
//! page's link records from it.
//!
//! [`Headset`] owns this feature's state in the app: what the page module
//! reports, and which recording the headset microphone belongs to from the
//! press until release or cancellation. Headset sound turns on only from
//! the user's tap (`enable`); the microphone opens only when push-to-talk
//! is pressed with headset sound on (`Headset::arm`) and closes again on
//! release (`Headset::release` and `finish`) or on any failure
//! (`Headset::cancel`).
use crate::{
    i18n::t,
    model::AudioTicket,
    xr_room::{call, flag, string},
};
use wasm_bindgen::{closure::Closure, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{Document, Event};
use yew::Callback;

/// The link to the workstation, as `state().status` reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Status {
    #[default]
    Off,
    Connecting,
    Ready,
    Error,
    /// Another headset page took the sound over; this one stopped asking.
    Replaced,
}

impl Status {
    pub fn parse(value: &str) -> Self {
        match value {
            "connecting" => Status::Connecting,
            "ready" => Status::Ready,
            "error" => Status::Error,
            "replaced" => Status::Replaced,
            _ => Status::Off,
        }
    }
}

/// What the page module reports with every change.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HeadsetState {
    /// This browser can capture and play sound for the headset: a secure
    /// context with microphone access, audio worklets and WebSocket.
    pub available: bool,
    /// The user turned headset sound on; it may still be connecting.
    pub enabled: bool,
    pub status: Status,
    /// Why it stopped, when `status` is Error (codes from headset-audio.js).
    pub error: String,
    /// The headset microphone is open: push-to-talk is held.
    pub microphone: bool,
    /// Xiao Lan is speaking in the headset.
    pub playing: bool,
}

impl HeadsetState {
    fn read(value: &JsValue) -> Self {
        Self {
            available: flag(value, "available"),
            enabled: flag(value, "enabled"),
            status: Status::parse(&string(value, "status")),
            error: string(value, "error"),
            microphone: flag(value, "microphone"),
            playing: flag(value, "playing"),
        }
    }

    /// Push-to-talk records from the headset. While headset sound is still
    /// connecting a press explains that rather than falling back to the
    /// computer's microphone, which is far from someone wearing the headset.
    pub fn records(&self) -> bool {
        self.enabled
    }
}

/// What a new report means for the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    /// Headset sound was just turned on: the computer's voice loop yields.
    TurnedOn,
    /// The microphone closed while its recording was running (the link
    /// dropped or headset sound was turned off): that recording is lost.
    Lost,
    Other,
}

/// Headset sound in the app: the reported state and the recording that
/// owns the headset microphone.
#[derive(Default)]
pub struct Headset {
    pub state: HeadsetState,
    capture: Option<AudioTicket>,
    _events: Option<HeadsetEvents>,
}

impl Headset {
    pub fn new(on_change: Callback<HeadsetState>) -> Self {
        Self {
            state: state(),
            capture: None,
            _events: HeadsetEvents::new(on_change),
        }
    }

    /// Takes a new report. `recording` is whether the app's recording runs
    /// now (started and not yet released).
    pub fn observe(&mut self, next: HeadsetState, recording: bool) -> Change {
        let turned_on = next.enabled && !self.state.enabled;
        let lost = recording && self.capture.is_some() && !next.microphone;
        self.state = next;
        if lost {
            self.capture = None;
            Change::Lost
        } else if turned_on {
            Change::TurnedOn
        } else {
            Change::Other
        }
    }

    /// This page's link for a press that records from the headset; the
    /// reason code when headset sound cannot record yet.
    pub fn link(&self) -> Result<String, &'static str> {
        link().ok_or("not-ready")
    }

    /// Opens the microphone for the recording `ticket` starts, inside the
    /// press. Wait for it with [`listening`].
    pub fn arm(&mut self, ticket: &AudioTicket) -> Option<js_sys::Promise> {
        self.capture = Some(ticket.clone());
        arm()
    }

    /// Whether the recording `ticket` records from the headset.
    pub fn owns(&self, ticket: &AudioTicket) -> bool {
        self.capture.as_ref() == Some(ticket)
    }

    /// The workstation started the recording: the page sends what it heard.
    /// False when the microphone closed meanwhile.
    pub fn attach(&self, ticket: &AudioTicket, generation: u64) -> bool {
        self.owns(ticket) && attach(generation)
    }

    /// Push-to-talk released: true when `ticket` recorded from the headset;
    /// [`finish`] then closes the microphone and sends the rest.
    pub fn release(&mut self, ticket: &AudioTicket) -> bool {
        let owned = self.owns(ticket);
        if owned {
            self.capture = None;
        }
        owned
    }

    /// The recording ended without a release: closes the microphone and
    /// drops what it heard.
    pub fn cancel(&mut self) {
        if self.capture.take().is_some() {
            cancel();
        }
    }
}

/// Why headset sound stopped or a press could not record. Source text:
/// the app shows it through `t` and the operation notice, like its other
/// recovery messages.
pub fn error_text(code: &str) -> &'static str {
    match code {
        "unavailable" => "这个浏览器用不了头显的麦克风和扬声器。",
        "sound-blocked" => "浏览器没让本页播放声音，请再点一次“头显声音”。",
        "microphone-denied" => "头显没有允许使用麦克风，请在浏览器设置里允许本页使用麦克风。",
        "microphone-missing" => "头显的麦克风打不开。",
        "protocol" => "头显声音和电脑上的版本不一致，请刷新页面。",
        "not-ready" => "头显声音还在连接，请稍后再按住说话。",
        _ => "头显声音没能打开。",
    }
}

/// The headset microphone stopped while the user was talking.
pub const LOST: &str = "头显麦克风断开了，这段录音没有保留。请重新按住说话。";

/// One line under the switch, in `language`: what headset sound is doing,
/// or why it stopped (`true` marks an error).
pub fn note(state: &HeadsetState, language: &str) -> Option<(&'static str, bool)> {
    let (text, error) = match state.status {
        Status::Off => return None,
        Status::Connecting => ("正在连接头显声音…", false),
        Status::Ready => ("用头显说话，小澜的声音也在头显里。", false),
        Status::Replaced => ("另一个头显页面接管了声音。", false),
        Status::Error => (error_text(&state.error), true),
    };
    Some((t(language, text), error))
}

/// JavaScript numbers hold integers exactly up to 2^53 - 1.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn module() -> Option<JsValue> {
    let api =
        js_sys::Reflect::get(&js_sys::global(), &JsValue::from_str("aiTutorHeadsetAudio")).ok()?;
    api.is_object().then_some(api)
}

fn invoke(name: &str, args: &[JsValue]) -> Option<JsValue> {
    call(&module()?, name, args)
}

/// The state now; "unavailable" when the page module is missing.
pub fn state() -> HeadsetState {
    invoke("state", &[])
        .map(|value| HeadsetState::read(&value))
        .unwrap_or_default()
}

/// Turns headset sound on. Call it from the tap itself: the browser starts
/// sound only after a gesture, and the microphone is asked for once here.
/// Progress arrives as state changes.
pub fn enable() {
    invoke("enable", &[]);
}

pub fn disable() {
    invoke("disable", &[]);
}

/// This page's link while it is connected to the workstation.
fn link() -> Option<String> {
    invoke("link", &[])
        .and_then(|value| value.as_string())
        .filter(|link| !link.is_empty())
}

/// Opens the headset microphone for a push-to-talk press. What it hears
/// waits on the page until `attach` names the recording. None when the page
/// module could not be asked.
fn arm() -> Option<js_sys::Promise> {
    invoke("arm", &[]).and_then(|value| value.dyn_into().ok())
}

/// Waits until the armed microphone listens; Err holds the reason code.
pub async fn listening(armed: Option<js_sys::Promise>) -> Result<(), String> {
    let Some(armed) = armed else {
        return Err("failed".into());
    };
    JsFuture::from(armed).await.map(|_| ()).map_err(|error| {
        js_sys::Reflect::get(&error, &JsValue::from_str("message"))
            .ok()
            .and_then(|message| message.as_string())
            .unwrap_or_default()
    })
}

/// The workstation started recording `generation`: the page sends what the
/// microphone heard so far and what follows. False when the microphone is
/// no longer open.
fn attach(generation: u64) -> bool {
    generation <= MAX_SAFE_INTEGER
        && invoke("attach", &[JsValue::from_f64(generation as f64)])
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
}

/// Push-to-talk released: closes the microphone and sends what is left and
/// the end marker. Resolves once they are on their way.
pub async fn finish(generation: u64) -> bool {
    if generation > MAX_SAFE_INTEGER {
        return false;
    }
    let Some(promise) = invoke("finish", &[JsValue::from_f64(generation as f64)])
        .and_then(|value| value.dyn_into::<js_sys::Promise>().ok())
    else {
        return false;
    };
    JsFuture::from(promise)
        .await
        .ok()
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}

/// Closes the microphone and drops what it heard.
fn cancel() {
    invoke("cancel", &[]);
}

const EVENT: &str = "ai-tutor-headset-audio";

/// Reports every change of headset sound.
struct HeadsetEvents {
    document: Document,
    change: Closure<dyn FnMut(Event)>,
}

impl HeadsetEvents {
    fn new(on_change: Callback<HeadsetState>) -> Option<Self> {
        let document = web_sys::window()?.document()?;
        let change = Closure::wrap(Box::new(move |event: Event| {
            let detail = js_sys::Reflect::get(&event, &JsValue::from_str("detail"))
                .unwrap_or(JsValue::UNDEFINED);
            on_change.emit(HeadsetState::read(&detail));
        }) as Box<dyn FnMut(Event)>);
        document
            .add_event_listener_with_callback(EVENT, change.as_ref().unchecked_ref())
            .ok()?;
        Some(Self { document, change })
    }
}

impl Drop for HeadsetEvents {
    fn drop(&mut self) {
        let _ = self
            .document
            .remove_event_listener_with_callback(EVENT, self.change.as_ref().unchecked_ref());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_parses_only_the_module_vocabulary() {
        assert_eq!(Status::parse("connecting"), Status::Connecting);
        assert_eq!(Status::parse("ready"), Status::Ready);
        assert_eq!(Status::parse("error"), Status::Error);
        assert_eq!(Status::parse("replaced"), Status::Replaced);
        assert_eq!(Status::parse("off"), Status::Off);
        assert_eq!(Status::parse("open"), Status::Off);
        assert_eq!(Status::parse(""), Status::Off);
    }

    #[test]
    fn every_state_reads_as_one_short_line() {
        let off = HeadsetState::default();
        assert_eq!(note(&off, "zh"), None);
        assert!(!off.records());
        let connecting = HeadsetState {
            available: true,
            enabled: true,
            status: Status::Connecting,
            ..HeadsetState::default()
        };
        // Pressing while it connects explains, never records from the computer.
        assert!(connecting.records());
        assert_eq!(note(&connecting, "zh"), Some(("正在连接头显声音…", false)));
        assert_eq!(
            note(&connecting, "en"),
            Some(("Connecting headset sound…", false))
        );
        let ready = HeadsetState {
            status: Status::Ready,
            ..connecting.clone()
        };
        assert_eq!(
            note(&ready, "en"),
            Some(("Talk into the headset; Xiao Lan speaks in it too.", false))
        );
        let denied = HeadsetState {
            enabled: false,
            status: Status::Error,
            error: "microphone-denied".into(),
            ..connecting
        };
        assert!(!denied.records());
        let (text, error) = note(&denied, "zh").unwrap();
        assert!(error);
        assert!(text.contains("麦克风"));
    }

    #[test]
    fn every_message_has_an_english_form() {
        let codes = [
            "unavailable",
            "sound-blocked",
            "microphone-denied",
            "microphone-missing",
            "protocol",
            "not-ready",
            "failed",
        ];
        let notes = [
            "正在连接头显声音…",
            "用头显说话，小澜的声音也在头显里。",
            "另一个头显页面接管了声音。",
        ];
        for text in codes.map(error_text).into_iter().chain([LOST]).chain(notes) {
            let english = t("en", text);
            assert_ne!(english, text, "{text}");
            let chinese = english
                .chars()
                .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
            assert!(!chinese, "{english}");
        }
    }

    #[test]
    fn unknown_reasons_fall_back_to_a_plain_failure() {
        for code in ["", "failed", "anything"] {
            assert_eq!(error_text(code), "头显声音没能打开。");
        }
        let distinct: std::collections::HashSet<_> = [
            "unavailable",
            "sound-blocked",
            "microphone-denied",
            "microphone-missing",
            "protocol",
            "not-ready",
            "failed",
        ]
        .map(error_text)
        .into_iter()
        .collect();
        assert_eq!(distinct.len(), 7);
    }

    fn ticket(epoch: u64) -> AudioTicket {
        AudioTicket {
            epoch,
            session_id: "session".into(),
        }
    }

    fn listening_state() -> HeadsetState {
        HeadsetState {
            available: true,
            enabled: true,
            status: Status::Ready,
            microphone: true,
            ..HeadsetState::default()
        }
    }

    #[test]
    fn turning_on_is_reported_once() {
        let mut headset = Headset::default();
        let on = HeadsetState {
            microphone: false,
            ..listening_state()
        };
        assert_eq!(headset.observe(on.clone(), false), Change::TurnedOn);
        assert_eq!(headset.observe(on, false), Change::Other);
        assert_eq!(
            headset.observe(HeadsetState::default(), false),
            Change::Other
        );
    }

    #[test]
    fn a_closed_microphone_loses_only_a_running_recording() {
        let mut headset = Headset {
            state: listening_state(),
            capture: Some(ticket(4)),
            _events: None,
        };
        assert!(headset.owns(&ticket(4)));
        assert!(!headset.owns(&ticket(5)));
        // Still starting: the start's own result reports the failure.
        let closed = HeadsetState {
            microphone: false,
            ..listening_state()
        };
        assert_eq!(headset.observe(closed.clone(), false), Change::Other);
        assert!(headset.owns(&ticket(4)));
        // Running: the recording cannot get its sound any more.
        assert_eq!(headset.observe(closed.clone(), true), Change::Lost);
        assert!(!headset.owns(&ticket(4)));
        assert_eq!(headset.observe(closed, true), Change::Other);
    }

    #[test]
    fn release_hands_over_only_the_owning_recording() {
        let mut headset = Headset {
            state: listening_state(),
            capture: Some(ticket(7)),
            _events: None,
        };
        assert!(!headset.release(&ticket(6)));
        assert!(headset.owns(&ticket(7)));
        assert!(headset.release(&ticket(7)));
        assert!(!headset.owns(&ticket(7)));
        // A released microphone closing is the release itself, not a loss.
        let closed = HeadsetState {
            microphone: false,
            ..listening_state()
        };
        assert_eq!(headset.observe(closed, true), Change::Other);
        // Nothing left to close.
        headset.cancel();
    }
}
