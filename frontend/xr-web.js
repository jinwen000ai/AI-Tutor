/**
 * The shared web page in the XR room: a large screen in front of the child,
 * with Xiao Lan beside it and a toolbar under it.
 *
 * The picture comes from the shared stream (web-stream.js). Pointing at the
 * screen and pressing the trigger clicks the page, moving the ray drags, and
 * the thumbstick scrolls; the toolbar's back, forward, reload and close are
 * asked of the app like every other room button, while scrolling goes
 * straight to the page. Nothing here navigates by itself.
 *
 * toolbarModel() and screenUv() are pure so they can be tested without a
 * browser. Colours follow the Pearl Tide tokens in theme.css.
 */
import * as THREE from './vendor/three/three.module.min.js';
import { sharedWebStream } from './web-stream.js';
import { hitRegion } from './xr-panel.js';

export const SCREEN_PX = Object.freeze({ width: 1280, height: 800 });
/** Physical width of the screen in metres: one millimetre per page pixel. */
export const SCREEN_WIDTH_M = 1.28;
export const TOOLBAR_PX = Object.freeze({ width: 1280, height: 120 });
const TOOLBAR_GAP_M = 0.03;
/** One thumbstick push scrolls about a screen a second. */
const SCROLL_PX_PER_SECOND = 1400;
const PAGE_SCROLL_PX = 560;
const DEADZONE = 0.18;

const C = Object.freeze({
  ink: '#111f45', ink3: '#5d6984', ink4: '#8a94ab',
  navy950: '#0b1533', navy800: '#1a2b5c', navy700: '#24376f',
  blue600: '#2b56c4', blue300: '#a8c0ee', blue100: '#e8eefb',
  sage600: '#2b7a68', sage100: '#e6f3ee', rose600: '#b8304e', rose100: '#fbedf0',
  hairline: 'rgba(17,31,69,.14)',
});

export const WEB_ROOM_COPY = Object.freeze({
  zh: {
    reader: '小澜看得到', opening: '正在打开网页…', loading: '正在载入画面…', closed: '网页已关闭',
    untitled: '一起看的网页',
  },
  en: {
    reader: 'Xiao Lan reads this', opening: 'Opening the page…', loading: 'Loading the picture…', closed: 'The page is closed',
    untitled: 'Shared web page',
  },
});

const ICONS = Object.freeze({
  back: 'M15 18l-6-6 6-6',
  forward: 'M9 18l6-6-6-6',
  reload: 'M20 8a8 8 0 1 0 0 8 M20 3v5h-5',
  stop: 'M6 6l12 12 M18 6L6 18',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  close: 'M6 6l12 12 M18 6L6 18',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
});

/** Whether the room shows the screen for this page status. */
export function webOpen(state) {
  return ['starting', 'ready', 'error'].includes(state?.state);
}

/** What the toolbar shows for a page status: text, the reader badge and its buttons. */
export function toolbarModel(state, lang = 'zh') {
  const copy = WEB_ROOM_COPY[lang === 'en' ? 'en' : 'zh'];
  const ready = state?.state === 'ready';
  let host = '';
  try {
    host = state?.url ? new URL(state.url).host : '';
  } catch {
    host = '';
  }
  const loading = ready && state?.loading === true;
  return {
    title: (typeof state?.title === 'string' && state.title.trim()) || host || copy.untitled,
    host,
    reader: state?.companion_reads_page === true,
    readerLabel: copy.reader,
    buttons: [
      { id: 'web-back', icon: 'back', enabled: ready && state?.can_go_back === true },
      { id: 'web-forward', icon: 'forward', enabled: ready && state?.can_go_forward === true },
      { id: loading ? 'web-stop' : 'web-reload', icon: loading ? 'stop' : 'reload', enabled: ready },
    ],
    scroll: [
      { id: 'web-page-up', icon: 'up', enabled: ready },
      { id: 'web-page-down', icon: 'down', enabled: ready },
    ],
    close: { id: 'web-close', icon: 'close', enabled: true },
  };
}

/** The page fraction under a ray hit on the screen; the screen's uv already runs top-down. */
export function screenUv(uv) {
  if (!uv) return null;
  return { x: Math.min(1, Math.max(0, uv.x)), y: Math.min(1, Math.max(0, uv.y)) };
}

