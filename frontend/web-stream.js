/**
 * The shared web page's picture and input, over /api/browser/stream.
 *
 * One connection serves the voice page's panel and the headset room. The
 * server sends a state packet whenever the page's status changes and the
 * newest JPEG frame once the previous one was acknowledged. Each frame is
 * decoded before it is acknowledged, so a slow device is sent fewer frames
 * instead of a growing queue. Input goes back on the same socket: pointer
 * and wheel positions as fractions of the page (0..1), named keys and short
 * typed text. Navigation is not accepted here; the app asks for that over
 * HTTP, and only after the child's own action.
 *
 * Packet: u32 big-endian metadata length, metadata JSON, then JPEG bytes
 * (the same framing as the camera preview stream).
 */
const PROTOCOL = 1;
export const MAX_META = 16 * 1024;
export const MAX_JPEG = 5 * 1024 * 1024;
/** Longest typed text in one message; longer text is split. */
export const TEXT_CHUNK = 64;
/** Keys the server forwards; anything else is typed as text or ignored. */
export const KEYS = Object.freeze(new Set([
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
  'PageUp', 'PageDown', 'Home', 'End',
]));
const MOVE_INTERVAL_MS = 16;
const WHEEL_INTERVAL_MS = 32;
const MAX_WHEEL = 5000;
const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const IDLE_CLOSE_MS = 4000;

/** Splits a packet into its metadata and JPEG bytes; throws on anything malformed. */
export function parsePacket(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) throw new Error('Shared page packet too short');
  const length = new DataView(buffer).getUint32(0);
  if (length === 0 || length > MAX_META || 4 + length > buffer.byteLength) throw new Error('Shared page metadata length invalid');
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.protocol_version !== PROTOCOL) {
    throw new Error('Shared page protocol not supported');
  }
  const jpegLength = buffer.byteLength - 4 - length;
  if (meta.jpeg_length !== jpegLength || !Number.isSafeInteger(meta.delivery_id) || meta.delivery_id < 1) {
    throw new Error('Shared page packet does not match its metadata');
  }
  if (meta.message_type === 'frame') {
    if (!jpegLength || jpegLength > MAX_JPEG || !Number.isSafeInteger(meta.frame_id)) throw new Error('Shared page frame invalid');
    return { meta, jpeg: new Uint8Array(buffer, 4 + length, jpegLength) };
  }
  if (meta.message_type === 'state' && jpegLength === 0) return { meta, jpeg: null };
  throw new Error('Unknown shared page packet');
}

const fraction = value => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null);
const message = (type, fields) => JSON.stringify({ protocol_version: PROTOCOL, type, ...fields });
// The server refuses control characters in typed text.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;

