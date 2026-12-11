// No browser, server or network is used: the shared page's stream client runs
// against a fake socket, fake timers and a fake JPEG decoder.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { encode, parsePacket, KEYS, MAX_META, TEXT_CHUNK, WebStream } = await import('../web-stream.js');

function packet(meta, jpeg = new Uint8Array()) {
  const json = new TextEncoder().encode(typeof meta === 'string' ? meta : JSON.stringify(meta));
  const buffer = new ArrayBuffer(4 + json.length + jpeg.length);
  new DataView(buffer).setUint32(0, json.length);
  new Uint8Array(buffer, 4).set(json);
  new Uint8Array(buffer, 4 + json.length).set(jpeg);
  return buffer;
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const stateMeta = (deliveryId, browser) => ({ protocol_version: 1, message_type: 'state', delivery_id: deliveryId, jpeg_length: 0, browser });
const frameMeta = (deliveryId, frameId, jpeg = JPEG) => ({
  protocol_version: 1, message_type: 'frame', delivery_id: deliveryId, jpeg_length: jpeg.length,
  frame_id: frameId, browser_session_id: 'b1', width: 1280, height: 800,
});

test('packets are read exactly and anything malformed is refused', () => {
  const state = parsePacket(packet(stateMeta(1, { state: 'ready', url: 'https://example.com/' })));
  assert.equal(state.jpeg, null);
  assert.equal(state.meta.browser.state, 'ready');

  const frame = parsePacket(packet(frameMeta(2, 7), JPEG));
  assert.equal(frame.meta.frame_id, 7);
  assert.deepEqual([...frame.jpeg], [...JPEG]);

  const refused = [
    new ArrayBuffer(3),
    (() => { const b = new ArrayBuffer(8); new DataView(b).setUint32(0, 0); return b; })(),
    (() => { const b = new ArrayBuffer(8); new DataView(b).setUint32(0, 100); return b; })(),
    (() => { const b = new ArrayBuffer(MAX_META + 8); new DataView(b).setUint32(0, MAX_META + 1); return b; })(),
    packet({ ...stateMeta(1, null), protocol_version: 2 }),
    packet({ ...stateMeta(0, null) }),
    packet({ ...stateMeta(1, null), jpeg_length: 3 }),
    packet(stateMeta(1, null), JPEG),
    packet({ ...frameMeta(3, 1), jpeg_length: 0 }),
    packet({ ...frameMeta(3, 1.5) }, JPEG),
    packet({ ...frameMeta(3, 1), message_type: 'navigate' }, JPEG),
    packet('[1,2]'),
    packet('not json'),
  ];
  for (const buffer of refused) assert.throws(() => parsePacket(buffer));
  assert.throws(() => parsePacket('text'));
});

test('only messages the server accepts are encoded', () => {
  assert.deepEqual(JSON.parse(encode.ack(4, 9)), { protocol_version: 1, type: 'ack', delivery_id: 4, frame_id: 9 });
  assert.equal(encode.ack(4, 1.5), null);

  assert.deepEqual(JSON.parse(encode.pointer('down', 1.4, -2)), { protocol_version: 1, type: 'pointer', action: 'down', x: 1, y: 0 });
  assert.equal(encode.pointer('drag', 0.5, 0.5), null);
  assert.equal(encode.pointer('move', Number.NaN, 0.5), null);

  assert.deepEqual(JSON.parse(encode.wheel(0.5, 0.5, 12.6, -99999)), { protocol_version: 1, type: 'wheel', x: 0.5, y: 0.5, dx: 13, dy: -5000 });
  assert.equal(encode.wheel(0.5, 0.5, Infinity, 0), null);

  assert.ok(KEYS.has('Enter') && KEYS.has('Backspace'));
  assert.equal(JSON.parse(encode.key('Enter')).key, 'Enter');
  assert.equal(encode.key('F12'), null);
  assert.equal(encode.key('a'), null);

  assert.deepEqual(encode.text(''), []);
  assert.deepEqual(encode.text('\u0007\n'), []);
  const typed = encode.text('鲸\u0000鱼🐋'.padEnd(TEXT_CHUNK + 6, '海'));
  assert.equal(typed.length, 2);
  const parts = typed.map(text => JSON.parse(text).text);
  assert.equal(Array.from(parts[0]).length, TEXT_CHUNK);
  assert.ok(parts[0].startsWith('鲸鱼🐋'), 'control characters are dropped and emoji stay whole');
  assert.equal(parts.join('').includes('\u0000'), false);
});

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closedWith = null;
    FakeSocket.all.push(this);
  }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code) {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
  deliver(buffer) { return this.onmessage?.({ data: buffer }); }
}

function fakeTimers() {
  let now = 0;
  let next = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      next += 1;
      pending.set(next, { at: now + ms, fn });
      return next;
    },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= now && pending.has(id)) {
          pending.delete(id);
          timer.fn();
        }
      }
    },
  };
}

function fakeBitmap(name) {
  return { name, width: 1280, height: 800, closed: false, close() { this.closed = true; } };
}

function streamUnderTest({ decode } = {}) {
  FakeSocket.all = [];
  const timers = fakeTimers();
  let decoded = 0;
  const stream = new WebStream({
    url: 'ws://127.0.0.1:8765/api/browser/stream',
    WebSocketImpl: FakeSocket,
    timers,
    decode: decode ?? (async () => fakeBitmap(`frame-${++decoded}`)),
  });
  return { stream, timers };
}

