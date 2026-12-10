import { describe, expect, it } from 'vitest'
import {
  computeCopySeedDigest,
  sanitizeCopiedSettings,
  validateCopySeedBody,
} from '../src/process-runtime/copy-seed.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'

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
    expect(sanitized.policy.sources.github.allowed).toEqual([{ id: 'alice' }])
    expect(sanitized.sources.github.enabled).toBe(false)
    expect(sanitized.sources.github.config.cli).toBeUndefined()
    expect(sanitized.sources.github.config.repository).toBe('owner/src-repo')
    expect(sanitized.sources.feishu.enabled).toBe(false)
    expect(sanitized.sources.feishu.config.cli).toBeUndefined()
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
})
