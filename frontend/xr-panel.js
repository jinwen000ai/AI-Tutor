/**
 * The floating pearl card in the XR room: status, Xiao Lan's latest reply,
 * what the child said, and the few buttons the room needs (send, record
 * again, stop, exit). It is drawn with Canvas 2D into a texture and redrawn
 * only when its content, hover or press state changes.
 *
 * panelModel() and wrapText() are pure so they can be tested without a
 * browser. Colours follow the Pearl Tide tokens in theme.css.
 */
import * as THREE from './vendor/three/three.module.min.js';

export const PANEL_PX = Object.freeze({ width: 1024, height: 704 });
/** Physical width of the card in metres; the height keeps the canvas aspect. */
export const PANEL_WIDTH_M = 0.6;

const C = Object.freeze({
  ink: '#111f45', ink2: '#3b4a6b', ink3: '#5d6984', ink4: '#8a94ab',
  navy950: '#0b1533', navy800: '#1a2b5c', navy700: '#24376f', navy600: '#34508f',
  blue600: '#2b56c4', blue300: '#a8c0ee', blue100: '#e8eefb',
  gold700: '#85642f', gold500: '#b48c4c', gold300: '#dcc79c', gold100: '#f7f0e2',
  rose600: '#b8304e', rose100: '#fbedf0', sage600: '#2b7a68', sage100: '#e6f3ee',
  pearl50: '#f8fafd', pearl100: '#f1f5fa', pearl200: '#e6ecf5',
  hairline: 'rgba(17,31,69,.14)',
});

const TONES = Object.freeze({
  idle: { fill: C.pearl200, dot: C.navy600, text: C.ink2 },
  recording: { fill: C.blue100, dot: C.blue600, text: C.blue600 },
  working: { fill: C.gold100, dot: C.gold500, text: C.gold700 },
  speaking: { fill: C.sage100, dot: C.sage600, text: C.sage600 },
  offline: { fill: C.pearl200, dot: C.ink4, text: C.ink3 },
  error: { fill: C.rose100, dot: C.rose600, text: C.rose600 },
});

export const PANEL_COPY = Object.freeze({
  zh: {
    ready: '小澜在这儿', offline: '还没有开始对话', listening: '小澜在听',
    empty: '我在这儿。按住扳机，跟我说说话吧。',
    noSession: '先退出，在页面上开始一次对话，再回来找我。',
    hearing: '正在听你说', transcribing: '正在本机转写', review: '确认后发送', submission: '录到的话', draft: '要发送的话',
    send: '发送', clear: '清空', confirm: '确认发送', redo: '重说', adopt: '用这段话', discard: '放弃',
    talk: '按住说话', release: '松开结束', stop: '停止', exit: '退出 VR', exitMr: '退出 MR',
    hintController: '也可以在任意处按住扳机', hintHand: '也可以在任意处捏住手指',
    hintBrowsingController: '指向网页以外按住扳机也能说', hintBrowsingHand: '指向网页以外捏住手指也能说',
    webSearch: '在网页里搜', webFill: '填进网页',
  },
  en: {
    ready: 'Xiao Lan is here', offline: 'No conversation yet', listening: 'Xiao Lan is listening',
    empty: "I'm here. Hold the trigger and talk to me.",
    noSession: 'Exit, start a conversation on the page, then come back to me.',
    hearing: 'Listening to you', transcribing: 'Transcribing on this computer', review: 'Review before sending',
    submission: 'What I heard', draft: 'Ready to send',
    send: 'Send', clear: 'Clear', confirm: 'Confirm and send', redo: 'Record again', adopt: 'Use this', discard: 'Discard',
    talk: 'Hold to talk', release: 'Release to finish', stop: 'Stop', exit: 'Exit VR', exitMr: 'Exit MR',
    hintController: 'or hold the trigger anywhere', hintHand: 'or pinch anywhere',
    hintBrowsingController: 'or hold the trigger away from the page', hintBrowsingHand: 'or pinch away from the page',
    webSearch: 'Search the web', webFill: 'Type into page',
  },
});

