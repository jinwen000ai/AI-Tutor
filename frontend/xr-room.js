/**
 * <ai-tutor-xr-room lang="zh" state='{ ... }'></ai-tutor-xr-room>
 *
 * Bridge between the Rust app and the immersive companion room (WebXR on a
 * headset browser such as PICO or Quest). The element draws nothing on the
 * page. The app renders it on the voice page and:
 *
 * - calls support() to learn whether VR / passthrough MR can start here;
 * - calls enter('vr' | 'ar') from a click (WebXR needs that user gesture);
 * - keeps `state` current: a JSON snapshot of the voice page (mood, status,
 *   draft, review, which actions the app would accept now);
 * - listens for `xr-action` (detail.action: talk-start, talk-end, send,
 *   clear, confirm, redo, adopt, discard, stop, and for the shared web page
 *   web-back, web-forward, web-reload, web-stop, web-close, web-search,
 *   web-fill) and runs the same messages as the 2D buttons, so recording,
 *   review, stop and page rules stay the app's;
 * - listens for `xr-presence` (detail.presence: off, starting, visible,
 *   blurred, hidden; detail.error on failure).
 *
 * While a session is open, <html data-xr-presence> holds the presence and
 * `ai-tutor-xr-presence` fires on document. window.aiTutorXr.requestFrame()
 * runs a callback after the next frame drawn in the headset; the app uses it
 * instead of requestAnimationFrame to confirm that streamed text was shown.
 *
 * The room mirrors the reply and live caption that the page itself
 * displays; it never calls the backend's API, never opens the microphone by
 * itself, and never moves the camera. The one exception is the shared web
 * page's stream (web-stream.js), which carries the page picture in and the
 * child's clicks and scrolling out, and accepts nothing else.
 */
import { loadCharacter } from './whale-companion.js';

const SESSION_MODES = Object.freeze({ vr: 'immersive-vr', ar: 'immersive-ar' });
const OPTIONAL_FEATURES = Object.freeze(['local-floor', 'hand-tracking']);
const ACTIONS = new Set([
  'talk-start', 'talk-end', 'send', 'clear', 'confirm', 'redo', 'adopt', 'discard', 'stop',
  'web-back', 'web-forward', 'web-reload', 'web-stop', 'web-close', 'web-search', 'web-fill',
]);
const HEADSET_BROWSER = /PicoBrowser|PICO|Pico Neo|OculusBrowser|Quest|Wolvic| VR Safari\//i;

/** What this browser can open; `secure` false means WebXR is unavailable over this address. */
export async function xrSupport(nav = globalThis.navigator, scope = globalThis) {
  const secure = scope?.isSecureContext === true;
  const headset = HEADSET_BROWSER.test(nav?.userAgent ?? '');
  const xr = nav?.xr;
  if (!xr?.isSessionSupported) return { vr: false, ar: false, secure, headset };
  const check = async mode => {
    try { return (await xr.isSessionSupported(mode)) === true; } catch { return false; }
  };
  const [vr, ar] = await Promise.all([check(SESSION_MODES.vr), check(SESSION_MODES.ar)]);
  return { vr, ar, secure, headset };
}

