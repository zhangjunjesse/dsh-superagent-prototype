/** Shared organization copy-seed schema, sanitization, validation, and atomic lazy seed consumption. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { policyEffects, policyVersion, SettingsSchema, type Settings } from '../policy.ts'
import { PromptConfigSchema, validatePromptConfig, type PromptConfig, type Prompts } from '../app/prompts.ts'
import { MachineValuesSchema, type MachineSettings, type MachineValues } from '../app/machine-settings.ts'
import { changedPaths, promptsNotice, settingsNotice } from '../app/notices.ts'
import { setupChanged } from '../app/setup.ts'
import type { Runtime } from '../app/runtime.ts'
import type { Store } from '../app/store.ts'

export const COPY_SEED_FILE = 'copy-seed.json'
export const COPY_SEED_APPLIED_FILE = 'copy-seed.applied.json'
export const COPY_SEED_FAILED_FILE = 'copy-seed.failed.json'
export const DEFAULT_PROMPT_MAX_CHARS = 100_000

const InstanceIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)

export const CopyOriginSchema = z.object({
  kind: z.literal('copy'),
  requestId: z.string().min(1).max(120),
  sourceId: InstanceIdSchema,
}).strict()

export const CopySeedOriginMetaSchema = z.object({
  sourceId: InstanceIdSchema,
  sourceName: z.string().min(1).max(200),
  settingsRevision: z.number().int().nonnegative(),
  promptsRevision: z.number().int().nonnegative(),
  machineRevision: z.number().int().nonnegative(),
}).strict()

export const CopySeedBodySchema = z.object({
  settings: SettingsSchema,
  prompts: PromptConfigSchema,
  promptBaselines: z.record(z.string(), z.string()),
  machine: MachineValuesSchema,
}).strict()

export type CopySeedBody = z.infer<typeof CopySeedBodySchema>

export const CopySeedSchema = z.object({
  version: z.literal(1),
  requestId: z.string().min(1).max(120),
  instanceId: InstanceIdSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  origin: CopySeedOriginMetaSchema,
  settings: SettingsSchema,
  prompts: PromptConfigSchema,
  promptBaselines: z.record(z.string(), z.string()),
  machine: MachineValuesSchema,
}).strict()

export type CopySeed = z.infer<typeof CopySeedSchema>

export interface CopySourceSnapshot {
  settingsRevision: number
  settings: Settings
  promptsRevision: number
  prompts: PromptConfig
  promptBaselines: Record<string, string>
  machineRevision: number
  machine: MachineValues
}

function writeAtomicPrivateJson(file: string, value: unknown): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(value, null, 2) + '\n')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, file)
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalValue(entry)]),
    )
  }
  return value
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

export function computeCopySeedDigest(body: CopySeedBody): string {
  return createHash('sha256').update(canonicalJson({
    settings: body.settings,
    prompts: body.prompts,
    promptBaselines: body.promptBaselines,
    machine: body.machine,
  })).digest('hex')
}

export function sanitizeCopiedSettings(rawSettings: unknown): Settings {
  const parsed = SettingsSchema.parse(rawSettings)
  const sources = Object.fromEntries(
    Object.entries(parsed.sources)
      .filter(([id]) => id !== 'jarvis')
      .map(([id, source]) => {
        const config = structuredClone(source.config)
        delete config.cli
        return [id, { enabled: false, config }]
      }),
  )
  const policySources = Object.fromEntries(
    Object.entries(parsed.policy.sources)
      .filter(([id]) => id !== 'jarvis')
      .map(([id, part]) => [id, structuredClone(part)]),
  )
  return SettingsSchema.parse({
    paused: false,
    sources,
    policy: {
      rules: structuredClone(parsed.policy.rules),
      sources: policySources,
    },
    eval: structuredClone(parsed.eval),
    executor: {
      ...structuredClone(parsed.executor),
      directory: '',
    },
  })
}

export function validateCopySeedBody(
  body: unknown,
  { defaultPromptMaxChars = DEFAULT_PROMPT_MAX_CHARS }: { defaultPromptMaxChars?: number } = {},
): CopySeedBody {
  const parsed = CopySeedBodySchema.parse(body)
  if (parsed.settings.paused) throw new Error('Copied seed settings must not remain paused')
  if (Object.hasOwn(parsed.settings.sources, 'jarvis')) throw new Error('Copied seed settings must not include jarvis source')
  if (Object.hasOwn(parsed.settings.policy.sources, 'jarvis')) throw new Error('Copied seed settings must not include jarvis policy')
  for (const [id, source] of Object.entries(parsed.settings.sources)) {
    if (source.enabled) throw new Error(`Copied seed source "${id}" must start disabled`)
    if (typeof source.config.cli === 'string' && source.config.cli !== '') {
      throw new Error(`Copied seed source "${id}" must not retain host cli path`)
    }
  }
  if (parsed.settings.executor.directory !== '') throw new Error('Copied seed executor.directory must be empty before consumption')
  const maxChars = parsed.machine.promptMaxChars ?? defaultPromptMaxChars
  const prompts = validatePromptConfig(parsed.prompts, { savedOverrides: {}, maxChars })
  return {
    settings: parsed.settings,
    prompts,
    promptBaselines: parsed.promptBaselines,
    machine: parsed.machine,
  }
}

export function readCopySource(runtime: {
  store: Pick<Store, 'get' | 'settings'>
  prompts: Pick<Prompts, 'current'>
  machineSettings?: Pick<MachineSettings, 'view'>
}): CopySourceSnapshot {
  const settingsRevision = runtime.store.get(KV.settings.revision) ?? 0
  const settings = runtime.store.settings()
  const promptVersion = runtime.prompts.current()
  const promptBaselines: Record<string, string> = {}
  for (const override of Object.values(promptVersion.config.overrides ?? {})) {
    if (!override.base || Object.hasOwn(promptBaselines, override.base)) continue
    const text = runtime.store.get(KV.prompts.builtIn(override.base))
    if (typeof text === 'string') promptBaselines[override.base] = text
  }
  const machineView = runtime.machineSettings?.view()
  return {
    settingsRevision,
    settings,
    promptsRevision: promptVersion.revision,
    prompts: promptVersion.config,
    promptBaselines,
    machineRevision: machineView?.revision ?? 0,
    machine: machineView?.values ?? {},
  }
}

function buildTargetSettings(seed: CopySeed, identity: { deploymentId: string; principalId: string }, workspace: string): Settings {
  return SettingsSchema.parse({
    ...seed.settings,
    paused: false,
    sources: {
      ...seed.settings.sources,
      jarvis: { enabled: true, config: identity },
    },
    policy: {
      ...seed.settings.policy,
      sources: {
        ...seed.settings.policy.sources,
        jarvis: { allowed: [{ id: identity.principalId }], admission: {} },
      },
    },
    executor: {
      ...seed.settings.executor,
      directory: workspace,
    },
  })
}

function validateAndParseSeed(raw: unknown, instanceId: string, defaultPromptMaxChars: number): CopySeed {
  const seed = CopySeedSchema.parse(raw)
  if (seed.instanceId !== instanceId) throw new Error('复制配置的目标组织标识与当前实例不一致')
  const body: CopySeedBody = {
    settings: seed.settings,
    prompts: seed.prompts,
    promptBaselines: seed.promptBaselines,
    machine: seed.machine,
  }
  if (seed.digest !== computeCopySeedDigest(body)) throw new Error('复制配置摘要校验失败，文件可能已损坏')
  validateCopySeedBody(body, { defaultPromptMaxChars })
  return seed
}

export interface ConsumeCopySeedInput {
  stateDir: string
  instanceId: string
  workspace: string
  identity: { deploymentId: string; principalId: string }
  store: Store
  prompts: Prompts
  machineSettings?: MachineSettings
  defaultPromptMaxChars?: number
  /** Test seam to simulate a crash immediately after SQLite commit and before renaming the seed file. */
  afterCommitBeforeRename?: () => void
}