const copyFor = lang => PANEL_COPY[lang === 'en' ? 'en' : 'zh'];

/**
 * What the card shows for an app state snapshot (see xr-room.js) and the
 * text mirrored from the page. Every action carries whether the app would
 * accept it now; disabled buttons are drawn but ignore presses. Where this
 * computer can show a shared web page (`state.web`), the draft can also be
 * searched on the web, and typed into the page while one is ready
 * (`state.webReady`).
 */
export function panelModel(state = {}, mirror = {}, { lang = 'zh', input = 'controller', mode = 'vr', browsing = false } = {}) {
  const copy = copyFor(lang);
  const session = state.session === true;
  const statusState = typeof state.statusState === 'string' ? state.statusState : 'idle';
  let tone = 'idle';
  let status = copy.ready;
  if (!session) {
    tone = 'offline';
    status = copy.offline;
  } else if (statusState === 'recording') {
    tone = 'recording';
    status = state.status || copy.listening;
  } else if (statusState === 'working' || statusState === 'speaking') {
    tone = statusState;
    status = state.status || copy.ready;
  }
  if (state.error) tone = tone === 'offline' ? tone : 'error';

  let heard = null;
  const review = state.review && typeof state.review.text === 'string' ? state.review : null;
  if (state.recording || state.transcribing) {
    heard = { label: state.transcribing ? copy.transcribing : copy.hearing, text: mirror.heard || '', tone: 'recording', actions: [] };
  } else if (review?.kind === 'transcript') {
    heard = { label: copy.review, text: review.text, tone: 'draft', actions: [
      { id: 'confirm', label: copy.confirm, kind: 'primary', enabled: state.canReview === true },
      { id: 'redo', label: copy.redo, kind: 'secondary', enabled: true },
    ] };
  } else if (review?.kind === 'submission') {
    heard = { label: copy.submission, text: review.text, tone: 'draft', actions: [
      { id: 'adopt', label: copy.adopt, kind: 'primary', enabled: state.canReview === true },
      { id: 'discard', label: copy.discard, kind: 'secondary', enabled: true },
    ] };
  } else if (typeof state.draft === 'string' && state.draft.trim()) {
    const actions = [{ id: 'send', label: copy.send, kind: 'primary', enabled: state.canSend === true }];
    if (state.web === true) {
      actions.push({ id: 'web-search', label: copy.webSearch, kind: 'secondary', enabled: state.canWebSearch === true });
      if (state.webReady === true) {
        actions.push({ id: 'web-fill', label: copy.webFill, kind: 'secondary', enabled: state.canWebFill === true });
      }
    }
    actions.push({ id: 'clear', label: copy.clear, kind: 'secondary', enabled: state.canClear !== false });
    heard = { label: copy.draft, text: state.draft.trim(), tone: 'draft', actions };
  }

  const reply = typeof mirror.reply === 'string' ? mirror.reply.trim() : '';
  return {
    tone, status,
    reply: reply || (session ? copy.empty : copy.noSession),
    replyIsPlaceholder: !reply,
    heard,
    talk: { id: 'talk', label: state.recording ? copy.release : copy.talk, enabled: state.canTalk === true || state.recording === true, active: state.recording === true },
    stop: state.canStop === true ? { id: 'stop', label: copy.stop, enabled: true } : null,
    exit: { id: 'exit', label: mode === 'ar' ? copy.exitMr : copy.exit, enabled: true },
    hint: browsing
      ? (input === 'hand' ? copy.hintBrowsingHand : copy.hintBrowsingController)
      : (input === 'hand' ? copy.hintHand : copy.hintController),
    error: typeof state.error === 'string' ? state.error : '',
  };
}

const NO_LINE_START = new Set('，。、；：？！）》」』】”’,.;:?!)]}%…·～');
const isWide = ch => /[ᄀ-ᅟ⺀-￯]/.test(ch);

