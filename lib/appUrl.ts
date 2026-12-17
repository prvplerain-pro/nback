import 'server-only'

/** Public base URL of the app, used for Stripe redirects (never taken from the request). */
export function getAppUrl(): string {
  const url = process.env.NEXT_PUBLIC_APP_URL
  if (url) return url.replace(/\/+$/, '')
  if (process.env.NODE_ENV !== 'production') return 'http://localhost:3000'
  throw new Error('NEXT_PUBLIC_APP_URL is not set')
}
