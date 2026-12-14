// Browser-side API client. Auth rides on the HttpOnly cookie.

import type { ThreadView } from "../src/hub.ts";
import type { ReactionDef } from "../src/config.ts";
import type { Author } from "../src/store.ts";
import type { LineDiff } from "../src/linediff.ts";

export type { ThreadView, ReactionDef, Author, LineDiff };

export interface Me {
  author: Author;
  reactions: ReactionDef[];
  workspaces: { name: string; root: string }[];
  graceSeconds: number;
}

export interface SessionInfo {
  name: string;
  online: boolean;
  lastSeen: number;
  transport?: string;
  subscriptions: { ws: string; globs: string[]; cursor: number }[];
}

export interface FileList {
  ws: string;
  files: string[];
  threads: Record<string, { open: number; total: number }>;
  /** present when the list was narrowed to one session's subscription */
  scope?: { session: string; globs: string[] };
}

export interface FileContent {
  ws: string;
  path: string;
  content: string;
  hash: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "error", data.message ?? `HTTP ${res.status}`);
  return data as T;
}

const threadListeners = new Set<(t: ThreadView) => void>();

/** Every thread a mutation returns, so the page shows its own action without waiting for the stream. */
export function onThread(fn: (t: ThreadView) => void): () => void {
  threadListeners.add(fn);
  return () => void threadListeners.delete(fn);
}

async function mutate(method: string, path: string, body?: unknown): Promise<ThreadView> {
  const t = await call<ThreadView>(method, path, body);
  for (const fn of threadListeners) fn(t);
  return t;
}

const q = (o: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) p.set(k, v);
  return p.toString();
};

export const api = {
  me: () => call<Me>("GET", "/api/me"),
  sessions: () => call<SessionInfo[]>("GET", "/api/sessions"),
  files: (ws: string, session?: string) => call<FileList>("GET", `/api/files?${q({ ws, session })}`),
  file: (ws: string, path: string) => call<FileContent>("GET", `/api/file?${q({ ws, path })}`),
  threads: (ws: string) => call<ThreadView[]>("GET", `/api/threads?${q({ ws, status: "all" })}`),
  create: (ws: string, file: string, anchor: { start: number; end: number; baseHash: string }, body: string) =>
    mutate("POST", "/api/threads", { ws, file, anchor, body }),
  reply: (id: string, body: string) => mutate("POST", `/api/threads/${id}/comments`, { body }),
  react: (target: string, kind: string, on: boolean) => mutate("POST", "/api/reactions", { target, kind, on }),
  release: (id: string) => mutate("POST", `/api/threads/${id}/release`, {}),
  resolve: (id: string) => mutate("POST", `/api/threads/${id}/resolve`, {}),
  reopen: (id: string) => mutate("POST", `/api/threads/${id}/reopen`, {}),
  moveAnchor: (id: string, anchor: { start: number; end: number; baseHash: string }) => mutate("POST", `/api/threads/${id}/anchor`, { anchor }),
  editComment: (id: string, body: string) => mutate("PATCH", `/api/comments/${id}`, { body }),
  deleteComment: (id: string) => mutate("DELETE", `/api/comments/${id}`),
  diff: (ws: string, from: string, to: string) => call<LineDiff>("GET", `/api/diff?${q({ ws, from, to })}`),
};

export type StreamMsg =
  | { type: "event"; ws: string; event: { type: string; thread?: string; seq: number } }
  | { type: "file"; ws: string; path: string; hash: string | null }
  | { type: "tree"; ws: string }
  | { type: "sessions" };

/** The server pings every 25 s: a stream quiet for longer than two pings is dead, even if the browser holds it open. */
const STREAM_STALE_MS = 60_000;

/**
 * SSE with a callback per message and one on (re)open, so the caller can resync after a gap.
 * A stream the browser gave up on (CLOSED) or that went quiet is replaced with a new one.
 *
 * Only a visible tab holds a stream. A browser gives one address six HTTP/1.1 connections, and
 * every open stream keeps one: six planchat tabs with streams would leave no connection for
 * anything else. A hidden tab closes its stream and opens a new one when it is shown again; the
 * new stream's hello tells the caller to resync.
 */
export function stream(ws: string, onMsg: (m: StreamMsg) => void, onOpen: () => void): () => void {
  let es: EventSource | null = null;
  let last = Date.now();
  let backoff = 1000;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let hidden = document.visibilityState === "hidden";

  const open = () => {
    retry = null;
    last = Date.now();
    const src = new EventSource(`/api/stream?${q({ ws })}`);
    es = src;
    for (const type of ["event", "file", "tree", "sessions"]) {
      src.addEventListener(type, (e) => {
        last = Date.now();
        try {
          onMsg(JSON.parse((e as MessageEvent).data));
        } catch {
          /* ignore malformed */
        }
      });
    }
    src.addEventListener("ping", () => (last = Date.now()));
    src.addEventListener("hello", () => {
      last = Date.now();
      backoff = 1000;
      onOpen();
    });
    // while CONNECTING the browser retries on its own; CLOSED means it stopped for good.
    // A closed EventSource fires nothing, so only the current one gets here.
    src.addEventListener("error", () => src.readyState === EventSource.CLOSED && reopen());
  };

  /** Close the current stream and open a new one after the backoff; at most one reopen is pending. */
  const reopen = () => {
    if (retry) return;
    es?.close();
    es = null;
    retry = setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  };

  /** No stream and no pending reopen. */
  const shut = () => {
    if (retry) clearTimeout(retry);
    retry = null;
    es?.close();
    es = null;
  };

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      hidden = true;
      shut();
    } else if (hidden) {
      hidden = false;
      backoff = 1000;
      open();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  const checkStale = () => !hidden && Date.now() - last > STREAM_STALE_MS && reopen();
  const watchdog = setInterval(checkStale, 10_000);

  if (!hidden) open();
  return () => {
    clearInterval(watchdog);
    document.removeEventListener("visibilitychange", onVisibility);
    shut();
  };
}
