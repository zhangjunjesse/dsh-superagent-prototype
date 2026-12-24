import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { rmSync, mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeWorkerTool } from './worker-execution.mjs';

test('foreground shell calls are bounded and promoted jobs are cancelled and drained', async () => {
  const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),'sjp-command-'))),calls=[],jobs=[];
  const input={name:'pwsh',workspace,skills:[],check(){},execution:{agent:{id:'worker'},signal:new AbortController().signal},
    scope:{jobs:{kill(...args){jobs.push(['kill',...args]);},async wait(...args){jobs.push(['wait',...args]);return {status:'killed'};},remove(...args){jobs.push(['remove',...args]);}}},
    definition:{parameters:{},async execute(args){calls.push(args);return {kind:'promoted',jobId:'owned-job'};}}};
  await assert.rejects(executeWorkerTool({...input,args:{command:'work',run_in_background:true}}),/Detached/);
  assert.equal(calls.length,0);
  await assert.rejects(executeWorkerTool({...input,args:{command:'work',timeoutMs:100000}}),/exceeded 30 seconds/);
  assert.equal(calls[0].timeoutMs,30000);assert.equal(calls[0].run_in_background,false);
  assert.deepEqual(jobs.map(row=>row[0]),['kill','wait','remove']);assert.ok(jobs.every(row=>row[2]=== 'worker'||row[3]==='worker'));
});

test('selected skill resources can be read but cannot be written outside the workspace',async()=>{
  const root=mkdtempSync(join(tmpdir(),'sjp-skill-')),workspace=join(root,'work'),directory=join(root,'skill');mkdirSync(workspace);mkdirSync(directory);
  const resource=join(directory,'reference.txt');writeFileSync(resource,'instructions');
  const input={workspace,skills:[{directory:realpathSync.native(directory)}],scope:{},check(){},execution:{},definition:{parameters:{},execute:async args=>args}};
  assert.equal((await executeWorkerTool({...input,name:'read',args:{file_path:resource}})).file_path,realpathSync.native(resource));
  await assert.rejects(executeWorkerTool({...input,name:'write',args:{file_path:resource,content:'no'}}),/outside this instance workspace/);
});

test('relative input reads prefer task files then organization resources without redirecting writes',async()=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'sjp-shared-input-'))),organization=join(root,'org'),workspace=join(organization,'task'),outside=join(root,'outside');
  mkdirSync(workspace,{recursive:true});mkdirSync(outside);
  writeFileSync(join(organization,'marker.txt'),'shared');writeFileSync(join(outside,'secret.txt'),'outside');
  const input={workspace,readRoots:[organization],skills:[],scope:{},check(){},execution:{},definition:{parameters:{},execute:async args=>args}};
  assert.equal((await executeWorkerTool({...input,name:'read',args:{file_path:'marker.txt'}})).file_path,join(organization,'marker.txt'));
  await assert.rejects(executeWorkerTool({...input,name:'edit',args:{file_path:'marker.txt'}}),{code:'ENOENT'});
  assert.equal((await executeWorkerTool({...input,name:'write',args:{file_path:'marker.txt'}})).file_path,join(workspace,'marker.txt'));
  writeFileSync(join(workspace,'marker.txt'),'task');
  assert.equal((await executeWorkerTool({...input,name:'read',args:{file_path:'marker.txt'}})).file_path,join(workspace,'marker.txt'));
  symlinkSync(outside,join(organization,'redirect'),'junction');
  await assert.rejects(executeWorkerTool({...input,name:'read',args:{file_path:'redirect/secret.txt'}}),/outside the organization/);
  await assert.rejects(executeWorkerTool({...input,name:'read',args:{file_path:'missing.txt'}}),{code:'ENOENT'});
});

