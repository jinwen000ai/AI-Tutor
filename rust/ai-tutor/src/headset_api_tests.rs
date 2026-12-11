//! The headset audio socket and the bound recording API together, over a real
//! loopback WebSocket with the workstation's own sign-in and origin checks.
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message as Ws, client::IntoClientRequest, http::HeaderValue},
};

const TOKEN: &str = "headset-fixture-token";
type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn open(address: std::net::SocketAddr, signed_in: bool) -> Result<Socket> {
    let mut request = format!("ws://{address}/api/audio/headset").into_client_request()?;
    let headers = request.headers_mut();
    headers.insert(
        "origin",
        HeaderValue::from_str(&format!("http://{address}"))?,
    );
    if signed_in {
        headers.insert(
            "cookie",
            HeaderValue::from_str(&format!("ai_tutor_local={TOKEN}"))?,
        );
    }
    Ok(tokio_tungstenite::connect_async(request).await?.0)
}

async fn next(socket: &mut Socket) -> Result<Ws> {
    loop {
        match tokio::time::timeout(Duration::from_secs(3), socket.next()).await? {
            Some(Ok(Ws::Ping(_) | Ws::Pong(_))) => continue,
            Some(message) => return Ok(message?),
            None => bail!("headset socket ended"),
        }
    }
}

async fn next_json(socket: &mut Socket) -> Result<Value> {
    match next(socket).await? {
        Ws::Text(text) => Ok(serde_json::from_str(&text)?),
        other => bail!("expected a headset message, got {other:?}"),
    }
}

async fn eventually(app: &Arc<Workstation>, key: &str, expected: bool) -> Result<()> {
    let waited = Instant::now();
    while app.audio.status()["headset"][key] != expected {
        ensure!(
            waited.elapsed() < Duration::from_secs(3),
            "headset {key} != {expected}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    Ok(())
}

#[tokio::test]
async fn the_headset_microphone_records_through_the_bound_recording_api() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let app = Workstation::new(dir.path().into(), TOKEN.into())?;
    let sid = {
        let stores = app.stores.lock().unwrap();
        let store = &stores["real"];
        let learner = store.create_learner("headset fixture", "zh", "guided")?;
        let session = store.create_session(s(&learner, "learner_id"))?;
        s(&session, "session_id").to_owned()
    };
    *app.current.lock().unwrap() = Some(("real".into(), sid.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let routes = router(app.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, routes).await.unwrap();
    });

    // Only the signed-in workstation page may open it.
    ensure!(open(address, false).await.is_err());
    ensure!(app.audio.status()["headset"]["connected"] == false);
    let mut socket = open(address, true).await?;
    let hello = next_json(&mut socket).await?;
    ensure!(
        hello["type"] == "hello" && hello["protocol_version"] == 1,
        "{hello}"
    );
    ensure!(hello["mic_rate"] == 16000 && hello["speech_rate"] == 24000);
    let link = s(&hello, "link").to_owned();
    eventually(&app, "connected", true).await?;
    let speaker = json!({"type":"speaker","enabled":true}).to_string();
    socket.send(Ws::Text(speaker.into())).await?;
    eventually(&app, "speaker", true).await?;

    let start = |extra: Value| {
        let mut body = json!({"session_id": sid, "expected_generation": 0});
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        body
    };
    let path = "/api/audio/record/start";
    for (invalid, reason) in [
        (json!({"input":"headset"}), ""),
        (
            json!({"input":"headset","headset_link":"0123456789abcdef"}),
            "头显没有连接",
        ),
        (json!({"input":"usb"}), "录音输入无效"),
        (json!({"headset_link": link}), "头显连接只能用于头显麦克风"),
        (
            json!({"input":"headset","headset_link": link,"device_id":0}),
            "不能同时指定",
        ),
        (
            json!({"input":"headset","headset_link": link,"endpoint_mode":"voice_endpoint_v1"}),
            "只支持按住说话",
        ),
    ] {
        let error = dispatch(app.clone(), &Method::POST, path, &start(invalid.clone()))
            .await
            .expect_err("refused");
        ensure!(error.to_string().contains(reason), "{invalid}: {error}");
    }
    ensure!(app.audio.status()["recording"] == false);

    let receipt = dispatch(
        app.clone(),
        &Method::POST,
        path,
        &start(json!({"input":"headset","headset_link": link})),
    )
    .await?;
    ensure!(receipt["input"] == "headset" && receipt["sample_rate"] == 16000);
    ensure!(app.audio.status()["headset"]["microphone"] == true);
    let generation = receipt["recording_generation"].as_u64().unwrap();
    // One second of a tone in 20 ms frames, then the end marker.
    for frame in 0..50u32 {
        let mut bytes = generation.to_be_bytes().to_vec();
        for i in frame * 320..(frame + 1) * 320 {
            let phase = i as f32 * 440.0 * std::f32::consts::TAU / 16_000.0;
            bytes.extend(((phase.sin() * 9000.0) as i16).to_le_bytes());
        }
        socket.send(Ws::Binary(bytes.into())).await?;
    }
    let end = json!({"type":"mic-end","generation":generation}).to_string();
    socket.send(Ws::Text(end.into())).await?;
    let stop = json!({"session_id": receipt["session_id"],
        "session_generation": receipt["session_generation"],
        "language": receipt["language"], "recording_generation": generation});
    let error = dispatch(app.clone(), &Method::POST, "/api/audio/record/stop", &stop)
        .await
        .expect_err("no recognizer in this fixture");
    // The whole second arrived before the capture closed.
    ensure!(
        error.to_string().contains("本地语音模型尚未安装"),
        "{error}"
    );
    let status = app.audio.status();
    ensure!(status["recorded_samples"] == 16000, "{status}");
    ensure!(status["recording"] == false && status["headset"]["microphone"] == false);

    // A newer headset page takes over and the older one is told so.
    let mut newer = open(address, true).await?;
    ensure!(next_json(&mut newer).await?["type"] == "hello");
    match next(&mut socket).await? {
        Ws::Close(Some(frame)) => {
            ensure!(frame.code == 1000.into() && frame.reason.contains("took over"))
        }
        other => bail!("expected the older page to close, got {other:?}"),
    }
    ensure!(app.audio.status()["headset"]["speaker"] == false);
    // Anything outside the protocol ends the link.
    newer
        .send(Ws::Text(
            json!({"type":"open-microphone"}).to_string().into(),
        ))
        .await?;
    match next(&mut newer).await? {
        Ws::Close(Some(frame)) => ensure!(frame.code == 1008.into()),
        other => bail!("expected a protocol close, got {other:?}"),
    }
    eventually(&app, "connected", false).await?;
    app.close().await;
    server.abort();
    Ok(())
}
