#!/usr/bin/env python3
"""Isolated browser regressions for reading gaps, floor navigation and native mode.

Every request is intercepted. The fixture implements Discourse's independent
per-post read records and maximum-seen topic cursor; it never contacts an account.
Run build.py first. The inherited __qr handle is used only to observe public state;
all starts, mode changes and floor navigation use actual page controls.
"""

import asyncio
import json
import os
import re
import shutil
import traceback
from urllib.parse import parse_qs, urlencode, urlparse
from weakref import WeakSet

from playwright.async_api import Error as PlaywrightError, async_playwright

from browser_smoke import Fixture, HTML, ORIGIN, ROOT, SETTINGS_KEY, advance as advance_clock, current


CLOCKED_PAGES = WeakSet()


async def advance(page, milliseconds):
    if page in CLOCKED_PAGES:
        await advance_clock(page, milliseconds)
    else:
        # Native handoffs inspect actual navigation PerformanceEntries, which
        # Playwright's full clock replaces with an empty list. Keep these real.
        await asyncio.sleep(milliseconds / 1000)


class ReadingFixture(Fixture):
    def __init__(self):
        super().__init__()
        self.sizes = {101: 90, 102: 4, 103: 5}
        self.initial = 20
        self.post_height = 1500
        self.username = "tester"
        self.read_records = {}
        self.last_read = {}
        self.bad_anchor = False
        self.tree_gap = None
        self.handoff_behavior = None
        self.handoff_url = None
        self.handoff_intercepted = False
        self.use_mock_clock = True

    def account_topic(self, topic):
        return self.username or "anonymous", topic

    def seen(self, topic):
        return self.read_records.setdefault(self.account_topic(topic), set())

    def post(self, topic, number):
        post = super().post(topic, number)
        post["read"] = number in self.seen(topic) if self.username else True
        post["cooked"] = (
            f'<div style="min-height:{self.post_height}px">'
            f'<p>阅读回归测试 · 话题 {topic} · 第 {number} 楼</p>'
            '<p>正文保留足够高度，便于精确验证实际可见的楼层。</p></div>'
        )
        return post

    def topic(self, topic, posts=None):
        data = super().topic(topic, posts)
        data["slug"] = "example"
        data["last_read_post_number"] = self.last_read.get(self.account_topic(topic), 0)
        return data

    def near(self, topic, number):
        """The canonical stream stays complete; posts are only a nearby window."""
        size = self.sizes[topic]
        start = max(1, min(size - self.initial + 1, number - self.initial // 4))
        return [self.post(topic, n) for n in range(start, min(size + 1, start + self.initial))]

    def record(self, request, parsed):
        self.requests.append({
            "method": request.method, "path": parsed.path,
            "query": parsed.query, "body": request.post_data,
        })

    @staticmethod
    def navigation_document(target):
        # A fulfilled HTTP redirect can bypass Playwright's next route handler.
        # Start a fresh document navigation so its destination stays intercepted.
        return ('<!doctype html><meta charset="utf-8"><title>Fixture navigation</title>'
                '<script>location.replace(' + json.dumps(target) + ');</script>')

    @staticmethod
    def composer_html():
        # The site retains this sized closed shell without any editor. A minimized
        # draft instead has an explicit draft state and preview, with editors removed.
        return """<style>
          #reply-control{position:fixed;left:20px;bottom:12px;width:340px;z-index:50;
            background:white;border:1px solid #aabbb1;box-sizing:border-box}
          #reply-control.closed{height:12px}#reply-control .grippie{height:10px}
          #reply-control .reply-area,#reply-control.draft{padding:10px}
          #reply-control input,#reply-control textarea{display:block;width:100%;margin:6px 0}
          #reply-control textarea{height:80px}#reply-control .draft-text{min-height:22px}
          #fixture-open-composer{position:fixed;left:20px;bottom:32px;z-index:40}
        </style>
        <button type="button" id="fixture-open-composer">编辑测试草稿</button>
        <div id="reply-control" class="closed"><div class="grippie"></div></div>
        <script>(() => {
          const shell = document.getElementById('reply-control');
          let title = '', body = '';
          document.getElementById('fixture-open-composer').addEventListener('click', () => {
            shell.className = 'open';
            shell.innerHTML = '<div class="grippie"></div><div class="reply-area">'
              + '<label>标题<input id="reply-title" name="title" aria-label="原生草稿标题"></label>'
              + '<label>正文<textarea class="d-editor-input" aria-label="原生草稿正文"></textarea></label>'
              + '<button type="button" data-fixture-compose="collapse">收起测试草稿</button>'
              + '<button type="button" data-fixture-compose="discard">放弃测试草稿</button></div>';
            shell.querySelector('input').value = title;
            shell.querySelector('textarea').value = body;
          });
          shell.addEventListener('click', event => {
            const action = event.target.closest('[data-fixture-compose]')?.dataset.fixtureCompose;
            if (action === 'collapse') {
              title = shell.querySelector('input').value;
              body = shell.querySelector('textarea').value;
              shell.className = 'draft';
              shell.innerHTML = '<div class="grippie"></div><div class="draft-text"></div>'
                + '<button type="button" data-fixture-compose="discard">放弃测试草稿</button>';
              shell.querySelector('.draft-text').textContent = [title, body].filter(Boolean).join(' · ');
            } else if (action === 'discard') {
              title = ''; body = '';
              shell.className = 'closed';
              shell.innerHTML = '<div class="grippie"></div>';
            }
          });
        })();</script>"""

    def native_html(self, topic, floor=1):
        clock_script = ""
        if self.handoff_behavior == "expired":
            clock_script = """<script>(() => {
              const record = JSON.parse(sessionStorage.getItem('quiet_reader_native_handoff_v1') || 'null');
              const realNow = Date.now.bind(Date);
              const entry = performance.getEntriesByType('navigation')[0];
              window.__fixtureHandoffEvidence = {
                exists: !!record, issuedAt: record?.issuedAt, expiresAt: record?.expiresAt,
                nonce: record?.nonce, realNow: realNow(), navigation: entry?.toJSON()
              };
              // Only move the destination wall clock. Do not replace timers,
              // performance, the navigation entry or the production record.
              Date.now = () => realNow() + 46000;
              window.__fixtureHandoffEvidence.destinationNow = Date.now();
            })();</script>"""
        articles = []
        for number in range(1, self.sizes[topic] + 1):
            post = self.post(topic, number)
            articles.append(
                f'<div class="topic-post" data-post-number="{number}">'
                f'<article class="boxed onscreen-post" id="post_{number}" '
                f'data-post-id="{post["id"]}" data-topic-id="{topic}">'
                f'<h2>第 {number} 楼</h2><div class="cooked">{post["cooked"]}</div>'
                '</article></div>'
            )
        return (
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
            '<meta name="csrf-token" content="fixture-only-token">'
            '<title>原生话题 · 隔离测试</title><style>'
            '*{box-sizing:border-box}body{margin:0;background:#f4f6f5;font:16px/1.6 sans-serif}'
            '#topic-title{padding:20px;background:white}.post-stream{max-width:880px;margin:auto}'
            '.topic-post{background:white;margin:16px 0;border:1px solid #ccd8d1;padding:24px}'
            'h2{font-size:18px}.post-stream__bottom-boundary{height:2px}'
            '.suggested-topics{height:400px;padding:24px}</style>'
            f'<header id="topic-title"><h1>原生话题 {topic}</h1><a href="/latest">返回列表</a></header>'
            '<main><div class="post-stream">' + ''.join(articles) +
            '<div class="post-stream__bottom-boundary"></div></div>'
            '<div id="topic-bottom"></div><section class="suggested-topics">'
            '<a class="title" href="/t/example/102">另一个话题</a></section></main>' +
            self.composer_html() + clock_script +
            # Model the site's own topic-route positioning before the userscript.
            f'<script>document.getElementById("post_{floor}")?.scrollIntoView();</script>'
            '<script src="/quiet-reader-test.js"></script></html>'
        )

    async def route(self, route):
        request = route.request
        parsed = urlparse(request.url)
        path, query = parsed.path, parse_qs(parsed.query)
        if parsed.netloc != "linux.do":
            return await super().route(route)
        data = None
        if path == "/session/current.json":
            data = {"current_user": {"id": 42 if self.username == "tester" else 43,
                                     "username": self.username} if self.username else None}
        elif path == "/topics/timings" and request.method == "POST":
            body = parse_qs(request.post_data or "")
            topic = int(body["topic_id"][0])
            for key, value in body.items():
                match = re.fullmatch(r"timings\[(\d+)\]", key)
                if match and int(value[0]) > 0:
                    number = int(match[1])
                    assert 1 <= number <= self.sizes[topic], (topic, number)
                    self.seen(topic).add(number)
                    account_topic = self.account_topic(topic)
                    self.last_read[account_topic] = max(self.last_read.get(account_topic, 0), number)
            data = {}
        elif re.fullmatch(r"/t/\d+\.json", path):
            topic = int(path.split("/")[2].split(".")[0])
            number = int(query.get("post_number", [1])[0])
            posts = self.near(topic, 1 if self.bad_anchor and number > self.initial else number)
            data = self.topic(topic, posts)
        elif re.fullmatch(r"/t/\d+/posts\.json", path):
            topic = int(path.split("/")[2])
            ids = query.get("post_ids[]", query.get("post_ids", []))
            if ids:
                numbers = [int(value) - topic * 100 for value in ids]
                posts = [self.post(topic, n) for n in numbers if 1 <= n <= self.sizes[topic]]
            else:
                number = int(query.get("post_number", [1])[0])
                posts = self.near(topic, number)
            data = {"post_stream": {"posts": posts}}
        elif re.fullmatch(r"/n/-/\d+\.json", path):
            topic = int(path.split("/")[3].split(".")[0])
            size = self.sizes[topic]
            roots = [self.post(topic, n) for n in range(2, size + 1) if n != 80]
            if size >= 80:
                roots[0]["children"] = [self.post(topic, 80)]
                roots[0]["direct_reply_count"] = 1
                roots[0]["reply_count"] = 1
            op_post = self.post(topic, 1)
            if self.tree_gap:
                roots = [self.post(topic, n) for n in range(9, size + 1)]
                if self.tree_gap == "op_children":
                    op_post["children"] = [self.post(topic, n) for n in range(2, 9)]
                    op_post["direct_reply_count"] = 7
                    op_post["reply_count"] = 7
            data = {"op_post": op_post, "roots": roots,
                    "topic": self.topic(topic), "has_more_roots": False, "page": 0}
        elif request.is_navigation_request() and re.fullmatch(r"/t/(?:[^/]+/)?\d+(?:/\d+)?", path):
            self.record(request, parsed)
            parts = path.strip("/").split("/")
            topic = int(parts[1] if parts[1].isdigit() else parts[2])
            floor_index = 2 if parts[1].isdigit() else 3
            floor = int(parts[floor_index]) if len(parts) > floor_index else 1
            if parts[1] == "-":
                # Model document canonicalization dropping unknown parameters;
                # successful continuation must use JSON's real slug directly.
                await route.fulfill(content_type="text/html", body=self.navigation_document(
                    f"/t/example/{topic}/{floor}"))
                return
            if query.get("qrnav") and not self.handoff_intercepted:
                self.handoff_intercepted = True
                self.handoff_url = request.url
                if self.handoff_behavior in ("wrong_nonce", "wrong_floor"):
                    if self.handoff_behavior == "wrong_nonce":
                        query["qrnav"] = [query["qrnav"][0] + "-wrong"]
                        target = path
                    else:
                        target = f"/t/example/{topic}/2"
                    await route.fulfill(content_type="text/html", body=self.navigation_document(
                        target + "?" + urlencode(query, doseq=True)))
                    return
            await route.fulfill(content_type="text/html", body=self.native_html(topic, floor))
            return
        elif request.is_navigation_request() and request.method == "GET" and not path.endswith(".json"):
            self.record(request, parsed)
            html = HTML.replace('<script src="/quiet-reader-test.js">',
                                self.composer_html() + '<script src="/quiet-reader-test.js">')
            await route.fulfill(content_type="text/html", body=html)
            return
        if data is None:
            return await super().route(route)
        self.record(request, parsed)
        await route.fulfill(content_type="application/json", body=json.dumps(data))

    async def new_page(self, browser, settings=None, mobile=False):
        context = await browser.new_context(viewport={"width": 1440, "height": 1000},
                                            locale="zh-CN", has_touch=True)
        await context.route("**/*", self.route)
        if settings:
            # Seed once, so changing modes and reloading exercise real persistence.
            await context.add_init_script(
                "if (!localStorage.getItem(" + json.dumps(SETTINGS_KEY) + ")) "
                "localStorage.setItem(" + json.dumps(SETTINGS_KEY) + ", " +
                json.dumps(json.dumps(settings)) + ");"
            )
        page = await context.new_page()
        page.on("pageerror", lambda error: self.errors.append(str(error)))
        page.set_default_timeout(12000)
        await page.goto(ORIGIN + "/latest")
        await page.wait_for_selector("#quiet-reader-controls")
        if self.use_mock_clock:
            await page.clock.install()
            CLOCKED_PAGES.add(page)
        return context, page


async def panel(page, opened=True):
    dialog = page.get_by_role("dialog", name="阅读控制台", exact=True)
    if await dialog.is_visible() != opened:
        if opened:
            await page.get_by_role("button", name="打开阅读控制台", exact=True).click()
        else:
            await dialog.get_by_role("button", name="收起控制台", exact=True).click()
    await dialog.wait_for(state="visible" if opened else "hidden")


async def open_popup(page):
    await panel(page, False)
    await page.locator("a.title").first.click()
    await page.wait_for_function("window.__qr?.reader.getCurrent()?.ready")
    await page.locator(".ldp-floor-input").wait_for(state="visible")


async def visible_floors(page):
    return await page.evaluate("""() => {
      const root = document.querySelector('.ldp-body').getBoundingClientRect();
      return [...document.querySelectorAll('.ldp-post[data-post-number]')].filter(node => {
        const content = node.querySelector(':scope > .ldp-content');
        if (!content) return false;
        const rect = content.getBoundingClientRect();
        const overlap = Math.max(0, Math.min(rect.bottom, root.bottom) - Math.max(rect.top, root.top));
        return overlap >= Math.min(rect.height, root.height) * .5 && overlap > 0;
      }).map(node => Number(node.dataset.postNumber));
    }""")


async def wheel_to_post(page, number):
    """Use a real wheel event, with geometry only to choose its distance."""
    content = page.locator(f'.ldp-post[data-post-number="{number}"] > .ldp-content')
    await content.wait_for(state="attached")
    body = await page.locator(".ldp-body").bounding_box()
    target = await content.bounding_box()
    assert body and target
    await page.mouse.move(body["x"] + body["width"] * .45, body["y"] + body["height"] * .45)
    await page.mouse.wheel(0, target["y"] - body["y"] - 24)
    await advance(page, 200)
    assert number in await visible_floors(page), (number, await visible_floors(page))


async def jump_floor(page, number):
    await page.locator(".ldp-floor-input").fill(str(number))
    await page.locator(".ldp-floor-go").click()
    await wait_visible_floor(page, number)


async def wait_visible_floor(page, number):
    for _ in range(25):
        try:
            if number in await visible_floors(page):
                return
        except PlaywrightError:
            pass
        await advance(page, 200)
    raise AssertionError({"requested": number, "visible": await visible_floors(page)})


async def assert_contiguous_comments(page):
    numbers = await page.locator(".ldp-comments > .ldp-post[data-post-number]").evaluate_all(
        "nodes => nodes.map(node => Number(node.dataset.postNumber))"
    )
    assert numbers, "The active comment window must not be empty"
    assert numbers == sorted(set(numbers)), numbers
    assert all(right == left + 1 for left, right in zip(numbers, numbers[1:])), numbers
    return numbers


async def test_nested_gap_resume_and_account_scope(browser):
    fixture = ReadingFixture()
    context, page = await fixture.new_page(browser)
    try:
        await open_popup(page)
        order = await page.locator(".ldp-post[data-post-number]").evaluate_all(
            "nodes => nodes.slice(0,4).map(node => Number(node.dataset.postNumber))"
        )
        assert order == [1, 2, 80, 3], order
        for number in (1, 2, 80):
            await wheel_to_post(page, number)
            assert await visible_floors(page) == [number]
            await advance(page, 6500)
            assert number in fixture.seen(101), fixture.read_records
        assert fixture.seen(101) == {1, 2, 80}, fixture.read_records
        assert fixture.last_read[("tester", 101)] == 80
        assert not await page.locator('.ldp-post[data-post-number="3"]').evaluate(
            "node => node.classList.contains('ldp-read')"
        )
        await page.locator(".ldp-close").click()
        await page.reload()
        await page.wait_for_selector("#quiet-reader-controls")
        await open_popup(page)
        await wait_visible_floor(page, 3)
        assert fixture.seen(101) == {1, 2, 80}, "Resume must not fabricate timings for skipped floors"

        # A second login and an anonymous response must not inherit tester's cursor.
        for account in ("other-reader", None, "tester"):
            await page.locator(".ldp-close").click()
            fixture.username = account
            await page.reload()
            await page.wait_for_selector("#quiet-reader-controls")
            await open_popup(page)
            await wait_visible_floor(page, 3 if account == "tester" else 1)
        assert fixture.read_records[("tester", 101)] == {1, 2, 80}
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def test_server_gap_recovery_without_local_history(browser):
    fixture = ReadingFixture()
    fixture.read_records[("tester", 101)] = {1, 2, 80}
    fixture.last_read[("tester", 101)] = 80
    context, page = await fixture.new_page(browser)
    try:
        await open_popup(page)
        await wait_visible_floor(page, 3)
        assert fixture.seen(101) == {1, 2, 80}
        assert not await page.locator('.ldp-post[data-post-number="3"]').evaluate(
            "node => node.classList.contains('ldp-read')"
        )
        assert not any(request["method"] != "GET" for request in fixture.requests)
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def test_first_post_children_and_real_flat_mode(browser):
    """The screenshot's #1 -> #9 gap must not hide existing canonical #2..#8."""
    for tree_gap in ("op_children", "missing_middle"):
        fixture = ReadingFixture()
        fixture.sizes = {101: 12, 102: 4, 103: 5}
        fixture.post_height = 350
        fixture.tree_gap = tree_gap
        context, page = await fixture.new_page(browser, {"readTracking": False})
        try:
            await open_popup(page)
            if tree_gap == "op_children":
                for number in range(2, 9):
                    assert await page.locator(f'.ldp-post[data-post-number="{number}"]').count() == 1, number
                await wheel_to_post(page, 2)
                await wheel_to_post(page, 8)
            else:
                assert await page.locator('.ldp-post[data-post-number="2"]').count() == 1
                assert await page.locator(".ldp-layout-notice").is_visible()
            await panel(page)
            await page.get_by_role("checkbox", name="楼中楼排版", exact=True).uncheck()
            await panel(page, False)
            for _ in range(25):
                numbers = await page.locator(".ldp-comments > .ldp-post[data-post-number]").evaluate_all(
                    "nodes => nodes.map(node => Number(node.dataset.postNumber))"
                )
                if numbers == list(range(2, 13)):
                    break
                await advance(page, 200)
            assert numbers == list(range(2, 13)), (tree_gap, numbers)
            for number in range(2, 9):
                await wheel_to_post(page, number)
            assert not fixture.errors, fixture.errors
        finally:
            await context.close()


async def test_floor_inputs_keep_a_contiguous_window(browser):
    fixture = ReadingFixture()
    fixture.post_height = 250
    context, page = await fixture.new_page(browser, {
        "nestedReplies": False, "resumeReading": False, "readTracking": False,
    })
    try:
        await open_popup(page)
        assert await page.locator('.ldp-post[data-post-number="80"]').count() == 0
        await jump_floor(page, 80)
        assert await page.locator('.ldp-window-boundary[data-from-post-number]').count() == 1
        numbers = await assert_contiguous_comments(page)
        assert 80 in numbers
        await jump_floor(page, 5)
        numbers = await assert_contiguous_comments(page)
        assert 5 in numbers and 80 not in numbers, numbers
        old_last = numbers[-1]
        body = await page.locator(".ldp-body").bounding_box()
        await page.mouse.move(body["x"] + body["width"] / 2, body["y"] + body["height"] / 2)
        await page.mouse.wheel(0, 100000)
        for _ in range(20):
            await advance(page, 200)
            numbers = await assert_contiguous_comments(page)
            if numbers[-1] > old_last:
                break
        assert numbers[-1] > old_last, numbers
        await page.mouse.wheel(0, -100000)
        await advance(page, 500)
        await assert_contiguous_comments(page)
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def test_wrong_anchor_is_not_silently_relabelled(browser):
    fixture = ReadingFixture()
    fixture.bad_anchor = True
    fixture.post_height = 250
    context, page = await fixture.new_page(browser, {
        "nestedReplies": False, "resumeReading": False, "readTracking": False,
    })
    try:
        await open_popup(page)
        await jump_floor(page, 80)
        assert 80 in await assert_contiguous_comments(page)
        fetched_ids = {
            int(value) for request in fixture.requests if request["path"] == "/t/101/posts.json"
            for value in parse_qs(request["query"]).get("post_ids[]", [])
        }
        assert 10180 in fetched_ids, "A misleading anchor must be resolved through real post IDs"
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def track_point(page, number, total=90):
    rect = await page.locator(".ldp-slider-track").bounding_box()
    assert rect and rect["height"] > 0
    return rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] * (number - 1) / (total - 1)


async def test_slider_real_drag_and_touch_cancel(browser):
    fixture = ReadingFixture()
    fixture.post_height = 250
    context, page = await fixture.new_page(browser, {
        "nestedReplies": False, "resumeReading": False, "readTracking": False,
    })
    try:
        await open_popup(page)
        await page.mouse.click(*await track_point(page, 65))
        await wait_visible_floor(page, 65)
        thumb = await page.locator(".ldp-slider-thumb").bounding_box()
        await page.mouse.move(thumb["x"] + thumb["width"] / 2, thumb["y"] + thumb["height"] / 2)
        await page.mouse.down()
        x, y = await track_point(page, 40)
        await page.mouse.move(x, y, steps=8)
        await page.mouse.move(x - 120, y, steps=3)
        await page.mouse.up()
        await wait_visible_floor(page, 40)
        # Releasing outside the rail must not swallow the next independent click.
        await page.mouse.click(*await track_point(page, 12))
        await wait_visible_floor(page, 12)

        cdp = await context.new_cdp_session(page)
        thumb = await page.locator(".ldp-slider-thumb").bounding_box()
        x0, y0 = thumb["x"] + thumb["width"] / 2, thumb["y"] + thumb["height"] / 2
        x1, y1 = await track_point(page, 55)
        await cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x0, "y": y0}]})
        await cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x1, "y": y1}]})
        await cdp.send("Input.dispatchTouchEvent", {"type": "touchCancel", "touchPoints": []})
        await advance(page, 200)
        assert 12 in await visible_floors(page), "Cancelling a touch drag must not navigate"
        await page.mouse.click(*await track_point(page, 25))
        await wait_visible_floor(page, 25)
        await cdp.detach()
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def wait_state(page, states, seconds=20):
    for _ in range(seconds * 2):
        try:
            state = await current(page)
            if state["state"] in states:
                return state
        except PlaywrightError:
            pass
        try:
            await advance(page, 500)
        except PlaywrightError:
            await asyncio.sleep(.03)
    raise AssertionError({"wanted": states, "actual": await current(page), "url": page.url})


