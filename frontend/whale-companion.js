/**
 * Xiao Lan, the 2D whale-maid learning companion (WebGL2 deformable mesh).
 *
 * <ai-tutor-whale pose='{ ... }' mood="idle" lang="zh" framing="stage"></ai-tutor-whale>
 *
 * The pose contract matches <ai-tutor-robot> (see companion-pose.js): only
 * fresh, connected controller samples or explicit demo samples turn the head,
 * and nothing here invents PTZ samples, calls device APIs or moves hardware.
 * Moods reflect recording, generation and playback. Pointer movement only
 * moves the eyes; a tap, Enter or greet() plays a local wink-and-hop.
 * framing: stage (head to knees), bust (head and shoulders) or full.
 * Character files are served from /assets/whale-maid/ (pinned by
 * models/companion/whale-maid.json). Public methods: resetView(), greet(),
 * getPoseSnapshot(). Events: ready, error.
 */
import { CompanionPose } from './companion-pose.js';
import { WhaleEngine, frameBox } from './whale-engine.js';
import { WhaleRig, GREETING_SECONDS } from './whale-rig.js';

const MOODS = new Set(['idle', 'listening', 'thinking', 'speaking']);
/** Model-space boxes [x0, y0, x1, y1] (y up) for each framing. */
export const FRAMES = Object.freeze({
  stage: [-0.54, -0.5, 0.68, 0.97],
  // Head to hips: the talk controls overlay the lower half, so the face and
  // shoulders stay clear above them. Hair and tail may crop on narrow screens.
  bust: [-0.46, -0.2, 0.4, 0.97],
  full: [-0.56, -1, 0.7, 0.97],
});
const PART_FILE = /^[a-z0-9_]+\.png$/;
const COPY = Object.freeze({
  zh: {
    label: '小澜，蓝色长发的鲸鱼女仆学习伙伴',
    help: '轻点小澜或按 Enter 键打个招呼，按 Home 键让她重新看向你。她的头部朝向只跟随摄像头的真实反馈，不会移动设备。',
    loading: ['小澜正在赶来', '正在准备角色…'],
    error: ['小澜暂时没能出场', '角色文件缺失或无法显示，请家长重新运行安装程序，或开启浏览器硬件加速。'],
  },
  en: {
    label: 'Xiao Lan, a blue-haired whale-maid learning companion',
    help: 'Tap Xiao Lan or press Enter to say hello. Press Home to have her look back at you. Her head only follows live camera feedback and never moves the device.',
    loading: ['Xiao Lan is on her way', 'Preparing the character…'],
    error: ['Xiao Lan could not appear', 'Character files are missing or cannot be shown. Ask a parent to rerun the installer or enable hardware acceleration.'],
  },
});
const STYLE = `
  :host { display:block; position:relative; width:100%; height:100%; contain:layout paint; }
  .stage { position:absolute; inset:0; }
  canvas { display:block; width:100%; height:100%; outline:none; cursor:pointer; touch-action:pan-y; -webkit-tap-highlight-color:transparent; }
  canvas:focus-visible { outline:3px solid rgba(255,214,128,.95); outline-offset:-6px; border-radius:28px; }
  .fallback { position:absolute; inset:0; display:grid; place-content:center; justify-items:center; gap:8px; padding:24px; text-align:center; color:#36507a; font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif; }
  .fallback[hidden] { display:none; }
  .fallback svg { width:64px; height:64px; color:#4b67b0; opacity:.9; }
  :host([data-render-state="loading"]) .fallback svg { animation:float 2.4s ease-in-out infinite; }
  .fallback strong { color:#16285a; font-size:17px; font-weight:650; }
  .fallback span { max-width:300px; }
  .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
  @keyframes float { 50% { transform:translateY(-6px); } }
  @media (prefers-reduced-motion: reduce) { :host([data-render-state="loading"]) .fallback svg { animation:none; } }
`;
/**
 * Decoded character parts are shared by every mount: switching pages or
 * companions only uploads textures again instead of refetching and decoding.
 */
let sharedCharacter = null;

