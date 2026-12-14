import { describe, expect, test } from "bun:test";
import type { ThreadView } from "../src/hub.ts";
import { mergeThreads, upsertThread } from "../ui/thread-list.ts";

const th = (id: string, seq: number, ws = "w", body = `at ${seq}`): ThreadView =>
  ({ id, ws, seq, file: "plan.md", status: "open", comments: [{ id: `${id}-c`, body }] }) as unknown as ThreadView;
const ids = (l: ThreadView[]) => l.map((t) => `${t.ws}/${t.id}@${t.seq}`);

describe("mergeThreads: a fetched list against what the page already applied", () => {
  test("a list fetched before the page's own reply does not take the reply back", () => {
    const prev = [th("A", 5, "w", "with my reply"), th("B", 2)];
    const fresh = [th("A", 4, "w", "before my reply"), th("B", 2)];
    const out = mergeThreads(prev, fresh, "w", "w");
    expect(ids(out)).toEqual(["w/A@5", "w/B@2"]);
    expect((out[0].comments[0] as any).body).toBe("with my reply");
  });

  test("a newer fetched version replaces the local one, and an equal one too", () => {
    const fresh = [th("A", 7, "w", "agent answered"), th("B", 2, "w", "refetched")];
    const out = mergeThreads([th("A", 5), th("B", 2, "w", "local")], fresh, "w", "w");
    expect(ids(out)).toEqual(["w/A@7", "w/B@2"]);
    expect((out[1].comments[0] as any).body).toBe("refetched");
  });

  test("a thread created after the fetch was answered stays; one older than the fetch goes", () => {
    const prev = [th("A", 5), th("OLD", 3), th("NEW", 9)];
    const out = mergeThreads(prev, [th("A", 8)], "w", "w");
    expect(ids(out)).toEqual(["w/A@8", "w/NEW@9"]);
  });

  test("threads of another workspace never come into the list", () => {
    const prev = [th("X", 50, "other"), th("A", 1, "w")];
    expect(ids(mergeThreads(prev, [th("A", 1)], "w", "w"))).toEqual(["w/A@1"]);
    expect(ids(mergeThreads(prev, [], "w", "w"))).toEqual(["w/A@1"]);
  });

  test("after a reconnect the server's list replaces the page's, even with lower seq numbers", () => {
    const prev = [th("A", 2, "w", "reply after backup"), th("B", 3)];
    const restored = [th("A", 1, "w", "root only")];
    expect(ids(mergeThreads(prev, restored, "w", "w"))).toEqual(["w/A@2", "w/B@3"]);
    const out = mergeThreads(prev, restored, "w", "w", true);
    expect(ids(out)).toEqual(["w/A@1"]);
    expect(mergeThreads(prev, restored, "w", "other", true)).toBe(prev);
  });

  test("a list that arrives after the page moved to another workspace is dropped", () => {
    const shownB = [th("B1", 3, "b")];
    expect(mergeThreads(shownB, [th("A1", 9, "a")], "a", "b")).toBe(shownB);
  });
});

describe("upsertThread: a mutation answer", () => {
  test("adds a new thread, replaces an older or equal version, keeps a newer one", () => {
    let l = upsertThread([], th("A", 3), "w");
    l = upsertThread(l, th("B", 4), "w");
    expect(ids(l)).toEqual(["w/A@3", "w/B@4"]);
    expect(ids(upsertThread(l, th("A", 6), "w"))).toEqual(["w/A@6", "w/B@4"]);
    expect(upsertThread(l, th("B", 2), "w")).toBe(l);
    // the same seq with fresher derived fields (claimStale, lines) replaces the view
    const same = upsertThread(l, th("B", 4, "w", "refreshed"), "w");
    expect((same[1].comments[0] as any).body).toBe("refreshed");
  });

  test("an answer for a workspace that is not on screen leaves the list alone", () => {
    const l = [th("B1", 3, "b")];
    expect(upsertThread(l, th("A1", 9, "a"), "b")).toBe(l);
    expect(upsertThread(l, th("A1", 9, "a"), undefined)).toBe(l);
  });
});
