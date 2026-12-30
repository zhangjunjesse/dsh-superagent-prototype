import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type Ticket } from '../src/core/index.ts'
import { PullRegistry, pullIdentity, pullRole, type PullGrant, type PullRole } from '../src/core/pull-registry.ts'
import { claimPull, observePull, readTicketPull, type PullContext } from '../src/sources/github-pull.ts'
import { pullBindingWriter } from '../src/app/tools/executor.ts'

const primary = { source: 'github', id: '17' }
const secondary = { source: 'github-pr', id: 'acme/client#17' }
const at = '2026-12-26T10:00:00.000Z'
function ticket(id: string, role?: PullRole, change?: Partial<PullGrant>): Ticket {
  const decisionId = 'decision-' + id
  const grant = { repoId: 'api', repository: 'Acme/API', prNumber: 17, thread: 'github:17', ticketId: id, decisionId,
    workRef: 'work-' + id, parentWorkRef: 'project-1', ...change }
  return { id, decisionId, title: id, assignments: [{ id: id + '-run', state: 'running', createdAt: at }],
    createdAt: at, updatedAt: at, channels: [], inputs: [], undelivered: [], origin: { triggerId: id, triggerIds: [id] },
    mandate: { strength: 'explicit', policyVersion: '1', scope: 'requested PR',
      actor: { source: 'delegation', id: 'parent' }, basis: { via: 'delegation', source: 'delegation',
        delegation: { parentInstanceId: 'parent', parentDecisionId: 'parent-decision', parentTicketId: 'parent-ticket',
          parentAssignmentId: 'assign-' + id, delegationId: 'delegate-' + id, tools: ['read'] } } },
    ...(role && { pullGrants: [{ ...grant, role }] }) }
}

function fixture(...tickets: Ticket[]) {
  const repo = new MemoryRepositories(), revoked = new Set<string>()
  for (const item of tickets) repo.tickets.save(item)
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({ paused: false, version: '1', revalidate: () => true, admitsInferred: () => false,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), evalTimeoutMs: 1000 }),
    delegation: { authorize: () => undefined, revalidate: mandate => mandate.basis.via === 'delegation'
      && !revoked.has(mandate.basis.delegation.delegationId) },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  return { engine, repo, registry: new PullRegistry(repo.tickets), revoked }
}

describe('F09 · original worker roles on mounted project repositories', () => {
  function mounted(skills: string[], prior?: PullRole) {
    const row = ticket('worker', prior, { workRef: 'work', parentWorkRef: undefined })
    const repository = 'acme/api', branch = 'sj/work/api', login = 'shared'
    row.execution = { name: row.id, directory: '.', assignment: row.id,
      taskBranchBindings: [{ repoId: 'api', repository, branch, login }] }
    const { engine, repo } = fixture(row)
    const state = new Map<string, unknown>([
      ['process-runtime:workspace-publication:worker-run', { ticketId: row.id, decisionId: row.decisionId, workRef: 'work' }],
      ['process-runtime:worker-capabilities:worker', { version: 1, skills, tools: ['read'] }],
    ])
    const pull = { number: 17, state: 'open', user: { login }, html_url: 'https://github.com/acme/api/pull/17',
      base: { repo: { full_name: repository } }, head: { ref: branch, sha: 'a'.repeat(40), repo: { full_name: repository } } }
    const read = vi.fn(async () => structuredClone(pull))
    const ctx = { configured: () => false, atomic: repo.atomic.bind(repo),
      state: { get: state.get.bind(state) }, recordPullBinding: pullBindingWriter(repo.tickets), readRepositoryPull: read,
      threads: { patch: vi.fn(), describe: vi.fn() }, triggers: repo.triggers,
      tickets: { ...repo.tickets, bindThread: engine.bindThread.bind(engine), threadClosed: engine.threadClosed.bind(engine) } } as unknown as PullContext
    return { read, pull, ctx, row, current: () => repo.tickets.get(row.id)! }
  }

  it.each([
    ['sj-development', 'sj-developer', 'author'], ['sj-independent-test', 'sj-qa-verifier', 'verifier'],
    ['sj-quality-review', 'sj-quality-reviewer', 'reviewer'], ['sj-release', 'sj-release-ops', 'releaser'],
    ['sj-ops', 'sj-release-ops', 'releaser'], ['sj-group-intake', 'sj-coordinator', 'coordinator'],
    ['sj-rd-management', 'sj-coordinator', 'coordinator'], ['sj-requirements', 'sj-requirements', 'requirements'],
  ] as const)('uses %s with the same read and claim role as %s, even on the author account', async (legacy, currentSkill, role) => {
    expect(pullRole(legacy)).toBe(role)
    expect(pullRole(currentSkill)).toBe(role)
    const { ctx, row, current } = mounted([legacy])
    const remote = await readTicketPull(ctx, row, 17, new AbortController().signal)
    expect(claimPull(ctx, row.id, remote)).toBeUndefined()
    expect(current().pullGrants).toEqual([expect.objectContaining({ role, workRef: 'work' })])
    expect(current().follows).toEqual([expect.objectContaining({ role, own: role === 'author' })])
  })

  it.each([
    { skills: ['sj-unknown-verifier'] }, { skills: [] }, { skills: ['sj-development', 'sj-independent-test'] },
    { skills: ['sj-quality-review'], prior: 'author' as const },
    { skills: ['sj-unknown-verifier'], prior: 'author' as const },
  ])('rejects missing, conflicting or stale roles before reading a PR %j', async ({ skills, prior }) => {
    const { ctx, read, row, pull, current } = mounted(skills, prior)
    await expect(readTicketPull(ctx, row, 17, new AbortController().signal)).rejects.toThrow(/权限/)
    expect(claimPull(ctx, row.id, pull)).toMatch(/权限/)
    expect(read).not.toHaveBeenCalled()
    expect(current().follows).toBeUndefined()
  })
})

