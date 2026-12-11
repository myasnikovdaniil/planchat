// stream() in ui/api.ts against a fake EventSource, fake timers, a fake clock and a fake document.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stream } from "../ui/api.ts";

class FakeES {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeES[] = [];
  readyState = FakeES.CONNECTING;
  private on = new Map<string, ((e: { data?: string }) => void)[]>();
  constructor(readonly url: string) {
    FakeES.all.push(this);
  }
  addEventListener(type: string, fn: (e: { data?: string }) => void) {
    this.on.set(type, [...(this.on.get(type) ?? []), fn]);
  }
  close() {
    this.readyState = FakeES.CLOSED;
  }
  /** Deliver an event; a closed EventSource delivers nothing, as in the browser. */
  emit(type: string, data?: unknown) {
    if (this.readyState === FakeES.CLOSED && type !== "error") return;
    if (type === "hello") this.readyState = FakeES.OPEN;
    for (const fn of this.on.get(type) ?? []) fn({ data: data === undefined ? undefined : JSON.stringify(data) });
  }
  /** The browser gives up: readyState CLOSED, then one error event. */
  failForGood() {
    this.readyState = FakeES.CLOSED;
    for (const fn of this.on.get("error") ?? []) fn({});
  }
}

let now = 0;
let timers: { id: number; at: number; fn: () => void; every?: number }[] = [];
let nextId = 1;
const saved: Record<string, unknown> = {};
const doc = { visibilityState: "visible", listeners: new Set<() => void>() };

/** Hide or show the tab, as the browser does: change the state, then fire visibilitychange. */
function setVisible(visible: boolean) {
  doc.visibilityState = visible ? "visible" : "hidden";
  for (const fn of [...doc.listeners]) fn();
}

/**
 * Move the clock and run every timer that comes due, in order. As in a browser, a timer that is
 * already late runs now (time never goes back), and an interval does not catch up on missed ticks.
 */
function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    now = Math.max(now, due.at);
    if (due.every) due.at = now + due.every;
    else timers = timers.filter((t) => t !== due);
    due.fn();
  }
  now = end;
}

const current = () => FakeES.all[FakeES.all.length - 1];
const live = () => FakeES.all.filter((e) => e.readyState !== FakeES.CLOSED);

beforeEach(() => {
  now = 1_000_000;
  timers = [];
  FakeES.all = [];
  doc.visibilityState = "visible";
  doc.listeners.clear();
  const g = globalThis as any;
  for (const k of ["EventSource", "document", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]) saved[k] = g[k];
  saved.now = Date.now;
  g.EventSource = FakeES;
  g.document = {
    get visibilityState() {
      return doc.visibilityState;
    },
    addEventListener: (t: string, fn: () => void) => t === "visibilitychange" && doc.listeners.add(fn),
    removeEventListener: (t: string, fn: () => void) => t === "visibilitychange" && doc.listeners.delete(fn),
  };
  g.setTimeout = (fn: () => void, ms: number) => (timers.push({ id: nextId, at: now + ms, fn }), nextId++);
  g.setInterval = (fn: () => void, ms: number) => (timers.push({ id: nextId, at: now + ms, fn, every: ms }), nextId++);
  g.clearTimeout = g.clearInterval = (id: number) => (timers = timers.filter((t) => t.id !== id));
  Date.now = () => now;
});

afterEach(() => {
  const g = globalThis as any;
  for (const k of ["EventSource", "document", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]) g[k] = saved[k];
  Date.now = saved.now as () => number;
});

function start() {
  const msgs: unknown[] = [];
  let opens = 0;
  const stop = stream("w", (m) => msgs.push(m), () => opens++);
  return { msgs, opens: () => opens, stop };
}

