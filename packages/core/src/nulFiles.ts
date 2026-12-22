import * as fs from 'node:fs';
import * as path from 'node:path';

/*
 * Windows only: a file really called `nul`. An agent that throws output away as in cmd (`2>nul`) but in Git Bash makes
 * one. The name is reserved, so git cannot read the file (`git add -A` fails) nor remove a folder that holds one. On
 * every other system it is a name like any other, maybe the user's own file: nothing here looks for it there.
 */

/** Whether a path is such a file's (in any folder, in any case). */
export const isNulFile = (file: string, platform: string = process.platform): boolean => platform === 'win32' && /(^|[\\/])nul$/i.test(file);

/** Delete one. The `\\?\` form of its path names the file, not the device. False when it is still there (held open). */
export function deleteNulFile(file: string): boolean {
  try {
    fs.unlinkSync(path.toNamespacedPath(file));
    return true;
  } catch {
    return false;
  }
}

/** Delete every one under `root`, in ignored folders too. Links are not followed: what they lead to is not under it. */
export async function deleteNulFiles(root: string, platform: string = process.platform): Promise<void> {
  if (platform !== 'win32') return;
  for (const e of await fs.promises.readdir(root, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(root, e.name);
    if (e.isDirectory() && e.name !== '.git') await deleteNulFiles(p, platform);
    else if (e.isFile() && isNulFile(e.name, platform)) deleteNulFile(p);
  }
}