test('image calls honor exactly one declared path, resolve roots and recheck grants on both sides of execution', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sjp-image-path-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'task'), shared = join(root, 'shared'), file = join(shared, 'shot.png');
  mkdirSync(workspace); mkdirSync(shared); writeFileSync(file, 'image');
  let executed = 0;
  const call = (parameters, args, overrides) => executeWorkerTool({ name: 'read_image', workspace, skills: [],
    readRoots: [shared], scope: {}, check() {}, execution: {}, args, definition: { parameters,
      async execute(value) { executed++; return value; } }, ...overrides });
  for (const key of ['file_path', 'path']) {
    const schema = { [key]: { type: 'string' } };
    for (const parameters of [schema, { type: 'object', properties: schema }]) {
      assert.deepEqual(await call(parameters, { [key]: 'shot.png' }), { [key]: file });
      for (const invalid of [{}, { file_path: file, path: file }, ...['', ' ', null, 2, {}].map(value => ({ [key]: value }))])
        await assert.rejects(call(parameters, invalid));
    }
  }
  for (const schema of [{}, { path: {}, file_path: {} }, { file_path: {}, properties: { path: {} } }, { path: { type: 'number' } }])
    await assert.rejects(call(schema, { path: file }));
  const schema = { path: { type: 'string' } };
  writeFileSync(join(root, 'private.png'), 'private');
  symlinkSync(root, join(workspace, 'escape'), 'junction');
  await assert.rejects(call(schema, { path: 'escape/private.png' }), /outside/);
  await assert.rejects(call(schema, { path: file }, { authorizeImage: async () => { throw new Error('revoked'); } }), /revoked/);
  assert.equal(executed, 4);
  let checks = 0;
  await assert.rejects(call(schema, { path: file }, { authorizeImage: async () => { if (++checks === 2) throw new Error('changed'); } }), /changed/);
  assert.equal(executed, 5);
});

test('native DSH read_image delivers actual image blocks through the Worker adapter for 28 calls', {
  skip: !process.env.JARVIS_DSH_PACKAGE && 'requires an isolated DSH package',
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sjp-native-image-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const load = name => import(pathToFileURL(join(process.env.JARVIS_DSH_PACKAGE, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')));
  const [{ Context }, { LocalAttachmentStore }, { LocalFileSystem }, { apply }] =
    await Promise.all(['cordis', 'dsh-attachment-local', 'dsh-fs-local', 'dsh-tool-fs'].map(load));
  const ctx = new Context(), attachments = new LocalAttachmentStore(ctx, { dshHome: root });
  const workspace = join(root, 'work'); mkdirSync(workspace);
  const fs = new LocalFileSystem(ctx, { cwd: workspace, diffBasisMaxBytes: 1048576 });
  let definition, vision = true;
  const services = { attachments, llm: { async resolveModelInfo() { return { inputModalities: vision ? ['image'] : ['text'] }; } } };
  const scope = { tools: { register(tool) { definition = tool; } }, inject(_services, install) { install(this); },
    emit() {}, workingDirectory: { ensure: async () => workspace }, get: name => services[name], fs };
  apply(scope, { readImage: true, readLimit: 10, readMaxLineLength: 80, readMaxBytes: 1024, readStreamMinSize: 128 });
  assert.equal(definition.name, 'read_image');
  assert.equal(definition.parameters.properties.file_path.type, 'string');
  const sharp = createRequire(join(process.env.JARVIS_DSH_PACKAGE, 'node_modules', '@deepseek-ai', 'dsh-attachment-local', 'package.json'))('sharp');
  const execution = { agent: { session: { requestHeader: () => ({ config: { provider: 'isolated', model: 'fixture' } }) } }, signal: new AbortController().signal };
  const read = file_path => executeWorkerTool({ name: 'read_image', args: { file_path }, workspace, skills: [], definition, scope, execution, check() {} });
  for (let i = 0; i < 28; i++) {
    const name = 'capture-' + i + '.png', path = join(workspace, name);
    // Each fixture encodes its ordinal in five eight-pixel stripes, preserved across DSH normalization.
    const pixels = Buffer.from(Array.from({ length: 40 * 8 }, (_, n) => i & (1 << Math.floor(n % 40 / 8)) ? 255 : 0));
    await sharp(pixels, { raw: { width: 40, height: 8, channels: 1 } }).png().toFile(path);
    const result = await read(i % 2 ? name : path);
    const blocks = definition.output.render({ file_path: path }, result);
    assert.equal(blocks[1].type, 'image');
    const saved = await attachments.readImage(blocks[1].attachment, execution.signal);
    assert.equal(saved.ref.name, name);
    const decoded = await sharp(saved.data).greyscale().raw().toBuffer();
    assert.deepEqual([...decoded].map(x => x > 127), [...pixels].map(x => x > 127));
  }
  vision = false;
  await assert.rejects(read('capture-0.png'), /does not declare image input/);
});
