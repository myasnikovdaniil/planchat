// UI smoke test in headless Chromium: selection -> comment in source and
// rendered mode, reactions, live reply, re-anchoring after an edit.
//   bun run scripts/ui-smoke.ts [--shots DIR]
// Needs the Chromium headless shell that the pinned playwright-core installs
// (`npx playwright-core install --only-shell chromium`), or a browser in CHROMIUM.

import { chromium, type Page } from "playwright-core";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { PlanchatServer } from "../src/server.ts";

const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });

// every fixture lives under one temporary directory, removed at the end
const tmp = mkdtempSync(join(tmpdir(), "planchat-ui-"));
const fixture = (name: string) => {
  const d = join(tmp, name);
  mkdirSync(d, { recursive: true });
  return d;
};
const root = fixture("w");
mkdirSync(join(root, "docs"));
mkdirSync(join(root, "src"));
writeFileSync(
  join(root, "docs", "plan.md"),
  "# Plan\n\nWe use `alpha beta` here, plus **bold** and a &amp; b.\n\n- first item\n- second item\n\n```ts\nconst x = 1;\n```\n",
);
writeFileSync(join(root, "src", "app.ts"), "export function one() {\r\n  return 1;\r\n}\r\n\r\nexport function two() {\r\n  return 2;\r\n}\r\n");

const server = new PlanchatServer(
  { ...defaultConfig(), port: 0, defaultAuthor: "alice", workspaces: [{ name: "w", root, include: ["**"], exclude: [] }], debounceMs: 50 },
  { port: 0, lan: null, auth: false, persist: false, quiet: true },
);
await server.start();
const url = `http://127.0.0.1:${server.port}`;
const hub = server.hub;
hub.subscribe("a", "w", ["**"]);

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/** Drag-select the n-th occurrence of `text` inside `scope` with the real mouse. */
async function dragSelect(page: Page, scope: string, text: string) {
  const box = await page.evaluate(
    ({ scope, text }) => {
      // the text may span several text nodes (syntax highlighting splits tokens)
      const rootEl = document.querySelector(scope)!;
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      const nodes: { n: Text; at: number }[] = [];
      let joined = "";
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        nodes.push({ n: n as Text, at: joined.length });
        joined += n.textContent;
      }
      const i = joined.indexOf(text);
      if (i < 0) return null;
      const locate = (off: number, end: boolean) => {
        for (let k = nodes.length - 1; k >= 0; k--) {
          const { n, at } = nodes[k];
          if (end ? off > at : off >= at) return { n, o: off - at };
        }
        return { n: nodes[0].n, o: 0 };
      };
      const s = locate(i, false);
      const e = locate(i + text.length, true);
      const r = document.createRange();
      r.setStart(s.n, s.o);
      r.setEnd(e.n, e.o);
      const rects = r.getClientRects();
      const first = rects[0];
      const last = rects[rects.length - 1];
      return { x1: first.left + 1, y1: first.top + first.height / 2, x2: last.right - 1, y2: last.top + last.height / 2 };
    },
    { scope, text },
  );
  if (!box) throw new Error(`text ${text} not found in ${scope}`);
  await page.mouse.move(box.x1, box.y1);
  await page.mouse.down();
  await page.mouse.move(box.x2, box.y2, { steps: 5 });
  await page.mouse.up();
}

