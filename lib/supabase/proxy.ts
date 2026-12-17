import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

/**
 * Refreshes Supabase auth cookies on each matched request.
 * Required for @supabase/ssr — without this, refresh token / session sync breaks.
 */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })
  // Responses that set auth cookies must never be cached by a CDN (another
  // user could receive the session); @supabase/ssr hands us the headers.
  let cacheHeaders: Record<string, string> = {}

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
          cacheHeaders = { ...cacheHeaders, ...headers }
          Object.entries(cacheHeaders).forEach(([key, value]) => supabaseResponse.headers.set(key, value))
        },
      },
    }
  )

  const {
    data: { user },
  } = await supabase.auth.getUser()

  // /admin jen pro přihlášené (role admin se ověřuje v app/admin/page.tsx)
  if (request.nextUrl.pathname.startsWith('/admin') && !user) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    url.search = ''
    url.searchParams.set('next', '/admin')
    const redirectResponse = NextResponse.redirect(url)
    // Copy refreshed/cleared cookies including their options (path, maxAge, …).
    supabaseResponse.cookies.getAll().forEach(cookie => redirectResponse.cookies.set(cookie))
    Object.entries(cacheHeaders).forEach(([key, value]) => redirectResponse.headers.set(key, value))
    return redirectResponse
  }

  return supabaseResponse
}
