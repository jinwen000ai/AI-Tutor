//! The shared page as a bounded, acknowledged latest-frame stream, with the
//! viewer's pointer, wheel and keys coming back on the same socket. Like the
//! camera preview, one JPEG is in flight at a time; later frames replace it.
use super::{MAX_JPEG, Pointer, SharedBrowser};
use crate::server::Workstation;
use axum::{
    extract::{
        State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::OwnedSemaphorePermit;

const VERSION: u64 = 1;
const MAX_METADATA: usize = 16 * 1024;
const MAX_INPUT: usize = 1024;
const MAX_PACKET: usize = 4 + MAX_METADATA + MAX_JPEG;
const MAX_TYPED: usize = 64;
const MIN_FRAME_INTERVAL: Duration = Duration::from_millis(33);
const SEND_TIMEOUT: Duration = Duration::from_millis(800);
const ACK_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_MESSAGES_PER_SECOND: usize = 240;
const MAX_JS_INTEGER: u64 = (1u64 << 53) - 1;

// Inside the authenticated, same-origin router. The slot is taken before the
// upgrade so extra viewers get a bounded HTTP failure, not a task.
pub(crate) async fn upgrade(
    State(app): State<Arc<Workstation>>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let browser = app.shared_browser.clone();
    let Ok(permit) = browser.client_slot() else {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            "Too many shared page viewers",
        )
            .into_response();
    };
    upgrade
        .max_message_size(MAX_INPUT)
        .max_frame_size(MAX_INPUT)
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_PACKET + 1024)
        .on_upgrade(move |socket| serve(socket, browser, permit))
}

async fn serve(mut socket: WebSocket, browser: Arc<SharedBrowser>, _permit: OwnedSemaphorePermit) {
    let reason = run(&mut socket, &browser).await;
    let _ = tokio::time::timeout(
        SEND_TIMEOUT,
        socket.send(Message::Close(Some(CloseFrame {
            code: if reason.is_ok() { 1000 } else { 1008 },
            reason: reason.err().unwrap_or("Shared page closed").into(),
        }))),
    )
    .await;
}

pub(crate) fn packet(
    mut meta: Value,
    jpeg: Option<&[u8]>,
    delivery_id: u64,
) -> Result<Vec<u8>, &'static str> {
    if !meta.is_object() || delivery_id == 0 || delivery_id > MAX_JS_INTEGER {
        return Err("Invalid shared page metadata");
    }
    let bytes = jpeg.unwrap_or_default();
    if jpeg.is_some() && (bytes.is_empty() || bytes.len() > MAX_JPEG) {
        return Err("Shared page JPEG size outside limit");
    }
    meta["protocol_version"] = json!(VERSION);
    meta["message_type"] = json!(if jpeg.is_some() { "frame" } else { "state" });
    meta["delivery_id"] = json!(delivery_id);
    meta["jpeg_length"] = json!(bytes.len());
    let metadata =
        serde_json::to_vec(&meta).map_err(|_| "Cannot serialize shared page metadata")?;
    if metadata.len() > MAX_METADATA {
        return Err("Shared page metadata outside limit");
    }
    let mut output = Vec::with_capacity(4 + metadata.len() + bytes.len());
    output.extend_from_slice(&(metadata.len() as u32).to_be_bytes());
    output.extend_from_slice(&metadata);
    output.extend_from_slice(bytes);
    Ok(output)
}

async fn send(socket: &mut WebSocket, bytes: Vec<u8>) -> Result<(), &'static str> {
    tokio::time::timeout(SEND_TIMEOUT, socket.send(Message::Binary(bytes.into())))
        .await
        .map_err(|_| "Shared page send timed out")?
        .map_err(|_| "Shared page connection closed")
}

/// What a viewer may send: an exact frame acknowledgement or input.
#[derive(Debug, PartialEq)]
pub(crate) enum Incoming {
    Ack { delivery_id: u64, frame_id: u64 },
    Pointer { kind: Pointer, x: f64, y: f64 },
    Wheel { x: f64, y: f64, dx: f64, dy: f64 },
    Key(String),
    Text(String),
}

fn fraction(value: &Value) -> Result<f64, &'static str> {
    value
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
        .ok_or("Pointer outside the page")
}

fn delta(value: &Value) -> Result<f64, &'static str> {
    value
        .as_f64()
        .filter(|v| v.is_finite() && v.abs() <= 5000.0)
        .ok_or("Invalid scroll amount")
}

