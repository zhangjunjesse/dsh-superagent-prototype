import { ProcessPeer, CONVERSATION_RPC_TIMEOUT_MS } from './ipc.mjs';
import { createProcessRuntime } from '../../lib/process-runtime.js';
import { NativeTransport } from './native-transport.mjs';
import { requestDraftAuthorization } from './github-draft.mjs';
import { readOriginalAdoption } from './original-adoption.mjs';

if (!process.send || !process.connected) throw new Error('SuperJarvis runtime requires its host IPC channel');
let runtime, native, initializing = false, closing = false;
const requireRuntime = () => {
  if (!runtime || closing) throw new Error('SuperJarvis instance is not ready');
  return runtime;
};
async function initialize(config, managementOnly = false) {
    if (runtime || initializing || closing) throw new Error('Instance already initialized');
    initializing = true;
    try {
      let startupReady = false;
      const { capabilityHold, delegationLimits, ...businessConfig } = config;
      config = businessConfig;
      const adoption = readOriginalAdoption(config.stateDir, config.instanceId);
      native = new NativeTransport(peer, config, { managementOnly });
      runtime = await createProcessRuntime(config, {
        run: input => peer.call('session.run', input,
          config.instanceId === 'root' && input.role === 'jarvis' && input.sessionKey === 'jarvis'
            ? CONVERSATION_RPC_TIMEOUT_MS : undefined),
        cancel: input => peer.call('session.cancel', input, 15000),
        preparationReceipt: input => peer.call('session.preparationReceipt', input, 15000),
        // Lifecycle cleanup must remain available after ordinary native
        // admission is revoked, including a management-only recovery owner.
        delegate: input => managementOnly || closing ? peer.call('delegation.send', input) : native.wire.call('delegate', input),
        delegationCatalog: () => peer.call('delegation.catalog', {}, 15000),
        deliverGithubDraft: input => peer.call('githubDraft.deliver', input, 250000),
        prepareGithubDraft: input => peer.call('githubDraft.prepare', input, 550000),
        deliverLocalGithubDraft: input => peer.call('githubDraft.deliverLocal', input, 550000),
        inspectGithubDraft: input => peer.call('githubDraft.inspectRequest', input, 180000),
        readDeliveredGithubFile: input => peer.call('githubDraft.readDeliveredFile', input, 180000),
        readGithubDraftHistory: input => peer.call('githubDraft.history', input, 120000),
        authorizeGithubDraft: input => requestDraftAuthorization(peer, input),
        readArtifact: input => peer.call('artifact.transfer', input, 30000),
      }, { native, managementOnly, adoption, capabilityHold, delegationLimits,
        startup: managementOnly ? undefined : async update => {
          await peer.call('runtime.startup', update, 30000);
          if (update.stage === 'finalizing' && update.status === 'complete') startupReady = true;
        },
        restart: () => { void peer.call('runtime.restart').catch(error => { process.stderr.write(`Organization restart request failed: ${error.message}\n`); }); } });
      native.managementHandler = input => requireRuntime().management(input);
      native.delegationHandler = input => requireRuntime().delegation(input);
      native.stateHandler = () => requireRuntime().state();
      await runtime.ready;
      return { pid: process.pid, instanceId: config.instanceId, ready: managementOnly || startupReady };
    } catch (error) {
      try { await runtime?.close(); } finally { native?.close(); }
      throw error;
    }
    finally { initializing = false; }
}
const peer = new ProcessPeer(process, {
  initialize: config => initialize(config),
  initializeManagement: config => initialize(config, true),
  chat: input => requireRuntime().chat(input),
  conversation: input => requireRuntime().conversation(input),
  feedback: input => requireRuntime().feedback(input),
  gateway: input => requireRuntime().gatewayRequest(input),
  stopChat: input => requireRuntime().stopChat(input),
  progress: input => requireRuntime().progress(input),
  state: () => requireRuntime().state(),
  tool: input => requireRuntime().tool(input),
  delegation: input => requireRuntime().delegation(input),
  'delegation.readiness': input => runtime ? runtime.delegationReadiness(input) : { ready: false },
  'githubDraft.binding': input => requireRuntime().githubDraftBinding(input),
  'githubDraft.fileBinding': input => requireRuntime().githubDraftFileBinding(input),
  'githubDraft.readIssuedFile': input => requireRuntime().readDeliveredGithubFile(input),
  'githubDraft.remember': input => requireRuntime().rememberGithubDraft(input),
  'githubDraft.historyBinding': input => requireRuntime().githubDraftHistoryBinding(input),
  'githubDraft.observe': input => requireRuntime().observeGithubDraftHistory(input),
  'githubDraft.perform': input => requireRuntime().performGithubDraft(input),
  'githubDraft.inspect': input => requireRuntime().inspectGithubDraftBranches(input),
  'githubDraft.seed': input => requireRuntime().prepareGithubDraftSeed(input),
  'githubDraft.export': input => requireRuntime().exportGithubDraftCandidate(input),
  'githubDraft.performLocal': input => requireRuntime().performLocalGithubDraft(input),
  'lifecycle.delegation': input => runtime.lifecycleDelegation(input),
  'lifecycle.drain': input => runtime.drainDelegations(input),
  'artifact.authorize': input => requireRuntime().authorizeArtifact(input),
  'research.authorize': input => requireRuntime().authorizeResearch(input),
  'artifact.read': input => runtime.readArtifact(input),
  'artifact.readForHost': input => runtime.readArtifactForHost(input),
  management: input => requireRuntime().management(input),
  'capabilities.hold': input => requireRuntime().capabilitiesHold(input),
  'capabilities.activity': input => requireRuntime().capabilitiesActivity(input),
  'capabilities.freeze': input => requireRuntime().capabilitiesFreeze(input),
  'capabilities.configure': input => requireRuntime().capabilitiesConfigure(input),
  'capabilities.stop': input => requireRuntime().capabilitiesStop(input),
  'topology.prepare': input => requireRuntime().topologyPrepare(input),
  'topology.activity': () => requireRuntime().topologyActivity(),
  'topology.configure': input => requireRuntime().topologyConfigure(input),
  'topology.release': input => requireRuntime().topologyRelease(input),
  async close(input) {
    closing = true;
    if (runtime) await runtime.close(input);
    native?.close();
    return { stopped: true };
  },
});
process.once('disconnect', () => {
  const lostHost = !closing;
  closing = true;
  const deadline = setTimeout(() => process.exit(1), 5000);
  // A prior authenticated close keeps its stop semantics even if its acknowledgement was lost.
  const stopped = lostHost ? runtime?.hostDisconnected() : runtime?.close({ preserveDepartmentWaits: true });
  Promise.resolve(stopped).catch(() => {}).finally(() => { native?.close(); clearTimeout(deadline); process.exit(0); });
});
