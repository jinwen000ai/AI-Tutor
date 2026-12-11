// No browser, headset, GPU, server or network is used. The XR room's pure
// parts run directly, and Xiao Lan's room behaviour runs on three.js objects
// without a renderer.
import assert from 'node:assert/strict';
import { test } from 'node:test';

// Just enough of the element registry for xr-room.js and the whale element it imports.
const registered = new Map();
globalThis.HTMLElement ??= class extends EventTarget {};
globalThis.customElements ??= { get: name => registered.get(name), define: (name, constructor) => registered.set(name, constructor) };

const { PANEL_COPY, panelModel, wrapText, hitRegion } = await import('../xr-panel.js');
const { characterBounds, wrapAngle, XrCompanion } = await import('../xr-whale.js');
const { parseState, readMirror, xrSupport } = await import('../xr-room.js');
const { presenceFor } = await import('../xr-scene.js');

const zh = PANEL_COPY.zh;
const session = { session: true, canTalk: true };

test('the card shows the right block for each voice state', () => {
  const offline = panelModel({}, {});
  assert.equal(offline.tone, 'offline');
  assert.equal(offline.reply, zh.noSession);
  assert.equal(offline.talk.enabled, false);

  const idle = panelModel(session, { reply: '  ' });
  assert.equal(idle.tone, 'idle');
  assert.equal(idle.status, zh.ready);
  assert.equal(idle.reply, zh.empty);
  assert.equal(idle.replyIsPlaceholder, true);
  assert.equal(idle.heard, null);
  assert.equal(idle.stop, null);
  assert.deepEqual(idle.talk, { id: 'talk', label: zh.talk, enabled: true, active: false });

  const recording = panelModel({ ...session, statusState: 'recording', status: '松开结束', recording: true, canStop: true }, { heard: '海豚为什么' });
  assert.equal(recording.tone, 'recording');
  assert.equal(recording.status, '松开结束');
  assert.deepEqual(recording.heard, { label: zh.hearing, text: '海豚为什么', tone: 'recording', actions: [] });
  assert.deepEqual(recording.talk, { id: 'talk', label: zh.release, enabled: true, active: true });
  assert.deepEqual(recording.stop, { id: 'stop', label: zh.stop, enabled: true });

  const transcribing = panelModel({ ...session, transcribing: true, canTalk: false }, { heard: '海豚' });
  assert.equal(transcribing.heard.label, zh.transcribing);
  assert.equal(transcribing.talk.enabled, false);

  const replying = panelModel({ ...session, statusState: 'speaking', status: '小澜正在说…' }, { reply: '它们在玩！' });
  assert.equal(replying.tone, 'speaking');
  assert.equal(replying.reply, '它们在玩！');
  assert.equal(replying.replyIsPlaceholder, false);
});

test('review and draft blocks carry only the actions the app would accept', () => {
  const transcript = panelModel({ ...session, review: { kind: 'transcript', text: '你好' }, canReview: false }, {});
  assert.deepEqual(transcript.heard.actions.map(a => [a.id, a.enabled]), [['confirm', false], ['redo', true]]);
  assert.equal(transcript.heard.text, '你好');

  const submission = panelModel({ ...session, review: { kind: 'submission', text: '录到的' }, canReview: true }, {});
  assert.deepEqual(submission.heard.actions.map(a => [a.id, a.enabled]), [['adopt', true], ['discard', true]]);

  const draft = panelModel({ ...session, draft: '  要发送的  ', canSend: true }, {});
  assert.equal(draft.heard.text, '要发送的');
  assert.deepEqual(draft.heard.actions.map(a => [a.id, a.enabled]), [['send', true], ['clear', true]]);
  assert.equal(panelModel({ ...session, draft: '草稿', canSend: false, canClear: false }, {}).heard.actions.every(a => !a.enabled), true);
  assert.equal(panelModel({ ...session, draft: '   ' }, {}).heard, null);

  // A recording in progress takes the block over from any draft.
  assert.equal(panelModel({ ...session, draft: '草稿', recording: true }, {}).heard.label, zh.hearing);
});

test('errors, language, input kind and room mode change the card copy', () => {
  assert.equal(panelModel({ ...session, error: '麦克风不可用' }, {}).tone, 'error');
  assert.equal(panelModel({ error: '麦克风不可用' }, {}).tone, 'offline');
  assert.equal(panelModel({ ...session, error: 'x' }, {}).error, 'x');
  assert.equal(panelModel(session, {}, { lang: 'en' }).talk.label, PANEL_COPY.en.talk);
  assert.equal(panelModel(session, {}, { lang: 'fr' }).talk.label, zh.talk);
  assert.equal(panelModel(session, {}, { input: 'hand' }).hint, zh.hintHand);
  assert.equal(panelModel(session, {}).exit.label, zh.exit);
  assert.equal(panelModel(session, {}, { mode: 'ar' }).exit.label, zh.exitMr);
  assert.equal(panelModel(session, {}, { mode: 'ar', lang: 'en' }).exit.label, 'Exit MR');
});

