import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Bookmark, ChevronDown, ListChecks, SearchCheck, Settings2, UserPen, type LucideIcon } from 'lucide-react';
import { Ico } from '../icons';
import type { ProviderInfo, RoleConfig, StageConfig, WorkflowConfig, WorkflowPreset } from '../../../core/src/types';
import { flowInUse, ownLeft, pickFlow, STANDARD_ROUNDS, type FlowPick, type Setup } from '../../../core/src/flowMode';
import { hub } from '../api';
import { useT, type T } from '../i18n';
import { cx, providerName } from '../util';
import { useMenuKeys } from './RunTools';
import { FullAccessConfirm, permissionLabel, useOpensDown } from './Safety';

type Settings = Omit<WorkflowConfig, 'goal' | 'title'>;

/** A reviewer from another provider than the implementer when there is one (for a layout that had no reviewer). */
function otherReviewer(d: Settings, providers: ProviderInfo[]): RoleConfig | undefined {
  const ready = providers.filter((p) => p.installed && p.auth.state === 'logged_in').map((p) => p.spec.id);
  const id = ready.find((x) => x !== d.implement.author.provider);
  return id ? { provider: id } : undefined;
}

/** How many agents work in a setup, one after the other (a separate verifier and the sub-agents not counted). */
export const roleCount = (c: Pick<Settings, 'plan' | 'implement' | 'review'>): number => (c.review ? 1 : [c.plan, c.implement].reduce((n, s) => n + (s.enabled ? (s.reviewer ? 2 : 1) : 0), 0));

/** The presets the user saved, read again each time `again` changes (they are saved and deleted in the settings window). */
export function usePresets(again?: unknown) {
  const [presets, setPresets] = useState<WorkflowPreset[]>();
  useEffect(() => {
    hub.call<WorkflowPreset[]>('presets.list').then(setPresets).catch(() => undefined);
  }, [again]);
  return [presets, setPresets] as const;
}

/**
 * Picking a flow, one way for the menu and the settings window: `onChange` gets the settings after it and, when the
 * user's own setup is left for another flow, that setup, to be kept for coming back. Whole-computer access a preset
 * brings asks first, as it does in the permission list. Returns the picker and the dialog to render.
 */
export function useFlowPick(draft: Settings, before: Setup | undefined, providers: ProviderInfo[], onChange: (d: Settings, own?: Settings) => void) {
  const [asking, setAsking] = useState<() => void>();
  const pick = (choice: FlowPick) => {
    const next = pickFlow(draft, choice, { before, reviewer: otherReviewer(draft, providers) });
    const go = () => onChange(next, ownLeft(draft, choice));
    if (next.permission === 'full' && draft.permission !== 'full') setAsking(() => go);
    else go();
  };
  const dialog = asking ? (
    <FullAccessConfirm
      onCancel={() => setAsking(undefined)}
      onConfirm={() => {
        setAsking(undefined);
        asking();
      }}
    />
  ) : null;
  return { pick, dialog };
}

interface Entry {
  pick: FlowPick;
  label: string;
  hint: string;
  icon: LucideIcon;
  on: boolean;
}

/**
 * Who works in a setup, in words: how many, then each stage's author and reviewer (or that they are assigned
 * automatically), and who verifies the goal when that is on.
 */
function whoWorks(t: T, c: Setup | Settings, providers: ProviderInfo[]): string {
  const name = (r: RoleConfig) => providerName(providers, r.provider);
  const stage = (label: string, s: StageConfig) => (s.enabled ? `${label}${t('：', ': ')}${name(s.author)}${s.reviewer ? t(`，審查 ${name(s.reviewer)}`, `, reviewed by ${name(s.reviewer)}`) : ''}` : '');
  const n = roleCount(c);
  const auto = c.assignment?.mode === 'auto';
  const verifier = c.verify?.by === 'planner' ? (c.plan.enabled ? c.plan : c.implement).author : c.verify?.verifier;
  return [
    `${t(`${n} 個角色`, n > 1 ? `${n} roles` : '1 role')}${auto ? t('，自動指派', ', assigned automatically') : ''}`,
    [...(auto ? [] : [stage(t('計畫', 'Plan'), c.plan), stage(t('實作', 'Build'), c.implement)]), c.verify?.enabled ? `${t('目標驗收', 'Goal verification')}${!auto && verifier ? `${t('：', ': ')}${name(verifier)}` : ''}` : ''].filter(Boolean).join(t('；', '; ')),
  ]
    .filter(Boolean)
    .join(t('。', '. '));
}

/**
 * The menu's entries, the one in use marked: the user's own setup (「原本的設定」 while another flow is on and that setup
 * is remembered), the two flow modes, the saved presets. One that also changes the permission or the isolation says so.
 */
