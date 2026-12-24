import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../store.mjs';
import { GlobalCredentials } from '../dsh/credentials.mjs';
import { available, nativeFixture } from './native-host-fixture.mjs';
import { credentialReferences } from './credential-execution.mjs';

const skip = !available || process.platform === 'win32';
const key = () => randomBytes(32).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
function vault(t) {
  const db = new Store(':memory:');
  t.after(() => db.close());
  let value;
  const provider = {
    readRecord: async () => value,
    modifyRecord: async (_, fn) => { value = await fn(value) ?? value; return value; },
  };
  return new GlobalCredentials(db, () => provider);
}
const create = (credentials, value) => credentials.save({ revision: 0, action: 'create', name: 'TEST_KEY', description: '外部测试', value });
const fixture = async (t, credentials, isolatedShell = false) => {
  const f = await nativeFixture(t, { realCapabilities: true, bashCapabilities: true, isolatedShell, inherited: [], local: [],
    allowedTools: ['bash', 'read', 'job_list', 'job_output', 'job_kill'] });
  f.host.credentials = credentials;
  credentials.install(f.ctx);
  await f.ensure();
  return f;
};
const run = (f, command, args) => f.execute('bash', { command, description: 'Run isolated credential test', ...args });
function safe(value, ...secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), 'credential in observable data');
  return text;
}

test('credentials are explicit references and cannot replace startup variables', () => {
  assert.equal(credentialReferences('printf sample'), undefined);
  assert.deepEqual(credentialReferences('# @credentials A=B OTHER\r\nprogram'), [{ target: 'A', name: 'B' }, { target: 'OTHER', name: 'OTHER' }]);
  for (const command of ['# @credentials', '# @credentials FOO\n', '# @credentials A=B=C\nx', '# @credentials A a\nx',
    '# @credentials PATH=X\nx', '# @credentials NODE_OPTIONS=X\nx', '# @credentials DSH_SESSION=X\nx', 'a\n# @credentials B\nc'])
    assert.throws(() => credentialReferences(command));
});

test('installed DSH uses an alias only for one command, without output or spill, including nonzero exits', { skip }, async t => {
  const credentials = vault(t), secret = key();
  await create(credentials, secret);
  const f = await fixture(t, credentials, true);
  const list = await f.execute('jarvis_credentials_list', { query: '测试' });
  assert.equal(list.isError, false, safe(list, secret));
  assert.deepEqual(list.value, { entries: [{ name: 'TEST_KEY', description: '外部测试' }] });
  const cmd = '# @credentials SJ_FIXTURE_TOKEN=TEST_KEY\n' +
    'node -e \'const v=process.env.SJ_FIXTURE_TOKEN;require("fs").writeFileSync("receipt",require("crypto").createHash("sha256").update(v).digest("hex"));console.log(v.repeat(5000));console.error(v.repeat(5000));process.exitCode=7\'';
  const result = await run(f, cmd);
  assert.equal(result.isError, false, safe(result, secret).slice(0, 420));
  assert.equal(result.value.exitCode, 7, safe(result, secret).slice(0, 420));
  assert.equal(readFileSync(join(f.config.workspace, 'receipt'), 'utf8'), hash(secret));
  assert.deepEqual(result.value.stdout, { text: '', truncated: false });
  assert.deepEqual(result.value.stderr, { text: '', truncated: false });
  const next = await run(f, 'test -z "$SJ_FIXTURE_TOKEN" && printf normal');
  assert.equal(next.value.stdout.text, 'normal');
  assert.equal(process.env.SJ_FIXTURE_TOKEN, undefined);
  const missing = await run(f, '# @credentials UNKNOWN\ntouch wrong');
  assert.ok(missing.isError);
  assert.equal(existsSync(join(f.config.workspace, 'wrong')), false);
  await credentials.save({ action: 'create', name: 'UNKNOWN', value: key(), description: '补录', revision: 1 });
  const retry = await run(f, '# @credentials UNKNOWN\ntouch wrong');
  assert.equal(retry.isError, false, safe(retry, secret).slice(0, 420));
  assert.equal(existsSync(join(f.config.workspace, 'wrong')), true);
  safe([f.ctx.agents.get(f.policy().sessionId).session.snapshotEvents(), f.observed, f.toolCalls, f.authorizations], secret);
});


test('background registry, diagnostic reads and replayed model input cannot return credential contents', { skip }, async t => {
  const credentials = vault(t), secret = key();
  await create(credentials, secret);
  const f = await fixture(t, credentials);
  const response = await run(f, '# @credentials TEST_KEY\nprintf "%s" "$TEST_KEY" > debug.txt; printf "%s" "$TEST_KEY"; printf "%s" "$TEST_KEY" >&2', { run_in_background: true });
  assert.equal(response.isError, false, safe(response, secret));
  const job = await f.ctx.jobs.wait(response.value.jobId, 5000, f.policy().sessionId);
  assert.equal(job.status, 'completed', safe(job, secret));
  assert.ok(readFileSync(join(f.config.workspace, 'debug.txt'), 'utf8') === secret);
  const out = await f.execute('job_output', { job_id: response.value.jobId, wait: false });
  assert.equal(out.isError, false, safe(out, secret));
  await credentials.save({ action: 'remove', revision: 1, name: 'TEST_KEY' });
  const file = await f.execute('read', { file_path: join(f.config.workspace, 'debug.txt') });
  assert.match(safe(file, secret), /含受保护的凭据/);
  const attempt = await run(f, 'cat debug.txt');
  assert.match(safe(attempt, secret), /含受保护的凭据/);
  const options = { provider: 'fixture', model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: secret }] }] };
  const prepared = await f.ctx.llm.prepareCall({provider: 'fixture', model: 'fixture'}, new AbortController().signal);
  const chunks = [];
  for await (const chunk of prepared.stream(options)) chunks.push(chunk);
  assert.match(safe(chunks, secret), /JARVIS_CREDENTIAL_PROTECTED/);
  assert.equal(f.modelCalls.length, 0);
  safe([f.ctx.agents.get(f.policy().sessionId).session.snapshotEvents(), f.observed, f.toolCalls, f.authorizations], secret);
  assert.equal(readdirSync(f.config.workspace).filter(name => name === 'debug.txt').length, 1);
});