const FONT = '"PingFang SC","HarmonyOS Sans SC","Noto Sans SC","Noto Sans CJK SC","Microsoft YaHei",system-ui,sans-serif';
const font = (size, weight = 500) => `${weight} ${size}px ${FONT}`;
const PATHS = new Map();
const path = name => {
  if (!PATHS.has(name)) PATHS.set(name, new Path2D(ICONS[name]));
  return PATHS.get(name);
};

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

function drawIcon(ctx, name, cx, cy, size, color) {
  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(size / 24, size / 24);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke(path(name));
  ctx.restore();
}

function ellipsize(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  while (chars.length && ctx.measureText(chars.join('') + '…').width > maxWidth) chars.pop();
  return chars.join('') + '…';
}

function roundedShape(width, height, radius) {
  const shape = new THREE.Shape();
  const x = -width / 2;
  const y = -height / 2;
  shape.moveTo(x + radius, y);
  shape.lineTo(x + width - radius, y);
  shape.quadraticCurveTo(x + width, y, x + width, y + radius);
  shape.lineTo(x + width, y + height - radius);
  shape.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  shape.lineTo(x + radius, y + height);
  shape.quadraticCurveTo(x, y + height, x, y + height - radius);
  shape.lineTo(x, y + radius);
  shape.quadraticCurveTo(x, y, x + radius, y);
  return shape;
}

export class XrWebScreen {
  constructor({ anisotropy = 1, lang = 'zh', stream = sharedWebStream() } = {}) {
    this.lang = lang === 'en' ? 'en' : 'zh';
    this.stream = stream;
    this.group = new THREE.Group();
    this.group.name = 'xr-web';
    this.group.visible = false;
    const width = SCREEN_WIDTH_M;
    const height = width * SCREEN_PX.height / SCREEN_PX.width;
    this.height = height;

    // The page picture. ImageBitmaps upload top-down, so the uvs run top-down too.
    this.frameTexture = new THREE.Texture();
    this.frameTexture.colorSpace = THREE.SRGBColorSpace;
    this.frameTexture.flipY = false;
    this.frameTexture.anisotropy = anisotropy;
    this.frameTexture.minFilter = THREE.LinearFilter;
    this.frameTexture.generateMipmaps = false;
    this.coverCanvas = document.createElement('canvas');
    this.coverCanvas.width = 640;
    this.coverCanvas.height = 400;
    this.coverTexture = new THREE.CanvasTexture(this.coverCanvas);
    this.coverTexture.colorSpace = THREE.SRGBColorSpace;
    // The screen's uvs run top-down for the frames, so the cover uploads top-down too.
    this.coverTexture.flipY = false;
    const geometry = new THREE.PlaneGeometry(width, height);
    const uv = geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
    this.screenMaterial = new THREE.MeshBasicMaterial({ map: this.coverTexture, toneMapped: false });
    this.screen = new THREE.Mesh(geometry, this.screenMaterial);
    this.screen.name = 'xr-web-screen';
    this.screen.renderOrder = 3;

    // A pearl bezel with a champagne rim, so the page reads as a lit screen.
    const bezelShape = roundedShape(width + 0.05, height + 0.05, 0.035);
    this.bezel = new THREE.Mesh(new THREE.ShapeGeometry(bezelShape, 12),
      new THREE.MeshBasicMaterial({ color: 0xf4f7fb, transparent: true, opacity: 0.94, toneMapped: false }));
    this.bezel.position.z = -0.004;
    this.rim = new THREE.Mesh(new THREE.ShapeGeometry(roundedShape(width + 0.062, height + 0.062, 0.04), 12),
      new THREE.MeshBasicMaterial({ color: 0xdcc79c, transparent: true, opacity: 0.7, toneMapped: false }));
    this.rim.position.z = -0.006;

    this.toolbarCanvas = document.createElement('canvas');
    this.toolbarCanvas.width = TOOLBAR_PX.width;
    this.toolbarCanvas.height = TOOLBAR_PX.height;
    this.ctx = this.toolbarCanvas.getContext('2d');
    this.toolbarTexture = new THREE.CanvasTexture(this.toolbarCanvas);
    this.toolbarTexture.colorSpace = THREE.SRGBColorSpace;
    this.toolbarTexture.anisotropy = anisotropy;
    this.toolbarTexture.minFilter = THREE.LinearMipmapLinearFilter;
    const toolbarHeight = width * TOOLBAR_PX.height / TOOLBAR_PX.width;
    this.toolbar = new THREE.Mesh(new THREE.PlaneGeometry(width, toolbarHeight),
      new THREE.MeshBasicMaterial({ map: this.toolbarTexture, transparent: true, alphaTest: 0.02, toneMapped: false }));
    this.toolbar.name = 'xr-web-toolbar';
    this.toolbar.position.y = -(height / 2 + TOOLBAR_GAP_M + toolbarHeight / 2);
    this.toolbar.renderOrder = 3;

    this.group.add(this.rim, this.bezel, this.screen, this.toolbar);
    this.regions = [];
    this._key = '';
    this._coverKey = '';
    this._frame = null;
    this._release = this.stream.acquire(this);
    this._onFrame = () => this._takeFrame();
    this.stream.addEventListener('frame', this._onFrame);
    this._takeFrame();
  }

