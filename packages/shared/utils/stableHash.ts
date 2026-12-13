export function stableHash(value: string): string {
  // FNV-1a keeps the cache key short while remaining deterministic across
  // desktop sessions and runtimes.
  let hash = 2166136261
  for (const char of value) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
