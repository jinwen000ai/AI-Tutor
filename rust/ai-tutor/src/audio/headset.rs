//! The headset's own microphone and speaker, over one authenticated socket.
//!
//! The page sends microphone audio only while push-to-talk is held, tagged with
//! the recording generation this server bound to it; anything else is dropped.
//! Xiao Lan's speech goes back as 24 kHz PCM and the page reports what it has
//! actually played, so a sentence counts as heard only after real playback.
//! Nothing here opens a device, and no audio outlives its recording.
use super::{
    EndpointMode, InputStream, Recording, patch, pcm_output::PcmStats, streaming_asr,
    streaming_tts::SAMPLE_RATE as SPEECH_RATE,
};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::mpsc::{self, error::TrySendError};

pub(crate) mod socket;

pub(crate) const MIC_RATE: u32 = 16_000;
/// The same 20 second bound as a recording from the computer's microphone.
const MIC_CAPACITY: usize = MIC_RATE as usize * 20;
/// How far speech may run ahead of what the headset reports as played.
const AHEAD_FRAMES: u64 = SPEECH_RATE as u64 * 2;
/// A page that never starts playing hands the sentence back to the computer.
const START_GRACE: Duration = Duration::from_secs(3);
/// How long a stop waits for the page's last microphone samples.
pub(super) const MIC_END_WAIT: Duration = Duration::from_millis(1500);
const OUTBOUND: usize = 96;
/// Room kept for control messages, so a stop never waits behind audio.
const CONTROL_RESERVE: usize = 8;
pub(crate) const NOT_CONNECTED: &str = "头显没有连接，请在头显里重新打开头显声音";
const SPEAKER_LOST: &str = "头显的声音连接已断开";
const SPEAKER_SILENT: &str = "头显没有开始播放小澜的声音";
const SPEAKER_SHORT: &str = "头显没有播完小澜的声音";

/// What the socket task sends to the page, in order.
#[derive(Debug, PartialEq)]
pub(crate) enum Outbound {
    Text(String),
    Binary(Vec<u8>),
}

/// At most one headset page at a time; a newer page replaces the older one.
#[derive(Default)]
pub(crate) struct HeadsetAudio {
    state: Mutex<State>,
    serial: AtomicU64,
}

#[derive(Default)]
struct State {
    link: Option<Link>,
    playbacks: u32,
}

struct Link {
    serial: u64,
    id: String,
    // The only sender: dropping the link ends the page's socket task.
    outbound: mpsc::Sender<Outbound>,
    speaker: bool,
    mic: Option<Mic>,
    playback: Option<Playback>,
}

struct Mic {
    generation: u64,
    data: Arc<Mutex<Vec<f32>>>,
    failed: Arc<AtomicBool>,
    ended: bool,
}

struct Playback {
    number: u32,
    played: u64,
    ended: Option<u64>,
}

impl Link {
    fn control(&self, message: Value) -> bool {
        self.outbound
            .try_send(Outbound::Text(message.to_string()))
            .is_ok()
    }
    fn audio(&self, bytes: Vec<u8>) -> Option<bool> {
        if self.outbound.capacity() <= CONTROL_RESERVE {
            return Some(false);
        }
        match self.outbound.try_send(Outbound::Binary(bytes)) {
            Ok(()) => Some(true),
            Err(TrySendError::Full(_)) => Some(false),
            Err(TrySendError::Closed(_)) => None,
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        // A recording from a page that went away fails instead of going quiet.
        if let Some(mic) = &self.mic {
            mic.failed.store(true, Ordering::SeqCst);
        }
    }
}

impl HeadsetAudio {
    fn link<T>(&self, serial: u64, action: impl FnOnce(&mut Link) -> T) -> Option<T> {
        let mut state = self.state.lock().unwrap();
        state
            .link
            .as_mut()
            .filter(|link| link.serial == serial)
            .map(action)
    }

