// The page's thread list: what a mutation answer and a fetched list do to it.
// seq is the workspace log position of the last event that touched a thread: the higher one is newer.

import type { ThreadView } from "../src/hub.ts";

/**
 * Put one thread from a mutation answer into the list of the workspace on screen, unless the list
 * already holds a newer version of it. An answer for another workspace leaves the list alone.
 */
export function upsertThread(list: ThreadView[], t: ThreadView, shown: string | undefined): ThreadView[] {
  if (t.ws !== shown) return list;
  const i = list.findIndex((x) => x.id === t.id);
  if (i < 0) return [...list, t];
  if (list[i].seq > t.seq) return list;
  const next = list.slice();
  next[i] = t;
  return next;
}

/**
 * Take a list fetched for workspace `ws` without undoing what this page applied after the fetch was
 * sent: a newer local version of a thread wins, and a thread created after the server's answer stays.
 * A list that arrives after the page moved to another workspace is dropped.
 * `replace` takes the server's list as it is: after a reconnect the daemon may run on an older or
 * reset log, where seq numbers went back and the page's versions are not newer, only stale.
 */
export function mergeThreads(prev: ThreadView[], fresh: ThreadView[], ws: string, shown: string | undefined, replace = false): ThreadView[] {
  if (ws !== shown) return prev;
  if (replace) return fresh;
  const local = new Map(prev.filter((t) => t.ws === ws).map((t) => [t.id, t]));
  let top = 0;
  for (const t of fresh) top = Math.max(top, t.seq);
  const out = fresh.map((t) => {
    const l = local.get(t.id);
    return l && l.seq > t.seq ? l : t;
  });
  const ids = new Set(fresh.map((t) => t.id));
  for (const t of local.values()) if (!ids.has(t.id) && t.seq > top) out.push(t);
  return out;
}
