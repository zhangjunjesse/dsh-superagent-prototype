import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { candidateFiles, containerArgs, observeVerification, runVerification } from './runner.mjs';

test('uses the original commit, never a working file, replacement, symlink, credentials or parent path', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'verify-tree-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=a@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'server.mjs'), 'original\n');
  writeFileSync(join(repo, 'sample.env'), 'CREDENTIAL=fixture');
  if (process.platform !== 'win32') symlinkSync('sample.env', join(repo, 'link.mjs'));
  git('add', '.'); git('commit', '-qm', 'original');
  const commit = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'server.mjs'), 'changed');
  git('commit', '-qam', 'replacement'); git('replace', commit, 'HEAD');
  const entries = await candidateFiles(repo, commit, ['server.mjs']);
  assert.deepEqual(entries, [['server.mjs', Buffer.from('original\n').toString('base64')]]);
  for (const file of ['.env', 'sample.env', 'link.mjs', '../server.mjs', '', 'missing', '/etc/passwd', 'nested/../file', 'cert.key']) {
    await assert.rejects(candidateFiles(repo, commit, [file]));
  }
  await assert.rejects(candidateFiles(repo, commit, ['server.mjs', 'server.mjs']));
  await assert.rejects(candidateFiles(repo, 'HEAD', ['server.mjs']));
  await assert.rejects(candidateFiles(repo, commit.slice(0, 10), ['server.mjs']));
});

test('isolates application and browser clients without mounts, shell expansion or a mutable image tag', () => {
  for (const [module, network] of [['app', 'none'], ['observer', 'container:sj-app-example']]) {
    const args = containerArgs('example', 'sha256:' + 'a'.repeat(64), network, module);
    assert.equal(args[args.indexOf('--network') + 1], network);
    assert.equal(args[args.indexOf('--user') + 1], '65534:65534');
    for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pull=never', '--log-driver=none']) {
      assert.ok(args.includes(flag));
    }
    assert.equal(args.some(flag => ['--privileged', '--volume', '-v', '--mount', '--publish', '-p'].includes(flag)), false);
    assert.equal(args.at(-1).includes('--no-sandbox'), false);
  }
  assert.throws(() => containerArgs('example', 'moving:latest', 'none', 'app'));
});

const stepId = 'step-1', requestRef = 'a'.repeat(64), responseRef = 'b'.repeat(64);
const scenario = { expected: 'state verified' }, model = 'test-model';
const stamp = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const results = [{ id: 'one' }, { id: 'two' }];
const start = { event: 'request', stepId, requestRef };
const first = { event: 'provider', stepId, body: { model }, round: 1 };
const second = { ...first, round: 2 };
const finish = { event: 'verified', stepId, observed: scenario.expected, requestRef, responseRef, consumed: results.map(stamp) };
const attempt = (frames, forward = ({ round }) => results[round - 1], signal = new AbortController().signal) =>
  observeVerification({ stepId, scenario, model, forward, signal, reply() {},
    stream: Readable.from(frames.map(entry => Buffer.from(JSON.stringify(entry) + '\n'))) });

test('the observer must match the current browser exchange and every real reply in its original order', async () => {
  const sent = [];
  const proof = await attempt([start, first, second, finish], input => { sent.push(input); return results[input.round - 1]; });
  assert.deepEqual(proof, { stepId, requestRef, responseRef, rounds: 2, observed: scenario.expected, verified: true });
  assert.deepEqual(sent, [first, second].map(({ stepId, body, round }) => ({ stepId, body, round })));
  for (const transcript of [
    [], [start, finish], [first, finish], [start, first, first], [start, second], [start, first, second],
    [start, first, finish], [start, first, second, finish, finish], [start, first, second, { ...finish, consumed: [...results].reverse().map(stamp) }],
    [start, first, second, { ...finish, consumed: [stamp({ id: 'fixture' }), stamp({ id: 'two' })] }],
    [start, first, second, { ...finish, stepId: 'wrong' }], [start, first, second, { ...finish, requestRef: responseRef }],
    [start, first, second, { ...finish, observed: 'different outcome' }],
    [start, first, second, { ...finish, responseRef: 'raw message' }],
  ]) await assert.rejects(attempt(transcript));
});

test('denies wrong models, mismatched browser events and cancellations before forwarding', async () => {
  let hits = 0;
  const forward = () => { hits++; };
  await assert.rejects(attempt([start, { ...first, body: { model: 'other' } }], forward));
  await assert.rejects(attempt([start, { ...first, stepId: 'wrong' }], forward));
  await assert.rejects(attempt([start, { ...first, body: { model, stream: true } }], forward));
  await assert.rejects(attempt([start, first], forward, AbortSignal.abort()));
  await assert.rejects(runVerification({ acceptanceId: 'invalid', scenario: { id: 'other' }, forward }));
  assert.equal(hits, 0);
});

test('an observer deadline interrupts host preflight before model dispatch', async () => {
  const deadline = new AbortController();
  const stop = AbortSignal.any([new AbortController().signal, deadline.signal]);
  const timeout = new DOMException('Test verification deadline', 'TimeoutError');
  let attempts = 0, sent = 0;
  const pending = attempt([start, first, second, finish], async (input, signal) => {
    attempts++;
    assert.equal(signal, stop);
    await Promise.resolve().then(() => deadline.abort(timeout));
    signal.throwIfAborted();
    sent++;
    return results[input.round - 1];
  }, stop);
  await assert.rejects(pending, error => error === timeout);
  assert.equal(attempts, 1);
  assert.equal(sent, 0);
});

test('the trusted observer adapter requires matching browser, provider and persisted business data', async t => {
  const { copyFileSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const directory = mkdtempSync(join(tmpdir(), 'verification-observer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'scenarios.mjs');
  copyFileSync(new URL('./runner-scenarios.mjs', import.meta.url), file);
  const messages = [{ role: 'user', content: 'fixture' }];
  const plan = { step: { id: 'example', expected: 'saved' }, path: '/example', request: { text: 'fixture' },
    messages, output: ['result'], receipt: ['receipt'], confirm: [], rendered: '#preview', persisted: '#history', status: '#status' };
  writeFileSync(join(directory, 'cases.json'), JSON.stringify([plan]));
  const { default: { example } } = await import(pathToFileURL(file).href);
  const response = { receipt: 'first', result: 'generated output' };
  const transcript = [{ body: { messages }, response: { id: 'first' } }];
  assert.ok(example.match({ path: plan.path, body: plan.request }));
  assert.equal(example.match({ path: plan.path, body: { ...plan.request, extra: 'unapproved' } }), false);
  assert.ok(example.approve({ body: { messages } }));
  assert.equal(example.approve({ body: { messages, tools: [] } }), false);
  assert.equal(example.consumed(response), response.result);
  assert.ok(example.trace({ response, transcript }));
  assert.equal(example.trace({ response: { ...response, receipt: 'prior-job' }, transcript }), false);
  let saved = response.result, reloaded = false;
  const page = {
    async waitForFunction(fn, options, selector, value) { assert.equal(value, response.result); },
    async reload() { reloaded = true; },
    async waitForSelector(selector) {
      assert.ok(reloaded);
      return { evaluate: fn => fn({ innerText: selector === '#history' ? saved : 'saved' }) };
    },
  };
  assert.equal(await example.verify({ page, response }), 'saved');
  saved = 'mock output';
  await assert.rejects(example.verify({ page, response }), /not persisted/);
});
