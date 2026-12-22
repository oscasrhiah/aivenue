import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunHost } from './types';

/*
 * A hub's temporary files: the MCP configuration a CLI is started with (it holds the user's keys in plain text; the
 * runner deletes each when its CLI ends) and the folders of connectivity tests. The app and VS Code each have a folder of
 * their own, for this user only: one that starts must not take away what the other's CLIs are about to read.
 */

/** Delete these, now: what cannot be deleted (in use, on Windows) must not keep the rest. The next start tries again. */
function drop(files: string[]) {
  for (const f of files) {
    try {
      fs.rmSync(f, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // left
    }
  }
}

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
};

/** Empty a hub's folder before the call returns: the VS Code service ends right after its hub closed. */
export const emptyTmp = (dir: string) => drop(list(dir));

/** As a hub starts: what an earlier one of its side left (it crashed) goes. Only one hub per side runs, so nothing there is in use. */
export function openTmp(dataDir: string, side: RunHost): string {
  const dir = path.join(dataDir, `tmp-${side}`);
  emptyTmp(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Versions before this one put them in one folder for both sides: a version still open may use a new one, so only old
  // ones go. (The Playwright server's output is there too, and stays.)
  const old = (f: string) => {
    try {
      return fs.statSync(f).mtimeMs < Date.now() - 86400000;
    } catch {
      return false;
    }
  };
  drop(list(path.join(dataDir, 'tmp')).filter((f) => /^(mcp|test)-/.test(path.basename(f)) && old(f)));
  return dir;
}
