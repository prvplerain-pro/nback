import { createHash, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { jsonError } from '@/lib/http'

function sameSecret(a: string, b: string): boolean {
  // Hash first so both buffers have equal length; compare in constant time.
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

// Vercel Cron sends "Authorization: Bearer $CRON_SECRET".
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  if (!secret) {
    console.error('CRON_SECRET is not set — refusing to run the daily check')
    return jsonError(500, 'not_configured')
  }
  if (!sameSecret(req.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return jsonError(401, 'unauthorized')
  }

  // Idempotent: settles every finished day exactly once, however often it runs.
  const { data, error } = await createAdminClient().rpc('run_daily_check')
  if (error) {
    console.error('run_daily_check failed', error)
    return jsonError(500, 'daily_check_failed')
  }
  return NextResponse.json(data)
}