test('text wraps by width: CJK anywhere, Latin at spaces, no closing punctuation first', () => {
  const measure = text => Array.from(text).length;
  assert.deepEqual(wrapText('海豚为什么会跳出水面', 4, measure), ['海豚为什', '么会跳出', '水面']);
  assert.deepEqual(wrapText('你好，世界。', 2, measure), ['你好，', '世界。']);
  assert.deepEqual(wrapText('Hold the trigger and talk', 10, measure), ['Hold the', 'trigger', 'and talk']);
  assert.deepEqual(wrapText('第一段\n\n第二段\n\n', 8, measure), ['第一段', '', '第二段']);
  assert.deepEqual(wrapText('  a   b  ', 8, measure), ['a b']);
  assert.deepEqual(wrapText(null, 8, measure), []);
});

test('the top-most region under a point wins and outside points miss', () => {
  const regions = [{ id: 'card', x: 0, y: 0, w: 100, h: 100 }, { id: 'send', x: 60, y: 60, w: 30, h: 20 }];
  assert.equal(hitRegion(regions, 70, 70), 1);
  assert.equal(hitRegion(regions, 10, 10), 0);
  assert.equal(hitRegion(regions, 60, 80), 1);
  assert.equal(hitRegion(regions, 101, 50), -1);
});

test('state and mirror parsing tolerate anything the page might hold', () => {
  assert.deepEqual(parseState('{"canTalk":true}'), { canTalk: true });
  assert.deepEqual(parseState('{oops'), {});
  assert.deepEqual(parseState('[1,2]'), {});
  assert.deepEqual(parseState('null'), {});
  assert.deepEqual(parseState(null), {});

  const nodes = {
    '.voice-subtitles .message-bubble': { textContent: '  它们\n  在玩  ' },
    '.voice-live-caption .live-transcript-text': { textContent: '海豚 ' },
  };
  assert.deepEqual(readMirror({ querySelector: key => nodes[key] ?? null }), { reply: '它们 在玩', heard: '海豚' });
  const persisted = { '.voice-subtitles .voice-caption-content': { textContent: '上一句回答' } };
  assert.deepEqual(readMirror({ querySelector: key => persisted[key] ?? null }), { reply: '上一句回答', heard: '' });
  assert.deepEqual(readMirror(null), { reply: '', heard: '' });
});

test('support reports each session mode, the address and headset browsers', async () => {
  const nav = (userAgent, modes, fail = false) => ({
    userAgent,
    xr: { isSessionSupported: async mode => { if (fail) throw new Error('blocked'); return modes.includes(mode); } },
  });
  const secure = { isSecureContext: true };
  const pico = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) PicoBrowser/4.0 Chrome/126.0 VR Safari/537.36';
  assert.deepEqual(await xrSupport(nav(pico, ['immersive-vr', 'immersive-ar']), secure), { vr: true, ar: true, secure: true, headset: true });
  assert.deepEqual(await xrSupport(nav('OculusBrowser/35.0', ['immersive-vr']), secure), { vr: true, ar: false, secure: true, headset: true });
  assert.deepEqual(await xrSupport(nav('Chrome/126 Safari/537.36', []), secure), { vr: false, ar: false, secure: true, headset: false });
  assert.deepEqual(await xrSupport(nav(pico, ['immersive-vr'], true), secure), { vr: false, ar: false, secure: true, headset: true });
  // Over a LAN address the browser hides navigator.xr entirely.
  assert.deepEqual(await xrSupport({ userAgent: pico }, { isSecureContext: false }), { vr: false, ar: false, secure: false, headset: true });
});

test('session visibility maps to room presence', () => {
  assert.equal(presenceFor('visible'), 'visible');
  assert.equal(presenceFor('visible-blurred'), 'blurred');
  assert.equal(presenceFor('hidden'), 'hidden');
  assert.equal(presenceFor(undefined), 'hidden');
});

test('without an open room the page keeps its own animation frames', async () => {
  assert.equal(typeof globalThis.aiTutorXr.support, 'function');
  assert.equal(globalThis.aiTutorXr.requestFrame(() => {}), 0);
  assert.equal(globalThis.aiTutorXr.presenting, false);
  assert.ok(registered.get('ai-tutor-xr-room'));
});