    /// Registers a page; returns its serial, its link id and its outbox.
    pub(crate) fn connect(&self) -> (u64, String, mpsc::Receiver<Outbound>) {
        let (outbound, receive) = mpsc::channel(OUTBOUND);
        let serial = self.serial.fetch_add(1, Ordering::SeqCst) + 1;
        let id = uuid::Uuid::new_v4().simple().to_string();
        let old = self.state.lock().unwrap().link.replace(Link {
            serial,
            id: id.clone(),
            outbound,
            speaker: false,
            mic: None,
            playback: None,
        });
        drop(old);
        (serial, id, receive)
    }

    pub(crate) fn disconnect(&self, serial: u64) {
        let mut state = self.state.lock().unwrap();
        if state
            .link
            .as_ref()
            .is_some_and(|link| link.serial == serial)
        {
            let old = state.link.take();
            drop(state);
            drop(old);
        }
    }

    pub(crate) fn set_speaker(&self, serial: u64, enabled: bool) {
        self.link(serial, |link| {
            link.speaker = enabled;
            if !enabled {
                // The page stopped playing: the active sentence is not heard.
                link.playback = None;
            }
        });
    }

    pub(crate) fn link_ready(&self, id: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.link.as_ref().is_some_and(|link| link.id == id)
    }

    pub(crate) fn speaker_ready(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.link.as_ref().is_some_and(|link| link.speaker)
    }

    pub(crate) fn status(&self) -> Value {
        let state = self.state.lock().unwrap();
        let link = state.link.as_ref();
        json!({
            "connected": link.is_some(),
            "speaker": link.is_some_and(|link| link.speaker),
            "microphone": link.is_some_and(|link| link.mic.is_some()),
            "playing": link.is_some_and(|link| link.playback.is_some()),
        })
    }

    /// Microphone samples (16 kHz, 16-bit little-endian) for one generation.
    /// Frames for any other generation, or after the end marker, are dropped.
    pub(crate) fn mic_frame(&self, serial: u64, generation: u64, pcm: &[u8]) {
        // Held across the copy, so no sample lands after the slot is released.
        let state = self.state.lock().unwrap();
        let Some(mic) = state
            .link
            .as_ref()
            .filter(|link| link.serial == serial)
            .and_then(|link| link.mic.as_ref())
            .filter(|mic| mic.generation == generation && !mic.ended)
        else {
            return;
        };
        let mut buffer = mic.data.lock().unwrap();
        let room = MIC_CAPACITY.saturating_sub(buffer.len());
        buffer.extend(
            pcm.chunks_exact(2)
                .take(room)
                .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0),
        );
    }

    pub(crate) fn mic_end(&self, serial: u64, generation: u64) {
        self.link(serial, |link| {
            if let Some(mic) = link.mic.as_mut().filter(|mic| mic.generation == generation) {
                mic.ended = true;
            }
        });
    }

    /// True while the page still owes the end of this recording's audio.
    pub(super) fn mic_pending(&self, generation: u64) -> bool {
        let state = self.state.lock().unwrap();
        state
            .link
            .as_ref()
            .and_then(|link| link.mic.as_ref())
            .is_some_and(|mic| {
                mic.generation == generation && !mic.ended && !mic.failed.load(Ordering::SeqCst)
            })
    }

    fn attach_mic(
        self: &Arc<Self>,
        id: &str,
        generation: u64,
        data: Arc<Mutex<Vec<f32>>>,
        failed: Arc<AtomicBool>,
    ) -> Result<MicSlot> {
        let mut state = self.state.lock().unwrap();
        let Some(link) = state.link.as_mut().filter(|link| link.id == id) else {
            bail!(NOT_CONNECTED)
        };
        if let Some(old) = link.mic.replace(Mic {
            generation,
            data,
            failed,
            ended: false,
        }) {
            old.failed.store(true, Ordering::SeqCst);
        }
        Ok(MicSlot {
            headset: self.clone(),
            serial: link.serial,
            generation,
        })
    }

