import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { finishGameRun } from '@/lib/gameRuns'
import { isUuid, jsonError, readJson } from '@/lib/http'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  const body = await readJson(req)
  if (!body || !isUuid(body.runId)) return jsonError(400, 'invalid_request')

  const hour = body.playedAtHour
  const playedAtHour = Number.isInteger(hour) && (hour as number) >= 0 && (hour as number) <= 23
    ? (hour as number)
    : null

  try {
    const result = await finishGameRun(user.id, {
      runId: body.runId,
      responses: body.responses,
      playedAtHour,
    })
    if (!result.ok) return jsonError(result.status, result.error)
    return NextResponse.json(result.data, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('game/finish failed', err)
    return jsonError(500, 'server_error', 'Výsledek se nepodařilo uložit.')
  }
}
