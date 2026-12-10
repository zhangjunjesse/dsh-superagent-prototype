import type { ResearchSource } from './delegation-contract.ts'
import { suggestResearchCandidate } from './research-verification.ts'

interface Search {
  digest: string
  controller: AbortController
  callers: number
  reusable: boolean
  result: ReturnType<typeof suggestResearchCandidate>
}

/** One live search per original Worker. A duplicate native call may cancel independently. */
export class ResearchDraftSearches {
  private readonly searches = new Map<string, Search>()
  constructor(private readonly capacity: number) {}

  async run(assignmentId: string, snapshot: ResearchSource, signal: AbortSignal, authorize: (signal: AbortSignal) => Promise<void>) {
    signal.throwIfAborted()
    let search = this.searches.get(assignmentId)
    if (!search) {
      if (this.searches.size >= this.capacity) {
        const evict = [...this.searches].find(([, entry]) => entry.reusable)
        if (!evict) return { status: 'unavailable', reason: 'Research draft searches are busy' }
        this.searches.delete(evict[0])
      }
      const controller = new AbortController()
      const result = suggestResearchCandidate(snapshot, controller.signal, () => authorize(controller.signal))
      search = { digest: snapshot.digest, controller, callers: 0, reusable: false, result }
      this.searches.set(assignmentId, search)
      const entry = search
      const forget = () => { this.searches.delete(assignmentId) }
      void result.then(proposal => {
        if (proposal.status === 'proposed' && !controller.signal.aborted) entry.reusable = true
        else forget()
      }, forget)
    }
    if (search.digest !== snapshot.digest) throw new Error('Original research source changed')
    if (search.controller.signal.aborted) return { status: 'unavailable', reason: 'Previous research draft search is stopping' }
    const entry = search
    entry.callers++
    const cancelled = Promise.withResolvers<never>()
    const cancel = () => {
      if (--entry.callers === 0 && !entry.reusable) entry.controller.abort(signal.reason)
      cancelled.reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try {
      const result = await Promise.race([entry.result, cancelled.promise])
      signal.throwIfAborted()
      await authorize(signal)
      signal.throwIfAborted()
      return result
    } finally {
      signal.removeEventListener('abort', cancel)
      if (!signal.aborted) entry.callers--
      // Native cancellation of the final waiter acknowledges actual solver cleanup.
      if (entry.controller.signal.aborted) await entry.result.catch(() => {})
    }
  }
}
