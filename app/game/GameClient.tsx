'use client'
import { useCallback, useEffect, useReducer, useRef } from 'react'
import { useRouter } from 'next/navigation'
import type { GamePhase, GameTrial } from '@/types'
import {
  BETWEEN_MS,
  DAILY_SESSION_GOAL,
  FEEDBACK_MS,
  RECOVERY_STREAK,
  RESPONSE_MS,
  STIMULUS_MS,
  calculateScoreBreakdown,
  getMatches,
  isGameTrialList,
  trialCount,
  type TrialResponse,
} from '@/lib/game'
import { preloadAudio, speakLetter, unlockAudio } from '@/lib/audio'

function vibrate() {
  if (typeof navigator !== 'undefined' && navigator.vibrate) {
    navigator.vibrate(40)
  }
}

function responseBarBg(
  phase: GamePhase,
  pressed: boolean,
  targetCorrect: boolean | undefined
): string {
  if (phase === 'feedback') {
    if (pressed) {
      return targetCorrect ? 'rgba(74,222,128,0.2)' : 'rgba(248,113,113,0.2)'
    }
    if (targetCorrect) return 'rgba(74,222,128,0.2)'
    return 'rgba(255,255,255,0.03)'
  }
  return pressed ? 'rgba(108,92,231,0.4)' : 'rgba(255,255,255,0.03)'
}

// ── Server results ─────────────────────────────────────────
type SaveResult = {
  score: number
  positionScore: number
  audioScore: number
  suggestedN: number
  newKeys: number
  newConsecutive: number
  recoveryForfeited: boolean
  sessionsToday: number
}

const FINISH_ERRORS: Record<string, { message: string; retryable: boolean }> = {
  too_fast:             { message: 'Sezení proběhlo rychleji, než hra dovoluje, a nebylo uloženo.', retryable: false },
  run_expired:          { message: 'Sezení vypršelo (trvalo déle než hodinu). Začni nové.', retryable: false },
  run_not_found:        { message: 'Sezení už neplatí — nejspíš jsi mezitím začal(a) jiné. Začni nové.', retryable: false },
  run_already_finished: { message: 'Toto sezení už je uložené.', retryable: false },
  invalid_responses:    { message: 'Odpovědi se nepodařilo zpracovat. Začni nové sezení.', retryable: false },
  locked:               { message: 'Přístup je zamčený.', retryable: false },
}

// ── State ──────────────────────────────────────────────────
interface State {
  phase:         GamePhase
  runId:         string | null
  isRecovery:    boolean
  nLevel:        number
  trials:        GameTrial[]
  currentIndex:  number
  responses:     TrialResponse[]
  pressedPos:    boolean   // whether position key pressed this trial
  pressedAudio:  boolean   // whether audio key pressed this trial
  score:         number | null
  positionScore: number | null
  audioScore:    number | null
  starting:      boolean
  startError:    string | null
  saving:        boolean
  saveError:     { message: string; retryable: boolean } | null
  result:        SaveResult | null
}

