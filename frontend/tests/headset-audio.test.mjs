// No browser, headset, microphone, server or network is used. Headset sound
// runs against small fakes of WebSocket, Web Audio and getUserMedia, with
// timers advanced by hand; the worklet's decimator runs directly.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const {
  EVENT, HeadsetAudio, PlaybackQueue, install, micFrame, parseSpeech, reason,
} = await import('../headset-audio.js');
const { Decimator, CHUNK, TARGET_RATE } = await import('../headset-mic-worklet.js');

const HELLO = { type: 'hello', protocol_version: 1, link: 'link-1', mic_rate: 16000, speech_rate: 24000, max_mic_samples: 4096 };
const PREFERENCE = 'ai-tutor-headset-audio';
const settle = () => new Promise(resolve => setImmediate(resolve));

class FakeTimers {
  constructor() {
    this.now = 0;
    this.next = 1;
    this.tasks = new Map();
    for (const name of ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']) this[name] = this[name].bind(this);
  }
  setTimeout(fn, ms) {
    const id = this.next++;
    this.tasks.set(id, { fn, at: this.now + ms, every: 0 });
    return id;
  }
  setInterval(fn, ms) {
    const id = this.next++;
    this.tasks.set(id, { fn, at: this.now + ms, every: ms });
    return id;
  }
  clearTimeout(id) {
    this.tasks.delete(id);
  }
  clearInterval(id) {
    this.tasks.delete(id);
  }
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      let due = null;
      for (const [id, task] of this.tasks) if (task.at <= end && (!due || task.at < due[1].at)) due = [id, task];
      if (!due) break;
      const [id, task] = due;
      this.now = task.at;
      if (task.every) task.at += task.every;
      else this.tasks.delete(id);
      task.fn();
    }
    this.now = end;
  }
}

const param = (value = 0) => ({ value });

function audioNode(extra = {}) {
  return {
    connections: [],
    disconnected: false,
    connect(to) {
      this.connections.push(to);
      return to;
    },
    disconnect() {
      this.connections = [];
      this.disconnected = true;
    },
    ...extra,
  };
}

function fakes({ permission = 'prompt', resume = 'now' } = {}) {
  const sockets = [];
  const contexts = [];
  const nodes = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.readyState = 0;
      this.closed = null;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
    }
    send(data) {
      this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
    }
    close(code, reason) {
      this.closed = { code, reason };
      this.readyState = 3;
    }
    receive(data) {
      this.onmessage?.({ data: data instanceof ArrayBuffer || typeof data === 'string' ? data : JSON.stringify(data) });
    }
    drop(code, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
  }
  class FakeContext {
    constructor(options) {
      this.options = options;
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = audioNode({ name: 'destination' });
      this.listener = {
        positionX: param(), positionY: param(), positionZ: param(),
        forwardX: param(), forwardY: param(), forwardZ: param(-1),
        upX: param(), upY: param(1), upZ: param(),
      };
      this.modules = [];
      this.audioWorklet = { addModule: async url => { this.modules.push(url); } };
      this.panners = [];
      this.sources = [];
      contexts.push(this);
    }
    resume() {
      if (resume === 'never') return new Promise(() => {});
      this.state = 'running';
      return Promise.resolve();
    }
    createPanner() {
      const panner = audioNode({ positionX: param(), positionY: param(), positionZ: param() });
      this.panners.push(panner);
      return panner;
    }
    createGain() {
      return audioNode({ gain: param(1) });
    }
    createMediaStreamSource(stream) {
      return audioNode({ stream });
    }
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length);
      return { channels, length, sampleRate, getChannelData: () => data };
    }
    createBufferSource() {
      const source = audioNode({
        buffer: null,
        startAt: null,
        stopped: false,
        start(at) {
          this.startAt = at;
        },
        stop() {
          this.stopped = true;
        },
      });
      this.sources.push(source);
      return source;
    }
  }
  class FakeWorkletNode {
    constructor(context, name, options) {
      Object.assign(this, audioNode(), { context, name, options, posted: [] });
      this.port = { onmessage: null, postMessage: message => this.posted.push(message) };
      nodes.push(this);
    }
    hear(samples) {
      this.port.onmessage?.({ data: { samples } });
    }
    answerFlush(samples) {
      this.port.onmessage?.({ data: { flushed: true, samples } });
    }
  }
  const media = {
    calls: [],
    streams: [],
    fail: null,
    async getUserMedia(constraints) {
      this.calls.push(constraints);
      if (this.fail) throw this.fail;
      const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
      const stream = { tracks, getTracks: () => tracks };
      this.streams.push(stream);
      return stream;
    },
  };
  const permissions = { query: async () => ({ state: permission }) };
  const stored = new Map();
  const storage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) };
  const timers = new FakeTimers();
  const target = new EventTarget();
  const events = [];
  target.addEventListener(EVENT, event => events.push(event.detail));
  const scope = {
    isSecureContext: true,
    location: { protocol: 'http:', host: 'localhost:8765' },
    CustomEvent: globalThis.CustomEvent,
  };
  return { FakeSocket, FakeContext, FakeWorkletNode, sockets, contexts, nodes, media, permissions, stored, storage, timers, target, events, scope };
}

