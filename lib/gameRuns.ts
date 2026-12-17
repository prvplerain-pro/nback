import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  calculateScoreBreakdown,
  expectedNLevel,
  generateTrials,
  isGameTrialList,
  isTrialResponseList,
  nextNLevel,
} from '@/lib/game'
import type { GameTrial } from '@/types'

// A game is started and finished on the server:
//  start  → the server picks N, generates the trials and remembers when it started
//  finish → the server scores the player's responses and records the result
//           atomically in SQL (public.finish_game_run), incl. the minimum duration.

type Failure = { ok: false; status: number; error: string }

export type StartedRun = {
  ok: true
  runId: string
  nLevel: number
  isRecovery: boolean
  trials: GameTrial[]
}

export async function startGameRun(userId: string): Promise<StartedRun | Failure> {
  const db = createAdminClient()

  const [profileRes, lastRes] = await Promise.all([
    db.from('profiles').select('keys, recovery_forfeited, high_score').eq('id', userId).maybeSingle(),
    db
      .from('game_sessions')
      .select('n_level, score')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])
  if (profileRes.error) throw profileRes.error
  if (lastRes.error) throw lastRes.error

  const profile = profileRes.data as { keys: number; recovery_forfeited: boolean; high_score: number } | null
  if (!profile) return { ok: false, status: 404, error: 'profile_not_found' }
  if (profile.keys === 0 && profile.recovery_forfeited) return { ok: false, status: 403, error: 'locked' }

  const last = lastRes.data as { n_level: number; score: number } | null
  const isRecovery = profile.keys === 0
  const nLevel = expectedNLevel({
    highScore: profile.high_score,
    isRecovery,
    lastSession: last ? { nLevel: last.n_level, score: last.score } : null,
  })
  const trials = generateTrials(nLevel)

  // One open game per user: starting a new one abandons the previous unfinished run.
  const cleanup = await db.from('game_runs').delete().eq('user_id', userId).is('finished_at', null)
  if (cleanup.error) throw cleanup.error

  const inserted = await db
    .from('game_runs')
    .insert({ user_id: userId, n_level: nLevel, is_recovery: isRecovery, trials })
    .select('id')
    .single()
  if (inserted.error) throw inserted.error

  return { ok: true, runId: (inserted.data as { id: string }).id, nLevel, isRecovery, trials }
}

export type FinishedRun = { ok: true; data: FinishedRunData }

export type FinishedRunData = {
  nLevel: number
  score: number
  positionScore: number
  audioScore: number
  newKeys: number
  newHighScore: number
  newConsecutive: number
  recoveryForfeited: boolean
  isRecovery: boolean
  passed: boolean
  streakDays: number
  sessionsToday: number
  dailyGoalReached: boolean
  suggestedN: number
}

type FinishRpcResult =
  | { error: string }
  | {
      nLevel: number
      score: number
      keys: number
      highScore: number
      consecutive: number
      recoveryForfeited: boolean
      recovery: boolean
      passed: boolean
      streakDays: number
      sessionsToday: number
      dailyGoalReached: boolean
    }

const RPC_ERROR_STATUS: Record<string, number> = {
  run_not_found: 404,
  profile_not_found: 404,
  run_already_finished: 409,
  run_expired: 410,
  too_fast: 422,
  invalid_score: 400,
  locked: 403,
}

export async function finishGameRun(
  userId: string,
  input: { runId: string; responses: unknown; playedAtHour: number | null }
): Promise<FinishedRun | Failure> {
  const db = createAdminClient()

  const { data: run, error } = await db
    .from('game_runs')
    .select('n_level, trials, finished_at')
    .eq('id', input.runId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!run) return { ok: false, status: 404, error: 'run_not_found' }

  const { n_level: nLevel, trials, finished_at: finishedAt } = run as {
    n_level: number
    trials: unknown
    finished_at: string | null
  }
  if (finishedAt) return { ok: false, status: 409, error: 'run_already_finished' }
  if (!isGameTrialList(trials)) throw new Error(`game run ${input.runId} has malformed trials`)
  if (!isTrialResponseList(input.responses, trials.length)) {
    return { ok: false, status: 400, error: 'invalid_responses' }
  }

  const score = calculateScoreBreakdown(trials, nLevel, input.responses)

  const rpc = await db.rpc('finish_game_run', {
    p_run_id: input.runId,
    p_user_id: userId,
    p_score: score.overall,
    p_position_score: score.position,
    p_audio_score: score.audio,
    p_played_at_hour: input.playedAtHour,
  })
  if (rpc.error) throw rpc.error

  const result = rpc.data as FinishRpcResult
  if ('error' in result) {
    return { ok: false, status: RPC_ERROR_STATUS[result.error] ?? 400, error: result.error }
  }

  return {
    ok: true,
    data: {
      nLevel: result.nLevel,
      score: score.overall,
      positionScore: score.position,
      audioScore: score.audio,
      newKeys: result.keys,
      newHighScore: result.highScore,
      newConsecutive: result.consecutive,
      recoveryForfeited: result.recoveryForfeited,
      isRecovery: result.recovery,
      passed: result.passed,
      streakDays: result.streakDays,
      sessionsToday: result.sessionsToday,
      dailyGoalReached: result.dailyGoalReached,
      suggestedN: result.recovery ? result.nLevel : nextNLevel(result.nLevel, score.overall),
    },
  }
}
