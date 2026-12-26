import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { processToolDefinitions, WORKER_TOOL_NAMES, WorkerSkillsSchema, localExecutorNative, Store, fixedRoleInstructions,
  PROCESS_RUN_TIMEOUT_MS as RUN_TIMEOUT_MS, PREPARATION_RUN_TIMEOUT_MS, PROCESS_CLOSE_TIMEOUT_MS as CLOSE_TIMEOUT_MS } from '../../lib/process-runtime.js';
import { concludePreparation, concludedPreparationValid, confirmsPreparation, preparationCall, preparationDeadline, preparationRequest, preparationSession, validSavedDeadline } from './preparation-deadline.mjs';
import { observeReply } from './reply-progress.mjs';
import { shellRecovery, bridgeShellJournal } from './shell-recovery.mjs';
import { executeWithCredentials } from './credential-execution.mjs';
import { loadWorkerSkills, executeWorkerTool } from './worker-execution.mjs';

const roles = new Set(['jarvis', 'router', 'worker']);
const nativeNames = new Set(WORKER_TOOL_NAMES);
const claims = new Set();
const agentOwners = new WeakMap();
const lifecycleGuards = new WeakMap();
const deadlineError = 'DSH request deadline exceeded; tools are closed and this Session is quarantined';
const hash = value => createHash('sha256').update(value).digest('hex');
const identity = (...parts) => hash(JSON.stringify(parts));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (root, path) => { const part = relative(root, path); return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)); };
const string = (value, name, max = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`Invalid ${name}`);
  return value;
};
const sessionId = (namespace, sessionKey) => `sjp-${namespace.slice(0, 24)}-${hash(sessionKey).slice(0, 32)}`;
const messageId = (namespace, sessionKey, requestId) => `sjp:${identity(namespace, sessionKey, requestId)}`;
const failed = error => ({ text: '', status: 'failed', error });
const tools = Object.fromEntries(processToolDefinitions.map(({ name, description, parameters }) => [name, { description, parameters }]));
const preparationTools = ['delegation_prepare', 'delegation_context_read'];
const preparationTiming = channel('jarvis.preparation.tool');
const roleTools = Object.fromEntries([...roles].map(role => [role, processToolDefinitions.filter(tool => tool.roles.includes(role) && !preparationTools.includes(tool.name)).map(tool => tool.name)]));
const businessTools = binding => binding.role === 'jarvis' && preparationSession(binding.sessionKey) ? preparationTools : roleTools[binding.role];
const preparing = binding => binding.role === 'jarvis' && preparationSession(binding.sessionKey);

// Keep the original message for the normal protocol checks. Also check the
// decoded material without JSON framing between fields. These extra strings
// belong only to the credential check, never to the inbox or the model.
function inspectionMessages(message) {
  const messages = [message];
  if (!preparing(message.source)) return messages;
  let card;
  try { card = JSON.parse(message.content[0].text); } catch { return messages; }
  if (!object(card)) return messages;
  const parts = [];
  for (const [key, value] of Object.entries(card)) {
    if (key === 'title') parts.push(value);
    if (key === 'source' || key === 'assignment') parts.push(value?.text);
    if (key === 'source_inputs' && Array.isArray(value)) for (const input of value) parts.push(input?.text);
    if (key === 'ancestor_constraints' && Array.isArray(value)) for (const link of value) parts.push(link?.assignment?.text);
  }
  const combined = new Set([parts.filter(part => typeof part === 'string').join('')]);
  // The main source and assignment can have optional material between them.
  if (typeof card.source?.text === 'string' && typeof card.assignment?.text === 'string')
    combined.add(card.source.text + card.assignment.text);
  for (const text of combined) if (text) messages.push({ role: 'user', content: [{ type: 'text', text }] });
  return messages;
}

async function inspectInstalledGuard(ctx, message) {
  // Standalone bridges can lack the store even though GlobalCredentials
  // installed its guard. Run the host middleware with no provider or session.
  const unavailable = '无法核对凭据，已阻止发送。';
  let checked = false;
  try {
    // Keep the inspection payload out of enumerable dispatch diagnostics.
    const options = Object.defineProperty({}, 'messages', { value: inspectionMessages(message) });
    const stream = ctx.waterfall('llm/stream', options, async function* () { checked = true; });
    for await (const event of stream) {
      const failure = event?.reason?.failure;
      return failure?.code === 'JARVIS_CREDENTIAL_PROTECTED' && failure.message ? failure.message : unavailable;
    }
    if (!checked) return unavailable;
  } catch { return unavailable; }
}

// DSH's basic compactor writes a replacement to the immutable session log, never to the inbox.
// Pin its framing so that a copied summary cannot smuggle new instructions into the user message.
const checkpointOpening = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. ' +
  'Treat the captured context as established background and build on it without restating it. ' +
  'Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>';
const checkpoint = event => event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint';

function matchesSummary(message, { summary, rawOutput, llmStreamCall }) {
  if (!Array.isArray(summary) || !summary.every(block => block?.type === 'text' && typeof block.text === 'string') ||
      !summary.some(block => block.text.trim())) return false;
  // The native streaming summarizer only retains text blocks, even when the provider emits tool calls.
  if (llmStreamCall && (!Array.isArray(rawOutput) || !isDeepStrictEqual(rawOutput.filter(block => block?.type === 'text'), summary))) return false;
  return isDeepStrictEqual(message.content, [
    { type: 'text', text: checkpointOpening }, ...summary, { type: 'text', text: '</compacted-summary>' }
  ]);
}

function verifiedCheckpoints(events, start, turn) {
  // A later checkpoint may replace an earlier one. Reconstruct the visible sequence, whose
  // order can differ from event order, including any retained history from previous turns.
  const surface = [], compactions = new Set(), messages = new Set();
  let opening, ended = false;
  for (const [seq, event] of events.entries()) {
    if (seq !== event.seq) return false;
    const { type, data, surfaceOp } = event;
    if (type === 'compaction/start') {
      if (compactions.has(data.compactionId)) return false;
      compactions.add(data.compactionId);
      if (seq > start) opening = event;
    }
    if (type === 'compaction/end') opening = undefined;
    if (type === 'turn/end' && seq > start) ended = true;
    if (type === 'user/message') {
      if (seq > start && messages.has(data.id) && (checkpoint(event) || data.source?.kind === 'superjarvis-process')) return false;
      messages.add(data.id);
    }
    const current = seq > start && checkpoint(event);
    if (current && surfaceOp?.op !== 'replace') return false;
    if (surfaceOp === 'append') surface.push(seq);
    if (surfaceOp?.op !== 'replace') continue;
    const from = surface.indexOf(surfaceOp.startSeq), to = surface.indexOf(surfaceOp.endSeq);
    if (from < 0 || to < from) return false;
    const shadowed = surface.splice(from, to - from + 1, seq);
    if (!current) continue;
    const summary = events[seq - 1], end = events[seq + 1], { compactionId } = data.source;
    if (ended || !opening || typeof compactionId !== 'string' || !compactionId ||
        !isDeepStrictEqual(opening.data, { compactionId, turn }) || end?.type !== 'compaction/end' ||
        !isDeepStrictEqual(end.data, opening.data) || summary.type !== 'compaction/summary' ||
        summary.data.compactionId !== compactionId || summary.data.sourceCommandId !== undefined ||
        !isDeepStrictEqual(summary.data.shadowedRange, { start: surfaceOp.startSeq, end: surfaceOp.endSeq }) ||
        !isDeepStrictEqual(summary.data.shadowedSeqs, shadowed) ||
        !isDeepStrictEqual(event.sourceEventSeqs, [opening.seq, summary.seq, ...shadowed])) return false;
    if (data.role !== 'user' || !data.id || !isDeepStrictEqual(data.source, { kind: 'compact-checkpoint', compactionId }) ||
        !matchesSummary(data, summary.data)) return false;
  }
  return true;
}

