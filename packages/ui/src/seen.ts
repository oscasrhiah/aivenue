/**
 * What ended while the user was not looking: the chat list marks these conversations until they are opened. The hub says
 * what happened (attention.ts in core); whether the user sees it is only known here. Kept while the page lives, not saved.
 */
import { useSyncExternalStore } from 'react';
import type { Notice, WorkflowSummary } from '../../core/src/types';
import { hub, vscodeApi } from './api';

/** By conversation (thread id), how it ended. */
let ended: ReadonlyMap<string, Notice['kind']> = new Map();
const readers = new Set<() => void>();
const keep = (change: (m: Map<string, Notice['kind']>) => void) => {
  const next = new Map(ended);
  change(next);
  ended = next;
  readers.forEach((f) => f());
};

let shown: string | undefined;
/** Whether the page is in front of the user. In VS Code the extension says so (type 'aivenue.front'). */
let front = !vscodeApi && typeof document !== 'undefined' && document.hasFocus();

const look = () => {
  if (front && shown && ended.has(shown)) keep((m) => m.delete(shown!));
};
const setFront = (on: boolean) => {
  front = on;
  look();
};

/** The conversation the page shows now (none: another page). */
export function setShown(threadId: string | undefined) {
  shown = threadId;
  vscodeApi?.postMessage({ type: 'aivenue.showing', threadId });
  look();
}

hub.on('notice', (n: Notice) => {
  if (['completed', 'incomplete', 'failed'].includes(n.kind) && !(front && shown === n.threadId)) keep((m) => m.set(n.threadId, n.kind));
});

if (vscodeApi)
  window.addEventListener('message', (e: MessageEvent) => {
    const m = e.data as { type?: string; on?: boolean; id?: string } | undefined;
    if (m?.type === 'aivenue.front') setFront(!!m.on);
    // 「前往」 on a message of VS Code.
    if (m?.type === 'aivenue.open' && /^[\w-]+$/.test(m.id ?? '')) location.hash = `#/run/${m.id}`;
  });
else if (typeof window !== 'undefined')
  for (const type of ['focus', 'blur']) window.addEventListener(type, () => setFront(document.hasFocus()));

const subscribe = (f: () => void) => {
  readers.add(f);
  return () => readers.delete(f);
};

/** Whether a conversation ended unseen, as it is now (one that went on since is not marked). */
export function useJustEnded(w: Pick<WorkflowSummary, 'threadId' | 'status'>): boolean {
  const now = () => ended.get(w.threadId) === w.status;
  return useSyncExternalStore(subscribe, now, now);
}
