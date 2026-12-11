//! A small Chrome DevTools Protocol client over the browser's own loopback
//! WebSocket. Calls are matched to replies by id; events go to one owner.
use anyhow::{Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};

pub(super) const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Screencast frames arrive base64-encoded inside one JSON message.
const MAX_MESSAGE: usize = 24 * 1024 * 1024;
const EVENT_QUEUE: usize = 512;

#[derive(Debug)]
pub(super) struct Event {
    pub method: String,
    pub params: Value,
    pub session: Option<String>,
}

type Reply = oneshot::Sender<Result<Value, String>>;

pub(super) struct Client {
    outgoing: mpsc::UnboundedSender<Message>,
    pending: Arc<Mutex<HashMap<u64, Reply>>>,
    next: AtomicU64,
    closed: Arc<AtomicBool>,
}

impl Client {
    /// Connects to `ws://127.0.0.1:…/devtools/browser/…`; the returned
    /// receiver yields every event until the browser goes away.
    pub(super) async fn connect(url: &str) -> Result<(Arc<Self>, mpsc::Receiver<Event>)> {
        if !url.starts_with("ws://127.0.0.1:") {
            bail!("浏览器调试地址不是本机回环地址");
        }
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async_with_config(url, Some(config), true),
        )
        .await
        .map_err(|_| anyhow!("连接浏览器超时"))??;
        let (mut sink, mut stream) = socket.split();
        let (outgoing, mut outbox) = mpsc::unbounded_channel::<Message>();
        let (events_tx, events) = mpsc::channel(EVENT_QUEUE);
        let pending: Arc<Mutex<HashMap<u64, Reply>>> = Arc::default();
        let closed = Arc::new(AtomicBool::new(false));
        tokio::spawn(async move {
            while let Some(message) = outbox.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let (reader_pending, reader_closed) = (pending.clone(), closed.clone());
        tokio::spawn(async move {
            while let Some(Ok(message)) = stream.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                if let Some(id) = value["id"].as_u64() {
                    let reply = reader_pending.lock().unwrap().remove(&id);
                    if let Some(reply) = reply {
                        let result = match value.get("error") {
                            Some(error) => Err(error["message"]
                                .as_str()
                                .unwrap_or("浏览器拒绝了请求")
                                .to_owned()),
                            None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = reply.send(result);
                    }
                } else if let Some(method) = value["method"].as_str() {
                    let event = Event {
                        method: method.to_owned(),
                        params: value.get("params").cloned().unwrap_or(Value::Null),
                        session: value["sessionId"].as_str().map(str::to_owned),
                    };
                    // Backpressure, not loss: frames and paused requests need answers.
                    if events_tx.send(event).await.is_err() {
                        break;
                    }
                }
            }
            reader_closed.store(true, Ordering::SeqCst);
            for (_, reply) in reader_pending.lock().unwrap().drain() {
                let _ = reply.send(Err("浏览器连接已断开".into()));
            }
        });
        Ok((
            Arc::new(Self {
                outgoing,
                pending,
                next: AtomicU64::new(1),
                closed,
            }),
            events,
        ))
    }

    pub(super) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn message(&self, id: u64, method: &str, params: Value, session: Option<&str>) -> Message {
        let mut message = json!({"id": id, "method": method, "params": params});
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        Message::text(message.to_string())
    }

    /// Sends a command and waits for its result.
    pub(super) async fn call(
        &self,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<Value> {
        if self.is_closed() {
            bail!("浏览器连接已断开");
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (reply, result) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, reply);
        if self
            .outgoing
            .send(self.message(id, method, params, session))
            .is_err()
        {
            self.pending.lock().unwrap().remove(&id);
            bail!("浏览器连接已断开");
        }
        match tokio::time::timeout(CALL_TIMEOUT, result).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(message))) => Err(anyhow!("{method}: {message}")),
            Ok(Err(_)) => bail!("浏览器连接已断开"),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("{method} 超时")
            }
        }
    }

    /// Sends a command without waiting; commands on one session keep their order.
    pub(super) fn fire(&self, method: &str, params: Value, session: Option<&str>) {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let _ = self
            .outgoing
            .send(self.message(id, method, params, session));
    }
}
