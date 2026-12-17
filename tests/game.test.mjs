// Unit tests for the pure game logic and the redirect guard.
// Run with: npm test   (Node >= 22.6 strips the TypeScript types itself)
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import * as game from '../lib/game.ts'
import { safeNextPath } from '../lib/safeRedirect.ts'

const t = (position, letter) => ({ position, letter })

describe('trials', () => {
  test('a game has N + 20 trials with valid positions and letters', () => {
    for (const n of [1, 2, 5, 20]) {
      const trials = game.generateTrials(n)
      assert.equal(trials.length, game.trialCount(n))
      assert.ok(game.isGameTrialList(trials))
      assert.ok(trials.every((x) => x.position !== 4), 'center cell is never used')
    }
  })

  test('matches compare with the trial N steps back', () => {
    const trials = [t(0, 'C'), t(1, 'H'), t(0, 'K'), t(2, 'H')]
    assert.deepEqual(game.getMatches(trials, 1, 2), { positionMatch: false, audioMatch: false })
    assert.deepEqual(game.getMatches(trials, 2, 2), { positionMatch: true, audioMatch: false })
    assert.deepEqual(game.getMatches(trials, 3, 2), { positionMatch: false, audioMatch: true })
  })
})

describe('scoring', () => {
  const trials = [t(0, 'C'), t(1, 'H'), t(0, 'K'), t(2, 'H'), t(5, 'K')]
  const n = 2
  const perfect = trials.map((_, i) => {
    const m = game.getMatches(trials, i, n)
    return { position: m.positionMatch, audio: m.audioMatch }
  })

  test('perfect answers score 100 %', () => {
    assert.deepEqual(game.calculateScoreBreakdown(trials, n, perfect), { position: 100, audio: 100, overall: 100 })
  })

  test('the first N trials are not scored', () => {
    const noisy = perfect.map((r, i) => (i < n ? { position: true, audio: true } : r))
    assert.equal(game.calculateScoreBreakdown(trials, n, noisy).overall, 100)
  })

  test('neither pressing everything nor doing nothing passes a level', () => {
    // 22 trials at N = 2 with 6 position and 6 letter matches among the 20 scored ones (~30 %).
    const positions = [0, 1, 2, 3, 5, 6, 7, 8]
    const letters = game.LETTERS
    const seq = Array.from({ length: 22 }, (_, i) => t(positions[i % 8], letters[(i * 3) % 8]))
    for (const i of [2, 5, 8, 11, 14, 17]) seq[i] = t(seq[i - 2].position, seq[i].letter)
    for (const i of [3, 6, 9, 12, 15, 18]) seq[i] = t(seq[i].position, seq[i - 2].letter)

    const spam = game.calculateScoreBreakdown(seq, 2, seq.map(() => ({ position: true, audio: true })))
    const idle = game.calculateScoreBreakdown(seq, 2, seq.map(() => ({ position: false, audio: false })))
    assert.equal(spam.overall, 30)
    assert.equal(idle.overall, 70)
    assert.ok(spam.overall < game.LEVEL_DOWN_THRESHOLD && idle.overall < game.LEVEL_DOWN_THRESHOLD)
  })

  test('response lists are validated strictly', () => {
    assert.ok(game.isTrialResponseList(perfect, trials.length))
    assert.equal(game.isTrialResponseList(perfect.slice(1), trials.length), false)
    assert.equal(game.isTrialResponseList([...perfect.slice(1), { position: 'yes', audio: false }], trials.length), false)
    assert.equal(game.isTrialResponseList(null, 0), false)
    assert.equal(game.isGameTrialList([t(4, 'C')]), false, 'center position')
    assert.equal(game.isGameTrialList([t(0, 'Z')]), false, 'unknown letter')
    assert.equal(game.isGameTrialList([]), false)
  })
})

describe('adaptive level', () => {
  test('>= 90 % goes up, < 80 % goes down, otherwise stays', () => {
    assert.equal(game.nextNLevel(3, 90), 4)
    assert.equal(game.nextNLevel(3, 89), 3)
    assert.equal(game.nextNLevel(3, 80), 3)
    assert.equal(game.nextNLevel(3, 79), 2)
  })

  test('levels stay within 1..20 whatever the input', () => {
    assert.equal(game.nextNLevel(1, 0), 1)
    assert.equal(game.nextNLevel(20, 100), 20)
    assert.equal(game.clampNLevel(Number.NaN), 1)
    assert.equal(game.clampNLevel(99), 20)
    assert.equal(game.clampNLevel(-5), 1)
  })

  test('recovery replays the high score; normal play follows the last session', () => {
    const last = { nLevel: 4, score: 95 }
    assert.equal(game.expectedNLevel({ highScore: 6, isRecovery: true, lastSession: last }), 6)
    assert.equal(game.expectedNLevel({ highScore: 6, isRecovery: false, lastSession: last }), 5)
    assert.equal(game.expectedNLevel({ highScore: 6, isRecovery: false, lastSession: null }), 6)
  })
})

describe('game day (Europe/Prague)', () => {
  test('the day changes at Czech midnight, in winter and in summer', () => {
    assert.equal(game.gameDay(new Date('2026-12-17T22:59:59Z')), '2026-12-17') // 23:59:59 CET
    assert.equal(game.gameDay(new Date('2026-12-17T23:00:00Z')), '2026-12-18') // 00:00 CET
    assert.equal(game.gameDay(new Date('2026-07-01T21:59:59Z')), '2026-07-01') // 23:59:59 CEST
    assert.equal(game.gameDay('2026-07-01T22:00:00Z'), '2026-07-02')
  })

  test('lastGameDays is continuous across a DST change', () => {
    const days = game.lastGameDays(4, new Date('2026-03-30T10:00:00Z'))
    assert.deepEqual(days, ['2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30'])
  })

  test('countdown to midnight, including 23 h and 25 h days', () => {
    const h = 3600_000
    assert.equal(game.msUntilGameDayEnd(new Date('2026-12-17T22:30:00Z')), 0.5 * h) // 23:30 CET
    // 2026-03-29 has 23 hours: from 00:30 CET to midnight CEST is 22.5 h
    assert.equal(game.msUntilGameDayEnd(new Date('2026-03-28T23:30:00Z')), 22.5 * h)
    // 2026-10-25 has 25 hours: from 00:30 CEST to midnight CET is 24.5 h
    assert.equal(game.msUntilGameDayEnd(new Date('2026-10-24T22:30:00Z')), 24.5 * h)
  })

  test('the client timing matches the minimum duration enforced in SQL', () => {
    assert.equal(game.TRIAL_MS, 3500)
  })
})

describe('safeNextPath', () => {
  test('keeps internal paths', () => {
    assert.equal(safeNextPath('/settings?complete=1#x'), '/settings?complete=1#x')
    assert.equal(safeNextPath('/subscribe'), '/subscribe')
  })

  test('rejects anything that could leave the site', () => {
    for (const bad of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      'javascript:alert(1)',
      'evil.example',
      '',
      null,
      undefined,
    ]) {
      assert.equal(safeNextPath(bad), '/dashboard', JSON.stringify(bad))
    }
  })
})
