// Fixture for scripts/test-runner.mjs: a test that is still running when the run is stopped, or (AIVENUE_FIXTURE=program)
// one that ends and leaves a program running in its folder. AIVENUE_FIXTURE_OUT gets the PID of what still runs.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from '../test-shard.mjs';

test('is running, or leaves something running', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-left-'));
  const say = (pid) => fs.writeFileSync(process.env.AIVENUE_FIXTURE_OUT, String(pid));
  if (process.env.AIVENUE_FIXTURE === 'program') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd, detached: true, stdio: 'ignore' });
    child.unref();
    return say(child.pid);
  }
  say(process.pid);
  await new Promise((r) => setTimeout(r, 60000));
});