test('two overlapping commands receive only their own credentials, revocation before spawn prevents execution', {skip}, async t => {
  const credentials = vault(t), first = key(), second = key();
  await create(credentials, first);
  await credentials.save({ action:'create', name:'OTHER_KEY', description:'其他测试', revision:1, value:second });
  const f = await fixture(t, credentials);
  const command = (name, label) => '# @credentials APP_VALUE=' + name + '\n' +
    'test -z "$TEST_KEY$OTHER_KEY" && node -e \'setTimeout(()=>require("fs").writeFileSync("' + label +
    '",require("crypto").createHash("sha256").update(process.env.APP_VALUE).digest("hex")),80)\'';
  const [a,b] = await Promise.all([
    run(f,command('TEST_KEY','first')), run(f,command('OTHER_KEY','second')),
  ]);
  const diagnostic = safe([a,b],first,second);
  assert.ok(a.value?.exitCode === 0 && b.value?.exitCode === 0, diagnostic.slice(0,420));
  assert.equal(readFileSync(join(f.config.workspace,'first'),'utf8'), hash(first));
  assert.equal(readFileSync(join(f.config.workspace,'second'),'utf8'), hash(second));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const shell = f.ctx.get('shell'), executeArgv = shell.executeArgv.bind(shell);
  shell.executeArgv = async (...args) => { entered.resolve(); await release.promise; return executeArgv(...args); };
  const pending = run(f,'# @credentials TEST_KEY\ntouch revoked');
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error('Shell did not reach preparation'); })]);
    await credentials.save({ action:'remove', name:'TEST_KEY', revision:2 });
  } finally { release.resolve(); }
  const result = await pending;
  assert.equal(result.isError, true, safe(result, first, second));
  assert.equal(existsSync(join(f.config.workspace,'revoked')), false);
});

test('PowerShell preset uses the mapped value but returns no credential text', {skip: !available,timeout:30000}, async t => {
  const credentials = vault(t), secret = key();
  await create(credentials, secret);
  const f = await nativeFixture(t,{realCapabilities:true,isolatedShell:true,inherited:[],local:[],allowedTools:['pwsh','job_output']});
  f.host.credentials = credentials;
  credentials.install(f.ctx);
  await f.ensure();
  const result = await f.execute('pwsh',{description:'Run an isolated PowerShell command', command:
    '# @credentials APP_VALUE=TEST_KEY\nif ($env:APP_VALUE.Length -ne 64) {exit 7}\n[IO.File]::WriteAllText((Join-Path $PWD receipt), "ran"); Write-Output $env:APP_VALUE'});
  assert.equal(result.isError, false, safe(result,secret).slice(0,420));
  if (result.value.kind === 'promoted') {
    const job = await f.ctx.jobs.wait(result.value.jobId,15000,f.policy().sessionId);
    assert.equal(job.status,'completed',safe(job,secret));
    assert.match(safe(job,secret), /exit code: 0/);
    const output = await f.execute('job_output',{job_id:result.value.jobId,wait:false});
    assert.equal(output.isError,false,safe(output,secret));
  } else {
    assert.equal(result.value.exitCode,0,safe(result,secret).slice(0,420));
    assert.equal(result.value.stdout.text,'');
  }
  assert.equal(readFileSync(join(f.config.workspace,'receipt'),'utf8'),'ran');
});


test('installed DSH read blocks split, short CRLF credentials and still returns a clean application report', { skip }, async t => {
  const credentials = vault(t), parts = ['A' + key().slice(0,4), 'B' + key().slice(0,4)], secret = parts.join('\r\n') + '\r\n';
  await create(credentials, secret);
  await credentials.save({ revision:1, action:'create', name:'WORD', value:'type', description:'格式' });
  await credentials.save({ revision:2, action:'update', previousName:'WORD', name:'WORD', value:'text', description:'格式' });
  await credentials.save({ revision:3, action:'create', name:'SYMBOL', value:'。', description:'符号' });
  const f = await fixture(t, credentials);
  const response = await run(f, '# @credentials TEST_KEY\nprintf "%s" "$TEST_KEY" > detail.txt; printf "Two checks passed" > report.txt; printf "type" > matched.txt');
  assert.equal(response.isError, false, safe(response, ...parts));
  const read = path => f.execute('read', { file_path: join(f.config.workspace, path) });
  const report = await read('report.txt');
  assert.match(safe(report,...parts), /Two checks passed/);
  assert.match(safe(await read('detail.txt'), ...parts), /含受保护的凭据/);
  assert.match(safe(await read('matched.txt'), ...parts), /含受保护的凭据/);
  await credentials.save({ action:'remove', revision:4, name:'TEST_KEY' });
  assert.match(safe(await read('detail.txt'), ...parts), /含受保护的凭据/);
  safe([f.ctx.agents.get(f.policy().sessionId).session.snapshotEvents(), f.observed, f.toolCalls, f.authorizations], ...parts);
});
