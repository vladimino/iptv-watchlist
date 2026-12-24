// AIR-995. A temporary directory that the creator removes itself: `scratchDir('iptv-x-')` is fs.mkdtempSync under os.tmpdir() that is deleted when the process
// exits with code 0. After a failing exit it is kept as evidence (its path is printed once to stderr). It removes only directories it created. Used by the shared
// test helpers that used to leave their database directory behind (see docs/process/testing-guidance.md, Temporary directories).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const made = new Set();
let hooked = false;
export function scratchDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(dir);
  if (!hooked) {
    hooked = true;
    process.on('exit', code => {
      if (code !== 0 && code !== undefined) { try { process.stderr.write(`scratch-dir: run failed; kept for inspection: ${[...made].join(' ')}\n`); } catch { /* ignore */ } return; }
      if (process.env.IPTV_TEST_KEEP_TMP === '1') return;
      for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ } }
    });
  }
  return dir;
}
export const scratchDirCount = () => made.size;
