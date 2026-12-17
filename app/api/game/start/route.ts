import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { startGameRun } from '@/lib/gameRuns'
import { jsonError } from '@/lib/http'

export async function POST() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return jsonError(401, 'unauthorized')

  try {
    const run = await startGameRun(user.id)
    if (!run.ok) return jsonError(run.status, run.error)
    return NextResponse.json(
      { runId: run.runId, nLevel: run.nLevel, isRecovery: run.isRecovery, trials: run.trials },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err) {
    console.error('game/start failed', err)
    return jsonError(500, 'server_error', 'Sezení se nepodařilo spustit.')
  }
}
