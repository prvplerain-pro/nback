import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError } from '@/lib/http'

const SESSION_COLUMNS =
  'created_at, n_level, score, position_score, audio_score, duration_seconds, played_at_hour, trials'

// GET /api/user/export            → session history as CSV (Excel)
// GET /api/user/export?format=json → everything we store about the user (GDPR art. 15/20)
export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  const { data: sessions, error } = await supabase
    .from('game_sessions')
    .select(SESSION_COLUMNS)
    .eq('user_id', user.id)
    .order('created_at', { ascending: true })

  if (error) {
    console.error('export: sessions query failed', error)
    return jsonError(500, 'export_failed', 'Export se nepodařilo připravit.')
  }

  const date = new Date().toISOString().split('T')[0]
  const headers = { 'Cache-Control': 'no-store' }

  if (req.nextUrl.searchParams.get('format') === 'json') {
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('email, first_name, last_name, keys, high_score, consecutive_high_scores, recovery_forfeited, streak_days, sessions_today, last_session_date, last_played_at, subscription_status, referral_code, referred_by, created_at')
      .eq('id', user.id)
      .single()
    if (profileError) {
      console.error('export: profile query failed', profileError)
      return jsonError(500, 'export_failed', 'Export se nepodařilo připravit.')
    }

    const payload = {
      exportedAt: new Date().toISOString(),
      account: { id: user.id, email: user.email, createdAt: user.created_at },
      profile,
      sessions: sessions ?? [],
    }
    return new NextResponse(JSON.stringify(payload, null, 2), {
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="lockin-data-${date}.json"`,
      },
    })
  }

  const header = 'Datum,Čas (hod),N-level,Skóre %,Pozice %,Písmeno %,Délka (s),Počet pokusů'
  const rows = (sessions ?? []).map(s => [
    new Date(s.created_at).toLocaleDateString('cs-CZ'),
    s.played_at_hour ?? '',
    s.n_level,
    s.score,
    s.position_score ?? '',
    s.audio_score ?? '',
    s.duration_seconds ?? '',
    s.trials,
  ].join(','))

  const csv = [header, ...rows].join('\n')
  const bom = '﻿'

  return new NextResponse(bom + csv, {
    headers: {
      ...headers,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="lockin-data-${date}.csv"`,
    },
  })
}
