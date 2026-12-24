import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handleArtifactRequest } from './artifact-http.mjs';

test('unversioned links to a draft resolve the committed bundle even after same-path edits, reverts and tampering', async t => {
  const root = mkdtempSync(join(tmpdir(), 'draft-http-')), workspace = join(root, 'workspace'), stateDir = join(root, 'state');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(stateDir);
  mkdirSync(workspace);
  const assignmentId = 'producer', ticketId = 'ticket', path = 'draft.txt';
  const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'));
  db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO ticket VALUES (?,?)').run(ticketId, JSON.stringify({ execution: { directory: workspace }, assignments: [{ id: assignmentId }] }));
  db.close();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const versions = ['first', 'second'].map(text => {
    const version = { path, sha256: hash(text), size: text.length, bundle: hash('bundle-' + text) };
    const location = join(stateDir, 'task-artifact-versions', hash(ticketId), hash(assignmentId), version.sha256);
    mkdirSync(location, { recursive: true });
    writeFileSync(join(location, path), text);
    return { path, assignmentId, version };
  });
  const publish = currentBundle => writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify({
    version: 1, tasks: { ticket: { workspace, versions, artifacts: [{ path }], currentBundle } },
  }));
  writeFileSync(join(workspace, path), 'Unreported replacement');
  const read = async () => {
    const url = '/api/system/department/artifacts/ticket/draft.txt';
    let bytes;
    const served = await handleArtifactRequest({ path: url, req: { method: 'GET', url },
      res: { writeHead(status) { assert.equal(status, 200); }, end(value) { bytes = value; } },
      system: { manager: { instance: () => ({ config: { workspace, stateDir } }) } } });
    assert.equal(served, true);
    return bytes.toString();
  };
  publish(undefined);
  assert.equal(await read(), 'second');
  publish({ assignmentId, bundle: versions[0].version.bundle });
  assert.equal(await read(), 'first');
  publish({ assignmentId: 'another', bundle: versions[0].version.bundle });
  await assert.rejects(read, { status: 404 });
});
