/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { windowsExecutableNames } from './infra/command-line.ts'
import { absolutePathPattern } from './infra/host-paths.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(absolutePathPattern()).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`以下设置在这里不生效，请按 docs/006-deployment.md 调整。\nConfiguration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')};`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
  accessMode: z.enum(['write', 'read-only']).optional(),
})
export type GithubAccessMode = NonNullable<z.infer<typeof GithubAccountsSchema>['accessMode']>
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

export interface Deployment extends Machine {
  repository: string
  github?: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  const windows = process.platform === 'win32'
  if (!windows && (/^[A-Za-z]:[\\/]/.test(name) || /^\\\\/.test(name))) {
    throw new Error(`${name} is a Windows path and is not an executable file on this system`)
  }
  const absolute = absolutePathPattern()
  const qualified = absolute.test(name)
  if (!qualified && (name.includes('/') || windows && /[\\:]/.test(name))) throw new Error(`${name} must be a command name or an absolute path`)
  const names = windows ? windowsExecutableNames(name) : [name]
  const candidates = qualified ? names : path.split(delimiter)
    .filter(dir => absolute.test(dir) && !(exclude && sameDirectory(dir, exclude))).flatMap(dir => names.map(name => join(dir, name)))
  for (const candidate of candidates) {
    try {
      const physical = realpathSync(candidate)
      if (exclude && (sameDirectory(dirname(physical), exclude) || sameDirectory(dirname(candidate), exclude))) continue
      const file = windows ? physical : candidate
      if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file }
    }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${qualified ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[], env?: Record<string, string>) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return (argv, env) => {
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    return process.platform === 'win32' ? runAsWorker(subprocess, argv, cwd, lifetime, { ...env, PATH: path })
      : runAsWorker(subprocess, ['env', `PATH=${path}`, ...Object.entries(env ?? {}).map(([name, value]) => `${name}=${value}`), ...argv], cwd, lifetime)
  }
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  push: z.boolean().nullish(), pull: z.boolean().nullish() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Only a local organization or an explicit host call can request a read-only probe. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? '',
  allowLocal = false, accessMode?: GithubAccessMode): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const readOnly = (accessMode ?? (allowLocal ? accounts.accessMode : 'write')) === 'read-only'
  const remote = accounts.repository
  // Local organizations do not need a repository or an account. A partially configured
  // GitHub connection still reports its original setup error instead of being ignored.
  if (allowLocal && !remote && !accounts.cli) return { ...machine, repository: '' }
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  // Both REST reads use the same existing CLI identity and are independent. Wait
  // for both so a failed repository read cannot become an unhandled rejection;
  // interpret them in the original order to preserve setup's error priority.
  const [identity, repositoryAccess] = await Promise.allSettled([
    probe([cli, 'api', 'user']),
    probe([cli, 'api', `repos/${remote}`, '--jq', readOnly
      ? '{name: .full_name, pull: .permissions.pull}' : '{name: .full_name, push: .permissions.push}']),
  ])
  if (identity.status === 'rejected') throw new SetupError('agentCliSignedOut', { output: reason(identity.reason) })
  const agent = parsed(GithubUser, identity.value)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  if (repositoryAccess.status === 'rejected') throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(repositoryAccess.reason) })
  const access = parsed(RepositoryAccess, repositoryAccess.value)
  if (!access || (readOnly ? access.pull : access.push) === undefined) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (readOnly) {
    if (access.pull !== true) throw new SetupError('repositoryUnreadable', { account: agent.login, repository })
  } else if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const env = { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' }
  const run = (...args: string[]): Promise<string> => (process.platform === 'win32' ? probe([cli, ...args], env)
    : probe(['env', ...Object.entries(env).map(([name, value]) => `${name}=${value}`), cli, ...args])).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