function bridgeIdentity(config) {
  string(config?.instanceId, 'instanceId');
  for (const name of ['stateDir', 'workspace']) if (!isAbsolute(config[name] || '')) throw new Error(`${name} must be absolute`);
  const stateDir = realpathSync.native(config.stateDir), workspace = realpathSync.native(config.workspace);
  if (within(stateDir, workspace) || within(workspace, stateDir)) throw new Error('State and workspace directories must be separate');
  return { instanceId: config.instanceId, stateDir, workspace, file: join(stateDir, 'dsh-bridge-state.json'),
    namespace: identity(config.instanceId, process.platform === 'win32' ? stateDir.toLowerCase() : stateDir, process.platform === 'win32' ? workspace.toLowerCase() : workspace) };
}

function validateBridgeState(state, owner) {
  if (state.version !== 1 || state.instanceId !== owner.instanceId || state.namespace !== owner.namespace || state.workspace !== owner.workspace || !object(state.sessions) || !object(state.requests)) throw new Error('Bridge state identity or format mismatch');
  for (const [key, row] of Object.entries(state.sessions)) {
    if (key !== hash(row.sessionKey) || !roles.has(row.role) || row.sessionId !== sessionId(owner.namespace, row.sessionKey)) throw new Error('Invalid persisted Session binding');
  }
  for (const [key, row] of Object.entries(state.requests)) {
    if (key !== identity(row.sessionKey, row.requestId) || !roles.has(row.role) || !['pending', 'settled'].includes(row.state) ||
      row.messageId !== messageId(owner.namespace, row.sessionKey, row.requestId) || state.sessions[hash(row.sessionKey)]?.role !== row.role ||
      !/^[a-f0-9]{64}$/.test(row.fingerprint || '') || row.tools !== undefined && (row.role !== 'worker' || !Array.isArray(row.tools) || row.tools.some(name => !nativeNames.has(name))) || row.state === 'settled' && (!object(row.result) ||
        !['complete', 'failed', 'cancelled'].includes(row.result.status) || typeof row.result.text !== 'string')) throw new Error('Invalid persisted request binding');
    if (row.result?.preparationDeadline !== undefined && !validSavedDeadline(row.result.preparationDeadline, row, state.sessions[hash(row.sessionKey)]))
      throw new Error('Invalid persisted preparation deadline binding');
    if (row.conversationModel !== undefined) {
      if (owner.instanceId !== 'root' || row.role !== 'jarvis' || row.sessionKey !== 'jarvis') throw new Error('Invalid conversation model snapshot binding');
      row.conversationModel = conversationModelSnapshot(row.conversationModel);
    }
  }
  return state;
}