    pub(crate) fn played(&self, serial: u64, number: u32, frames: u64, ended: bool) {
        self.link(serial, |link| {
            if let Some(playback) = link.playback.as_mut().filter(|p| p.number == number) {
                playback.played = playback.played.max(frames);
                if ended {
                    playback.ended = Some(frames);
                }
            }
        });
    }

    /// A playback on the page, only when a page is connected and wants speech.
    pub(super) fn open_output(self: &Arc<Self>) -> Option<HeadsetOutput> {
        let mut guard = self.state.lock().unwrap();
        let state = &mut *guard;
        let link = state.link.as_mut().filter(|link| link.speaker)?;
        let number = state.playbacks.wrapping_add(1).max(1);
        state.playbacks = number;
        let start = json!({"type":"speech-start","playback":number,"rate":SPEECH_RATE});
        if !link.control(start) {
            return None;
        }
        link.playback = Some(Playback {
            number,
            played: 0,
            ended: None,
        });
        Some(HeadsetOutput {
            headset: self.clone(),
            serial: link.serial,
            number,
            sent: 0,
            played: 0,
            ended: None,
            finished: false,
            stopped: false,
            lost: false,
            opened: Instant::now(),
            first_sent: None,
            first_played_ms: None,
        })
    }
}

/// Keeps one recording's microphone slot open; dropping it closes the slot.
pub(super) struct MicSlot {
    headset: Arc<HeadsetAudio>,
    serial: u64,
    generation: u64,
}

impl Drop for MicSlot {
    fn drop(&mut self) {
        let generation = self.generation;
        self.headset.link(self.serial, |link| {
            if link
                .mic
                .as_ref()
                .is_some_and(|mic| mic.generation == generation)
            {
                link.mic = None;
            }
        });
    }
}

/// The capture owner's side of a headset recording: a buffer the socket fills
/// while this generation is current. No computer device is opened.
#[allow(clippy::too_many_arguments)]
pub(super) fn open_capture(
    recording: &mut Option<Recording>,
    headset: &Arc<HeadsetAudio>,
    id: &str,
    mode: EndpointMode,
    expected: u64,
    streaming: Option<streaming_asr::CaptureStream>,
    info: &Arc<Mutex<Value>>,
    generation: &AtomicU64,
) -> Result<Value> {
    ensure!(mode == EndpointMode::Manual, "头显麦克风只支持按住说话");
    let data = Arc::new(Mutex::new(Vec::with_capacity(MIC_CAPACITY)));
    let failed = Arc::new(AtomicBool::new(false));
    let slot = headset.attach_mic(id, expected, data.clone(), failed.clone())?;
    ensure!(
        expected == generation.load(Ordering::SeqCst),
        "录音请求已取消"
    );
    *recording = Some(Recording {
        stream: Some(InputStream::Headset { _slot: slot }),
        data,
        rate: MIC_RATE,
        started: Instant::now(),
        generation: expected,
        failed,
        streaming,
        input_binding: None,
        endpoint: None,
        processing: None,
        barge: None,
    });
    patch(info, "recording", json!(true));
    patch(info, "state", json!("recording"));
    patch(info, "device_id", Value::Null);
    patch(info, "error", Value::Null);
    patch(info, "recording_end_reason", Value::Null);
    patch(info, "recording_endpoint", Value::Null);
    patch(info, "capture_pending_result", json!(false));
    patch(info, "endpoint_mode", json!(mode));
    Ok(
        json!({"input":"headset","device_id":null,"sample_rate":MIC_RATE,
        "recording_generation":expected,"endpoint_mode":mode}),
    )
}

