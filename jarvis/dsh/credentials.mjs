import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { contains, forms, retiredIndex, messageData, toolData, fixedFrames, protectedFeedback, credentialFilter, protectUserHistory } from './credential-guard.mjs';
import { UserError } from '../config.mjs';

// The provider belongs to this DSH home. No reference lookup, process.env
// fallback, account token or plugin configuration is ever used as a key.
const wrappingKey = 'dsh-superagent/jarvis-credentials';
const validName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const busy = () => new UserError('凭据已在其他窗口更新，请刷新后再试。', 409);
const unavailable = () => new UserError('无法读取本机凭据，请检查当前工作区后重试。', 503);
const requireName = name => {
  if (typeof name !== 'string' || name.length > 128 || !validName.test(name))
    throw new UserError('变量名须以字母或下划线开头，只能包含字母、数字和下划线。');
};
const metadata = ({ name, description }) => ({ name, description });
const aad = row => Buffer.from(JSON.stringify(['jarvis-credentials-v1', row.name, row.description]));
function seal(key, row, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(row));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}
function unseal(key, row) {
  try {
    const bytes = Buffer.from(row.box, 'base64');
    if (bytes.length < 29 || bytes.toString('base64') !== row.box) throw unavailable();
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAAD(aad(row));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  } catch { throw unavailable(); }
}

export const credentialTool = Object.freeze({
  name: 'jarvis_credentials_list',
  description: '查询本工作区全局凭据的变量名和用途，可按用途筛选。不返回值。可在现有 bash 或 pwsh 命令首行写 # @credentials API_KEY=MY_KEY DB_PASSWORD，换行运行程序。仅该命令获得指定环境变量，不返回命令输出。按退出码判断，需要细节时让可信程序另存不含凭据的报告再读取。没有命令工具时只转交变量名。不要打印、写入或索取密钥，不得把凭据值放在参数里。',
  parameters: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', description: '可选的名称或用途关键词' } } },
});

