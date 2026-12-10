// No browser, server, camera, GPU or network is used. The real <ai-tutor-whale>
// element and rig run against a recording engine and an event/RAF harness.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CompanionPose } from '../companion-pose.js';
import { FOV, VISIBLE_HEIGHT, frameBox } from '../whale-engine.js';
import { GREETING_SECONDS } from '../whale-rig.js';

class TestNode extends EventTarget {
  constructor() {
    super();
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.textContent = '';
  }
  addEventListener(name, handler, options) {
    super.addEventListener(name, handler, options);
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(handler);
  }
  removeEventListener(name, handler, options) {
    super.removeEventListener(name, handler, options);
    this.listeners.get(name)?.delete(handler);
  }
  get listenerCount() { return [...this.listeners.values()].reduce((sum, handlers) => sum + handlers.size, 0); }
  setAttribute(name, value) {
    const old = this.getAttribute(name);
    this.attributes.set(name, String(value));
    this.attributeChangedCallback?.(name, old, String(value));
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  prepend(child) { child.parentNode = this; }
  remove() { this.parentNode = null; this.removed = true; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 420 }; }
}

const registered = new Map();
globalThis.HTMLElement = class extends TestNode {
  constructor() { super(); this.dataset = {}; }
  attachShadow() {
    const fallback = new TestNode();
    const parts = new Map(['strong', 'span'].map(key => [key, new TestNode()]));
    fallback.querySelector = key => parts.get(key);
    const nodes = new Map([['.stage', new TestNode()], ['.fallback', fallback], ['#whale-help', new TestNode()]]);
    this.shadowRoot = { innerHTML: '', querySelector: key => nodes.get(key) };
    return this.shadowRoot;
  }
};
globalThis.customElements = { get: name => registered.get(name), define: (name, constructor) => registered.set(name, constructor) };
globalThis.document = new TestNode();
const media = new TestNode();
media.matches = false;
globalThis.window = { devicePixelRatio: 2, matchMedia: () => media };
class TestObserver {
  constructor(callback) { this.callback = callback; }
  observe(target) { this.target = target; this.disconnected = false; }
  disconnect() { this.disconnected = true; this.target = null; }
}
globalThis.ResizeObserver = TestObserver;
globalThis.IntersectionObserver = TestObserver;
const frames = new Map();
let nextFrame = 1;
globalThis.requestAnimationFrame = callback => { const id = nextFrame++; frames.set(id, callback); return id; };
globalThis.cancelAnimationFrame = id => frames.delete(id);
function flushFrame(timestamp = 100) {
  const scheduled = [...frames.values()];
  frames.clear();
  for (const callback of scheduled) callback(timestamp);
}
let clock = 1000;
performance.now = () => clock;

await import('../whale-companion.js');
const Whale = registered.get('ai-tutor-whale');

// Only the parts the rig deforms by name; geometry and pixels are not needed.
const LAYER_IDS = ['whale_tail', 'back_hair', 'body', 'ear_left', 'ear_right', 'maid_headdress', 'face_base',
  'eye_left_sclera', 'eye_left_iris', 'eye_left_lid', 'eye_left_lash', 'eye_left_closed',
  'eye_right_sclera', 'eye_right_iris', 'eye_right_lid', 'eye_right_lash', 'eye_right_closed',
  'mouth_closed', 'mouth_pout', 'mouth_open', 'mouth_surprised', 'front_hair', 'brow_left', 'brow_right', 'ahoge'];
const MANIFEST = {
  canvasW: 1752,
  canvasH: 2336,
  anchors: {
    neck: [0.48, 0.22], headCenter: [0.48, 0.145], faceRadius: [0.07, 0.066], eyeL: [0.45, 0.166], eyeR: [0.516, 0.159],
    mouth: [0.488, 0.192], earL: [0.4, 0.167], earR: [0.574, 0.156], ahoge: [0.46, 0.067], tailRoot: [0.63, 0.54], waist: [0.48, 0.4],
  },
  blushUV: { left: [0.28, 0.77], right: [0.75, 0.72], radius: 0.1 },
  layers: LAYER_IDS.map(id => ({ id, file: `${id}.png` })),
};

class RecordingEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.layers = [];
    this.layerMap = new Map();
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.renders = 0;
    this.deforms = 0;
  }
  addLayer(def, image, canvasW, canvasH) {
    assert.equal(canvasW, MANIFEST.canvasW);
    assert.equal(canvasH, MANIFEST.canvasH);
    const layer = { id: def.id, image, visible: true, deform: fn => { this.deforms++; fn(0, 0, 0.5, 0.5, [0, 0]); } };
    this.layers.push(layer);
    this.layerMap.set(layer.id, layer);
    return layer;
  }
  render(drawList, blush) { this.renders++; this.lastDraw = drawList; this.blush = blush; }
  dispose(options) { this.disposed = options ?? true; }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const active = new Set();
class TestWhale extends Whale {
  constructor(assets = Promise.resolve({ manifest: MANIFEST, images: LAYER_IDS.map(id => ({ id })) })) {
    super();
    this.assets = assets;
    this.engines = [];
    this.events = [];
    for (const name of ['ready', 'error']) this.addEventListener(name, event => this.events.push([name, event.detail]));
  }
  _createCanvas() {
    const canvas = new TestNode();
    canvas.clientWidth = 600;
    canvas.clientHeight = 420;
    return canvas;
  }
  _createEngine(canvas) {
    if (this.failEngine) throw new Error('WebGL2 unavailable');
    const engine = new RecordingEngine(canvas);
    this.engines.push(engine);
    return engine;
  }
  _loadAssets(signal) { this.signal = signal; return this.assets; }
}

async function mount(options = {}) {
  const whale = new TestWhale(options.assets);
  for (const [name, value] of Object.entries(options.attributes ?? {})) whale.setAttribute(name, value);
  active.add(whale);
  whale.connectedCallback();
  await Promise.resolve();
  await Promise.resolve();
  return whale;
}

const live = (session = 'A', pan = 24, tilt = 12) => ({
  source: 'feedback', connected: true, fresh: true, camera_session_id: session,
  pan_deg: pan, tilt_deg: tilt, neutral_pan_deg: 0, neutral_tilt_deg: 0,
  pan_sign: -1, tilt_sign: 1, revision: `${session}:${pan}:${tilt}`,
});
const unknown = session => ({ ...live(session), source: 'unknown', connected: false, fresh: false, pan_deg: null, tilt_deg: null });
const demo = session => ({ ...live(session, 60, 30), source: 'demo', connected: false });
const pose = (whale, sample) => whale.setAttribute('pose', JSON.stringify(sample));
const angles = whale => whale.getPoseSnapshot().rendered;

afterEach(() => {
  for (const whale of active) whale.disconnectedCallback();
  active.clear();
  frames.clear();
  document.hidden = false;
  media.matches = false;
  clock = 1000;
});

test('the character installs every part and announces the 2D renderer', async () => {
  const whale = await mount({ attributes: { lang: 'en' } });
  const [engine] = whale.engines;
  assert.equal(engine.layers.length, LAYER_IDS.length);
  assert.equal(whale.dataset.renderState, 'ready');
  assert.equal(whale._fallback.hidden, true);
  const ready = whale.events.find(([name]) => name === 'ready');
  assert.equal(ready[1].renderer, 'live2d-webgl2');
  assert.equal(ready[1].character, 'whale');
  assert.equal(ready[1].parts, LAYER_IDS.length);
  assert.equal(whale._canvas.getAttribute('aria-label'), 'Xiao Lan, a blue-haired whale-maid learning companion');
  flushFrame(100);
  assert.equal(engine.renders, 1);
  assert.equal(engine.lastDraw.length, LAYER_IDS.length);
  assert.ok(engine.deforms > 0);
  whale.setAttribute('lang', 'zh');
  assert.match(whale._canvas.getAttribute('aria-label'), /^小澜/);
  assert.match(whale.shadowRoot.querySelector('#whale-help').textContent, /不会移动设备/);
});