async def wait_native_document(page, topic=101):
    # A click's async fetch may navigate after it returns. A selector alone can
    # match the old list document; first require the actual destination and load.
    await page.wait_for_url(re.compile(rf"/t/example/{topic}(?:/\d+)?(?:\?|$)"), wait_until="load")
    await page.wait_for_function("window.__qr?.automation && document.getElementById('quiet-reader-controls')")
    entry = await page.evaluate("performance.getEntriesByType('navigation')[0]?.toJSON()")
    assert entry and entry["type"] == "navigate", entry


async def test_native_mode_controls_next_and_refresh(browser):
    fixture = ReadingFixture()
    fixture.use_mock_clock = False
    fixture.sizes = {101: 4, 102: 4, 103: 4}
    fixture.post_height = 1000
    context, page = await fixture.new_page(browser, {
        "autoScroll": True, "autoNext": True, "speed": "fast", "maxTopics": 2,
        "queueScope": "latest", "pauseOnInteraction": False, "panelOpen": True,
    })
    try:
        await page.get_by_role("combobox", name="阅读模式", exact=True).select_option("native")
        await page.wait_for_function("__qr.settings.get('readingMode') === 'native'")
        await page.get_by_role("button", name="开始", exact=True).click()
        await wait_native_document(page)
        await wait_state(page, {"running"})
        assert await page.locator(".ldp-overlay").count() == 0
        before = await page.evaluate("scrollY")
        await advance(page, 2500)
        assert await page.evaluate("scrollY") > before, await current(page)
        await panel(page)
        await page.get_by_role("button", name="暂停", exact=True).click()
        assert (await current(page))["state"] == "paused"
        paused_top = await page.evaluate("scrollY")
        await advance(page, 4000)
        assert await page.evaluate("scrollY") == paused_top
        await page.get_by_role("button", name="继续", exact=True).click()
        await advance(page, 1500)
        assert await page.evaluate("scrollY") > paused_top
        await page.get_by_role("button", name="停止", exact=True).click()
        stopped_url, stopped_top = page.url, await page.evaluate("scrollY")
        await advance(page, 7000)
        assert (await current(page))["state"] == "stopped"
        assert page.url == stopped_url and await page.evaluate("scrollY") == stopped_top
        await page.reload()
        await page.wait_for_selector("#quiet-reader-controls")
        await advance(page, 4000)
        assert (await current(page))["state"] == "idle", "Ordinary refresh must not start a native run"

        await panel(page)
        await page.get_by_role("button", name="开始", exact=True).click()
        state = await wait_state(page, {"finished", "error"}, seconds=120)
        assert state["state"] == "finished" and state["completedTopics"] == 2, state
        assert re.search(r"/t/(?:example/)?102(?:/|$|\?)", page.url), page.url
        assert await page.locator(".ldp-overlay").count() == 0
        assert not any(request["path"].startswith("/t/-/") for request in fixture.requests)
        assert not any(request["method"] != "GET" for request in fixture.requests), fixture.requests
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def test_mode_round_trip_preserves_floor_without_native_underlay(browser):
    fixture = ReadingFixture()
    fixture.use_mock_clock = False
    fixture.sizes = {101: 6, 102: 4, 103: 4}
    fixture.post_height = 1500
    context, page = await fixture.new_page(browser, {
        "autoScroll": True, "readTracking": False, "nestedReplies": False,
        "resumeReading": False, "pauseOnInteraction": False,
    })
    try:
        await open_popup(page)
        await jump_floor(page, 3)
        closed_shell = await page.locator("#reply-control.closed").bounding_box()
        assert closed_shell and closed_shell["width"] > 0 and closed_shell["height"] > 0
        assert await page.locator("#reply-control textarea, #reply-control input, #reply-control [contenteditable]").count() == 0
        await panel(page)
        await page.get_by_role("combobox", name="阅读模式", exact=True).select_option("native")
        await wait_native_document(page)
        assert re.search(r"/t/example/101/3(?:\?|$)", page.url), page.url
        await page.wait_for_function("window.__qr?.reader.getCurrent()?.ready")
        assert await page.locator(".ldp-overlay").count() == 0
        assert await page.locator(".post-stream").count() == 1
        assert await page.evaluate("__qr.reader.getCurrent().getCurrentFloor()") == 3
        await panel(page)
        await page.get_by_role("button", name="开始", exact=True).click()
        await wait_state(page, {"running"})
        await page.get_by_role("button", name="暂停", exact=True).click()
        assert (await current(page))["state"] == "paused"
        assert await page.evaluate("__qr.reader.getCurrent().getCurrentFloor()") == 3

        native_url = page.url
        async def reject_mode_switch():
            await page.get_by_role("combobox", name="阅读模式", exact=True).select_option("popup")
            await page.wait_for_function("""() => {
              const select = document.getElementById('quiet-reader-controls').shadowRoot
                .querySelector('[data-setting="readingMode"]');
              return select.value === 'native' && !select.disabled;
            }""")
            assert page.url == native_url
            assert await page.evaluate("__qr.settings.get('readingMode')") == "native"
            assert await page.locator(".post-stream").count() == 1
            assert await page.locator(".ldp-overlay").count() == 0

        await page.get_by_role("button", name="编辑测试草稿", exact=True).click()
        draft_body = page.get_by_role("textbox", name="原生草稿正文", exact=True)
        draft_title = page.get_by_role("textbox", name="原生草稿标题", exact=True)
        for body_text, title_text in (("保留尚未发送的正文", ""), ("", "保留尚未发送的标题")):
            await draft_body.fill(body_text)
            await draft_title.fill(title_text)
            await reject_mode_switch()
            assert await draft_body.input_value() == body_text
            assert await draft_title.input_value() == title_text
        await draft_body.fill("收起后仍须保留的正文")
        await page.get_by_role("button", name="收起测试草稿", exact=True).click()
        assert await page.locator("#reply-control.draft").count() == 1
        assert await page.locator("#reply-control textarea, #reply-control input, #reply-control [contenteditable]").count() == 0
        preview = await page.locator("#reply-control .draft-text").text_content()
        assert "保留尚未发送的标题" in preview and "收起后仍须保留的正文" in preview
        await reject_mode_switch()
        assert await page.locator("#reply-control .draft-text").text_content() == preview
        await page.get_by_role("button", name="放弃测试草稿", exact=True).click()
        assert await page.locator("#reply-control.closed > .grippie").count() == 1
        assert await page.locator("#reply-control .draft-text, #reply-control textarea, #reply-control input").count() == 0

        await page.get_by_role("combobox", name="阅读模式", exact=True).select_option("popup")
        await page.wait_for_url(re.compile(r"/latest(?:\?|$)"))
        await page.wait_for_function("window.__qr?.reader.getCurrent()?.ready")
        await panel(page, False)
        await wait_visible_floor(page, 3)
        restored = await page.evaluate("""() => {
          const session = __qr.reader.getCurrent();
          return { topicId: session.topicId, automatic: session.automatic, mode: session.mode };
        }""")
        assert restored == {"topicId": 101, "automatic": False, "mode": "popup"}, restored
        assert await page.locator(".post-stream, .topic-post article[data-post-id]").count() == 0
        assert (await current(page))["state"] in ("idle", "stopped")
        assert "qrpopup" not in parse_qs(urlparse(page.url).query)
        assert not any(request["path"].startswith("/t/-/") for request in fixture.requests)
        assert any(request["path"] == "/latest" and "qrpopup=" in request["query"]
                   for request in fixture.requests), "Mode return must use a fresh list document"
        await page.reload()
        await page.wait_for_selector("#quiet-reader-controls")
        await advance(page, 2500)
        assert await page.locator(".ldp-overlay").count() == 0, "The popup handoff must be consumed once"
        assert (await current(page))["state"] == "idle"
        assert not fixture.errors, fixture.errors
    finally:
        await context.close()


