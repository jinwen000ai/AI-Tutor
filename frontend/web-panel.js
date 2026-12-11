/**
 * <ai-tutor-web-panel lang="zh" state='{…}' busy="" error=""></ai-tutor-web-panel>
 *
 * The shared web page on the voice page: Xiao Lan and the child look at the
 * same page together. The picture, and the child's clicks, scrolls and typing
 * (including input methods), travel over the shared stream (web-stream.js).
 *
 * Toolbar actions are asked of the app with a bubbling `web-action` event
 * (detail: { action: 'open' | 'back' | 'forward' | 'reload' | 'stop' | 'close',
 * input? }); the app calls the backend, shows errors and keeps its own rules.
 * `state` is the page status from /api/state, used until the stream reports
 * a newer one; `busy` names the action the app is waiting for; `error` is
 * the app's last message about the page.
 */
import { KEYS, sharedWebStream } from './web-stream.js';

export const VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const NOTICE_MS = 5000;
const TAP_SLOP_PX = 10;

export const WEB_COPY = Object.freeze({
  zh: {
    region: '一起看的网页', view: '网页画面', back: '后退', forward: '前进', reload: '刷新', stop: '停止载入',
    address: '搜索或输入网址', go: '打开', close: '关闭网页',
    reader: '小澜看得到这一页',
    readerHint: '小澜会读到这一页屏幕上的文字（看不到图片和视频），好和你一起聊；这些文字会随对话发给教学模型。',
    opening: '正在打开网页…', loading: '正在载入画面…', connecting: '正在连接网页画面…',
    reopen: '重新打开', closed: '网页已关闭',
  },
  en: {
    region: 'Shared web page', view: 'Web page', back: 'Back', forward: 'Forward', reload: 'Reload', stop: 'Stop loading',
    address: 'Search or type an address', go: 'Open', close: 'Close the page',
    reader: 'Xiao Lan can read this page',
    readerHint: 'Xiao Lan reads the text on screen (not pictures or video) to talk about it with you; that text is sent to the teaching model with the conversation.',
    opening: 'Opening the page…', loading: 'Loading the picture…', connecting: 'Connecting to the page…',
    reopen: 'Open again', closed: 'The page is closed',
  },
});

const ICONS = Object.freeze({
  back: 'M15 18l-6-6 6-6',
  forward: 'M9 18l6-6-6-6',
  reload: 'M20 8a8 8 0 1 0 0 8 M20 3v5h-5',
  stop: 'M6 6l12 12 M18 6L6 18',
  close: 'M6 6l12 12 M18 6L6 18',
  search: 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14z M20 20l-4-4',
  lock: 'M6 11h12v10H6z M8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2a15 15 0 0 1 0 20 M12 2a15 15 0 0 0 0 20',
});
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;

