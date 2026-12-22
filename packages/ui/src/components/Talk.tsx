import { useState } from 'react';
import { CornerDownRight, MessageSquare } from 'lucide-react';
import { Ico } from '../icons';
import type { AgentMessage, WorkflowRun } from '../../../core/src/types';
import { useT } from '../i18n';
import { talkHead, talkState } from '../timeline';
import { cx, fullTime } from '../util';
import { useOpened } from './Transcript';

/**
 * What agents said to each other (send_message), oldest first, one line each: who to whom, then the text; a click opens
 * the whole of it. One that got no answer, or that its receiver never read, says so.
 */
export function Talk({ run, messages, limit = 6 }: { run: WorkflowRun; messages: AgentMessage[]; limit?: number }) {
  const t = useT();
  const opened = useOpened();
  const [all, setAll] = useState(false);
  if (!messages.length) return null;
  const shown = all ? messages : messages.slice(-limit);
  const earlier = messages.length - shown.length;
  return (
    <div className="talk">
      {earlier > 0 && (
        <button type="button" className="link small" onClick={() => setAll(true)}>
          {t(`顯示較早的 ${earlier} 則`, `Show ${earlier} earlier`)}
        </button>
      )}
      {shown.map((m) => {
        const open = opened.has(m.id);
        const state = talkState(t, run, m);
        return (
          <div key={m.id} className={cx('note-line', open && 'open')}>
            <button type="button" className="note-toggle" aria-expanded={open} title={fullTime(m.ts)} onClick={() => opened.toggle(m.id)}>
              <Ico i={m.replyTo ? CornerDownRight : MessageSquare} size={14} className="note-pin" />
              <span className="talk-who">{talkHead(t, run, m)}</span>
              <span className="note-text">{m.text}</span>
            </button>
            {state && <span className={cx('state-word', state.cls)}>{state.label}</span>}
          </div>
        );
      })}
    </div>
  );
}