/**
 * Breaks text into lines no wider than maxWidth. CJK breaks between any two
 * characters, Latin breaks at spaces when it can, and closing punctuation
 * never starts a line. measure(text) returns a width.
 */
export function wrapText(text, maxWidth, measure) {
  const lines = [];
  for (const paragraph of String(text ?? '').split(/\r?\n/)) {
    const chars = Array.from(paragraph.replace(/\s+/g, ' ').trim());
    if (!chars.length) {
      if (lines.length) lines.push('');
      continue;
    }
    let line = '';
    let lastSpace = -1;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const next = line + ch;
      if (!line || measure(next) <= maxWidth || NO_LINE_START.has(ch)) {
        line = next;
        if (ch === ' ') lastSpace = line.length - 1;
        continue;
      }
      if (!isWide(ch) && ch !== ' ' && lastSpace > 0) {
        // Move the unfinished Latin word to the next line.
        lines.push(line.slice(0, lastSpace).trimEnd());
        line = line.slice(lastSpace + 1) + ch;
      } else {
        lines.push(line.trimEnd());
        line = ch === ' ' ? '' : ch;
      }
      lastSpace = line.lastIndexOf(' ');
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Index of the region under a canvas point, or -1. */
export function hitRegion(regions, x, y) {
  for (let i = regions.length - 1; i >= 0; i--) {
    const r = regions[i];
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return i;
  }
  return -1;
}

const FONT = '"PingFang SC","HarmonyOS Sans SC","Noto Sans SC","Noto Sans CJK SC","Microsoft YaHei",system-ui,sans-serif';
const font = (size, weight = 500) => `${weight} ${size}px ${FONT}`;

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, h / 2, w / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawMic(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = size * 0.11;
  ctx.lineCap = 'round';
  roundRect(ctx, cx - size * 0.2, cy - size * 0.5, size * 0.4, size * 0.64, size * 0.2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy - size * 0.06, size * 0.34, Math.PI * 0.08, Math.PI * 0.92);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy + size * 0.28);
  ctx.lineTo(cx, cy + size * 0.48);
  ctx.stroke();
  ctx.restore();
}

/** The card mesh plus its canvas; update() redraws only on change. */
export class XrPanel {
  constructor({ anisotropy = 1, width = PANEL_WIDTH_M } = {}) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = PANEL_PX.width;
    this.canvas.height = PANEL_PX.height;
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = anisotropy;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;
    const height = width * PANEL_PX.height / PANEL_PX.width;
    this.material = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, alphaTest: 0.02, toneMapped: false });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), this.material);
    this.mesh.name = 'xr-panel';
    this.mesh.renderOrder = 2;
    this.regions = [];
    this.model = null;
    this.hover = null;
    this.pressed = null;
    this._key = '';
  }

  /** Redraws when the model, hover or pressed button changed. */
  update(model, hover = this.hover, pressed = this.pressed) {
    const key = JSON.stringify([model, hover, pressed]);
    this.model = model;
    this.hover = hover;
    this.pressed = pressed;
    if (key === this._key) return false;
    this._key = key;
    this._draw();
    this.texture.needsUpdate = true;
    return true;
  }

  /** The enabled region under a uv point (0..1, v up), or null. */
  regionAt(uv) {
    const index = hitRegion(this.regions, uv.x * PANEL_PX.width, (1 - uv.y) * PANEL_PX.height);
    return index >= 0 ? this.regions[index] : null;
  }

  _button(ctx, region, kind, label, { icon = null, wide = false } = {}) {
    const { x, y, w, h } = region;
    const hovered = this.hover === region.id && region.enabled;
    const pressed = this.pressed === region.id && region.enabled;
    ctx.save();
    if (hovered) {
      // The page's focus ring, drawn wide enough to read in the headset.
      roundRect(ctx, x - 5, y - 5, w + 10, h + 10, h / 2 + 5);
      ctx.strokeStyle = kind === 'danger' ? C.rose600 : C.blue600;
      ctx.lineWidth = 4;
      ctx.stroke();
    }
    ctx.globalAlpha = region.enabled ? 1 : 0.42;
    roundRect(ctx, x, y + (pressed ? 2 : 0), w, h, h / 2);
    if (kind === 'primary' || kind === 'active') {
      const g = ctx.createLinearGradient(0, y, 0, y + h);
      if (kind === 'active') {
        g.addColorStop(0, hovered ? '#3a66d6' : C.blue600);
        g.addColorStop(1, '#1f44a8');
      } else {
        g.addColorStop(0, hovered ? C.navy700 : C.navy800);
        g.addColorStop(1, C.navy950);
      }
      ctx.fillStyle = g;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.18)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
    } else if (kind === 'danger') {
      ctx.fillStyle = hovered ? C.rose100 : '#ffffff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(184,48,78,.45)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = C.rose600;
    } else {
      ctx.fillStyle = hovered ? C.blue100 : '#ffffff';
      ctx.fill();
      ctx.strokeStyle = hovered ? C.blue300 : C.hairline;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = C.navy800;
    }
    ctx.font = font(wide ? 28 : 26, 650);
    ctx.textBaseline = 'middle';
    const textWidth = ctx.measureText(label).width;
    const iconSize = icon ? h * 0.5 : 0;
    const gap = icon ? 12 : 0;
    const startX = x + (w - textWidth - iconSize - gap) / 2;
    if (icon) icon(ctx, startX + iconSize / 2, y + h / 2 + (pressed ? 2 : 0), iconSize, ctx.fillStyle);
    ctx.textAlign = 'left';
    ctx.fillText(label, startX + iconSize + gap, y + h / 2 + 1 + (pressed ? 2 : 0));
    ctx.restore();
  }

  _draw() {
    const { ctx } = this;
    const { width: W, height: H } = PANEL_PX;
    const m = this.model;
    const pad = 40;
    this.regions = [];
    ctx.clearRect(0, 0, W, H);

    // Pearl card with a champagne rim.
    ctx.save();
    roundRect(ctx, 6, 6, W - 12, H - 12, 46);
    const card = ctx.createLinearGradient(0, 0, 0, H);
    card.addColorStop(0, 'rgba(255,255,255,.97)');
    card.addColorStop(1, 'rgba(241,245,250,.95)');
    ctx.fillStyle = card;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(180,140,76,.5)';
    ctx.stroke();
    roundRect(ctx, 10, 10, W - 20, H - 20, 42);
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.stroke();
    ctx.restore();
    if (!m) return;

    // Header: status pill and exit.
    const tone = TONES[m.tone] ?? TONES.idle;
    ctx.font = font(28, 650);
    const statusWidth = Math.min(ctx.measureText(m.status).width, W - pad * 2 - 220);
    roundRect(ctx, pad, pad, statusWidth + 76, 60, 30);
    ctx.fillStyle = tone.fill;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pad + 32, pad + 30, 8, 0, Math.PI * 2);
    ctx.fillStyle = tone.dot;
    ctx.fill();
    if (m.tone === 'recording' || m.tone === 'speaking') {
      ctx.beginPath();
      ctx.arc(pad + 32, pad + 30, 14, 0, Math.PI * 2);
      ctx.strokeStyle = tone.dot;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = tone.text;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(m.status, pad + 54, pad + 31, statusWidth);

    const exit = { id: m.exit.id, enabled: true, x: W - pad - 168, y: pad, w: 168, h: 60 };
    this.regions.push(exit);
    this._button(ctx, exit, 'secondary', m.exit.label);

    // Footer: hold-to-talk, hint and stop.
    const footerY = H - pad - 68;
    const talk = { id: m.talk.id, enabled: m.talk.enabled, x: pad, y: footerY, w: 268, h: 68, hold: true };
    this.regions.push(talk);
    this._button(ctx, talk, m.talk.active ? 'active' : 'primary', m.talk.label, { icon: drawMic, wide: true });
    let hintRight = W - pad;
    if (m.stop) {
      const stop = { id: m.stop.id, enabled: true, x: W - pad - 132, y: footerY + 6, w: 132, h: 56 };
      this.regions.push(stop);
      this._button(ctx, stop, 'danger', m.stop.label);
      hintRight = stop.x - 20;
    }
    ctx.font = font(24, 500);
    ctx.fillStyle = C.ink3;
    ctx.textAlign = 'left';
    ctx.fillText(m.hint, talk.x + talk.w + 22, footerY + 35, Math.max(60, hintRight - talk.x - talk.w - 22));

    // What the child said, with its buttons.
    let bodyBottom = footerY - 26;
    if (m.heard) {
      ctx.font = font(30, 500);
      const textLines = m.heard.text ? wrapText(m.heard.text, W - pad * 2 - 56, s => ctx.measureText(s).width) : [];
      const shown = textLines.length > 3 ? ['…' + textLines.slice(-3)[0].slice(1), ...textLines.slice(-2)] : textLines;
      const hasActions = m.heard.actions.length > 0;
      const blockH = 28 + 34 + Math.max(1, shown.length) * 44 + (hasActions ? 84 : 12) + 8;
      const top = bodyBottom - blockH;
      const listening = m.heard.tone === 'recording';
      roundRect(ctx, pad, top, W - pad * 2, blockH, 30);
      ctx.fillStyle = listening ? C.blue100 : C.gold100;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = listening ? C.blue300 : C.gold300;
      ctx.stroke();
      ctx.font = font(24, 650);
      ctx.fillStyle = listening ? C.blue600 : C.gold700;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(m.heard.label, pad + 28, top + 28 + 22);
      ctx.font = font(30, 500);
      ctx.fillStyle = C.ink;
      if (shown.length) {
        shown.forEach((line, i) => ctx.fillText(line, pad + 28, top + 28 + 34 + 30 + i * 44));
      } else {
        ctx.fillStyle = C.ink4;
        ctx.fillText('…', pad + 28, top + 28 + 34 + 30);
      }
      if (hasActions) {
        let x = W - pad - 24;
        const y = top + blockH - 24 - 60;
        for (const action of [...m.heard.actions].reverse()) {
          ctx.font = font(26, 650);
          const w = Math.max(132, ctx.measureText(action.label).width + 64);
          x -= w;
          const region = { id: action.id, enabled: action.enabled, x, y, w, h: 60 };
          this.regions.push(region);
          this._button(ctx, region, action.kind, action.label);
          x -= 14;
        }
      }
      bodyBottom = top - 22;
    }

    // Xiao Lan's reply: the newest lines that fit, fading out at the top.
    const bodyTop = pad + 60 + 30;
    ctx.font = font(34, 500);
    const lineH = 54;
    const errorLines = m.error ? wrapText(m.error, W - pad * 2, s => ctx.measureText(s).width).slice(0, 2) : [];
    const maxLines = Math.max(1, Math.floor((bodyBottom - bodyTop - errorLines.length * 44) / lineH));
    const lines = wrapText(m.reply, W - pad * 2, s => ctx.measureText(s).width);
    const visible = lines.slice(-maxLines);
    ctx.fillStyle = m.replyIsPlaceholder ? C.ink3 : C.ink;
    ctx.textBaseline = 'alphabetic';
    visible.forEach((line, i) => ctx.fillText(line, pad, bodyTop + 38 + i * lineH));
    if (lines.length > visible.length) {
      const fade = ctx.createLinearGradient(0, bodyTop - 4, 0, bodyTop + 46);
      fade.addColorStop(0, 'rgba(255,255,255,1)');
      fade.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = fade;
      ctx.fillRect(pad - 4, bodyTop - 4, W - pad * 2 + 8, 50);
    }
    if (errorLines.length) {
      ctx.font = font(26, 600);
      ctx.fillStyle = C.rose600;
      const y = bodyTop + 38 + visible.length * lineH + 6;
      errorLines.forEach((line, i) => ctx.fillText(line, pad, y + i * 40));
    }
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
