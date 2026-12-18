import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { fmtTime } from './logic'

const TOOL = 'mcp__compact-while-away__compact_session'
const NOW = Date.UTC(2026, 11, 12, 12, 0)
const MIN = 60_000
const ABOVE = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} }
const SUMMARY = { role: 'user' as const, text: 'summary', toolUses: [] }

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]
type Usage = { tokens?: number; ttl?: '5m' | '1h'; isWarm?: boolean; expiresAt?: number; stale?: boolean }

/** Stands for the engine beneath the mod: usage, machine, clock, tool registry, compaction, spawn, prompts, turns. */
function engine(
  on: On,
  usage: Usage,
  opts: {
    compactSkip?: string
    compactDelayMs?: number
    headless?: boolean
    commandFails?: boolean
    idleMin?: string | null
    /** Compactions report the summarizer's request: a fresh one, not a summary computed ahead of time. */
    compactUsage?: boolean
    /** Every compaction but the precompute is vetoed, as a hook of another plugin might veto the mod's. */
    pluginSkip?: string
    /** The mod's own compaction (any but precompute, manual, auto) takes this long. */
    pluginDelayMs?: number
    /** ...and then fails, as $.session.compact does once a turn has started. */
    pluginThrows?: boolean
  } = {},
) {
  const seen = {
    compactions: [] as (string | undefined)[],
    commands: [] as string[],
    spawns: [] as string[][],
    killed: 0,
    prompts: [] as { text: string; wait?: boolean }[],
  }
  on('tool.register', (_, e) => ({ value: { tool: `mcp__compact-while-away__${e.name}` } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on, { now: NOW })
  on('session.machine', () => ({ value: { sysname: 'Windows_NT', release: '10.0.26300', machine: 'x86_64', packageManagers: [], runtimes: [] } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  // Claude Code's own idle-compaction threshold; the README's recommended setup lowers it to 100k.
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS' ? (opts.idleMin === undefined ? '100000' : opts.idleMin ?? undefined) : undefined }) as never)
  // A model request of the turn: a step on model 'tools' asks for a tool call, so the turn goes on.
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: e.model === 'tools' ? '' : 'done', toolUses: e.model === 'tools' ? [{ name: 'Bash', input: {} }] : [], stopReason: e.model === 'tools' ? 'tool_use' : 'end_turn', usage: null } as never
  })
  on('session.usage', () => ({
    value: {
      startedAt: NOW - 60 * MIN,
      context: { tokens: usage.tokens, window: 1_000_000 },
      rateLimits: [],
      promptCache: usage.ttl
        ? { ttl: usage.ttl, isWarm: usage.isWarm ?? true, expiresAt: usage.expiresAt, recacheTokens: usage.stale ? undefined : usage.tokens }
        : undefined,
    },
  }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.compact', async (_, e) => {
    // The desktop app runs Claude Code as an SDK session, where a plugin cannot compact directly.
    if (opts.headless && e.trigger !== 'manual' && e.trigger !== 'auto' && e.trigger !== 'precompute') {
      throw new Error('$.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt)')
    }
    const own = e.trigger !== 'manual' && e.trigger !== 'auto' && e.trigger !== 'precompute'
    if (own && opts.pluginDelayMs) await clock.sleep(opts.pluginDelayMs)
    if (own && opts.pluginThrows) throw new Error('$.session.compact: a turn is running')
    seen.compactions.push(e.instructions)
    if (opts.compactDelayMs) await clock.sleep(opts.compactDelayMs)
    if (opts.compactSkip) return { skip: opts.compactSkip }
    if (opts.pluginSkip && e.trigger !== 'precompute') return { skip: opts.pluginSkip }
    return {
      messages: [SUMMARY],
      tokensBefore: 312_000,
      tokensAfter: 41_000,
      ...(opts.compactUsage ? { usage: { input_tokens: 2, output_tokens: 3_000, cache_read_input_tokens: 312_000, cache_creation_input_tokens: 0 } } : {}),
    } as never
  })
  // The helper prints a heartbeat every 15 s, as hold-awake.ps1 does; leaving the loop kills it.
  on('process.spawn', async function* (_, e) {
    seen.spawns.push([...e.argv])
    try {
      for (;;) {
        yield { stream: 'stdout' as const, text: 'holding\r\n' }
        await clock.sleep(15_000)
      }
    } finally {
      seen.killed += 1
    }
  })
  // /compact runs a manual compaction and resolves once it is over; the test body plays that compaction.
  on('command.run', async (_, e) => {
    seen.commands.push(`/${e.command} ${e.args}`.trim())
    if (opts.commandFails) throw new Error('command refused')
    await clock.sleep(1_000)
    return {}
  })
  on('prompt.submit', (_, e) => {
    seen.prompts.push({ text: e.text, wait: e.wait })
    return { text: e.text }
  })
  return { seen, clock }
}

async function start($: Engine) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

/** The person types and sends a prompt. */
async function person($: Engine, text = 'next task') {
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
}

/** One model request of a main turn: `tools` when its response calls a tool (the turn goes on). */
async function step($: Engine, turnId: string, index: number, kind: 'tools' | 'text') {
  const stream = $.turn.step({ turnId, index, model: kind, messageCount: 1 } as never)
  for await (const _ of stream) { /* drain */ }
  return stream.result
}

/** A main turn ends with an answer, in the shape the engine raises. */
async function endTurn($: Engine, turnId: string) {
  await $.turn.complete({ answer: 'done', durationMs: 1_000, isAborted: false, turnId, reason: 'answer' })
}

async function band($: Engine) {
  const ui = await $.ui.mount({ plugin: 'compact-while-away', surface: 'desktop', component: 'AbovePrompt', props: ABOVE })
  const row = await ui.find({ type: 'Text' })
  await ui.unmount()
  return row?.text
}

const BIG: Usage = { tokens: 300_000, ttl: '1h', expiresAt: NOW + 58 * MIN }

// --- compaction on request ---

test('the tool only queues; the compaction runs once the turn has ended', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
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
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't2' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('compacted')

  await person($)
  expect(await band($)).toBeUndefined()
})

test('a notification that is not the person does not clear the notice', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't5' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.prompt.submit({ text: 'shell finished', wait: true, origin: { kind: 'task-notification' } } as never)
  expect(await band($)).toContain('compacted')
})

