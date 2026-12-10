/** Shared organization copy-seed schema, sanitization, digest calculation, and validation. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { SettingsSchema, type Settings } from '../policy.ts'
import { PromptConfigSchema, validatePromptConfig, type PromptConfig, type Prompts } from '../app/prompts.ts'
import { MachineValuesSchema, type MachineSettings, type MachineValues } from '../app/machine-settings.ts'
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
