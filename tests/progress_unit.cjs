'use strict';

// Run the real progress module; all storage and HTTP boundaries are controlled.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/progress.js'), 'utf8');
const topicId = 101;
const post = (number, read = false) => ({ id: 10000 + number, post_number: number, read });
const topic = (size, posts, maximum = 0) => ({
  last_read_post_number: maximum, highest_post_number: size,
  post_stream: { stream: Array.from({ length: size }, (_, i) => post(i + 1).id), posts },
});

function fixture(storage = new Map()) {
  const calls = [], logs = [], events = [];
  const state = { user: { id: 42, username: 'tester' }, replies: null, lookup: null, identityFailure: false };
  const context = {
    URL, DOMException, Map, Set, Number, Date, location: { origin: 'https://fixture.invalid' },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    LDR: { log: (...args) => logs.push(args), emit: (...args) => events.push(args) },
    async fetch(url, options) {
      const parsed = new URL(url); calls.push({ url: parsed, options });
      if (parsed.pathname === '/session/current.json') {
        if (state.lookup) await state.lookup;
        if (state.identityFailure) throw new Error('offline');
        return { ok: true, json: async () => ({ current_user: state.user }) };
      }
      const ids = parsed.searchParams.getAll('post_ids[]').map(Number);
      const posts = state.replies ? state.replies(ids) : ids.map(id => post(id - 10000));
      return { ok: true, json: async () => ({ post_stream: { posts } }) };
    },
  };
  vm.createContext(context); vm.runInContext(source, context);
  return { progress: context.LDR.progress, context, storage, state, calls, logs, events };
}

async function testServerMaximumDoesNotInventReadPrefix() {
  const f = fixture();
  const posts = Array.from({ length: 20 }, (_, i) => post(i + 1, i < 2));
  posts.push(post(80, true));
  const result = await f.progress.resolveStart(topicId, { topic: topic(90, posts, 80) });
  assert.equal(result.postNumber, 3);
  assert.equal(f.progress.isRead(topicId, post(80).id), true);
  for (let number = 3; number < 80; number++) assert.equal(f.progress.isRead(topicId, post(number).id), false);
  assert.equal(f.calls.length, 1, 'Known unread #3 needs no speculative history scan');
}

async function testLocalVisibleEvidenceSurvivesReload() {
  const f = fixture(); await f.progress.ensureIdentity();
  for (const number of [1, 2, 80]) f.progress.recordSeen(topicId, post(number));
  assert.equal(f.events.length, 3);
  assert.equal(f.progress.recordSeen(topicId, post(80)), false);
  const fresh = fixture(f.storage);
  const result = await fresh.progress.resolveStart(topicId, {
    topic: topic(90, Array.from({ length: 20 }, (_, i) => post(i + 1)), 80),
  });
  assert.equal(result.postNumber, 3);
}

async function testAccountsAndAnonymousStaySeparate() {
  const f = fixture(); await f.progress.ensureIdentity();
  for (const number of [1, 2, 80]) f.progress.recordSeen(topicId, post(number));
  const data = topic(90, Array.from({ length: 20 }, (_, i) => post(i + 1)));
  f.state.user = { id: 43, username: 'other' };
  await f.progress.ensureIdentity({ refresh: true });
  assert.equal((await f.progress.resolveStart(topicId, { topic: data })).postNumber, 1);
  f.state.user = null; await f.progress.ensureIdentity({ refresh: true });
  const anonymous = topic(90, Array.from({ length: 20 }, (_, i) => post(i + 1, true)), 90);
  assert.equal((await f.progress.resolveStart(topicId, { topic: anonymous })).postNumber, 1,
    'Anonymous serializer read:true is not authenticated per-post evidence');
  f.state.user = { id: 42, username: 'tester' }; await f.progress.ensureIdentity({ refresh: true });
  assert.equal((await f.progress.resolveStart(topicId, { topic: data })).postNumber, 3);
}