function headset(options) {
  const world = fakes(options);
  const audio = new HeadsetAudio({
    scope: world.scope,
    WebSocketImpl: world.FakeSocket,
    AudioContextImpl: world.FakeContext,
    AudioWorkletNodeImpl: world.FakeWorkletNode,
    mediaDevices: world.media,
    permissions: world.permissions,
    storage: world.storage,
    timers: world.timers,
    target: world.target,
    workletUrl: 'http://localhost:8765/assets/headset-mic-worklet.js',
  });
  return { ...world, audio };
}

/** Headset sound turned on and connected, with nothing sent yet. */
async function connected(options) {
  const world = headset(options);
  assert.equal(await world.audio.enable(), true);
  const socket = world.sockets[0];
  socket.open();
  socket.receive(HELLO);
  socket.sent.length = 0;
  return { ...world, socket, context: world.contexts[0] };
}

/** The microphone frames among what the page sent, as [generation, samples]. */
function frames(sent) {
  return sent.filter(item => item instanceof ArrayBuffer).map(buffer => {
    const view = new DataView(buffer);
    const samples = [];
    for (let offset = 8; offset < buffer.byteLength; offset += 2) samples.push(view.getInt16(offset, true));
    return [Number(view.getBigUint64(0)), samples];
  });
}

function speech(playback, count, value = 1000) {
  const buffer = new ArrayBuffer(4 + count * 2);
  const view = new DataView(buffer);
  view.setUint32(0, playback);
  for (let i = 0; i < count; i += 1) view.setInt16(4 + i * 2, value, true);
  return buffer;
}

const named = name => Object.assign(new Error(name), { name });

test('a microphone frame carries the recording generation and little-endian samples', () => {
  const buffer = micFrame(0x0102030405060708n, Int16Array.from([1, -2, 32767]));
  assert.deepEqual([...new Uint8Array(buffer)], [1, 2, 3, 4, 5, 6, 7, 8, 1, 0, 0xfe, 0xff, 0xff, 0x7f]);
  assert.deepEqual(frames([micFrame(9, [])]), [[9, []]]);
});

test('speech packets parse only when whole', () => {
  const parsed = parseSpeech(speech(7, 2, -3));
  assert.equal(parsed.playback, 7);
  assert.deepEqual([...parsed.samples], [-3, -3]);
  assert.equal(parseSpeech(new ArrayBuffer(4)), null);
  assert.equal(parseSpeech(new ArrayBuffer(7)), null);
  assert.equal(parseSpeech('text'), null);
  assert.equal(parseSpeech(new Uint8Array(8)), null);
});