test('only fresh live poses turn the head; stale samples hold and new sessions clear', async () => {
  const whale = await mount();
  pose(whale, live());
  assert.deepEqual(angles(whale), { yaw_deg: -24, pitch_deg: 12 });
  pose(whale, unknown('A'));
  assert.deepEqual(angles(whale), { yaw_deg: -24, pitch_deg: 12 });
  assert.equal(whale.dataset.poseHeld, 'true');
  pose(whale, live('A', -17, 18));
  pose(whale, demo('A'));
  assert.deepEqual(angles(whale), { yaw_deg: -60, pitch_deg: 30 });
  pose(whale, unknown('A'));
  assert.deepEqual(angles(whale), { yaw_deg: 17, pitch_deg: 18 }, 'leaving demo restores the last live pose');
  pose(whale, unknown('B'));
  assert.deepEqual(angles(whale), { yaw_deg: 0, pitch_deg: 0 }, 'a new camera session never inherits the old pose');
  assert.equal(whale.getPoseSnapshot().accepted.camera_session_id, 'B');
  pose(whale, demo('C'));
  pose(whale, unknown('C'));
  assert.deepEqual(angles(whale), { yaw_deg: 0, pitch_deg: 0 }, 'demo angles never become the held pose');
});

test('large hardware angles stay readable on the 2D face without changing the accepted pose', async () => {
  const whale = await mount();
  pose(whale, live('A', 170, -80));
  const snapshot = whale.getPoseSnapshot();
  assert.deepEqual(snapshot.rendered, { yaw_deg: -170, pitch_deg: -80 });
  assert.ok(snapshot.rig.head_x < 0 && snapshot.rig.head_x > -24);
  assert.ok(snapshot.rig.head_y < 0 && snapshot.rig.head_y > -18);
  pose(whale, live('A', 10, 5));
  const small = whale.getPoseSnapshot().rig;
  assert.ok(Math.abs(small.head_x + 9) < 0.5, 'small angles pass through almost unchanged');
});

test('malformed poses report a non-fatal error and keep the current pose', async () => {
  const whale = await mount();
  pose(whale, live('A', 30, 0));
  whale.setAttribute('pose', '{not json');
  whale.setAttribute('pose', '[1,2]');
  const errors = whale.events.filter(([name]) => name === 'error').map(([, detail]) => detail);
  assert.equal(errors.length, 2);
  assert.ok(errors.every(detail => detail.code === 'invalid-pose' && detail.fatal === false));
  assert.deepEqual(angles(whale), { yaw_deg: -30, pitch_deg: 0 });
  assert.equal(whale.dataset.renderState, 'ready');
});

test('moods change expression only; unknown moods fall back to idle', async () => {
  const whale = await mount();
  pose(whale, live('A', 12, 6));
  for (const mood of ['listening', 'thinking', 'speaking', 'surprised']) {
    whale.setAttribute('mood', mood);
    clock += 16;
    flushFrame(clock);
    assert.deepEqual(angles(whale), { yaw_deg: -12, pitch_deg: 6 });
  }
  assert.equal(whale.dataset.mood, 'idle');
  assert.equal(whale._rig.mood, 'idle');
});