  get state() {
    return this.stream.state;
  }

  get open() {
    return webOpen(this.state);
  }

  get ready() {
    return this.state?.state === 'ready' && this.stream.connected;
  }

  _takeFrame() {
    const frame = this.stream.frame;
    this._frame = frame;
    if (frame?.bitmap) {
      this.frameTexture.image = frame.bitmap;
      this.frameTexture.needsUpdate = true;
    }
    const map = frame?.bitmap ? this.frameTexture : this.coverTexture;
    if (this.screenMaterial.map !== map) {
      this.screenMaterial.map = map;
      this.screenMaterial.needsUpdate = true;
    }
  }

  /** Shows or hides the screen and redraws the toolbar when something changed. */
  update(hover = null, pressed = null) {
    this.group.visible = this.open;
    if (!this.group.visible) return;
    const model = toolbarModel(this.state, this.lang);
    const key = JSON.stringify([model, hover, pressed]);
    if (key !== this._key) {
      this._key = key;
      this._drawToolbar(model, hover, pressed);
      this.toolbarTexture.needsUpdate = true;
    }
    if (!this._frame?.bitmap) this._drawCover();
  }

  /** The toolbar region under a uv point (0..1, v up), or null. */
  regionAt(uv) {
    const index = hitRegion(this.regions, uv.x * TOOLBAR_PX.width, (1 - uv.y) * TOOLBAR_PX.height);
    return index >= 0 ? this.regions[index] : null;
  }

  pointer(action, uv) {
    const point = screenUv(uv);
    if (point && this.ready) this.stream.pointer(action, point.x, point.y);
  }

  /** Thumbstick scrolling, in page pixels for this frame. */
  scroll(uv, axisX, axisY, dt) {
    const point = screenUv(uv) ?? { x: 0.5, y: 0.5 };
    const shape = value => (Math.abs(value) < DEADZONE ? 0 : Math.sign(value) * ((Math.abs(value) - DEADZONE) / (1 - DEADZONE)) ** 1.5);
    const dx = shape(axisX) * SCROLL_PX_PER_SECOND * dt;
    const dy = shape(axisY) * SCROLL_PX_PER_SECOND * dt;
    if ((dx || dy) && this.ready) this.stream.wheel(point.x, point.y, dx, dy);
    return Boolean(dx || dy);
  }

  /** Page up or down from the toolbar, at the middle of the page. */
  page(direction) {
    if (this.ready) this.stream.wheel(0.5, 0.5, 0, direction * PAGE_SCROLL_PX);
  }