export function flowEntries(t: T, draft: Settings, before: Setup | undefined, presets: WorkflowPreset[], providers: ProviderInfo[], running?: 'build' | 'review'): Entry[] {
  const inUse = flowInUse(draft, presets);
  // (A preset deleted while it is in use is not the user's own setup either.)
  const back = (inUse !== 'custom' || !!draft.preset) && !!before;
  const level = (c: Setup | Settings) => c.permission ?? 'auto';
  const setup = (pick: FlowPick) => {
    const next = pickFlow(draft, pick, { before: back ? before : undefined });
    const apart = next.isolation === 'worktree';
    return [
      whoWorks(t, next, providers),
      level(next) !== level(draft) && t(`權限改成「${permissionLabel(t, level(next))}」`, `permission becomes "${permissionLabel(t, level(next))}"`),
      // (A workflow at work keeps the one it started with.)
      apart !== (draft.isolation === 'worktree') && (running ? t('下一則訊息起', 'from the next message on, ') : '') + (apart ? t('改用隔離模式', 'turns isolation on') : t('不用隔離模式', 'turns isolation off')),
    ]
      .filter(Boolean)
      .join(t('；', '; '));
  };
  return [
    { pick: 'custom', label: back ? t('原本的設定', 'Your own setup') : t('自訂', 'Custom'), hint: setup('custom'), icon: UserPen, on: inUse === 'custom' && !back },
    {
      pick: 'standard',
      label: t('標準', 'Standard'),
      hint: t(`2 個角色。沒有計畫階段，實作後由一位審查者審查，最多 ${STANDARD_ROUNDS} 輪；不做目標驗收、不開子 agent`, `2 roles. No planning stage; one reviewer after the build, at most ${STANDARD_ROUNDS} rounds; no goal verification, no sub-agents`),
      icon: ListChecks,
      on: inUse === 'standard',
    },
    {
      pick: 'review',
      label: t('獨立審查', 'Review only'),
      hint: running === 'build'
        ? t('1 個角色。下一則訊息起只審查、不實作；目前的工作流不受影響', '1 role. From the next message on only a review, no implementation; the workflow at work is not affected')
        : t('1 個角色。只審查、不實作；沒有指定提交時，審查工作資料夾目前的內容', '1 role. Only a review, no implementation; of the working folder as it is unless a commit is named'),
      icon: SearchCheck,
      on: inUse === 'review',
    },
    ...presets.map((p): Entry => ({ pick: p, label: p.name, hint: setup(p), icon: Bookmark, on: inUse === p.id })),
  ];
}

/** How far a menu that would run past the page's right edge (a narrow window, VS Code's side bar) moves left to fit. */
export function useFitsRight(open: boolean, menu: RefObject<HTMLElement | null>, again?: unknown): number {
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    if (!open || !menu.current) return setShift(0);
    const r = menu.current.getBoundingClientRect();
    const over = r.right + shift - (document.documentElement.clientWidth - 8);
    setShift(over > 0 ? Math.min(over, r.left + shift - 8) : 0);
  }, [open, again]); // eslint-disable-line react-hooks/exhaustive-deps
  return shift;
}

/**
 * The workflow control beside the message box: what it shows is the caller's; pressed, it opens the flows to pick from,
 * like the permission list beside it, and the settings window as the last entry. Without `onChange` it opens that
 * window directly.
 */
export function FlowButton({ className, title, label, draft, from = draft, before, providers, running, onChange, onOpen, children }: { className?: string; title: string; label: string; draft: Settings; from?: Settings; before?: Setup; providers: ProviderInfo[]; running?: 'build' | 'review'; onChange?: (d: Settings, own?: Settings) => void; onOpen: () => void; children: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const note = useId();
  const [presets] = usePresets(open);
  const { pick, dialog } = useFlowPick(from, before, providers, (d, own) => onChange?.(d, own));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  useMenuKeys(open, list, btn, () => setOpen(false));
  const { down, room } = useOpensDown(open, list, presets?.length);
  const shift = useFitsRight(open, list);
  // Back on the button first: the window opened from here gives the focus back to it when it closes.
  const done = (then: () => void) => {
    setOpen(false);
    btn.current?.focus();
    then();
  };
  const entries = open ? flowEntries(t, draft, before, presets ?? [], providers, running) : [];
  return (
    <span className="perm-wrap flow-wrap" ref={ref}>
      <button ref={btn} type="button" className={cx('wf-ctl wf-btn', className)} title={title} aria-label={label} aria-haspopup={onChange ? 'menu' : 'dialog'} aria-expanded={onChange ? open : undefined} onClick={() => (onChange ? setOpen(!open) : onOpen())}>
        {children}
        {onChange && <Ico i={ChevronDown} size={14} className="wf-chev" />}
      </button>
      {open && (
        <div className={cx('perm-menu flow-menu', down && 'down')} role="menu" aria-label={t('流程', 'Flow')} aria-describedby={running ? note : undefined} ref={list} style={{ left: shift ? -shift : undefined, maxHeight: room && `min(60vh, 480px, ${room})` }}>
          {running && (
            <div id={note} role="none" className="flow-note">
              {running === 'review' ? t('審查還沒結束：換流程從下一則訊息起生效', 'The review is not over: another flow applies from the next message') : t('工作流還沒結束：從下一個開始的 agent 起生效', 'The workflow is not over: applies from the next agent that starts')}
            </div>
          )}
          <div role="group" className="flow-list">
            {/* The one in use changes nothing; a preset can be picked again, for its settings that were changed since. */}
            {entries.map((e) => (
              <button key={typeof e.pick === 'string' ? e.pick : e.pick.id} type="button" role="menuitemradio" tabIndex={-1} aria-checked={e.on} className={cx('perm-item', e.on && 'on')} onClick={() => done(() => (e.on && typeof e.pick === 'string') || pick(e.pick))}>
                <Ico i={e.icon} size={16} className="perm-item-icon" />
                <span>
                  <span className="perm-item-title">{e.label}</span>
                  <span className="perm-item-hint">{e.hint}</span>
                </span>
              </button>
            ))}
          </div>
          <div role="separator" className="menu-sep" />
          <button type="button" role="menuitem" tabIndex={-1} className="perm-item" onClick={() => done(onOpen)}>
            <Ico i={Settings2} size={16} className="perm-item-icon" />
            <span className="perm-item-title">{t('完整設定…', 'All settings…')}</span>
          </button>
        </div>
      )}
      {dialog}
    </span>
  );
}
