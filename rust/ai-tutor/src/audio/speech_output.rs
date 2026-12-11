//! One speech owner serializes SAPI and CPAL; network tasks never own devices.
use super::{
    headset::{HeadsetAudio, HeadsetOutput},
    pcm_output::{PcmOutput, PcmStats},
    sapi_render,
    streaming_tts::{SAMPLE_RATE as SPEECH_RATE, SynthesisOutcome, TtsClient},
    *,
};
#[cfg(windows)]
use windows::{
    Win32::{Media::Speech::*, System::Com::*},
    core::PCWSTR,
};
#[cfg(test)]
#[path = "tts_configuration_tests.rs"]
mod configuration_tests;

#[cfg(windows)]
struct ComGuard;
#[cfg(windows)]
impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}
// Drop the voice before uninitializing COM on this same speech-owner thread.
#[cfg(windows)]
struct Sapi {
    voice: ISpVoice,
    _com: ComGuard,
}

#[cfg(windows)]
impl Sapi {
    fn new(info: &Arc<Mutex<Value>>) -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let com = ComGuard;
            let voice: ISpVoice = CoCreateInstance(&SpVoice, None, CLSCTX_ALL)?;
            let tokens = voice_tokens(None)?;
            let mut count = 0;
            tokens.GetCount(&mut count)?;
            anyhow::ensure!(count > 0, "Windows SAPI尚未安装本地声音");
            let mut names = vec![];
            for index in 0..count {
                let name = tokens.Item(index)?.GetStringValue(PCWSTR::null())?;
                names.push(name.to_string()?);
                CoTaskMemFree(Some(name.0.cast()));
            }
            patch(info, "voices", json!(names));
            Ok(Self { voice, _com: com })
        }
    }
    fn start(
        &self,
        request: &SpeechRequest,
        generation: &AtomicU64,
        closing: &AtomicBool,
    ) -> Result<bool> {
        unsafe {
            let selected = language_voice(&request.language)?;
            self.voice.SetVoice(&selected)?;
            self.voice.SetRate(request.rate)?;
            let wide: Vec<u16> = request
                .text
                .encode_utf16()
                .filter(|v| *v != 0)
                .chain(Some(0))
                .collect();
            if request.expected != generation.load(Ordering::SeqCst)
                || closing.load(Ordering::SeqCst)
            {
                return Ok(false);
            }
            self.voice.Speak(
                PCWSTR(wide.as_ptr()),
                (SPF_ASYNC.0 | SPF_IS_NOT_XML.0 | SPF_PURGEBEFORESPEAK.0) as u32,
                None,
            )?;
        }
        Ok(true)
    }
    fn done(&self) -> Result<bool> {
        unsafe {
            let mut status = SPVOICESTATUS::default();
            self.voice.GetStatus(&mut status, std::ptr::null_mut())?;
            Ok(status.dwRunningState == SPRS_DONE.0 as u32)
        }
    }
    fn stop(&self) -> Result<()> {
        unsafe {
            self.voice
                .Speak(PCWSTR::null(), SPF_PURGEBEFORESPEAK.0 as u32, None)?;
        }
        Ok(())
    }
    /// The same voice and rate, spoken into memory for the headset page.
    fn render(&self, request: &SpeechRequest) -> Result<sapi_render::Render> {
        let selected = unsafe { language_voice(&request.language)? };
        sapi_render::Render::start(&selected, request.rate, &request.text, SPEECH_RATE)
    }
}
#[cfg(windows)]
unsafe fn language_voice(language: &str) -> Result<ISpObjectToken> {
    unsafe {
        let choices = voice_tokens(Some(if language.starts_with("zh") {
            "Language=804"
        } else {
            "Language=409"
        }))?;
        choices
            .Item(0)
            .map_err(|_| anyhow!("指定语言的本地声音尚未安装"))
    }
}
#[cfg(windows)]
unsafe fn voice_tokens(filter: Option<&str>) -> Result<IEnumSpObjectTokens> {
    unsafe {
        let category: ISpObjectTokenCategory =
            CoCreateInstance(&SpObjectTokenCategory, None, CLSCTX_ALL)?;
        category.SetId(SPCAT_VOICES, false)?;
        let filter = filter.map(|v| v.encode_utf16().chain(Some(0)).collect::<Vec<_>>());
        Ok(category.EnumTokens(
            filter
                .as_ref()
                .map(|v| PCWSTR(v.as_ptr()))
                .unwrap_or(PCWSTR::null()),
            PCWSTR::null(),
        )?)
    }
}
// No instance exists on other platforms. The shared command loop can still
// configure PCM, cancel speech and report a failed SAPI fallback normally.
#[cfg(not(windows))]
enum Sapi {}