test('reasons name a refused or missing microphone and nothing else', () => {
  assert.equal(reason(named('NotAllowedError')), 'microphone-denied');
  assert.equal(reason(named('SecurityError')), 'microphone-denied');
  assert.equal(reason(named('NotFoundError')), 'microphone-missing');
  assert.equal(reason(named('NotReadableError')), 'microphone-missing');
  assert.equal(reason(named('AbortError')), 'failed');
  assert.equal(reason(undefined), 'failed');
});

test('speech is scheduled back to back after a short lead, and counted as it plays', () => {
  const queue = new PlaybackQueue(24000);
  assert.equal(queue.schedule(2400, 0), 0.12);
  assert.ok(Math.abs(queue.schedule(2400, 0.05) - 0.22) < 1e-9);
  assert.equal(queue.progress(0.1), 0);
  assert.ok(Math.abs(queue.progress(0.17) - 1200) <= 1);
  assert.equal(queue.progress(0.32), 4800);
  // After a gap the next chunk waits a little for the ones behind it.
  assert.ok(Math.abs(queue.schedule(240, 1) - 1.04) < 1e-9);
  assert.equal(queue.received, 5040);
});

test('the worklet turns 48 kHz into 20 ms chunks at 16 kHz', () => {
  assert.equal(TARGET_RATE, 16000);
  const decimator = new Decimator(48000);
  const chunks = decimator.push(new Float32Array(48000 * 0.04).fill(0.5));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, CHUNK);
  assert.ok(chunks.every(chunk => chunk.every(value => value === 16384)));
  assert.equal(decimator.flush().length, 0);
  const rest = decimator.push(new Float32Array(30).fill(-0.25));
  assert.equal(rest.length, 0);
  assert.deepEqual([...decimator.flush()], new Array(10).fill(-8192));
});

test('uneven rates keep their pace and loud input clips instead of wrapping', () => {
  const decimator = new Decimator(44100);
  let produced = 0;
  for (let i = 0; i < 100; i += 1) produced += decimator.push(new Float32Array(441)).length * CHUNK;
  produced += decimator.flush().length;
  assert.ok(Math.abs(produced - 16000) <= 1, `${produced}`);
  const plain = new Decimator(16000, 16000, 4);
  assert.deepEqual([...plain.push(Float32Array.from([2, -2, 1, -1]))[0]], [32767, -32768, 32767, -32768]);
  assert.throws(() => new Decimator(8000), RangeError);
});

test('turning headset sound on unlocks sound, asks for the microphone once and connects', async () => {
  const world = headset();
  assert.equal(world.audio.placing(), false);
  assert.equal(await world.audio.enable(), true);
  const [context] = world.contexts;
  assert.equal(context.state, 'running');
  assert.equal(context.options.latencyHint, 'interactive');
  assert.deepEqual(context.modules, ['http://localhost:8765/assets/headset-mic-worklet.js']);
  assert.equal(context.panners[0].panningModel, 'HRTF');
  // The question is asked from the tap; the microphone closes again at once.
  assert.deepEqual(world.media.calls, [{ audio: true }]);
  assert.equal(world.media.streams[0].tracks[0].stopped, true);
  assert.equal(world.stored.get(PREFERENCE), 'on');
  const [socket] = world.sockets;
  assert.equal(socket.url, 'ws://localhost:8765/api/audio/headset');
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.equal(world.audio.state().status, 'connecting');
  assert.equal(world.audio.link(), null);
  socket.open();
  socket.receive(HELLO);
  assert.equal(world.audio.link(), 'link-1');
  assert.equal(world.audio.placing(), true);
  assert.deepEqual(socket.sent, [{ type: 'speaker', enabled: true }]);
  assert.deepEqual(world.events.at(-1), {
    available: true, enabled: true, status: 'ready', error: '', microphone: false, playing: false, remembered: true,
  });
});

test('a granted or remembered choice does not ask for the microphone again', async () => {
  const granted = headset({ permission: 'granted' });
  assert.equal(await granted.audio.enable(), true);
  assert.deepEqual(granted.media.calls, []);
  const restored = headset();
  assert.equal(await restored.audio.enable({ restore: true }), true);
  assert.deepEqual(restored.media.calls, []);
  assert.equal(restored.sockets.length, 1);
});

