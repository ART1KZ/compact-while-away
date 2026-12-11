import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Notice } from '../types'
import { copy, fmtTime, holdPlan, limitCrossed, type CompactKind, type Lang } from './logic'

const PLUGIN = 'compact-while-away'
const TOOL_NAME = 'compact_session'
const MIN = 60_000

const notice = atom({ plugin: 'compact-while-away', key: 'notice' } as const, null as Notice | null)

const TOOL_DESCRIPTION =
  'Compact (summarize) this conversation right after the current turn ends. It only queues the compaction: ' +
  'nothing is compacted mid-turn, so finish the turn with your usual final message after calling it. ' +
  'Call it ONLY when the user asked you to compact the session (for example "compact the session when you are done", ' +
  '"когда закончишь — сожми сессию"), or when a compact-while-away notice about the usage limit asks you to. ' +
  'Never call it on your own initiative. Call it as the last tool call of the turn. ' +
  '`instructions` says what the summary must keep (the plan, the handoff, open questions, changed files).'

type Status = 'busy' | 'waiting' | 'idle'
type Hold = { stop: () => Promise<void>; until: number; timer: Timer }
type Child = ReturnType<EngineInterface['process']['spawn']>

/** One session's state and options; every function below takes it beside `$`. */
type Ctx = {
  t: ReturnType<typeof copy>
  acOnly: boolean
  minTokens: number
  holdMinutes: number
  limitPercent: number
  status: Status
  /** A compaction the tool queued, run once the turn has ended. */
  queued: { instructions?: string } | null
  /** After a compaction the last request's size is stale until the next turn: hold nothing until then. */
  compactedSinceTurn: boolean
  hold: Hold | null
  arming: boolean
  warnedKey: string | null
  isWindows: boolean | null
}

async function setNotice($: EngineInterface, value: Notice | null) {
  await update($, notice, () => value)
}

async function clearHoldNotice($: EngineInterface) {
  const current = await read($, notice)
  if (current?.kind === 'hold') await setNotice($, null)
}

async function release($: EngineInterface, c: Ctx) {
  const h = c.hold
  if (!h) return
  c.hold = null
  h.timer.cancel()
  // Killing the helper ends the power request; nothing else waits on it.
  void h.stop().catch(() => {})
  await clearHoldNotice($)
}

async function isWindows($: EngineInterface, c: Ctx): Promise<boolean> {
  if (c.isWindows === null) {
    const m = await $.session.machine().catch(() => null)
    c.isWindows = /windows/i.test(m?.sysname ?? '')
  }
  return c.isWindows
}

async function watchHelper($: EngineInterface, c: Ctx, child: Child, mine: Hold) {
  const until = fmtTime(mine.until)
  try {
    for await (const chunk of child) {
      if (c.hold !== mine) break
      const text = String(chunk.text ?? '')
      if (text.includes('paused-battery')) await setNotice($, { kind: 'hold', text: c.t.holdingOnBattery(until) })
      else if (text.includes('holding')) await setNotice($, { kind: 'hold', text: c.t.holding(until) })
    }
  } catch (err) {
    $.ui.log(`hold helper failed: ${String(err)}`, { to: 'debug' })
  } finally {
    if (c.hold === mine) {
      c.hold = null
      mine.timer.cancel()
      await clearHoldNotice($).catch(() => {})
    }
  }
}

async function arm($: EngineInterface, c: Ctx) {
  if (c.hold || c.arming || c.compactedSinceTurn || c.status !== 'idle') return
  c.arming = true
  try {
    if (!(await isWindows($, c))) return
    const usage = await $.session.usage()
    const now = await $.clock.now()
    const cache = usage.promptCache
    const plan = holdPlan({
      tokens: usage.context.tokens,
      ttl: cache?.ttl,
      isWarm: cache?.isWarm,
      expiresAt: cache?.expiresAt,
      now,
      minTokens: c.minTokens,
      holdMinutes: c.holdMinutes,
    })
    if (!plan.hold || c.status !== 'idle' || c.hold) return

    const until = plan.until
    const argv = [
      'powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', `${$.plugin.root}/scripts/hold-awake.ps1`,
      '-MaxMinutes', String(Math.ceil((until - now) / MIN) + 1),
      ...(c.acOnly ? ['-AcOnly'] : []),
    ]
    const child = $.process.spawn({ argv })
    const timer = $.clock.after(Math.max(0, until - now), () => { void release($, c) })
    const mine: Hold = { stop: async () => { await child.return?.(undefined as never) }, until, timer }
    c.hold = mine
    await setNotice($, { kind: 'hold', text: c.t.holding(fmtTime(until)) })
    void watchHelper($, c, child, mine)
  } catch (err) {
    $.ui.log(`could not arm the hold: ${String(err)}`, { to: 'debug' })
  } finally {
    c.arming = false
  }
}

