import { AsyncLocalStorage } from 'node:async_hooks';

// Some release callbacks wrap the manager without forwarding arguments.
// Keep the same authorization across those calls, isolated per startup.
/** @typedef {(record?: object) => boolean} ReleaseAuthorization */
/** @typedef {{service?: object, isAuthorized?: ReleaseAuthorization}} ReleaseScope */
/** @type {AsyncLocalStorage<ReleaseScope>} */
const releases = new AsyncLocalStorage();

/**
 * @template T
 * @param {object} service
 * @param {ReleaseAuthorization} isAuthorized
 * @param {(check: ReleaseAuthorization) => T} sync
 */
export async function withReleaseAuthorization(service, isAuthorized, sync) {
  /** @type {ReleaseScope} */
  const scope = { service, isAuthorized };
  try { return await releases.run(scope, sync, isAuthorized); }
  // Detached tasks started by syncOwners must not inherit this release.
  finally { scope.service = scope.isAuthorized = undefined; }
}

/** @param {object} [service] */
export function releaseAuthorization(service) {
  const scope = releases.getStore();
  if (!service || scope?.service === service) return scope?.isAuthorized;
}

// Node reports extended SQLite result codes in errcode. IOERR_READ is 266.
// Only the manager's read phase may use this classification.
/** @param {{errcode?: number, code?: string} | null | undefined} error */
export function transientRepositoryRead(error) {
  const code = error?.errcode;
  return code === 266 || (typeof code === 'number' && Number.isInteger(code) && (code & 255) === 5) ||
    error?.code === 'SQLITE_IOERR_READ' || error?.code === 'SQLITE_BUSY';
}