/** Persisted bridge Session ownership survives Agent disposal and business-host replacement. */
export function installBridgeLifecycleGuard(ctx, instances) {
  if (typeof ctx.on !== 'function' || !ctx.agents) return;
  let guard = lifecycleGuards.get(ctx);
  if (!guard) {
    const configurations = new Map(), owners = new Map(), guarded = new WeakSet();
    const refresh = () => {
      for (const config of configurations.values()) {
        const owner = bridgeIdentity(config);
        let state;
        try { state = validateBridgeState(JSON.parse(readFileSync(owner.file, 'utf8')), owner); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        for (const row of Object.values(state.sessions)) {
          const previous = owners.get(row.sessionId);
          if (previous && previous !== owner.namespace) throw new Error('Bridge Session has conflicting persistent owners');
          owners.set(row.sessionId, owner.namespace);
        }
      }
    };
    const bind = agent => {
      if (guarded.has(agent) || !owners.has(agent.id)) return;
      guarded.add(agent);
      const current = () => {
        const claim = agentOwners.get(agent);
        if (!claim || claim.bridge.namespace !== owners.get(agent.id)) throw new Error('The owning organization bridge is inactive');
        return { ...claim, active: claim.bridge.currentRequest(claim.binding, agent) };
      };
      const unchanged = witness => {
        const fresh = current();
        if (fresh.bridge !== witness.bridge || fresh.active !== witness.active) throw new Error('Bridge invocation belongs to an obsolete request');
      };
      agent.ctx.tools.guard(() => { try { current(); } catch (error) { return error.message; } });
      for (const event of ['agent/request', 'tools/pre-execute']) agent.ctx.on(event, async (input, next) => {
        const witness = current();
        input.signal = AbortSignal.any([input.signal, witness.active.controller.signal].filter(Boolean));
        try { const result = await next(); unchanged(witness); input.signal.throwIfAborted(); return result; }
        catch (error) { if (event === 'tools/pre-execute') witness.bridge.invocations.get(input)?.finish(); throw error; }
      }, { prepend: true });
      agent.ctx.on('agent/pre-step', async (input, next) => {
        let witness;
        try {
          witness = current();
          if (!witness.bridge.ownedInputs(witness.active, input.messages) || witness.active.admittedTurn !== input.turn &&
            !input.messages.some(message => message.id === witness.active.row.messageId)) return { kind: 'reject' };
        } catch { return { kind: 'reject' }; }
        const result = await next();
        try {
          unchanged(witness);
          if (result.kind === 'enter') {
            if (!witness.bridge.ownedInputs(witness.active, result.messages)) return { kind: 'reject' };
            witness.active.admittedTurn = input.turn;
          }
          return result;
        } catch { return { kind: 'reject' }; }
      }, { prepend: true });
    };
    guard = { configurations, refresh, bind }; lifecycleGuards.set(ctx, guard);
    ctx.on('agent/created', ({ agent }) => { refresh(); bind(agent); });
  }
  for (const config of instances) guard.configurations.set(bridgeIdentity(config).namespace, config);
  guard.refresh(); for (const agent of ctx.agents.list()) guard.bind(agent);
}

function conversationModelSnapshot(value) {
  const invalid = () => { throw new Error('Invalid conversation model snapshot'); };
  const fields = (record, allowed) => {
    if (!object(record) || ![Object.prototype, null].includes(Object.getPrototypeOf(record))) invalid();
    for (const name of Reflect.ownKeys(record)) {
      const descriptor = Object.getOwnPropertyDescriptor(record, name);
      if (typeof name !== 'string' || !allowed.includes(name) || descriptor.get || descriptor.set) invalid();
    }
  };
  fields(value, ['revision', 'callConfig', 'timeoutMs', 'stream']);
  if (!Number.isSafeInteger(value.revision) || value.revision < 0 || !Number.isSafeInteger(value.timeoutMs) ||
    value.timeoutMs < 1000 || value.timeoutMs > 3600000 || typeof value.stream !== 'boolean') invalid();
  fields(value.callConfig, ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens']);
  const config = value.callConfig, callConfig = {};
  for (const name of ['provider', 'model', 'reasoningEffort']) {
    if (name === 'reasoningEffort' && !Object.hasOwn(config, name)) continue;
    if (typeof config[name] !== 'string' || !config[name].trim() || config[name].length > 200 || config[name].includes('\0')) invalid();
    callConfig[name] = config[name];
  }
  if (Object.hasOwn(config, 'temperature')) {
    if (typeof config.temperature !== 'number' || !Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2) invalid();
    callConfig.temperature = config.temperature;
  }
  if (Object.hasOwn(config, 'maxTokens')) {
    if (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1 || config.maxTokens > 1000000) invalid();
    callConfig.maxTokens = config.maxTokens;
  }
  return Object.freeze({ revision: value.revision, callConfig: Object.freeze(callConfig), timeoutMs: value.timeoutMs, stream: value.stream });
}

function validate(schema, value, path = 'arguments') {
  const alternatives = schema.oneOf ?? schema.anyOf;
  if (alternatives) {
    const selected = object(value) && alternatives.find(option => option.properties?.operation?.const === value.operation && value.operation !== undefined);
    if (selected) return validate(selected, value, path);
    if (alternatives.some(option => { try { validate(option, value, path); return true; } catch { return false; } })) return;
    throw new Error(`Invalid ${path}`);
  }
  if (schema.type === 'object') {
    if (!object(value)) throw new Error(`${path} must be an object`);
    for (const key of schema.required || []) if (!Object.hasOwn(value, key) && !Object.hasOwn(schema.properties[key], 'default')) throw new Error(`Invalid ${path}: ${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) { if (schema.additionalProperties === false) throw new Error(`Unexpected ${path}.${key}`); }
      else validate(schema.properties[key], item, `${path}.${key}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) throw new Error(`Invalid ${path}`);
    value.forEach((item, index) => validate(schema.items, item, `${path}[${index}]`));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) throw new Error(`Invalid ${path}`);
  } else if (schema.type === 'integer' && (!Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) throw new Error(`Invalid ${path}`);
  else if (schema.type === 'null' && value !== null) throw new Error(`Invalid ${path}`);
  if (Object.hasOwn(schema, 'const') && value !== schema.const) throw new Error(`Invalid ${path}`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`Invalid ${path}`);
}

function json(value, depth = 0) {
  if (depth > 64) throw new Error('Tool response is too deeply nested');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(item => json(item, depth + 1));
  if (!object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('Tool response must be lossless JSON');
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item, depth + 1)]));
}

function result(events, id, expectedTools) {
  const input = events.findIndex(event => event.type === 'user/message' && event.data.id === id);
  if (input < 0) return null;
  if (expectedTools !== undefined && JSON.stringify(events[input].data.source?.tools) !== JSON.stringify(expectedTools)) return null;
  const start = events.slice(0, input).findLast(event => event.type === 'turn/start');
  if (!start) return null;
  const own = events.slice(input + 1).filter(event => event.data.turn === start.data.turn);
  const end = own.find(event => event.type === 'turn/end');
  if (!end) return null;
  if (['interrupted', 'forked'].includes(end.data.reason?.kind)) return null;
  const answer = own.filter(event => event.type === 'assistant/message' && !event.data.interrupted).flatMap(event => event.data.message.content)
    .filter(block => block.type === 'text').map(block => block.text).join('\n\n');
  if (end.data.reason?.kind === 'completed') return { text: answer, status: 'complete' };
  if (end.data.reason?.kind === 'aborted') return { text: answer, status: 'cancelled' };
  return { text: answer, status: 'failed', error: end.data.reason?.kind === 'max-tokens' ? 'Model output limit reached' : 'DSH turn did not complete' };
}