#[cfg(not(windows))]
impl Sapi {
    fn new(_: &Arc<Mutex<Value>>) -> Result<Self> {
        bail!("Windows SAPI声音不可用")
    }
    fn start(&self, _: &SpeechRequest, _: &AtomicU64, _: &AtomicBool) -> Result<bool> {
        match *self {}
    }
    fn done(&self) -> Result<bool> {
        match *self {}
    }
    fn stop(&self) -> Result<()> {
        match *self {}
    }
    fn render(&self, _: &SpeechRequest) -> Result<sapi_render::Render> {
        match *self {}
    }
}

struct AbortTask(tokio::task::JoinHandle<()>);
impl Drop for AbortTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}
/// Where PCM speech plays: this computer's output device or the headset page.
enum Sink {
    Device(PcmOutput),
    Headset(HeadsetOutput),
}
impl Sink {
    fn push(&mut self, packet: &[i16]) -> Result<bool> {
        match self {
            Self::Device(output) => output.push(packet),
            Self::Headset(output) => output.push(packet),
        }
    }
    fn finish_input(&mut self) {
        match self {
            Self::Device(output) => output.finish_input(),
            Self::Headset(output) => output.finish_input(),
        }
    }
    fn failure(&mut self) -> Option<&'static str> {
        match self {
            Self::Device(output) => output.failed().then_some("PCM播放设备发生错误"),
            Self::Headset(output) => output.failure(),
        }
    }
    fn drained(&mut self) -> bool {
        match self {
            Self::Device(output) => output.drained(),
            Self::Headset(output) => output.drained(),
        }
    }
    fn stats(&mut self) -> PcmStats {
        match self {
            Self::Device(output) => output.stats(),
            Self::Headset(output) => output.stats(),
        }
    }
    fn stop(&mut self) -> PcmStats {
        match self {
            Self::Device(output) => output.stop(),
            Self::Headset(output) => output.stop(),
        }
    }
}
struct PcmActive {
    engine_kind: &'static str,
    output: Sink,
    packets: tokio::sync::mpsc::Receiver<Vec<i16>>,
    completion: oneshot::Receiver<std::result::Result<SynthesisOutcome, String>>,
    _task: Option<AbortTask>,
    pending: Option<Vec<i16>>,
    provider_metrics: Option<Value>,
    input_closed: bool,
}
impl PcmActive {
    fn pump(&mut self) -> Result<()> {
        if let Some(error) = self.output.failure() {
            bail!(error)
        }
        if self.provider_metrics.is_none() {
            match self.completion.try_recv() {
                Ok(Ok(SynthesisOutcome::Completed(metrics))) => {
                    self.provider_metrics = Some(metrics)
                }
                Ok(Ok(SynthesisOutcome::Cancelled)) => bail!("PCM合成已取消"),
                Ok(Err(error)) => bail!(error),
                Err(oneshot::error::TryRecvError::Closed) => bail!("PCM合成任务已关闭"),
                Err(oneshot::error::TryRecvError::Empty) => {}
            }
        }
        loop {
            if self.pending.is_none() {
                match self.packets.try_recv() {
                    Ok(packet) => self.pending = Some(packet),
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty) => break,
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                        self.input_closed = true;
                        break;
                    }
                }
            }
            if !self.output.push(self.pending.as_ref().unwrap())? {
                break;
            }
            self.pending = None;
        }
        if self.input_closed && self.provider_metrics.is_some() && self.pending.is_none() {
            self.output.finish_input()
        }
        Ok(())
    }
}
enum Engine {
    Sapi,
    Pcm(PcmActive),
    /// SAPI speaking into memory before the headset plays it.
    Rendering(sapi_render::Render),
}
struct Active {
    request: SpeechRequest,
    engine: Engine,
    began: Instant,
}