test('taps and Enter greet for a moment; drags and other keys do not', async () => {
  const whale = await mount();
  const canvas = whale._canvas;
  const pointer = (type, x, y, extra = {}) => {
    const event = new Event(type);
    Object.assign(event, { isPrimary: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, ...extra });
    canvas.dispatchEvent(event);
  };
  pointer('pointerdown', 10, 10);
  pointer('pointermove', 40, 10);
  pointer('pointerup', 40, 10);
  assert.equal(whale.getPoseSnapshot().gesture, 'rest', 'a drag is not a tap');
  pointer('pointerdown', 10, 10);
  pointer('pointerup', 12, 11);
  assert.equal(whale.getPoseSnapshot().gesture, 'hello');
  clock += GREETING_SECONDS * 1000 + 1;
  flushFrame(clock);
  assert.equal(whale.getPoseSnapshot().gesture, 'rest');
  const key = name => {
    const event = new Event('keydown', { cancelable: true });
    event.key = name;
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(key('a'), false);
  assert.equal(whale.getPoseSnapshot().gesture, 'rest');
  assert.equal(key('Enter'), true);
  assert.equal(whale.getPoseSnapshot().gesture, 'hello');
});

test('pointer gaze moves only the eyes and Home looks back at the child', async () => {
  const whale = await mount();
  pose(whale, live('A', 20, 10));
  const move = new Event('pointermove');
  Object.assign(move, { pointerId: 2, pointerType: 'mouse', clientX: 600, clientY: 0 });
  whale._canvas.dispatchEvent(move);
  assert.ok(whale._rig.pointer.gazeX > 0 && whale._rig.pointer.gazeY > 0);
  assert.deepEqual(angles(whale), { yaw_deg: -20, pitch_deg: 10 });
  const touch = new Event('pointermove');
  Object.assign(touch, { pointerId: 3, pointerType: 'touch', clientX: 0, clientY: 420 });
  whale._canvas.dispatchEvent(touch);
  assert.ok(whale._rig.pointer.gazeX > 0, 'touch never steers the gaze');
  const home = new Event('keydown', { cancelable: true });
  home.key = 'Home';
  whale._canvas.dispatchEvent(home);
  assert.equal(whale._rig.pointer, null);
});

test('reduced motion draws one settled frame per change and ignores greetings', async () => {
  media.matches = true;
  const whale = await mount({ attributes: { mood: 'speaking' } });
  const [engine] = whale.engines;
  flushFrame(100);
  assert.equal(engine.renders, 1);
  assert.equal(frames.size, 0, 'no idle loop while motion is reduced');
  whale.greet();
  assert.equal(whale.getPoseSnapshot().gesture, 'rest');
  assert.equal(frames.size, 0);
  pose(whale, live('A', 8, 4));
  flushFrame(200);
  assert.equal(engine.renders, 2);
  assert.equal(frames.size, 0);
  assert.ok(whale._rig.state.mouth > 0.2, 'speaking still shows an open mouth');
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  assert.equal(frames.size, 1, 'motion resumes when the preference is lifted');
});

test('hidden pages and offscreen mounts stop drawing, then show the newest pose', async () => {
  const whale = await mount();
  const [engine] = whale.engines;
  flushFrame(100);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(frames.size, 0);
  const before = engine.renders;
  pose(whale, live('A', 42, 18));
  whale.greet();
  assert.equal(frames.size, 0);
  assert.equal(engine.renders, before);
  assert.equal(whale.getPoseSnapshot().gesture, 'rest', 'no greeting while hidden');
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  flushFrame(200);
  assert.equal(engine.renders, before + 1);
  assert.deepEqual(angles(whale), { yaw_deg: -42, pitch_deg: 18 });
  whale._intersectionObserver.callback([{ isIntersecting: false }]);
  assert.equal(frames.size, 0);
  whale._intersectionObserver.callback([{ isIntersecting: true }]);
  assert.equal(frames.size, 1);
});

test('idle breathing is throttled to about 30 frames a second', async () => {
  const whale = await mount();
  const [engine] = whale.engines;
  flushFrame(100);
  flushFrame(110);
  flushFrame(120);
  assert.equal(engine.renders, 1);
  flushFrame(140);
  assert.equal(engine.renders, 2);
  whale.setAttribute('mood', 'speaking');
  flushFrame(150);
  assert.equal(engine.renders, 3, 'talking renders every frame');
});

test('unmount releases the engine, listeners, observers and frames; remount restarts cleanly', async () => {
  const whale = await mount();
  const [engine] = whale.engines;
  const canvas = whale._canvas;
  const resize = whale._resizeObserver;
  flushFrame(100);
  assert.ok(canvas.listenerCount > 0);
  whale.disconnectedCallback();
  assert.equal(engine.disposed, true);
  assert.equal(canvas.removed, true);
  assert.equal(canvas.listenerCount, 0);
  assert.equal(media.listenerCount, 0);
  assert.equal(document.listenerCount, 0);
  assert.equal(resize.disconnected, true);
  assert.equal(frames.size, 0);
  assert.equal(whale._rig, null);
  whale.connectedCallback();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(whale.engines.length, 2);
  assert.equal(whale.dataset.renderState, 'ready');
});

test('a mount replaced before the character loads ignores the late result', async () => {
  const pending = deferred();
  const whale = await mount({ assets: pending.promise });
  assert.equal(whale.dataset.renderState, 'loading');
  assert.equal(whale._fallback.hidden, false);
  whale.disconnectedCallback();
  assert.equal(whale.signal.aborted, true);
  pending.resolve({ manifest: MANIFEST, images: [] });
  await pending.promise;
  await Promise.resolve();
  assert.equal(whale.engines[0].layers.length, 0);
  assert.equal(whale.events.length, 0);
});

test('missing character files and missing WebGL2 fail visibly and fatally', async () => {
  const broken = await mount({ assets: Promise.reject(new Error('HTTP 404')) });
  const [name, detail] = broken.events.at(-1);
  assert.equal(name, 'error');
  assert.equal(detail.code, 'companion-asset-unavailable');
  assert.equal(detail.fatal, true);
  assert.equal(broken.dataset.renderState, 'error');
  assert.equal(broken._fallback.hidden, false);
  assert.match(broken._fallback.querySelector('strong').textContent, /小澜暂时没能出场/);

  const noGl = new TestWhale();
  noGl.failEngine = true;
  active.add(noGl);
  noGl.connectedCallback();
  assert.equal(noGl.events.at(-1)[1].code, 'webgl-unavailable');
  assert.equal(noGl.dataset.renderState, 'error');
});

test('a lost WebGL context pauses drawing and a restored one reinstalls the parts', async () => {
  const whale = await mount();
  pose(whale, live('A', 15, 5));
  const lost = new Event('webglcontextlost', { cancelable: true });
  whale._canvas.dispatchEvent(lost);
  assert.equal(lost.defaultPrevented, true);
  assert.equal(whale.dataset.renderState, 'lost');
  assert.equal(whale._fallback.hidden, false);
  assert.equal(frames.size, 0);
  whale.greet();
  assert.equal(whale.getPoseSnapshot().gesture, 'rest');
  whale._canvas.dispatchEvent(new Event('webglcontextrestored'));
  assert.equal(whale.engines.length, 2);
  assert.deepEqual(whale.engines[0].disposed, { loseContext: false });
  assert.equal(whale.engines[1].layers.length, LAYER_IDS.length);
  assert.equal(whale.dataset.renderState, 'ready');
  assert.deepEqual(angles(whale), { yaw_deg: -15, pitch_deg: 5 });
});

test('framing keeps the whole box in view with the head at the top edge', () => {
  assert.ok(FOV > 0 && VISIBLE_HEIGHT > 0);
  const box = [-0.5, -1, 0.5, 1];
  for (const aspect of [0.4, 0.75, 1, 1.6, 2.5]) {
    const { zoom, panX, panY } = frameBox(box, aspect, 0);
    const visibleHeight = VISIBLE_HEIGHT / zoom;
    const visibleWidth = visibleHeight * aspect;
    assert.ok(visibleWidth >= 1 - 1e-9 && visibleHeight >= 2 - 1e-9, `box fits at aspect ${aspect}`);
    assert.ok(Math.abs(panX) < 1e-12);
    assert.ok(Math.abs(visibleHeight / 2 - panY - 1) < 1e-9, `top edge stays at the top at aspect ${aspect}`);
  }
  const padded = frameBox(box, 1, 0.1);
  assert.ok(VISIBLE_HEIGHT / padded.zoom > 2, 'padding leaves room around the box');
  assert.ok(Number.isFinite(frameBox(box, Number.NaN).zoom), 'an unmeasured box still frames');
});

test('framing follows the attribute and the element size', async () => {
  const whale = await mount({ attributes: { framing: 'stage' } });
  const [engine] = whale.engines;
  const stage = engine.zoom;
  whale.setAttribute('framing', 'bust');
  assert.ok(engine.zoom > stage, 'bust frames closer than stage');
  whale.setAttribute('framing', 'nonsense');
  assert.equal(engine.zoom, stage, 'unknown framings fall back to the stage');
  whale._canvas.clientWidth = 300;
  whale._resizeObserver.callback([]);
  assert.ok(engine.zoom < stage, 'a narrower element zooms out to keep the character whole');
});

test('the shared pose module mirrors robot pose acceptance step by step', () => {
  // Same transitions as the robot's own tests, asserted on the shared module.
  const shared = new CompanionPose();
  const read = sample => shared.read(JSON.stringify(sample));
  assert.equal(shared.read(''), null);
  assert.ok(shared.read('nope').error);
  assert.deepEqual(read(live()), { source: 'feedback', held: false });
  assert.deepEqual(shared.head, { yaw: -24, pitch: 12 });
  assert.deepEqual(read({ ...live('A', 5, 5), fresh: false }), { source: 'feedback', held: true });
  assert.deepEqual(read({ ...live('A', 5, 5), connected: false }), { source: 'feedback', held: true });
  assert.deepEqual(read({ ...live('A', 5, 5), pan_sign: 2 }), { source: 'feedback', held: true });
  assert.deepEqual(shared.head, { yaw: -24, pitch: 12 });
  read({ ...live('A', 9, 3), source: 'commanded' });
  assert.deepEqual(shared.head, { yaw: -9, pitch: 3 });
  read({ ...demo('A'), fresh: false });
  assert.deepEqual(shared.head, { yaw: -9, pitch: 3 }, 'a demo sample marked stale is ignored');
  read({ pan_deg: 40, tilt_deg: 10, source: 'feedback', fresh: true, connected: true });
  assert.deepEqual(shared.head, { yaw: -50, pitch: -80 }, 'no session id and default neutral 90°');
  assert.equal(shared.accepted.camera_session_id, undefined);
});

test('character files are requested only from the bundled folder, and a failed load can be retried', async () => {
  const requests = [];
  let failManifest = true;
  globalThis.fetch = async url => {
    requests.push(url);
    if (url.endsWith('rig_manifest.json')) {
      if (failManifest) return { ok: false, status: 404 };
      return { ok: true, json: async () => MANIFEST };
    }
    return { ok: true, blob: async () => ({ url }) };
  };
  globalThis.createImageBitmap = async (blob, options) => ({ url: blob.url, options });
  try {
    const plain = Whale.prototype._loadAssets;
    await assert.rejects(plain.call({}), /HTTP 404/);
    failManifest = false;
    const loaded = await plain.call({});
    assert.equal(loaded.images.length, LAYER_IDS.length);
    assert.equal(loaded.images[0].options.premultiplyAlpha, 'none');
    assert.ok(requests.every(url => url.startsWith('/assets/whale-maid/')));
    const count = requests.length;
    await plain.call({});
    assert.equal(requests.length, count, 'decoded parts are shared between mounts');
  } finally {
    delete globalThis.fetch;
    delete globalThis.createImageBitmap;
  }
});
