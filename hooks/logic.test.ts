import { expect, test } from 'claude-code/testing'

import { copy, fmtTokens, holdPlan, limitCrossed } from './logic'

const MIN = 60_000
const now = 1_000_000_000
const base = { now, minTokens: 100_000, holdMinutes: 70 }

test('holds a big warm 1h conversation until the cache expiry plus a margin', () => {
  const plan = holdPlan({ ...base, tokens: 100_000, recacheTokens: 100_000, ttl: '1h', isWarm: true, expiresAt: now + 58 * MIN })
  expect(plan).toEqual({ hold: true, until: now + 61 * MIN })
})

test('never holds past holdMinutes, whatever the cache expiry says', () => {
  const plan = holdPlan({ ...base, tokens: 300_000, recacheTokens: 300_000, ttl: '1h', isWarm: true, expiresAt: now + 200 * MIN })
  expect(plan).toEqual({ hold: true, until: now + 70 * MIN })
})

test('without an expiry time holds for holdMinutes', () => {
  const plan = holdPlan({ ...base, tokens: 300_000, recacheTokens: 300_000, ttl: '1h', isWarm: true })
  expect(plan).toEqual({ hold: true, until: now + 70 * MIN })
})

test('does not hold a conversation under the minimum', () => {
  expect(holdPlan({ ...base, tokens: 99_999, recacheTokens: 99_999, ttl: '1h', isWarm: true })).toEqual({ hold: false, reason: 'small' })
})

test('does not hold on the five-minute cache', () => {
  expect(holdPlan({ ...base, tokens: 300_000, recacheTokens: 300_000, ttl: '5m', isWarm: true })).toEqual({ hold: false, reason: 'ttl' })
})

test('does not hold a cold cache', () => {
  expect(holdPlan({ ...base, tokens: 300_000, recacheTokens: 300_000, ttl: '1h', isWarm: false })).toEqual({ hold: false, reason: 'cold' })
})

test('does not hold a size the engine marks stale', () => {
  expect(holdPlan({ ...base, tokens: 300_000, ttl: '1h', isWarm: true })).toEqual({ hold: false, reason: 'stale' })
})

test('does not hold when the size is unknown', () => {
  expect(holdPlan({ ...base, ttl: '1h', isWarm: true })).toEqual({ hold: false, reason: 'unknown' })
})

test('does not hold when the expiry has already passed', () => {
  expect(holdPlan({ ...base, tokens: 300_000, recacheTokens: 300_000, ttl: '1h', isWarm: true, expiresAt: now - 5 * MIN })).toEqual({ hold: false, reason: 'cold' })
})

const fiveHour = (percentUsed: number, resetsAt = '2026-12-12T18:00:00Z') => ({ kind: 'five_hour', percentUsed, resetsAt })

const RESET = Date.parse('2026-12-12T18:00:00Z')
const T = RESET - 60 * MIN

test('limit: below the threshold is not crossed', () => {
  expect(limitCrossed([fiveHour(94.9)], 95, null, T)).toEqual({ crossed: false })
})

test('limit: at the threshold is crossed once per window, until the window resets', () => {
  const first = limitCrossed([fiveHour(95)], 95, null, T)
  expect(first).toEqual({ crossed: true, until: RESET, percent: 95 })
  expect(limitCrossed([fiveHour(97)], 95, RESET, T + 10 * MIN)).toEqual({ crossed: false })
  expect(limitCrossed([fiveHour(96, '2026-12-12T23:00:00Z')], 95, RESET, RESET + MIN).crossed).toBe(true)
})

test('limit: a reset time reported a little differently is still the same window', () => {
  expect(limitCrossed([fiveHour(96, '2026-12-12T18:00:01.000Z')], 95, RESET, T + 5 * MIN)).toEqual({ crossed: false })
})

test('limit: a reading of the warned window that arrives after its reset is not a new window', () => {
  expect(limitCrossed([fiveHour(97)], 95, RESET, RESET + MIN)).toEqual({ crossed: false })
})

test('limit: the next window is warned about even before five hours from the last notice', () => {
  const next = limitCrossed([fiveHour(95, '2026-12-12T23:00:00Z')], 95, RESET, RESET + 60 * MIN)
  expect(next).toEqual({ crossed: true, until: Date.parse('2026-12-12T23:00:00Z'), percent: 95 })
})

test('limit: without a reset time the window counts as five hours from the notice', () => {
  const first = limitCrossed([{ kind: 'five_hour', percentUsed: 96 }], 95, null, T)
  expect(first).toEqual({ crossed: true, until: T + 300 * MIN, percent: 96 })
  expect(limitCrossed([{ kind: 'five_hour', percentUsed: 98 }], 95, T + 300 * MIN, T + 30 * MIN)).toEqual({ crossed: false })
})

test('limit: only the five-hour window counts', () => {
  expect(limitCrossed([{ kind: 'seven_day', percentUsed: 99 }], 95, null, T)).toEqual({ crossed: false })
})

test('limit: threshold 0 turns it off', () => {
  expect(limitCrossed([fiveHour(100)], 0, null, T)).toEqual({ crossed: false })
})

test('formats token counts', () => {
  expect(fmtTokens(312_345)).toBe('312k')
  expect(fmtTokens(1_234_000)).toBe('1.2M')
  expect(fmtTokens(950)).toBe('950')
})

test('copy exists in both languages', () => {
  for (const lang of ['en', 'ru'] as const) {
    const c = copy(lang)
    expect(c.compacted('away', '14:32', 312_000, 41_000)).toContain('312k')
    expect(c.compacted('request', '14:32')).toContain('14:32')
    expect(c.compacted('other', '14:32', 312_000, 41_000)).toContain('14:32 · 312k → 41k')
    expect(c.limitNotice(95)).toContain('compact_session')
    expect(c.holding('15:40')).toContain('15:40')
  }
})