test('angles wrap into one turn and character bounds come from the art', () => {
  assert.ok(Math.abs(Math.abs(wrapAngle(3 * Math.PI)) - Math.PI) < 1e-9);
  assert.ok(Math.abs(wrapAngle(-1.5 * Math.PI) - 0.5 * Math.PI) < 1e-9);
  assert.equal(wrapAngle(0.25), 0.25);
  const bounds = characterBounds({
    canvasW: 1000, canvasH: 2000,
    anchors: { neck: [0.5, 0.2], eyeL: [0.45, 0.16], eyeR: [0.55, 0.18] },
    layers: [{ bbox: [0.2, 0.05, 0.8, 0.6] }, { bbox: [0.3, 0.4, 0.7, 0.98] }],
  });
  assert.ok(Math.abs(bounds.top - 0.9) < 1e-9);
  assert.ok(Math.abs(bounds.bottom - -0.96) < 1e-9);
  assert.equal(bounds.axisX, 0);
  assert.ok(Math.abs(bounds.eyeY - 0.66) < 1e-9);
});

// A small character with every part the rig moves by name.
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
  layers: LAYER_IDS.map(id => ({ id, cols: 4, rows: 4, bbox: id === 'body' ? [0.2, 0.18, 0.8, 0.99] : id === 'ahoge' ? [0.42, 0.03, 0.5, 0.1] : [0.35, 0.1, 0.62, 0.3] })),
};
const IMAGES = LAYER_IDS.map(() => ({ width: 8, height: 8 }));

function companionAt(options = {}) {
  const companion = new XrCompanion(options);
  companion.install({ manifest: MANIFEST, images: IMAGES });
  const viewer = { x: 0, y: 1.2, z: 0 };
  companion.placeAt({ x: 0, y: 0, z: -1.45, clone() { return this; } }, viewer);
  return { companion, viewer };
}

function run(companion, viewer, seconds, dt = 1 / 72) {
  for (let t = 0; t < seconds; t += dt) companion.update(dt, viewer);
}

test('Xiao Lan stands on the floor at her height, already facing the child', () => {
  const { companion } = companionAt();
  const bounds = characterBounds(MANIFEST);
  const scale = companion.figure.scale.x;
  assert.ok(Math.abs((bounds.top - bounds.bottom) * scale - 1.45) < 1e-9);
  assert.ok(Math.abs(companion.figure.position.y + bounds.bottom * scale) < 1e-9);
  assert.equal(companion.root.rotation.y, 0);
  assert.ok(companion.eyeHeight > 1.1 && companion.eyeHeight < 1.45);
  companion.dispose();
});

test('small moves turn only her head and eyes; large ones turn her body too', () => {
  const { companion, viewer } = companionAt();
  // A step to the side: about 12 degrees, inside the dead zone.
  viewer.x = 0.3;
  run(companion, viewer, 1);
  assert.equal(companion.turning, false);
  assert.equal(companion.bodyYaw, 0);
  const look = companion.rig.viewerLook;
  assert.ok(look.yaw > 11 && look.yaw < 12.5, `yaw ${look.yaw}`);
  assert.ok(companion.rig.viewerHead().x > 0, 'head turns toward the child');

  // Walking round to her side: the body follows and settles facing the child.
  viewer.z = -1.45 + 1.45 * Math.cos(Math.PI / 3);
  viewer.x = 1.45 * Math.sin(Math.PI / 3);
  run(companion, viewer, 0.1);
  assert.equal(companion.turning, true);
  run(companion, viewer, 4);
  const target = Math.atan2(viewer.x, viewer.z + 1.45);
  assert.ok(Math.abs(wrapAngle(companion.bodyYaw - target)) < (3 * Math.PI) / 180);
  assert.equal(companion.turning, false);
  assert.ok(Math.abs(companion.rig.viewerLook.yaw) < 3);
  companion.dispose();
});

test('her look follows the child without touching the hardware head pose', () => {
  const { companion, viewer } = companionAt();
  viewer.y = 1.6;
  run(companion, viewer, 0.5);
  assert.ok(companion.rig.viewerLook.pitch > 5, 'looks up at a taller viewer');
  viewer.y = 0.9;
  run(companion, viewer, 0.5);
  assert.ok(companion.rig.viewerLook.pitch < 0, 'looks down at a seated child');
  assert.deepEqual(companion.rig.hardware, { yaw: 0, pitch: 0 });
  companion.dispose();
});

test('reduced motion draws only when her look changes and skips greetings', () => {
  const { companion, viewer } = companionAt({ reducedMotion: true });
  let steps = 0;
  const step = companion.rig.step.bind(companion.rig);
  companion.rig.step = (dt, options) => { steps++; assert.equal(dt, 0); assert.equal(options?.still, true); return step(dt, options); };
  run(companion, viewer, 0.4);
  assert.ok(steps <= 1, `steps ${steps}`);
  viewer.x = 0.2;
  run(companion, viewer, 0.1);
  assert.ok(steps >= 2);
  companion.greet();
  assert.equal(companion.rig.gesture, null);
  companion.dispose();
});

test('moods outside the set fall back to idle', () => {
  const { companion } = companionAt();
  companion.setMood('speaking');
  assert.equal(companion.mood, 'speaking');
  companion.setMood('dancing');
  assert.equal(companion.mood, 'idle');
  companion.dispose();
});
