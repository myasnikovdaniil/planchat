// ui/api.ts: which calls hand their answer to onThread listeners.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api, ApiError, onThread, type ThreadView } from "../ui/api.ts";

const answer = { id: "T1", ws: "w", seq: 7 } as unknown as ThreadView;
let status = 200;
let calls: { method: string; url: string }[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  status = 200;
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: init.method ?? "GET", url });
    const body = status < 400 ? answer : { error: "conflict", message: "no" };
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const anchor = { start: 0, end: 4, baseHash: "h" };
const mutations: [string, () => Promise<ThreadView>][] = [
  ["create", () => api.create("w", "plan.md", anchor, "body")],
  ["reply", () => api.reply("T1", "body")],
  ["react", () => api.react("T1", "do", true)],
  ["release", () => api.release("T1")],
  ["resolve", () => api.resolve("T1")],
  ["reopen", () => api.reopen("T1")],
  ["moveAnchor", () => api.moveAnchor("T1", anchor)],
  ["editComment", () => api.editComment("C1", "body")],
  ["deleteComment", () => api.deleteComment("C1")],
];

describe("mutations hand the thread they return to the page", () => {
  for (const [name, run] of mutations) {
    test(`${name}: an answer reaches every listener; an error reaches none`, async () => {
      const seen: ThreadView[] = [];
      const off = onThread((t) => seen.push(t));
      try {
        expect(await run()).toEqual(answer);
        expect(seen).toEqual([answer]);
        status = 409;
        await expect(run()).rejects.toBeInstanceOf(ApiError);
        expect(seen).toEqual([answer]);
      } finally {
        off();
      }
      status = 200;
      await run();
      expect(seen.length).toBe(1); // unsubscribed
    });
  }

  test("a read does not reach the listeners", async () => {
    const seen: ThreadView[] = [];
    const off = onThread((t) => seen.push(t));
    status = 200;
    globalThis.fetch = (async () => new Response(JSON.stringify([answer]), { status: 200 })) as unknown as typeof fetch;
    await api.threads("w");
    off();
    expect(seen).toEqual([]);
  });
});