/** The exact messages the server accepts; null for anything it would refuse. */
export const encode = Object.freeze({
  ack(deliveryId, frameId) {
    return Number.isSafeInteger(deliveryId) && Number.isSafeInteger(frameId)
      ? message('ack', { delivery_id: deliveryId, frame_id: frameId }) : null;
  },
  pointer(action, x, y) {
    const fx = fraction(x);
    const fy = fraction(y);
    if (!['move', 'down', 'up'].includes(action) || fx === null || fy === null) return null;
    return message('pointer', { action, x: fx, y: fy });
  },
  wheel(x, y, dx, dy) {
    const fx = fraction(x);
    const fy = fraction(y);
    if (fx === null || fy === null || !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    const clamp = value => Math.round(Math.min(MAX_WHEEL, Math.max(-MAX_WHEEL, value)));
    return message('wheel', { x: fx, y: fy, dx: clamp(dx), dy: clamp(dy) });
  },
  key(key) {
    return KEYS.has(key) ? message('key', { key }) : null;
  },
  /** Typed text as one or more messages, without control characters. */
  text(text) {
    const chars = Array.from(String(text ?? '').replace(CONTROL, ''));
    const messages = [];
    for (let i = 0; i < chars.length; i += TEXT_CHUNK) {
      messages.push(message('text', { text: chars.slice(i, i + TEXT_CHUNK).join('') }));
    }
    return messages;
  },
});

function defaultUrl(scope = globalThis) {
  const location = scope.location;
  const scheme = location?.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location?.host}/api/browser/stream`;
}

async function decodeJpeg(bytes) {
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
}

/**
 * Events: `state` (detail: the page status, or null once disconnected) and
 * `frame` (read `.frame` when drawing; earlier frames are closed as newer
 * ones arrive).
 */
export class WebStream extends EventTarget {
  constructor({ url = defaultUrl, WebSocketImpl = globalThis.WebSocket, decode = decodeJpeg, timers = globalThis } = {}) {
    super();
    this._url = url;
    this._WebSocket = WebSocketImpl;
    this._decode = decode;
    this._timers = timers;
    this._users = new Set();
    this._socket = null;
    this._retry = 0;
    this._retryTimer = 0;
    this._idleTimer = 0;
    this._move = null;
    this._moveTimer = 0;
    this._wheel = null;
    this._wheelTimer = 0;
    /** The page status from the last state packet, or null while disconnected. */
    this.state = null;
    /** { bitmap, width, height, frameId, sessionId } of the newest decoded frame. */
    this.frame = null;
  }

  get connected() {
    return this._socket?.readyState === 1;
  }

  /** Starts (or keeps) the connection for `owner`; returns its release function. */
  acquire(owner) {
    this._users.add(owner);
    this._timers.clearTimeout(this._idleTimer);
    this._idleTimer = 0;
    this._connect();
    return () => this.release(owner);
  }

  release(owner) {
    this._users.delete(owner);
    if (this._users.size || this._idleTimer) return;
    // A panel that re-renders reconnects to the same socket.
    this._idleTimer = this._timers.setTimeout(() => {
      this._idleTimer = 0;
      if (!this._users.size) this._close();
    }, IDLE_CLOSE_MS);
  }

  _connect() {
    if (this._socket || this._retryTimer || !this._WebSocket) return;
    let socket;
    try {
      socket = new this._WebSocket(typeof this._url === 'function' ? this._url() : this._url);
    } catch {
      this._scheduleRetry();
      return;
    }
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => { this._retry = 0; };
    socket.onmessage = event => this._receive(socket, event.data);
    socket.onclose = () => this._closed(socket);
    socket.onerror = () => {};
    this._socket = socket;
  }

  _scheduleRetry() {
    if (!this._users.size || this._retryTimer) return;
    const delay = RETRY_MS[Math.min(this._retry, RETRY_MS.length - 1)];
    this._retry += 1;
    this._retryTimer = this._timers.setTimeout(() => {
      this._retryTimer = 0;
      if (this._users.size) this._connect();
    }, delay);
  }

  _closed(socket) {
    if (this._socket !== socket) return;
    this._socket = null;
    this._setState(null);
    this._scheduleRetry();
  }

  _close() {
    const socket = this._socket;
    this._socket = null;
    this._timers.clearTimeout(this._retryTimer);
    this._retryTimer = 0;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      try { socket.close(); } catch { /* already closed */ }
    }
    this._setState(null);
    this._setFrame(null);
  }

  _setState(state) {
    this.state = state;
    this.dispatchEvent(new CustomEvent('state', { detail: state }));
  }

  _setFrame(frame) {
    const previous = this.frame;
    this.frame = frame;
    if (previous?.bitmap && previous.bitmap !== frame?.bitmap) previous.bitmap.close?.();
    this.dispatchEvent(new CustomEvent('frame', { detail: frame }));
  }

  async _receive(socket, data) {
    let packet;
    try {
      packet = parsePacket(data);
    } catch (error) {
      console.error(error);
      socket.close(4000, 'Invalid shared page packet');
      return;
    }
    const { meta, jpeg } = packet;
    if (!jpeg) {
      const browser = meta.browser && typeof meta.browser === 'object' ? meta.browser : null;
      // A closed page has no picture; keep none from an earlier page.
      if (!browser || browser.state === 'off') this._setFrame(null);
      this._setState(browser);
      return;
    }
    let bitmap = null;
    try {
      bitmap = await this._decode(jpeg);
    } catch (error) {
      console.error(error);
    }
    if (this._socket !== socket) {
      bitmap?.close?.();
      return;
    }
    if (bitmap) {
      this._setFrame({
        bitmap,
        width: bitmap.width,
        height: bitmap.height,
        frameId: meta.frame_id,
        sessionId: typeof meta.browser_session_id === 'string' ? meta.browser_session_id : '',
      });
    }
    // Acknowledge even an undecodable frame, so the next one can come.
    this._send(encode.ack(meta.delivery_id, meta.frame_id));
  }

  _send(text) {
    if (text && this._socket?.readyState === 1) this._socket.send(text);
  }

  /** Pointer at a page fraction; moves are coalesced to about 60 a second. */
  pointer(action, x, y) {
    if (action === 'move') {
      this._move = [x, y];
      if (!this._moveTimer) {
        this._moveTimer = this._timers.setTimeout(() => {
          this._moveTimer = 0;
          this._flushMove();
        }, MOVE_INTERVAL_MS);
      }
      return;
    }
    // A press lands where the pointer is now, after any move still waiting.
    this._move = null;
    this._send(encode.pointer(action, x, y));
  }

  _flushMove() {
    const move = this._move;
    this._move = null;
    if (move) this._send(encode.pointer('move', move[0], move[1]));
  }

  /** Scrolls at a page fraction; deltas within ~30 ms are added together. */
  wheel(x, y, dx, dy) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (this._wheel) {
      this._wheel.x = x;
      this._wheel.y = y;
      this._wheel.dx += dx;
      this._wheel.dy += dy;
    } else {
      this._wheel = { x, y, dx, dy };
    }
    if (!this._wheelTimer) {
      this._wheelTimer = this._timers.setTimeout(() => {
        this._wheelTimer = 0;
        const wheel = this._wheel;
        this._wheel = null;
        if (wheel && (wheel.dx || wheel.dy)) this._send(encode.wheel(wheel.x, wheel.y, wheel.dx, wheel.dy));
      }, WHEEL_INTERVAL_MS);
    }
  }

  key(key) {
    this._send(encode.key(key));
  }

  type(text) {
    for (const part of encode.text(text)) this._send(part);
  }
}

let shared = null;

/** The page-wide stream used by the voice page's panel and the room. */
export function sharedWebStream() {
  shared ??= new WebStream();
  return shared;
}