async def test_native_handoff_exact_target_and_expiry(browser):
    for behavior in ("wrong_nonce", "wrong_floor", "expired"):
        fixture = ReadingFixture()
        fixture.use_mock_clock = False
        fixture.sizes = {101: 4, 102: 4, 103: 4}
        fixture.post_height = 700
        fixture.handoff_behavior = behavior
        context, page = await fixture.new_page(browser, {
            "readingMode": "native", "autoScroll": True, "autoNext": True,
            "speed": "fast", "queueScope": "latest", "panelOpen": True,
        })
        try:
            await page.get_by_role("button", name="开始", exact=True).click()
            await wait_native_document(page)
            await advance(page, 5000)
            state = await current(page)
            assert fixture.handoff_url and "qrnav=" in fixture.handoff_url, behavior
            if behavior == "expired":
                evidence = await page.evaluate("window.__fixtureHandoffEvidence")
                assert evidence and evidence["exists"], evidence
                assert evidence["issuedAt"] <= evidence["realNow"] < evidence["expiresAt"], evidence
                assert evidence["expiresAt"] - evidence["issuedAt"] == 45000, evidence
                assert evidence["destinationNow"] > evidence["expiresAt"], evidence
                assert evidence["nonce"] == parse_qs(urlparse(fixture.handoff_url).query)["qrnav"][0]
                assert evidence["navigation"]["type"] == "navigate", evidence
                assert evidence["navigation"]["name"] == fixture.handoff_url, evidence
                assert await page.evaluate("sessionStorage.getItem('quiet_reader_native_handoff_v1')") is None
            assert state["state"] == "idle", (behavior, state)
            before = await page.evaluate("scrollY")
            await advance(page, 5000)
            assert await page.evaluate("scrollY") == before, behavior
            assert await page.locator(".ldp-overlay").count() == 0
            assert not any(request["method"] != "GET" for request in fixture.requests)
            assert not fixture.errors, fixture.errors
        except Exception:
            details = {"behavior": behavior, "final_url": page.url,
                       "errors": fixture.errors, "recent_requests": fixture.requests[-12:]}
            try:
                details["title"] = await page.title()
            except PlaywrightError as error:
                details["title_error"] = str(error)
            print("HANDOFF DIAGNOSTIC", json.dumps(details, ensure_ascii=False), flush=True)
            raise
        finally:
            await context.close()