/** The address as the toolbar shows it: no scheme, no lone trailing slash. */
export function displayUrl(url) {
  const text = typeof url === 'string' ? url.trim() : '';
  if (!/^https?:\/\//i.test(text)) return '';
  return text.replace(/^https?:\/\//i, '').replace(/^([^/?#]+)\/$/, '$1');
}

/**
 * What covers the picture, if anything: null, or { kind, text, retry }.
 * The cover never hides a page that is showing, except for an error.
 */
export function coverFor({ state, busy = '', hasFrame = false, connected = false, lang = 'zh' }) {
  const copy = WEB_COPY[lang === 'en' ? 'en' : 'zh'];
  const phase = state?.state ?? 'off';
  if (phase === 'error') return { kind: 'error', text: state?.error || copy.closed, retry: true };
  if (busy === 'open' && !hasFrame) return { kind: 'busy', text: copy.opening, retry: false };
  if (phase === 'starting') return { kind: 'busy', text: copy.opening, retry: false };
  if (phase === 'off') return busy ? { kind: 'busy', text: copy.opening, retry: false } : { kind: 'idle', text: copy.closed, retry: true };
  if (hasFrame) return null;
  return { kind: 'busy', text: connected ? copy.loading : copy.connecting, retry: false };
}

function parseState(value) {
  if (!value) return null;
  try {
    const state = JSON.parse(value);
    return state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

const STYLE = `
:host { display: block; min-width: 0; container: web-panel / inline-size; color: var(--ink, #111f45); font-family: var(--font-body, system-ui, sans-serif); }
* { box-sizing: border-box; }
.panel {
  display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden;
  border-radius: var(--radius-xl, 28px);
  background: var(--glass-strong, rgba(255,255,255,.78));
  -webkit-backdrop-filter: blur(var(--blur-m, 22px)) saturate(1.4); backdrop-filter: blur(var(--blur-m, 22px)) saturate(1.4);
  box-shadow: var(--rim, inset 0 0 0 1px rgba(255,255,255,.7)), var(--shadow-2, 0 24px 60px -24px rgba(17,31,69,.35));
}
.toolbar { display: flex; align-items: center; gap: 6px; padding: 10px 10px 8px 12px; }
button { font: inherit; color: inherit; }
.tool {
  flex: none; display: inline-grid; place-items: center; width: 38px; height: 38px; padding: 0; border: 0; border-radius: 999px;
  background: transparent; color: var(--navy-800, #1a2b5c); cursor: pointer;
  transition: background .18s var(--ease, ease), color .18s var(--ease, ease), transform .18s var(--ease, ease);
}
.tool svg { width: 20px; height: 20px; }
.tool:hover:not(:disabled) { background: var(--fill-hover, rgba(17,31,69,.07)); }
.tool:active:not(:disabled) { transform: scale(.94); background: var(--fill-active, rgba(17,31,69,.11)); }
.tool:disabled { color: var(--ink-4, #8a94ab); opacity: .55; cursor: default; }
.tool:focus-visible, .address:focus-within, .retry:focus-visible, .view:focus-within { outline: 2px solid var(--blue-600, #2b56c4); outline-offset: 2px; }
.address {
  flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 8px; height: 40px; margin: 0 4px; padding: 0 6px 0 14px;
  border-radius: 999px; background: rgba(255,255,255,.72);
  box-shadow: inset 0 0 0 1px var(--hairline, rgba(17,31,69,.12)), 0 1px 2px rgba(17,31,69,.05);
}
.address svg { flex: none; width: 17px; height: 17px; color: var(--ink-3, #5d6984); }
.address.is-secure svg { color: var(--sage-600, #2b7a68); }
.address input {
  flex: 1 1 auto; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent;
  font: 500 15px/1 var(--font-body, system-ui, sans-serif); color: var(--ink, #111f45); text-overflow: ellipsis;
}
.address input::placeholder { color: var(--ink-4, #8a94ab); }
.go {
  flex: none; height: 30px; padding: 0 14px; border: 0; border-radius: 999px; cursor: pointer;
  background: var(--btn-navy, #1a2b5c); color: #fff; font-weight: 650; font-size: 13.5px;
}
.go:hover { background: var(--btn-navy-hover, #24376f); }
.address:not(:focus-within) .go { display: none; }
.reader {
  position: relative; flex: none; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px 0 10px; border-radius: 999px;
  background: var(--sage-100, #e6f3ee); color: var(--sage-600, #2b7a68); font-size: 13px; font-weight: 650; white-space: nowrap; cursor: help;
}
.reader svg { width: 16px; height: 16px; }
.reader[hidden] { display: none; }
.close { margin-left: 2px; }
.close:hover:not(:disabled) { background: var(--rose-100, #fbedf0); color: var(--rose-600, #b8304e); }
/* The view is a size container so the picture keeps the page's shape: the
   canvas is exactly the page, and pointer fractions map onto it directly. */
.view {
  position: relative; flex: 1 1 auto; min-height: 0; margin: 0 10px 10px; border-radius: calc(var(--radius-xl, 28px) - 10px);
  overflow: hidden; background: rgba(236,242,249,.72); box-shadow: inset 0 0 0 1px var(--hairline, rgba(17,31,69,.12));
  container-type: size; display: grid; place-items: center; touch-action: none; user-select: none; -webkit-user-select: none;
}
canvas {
  display: block; width: min(100cqw, 160cqh); height: min(100cqh, 62.5cqw); background: #fff; cursor: default;
  box-shadow: 0 0 0 1px var(--hairline, rgba(17,31,69,.12));
}
.progress { position: absolute; inset: 0 0 auto 0; height: 3px; overflow: hidden; }
.progress::after {
  content: ""; position: absolute; inset: 0 auto 0 0; width: 36%; border-radius: 3px;
  background: linear-gradient(90deg, transparent, var(--blue-600, #2b56c4), transparent);
  animation: slide 1.2s var(--ease, ease) infinite;
}
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(290%); } }
.cover {
  position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 12px; padding: 24px; text-align: center;
  background: linear-gradient(180deg, rgba(248,250,253,.94), rgba(241,245,250,.96)); color: var(--ink-2, #3b4a6b); font-size: 15px;
}
.cover svg.mark { width: 38px; height: 38px; color: var(--blue-600, #2b56c4); }
.cover.is-busy svg.mark { animation: breathe 1.8s var(--ease, ease) infinite; }
.cover.is-error { color: var(--rose-600, #b8304e); }
.cover.is-error svg.mark { color: var(--rose-600, #b8304e); }
@keyframes breathe { 50% { opacity: .45; transform: scale(.92); } }
.retry {
  height: 40px; padding: 0 20px; border: 0; border-radius: 999px; cursor: pointer;
  background: var(--btn-navy, #1a2b5c); color: #fff; font-weight: 650; font-size: 14px;
  box-shadow: var(--btn-navy-glow, 0 8px 20px -10px rgba(17,31,69,.6));
}
.notice {
  position: absolute; left: 50%; bottom: 16px; max-width: min(88%, 560px); transform: translateX(-50%);
  padding: 10px 16px; border-radius: 16px; background: rgba(17,31,69,.86); color: #fff; font-size: 14px; line-height: 1.45;
  box-shadow: 0 12px 30px -12px rgba(11,21,51,.55); pointer-events: none;
}
.notice.is-error { background: rgba(184,48,78,.92); }
.ime { position: absolute; left: 0; top: 0; width: 2px; height: 2px; padding: 0; border: 0; opacity: 0; resize: none; overflow: hidden; pointer-events: none; }
[hidden] { display: none !important; }
/* A narrower panel keeps the address readable: the reader badge keeps its
   eye (and its words for screen readers) until the address takes a row of
   its own, which leaves room for the words again. */
@container web-panel (min-width: 481px) and (max-width: 860px) {
  .reader { padding: 0 9px; }
  .reader > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
}
@container web-panel (max-width: 480px) {
  .toolbar { flex-wrap: wrap; row-gap: 8px; }
  .address { order: 5; flex-basis: 100%; margin: 0; }
  .reader { margin-left: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .progress::after, .cover.is-busy svg.mark { animation: none; }
}
`;

class AiTutorWebPanel extends HTMLElement {
  static get observedAttributes() { return ['state', 'busy', 'error', 'lang']; }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._attrState = null;
    this._stream = null;
    this._release = null;
    this._raf = 0;
    this._noticeTimer = 0;
    this._noticeId = null;
    this._shownError = '';
    this._touch = null;
    this._mousePressed = false;
    this._listeners = [];
  }

  connectedCallback() {
    if (this._release) return;
    this._render();
    this._attrState = parseState(this.getAttribute('state'));
    this._stream = sharedWebStream();
    this._release = this._stream.acquire(this);
    this._listen(this._stream, 'state', () => this._update());
    this._listen(this._stream, 'frame', () => this._requestDraw());
    this._update();
    this._requestDraw();
  }

  disconnectedCallback() {
    for (const [target, type, handler, options] of this._listeners) target.removeEventListener(type, handler, options);
    this._listeners = [];
    this._release?.();
    this._release = null;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    clearTimeout(this._noticeTimer);
  }

  attributeChangedCallback(name, oldValue, value) {
    if (oldValue === value) return;
    if (name === 'state') this._attrState = parseState(value);
    if (name === 'lang' && this._els) this._render();
    if (this._els) this._update();
  }

  get _lang() { return this.getAttribute('lang') === 'en' ? 'en' : 'zh'; }
  get _copy() { return WEB_COPY[this._lang]; }

  /** The newest status: the stream's while connected, else the app's. */
  get pageState() {
    return this._stream?.state ?? this._attrState;
  }

  _listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this._listeners.push([target, type, handler, options]);
  }

  _render() {
    const copy = this._copy;
    // Re-rendering for a language change keeps the stream and listeners.
    for (const [target, type, handler, options] of this._listeners.filter(([target]) => target !== this._stream)) {
      target.removeEventListener(type, handler, options);
    }
    this._listeners = this._listeners.filter(([target]) => target === this._stream);
    this.shadowRoot.innerHTML = `<style>${STYLE}</style>
      <section class="panel" role="region" aria-label="${copy.region}">
        <div class="toolbar">
          <button class="tool" data-action="back" aria-label="${copy.back}" title="${copy.back}">${icon('back')}</button>
          <button class="tool" data-action="forward" aria-label="${copy.forward}" title="${copy.forward}">${icon('forward')}</button>
          <button class="tool" data-action="reload" aria-label="${copy.reload}" title="${copy.reload}">${icon('reload')}</button>
          <form class="address" role="search">${icon('search')}<input type="text" name="q" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" maxlength="2048" aria-label="${copy.address}" placeholder="${copy.address}"><button class="go" type="submit">${copy.go}</button></form>
          <span class="reader" role="note" title="${copy.readerHint}" hidden>${icon('eye')}<span>${copy.reader}</span></span>
          <button class="tool close" data-action="close" aria-label="${copy.close}" title="${copy.close}">${icon('close')}</button>
        </div>
        <div class="view" tabindex="-1">
          <canvas width="${VIEWPORT.width}" height="${VIEWPORT.height}" role="img" aria-label="${copy.view}"></canvas>
          <div class="progress" hidden></div>
          <div class="cover" hidden>${icon('globe').replace('<svg', '<svg class="mark"')}<strong></strong><button class="retry" type="button" hidden>${copy.reopen}</button></div>
          <div class="notice" role="status" hidden></div>
          <textarea class="ime" tabindex="-1" aria-hidden="true" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
        </div>
      </section>`;
    const $ = selector => this.shadowRoot.querySelector(selector);
    this._els = {
      back: $('[data-action="back"]'), forward: $('[data-action="forward"]'), reload: $('[data-action="reload"]'),
      close: $('[data-action="close"]'), form: $('.address'), input: $('.address input'), reader: $('.reader'),
      view: $('.view'), canvas: $('canvas'), progress: $('.progress'), cover: $('.cover'),
      coverText: $('.cover strong'), retry: $('.retry'), notice: $('.notice'), ime: $('.ime'),
    };
    this._ctx = this._els.canvas.getContext('2d', { alpha: false });
    const { view, canvas, ime, input, form } = this._els;
    for (const button of this.shadowRoot.querySelectorAll('.tool')) {
      this._listen(button, 'click', () => this._toolbar(button.dataset.action));
    }
    this._listen(this._els.retry, 'click', () => this._action('open'));
    this._listen(form, 'submit', event => {
      event.preventDefault();
      const words = input.value.trim();
      if (words) {
        this._action('open', words);
        input.blur();
      }
    });
    this._listen(input, 'focus', () => input.select());
    this._listen(input, 'blur', () => this._update());
    this._listen(input, 'keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        input.blur();
      }
    });
    this._listen(canvas, 'pointerdown', event => this._pointerDown(event));
    this._listen(canvas, 'pointermove', event => this._pointerMove(event));
    this._listen(canvas, 'pointerup', event => this._pointerUp(event));
    this._listen(canvas, 'pointercancel', event => this._pointerUp(event, true));
    this._listen(canvas, 'contextmenu', event => event.preventDefault());
    this._listen(view, 'wheel', event => this._wheel(event), { passive: false });
    this._listen(ime, 'keydown', event => this._key(event));
    this._listen(ime, 'input', event => { if (!event.isComposing) this._typed(); });
    this._listen(ime, 'compositionend', () => this._typed());
    this._drawn = false;
    this._requestDraw();
  }

  _action(action, input) {
    const detail = input === undefined ? { action } : { action, input };
    this.dispatchEvent(new CustomEvent('web-action', { bubbles: true, composed: true, detail }));
  }

  _toolbar(action) {
    if (action === 'reload' && this.pageState?.loading) action = 'stop';
    this._action(action);
  }

  _fraction(event) {
    const rect = this._els.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
      scale: VIEWPORT.width / rect.width,
    };
  }

  _ready() {
    return this.pageState?.state === 'ready' && this._stream?.connected;
  }

  _pointerDown(event) {
    if (!event.isPrimary || !this._ready()) return;
    const point = this._fraction(event);
    if (!point) return;
    event.preventDefault();
    this._focusPage(event);
    this._els.canvas.setPointerCapture?.(event.pointerId);
    if (event.pointerType === 'touch') {
      // A tap clicks; a drag scrolls, as on a tablet.
      this._touch = { id: event.pointerId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, dragging: false };
      return;
    }
    if (event.button !== 0) return;
    this._mousePressed = true;
    this._stream.pointer('down', point.x, point.y);
  }

  _pointerMove(event) {
    if (!event.isPrimary || !this._ready()) return;
    const point = this._fraction(event);
    if (!point) return;
    const touch = this._touch;
    if (touch && touch.id === event.pointerId) {
      if (!touch.dragging && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > TAP_SLOP_PX) touch.dragging = true;
      if (touch.dragging) {
        this._stream.wheel(point.x, point.y, (touch.lastX - event.clientX) * point.scale, (touch.lastY - event.clientY) * point.scale);
        touch.lastX = event.clientX;
        touch.lastY = event.clientY;
      }
      return;
    }
    this._stream.pointer('move', point.x, point.y);
  }

  _pointerUp(event, cancelled = false) {
    if (!event.isPrimary) return;
    const point = this._fraction(event);
    const touch = this._touch;
    if (touch && touch.id === event.pointerId) {
      this._touch = null;
      if (!cancelled && !touch.dragging && point && this._ready()) {
        this._stream.pointer('down', point.x, point.y);
        this._stream.pointer('up', point.x, point.y);
      }
      return;
    }
    if (!this._mousePressed) return;
    this._mousePressed = false;
    if (point) this._stream.pointer('up', point.x, point.y);
  }

  _wheel(event) {
    if (!this._ready()) return;
    const point = this._fraction(event);
    if (!point) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? VIEWPORT.height : point.scale;
    this._stream.wheel(point.x, point.y, event.deltaX * unit, event.deltaY * unit);
  }

  /** Typing goes to the page from a hidden field placed where the child clicked, so an input method's window appears there. */
  _focusPage(event) {
    const { ime, view } = this._els;
    const rect = view.getBoundingClientRect();
    ime.style.left = `${Math.max(0, Math.min(rect.width - 4, event.clientX - rect.left))}px`;
    ime.style.top = `${Math.max(0, Math.min(rect.height - 4, event.clientY - rect.top))}px`;
    ime.focus({ preventScroll: true });
  }

  _key(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // Shift+Tab leaves the page, so the keyboard is never trapped here.
    if (event.key === 'Tab' && event.shiftKey) return;
    if (KEYS.has(event.key)) {
      event.preventDefault();
      if (this._ready()) this._stream.key(event.key);
    }
  }

  _typed() {
    const { ime } = this._els;
    const text = ime.value;
    ime.value = '';
    if (text && this._ready()) this._stream.type(text);
  }

  _requestDraw() {
    if (!this._raf && this._els) this._raf = requestAnimationFrame(() => this._draw());
  }

  _draw() {
    this._raf = 0;
    const frame = this._stream?.frame;
    if (frame?.bitmap) {
      try {
        this._ctx.drawImage(frame.bitmap, 0, 0, VIEWPORT.width, VIEWPORT.height);
        this._drawn = true;
      } catch {
        // The frame was replaced and closed meanwhile; the next one draws.
      }
    } else if (this._drawn) {
      this._ctx.fillStyle = '#ffffff';
      this._ctx.fillRect(0, 0, VIEWPORT.width, VIEWPORT.height);
      this._drawn = false;
    }
    this._update();
  }

  _update() {
    if (!this._els) return;
    const copy = this._copy;
    const state = this.pageState;
    const busy = this.getAttribute('busy') || '';
    const phase = state?.state ?? 'off';
    const ready = phase === 'ready';
    const { back, forward, reload, close, input, form, reader, progress, cover, coverText, retry, canvas } = this._els;
    back.disabled = !ready || !state?.can_go_back || Boolean(busy);
    forward.disabled = !ready || !state?.can_go_forward || Boolean(busy);
    reload.disabled = !ready || Boolean(busy);
    const loading = ready && state?.loading === true;
    reload.innerHTML = icon(loading ? 'stop' : 'reload');
    reload.setAttribute('aria-label', loading ? copy.stop : copy.reload);
    reload.title = loading ? copy.stop : copy.reload;
    close.disabled = busy === 'close';
    if (this.shadowRoot.activeElement !== input) {
      input.value = displayUrl(state?.url);
      input.title = state?.title || '';
    }
    form.classList.toggle('is-secure', /^https:/i.test(state?.url ?? ''));
    form.querySelector('svg').outerHTML = icon(/^https:/i.test(state?.url ?? '') && this.shadowRoot.activeElement !== input ? 'lock' : 'search');
    reader.hidden = state?.companion_reads_page !== true;
    progress.hidden = !loading && busy !== 'open';
    canvas.setAttribute('aria-label', state?.title ? `${copy.view}：${state.title}` : copy.view);
    const coverState = coverFor({ state, busy, hasFrame: this._drawn, connected: Boolean(this._stream?.connected), lang: this._lang });
    cover.hidden = !coverState;
    if (coverState) {
      cover.className = `cover is-${coverState.kind}`;
      coverText.textContent = coverState.text;
      retry.hidden = !coverState.retry || Boolean(busy);
    }
    this._updateNotice(state);
  }

  _updateNotice(state) {
    const { notice } = this._els;
    const error = this.getAttribute('error') || '';
    const id = state?.notice?.id ?? 0;
    if (this._noticeId === null) this._noticeId = id;
    let text = '';
    let isError = false;
    // An error the cover already shows is not repeated in the toast.
    if (error && error !== this._shownError && error !== state?.error) {
      text = error;
      isError = true;
    } else if (id > this._noticeId && state?.notice?.text) {
      text = state.notice.text;
    }
    this._shownError = error;
    this._noticeId = Math.max(this._noticeId, id);
    if (!text) return;
    notice.textContent = text;
    notice.classList.toggle('is-error', isError);
    notice.hidden = false;
    clearTimeout(this._noticeTimer);
    this._noticeTimer = setTimeout(() => { notice.hidden = true; }, NOTICE_MS);
  }
}

if (!customElements.get('ai-tutor-web-panel')) customElements.define('ai-tutor-web-panel', AiTutorWebPanel);