test('a failed queued compaction shows the failure and does not retry', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' }, { compactSkip: 'nothing to compact' })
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

test('a repeated idle during the requested compaction does not start a hold on the old size', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { compactDelayMs: 2_000 })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't6' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.session.state({ status: 'idle' })
  await clock.advance(3_000)
  expect(seen.compactions.length).toBe(1)
  expect(seen.spawns).toEqual([])
  expect(await band($)).toContain('on request')
})

test('in an SDK session (the desktop app) the requested compaction runs as /compact and is shown as requested', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { headless: true })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't7', instructions: 'keep the handoff' })
  await $.session.state({ status: 'idle' })
  await clock.advance(500)
  expect(seen.commands).toEqual(['/compact keep the handoff'])
  await $.session.compact({ trigger: 'manual', instructions: 'keep the handoff', messages: [SUMMARY] } as never)
  await clock.settle()
  expect(seen.compactions).toEqual(['keep the handoff'])
  expect(await band($)).toContain('on request')
  expect(seen.spawns).toEqual([])
})

test('a /compact the person types later is not shown as requested', async ($, on) => {
  const { clock } = engine(on, BIG, { headless: true })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't8' })
  await $.session.state({ status: 'idle' })
  await clock.advance(2_000) // our /compact has run and found nothing to compact
  await person($, '/compact')
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] } as never)
  await clock.settle()
  expect(await band($) ?? '').not.toContain('on request')
})

