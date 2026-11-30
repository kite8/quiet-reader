'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const nativeSource = fs.readFileSync(path.join(__dirname, '../src/native-reader.js'), 'utf8');
const automationSource = fs.readFileSync(path.join(__dirname, '../src/automation.js'), 'utf8');
let nonceCounter = 0;

function harness(options = {}) {
  let now = options.now ?? 1700000000000, nextTimer = 1;
  const timers = new Map(), events = new Map(), windowEvents = new Map(), documentEvents = new Map(), observers = [];
  const local = options.local || new Map(), session = options.session || new Map();
  const settings = {
    readingMode: 'native', popupEnabled: false, autoScroll: false, autoNext: false, autoLike: false,
    pauseWhenHidden: true, pauseOnInteraction: true, scheduleEnabled: false, queueScope: 'current',
    speed: 'normal', maxTopics: 20, maxMinutes: 30, maxFloors: 0, topicTimeoutSeconds: 30,
    maxLikes: 5, likeProbability: 50, likeMainOnly: true, showReactions: true,
    resumeReading: false, ...options.settings,
  };
  const env = { scrollY: 0, navigations: [], requests: [], seen: [], local, session, composer: null, boundary: null, nodes: [] };
  const location = {
    origin: 'https://example.test', href: options.url || 'https://example.test/t/-/101/1',
    assign(url) { env.navigations.push(url); },
  };
  const initialUrl = location.href;
  function parse(href) {
    const url = new URL(href, location.origin), parts = url.pathname.split('/').filter(Boolean);
    if (url.origin !== location.origin || parts[0] !== 't') return null;
    const index = /^\d+$/.test(parts[1] || '') ? 1 : 2;
    return /^\d+$/.test(parts[index] || '') ? { topicId: Number(parts[index]), targetPostNumber: Number(parts[index + 1]) || null } : null;
  }
  const topicId = parse(location.href)?.topicId || 101;
  const stream = Array.from({ length: 4 }, (_, index) => topicId * 1000 + index + 1);
  class Element {
    constructor(top = 0, height = 1000) { this.top = top; this.height = height; this.isConnected = true; }
    getBoundingClientRect() { return { top: this.top - env.scrollY, bottom: this.top + this.height - env.scrollY, height: this.height, width: 800 }; }
    getClientRects() { return this.height > 0 ? [this.getBoundingClientRect()] : []; }
    hasAttribute() { return false; }
  }
  function makePost(number) {
    const content = new Element((number - 1) * 1000);
    const wrapper = { dataset: { postNumber: String(number) } };
    const article = new Element((number - 1) * 1000);
    article.dataset = { postId: String(stream[number - 1]), topicId: String(topicId) };
    article.id = 'post_' + number;
    article.content = content;
    article.closest = selector => selector === '[data-post-number]' ? wrapper : null;
    article.querySelector = () => content;
    return article;
  }
  env.nodes = [1, 2, 3, 4].map(makePost);
  const root = new Element(0, 5200);
  Object.assign(root, { clientHeight: 600, clientWidth: 800, scrollHeight: 5200 });
  Object.defineProperty(root, 'scrollTop', { get: () => env.scrollY, set: value => { env.scrollY = value; } });
  const document = {
    visibilityState: options.visibility || 'visible', body: root, documentElement: root, scrollingElement: root,
    querySelector(selector) {
      if (selector === '#reply-control') return env.composer;
      if (selector.includes('post-stream__bottom-boundary')) return env.boundary;
      return null;
    },
    querySelectorAll(selector) { return selector.includes('article[data-post-id]') ? env.nodes : []; },
    addEventListener(name, callback) { if (!documentEvents.has(name)) documentEvents.set(name, []); documentEvents.get(name).push(callback); },
  };
  const LDR = {
    settings: { get: key => settings[key], set(key, value) { const previous = settings[key]; settings[key] = value; LDR.emit('settings:changed', { key, value, previous }); } },
    on(name, callback) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(callback); return () => events.get(name).delete(callback); },
    emit(name, payload) { for (const callback of events.get(name) || []) callback(payload); }, log() {},
    progress: {
      ensureIdentity: async () => ({ authenticated: true, id: 1 }),
      ingestServer() {},
      recordSeen(id, post) { env.seen.push({ topicId: id, ...post }); },
      resolveStart: async () => ({ postNumber: env.startFloor || 1 }),
    },
  };
  LDR.reader = {
    parseTopicHref: parse,
    getCurrent: () => LDR.nativeReader.getCurrent(),
    open: (...args) => LDR.nativeReader.open(...args),
    listTopics: () => [{ id: 101 }, { id: 102 }],
  };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  function addTimer(callback, delay, interval = false) {
    const id = nextTimer++;
    timers.set(id, { callback, due: now + delay, delay, interval });
    return id;
  }
  const storage = map => ({ getItem: key => map.get(key) || null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) });
  const context = {
    LDR, document, location, URL, DOMException, AbortController, Element, Date: ClockDate,
    crypto: { randomUUID: () => 'test-nonce-' + ++nonceCounter }, Math,
    window: {
      innerHeight: 600, innerWidth: 800,
      scrollBy({ top }) { env.scrollY = Math.max(0, Math.min(4600, env.scrollY + top)); },
      addEventListener(name, callback) { if (!windowEvents.has(name)) windowEvents.set(name, []); windowEvents.get(name).push(callback); },
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() { this.connected = true; }
      disconnect() { this.connected = false; }
    },
    localStorage: storage(local), sessionStorage: storage(session),
    performance: { getEntriesByType: () => [{ name: initialUrl, type: options.navigationType || 'navigate' }] },
    history: { state: null, replaceState(state, title, url) { location.href = url; } },
    setTimeout: (callback, delay) => addTimer(callback, delay), clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => addTimer(callback, delay, true), clearInterval: id => timers.delete(id),
    async fetch(url, request) {
      env.requests.push({ url, method: request?.method || 'GET' });
      const requestedId = Number(/\/t\/(\d+)\.json/.exec(url)?.[1]) || topicId;
      const requestedStream = Array.from({ length: 4 }, (_, index) => requestedId * 1000 + index + 1);
      return { ok: true, json: async () => ({ id: requestedId, slug: 'actual-topic-' + requestedId,
        post_stream: { stream: requestedStream, posts: requestedStream.map((id, index) => ({ id, post_number: index + 1 })) } }) };
    },
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  async function tick(milliseconds) {
    const end = now + milliseconds;
    let count = 0;
    await flush();
    while (true) {
      let next;
      for (const entry of timers) if (entry[1].due <= end && (!next || entry[1].due < next[1].due)) next = entry;
      if (!next) break;
      assert.ok(++count < 20000, 'timers must make progress');
      const [id, timer] = next;
      now = timer.due;
      if (timer.interval) timer.due += timer.delay; else timers.delete(id);
      timer.callback();
      await flush();
    }
    now = end;
    await flush();
  }
  async function until(predicate) {
    for (let elapsed = 0; elapsed < 20000 && !predicate(); elapsed += 100) await tick(100);
    assert.ok(predicate(), 'expected state should be reached');
  }
  vm.runInNewContext(nativeSource + '\n' + automationSource, context);
  LDR.nativeReader.init();
  LDR.automation.init();
  return Object.assign(env, {
    LDR, tick, until, location, api: LDR.automation, native: LDR.nativeReader, now: () => now,
    set: (key, value) => LDR.settings.set(key, value),
    emitWindow(name) { for (const callback of windowEvents.get(name) || []) callback({}); },
    visibility(value) { document.visibilityState = value; for (const callback of documentEvents.get('visibilitychange') || []) callback({}); },
    mutate() { observers.filter(item => item.connected).forEach(item => item.callback()); },
  });
}