async function testBoundedMigrationFallsBackToKnownEarlierPost() {
  const f = fixture();
  f.state.replies = ids => ids.map(id => post(id - 10000, true));
  const result = await f.progress.resolveStart(topicId, {
    topic: topic(1000, Array.from({ length: 20 }, (_, i) => post(i + 1, true)), 999), maxBatches: 1,
  });
  assert.equal(result.postNumber, 120);
  assert.equal(result.reason, 'scan-limit');
  assert.equal(result.complete, false);
  assert.equal(f.progress.isRead(topicId, post(121).id), false);
  assert.equal(f.calls.length, 2);
  assert.equal(f.logs.length, 1);
}

async function testMissingPostIsUnconfirmedNotDeletedOrRead() {
  const f = fixture();
  f.state.replies = ids => ids.filter(id => id !== post(3).id).map(id => post(id - 10000, true));
  const result = await f.progress.resolveStart(topicId, { topic: topic(10, [post(1, true), post(2, true)], 10) });
  assert.equal(result.postNumber, 2);
  assert.equal(result.reason, 'unresolved-post');
  assert.equal(result.complete, false);
  assert.equal(f.progress.isRead(topicId, post(3).id), false);
  assert.equal(f.calls.length, 2);
}

async function testUnknownReadFlagsAndNonconsecutiveFloors() {
  const f = fixture();
  const unknown = post(1); delete unknown.read;
  assert.equal((await f.progress.resolveStart(topicId, { topic: topic(100, [unknown], 100) })).postNumber, 1);
  const skippedNumber = { post_stream: { stream: [10001, 10003], posts: [post(1, true), post(3)] } };
  assert.equal((await f.progress.resolveStart(102, { topic: skippedNumber })).postNumber, 3);
}

async function testAbortingOneReaderDoesNotPoisonSharedIdentity() {
  const f = fixture(); let finish;
  f.state.lookup = new Promise(resolve => { finish = resolve; });
  const old = new AbortController();
  const first = f.progress.ensureIdentity({ signal: old.signal });
  const cancelled = assert.rejects(first, { name: 'AbortError' });
  old.abort();
  const second = f.progress.ensureIdentity();
  finish();
  assert.equal((await second).key, 'id-42');
  await cancelled;
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.signal, undefined, 'The shared request is not owned by a closed reader');
}

async function testBrokenStorageAndFailedIdentityAreConservative() {
  const f = fixture(new Map([['quiet_reader_progress_v1:id-42', '{bad-json']]));
  assert.equal((await f.progress.resolveStart(topicId, { topic: topic(3, [post(1)], 3) })).postNumber, 1);
  f.context.localStorage.setItem = () => { throw new Error('quota'); };
  f.progress.recordSeen(topicId, post(1));
  assert.equal(f.progress.isRead(topicId, post(1).id), true);
  f.state.identityFailure = true;
  await f.progress.ensureIdentity({ refresh: true });
  assert.equal((await f.progress.resolveStart(topicId, { topic: topic(3, [post(1, true)], 3) })).postNumber, 1);
  assert.equal(f.progress.getIdentity().key, 'unverified');
}

async function testAllConfirmedReturnsLastRealFloor() {
  const f = fixture();
  const result = await f.progress.resolveStart(topicId, { topic: topic(3, [post(1, true), post(2, true), post(3, true)]) });
  assert.equal(result.postNumber, 3); assert.equal(result.complete, true);
}

(async () => {
  for (const test of [testServerMaximumDoesNotInventReadPrefix, testLocalVisibleEvidenceSurvivesReload,
    testAccountsAndAnonymousStaySeparate, testBoundedMigrationFallsBackToKnownEarlierPost,
    testMissingPostIsUnconfirmedNotDeletedOrRead, testUnknownReadFlagsAndNonconsecutiveFloors,
    testAbortingOneReaderDoesNotPoisonSharedIdentity, testBrokenStorageAndFailedIdentityAreConservative,
    testAllConfirmedReturnsLastRealFloor]) {
    await test(); console.log(`PASS ${test.name}`);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