async function fetchCharacter(base) {
  const response = await fetch(`${base}rig_manifest.json`);
  if (!response.ok) throw new Error(`Character manifest returned HTTP ${response.status}`);
  const manifest = await response.json();
  if (!Array.isArray(manifest?.layers) || !manifest.layers.length || !Number.isFinite(manifest.canvasW)
    || !Number.isFinite(manifest.canvasH) || !manifest.anchors || !manifest.layers.every(layer => PART_FILE.test(layer.file ?? ''))) {
    throw new Error('Character manifest is malformed');
  }
  const images = await Promise.all(manifest.layers.map(async layer => {
    const part = await fetch(base + layer.file);
    if (!part.ok) throw new Error(`Character part ${layer.file} returned HTTP ${part.status}`);
    // Straight alpha: the shader premultiplies after sampling.
    return createImageBitmap(await part.blob(), { premultiplyAlpha: 'none' });
  }));
  return { manifest, images };
}

/** Shared, cached character files; the XR room reuses the decoded parts. */
export function loadCharacter(base = '/assets/whale-maid/') {
  sharedCharacter ??= fetchCharacter(base).catch(error => {
    sharedCharacter = null;
    throw error;
  });
  return sharedCharacter;
}

/** While the XR room is open the page is not on screen, so the 2D companion rests. */
const xrPresenting = () => Boolean(globalThis.document?.documentElement?.dataset?.xrPresence);

const TAIL_ICON = '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M32 24C25.6 16.8 16.8 13.9 8 15c3.2 10.7 11.2 18.4 20.3 20l1.6 14.4"/><path d="M32 24c6.4-7.2 15.2-10.1 24-9-3.2 10.7-11.2 18.4-20.3 20l-1.6 14.4"/><path d="M9.3 56c7.5-4 15.2-4 22.7 0s15.2 4 22.7 0"/></svg>';

