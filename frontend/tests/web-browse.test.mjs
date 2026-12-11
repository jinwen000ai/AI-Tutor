// No browser, headset, server or network is used. The shared web page's
// pure parts run directly: the voice page panel's address and cover, the
// headset screen's toolbar, and the room card's draft actions.
import assert from 'node:assert/strict';
import { test } from 'node:test';

// Just enough of the element registry for the custom elements to load.
const registered = new Map();
globalThis.HTMLElement ??= class extends EventTarget {};
globalThis.customElements ??= { get: name => registered.get(name), define: (name, constructor) => registered.set(name, constructor) };

const { coverFor, displayUrl, WEB_COPY } = await import('../web-panel.js');
const { screenUv, toolbarModel, webOpen, WEB_ROOM_COPY } = await import('../xr-web.js');
const { PANEL_COPY, panelModel } = await import('../xr-panel.js');

test('the address bar shows web addresses only, without the scheme', () => {
  assert.equal(displayUrl('https://www.bing.com/'), 'www.bing.com');
  assert.equal(displayUrl('https://zh.wikipedia.org/wiki/%E9%B2%B8'), 'zh.wikipedia.org/wiki/%E9%B2%B8');
  assert.equal(displayUrl('http://example.com/a/'), 'example.com/a/');
  assert.equal(displayUrl(' HTTPS://Example.com '), 'Example.com');
  assert.equal(displayUrl('about:blank'), '');
  assert.equal(displayUrl('chrome-error://chromewebdata/'), '');
  assert.equal(displayUrl(undefined), '');
});

test('the cover hides a showing page only for an error', () => {
  const zh = WEB_COPY.zh;
  const ready = { state: 'ready', url: 'https://example.com/' };
  assert.equal(coverFor({ state: ready, hasFrame: true, connected: true }), null);
  assert.deepEqual(coverFor({ state: ready, busy: 'history', hasFrame: true, connected: true }), null);
  assert.deepEqual(coverFor({ state: ready, hasFrame: false, connected: true }), { kind: 'busy', text: zh.loading, retry: false });
  assert.deepEqual(coverFor({ state: ready, hasFrame: false, connected: false }), { kind: 'busy', text: zh.connecting, retry: false });
  assert.deepEqual(coverFor({ state: { state: 'off' }, busy: 'open' }), { kind: 'busy', text: zh.opening, retry: false });
  assert.deepEqual(coverFor({ state: { state: 'starting' } }), { kind: 'busy', text: zh.opening, retry: false });
  assert.deepEqual(coverFor({ state: { state: 'off' } }), { kind: 'idle', text: zh.closed, retry: true });
  assert.deepEqual(coverFor({ state: null }), { kind: 'idle', text: zh.closed, retry: true });
  const failed = coverFor({ state: { state: 'error', error: '没能打开一起看的网页：这台电脑上没有找到 Microsoft Edge 或 Chrome' }, hasFrame: true });
  assert.equal(failed.kind, 'error');
  assert.equal(failed.retry, true);
  assert.match(failed.text, /Edge/);
  assert.equal(coverFor({ state: { state: 'error' }, lang: 'en' }).text, WEB_COPY.en.closed);
});

test('the headset screen shows while a page is open, starting or failed', () => {
  assert.equal(webOpen({ state: 'ready' }), true);
  assert.equal(webOpen({ state: 'starting' }), true);
  assert.equal(webOpen({ state: 'error' }), true);
  assert.equal(webOpen({ state: 'off' }), false);
  assert.equal(webOpen(null), false);
});

test('the headset toolbar mirrors the page status', () => {
  const loading = toolbarModel({ state: 'ready', url: 'https://zh.wikipedia.org/wiki/x', title: ' 蓝鲸 ', loading: true, can_go_back: true, companion_reads_page: true });
  assert.equal(loading.title, '蓝鲸');
  assert.equal(loading.host, 'zh.wikipedia.org');
  assert.equal(loading.reader, true);
  assert.equal(loading.readerLabel, WEB_ROOM_COPY.zh.reader);
  assert.deepEqual(loading.buttons.map(b => [b.id, b.enabled]), [['web-back', true], ['web-forward', false], ['web-stop', true]]);
  assert.deepEqual(loading.scroll.map(b => [b.id, b.enabled]), [['web-page-up', true], ['web-page-down', true]]);
  assert.deepEqual(loading.close, { id: 'web-close', icon: 'close', enabled: true });

  const untitled = toolbarModel({ state: 'ready', url: 'https://example.com/', title: '' }, 'en');
  assert.equal(untitled.title, 'example.com');
  assert.equal(untitled.buttons[2].id, 'web-reload');

  const starting = toolbarModel({ state: 'starting', can_go_back: true }, 'en');
  assert.equal(starting.title, WEB_ROOM_COPY.en.untitled);
  assert.equal(starting.reader, false);
  assert.ok(starting.buttons.every(b => !b.enabled), 'nothing but close works before the page is ready');
  assert.ok(starting.scroll.every(b => !b.enabled));
  assert.equal(starting.close.enabled, true);
  assert.equal(toolbarModel({ state: 'ready', url: 'not a url' }).host, '');
});

test('ray hits on the screen become page fractions', () => {
  assert.deepEqual(screenUv({ x: 0.25, y: 0.75 }), { x: 0.25, y: 0.75 });
  assert.deepEqual(screenUv({ x: -0.1, y: 1.2 }), { x: 0, y: 1 });
  assert.equal(screenUv(null), null);
});

test('the room card offers the draft to the web only where it can go', () => {
  const zh = PANEL_COPY.zh;
  const base = { session: true, canTalk: true, draft: '蓝鲸有多大', canSend: true, canClear: true };
  const ids = model => model.heard.actions.map(action => [action.id, action.enabled]);

  assert.deepEqual(ids(panelModel(base, {})), [['send', true], ['clear', true]]);
  assert.deepEqual(
    ids(panelModel({ ...base, web: true, canWebSearch: true }, {})),
    [['send', true], ['web-search', true], ['clear', true]],
    'a computer with a browser can search, even before a page is open',
  );
  assert.deepEqual(
    ids(panelModel({ ...base, web: true, webReady: true, canWebSearch: false, canWebFill: true }, {})),
    [['send', true], ['web-search', false], ['web-fill', true], ['clear', true]],
  );
  const labels = panelModel({ ...base, web: true, webReady: true }, {}).heard.actions.map(action => action.label);
  assert.ok(labels.includes(zh.webSearch) && labels.includes(zh.webFill));
  assert.equal(panelModel({ ...base, webReady: true }, {}).heard.actions.length, 2, 'no browser, no web actions');
  // Review comes first: a waiting transcript never shows web actions.
  const review = panelModel({ ...base, web: true, webReady: true, review: { kind: 'transcript', text: '蓝鲸' } }, {});
  assert.deepEqual(review.heard.actions.map(action => action.id), ['confirm', 'redo']);
});

test('the hint tells the child how to use the page while browsing', () => {
  const zh = PANEL_COPY.zh;
  assert.equal(panelModel({ session: true }, {}, { browsing: true }).hint, zh.hintBrowsingController);
  assert.equal(panelModel({ session: true }, {}, { browsing: true, input: 'hand' }).hint, zh.hintBrowsingHand);
  assert.equal(panelModel({ session: true }, {}, { browsing: false }).hint, zh.hintController);
});