describe("stream(): a page's event stream", () => {
  test("messages reach the page, a malformed one is skipped, and hello means a resync", () => {
    const s = start();
    expect(current().url).toBe("/api/stream?ws=w");
    current().emit("hello", {});
    current().emit("event", { type: "event", ws: "w", event: { type: "comment.add", seq: 3 } });
    for (const fn of (current() as any).on.get("event")) fn({ data: "{not json" });
    expect(s.opens()).toBe(1);
    expect(s.msgs).toEqual([{ type: "event", ws: "w", event: { type: "comment.add", seq: 3 } }]);
    s.stop();
  });

  test("a stream the browser closed for good is replaced after a backoff that grows until a hello", () => {
    const s = start();
    current().failForGood();
    advance(999);
    expect(FakeES.all.length).toBe(1);
    advance(1);
    expect(FakeES.all.length).toBe(2);
    current().failForGood();
    advance(1999);
    expect(FakeES.all.length).toBe(2);
    advance(1);
    expect(FakeES.all.length).toBe(3);
    current().emit("hello", {});
    current().failForGood();
    advance(1000);
    expect(FakeES.all.length).toBe(4);
    expect(s.opens()).toBe(1);
    s.stop();
  });

  test("the backoff stops growing at 30 s", () => {
    const s = start();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = FakeES.all.length;
      current().failForGood();
      let waited = 0;
      while (FakeES.all.length === n && waited < 60_000) {
        advance(1_000);
        waited += 1_000;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    s.stop();
  });

  test("an error while the browser still retries on its own is left to the browser", () => {
    const s = start();
    current().emit("error");
    advance(30_000);
    expect(FakeES.all.length).toBe(1);
    expect(live().length).toBe(1);
    s.stop();
  });

  test("events count as a sign of life too: a stream that gets them is kept without pings", () => {
    const s = start();
    current().emit("hello", {});
    for (let i = 0; i < 6; i++) {
      advance(30_000);
      current().emit("event", { type: "event", ws: "w", event: { type: "comment.add", seq: i } });
    }
    expect(FakeES.all.length).toBe(1);
    s.stop();
  });

  test("a stream that gets the pings is kept; one quiet for over 60 s is replaced", () => {
    const s = start();
    current().emit("hello", {});
    for (let i = 0; i < 6; i++) {
      advance(25_000);
      current().emit("ping", {});
    }
    expect(FakeES.all.length).toBe(1);
    advance(60_000);
    expect(FakeES.all.length).toBe(1);
    advance(10_000); // the watchdog's next look: 70 s since the ping
    expect(FakeES.all[0].readyState).toBe(FakeES.CLOSED);
    advance(1_000);
    expect(FakeES.all.length).toBe(2);
    expect(live().length).toBe(1);
    s.stop();
  });

  test("a throttled tab whose reopen is still pending gets that one reopen, not a second stream", () => {
    const s = start();
    current().failForGood(); // a reopen is now pending for 1 s
    now += 90_000; // the tab was throttled: time moved, no timer ran; the late watchdog finds the stream stale
    advance(5_000);
    expect(FakeES.all.length).toBe(2);
    expect(live().length).toBe(1);
    s.stop();
  });

  test("a quiet stream waiting out a long backoff gets one reopen, however often the watchdog looks", () => {
    const s = start();
    for (let i = 0; i < 4; i++) {
      const n = FakeES.all.length;
      current().failForGood();
      while (FakeES.all.length === n) advance(1_000);
    }
    // the fifth stream connects and never says a word; the backoff is 16 s by now
    advance(70_000);
    expect(FakeES.all.length).toBe(5);
    expect(live().length).toBe(0);
    advance(50_000); // the watchdog looks again while the 16 s reopen is pending
    expect(FakeES.all.length).toBe(6);
    expect(live().length).toBe(1);
    s.stop();
  });

  test("a hidden tab closes its stream and opens none while hidden, whatever the watchdog sees", () => {
    const s = start();
    current().emit("hello", {});
    setVisible(false);
    expect(live().length).toBe(0);
    advance(10 * 60_000);
    expect(FakeES.all.length).toBe(1);
    expect(live().length).toBe(0);
    s.stop();
  });

  test("a hidden tab drops a pending reopen too", () => {
    const s = start();
    current().failForGood(); // a reopen is pending for 1 s
    setVisible(false);
    advance(60_000);
    expect(FakeES.all.length).toBe(1);
    s.stop();
  });

  test("shown again, the tab opens a stream at once with the backoff back at 1 s, and resyncs on its hello", () => {
    const s = start();
    for (let i = 0; i < 3; i++) {
      const n = FakeES.all.length;
      current().failForGood();
      while (FakeES.all.length === n) advance(1_000);
    }
    setVisible(false);
    setVisible(true);
    expect(FakeES.all.length).toBe(5);
    expect(live().length).toBe(1);
    current().failForGood(); // refused at once, before any hello: the retry comes after 1 s, not the 8 s reached before
    advance(1_000);
    expect(FakeES.all.length).toBe(6);
    current().emit("hello", {});
    expect(s.opens()).toBe(1);
    s.stop();
  });

  test("a page that loads hidden opens its stream only when shown", () => {
    doc.visibilityState = "hidden";
    const s = start();
    advance(120_000);
    expect(FakeES.all.length).toBe(0);
    setVisible(true);
    expect(FakeES.all.length).toBe(1);
    setVisible(true); // shown again without being hidden: nothing new
    expect(FakeES.all.length).toBe(1);
    s.stop();
  });

  test("stopping closes the stream and leaves no timer or listener behind", () => {
    const s = start();
    current().failForGood();
    s.stop();
    advance(120_000);
    expect(FakeES.all.length).toBe(1);
    expect(timers.length).toBe(0);
    expect(doc.listeners.size).toBe(0);

    const t = start();
    t.stop();
    expect(live().length).toBe(0);
    expect(timers.length).toBe(0);
  });
});
