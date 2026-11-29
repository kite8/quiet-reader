'use strict';

// No browser, packages, or real network requests. Execute the actual reader
// functions inside a small VM with controlled network and DOM boundaries.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/reader.js'), 'utf8');

function extract(start, end) {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `Missing source start: ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `Missing source end: ${end}`);
  return source.slice(first, last);
}

const likeHelpers = extract('  function likeInfo(', '  function parseTopicHref(');
const footerCode = extract('  function patchCoreLike(', '  function updateCommentsHeader(');
const automaticLikeCode = extract('      async likePost(postId) {', "      close(reason = 'user')")
  .trim().replace(/^async /, 'async function ').replace(/,\s*$/, '');
const readCode = extract('    function loadMore() {', '\n\n    try {\n      const results = await Promise.all');
const streamCode = extract('    function remember(posts) {', '    function updateBottom() {');
const windowCode = extract('    function positionAt(number) {', '    function showLoadError(');
const facadeCode = extract("  const POPUP_INTENT_KEY =", '  /* Title/notification/search interception');
const trackerCode = extract('  function createReadTracker(', '  /* ============ 6.');
const reactionCode = extract('  async function toggleReaction(', '  function reactionPanelHtml(');
const reactionUiCode = extract('  function updatePostReactions(', '  /* ============ 2.6.2');
const findPostCode = extract('  function findPostForNode(', '  function findPollForNode(');
const actionsCode = extract('  function bindActions(', '  /* ============ 12.');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function createLikeContext(number = 1) {
  const requests = [], alerts = [], floorCount = { textContent: 0 }, footerCount = { textContent: 0 };
  let finishRequest, rejectRequest, onClick;
  const post = { id: 10100 + number, post_number: number,
    actions_summary: [{ id: 2, count: 0, can_act: true, acted: false }] };
  const button = (count) => ({
    disabled: false, dataset: { acted: '0' }, classList: { toggle() {} },
    querySelector: (selector) => selector === '.ldp-like-count' ? count : {},
    addEventListener(name, callback) { if (name === 'click') this.clickHandler = callback; },
  });
  const floor = button(floorCount), footer = button(footerCount), reaction = button({});
  reaction.getAttribute = () => 'smile';
  const overlay = { querySelector: (selector) => selector === '.ldp-f-like' ? footer : footerCount };
  const node = { dataset: { postId: String(post.id), postNumber: String(number) },
    querySelector: (selector) => selector === '.ldp-like' ? floor : null,
    closest: (selector) => selector === '.ldp-overlay' ? overlay : null };
  const signal = new AbortController().signal;
  const context = {
    BASE: 'https://fixture.invalid', ICONS: { like: '' },
    LDR: { settings: { get: () => true } }, idToPost: new Map(),
    ctx: { postMap: new Map([[number, post]]), nodeMap: new Map([[number, node]]), signal, assertActive() {} },
    signal, overlay, renderReactions: () => '', refreshEmojiUrls() {},
    reactionImgHtml: () => '', closeReactionPanel() {}, alert: (message) => alerts.push(message),
    async apiSend(url, method) {
      requests.push(method);
      if (requests.length === 1) return new Promise((resolve, reject) => { finishRequest = resolve; rejectRequest = reject; });
      return context.reply || {};
    },
  };
  vm.createContext(context);
  vm.runInContext(`${likeHelpers}\n${footerCode}\n${automaticLikeCode}
    ${reactionCode}\n${reactionUiCode}\n${findPostCode}\n${actionsCode}
    this.bind = bindFooterLike; this.like = likePost; this.bindActions = bindActions;`, context);
  if (number === 1) context.bind(footer, footerCount, post, context.ctx);
  context.bindActions({ addEventListener(name, callback) { if (name === 'click') onClick = callback; } }, context.ctx);
  return { context, post, floor, footer, floorCount, footerCount, requests, alerts,
    finish: (response = {}) => finishRequest(response), fail: () => rejectRequest(new Error('fixture failure')),
    click: (kind) => onClick({ target: { closest(selector) {
      if (selector === '.ldp-post') return node;
      if (selector === '.ldp-like' && kind === 'core') return floor;
      if (selector === '.ldp-reaction' && kind === 'reaction') return reaction;
      return null;
    } }, preventDefault() {}, stopPropagation() {} }),
  };
}

async function testLikeStateAndLock() {
  const f = createLikeContext();
  const inFlight = f.context.like(f.post.id);
  assert.equal(f.footer.disabled, true);
  await f.footer.clickHandler(); // Synthetic click bypasses native disabled behavior.
  assert.deepEqual(f.requests, ['POST']);
  f.finish();
  assert.equal(await inFlight, true);
  assert.equal(f.footerCount.textContent, 1);
  assert.equal(f.footer.disabled, false);
  await f.footer.clickHandler();
  assert.deepEqual(f.requests, ['POST', 'DELETE'], 'The footer reads the current liked state');
  assert.equal(f.footerCount.textContent, 0);
  assert.equal(f.post.actions_summary[0].count, 0);
}

async function testAutomaticBlocksFloorCore() {
  const f = createLikeContext(2);
  const inFlight = f.context.like(f.post.id);
  assert.equal(f.floor.disabled, false, 'Exercise the model lock even when a stale button is enabled');
  await f.click('core');
  assert.deepEqual(f.requests, ['POST'], 'A manual reply like cannot race an automatic like');
  f.finish(); await inFlight;
  assert.equal(f.floorCount.textContent, 1);
  assert.equal(f.post.actions_summary[0].count, 1);
  assert.equal(f.post._qrLikePending, undefined);
}

async function testFloorCoreBlocksAutomatic() {
  const f = createLikeContext(2);
  const inFlight = f.click('core');
  assert.equal(await f.context.like(f.post.id), false);
  assert.deepEqual(f.requests, ['POST'], 'Automatic likes cannot race a manual reply like');
  f.finish(); await inFlight;
  assert.equal(f.floorCount.textContent, 1);
  assert.equal(f.floor.dataset.acted, '1');
  assert.equal(f.floor.disabled, false);
  assert.equal(f.post._qrLikePending, undefined);
}

async function testCustomReactionSharesLockWithoutFooterReentry() {
  const f = createLikeContext();
  const inFlight = f.click('reaction');
  assert.equal(await f.context.like(f.post.id), false);
  await f.click('core'); await f.footer.clickHandler();
  assert.deepEqual(f.requests, ['PUT'], 'All other entry points respect a pending custom reaction');
  f.finish({ current_user_reaction: { id: 'smile' }, reactions: [{ id: 'smile', count: 1 }] });
  await inFlight;
  assert.equal(f.floorCount.textContent, 1);
  assert.equal(f.footerCount.textContent, 1);
  f.context.reply = { current_user_reaction: null, reactions: [] };
  await f.footer.clickHandler();
  assert.deepEqual(f.requests, ['PUT', 'PUT'], 'The footer delegates before acquiring the reaction lock');
  assert.equal(f.post._qrLikePending, undefined);
  assert.equal(f.footer.disabled, false);
  assert.equal(f.footerCount.textContent, 0);
}

async function testReactionLocksReleaseAfterFailure() {
  for (const entry of ['auto', 'core', 'reaction', 'footer']) {
    const f = createLikeContext();
    const inFlight = entry === 'auto' ? f.context.like(f.post.id)
      : entry === 'footer' ? f.footer.clickHandler() : f.click(entry);
    f.fail(); await inFlight.catch(() => {});
    assert.equal(f.post._qrLikePending, undefined, `${entry} releases its lock`);
    assert.equal(f.floor.disabled, false);
    assert.equal(f.footer.disabled, false);
    assert.equal(f.post.actions_summary[0].count, 0);
  }
}

function makeNode(number) {
  const actions = { style: { display: 'none', setProperty(key, value) { this[key] = value; } } };
  return {
    dataset: { postId: String(number), postNumber: String(number) },
    isConnected: true, parentElement: null,
    classList: { add() {} },
    querySelector() { return actions; },
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this);
      this.parentElement = null; this.isConnected = false;
    },
    getBoundingClientRect() { return { top: number * 100 }; },
  };
}

function parent() {
  return { children: [], insertBefore(node, before) {
    node.remove();
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, node);
    node.parentElement = this; node.isConnected = true;
  }, appendChild(node) { this.insertBefore(node, null); } };
}

function createReadContext() {
  const stream = Array.from({ length: 100 }, (_, index) => index + 1);
  const nodes = new Map(stream.slice(0, 20).map((number) => [number, makeNode(number)]));
  const posts = new Map(stream.slice(0, 20).map(number => [number, { id:number, post_number:number }]));
  const topicEl = parent(), commentsEl = parent();
  nodes.forEach((node, number) => (number === 1 ? topicEl : commentsEl).appendChild(node));
  const context = {
    Promise, DOMException, Number, Set, Map,
    PAGE_SIZE: 20, BASE: 'https://fixture.invalid', signal: new AbortController().signal,
    session: { closed: false, ready: true, getPosts: () => [], hasDrafts: () => false },
    ctx: { nodeMap: nodes, postMap: posts, childLoads: new Map(), streamMode: true, assertActive() {} },
    postCache: new Map(posts), idToPost: new Map(posts), tracker: { observe() {} }, floorNavigator: null,
    LDR: { progress: { ingestServer() {} } },
    body: {
      scrollTop: 0, scrollHeight: 10000, clientHeight: 800,
      style: { overflowAnchor: '' }, getBoundingClientRect() { return { top: 0 }; },
    },
    downTip: { classList: { add() {}, remove() {} } },
    upTip: { classList: { add() {}, remove() {} } },
    overlay: { dataset: {} }, topicEl, commentsEl,
    renderPost: post => makeNode(post.post_number), updateCommentsHeader() {},
    missingTreeIds: () => [], applyReaderSettings() {}, updateBottom() {}, clearLoadError() {},
    showLoadError(error) { throw error; }, resolveTargetPostNumber: (number) => number,
  };
  vm.createContext(context);
  vm.runInContext(`
    let stream = ${JSON.stringify(stream)};
    let downCursor = 20, upCursor = 0, rootsPage = 0, mode = 'stream';
    let moreRoots = false, loadingInitial = false, topicId = 101;
    let downPromise = null, upPromise = null, expandPromise = null, navigationPromise = null;
    ${streamCode}\n${windowCode}
    ${readCode}
    this.more = loadMore; this.go = navigateFloor; this.expand = expandReplies;
    this.flat = switchToStream;
    this.state = () => ({ downCursor, upCursor, navigating: !!navigationPromise });
  `, context);
  return { context, stream };
}

async function testNavigationWaitsForPagination() {
  const { context, stream } = createReadContext();
  const calls = [];
  let releasePage;
  context.fetchPosts = async (ids) => {
    calls.push(`page:${ids[0]}`);
    if (ids[0] === 21) {
      await new Promise((resolve) => { releasePage = resolve; });
      calls.push('page-finished');
    }
    return ids.map((number) => ({ id: number, post_number: number }));
  };
  context.fetchJSON = async () => {
    calls.push('anchor');
    return { post_stream: {
      stream,
      posts: Array.from({ length: 20 }, (_, index) => ({ id: 60 + index, post_number: 60 + index })),
    } };
  };

  const page = context.more();
  const navigation = context.go(60);
  await nextTurn();
  assert.deepEqual(calls, ['page:21'], 'Navigation must not race the existing page request');
  assert.equal(context.state().navigating, true);
  releasePage();
  await Promise.all([page, navigation]);
  assert.deepEqual(calls, ['page:21', 'page-finished', 'anchor', 'page:55']);
  assert.equal(context.state().downCursor, 74);
  assert.deepEqual(context.commentsEl.children.map(node => Number(node.dataset.postNumber)),
    Array.from({ length:20 }, (_, i) => i + 55), 'Old windows are detached instead of being silently concatenated');
  assert.equal(context.state().navigating, false);

  await context.more();
  assert.equal(calls.at(-1), 'page:75', 'The old page cannot overwrite the new window cursor');
  assert.equal(context.state().downCursor, 94);
  await context.go(5);
  assert.equal(context.ctx.nodeMap.get(5).isConnected, true, 'A cached earlier node can be reattached');
  assert.equal(context.ctx.nodeMap.get(80).isConnected, false, 'A distant old node stays cached, not in the active window');
  assert.deepEqual(context.commentsEl.children.map(node => Number(node.dataset.postNumber)),
    Array.from({ length:19 }, (_, i) => i + 2));
}

async function testWrongAnchorUsesActualStreamIds() {
  const { context } = createReadContext(); const fetched = [];
  context.fetchJSON = async url => {
    const ids = new URL(url).searchParams.getAll('post_ids[]').map(Number);
    fetched.push(...ids);
    return { post_stream: { posts: (ids.length ? ids : Array.from({ length:20 }, (_, i) => i + 1))
      .map(number => ({ id:number, post_number:number })) } };
  };
  assert.equal(await context.go(80), 80);
  assert.equal(fetched.includes(80), true);
  assert.equal(context.ctx.nodeMap.get(80).isConnected, true);
  assert.deepEqual(context.commentsEl.children.map(node => Number(node.dataset.postNumber)),
    Array.from({ length:20 }, (_, i) => i + 75));
}

async function testWindowReplacementPreservesDraftsAndCachedChoices() {
  const { context } = createReadContext();
  const selectedNode = context.ctx.nodeMap.get(5); selectedNode.choice = 'selected';
  context.session.hasDrafts = () => true;
  await assert.rejects(context.go(80), /未发送/);
  await assert.rejects(context.flat(0, 1), /未发送/);
  assert.equal(context.commentsEl.children.length, 19);
  context.session.hasDrafts = () => false;
  context.fetchJSON = async url => {
    const ids = new URL(url).searchParams.getAll('post_ids[]').map(Number);
    return { post_stream: { posts: (ids.length ? ids : [80]).map(number => ({ id:number, post_number:number })) } };
  };
  await context.go(80); await context.go(5);
  assert.equal(context.ctx.nodeMap.get(5), selectedNode);
  assert.equal(selectedNode.choice, 'selected');
}

async function testEarlierExpandedContentIsRevisited() {
  const { context } = createReadContext();
  const oldNode = makeNode(2);
  oldNode.querySelector = () => ({ style: { display: 'block' } });
  const newNode = makeNode(3);
  let added = false;
  context.ctx.nodeMap = new Map([[2, oldNode]]);
  context.body.scrollTop = 500;
  context.body.getBoundingClientRect = () => ({ top: 100 });
  context.loadAllChildren = async () => {
    assert.equal(context.body.style.overflowAnchor, 'none', 'Anchoring is suspended while old branches grow');
    context.ctx.nodeMap.set(3, newNode);
    added = true;
  };
  context.session.getPosts = () => [
    { node: oldNode, content: { getBoundingClientRect: () => ({ top: 20 }) } },
    ...(added ? [{ node: newNode, content: { getBoundingClientRect: () => ({ top: 50 }) } }] : []),
  ];
  vm.runInContext("mode = 'nested'; ctx.streamMode = false;", context);

  await context.expand();
  assert.equal(context.body.scrollTop, 438, 'New content above the viewport must be passed again');
  assert.equal(context.body.style.overflowAnchor, '', 'The original anchoring style is restored');
}

function createFacadeContext(mode = 'popup', storage = new Map()) {
  const values = { readingMode:mode }, listeners = [], stops = [], opens = [], navigations = [];
  const state = { popupDraft:false, nativeDraft:false, native:null, entry:null };
  const context = {
    URL, Date, Number, JSON, Promise, Math, crypto:{ randomUUID:() => 'fixture-nonce' },
    CURRENT_SESSION:null, parseTopicHref:() => null, BASE:'https://fixture.invalid',
    sessionStorage:{ getItem:key => storage.get(key) || null, setItem:(key,value) => storage.set(key,value), removeItem:key => storage.delete(key) },
    location:{ href:'https://fixture.invalid/t/example/101/3', origin:'https://fixture.invalid', assign:url => navigations.push(url) },
    performance:{ getEntriesByType:() => state.entry ? [state.entry] : [] },
    history:{ state:null, replaceState(unused,title,url) { context.location.href = new URL(url, context.location.origin).href; } },
    LDR:{
      settings:{ get:key => values[key], set(key,value) {
        const previous = values[key]; values[key] = value;
        if (value !== previous) listeners.forEach(callback => callback({ key,value,previous }));
      } },
      on(name, callback) { listeners.push(callback); }, log() {}, automation:{ stop:reason => stops.push(reason) },
      nativeReader:{ hasDrafts:() => state.nativeDraft,
        getCurrent:() => state.native && !state.native.closed ? state.native : null,
        async open(id,floor,options) { opens.push({ mode:'native',id,floor,options }); return state.native; } },
    },
    async openModal(id,floor,options) { opens.push({ mode:'popup',id,floor,options }); return { topicId:id,ready:true,mode:'popup' }; },
  };
  function session(kind, floor=3) {
    return { topicId:101, mode:kind, closed:false, getCurrentFloor:() => floor,
      hasDrafts:() => state.popupDraft,
      close() { this.closed = true; if (context.CURRENT_SESSION === this) context.CURRENT_SESSION = null; } };
  }
  vm.createContext(context); vm.runInContext(facadeCode, context);
  return { context,state,values,stops,opens,navigations,storage,session,reader:context.LDR.reader };
}

async function testModesCheckBothDraftSourcesBeforeChangingAnything() {
  for (const draft of ['popupDraft','nativeDraft']) {
    const f = createFacadeContext(); f.context.CURRENT_SESSION = f.session('popup'); f.state[draft] = true;
    await assert.rejects(f.reader.switchMode('native'), /草稿/);
    assert.equal(f.values.readingMode, 'popup'); assert.equal(f.stops.length, 0); assert.equal(f.opens.length, 0);
    assert.equal(f.context.CURRENT_SESSION.closed, false);
    f.context.LDR.settings.set('readingMode','native'); // reset/storage use the same public setting event.
    await nextTurn();
    assert.equal(f.values.readingMode, 'popup'); assert.equal(f.context.CURRENT_SESSION.closed, false);
  }
}

async function testFacadePreservesActualPopupAndNativeOptions() {
  const f = createFacadeContext('native');
  const popup = f.session('popup',80); f.context.CURRENT_SESSION = popup;
  assert.equal(f.reader.getCurrent(), popup, 'A still-open popup wins over a newly saved preference');
  const options = { signal:new AbortController().signal, beforeNavigate:() => true, automatic:true };
  await f.reader.open(102,5,options);
  assert.equal(f.opens[0].options, options, 'Native navigation and cancellation callbacks are passed unchanged');
  f.values.readingMode = 'popup';
  await f.reader.switchMode('native');
  assert.equal(f.opens.at(-1).floor, 80); assert.equal(f.opens.at(-1).id, 101);
  assert.equal(popup.closed, true); assert.equal(f.stops.length,1);
}

async function testNativeToPopupNavigatesBeforeStartingCustomTracker() {
  const f = createFacadeContext('native'); f.state.native = f.session('native');
  await f.reader.switchMode('popup');
  assert.equal(f.opens.length, 0, 'No popup or custom tracker starts on top of a native topic');
  assert.equal(f.values.readingMode, 'popup');
  assert.equal(f.navigations[0], 'https://fixture.invalid/latest?qrpopup=fixture-nonce');
  const saved = JSON.parse(f.storage.get('quiet_reader_popup_intent_v1'));
  assert.equal(saved.floor, 3); assert.equal(saved.expiresAt - saved.issuedAt, 45000);
  f.context.location.href = f.navigations[0];
  f.state.entry = { type:'navigate',name:f.navigations[0] };
  await f.reader.init(); await f.reader.init();
  assert.equal(f.opens.length, 1); assert.equal(f.opens[0].mode,'popup'); assert.equal(f.opens[0].floor,3);
  assert.equal(f.opens[0].options.automatic, false);
  assert.equal(f.context.location.href,'https://fixture.invalid/latest'); assert.equal(f.storage.size,0);
}

async function testPopupIntentRejectsReloadMismatchExpiryAndWrongMode() {
  for (const invalid of ['reload','back_forward','nonce','entry','expiry','mode']) {
    const f = createFacadeContext(); const now = Date.now();
    const intent = { topicId:101,floor:3,nonce:'fixture-nonce',issuedAt:now,expiresAt:now+45000,targetPath:'/latest',mode:'popup' };
    if (invalid === 'expiry') { intent.issuedAt -= 50000; intent.expiresAt -= 50000; }
    if (invalid === 'mode') f.values.readingMode = 'native';
    f.storage.set('quiet_reader_popup_intent_v1',JSON.stringify(intent));
    f.context.location.href = 'https://fixture.invalid/latest?qrpopup=' + (invalid === 'nonce' ? 'wrong' : 'fixture-nonce');
    f.state.entry = { type:['reload','back_forward'].includes(invalid) ? invalid : 'navigate',
      name:invalid === 'entry' ? 'https://fixture.invalid/latest' : f.context.location.href };
    await f.reader.init();
    assert.equal(f.opens.length,0, invalid); assert.equal(f.storage.size,0, invalid);
  }
}

async function testVisibleLocalDwellWorksWithoutServerReporting() {
  let now=0, current=1, io, settingHandler;
  const timers=new Map(), seen=[], requests=[];
  const values={ readTracking:false };
  const context={ Number, Map, Set, Math, Promise, READ_THRESHOLD:1500, FLUSH_INTERVAL:5000,
    BASE:'https://fixture.invalid', performance:{ now:() => now },
    document:{ visibilityState:'visible', addEventListener() {}, removeEventListener() {} },
    IntersectionObserver:class { constructor(callback) { io=callback; } observe() {} disconnect() {} },
    setInterval(callback, ms) { timers.set(ms,callback); return ms; }, clearInterval() {},
    LDR:{ settings:{ get:key => values[key] }, progress:{ recordSeen(id,post) { seen.push(post.number); } },
      on(name,callback) { settingHandler=callback; return () => {}; }, log() {}, emit() {} },
    async apiSend(url,method,params) { requests.push(params); },
  };
  vm.createContext(context); vm.runInContext(trackerCode+'\nthis.create=createReadTracker;',context);
  const root={ getBoundingClientRect:() => ({ top:0,bottom:600,height:600,left:0,right:800 }), querySelector:() => null };
  const tracker=context.create(101,root);
  const nodes=[1,2,80].map(number => {
    const content={ isConnected:true,getBoundingClientRect:() => ({ top:current===number ? 0 : 2000,
      bottom:current===number ? 1500 : 3500,height:1500,left:0,right:800 }) };
    const node={ dataset:{postNumber:String(number),postId:String(1000+number)},querySelector:() => content };
    tracker.observe(node); return content;
  });
  tracker.start(); io(nodes.map(target => ({target,isIntersecting:true})));
  for (const number of [1,2,80]) {
    current=number;
    for (let tick=0;tick<3;tick++) { now+=1000; timers.get(1000)(); }
    await timers.get(5000)();
  }
  assert.deepEqual(seen,[1,2,80], 'Only actual content with visible dwell becomes local evidence');
  assert.equal(requests.length,0, 'Disabling reporting does not disable local gap-safe progress');
  values.readTracking=true; settingHandler({key:'readTracking',value:true});
  now+=1000; timers.get(1000)(); now+=1000; timers.get(1000)();
  await timers.get(5000)();
  assert.equal(requests.length,1);
  assert.deepEqual(Object.keys(requests[0]).filter(key => key.startsWith('timings')),['timings[80]']);
  await tracker.stop();
}

(async () => {
  for (const test of [testLikeStateAndLock, testAutomaticBlocksFloorCore, testFloorCoreBlocksAutomatic,
    testCustomReactionSharesLockWithoutFooterReentry, testReactionLocksReleaseAfterFailure,
    testNavigationWaitsForPagination, testWrongAnchorUsesActualStreamIds,
    testWindowReplacementPreservesDraftsAndCachedChoices, testEarlierExpandedContentIsRevisited,
    testModesCheckBothDraftSourcesBeforeChangingAnything, testFacadePreservesActualPopupAndNativeOptions,
    testNativeToPopupNavigatesBeforeStartingCustomTracker, testPopupIntentRejectsReloadMismatchExpiryAndWrongMode,
    testVisibleLocalDwellWorksWithoutServerReporting]) {
    await test();
    console.log(`PASS ${test.name}`);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