fn start_receipt(request: &mut SpeechRequest, engine_kind: &'static str, milestone: &'static str) {
    if let Some(started) = request.started.take() {
        let _ = started.send(SpeechStarted {
            playback_id: request.playback_id.clone(),
            epoch: request.expected,
            engine_kind,
            milestone,
        });
    }
}
fn finish_request(
    request: SpeechRequest,
    state: SpeechEnd,
    engine_kind: &'static str,
    stats: PcmStats,
    reason: Option<String>,
) {
    let _ = request.response.send(Ok(SpeechOutcome {
        playback_id: request.playback_id,
        epoch: request.expected,
        state,
        engine_kind,
        callback_submitted_frames: stats.callback_submitted_frames,
        predicted_output_drained: state == SpeechEnd::Completed && stats.predicted_output_drained,
        speaker_output_measured: false,
        reason,
    }));
}
fn finish_active(
    mut active: Active,
    completed: bool,
    reason: Option<String>,
    sapi: Option<&Sapi>,
    info: &Arc<Mutex<Value>>,
) -> Result<()> {
    let (engine, stats) = match active.engine {
        Engine::Pcm(mut pcm) => {
            let stats = pcm.output.stop();
            if stats.callback_submitted_frames > 0 {
                start_receipt(
                    &mut active.request,
                    pcm.engine_kind,
                    "first_callback_submission",
                )
            }
            patch(info, "pcm_playback", json!(stats));
            (pcm.engine_kind, stats)
        }
        Engine::Sapi => {
            if !completed {
                if let Some(sapi) = sapi {
                    sapi.stop()?;
                }
            }
            ("sapi", PcmStats::default())
        }
        Engine::Rendering(render) => {
            render.cancel();
            ("sapi", PcmStats::default())
        }
    };
    patch(info, "speech_ms", json!(active.began.elapsed().as_millis()));
    patch(info, "state", json!("idle"));
    finish_request(
        active.request,
        if completed {
            SpeechEnd::Completed
        } else {
            SpeechEnd::Interrupted
        },
        engine,
        stats,
        reason,
    );
    Ok(())
}
fn fallback_allowed(submitted: u64, expected: u64, current: u64, closing: bool) -> bool {
    submitted == 0 && expected == current && !closing
}
fn stop_targets_active(stop_epoch: u64, active_epoch: u64, current_epoch: u64) -> bool {
    stop_epoch == current_epoch && active_epoch != stop_epoch
}
pub(super) fn configure_tts_slot(
    client: &mut Option<Arc<TtsClient>>,
    request: TtsConfigurationRequest,
    current_epoch: u64,
    busy: bool,
    closing: bool,
) -> Option<TtsConfigurationReceipt> {
    // A timed-out/cancelled installer must not change a client later in the queue.
    if request.response.is_closed() {
        return None;
    }
    // Cancellation cannot return between this token check and the client swap.
    // The marker lets a later cancellation distinguish an already committed install.
    let mut committed = request
        .preparation
        .as_ref()
        .map(|token| token.committed.lock().unwrap());
    let reason = if closing {
        "closing"
    } else if request
        .preparation
        .as_ref()
        .is_some_and(|token| token.epoch.load(Ordering::SeqCst) != token.expected)
    {
        "preparation_cancelled"
    } else if request.expected != current_epoch {
        "stale_epoch"
    } else if busy {
        "busy"
    } else if request.client.is_some() {
        "installed"
    } else {
        "disabled"
    };
    let applied = matches!(reason, "installed" | "disabled");
    if applied {
        *client = request.client;
        if let (Some(token), Some(committed)) = (&request.preparation, committed.as_mut()) {
            **committed = Some(token.expected);
        }
    }
    drop(committed);
    let receipt = TtsConfigurationReceipt {
        applied,
        reason,
        epoch: current_epoch,
        engine_kind: client.as_ref().map(|c| c.engine_kind()),
    };
    let _ = request.response.send(Ok(receipt.clone()));
    Some(receipt)
}
fn start_sapi(
    mut request: SpeechRequest,
    sapi: Option<&Sapi>,
    info: &Arc<Mutex<Value>>,
    generation: &AtomicU64,
    closing: &AtomicBool,
) -> Option<Active> {
    let result = sapi
        .ok_or_else(|| anyhow!("Windows SAPI声音不可用"))
        .and_then(|sapi| sapi.start(&request, generation, closing));
    match result {
        Ok(true) => {
            start_receipt(&mut request, "sapi", "sapi_speak_accepted");
            patch(info, "tts_provider", json!("Windows SAPI / Rust COM"));
            patch(info, "state", json!("speaking"));
            Some(Active {
                request,
                engine: Engine::Sapi,
                began: Instant::now(),
            })
        }
        Ok(false) => {
            finish_request(
                request,
                SpeechEnd::Interrupted,
                "none",
                PcmStats::default(),
                Some("stale_before_sapi_start".into()),
            );
            patch(info, "state", json!("idle"));
            None
        }
        Err(error) => {
            patch(info, "error", json!(error.to_string()));
            patch(info, "state", json!("idle"));
            let _ = request.response.send(Err(error.to_string()));
            None
        }
    }
}
/// Most audio one rendered sentence may hold: the owner's own time bound.
const MAX_RENDER_SAMPLES: usize = SPEECH_RATE as usize * 90;
const RENDER_PACKET: usize = 960;
/// SAPI for one sentence: into memory for a headset page that wants speech,
/// otherwise to this computer's default output device.
#[allow(clippy::too_many_arguments)]
fn start_fallback(
    request: SpeechRequest,
    sapi: Option<&Sapi>,
    info: &Arc<Mutex<Value>>,
    generation: &AtomicU64,
    closing: &AtomicBool,
    headset: &HeadsetAudio,
    allow_headset: bool,
) -> Option<Active> {
    if allow_headset
        && headset.speaker_ready()
        && let Some(voice) = sapi
    {
        if request.expected != generation.load(Ordering::SeqCst) || closing.load(Ordering::SeqCst) {
            finish_request(
                request,
                SpeechEnd::Interrupted,
                "none",
                PcmStats::default(),
                Some("stale_before_sapi_start".into()),
            );
            patch(info, "state", json!("idle"));
            return None;
        }
        match voice.render(&request) {
            Ok(render) => {
                patch(info, "tts_provider", json!("Windows SAPI / headset page"));
                patch(info, "speech_route", json!("headset"));
                patch(info, "state", json!("synthesizing"));
                return Some(Active {
                    request,
                    engine: Engine::Rendering(render),
                    began: Instant::now(),
                });
            }
            Err(error) => patch(info, "tts_fallback_reason", json!(error.to_string())),
        }
    }
    patch(info, "speech_route", json!("computer"));
    start_sapi(request, sapi, info, generation, closing)
}
/// SAPI finished speaking into memory: the headset plays it, or this computer
/// does if the headset went away meanwhile. Nothing has been heard yet.
#[allow(clippy::too_many_arguments)]
fn play_rendered(
    request: SpeechRequest,
    render: sapi_render::Render,
    began: Instant,
    headset: &Arc<HeadsetAudio>,
    sapi: Option<&Sapi>,
    info: &Arc<Mutex<Value>>,
    generation: &AtomicU64,
    closing: &AtomicBool,
) -> Option<Active> {
    let rendered = render.samples(MAX_RENDER_SAMPLES);
    let output = rendered
        .as_ref()
        .ok()
        .and_then(|_| headset.open_output());
    let (Ok(samples), Some(output)) = (rendered, output) else {
        patch(info, "tts_fallback_reason", json!("headset_render_unavailable"));
        patch(info, "speech_route", json!("computer"));
        return start_sapi(request, sapi, info, generation, closing);
    };
    let (send, packets) =
        tokio::sync::mpsc::channel(samples.len().div_ceil(RENDER_PACKET).max(1));
    for packet in samples.chunks(RENDER_PACKET) {
        let _ = send.try_send(packet.to_vec());
    }
    drop(send);
    let (done, completion) = oneshot::channel();
    let _ = done.send(Ok(SynthesisOutcome::Completed(json!({
        "provider":"Windows SAPI","sample_rate":SPEECH_RATE,"samples":samples.len()
    }))));
    Some(Active {
        request,
        engine: Engine::Pcm(PcmActive {
            engine_kind: "sapi",
            output: Sink::Headset(output),
            packets,
            completion,
            _task: None,
            pending: None,
            provider_metrics: None,
            input_closed: false,
        }),
        began,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run(
    root: PathBuf,
    runtime: Option<tokio::runtime::Handle>,
    receiver: mpsc::Receiver<SpeechCommand>,
    info: Arc<Mutex<Value>>,
    generation: Arc<AtomicU64>,
    closing: Arc<AtomicBool>,
    defer_initial_tts: bool,
    reference: Option<Arc<render_reference::RenderReference>>,
    headset: Arc<HeadsetAudio>,
) -> Result<()> {
    // Missing SAPI/voices must not prevent an explicitly configured PCM backend.
    let sapi = Sapi::new(&info).ok();
    patch(&info, "sapi_available", json!(sapi.is_some()));
    if sapi.is_none() {
        patch(&info, "tts_provider", json!("unavailable"));
    }
    let descriptor = root.join("runtime/tts-service.json");
    let mut client = if !defer_initial_tts && descriptor.exists() {
        match TtsClient::from_descriptor(&descriptor) {
            Ok(client) => Some(Arc::new(client)),
            Err(error) => {
                patch(&info, "tts_fallback_reason", json!(error.to_string()));
                None
            }
        }
    } else {
        None
    };
    patch(
        &info,
        "tts_configured_engine",
        json!(client.as_ref().map(|c| c.engine_kind())),
    );
    let mut active: Option<Active> = None;
    loop {
        if closing.load(Ordering::SeqCst) {
            if let Some(old) = active.take() {
                finish_active(old, false, Some("closed".into()), sapi.as_ref(), &info)?;
            }
            break;
        }
        if active.as_ref().is_some_and(|a| {
            a.request.expected != generation.load(Ordering::SeqCst)
                || a.began.elapsed() > Duration::from_secs(90)
        }) {
            finish_active(
                active.take().unwrap(),
                false,
                Some("cancelled_or_timed_out".into()),
                sapi.as_ref(),
                &info,
            )?;
        }
        let mut failed = None;
        let mut completed = false;
        let mut rendered = false;
        if let Some(current) = active.as_mut() {
            match &mut current.engine {
                Engine::Sapi => match sapi.as_ref().unwrap().done() {
                    Ok(done) => completed = done,
                    Err(error) => failed = Some(error.to_string()),
                },
                Engine::Rendering(render) => match render.done() {
                    Ok(done) => rendered = done,
                    Err(error) => failed = Some(error.to_string()),
                },
                Engine::Pcm(pcm) => {
                    if let Err(error) = pcm.pump() {
                        failed = Some(error.to_string())
                    }
                    let stats = pcm.output.stats();
                    if stats.callback_submitted_frames > 0 {
                        start_receipt(
                            &mut current.request,
                            pcm.engine_kind,
                            "first_callback_submission",
                        );
                        patch(&info, "state", json!("speaking"));
                    }
                    if let Some(metrics) = &pcm.provider_metrics {
                        patch(&info, "tts_transport", metrics.clone())
                    }
                    completed = failed.is_none() && pcm.output.drained();
                }
            }
        }
        if let Some(error) = failed {
            let old = active.take().unwrap();
            match old.engine {
                Engine::Pcm(mut pcm) => {
                    // A headset that failed is not asked again for this sentence.
                    let headset_failed =
                        matches!(pcm.output, Sink::Headset(_)) && pcm.output.failure().is_some();
                    // Stop/join first. Checking zero before quiescing would race
                    // the callback and could replay already submitted audio.
                    let stats = pcm.output.stop();
                    let engine_kind = pcm.engine_kind;
                    drop(pcm);
                    patch(&info, "pcm_playback", json!(stats));
                    if fallback_allowed(
                        stats.callback_submitted_frames,
                        old.request.expected,
                        generation.load(Ordering::SeqCst),
                        closing.load(Ordering::SeqCst),
                    ) {
                        patch(&info, "tts_fallback_reason", json!(error));
                        if let Some(reference) = &reference {
                            reference.mark_unavailable();
                        }
                        active = start_fallback(
                            old.request,
                            sapi.as_ref(),
                            &info,
                            &generation,
                            &closing,
                            &headset,
                            !headset_failed,
                        );
                    } else {
                        let mut request = old.request;
                        if stats.callback_submitted_frames > 0 {
                            start_receipt(&mut request, engine_kind, "first_callback_submission")
                        }
                        patch(&info, "state", json!("idle"));
                        patch(&info, "error", json!(error));
                        finish_request(
                            request,
                            SpeechEnd::Interrupted,
                            engine_kind,
                            stats,
                            Some("pcm_failed_after_submission_or_cancelled".into()),
                        );
                    }
                }
                Engine::Sapi => finish_active(
                    Active {
                        request: old.request,
                        engine: Engine::Sapi,
                        began: old.began,
                    },
                    false,
                    Some(error),
                    sapi.as_ref(),
                    &info,
                )?,
                Engine::Rendering(render) => {
                    // Nothing was heard: this computer speaks the sentence.
                    render.cancel();
                    patch(&info, "tts_fallback_reason", json!(error));
                    patch(&info, "speech_route", json!("computer"));
                    active = start_sapi(old.request, sapi.as_ref(), &info, &generation, &closing);
                }
            }
        } else if rendered {
            let old = active.take().unwrap();
            if let Engine::Rendering(render) = old.engine {
                active = play_rendered(
                    old.request,
                    render,
                    old.began,
                    &headset,
                    sapi.as_ref(),
                    &info,
                    &generation,
                    &closing,
                );
            }
        } else if completed {
            let done = active.take().unwrap();
            let valid = done.request.expected == generation.load(Ordering::SeqCst)
                && !closing.load(Ordering::SeqCst);
            finish_active(
                done,
                valid,
                (!valid).then(|| "cancelled_before_completion".into()),
                sapi.as_ref(),
                &info,
            )?;
        }
        match receiver.recv_timeout(Duration::from_millis(20)) {
            Ok(SpeechCommand::Speak(request)) => {
                if request.expected != generation.load(Ordering::SeqCst)
                    || closing.load(Ordering::SeqCst)
                {
                    finish_request(
                        request,
                        SpeechEnd::Interrupted,
                        "none",
                        PcmStats::default(),
                        Some("stale_request".into()),
                    );
                    continue;
                }
                if let Some(old) = active.take() {
                    finish_active(old, false, Some("replaced".into()), sapi.as_ref(), &info)?;
                }
                {
                    let mut status = info.lock().unwrap();
                    status["playback_id"] = json!(request.playback_id);
                    status["playback_epoch"] = json!(request.expected);
                    status["tts_transport"] = Value::Null;
                    status["pcm_playback"] = Value::Null;
                    status["error"] = Value::Null;
                }
                if request.rate == 0 && request.text.chars().count() <= 320 {
                    if let (Some(client), Some(runtime)) = (&client, &runtime) {
                        // A headset page that wants speech takes it; the
                        // computer's output device is then never opened.
                        let output = match headset.open_output() {
                            Some(output) => Ok(Sink::Headset(output)),
                            None => PcmOutput::open(
                                generation.clone(),
                                request.expected,
                                closing.clone(),
                                reference.clone(),
                            )
                            .map(Sink::Device),
                        };
                        match output {
                            Ok(output) => {
                                let route = match output {
                                    Sink::Headset(_) => "headset",
                                    Sink::Device(_) => "computer",
                                };
                                if route == "headset"
                                    && let Some(reference) = &reference
                                {
                                    reference.mark_unavailable();
                                }
                                let (send, packets) = tokio::sync::mpsc::channel(6);
                                let (done, completion) = oneshot::channel();
                                let client = client.clone();
                                let engine_kind = client.engine_kind();
                                let provider_name = client.provider_name();
                                let epoch = generation.clone();
                                let expected = request.expected;
                                let text = request.text.clone();
                                let language = request.language.clone();
                                let task = runtime.spawn(async move {
                                    let result = client
                                        .synthesize(
                                            &text, &language, "normal", epoch, expected, send,
                                        )
                                        .await
                                        .map_err(|e| e.to_string());
                                    let _ = done.send(result);
                                });
                                patch(
                                    &info,
                                    "tts_provider",
                                    json!(if route == "headset" {
                                        format!("{provider_name} / headset page")
                                    } else {
                                        format!("{provider_name} / Rust CPAL")
                                    }),
                                );
                                patch(&info, "speech_route", json!(route));
                                patch(&info, "tts_fallback_reason", Value::Null);
                                patch(&info, "state", json!("synthesizing"));
                                active = Some(Active {
                                    request,
                                    engine: Engine::Pcm(PcmActive {
                                        engine_kind,
                                        output,
                                        packets,
                                        completion,
                                        _task: Some(AbortTask(task)),
                                        pending: None,
                                        provider_metrics: None,
                                        input_closed: false,
                                    }),
                                    began: Instant::now(),
                                });
                                continue;
                            }
                            Err(error) => {
                                patch(&info, "tts_fallback_reason", json!(error.to_string()))
                            }
                        }
                    }
                } else if client.is_some() {
                    patch(
                        &info,
                        "tts_fallback_reason",
                        json!(if request.rate != 0 {
                            "speed_requires_sapi"
                        } else {
                            "segment_exceeds_local_pcm_bound"
                        }),
                    );
                }
                // Stop may race device initialization. Recheck before starting fallback.
                if request.expected == generation.load(Ordering::SeqCst)
                    && !closing.load(Ordering::SeqCst)
                {
                    if let Some(reference) = &reference {
                        reference.mark_unavailable();
                    }
                    active = start_fallback(
                        request,
                        sapi.as_ref(),
                        &info,
                        &generation,
                        &closing,
                        &headset,
                        true,
                    )
                } else {
                    finish_request(
                        request,
                        SpeechEnd::Interrupted,
                        "none",
                        PcmStats::default(),
                        Some("stale_before_start".into()),
                    )
                }
            }
            Ok(SpeechCommand::Stop(stop_epoch, response)) => {
                if active.as_ref().is_some_and(|a| {
                    stop_targets_active(
                        stop_epoch,
                        a.request.expected,
                        generation.load(Ordering::SeqCst),
                    )
                }) {
                    finish_active(
                        active.take().unwrap(),
                        false,
                        Some("stopped".into()),
                        sapi.as_ref(),
                        &info,
                    )?;
                }
                let _ = response.send(Ok(()));
            }
            Ok(SpeechCommand::ConfigureTts(request)) => {
                if let Some(receipt) = configure_tts_slot(
                    &mut client,
                    request,
                    generation.load(Ordering::SeqCst),
                    active.is_some(),
                    closing.load(Ordering::SeqCst),
                ) {
                    if receipt.applied {
                        patch(&info, "tts_configured_engine", json!(receipt.engine_kind));
                    }
                }
            }
            Ok(SpeechCommand::Quit) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(old) = active.take() {
                    finish_active(old, false, Some("closed".into()), sapi.as_ref(), &info)?;
                }
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(not(windows))]
    #[test]
    fn missing_platform_sapi_reports_failure_without_a_playback_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let info = Arc::new(Mutex::new(json!({})));
        let (send, receiver) = mpsc::sync_channel(2);
        let (response, outcome) = oneshot::channel();
        let (started, receipt) = oneshot::channel();
        send.send(SpeechCommand::Speak(SpeechRequest {
            playback_id: "synthetic".into(),
            text: "fixture".into(),
            language: "en".into(),
            expected: 1,
            rate: 0,
            started: Some(started),
            response,
        }))
        .unwrap();
        send.send(SpeechCommand::Quit).unwrap();
        run(
            dir.path().into(),
            None,
            receiver,
            info.clone(),
            Arc::new(AtomicU64::new(1)),
            Arc::new(AtomicBool::new(false)),
            true,
            None,
            Arc::default(),
        )
        .unwrap();
        assert!(outcome.blocking_recv().unwrap().is_err());
        assert!(receipt.blocking_recv().is_err());
        let status = info.lock().unwrap();
        assert_eq!(status["state"], "idle");
        assert_eq!(status["sapi_available"], false);
        assert_eq!(status["tts_provider"], "unavailable");
    }

    #[test]
    fn delayed_stop_never_purges_a_new_request_in_the_new_epoch() {
        assert!(stop_targets_active(2, 1, 2));
        assert!(!stop_targets_active(2, 2, 2));
        assert!(!stop_targets_active(2, 3, 3));
        assert!(!stop_targets_active(2, 1, 3));
    }
    #[test]
    fn new_speak_queued_before_an_old_stop_survives_the_command_reordering() {
        let (send, receive) = mpsc::sync_channel(2);
        let (response, _) = oneshot::channel();
        send.send(SpeechCommand::Speak(SpeechRequest {
            playback_id: "new".into(),
            text: "synthetic".into(),
            language: "en".into(),
            rate: 0,
            expected: 2,
            started: None,
            response,
        }))
        .unwrap();
        let (response, _) = oneshot::channel();
        send.send(SpeechCommand::Stop(2, response)).unwrap();
        let mut active_epoch = None;
        while let Ok(command) = receive.try_recv() {
            match command {
                SpeechCommand::Speak(request) => active_epoch = Some(request.expected),
                SpeechCommand::Stop(stop, _) => {
                    if active_epoch.is_some_and(|active| stop_targets_active(stop, active, 2)) {
                        active_epoch = None
                    }
                }
                SpeechCommand::Quit | SpeechCommand::ConfigureTts(_) => unreachable!(),
            }
        }
        assert_eq!(active_epoch, Some(2));
    }
    #[test]
    fn partial_or_silent_pcm_submission_and_cancellation_forbid_whole_text_fallback() {
        assert!(fallback_allowed(0, 2, 2, false));
        assert!(!fallback_allowed(1, 2, 2, false));
        assert!(!fallback_allowed(480, 2, 2, false));
        assert!(!fallback_allowed(0, 2, 3, false));
        assert!(!fallback_allowed(0, 2, 2, true));
    }
    #[tokio::test]
    async fn actual_start_receipt_is_once_and_distinguishes_submission_from_sapi_acceptance() {
        let (started, receive) = oneshot::channel();
        let (response, _) = oneshot::channel();
        let mut request = SpeechRequest {
            playback_id: "synthetic".into(),
            text: "fixture".into(),
            language: "en".into(),
            rate: 0,
            expected: 4,
            started: Some(started),
            response,
        };
        start_receipt(&mut request, "qwen_pcm", "first_callback_submission");
        start_receipt(&mut request, "sapi", "sapi_speak_accepted");
        let receipt = receive.await.unwrap();
        assert_eq!(receipt.epoch, 4);
        assert_eq!(receipt.engine_kind, "qwen_pcm");
        assert_eq!(receipt.milestone, "first_callback_submission");
    }
}