export type ConsumeCopySeedResult =
  | { consumed: false; failed: false }
  | { consumed: true; alreadyApplied: boolean; failed: false }
  | { consumed: false; failed: true; reason: string }

/**
 * Consume `<stateDir>/copy-seed.json` atomically during initialization.
 * Never throws so offline management remains openable when a seed is invalid or conflicts with existing settings.
 */
export function consumeCopySeed(input: ConsumeCopySeedInput): ConsumeCopySeedResult {
  const seedPath = join(input.stateDir, COPY_SEED_FILE)
  if (!existsSync(seedPath)) return { consumed: false, failed: false }
  let rawValue: unknown
  try {
    rawValue = JSON.parse(readFileSync(seedPath, 'utf8'))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    writeAtomicPrivateJson(join(input.stateDir, COPY_SEED_FAILED_FILE), {
      version: 1, failedAt: new Date().toISOString(), reason: `复制配置文件无法解析：${reason}`, seed: null,
    })
    unlinkSync(seedPath)
    return { consumed: false, failed: true, reason }
  }

  try {
    const seed = validateAndParseSeed(rawValue, input.instanceId, input.defaultPromptMaxChars ?? DEFAULT_PROMPT_MAX_CHARS)
    const copyOrigin = { sourceId: seed.origin.sourceId, sourceName: seed.origin.sourceName, requestId: seed.requestId }
    const outcome = input.store.atomic(() => {
      const marker = input.store.get(KV.copySeed.applied(seed.requestId))
      if (marker) {
        if (marker.digest === seed.digest) return 'already-applied' as const
        throw new Error('已应用的复制配置摘要与当前种子文件不一致')
      }
      if (input.store.get(KV.settings.revision) !== undefined) {
        throw new Error('当前组织已存在未带复制标记的设置版本，已中止覆盖以保护现有配置')
      }
      if (input.store.get(KV.prompts.revision) !== undefined) {
        throw new Error('当前组织已存在未带复制标记的提示词版本，已中止覆盖以保护现有配置')
      }
      const finalSettings = buildTargetSettings(seed, input.identity, input.workspace)
      input.store.saveSettings(finalSettings, {
        source: 'copy',
        copyOrigin,
        policyVersion: policyVersion(finalSettings),
        policyChanged: true,
        notified: [],
      })
      if (input.machineSettings && Object.keys(seed.machine).length > 0) {
        input.machineSettings.save(seed.machine, 0, { source: 'copy', copyOrigin })
      }
      for (const [base, text] of Object.entries(seed.promptBaselines)) {
        if (input.store.get(KV.prompts.builtIn(base)) === undefined) {
          input.store.set(KV.prompts.builtIn(base), text)
        }
      }
      input.prompts.save(seed.prompts, 0, 'copy', { copyOrigin })
      input.store.set(KV.copySeed.applied(seed.requestId), {
        digest: seed.digest,
        sourceId: seed.origin.sourceId,
        sourceName: seed.origin.sourceName,
        appliedAt: new Date().toISOString(),
      })
      return 'applied' as const
    })
    input.afterCommitBeforeRename?.()
    renameSync(seedPath, join(input.stateDir, COPY_SEED_APPLIED_FILE))
    return { consumed: true, alreadyApplied: outcome === 'already-applied', failed: false }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const origin = (rawValue && typeof rawValue === 'object' && 'origin' in rawValue)
      ? (rawValue as { origin?: unknown }).origin ?? null : null
    writeAtomicPrivateJson(join(input.stateDir, COPY_SEED_FAILED_FILE), {
      version: 1,
      failedAt: new Date().toISOString(),
      reason,
      origin,
      seed: rawValue,
    })
    if (existsSync(seedPath)) unlinkSync(seedPath)
    return { consumed: false, failed: true, reason }
  }
}