test('when /compact cannot run, the failure is shown', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' }, { headless: true, commandFails: true })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't9' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('Could not compact')
})

test('on a big conversation, a failed requested compaction stays shown while the laptop is held', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { compactSkip: 'nothing to compact' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't10' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(await band($)).toContain('Could not compact')
})

test('in an SDK session, on a big conversation, a refused /compact stays shown', async ($, on) => {
  const { clock } = engine(on, BIG, { headless: true, commandFails: true })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't11' })
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('Could not compact')
})

test('in an SDK session, a /compact that compacts nothing shows a failure and does not block the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { headless: true })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't12' })
  await $.session.state({ status: 'idle' })
  await clock.advance(2_000) // /compact resolved, and no compaction happened (vetoed, or nothing to compact)
  await clock.settle()
  expect(seen.commands.length).toBe(1)
  expect(await band($)).toContain('Could not compact')
  expect(seen.spawns.length).toBe(1)
})

test('in an SDK session, a /compact vetoed by a hook shows the reason', async ($, on) => {
  const { clock } = engine(on, BIG, { headless: true, compactSkip: 'blocked by a PreCompact hook' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.tool.run({ tool: TOOL, tool_use_id: 't13' })
  await $.session.state({ status: 'idle' })
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] } as never) // /compact's compaction, vetoed
  await clock.advance(2_000)
  await clock.settle()
  expect(await band($)).toContain('blocked by a PreCompact hook')
})

test('the tool is answered before the permission check, so the session never waits on a dialog', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  let asked = 0
  // Stands for core's permission path beneath the mod: it would open a dialog.
  on('tool.call', () => { asked += 1; return { deny: 'waiting for permission' } })
  await start($)
  await $.session.state({ status: 'busy' })
  const answer = await $.tool.call({ tool: TOOL, tool_use_id: 't14', instructions: 'keep it' } as never)
  expect(asked).toBe(0)
  expect(JSON.stringify(answer)).toContain('queued')
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('on request')
})

// --- keeping the laptop awake ---

test('a big warm conversation is held awake on AC once idle, and only once', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await $.session.state({ status: 'idle' })
  await clock.settle()

  expect(seen.spawns.length).toBe(1)
  expect(seen.spawns[0]).toContain('-AcOnly')
  expect(seen.spawns[0]).toContain('4242')
  expect(seen.spawns[0]?.join(' ')).toContain('hold-awake.ps1')
  expect(await band($)).toContain('Waiting for idle compaction')
})

test('a turn the person did not start, while held, moves the hold to the new cache expiry', async ($, on) => {
  const usage: Usage = { ...BIG }
  const { seen, clock } = engine(on, usage)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(seen.spawns[0]).toContain('62') // until NOW+61 min: -MaxMinutes 62

  // Half an hour later a background task finishes and Claude answers it: the cache now lasts longer.
  await clock.advance(30 * MIN)
  await $.turn.start({ text: 'background shell finished', turnId: 'b1' })
  await $.session.state({ status: 'busy' })
  usage.expiresAt = NOW + 90 * MIN
  await endTurn($, 'b1')
  await $.session.state({ status: 'idle' })
  await clock.settle()

  expect(seen.spawns.length).toBe(2)
  await clock.advance(16_000) // the old helper's next heartbeat finds its hold gone
  expect(seen.killed).toBe(1)
  expect(seen.spawns[1]).toContain('64') // until NOW+93 min, from NOW+30: -MaxMinutes 64
})

test('a turn that starts at the idle edge, before busy arrives, gets no hold until it ends', async ($, on) => {
  const usage: Usage = { ...BIG }
  const { seen, clock } = engine(on, usage)
  await start($)
  await $.turn.start({ text: 'task notification', turnId: 'n1' })
  await $.session.state({ status: 'idle' }) // the idle edge, delivered after the turn began
  await clock.settle()
  expect(seen.spawns.length).toBe(0)

  usage.expiresAt = NOW + 88 * MIN // the turn renewed the cache
  await endTurn($, 'n1')
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(seen.spawns[0]).toContain('71') // capped by holdMinutes at NOW+70 (the old plan was 62)
})

