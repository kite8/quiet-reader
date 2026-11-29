/* Per-post evidence shared by popup and native reading. Never infer a read prefix from a maximum floor. */
  LDR.progress = (() => {
    const PREFIX = 'quiet_reader_progress_v1:';
    const MAX_TOPICS = 100, MAX_POSTS = 20000, BATCH_SIZE = 100;
    const accounts = new Map();
    let identity = { key: 'unverified', authenticated: false, username: '', id: null };
    let identityReady = false, identityPromise = null, storageWarning = false;
    const integer = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
    const abort = (signal) => { if (signal?.aborted) throw new DOMException('阅读已取消', 'AbortError'); };

    async function json(url, signal) {
      abort(signal);
      const response = await fetch(url, { credentials: 'include', signal, headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      abort(signal);
      return data;
    }

    async function ensureIdentity(options = {}) {
      const signal = options?.signal;
      abort(signal);
      if (identityReady && !options.refresh) return { ...identity };
      if (identityPromise) {
        const result = await identityPromise;
        abort(signal);
        return { ...result };
      }
      identityPromise = (async () => {
        try {
          // Shared account lookup owns its lifetime. Closing one reader cannot poison the next reader's lookup.
          const data = await json(`${location.origin}/session/current.json`);
          const user = data?.current_user;
          const username = typeof user?.username === 'string' ? user.username.trim() : '';
          const id = integer(user?.id);
          identity = username || id
            ? { key: id ? `id-${id}` : `user-${username.toLowerCase()}`, authenticated: true, username, id }
            : { key: 'anonymous', authenticated: false, username: '', id: null };
          identityReady = true;
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          // A failed account lookup must never inherit another account's progress or anonymous read:true.
          identity = { key: 'unverified', authenticated: false, username: '', id: null };
          identityReady = false;
          LDR.log('暂时无法确认账号，续读按本次实际阅读保守处理', 'warn');
        }
        return { ...identity };
      })().finally(() => { identityPromise = null; });
      const result = await identityPromise;
      abort(signal);
      return { ...result };
    }

    function account() {
      if (accounts.has(identity.key)) return accounts.get(identity.key);
      const result = new Map();
      if (identity.key !== 'unverified') {
        try {
          const saved = JSON.parse(localStorage.getItem(PREFIX + identity.key) || 'null');
          if (saved?.version === 1 && Array.isArray(saved.topics)) {
            saved.topics.slice(0, MAX_TOPICS).forEach((topic) => {
              const id = integer(topic?.id);
              if (!id || !Array.isArray(topic.read)) return;
              const read = new Map();
              topic.read.slice(0, MAX_POSTS).forEach((pair) => {
                if (Array.isArray(pair) && integer(pair[0]) && integer(pair[1])) read.set(Number(pair[0]), Number(pair[1]));
              });
              result.set(id, { read, known: new Map(read), updatedAt: Number(topic.updatedAt) || 0 });
            });
          }
        } catch { /* Broken or unavailable storage is an empty record, not a reason to skip posts. */ }
      }
      accounts.set(identity.key, result);
      return result;
    }

    function record(topicId) {
      topicId = integer(topicId);
      if (!topicId) throw new Error('无效的话题编号');
      const store = account();
      if (!store.has(topicId)) store.set(topicId, { read: new Map(), known: new Map(), updatedAt: Date.now() });
      return store.get(topicId);
    }

    function persist() {
      if (identity.key === 'unverified') return;
      const topics = Array.from(account(), ([id, value]) => ({
        id, updatedAt: value.updatedAt, read: Array.from(value.read).slice(-MAX_POSTS),
      })).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TOPICS);
      try { localStorage.setItem(PREFIX + identity.key, JSON.stringify({ version: 1, topics })); }
      catch {
        if (!storageWarning) { storageWarning = true; LDR.log('本地进度暂时无法保存，当前页面仍会记录；重开时重新核对逐帖状态', 'warn'); }
      }
    }

    function recordSeen(topicId, post) {
      const id = integer(post?.id), number = integer(post?.number ?? post?.post_number);
      if (!id || !number) return false;
      const value = record(topicId);
      value.known.set(id, number);
      const changed = value.read.get(id) !== number;
      if (changed) {
        value.read.set(id, number); value.updatedAt = Date.now(); persist();
        LDR.emit('progress:changed', { topicId: Number(topicId), postId: id, postNumber: number, source: 'visible' });
      }
      return changed;
    }

    function ingestServer(topicId, posts) {
      const value = record(topicId);
      let changed = false;
      (Array.isArray(posts) ? posts : []).forEach((post) => {
        const id = integer(post?.id), number = integer(post?.post_number);
        if (!id || !number) return;
        value.known.set(id, number);
        // Anonymous serializers report read:true for every post; only authenticated per-post evidence is trusted.
        if (identity.authenticated && post.read === true && value.read.get(id) !== number) {
          value.read.set(id, number); changed = true;
        }
      });
      if (changed) { value.updatedAt = Date.now(); persist(); }
    }

    function firstUnconfirmed(topicId, stream) {
      const value = record(topicId);
      for (let index = 0; index < stream.length; index++) {
        const id = integer(stream[index]);
        if (id && !value.read.has(id)) return { id, index, number: value.known.get(id) || null };
      }
      return null;
    }

    async function resolveStart(topicId, options = {}) {
      topicId = integer(topicId);
      if (!topicId) throw new Error('无效的话题编号');
      const { signal } = options;
      await ensureIdentity({ signal });
      abort(signal);
      const topic = options.topic || await json(`${location.origin}/t/${topicId}.json`, signal);
      const posts = topic?.post_stream?.posts;
      if (!Array.isArray(posts)) throw new Error('话题数据缺少帖子列表');
      const stream = Array.from(new Set((topic.post_stream.stream || posts.map((post) => post.id)).map(integer).filter(Boolean)));
      ingestServer(topicId, posts);
      const value = record(topicId);
      const limit = Math.max(0, Math.min(20, Math.floor(Number(options.maxBatches ?? 5)) || 0));
      let candidate = firstUnconfirmed(topicId, stream), batches = 0, reason = 'first-unconfirmed';
      while (candidate && !candidate.number && batches < limit) {
        abort(signal);
        const ids = stream.slice(candidate.index, candidate.index + BATCH_SIZE);
        const query = ids.map((id) => `post_ids[]=${id}`).join('&');
        const data = await json(`${location.origin}/t/${topicId}/posts.json?${query}`, signal);
        if (!Array.isArray(data?.post_stream?.posts)) throw new Error('逐帖阅读状态格式异常');
        ingestServer(topicId, data.post_stream.posts);
        batches++;
        const next = firstUnconfirmed(topicId, stream);
        if (next?.id === candidate.id && !next.number) { reason = 'unresolved-post'; candidate = next; break; }
        candidate = next;
      }
      abort(signal);
      if (!candidate) {
        const last = stream.at(-1);
        return { topic, postNumber: value.known.get(last) || 1, postId: last || null, index: Math.max(0, stream.length - 1), complete: true, reason: 'all-confirmed' };
      }
      if (candidate.number) return { topic, postNumber: candidate.number, postId: candidate.id, index: candidate.index, complete: false, reason };
      // The missing post's number is unknown. Revisit the nearest known earlier post rather than estimate index+1.
      let floor = 1;
      for (let index = candidate.index - 1; index >= 0; index--) {
        if (value.known.has(stream[index])) { floor = value.known.get(stream[index]); break; }
      }
      reason = reason === 'unresolved-post' ? reason : 'scan-limit';
      LDR.log(`尚有未确认的历史楼层，已保守从 #${floor} 继续；可用楼层输入框指定位置`, 'warn');
      return { topic, postNumber: floor, postId: null, index: candidate.index, complete: false, reason };
    }

    return {
      ensureIdentity, getIdentity: () => ({ ...identity }), recordSeen, ingestServer, firstUnconfirmed, resolveStart,
      isRead: (topicId, postId) => record(topicId).read.has(Number(postId)),
      resetTopic(topicId) { account().delete(Number(topicId)); persist(); },
    };
  })();