test('a refused microphone or blocked sound turns headset sound off with the reason', async () => {
  const refused = headset();
  refused.media.fail = named('NotAllowedError');
  assert.equal(await refused.audio.enable(), false);
  assert.deepEqual(
    { enabled: refused.audio.state().enabled, status: refused.audio.state().status, error: refused.audio.state().error },
    { enabled: false, status: 'error', error: 'microphone-denied' },
  );
  assert.equal(refused.sockets.length, 0);
  assert.equal(refused.stored.get(PREFERENCE), undefined);

  const silent = headset({ resume: 'never' });
  const pending = silent.audio.enable();
  await settle();
  silent.timers.advance(4000);
  assert.equal(await pending, false);
  assert.equal(silent.audio.state().error, 'sound-blocked');

  const missing = headset();
  missing.scope.isSecureContext = false;
  assert.equal(missing.audio.available(), false);
  assert.equal(await missing.audio.enable(), false);
  assert.equal(missing.audio.state().error, 'unavailable');
  assert.equal(missing.contexts.length, 0);
});

test('push-to-talk sends what the microphone heard to the recording the workstation named', async () => {
  const world = await connected();
  const armed = world.audio.arm();
  assert.equal(world.audio.state().microphone, true);
  await armed;
  assert.deepEqual(world.media.calls.at(-1), {
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const [node] = world.nodes;
  assert.equal(node.name, 'ai-tutor-headset-mic');
  // Heard before the recording exists: kept here.
  node.hear(Int16Array.from([1, 2]));
  assert.deepEqual(world.socket.sent, []);
  assert.equal(world.audio.attach(9), true);
  assert.equal(world.audio.attach(9), false);
  node.hear(Int16Array.from([3]));
  assert.deepEqual(frames(world.socket.sent), [[9, [1, 2]], [9, [3]]]);
  // Release: the worklet's last partial chunk, then the end marker.
  assert.equal(await world.audio.finish(8), false);
  const finished = world.audio.finish(9);
  await settle();
  assert.deepEqual(node.posted, ['flush']);
  node.answerFlush(Int16Array.from([4, 5]));
  assert.equal(await finished, true);
  assert.deepEqual(frames(world.socket.sent), [[9, [1, 2]], [9, [3]], [9, [4, 5]]]);
  assert.deepEqual(world.socket.sent.at(-1), { type: 'mic-end', generation: 9 });
  assert.equal(world.media.streams.at(-1).tracks[0].stopped, true);
  assert.equal(node.disconnected, true);
  assert.equal(world.audio.state().microphone, false);
});

test('release still ends the recording when the worklet does not answer', async () => {
  const world = await connected();
  await world.audio.arm();
  world.audio.attach(3);
  const finished = world.audio.finish(3);
  await settle();
  world.timers.advance(300);
  assert.equal(await finished, true);
  assert.deepEqual(world.socket.sent, [{ type: 'mic-end', generation: 3 }]);
});

test('cancel closes the microphone and drops what it heard', async () => {
  const world = await connected();
  await world.audio.arm();
  const [node] = world.nodes;
  node.hear(Int16Array.from([1]));
  world.audio.cancel();
  assert.equal(world.audio.attach(5), false);
  node.hear(Int16Array.from([2]));
  assert.deepEqual(world.socket.sent, []);
  assert.equal(world.media.streams.at(-1).tracks[0].stopped, true);
  assert.equal(world.audio.state().microphone, false);
});

test('the microphone opens only while connected, and a refusal closes it again', async () => {
  const idle = headset();
  await assert.rejects(idle.audio.arm(), /not-ready/);
  assert.deepEqual(idle.media.calls, []);
  const world = await connected();
  world.media.fail = named('NotFoundError');
  await assert.rejects(world.audio.arm(), /microphone-missing/);
  assert.equal(world.audio.state().microphone, false);
  assert.equal(world.audio.attach(1), false);
});

test('speech plays in order and the workstation hears how much was really played', async () => {
  const world = await connected();
  const { context, socket } = world;
  socket.receive({ type: 'speech-start', playback: 4, rate: 24000 });
  assert.equal(world.audio.state().playing, true);
  socket.receive(speech(4, 2400));
  socket.receive(speech(4, 2400));
  socket.receive(speech(5, 100));
  assert.equal(context.sources.length, 2);
  const [first, second] = context.sources;
  assert.equal(first.startAt, 0.12);
  assert.ok(Math.abs(second.startAt - 0.22) < 1e-9);
  assert.equal(first.buffer.getChannelData(0)[0], 1000 / 32768);
  assert.equal(first.connections[0], context.panners[0]);
  context.currentTime = 0.17;
  world.timers.advance(100);
  const played = socket.sent.at(-1);
  assert.equal(played.type, 'played');
  assert.equal(played.playback, 4);
  assert.ok(Math.abs(played.frames - 1200) <= 1);
  socket.receive({ type: 'speech-end', playback: 4, frames: 4800 });
  assert.equal(socket.sent.filter(message => message.type === 'ended').length, 0);
  context.currentTime = 0.33;
  world.timers.advance(100);
  assert.deepEqual(socket.sent.at(-1), { type: 'ended', playback: 4, frames: 4800 });
  assert.equal(world.audio.state().playing, false);
  world.timers.advance(1000);
  assert.deepEqual(socket.sent.at(-1), { type: 'ended', playback: 4, frames: 4800 });
});

test('a stopped sentence goes quiet at once and reports nothing more', async () => {
  const world = await connected();
  const { context, socket } = world;
  socket.receive({ type: 'speech-start', playback: 6, rate: 24000 });
  socket.receive(speech(6, 2400));
  socket.receive({ type: 'speech-stop', playback: 5 });
  assert.equal(world.audio.state().playing, true);
  socket.receive({ type: 'speech-stop', playback: 6 });
  assert.equal(context.sources[0].stopped, true);
  assert.equal(world.audio.state().playing, false);
  context.currentTime = 5;
  world.timers.advance(500);
  assert.deepEqual(socket.sent, []);
});

test('a dropped link retries; a replaced page or a protocol error stops asking', async () => {
  const world = await connected();
  world.socket.drop(1006);
  assert.equal(world.audio.state().status, 'connecting');
  world.timers.advance(999);
  assert.equal(world.sockets.length, 1);
  world.timers.advance(1);
  assert.equal(world.sockets.length, 2);
  world.sockets[1].drop(1000, 'Another headset page took over');
  assert.deepEqual(
    { status: world.audio.state().status, enabled: world.audio.state().enabled },
    { status: 'replaced', enabled: false },
  );
  world.timers.advance(60000);
  assert.equal(world.sockets.length, 2);

  const broken = await connected();
  broken.socket.drop(1008, 'Unexpected headset message');
  assert.deepEqual(
    { status: broken.audio.state().status, error: broken.audio.state().error, enabled: broken.audio.state().enabled },
    { status: 'error', error: 'protocol', enabled: false },
  );
  broken.timers.advance(60000);
  assert.equal(broken.sockets.length, 1);
});

test('a workstation that speaks another protocol is refused', async () => {
  const world = headset();
  await world.audio.enable();
  const [socket] = world.sockets;
  socket.open();
  socket.receive({ ...HELLO, mic_rate: 48000 });
  assert.equal(world.audio.state().error, 'protocol');
  assert.equal(world.audio.link(), null);
  assert.ok(socket.closed);
});

test('turning headset sound off closes the link and remembers that', async () => {
  const world = await connected();
  await world.audio.arm();
  world.audio.disable();
  assert.deepEqual(world.socket.closed, { code: 1000, reason: 'Headset audio off' });
  assert.equal(world.stored.get(PREFERENCE), 'off');
  assert.equal(world.audio.state().status, 'off');
  assert.equal(world.audio.state().microphone, false);
  assert.equal(world.media.streams.at(-1).tracks[0].stopped, true);
  world.timers.advance(60000);
  assert.equal(world.sockets.length, 1);
});

test('the voice follows Xiao Lan and the head in VR, and centres again outside it', async () => {
  const world = await connected();
  const { context } = world;
  const [panner] = context.panners;
  world.audio.place({ listener: { position: [1, 1.6, 2], forward: [0, 0, -1], up: [0, 1, 0] }, voice: [0.5, 1.2, 0.4] });
  assert.deepEqual([panner.positionX.value, panner.positionY.value, panner.positionZ.value], [0.5, 1.2, 0.4]);
  assert.deepEqual([context.listener.positionX.value, context.listener.positionY.value, context.listener.positionZ.value], [1, 1.6, 2]);
  world.audio.place({ listener: { position: [Number.NaN, 0, 0] }, voice: [1, 2] });
  assert.equal(panner.positionX.value, 0.5);
  assert.equal(context.listener.positionX.value, 1);
  world.audio.center();
  assert.deepEqual([panner.positionX.value, panner.positionY.value, panner.positionZ.value], [0, 0, -1]);
  assert.deepEqual([context.listener.forwardX.value, context.listener.forwardY.value, context.listener.forwardZ.value], [0, 0, -1]);
});

/** A document whose taps carry a target, like a page with the switch on it. */
function fakeDocument() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, listener, capture) {
      assert.equal(capture, true);
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) ?? []).filter(item => item !== listener));
    },
    tap(type, target = { closest: () => null }) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener({ type, target });
    },
  };
}

