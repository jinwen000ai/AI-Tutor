//! The headset link without a headset: a fake page drives the registry, the
//! real capture owner records from it, and the real speech owner plays to it.
use super::*;
use crate::audio::{AudioService, InputSelection, SpeechEnd, streaming_tts::TtsClient};
use axum::{Router, body::Body, response::Response as HttpResponse, routing::post};
use tokio::sync::oneshot;

fn tone(samples: usize, amplitude: f32) -> Vec<u8> {
    (0..samples)
        .map(|i| {
            let phase = i as f32 * 440.0 * std::f32::consts::TAU / MIC_RATE as f32;
            (phase.sin() * amplitude * 32767.0) as i16
        })
        .flat_map(i16::to_le_bytes)
        .collect()
}

fn next_text(outbound: &mut mpsc::Receiver<Outbound>) -> Value {
    match outbound.try_recv() {
        Ok(Outbound::Text(text)) => serde_json::from_str(&text).unwrap(),
        other => panic!("expected a control message, got {other:?}"),
    }
}

#[test]
fn microphone_audio_lands_only_in_the_bound_recording() {
    let headset = Arc::new(HeadsetAudio::default());
    let (serial, id, mut outbound) = headset.connect();
    assert_eq!(
        headset.status(),
        json!({"connected":true,"speaker":false,"microphone":false,"playing":false})
    );
    let data = Arc::new(Mutex::new(vec![]));
    let failed = Arc::new(AtomicBool::new(false));
    assert!(
        headset
            .attach_mic("another-page", 7, data.clone(), failed.clone())
            .is_err()
    );
    let slot = headset
        .attach_mic(&id, 7, data.clone(), failed.clone())
        .unwrap();
    assert_eq!(headset.status()["microphone"], true);
    // Another recording or another page's frames are dropped.
    headset.mic_frame(serial, 6, &[1, 0, 2, 0]);
    headset.mic_frame(serial + 1, 7, &[1, 0, 2, 0]);
    headset.mic_frame(serial, 7, &[0, 0x40, 0, 0xc0, 9]);
    assert_eq!(*data.lock().unwrap(), vec![0.5, -0.5]);
    assert!(headset.mic_pending(7) && !headset.mic_pending(6));
    headset.mic_end(serial, 6);
    assert!(headset.mic_pending(7));
    headset.mic_end(serial, 7);
    assert!(!headset.mic_pending(7));
    // Nothing lands after the page said the recording ended.
    headset.mic_frame(serial, 7, &[0, 0x40]);
    assert_eq!(data.lock().unwrap().len(), 2);
    drop(slot);
    assert_eq!(headset.status()["microphone"], false);
    headset.mic_frame(serial, 7, &[0, 0x40]);
    assert_eq!(data.lock().unwrap().len(), 2);

    // The same 20 second bound as the computer's microphone.
    data.lock().unwrap().clear();
    let slot = headset
        .attach_mic(&id, 8, data.clone(), failed.clone())
        .unwrap();
    let second = vec![0u8; 2 * MIC_RATE as usize];
    for _ in 0..21 {
        headset.mic_frame(serial, 8, &second);
    }
    assert_eq!(data.lock().unwrap().len(), MIC_CAPACITY);

    // A newer page replaces this one: its recording fails and its socket ends.
    let (newer, newer_id, _newer_outbound) = headset.connect();
    assert!(failed.load(Ordering::SeqCst));
    assert!(!headset.link_ready(&id) && headset.link_ready(&newer_id));
    assert!(matches!(
        outbound.try_recv(),
        Err(mpsc::error::TryRecvError::Disconnected)
    ));
    drop(slot);
    headset.disconnect(serial);
    assert!(headset.link_ready(&newer_id));
    headset.disconnect(newer);
    assert_eq!(headset.status()["connected"], false);
}

