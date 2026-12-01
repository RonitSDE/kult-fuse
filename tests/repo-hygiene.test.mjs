import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// A tracked symlink ships the build machine's path in every archive (it happened once with the
// lifecycle simulation's local PREDICT checkout). Skipped outside a git checkout.
test('no symlinks are tracked in git', { skip: !fs.existsSync(new URL('../.git', import.meta.url)) }, () => {
  const out = execFileSync('git', ['ls-files', '-s'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  const links = out.split('\n').filter(l => l.startsWith('120000 ')).map(l => l.split('\t')[1]);
  assert.deepEqual(links, []);
});