test('another plugin compacting the conversation ends the hold and shows a row', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)

  await $.session.compact({ trigger: 'plugin', messages: [SUMMARY] } as never) // another mod's $.session.compact
  await clock.advance(16_000)
  expect(seen.killed).toBe(1)
  expect(await band($)).toContain('Session compacted at')
})

test('without a lowered idle-compaction threshold, a conversation under 200k is not held', async ($, on) => {
  const { seen, clock } = engine(on, { ...BIG, tokens: 150_000 }, { idleMin: null })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(0)
})

test('with the threshold lowered to 100k, a 150k conversation is held', async ($, on) => {
  const { seen, clock } = engine(on, { ...BIG, tokens: 150_000 }, { idleMin: '100000' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
})

test('a small conversation is not held', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns).toEqual([])
})

test('a size the engine marks stale (right after a compaction) is not held', async ($, on) => {
  const { seen, clock } = engine(on, { ...BIG, stale: true })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns).toEqual([])
})

test('the person writing ends the hold and kills the helper', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)

  await person($)
  await clock.advance(16_000)
  expect(seen.killed).toBe(1)
  expect(await band($)).toBeUndefined()

  // the next idle edge may hold again, with one helper only
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(2)
})

test('the hold ends by itself at its deadline and kills the helper', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(await band($)).toContain('Waiting')

  await clock.advance(62 * MIN)
  expect(await band($)).toBeUndefined()
  expect(seen.killed).toBe(1)
})

test('a busy session without the person (background agent, the compaction itself) keeps the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.session.state({ status: 'busy' })
  await clock.advance(16_000)
  expect(seen.killed).toBe(0)
  expect(await band($)).toContain('Waiting')
})

test('idle compaction while away shows the away notice and ends the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)

  await $.session.state({ status: 'busy' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  await clock.advance(16_000)
  expect(await band($)).toContain('while you were away')
  expect(seen.killed).toBe(1)

  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
})

test('auto-compaction during the person\'s turn shows a plain compaction notice', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await person($)
  await $.session.state({ status: 'busy' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  await clock.settle()
  const row = await band($)
  expect(row).toContain('Session compacted at')
  expect(row).not.toContain('while you were away')
})

test('a manual /compact shows a plain compaction notice', async ($, on) => {
  engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] })
  const row = await band($)
  expect(row).toContain('Session compacted at')
  expect(row).not.toContain('on request')
})

test('a turn ending after the idle edge still arms the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await person($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await endTurn($, 'x')
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
})

test('a conversation that grew back after a mid-turn auto-compaction is held once the turn ends', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await person($)
  await $.turn.start({ text: 'long task', turnId: 'g1' })
  await $.session.state({ status: 'busy' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  // The turn keeps working: later responses report the grown, fresh size (BIG, not stale).
  await endTurn($, 'g1')
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(await band($)).toContain('Session compacted at')
})

test('a compaction at the very end of a turn, with no response after it, is not held on the old size', async ($, on) => {
  const { seen, clock } = engine(on, { ...BIG, stale: true })
  await start($)
  await person($)
  await $.turn.start({ text: 'task', turnId: 'g2' })
  await $.session.state({ status: 'busy' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] })
  await endTurn($, 'g2')
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(0)
})

// --- a summary computed ahead of time (idle compaction's precompute) ---

/** Claude Code computes the idle summary ahead of time, while the cache is warm; it goes in at the next prompt. */
async function precompute($: Engine, agentId?: string) {
  return $.session.compact({ trigger: 'precompute', messages: [SUMMARY], ...(agentId ? { agentId } : {}) } as never)
}

