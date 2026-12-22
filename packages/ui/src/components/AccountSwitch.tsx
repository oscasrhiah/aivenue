import { useEffect, useRef, useState } from 'react';
import type { ProviderInfo, ProviderUsage } from '../../../core/src/types';
import { useUsage } from '../api';
import { useT } from '../i18n';
import { lowQuotas, quotaText, RECENT_LIMIT, windowsNow } from '../quota';
import { cx, providerName } from '../util';
import { ChevronDown, TriangleAlert } from 'lucide-react';
import { Ico } from '../icons';
import { useMenuKeys } from './RunTools';

/** An extra account's id is `<tool>~<slug>`: the tool it belongs to. */
const toolOf = (id: string) => id.split('~')[0];

/**
 * Under the message box: an account the next message would use has nearly no quota left. One quiet line, the worst
 * first, the rest in its tooltip; it stops nothing, and opens the workflow settings, where another one can be picked.
 */
export function QuotaLine({ ids, providers, onOpen }: { ids: string[]; providers: ProviderInfo[]; onOpen: () => void }) {
  const t = useT();
  const usage = useUsage();
  // The page may stay open past a reset: that window then no longer counts.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  const { lines, accounts } = lowQuotas(t, ids, providers, usage);
  if (!lines.length) return null;
  const more = accounts - 1;
  return (
    <button type="button" className="quota-line" title={[...lines, t('按一下開啟工作流設定', 'Click to open the workflow settings')].join('\n')} onClick={onOpen}>
      <Ico i={TriangleAlert} size={14} />
      <span>
        {lines[0]}
        {more > 0 && t(`；另有 ${more} 個帳號也快用完`, `; ${more} other account${more > 1 ? 's' : ''} nearly used up too`)}
      </span>
    </button>
  );
}

/** What is left of an account's plan quota: the tightest time window, or a recent limit hit. */
export function remaining(u: ProviderUsage | undefined): { pct?: number; full: boolean } {
  const windows = windowsNow(u).filter((w) => w.minutes > 0);
  const pct = windows.length ? Math.max(0, Math.round(100 - Math.max(...windows.map((w) => w.usedPercent)))) : undefined;
  const hit = !!u?.limitHit && Date.now() - u.limitHit.at < RECENT_LIMIT;
  return { pct, full: !!u?.official?.limitReached || pct === 0 || (pct === undefined && hit) };
}

export type SwitchOption = { id: string; label: string };

/**
 * The "use … instead" options of a decision, one button per tool with what is left of its 5-hour, weekly… quotas.
 * A tool with several signed-in accounts gets one button that opens the menu of its accounts, each with its quotas.
 */
export function SwitchChoices({ options, providers, usage, onChoose, disabled, first }: { options: SwitchOption[]; providers: ProviderInfo[]; usage: ProviderUsage[]; onChoose: (id: string) => void; disabled?: boolean; first?: boolean }) {
  const groups = new Map<string, SwitchOption[]>();
  for (const o of options) {
    const tool = toolOf(o.id.slice(7));
    groups.set(tool, [...(groups.get(tool) ?? []), o]);
  }
  return (
    <>
      {[...groups.entries()].map(([tool, list], i) => (
        <SwitchGroup key={tool} tool={tool} list={list} providers={providers} usage={usage} onChoose={onChoose} disabled={disabled} primary={first && i === 0} />
      ))}
    </>
  );
}

function SwitchGroup({ tool, list, providers, usage, onChoose, disabled, primary }: { tool: string; list: SwitchOption[]; providers: ProviderInfo[]; usage: ProviderUsage[]; onChoose: (id: string) => void; disabled?: boolean; primary?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // A menu button: the focus goes to the first account, the arrows move, Esc closes it back to the button.
  useMenuKeys(open, menu, btn, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  const usageOf = (o: SwitchOption) => usage.find((u) => u.providerId === o.id.slice(7));
  const name = providerName(providers, tool);
  if (list.length === 1) {
    return (
      <button className={cx('btn', primary && 'primary')} aria-disabled={disabled || undefined} onClick={() => !disabled && onChoose(list[0].id)}>
        {t(`改用 ${name}`, `Use ${name} instead`)}
        <span className="switch-left"> — {quotaText(t, usageOf(list[0]))}</span>
      </button>
    );
  }
  // The account with the most left first, one at its limit last.
  const rank = (o: SwitchOption) => {
    const r = remaining(usageOf(o));
    return r.full ? -1 : (r.pct ?? 50);
  };
  const ranked = [...list].sort((a, b) => rank(b) - rank(a));
  const account = (o: SwitchOption) => providers.find((x) => x.spec.id === o.id.slice(7))?.spec.accountName ?? t('主帳號', 'Main account');
  return (
    <span className="switch-prov" ref={ref}>
      <button
        ref={btn}
        className={cx('btn', primary && 'primary')}
        aria-disabled={disabled || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => !disabled && setOpen(!open)}
        onKeyDown={(e) => {
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open && !disabled) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {t(`改用 ${name}`, `Use ${name} instead`)}
        <span className="switch-left"> · {t(`${list.length} 個帳號`, `${list.length} accounts`)}</span> <Ico i={ChevronDown} size={14} />
      </button>
      {open && (
        <div className="menu switch-menu left" role="menu" aria-label={t(`改用 ${name} 的哪個帳號`, `Which ${name} account`)} ref={menu}>
          {ranked.map((o) => (
            <button key={o.id} type="button" role="menuitem" tabIndex={-1} onClick={() => (setOpen(false), btn.current?.focus(), onChoose(o.id))}>
              <span className="grow">
                {name} · {account(o)}<span className="muted"> — {quotaText(t, usageOf(o))}</span>
              </span>
              {remaining(usageOf(o)).full && <span className="pill warn">{t('額度已滿', 'At its limit')}</span>}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