/** Parses the state attribute; anything malformed reads as "no session". */
export function parseState(value) {
  if (!value) return {};
  try {
    const state = JSON.parse(value);
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

/** Reads the reply and live caption that the voice page currently displays. */
export function readMirror(root = globalThis.document) {
  const reply = root?.querySelector?.('.voice-subtitles .message-bubble')
    ?? root?.querySelector?.('.voice-subtitles .voice-caption-content');
  const heard = root?.querySelector?.('.voice-live-caption .live-transcript-text');
  return {
    reply: reply?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    heard: heard?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  };
}

// Paint callbacks from the app. They run after a drawn headset frame, or,
// once the session has ended, on the page's next animation frame.
const paint = { next: 1, pending: new Map() };
let activeRoom = null;

function requestXrFrame(callback) {
  if (typeof callback !== 'function' || !activeRoom?._scene) return 0;
  const id = paint.next++;
  paint.pending.set(id, { callback, raf: 0 });
  return id;
}

function cancelXrFrame(id) {
  const entry = paint.pending.get(id);
  if (entry?.raf) cancelAnimationFrame(entry.raf);
  paint.pending.delete(id);
}

function flushXrFrames() {
  const now = performance.now();
  // Only requests made before this frame; a callback may cancel later ones.
  for (const id of [...paint.pending.keys()]) {
    const entry = paint.pending.get(id);
    if (!entry || entry.raf) continue;
    paint.pending.delete(id);
    try { entry.callback(now); } catch (error) { console.error(error); }
  }
}

function handOffXrFrames() {
  for (const [id, entry] of paint.pending) {
    if (entry.raf) continue;
    entry.raf = requestAnimationFrame(now => {
      paint.pending.delete(id);
      entry.callback(now);
    });
  }
}

/** Resolves to { vr, ar, secure, headset }; on a headset it also warms the room module. */
async function supportXr() {
  const result = await xrSupport();
  if ((result.vr || result.ar) && result.headset) import('./xr-scene.js').catch(() => {});
  return result;
}

if (!globalThis.aiTutorXr) {
  Object.defineProperty(globalThis, 'aiTutorXr', {
    value: Object.freeze({
      support: supportXr,
      requestFrame: requestXrFrame,
      cancelFrame: cancelXrFrame,
      get presenting() { return Boolean(activeRoom?._scene); },
    }),
  });
}

class AiTutorXrRoom extends HTMLElement {
  static get observedAttributes() { return ['state']; }

  constructor() {
    super();
    this._state = {};
    this._scene = null;
    this._entering = false;
    this._presence = 'off';
    this._mirror = { reply: '', heard: '' };
    this._observer = null;
  }

  connectedCallback() {
    this.hidden = true;
    this._state = parseState(this.getAttribute('state'));
  }

  disconnectedCallback() {
    this.exit();
  }

  attributeChangedCallback(name, oldValue, value) {
    if (name === 'state' && oldValue !== value) this._state = parseState(value);
  }

  get presence() { return this._presence; }

  /** Resolves to { vr, ar, secure, headset }. */
  support() {
    return supportXr();
  }

  /**
   * Opens the room. Call it straight from a click: the session request has
   * to start inside that user gesture. Resolves true once the room is shown
   * and false otherwise; a failure also arrives as presence 'off' with an
   * error, so callers need not handle the promise.
   */
  enter(mode = 'vr') {
    if (this._entering || this._scene) return Promise.resolve(false);
    const roomMode = mode === 'ar' ? 'ar' : 'vr';
    const xr = navigator.xr;
    if (!xr?.requestSession) {
      this._setPresence('off', roomMode, new Error('WebXR is not available here'));
      return Promise.resolve(false);
    }
    const request = xr.requestSession(SESSION_MODES[roomMode], { optionalFeatures: [...OPTIONAL_FEATURES] });
    this._entering = true;
    this._setPresence('starting', roomMode);
    return this._open(request, roomMode).finally(() => { this._entering = false; });
  }

  exit() {
    this._scene?.end();
  }

  async _open(request, mode) {
    let session = null;
    try {
      session = await request;
      const [{ XrScene }, character] = await Promise.all([import('./xr-scene.js'), loadCharacter()]);
      const scene = new XrScene({
        mode,
        lang: this.getAttribute('lang'),
        character,
        reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
        getState: () => this._state,
        getMirror: () => this._mirror,
        onAction: action => this._action(action),
        onPresence: presence => this._setPresence(presence, mode),
        onAfterFrame: flushXrFrames,
      });
      this._scene = scene;
      activeRoom = this;
      this._startMirror();
      session.addEventListener('end', () => this._closed(mode), { once: true });
      await scene.start(session);
      return true;
    } catch (error) {
      console.error(error);
      this._closed(mode, error);
      session?.end().catch(() => {});
      return false;
    }
  }

  _closed(mode, error = null) {
    const scene = this._scene;
    this._scene = null;
    if (activeRoom === this) activeRoom = null;
    this._observer?.disconnect();
    this._observer = null;
    handOffXrFrames();
    scene?.dispose();
    if (this._presence !== 'off' || error) this._setPresence('off', mode, error);
  }

  _action(action) {
    if (!ACTIONS.has(action)) return;
    this.dispatchEvent(new CustomEvent('xr-action', { bubbles: true, composed: true, detail: { action } }));
  }

  _startMirror() {
    const read = () => { this._mirror = readMirror(document); };
    read();
    this._observer = new MutationObserver(read);
    this._observer.observe(document.getElementById('root') ?? document.body, { subtree: true, childList: true, characterData: true });
  }

  _setPresence(presence, mode, error = null) {
    this._presence = presence;
    const root = document.documentElement;
    if (presence === 'off') delete root.dataset.xrPresence;
    else root.dataset.xrPresence = presence;
    const detail = { presence, mode, error: error ? String(error.message ?? error) : '' };
    this.dispatchEvent(new CustomEvent('xr-presence', { bubbles: true, composed: true, detail }));
    document.dispatchEvent(new CustomEvent('ai-tutor-xr-presence', { detail }));
  }
}

if (!customElements.get('ai-tutor-xr-room')) customElements.define('ai-tutor-xr-room', AiTutorXrRoom);
