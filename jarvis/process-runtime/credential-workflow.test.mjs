/** Scripted model decisions. Real DSH sessions, provider, organization processes, dispatch and shell execution. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import test from 'node:test';
import { fixedRoleInstructions } from '../../lib/process-runtime.js';
import { Store } from '../store.mjs';
import { GlobalCredentials } from '../dsh/credentials.mjs';
import { OperationLogs } from '../operation-logs/index.mjs';
import { preparationSession } from './preparation-deadline.mjs';
import { nativeFixture, available } from './native-host-fixture.mjs';

const ids = ['root', 'management', 'development'];
const goal = 'Check the application in the delegated workspace using its configured credential.';
const textOf = message => typeof message.content === 'string' ? message.content : message.content.map(block => block.text ?? '').join('');
function* reply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
function* call(name, args) {
  const id = crypto.randomUUID(), raw = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, name, id, argumentsDelta: raw };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id, arguments: raw } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

test('one host credential crosses two real delegation levels only by name and stays out of models, IPC and logs',
  { skip: !available || process.platform === 'win32', timeout: 65000 }, async t => {
    const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, bashCapabilities: true, isolatedShell: true, inherited: [], local: [], allowedTools: [] });
    const dir = realpathSync.native(f.directory), rootDir = join(dir, 'organizations');
    const { LocalCredentialProvider } = await f.load('@deepseek-ai/dsh-credentials-local');
    const connect = () => f.ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false });
    const open = () => new Store(join(dir, 'jarvis.sqlite'));
    const first = connect();
    await first;
    const initial = open(), saved = new GlobalCredentials(initial, () => f.ctx.get('credentials'));
    const secret = randomBytes(32).toString('base64');
    try {
      await saved.save({ action: 'create', name: 'APP_GLOBAL', value: secret, description: '测试环境密钥', revision: 0 });
      // These words recur in actual DSH instructions and delegation cards.
      await saved.save({ action: 'create', name: 'SHORT', value: 'type', description: '短值', revision: 1 });
      await saved.save({ action: 'update', name: 'SHORT', previousName: 'SHORT', value: 'text', description: '短值', revision: 2 });
      await saved.save({ action: 'create', name: 'SYMBOL', value: '。', description: '句号', revision: 3 });
      await saved.save({ action: 'create', name: 'TERM', value: 'jarvis_work_query', description: '词项', revision: 4 });
    } finally { initial.close(); await first.dispose(); }
    await connect();
    const store = open(), credentials = new GlobalCredentials(store, () => f.ctx.get('credentials'));
    credentials.install(f.ctx, { ...fixedRoleInstructions(), preparationSession });
    assert.deepEqual(credentials.list().entries.map(row => row.name), ['APP_GLOBAL', 'SHORT', 'SYMBOL', 'TERM']);
    const instances = ids.map((instanceId, i) => ({
      instanceId, model: f.config.model, maxWorkers: 1, workerTools: ['read', 'bash'],
      stateDir: join(rootDir, 'instances', instanceId, 'state'), workspace: join(rootDir, 'instances', instanceId, 'work'),
      ...(i && { parents: [ids[i - 1]] }), ...(i < 2 && { children: [ids[i + 1]] }),
    }));
    const Manager = await f.managerClass(), manager = new Manager(f.ctx, {rootDir, instances}, {credentials});
    const log = new OperationLogs(f.ctx, { dataFile: join(dir, 'operation-logs.sqlite'), runtime: {store}, system: {manager, rootDir} });
    f.beforeClose(async () => { await manager.close(); await log.close(); store.close(); });
    await log.start();
    const used = new Map(), steps = new Map(), done = Promise.withResolvers();
    const receipts = new Map();
    let leaked = false;
    const scan = data => { if (JSON.stringify(data)?.includes(secret)) leaked = true; };
    const lookup = 'jarvis_credentials_list';
    const program = '# @credentials AI_API_KEY=APP_GLOBAL\nnode -e \'const v=process.env.AI_API_KEY;require("fs").writeFileSync("proof",require("crypto").createHash("sha256").update(v).digest("hex"));console.log(v);console.error(v)\'';
    f.setResponder(async function* (request) {
      scan(request);
      const { sessionId } = request, tools = request.tools.map(tool => tool.name);
      const owner = ids.find(id => manager.instance(id).native?.bindings.has(sessionId));
      const binding = owner && manager.instance(owner).native.bindings.get(sessionId);
      const text = request.messages.filter(m => m.role === 'user').map(textOf).reverse().find(value => {
        if (value === goal) return true;
        try { const card = JSON.parse(value); return card.kind === 'candidate' || card.ticket_id || card.parent_scope; }
        catch { return false; }
      });
      const key = sessionId + ':' + text, step = steps.get(key) ?? 0;
      steps.set(key, step + 1);
      const last = textOf(request.messages.at(-1));
      if (!tools.includes(lookup)) {
        done.reject(new Error('No credential lookup in ' + (binding?.role ?? 'bridge')));
        return yield* reply('Missing tool');
      }
      if (tools.includes('jarvis_work_submit') && text === goal) {
        if (step === 0) return yield* call(lookup, { query: '测试环境' });
        if (step === 1) {
          used.set('Jarvis', last.includes('APP_GLOBAL'));
          return yield* call('jarvis_work_submit', { operation: 'new', request: { quote: goal, summary: goal } });
        }
      } else if (tools.includes('delegation_prepare')) {
        if (!step) return yield* call('delegation_context_read', { section: 'source', offset: 0 });
        const ancestors = JSON.parse(text).ancestor_constraints ?? [];
        if (step <= ancestors.length) return yield* call('delegation_context_read', { section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0 });
        if (step === ancestors.length + 1) return yield* call('delegation_prepare', { summary: goal });
      } else if (tools.includes('orchestrator_route') && text) {
        const input = JSON.parse(text), target = ids[ids.indexOf(owner) + 1];
        if (input.kind === 'candidate') {
          if (owner === 'management') {
            if (!step) return yield* call(lookup, {});
            if (step === 1) {
              used.set('Router', last.includes('APP_GLOBAL'));
              return yield* call('bash', { command: program, description: 'Run the isolated application check' });
            }
            receipts.set('management', join(binding.cwd, 'proof'));
          }
          if (step === (owner === 'management' ? 2 : 0)) return yield* call('orchestrator_route', { decisions: [{
            kind: 'accept', trigger_id: input.trigger_id, title: 'Credential check at ' + owner,
            worktree_name: 'credential-work', acknowledgement: 'Accepted the isolated check.', ...(target && { target_instance_id: target }),
          }] });
        }
      } else if (owner === 'development' && binding.role === 'worker' && tools.includes('bash')) {
        if (!step) return yield* call(lookup, { query: 'APP_GLOBAL' });
        if (step === 1) {
          used.set('Worker', last.includes('APP_GLOBAL'));
          return yield* call('bash', { command: program, description: 'Validate the application in the task directory' });
        }
        receipts.set('development', join(binding.cwd, 'proof'));
        done.resolve();
      }
      yield* reply('Retain the current authorized assignment.');
    });
    for (const id of ids) {
      await manager.start(id);
      const { peer, child } = manager.instance(id), send = peer.send.bind(peer);
      peer.send = (...args) => { scan(args[0]); return send(...args); };
      child.prependListener('message', scan);
    }
    assert.equal(new Set(manager.status().instances.map(item => item.pid)).size, 3);
    const timer = setTimeout(() => done.reject(new Error('Worker did not finish, model calls ' + f.modelCalls.length)), 35000);
    try {
      await Promise.all([manager.chat('root', { id: 'secret-check', text: goal }).then(result => assert.equal(result.status, 'complete')), done.promise]);
    } finally { clearTimeout(timer); }
    assert.deepEqual(Object.fromEntries(used), { Jarvis: true, Router: true, Worker: true });
    assert.equal(new Set(receipts.values()).size, 2);
    for (const receipt of receipts.values()) assert.equal(readFileSync(receipt, 'utf8'), createHash('sha256').update(secret).digest('hex'));
    await log.refresh();
    assert.ok(log.sessions.size > 0);
    for (const id of ids) scan(await manager.state(id));
    scan([f.modelCalls, f.errors.map(String), f.observed, f.toolCalls]);
    assert.equal(leaked, false, 'credential returned to a model or crossed the application process boundary');
    function inspect(path) {
      for (const item of readdirSync(path, { withFileTypes: true })) {
        const p = join(path, item.name);
        if (item.isDirectory() && item.name !== 'module') inspect(p);
        else if (item.isFile()) assert.ok(!readFileSync(p).includes(secret), 'credential stored in ' + item.name);
      }
    }
    inspect(dir);
  });
