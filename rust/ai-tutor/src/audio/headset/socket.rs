//! The headset page's audio socket, inside the authenticated same-origin
//! router: microphone frames and playback reports in, speech out.
//!
//! Page to server: binary `[u64 BE recording generation][i16 LE 16 kHz mono]`
//! while push-to-talk is held, and JSON `speaker`, `mic-end`, `played` and
//! `ended` messages. Server to page: JSON `hello`, `speech-start`,
//! `speech-end` and `speech-stop`, and binary `[u32 BE playback][i16 LE 24 kHz]`.
use super::{HeadsetAudio, MIC_RATE, Outbound, SPEECH_RATE};
use crate::server::Workstation;
use axum::{
    extract::{
        State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    response::Response,
};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

const VERSION: u64 = 1;
/// At most 256 ms of microphone audio in one frame.
pub(crate) const MAX_MIC_SAMPLES: usize = 4096;
const MAX_INPUT: usize = 8 + MAX_MIC_SAMPLES * 2;
const SEND_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_MESSAGES_PER_SECOND: usize = 400;
const MAX_JS_INTEGER: u64 = (1u64 << 53) - 1;
const INVALID: &str = "Invalid headset message";

pub(crate) async fn upgrade(
    State(app): State<Arc<Workstation>>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let headset = app.audio.headset();
    upgrade
        .max_message_size(MAX_INPUT)
        .max_frame_size(MAX_INPUT)
        .on_upgrade(move |socket| serve(socket, headset))
}

async fn serve(socket: WebSocket, headset: Arc<HeadsetAudio>) {
    let (serial, link, mut outbound) = headset.connect();
    let (mut sender, mut receiver) = socket.split();
    let result = run(
        &headset,
        serial,
        &link,
        &mut outbound,
        &mut sender,
        &mut receiver,
    )
    .await;
    headset.disconnect(serial);
    let (code, reason) = match result {
        Ok(reason) => (1000, reason),
        Err(reason) => (1008, reason),
    };
    let close = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    let _ = tokio::time::timeout(SEND_TIMEOUT, sender.send(close)).await;
}

async fn run(
    headset: &HeadsetAudio,
    serial: u64,
    link: &str,
    outbound: &mut mpsc::Receiver<Outbound>,
    sender: &mut SplitSink<WebSocket, Message>,
    receiver: &mut SplitStream<WebSocket>,
) -> Result<&'static str, &'static str> {
    let hello = json!({"type":"hello","protocol_version":VERSION,"link":link,
        "mic_rate":MIC_RATE,"speech_rate":SPEECH_RATE,"max_mic_samples":MAX_MIC_SAMPLES});
    send(sender, Message::Text(hello.to_string().into())).await?;
    let mut window = Instant::now();
    let mut count = 0;
    loop {
        tokio::select! {
            message = outbound.recv() => match message {
                Some(Outbound::Text(text)) => send(sender, Message::Text(text.into())).await?,
                Some(Outbound::Binary(bytes)) => send(sender, Message::Binary(bytes.into())).await?,
                // Only a newer headset page drops this page's link.
                None => return Ok("Another headset page took over"),
            },
            message = receiver.next() => {
                if window.elapsed() >= Duration::from_secs(1) {
                    window = Instant::now();
                    count = 0;
                }
                count += 1;
                if count > MAX_MESSAGES_PER_SECOND {
                    return Err("Too many headset messages");
                }
                match message {
                    Some(Ok(Message::Binary(bytes))) => {
                        let (generation, pcm) = mic_frame(&bytes)?;
                        headset.mic_frame(serial, generation, pcm);
                    }
                    Some(Ok(Message::Text(text))) => match control(&text)? {
                        Control::Speaker(enabled) => headset.set_speaker(serial, enabled),
                        Control::MicEnd(generation) => headset.mic_end(serial, generation),
                        Control::Played { playback, frames, ended } => {
                            headset.played(serial, playback, frames, ended)
                        }
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_)) | Err(_)) | None => return Ok("Headset closed"),
                }
            }
        }
    }
}

async fn send(
    sender: &mut SplitSink<WebSocket, Message>,
    message: Message,
) -> Result<(), &'static str> {
    tokio::time::timeout(SEND_TIMEOUT, sender.send(message))
        .await
        .map_err(|_| "Headset send timed out")?
        .map_err(|_| "Headset connection closed")
}

#[derive(Debug, PartialEq)]
pub(crate) enum Control {
    Speaker(bool),
    MicEnd(u64),
    Played {
        playback: u32,
        frames: u64,
        ended: bool,
    },
}

pub(crate) fn control(text: &str) -> Result<Control, &'static str> {
    let value: Value = serde_json::from_str(text).map_err(|_| INVALID)?;
    let integer = |key: &str| value[key].as_u64().filter(|v| *v <= MAX_JS_INTEGER);
    let parsed = match value["type"].as_str() {
        Some("speaker") => value["enabled"].as_bool().map(Control::Speaker),
        Some("mic-end") => integer("generation").map(Control::MicEnd),
        Some(kind @ ("played" | "ended")) => integer("playback")
            .and_then(|playback| u32::try_from(playback).ok())
            .zip(integer("frames"))
            .map(|(playback, frames)| Control::Played {
                playback,
                frames,
                ended: kind == "ended",
            }),
        _ => None,
    };
    parsed.ok_or(INVALID)
}

/// One microphone frame: its recording generation and whole 16-bit samples.
pub(crate) fn mic_frame(bytes: &[u8]) -> Result<(u64, &[u8]), &'static str> {
    if bytes.len() < 10 || !bytes.len().is_multiple_of(2) || bytes.len() > MAX_INPUT {
        return Err("Invalid microphone frame");
    }
    let (generation, pcm) = bytes.split_at(8);
    Ok((u64::from_be_bytes(generation.try_into().unwrap()), pcm))
}