export function readCopySeedStatus(stateDir: string) {
  const failedPath = join(stateDir, COPY_SEED_FAILED_FILE)
  if (existsSync(failedPath)) {
    try {
      const data = JSON.parse(readFileSync(failedPath, 'utf8')) as { reason?: string; failedAt?: string; origin?: unknown; seed?: { origin?: unknown } }
      return { state: 'failed' as const, reason: data.reason || '复制配置应用失败', failedAt: data.failedAt || null, origin: data.origin ?? data.seed?.origin ?? null }
    } catch {
      return { state: 'failed' as const, reason: '复制配置状态文件已损坏', failedAt: null, origin: null }
    }
  }
  const appliedPath = join(stateDir, COPY_SEED_APPLIED_FILE)
  if (existsSync(appliedPath)) {
    try {
      const data = JSON.parse(readFileSync(appliedPath, 'utf8')) as { origin?: unknown }
      return { state: 'applied' as const, origin: data.origin ?? null }
    } catch {
      return { state: 'applied' as const, origin: null }
    }
  }
  const pendingPath = join(stateDir, COPY_SEED_FILE)
  if (existsSync(pendingPath)) {
    try {
      const data = JSON.parse(readFileSync(pendingPath, 'utf8')) as { origin?: unknown }
      return { state: 'pending' as const, origin: data.origin ?? null }
    } catch {
      return { state: 'pending' as const, origin: null }
    }
  }
  return { state: 'none' as const }
}

