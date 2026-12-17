// Pure game logic shared by the browser and the server (no imports with side effects).
// The rules that change keys live in SQL (finish_game_run / run_daily_check);
// keep the constants below in sync with supabase/migrations/*_security_hardening.sql.
import type { GameTrial } from '@/types'

export const LETTERS = ['C', 'H', 'K', 'L', 'Q', 'R', 'S', 'T'] as const
const POSITIONS = [0, 1, 2, 3, 5, 6, 7, 8] // center (4) never used

// ── Rules ──────────────────────────────────────────────────
export const MAX_KEYS = 3
export const DAILY_SESSION_GOAL = 14
export const RECOVERY_STREAK = 3
export const LEVEL_UP_THRESHOLD = 90
export const LEVEL_DOWN_THRESHOLD = 80
export const MIN_N_LEVEL = 1
export const MAX_N_LEVEL = 20

// ── Timing (ms) ────────────────────────────────────────────
export const STIMULUS_MS = 2500
export const RESPONSE_MS = 500 // window after stimulus ends
export const FEEDBACK_MS = 300
export const BETWEEN_MS = 200
export const TRIAL_MS = STIMULUS_MS + RESPONSE_MS + FEEDBACK_MS + BETWEEN_MS

export type TrialResponse = { position: boolean; audio: boolean }

export function trialCount(nLevel: number): number {
  return nLevel + 20
}

export function clampNLevel(n: number): number {
  if (!Number.isFinite(n)) return MIN_N_LEVEL
  return Math.min(MAX_N_LEVEL, Math.max(MIN_N_LEVEL, Math.round(n)))
}

// ── Trial generation ───────────────────────────────────────
export function generateTrials(nLevel: number): GameTrial[] {
  const totalTrials = trialCount(nLevel)
  const trials: GameTrial[] = []

  for (let i = 0; i < totalTrials; i++) {
    if (i >= nLevel && Math.random() < 0.3) {
      const prev = trials[i - nLevel]
      const roll = Math.random()
      // ~33% position match only, ~33% audio match only, ~33% both
      trials.push({
        position: roll < 0.67 ? prev.position : randomFrom(POSITIONS),
        letter:   roll > 0.33 ? prev.letter   : randomFrom(LETTERS),
      })
    } else {
      trials.push({
        position: randomFrom(POSITIONS),
        letter:   randomFrom(LETTERS),
      })
    }
  }
  return trials
}

// ── Ground truth for a given index ────────────────────────
export function getMatches(
  trials: GameTrial[],
  index: number,
  nLevel: number
): { positionMatch: boolean; audioMatch: boolean } {
  if (index < nLevel) return { positionMatch: false, audioMatch: false }
  return {
    positionMatch: trials[index].position === trials[index - nLevel].position,
    audioMatch:    trials[index].letter   === trials[index - nLevel].letter,
  }
}

// ── Final score calculation ────────────────────────────────
export function calculateScoreBreakdown(
  trials: GameTrial[],
  nLevel: number,
  responses: TrialResponse[]
): { position: number; audio: number; overall: number } {
  let posCorrect = 0
  let audioCorrect = 0
  let n = 0

  for (let i = nLevel; i < trials.length; i++) {
    const { positionMatch, audioMatch } = getMatches(trials, i, nLevel)
    const r = responses[i] ?? { position: false, audio: false }
    if (r.position === positionMatch) posCorrect++
    if (r.audio === audioMatch) audioCorrect++
    n++
  }

  if (n === 0) return { position: 0, audio: 0, overall: 0 }

  return {
    position: Math.round((posCorrect / n) * 100),
    audio:    Math.round((audioCorrect / n) * 100),
    overall:  Math.round(((posCorrect + audioCorrect) / (2 * n)) * 100),
  }
}

// ── Adaptive level ─────────────────────────────────────────
export function nextNLevel(currentN: number, scorePercent: number): number {
  if (scorePercent >= LEVEL_UP_THRESHOLD) return clampNLevel(currentN + 1)
  if (scorePercent < LEVEL_DOWN_THRESHOLD) return clampNLevel(currentN - 1)
  return clampNLevel(currentN) // 80–89 = stagnation
}

/** N the next game is played at — decided by the server, shown by the pages. */
export function expectedNLevel(input: {
  highScore: number
  isRecovery: boolean
  lastSession: { nLevel: number; score: number } | null
}): number {
  if (input.isRecovery || !input.lastSession) return clampNLevel(input.highScore)
  return nextNLevel(input.lastSession.nLevel, input.lastSession.score)
}

// ── Game day (must match public.game_day() in SQL) ─────────
export const GAME_TIME_ZONE = 'Europe/Prague'

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: GAME_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Calendar day ("YYYY-MM-DD") the moment belongs to in the game's time zone. */
export function gameDay(date: Date | string = new Date()): string {
  return dayFormat.format(typeof date === 'string' ? new Date(date) : date)
}

/** The last `count` game days, oldest first, ending today. */
export function lastGameDays(count: number, now: Date = new Date()): string[] {
  const today = new Date(`${gameDay(now)}T00:00:00Z`)
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(today)
    d.setUTCDate(today.getUTCDate() - (count - 1 - i))
    return d.toISOString().slice(0, 10)
  })
}

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: GAME_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** Offset of the game's time zone from UTC at the given instant, in ms. */
function zoneOffsetMs(instant: number): number {
  const parts = partsFormat.formatToParts(new Date(instant))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return asUtc - Math.floor(instant / 1000) * 1000
}

/**
 * Milliseconds until the current game day ends (next midnight in the game's
 * time zone). Correct on DST change days, which are 23 or 25 hours long.
 */
export function msUntilGameDayEnd(now: Date = new Date()): number {
  const [y, m, d] = gameDay(now).split('-').map(Number)
  const nextMidnightUtc = Date.UTC(y, m - 1, d + 1)
  // EU DST switches at 01:00 UTC, so the offset at 00:00 UTC of the next day
  // equals the offset at the local midnight we are looking for.
  const end = nextMidnightUtc - zoneOffsetMs(nextMidnightUtc)
  return Math.max(0, end - now.getTime())
}

// ── Validation of data coming over the network ─────────────
export function isTrialResponseList(value: unknown, length: number): value is TrialResponse[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every(
      (r) =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as TrialResponse).position === 'boolean' &&
        typeof (r as TrialResponse).audio === 'boolean'
    )
  )
}

export function isGameTrialList(value: unknown): value is GameTrial[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (t) =>
        typeof t === 'object' &&
        t !== null &&
        POSITIONS.includes((t as GameTrial).position) &&
        (LETTERS as readonly string[]).includes((t as GameTrial).letter)
    )
  )
}

function randomFrom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}