type Action =
  | { type: 'START_REQUESTED' }
  | { type: 'START_FAILED'; message: string }
  | { type: 'START'; runId: string; nLevel: number; trials: GameTrial[]; isRecovery: boolean }
  | { type: 'SHOW_RESPONSE' }
  | { type: 'SHOW_FEEDBACK' }
  | { type: 'ADVANCE' }
  | { type: 'PRESS_POSITION' }
  | { type: 'PRESS_AUDIO' }
  | { type: 'SAVE_RETRY' }
  | { type: 'SAVE_DONE'; result: SaveResult }
  | { type: 'SAVE_FAILED'; message: string; retryable: boolean }

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'START_REQUESTED':
      return { ...state, starting: true, startError: null }
    case 'START_FAILED':
      return { ...state, starting: false, startError: action.message }
    case 'START':
      return {
        ...state,
        phase:         'stimulus',
        runId:         action.runId,
        isRecovery:    action.isRecovery,
        nLevel:        action.nLevel,
        trials:        action.trials,
        currentIndex:  0,
        responses:     [],
        pressedPos:    false,
        pressedAudio:  false,
        score:         null,
        positionScore: null,
        audioScore:    null,
        starting:      false,
        startError:    null,
        saving:        false,
        saveError:     null,
        result:        null,
      }
    case 'SHOW_RESPONSE':
      return state.phase === 'stimulus' ? { ...state, phase: 'response' } : state
    case 'SHOW_FEEDBACK':
      if (state.phase !== 'response') return state
      return {
        ...state,
        phase: 'feedback',
        responses: [...state.responses, { position: state.pressedPos, audio: state.pressedAudio }],
      }
    case 'ADVANCE': {
      if (state.phase !== 'feedback') return state
      if (state.currentIndex < state.trials.length - 1) {
        return {
          ...state,
          phase:        'stimulus',
          currentIndex: state.currentIndex + 1,
          pressedPos:   false,
          pressedAudio: false,
        }
      }
      // Local score for immediate display; the server computes the official one.
      const { overall, position, audio } = calculateScoreBreakdown(state.trials, state.nLevel, state.responses)
      return {
        ...state,
        phase: 'finished',
        score: overall,
        positionScore: position,
        audioScore: audio,
        saving: true,
      }
    }
    case 'PRESS_POSITION':
      return state.phase === 'response' || state.phase === 'stimulus'
        ? { ...state, pressedPos: !state.pressedPos }
        : state
    case 'PRESS_AUDIO':
      return state.phase === 'response' || state.phase === 'stimulus'
        ? { ...state, pressedAudio: !state.pressedAudio }
        : state
    case 'SAVE_RETRY':
      return state.phase === 'finished' ? { ...state, saving: true, saveError: null } : state
    case 'SAVE_DONE':
      return {
        ...state,
        saving: false,
        result: action.result,
        score: action.result.score,
        positionScore: action.result.positionScore,
        audioScore: action.result.audioScore,
      }
    case 'SAVE_FAILED':
      return { ...state, saving: false, saveError: { message: action.message, retryable: action.retryable } }
    default:
      return state
  }
}

const INIT: State = {
  phase: 'idle', runId: null, isRecovery: false, nLevel: 1, trials: [], currentIndex: 0,
  responses: [], pressedPos: false, pressedAudio: false,
  score: null, positionScore: null, audioScore: null,
  starting: false, startError: null, saving: false, saveError: null, result: null,
}

function isStartResponse(d: unknown): d is { runId: string; nLevel: number; trials: GameTrial[]; isRecovery: boolean } {
  if (typeof d !== 'object' || d === null) return false
  const o = d as Record<string, unknown>
  return typeof o.runId === 'string'
    && typeof o.nLevel === 'number'
    && typeof o.isRecovery === 'boolean'
    && isGameTrialList(o.trials)
    && o.trials.length === trialCount(o.nLevel)
}

// ── Component ──────────────────────────────────────────────
interface GameClientProps {
  initialNLevel: number
  isRecovery?: boolean
  consecutiveHighScores?: number
}

