// Store.save indexes the current settings document. Before a bounded history
// drops a reference, or an older profile receives a late decision, repair any
// missing links from the committed document in the same SQLite transaction.
// Never take a matter ID, a title, or a list of owners from a notification.
export function ensureWorkMatterLinks(store, workRef, conversationId) {
  if (!store?.db || typeof store.mattersForWork !== 'function') return 0;
  if (typeof workRef !== 'string' || !/^JW-[A-Za-z0-9-]{1,196}$/.test(workRef) ||
      typeof conversationId !== 'string' || !conversationId) return 0;
  if (!store.db.isTransaction) throw new Error('Matter links require the caller’s transaction');
  return store.db.prepare(`INSERT OR IGNORE INTO work_matter_links
    (work_ref,conversation_id,matter_id,created_at)
    SELECT ?,?,m.value->>'$.id',coalesce(m.value->>'$.createdAt','')
    FROM settings s, json_each(s.value,'$.matters') m
    WHERE s.id='projects-matters' AND m.value->>'$.conversationId' = ?
      AND json_type(m.value,'$.id')='text' AND length(m.value->>'$.id')>0
      AND EXISTS (SELECT 1 FROM json_each(m.value,'$.workRefs') r WHERE r.value=?)
      AND NOT EXISTS (SELECT 1 FROM work_matter_links l WHERE l.work_ref=? AND l.conversation_id=?
        AND l.matter_id=m.value->>'$.id' AND l.created_at=coalesce(m.value->>'$.createdAt',''))`)
    .run(workRef, conversationId, conversationId, workRef, workRef, conversationId).changes;
}

// The single-matter selection is an authorization boundary. A list attached
// for display never replaces that selection and never becomes a routing input.
export function projectWorkMatterIds(store, turns) {
  if (!store?.mattersForWork || !Array.isArray(turns)) return turns;
  const binding = store.sessionBinding?.();
  if (binding?.status !== 'ready') return turns;
  const cache = new Map();
  return turns.map(turn => {
    if (turn.conversationId !== binding.conversationId) return turn;
    const ids = new Set();
    const projected = {};
    for (const key of ['workRefs', 'gatewayReceipts']) {
      if (!Array.isArray(turn[key])) continue;
      projected[key] = turn[key].map(entry => {
        const ref = typeof entry === 'string' ? entry : entry?.workRef;
        if (!ref) return entry;
        if (!cache.has(ref)) cache.set(ref, store.mattersForWork(ref, binding.conversationId));
        const owners = cache.get(ref);
        for (const id of owners) ids.add(id);
        return owners.length && typeof entry === 'object' ? { ...entry, matterIds: owners } : entry;
      });
    }
    return ids.size ? { ...turn, ...projected, matterIds: [...ids] } : turn;
  });
}