#[test]
fn speech_runs_a_bounded_distance_ahead_and_counts_only_what_the_page_played() {
    let headset = Arc::new(HeadsetAudio::default());
    assert!(headset.open_output().is_none());
    let (serial, _id, mut outbound) = headset.connect();
    // A page that has not asked for speech never receives any.
    assert!(headset.open_output().is_none() && !headset.speaker_ready());
    headset.set_speaker(serial, true);
    let mut output = headset.open_output().unwrap();
    let start = next_text(&mut outbound);
    assert_eq!(start["type"], "speech-start");
    assert_eq!(start["rate"], SPEECH_RATE);
    let number = start["playback"].as_u64().unwrap() as u32;
    assert_eq!(headset.status()["playing"], true);

    let packet = vec![7i16; 480];
    let mut frames = 0;
    loop {
        let mut progressed = false;
        while output.push(&packet).unwrap() {
            progressed = true;
        }
        while let Ok(message) = outbound.try_recv() {
            let Outbound::Binary(bytes) = message else {
                panic!("only audio while speaking")
            };
            assert_eq!(u32::from_be_bytes(bytes[..4].try_into().unwrap()), number);
            assert_eq!(&bytes[4..6], &7i16.to_le_bytes());
            frames += (bytes.len() - 4) as u64 / 2;
        }
        if !progressed {
            break;
        }
    }
    assert_eq!(frames, AHEAD_FRAMES);
    assert_eq!(output.stats().callback_submitted_frames, 0);
    assert!(output.failure().is_none());
    // Half a second played: the page may receive more.
    headset.played(serial, number, 12_000, false);
    assert!(output.push(&packet).unwrap());
    assert!(matches!(outbound.try_recv(), Ok(Outbound::Binary(_))));
    // Another playback's report, or a claim beyond what was sent, counts for nothing.
    headset.played(serial, number + 1, 40_000, true);
    headset.played(serial, number, 10_000_000, false);
    let sent = AHEAD_FRAMES + 480;
    assert_eq!(output.stats().callback_submitted_frames, sent);
    assert!(!output.drained());

    output.finish_input();
    output.finish_input();
    let end = next_text(&mut outbound);
    assert_eq!(
        end,
        json!({"type":"speech-end","playback":number,"frames":sent})
    );
    assert!(outbound.try_recv().is_err());
    assert!(!output.drained());
    headset.played(serial, number, sent - 480, true);
    assert_eq!(output.failure(), Some(SPEAKER_SHORT));
    headset.played(serial, number, sent, true);
    assert!(output.drained() && output.failure().is_none());
    let stats = output.stop();
    assert!(stats.predicted_output_drained);
    assert_eq!(stats.accepted_source_samples, sent);
    assert!(stats.first_callback_submission_ms.is_some());
    // A finished sentence needs no stop message.
    assert!(outbound.try_recv().is_err());
    assert_eq!(headset.status()["playing"], false);
}

#[test]
fn a_silent_stopped_or_vanished_page_ends_the_sentence() {
    let headset = Arc::new(HeadsetAudio::default());
    let (serial, _id, mut outbound) = headset.connect();
    headset.set_speaker(serial, true);
    let mut output = headset.open_output().unwrap();
    let number = next_text(&mut outbound)["playback"].as_u64().unwrap() as u32;
    assert!(output.push(&[1; 480]).unwrap());
    output.first_sent = Some(Instant::now() - START_GRACE - Duration::from_millis(1));
    assert_eq!(output.failure(), Some(SPEAKER_SILENT));
    headset.played(serial, number, 480, false);
    assert!(output.failure().is_none());
    let stats = output.stop();
    assert!(!stats.predicted_output_drained);
    assert_eq!(stats.callback_submitted_frames, 480);
    assert!(matches!(outbound.try_recv(), Ok(Outbound::Binary(_))));
    assert_eq!(
        next_text(&mut outbound),
        json!({"type":"speech-stop","playback":number})
    );
    drop(output);
    assert!(outbound.try_recv().is_err());

    // Turning the headset speaker off ends what it was playing.
    let mut second = headset.open_output().unwrap();
    headset.set_speaker(serial, false);
    assert_eq!(second.failure(), Some(SPEAKER_LOST));
    assert!(second.push(&[1; 480]).is_err());
    assert!(headset.open_output().is_none());
    // So does a newer page taking over.
    headset.set_speaker(serial, true);
    let mut third = headset.open_output().unwrap();
    let _newer = headset.connect();
    assert_eq!(third.failure(), Some(SPEAKER_LOST));
    assert!(!third.drained());
}

