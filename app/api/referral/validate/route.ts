import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

// Public route (used before signup). Answers only "is this code valid?" —
// the referral itself is resolved by the signup trigger, not by the client.
export async function GET(req: NextRequest) {
  const code = (req.nextUrl.searchParams.get('code') ?? '').trim().toUpperCase()
  const headers = { 'Cache-Control': 'no-store' }

  if (!/^[A-Z0-9]{4,16}$/.test(code)) {
    return NextResponse.json({ valid: false }, { headers })
  }

  const { data, error } = await createAdminClient()
    .from('profiles')
    .select('id')
    .eq('referral_code', code)
    .maybeSingle()

  if (error) {
    console.error('referral lookup failed', error)
    return NextResponse.json({ valid: false }, { status: 500, headers })
  }
  return NextResponse.json({ valid: Boolean(data) }, { headers })
}