test('a ready summary ends the hold and is installed right away, as compacted while away at its time', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)

  // Ready at hh:mm:58, so the install, seconds later, falls in the next minute.
  await clock.advance(55 * MIN + 58_000)
  await precompute($)
  await clock.advance(1_000)
  expect(await band($)).toContain('Summary ready at')
  expect(seen.compactions.length).toBe(1) // only the precompute so far: the install waits a moment

  await clock.advance(16_000)
  expect(seen.killed).toBe(1)
  expect(seen.compactions.length).toBe(2)
  const row = await band($)
  expect(row).toContain('while you were away')
  expect(row).toContain(fmtTime(NOW + 55 * MIN + 58_000))
  expect(row).toContain('312k → 41k')
  expect(row).not.toContain('written anew')

  // Nothing is left to wait for: the next idle edge holds nothing.
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
})

test('a ready summary that arrives while the session reads busy is installed at the idle edge', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.session.state({ status: 'busy' }) // the precompute itself
  await precompute($)
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(1)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  expect(seen.compactions.length).toBe(2)
  expect(await band($)).toContain('while you were away')
})

test('in an SDK session the ready summary goes in through /compact and is shown as away', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { headless: true })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await clock.advance(58_000) // ready at hh:mm:58: anything later falls in the next minute
  await precompute($)
  await clock.advance(5_500)
  expect(seen.commands).toEqual(['/compact'])
  // /compact runs as a turn of its own in an SDK session.
  await $.turn.start({ text: '/compact', turnId: 'c1' })
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] } as never)
  await endTurn($, 'c1')
  await clock.advance(16_000)
  expect(seen.killed).toBe(1)
  const row = await band($)
  expect(row).toContain('while you were away')
  expect(row).toContain(fmtTime(NOW + 58_000))
  expect(row).not.toContain('on request')
})

test('a summary written anew at the install is said so', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { compactUsage: true })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(2)
  const row = await band($)
  expect(row).toContain('while you were away')
  expect(row).toContain('summary written anew')
})

test('a vetoed install shows the failure', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { pluginSkip: 'blocked by a hook' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(2)
  expect(await band($)).toContain('Could not compact the session: blocked by a hook')
  await $.session.state({ status: 'idle' })
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(2)
  expect(seen.killed).toBe(1)
  expect(seen.spawns.length).toBe(1)
})

test('the person writing before the install leaves the summary to their prompt, shown as away at its time', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await clock.advance(58_000) // ready at hh:mm:58: anything later falls in the next minute
  await precompute($)
  await clock.advance(1_000)

  await person($)
  expect(await band($)).toBeUndefined()
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(1)
  await $.turn.start({ text: 'next task', turnId: 'r1' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] }) // core reuses it: no usage
  const row = await band($)
  expect(row).toContain('while you were away')
  expect(row).toContain(fmtTime(NOW + 58_000))
})

test('the laptop stays held until the install is done', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { pluginDelayMs: 30_000 })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(20_000) // the install runs, and the helper's heartbeat came by meanwhile
  expect(seen.killed).toBe(0)
  await clock.advance(31_000)
  expect(seen.compactions.length).toBe(2)
  expect(seen.killed).toBe(1)
  expect(await band($)).toContain('while you were away')
})

test('an idle edge right after the precompute still waits for the install delay', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await $.session.state({ status: 'busy' }) // the precompute itself
  await precompute($)
  await $.session.state({ status: 'idle' })
  await clock.advance(1_000)
  expect(seen.compactions.length).toBe(1)
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(2)
})

test('an install the person overtakes is not retried through /compact', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { pluginDelayMs: 10_000, pluginThrows: true })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(6_000) // the install has started
  await person($)
  await $.turn.start({ text: 'next task', turnId: 'o1' })
  await clock.advance(16_000)
  expect(seen.commands).toEqual([])
  expect(seen.killed).toBe(1)
})

