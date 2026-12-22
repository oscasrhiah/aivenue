// Fixture for scripts/test-runner.mjs: both tests leave a folder in the temporary folder, and one fails. The runner gives
// its tests a temporary folder of their own and removes it with all that is in it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from '../test-shard.mjs';

const leave = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivenue-left-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  console.log(`left ${dir}`);
};
test('leaves a folder', leave);
test('leaves a folder and fails', () => {
  leave();
  throw new Error('on purpose');
});
