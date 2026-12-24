// AIR-995. Preload for a test file that is run on its own: `npm run test:one -- tests/x.mjs` (= `node --import ./tests/tmp-scope.mjs tests/x.mjs`). It gives the file a
// private temporary root, so the directories its helpers and tools create through os.tmpdir() do not outlive a passing run (a plain import of this module works the same).
//
//  - Under the runner (scripts/run-tests.mjs sets IPTV_TEST_RUN_ROOT) this does nothing: the runner owns one `iptv-run-*` root per run and deletes it (AIR-583).
//  - Otherwise it creates `iptv-direct-XXXXXX` in the OS temp directory (mode 0700) and points TMPDIR, TMP and TEMP at it (os.tmpdir() reads TMPDIR on every call,
//    and child processes inherit it). IPTV_TEST_RUN_ROOT is deliberately left unset, so the shared caches keep their private-directory fallback (tests/schema-template.mjs).
//  - The root is deleted on a passing exit and on SIGINT/SIGTERM (the signal is then re-raised). After a failing exit it is kept as evidence and its path is
//    printed to stderr; delete it by hand. SIGKILL and a crash cannot be handled. IPTV_TEST_KEEP_TMP=1 keeps it on a pass as well.
// It never globs and never touches a directory it did not create. It must be the FIRST import of a test file: imports run in order, and a later import may call os.tmpdir() at load time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function directRootOf(env = process.env) { return env.IPTV_TEST_DIRECT_ROOT || null; }

function install() {
  if (process.env.IPTV_TEST_RUN_ROOT || process.env.IPTV_TEST_DIRECT_ROOT) return;
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'iptv-direct-'));
  process.env.IPTV_TEST_DIRECT_ROOT = root;
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = root;
  const owner = process.pid;
  const clean = () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best effort */ } };
  process.on('exit', code => {
    if (process.pid !== owner) return;
    if (code !== 0 && code !== undefined) { try { process.stderr.write(`tmp-scope: run failed; temporary root kept for inspection: ${root}\n`); } catch { /* ignore */ } return; }
    if (process.env.IPTV_TEST_KEEP_TMP !== '1') clean();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { clean(); process.kill(process.pid, signal); });
  }
}
install();