async function pendingNavigation() {
  const h = harness({ settings: { autoScroll: true, autoNext: true } });
  await h.tick(100);
  h.scrollY = 3408;
  await h.api.start();
  await h.until(() => h.navigations.length === 1);
  return h;
}

function composerFixture({ state = 'closed', editors = [], markers = [], shown = true } = {}) {
  const classes = new Set(state.split(/\s+/));
  return {
    classList: { contains: name => classes.has(name) },
    querySelectorAll: selector => selector.startsWith('textarea') ? editors : [],
    querySelector: selector => markers.includes(selector) ? {} : null,
    getClientRects: () => shown ? [{}] : [],
  };
}

test('native reads the original DOM and records only local visible evidence', async () => {
  const h = harness();
  await h.tick(2100);
  const session = h.native.getCurrent();
  assert.equal(session.mode, 'native');
  assert.equal(session.capabilities.autoLike, false);
  assert.equal(session.getPosts().length, 4);
  assert.deepEqual(h.seen.map(post => post.number), [1]);
  assert.ok(h.requests.every(request => request.method === 'GET'));
  assert.deepEqual(h.navigations, []);
});

test('native end requires the real final post, not an early or hidden boundary', async () => {
  const h = harness();
  await h.tick(100);
  const session = h.native.getCurrent();
  const allPosts = h.nodes;
  h.boundary = { getBoundingClientRect: () => ({ top: 100, bottom: 101, width: 800, height: 1 }) };
  h.nodes = h.nodes.slice(0, 2);
  h.scrollY = 2000;
  assert.equal(session.getScrollState().atBottom, false);
  h.boundary = { getBoundingClientRect: () => ({ top: 0, bottom: 0, width: 0, height: 0 }) };
  assert.equal(session.getScrollState().atBottom, false);
  assert.equal(session.getState().hasMore, true);
  h.nodes = allPosts;
  h.scrollY = 3408;
  assert.equal(session.getScrollState().atBottom, true);
  h.nodes[3].content.height = 0;
  assert.equal(session.getScrollState().atBottom, false);
});