async function runQueued($: EngineInterface, c: Ctx) {
  const q = c.queued
  if (!q) return
  c.queued = null
  try {
    const result = await $.session.compact(q.instructions ? { instructions: q.instructions } : {})
    if (result.skip !== undefined) {
      await setNotice($, { kind: 'error', text: c.t.failed(result.skip) })
      return
    }
    await afterCompaction($, c, 'request', result.tokensBefore, result.tokensAfter)
  } catch (err) {
    await setNotice($, { kind: 'error', text: c.t.failed(err instanceof Error ? err.message : String(err)) })
  }
}

/** Any compaction of the main conversation: the size read before it is stale, a hold has nothing left to wait for. */
async function afterCompaction($: EngineInterface, c: Ctx, kind: CompactKind | null, before?: number, after?: number) {
  c.compactedSinceTurn = true
  await release($, c)
  if (kind) {
    const at = fmtTime(await $.clock.now())
    await setNotice($, { kind: 'done', text: c.t.compacted(kind, at, before, after) })
  }
}

async function onIdle($: EngineInterface, c: Ctx) {
  await runQueued($, c)
  await arm($, c)
}

async function warnLimit($: EngineInterface, c: Ctx, percent: number) {
  try {
    await $.prompt.submit({ text: c.t.limitNotice(Math.floor(percent)), wait: false })
  } catch (err) {
    $.ui.log(`limit notice failed: ${String(err)}`, { to: 'debug' })
  }
}

async function registerTool($: EngineInterface) {
  await $.tool.register({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    isDeferred: false,
    inputSchema: {
      type: 'object',
      properties: {
        instructions: { type: 'string', description: 'What the summary must keep.' },
      },
      additionalProperties: false,
    },
  })
}

export const register: Register = (on, options) => {
  const lang: Lang = options.language === 'ru' ? 'ru' : 'en'
  const c: Ctx = {
    t: copy(lang),
    acOnly: options.power !== 'always',
    minTokens: Math.max(100_000, Number(options.minTokens) || 100_000),
    holdMinutes: Math.min(180, Math.max(1, Number(options.holdMinutes) || 70)),
    limitPercent: options.limitPercent === undefined ? 95 : Number(options.limitPercent),
    status: 'idle',
    queued: null,
    compactedSinceTurn: false,
    hold: null,
    arming: false,
    warnedKey: null,
    isWindows: null,
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // A reload starts over with no helper: a hold row left from before is stale.
    await clearHoldNotice($)
    await registerTool($)
    return started
  })

  on('tool.run', { tool: 'mcp__compact-while-away__compact_session' }, async ($, e) => {
    if (e.agentId) return { deny: 'Only the main conversation can compact the session.' }
    const raw = (e as { instructions?: unknown }).instructions
    const instructions = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
    const text = c.queued !== null ? c.t.toolDuplicate : c.t.toolQueued
    c.queued = { instructions }
    return { result: { queued: true }, content: [{ type: 'text', text }] }
  }).catch(() => ({ deny: 'compact-while-away could not queue the compaction.' }))

  on('session.state', async ($, e, next) => {
    const result = await next(e)
    c.status = e.status
    if (e.status === 'idle') void onIdle($, c)
    else void release($, c)
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    const isOurs = e.origin?.kind === 'plugin' && e.origin.name === PLUGIN
    if (!isOurs) {
      c.compactedSinceTurn = false
      const current = await read($, notice)
      if (current && current.kind !== 'hold') await setNotice($, null)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) c.compactedSinceTurn = false
    return next(e)
  })

  // The mod's own compaction (trigger `plugin`) is handled where it is made, in runQueued.
  on('session.compact', { trigger: ['auto', 'manual'] }, async ($, e, next) => {
    const wasAway = c.hold !== null || c.status === 'idle'
    const result = await next(e)
    if (e.agentId || result.skip !== undefined) return result
    const kind: CompactKind | null = e.trigger === 'auto' && wasAway ? 'away' : null
    await afterCompaction($, c, kind, result.tokensBefore, result.tokensAfter)
    return result
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (c.status === 'busy' && e.rateLimits?.length) {
      const check = limitCrossed(e.rateLimits, c.limitPercent, c.warnedKey)
      if (check.crossed) {
        c.warnedKey = check.key
        void warnLimit($, c, check.percent)
      }
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    await release($, c)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const row = await read($, notice)
    if (!row) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text color={row.kind === 'error' ? 'red' : undefined} dimColor={row.kind === 'hold'}>
          {row.text}
        </Text>
      </Box>
    )
  })
}
