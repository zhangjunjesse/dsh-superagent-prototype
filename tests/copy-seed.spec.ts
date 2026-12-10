import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  COPY_SEED_APPLIED_FILE,
  COPY_SEED_FAILED_FILE,
  COPY_SEED_FILE,
  computeCopySeedDigest,
  consumeCopySeed,
  discardCopySeed,
  readCopySeedStatus,
  readCopySource,
  sanitizeCopiedSettings,
  validateCopySeedBody,
} from '../src/process-runtime/copy-seed.ts'
import { Store } from '../src/app/store.ts'
import { Prompts, builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { MachineSettings } from '../src/app/machine-settings.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'

describe('copy-seed shared sanitizer and validator', () => {
  it('strips host cli, jarvis identity, directory, pause, and disables sources while keeping policy and models', () => {
    const sanitized = sanitizeCopiedSettings({
      paused: true,
      sources: {
        jarvis: { enabled: true, config: { deploymentId: 'src-org', principalId: 'local-user' } },
        github: {
          enabled: true,
          config: {
            repository: 'owner/src-repo',
            cli: '/secret/path/gh',
            pollSeconds: 120,
            failuresBeforeError: 5,
            observeIssues: true,
            observePulls: true,
            observeComments: false,
            observeCi: true,
          },
        },
        feishu: { enabled: true, config: { cli: '/secret/lark', chats: [], directMessages: true, otherChats: 'none' } },
      },
      policy: {
        rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Do copy' }],
        sources: {
          jarvis: { allowed: [{ id: 'local-user' }], admission: {} },
          github: { allowed: [{ id: 'alice' }], admission: {} },
        },
      },
      eval: { mode: 'observe', timeoutSeconds: 120, model: { provider: 'p', model: 'm-router', reasoningEffort: 'high' } },
      executor: {
        model: { provider: 'p', model: 'm-worker' },
        maxWorkers: 8,
        directory: '/tmp/src-workspace',
        prepare: 'echo hi',
        blockedCommands: [],
      },
    })

    expect(sanitized.paused).toBe(false)
    expect(sanitized.sources.jarvis).toBeUndefined()
    expect(sanitized.policy.sources.jarvis).toBeUndefined()
    expect(sanitized.policy.sources.github?.allowed).toEqual([{ id: 'alice' }])
    expect(sanitized.sources.github?.enabled).toBe(false)
    expect(sanitized.sources.github?.config.cli).toBeUndefined()
    expect(sanitized.sources.github?.config.repository).toBe('owner/src-repo')
    expect(sanitized.sources.feishu?.enabled).toBe(false)
    expect(sanitized.sources.feishu?.config.cli).toBeUndefined()
    expect(sanitized.executor.directory).toBe('')
    expect(sanitized.executor.maxWorkers).toBe(8)
  })

  it('validates placeholders and respects machine.promptMaxChars while computing deterministic digests', () => {
    const sanitized = sanitizeCopiedSettings({})
    const envBase = builtInBase(builtInParts()['runtime/environment'].text)
    const bigText = 'x'.repeat(120_000)

    expect(() => validateCopySeedBody({
      settings: sanitized,
      prompts: {
        ...defaultPrompts(),
        overrides: { 'runtime/environment': { text: 'Missing placeholder', base: envBase } },
      },
      promptBaselines: { [envBase]: builtInParts()['runtime/environment'].text },
      machine: {},
    })).toThrow(/placeholders|variables/i)

    expect(() => validateCopySeedBody({
      settings: sanitized,
      prompts: { ...defaultPrompts(), communication: bigText },
      promptBaselines: {},
      machine: {},
    })).toThrow(/exceeds/i)

    const validRaised = validateCopySeedBody({
      settings: sanitized,
      prompts: {
        ...defaultPrompts(),
        communication: bigText,
        overrides: { 'runtime/environment': { text: 'Env: {variables}', base: envBase } },
      },
      promptBaselines: { [envBase]: builtInParts()['runtime/environment'].text },
      machine: { promptMaxChars: 200_000 },
    })
    expect(computeCopySeedDigest(validRaised)).toMatch(/^[a-f0-9]{64}$/)
    expect(computeCopySeedDigest(validRaised)).toBe(computeCopySeedDigest({
      machine: { promptMaxChars: 200_000 },
      promptBaselines: { [envBase]: builtInParts()['runtime/environment'].text },
      prompts: validRaised.prompts,
      settings: validRaised.settings,
    }))
  })

  it('consumes copy seed atomically, recovers from crash-before-rename, and writes failed file on pre-existing un-marked settings', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'copy-seed-spec-'))
    const machineBase = {
      stateDir: baseDir,
      promptMaxChars: { get: () => 100_000 } as never,
      admissionContextMaxPages: { get: () => 10 } as never,
      admissionContextTimeoutMs: { get: () => 15_000 } as never,
    }
    const sanitized = sanitizeCopiedSettings({
      paused: false,
      sources: { github: { enabled: true, config: { repository: 'org/dst', cli: '/old/gh', pollSeconds: 90, failuresBeforeError: 3, observeIssues: true, observePulls: false, observeComments: false, observeCi: false } } },
      eval: { mode: 'observe', timeoutSeconds: 120, model: { provider: 'p', model: 'router-m' } },
      executor: { model: { provider: 'p', model: 'worker-m' }, maxWorkers: 6, directory: '/old/ws', prepare: 'echo dst', blockedCommands: [] },
    })
    const envText = builtInParts()['runtime/environment'].text
    const envBase = builtInBase(envText)
    const body = validateCopySeedBody({
      settings: sanitized,
      prompts: { ...defaultPrompts(), communication: 'Copied comm', overrides: { 'runtime/environment': { text: 'Copied {variables}', base: envBase } } },
      promptBaselines: { [envBase]: envText },
      machine: { promptMaxChars: 150_000 },
    })
    const digest = computeCopySeedDigest(body)
    const seed = {
      version: 1 as const,
      requestId: 'req-seed-1',
      instanceId: 'target-org',
      digest,
      origin: { sourceId: 'src-org', sourceName: '源研发部', settingsRevision: 4, promptsRevision: 2, machineRevision: 1 },
      ...body,
    }

    // 1. Crash immediately after SQLite commit before renaming copy-seed.json -> recovers cleanly on second call.
    const state1 = join(baseDir, 'org1', 'state')
    mkdirSync(state1, { recursive: true })
    writeFileSync(join(state1, COPY_SEED_FILE), JSON.stringify(seed))
    expect(readCopySeedStatus(state1)).toMatchObject({ state: 'pending' })
    const store1 = new Store(join(state1, 'orchestrator.sqlite'))
    const ms1 = new MachineSettings(store1, machineBase)
    const prompts1 = new Prompts(store1, () => ms1.machine.promptMaxChars.get(), () => undefined, () => false)
    let crashRan = false
    expect(() => consumeCopySeed({
      stateDir: state1,
      instanceId: 'target-org',
      workspace: '/tmp/ws1',
      identity: { deploymentId: 'target-org', principalId: 'local-user' },
      store: store1,
      prompts: prompts1,
      machineSettings: ms1,
      afterCommitBeforeRename: () => { crashRan = true; throw new Error('simulated crash before rename') },
    })).not.toThrow()
    expect(crashRan).toBe(true)
    // Because the error happened after store.atomic committed, simulated crash fell into catch -> failed.json; verify real marker recovery:
    // Reset failed back to pending seed without changing SQLite to simulate a hard process exit before rename!
    const failedFile = join(state1, COPY_SEED_FAILED_FILE)
    expect(existsSync(failedFile)).toBe(true)
    rmSync(failedFile)
    writeFileSync(join(state1, COPY_SEED_FILE), JSON.stringify(seed))

    const second = consumeCopySeed({
      stateDir: state1,
      instanceId: 'target-org',
      workspace: '/tmp/ws1',
      identity: { deploymentId: 'target-org', principalId: 'local-user' },
      store: store1,
      prompts: prompts1,
      machineSettings: ms1,
    })
    expect(second).toEqual({ consumed: true, alreadyApplied: true, failed: false })
    expect(existsSync(join(state1, COPY_SEED_FILE))).toBe(false)
    expect(existsSync(join(state1, COPY_SEED_APPLIED_FILE))).toBe(true)
    expect(store1.settings().executor.maxWorkers).toBe(6)
    expect(store1.settings().executor.directory).toBe('/tmp/ws1')
    expect(store1.settings().sources.jarvis?.config).toEqual({ deploymentId: 'target-org', principalId: 'local-user' })
    expect(store1.get(KV.prompts.builtIn(envBase))).toBe(envText)
    expect(prompts1.current().source).toBe('copy')
    expect(prompts1.current().copyOrigin).toEqual({ sourceId: 'src-org', sourceName: '源研发部', requestId: 'req-seed-1' })
    expect(ms1.view().effective.promptMaxChars).toBe(150_000)
    const snap = readCopySource({ store: store1, prompts: prompts1, machineSettings: ms1 })
    expect(snap.promptBaselines[envBase]).toBe(envText)
    const hist = policyHistory(store1, new SourceRegistry(() => store1.settings(), new HealthBoard(), () => () => {}), '')
    expect(hist.items[0]?.source).toBe('copy')
    expect(hist.items[0]?.copyOrigin?.sourceName).toBe('源研发部')
    store1.db.close()

    // 2. Pre-existing settings created by an older version without marker -> refuses overwrite and writes failed file.
    const state2 = join(baseDir, 'org2', 'state')
    mkdirSync(state2, { recursive: true })
    const store2 = new Store(join(state2, 'orchestrator.sqlite'))
    store2.saveSettings(sanitizeCopiedSettings({ executor: { maxWorkers: 2, model: { provider: 'p', model: 'legacy' } } }))
    const ms2 = new MachineSettings(store2, machineBase)
    const prompts2 = new Prompts(store2, () => ms2.machine.promptMaxChars.get(), () => undefined, () => false)
    writeFileSync(join(state2, COPY_SEED_FILE), JSON.stringify(seed))
    const conflicted = consumeCopySeed({
      stateDir: state2,
      instanceId: 'target-org',
      workspace: '/tmp/ws2',
      identity: { deploymentId: 'target-org', principalId: 'local-user' },
      store: store2,
      prompts: prompts2,
      machineSettings: ms2,
    })
    expect(conflicted.failed).toBe(true)
    expect(readCopySeedStatus(state2).state).toBe('failed')
    expect(store2.settings().executor.maxWorkers).toBe(2)
    expect(JSON.parse(readFileSync(join(state2, COPY_SEED_FAILED_FILE), 'utf8')).seed.requestId).toBe('req-seed-1')
    expect(discardCopySeed(state2)).toEqual({ discarded: true })
    expect(readCopySeedStatus(state2).state).toBe('none')
    store2.db.close()
    rmSync(baseDir, { recursive: true, force: true })
  })
})
