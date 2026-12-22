/**
 * Whether a process has ended, waited for at most `ms`: one that was just told to end can still be there for a moment,
 * longer on a busy computer. (EPERM: it is there and belongs to someone else.)
 */
export async function gone(pid, ms = 5000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code !== 'EPERM') return true;
    }
    if (Date.now() > end) return false;
  }
}
