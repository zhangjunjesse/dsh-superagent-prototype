import assert from 'node:assert/strict';
import { realpathSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDocumentWrite } from './native-host.mjs';

test('document writes accept task documents and reject repositories, links, programs and forged verification files', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sj-document-writes-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const task = join(root, 'task');
  mkdirSync(task);
  const other = join(root, 'README.md');
  writeFileSync(other, 'private');
  linkSync(other, join(task, 'copy.md'));
  symlinkSync(root, join(task, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const path of ['../README.md', other, 'repo/a.md', 'REPOS/client/a.md', '.git/a.md', 'verification/qa.json',
    'Verification/quality.md', 'nested/verification/result.md', 'build.sh', 'app.ts', 'copy.md', 'redirect/README.md',
    'redirect/not-created.md', 'redirect/missing/new.md', 'verification/../../README.md']) {
    assert.throws(() => checkDocumentWrite(task, path), undefined, path);
  }
  for (const path of ['requirements-spec.md', 'docs/acceptance-checklist.md', 'execution-plan-risks-recovery.md'])
    assert.equal(checkDocumentWrite(task, path), path);
});