pub(crate) fn parse_incoming(text: &str) -> Result<Incoming, &'static str> {
    if text.len() > MAX_INPUT {
        return Err("Shared page message too large");
    }
    let value: Value = serde_json::from_str(text).map_err(|_| "Invalid shared page message")?;
    let object = value.as_object().ok_or("Invalid shared page message")?;
    if value["protocol_version"] != VERSION {
        return Err("Unsupported shared page protocol");
    }
    let allowed: &[&str] = match value["type"].as_str() {
        Some("ack") => &["delivery_id", "frame_id"],
        Some("pointer") => &["action", "x", "y"],
        Some("wheel") => &["x", "y", "dx", "dy"],
        Some("key") => &["key"],
        Some("text") => &["text"],
        _ => return Err("Unknown shared page message"),
    };
    if object
        .keys()
        .any(|key| key != "protocol_version" && key != "type" && !allowed.contains(&key.as_str()))
    {
        return Err("Unexpected shared page field");
    }
    Ok(match value["type"].as_str().unwrap() {
        "ack" => Incoming::Ack {
            delivery_id: value["delivery_id"]
                .as_u64()
                .filter(|id| *id <= MAX_JS_INTEGER)
                .ok_or("Invalid acknowledgement")?,
            frame_id: value["frame_id"]
                .as_u64()
                .filter(|id| *id <= MAX_JS_INTEGER)
                .ok_or("Invalid acknowledgement")?,
        },
        "pointer" => Incoming::Pointer {
            kind: match value["action"].as_str() {
                Some("move") => Pointer::Move,
                Some("down") => Pointer::Down,
                Some("up") => Pointer::Up,
                _ => return Err("Unknown pointer action"),
            },
            x: fraction(&value["x"])?,
            y: fraction(&value["y"])?,
        },
        "wheel" => Incoming::Wheel {
            x: fraction(&value["x"])?,
            y: fraction(&value["y"])?,
            dx: delta(&value["dx"])?,
            dy: delta(&value["dy"])?,
        },
        "key" => Incoming::Key(
            value["key"]
                .as_str()
                .filter(|key| key.len() <= 16)
                .ok_or("Invalid key")?
                .to_owned(),
        ),
        _ => Incoming::Text(
            value["text"]
                .as_str()
                .filter(|text| {
                    !text.is_empty()
                        && text.chars().count() <= MAX_TYPED
                        && !text.chars().any(char::is_control)
                })
                .ok_or("Invalid typed text")?
                .to_owned(),
        ),
    })
}

struct Pending {
    delivery_id: u64,
    frame_id: u64,
    sent_at: Instant,
}

async fn run(socket: &mut WebSocket, browser: &SharedBrowser) -> Result<(), &'static str> {
    let mut statuses = browser.subscribe_status();
    let mut frames = browser.subscribe_frames();
    let mut ticks = tokio::time::interval(Duration::from_millis(250));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut delivery_id = 0u64;
    let mut sent_state: Option<Value> = None;
    let mut sent_frame: Option<(String, u64)> = None;
    let mut pending: Option<Pending> = None;
    let mut last_sent: Option<tokio::time::Instant> = None;
    let mut window = Instant::now();
    let mut messages = 0usize;
    loop {
        let state = json!({"browser": statuses.borrow_and_update().to_json(browser.available())});
        if sent_state.as_ref() != Some(&state) {
            delivery_id += 1;
            send(socket, packet(state.clone(), None, delivery_id)?).await?;
            sent_state = Some(state);
        }
        let mut wake_at = None;
        // Always mark the newest frame seen, so a frame that arrives while one
        // is in flight does not wake this loop again until it is acknowledged.
        let frame = frames.borrow_and_update().clone();
        if pending.is_none()
            && let Some(frame) =
                frame.filter(|f| sent_frame.as_ref() != Some(&(f.epoch.clone(), f.frame_id)))
        {
            let now = tokio::time::Instant::now();
            match last_sent
                .map(|at| at + MIN_FRAME_INTERVAL)
                .filter(|at| *at > now)
            {
                Some(at) => wake_at = Some(at),
                None => {
                    delivery_id += 1;
                    let meta = json!({"frame_id": frame.frame_id, "browser_session_id": frame.epoch,
                        "width": frame.width, "height": frame.height});
                    send(
                        socket,
                        packet(meta, Some(frame.jpeg.as_slice()), delivery_id)?,
                    )
                    .await?;
                    last_sent = Some(now);
                    sent_frame = Some((frame.epoch.clone(), frame.frame_id));
                    pending = Some(Pending {
                        delivery_id,
                        frame_id: frame.frame_id,
                        sent_at: Instant::now(),
                    });
                }
            }
        }
        tokio::select! {
            changed = statuses.changed() => if changed.is_err() { return Ok(()); },
            changed = frames.changed() => if changed.is_err() { return Ok(()); },
            _ = tokio::time::sleep_until(wake_at.unwrap_or_else(tokio::time::Instant::now)), if wake_at.is_some() => {},
            _ = ticks.tick() => {
                if pending.as_ref().is_some_and(|p| p.sent_at.elapsed() > ACK_TIMEOUT) {
                    return Err("Shared page acknowledgement timed out");
                }
            },
            message = socket.recv() => {
                let Some(Ok(message)) = message else { return Ok(()); };
                if window.elapsed() >= Duration::from_secs(1) {
                    window = Instant::now();
                    messages = 0;
                }
                messages += 1;
                if messages > MAX_MESSAGES_PER_SECOND {
                    return Err("Shared page message rate exceeded");
                }
                let text = match message {
                    Message::Text(text) => text,
                    Message::Close(_) => return Ok(()),
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Binary(_) => return Err("Shared page viewer must send text"),
                };
                match parse_incoming(text.as_str())? {
                    Incoming::Ack { delivery_id, frame_id } => {
                        let expected = pending.as_ref().ok_or("Unexpected shared page acknowledgement")?;
                        if expected.delivery_id != delivery_id || expected.frame_id != frame_id {
                            return Err("Acknowledgement does not match the pending frame");
                        }
                        pending = None;
                    }
                    Incoming::Pointer { kind, x, y } => browser.pointer(kind, x, y),
                    Incoming::Wheel { x, y, dx, dy } => browser.wheel(x, y, dx, dy),
                    Incoming::Key(key) => { let _ = browser.key(&key); }
                    Incoming::Text(text) => browser.type_text(&text),
                }
            }
        }
    }
}