#[test]
fn socket_messages_are_exact() {
    use socket::{Control, MAX_MIC_SAMPLES, control, mic_frame};
    assert_eq!(
        control(r#"{"type":"speaker","enabled":true}"#),
        Ok(Control::Speaker(true))
    );
    assert_eq!(
        control(r#"{"type":"mic-end","generation":12}"#),
        Ok(Control::MicEnd(12))
    );
    assert_eq!(
        control(r#"{"type":"played","playback":3,"frames":480}"#),
        Ok(Control::Played {
            playback: 3,
            frames: 480,
            ended: false
        })
    );
    assert_eq!(
        control(r#"{"type":"ended","playback":3,"frames":960}"#),
        Ok(Control::Played {
            playback: 3,
            frames: 960,
            ended: true
        })
    );
    for invalid in [
        "",
        "[]",
        r#"{"type":"speaker"}"#,
        r#"{"type":"speaker","enabled":"yes"}"#,
        r#"{"type":"mic-end","generation":-1}"#,
        r#"{"type":"mic-end","generation":9007199254740992}"#,
        r#"{"type":"played","playback":4294967296,"frames":1}"#,
        r#"{"type":"played","playback":1,"frames":1.5}"#,
        r#"{"type":"open-microphone"}"#,
    ] {
        assert!(control(invalid).is_err(), "{invalid}");
    }
    let mut frame = 9u64.to_be_bytes().to_vec();
    frame.extend([1, 0, 2, 0]);
    assert_eq!(mic_frame(&frame), Ok((9, &[1u8, 0, 2, 0][..])));
    assert!(mic_frame(&frame[..9]).is_err());
    frame.push(3);
    assert!(mic_frame(&frame).is_err());
    assert!(mic_frame(&vec![0; 8 + 2 * MAX_MIC_SAMPLES]).is_ok());
    assert!(mic_frame(&vec![0; 8 + 2 * (MAX_MIC_SAMPLES + 1)]).is_err());
}

#[tokio::test]
async fn a_headset_recording_goes_through_the_real_capture_owner() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let audio = AudioService::new_for_workstation(dir.path().into());
    let headset = audio.headset();
    // Without a page nothing is reserved or opened.
    let before = audio.status()["recording_generation"].clone();
    let refused = audio
        .start_recording_selected(InputSelection::Headset("missing-link".into()))
        .await
        .unwrap_err();
    assert_eq!(refused.to_string(), NOT_CONNECTED);
    assert_eq!(audio.status()["recording_generation"], before);
    let (serial, id, _outbound) = headset.connect();
    // Hands-free endpointing stays with a bound computer microphone.
    assert!(
        audio
            .start_recording_with_endpoint(
                InputSelection::Headset(id.clone()),
                EndpointMode::VoiceEndpointV1
            )
            .await
            .is_err()
    );
    let receipt = audio
        .start_recording_selected(InputSelection::Headset(id.clone()))
        .await?;
    assert_eq!(receipt["input"], "headset");
    assert_eq!(receipt["sample_rate"], MIC_RATE);
    let generation = receipt["recording_generation"].as_u64().unwrap();
    let status = audio.status();
    assert_eq!(status["recording"], true);
    assert_eq!(status["headset"]["microphone"], true);
    let sound = tone(MIC_RATE as usize, 0.3);
    for chunk in sound.chunks(640) {
        headset.mic_frame(serial, generation, chunk);
    }
    headset.mic_frame(serial, generation + 1, &sound[..640]);
    // The end marker arrives on the socket a little after the stop request.
    let page = headset.clone();
    let marker = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        page.mic_frame(serial, generation, &sound[..640]);
        page.mic_end(serial, generation);
    });
    let stopping = Instant::now();
    let error = audio
        .stop_recording_expected("zh", generation)
        .await
        .unwrap_err();
    marker.await?;
    assert!(stopping.elapsed() >= Duration::from_millis(150));
    // No recognizer is installed here, but the whole recording arrived.
    assert_eq!(error.to_string(), "本地语音模型尚未安装");
    let status = audio.status();
    assert_eq!(status["recorded_samples"], MIC_RATE + 320);
    assert_eq!(status["recording"], false);
    assert_eq!(status["headset"]["microphone"], false);

    // A page that never sends its end marker cannot hold the stop for long.
    let receipt = audio
        .start_recording_selected(InputSelection::Headset(id.clone()))
        .await?;
    let generation = receipt["recording_generation"].as_u64().unwrap();
    headset.mic_frame(serial, generation, &tone(1000, 0.3));
    let stopping = Instant::now();
    let answer = audio.stop_recording_expected("zh", generation).await?;
    assert!(stopping.elapsed() >= MIC_END_WAIT);
    assert_eq!(answer["error"], "录音太短或声音过轻，请重录");

    // A page that goes away mid-recording fails it instead of going quiet.
    let receipt = audio
        .start_recording_selected(InputSelection::Headset(id))
        .await?;
    let generation = receipt["recording_generation"].as_u64().unwrap();
    headset.disconnect(serial);
    let waited = Instant::now();
    while audio.status()["recording"] == true && waited.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let status = audio.status();
    assert_eq!(status["recording"], false);
    assert_eq!(status["error"], super::super::INPUT_DISCONNECTED);
    assert!(
        audio
            .stop_recording_expected("zh", generation)
            .await
            .is_err()
    );
    audio.close().await;
    Ok(())
}

async fn tts_fixture() -> Result<(tempfile::TempDir, TtsClient, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    // One second of a quiet tone, as the local voice service streams it.
    let pcm: Vec<u8> = (0..SPEECH_RATE)
        .map(|i| ((i as f32 * 0.05).sin() * 3000.0) as i16)
        .flat_map(i16::to_le_bytes)
        .collect();
    let router = Router::new().route(
        "/v1/audio/speech",
        post(move || {
            let pcm = pcm.clone();
            async move {
                HttpResponse::builder()
                    .header("content-type", "audio/pcm")
                    .body(Body::from(pcm))
                    .unwrap()
            }
        }),
    );
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("tts.json");
    std::fs::write(
        &path,
        serde_json::to_vec(&json!({"protocol_version":1,
            "endpoint":format!("http://127.0.0.1:{port}/v1/audio/speech"),
            "bearer_token":"synthetic-credential","model":"tutor-qwen-tts"}))?,
    )?;
    Ok((dir, TtsClient::from_descriptor(&path)?, server))
}

/// A page that plays everything at once and reports it; returns its log.
fn fake_page(
    headset: Arc<HeadsetAudio>,
    serial: u64,
    mut outbound: mpsc::Receiver<Outbound>,
    finish: bool,
    first_audio: oneshot::Sender<()>,
) -> tokio::task::JoinHandle<(u64, Vec<String>)> {
    tokio::spawn(async move {
        let mut first_audio = Some(first_audio);
        let (mut number, mut frames, mut total, mut log) = (0, 0, 0, vec![]);
        while let Some(message) = outbound.recv().await {
            match message {
                Outbound::Text(text) => {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    log.push(value["type"].as_str().unwrap().to_owned());
                    match value["type"].as_str() {
                        Some("speech-start") => {
                            number = value["playback"].as_u64().unwrap() as u32;
                            frames = 0;
                        }
                        Some("speech-end") if finish => {
                            headset.played(serial, number, frames, true)
                        }
                        _ => {}
                    }
                }
                Outbound::Binary(bytes) => {
                    assert_eq!(u32::from_be_bytes(bytes[..4].try_into().unwrap()), number);
                    frames += (bytes.len() - 4) as u64 / 2;
                    total += (bytes.len() - 4) as u64 / 2;
                    headset.played(serial, number, frames, false);
                    if let Some(signal) = first_audio.take() {
                        let _ = signal.send(());
                    }
                }
            }
        }
        (total, log)
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn speech_completes_only_after_the_headset_played_all_of_it() -> Result<()> {
    let (_voice, client, server) = tts_fixture().await?;
    let dir = tempfile::tempdir()?;
    let audio = AudioService::new_for_workstation(dir.path().into());
    let configured = audio
        .configure_tts(Some(Arc::new(client)), audio.speech_epoch())
        .await?;
    assert!(configured.applied);
    let headset = audio.headset();
    let (serial, _id, outbound) = headset.connect();
    headset.set_speaker(serial, true);
    let (first_audio, _) = oneshot::channel();
    let page = fake_page(headset.clone(), serial, outbound, true, first_audio);

    let epoch = audio.speech_epoch();
    let (started, receipt) = oneshot::channel();
    let outcome = audio
        .speak_with_receipts("你好呀".into(), "zh".into(), "normal", epoch, started)
        .await?;
    assert_eq!(outcome.state, SpeechEnd::Completed, "{outcome:?}");
    assert_eq!(outcome.callback_submitted_frames, u64::from(SPEECH_RATE));
    assert!(outcome.predicted_output_drained);
    let receipt = receipt.await?;
    assert_eq!(receipt.milestone, "first_callback_submission");
    assert_eq!(receipt.engine_kind, outcome.engine_kind);
    let status = audio.status();
    assert_eq!(status["speech_route"], "headset");
    assert!(
        status["tts_provider"]
            .as_str()
            .unwrap()
            .ends_with("headset page")
    );
    assert_eq!(status["headset"]["playing"], false);
    headset.disconnect(serial);
    let (total, log) = page.await?;
    assert_eq!(total, u64::from(SPEECH_RATE));
    assert_eq!(log, ["speech-start", "speech-end"]);
    audio.close().await;
    server.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_silences_the_headset_and_never_counts_as_heard() -> Result<()> {
    let (_voice, client, server) = tts_fixture().await?;
    let dir = tempfile::tempdir()?;
    let audio = AudioService::new_for_workstation(dir.path().into());
    audio
        .configure_tts(Some(Arc::new(client)), audio.speech_epoch())
        .await?;
    let headset = audio.headset();
    let (serial, _id, outbound) = headset.connect();
    headset.set_speaker(serial, true);
    let (first_audio, playing) = oneshot::channel();
    // This page plays but never reports the end, like one still speaking.
    let page = fake_page(headset.clone(), serial, outbound, false, first_audio);
    let speaking = {
        let audio = Arc::new(audio);
        let speaker = audio.clone();
        let epoch = audio.speech_epoch();
        let task = tokio::spawn(async move {
            speaker
                .speak_request("你好呀".into(), "zh".into(), "normal", epoch, None)
                .await
        });
        playing.await?;
        audio.stop_speech().await?;
        let outcome = task.await??;
        assert_eq!(outcome.state, SpeechEnd::Interrupted);
        assert!(!outcome.predicted_output_drained);
        assert!(outcome.callback_submitted_frames > 0);
        audio
    };
    headset.disconnect(serial);
    let (_, log) = page.await?;
    // The end marker may or may not have gone out before the stop.
    let log: Vec<_> = log.iter().filter(|kind| *kind != "speech-end").collect();
    assert_eq!(log, ["speech-start", "speech-stop"]);
    speaking.close().await;
    server.abort();
    Ok(())
}