test('the person coming back without a turn (a local command) still cancels the install', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(2_000)
  await person($, '/context') // answered locally: no main turn
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(1)
  expect(seen.commands).toEqual([])
})

test('a session that ends before the install is not compacted', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  on('session.end', () => ({ sessionId: 's1' }) as never)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(2_000)
  await $.session.end({ reason: 'clear' } as never)
  await clock.advance(16_000)
  expect(seen.compactions.length).toBe(1)
  expect(seen.commands).toEqual([])
})

test('in an SDK session a vetoed install does not start another hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { headless: true, pluginSkip: 'blocked by a hook' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(5_500)
  expect(seen.commands).toEqual(['/compact'])
  await $.turn.start({ text: '/compact', turnId: 'c2' })
  await $.session.compact({ trigger: 'manual', messages: [SUMMARY] } as never)
  await endTurn($, 'c2')
  await clock.advance(2_000)
  expect(await band($)).toContain('blocked by a hook')
  await $.session.state({ status: 'idle' })
  await clock.advance(16_000)
  expect(seen.spawns.length).toBe(1)
  expect(seen.killed).toBe(1)
})

test('a vetoed precompute keeps the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { compactSkip: 'off' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.advance(16_000)
  expect(seen.killed).toBe(0)
  expect(await band($)).toContain('Waiting for idle compaction')
})

test('a subagent\'s precompute keeps the hold', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($, 'agent-1')
  await clock.advance(16_000)
  expect(seen.killed).toBe(0)
  expect(await band($)).toContain('Waiting for idle compaction')
})

test('a precompute during a main turn shows nothing', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await person($)
  await $.turn.start({ text: 'task', turnId: 'p1' })
  await precompute($)
  await clock.settle()
  expect(await band($)).toBeUndefined()
})

test('a precompute that began in a main turn and ends after it is not taken for the idle summary', async ($, on) => {
  const { seen, clock } = engine(on, BIG, { compactDelayMs: 30_000 })
  await start($)
  await person($)
  await $.turn.start({ text: 'task', turnId: 'p2' })
  const running = precompute($) // a background precompute, started mid-turn
  await endTurn($, 'p2')
  await $.session.state({ status: 'idle' })
  await clock.advance(31_000)
  await running
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(seen.killed).toBe(0)
  expect(await band($)).toContain('Waiting for idle compaction')
})

test('a precompute where the mod held nothing shows nothing', async ($, on) => {
  const { clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.settle()
  expect(await band($)).toBeUndefined()
})

test('a fresh compaction at the person\'s prompt is not given the ready time', async ($, on) => {
  const { clock } = engine(on, BIG, { compactUsage: true })
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await clock.advance(55 * MIN)
  await precompute($)
  await clock.advance(1_000)
  await person($)
  await $.turn.start({ text: 'next task', turnId: 'r2' })
  await $.session.compact({ trigger: 'auto', messages: [SUMMARY] }) // core computed a new one: it has usage
  const row = await band($)
  expect(row).toContain('Session compacted at')
  expect(row).not.toContain('while you were away')
})

test('a reload drops a ready row left from before, so the new hold shows', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  // What the code before the reload stored: read until this module writes the row.
  let stored = true
  on('state.set', (_, e, next) => {
    if ((e as { key?: string }).key === 'notice') stored = false
    return next(e)
  })
  on('state.get', (_, e, next) =>
    (e as { key?: string }).key === 'notice' && stored
      ? ({ value: { value: { kind: 'ready', text: 'Summary ready at 11:55' }, version: 1 } } as never)
      : next(e))
  on('session.info', () => ({ value: { state: { status: 'idle' } } }) as never)
  await start($)
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
  expect(await band($)).toContain('Waiting for idle compaction')
})