test('native scroll operates with popup interception disabled and freezes on pause/stop', async () => {
  const h = harness({ settings: { autoScroll: true } });
  await h.tick(100);
  await h.api.start();
  await h.until(() => h.scrollY > 0);
  h.api.pause();
  const paused = h.scrollY;
  await h.tick(5000);
  assert.equal(h.scrollY, paused);
  await h.api.resume();
  await h.until(() => h.scrollY > paused);
  h.api.stop();
  const stopped = h.scrollY;
  await h.tick(5000);
  assert.equal(h.scrollY, stopped);
});

test('autoLike alone cannot start native mode', async () => {
  const h = harness({ settings: { autoLike: true } });
  await h.api.start();
  await h.tick(5000);
  assert.equal(h.api.getState().state, 'stopped');
  assert.equal(h.scrollY, 0);
  assert.ok(h.requests.every(request => request.method === 'GET'));
});

test('empty native content times out as failure and never counts as completion', async () => {
  const h = harness({ settings: { autoScroll: true, autoNext: true } });
  await h.tick(100);
  await h.api.start();
  h.nodes = [];
  await h.tick(31000);
  assert.equal(h.api.getState().state, 'error');
  assert.equal(h.api.getState().completedTopics, 0);
  assert.deepEqual(h.navigations, []);
});

test('native draft checks prevent navigation and retain the original content', async () => {
  const h = harness();
  await h.tick(100);
  const textarea = { value: 'unsent text' };
  h.composer = { querySelectorAll: selector => selector.startsWith('textarea') ? [textarea] : [], getClientRects: () => [{}] };
  await assert.rejects(h.native.open(102), /未发送/);
  assert.equal(textarea.value, 'unsent text');
  assert.deepEqual(h.navigations, []);
});

test('empty native composer shells and placeholder UI do not count as drafts', async () => {
  const h = harness();
  for (const composer of [
    composerFixture(),
    composerFixture({ markers: ['.grippie', '.draft-text', '.saving-text'] }),
    composerFixture({ state: 'open', markers: ['.grippie', '.editor-placeholder'] }),
    composerFixture({ state: 'open', editors: [{ value: '  \n' }, { textContent: '' }] }),
    composerFixture({ state: 'saving created-post', markers: ['.saving-text', '.draft-text'] }),
  ]) {
    h.composer = composer;
    assert.equal(h.native.hasDrafts(), false);
  }
  h.composer = composerFixture();
  void h.native.open(102).catch(() => {});
  await h.until(() => h.navigations.length === 1);
  assert.equal(new URL(h.navigations[0]).pathname, '/t/actual-topic-102/102/1');
});

test('actual text, collapsed drafts, active saves and uploads retain draft protection', async () => {
  const h = harness();
  for (const [name, composer] of [
    ['reply text', composerFixture({ state: 'open', editors: [{ value: 'Unsent reply' }] })],
    ['title only', composerFixture({ state: 'open', editors: [{ value: 'Unsent title', id: 'reply-title' }] })],
    ['rich text', composerFixture({ state: 'open', editors: [{ textContent: 'Unsent rich-text reply' }] })],
    ['hidden input', composerFixture({ editors: [{ value: 'Collapsed unsent text' }], shown: false })],
    ['collapsed draft without editor', composerFixture({ state: 'draft', markers: ['.draft-text', '.saving-text'] })],
    ['saving in progress', composerFixture({ state: 'saving', markers: ['.saving-text', '.draft-text'] })],
    ['upload in progress', composerFixture({ state: 'open', markers: ['#file-uploading'] })],
    ['hidden upload in progress', composerFixture({ state: 'draft', markers: ['#file-uploading'], shown: false })],
  ]) {
    h.composer = composer;
    assert.equal(h.native.hasDrafts(), true, name);
    await assert.rejects(h.native.open(102), /未发送/, name);
  }
  assert.deepEqual(h.navigations, []);
});