async def run_regressions(browser):
    results = []
    failures = []
    tests = (
        test_nested_gap_resume_and_account_scope,
        test_server_gap_recovery_without_local_history,
        test_first_post_children_and_real_flat_mode,
        test_floor_inputs_keep_a_contiguous_window,
        test_wrong_anchor_is_not_silently_relabelled,
        test_slider_real_drag_and_touch_cancel,
        test_native_mode_controls_next_and_refresh,
        test_mode_round_trip_preserves_floor_without_native_underlay,
        test_native_handoff_exact_target_and_expiry,
    )
    for test in tests:
        try:
            await test(browser)
        except Exception as error:
            failures.append(f"{test.__name__}: {type(error).__name__}: {error}")
            print("FAIL", test.__name__, flush=True)
            traceback.print_exc()
        else:
            results.append(test.__name__)
            print("PASS", test.__name__, flush=True)
    if failures:
        raise AssertionError("Browser regressions failed:\n" + "\n".join(failures))
    return results


async def main():
    async with async_playwright() as playwright:
        executable = os.environ.get("CHROMIUM_PATH") or shutil.which("chromium") or shutil.which("chromium-browser")
        options = {"headless": True, "args": ["--no-sandbox"]}
        if executable:
            options["executable_path"] = executable
        browser = await playwright.chromium.launch(**options)
        try:
            results = await run_regressions(browser)
        finally:
            await browser.close()
    folder = ROOT / "qa"
    folder.mkdir(exist_ok=True)
    report = {"passed": results, "network": "all routes mocked; no real site requests"}
    (folder / "reading-regressions.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    combined_path = folder / "results.json"
    combined = json.loads(combined_path.read_text(encoding="utf-8")) if combined_path.exists() else report.copy()
    combined["passed"] = list(dict.fromkeys([*combined.get("passed", []), *results]))
    combined.setdefault("network", report["network"])
    combined_path.write_text(json.dumps(combined, indent=2), encoding="utf-8")


if __name__ == "__main__":
    asyncio.run(main())
