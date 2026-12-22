/** Waits until `fn` gives something true, for at most `ms` (a slow computer needs longer, not another test); gives back what it gave last. */
export async function until(fn, ms = 10000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 25))) {
    const v = await fn();
    if (v || Date.now() > end) return v;
  }
}

/**
 * Whether a process has ended, waited for: one that was just told to end can still be there for a moment, longer on a
 * busy computer. (EPERM: it is there and belongs to someone else.)
 */
export const gone = (pid, ms = 5000) =>
  until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return e.code !== 'EPERM';
    }
  }, ms);