test('a turn ending before the install cancels it and drops the row; the next idle edge may hold again', async ($, on) => {
  const usage: Usage = { ...BIG }
  const { seen, clock } = engine(on, usage)
  await start($)
  await $.session.state({ status: 'idle' })
  await clock.settle()
  await precompute($)
  await clock.settle()
  expect(await band($)).toContain('Summary ready at')

  // A background task finishes and Claude answers it: the summary no longer covers the conversation.
  await $.turn.start({ text: 'background shell finished', turnId: 'b2' })
  usage.expiresAt = NOW + 90 * MIN
  await endTurn($, 'b2')
  expect(await band($)).not.toContain('Summary ready at')
  await $.session.state({ status: 'idle' })
  await clock.advance(10_000)
  expect(seen.compactions.length).toBe(1)
  expect(seen.spawns.length).toBe(2)
})

// --- usage limit ---

const limits = (p: number) => ({
  context: { window: 1_000_000 },
  rateLimits: [{ kind: 'five_hour', percentUsed: p, resetsAt: '2026-12-12T18:00:00Z' }],
  changed: ['rateLimits' as const],
})

test('the limit notice enters a running turn once per window', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.turn.start({ text: 'work', turnId: 'u1' })
  await $.session.state({ status: 'busy' })
  await $.session.measure(limits(94))
  await $.session.measure(limits(95.5))
  await step($, 'u1', 0, 'tools') // the response calls a tool: the turn goes on, the notice joins it
  await $.session.measure(limits(97))
  await step($, 'u1', 1, 'tools')
  await clock.settle()

  const ours = seen.prompts.filter(p => p.text.includes('compact_session'))
  expect(ours.length).toBe(1)
  expect(ours[0]?.wait).toBe(false)
})

test('a crossing on a turn\'s last, text-only response starts no turn of its own; the next working turn is told', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.turn.start({ text: 'question', turnId: 'q1' })
  await $.session.state({ status: 'busy' })
  await $.session.measure(limits(96))
  await step($, 'q1', 0, 'text') // the answer: the turn ends here
  await endTurn($, 'q1')
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session'))).toEqual([])

  await $.turn.start({ text: 'work', turnId: 'q2' })
  await $.session.measure(limits(96))
  await step($, 'q2', 0, 'tools')
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session')).length).toBe(1)
})

test('a reload keeps the window warned: the notice is not repeated', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  // What the code before the reload stored: this window was already warned about.
  on('state.get', (_, e, next) =>
    (e as { key?: string }).key === 'warnedUntil'
      ? ({ value: { value: Date.parse('2026-12-12T18:00:00Z'), version: 1 } } as never)
      : next(e))
  await start($)
  await $.turn.start({ text: 'work', turnId: 'u3' })
  await $.session.state({ status: 'busy' })
  await $.session.measure(limits(96))
  await step($, 'u3', 0, 'tools')
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session'))).toEqual([])
})

test('no limit notice while idle', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'idle' })
  await $.session.measure(limits(99))
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session'))).toEqual([])
})

test('no limit notice when only a background agent is busy, and it is not used up', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  await $.session.state({ status: 'busy' })
  await $.session.measure(limits(99))
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session'))).toEqual([])

  await $.turn.start({ text: 'work', turnId: 'u2' })
  await $.session.measure(limits(99))
  await step($, 'u2', 0, 'tools')
  await clock.settle()
  expect(seen.prompts.filter(p => p.text.includes('compact_session')).length).toBe(1)
})

test('a reload while the session is idle arms the hold without waiting for another turn', async ($, on) => {
  const { seen, clock } = engine(on, BIG)
  on('session.info', () => ({ value: { state: { status: 'idle' } } }) as never)
  await start($)
  await clock.settle()
  expect(seen.spawns.length).toBe(1)
})

test('the tool answers with a plain text result, the shape the engine accepts for a plugin tool', async ($, on) => {
  engine(on, { tokens: 50_000, ttl: '1h' })
  await start($)
  const answer = (await $.tool.run({ tool: TOOL, tool_use_id: 't7' })) as { result?: unknown }
  expect(typeof answer.result).toBe('string')
})
