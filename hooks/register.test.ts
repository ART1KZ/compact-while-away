import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const TOOL = 'mcp__compact-while-away__compact_session'
const NOW = Date.UTC(2026, 11, 12, 12, 0)
const MIN = 60_000
const ABOVE = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} }
const SUMMARY = { role: 'user' as const, text: 'summary', toolUses: [] }

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

/** Stands for the engine beneath the mod: usage, machine, clock, tool registry, compaction, spawn, prompts. */
function engine(on: On, usage: { tokens?: number; ttl?: '5m' | '1h'; isWarm?: boolean; expiresAt?: number }, compactSkip?: string) {
  const seen = { compactions: [] as (string | undefined)[], spawns: [] as string[][], prompts: [] as { text: string; wait?: boolean }[] }
  let releaseSpawn: () => void = () => {}
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-while-away__${e.name}` } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: { sysname: 'Windows_NT', release: '10.0.26300', machine: 'x86_64', packageManagers: [], runtimes: [] } }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW - 60 * MIN,
      context: { tokens: usage.tokens, window: 1_000_000 },
      rateLimits: [],
      promptCache: usage.ttl ? { ttl: usage.ttl, isWarm: usage.isWarm ?? true, expiresAt: usage.expiresAt } : undefined,
    },
  }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.compact', (_, e) => {
    seen.compactions.push(e.instructions)
    if (compactSkip) return { skip: compactSkip }
    return { messages: [SUMMARY], tokensBefore: 312_000, tokensAfter: 41_000 }
  })
  on('process.spawn', async function* (_, e) {
    seen.spawns.push([...e.argv])
    yield { stream: 'stdout', text: 'holding\r\n' }
    await new Promise<void>(resolve => { releaseSpawn = resolve })
    return { value: { code: 0, signal: null } }
  })
  on('prompt.submit', (_, e) => {
    seen.prompts.push({ text: e.text, wait: e.wait })
    return { text: e.text }
  })
  return { seen, clock, end: () => releaseSpawn() }
}


async function start($: Engine) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

async function band($: Engine) {
  const ui = await $.ui.mount({ plugin: 'compact-while-away', surface: 'desktop', component: 'AbovePrompt', props: ABOVE })
  const row = await ui.find({ type: 'Text' })
  await ui.unmount()
  return row?.text
}

test('the tool only queues; the compaction runs once the turn has ended', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 300_000, ttl: '1h' })
  await start($)

  await $.session.state({ status: 'busy' })
  const answer = await $.tool.run({ tool: TOOL, tool_use_id: 't1', instructions: 'keep the handoff' })
  expect(JSON.stringify(answer)).toContain('queued')
  expect(seen.compactions).toEqual([])

  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.compactions).toEqual(['keep the handoff'])
  expect(await band($)).toContain('on request')
})

test('a compaction notice stays until the person writes again', async ($, on) => {
  const { clock } = engine(on, { tokens: 300_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't2' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('compacted')

  await $.prompt.submit({ text: 'next task', wait: false, origin: { kind: 'composer' } })
  expect(await band($)).toBeUndefined()
})

test('a big warm conversation is held awake on AC once idle, and only once', async ($, on) => {
  const { seen, clock, end } = engine(on, { tokens: 300_000, ttl: '1h', expiresAt: NOW + 58 * MIN })
  await start($)
  await $.session.state({ status: 'idle' })
  await $.session.state({ status: 'idle' })
  await clock.settle()

  expect(seen.spawns.length).toBe(1)
  expect(seen.spawns[0]).toContain('-AcOnly')
  expect(seen.spawns[0]?.join(' ')).toContain('hold-awake.ps1')
  expect(await band($)).toContain('Waiting for idle compaction')
  end()
})

test('a small conversation is not held', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns).toEqual([])
})

test('idle compaction while away shows the away notice and ends the hold', async ($, on) => {
  const { seen, clock, end } = engine(on, { tokens: 300_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)

  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  expect(await band($)).toContain('while you were away')

  // stale size after a compaction must not start a new hold
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  end()
})

test('a manual /compact gets no notice', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] })
  expect(await band($)).toBeUndefined()
})

test('the limit notice enters a running turn once per window', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  const limits = (p: number) => ({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: p, resetsAt: '2026-12-12T18:00:00Z' }], changed: ['rateLimits' as const] })

  await $.session.state({ status: 'busy' })
  await $.session.measure(limits(94))
  await $.session.measure(limits(95.5))
  await $.session.measure(limits(97))
  await clock.settle()

  const ours = seen.prompts.filter(p => p.text.includes('compact_session'))
  expect(ours.length).toBe(1)
  expect(ours[0]?.wait).toBe(false)
})

test('no limit notice while idle', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 99 }], changed: ['rateLimits'] })
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session'))).toEqual([])
})

test('the hold ends by itself at its deadline', async ($, on) => {
  const { seen, clock, end } = engine(on, { tokens: 300_000, ttl: '1h', expiresAt: NOW + 58 * MIN })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(await band($)).toContain('Waiting')

  await clock.advance(62 * MIN)
  expect(await band($)).toBeUndefined()
  end()
})

test('the person writing ends the hold', async ($, on) => {
  const { seen, clock, end } = engine(on, { tokens: 300_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  await $.session.state({ status: 'busy' })
  await clock.settle()
  expect(await band($)).toBeUndefined()
  end()
})

test('a failed queued compaction shows the failure and does not retry', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' }, 'nothing to compact')
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't3' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.compactions.length).toBe(1)
  expect(await band($)).toContain('Could not compact')
})

test('a subagent cannot queue a compaction', async ($, on) => {
  engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  const answer = await $.tool.run({ tool: TOOL, tool_use_id: 't4', agentId: 'a1' })
  expect(JSON.stringify(answer)).toContain('Only the main conversation')
})
