/**
 * Headset audio (window.aiTutorHeadsetAudio): the user talks into the
 * headset's own microphone and hears Xiao Lan in the headset, over one
 * signed-in socket to the workstation (/api/audio/headset).
 *
 * The app (rust/tutor-ui/src/headset_audio.rs) drives it:
 * - enable() from a tap unlocks sound, asks for the microphone once and
 *   connects; disable() turns it off. The choice is remembered on this
 *   device and comes back at the next tap anywhere on the page.
 * - arm() when push-to-talk is pressed opens the microphone and keeps what it
 *   hears here until attach(generation) names the recording the workstation
 *   started; finish(generation) on release closes the microphone and sends
 *   the rest and an end marker; cancel() closes it and drops the rest.
 * - Speech arrives as 24 kHz PCM. It plays from Xiao Lan's position while the
 *   VR room reports positions with place(), and the page tells the
 *   workstation how much it has really played.
 *
 * Every change fires `ai-tutor-headset-audio` on document with state().
 * The microphone is open only between arm() and finish() or cancel(), which
 * the app calls only while push-to-talk is held. The page keeps no audio:
 * what the microphone hears goes to the workstation's recording or is dropped.
 */
export const EVENT = 'ai-tutor-headset-audio';
export const MIC_RATE = 16000;
const SOCKET_PATH = '/api/audio/headset';
const PREFERENCE = 'ai-tutor-headset-audio';
const PROCESSOR = 'ai-tutor-headset-mic';
/** Heard before the workstation names the recording: its own 20 s bound. */
const MAX_PENDING = MIC_RATE * 20;
/** Sound buffered before speech starts, and after a network gap. */
const START_LEAD = 0.12;
const GAP_LEAD = 0.04;
const REPORT_MS = 100;
const FLUSH_MS = 300;
const RETRY_MS = [1000, 2000, 5000, 10000];
const UNLOCK_MS = 4000;
const GESTURES = ['pointerdown', 'keydown'];

/** One microphone frame: [u64 BE recording generation][i16 LE samples]. */
export function micFrame(generation, samples) {
  const buffer = new ArrayBuffer(8 + samples.length * 2);
  const view = new DataView(buffer);
  view.setBigUint64(0, BigInt(generation));
  for (let i = 0; i < samples.length; i += 1) view.setInt16(8 + i * 2, samples[i], true);
  return buffer;
}

/** One speech packet, [u32 BE playback][i16 LE samples]; null if malformed. */
export function parseSpeech(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 6 || buffer.byteLength % 2 !== 0) {
    return null;
  }
  const view = new DataView(buffer);
  const samples = new Int16Array((buffer.byteLength - 4) / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(4 + i * 2, true);
  return { playback: view.getUint32(0), samples };
}

/** When each speech chunk plays, and how much of it has been heard. */
export class PlaybackQueue {
  constructor(rate) {
    this.rate = rate;
    this.next = 0;
    this.segments = [];
    this.received = 0;
    this.played = 0;
  }

  /** The start time (context seconds) of a chunk of `frames` arriving at `now`. */
  schedule(frames, now) {
    if (this.next < now + 0.005) this.next = now + (this.received === 0 ? START_LEAD : GAP_LEAD);
    const start = this.next;
    this.next = start + frames / this.rate;
    this.segments.push({ start, end: this.next, frames });
    this.received += frames;
    return start;
  }

  /** Frames whose sound has played by `now`. */
  progress(now) {
    while (this.segments.length && this.segments[0].end <= now) this.played += this.segments.shift().frames;
    const current = this.segments[0];
    const partial = current && now > current.start
      ? Math.min(current.frames, Math.floor((now - current.start) * this.rate))
      : 0;
    return this.played + partial;
  }
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() ?? []) track.stop();
}

/** A short reason code the app can put into words. */
export function reason(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'microphone-denied';
    case 'NotFoundError':
    case 'OverconstrainedError':
    case 'NotReadableError':
      return 'microphone-missing';
    default:
      return 'failed';
  }
}