export default function GameClient({
  initialNLevel,
  isRecovery = false,
  consecutiveHighScores,
}: GameClientProps) {
  const router  = useRouter()
  const [state, dispatch] = useReducer(reducer, INIT)
  const startingRef = useRef(false)
  const savingRunRef = useRef<string | null>(null)

  const recoveryMode = state.runId ? state.isRecovery : isRecovery

  useEffect(() => {
    preloadAudio()
  }, [])

  // One timer per phase: stimulus → response window → feedback (+ pause) → next trial.
  useEffect(() => {
    let delay: number
    let next: Action
    switch (state.phase) {
      case 'stimulus':
        delay = STIMULUS_MS
        next = { type: 'SHOW_RESPONSE' }
        break
      case 'response':
        delay = RESPONSE_MS
        next = { type: 'SHOW_FEEDBACK' }
        break
      case 'feedback':
        delay = state.currentIndex >= state.trials.length - 1 ? FEEDBACK_MS : FEEDBACK_MS + BETWEEN_MS
        next = { type: 'ADVANCE' }
        break
      default:
        return
    }
    const id = setTimeout(() => dispatch(next), delay)
    return () => clearTimeout(id)
  }, [state.phase, state.currentIndex, state.trials.length])

  // Letter audio at the start of each stimulus.
  useEffect(() => {
    if (state.phase !== 'stimulus') return
    const trial = state.trials[state.currentIndex]
    if (trial) speakLetter(trial.letter)
  }, [state.phase, state.currentIndex, state.trials])

  // Send the responses; the server scores them and records the result.
  useEffect(() => {
    if (state.phase !== 'finished' || !state.saving || !state.runId) return
    if (savingRunRef.current === state.runId) return
    savingRunRef.current = state.runId

    fetch('/api/game/finish', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        runId: state.runId,
        responses: state.responses,
        playedAtHour: new Date().getHours(),
      }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          const known = FINISH_ERRORS[data?.error as string]
          dispatch({
            type: 'SAVE_FAILED',
            message: known?.message ?? 'Výsledek se nepodařilo uložit.',
            retryable: known ? known.retryable : true,
          })
          return
        }
        dispatch({
          type: 'SAVE_DONE',
          result: {
            score:              Number(data.score),
            positionScore:      Number(data.positionScore),
            audioScore:         Number(data.audioScore),
            suggestedN:         Number(data.suggestedN),
            newKeys:            Number(data.newKeys),
            newConsecutive:     Number(data.newConsecutive) || 0,
            recoveryForfeited:  data.recoveryForfeited === true,
            sessionsToday:      Number(data.sessionsToday) || 0,
          },
        })
      })
      .catch(() => {
        dispatch({ type: 'SAVE_FAILED', message: 'Výsledek se nepodařilo uložit — zkontroluj připojení.', retryable: true })
      })
      .finally(() => {
        savingRunRef.current = null
      })
  }, [state.phase, state.saving, state.runId, state.responses])

  const startRun = useCallback(async () => {
    if (startingRef.current) return
    startingRef.current = true
    unlockAudio()
    dispatch({ type: 'START_REQUESTED' })
    try {
      const res = await fetch('/api/game/start', { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (res.status === 403 && data?.error === 'locked') {
        router.push('/locked')
        return
      }
      if (res.status === 401) {
        router.push('/login?next=/game')
        return
      }
      if (!res.ok || !isStartResponse(data)) {
        dispatch({ type: 'START_FAILED', message: data?.message ?? 'Sezení se nepodařilo spustit. Zkus to znovu.' })
        return
      }
      dispatch({ type: 'START', runId: data.runId, nLevel: data.nLevel, trials: data.trials, isRecovery: data.isRecovery })
    } catch {
      dispatch({ type: 'START_FAILED', message: 'Sezení se nepodařilo spustit — zkontroluj připojení.' })
    } finally {
      startingRef.current = false
    }
  }, [router])

  // Keyboard
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.repeat) return
      if (e.key === 'a' || e.key === 'A') dispatch({ type: 'PRESS_POSITION' })
      if (e.key === 'l' || e.key === 'L') dispatch({ type: 'PRESS_AUDIO' })
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [])

  const trial       = state.trials[state.currentIndex]
  const isStimulus  = state.phase === 'stimulus'
  const totalTrials = state.trials.length
  const progress    = totalTrials > 0 ? (state.currentIndex / totalTrials) * 100 : 0

  const matches = trial && state.phase === 'feedback'
    ? getMatches(state.trials, state.currentIndex, state.nLevel)
    : null

  // ── Render: idle ────────────────────────────────────────
  if (state.phase === 'idle') {
    const totalTrialsCount = trialCount(initialNLevel)
    return (
      <main style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '32px', padding: '24px', background: 'var(--bg)', touchAction: 'manipulation' }}>

        {/* Logo */}
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--purple2)', letterSpacing: '.06em', marginBottom: '8px' }}>lock-iN</div>
          <div style={{ fontSize: '28px', fontWeight: 400, color: 'var(--text)', lineHeight: 1.2 }}>
            dual {initialNLevel}-back
          </div>
          <div style={{ fontSize: '13px', color: 'var(--text3)', marginTop: '6px' }}>{totalTrialsCount} pokusů</div>
        </div>

        {isRecovery && (
          <div style={{
            fontSize: '13px',
            color: '#a89aff',
            background: 'rgba(108,92,231,0.1)',
            border: '0.5px solid rgba(108,92,231,0.3)',
            borderRadius: '10px',
            padding: '10px 16px',
            textAlign: 'center',
            maxWidth: '280px',
          }}>
            recovery mód · {Math.min(consecutiveHighScores ?? 0, RECOVERY_STREAK)}/{RECOVERY_STREAK} sezení
            <br />
            <span style={{ fontSize: '11px', color: '#6b64a0' }}>
              překonej N-{initialNLevel} s ≥90 % přesností — jedno neúspěšné sezení recovery navždy uzavře
            </span>
          </div>
        )}

        {/* Mini grid preview - static 3x3 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: '6px', width: '120px' }}>
          {[0, 1, 2, 3, 4, 5, 6, 7, 8].map(i => (
            <div key={i} style={{
              aspectRatio: '1', borderRadius: '8px',
              background: i === 4 ? 'transparent' : 'rgba(255,255,255,0.04)',
              border: i === 4 ? 'none' : '0.5px solid var(--border)',
            }} />
          ))}
        </div>

        {/* Controls info */}
        <div style={{ display: 'flex', gap: '24px', fontSize: '12px', color: 'var(--text3)' }}>
          <div style={{ textAlign: 'center' }}>
            <div style={{ background: 'var(--bg2)', border: '0.5px solid var(--border2)', borderRadius: '6px', padding: '4px 10px', color: 'var(--purple2)', fontFamily: 'monospace', marginBottom: '4px' }}>A</div>
            <div>pozice</div>
          </div>
          <div style={{ textAlign: 'center' }}>
            <div style={{ background: 'var(--bg2)', border: '0.5px solid var(--border2)', borderRadius: '6px', padding: '4px 10px', color: 'var(--purple2)', fontFamily: 'monospace', marginBottom: '4px' }}>L</div>
            <div>písmeno</div>
          </div>
        </div>
        <p style={{ fontSize: '12px', color: 'var(--text3)', textAlign: 'center', maxWidth: '280px', lineHeight: 1.5, margin: '-8px 0 0' }}>
          Na telefonu klepni na velká tlačítka dole — A a L platí hlavně pro klávesnici.
        </p>

        {/* Start button */}
        <button
          type="button"
          disabled={state.starting}
          onPointerDown={() => { void startRun() }}
          style={{ background: 'var(--purple)', color: '#fff', border: 'none', padding: '13px 40px', borderRadius: '10px', fontSize: '14px', fontWeight: 500, cursor: state.starting ? 'default' : 'pointer', opacity: state.starting ? 0.6 : 1, transition: 'all .2s', touchAction: 'manipulation' }}
          onMouseOver={e => { e.currentTarget.style.background = '#7d6ef0' }}
          onMouseOut={e => { e.currentTarget.style.background = 'var(--purple)' }}>
          {state.starting ? 'připravuji…' : 'začít sezení'}
        </button>

        {state.startError && (
          <p role="alert" style={{ fontSize: '13px', color: '#f87171', textAlign: 'center', maxWidth: '280px', margin: '-12px 0 0' }}>
            {state.startError}
          </p>
        )}

      </main>
    )
  }

  // ── Render: finished ────────────────────────────────────
  if (state.phase === 'finished') {
    const score = state.score ?? 0
    const result = state.result
    const keyRegained = recoveryMode && result !== null && result.newKeys > 0
    const forfeited = recoveryMode && result !== null && result.recoveryForfeited
    const canPlayAgain = !keyRegained && !forfeited && !(state.saveError && !state.saveError.retryable && state.saveError.message === FINISH_ERRORS.locked.message)

    return (
      <Screen touchAction="manipulation">
        <h2 className="text-2xl font-bold">Session Complete</h2>
        <div className="text-7xl font-black" style={{ color: score >= 80 ? 'var(--success)' : score >= 60 ? 'var(--key-gold)' : 'var(--danger)' }}>
          {score}%
        </div>

        {state.positionScore !== null && state.audioScore !== null && (
          <div style={{ display: 'flex', gap: '16px', fontSize: '13px' }}>
            <div style={{ textAlign: 'center' }}>
              <div style={{ color: '#a89aff', fontWeight: 500 }}>{state.positionScore}%</div>
              <div style={{ color: '#3d3860', fontSize: '11px', marginTop: '2px' }}>pozice</div>
            </div>
            <div style={{ width: '0.5px', background: 'rgba(130,110,255,0.2)' }} />
            <div style={{ textAlign: 'center' }}>
              <div style={{ color: '#a89aff', fontWeight: 500 }}>{state.audioScore}%</div>
              <div style={{ color: '#3d3860', fontSize: '11px', marginTop: '2px' }}>písmeno</div>
            </div>
          </div>
        )}

        <p className="text-white/50">N-{state.nLevel} · {totalTrials} trials</p>

        {!recoveryMode && result && (
          <div style={{ width: '100%', maxWidth: '320px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--text3)', marginBottom: '8px' }}>
              <span>dnešní sezení</span>
              <span style={{ color: result.sessionsToday >= DAILY_SESSION_GOAL ? 'var(--success)' : 'var(--purple2)' }}>
                {Math.min(result.sessionsToday, DAILY_SESSION_GOAL)} / {DAILY_SESSION_GOAL}
              </span>
            </div>
            <div style={{ height: '4px', background: 'rgba(255,255,255,0.06)', borderRadius: '2px', overflow: 'hidden' }}>
              <div
                style={{
                  height: '100%',
                  borderRadius: '2px',
                  background: result.sessionsToday >= DAILY_SESSION_GOAL ? 'var(--success)' : 'var(--purple)',
                  width: `${Math.min((result.sessionsToday / DAILY_SESSION_GOAL) * 100, 100)}%`,
                  transition: 'width .4s ease',
                }}
              />
            </div>
            {result.sessionsToday >= DAILY_SESSION_GOAL && (
              <div style={{ fontSize: '12px', color: 'var(--success)', marginTop: '8px', textAlign: 'center' }}>
                ✓ denní cíl splněn
              </div>
            )}
          </div>
        )}

        {state.saving ? (
          <p className="text-white/30 text-sm animate-pulse">Saving...</p>
        ) : (
          <div className="space-y-3 text-center">
            {state.saveError && (
              <div role="alert" style={{ fontSize: '13px', color: '#f87171', maxWidth: '300px', margin: '0 auto', lineHeight: 1.5 }}>
                {state.saveError.message}
                {state.saveError.retryable && (
                  <div style={{ marginTop: '10px' }}>
                    <button
                      type="button"
                      onClick={() => dispatch({ type: 'SAVE_RETRY' })}
                      className="px-4 py-2 rounded-xl text-sm font-semibold border border-white/20 hover:border-white/40 transition-all"
                      style={{ color: '#e8e6ff' }}>
                      Zkusit uložit znovu
                    </button>
                  </div>
                )}
              </div>
            )}
            {!recoveryMode && result && (
              <div className="flex gap-2 justify-center">
                {Array.from({ length: 3 }).map((_, i) => (
                  <span key={i} className={`text-2xl ${i < result.newKeys ? 'flame-icon' : 'flame-icon empty'}`}>🔥</span>
                ))}
              </div>
            )}
            {recoveryMode && result && (
              <div style={{
                fontSize: '13px',
                color: result.recoveryForfeited ? '#f87171' : result.newKeys > 0 ? '#4ade80' : '#8a82c0',
                background: result.recoveryForfeited ? 'rgba(248,113,113,0.08)' : result.newKeys > 0 ? 'rgba(74,222,128,0.1)' : 'rgba(255,255,255,0.04)',
                border: `0.5px solid ${result.recoveryForfeited ? 'rgba(248,113,113,0.25)' : result.newKeys > 0 ? 'rgba(74,222,128,0.3)' : 'rgba(130,110,255,0.15)'}`,
                borderRadius: '10px',
                padding: '12px 16px',
                textAlign: 'center',
                maxWidth: '280px',
                margin: '0 auto',
              }}>
                {result.newKeys > 0
                  ? '🗝️ Klíč získán! Přístup obnoven.'
                  : result.recoveryForfeited
                    ? 'Recovery už není — další hra není. Pokračuj sdílením nebo předplatným.'
                    : `${result.newConsecutive}/${RECOVERY_STREAK} sezení splněno — pokračuj`}
              </div>
            )}
            {!recoveryMode && result && result.suggestedN !== state.nLevel && (
              <p className="text-sm" style={{ color: 'var(--accent)' }}>
                {result.suggestedN > state.nLevel ? '⬆️' : '⬇️'} Next session: N-{result.suggestedN}
              </p>
            )}
            <div className="flex w-full max-w-sm mx-auto flex-col gap-3 sm:flex-row sm:justify-center">
              {canPlayAgain && !(state.saveError?.retryable) && (
                <button
                  type="button"
                  disabled={state.starting}
                  onPointerDown={() => { void startRun() }}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl font-semibold transition-all hover:scale-105 min-h-[48px]"
                  style={{ background: 'var(--accent)', touchAction: 'manipulation', opacity: state.starting ? 0.6 : 1 }}>
                  {state.starting ? 'připravuji…' : 'Play Again'}
                </button>
              )}
              {keyRegained ? (
                <button
                  type="button"
                  onClick={() => router.push('/dashboard')}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl font-semibold transition-all hover:scale-105 min-h-[48px]"
                  style={{ background: 'var(--accent)', touchAction: 'manipulation' }}>
                  Dashboard
                </button>
              ) : forfeited ? (
                <>
                  <button
                    type="button"
                    onClick={() => router.push('/locked')}
                    className="w-full sm:w-auto px-6 py-3 rounded-xl font-semibold transition-all hover:scale-105 min-h-[48px]"
                    style={{ background: 'var(--accent)', touchAction: 'manipulation' }}>
                    Možnosti odemčení →
                  </button>
                  <button
                    type="button"
                    onClick={() => router.push('/dashboard')}
                    className="w-full sm:w-auto px-6 py-3 rounded-xl font-semibold border border-white/20 hover:border-white/40 transition-all min-h-[48px]"
                    style={{ touchAction: 'manipulation' }}>
                    Dashboard
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => router.push('/dashboard')}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl font-semibold border border-white/20 hover:border-white/40 transition-all min-h-[48px]"
                  style={{ touchAction: 'manipulation' }}>
                  Dashboard
                </button>
              )}
            </div>
            {state.startError && (
              <p role="alert" style={{ fontSize: '13px', color: '#f87171', margin: 0 }}>{state.startError}</p>
            )}
          </div>
        )}
      </Screen>
    )
  }

  const posTarget = matches?.positionMatch
  const audioTarget = matches?.audioMatch

  // ── Render: active game ─────────────────────────────────
  return (
    <>
      <main
        className="min-h-screen flex flex-col items-center justify-center px-4 gap-6"
        style={{
          touchAction: 'manipulation',
          paddingBottom: 'calc(80px + env(safe-area-inset-bottom, 0px))',
        }}
      >
        {/* Progress bar */}
        <div className="w-full max-w-sm h-1 rounded-full bg-white/10 shrink-0">
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{ width: `${progress}%`, background: 'var(--accent)' }}
          />
        </div>

        {/* N level + trial counter */}
        <div className="flex gap-6 text-sm text-white/40 shrink-0">
          <span>N-{state.nLevel}</span>
          <span>{state.currentIndex + 1} / {totalTrials}</span>
        </div>

        {/* 3×3 Grid — center cell (pos 4) always dark */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 'calc(min(2vmin, 8px))',
          }}
        >
          {[0, 1, 2, 3, 4, 5, 6, 7, 8].map(pos => {
            const isCenter = pos === 4
            const isActive = isStimulus && trial?.position === pos && !isCenter

            const borderColor = 'rgba(255,255,255,0.08)'

            return (
              <div
                key={pos}
                className="grid-cell flex items-center justify-center"
                style={{
                  width: 'calc(min(30vmin, 110px))',
                  height: 'calc(min(30vmin, 110px))',
                  background: isCenter ? 'transparent' : isActive ? 'var(--accent)' : 'rgba(255,255,255,0.03)',
                  borderWidth: isCenter ? 0 : 1,
                  borderStyle: 'solid',
                  borderColor: isCenter ? 'transparent' : borderColor,
                  boxShadow: isActive ? '0 0 32px var(--accent-glow)' : 'none',
                  opacity: isCenter ? 0 : 1,
                }}
              />
            )
          })}
        </div>

        {/* Current letter display */}
        <div
          className="text-6xl font-black tracking-widest shrink-0"
          style={{ color: isStimulus ? 'var(--accent)' : 'transparent', transition: 'color 0.15s' }}
        >
          {trial?.letter ?? 'C'}
        </div>
      </main>

      <div
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          display: 'flex',
          gap: 2,
          padding: 0,
          background: '#08080f',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
          zIndex: 50,
        }}
      >
        <button
          type="button"
          onPointerDown={() => {
            if (state.phase === 'feedback') return
            vibrate()
            dispatch({ type: 'PRESS_POSITION' })
          }}
          disabled={state.phase === 'feedback'}
          style={{
            flex: 1,
            minHeight: 80,
            background: responseBarBg(state.phase, state.pressedPos, posTarget),
            border: 'none',
            borderTop: '0.5px solid rgba(130,110,255,0.15)',
            color: '#a89aff',
            fontSize: 15,
            fontWeight: 500,
            cursor: state.phase === 'feedback' ? 'default' : 'pointer',
            touchAction: 'manipulation',
            WebkitTapHighlightColor: 'transparent',
            transition: 'background .15s',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
          }}
        >
          <span>pozice</span>
          <span style={{ fontSize: 11, color: '#3d3860', fontFamily: 'monospace' }}>A</span>
        </button>

        <button
          type="button"
          onPointerDown={() => {
            if (state.phase === 'feedback') return
            vibrate()
            dispatch({ type: 'PRESS_AUDIO' })
          }}
          disabled={state.phase === 'feedback'}
          style={{
            flex: 1,
            minHeight: 80,
            background: responseBarBg(state.phase, state.pressedAudio, audioTarget),
            border: 'none',
            borderTop: '0.5px solid rgba(130,110,255,0.15)',
            color: '#a89aff',
            fontSize: 15,
            fontWeight: 500,
            cursor: state.phase === 'feedback' ? 'default' : 'pointer',
            touchAction: 'manipulation',
            WebkitTapHighlightColor: 'transparent',
            transition: 'background .15s',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
          }}
        >
          <span>písmeno</span>
          <span style={{ fontSize: 11, color: '#3d3860', fontFamily: 'monospace' }}>L</span>
        </button>
      </div>
    </>
  )
}

// ── Sub-components ─────────────────────────────────────────
function Screen({ children, touchAction }: { children: React.ReactNode; touchAction?: React.CSSProperties['touchAction'] }) {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-8 px-4" style={{ touchAction }}>
      {children}
    </main>
  )
}