export async function reapplyCopySeed(input: {
  stateDir: string
  instanceId: string
  workspace: string
  identity: { deploymentId: string; principalId: string }
  runtime: Runtime
}): Promise<{ status: number; body: unknown }> {
  const failedPath = join(input.stateDir, COPY_SEED_FAILED_FILE)
  if (!existsSync(failedPath)) return { status: 404, body: { error: '没有待重新应用的复制配置' } }
  let failedRecord: { seed?: unknown }
  try { failedRecord = JSON.parse(readFileSync(failedPath, 'utf8')) as { seed?: unknown } }
  catch { return { status: 400, body: { error: '失败的复制配置记录已损坏，只能放弃复制配置并使用当前设置' } } }

  let seed: CopySeed
  try {
    seed = validateAndParseSeed(failedRecord.seed, input.instanceId, input.runtime.machine.promptMaxChars.get())
  } catch (error) {
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } }
  }

  const { runtime } = input
  const copyOrigin = { sourceId: seed.origin.sourceId, sourceName: seed.origin.sourceName, requestId: seed.requestId }
  const old = runtime.store.settings()
  const finalSettings = buildTargetSettings(seed, input.identity, input.workspace)
  const before = policyVersion(old), after = policyVersion(finalSettings)
  const scope = (version: Settings) => ({
    scope: (req: { source: string; meta: Record<string, unknown> }) => runtime.sources.scope(req, version),
  })
  const effects = before === after ? new Map() : policyEffects(runtime.store.tickets.open(), old, finalSettings, scope)
  const notified = [...effects.keys()]

  try {
    runtime.store.atomic(() => {
      runtime.store.saveSettings(finalSettings, {
        source: 'copy',
        copyOrigin,
        policyVersion: after,
        policyChanged: before !== after,
        notified,
      })
      const blocks = new Set<string>(['policy', 'eval', 'executor',
        ...Object.keys(old.sources).map(id => `source:${id}`),
        ...Object.keys(finalSettings.sources).map(id => `source:${id}`),
      ])
      for (const block of blocks) {
        runtime.store.set(KV.settings.block(block as never), runtime.store.blockRevision(block as never) + 1)
      }
      if (runtime.machineSettings && (Object.keys(seed.machine).length > 0 || runtime.machineSettings.view().revision > 0)) {
        runtime.machineSettings.save(seed.machine, runtime.machineSettings.view().revision, { source: 'copy', copyOrigin })
      }
      for (const [base, text] of Object.entries(seed.promptBaselines)) {
        if (runtime.store.get(KV.prompts.builtIn(base)) === undefined) {
          runtime.store.set(KV.prompts.builtIn(base), text)
        }
      }
      const savedPrompts = runtime.prompts.save(seed.prompts, runtime.prompts.current().revision, 'copy', { copyOrigin })
      runtime.store.set(KV.copySeed.applied(seed.requestId), {
        digest: seed.digest,
        sourceId: seed.origin.sourceId,
        sourceName: seed.origin.sourceName,
        appliedAt: new Date().toISOString(),
      })
      const changed = changedPaths(old, finalSettings)
      if (changed.length) runtime.sessions.notify(...settingsNotice('policy', changed))
      runtime.sessions.notify(...promptsNotice(savedPrompts.revision))
      if (before !== after) runtime.engine.policyChanged(before, after, effects)
    })
  } catch (error) {
    return { status: 400, body: { error: error instanceof Error ? error.message : String(error) } }
  }

  writeAtomicPrivateJson(join(input.stateDir, COPY_SEED_APPLIED_FILE), seed)
  unlinkSync(failedPath)
  if (finalSettings.executor.blockedCommands.join(' ') !== old.executor.blockedCommands.join(' ')) {
    await runtime.setup.blockCommands(finalSettings.executor.blockedCommands)
  }
  if (setupChanged(old, finalSettings) || !runtime.setup.configured()) {
    runtime.setup.restart()
  }
  return { status: 200, body: { applied: true, origin: seed.origin } }
}

export function discardCopySeed(stateDir: string): { discarded: boolean } {
  const failedPath = join(stateDir, COPY_SEED_FAILED_FILE)
  if (!existsSync(failedPath)) return { discarded: false }
  unlinkSync(failedPath)
  return { discarded: true }
}
