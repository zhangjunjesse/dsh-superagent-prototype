import { OperationChanges, fenceWorkerStop } from './operation-changes.mjs';
import { ProcessPeer, CONVERSATION_RPC_TIMEOUT_MS } from './ipc.mjs';
import { createProcessRuntime, ProcessInitializationError } from '../../lib/process-runtime.js';
import { openArtifactLease } from './artifact-batch.mjs';
import { NativeTransport } from './native-transport.mjs';
import { requestDraftAuthorization } from './github-draft.mjs';
import { readOriginalAdoption } from './original-adoption.mjs';
import { z } from 'zod';

if (!process.send || !process.connected) throw new Error('SuperJarvis runtime requires its host IPC channel');
let runtime, native, operationChanges, initializationCleanup, initializing = false, closing = false, stopping = false;
let releaseExecutionHold;
const preserveWork = { preserveDepartmentWaits: true, suspendInFlight: true };
// Shutdown may still need delegation and artifact access after admission
// closes. A verification owner must never run those operations.
const lifecycleRuntime = () => {
  if (!runtime || runtime.executionHeld) throw new Error('Organization execution is unavailable');
  return runtime;
};
const requireRuntime = (readOnly = false) => {
  if (!runtime || closing) throw new Error('SuperJarvis instance is not ready');
  return readOnly ? runtime : lifecycleRuntime();
};
// NativeTransport's legacy state callback discards its input. Preserve the
// framed reply for large snapshots and use Runtime.state's strict schema on both paths.
class RuntimeTransport extends NativeTransport {
  callback(method, input, signal) {
    if (method === 'state' && !this.closed && !this.managementOnly && this.stateHandler) return this.stateHandler(input);
    return super.callback(method, input, signal);
  }
}
// The IPC signal belongs to this invocation, never to the serialized body.
// Only the settings owner can check both versions at the actual commit.
async function management(request, signal) {
  const owner = requireRuntime();
  signal?.throwIfAborted();
  if (request?.revisionScope !== 'settings' || request.method === 'GET') {
    return owner.management({ ...request, signal });
  }
  if (request.method !== 'PUT' || !/^settings\/(eval|policy|executor)$/.test(request.path)) {
    return { status: 400, body: { error: '请选择要修改的任务设置。' } };
  }
  const { revision: expectedRevision, blockRevision, value } = request.body ?? {};
  if (expectedRevision === undefined) return { status: 400, body: { error: '请先查看任务设置的版本。' } };
  const response = await owner.management({ ...request, signal, body: { revision: blockRevision, expectedRevision, value } });
  if (response.status !== 200) return response;
  const { revision, settingsRevision, ...saved } = response.body;
  return { status: 200, body: { ...saved, blockRevision: revision, revision: settingsRevision } };
}
// A close can reach us before ready rejects. Both callers must join the same
// shutdown and receive its failure before this process retires its transport.
function closeInitialization(error) {
  return initializationCleanup ??= (async () => {
    try {
      if (error instanceof ProcessInitializationError) await error.waitForCleanup();
      else await runtime?.close(preserveWork);
    } catch (failure) {
      // When close started the shutdown, recover the startup error from ready.
      const cause = error ?? await runtime.ready.then(() => undefined, reason => reason);
      if (!cause) throw failure;
      // ProcessPeer limits errors to 1000 characters. Reserve room for both causes.
      const startup = String(cause.message ?? cause).slice(0, 400);
      const cleanup = String(failure?.message ?? failure).slice(0, 560);
      throw new AggregateError([cause, failure], `${startup} (cleanup failed: ${cleanup})`, { cause });
    } finally { native?.close(); }
  })();
}
async function initialize(config, managementOnly = false) {
    if (runtime || initializing || closing) throw new Error('Instance already initialized');
    initializing = true;
    try {
      let startupReady = false;
      const { capabilityHold, delegationLimits, pullProtocol, operationProtocol, modelVerification, lockRoot,
        executionHeld = false, ...businessConfig } = config;
      if (typeof executionHeld !== 'boolean' || executionHeld && (managementOnly || config.instanceId !== 'root'))
        throw new Error('Invalid verification owner');
      config = businessConfig;
      const adoption = readOriginalAdoption(config.stateDir, config.instanceId);
      native = new RuntimeTransport(peer, config, { managementOnly, lifecycleStopping: () => stopping || closing });
      runtime = createProcessRuntime(config, {
        run: input => peer.call('session.run', input,
          config.instanceId === 'root' && input.role === 'jarvis' && input.sessionKey === 'jarvis'
            ? CONVERSATION_RPC_TIMEOUT_MS : undefined),
        cancel: input => peer.call('session.cancel', input, 15000),
        preparationReceipt: input => peer.call('session.preparationReceipt', input, 15000),
        // Lifecycle cleanup must remain available after ordinary native
        // admission is revoked, including a management-only recovery owner.
        delegate: input => managementOnly || closing ? peer.call('delegation.send', input) : native.wire.call('delegate', input),
        historyIndex: async (input, remainingMs) => {
          try { return await peer.call('delegation.historyIndex', input, remainingMs); }
          catch (error) {
            if (error.code === 'PROCESS_RPC_FAILED' && (error.message === 'Unsupported IPC operation' ||
                error.message.startsWith('IPC delegation.historyIndex timed out;'))) return null;
            throw error;
          }
        },
        delegationCatalog: () => peer.call('delegation.catalog', {}, 15000),
        inspectDelegation: () => peer.call('delegation.inspect', { githubSourceVersion: 1 }, 3000),
        // Material facts are issued by the parent host adapter. An absent
        // adapter returns undefined and the business runtime fails closed.
        ...(operationProtocol === 2 && {
          withdrawWorker: (ticket, assignment) => operationChanges?.withdraw(ticket, assignment),
          workerContract: (ticket, assignment, key) => {
            const operation = native.operation.getStore();
            if (operation && operationChanges) operation.contract = operationChanges.watch(ticket, assignment, { contract: key });
          },
          fenceWorkerStop: input => fenceWorkerStop(peer, operationChanges, input),
        }),
        ...(modelVerification === true && operationProtocol === 2 && pullProtocol === 1 && !managementOnly && {
          modelVerification: (selection, signal) => {
            const op = native.operation.getStore();
            if (!op?.id || !op.contract || !op.sessionId) throw new Error('Model verification requires a current Worker operation');
            return native.wire.call('modelVerification', { ...op, selection }, signal, 3600000);
          },
        }),
        businessEvidence: input => peer.call('businessEvidence', input, 30000),
        taskMaterials: input => {
          if (!input.invocation) return peer.call('taskMaterials', input, 30000);
          const operationId = native.operation.getStore()?.id;
          const epoch = operationId && operationChanges?.watch(input.ticket.id, input.assignment.id, {
            upstream: input.invocation.parent?.delegationId, trigger: input.ticket.originTriggerId,
          });
          return peer.call('taskMaterials.check', operationId ? { ...input, operationId, epoch } : input, 30000);
        },
        deliverGithubDraft: input => peer.call('githubDraft.deliver', input, 250000),
        prepareGithubDraft: input => peer.call('githubDraft.prepare', input, 550000),
        deliverLocalGithubDraft: input => peer.call('githubDraft.deliverLocal', input, 550000),
        inspectGithubDraft: input => peer.call('githubDraft.inspectRequest', input, 180000),
        readDeliveredGithubFile: input => peer.call('githubDraft.readDeliveredFile', input, 180000),
        verifyPriorDraft: input => peer.call('githubDraft.priorV2', input, 180000),
        refreshPriorDraft: input => peer.call('githubDraft.refreshV2', input, 180000),
        readGithubDraftHistory: input => peer.call('githubDraft.history', input, 120000),
        draftDeliveryProtocol: 2,
        revokeGithubDrafts: input => peer.call('githubDraft.revokeV2', input, 15000),
        authorizeGithubDraft: input => requestDraftAuthorization(peer, input),
        beginArtifactBatch: (grant, budget) => openArtifactLease(peer, grant, budget),
        ...(pullProtocol === 1 && { authorizePull: request => peer.call('artifact.permit', request, 15000) }),
        readArtifact: input => peer.call('artifact.transfer', input, 30000),
      }, { native, managementOnly, executionHeld, adoption, capabilityHold, delegationLimits,
        startup: managementOnly ? undefined : async update => {
          await peer.call('runtime.startup', update, 30000);
          if (update.stage === 'finalizing' && update.status === 'complete') startupReady = true;
        },
        restart: () => { void peer.call('runtime.restart').catch(error => { process.stderr.write(`Organization restart request failed: ${error.message}\n`); }); } });
      native.managementHandler = management;
      native.delegationHandler = input => requireRuntime().delegation(input);
      native.stateHandler = input => requireRuntime(input?.readOnly === true).state(input);
      await runtime.ready;
      if (closing) throw new Error('Startup cancelled before readiness');
      const complete = () => {
        if (pullProtocol === 1 && operationProtocol === 2 && !managementOnly && typeof runtime.authorizeWorkerScope === 'function')
          operationChanges = new OperationChanges(native.store, config.stateDir, peer, lockRoot);
        return { ...(operationChanges && { operationProtocol }), pid: process.pid, instanceId: config.instanceId, artifactBatch: 1, ...(pullProtocol === 1 && { pullProtocol }), historyIndexVersion: 2, ready: managementOnly || startupReady };
      };
      if (!executionHeld) return complete();
      if (runtime.executionHeld !== true) throw new Error('Runtime did not confirm the execution hold');
      releaseExecutionHold = async () => {
        releaseExecutionHold = undefined;
        initializing = true;
        try {
          await runtime.releaseExecutionHold();
          if (closing || runtime.executionHeld) throw new Error('Organization execution was not released');
          return complete();
        } catch (error) {
          closing = true;
          await closeInitialization(error);
          throw error;
        } finally { initializing = false; }
      };
      return { pid: process.pid, instanceId: config.instanceId, executionHeld: true, execution: runtime.verificationExecution };
    } catch (error) {
      closing = true;
      await closeInitialization(error);
      throw error;
    }
    finally { initializing = false; }
}
const peer = new ProcessPeer(process, {
  initialize: config => initialize(config),
  initializeManagement: config => initialize(config, true),
  releaseExecutionHold(input) {
    z.object({}).strict().parse(input);
    if (closing || stopping || !releaseExecutionHold) throw new Error('No verification owner available');
    return releaseExecutionHold();
  },
  chat: input => requireRuntime().chat(input),
  conversation: input => requireRuntime(true).conversation(input),
  feedback: input => requireRuntime(input?.readOnly === true).feedback(input),
  gateway: input => requireRuntime().gatewayRequest(input),
  stopChat: input => requireRuntime().stopChat(input),
  progress: input => requireRuntime().progress(input),
  state: input => requireRuntime(input?.readOnly === true).state(input),
  tool: input => requireRuntime().tool(input),
  delegation: input => requireRuntime().delegation(input),
  'delegation.historyIndex': input => requireRuntime().delegationHistoryIndex(input),
  'modelVerification.scope': input => requireRuntime().modelVerificationScope(input),
  'taskMaterials.permitScope': ({ round, receiver, parent }) => {
    if (!operationChanges || !round) throw new Error('Unsupported authorization protocol');
    const answer = requireRuntime().authorizeWorkerScope({ receiver, parent });
    const epoch = answer.authorized && operationChanges.watch(parent.ticketId, parent.assignmentId, {
      upstream: answer.parent?.delegationId, target: receiver, delegation: parent.delegationId,
    });
    return { ...answer, round, epoch, binding: parent };
  },
  'taskMaterials.permit': ({ watchLaunch, ...input }) => {
    let needed;
    const answer = requireRuntime().authorizeWorkerOperation(input, check => { needed = check; });
    if (!watchLaunch) return answer;
    const epoch = operationChanges.watch(input.parent.ticketId, input.parent.assignmentId, {
      upstream: answer.parent?.delegationId, target: input.receiver, delegation: input.parent.delegationId, needed,
    });
    return { ...answer, epoch };
  },
  'delegation.githubSource': input => requireRuntime().inspectGithubSource(input),
  'delegation.readiness': input => runtime && !runtime.executionHeld ? runtime.delegationReadiness(input) : { ready: false },
  'githubDraft.binding': input => requireRuntime().githubDraftBinding(input),
  'githubDraft.fileBinding': input => requireRuntime().githubDraftFileBinding(input),
  'githubDraft.readIssuedFile': input => requireRuntime().readDeliveredGithubFile(input),
  'githubDraft.remember': input => requireRuntime().rememberGithubDraft(input),
  'githubDraft.historyBinding': input => requireRuntime().githubDraftHistoryBinding(input),
  'githubDraft.observe': input => requireRuntime().observeGithubDraftHistory(input),
  'githubDraft.priorBindingV2': input => requireRuntime().githubPriorBinding(input),
  'githubDraft.priorReviewV2': input => requireRuntime().priorReviewBinding(input),
  'githubDraft.priorRecordV2': input => requireRuntime().recordPriorDraft(input),
  'githubDraft.verifyPriorV2': input => requireRuntime().verifyPriorDraft(input),
  'githubDraft.permitV2': input => requireRuntime().registerGithubDraftPermit(input),
  'githubDraft.revokeV2': input => requireRuntime().revokeGithubDraftPermit(input),
  'githubDraft.performV2': input => requireRuntime().performGithubDraft(input, 2),
  'githubDraft.performLocalV2': input => requireRuntime().performLocalGithubDraft(input, 2),
  'githubDraft.perform': input => requireRuntime().performGithubDraft(input),
  'githubDraft.inspect': input => requireRuntime().inspectGithubDraftBranches(input),
  'githubDraft.seed': input => requireRuntime().prepareGithubDraftSeed(input),
  'githubDraft.export': input => requireRuntime().exportGithubDraftCandidate(input),
  'githubDraft.performLocal': input => requireRuntime().performLocalGithubDraft(input),
  // Fence settlement even during startup or while the parent is still draining
  // other owners. Only close() decides whether this instance suspends or stops.
  'lifecycle.stopping'() { stopping = true; },
  'lifecycle.delegation': input => lifecycleRuntime().lifecycleDelegation(input),
  'lifecycle.fenceMissing': input => lifecycleRuntime().fenceMissingDelegation(input),
  'lifecycle.drain': input => lifecycleRuntime().drainDelegations(input),
  'artifact.checkPull': input => requireRuntime().authorizePull(input),
  'artifact.authorizeBatch': input => requireRuntime().authorizeArtifactBatch(input),
  'artifact.authorize': input => input && Object.hasOwn(input, 'manifest')
    ? requireRuntime().authorizeArtifactBatch(input) : requireRuntime().authorizeArtifact(input),
  'research.authorize': input => requireRuntime().authorizeResearch(input),
  'artifact.read': input => lifecycleRuntime().readArtifact(input),
  'artifact.readForHost': input => lifecycleRuntime().readArtifactForHost(input),
  management,
  'capabilities.hold': input => requireRuntime().capabilitiesHold(input),
  'capabilities.activity': input => requireRuntime().capabilitiesActivity(input),
  'capabilities.freeze': input => requireRuntime().capabilitiesFreeze(input),
  'capabilities.configure': input => requireRuntime().capabilitiesConfigure(input),
  'capabilities.stop': input => requireRuntime().capabilitiesStop(input),
  'idle.prepare': input => requireRuntime().prepareIdle(input),
  'topology.prepare': input => requireRuntime().topologyPrepare(input),
  'topology.activity': () => requireRuntime().topologyActivity(),
  'topology.configure': input => requireRuntime().topologyConfigure(input),
  'topology.release': input => requireRuntime().topologyRelease(input),
  async close(input) {
    closing = true;
    operationChanges?.close();
    if (initializing || initializationCleanup) {
      try { await closeInitialization(); }
      catch (failure) {
        // The failed startup has no live owner to retry. Let IPC send both error
        // responses before retiring this child so a fresh owner can recover.
        setImmediate(() => { if (process.connected) process.disconnect(); });
        throw failure;
      }
    } else {
      await runtime?.close(input);
      native?.close();
    }
    return { stopped: true };
  },
});
process.once('disconnect', () => {
  const lostHost = !closing;
  operationChanges?.close();
  closing = true;
  const deadline = setTimeout(() => process.exit(1), 5000);
  // A prior authenticated close keeps its stop semantics even if its acknowledgement was lost.
  const partial = initializationCleanup;
  const stopped = partial ?? (lostHost ? runtime?.hostDisconnected() : runtime?.close(preserveWork));
  Promise.resolve(stopped).catch(error => {
    // A running owner's host-loss path deliberately preserves work after IPC has gone.
    if (!partial && lostHost && error?.code === 'PROCESS_RPC_FAILED' && error.message === 'Instance process is not connected') return;
    process.stderr.write(`Disconnected owner cleanup failed: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  }).finally(() => { native?.close(); clearTimeout(deadline); process.exit(process.exitCode ?? 0); });
});
