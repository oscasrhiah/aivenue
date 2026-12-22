/**
 * What is left of an account's plan quota, in words: under the message box when the next message would run into it, in
 * the provider list of a new chat, and where a decision offers another account. The numbers are those the hub read last.
 *
 * Kept free of React so it can be tested (scripts/test-workflow.mjs).
 */
import type { ProviderInfo, ProviderUsage, WorkflowConfig } from '../../core/src/types';
import type { T } from './i18n';
import { msgTime, providerName } from './util';

type QuotaWindow = NonNullable<ProviderUsage['official']>['windows'][number];

/** A limit hit this recent still counts (same as auto assignment). */
export const RECENT_LIMIT = 5 * 3600_000;

/** Less than this left (percent) is said before sending: about where automatic assignment, too, holds an account back. */
const LOW = 10;

/** The quota windows that still hold. One past its reset time has started over since it was read. */
export const windowsNow = (u: ProviderUsage | undefined, now = Date.now()): QuotaWindow[] => (u?.official?.windows ?? []).filter((w) => !w.resetsAt || w.resetsAt > now);

const left = (w: QuotaWindow) => Math.max(0, Math.round(100 - w.usedPercent));

/** A space where Chinese meets a Latin letter or a digit: an account's or a model's own name put into a sentence. */
const spaced = (s: string) => s.replace(/(\p{Script=Han})(?=[A-Za-z0-9])/gu, '$1 ').replace(/([A-Za-z0-9%])(?=\p{Script=Han})/gu, '$1 ');

/** "5 小時", "每週", or the window's own label (a model). */
const windowName = (t: T, w: QuotaWindow) =>
  w.label ??
  (w.minutes === 300
    ? t('5 小時', '5-hour')
    : w.minutes === 10080
      ? t('每週', 'weekly')
      : w.minutes >= 40000 && w.minutes <= 46000
        ? t('每月', 'monthly')
        : w.minutes % 1440 === 0
          ? t(`${w.minutes / 1440} 天`, `${w.minutes / 1440}-day`)
          : t(`${Math.round(w.minutes / 60)} 小時`, `${Math.round(w.minutes / 60)}-hour`));

const leftIn = (t: T, w: QuotaWindow) => t(spaced(`${windowName(t, w)}剩 ${left(w)}%`), `${windowName(t, w)} ${left(w)}% left`);

/** "5 小時剩 80% · 每週剩 50%": every quota window of the account, by its length. */
export function quotaText(t: T, u: ProviderUsage | undefined, now = Date.now()): string {
  const parts = windowsNow(u, now).map((w) => leftIn(t, w));
  if (parts.length) return parts.join(' · ');
  return u?.limitHit && now - u.limitHit.at < RECENT_LIMIT ? t('最近碰到額度上限', 'hit its limit recently') : t('額度無法取得', 'quota unknown');
}

/**
 * What is left of a signed-in account, for a list: its tightest window. That it is unknown is said only where it can
 * normally be read; nothing for an account paid by an API key (its plan's quota is not what it uses) or not read yet.
 */
export function quotaLeft(t: T, p: Pick<ProviderInfo, 'spec' | 'authMode'>, u: ProviderUsage | undefined, now = Date.now()): string {
  if (!u || p.authMode === 'api') return '';
  const tightest = windowsNow(u, now).sort((a, b) => left(a) - left(b) || b.minutes - a.minutes)[0];
  if (tightest) return leftIn(t, tightest);
  return p.spec.quota || (u.limitHit && now - u.limitHit.at < RECENT_LIMIT) ? quotaText(t, u, now) : '';
}

/**
 * Whose quota a message with these settings uses: the providers of the roles that run (`roles`), an advisor asked across
 * vendors, a verifier of its own. (One left to automatic assignment is not known before the message is sent.)
 */
export const quotaUsers = (c: Pick<WorkflowConfig, 'advisor' | 'verify' | 'review'>, roles: string[]): string[] =>
  [...roles, c.advisor?.mode === 'cross' ? c.advisor.provider : undefined, !c.review && c.verify?.enabled && c.verify.by === 'independent' ? c.verify.verifier?.provider : undefined].filter((x): x is string => !!x);

/**
 * The accounts among `ids` with less than a tenth left in some window: a line for each such window, the least left
 * first (of two alike, the one that resets later), and how many accounts they are.
 */
export function lowQuotas(t: T, ids: string[], providers: ProviderInfo[], usage: ProviderUsage[], now = Date.now()): { lines: string[]; accounts: number } {
  const low = [...new Set(ids)]
    .filter((id) => providers.find((p) => p.spec.id === id)?.authMode !== 'api')
    .flatMap((id) => {
      const u = usage.find((x) => x.providerId === id);
      return windowsNow(u, now).filter((w) => left(w) < LOW).map((w) => ({ id, w, readAt: u!.official!.updatedAt }));
    })
    .sort((a, b) => left(a.w) - left(b.w) || (b.w.resetsAt ?? 0) - (a.w.resetsAt ?? 0));
  const line = ({ id, w, readAt }: (typeof low)[number]) => {
    const name = providerName(providers, id);
    const window = w.label ?? t(`${windowName(t, w)}額度`, `${windowName(t, w)} quota`);
    return t(
      `${spaced(`${name}的${window}剩 ${left(w)}%`)}${w.resetsAt ? `，${msgTime(w.resetsAt, now)} 重置` : ''}，${msgTime(readAt, now)} 查詢`,
      `${name}: ${left(w)}% left of the ${window}${w.resetsAt ? `, resets ${msgTime(w.resetsAt, now)}` : ''}, read ${msgTime(readAt, now)}`,
    );
  };
  return { lines: low.map(line), accounts: new Set(low.map((x) => x.id)).size };
}
