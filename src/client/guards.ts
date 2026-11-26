/** Dependency-free shape check for browser JSON boundaries. */
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