class AiTutorWhale extends HTMLElement {
  static get observedAttributes() { return ['pose', 'mood', 'lang', 'framing']; }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${STYLE}</style><div class="stage"><div class="fallback" role="status">${TAIL_ICON}<strong></strong><span></span></div></div><span id="whale-help" class="sr-only"></span>`;
    this._stage = this.shadowRoot.querySelector('.stage');
    this._fallback = this.shadowRoot.querySelector('.fallback');
    this._pose = new CompanionPose();
    this._mood = 'idle';
    this._disposed = true;
    this._visible = true;
    this._frame = 0;
    this._lastFrame = 0;
    this._listeners = [];
    this._gestureUntil = 0;
    this._boundTick = timestamp => this._tick(timestamp);
  }

  connectedCallback() {
    if (!this._disposed) return;
    this._disposed = false;
    this._visible = true;
    this._contextLost = false;
    this._motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this._reducedMotion = this._motionQuery.matches;
    this._listen(this._motionQuery, 'change', () => {
      this._reducedMotion = this._motionQuery.matches;
      if (this._reducedMotion) this._settle();
      this._lastFrame = 0;
      this._requestFrame();
    });
    this._listen(document, 'visibilitychange', () => this._updateVisibility());
    this._listen(document, 'ai-tutor-xr-presence', () => this._updateVisibility());
    this._readLanguage();
    this._readPose(this.getAttribute('pose'));
    this._readMood(this.getAttribute('mood'));
    this._setStatus('loading');
    try {
      this._canvas = this._createCanvas();
      this._engine = this._createEngine(this._canvas);
    } catch (error) {
      this._fail('webgl-unavailable', error);
      return;
    }
    this._stage.prepend(this._canvas);
    this._bindInteraction();
    this._resizeObserver = new ResizeObserver(() => { this._applyFraming(); this._requestFrame(); });
    this._resizeObserver.observe(this);
    this._intersectionObserver = new IntersectionObserver(entries => {
      this._visible = entries[0]?.isIntersecting ?? true;
      this._updateVisibility();
    }, { threshold: 0 });
    this._intersectionObserver.observe(this);
    const request = new AbortController();
    this._request = request;
    this._loadAssets(request.signal).then(assets => {
      if (request.signal.aborted || this._request !== request) return;
      this._request = null;
      this._assets = assets;
      this._install();
    }, error => {
      if (request.signal.aborted || this._request !== request) return;
      this._request = null;
      this._fail('companion-asset-unavailable', error);
    });
  }

  disconnectedCallback() {
    if (this._disposed) return;
    this._disposed = true;
    this._request?.abort();
    this._request = null;
    cancelAnimationFrame(this._frame);
    this._frame = 0;
    this._resizeObserver?.disconnect();
    this._intersectionObserver?.disconnect();
    this._resizeObserver = null;
    this._intersectionObserver = null;
    for (const remove of this._listeners.splice(0)) remove();
    this._motionQuery = null;
    this._engine?.dispose();
    this._engine = null;
    this._rig = null;
    this._canvas?.remove();
    this._canvas = null;
    this._assets = null;
    this._lastFrame = 0;
    this._gestureUntil = 0;
    this.dataset.gesture = 'rest';
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue) return;
    if (name === 'pose') this._readPose(newValue);
    if (name === 'mood') this._readMood(newValue);
    if (name === 'lang') this._readLanguage();
    if (name === 'framing') this._applyFraming();
    this._requestFrame();
  }

  resetView() {
    this._rig?.resetGaze();
    this._applyFraming();
    this._requestFrame();
  }

  greet() {
    if (this._disposed || !this._rig || this._contextLost || this._reducedMotion || document.hidden || !this._visible) return;
    this._rig.greet();
    this._gestureUntil = performance.now() + GREETING_SECONDS * 1000;
    this.dataset.gesture = 'hello';
    this._requestFrame();
  }

  getPoseSnapshot() {
    const head = this._rig?.hardwareHead() ?? { x: 0, y: 0 };
    return {
      accepted: { ...this._pose.accepted }, incoming: { ...this._pose.incoming },
      rendered: { yaw_deg: this._pose.head.yaw, pitch_deg: this._pose.head.pitch },
      rig: { head_x: head.x, head_y: head.y },
      mood: this._mood, character: 'whale', gesture: this.dataset.gesture ?? 'rest',
      gaze: this._rig ? { x: this._rig.state.gazeX, y: this._rig.state.gazeY } : { x: 0, y: 0 },
      renderer: this.dataset.renderState ?? 'pending',
    };
  }

  // Test seams: the browser builds a real canvas and WebGL2 engine.
  _createCanvas() { return document.createElement('canvas'); }
  _createEngine(canvas) { return new WhaleEngine(canvas); }

  // A mount that is replaced before loading finishes simply ignores the result.
  _loadAssets() { return loadCharacter(); }

  _install() {
    const { manifest, images } = this._assets;
    manifest.layers.forEach((layer, index) => this._engine.addLayer(layer, images[index], manifest.canvasW, manifest.canvasH));
    if (this._rig) this._rig.engine = this._engine;
    else {
      this._rig = new WhaleRig(this._engine, manifest);
      this._rig.setMood(this._mood);
      this._rig.settle();
    }
    this._rig.setHardwareHead(this._pose.head.yaw, this._pose.head.pitch);
    this._applyFraming();
    this._setStatus('ready');
    this._fallback.hidden = true;
    this.dispatchEvent(new CustomEvent('ready', { bubbles: true, composed: true,
      detail: { renderer: 'live2d-webgl2', character: 'whale', parts: manifest.layers.length, pose: this.getPoseSnapshot() } }));
    this._lastFrame = 0;
    this._requestFrame();
  }

  _bindInteraction() {
    const canvas = this._canvas;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-describedby', 'whale-help');
    this._readLanguage();
    let press = null;
    this._listen(canvas, 'pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() };
    });
    this._listen(canvas, 'pointermove', event => {
      if (press && press.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) press = null;
      if (this._reducedMotion || !this._rig || event.pointerType === 'touch') return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      this._rig.setPointerGaze(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2);
      this._requestFrame();
    });
    this._listen(canvas, 'pointerleave', () => {
      this._rig?.setPointerGaze(null, null);
      this._requestFrame();
    });
    this._listen(canvas, 'pointercancel', () => { press = null; });
    this._listen(canvas, 'pointerup', event => {
      const tap = press && press.id === event.pointerId && performance.now() - press.at < 700;
      press = null;
      if (tap) this.greet();
    });
    this._listen(canvas, 'keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.greet();
      } else if (event.key === 'Home') {
        event.preventDefault();
        this.resetView();
      }
    });
    this._listen(canvas, 'webglcontextlost', event => {
      event.preventDefault();
      this._contextLost = true;
      cancelAnimationFrame(this._frame);
      this._frame = 0;
      this._setStatus('lost');
    });
    this._listen(canvas, 'webglcontextrestored', () => {
      this._contextLost = false;
      try {
        this._engine?.dispose({ loseContext: false });
        this._engine = this._createEngine(canvas);
        if (this._assets) this._install();
      } catch (error) {
        this._fail('webgl-unavailable', error);
      }
    });
  }

  _listen(target, name, handler, options) {
    target.addEventListener(name, handler, options);
    this._listeners.push(() => target.removeEventListener(name, handler, options));
  }

  _readPose(value) {
    const result = this._pose.read(value);
    if (!result) return;
    if (result.error) {
      this.dispatchEvent(new CustomEvent('error', { bubbles: true, composed: true,
        detail: { code: 'invalid-pose', message: result.error, fatal: false } }));
      return;
    }
    this.dataset.poseSource = result.source;
    this.dataset.poseHeld = String(result.held);
    this._rig?.setHardwareHead(this._pose.head.yaw, this._pose.head.pitch);
  }

  _readMood(value) {
    this._mood = MOODS.has(value) ? value : 'idle';
    this.dataset.mood = this._mood;
    this._rig?.setMood(this._mood);
    if (this._reducedMotion) this._rig?.settle();
  }

  _readLanguage() {
    const copy = COPY[this.getAttribute('lang') === 'en' ? 'en' : 'zh'];
    this.shadowRoot.querySelector('#whale-help').textContent = copy.help;
    this._canvas?.setAttribute('aria-label', copy.label);
    this._setStatus(this.dataset.renderState ?? 'pending');
  }

  _setStatus(state) {
    this.dataset.renderState = state;
    const copy = COPY[this.getAttribute('lang') === 'en' ? 'en' : 'zh'];
    const [title, detail] = state === 'error' ? copy.error : copy.loading;
    this._fallback.querySelector('strong').textContent = title;
    this._fallback.querySelector('span').textContent = detail;
    // A lost context shows the loading card until the browser restores it.
    if (state === 'loading' || state === 'lost' || state === 'error') this._fallback.hidden = false;
  }

  _fail(code, error) {
    this._setStatus('error');
    this.dispatchEvent(new CustomEvent('error', { bubbles: true, composed: true,
      detail: { code, fatal: true, message: error instanceof Error ? error.message : String(error) } }));
  }

  _applyFraming() {
    if (!this._engine || !this._canvas) return;
    const box = FRAMES[this.getAttribute('framing')] ?? FRAMES.stage;
    const width = this._canvas.clientWidth || this.getBoundingClientRect().width;
    const height = this._canvas.clientHeight || this.getBoundingClientRect().height;
    Object.assign(this._engine, frameBox(box, width / Math.max(1, height)));
  }

  _settle() {
    this._rig?.settle();
    this._gestureUntil = 0;
    this.dataset.gesture = 'rest';
  }

  _updateVisibility() {
    if (document.hidden || !this._visible || xrPresenting()) {
      cancelAnimationFrame(this._frame);
      this._frame = 0;
      return;
    }
    this._lastFrame = 0;
    this._requestFrame();
  }

  _requestFrame() {
    if (this._disposed || this._contextLost || !this._rig || this._frame || document.hidden || !this._visible || xrPresenting()) return;
    this._frame = requestAnimationFrame(this._boundTick);
  }

  _tick(timestamp) {
    this._frame = 0;
    if (this._disposed || this._contextLost || !this._rig || document.hidden || !this._visible || xrPresenting()) return;
    if (this._reducedMotion) {
      // One settled frame per change; no idle drift, physics, blinking or talking.
      this._rig.step(0, { still: true });
      return;
    }
    const calm = this._mood === 'idle' && !this._gestureUntil && !this._rig.pointer;
    if (calm && this._lastFrame && timestamp - this._lastFrame < 31) {
      // Idle breathing and hair drift read smoothly at ~30 fps and save power.
      this._frame = requestAnimationFrame(this._boundTick);
      return;
    }
    const dt = this._lastFrame ? Math.min(Math.max((timestamp - this._lastFrame) / 1000, 0.001), 0.05) : 1 / 60;
    this._lastFrame = timestamp;
    this._rig.step(dt);
    if (this._gestureUntil && performance.now() >= this._gestureUntil) {
      this._gestureUntil = 0;
      this.dataset.gesture = 'rest';
    }
    this._frame = requestAnimationFrame(this._boundTick);
  }
}

if (!customElements.get('ai-tutor-whale')) customElements.define('ai-tutor-whale', AiTutorWhale);