test('one authorized native navigation carries its queue and consumes the handoff once', async () => {
  const h = await pendingNavigation();
  const url = h.navigations[0];
  assert.equal(new URL(url).pathname, '/t/actual-topic-102/102/1');
  h.emitWindow('pagehide');
  const next = harness({ url, now: h.now() + 1, local: h.local, session: h.session, settings: { autoScroll: true, autoNext: true } });
  await next.until(() => next.scrollY > 0);
  assert.equal(next.api.getState().completedTopics, 1);
  assert.equal(next.api.getState().currentTopicId, 102);
  assert.equal(new URL(next.location.href).searchParams.has('qrnav'), false);
  assert.equal(next.session.has('quiet_reader_native_handoff_v1'), false);
  next.api.stop();
  const replay = harness({ url, local: h.local, session: h.session, settings: { autoScroll: true } });
  await replay.tick(3000);
  assert.equal(replay.api.getState().state, 'idle');
  assert.equal(replay.scrollY, 0);
});

test('wrong nonce/floor, refresh, expiration and another tab cannot resume a handoff', async () => {
  for (const variant of ['nonce', 'floor', 'reload', 'expired', 'other-tab']) {
    const h = await pendingNavigation();
    const url = new URL(h.navigations[0]);
    if (variant === 'nonce') url.searchParams.set('qrnav', 'wrong');
    if (variant === 'floor') url.pathname = '/t/-/102/2';
    h.emitWindow('pagehide');
    const next = harness({
      url: url.href, now: h.now() + (variant === 'expired' ? 46000 : 1), local: h.local,
      session: variant === 'other-tab' ? new Map() : h.session,
      navigationType: variant === 'reload' ? 'reload' : 'navigate', settings: { autoScroll: true, autoNext: true },
    });
    await next.tick(4000);
    assert.equal(next.api.getState().state, 'idle', variant);
    assert.equal(next.scrollY, 0, variant);
  }
});

test('pause is preserved across a pending native navigation; stop cancels its continuation', async () => {
  for (const action of ['pause', 'stop']) {
    const h = await pendingNavigation();
    h.api[action]();
    h.emitWindow('pagehide');
    const next = harness({ url: h.navigations[0], now: h.now() + 1, local: h.local, session: h.session,
      settings: { autoScroll: true, autoNext: true } });
    await next.tick(5000);
    assert.equal(next.api.getState().state, action === 'pause' ? 'paused' : 'idle');
    assert.equal(next.scrollY, 0);
  }
});

test('manual pause survives a destination loading in the background', async () => {
  const h = await pendingNavigation();
  h.api.pause('manual');
  h.emitWindow('pagehide');
  const next = harness({ url: h.navigations[0], now: h.now() + 1, local: h.local, session: h.session,
    visibility: 'hidden', settings: { autoScroll: true, autoNext: true } });
  await next.tick(3000);
  next.visibility('visible');
  await next.tick(5000);
  assert.equal(next.api.getState().state, 'paused');
  assert.equal(next.scrollY, 0);
});

test('Next while paused stays paused even if the departing page becomes hidden', async () => {
  const h = harness({ settings: { autoScroll: true } });
  await h.tick(100);
  await h.api.start();
  h.api.pause();
  void h.api.next();
  await h.until(() => h.navigations.length === 1);
  h.visibility('hidden');
  h.emitWindow('pagehide');
  const next = harness({ url: h.navigations[0], now: h.now() + 1, local: h.local, session: h.session,
    settings: { autoScroll: true } });
  await next.tick(5000);
  assert.equal(next.api.getState().state, 'paused');
  assert.equal(next.scrollY, 0);
});

test('turning autoNext off during native resume lookup prevents navigation', async () => {
  const h = harness({ settings: { autoScroll: true, autoNext: true, resumeReading: true } });
  let resolve, lookups = 0;
  h.LDR.progress.resolveStart = () => { lookups++; return new Promise(done => { resolve = done; }); };
  await h.tick(100);
  h.scrollY = 3408;
  await h.api.start();
  await h.until(() => lookups === 1);
  h.set('autoNext', false);
  resolve({ postNumber: 1 });
  await h.tick(3000);
  assert.equal(h.api.getState().state, 'finished');
  assert.deepEqual(h.navigations, []);
});

test('pausing native resume lookup keeps the pending topic available for Resume', async () => {
  const h = harness({ settings: { autoScroll: true, autoNext: true, resumeReading: true } });
  let resolve, lookups = 0;
  h.LDR.progress.resolveStart = () => {
    if (++lookups === 1) return new Promise(done => { resolve = done; });
    return Promise.resolve({ postNumber: 1 });
  };
  await h.tick(100);
  h.scrollY = 3408;
  await h.api.start();
  await h.until(() => lookups === 1);
  h.api.pause();
  resolve({ postNumber: 1 });
  await h.tick(3000);
  assert.deepEqual(h.navigations, []);
  await h.api.resume();
  await h.until(() => h.navigations.length === 1);
  assert.equal(new URL(h.navigations[0]).pathname, '/t/actual-topic-102/102/1');
});
