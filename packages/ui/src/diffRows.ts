/** One row of a shown difference: a line with its number, a place where unchanged lines were left out, or git's remark that the last line has no line end. */
export interface DiffRow {
  kind: 'add' | 'del' | 'same' | 'gap' | 'noeol';
  /** Its line in the new file; for a removed line, in the old one. */
  n?: number;
  text: string;
}

/** The rows of a unified diff's hunks (FileChange.diff). */
export function diffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let before = 0;
  let after = 0;
  for (const l of diff.split('\n')) {
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (at) {
      if (rows.length || Number(at[1]) > 1) rows.push({ kind: 'gap', text: '' });
      [before, after] = [Number(at[1]), Number(at[2])];
    } else if (l[0] === '+') rows.push({ kind: 'add', n: after++, text: l.slice(1) });
    else if (l[0] === '-') rows.push({ kind: 'del', n: before++, text: l.slice(1) });
    else if (l[0] === '\\') rows.push({ kind: 'noeol', text: '' });
    else {
      before++;
      rows.push({ kind: 'same', n: after++, text: l.slice(1) });
    }
  }
  return rows;
}