function pageScope(world, document) {
  return {
    ...world.scope,
    document,
    localStorage: world.storage,
    WebSocket: world.FakeSocket,
    AudioContext: world.FakeContext,
    AudioWorkletNode: world.FakeWorkletNode,
    navigator: { mediaDevices: world.media, permissions: world.permissions },
    setTimeout: world.timers.setTimeout,
    clearTimeout: world.timers.clearTimeout,
    setInterval: world.timers.setInterval,
    clearInterval: world.timers.clearInterval,
  };
}

const installed = (world, document) => install(pageScope(world, document));

const SWITCH = { closest: selector => (selector === '[data-headset-sound]' ? SWITCH : null) };

test('install keeps one instance and restores a remembered choice on the first tap only', async () => {
  const world = fakes();
  world.stored.set(PREFERENCE, 'on');
  const document = fakeDocument();
  const scope = pageScope(world, document);
  const audio = install(scope);
  assert.equal(scope.aiTutorHeadsetAudio, audio);
  assert.equal(install(scope), audio);
  assert.equal(world.sockets.length, 0);
  document.tap('pointerdown');
  await settle();
  assert.equal(audio.state().enabled, true);
  assert.equal(world.sockets.length, 1);
  assert.deepEqual(world.media.calls, []);
  assert.deepEqual([...document.listeners.values()].flat(), []);

  const fresh = fakes();
  const quiet = fakeDocument();
  const other = installed(fresh, quiet);
  assert.deepEqual([...quiet.listeners.values()].flat(), []);
  assert.equal(other.state().enabled, false);
});

test('a tap on the switch is never also a restore, and a choice on the page wins', async () => {
  const world = fakes();
  world.stored.set(PREFERENCE, 'on');
  const document = fakeDocument();
  const audio = installed(world, document);
  // The switch's own click turns it on; the restore stays out of its way.
  document.tap('pointerdown', SWITCH);
  await settle();
  assert.equal(audio.state().enabled, false);
  assert.equal(world.sockets.length, 0);
  await audio.enable();
  audio.disable();
  // Turned off here: a later tap elsewhere does not bring it back.
  document.tap('keydown');
  await settle();
  assert.equal(audio.state().enabled, false);
  assert.equal(world.sockets.length, 1);
  assert.equal(world.stored.get(PREFERENCE), 'off');
});