/** Host-owned DSH capabilities for exactly one business process. No Cordis objects cross IPC. */
export class DshBridge {
  constructor(ctx, config, onTool, { conversationModel, preset, credentials } = {}) {
    string(config?.instanceId, 'instanceId');
    if (typeof onTool !== 'function') throw new Error('A bound business tool callback is required');
    if (conversationModel !== undefined && typeof conversationModel !== 'function') throw new Error('A synchronous conversation model provider is required');
    for (const key of ['stateDir', 'workspace']) if (!isAbsolute(config[key] || '')) throw new Error(`${key} must be absolute`);
    Store.ensureDirectory(config.stateDir);
    // Native sync and promise realpath must agree on Windows long paths (8.3 aliases differ otherwise).
    const stateDir = realpathSync.native(config.stateDir), workspace = realpathSync.native(config.workspace);
    if (within(stateDir, workspace) || within(workspace, stateDir)) throw new Error('State and workspace directories must be separate');
    if (!object(config.model) || Object.keys(config.model).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) throw new Error('Only existing DSH model routes may be selected');
    string(config.model.provider, 'provider'); string(config.model.model, 'model');
    if (config.model.reasoningEffort !== undefined) string(config.model.reasoningEffort, 'reasoningEffort');
    const workerTools = config.workerTools ?? ['read'];
    if (!Array.isArray(workerTools) || workerTools.some(name => !nativeNames.has(name))) throw new Error('Unsupported Worker tools');
    const roleModels = config.roleModels ?? {};
    if (!object(roleModels) || Object.keys(roleModels).some(role => !['worker', 'router'].includes(role))) throw new Error('Invalid role model configuration');
    for (const value of Object.values(roleModels)) {
      if (!object(value) || Object.keys(value).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) throw new Error('Invalid role model reference');
      string(value.provider, 'provider'); string(value.model, 'model');
      if (value.reasoningEffort !== undefined) string(value.reasoningEffort, 'reasoningEffort');
    }
    const workerSkills = WorkerSkillsSchema.parse(config.workerSkills ?? []);
    const maxWorkers = config.maxWorkers ?? 3;
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) throw new Error('maxWorkers must be 1–16');
    this.ctx = ctx; this.config = { ...config, stateDir, workspace, model: { ...config.model }, roleModels: structuredClone(roleModels), workerSkills: [...new Set(workerSkills)], workerTools: [...new Set(workerTools)], maxWorkers };
    const owner = bridgeIdentity(this.config); this.namespace = owner.namespace;
    this.credentials = credentials;
    this.onTool = onTool; this.conversationModel = conversationModel; this.preset = preset; this.sessions = new Map(); this.active = new Map(); this.closed = false;
    this.invocations = new Map(); this.executionTasks = new Set(); this.invocationSequence = 0;
    this.jobRegistries = new Set(); this.rememberJobs(ctx);
    this.file = join(stateDir, 'dsh-bridge-state.json');
    this.claim = resolve(this.file).toLowerCase();
    if (claims.has(this.claim)) throw new Error('An active bridge already owns this instance state');
    try { this.state = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; this.state = { version: 1, instanceId: config.instanceId, namespace: this.namespace, workspace, sessions: {}, requests: {} }; }
    validateBridgeState(this.state, owner);
    this.shell = shellRecovery(bridgeShellJournal(this.state, () => this.save()), () => this.jobRegistries);
    this.save(); installBridgeLifecycleGuard(ctx, [this.config]); claims.add(this.claim);
  }

  save() {
    const temporary = `${this.file}.${randomUUID()}.tmp`, fd = openSync(temporary, 'wx');
    try { writeFileSync(fd, JSON.stringify(this.state)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, this.file);
  }

  setCapabilityHold(hold) {
    this.capabilityHold = hold ? { ...hold } : undefined;
    if (hold?.frozen) for (const active of this.active.values()) active.externalStop = true;
  }
  async configureCapabilities({ operationId, workerTools, workerSkills }) {
    if (this.capabilityHold?.operationId !== operationId || !this.capabilityHold.frozen) throw new Error('Bridge configuration requires its frozen maintenance owner');
    if (JSON.stringify([workerTools, workerSkills]) === JSON.stringify([this.config.workerTools, this.config.workerSkills])) return;
    // Installed Worker tool wrappers belong to a Session scope. Resume that same persisted
    // Session with fresh wrappers on its next turn, retaining its identity and history.
    const workers = [...this.sessions].filter(([, binding]) => binding.role === 'worker');
    if (workers.length) await this.ctx.sessionPersistence.flush();
    for (const [key, binding] of workers) {
      if (this.active.has(key) || binding.agent.status !== 'idle') throw new Error('A Worker Session is still executing');
      await binding.handle.dispose();
      this.sessions.delete(key);
    }
    this.config.workerTools = [...workerTools];
    this.config.workerSkills = [...workerSkills];
  }
  capabilityActivity() {
    const work = [...this.active.values()].map(active => ({ id: `bridge:${active.input.sessionKey}:${active.input.requestId}`,
      title: preparing(active.binding) || !active.admitted ? '正在核对任务资料' : active.input.text.slice(0, 200), kind: active.input.role === 'jarvis' ? 'conversation' : 'bridge-request',
      sessionKey: active.input.sessionKey, requestId: active.input.requestId, status: active.cancelled ? 'stopping' : 'running' }));
    work.push(...[...this.invocations.values()].map(item => ({ id: `bridge-tool:${item.active.input.sessionKey}:${item.active.input.requestId}:${item.id}`,
      title: item.name, kind: 'native-tool', sessionKey: item.active.input.sessionKey, requestId: item.active.input.requestId, status: 'running' })));
    this.rememberJobs(this.ctx);
    for (const registry of this.jobRegistries) for (const binding of Object.values(this.state.sessions)) for (const job of registry.list(binding.sessionId)) {
      const id = `bridge-job:${binding.sessionId}:${job.id}`;
      if (job.owner === binding.sessionId && ['running', 'stopping'].includes(job.status) && !work.some(item => item.kind === 'background-job' && item.id === id)) {
        work.push({ id, title: job.label ?? job.id, kind: 'background-job', sessionKey: binding.sessionKey, status: job.status });
      }
    }
    const activity = { busy: work.length > 0, work, fingerprint: identity(...work.map(item => [item.kind, item.id]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) };
    this.capabilitySnapshots ??= new Map(); this.capabilitySnapshots.set(activity.fingerprint, activity);
    if (this.capabilitySnapshots.size > 32) this.capabilitySnapshots.delete(this.capabilitySnapshots.keys().next().value);
    return activity;
  }
  async cancelCapabilityWork(operationId, expected) {
    if (this.capabilityHold?.operationId !== operationId || !this.capabilityHold.frozen) throw new Error('Bridge capability stop requires its frozen maintenance owner');
    const confirmed = typeof expected === 'string' ? this.capabilitySnapshots?.get(expected) : expected;
    if (!confirmed || this.capabilityActivity().work.some(item => !confirmed.work.some(work => work.id === item.id && work.kind === item.kind))) throw Object.assign(new Error('Bridge capability work changed; confirmation is required'), { status: 409 });
    const active = [...new Set([...this.active.values(), ...[...this.invocations.values()].map(item => item.active)])];
    for (const item of active) { item.externalStop = true; item.cancelled = true; item.controller.abort(); item.agent?.cancel({ kind: 'user' }); }
    await Promise.all([...active.map(item => item.done), ...this.executionTasks]);
    await this.drainJobs();
    return this.capabilityActivity();
  }

  /** Reconcile an interrupted private IPC response from this owner's durable ledger only. */
  preparationReceipt(input) {
    if (this.closed || !object(input) || Object.keys(input).length !== 3) return null;
    const { sessionKey, requestId, requestHash } = input;
    if (typeof sessionKey !== 'string' || sessionKey.length > 200 || typeof requestId !== 'string' || requestId.length > 200 ||
        typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash) || !preparationRequest({ role: 'jarvis', sessionKey, requestId }) ||
        this.active.has(sessionKey)) return null;
    try {
      const state = validateBridgeState(JSON.parse(readFileSync(this.file, 'utf8')), {
        instanceId: this.config.instanceId, namespace: this.namespace, workspace: this.config.workspace,
      });
      const row = state.requests[identity(sessionKey, requestId)], binding = state.sessions[hash(sessionKey)];
      if (row?.fingerprint !== requestHash || !validSavedDeadline(row.result?.preparationDeadline, row, binding)) return null;
      return row.result.preparationDeadline;
    } catch { return null; }
  }

  async run(input, { onProgress, admissionOperationId } = {}) {
    if (this.closed) throw new Error('Instance bridge is closed');
    if (!object(input) || Object.keys(input).some(key => !['sessionKey', 'requestId', 'role', 'text', 'systemPrompt', 'tools', 'workspace'].includes(key))) throw new Error('Unexpected Session request fields');
    string(input?.sessionKey, 'sessionKey'); string(input?.requestId, 'requestId');
    string(input?.text, 'text', 100000); string(input?.systemPrompt, 'systemPrompt', 200000);
    if (!roles.has(input.role)) throw new Error('Invalid Session role');
    if (input.sessionKey.startsWith('delegation-retry:') && !preparationRequest(input)) throw new Error('Invalid delegation preparation retry binding');
    const continuation = input.requestId.startsWith('prepare-next:');
    if (continuation && !preparationRequest(input)) throw new Error('Invalid delegation preparation continuation binding');
    if (input.tools !== undefined && (input.role !== 'worker' || !Array.isArray(input.tools) || input.tools.some(name => !nativeNames.has(name) || !this.config.workerTools.includes(name)))) throw new Error('Request tools must be a subset of this instance Worker capabilities');
    if (input.workspace !== undefined) {
      if (input.role !== 'worker' || !isAbsolute(input.workspace)) throw new Error('Only Worker requests may select a managed task directory');
      const workspace = realpathSync.native(input.workspace);
      if (!within(this.config.workspace, workspace)) throw new Error('Task directory is outside the organization workspace');
      input = { ...input, workspace };
    }
    const { sessionKey, requestId, role } = input, key = identity(sessionKey, requestId);
    const requestTools = input.tools === undefined ? undefined : Object.freeze([...new Set(input.tools)].sort());
    const fingerprint = identity(role, input.text, input.systemPrompt, ...(requestTools === undefined ? [] : [requestTools]), ...(input.workspace ? [input.workspace] : [])), previous = this.state.requests[key];
    if (previous && previous.fingerprint !== fingerprint) throw new Error('Request identity was reused with different content');
    if (previous?.state === 'settled') return structuredClone(previous.result);
    // The authenticated owner may finish work it admitted before its fence.
    // Direct new foreground requests have no such owner admission identity.
    if (this.capabilityHold && (this.capabilityHold.frozen || role === 'jarvis' && admissionOperationId !== this.capabilityHold.operationId)) throw new Error('Worker capability application is holding new Session requests');
    if (this.active.has(sessionKey)) throw new Error('Session already has an active request');
    const recorded = this.state.sessions[hash(sessionKey)];
    if (recorded && recorded.role !== role) throw new Error('Session role is immutable');
    if (continuation) {
      const original = this.state.requests[identity(sessionKey, 'prepare:' + sessionKey.slice('delegation:'.length))];
      if (!recorded || recorded.blocked || !original || Object.values(this.state.requests).some(row => row.sessionKey === sessionKey &&
          (row.state !== 'settled' || row.result?.status !== 'complete' || !preparationRequest(row))))
        throw new Error('Delegation preparation Session has no clean, completed predecessor');
    }
    if (role === 'worker' && [...this.active.values()].filter(item => item.input.role === 'worker').length >= this.config.maxWorkers) throw new Error('Instance Worker capacity reached');
    // Capture only a new real root user request, before the first asynchronous boundary.
    const conversationModel = previous ? previous.conversationModel : this.config.instanceId === 'root' && role === 'jarvis' && sessionKey === 'jarvis' && this.conversationModel
      ? conversationModelSnapshot(this.conversationModel()) : undefined;
    const binding = recorded ?? { sessionKey, role, sessionId: sessionId(this.namespace, sessionKey) };
    this.state.sessions[hash(sessionKey)] = binding;
    const done = Promise.withResolvers(), active = { input: Object.freeze({ ...input, ...(requestTools === undefined ? {} : { tools: requestTools }) }), binding,
      ...(conversationModel === undefined ? {} : { conversationModel }), controller: new AbortController(), cancelled: false, admitted: false, done: done.promise };
    if (preparationRequest(active.input)) active.preparation = { attempts: 0, successes: 0 };
    this.active.set(sessionKey, active);
    const work = this.perform(active, key, fingerprint, previous, onProgress).then(outcome => {
      if (!active.row || !active.preparation) return outcome;
      if (active.expired) {
        outcome = failed(deadlineError);
        // A failed evidence read can never authorize a retry or a Router candidate.
        try { const receipt = preparationDeadline(this, active); if (receipt) outcome.preparationDeadline = receipt; } catch {}
      }
      if (active.preparation.concluded && outcome.status === 'complete' && !concludedPreparationValid(this, active)) {
        active.binding.blocked = true;
        outcome = failed('The native preparation conclusion could not be verified; it will not replay');
      }
      const settled = this.settle(active.row, outcome);
      if (settled.preparationDeadline) active.deadlineResult = settled;
      return settled;
    }).finally(() => {
      if (this.active.get(sessionKey) === active) this.active.delete(sessionKey);
      done.resolve();
    });
    return this.withDeadline(active, work);
  }

  async withDeadline(active, work) {
    const expired = Symbol('deadline'); let timer, drainTimer;
    const deadline = new Promise(resolveDeadline => {
      timer = setTimeout(() => {
        let cause = { kind: 'user' };
        if (active.preparation && active.admitted && !active.cancelled && !active.externalStop && !this.closed &&
            active.agent?.status === 'running' && !active.agent.inbox.nextTurn.length && !active.agent.inbox.nextStep.length) {
          try {
            const cutoff = active.agent.session.snapshotEvents().at(-1)?.seq;
            if (Number.isSafeInteger(cutoff)) {
              active.preparation.cutoff = cutoff;
              active.preparation.deadlineCause = 'superjarvis-preparation-deadline:' + randomUUID();
              cause = { kind: 'hook', reason: active.preparation.deadlineCause };
            }
          } catch { /* Without a cutoff this remains an ordinary quarantined failure. */ }
        }
        active.expired = true; active.cancelled = true; active.controller.abort(); active.binding.blocked = true;
        try { this.save(); } catch { /* In-memory gates stay closed even if persistence is unavailable. */ }
        try { active.agent?.cancel(cause); } catch { /* The immutable tool gate is already closed. */ }
        resolveDeadline(expired);
      }, active.preparation ? PREPARATION_RUN_TIMEOUT_MS : active.conversationModel?.timeoutMs ?? RUN_TIMEOUT_MS);
    });
    try {
      const value = await Promise.race([work, deadline]);
      if (value !== expired) return value;
      // Returning a timeout must not release a still-running request's scope or Worker slot.
      await Promise.race([active.done, new Promise(resolveDrain => { drainTimer = setTimeout(() => { active.drainTimedOut = true; resolveDrain(); }, CLOSE_TIMEOUT_MS); })]);
      if (!active.drainTimedOut && active.deadlineResult) return active.deadlineResult;
      return failed(deadlineError);
    } finally { clearTimeout(timer); clearTimeout(drainTimer); }
  }

  async perform(active, key, fingerprint, previous, onProgress) {
    const { sessionKey, requestId, role } = active.input, binding = active.binding;
    for (const request of Object.values(this.state.requests).filter(row => row.sessionKey === sessionKey && row.state === 'pending')) await this.recover(binding, request);
    if (previous) return structuredClone(previous.result);
    if (binding.blocked) return failed('An interrupted request has an unknown outcome; this Session is quarantined and will not replay');
    const row = this.state.requests[key] = { sessionKey, requestId, role, fingerprint, ...(active.input.tools === undefined ? {} : { tools: [...active.input.tools] }),
      ...(active.conversationModel === undefined ? {} : { conversationModel: active.conversationModel }), state: 'pending', messageId: messageId(this.namespace, sessionKey, requestId) };
    active.row = row; this.save();
    // Only a delegation preparation needs to settle after the final preview has drained.
    // Ordinary requests persist their completed answer before progress delivery can time out.
    const finishTurn = outcome => active.preparation ? outcome : this.settle(row, outcome);
    let finishProgress = async () => {};
    try {
      const agent = active.agent = await this.ensure(binding);
      const message = Object.freeze({ id: row.messageId, role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text: active.input.text })]),
        source: Object.freeze({ kind: 'superjarvis-process', instanceId: this.config.instanceId, sessionKey, requestId, role,
          ...(active.input.tools === undefined ? {} : { tools: active.input.tools }) }) });
      // The native inbox is durable before the actual llm/stream check.
      if (this.credentials) {
        const { fixedFrames, messageData, protectedFeedback } = await import('../dsh/credential-guard.mjs');
        try {
          const revision = this.credentials.list().revision;
          const blocked = await this.credentials.includesSecret(() => messageData({ messages: inspectionMessages(message) },
            fixedFrames({ ...fixedRoleInstructions(), preparationSession })));
          if (blocked || this.credentials.list().revision !== revision) return finishTurn(failed(protectedFeedback));
        } catch { return finishTurn(failed(protectedFeedback)); }
      } else if (typeof this.ctx.waterfall === 'function') {
        const rejection = await inspectInstalledGuard(this.ctx, message);
        if (rejection) return finishTurn(failed(rejection));
      }
      if (agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
        agent.cancel({ kind: 'user' }); await agent.whenIdle();
        binding.blocked = true; throw new Error('Recovered Session contained unowned work and was quarantined');
      }
      if (this.closed || active.cancelled) return finishTurn(active.expired ? failed(deadlineError) : { text: '', status: 'cancelled' });
      if (role === 'worker') {
        this.shell.observe(binding.sessionId, agent.session.snapshotEvents());
        active.skills = await loadWorkerSkills(agent.ctx, this.config.workspace, this.config.workerSkills);
        row.skills = active.skills; row.model = this.modelFor(role); this.save();
      }
      if (this.closed || active.cancelled) return finishTurn({ text: '', status: 'cancelled' });
      active.admitted = true;
      const progress = active.conversationModel?.stream === false && typeof onProgress === 'function'
        ? update => onProgress({ ...update, stream: false }) : onProgress;
      finishProgress = observeReply(agent, active, progress);
      agent.followup(message);
      await this.ctx.sessionPersistence.flush();
      await agent.whenIdle(); await this.ctx.sessionPersistence.flush();
      if (active.expired) { active.drainedTurn = true; return finishTurn(failed(deadlineError)); }
      const events = agent.session.snapshotEvents(), outcome = result(events, row.messageId, row.tools);
      if (role === 'worker') this.shell.observe(binding.sessionId, events);
      if (!outcome) {
        // DSH can be cancelled in model middleware before committing the user
        // message. No bridge tool can execute before that exact turn input is
        // committed, so this attempt has a known cancelled outcome.
        if (active.cancelled && !events.some(event => event.type === 'user/message' && event.data.id === row.messageId)) return finishTurn({ text: '', status: 'cancelled' });
        binding.blocked = true; return finishTurn(failed('DSH request settlement is unknown; it will not replay'));
      }
      if (active.cancelled && outcome.status !== 'complete') outcome.status = 'cancelled';
      return finishTurn(outcome);
    } catch (error) {
      if (active.agent) { active.agent.cancel({ kind: 'user' }); await active.agent.whenIdle(); }
      await this.ctx.sessionPersistence.flush();
      return finishTurn(active.expired ? failed(deadlineError) : active.cancelled ? { text: '', status: 'cancelled' } : failed(String(error.message || error)));
    } finally {
      // Closing the invocation gate precedes a potentially slow final reply preview.
      active.admitted = false;
      await finishProgress();
    }
  }

  settle(row, outcome) {
    row.state = 'settled'; row.result = outcome;
    try { this.save(); }
    catch (error) { row.state = 'pending'; delete row.result; throw error; }
    return structuredClone(outcome);
  }

  async recover(binding, row) {
    let events;
    try { events = (await this.ctx.sessionController.inspect(binding.sessionId)).events; }
    catch { /* Absence or unreadability cannot prove that an external tool did not run. */ }
    const outcome = events && result(events, row.messageId, row.tools);
    if (!outcome) binding.blocked = true;
    this.settle(row, outcome ?? failed('Interrupted request outcome is unknown; it will not replay'));
  }

  async ensure(binding) {
    const existing = this.sessions.get(binding.sessionKey);
    if (existing) return existing.agent;
    if (this.ctx.agents.get(binding.sessionId)) throw new Error('DSH Session is already owned by another runtime');
    const persisted = await this.ctx.sessionPersistence.stat(binding.sessionId);
    if (!persisted && this.active.get(binding.sessionKey)?.input.requestId.startsWith('prepare-next:'))
      throw new Error('The original delegation preparation Session is missing');
    const preset = this.preset ?? binding.preset ?? this.ctx.agentPresets?.defaultId;
    const options = { agentOptions: this.modelFor(binding.role), setup: async (scope, agent) => {
      if (this.ctx.agentPresets) { await this.ctx.agentPresets.mount(scope, preset); binding.preset = preset; }
      this.decorate(scope, agent, binding);
    } };
    const handle = await (persisted ? this.ctx.agents.resume({ ...options, resumeSessionId: binding.sessionId }) :
      this.ctx.agents.create({ ...options, sessionId: binding.sessionId, meta: { cwd: this.active.get(binding.sessionKey)?.input.workspace ?? this.config.workspace, ...(preset ? { agentPreset: preset } : {}) } }));
    this.sessions.set(binding.sessionKey, { ...binding, handle, agent: handle.agent });
    this.save();
    return handle.agent;
  }
  modelFor(role) { return { ...(this.config.roleModels[role] ?? this.config.model) }; }

  currentRequest(binding, agent, expected) {
    const active = this.active.get(binding.sessionKey);
    if (this.closed || !active?.admitted || active.row?.state !== 'pending' || active.cancelled || active.controller.signal.aborted || active.agent !== agent ||
      this.sessions.get(binding.sessionKey)?.agent !== agent || active.binding.sessionId !== binding.sessionId ||
      this.state.sessions[hash(binding.sessionKey)]?.sessionId !== binding.sessionId || expected && active !== expected) throw new Error('Instance request is not active');
    if (this.capabilityHold?.frozen) throw new Error('Worker capability application has frozen invocations');
    return active;
  }

  ownedInputs(active, messages) {
    return Array.isArray(messages) && messages.every(message => {
      const data = message.type === 'user/message' ? message.data : message;
      if (['runtime-context', 'time-context'].includes(data.source?.kind)) return true;
      return data.id === active.row.messageId && data.source?.kind === 'superjarvis-process' && data.source.instanceId === this.config.instanceId &&
        data.source.sessionKey === active.binding.sessionKey && data.source.role === active.binding.role && data.source.requestId === active.input.requestId &&
        (active.input.tools === undefined || JSON.stringify(data.source.tools) === JSON.stringify(active.input.tools));
    });
  }

  ownedTurnInputs(active, events, start) {
    if (start < 0) return false;
    const inputs = events.slice(start + 1).filter(event => event.type === 'user/message');
    const ordinary = inputs.filter(event => !checkpoint(event));
    if (inputs.filter(event => event.data.id === active.row.messageId).length !== 1 ||
        !ordinary.some(event => event.data.source?.kind === 'superjarvis-process') || !this.ownedInputs(active, ordinary)) return false;
    if (ordinary.length === inputs.length) return true;
    const { agent, binding } = active, turn = events[start].data.turn;
    return agent.id === binding.sessionId && agent.session.id === binding.sessionId &&
      Number.isSafeInteger(turn) && turn >= 0 && turn === active.admittedTurn && verifiedCheckpoints(events, start, turn);
  }

  turnMatches(active, agent) {
    const events = agent.session.snapshotEvents();
    return this.ownedTurnInputs(active, events, events.findLastIndex(event => event.type === 'turn/start'));
  }

  beginInvocation(execution, active) {
    this.rememberJobs(execution.agent.ctx);
    const previous = this.invocations.get(execution);
    if (previous) {
      if (previous.active !== active) throw new Error('Bridge invocation belongs to an obsolete request');
      return previous;
    }
    const done = Promise.withResolvers(); this.executionTasks.add(done.promise);
    const item = { id: ++this.invocationSequence, name: execution.name, active, finish: () => {
      if (this.invocations.get(execution) === item) this.invocations.delete(execution);
      this.executionTasks.delete(done.promise); done.resolve();
    } };
    this.invocations.set(execution, item);
    execution.signal = AbortSignal.any([execution.signal, active.controller.signal].filter(Boolean));
    return item;
  }

  async executeInvocation(binding, agent, execution, work) {
    const denied = this.denial(binding, agent, execution); if (denied) throw new Error(denied);
    const active = this.currentRequest(binding, agent), inherited = this.invocations.has(execution), invocation = this.beginInvocation(execution, active);
    try {
      execution.signal.throwIfAborted();
      const result = await work(active);
      this.currentRequest(binding, agent, active); execution.signal.throwIfAborted();
      return result;
    } finally { if (!inherited) invocation.finish(); }
  }

  denial(binding, agent, execution) {
    let active;
    try { active = this.currentRequest(binding, agent, this.invocations.get(execution)?.active); }
    catch (error) { return error.message; }
    if (execution.agent !== agent) return 'Instance request is not active';
    if (active.terminal) return 'Worker assignment is already completed';
    const allowed = [...businessTools(binding), ...(binding.role === 'worker' ? active.input.tools ?? this.config.workerTools : [])];
    if (this.credentials) allowed.push(this.credentials.tool.name);
    if (!allowed.includes(execution.name) || execution.name === 'run_model_verification') return 'Tool is outside this Session role';
    if (!this.turnMatches(active, agent)) return 'Tool request identity does not match the active turn';
  }

  decorate(scope, agent, binding) {
    agentOwners.set(agent, { bridge: this, binding });
    this.rememberJobs(scope);
    // This operation is registered by the original business owner only, never by a same-named preset tool.
    const native = binding.role === 'worker' ? this.config.workerTools.filter(name => name !== 'run_model_verification').map(name => {
      const definition = scope.tools.get(name, agent);
      if (!definition) throw new Error(`DSH native tool ${name} is unavailable`);
      return [name, definition];
    }) : [];
    scope.tools.restrict({ allow: [] });
    scope.tools.presentAs('native');
    scope.tools.guard(execution => this.denial(binding, agent, execution));
    scope.on('tools/pre-execute', async (execution, next) => {
      const denied = this.denial(binding, agent, execution); if (denied) throw new Error(denied);
      const active = this.currentRequest(binding, agent), invocation = this.beginInvocation(execution, active);
      try {
        const result = await next(); this.currentRequest(binding, agent, active); execution.signal.throwIfAborted(); return result;
      } catch (error) { invocation.finish(); throw error; }
    }, { prepend: true });
    scope.on('tools/execute', async (execution, next) => {
      const invocation = this.invocations.get(execution);
      if (!invocation) throw new Error('Bridge tool has no admitted invocation');
      this.currentRequest(binding, agent, invocation.active); execution.signal.throwIfAborted();
      return executeWithCredentials(scope, this.credentials, execution, next, () => {
        this.currentRequest(binding, agent, invocation.active); execution.signal.throwIfAborted();
        if (this.denial(binding, agent, execution)) throw new Error('Instance request is no longer active');
      });
    }, { prepend: true });
    scope.on('tools/result', execution => this.invocations.get(execution)?.finish());
    scope.on('agent/request', async (payload, next) => {
      const active = this.currentRequest(binding, agent);
      // DSH prepares the first model config before appending that step's user
      // messages. Its validated pre-step claim supplies the same turn witness.
      if (active.admittedTurn !== payload.turn && !this.turnMatches(active, agent)) throw new Error('Model request identity does not match the active turn');
      payload.signal = AbortSignal.any([payload.signal, active.controller.signal].filter(Boolean));
      await next(); this.currentRequest(binding, agent, active); payload.signal.throwIfAborted();
      return this.modelFor(binding.role);
    }, { prepend: true });
    if (this.conversationModel && this.config.instanceId === 'root' && binding.role === 'jarvis' && binding.sessionKey === 'jarvis') {
      scope.on('agent/request', async (_payload, next) => {
        const active = this.active.get(binding.sessionKey), snapshot = active?.conversationModel;
        const inherited = await next();
        if (!snapshot) return inherited;
        if (this.closed || this.active.get(binding.sessionKey) !== active || active.agent !== agent || !active.admitted || active.cancelled) throw new Error('Instance request is not active');
        // Returning the whole config also clears options omitted by the new saved preference.
        return snapshot.callConfig;
      }, { prepend: true });
    }
    scope.systemPrompt.section({ name: 'superjarvis-process', order: 9999, complete: true, interpolate: false,
      text: () => {
        const active = this.active.get(binding.sessionKey);
        if (!active) return 'This business runtime is inactive. Do not perform actions.';
        return active.input.systemPrompt + (binding.role === 'worker' ? this.shell.notice(binding.sessionId) : '') + (active.skills?.length ? '\nSelected Worker skills (instructions only; no extra tools or authority):\n' + JSON.stringify(active.skills) : '');
      } });
    if (this.credentials) scope.tools.register({ ...this.credentials.tool, isConcurrencySafe: () => true,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args, execution) => this.executeInvocation(binding, agent, execution, () => this.credentials.lookup(args)) });
    for (const name of businessTools(binding)) scope.tools.register({ name, ...tools[name],
      isConcurrencySafe: () => name === 'delegation_context_read',
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, execution) => {
        return this.executeInvocation(binding, agent, execution, async active => {
          validate(tools[name].parameters, args);
          const preparation = name === 'delegation_prepare' && active.preparation;
          let call;
          if (preparation) {
            preparation.attempts++;
            call = preparationCall(this, active, execution, args);
          }
          const start = preparationTools.includes(name) ? performance.now() : undefined;
          let value;
          try {
            value = json(await this.onTool({ sessionKey: binding.sessionKey, role: binding.role, requestId: active.input.requestId, name, args: json(args),
              ...(call ? { preparationCall: call } : {}) }));
          } finally {
            if (start !== undefined) preparationTiming.publish({ name, durationMs: performance.now() - start });
          }
          this.currentRequest(binding, agent, active); execution.signal.throwIfAborted();
          if (call && confirmsPreparation(value)) {
            preparation.successes++;
            preparation.lastSaved = { ...call, summary: args.summary.trim() };
            try { concludePreparation(this, active, execution); } catch { /* Keep DSH's normal final step if unsupported. */ }
          }
          if (name === 'orchestrator_report' && value?.reported === true && value.outcome === 'completed') active.terminal = true;
          return object(value) ? value : { value };
        });
      } });
    for (const [name, definition] of native) scope.tools.register({ ...definition, name,
      execute: async (args, execution) => {
        return this.executeInvocation(binding, agent, execution, active => executeWorkerTool({ scope, definition, name, args, execution,
          startShell: checked => {
            this.shell.observe(binding.sessionId, agent.session.snapshotEvents());
            return this.shell.start({ sessionId: binding.sessionId, requestId: active.input.requestId,
              taskWorkspace: active.input.workspace && active.input.workspace !== this.config.workspace ? active.input.workspace : undefined,
              authority: [active.input.tools ?? this.config.workerTools, binding.sessionKey], cwd: checked.workdir, execution, name, args: checked });
          },
          workspace: active.input.workspace ?? this.config.workspace, readRoots: [this.config.workspace], skills: active.skills ?? [], check: () => {
            execution.signal.throwIfAborted(); this.currentRequest(binding, agent, active);
            if (this.denial(binding, agent, execution)) throw new Error('Instance request is no longer active');
          } }));
      } });
  }

  cancel(input = {}) {
    if (!object(input) || Object.keys(input).some(key => !['sessionKey', 'requestId'].includes(key))) throw new Error('Unexpected cancellation fields');
    const { sessionKey, requestId } = input;
    string(sessionKey, 'sessionKey');
    if (requestId !== undefined) string(requestId, 'requestId');
    const active = this.active.get(sessionKey);
    if (!active || requestId !== undefined && active.input.requestId !== requestId) return { cancelled: false };
    active.externalStop = true;
    if (active.cancelled) return { cancelled: false };
    active.cancelled = true; active.controller.abort(); active.agent?.cancel({ kind: 'user' });
    return { cancelled: true };
  }

  setLifecycleStopping(stopping = true) {
    if (!stopping) return;
    this.closed = true;
    for (const active of new Set([...this.active.values(), ...[...this.invocations.values()].map(item => item.active)])) {
      active.cancelled = true; active.controller.abort(); active.agent?.cancel({ kind: 'user' });
    }
  }

  rememberJobs(scope) {
    const jobs = typeof scope.get === 'function' ? scope.get('jobs') : scope.jobs;
    if (jobs) this.jobRegistries.add(jobs);
  }

  async drainJobs() {
    this.rememberJobs(this.ctx);
    const ids = Object.values(this.state.sessions).map(binding => binding.sessionId), failures = [];
    // Worker shells may be promoted by DSH even though detached commands are
    // forbidden here. Verify their registered owner before disposing a Session;
    // disposal must not turn a failed kill into apparent cleanup success.
    for (const jobs of this.jobRegistries) {
      const native = localExecutorNative({ agents: this.ctx.agents, get: name => name === 'jobs' ? jobs : undefined });
      const killed = await Promise.allSettled(ids.map(id => native.killJobs(id, 'Owning organization bridge stopped', new Set())));
      for (const item of killed) if (item.status === 'rejected') failures.push(item.reason);
      for (const id of ids) try {
        if (jobs.list(id).some(job => job.owner === id && ['running', 'stopping'].includes(job.status))) failures.push(new Error(`Bridge Session ${id} still owns background jobs`));
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'DSH bridge background cleanup has not completed');
  }

  close() {
    if (this.cleanupComplete) return this.drained;
    if (this.closeTask) return this.closeTask;
    this.setLifecycleStopping();
    this.cleanupTask ??= (async () => {
      await Promise.all([...this.active.values()].map(active => active.done));
      await Promise.all([...this.executionTasks]);
      await this.drainJobs();
      await this.ctx.sessionPersistence.flush();
      const disposed = await Promise.allSettled([...this.sessions.entries()].map(async ([key, { handle, agent }]) => {
        agent.cancel({ kind: 'user' }); await agent.whenIdle(); await handle.dispose();
        this.sessions.delete(key);
      }));
      if (disposed.some(item => item.status === 'rejected')) throw new Error('DSH Session cleanup failed; instance remains closed');
      claims.delete(this.claim);
      this.cleanupComplete = true;
    })().catch(error => { this.cleanupTask = undefined; throw error; });
    this.drained = this.cleanupTask;
    // A non-cooperative model/tool must not hide lifecycle failure indefinitely.
    // The actual cleanup continues with guards closed; only successful disposal releases ownership.
    let timer;
    this.closeTask = Promise.race([this.cleanupTask, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('DSH Session cleanup timed out; instance remains closed and owned')), CLOSE_TIMEOUT_MS);
    })]).finally(() => { clearTimeout(timer); this.closeTask = undefined; });
    return this.closeTask;
  }
}
