import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid, jsonError, readJson } from '@/lib/http'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  // is_admin is no longer writable by users, so reading it with their own session is safe.
  const { data: me } = await supabase
    .from('profiles')
    .select('is_admin')
    .eq('id', user.id)
    .single()
  if (me?.is_admin !== true) return jsonError(403, 'forbidden')

  const body = await readJson(req)
  const userId = body?.userId
  const reset = body?.reset === true
  const delta = body?.delta
  if (!isUuid(userId)) return jsonError(400, 'invalid_user_id')
  if (!reset && !(Number.isInteger(delta) && Math.abs(delta as number) <= 3)) {
    return jsonError(400, 'invalid_delta')
  }

  const { data: newKeys, error } = await createAdminClient().rpc('admin_adjust_keys', {
    p_user_id: userId,
    p_delta: reset ? 0 : delta,
    p_reset: reset,
  })
  if (error) {
    console.error('admin_adjust_keys failed', error)
    return jsonError(500, 'update_failed')
  }
  if (newKeys === null) return jsonError(404, 'user_not_found')

  return NextResponse.json({ newKeys })
}
