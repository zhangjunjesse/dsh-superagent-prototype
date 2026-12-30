import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GithubCollectorStore } from './repo-registry.mjs';

function key({ accountLogin, repoSlug }) {
  return JSON.stringify([accountLogin.toLowerCase(), repoSlug.toLowerCase()]);
}

function invalidBatch() {
  throw Object.assign(new Error('GitHub 通知不完整，请重新读取。'), { code: 'INVALID_BATCH' });
}

function deliveryFailure(value) {
  // Never persist raw recipient messages or error bodies.
  try {
    const code = value?.status ?? value?.statusCode ?? value?.response?.status ?? value?.code;
    const statusCode = (typeof code === 'number' || typeof code === 'string') && /^[45]\d\d$/.test(code)
      ? Number(code) : null;
    return { statusCode, permanent: value?.ok === false ? value.permanent : undefined };
  } catch { /* A recipient can throw an arbitrary value. */ }
  return {};
}

function checkScope(envelope, scope) {
  for (const field of ['accountLogin', 'repoSlug']) {
    if (Object.hasOwn(envelope, field) &&
        (typeof envelope[field] !== 'string' || envelope[field].toLowerCase() !== scope[field])) invalidBatch();
  }
}

function cursorId(cursor) {
  // Key order can change when a provider reconstructs the same JSON cursor.
  const id = JSON.stringify(cursor, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  if (id === undefined || !isDeepStrictEqual(JSON.parse(id), cursor)) invalidBatch();
  return id;
}

// Each batch covers a contiguous interval, oldest first. Cursors are opaque
// JSON values. Neither timestamps nor their lexical order imply progress.
function indexBatches(batches, scope) {
  if (!Array.isArray(batches)) invalidBatch();
  const streams = new Map();
  for (const batch of batches) {
    const native = batch?.native === true;
    const events = batch?.events ?? (native ? [] : null);
    if (typeof batch?.streamKind !== 'string' || streams.has(batch.streamKind) ||
        !Array.isArray(events) || !native && batch.after === undefined) invalidBatch();
    checkScope(batch, scope);
    let seq = batch.after ?? 0;
    let ordered = batch.streamKind === 'notifications' && Number.isSafeInteger(seq) && seq >= 0;
    const offsets = new Map([[cursorId(batch.after ?? null), 0]]);
    for (const item of events) {
      if (item?.cursor == null || !Object.hasOwn(item, 'event')) invalidBatch();
      ordered &&= Number.isSafeInteger(item.cursor) && item.cursor > seq;
      seq = item.cursor;
      checkScope(item, scope);
      if (Object.hasOwn(item, 'streamKind') && item.streamKind !== batch.streamKind) invalidBatch();
      const id = cursorId(item.cursor);
      if (offsets.has(id)) invalidBatch();
      offsets.set(id, offsets.size);
    }
    if (native && !ordered) invalidBatch();
    streams.set(batch.streamKind, { events, offsets, native, ordered });
  }
  return streams;
}

/**
 * pollUpstream({ accountLogin, repoSlug, subscriptions, fencingToken, signal }) returns
 * [{ streamKind, after, events: [{ cursor, event }] }]. Include the oldest
 * outstanding position for each stream, using null before the first event.
 * A provider that has filled the shared inbox can return
 * [{ streamKind: 'notifications', native: true }] instead of an event array.
 * Each deliver(message) or deliver(orgId, event) callback must return true
 * or { ok: true } once it has durably accepted an event. Receivers should
 * deduplicate by subscription and cursor if the process dies between that
 * acknowledgment and the local SQLite commit.
 */
export class GithubCollector {
  #subscriptions = new Map();
  #pending = new Map();
  #closed = false;

  constructor({ store, ownerId = randomUUID(), leaseMs = 30_000, pageSize = 100, pollUpstream }) {
    if (typeof pollUpstream !== 'function') throw new TypeError('请先设置读取 GitHub 通知的方式。');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new TypeError('请指定每次读取的通知数量。');
    this.store = store instanceof GithubCollectorStore ? store : new GithubCollectorStore(store);
    this.ownerId = ownerId;
    this.leaseMs = leaseMs;
    this.pageSize = pageSize;
    this.pollUpstream = pollUpstream;
  }

  resetTransientRetries(orgId) {
    return this.store.resetTransientRetries(orgId);
  }

  subscribe({ accountLogin, repoSlug, subscriberOrgId, streamKind, deliver }) {
    if (this.#closed) throw new Error('已停止读取 GitHub 通知。');
    if (typeof deliver !== 'function') throw new TypeError('请先设置接收 GitHub 通知的方式。');
    const subscription = { accountLogin, repoSlug, subscriberOrgId, streamKind };
    this.store.getCursor(subscription); // Validate the entire identity before registering.
    const id = key(subscription);
    const subscribers = this.#subscriptions.get(id) ?? new Map();
    const recipient = JSON.stringify([subscriberOrgId, streamKind]);
    if (subscribers.has(recipient)) throw new Error('这个部门已订阅这类 GitHub 通知。');
    const entry = { subscriberOrgId, streamKind, deliver };
    subscribers.set(recipient, entry);
    this.#subscriptions.set(id, subscribers);
    return () => {
      if (subscribers.get(recipient) !== entry) return;
      subscribers.delete(recipient);
      if (!subscribers.size) this.#subscriptions.delete(id);
    };
  }

  poll({ accountLogin, repoSlug }) {
    if (this.#closed) return Promise.reject(new Error('已停止读取 GitHub 通知。'));
    const id = key({ accountLogin, repoSlug });
    const pending = this.#pending.get(id);
    if (pending) return pending.promise;
    const controller = new AbortController();
    const promise = Promise.resolve()
      .then(() => this.#collect({ accountLogin, repoSlug }, this.#subscriptions.get(id), controller))
      .finally(() => this.#pending.delete(id));
    this.#pending.set(id, { promise, controller });
    return promise;
  }

  async #collect(scope, subscribers, controller) {
    const { signal } = controller;
    signal.throwIfAborted();
    const result = { busy: false, delivered: 0, unacknowledged: 0 };
    if (!subscribers?.size) return result;
    let lease = this.store.acquireLease({ ...scope, ownerId: this.ownerId, leaseMs: this.leaseMs });
    if (!lease) return { ...result, busy: true };
    const { accountLogin, repoSlug, fence } = lease;
    const context = { accountLogin, repoSlug, fence, fencingToken: fence, signal };
    const renew = () => {
      signal.throwIfAborted();
      lease = this.store.renewLease(lease, this.leaseMs);
    };
    const timer = setInterval(() => {
      try { renew(); } catch (error) { controller.abort(error); }
    }, Math.max(1, Math.floor(this.leaseMs / 3)));
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    try {
      const entries = [...subscribers];
      const subscriptions = entries.map(([, { subscriberOrgId, streamKind }]) => {
        const prior = this.store.getCursor({ accountLogin, repoSlug, subscriberOrgId, streamKind });
        return { subscriberOrgId, streamKind, cursor: prior?.cursor ?? null, revision: prior?.revision ?? 0 };
      });
      const batches = await this.pollUpstream({ ...context, subscriptions: structuredClone(subscriptions) });
      renew();
      const streams = indexBatches(batches, context);
      let gap = false;
      await Promise.all(entries.map(async ([id, entry], i) => {
        const { subscriberOrgId, streamKind, deliver } = entry;
        const batch = streams.get(streamKind);
        if (!batch || subscribers.get(id) !== entry) return;
        const { events, offsets } = batch;
        const start = offsets.get(cursorId(subscriptions[i].cursor));
        if (!batch.native && start === undefined) {
          gap = true;
          return;
        }
        let { revision } = subscriptions[i];
        const subscription = { ...lease, leaseMs: this.leaseMs, subscriberOrgId, streamKind };
        const attempt = async ({ cursor, event }, attempts, contiguous, throughSeq) => {
          signal.throwIfAborted();
          this.store.assertLease(subscription);
          const message = { ...context, subscriberOrgId, streamKind, ...structuredClone({ cursor, event }) };
          let outcome;
          try {
            const response = await (deliver.length >= 2 ? deliver(subscriberOrgId, message.event) : deliver(message));
            outcome = response === true || response?.ok === true ? { accepted: true } : deliveryFailure(response);
          } catch (error) { outcome = deliveryFailure(error); }
          signal.throwIfAborted();
          if (subscribers.get(id) !== entry) {
            result.unacknowledged++;
            return;
          }
          const input = { ...subscription, cursor, cursorId: cursorId(cursor), expectedRevision: revision };
          const saved = this.store.recordDelivery(input, { ...outcome, attempts, contiguous, throughSeq });
          if (saved.cursor) revision = saved.cursor.revision;
          if (saved.delivered) result.delivered++;
          else result.unacknowledged++;
          return saved.cursor;
        };

        // Native inbox pages use keyset pagination. A transient failure can
        // hold the acknowledged cursor but never the page scan position.
        const prior = subscriptions[i].cursor ?? 0;
        const throughSeq = batch.ordered && Number.isSafeInteger(prior) &&
          this.store.lastNotificationSeq(subscription, batch.native ? undefined : events.at(-1)?.cursor);
        if (batch.native || throughSeq) {
          if (!throughSeq || throughSeq <= prior) return;
          const saved = this.store.advanceNotificationCursor({ ...subscription, expectedRevision: revision }, throughSeq);
          revision = saved?.revision ?? revision;
          let afterSeq = saved?.cursor ?? prior;
          while (afterSeq < throughSeq && subscribers.get(id) === entry) {
            const page = this.store.listDueNotifications(subscription, { afterSeq, throughSeq, limit: this.pageSize });
            if (!page.length || page.at(-1).seq <= afterSeq) break;
            for (const { seq, attempts, ...event } of page) {
              if (subscribers.get(id) !== entry) return;
              const item = events[offsets.get(cursorId(seq)) - 1] ?? { cursor: seq, event };
              await attempt(item, attempts, false, throughSeq);
              afterSeq = seq;
            }
            if (page.length < this.pageSize) break;
          }
          return;
        }

        // Non-native cursor values are opaque. Only the upstream's order
        // identifies contiguous progress; each lookup uses its exact key.
        let contiguous = true;
        for (let j = start; j < events.length && subscribers.get(id) === entry; j++) {
          signal.throwIfAborted();
          const { cursor } = events[j];
          const input = { ...subscription, cursor, cursorId: cursorId(cursor), expectedRevision: revision };
          const state = this.store.notificationState(input);
          if (!state.due) {
            if (state.status === 'pending') contiguous = false;
            if (contiguous) revision = this.store.saveCursor(input).revision;
            continue;
          }
          if (!await attempt(events[j], state.attempts, contiguous)) contiguous = false;
        }
      }));
      if (gap) {
        throw Object.assign(new Error('有些 GitHub 通知可能还没收到，请从上次确认的位置重新读取。'),
          { code: 'CURSOR_GAP' });
      }
      return result;
    } catch (error) {
      controller.abort(error);
      throw signal.reason;
    } finally {
      clearInterval(timer);
      try { this.store.releaseLease(lease); }
      catch (error) { if (error.code !== 'STALE_LEASE' || !signal.aborted) throw error; }
    }
  }

  close() {
    this.#closed = true;
    this.#subscriptions.clear();
    for (const { controller } of this.#pending.values()) controller.abort();
  }
}