  _drawCover() {
    const copy = WEB_ROOM_COPY[this.lang];
    const state = this.state;
    const text = state?.state === 'error' ? (state.error || copy.closed)
      : state?.state === 'starting' ? copy.opening : copy.loading;
    if (text === this._coverKey) return;
    this._coverKey = text;
    const ctx = this.coverCanvas.getContext('2d');
    const { width: W, height: H } = this.coverCanvas;
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#f8fafd');
    g.addColorStop(1, '#eef3f9');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
    drawIcon(ctx, 'eye', W / 2, H / 2 - 36, 44, state?.state === 'error' ? C.rose600 : C.blue600);
    ctx.font = font(26, 600);
    ctx.fillStyle = state?.state === 'error' ? C.rose600 : C.ink;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ellipsize(ctx, text, W - 80), W / 2, H / 2 + 34);
    this.coverTexture.needsUpdate = true;
  }

  _button(ctx, region, iconName, hover, pressed, { danger = false } = {}) {
    const { x, y, w, h } = region;
    const hovered = hover === region.id && region.enabled;
    const down = pressed === region.id && region.enabled;
    ctx.save();
    if (hovered) {
      roundRect(ctx, x - 5, y - 5, w + 10, h + 10, (h + 10) / 2);
      ctx.strokeStyle = danger ? C.rose600 : C.blue600;
      ctx.lineWidth = 4;
      ctx.stroke();
    }
    ctx.globalAlpha = region.enabled ? 1 : 0.38;
    roundRect(ctx, x, y + (down ? 2 : 0), w, h, h / 2);
    ctx.fillStyle = hovered ? (danger ? C.rose100 : C.blue100) : '#ffffff';
    ctx.fill();
    ctx.strokeStyle = hovered ? (danger ? 'rgba(184,48,78,.45)' : C.blue300) : C.hairline;
    ctx.lineWidth = 2;
    ctx.stroke();
    drawIcon(ctx, iconName, x + w / 2, y + h / 2 + (down ? 2 : 0), h * 0.46, danger ? C.rose600 : C.navy800);
    ctx.restore();
  }

  _drawToolbar(model, hover, pressed) {
    const { ctx } = this;
    const { width: W, height: H } = TOOLBAR_PX;
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    roundRect(ctx, 4, 4, W - 8, H - 8, (H - 8) / 2);
    const bar = ctx.createLinearGradient(0, 0, 0, H);
    bar.addColorStop(0, 'rgba(255,255,255,.96)');
    bar.addColorStop(1, 'rgba(241,245,250,.94)');
    ctx.fillStyle = bar;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(180,140,76,.45)';
    ctx.stroke();
    ctx.restore();

    this.regions = [];
    const size = 80;
    const top = (H - size) / 2;
    let x = 22;
    for (const button of model.buttons) {
      const region = { id: button.id, enabled: button.enabled, x, y: top, w: size, h: size };
      this.regions.push(region);
      this._button(ctx, region, button.icon, hover, pressed);
      x += size + 14;
    }
    let right = W - 22;
    const close = { id: model.close.id, enabled: true, x: right - size, y: top, w: size, h: size };
    this.regions.push(close);
    this._button(ctx, close, model.close.icon, hover, pressed, { danger: true });
    right = close.x - 26;
    for (const button of [...model.scroll].reverse()) {
      const region = { id: button.id, enabled: button.enabled, x: right - size, y: top, w: size, h: size };
      this.regions.push(region);
      this._button(ctx, region, button.icon, hover, pressed);
      right = region.x - 14;
    }
    right -= 12;
    if (model.reader) {
      ctx.font = font(26, 650);
      const label = model.readerLabel;
      const chipW = ctx.measureText(label).width + 76;
      const chipX = right - chipW;
      roundRect(ctx, chipX, (H - 56) / 2, chipW, 56, 28);
      ctx.fillStyle = C.sage100;
      ctx.fill();
      drawIcon(ctx, 'eye', chipX + 34, H / 2, 28, C.sage600);
      ctx.fillStyle = C.sage600;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, chipX + 58, H / 2 + 1);
      right = chipX - 20;
    }
    const textX = x + 12;
    const maxWidth = Math.max(80, right - textX);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = font(30, 650);
    ctx.fillStyle = C.ink;
    ctx.fillText(ellipsize(ctx, model.title, maxWidth), textX, H / 2 - 2);
    ctx.font = font(22, 500);
    ctx.fillStyle = C.ink3;
    ctx.fillText(ellipsize(ctx, model.host, maxWidth), textX, H / 2 + 30);
  }

  dispose() {
    this.stream.removeEventListener('frame', this._onFrame);
    this._release?.();
    this._release = null;
    for (const mesh of [this.screen, this.bezel, this.rim, this.toolbar]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    this.frameTexture.dispose();
    this.coverTexture.dispose();
    this.toolbarTexture.dispose();
  }
}