describe('A-06a · authorized departmental references to a pull request', () => {
  it('registers the actual mounted dev, QA, review and release tickets atomically, without a default account or preloaded grants', async () => {
    const repoId = 'api', repository = 'acme/api', branch = 'sj/work/api'
    const signal = new AbortController().signal
    const skills = { dev: 'sj-developer', qa: 'sj-qa-verifier', review: 'sj-quality-reviewer', release: 'sj-release-ops',
      outsider: 'sj-qa-verifier', unbound: 'sj-quality-reviewer' }
    const state = new Map<string, unknown>()
    const records = Object.entries(skills).map(([id, skill]) => {
      const row = ticket(id), workRef = id === 'outsider' ? 'other' : 'work'
      row.execution = { name: id, directory: '.', assignment: id,
        taskBranchBindings: [{ repoId, repository, branch: id === 'dev' ? branch : 'sj/' + workRef + '/' + id, login: id }] }
      state.set('process-runtime:workspace-publication:' + row.assignments[0]!.id,
        { ticketId: id, decisionId: row.decisionId, workRef, state: 'active' })
      state.set('process-runtime:worker-capabilities:' + id, { version: 2, skills: [skill], tools: ['read'] })
      return row
    })
    const { engine, repo, registry, revoked } = fixture(...records)
    const pull = { number: 17, state: 'open', user: { login: 'dev' }, html_url: 'https://github.com/acme/api/pull/17',
      base: { repo: { full_name: repository } }, head: { ref: branch, sha: 'a'.repeat(40), repo: { full_name: repository } } }
    const read = vi.fn(async () => structuredClone(pull))
    const ctx = { configured: () => false, atomic: repo.atomic.bind(repo),
      state: { get: state.get.bind(state) }, recordPullBinding: pullBindingWriter(repo.tickets), readRepositoryPull: read,
      threads: { patch: vi.fn(), describe: vi.fn() }, triggers: repo.triggers,
      tickets: { ...repo.tickets, bindThread: engine.bindThread.bind(engine), threadClosed: engine.threadClosed.bind(engine) } } as unknown as PullContext
    const current = (id: string) => repo.tickets.get(id)!
    const fetch = (id: string) => readTicketPull(ctx, current(id), 17, signal)
    await expect(fetch('unbound')).rejects.toThrow(/权限/)
    const roles = { dev: 'author', qa: 'verifier', review: 'reviewer', release: 'releaser' }
    for (const [id, role] of Object.entries(roles)) {
      const remote = await fetch(id)
      expect(claimPull(ctx, id, remote, true)).toBeUndefined()
      expect(current(id).pullGrants).toBeUndefined()
      expect(current(id).follows).toBeUndefined()
      if (id === 'qa') {
        const broken = { ...ctx, threads: { ...ctx.threads, patch() { throw new Error('rollback') } } }
        expect(() => claimPull(broken, id, remote)).toThrow('rollback')
        expect(current(id).pullGrants).toBeUndefined()
        expect(repo.threads.get('github-pr:acme/api#17')?.subscriptions).toEqual(['dev'])
      }
      expect(claimPull(ctx, id, remote)).toBeUndefined()
      expect(claimPull(ctx, id, remote)).toBeUndefined()
      expect(current(id).pullGrants).toEqual([expect.objectContaining({ role, workRef: 'work', ticketId: id, repoId, prNumber: 17 })])
      expect(current(id).follows).toEqual([expect.objectContaining({ own: id === 'dev', repoId, repository, role, workRef: 'work' })])
      expect(current(id).completionPolicy?.requiredPulls).toEqual([{ repoId, prNumber: 17 }])
    }
    expect(registry.references(repoId, 17)).toHaveLength(4)
    const attempts = read.mock.calls.length
    await expect(fetch('outsider')).rejects.toThrow(/授权/)
    expect(claimPull(ctx, 'outsider', pull)).toMatch(/权限/)
    expect(current('outsider').pullGrants).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(attempts)
    read.mockImplementationOnce(async () => { revoked.add('delegate-qa'); return pull })
    await expect(fetch('qa')).rejects.toThrow(/授权/)
    revoked.clear()
    await observePull(ctx, { ...pull, repository, repoId, state: 'closed', merged: true, merged_at: at })
    for (const id of Object.keys(roles)) expect(current(id).follows?.[0]?.closed?.outcome).toBe('merged')
  })

  it('keeps five roles on one PR across replay and a store round trip, with independent ticket lifetimes', () => {
    const roles = ['author', 'verifier', 'reviewer', 'releaser', 'coordinator'] as const
    const { engine, repo, registry } = fixture(...roles.map(role => ticket(role, role)))
    for (const role of roles) engine.bindThread(role, primary, role === 'author')
    engine.bindThread('author', primary, false)
    engine.bindThread('verifier', primary, false)
    expect(repo.threads.get('github:17')!.subscriptions).toEqual(roles)
    const references = registry.references('api', 17)
    expect(references).toHaveLength(5)
    for (const role of roles) expect(references).toContainEqual(expect.objectContaining({
      ticketId: role, role, workRef: 'work-' + role, parentWorkRef: 'project-1', repository: 'acme/api' }))
    const restored = fixture(...JSON.parse(JSON.stringify(repo.tickets.list().reverse())))
    expect(restored.registry.references('api', 17)).toEqual(references)
    restored.engine.bindThread('reviewer', primary, false)
    restored.engine.stopTicket('author')
    expect(restored.registry.references('api', 17)).toHaveLength(4)
    restored.engine.threadClosed(primary, 'merged', at)
    expect(restored.registry.references('api', 17)).toEqual([])
    for (const role of roles.slice(1)) expect(restored.repo.tickets.get(role)?.follows?.[0]?.closed?.outcome).toBe('merged')
  })

  it('uses repository plus PR number and rechecks ownership when an old follow reopens', () => {
    const dev = ticket('dev', 'author')
    dev.pullGrants = [...dev.pullGrants!, { ...dev.pullGrants![0]!, thread: 'github-pr:acme/client#17',
      repoId: 'client', repository: 'acme/client' }]
    const { engine, registry, repo } = fixture(dev, ticket('other', 'author', { parentWorkRef: 'project-2' }))
    engine.bindThread('dev', primary, true)
    engine.bindThread('dev', secondary, true)
    engine.threadClosed(primary, 'closed', at)
    expect(registry.references('api', 17)).toEqual([])
    expect(registry.references('client', 17)).toHaveLength(1)
    engine.bindThread('dev', primary, true)
    expect(registry.references('api', 17)).toHaveLength(1)
    engine.threadClosed(primary, 'closed', at)
    engine.bindThread('other', primary, true)
    expect(() => engine.bindThread('dev', primary, true)).toThrow(/授权/)
    expect(repo.tickets.get('dev')?.follows?.[0]?.closed?.outcome).toBe('closed')
    expect(engine.unsubscribe('github-pr:acme/client#17')).toBe(true)
    expect(registry.references('client', 17)).toEqual([])
  })

  it('can add a verified grant after publication without promoting a legacy reference or rewriting its author', () => {
    const { engine, repo } = fixture(ticket('dev'), ticket('qa'))
    const registry = new PullRegistry(repo.tickets, mandate => mandate.basis.via === 'delegation')
    const dev = engine.bindThread('dev', primary, true)
    const grant = ticket('dev', 'author').pullGrants![0]!
    expect(() => registry.register(dev, grant)).toThrow(/授权/)
    expect(dev.pullGrants).toBeUndefined()
    Object.assign(dev.follows![0]!, { verifiedAuthor: 'alice', repoId: 'api', repository: 'acme/api' })
    repo.atomic(() => {
      registry.register(dev, grant)
      registry.register(dev, grant)
      expect(dev.pullGrants).toHaveLength(1)
      expect(dev.follows![0]!).toMatchObject({ verifiedAuthor: 'alice', role: 'author' })
      repo.tickets.save(dev)
      const qa = repo.tickets.get('qa')!
      registry.register(qa, ticket('qa', 'verifier').pullGrants![0]!)
      repo.tickets.save(qa)
      engine.bindThread('qa', primary, false)
    })
    expect(registry.references('api', 17)).toHaveLength(2)
    expect(() => registry.register(dev, { ...grant, parentWorkRef: 'other' })).toThrow(/授权/)
  })

  it('checks the parent coordinator against the original user request and the exact child decision', () => {
    const manager = ticket('parent-ticket', 'coordinator', { workRef: 'project-1', parentWorkRef: undefined })
    manager.decisionId = 'parent-decision'
    manager.pullGrants = [{ ...manager.pullGrants![0]!, decisionId: manager.decisionId }]
    manager.mandate.actor = { source: 'jarvis', id: 'alice' }
    manager.mandate.basis = { via: 'addressed', addressed: 'direct', source: 'jarvis',
      scope: { deploymentId: 'site', principalId: 'alice', workRef: 'project-1' } }
    const { engine, repo } = fixture(manager, ticket('qa', 'verifier'))
    engine.bindThread('qa', primary, false)
    const bound = engine.bindThread('parent-ticket', primary, false)
    bound.mandate.basis.scope!.workRef = 'project-2'
    repo.tickets.save(bound)
    expect(() => engine.bindThread('parent-ticket', primary, false)).toThrow(/授权/)
  })

  it('allows a delegated coordinator and its own children even when their direct parents differ', () => {
    const manager = ticket('manager', 'coordinator')
    const qa = ticket('qa', 'verifier')
    if (qa.mandate.basis.via === 'delegation') Object.assign(qa.mandate.basis.delegation,
      { parentTicketId: manager.id, parentDecisionId: manager.decisionId })
    const { engine, registry } = fixture(manager, qa)
    engine.bindThread('manager', primary, false)
    engine.bindThread('qa', primary, false)
    expect(registry.references('api', 17)).toHaveLength(2)
  })

  it('distinguishes an indexed follow from a current, revalidated grant', () => {
    const { engine, repo, revoked } = fixture(ticket('dev', 'author'), ticket('qa', 'verifier'))
    const registry = new PullRegistry(repo.tickets, mandate => mandate.basis.via === 'delegation'
      && !revoked.has(mandate.basis.delegation.delegationId))
    engine.bindThread('dev', primary, true)
    engine.bindThread('qa', primary, false)
    expect(registry.lookup('api', 17, 'qa')).toMatchObject({ role: 'verifier', workRef: 'work-qa' })
    expect(registry.resolve('api', 17, 'qa')).toMatchObject({ decisionId: 'decision-qa', ticketId: 'qa' })
    expect(registry.resolve('client', 17, 'qa')).toBeUndefined()
    revoked.add('delegate-qa')
    expect(() => registry.resolve('api', 17, 'qa')).toThrow(/授权/)
    expect(registry.resolve('api', 17, 'dev')?.role).toBe('author')
    engine.stopTicket('qa')
    expect(registry.lookup('api', 17, 'qa')).toBeUndefined()
  })

  it('does not let unrelated requests from one user claim a common parent or override a scoped child', () => {
    const root = (id: string, role: PullRole, parentWorkRef?: string) => {
      const item = ticket(id, role, { parentWorkRef })
      item.mandate.actor = { source: 'jarvis', id: 'alice' }
      item.mandate.basis = { via: 'addressed', addressed: 'direct', source: 'jarvis',
        scope: { deploymentId: 'site', principalId: 'alice', workRef: 'work-' + id } }
      return item
    }
    const qa = ticket('qa', 'verifier')
    qa.mandate.basis.scope = { workRef: 'other-work', parentWorkRef: 'project-1' }
    const { engine, repo } = fixture(root('dev', 'author'), root('other', 'reviewer', 'work-dev'), qa)
    engine.bindThread('dev', primary, true)
    expect(() => engine.bindThread('other', primary, false)).toThrow(/授权/)
    engine.stopTicket('dev')
    expect(() => engine.bindThread('qa', primary, false)).toThrow(/授权/)
    expect(repo.threads.get('github:17')?.subscriptions).toEqual(['dev'])
  })

  it.each([
    ['independent work', { parentWorkRef: 'project-2' }],
    ['different repository ID', { repoId: 'client' }],
    ['different repository name', { repository: 'acme/client' }],
    ['spoofed ticket', { ticketId: 'dev' }],
    ['stale decision', { decisionId: 'previous' }],
    ['different PR', { prNumber: 18 }],
    ['empty work reference', { workRef: ' ' }],
  ] as const)('rejects %s before a subscription escapes', (_scenario, grant) => {
    const { engine, repo } = fixture(ticket('dev', 'author'), ticket('qa', 'verifier', grant))
    engine.bindThread('dev', primary, true)
    expect(() => engine.bindThread('qa', primary, false)).toThrow(/授权/)
    expect(repo.threads.get('github:17')!.subscriptions).toEqual(['dev'])
    expect(repo.tickets.get('qa')!.follows).toBeUndefined()
  })

  it('rejects changed or revoked parent authority, duplicate authors and promotion of a verifier', () => {
    const peer = ticket('peer', 'reviewer')
    if (peer.mandate.basis.via === 'delegation') peer.mandate.basis.delegation.parentDecisionId = 'different'
    const { engine, revoked } = fixture(ticket('dev', 'author'), ticket('dev2', 'author'), ticket('qa', 'verifier'), peer)
    engine.bindThread('dev', primary, true)
    expect(() => engine.bindThread('peer', primary, false)).toThrow(/授权/)
    expect(() => engine.bindThread('dev2', primary, true)).toThrow(/授权/)
    expect(() => engine.bindThread('qa', primary, true)).toThrow(/授权/)
    revoked.add('delegate-dev')
    expect(() => engine.bindThread('qa', primary, false)).toThrow(/授权/)
    revoked.clear()
    engine.bindThread('qa', primary, false)
    expect(() => engine.bindThread('qa', primary, true)).toThrow(/授权/)
  })

  it('keeps external source ownership exclusive and ignores role claims on the thread', () => {
    const external = ticket('source')
    external.mandate.actor = { source: 'github', id: 'alice' }
    external.mandate.basis = { via: 'listed' }
    const child = ticket('child', 'reviewer')
    const { engine, registry } = fixture(external, child, ticket('unrelated'))
    const forged = { ...primary, ...child.pullGrants![0] }
    expect(engine.bindThread('source', primary, false).follows).toEqual([{ thread: 'github:17', own: false }])
    expect(() => engine.bindThread('child', primary, false)).toThrow(/授权/)
    expect(() => engine.bindThread('unrelated', forged, false)).toThrow(/授权/)
    expect(registry.references('github', 17)).toEqual([{ thread: 'github:17', repoId: 'github', prNumber: 17, ticketId: 'source' }])
    const other = { source: 'chat', id: 'ordinary' }
    engine.bindThread('unrelated', other, false)
    expect(engine.bindThread('source', other, false).follows).toContainEqual({ thread: 'chat:ordinary', own: false })
  })

  it('rejects aliases, contradictory metadata and invalid pull coordinates', () => {
    expect(() => pullIdentity({ thread: 'github-pr:acme/client#17', repository: 'acme/api' })).toThrow()
    expect(() => pullIdentity({ thread: 'github:9007199254740993' })).toThrow()
    const alias = 'github-pr:acme/api#17'
    const mounted = ticket('mounted', 'reviewer')
    mounted.execution = { name: 'worker', directory: '.', assignment: 'review',
      taskBranchBindings: [{ repoId: 'api', repository: 'acme/client', branch: 'task' }] }
    const { engine } = fixture(ticket('dev', 'author'), ticket('qa', 'verifier', { thread: alias }), mounted)
    expect(() => engine.bindThread('mounted', primary, false)).toThrow(/授权/)
    engine.bindThread('dev', primary, true)
    expect(() => engine.bindThread('qa', { source: 'github-pr', id: 'acme/api#17' }, false)).toThrow(/授权/)
  })
})
