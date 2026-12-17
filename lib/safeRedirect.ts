/**
 * Returns `raw` only if it is a path on this site ("/settings?x=1"),
 * otherwise `fallback`. Blocks "https://evil", "//evil", "/\evil" and tricks
 * with tabs/newlines that browsers strip from URLs.
 */
export function safeNextPath(raw: string | null | undefined, fallback = '/dashboard'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return fallback
  try {
    const base = 'http://local.invalid'
    const url = new URL(raw, base)
    if (url.origin !== base) return fallback
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return fallback
  }
}
