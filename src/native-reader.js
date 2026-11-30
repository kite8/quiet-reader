  /* Observe the site's own topic stream. Rendering, interactions and server
     timings remain entirely owned by the site in this mode. */
  LDR.nativeReader = (() => {
    let current = null;
    let initialized = false;
    let routeTimer = null;
    let observer = null;
    let refreshTimer = null;
    let knownTopic = null;
    const capabilities = Object.freeze({ autoLike: false, managedPagination: false, customTracking: false });

    function abortError() { return new DOMException('操作已取消', 'AbortError'); }
    function route() { return LDR.reader.parseTopicHref(location.href); }
    function selected() { return LDR.settings.get('readingMode') === 'native'; }
    function checkSignal(signal) { if (signal?.aborted) throw abortError(); }
    async function fetchTopic(topicId, signal) {
      checkSignal(signal);
      const response = await fetch(new URL('/t/' + topicId + '.json', location.origin).href, {
        credentials: 'same-origin', headers: { Accept: 'application/json' }, signal,
      });
      if (!response.ok) throw new Error('读取原生话题信息失败（HTTP ' + response.status + '）');
      const data = await response.json();
      checkSignal(signal);
      if (Number(data.id) !== topicId || !Array.isArray(data.post_stream?.stream)) throw new Error('原生话题信息格式不正确');
      knownTopic = data;
      return data;
    }
    function hasDrafts() {
      const composer = document.querySelector('#reply-control');
      if (!composer) return false;
      const editors = Array.from(composer.querySelectorAll('textarea, [contenteditable="true"], input#reply-title, input[name="title"]'));
      if (editors.some(node => String(('value' in node ? node.value : node.textContent) ?? '').trim())) return true;
      // This node exists only while the site is uploading/processing an upload.
      if (composer.querySelector('#file-uploading')) return true;
      // The site keeps an empty #reply-control shell mounted when closed. A
      // collapsed draft removes its editor, so require its explicit state/marker.
      if (composer.classList.contains('draft') && composer.querySelector('.draft-text')) return true;
      return composer.classList.contains('saving') && !composer.classList.contains('created-post')
        && !!composer.querySelector('.saving-text');
    }
    function viewport() {
      const height = window.innerHeight || document.documentElement.clientHeight;
      const header = document.querySelector('.d-header');
      const headerRect = header?.getBoundingClientRect();
      const top = headerRect && headerRect.top <= 0 && headerRect.bottom < height / 2
        ? Math.max(0, headerRect.bottom) : 0;
      return { top, bottom: height, height: Math.max(1, height - top), left: 0,
        right: window.innerWidth || document.documentElement.clientWidth };
    }
    function postsFor(topicId) {
      const posts = new Map();
      document.querySelectorAll('.post-stream article[data-post-id], .topic-post article[data-post-id]').forEach(node => {
        if (node.closest('.ldp-overlay, .embedded-posts, .post__embedded-posts')) return;
        const nodeTopic = Number(node.dataset.topicId);
        if (nodeTopic && nodeTopic !== Number(topicId)) return;
        const wrapper = node.closest('[data-post-number]');
        const number = Number(node.dataset.postNumber || wrapper?.dataset.postNumber || /^post_(\d+)$/.exec(node.id)?.[1]);
        const id = Number(node.dataset.postId);
        const content = node.querySelector('.cooked, .small-action-desc');
        if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(number) || number <= 0 || !content) return;
        const rect = content.getBoundingClientRect();
        if (!content.isConnected || rect.width <= 0 || rect.height <= 0) return;
        if (!posts.has(id)) posts.set(id, { id, number, node, content, post: { id, post_number: number } });
      });
      return Array.from(posts.values()).sort((a, b) => a.number - b.number);
    }
    function createSession(topicId) {
      const controller = new AbortController();
      const signal = controller.signal;
      let metadata = null, metadataReady = false, failed = false;
      let streamIds = new Set();
      let readinessTimer, dwellTimer, resolveReady, rejectReady;
      let lastTick = Date.now();
      const dwell = new Map(), announced = new Set();
      const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      readyPromise.catch(() => {});
      const session = {
        id: 'native-' + topicId + '-' + Date.now(), topicId, mode: 'native',
        automatic: true, capabilities, signal, closed: false, ready: false,
        overlay: document.documentElement,
        body: document.scrollingElement || document.documentElement,
        getPosts: () => postsFor(topicId).filter(post => !metadataReady || streamIds.has(post.id)),
        getViewportRect: viewport,
        hasDrafts,
        getCurrentFloor() {
          const box = viewport();
          const post = session.getPosts().find(item => item.content.getBoundingClientRect().bottom > box.top + 20);
          return post?.number || route()?.targetPostNumber || 1;
        },
        getScrollState() {
          const box = viewport();
          const posts = session.getPosts();
          const lastId = metadata?.post_stream?.stream?.at(-1);
          const terminal = posts.find(post => post.id === Number(lastId));
          // Only the JSON stream's final real post can establish completion.
          // Hidden boundary markers, recommendations and cloaked rows cannot.
          const terminalRect = terminal?.content.getBoundingClientRect();
          const atBottom = session.ready && terminalRect?.height > 0 && terminalRect?.width > 0
            && terminal.content.isConnected && terminalRect.bottom <= box.bottom - 8
            && (terminalRect.bottom > box.top + 8 || announced.has(terminal.id));
          const lastBottom = posts.at(-1)?.content.getBoundingClientRect().bottom;
          return { atBottom: !!atBottom, nearBottom: !!atBottom || (Number.isFinite(lastBottom) && lastBottom <= box.bottom + 140) };
        },
        getState() {
          const lastId = metadata?.post_stream?.stream?.at(-1);
          const posts = session.getPosts();
          const ready = session.ready && posts.length > 0;
          return { loading: !ready && !failed && !session.closed, ready,
            failed, closed: session.closed,
            hasMore: !posts.some(post => post.id === Number(lastId)),
            totalPosts: metadata?.post_stream?.stream?.length || 0 };
        },
        scrollBy(distance) {
          if (session.closed || signal.aborted || current !== session || route()?.topicId !== topicId) throw abortError();
          window.scrollBy({ top: distance, left: 0, behavior: 'instant' });
        },
        loadMore: async () => {},
        expandReplies: async () => {},
        likePost: async () => false,
        close(reason = 'user') {
          if (session.closed) return;
          session.closed = true;
          session.ready = false;
          clearTimeout(readinessTimer);
          clearInterval(dwellTimer);
          controller.abort();
          rejectReady(abortError());
          if (current === session) current = null;
          LDR.emit('reader:closed', { session, reason });
        },
        refresh() {
          if (session.closed || failed || session.ready || !metadataReady || !session.getPosts().length) return;
          session.ready = true;
          clearTimeout(readinessTimer);
          resolveReady(session);
          LDR.emit('reader:ready', { session });
        },
        readyPromise,
      };
      current = session;
      function fail(error) {
        if (session.closed || signal.aborted || failed) return;
        failed = true;
        clearTimeout(readinessTimer);
        rejectReady(error);
        LDR.emit('reader:error', { session, error });
      }
      readinessTimer = setTimeout(() => fail(new Error('未能确认原生帖子内容，请检查页面后重试')), 25000);
      dwellTimer = setInterval(() => {
        const now = Date.now(), delta = Math.max(0, Math.min(1200, now - lastTick));
        lastTick = now;
        if (!selected() || session.closed || !session.ready || document.visibilityState !== 'visible'
          || document.querySelector('.ldp-overlay')) return;
        const box = viewport();
        session.getPosts().forEach(post => {
          const rect = post.content.getBoundingClientRect();
          const overlap = Math.max(0, Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top));
          if (!post.content.isConnected || rect.width <= 0 || rect.height <= 0
            || overlap < Math.min(rect.height, box.height) / 2) return;
          dwell.set(post.id, (dwell.get(post.id) || 0) + delta);
          if (dwell.get(post.id) < 1500 || announced.has(post.id)) return;
          announced.add(post.id);
          LDR.progress?.recordSeen(topicId, { id: post.id, number: post.number });
          LDR.emit('reader:read', { topicId, postNumber: post.number, source: 'local' });
        });
      }, 1000);
      LDR.emit('reader:opened', { session });
      void (async () => {
        try {
          await LDR.progress?.ensureIdentity();
          checkSignal(signal);
          const data = await fetchTopic(topicId, signal);
          checkSignal(signal);
          metadata = data;
          streamIds = new Set(data.post_stream.stream.map(Number));
          metadataReady = true;
          LDR.progress?.ingestServer(topicId, data.post_stream.posts || []);
          session.refresh();
        } catch (error) { if (error.name !== 'AbortError') fail(error); }
      })();
      return session;
    }
    function refreshRoute() {
      if (!selected()) { current?.close('mode'); return null; }
      const parsed = route();
      if (!parsed) { current?.close('route'); return null; }
      if (current && current.topicId !== parsed.topicId) current.close('route');
      if (!current) createSession(parsed.topicId);
      current.refresh();
      return current;
    }
    function getCurrent() { return refreshRoute(); }
    async function open(topicId, targetPostNumber = 0, options = {}) {
      topicId = Number(topicId);
      if (!Number.isSafeInteger(topicId) || topicId <= 0) throw new Error('无效的话题编号');
      checkSignal(options.signal);
      if (!selected()) throw new Error('请先选择原生页面模式');
      const existing = getCurrent();
      if (existing?.topicId === topicId && !targetPostNumber) return existing.readyPromise;
      if (hasDrafts()) throw new Error('原生编辑器有未发送内容或正在上传，请先处理后再换帖');
      let floor = Math.max(1, Number(targetPostNumber) || 1);
      let targetTopic = knownTopic?.id === topicId ? knownTopic : null;
      if (!targetPostNumber && LDR.settings.get('resumeReading') && LDR.progress?.resolveStart) {
        const start = await LDR.progress.resolveStart(topicId, { signal: options.signal });
        floor = Math.max(1, Number(start.postNumber) || 1);
        if (Number(start.topic?.id) === topicId) targetTopic = start.topic;
      }
      // A placeholder slug causes a canonical redirect which removes unknown
      // query parameters, including the one-use continuation nonce.
      if (!targetTopic?.slug) targetTopic = await fetchTopic(topicId, options.signal);
      checkSignal(options.signal);
      if (!selected()) throw abortError();
      if (hasDrafts()) throw new Error('原生编辑器有未发送内容或正在上传，请先处理后再换帖');
      if (typeof targetTopic.slug !== 'string' || !targetTopic.slug.trim()) throw new Error('未能确认话题的正式地址，已取消跳转');
      let slug = targetTopic.slug;
      try { slug = decodeURIComponent(slug); } catch (_) { /* an unescaped percent sign is encoded below */ }
      const url = new URL('/t/' + encodeURIComponent(slug) + '/' + topicId + '/' + floor, location.origin);
      if (options.beforeNavigate) {
        const nonce = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID()
          : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
        url.searchParams.set('qrnav', nonce);
        if (options.beforeNavigate({ topicId, targetPostNumber: floor, url: url.href, nonce }) !== true) throw abortError();
      }
      checkSignal(options.signal);
      // Explicit full navigation needs no private SPA router. A one-use handoff
      // can resume an authorized run in the destination document only.
      location.assign(url.href);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error('原生页面跳转未完成，请手动重试')); }, 30000);
        const cancel = () => { cleanup(); reject(abortError()); };
        function cleanup() { clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); }
        options.signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    function init() {
      if (initialized) return;
      initialized = true;
      const scheduleRefresh = () => {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => { refreshTimer = null; refreshRoute(); }, 80);
      };
      observer = new MutationObserver(scheduleRefresh);
      observer.observe(document.body, { childList: true, subtree: true });
      routeTimer = setInterval(refreshRoute, 500);
      window.addEventListener('popstate', scheduleRefresh);
      window.addEventListener('pageshow', () => {
        if (!routeTimer) {
          observer.observe(document.body, { childList: true, subtree: true });
          routeTimer = setInterval(refreshRoute, 500);
        }
        scheduleRefresh();
      });
      window.addEventListener('pagehide', () => {
        // Automation owns the navigation handoff. Do not emit a close event here
        // before it has copied the authorized run into the destination document.
        clearInterval(routeTimer);
        routeTimer = null;
        clearTimeout(refreshTimer);
        observer.disconnect();
      });
      LDR.on('settings:changed', ({ key }) => { if (key === 'readingMode') refreshRoute(); });
      refreshRoute();
    }
    return { init, open, getCurrent, hasDrafts, close(reason = 'user') { current?.close(reason); } };
  })();