test('one socket serves every viewer and closes only after the last one leaves', () => {
  const { stream, timers } = streamUnderTest();
  const releasePanel = stream.acquire('panel');
  const releaseRoom = stream.acquire('room');
  assert.equal(FakeSocket.all.length, 1);
  assert.equal(FakeSocket.all[0].binaryType, 'arraybuffer');
  FakeSocket.all[0].open();
  assert.equal(stream.connected, true);
  releasePanel();
  timers.advance(10_000);
  assert.equal(stream.connected, true, 'the room still watches');
  releaseRoom();
  timers.advance(3_000);
  assert.equal(stream.connected, true, 'a panel that re-renders keeps the socket');
  const again = stream.acquire('panel');
  timers.advance(10_000);
  assert.equal(FakeSocket.all.length, 1);
  again();
  timers.advance(4_000);
  assert.equal(stream.connected, false);
  assert.equal(FakeSocket.all[0].closedWith, 1000);
  assert.equal(FakeSocket.all.length, 1, 'no reconnect once nobody watches');
});

test('state and frames arrive in order, each frame acknowledged after decoding', async () => {
  const { stream } = streamUnderTest();
  stream.acquire('panel');
  const socket = FakeSocket.all[0];
  socket.open();
  const states = [];
  stream.addEventListener('state', event => states.push(event.detail?.state ?? null));
  await socket.deliver(packet(stateMeta(1, { state: 'ready', url: 'https://example.com/' })));
  assert.deepEqual(states, ['ready']);
  assert.equal(stream.state.url, 'https://example.com/');
  assert.deepEqual(socket.sent, [], 'state packets need no ack');

  await socket.deliver(packet(frameMeta(2, 1), JPEG));
  const first = stream.frame.bitmap;
  assert.equal(first.name, 'frame-1');
  assert.equal(stream.frame.sessionId, 'b1');
  assert.deepEqual(socket.sent, [{ protocol_version: 1, type: 'ack', delivery_id: 2, frame_id: 1 }]);

  await socket.deliver(packet(frameMeta(3, 2), JPEG));
  assert.equal(first.closed, true, 'the older picture is released');
  assert.equal(stream.frame.frameId, 2);

  await socket.deliver(packet(stateMeta(4, { state: 'off' })));
  assert.equal(stream.frame, null, 'a closed page keeps no picture');
  assert.deepEqual(states, ['ready', 'off']);
});

test('an undecodable frame is still acknowledged so the next can come', async () => {
  const { stream } = streamUnderTest({ decode: async () => { throw new Error('bad jpeg'); } });
  stream.acquire('panel');
  const socket = FakeSocket.all[0];
  socket.open();
  const originalError = console.error;
  console.error = () => {};
  try {
    await socket.deliver(packet(frameMeta(5, 3), JPEG));
  } finally {
    console.error = originalError;
  }
  assert.equal(stream.frame, null);
  assert.deepEqual(socket.sent, [{ protocol_version: 1, type: 'ack', delivery_id: 5, frame_id: 3 }]);
});

test('a malformed packet ends the connection and it comes back with backoff', async () => {
  const { stream, timers } = streamUnderTest();
  stream.acquire('panel');
  const socket = FakeSocket.all[0];
  socket.open();
  await socket.deliver(packet(stateMeta(1, { state: 'ready' })));
  const originalError = console.error;
  console.error = () => {};
  try {
    await socket.deliver(packet({ ...stateMeta(2, null), protocol_version: 9 }));
  } finally {
    console.error = originalError;
  }
  assert.equal(socket.closedWith, 4000);
  assert.equal(stream.state, null, 'no stale status while disconnected');
  timers.advance(499);
  assert.equal(FakeSocket.all.length, 1);
  timers.advance(1);
  assert.equal(FakeSocket.all.length, 2, 'first retry after 0.5 s');
  FakeSocket.all[1].drop();
  timers.advance(999);
  assert.equal(FakeSocket.all.length, 2);
  timers.advance(1);
  assert.equal(FakeSocket.all.length, 3, 'then after 1 s');
  FakeSocket.all[2].open();
  FakeSocket.all[2].drop();
  timers.advance(500);
  assert.equal(FakeSocket.all.length, 4, 'a connection that opened resets the backoff');
});

test('pointer moves and wheel turns are coalesced; presses go at once', () => {
  const { stream, timers } = streamUnderTest();
  stream.acquire('panel');
  const socket = FakeSocket.all[0];
  stream.pointer('down', 0.5, 0.5);
  assert.deepEqual(socket.sent, [], 'nothing is sent before the socket opens');
  socket.open();
  stream.pointer('move', 0.1, 0.1);
  stream.pointer('move', 0.2, 0.2);
  stream.pointer('move', 0.3, 0.4);
  timers.advance(16);
  assert.deepEqual(socket.sent.map(m => [m.type, m.action, m.x, m.y]), [['pointer', 'move', 0.3, 0.4]]);
  stream.pointer('move', 0.6, 0.6);
  stream.pointer('down', 0.7, 0.7);
  timers.advance(16);
  assert.deepEqual(socket.sent.slice(1).map(m => [m.action, m.x]), [['down', 0.7]], 'a waiting move gives way to the press');
  socket.sent = [];
  stream.wheel(0.5, 0.5, 0, 100);
  stream.wheel(0.6, 0.5, 10, 120);
  stream.wheel(0.6, 0.5, Number.NaN, 5);
  timers.advance(32);
  assert.deepEqual(socket.sent, [{ protocol_version: 1, type: 'wheel', x: 0.6, y: 0.5, dx: 10, dy: 220 }]);
  socket.sent = [];
  stream.key('Enter');
  stream.key('F5');
  stream.type('海豚');
  assert.deepEqual(socket.sent.map(m => m.type), ['key', 'text']);
});