function finiteVector(value) {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function setVector(node, name, [x, y, z]) {
  const first = node?.[`${name}X`];
  if (first && typeof first.value === 'number') {
    first.value = x;
    node[`${name}Y`].value = y;
    node[`${name}Z`].value = z;
  } else if (name === 'position' && typeof node?.setPosition === 'function') {
    node.setPosition(x, y, z);
  }
}

function setOrientation(listener, forward, up) {
  if (listener?.forwardX && typeof listener.forwardX.value === 'number') {
    setVector(listener, 'forward', forward);
    setVector(listener, 'up', up);
  } else if (typeof listener?.setOrientation === 'function') {
    listener.setOrientation(...forward, ...up);
  }
}

export class HeadsetAudio {
  constructor({
    scope = globalThis,
    WebSocketImpl = scope.WebSocket,
    AudioContextImpl = scope.AudioContext ?? scope.webkitAudioContext,
    AudioWorkletNodeImpl = scope.AudioWorkletNode,
    mediaDevices = scope.navigator?.mediaDevices,
    permissions = scope.navigator?.permissions,
    storage = null,
    timers = scope,
    target = scope.document,
    workletUrl = new URL('./headset-mic-worklet.js', import.meta.url).href,
  } = {}) {
    Object.assign(this, {
      scope, WebSocketImpl, AudioContextImpl, AudioWorkletNodeImpl, mediaDevices, permissions, timers, target, workletUrl,
    });
    try {
      this.storage = storage ?? scope.localStorage ?? null;
    } catch {
      this.storage = null;
    }
    this.enabled = false;
    /** The user turned headset sound on or off on this page. */
    this.chosen = false;
    this.status = 'off';
    this.error = '';
    this.socket = null;
    this.linkId = null;
    this.context = null;
    this.voice = null;
    this.moduleReady = null;
    this.capture = null;
    this.playback = null;
    this.reportTimer = null;
    this.retryTimer = null;
    this.retries = 0;
  }

  available() {
    return this.scope?.isSecureContext === true
      && typeof this.mediaDevices?.getUserMedia === 'function'
      && typeof this.AudioContextImpl === 'function'
      && typeof this.AudioWorkletNodeImpl === 'function'
      && typeof this.WebSocketImpl === 'function';
  }

  state() {
    return {
      available: this.available(),
      enabled: this.enabled,
      status: this.status,
      error: this.error,
      microphone: this.capture !== null,
      playing: this.playback !== null,
      remembered: this.remembered(),
    };
  }

  ready() {
    return this.status === 'ready' && this.linkId !== null && this.socket?.readyState === 1;
  }

  /** The link id the workstation gave this page, while it is connected. */
  link() {
    return this.ready() ? this.linkId : null;
  }

  emit() {
    const Custom = this.scope?.CustomEvent;
    if (typeof Custom !== 'function' || typeof this.target?.dispatchEvent !== 'function') return;
    this.target.dispatchEvent(new Custom(EVENT, { detail: this.state() }));
  }

  remembered() {
    try {
      return this.storage?.getItem(PREFERENCE) === 'on';
    } catch {
      return false;
    }
  }

  remember(on) {
    try {
      this.storage?.setItem(PREFERENCE, on ? 'on' : 'off');
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  }

  fail(code) {
    this.status = 'error';
    this.error = code;
    this.emit();
  }

  /**
   * Call from a tap. `restore` (the remembered choice coming back on any tap)
   * skips the microphone question; push-to-talk asks then if it must.
   */
  async enable({ restore = false } = {}) {
    if (!restore) this.chosen = true;
    if (!this.available()) {
      this.fail('unavailable');
      return false;
    }
    if (this.enabled) return this.status !== 'error';
    this.enabled = true;
    this.error = '';
    this.status = 'connecting';
    this.emit();
    try {
      // The context starts inside the tap, before anything is awaited.
      const unlocked = this.unlock();
      await unlocked;
      if (!restore) await this.askMicrophone();
    } catch (error) {
      this.enabled = false;
      this.fail(error?.message === 'sound' ? 'sound-blocked' : reason(error));
      return false;
    }
    if (!this.enabled) return false;
    this.remember(true);
    this.connect();
    return true;
  }

  disable() {
    this.enabled = false;
    this.chosen = true;
    this.remember(false);
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.cancel();
    this.stopPlayback();
    const socket = this.socket;
    this.socket = null;
    this.linkId = null;
    try {
      socket?.close(1000, 'Headset audio off');
    } catch {
      // Already closing.
    }
    this.status = 'off';
    this.error = '';
    this.emit();
  }

  async unlock() {
    if (!this.context) {
      const context = new this.AudioContextImpl({ latencyHint: 'interactive' });
      const panner = context.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 1;
      panner.rolloffFactor = 0.3;
      setVector(panner, 'position', [0, 0, -1]);
      panner.connect(context.destination);
      this.context = context;
      this.voice = panner;
    }
    const resumed = this.context.state === 'running' ? null : this.context.resume();
    this.moduleReady ??= this.context.audioWorklet.addModule(this.workletUrl).catch(error => {
      this.moduleReady = null;
      throw error;
    });
    // A browser that blocks sound may never settle resume(); stop waiting.
    let timer;
    const late = new Promise(resolve => {
      timer = this.timers.setTimeout(resolve, UNLOCK_MS);
    });
    try {
      await Promise.race([Promise.all([this.moduleReady, resumed]), late]);
    } finally {
      this.timers.clearTimeout(timer);
    }
    if (this.context.state !== 'running') throw new Error('sound');
  }

  async askMicrophone() {
    try {
      const status = await this.permissions?.query?.({ name: 'microphone' });
      if (status?.state === 'granted') return;
    } catch {
      // Not every browser can tell; ask instead.
    }
    // One short request from this tap, so the headset asks before VR. The
    // microphone closes again at once.
    stopStream(await this.mediaDevices.getUserMedia({ audio: true }));
  }

  socketUrl() {
    const location = this.scope?.location;
    return `${location?.protocol === 'https:' ? 'wss' : 'ws'}://${location?.host}${SOCKET_PATH}`;
  }

  connect() {
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    let socket;
    try {
      socket = new this.WebSocketImpl(this.socketUrl());
    } catch {
      this.retry();
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.onmessage = event => {
      if (this.socket === socket) this.receive(event.data);
    };
    socket.onclose = event => {
      if (this.socket === socket) this.closed(event);
    };
  }

  closed(event) {
    this.socket = null;
    this.linkId = null;
    this.cancel();
    this.stopPlayback();
    if (!this.enabled) return;
    if (event?.code === 1000 && /took over/.test(event.reason ?? '')) {
      // Another headset page has the sound now; this one stops asking.
      this.enabled = false;
      this.status = 'replaced';
      this.error = '';
      this.emit();
      return;
    }
    if (event?.code === 1008) {
      this.enabled = false;
      this.fail('protocol');
      return;
    }
    this.retry();
  }

  retry() {
    this.status = 'connecting';
    this.emit();
    const delay = RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)];
    this.retries += 1;
    this.retryTimer = this.timers.setTimeout(() => {
      if (this.enabled && !this.socket) this.connect();
    }, delay);
  }

  send(message) {
    if (this.socket?.readyState !== 1) return false;
    this.socket.send(message instanceof ArrayBuffer ? message : JSON.stringify(message));
    return true;
  }

  receive(data) {
    if (typeof data !== 'string') {
      const chunk = parseSpeech(data);
      if (chunk) this.play(chunk);
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    switch (message?.type) {
      case 'hello':
        if (typeof message.link !== 'string' || message.mic_rate !== MIC_RATE) {
          this.enabled = false;
          this.socket?.close(1000);
          this.fail('protocol');
          return;
        }
        this.linkId = message.link;
        this.retries = 0;
        this.status = 'ready';
        this.error = '';
        this.send({ type: 'speaker', enabled: true });
        this.emit();
        break;
      case 'speech-start':
        this.startPlayback(message);
        break;
      case 'speech-end':
        this.endPlayback(message);
        break;
      case 'speech-stop':
        this.stopPlayback(message.playback);
        break;
      default:
        break;
    }
  }

  /** Push-to-talk pressed: opens the microphone; resolves once it listens. */
  arm() {
    this.cancel();
    if (!this.ready() || !this.context) return Promise.reject(new Error('not-ready'));
    const capture = {
      generation: null, pending: [], pendingSamples: 0, closed: false,
      stream: null, source: null, node: null, sink: null, flushed: null, opening: null,
    };
    this.capture = capture;
    this.emit();
    capture.opening = this.openMicrophone(capture);
    return capture.opening.catch(error => {
      if (this.capture === capture) this.cancel();
      throw new Error(reason(error));
    });
  }

  async openMicrophone(capture) {
    const stream = await this.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (capture.closed) {
      stopStream(stream);
      return;
    }
    capture.stream = stream;
    const context = this.context;
    if (context.state !== 'running') await context.resume().catch(() => {});
    if (capture.closed) return;
    capture.source = context.createMediaStreamSource(stream);
    capture.node = new this.AudioWorkletNodeImpl(context, PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    capture.node.port.onmessage = event => this.heard(capture, event.data);
    // Silent, but part of the rendered graph so the worklet keeps running.
    capture.sink = context.createGain();
    capture.sink.gain.value = 0;
    capture.source.connect(capture.node);
    capture.node.connect(capture.sink);
    capture.sink.connect(context.destination);
  }

  heard(capture, data) {
    if (data?.flushed) {
      capture.flushed?.(data.samples);
      return;
    }
    this.keep(capture, data?.samples);
  }

  keep(capture, samples) {
    if (capture.closed || !(samples instanceof Int16Array) || samples.length === 0) return;
    if (capture.generation === null) {
      if (capture.pendingSamples + samples.length > MAX_PENDING) return;
      capture.pending.push(samples);
      capture.pendingSamples += samples.length;
      return;
    }
    this.send(micFrame(capture.generation, samples));
  }

  /** The workstation started recording `generation`: send what was heard and what follows. */
  attach(generation) {
    const capture = this.capture;
    if (!capture || capture.closed || capture.generation !== null) return false;
    if (!Number.isSafeInteger(generation) || generation < 0) return false;
    capture.generation = generation;
    const pending = capture.pending.splice(0);
    capture.pendingSamples = 0;
    for (const samples of pending) this.send(micFrame(generation, samples));
    return true;
  }

  /** Push-to-talk released: closes the microphone, sends the rest and the end marker. */
  async finish(generation) {
    const capture = this.capture;
    if (!capture || capture.closed || capture.generation !== generation) return false;
    try {
      await capture.opening;
    } catch {
      // Nothing was heard.
    }
    if (capture.closed) return false;
    if (capture.node) {
      capture.source.disconnect();
      // Chunks the worklet already made arrive before its answer.
      const rest = await new Promise(resolve => {
        const timer = this.timers.setTimeout(() => resolve(null), FLUSH_MS);
        capture.flushed = samples => {
          this.timers.clearTimeout(timer);
          resolve(samples);
        };
        capture.node.port.postMessage('flush');
      });
      if (capture.closed) return false;
      this.keep(capture, rest);
    }
    this.send({ type: 'mic-end', generation });
    this.release(capture);
    return true;
  }

  cancel() {
    if (this.capture) this.release(this.capture);
  }

  release(capture) {
    capture.closed = true;
    capture.pending = [];
    capture.flushed = null;
    for (const node of [capture.source, capture.node, capture.sink]) {
      try {
        node?.disconnect();
      } catch {
        // Not connected.
      }
    }
    if (capture.node) capture.node.port.onmessage = null;
    stopStream(capture.stream);
    if (this.capture === capture) {
      this.capture = null;
      this.emit();
    }
  }

  startPlayback(message) {
    this.stopPlayback();
    if (!this.context || !this.voice || !Number.isSafeInteger(message.playback)) return;
    const rate = Number.isFinite(message.rate) && message.rate > 0 ? message.rate : 24000;
    this.playback = {
      number: message.playback, rate, queue: new PlaybackQueue(rate), sources: new Set(), ending: false, reported: 0,
    };
    if (this.context.state !== 'running') this.context.resume().catch(() => {});
    this.reportTimer = this.timers.setInterval(() => this.report(), REPORT_MS);
    this.emit();
  }

  play({ playback, samples }) {
    const current = this.playback;
    if (!current || current.number !== playback || current.ending || samples.length === 0) return;
    const context = this.context;
    const buffer = context.createBuffer(1, samples.length, current.rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.voice);
    source.onended = () => current.sources.delete(source);
    current.sources.add(source);
    source.start(current.queue.schedule(samples.length, context.currentTime));
  }

  endPlayback(message) {
    const current = this.playback;
    if (!current || current.number !== message.playback) return;
    current.ending = true;
    this.report();
  }

  /** Tells the workstation what has really played; `ended` once all of it has. */
  report() {
    const current = this.playback;
    if (!current) return;
    const frames = current.queue.progress(this.context.currentTime);
    if (current.ending && frames >= current.queue.received) {
      this.send({ type: 'ended', playback: current.number, frames: current.queue.received });
      this.finishPlayback();
      return;
    }
    if (frames > current.reported) {
      current.reported = frames;
      this.send({ type: 'played', playback: current.number, frames });
    }
  }

  stopPlayback(number) {
    const current = this.playback;
    if (!current || (number !== undefined && number !== current.number)) return;
    for (const source of current.sources) {
      try {
        source.stop();
      } catch {
        // Already ended.
      }
    }
    this.finishPlayback();
  }

  finishPlayback() {
    this.timers.clearInterval(this.reportTimer);
    this.reportTimer = null;
    this.playback = null;
    this.emit();
  }

  /** Whether the VR room should report positions: sound is on and unlocked. */
  placing() {
    return this.enabled && this.voice !== null;
  }

  /** In VR: the listener's head and Xiao Lan's mouth, in metres, same space. */
  place({ listener, voice } = {}) {
    if (!this.context || !this.voice) return;
    if (finiteVector(voice)) setVector(this.voice, 'position', voice);
    if (finiteVector(listener?.position)) setVector(this.context.listener, 'position', listener.position);
    if (finiteVector(listener?.forward) && finiteVector(listener?.up)) {
      setOrientation(this.context.listener, listener.forward, listener.up);
    }
  }

  /** Back to a voice straight ahead, for the flat page. */
  center() {
    this.place({ listener: { position: [0, 0, 0], forward: [0, 0, -1], up: [0, 1, 0] }, voice: [0, 0, -1] });
  }
}

/**
 * One instance per page. A remembered choice returns at the first tap
 * anywhere but on the switch itself (`[data-headset-sound]`), whose own
 * click decides, and only until the user chooses on this page.
 */
export function install(scope = globalThis) {
  if (scope.aiTutorHeadsetAudio) return scope.aiTutorHeadsetAudio;
  const audio = new HeadsetAudio({ scope });
  scope.aiTutorHeadsetAudio = audio;
  const document = scope.document;
  if (document && audio.available() && audio.remembered()) {
    const restore = event => {
      if (event?.target?.closest?.('[data-headset-sound]')) return;
      for (const type of GESTURES) document.removeEventListener(type, restore, true);
      if (!audio.chosen && !audio.enabled && audio.remembered()) audio.enable({ restore: true });
    };
    for (const type of GESTURES) document.addEventListener(type, restore, true);
  }
  return audio;
}

if (typeof window !== 'undefined' && window.document) install(window);