// Host-owned. Only this object reads the sealed column. The sqlite database
// belongs to the existing Store and follows its open/close lifecycle.
export class GlobalCredentials {
  get tool() { return credentialTool; }
  #db;
  #provider;
  #filters;
  constructor(store, provider) {
    this.#db = store.db;
    this.#provider = provider;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS global_credentials (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, entries TEXT NOT NULL);
      INSERT OR IGNORE INTO global_credentials VALUES(1,0,'[]');`);
  }
  #read() {
    const row = this.#db.prepare('SELECT revision,entries FROM global_credentials WHERE id=1').get();
    const parsed = JSON.parse(row.entries);
    const { entries, history = [] } = Array.isArray(parsed) ? { entries: parsed } : parsed;
    if (!Array.isArray(entries) || !Array.isArray(history) || !Number.isSafeInteger(row.revision)) throw unavailable();
    for (const entry of entries) {
      requireName(entry?.name);
      if (typeof entry.description !== 'string' || typeof entry.box !== 'string') throw unavailable();
    }
    return { revision: row.revision, entries, history };
  }
  #revision() {
    return this.#db.prepare('SELECT revision FROM global_credentials WHERE id=1').get().revision;
  }
  async #key(create) {
    try {
      const provider = this.#provider();
      const record = create ? await provider.modifyRecord(wrappingKey, async old =>
        old ? undefined : { kind: 'api-key', key: randomBytes(32).toString('base64') })
        : await provider.readRecord(wrappingKey);
      if (record?.kind !== 'api-key' || typeof record.key !== 'string') throw unavailable();
      const key = Buffer.from(record.key, 'base64');
      if (key.length !== 32 || record.key !== key.toString('base64')) throw unavailable();
      return key;
    } catch { throw unavailable(); }
  }
  async #withFilters(run) {
    while (this.#filters?.revision !== this.#revision()) {
      const { entries, history, revision } = this.#read();
      let filter;
      if (entries.length || history.length) {
        const key = await this.#key(false);
        try {
          const values = [key.toString('base64'), ...entries.flatMap(row => forms(unseal(key, row)))];
          const retired = history.length ? retiredIndex(key, history) : undefined;
          filter = credentialFilter(values, retired);
        } finally { key.fill(0); }
      }
      if (this.#revision() === revision) this.#filters = { revision, filter };
    }
    return run(this.#filters);
  }
  includesSecret(data) {
    return this.#withFilters(({ filter }) => !!filter && contains(typeof data === 'function' ? data() : data, filter.match));
  }
  protectHistory(session, authorize) {
    return this.#withFilters(({ filter, revision }) => {
      if (!filter) return 0;
      const check = () => {
        authorize();
        if (this.#revision() !== revision) throw busy();
      };
      check();
      return protectUserHistory(session, filter, check);
    });
  }

  // The ordinary file reader, nested tools and replayed session messages can
  // all receive content written by a previously launched program.
  install(ctx, defaults, daily) {
    const store = this;
    const fixed = defaults && fixedFrames(defaults, daily);
    const message = protectedFeedback;
    ctx.on('tools/post-execute', async (execution, result, next) => {
      const block = { kind: 'block', feedback: [{ type: 'text', text: message }] };
      if (await store.includesSecret(() => toolData(result, execution?.name)).catch(() => true)) return block;
      const decision = await next();
      return await store.includesSecret(() => toolData(decision, execution?.name)).catch(() => true) ? block : decision;
    }, { prepend: true });
    ctx.on('llm/stream', async function* (options, next) {
      if (await store.includesSecret(() => messageData(options, fixed)).catch(() => true)) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'JARVIS_CREDENTIAL_PROTECTED' } } };
        return;
      }
      yield* next();
    }, { prepend: true });
  }
  list(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => k !== 'query') ||
        (input.query !== undefined && typeof input.query !== 'string')) throw new UserError('请输入查询关键词。');
    const query = input.query?.trim().toLowerCase() || '';
    const { revision, entries } = this.#read();
    return { revision, entries: entries.filter(row => !query || [row.name, row.description].some(field => field.toLowerCase().includes(query))).map(metadata) };
  }
  lookup(input) {
    return { entries: this.list(input).entries };
  }
  async save(input, check = () => {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Number.isSafeInteger(input.revision) || input.revision < 0)
      throw new UserError('凭据保存请求无效。');
    const { action, revision, name } = input;
    const fields = { create: ['description', 'value'], update: ['previousName', 'description', 'value'], remove: [] };
    if (typeof action !== 'string' || !Object.hasOwn(fields, action) ||
        Object.keys(input).some(k => !['action', 'revision', 'name', ...fields[action]].includes(k))) throw new UserError('凭据操作无效。');
    requireName(name);
    const before = this.#read();
    if (revision !== before.revision) throw busy();
    const rows = before.entries;
    const original = action === 'update' ? input.previousName : name;
    requireName(original);
    const position = rows.findIndex(row => row.name === original);
    if (action !== 'create' && position < 0) throw busy();
    const { history } = before;
    if (action === 'remove') {
      const key = await this.#key(false);
      try { retiredIndex(key, history).add(unseal(key, rows[position])); }
      finally { key.fill(0); }
      rows.splice(position, 1);
    }
    else {
      if (rows.some(row => row.name.toLowerCase() === name.toLowerCase() && (action === 'create' || row.name !== original)))
        throw new UserError('变量名已存在，请使用其他名称。', 409);
      if (typeof input.description !== 'string' || input.description.length > 500 || /[\u0000-\u001f\u007f]/.test(input.description))
        throw new UserError('请填写 500 字以内的单行用途描述。');
      const row = { name, description: input.description.trim() };
      if ((action === 'create' || Object.hasOwn(input, 'value')) && (typeof input.value !== 'string' ||
          !input.value.trim() || !input.value.isWellFormed() || input.value.includes('\0') || Buffer.byteLength(input.value) > 65536))
        throw new UserError('请填写有效的凭据值，最长 64 KB。');
      const key = await this.#key(!rows.length && !history.length);
      try {
        const prior = rows.map(r => unseal(key, r));
        const value = input.value ?? prior[position];
        const retired = retiredIndex(key, history);
        const publicFields = [...rows.flatMap(r => [r.name, r.description]), name, row.description];
        const masks = [key.toString('base64'), ...[value, ...prior].flatMap(forms)];
        if (publicFields.some(field => masks.some(secret => field.includes(secret)) || retired.matches(field)))
          throw new UserError('变量名或描述包含凭据值，请移除后再保存。');
        if (action === 'update' && prior[position] !== value) retired.add(prior[position]);
        row.box = seal(key, row, value);
        if (action === 'create') rows.push(row);
        else rows[position] = row;
      } finally { key.fill(0); }
    }
    check();
    if (!this.#db.prepare('UPDATE global_credentials SET revision=revision+1,entries=? WHERE id=1 AND revision=?').run(JSON.stringify({ entries: rows, history }), revision).changes)
      throw busy();
    this.#filters = undefined;
    return this.list();
  }

  // Materialize environment variables only at the last synchronous native spawn.
  async prepare(references) {
    const { revision, entries } = this.#read();
    const selected = references.map(({ target, name }) => {
      const row = entries.find(row => row.name === name);
      if (!row) throw new UserError('指定凭据未配置，请在工作台「凭据管理」中添加后重试。');
      return { target, row };
    });
    const key = await this.#key(false);
    let available = true;
    const dispose = () => { key.fill(0); available = false; };
    return Object.freeze({
      dispose,
      // This closure is never placed on a tool invocation, launch record or IPC message.
      inject: () => {
        try {
          if (!available || this.#revision() !== revision) throw busy();
          return Object.fromEntries(selected.map(({ target, row }) => [target, unseal(key, row)]));
        } finally { dispose(); }
      },
    });
  }
}