// without CHROMIUM, Playwright finds its own install on Linux, macOS and Windows
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url().replace(url, "")}`));

try {
  // --- source mode, CRLF file
  await page.goto(`${url}/#ws=w&file=src/app.ts`);
  await page.waitForSelector(".cm-content");
  await dragSelect(page, ".cm-content", "return 2;");
  await page.click(".sel-toolbar .tb >> text=Comment");
  await page.fill(".popover textarea", "@a why two?");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".panel .thread");
  let threads = [...hub.ws("w").state.threads.values()];
  check("source-mode selection on a CRLF file maps to raw offsets", threads[0]?.anchor.exact === "return 2;", JSON.stringify(threads[0]?.anchor.exact));
  check("@a in the root comment narrows the audience", JSON.stringify(threads[0]?.audience) === '["a"]');
  const hl = await page.$$eval(".planchat-hl", (els) => els.map((e) => e.textContent).join("|"));
  check("highlight shown on the anchored text", hl.includes("return 2;"), hl);
  if (shots) await page.screenshot({ path: join(shots, "1-source.png") });

  // --- reaction from the palette on the root comment
  await page.click(".thread.active .comment .pill.add");
  await page.click(".thread.active .palette .palette-item >> text=do");
  await page.waitForFunction(() => document.querySelector(".thread .pill.k-do.mine") !== null);
  threads = [...hub.ws("w").state.threads.values()];
  check("reaction `do` stored", threads[0].comments[0].reactions.some((r) => r.kind === "do" && r.author.name === "alice"));

  // --- live reply from a session shows up without reload
  const t0 = Date.now();
  hub.ws("w").reply({ kind: "session", name: "a" }, threads[0].id, "because the spec says so");
  await page.waitForSelector("text=because the spec says so", { timeout: 3000 });
  const dt = Date.now() - t0;
  check("session reply visible in the UI under 1 s", dt < 1000, `${dt} ms`);

  // --- file edit moves the highlight, scroll kept
  writeFileSync(join(root, "src", "app.ts"), "// header\r\n// more\r\nexport function one() {\r\n  return 1;\r\n}\r\n\r\nexport function two() {\r\n  return 2;\r\n}\r\n");
  await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("// header"), null, { timeout: 4000 });
  await page.waitForFunction(() => [...document.querySelectorAll(".planchat-hl")].some((e) => e.textContent === "return 2;"), null, { timeout: 4000 });
  threads = [...hub.ws("w").state.threads.values()];
  check("anchor moved after the edit", threads[0].anchor.state === "moved" && threads[0].anchor.exact === "return 2;", threads[0].anchor.state);

  // --- rendered markdown: select inside inline code
  await page.goto(`${url}/#ws=w&file=docs/plan.md&mode=rendered`);
  await page.waitForSelector(".markdown-body code");
  await dragSelect(page, ".markdown-body", "beta");
  await page.click(".sel-toolbar .tb.do");
  await page.fill(".popover textarea", "rename beta");
  await page.click(".popover .btn.primary");
  await page.waitForFunction(() => document.querySelectorAll(".panel .thread").length === 1);
  const md = [...hub.ws("w").state.threads.values()].find((t) => t.file === "docs/plan.md");
  check("rendered selection inside `alpha beta` maps to exactly `beta`", md?.anchor.exact === "beta", JSON.stringify(md?.anchor.exact));
  check("“Do” in the selection toolbar sets the do reaction on the new thread", !!md?.comments[0].reactions.some((r) => r.kind === "do"));

  await dragSelect(page, ".markdown-body", "a & b");
  await page.waitForSelector(".sel-toolbar");
  await page.keyboard.press("c");
  await page.fill(".popover textarea", "entity");
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => document.querySelectorAll(".panel .thread").length === 2);
  const ent = [...hub.ws("w").state.threads.values()].find((t) => t.comments[0].body === "entity");
  check("rendered selection over an entity maps to the source reference", ent?.anchor.exact === "a &amp; b", JSON.stringify(ent?.anchor.exact));
  if (shots) await page.screenshot({ path: join(shots, "2-rendered.png") });

  // --- orphan: delete the anchored text
  writeFileSync(join(root, "docs", "plan.md"), "# Plan\n\nWe use `alpha` here, plus **bold**.\n");
  await page.waitForSelector(".group-title", { timeout: 4000 });
  check("deleted anchor shows up in the “Text gone” group", (await page.textContent(".group"))!.includes("orphaned"));
  if (shots) await page.screenshot({ path: join(shots, "3-orphan.png") });

  // --- re-anchor the orphan on a new selection
  await page.click(".group .thread >> nth=0");
  await page.click(".group .thread.active button:has-text('Re-anchor')");
  await dragSelect(page, ".markdown-body", "alpha");
  await page.click(".sel-toolbar .tb.primary");
  await page.waitForFunction(() => document.querySelectorAll(".group .thread").length === 1, null, { timeout: 4000 });
  const moved = [...hub.ws("w").state.threads.values()].find((t) => t.file === "docs/plan.md" && t.anchor.state === "ok");
  check("orphan re-anchored on a new selection", moved?.anchor.exact === "alpha", JSON.stringify(moved?.anchor.exact));

  // --- the agent claims, edits the file and replies: the reply shows the diff
  {
    const w = hub.ws("w");
    const t = [...w.state.threads.values()].find((x) => x.file === "src/app.ts")!;
    w.claim({ kind: "session", name: "a" }, t.id);
    writeFileSync(join(root, "src", "app.ts"), "// header\r\n// more\r\nexport function one() {\r\n  return 1;\r\n}\r\n\r\nexport function two() {\r\n  return 2 + 0;\r\n}\r\n");
    w.reply({ kind: "session", name: "a" }, t.id, "made it explicit");
    await page.goto(`${url}/#ws=w&file=src/app.ts&t=${t.id}`);
    await page.waitForSelector(".thread.active .change-head");
    const head = await page.textContent(".thread.active .change-head");
    check("agent reply shows what it changed", !!head && head.includes("src/app.ts") && head.includes("+1") && head.includes("−1"), head ?? "");
    await page.click(".thread.active .change-head");
    await page.waitForSelector(".thread.active .diff .dl.add");
    const added = await page.$$eval(".thread.active .diff .dl.add .code", (els) => els.map((e) => e.textContent));
    const removed = await page.$$eval(".thread.active .diff .dl.del .code", (els) => els.map((e) => e.textContent));
    check("diff shows the removed and added line", JSON.stringify(removed) === JSON.stringify(["  return 2;"]) && JSON.stringify(added) === JSON.stringify(["  return 2 + 0;"]), JSON.stringify({ removed, added }));
    if (shots) await page.screenshot({ path: join(shots, "5-diff.png") });
  }

  // --- narrow window: the reaction palette on an agent comment stays on screen
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${url}/#ws=w&file=src/app.ts`);
  await page.waitForSelector(".panel .thread");
  await page.click(".panel .thread >> nth=0");
  await page.waitForSelector(".thread.active .comment.by-session");
  await page.click(".thread.active .comment.by-session .pill.add");
  const pal = await page.$eval(".thread.active .comment.by-session .palette", (el) => el.getBoundingClientRect().toJSON());
  check("reaction palette on an agent comment fits the window at 1280 px", pal.left >= 0 && pal.right <= 1280, JSON.stringify(pal));
  await page.click(".thread.active .comment.by-session .palette .palette-item >> text=ack");
  await page.waitForFunction(() => document.querySelector(".thread.active .comment.by-session .pill.mine") !== null);
  check("reaction on an agent comment stored", [...hub.ws("w").state.threads.values()].some((t) => t.comments.some((c) => c.author.kind === "session" && c.reactions.some((r) => r.kind === "ack"))));
  if (shots) await page.screenshot({ path: join(shots, "4-narrow.png") });

  // --- session scope: the file list shows only what the session is subscribed to
  hub.subscribe("rev", "w", ["docs/plan.md"]);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${url}/#ws=w&session=rev`);
  await page.waitForSelector(".scope-chip");
  await page.waitForFunction(() => location.hash.includes("file=docs%2Fplan.md"), null, { timeout: 3000 });
  const scopedFiles = await page.$$eval(".sidebar .tree .row.file .name", (els) => els.map((e) => e.textContent));
  const scopedDirs = await page.$$eval(".sidebar .tree .row.dir .name", (els) => els.map((e) => e.textContent));
  check("a scoped link without a file opens the scope's first file", (await page.textContent(".crumbs .leaf")) === "plan.md");
  check("the scoped tree lists only the session's files", JSON.stringify(scopedFiles) === '["plan.md"]' && JSON.stringify(scopedDirs) === '["docs"]', JSON.stringify({ scopedFiles, scopedDirs }));
  if (shots) await page.screenshot({ path: join(shots, "6-scope.png") });

  await page.click(".scope-clear");
  await page.waitForSelector(".sidebar .tree .row.dir >> text=src");
  check("“all files” drops the scope from the list and the URL", !(await page.$(".scope-chip")) && !(await page.evaluate(() => location.hash)).includes("session="));

  await page.click(".session-row >> text=rev");
  await page.waitForSelector(".scope-chip");
  const rescoped = await page
    .waitForFunction(
      () => location.hash.includes("session=rev") && ![...document.querySelectorAll(".sidebar .tree .row.dir .name")].some((e) => e.textContent === "src"),
      null,
      { timeout: 3000 },
    )
    .then(() => true)
    .catch(() => false);
  check("clicking a session scopes the list and the URL to it", rescoped, await page.evaluate(() => location.hash));

  hub.subscribe("rev", "w", ["docs/plan.md", "src/**"]);
  await page.waitForSelector(".sidebar .tree .row.dir >> text=src", { timeout: 3000 });
  check("a subscription change updates the scoped list live", true);

  // --- mermaid: drawn under the page's CSP, a broken one says why, a thread unfolds the source
  writeFileSync(
    join(root, "docs", "diagram.md"),
    "# Flow\n\n```mermaid\nflowchart LR\n  Draft --> Review\n  Review --> Ship\n```\n\n```mermaid\nflowchart LR\n  A -->\n```\n",
  );
  hub.subscribe("rev", "w", ["docs/**", "src/**"]);
  for (let i = 0; i < 100 && !hub.ws("w").index.files.has("docs/diagram.md"); i++) await Bun.sleep(20);
  await page.goto(`${url}/#ws=w&file=docs/diagram.md&mode=rendered`);
  await page.waitForSelector(".mermaid-diagram svg", { timeout: 15000 });
  await page.waitForSelector(".mermaid-diagram.error", { timeout: 15000 });
  const drawn = await page.$$eval(".mermaid-diagram", (els) => els.map((e) => (e.querySelector("svg") ? "svg" : e.classList.contains("error") ? "error" : "?")));
  check("a mermaid block is drawn as SVG, a broken one shows the error", JSON.stringify(drawn) === '["svg","error"]', JSON.stringify(drawn));
  const labels = await page.$eval(".mermaid-diagram svg", (svg) => [...svg.querySelectorAll(".nodeLabel")].map((e) => e.textContent).join(" "));
  check("the diagram carries its labels", labels.includes("Review") && labels.includes("Ship"), labels);
  const folded = await page.$$eval("details.mermaid-source", (els) => els.map((e) => (e as HTMLDetailsElement).open));
  check("the source of a good diagram is folded, of a broken one unfolded", JSON.stringify(folded) === "[false,true]", JSON.stringify(folded));
  hub.ws("w").createThread({ kind: "human", name: "alice" }, { file: "docs/diagram.md", anchor: { exact: "Review --> Ship" }, body: "ship later" });
  await page.waitForFunction(() => (document.querySelector("details.mermaid-source") as HTMLDetailsElement | null)?.open === true, null, { timeout: 3000 });
  const hlInDiagram = await page.evaluate(() => {
    const hl = (CSS as any).highlights?.get("planchat");
    return hl ? [...hl].map((r: Range) => r.toString()).join("|") : "";
  });
  check("a thread on the diagram source unfolds it and highlights the text", hlInDiagram.includes("Review --> Ship"), hlInDiagram);
  if (shots) await page.screenshot({ path: join(shots, "7-mermaid.png") });
  await page.click(".icon-btn[title=theme]");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  if (shots) {
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(shots, "8-mermaid-light.png") });
  }

  // --- a dead stream: own actions still show at once, and a stream the browser gave up on is replaced
  // (own pages, so the failed stream requests stay out of `errors`)
  {
    const t = [...hub.ws("w").state.threads.values()].find((x) => x.file === "src/app.ts")!;
    const view = `${url}/#ws=w&file=src/app.ts&t=${t.id}`;

    const blocked = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await blocked.route("**/api/stream*", (r) => r.abort());
    await blocked.goto(view);
    await blocked.waitForSelector(".thread.active .composer textarea");
    await blocked.fill(".thread.active .composer textarea", "sent without a stream");
    const t0 = Date.now();
    await blocked.press(".thread.active .composer textarea", "Control+Enter");
    const own = await blocked
      .waitForSelector(".thread.active .comments >> text=sent without a stream", { timeout: 1000 })
      .then(() => Date.now() - t0)
      .catch(() => -1);
    check("own reply shows from the answer while the stream is down", own >= 0, own >= 0 ? `${own} ms` : "not shown within 1 s");

    await blocked.close();

    const refused = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    let streams = 0;
    refused.on("request", (r) => r.url().includes("/api/stream") && streams++);
    // a non-200 answer closes an EventSource for good: the browser does not retry it
    await refused.route("**/api/stream*", (r) => r.fulfill({ status: 503, body: "down" }), { times: 1 });
    await refused.goto(view);
    await refused.waitForSelector(".thread.active .composer textarea");
    for (let i = 0; i < 100 && streams < 2; i++) await Bun.sleep(50);
    hub.ws("w").reply({ kind: "session", name: "a" }, t.id, "after the stream came back");
    const back = await refused
      .waitForSelector(".thread.active .comments >> text=after the stream came back", { timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    check("a stream closed by the browser is opened again", streams >= 2 && back, `${streams} stream request(s)`);
    await refused.close();

    // a hidden tab holds no stream; shown again, it opens one and catches up on what it missed.
    // Headless pages are always visible, so the page is told it is hidden the way a browser does it.
    const setVisible = (p: Page, visible: boolean) =>
      p.evaluate((v) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (v ? "visible" : "hidden") });
        Object.defineProperty(document, "hidden", { configurable: true, get: () => !v });
        document.dispatchEvent(new Event("visibilitychange"));
      }, visible);
    const openStreams = () => (server as any).streams.size as number;
    const until = async (cond: () => boolean, ms = 3000) => {
      for (let i = 0; i < ms / 50 && !cond(); i++) await Bun.sleep(50);
      return cond();
    };

    // streams of pages closed just before leave the server a moment later: wait for the count to settle
    let base = openStreams();
    for (let i = 0, same = 0; i < 40 && same < 3; i++) {
      await Bun.sleep(100);
      const n = openStreams();
      same = n === base ? same + 1 : 0;
      base = n;
    }
    const away = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await away.goto(view);
    await away.waitForSelector(".thread.active .composer textarea");
    const heldWhileShown = await until(() => openStreams() === base + 1);
    await setVisible(away, false);
    const releasedWhenHidden = await until(() => openStreams() === base);
    hub.ws("w").reply({ kind: "session", name: "a" }, t.id, "landed while the tab was hidden");
    await Bun.sleep(500);
    const early = await away.$(".thread.active .comments >> text=landed while the tab was hidden");
    await setVisible(away, true);
    const caught = await away
      .waitForSelector(".thread.active .comments >> text=landed while the tab was hidden", { timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    check(
      "a hidden tab holds no stream, and shown again it catches up",
      heldWhileShown && releasedWhenHidden && !early && caught,
      JSON.stringify({ heldWhileShown, releasedWhenHidden, early: !!early, caught }),
    );
    await away.close();

    // shown again while the stream cannot connect but plain requests can: the tab still catches up
    const nostream = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await nostream.route("**/api/stream*", (r) => r.abort());
    await nostream.goto(view);
    await nostream.waitForSelector(".thread.active .composer textarea");
    await setVisible(nostream, false);
    hub.ws("w").reply({ kind: "session", name: "a" }, t.id, "landed while the tab was hidden and the stream was out");
    // shown and hidden again within the 3 s wait for a hello: the hidden tab does not refetch
    let hiddenRequests = 0;
    nostream.on("request", (r) => /\/api\/(threads|files|file|sessions)\?/.test(r.url()) && hiddenRequests++);
    await setVisible(nostream, true);
    await setVisible(nostream, false);
    await Bun.sleep(3500);
    const quietWhileHidden = hiddenRequests;
    await setVisible(nostream, true);
    const fellBack = await nostream
      .waitForSelector(".thread.active .comments >> text=landed while the tab was hidden and the stream was out", { timeout: 6000 })
      .then(() => true)
      .catch(() => false);
    check("a tab shown again catches up even when its stream cannot connect", fellBack);
    check("a tab hidden again before that catch-up does not refetch while hidden", quietWhileHidden === 0, `${quietWhileHidden} request(s) while hidden`);
    await nostream.close();

    // six tabs of one browser share six connections to the daemon: with five of them hidden,
    // the shown one still gets its requests through
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const tabs: Page[] = [];
    for (let i = 0; i < 6; i++) {
      const p = await ctx.newPage();
      tabs.push(p);
      const loaded = await p
        .goto(view, { timeout: 5000 })
        .then(() => p.waitForSelector(".thread.active .composer textarea", { timeout: 5000 }))
        .then(() => true)
        .catch(() => false);
      if (!loaded) break;
      if (i < 5) {
        await setVisible(p, false);
        await Bun.sleep(100);
      }
    }
    const posted = await tabs[tabs.length - 1]
      .evaluate(async (id: string) => {
        const ctl = new AbortController();
        setTimeout(() => ctl.abort(), 3000);
        try {
          const res = await fetch(`/api/threads/${id}/comments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body: "from the sixth tab" }),
            signal: ctl.signal,
          });
          return res.status;
        } catch {
          return -1;
        }
      }, t.id)
      .catch(() => -1);
    check("six tabs in one browser, five hidden: the shown one still posts", tabs.length === 6 && posted === 201, `${tabs.length} tab(s) loaded, POST answered ${posted}`);
    await ctx.close();

    // a stream that stays open but goes quiet is replaced; one that gets the pings is kept.
    // The page runs on a fake clock; the server's own 25 s ping is stopped so only these pings count.
    clearInterval((server as any).keepalive);
    const quiet = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    let opened = 0;
    quiet.on("request", (r) => r.url().includes("/api/stream") && opened++);
    await quiet.clock.install();
    await quiet.goto(view);
    await quiet.waitForSelector(".thread.active .composer textarea");
    await Bun.sleep(300);
    await quiet.clock.fastForward(40_000);
    (server as any).broadcastPing();
    await Bun.sleep(300);
    await quiet.clock.fastForward(40_000); // 80 s open, 40 s since the ping
    await Bun.sleep(300);
    const kept = opened;
    await quiet.clock.fastForward(30_000); // 70 s since the ping
    await quiet.clock.fastForward(2_000); // the reopen waits out its backoff
    for (let i = 0; i < 40 && opened < 2; i++) await Bun.sleep(50);
    check("a quiet stream is replaced, one that gets pings is kept", kept === 1 && opened === 2, `${kept} stream request(s) while pinged, ${opened} after the silence`);

    // a hidden tab does not poll either
    let polls = 0;
    quiet.on("request", (r) => r.url().includes("/api/threads?") && polls++);
    await setVisible(quiet, false);
    // the replaced stream's hello may still have resynced just before the tab was hidden
    await Bun.sleep(300);
    polls = 0;
    await quiet.clock.fastForward(65_000);
    await Bun.sleep(300);
    check("a hidden tab does not poll", polls === 0, `${polls} thread list request(s) in 65 s hidden`);
    await quiet.close();
  }

  // --- a daemon restarted on an older log: the page drops what the log no longer has
  {
    const root2 = fixture("restart");
    writeFileSync(join(root2, "plan.md"), "# Plan\n\nStep one.\n");
    const cfg = { ...defaultConfig(), port: 0, defaultAuthor: "alice", workspaces: [{ name: "r", root: root2, include: ["**"], exclude: [] }], debounceMs: 50 };
    const first = new PlanchatServer(cfg, { port: 0, lan: null, auth: false, persist: false, quiet: true });
    await first.start();
    const port = first.port;
    const r = first.hub.ws("r");
    const t2 = r.createThread({ kind: "human", name: "alice" }, { file: "plan.md", anchor: { exact: "Step one." }, body: "root comment" });
    const backup = fixture("backup");
    cpSync(join(root2, ".planchat"), join(backup, ".planchat"), { recursive: true });
    r.reply({ kind: "session", name: "a" }, t2.id, "reply after the backup");

    const restarted = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await restarted.goto(`http://127.0.0.1:${port}/#ws=r&file=plan.md&t=${t2.id}`);
    await restarted.waitForSelector(".thread.active .comments >> text=reply after the backup");
    // one more reply; the old daemon answers the page's thread list request at once, but the answer
    // reaches the page only after the new daemon is up and the page has resynced with it
    let heldList = false;
    await restarted.route(/\/api\/threads\?ws=r&/, async (route) => {
      if (heldList) return route.continue();
      heldList = true;
      const answer = await route.fetch();
      await Bun.sleep(4000);
      await route.fulfill({ response: answer }).catch(() => {});
    });
    r.reply({ kind: "session", name: "a" }, t2.id, "second reply after the backup");
    for (let i = 0; i < 60 && !heldList; i++) await Bun.sleep(50);
    await Bun.sleep(300);
    first.stop();
    rmSync(join(root2, ".planchat"), { recursive: true, force: true });
    cpSync(join(backup, ".planchat"), join(root2, ".planchat"), { recursive: true });
    const second = new PlanchatServer({ ...cfg, port }, { port, lan: null, auth: false, persist: false, quiet: true });
    await second.start();
    const dropped = await restarted
      .waitForFunction(() => !document.querySelector(".thread.active .comments")?.textContent?.includes("reply after the backup"), null, { timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    const rootKept = !!(await restarted.$(".thread.active .comments >> text=root comment"));
    check("after a restart on an older log the page shows that log, not its own newer copy", dropped && rootKept, JSON.stringify({ dropped, rootKept }));
    await Bun.sleep(4500); // the old daemon's held answer has landed by now
    const comments = (await restarted.textContent(".thread.active .comments")) ?? "";
    check(
      "an answer from before the restart, arriving after it, does not bring the old log back",
      heldList && !comments.includes("reply after the backup"),
      JSON.stringify({ heldList, comments: comments.slice(0, 80) }),
    );
    await restarted.close();
    second.stop();
  }

  // --- answers that arrive after the page moved to another workspace change nothing
  {
    const ra = fixture("a");
    const rb = fixture("b");
    writeFileSync(join(ra, "plan.md"), "# Plan\n\nText of workspace a.\n");
    writeFileSync(join(rb, "plan.md"), "# Plan\n\nText of workspace b.\n");
    const two = new PlanchatServer(
      {
        ...defaultConfig(),
        port: 0,
        defaultAuthor: "alice",
        debounceMs: 50,
        workspaces: [
          { name: "a", root: ra, include: ["**"], exclude: [] },
          { name: "b", root: rb, include: ["**"], exclude: [] },
        ],
      },
      { port: 0, lan: null, auth: false, persist: false, quiet: true },
    );
    await two.start();
    const late = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await late.goto(`http://127.0.0.1:${two.port}/#ws=a&file=plan.md&mode=source`);
    await late.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("workspace a"));
    // from now on workspace a answers slowly; an edit and a new file make the page ask for both
    const slow = new Set<string>();
    await late.route(/\/api\/(file|files)\?ws=a(&|$)/, async (route) => {
      slow.add(new URL(route.request().url()).pathname);
      await Bun.sleep(1500);
      await route.continue().catch(() => {});
    });
    writeFileSync(join(ra, "plan.md"), "# Plan\n\nText of workspace a, edited.\n");
    writeFileSync(join(ra, "only-in-a.md"), "# a\n");
    for (let i = 0; i < 60 && slow.size < 2; i++) await Bun.sleep(50);
    const bothAsked = slow.size === 2;
    await late.evaluate(() => (location.hash = "#ws=b&file=plan.md&mode=source"));
    await late.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("workspace b"));
    await Bun.sleep(2500); // the slow answers for workspace a have landed by now
    const doc = (await late.textContent(".cm-content")) ?? "";
    const listed = await late.$$eval(".sidebar .tree .row.file .name", (els) => els.map((e) => e.textContent));
    check(
      "late answers for the workspace the page left change neither the file nor the list",
      bothAsked && doc.includes("workspace b") && !doc.includes("workspace a") && !listed.includes("only-in-a.md"),
      JSON.stringify({ slowRequests: [...slow], doc: doc.slice(0, 40), listed }),
    );
    await late.close();

    // two answers for the same file that arrive in reverse order: the older one is dropped
    const ordered = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    await ordered.goto(`http://127.0.0.1:${two.port}/#ws=b&file=plan.md&mode=source`);
    await ordered.waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("workspace b"));
    let held = 0;
    let answered = false;
    await ordered.route(/\/api\/file\?ws=b&/, async (route) => {
      if (held++ > 0) return route.continue();
      const answer = await route.fetch(); // the server answers now, with the first edit
      answered = true;
      await Bun.sleep(1500);
      await route.fulfill({ response: answer }).catch(() => {});
    });
    writeFileSync(join(rb, "plan.md"), "# Plan\n\nFirst edit of b.\n");
    for (let i = 0; i < 60 && !answered; i++) await Bun.sleep(50);
    writeFileSync(join(rb, "plan.md"), "# Plan\n\nSecond edit of b.\n");
    const second = await ordered
      .waitForFunction(() => document.querySelector(".cm-content")?.textContent?.includes("Second edit"), null, { timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    await Bun.sleep(2000); // the held answer with the first edit has landed by now
    const finalText = (await ordered.textContent(".cm-content")) ?? "";
    // the same for the file list: a list held back with a file in it lands after the list without it
    let heldFiles = 0;
    let filesAnswered = false;
    await ordered.route(/\/api\/files\?ws=b(&|$)/, async (route) => {
      if (heldFiles++ > 0) return route.continue();
      const answer = await route.fetch();
      filesAnswered = true;
      await Bun.sleep(1500);
      await route.fulfill({ response: answer }).catch(() => {});
    });
    writeFileSync(join(rb, "short-lived.md"), "# gone soon\n");
    for (let i = 0; i < 60 && !filesAnswered; i++) await Bun.sleep(50);
    rmSync(join(rb, "short-lived.md"));
    await Bun.sleep(2500);
    const filesNow = await ordered.$$eval(".sidebar .tree .row.file .name", (els) => els.map((e) => e.textContent));
    check(
      "an older file list does not bring back a file that is gone",
      filesAnswered && !filesNow.includes("short-lived.md") && filesNow.includes("plan.md"),
      JSON.stringify({ filesAnswered, filesNow }),
    );
    check(
      "an older answer for the same file does not overwrite a newer one",
      answered && second && finalText.includes("Second edit"),
      JSON.stringify({ answered, second, text: finalText.slice(0, 40) }),
    );
    await ordered.close();
    two.stop();
  }

  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (e) {
  failures++;
  console.error(e);
  if (errors.length) console.error(`page errors: ${errors.join(" | ")}`);
  if (shots) await page.screenshot({ path: join(shots, "error.png") });
} finally {
  await browser.close();
  server.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `${failures} failure(s)` : "all ok");
process.exit(failures ? 1 : 0);
