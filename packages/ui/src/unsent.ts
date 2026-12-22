/**
 * What is written and not sent yet: the message box's text and files, and the answer begun to a question or a decision.
 * A page is built anew each time another one was looked at; this is kept beside the pages while the app runs, so coming
 * back shows it again. Never saved (someone may have pasted a key): closing or reloading the window loses it.
 */
import { useSyncExternalStore } from 'react';
import type { Setup } from '../../core/src/flowMode';
import type { Attachment, PreflightItem, WorkflowConfig } from '../../core/src/types';

/** A file in the message box. `preview`: a picture's address in this page, let go when the file leaves the box. */
export type Pending = { key: string; name: string; size: number; status: 'uploading' | 'ready' | 'error'; att?: Attachment; preview?: string; error?: string };

export interface Unsent {
  text: string;
  files: Pending[];
  /** On its way (the checks before a start take a moment): coming back meanwhile does not offer to send it again. */
  sending?: boolean;
  /** Handed to a workflow at work and not answered yet: texts and the keys of their files (handOver). */
  way?: { text: string; files: string[] }[];
  /** The answer begun to the conversation's open question or decision (there is one at a time), by its id. */
  answer?: { id: string; picked?: string; text?: string; num?: string };
  /** Settings chosen for this message that nothing else keeps (draftInit.ts): they come back with its text. */
  settings?: Partial<WorkflowConfig>;
  /** The settings picked last: another object with each change, so a message being checked is not sent with those before it. */
  picked?: object;
  /** Why the last one was not sent, with what the check found: the page was left, or something changed before the check ended. */
  held?: { why: 'left' | 'changed'; found: PreflightItem[] };
  /** The user's own setup before another flow was picked in this conversation. Stays when the message is sent. */
  own?: Setup;
  /** What the edit box of a message already sent holds, while it is open: kept under that message's own id. */
  edit?: string;
}

/** The new-chat page's place; a conversation's is its thread id, the same for each of its messages. */
export const NEW_CHAT = 'new';

const NOTHING: Unsent = { text: '', files: [] };
const kept = new Map<string, Unsent>();
const readers = new Set<() => void>();

export const unsentOf = (key: string): Unsent => kept.get(key) ?? NOTHING;

export function keepUnsent(key: string, change: (now: Unsent) => Partial<Unsent>) {
  kept.set(key, { ...unsentOf(key), ...change(unsentOf(key)) });
  readers.forEach((f) => f());
}

const watch = (f: () => void) => {
  readers.add(f);
  return () => readers.delete(f);
};

/** One part of what is kept, live: whoever shows the text is drawn again as it is written, not the whole conversation. */
export function useUnsent<V>(key: string, part: (u: Unsent) => V): V {
  const now = () => part(unsentOf(key));
  return useSyncExternalStore(watch, now, now);
}

/** These files leave the box, with their preview pictures. */
export function takeOut(key: string, files: Pending[]) {
  keepUnsent(key, (u) => ({ files: u.files.filter((f) => !files.some((x) => x.key === f.key)) }));
  for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
}

/** Sent: what went is cleared, not what was written since, after it or instead of it (nor what is on its way itself: its own answer clears that). */
export function sent(key: string, text: string, files: Pending[] = []) {
  keepUnsent(key, (u) => ({ text: u.text.startsWith(text) && !u.way?.some((w) => w.text && u.text.startsWith(w.text)) ? u.text.slice(text.length).trimStart() : u.text }));
  takeOut(key, files);
}

/** What the box holds that is not on its way to the workflow already. */
const left = ({ text, files, way = [] }: Unsent) => ({ text: way.some((w) => w.text === text) ? '' : text, files: files.filter((f) => f.status === 'ready' && f.att && !way.some((w) => w.files.includes(f.key))) });

/** Everything in the box is on its way. */
export const allOnWay = (u: Unsent): boolean => !left(u).text.trim() && !left(u).files.length;

/**
 * Hands what is in the box to a workflow at work; the box stays usable meanwhile. What is on its way already is left out,
 * so a second press of Enter does not give the agents the same twice, nor does one after another page was looked at.
 */
export async function handOver(key: string, send: (text: string, files: Attachment[]) => Promise<boolean>) {
  const { text, files } = left(unsentOf(key));
  if (!text.trim() && !files.length) return;
  const mine = { text, files: files.map((f) => f.key) };
  keepUnsent(key, (u) => ({ way: [...(u.way ?? []), mine] }));
  const went = await send(text.trim(), files.map((f) => f.att!));
  keepUnsent(key, (u) => ({ way: u.way?.filter((w) => w !== mine) }));
  if (went) sent(key, text, files);
}

/**
 * Puts files in the box and uploads them, whether or not the page stays: one that finishes after it was left is there,
 * ready, on return. One no longer wanted by then (removed, its conversation deleted) is thrown away.
 */
export function attach(key: string, list: File[], upload: (file: File, name: string) => Promise<Attachment>, discard: (a: Attachment) => void) {
  for (const file of list) {
    const id = Math.random().toString(36).slice(2);
    const name = file.name || `pasted-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.png`;
    const preview = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
    keepUnsent(key, (u) => ({ files: [...u.files, { key: id, name, size: file.size, status: 'uploading', preview }] }));
    const wanted = () => unsentOf(key).files.some((f) => f.key === id);
    const update = (patch: Partial<Pending>) => wanted() && keepUnsent(key, (u) => ({ files: u.files.map((f) => (f.key === id ? { ...f, ...patch } : f)) }));
    upload(file, name).then(
      (att) => (wanted() ? update({ status: 'ready', att, name: att.name }) : discard(att)),
      (e) => update({ status: 'error', error: (e as Error).message }),
    );
  }
}

export const keepAnswer = (key: string, id: string, change: Omit<NonNullable<Unsent['answer']>, 'id'>) => keepUnsent(key, (u) => ({ answer: { ...(u.answer?.id === id ? u.answer : undefined), ...change, id } }));

export const answered = (key: string, id: string) => keepUnsent(key, (u) => ({ answer: u.answer?.id === id ? undefined : u.answer }));

/** The conversation was deleted: what was written for it goes too, its uploaded files with it. */
export function dropUnsent(key: string, discard: (a: Attachment) => void) {
  const { files } = unsentOf(key);
  takeOut(key, files);
  for (const f of files) if (f.att) discard(f.att);
  kept.delete(key);
  readers.forEach((f) => f());
}