/// Speech for the page: sent ahead of playback within a bound, and confirmed
/// only by the page's own played and ended reports.
pub(super) struct HeadsetOutput {
    headset: Arc<HeadsetAudio>,
    serial: u64,
    number: u32,
    sent: u64,
    played: u64,
    ended: Option<u64>,
    finished: bool,
    stopped: bool,
    lost: bool,
    opened: Instant,
    first_sent: Option<Instant>,
    first_played_ms: Option<f64>,
}

impl HeadsetOutput {
    fn observe(&mut self) {
        if self.lost {
            return;
        }
        let number = self.number;
        let progress = self
            .headset
            .link(self.serial, |link| {
                link.playback
                    .as_ref()
                    .filter(|playback| playback.number == number)
                    .map(|playback| (playback.played, playback.ended))
            })
            .flatten();
        let Some((played, ended)) = progress else {
            self.lost = true;
            return;
        };
        // A page cannot claim more than it was sent.
        let played = played.min(self.sent);
        if played > 0 && self.first_played_ms.is_none() {
            self.first_played_ms = Some(self.opened.elapsed().as_secs_f64() * 1000.0);
        }
        self.played = self.played.max(played);
        self.ended = ended;
    }

    pub(super) fn push(&mut self, packet: &[i16]) -> Result<bool> {
        self.observe();
        ensure!(!self.lost, SPEAKER_LOST);
        if self.sent.saturating_sub(self.played) >= AHEAD_FRAMES {
            return Ok(false);
        }
        let mut bytes = Vec::with_capacity(4 + packet.len() * 2);
        bytes.extend_from_slice(&self.number.to_be_bytes());
        bytes.extend(packet.iter().flat_map(|sample| sample.to_le_bytes()));
        match self.headset.link(self.serial, |link| link.audio(bytes)) {
            Some(Some(true)) => {}
            Some(Some(false)) => return Ok(false),
            _ => {
                self.lost = true;
                bail!(SPEAKER_LOST)
            }
        }
        self.sent += packet.len() as u64;
        self.first_sent.get_or_insert_with(Instant::now);
        Ok(true)
    }

    /// Idempotent; retried by the owner until the end marker is queued.
    pub(super) fn finish_input(&mut self) {
        if self.finished || self.lost {
            return;
        }
        let end = json!({"type":"speech-end","playback":self.number,"frames":self.sent});
        self.finished = self
            .headset
            .link(self.serial, |link| link.control(end))
            .unwrap_or(false);
    }

    pub(super) fn failure(&mut self) -> Option<&'static str> {
        self.observe();
        if self.lost {
            Some(SPEAKER_LOST)
        } else if self.played == 0
            && self
                .first_sent
                .is_some_and(|sent| sent.elapsed() > START_GRACE)
        {
            Some(SPEAKER_SILENT)
        } else if self.finished && self.ended.is_some_and(|frames| frames < self.sent) {
            Some(SPEAKER_SHORT)
        } else {
            None
        }
    }

    pub(super) fn drained(&mut self) -> bool {
        self.observe();
        !self.lost && self.finished && self.ended.is_some_and(|frames| frames >= self.sent)
    }

    pub(super) fn stats(&mut self) -> PcmStats {
        let drained = self.drained();
        PcmStats {
            accepted_source_samples: self.sent,
            callback_submitted_frames: self.played,
            first_callback_submission_ms: self.first_played_ms,
            device_sample_rate: SPEECH_RATE,
            device_channels: 1,
            predicted_output_drained: drained,
            ..PcmStats::default()
        }
    }

    pub(super) fn stop(&mut self) -> PcmStats {
        let stats = self.stats();
        if !self.stopped {
            self.stopped = true;
            let number = self.number;
            self.headset.link(self.serial, |link| {
                if !stats.predicted_output_drained {
                    link.control(json!({"type":"speech-stop","playback":number}));
                }
                if link.playback.as_ref().is_some_and(|p| p.number == number) {
                    link.playback = None;
                }
            });
        }
        stats
    }
}

impl Drop for HeadsetOutput {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
#[path = "headset_tests.rs"]
mod tests;
