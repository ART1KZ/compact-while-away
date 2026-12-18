import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Notice } from '../types'
import { copy, fmtTime, holdPlan, idleThreshold, limitCrossed, type CompactKind, type Lang, type RateLimit } from './logic'

const PLUGIN = 'compact-while-away'
const TOOL_NAME = 'compact_session'
const MIN = 60_000
/** How long after the summary is ready the mod installs it: core keeps the summary once the precompute's hooks are done. */
const INSTALL_DELAY_MS = 5_000
/** Prompt origins that are the person's own words; anything else (notifications, peers, plugins) is not. */
const PERSON_ORIGINS: readonly string[] = ['composer', 'bridge', 'sdk']

const notice = atom({ plugin: 'compact-while-away', key: 'notice' } as const, null as Notice | null)
/** When the five-hour window already warned about resets (ms): kept in $.state, so a reload does not warn again. */
const warnedUntil = atom({ plugin: 'compact-while-away', key: 'warnedUntil' } as const, null as number | null)

const TOOL_DESCRIPTION =
  'Compact (summarize) this conversation right after the current turn ends. It only queues the compaction: ' +
  'nothing is compacted mid-turn, so finish the turn with your usual final message after calling it. ' +
  'Call it ONLY when the user asked you to compact the session (for example "compact the session when you are done", ' +
  '"когда закончишь — сожми сессию"), or when a compact-while-away notice about the usage limit asks you to. ' +
  'Never call it on your own initiative. Call it as the last tool call of the turn. ' +
  '`instructions` says what the summary must keep (the plan, the handoff, open questions, changed files).'

type Status = 'busy' | 'waiting' | 'idle'
/** `turnSince`: a main turn started after the hold was armed, so its deadline may be from an old cache expiry. */
type Hold = { stop: () => Promise<void>; until: number; timer: Timer; turnSince: boolean }
type Child = ReturnType<EngineInterface['process']['spawn']>

/** One session's state and options; every function below takes it beside `$`. */
type Ctx = {
  t: ReturnType<typeof copy>
  acOnly: boolean
  minTokens: number
  holdMinutes: number
  limitPercent: number
  status: Status
  /** A main-conversation turn is running (between turn.start and turn.complete). */
  inMainTurn: boolean
  /** The person wrote since the last idle edge: a compaction now is theirs, not "while away". */
  personSinceIdle: boolean
  /**
   * A compaction to run once idle: the tool's (with its instructions), or the install of the summary
   * Claude Code finished ahead of time (`readyAt`, when it was ready).
   */
  queued: { instructions?: string; readyAt?: number; personEpoch?: number } | null
  /** Bumped each time the person sends something, a turn or not: an install queued before it is stale. */
  personEpoch: number
  /** While the mod installs a ready summary: when it was ready (ms). */
  installing: number | null
  /** A compaction happened since the main turn last ended (or the person last wrote): no hold until then. */
  compactedSinceTurn: boolean
  hold: Hold | null
  /** Bumped by everything that makes a pending arm() moot (release, compaction, the person writing). */
  gen: number
  /** Idle handling runs one at a time, in order. */
  idleChain: Promise<void>
  isWindows: boolean | null
  /** A requested compaction handed to /compact: the `manual` compaction it runs is the mod's. */
  requestPending: boolean
  /** A limit crossing waiting for a step that calls a tool (see checkLimit). */
  pendingLimits: readonly RateLimit[] | null
  /** The main turn's latest finished step asked for a tool call, so the turn goes on. */
  stepHasTools: boolean
  /** The mod's own $.session.compact is running: its `plugin` compaction is handled in runQueued. */
  ownCompacting: boolean
  /** What became of the compaction /compact raised for the mod: null while none was seen. */
  requestOutcome: { skip?: string } | null
  /**
   * When Claude Code finished the idle summary ahead of time (ms), while the main conversation waits:
   * the mod installs it right away, else it goes in at the next prompt. No hold until then; null once
   * a main turn ends or a compaction ran.
   */
  readyAt: number | null
}

async function setNotice($: EngineInterface, value: Notice | null) {
  await update($, notice, () => value)
}

async function clearHoldNotice($: EngineInterface) {
  const current = await read($, notice)
  if (current?.kind === 'hold') await setNotice($, null)
}

/** Writes a hold row only while that hold is still the current one; a row written after release is taken back. */
async function setHoldNotice($: EngineInterface, c: Ctx, mine: Hold, text: string) {
  if (c.hold !== mine) return
  // A compaction's row (done or failed) matters more and stays until the person writes.
  const current = await read($, notice)
  if (current && current.kind !== 'hold') return
  await setNotice($, { kind: 'hold', text })
  if (c.hold !== mine) await clearHoldNotice($)
}

async function release($: EngineInterface, c: Ctx) {
  c.gen += 1
  const h = c.hold
  if (!h) return
  c.hold = null
  h.timer.cancel()
  // The helper's heartbeat lets watchHelper see the hold is gone and leave its loop, which kills the
  // child; stopping the stream here as well covers a child that has gone quiet.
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
      if (text.includes('paused-battery')) await setHoldNotice($, c, mine, c.t.holdingOnBattery(until))
      else if (text.includes('holding')) await setHoldNotice($, c, mine, c.t.holding(until))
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
  // A running main turn (even one that began before the idle state arrived) holds nothing: its end re-plans.
  if (c.hold || c.inMainTurn || c.compactedSinceTurn || c.readyAt !== null || c.status !== 'idle') return
  const gen = c.gen
  try {
    if (!(await isWindows($, c))) return
    const usage = await $.session.usage()
    const now = await $.clock.now()
    const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
    const idleMin = idleThreshold(await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS').catch(() => undefined))
    const cache = usage.promptCache
    const plan = holdPlan({
      tokens: usage.context.tokens,
      recacheTokens: cache?.recacheTokens,
      ttl: cache?.ttl,
      isWarm: cache?.isWarm,
      expiresAt: cache?.expiresAt,
      now,
      // Below Claude Code's own threshold idle compaction never comes: no point holding for it.
      minTokens: Math.max(c.minTokens, idleMin),
      holdMinutes: c.holdMinutes,
    })
    // Anything that happened during the awaits above (a compaction, a release, the person) wins.
    if (!plan.hold || gen !== c.gen || c.hold || c.inMainTurn || c.compactedSinceTurn || c.readyAt !== null || c.status !== 'idle') return

    const until = plan.until
    const parentPid = env.CLAUDE_PID && /^\d+$/.test(env.CLAUDE_PID) ? env.CLAUDE_PID : '0'
    const argv = [
      'powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-File', `${$.plugin.root}/scripts/hold-awake.ps1`,
      '-MaxMinutes', String(Math.ceil((until - now) / MIN) + 1),
      '-ParentPid', parentPid,
      ...(c.acOnly ? ['-AcOnly'] : []),
    ]
    const child = $.process.spawn({ argv })
    const timer = $.clock.after(Math.max(0, until - now), () => { void release($, c) })
    const mine: Hold = { stop: async () => { await child.return?.(undefined as never) }, until, timer, turnSince: false }
    c.hold = mine
    await setHoldNotice($, c, mine, c.t.holding(fmtTime(until)))
    void watchHelper($, c, child, mine)
  } catch (err) {
    $.ui.log(`could not arm the hold: ${String(err)}`, { to: 'debug' })
  }
}

/** Any compaction of the main conversation: the size read before it is stale, a hold has nothing left to wait for. */
async function afterCompaction(
  $: EngineInterface,
  c: Ctx,
  kind: CompactKind,
  before?: number,
  after?: number,
  atMs?: number,
  fresh?: boolean,
) {
  c.compactedSinceTurn = true
  c.readyAt = null
  await release($, c)
  // Every compaction of the main conversation gets a row, so the person can always tell it happened.
  const at = fmtTime(atMs ?? (await $.clock.now()))
  await setNotice($, { kind: 'done', text: c.t.compacted(kind, at, before, after, fresh) })
}

/**
 * Claude Code finished the idle summary ahead of time, on the warm cache. Core would install it only
 * at the next prompt; the mod installs it a moment later, and the hold stays until that is over
 * (afterCompaction, or a failed or cancelled install), so the laptop does not sleep in between.
 */
async function onSummaryReady($: EngineInterface, c: Ctx) {
  c.readyAt = await $.clock.now()
  // A compaction's row (done or failed) matters more and stays until the person writes.
  const current = await read($, notice)
  if (current && current.kind !== 'hold' && current.kind !== 'ready') return
  await setNotice($, { kind: 'ready', text: c.t.ready(fmtTime(c.readyAt)) })
}

async function runQueued($: EngineInterface, c: Ctx) {
  const q = c.queued
  if (!q) return
  c.queued = null
  const readyAt = q.readyAt
  // A ready summary covers the conversation it ran over: once the person came back (even for a
  // command that runs no turn) or a turn ran, it is theirs, and core installs it at their prompt.
  const isStale = () =>
    readyAt !== undefined && (c.readyAt !== readyAt || c.personEpoch !== q.personEpoch || c.personSinceIdle || c.inMainTurn)
  if (isStale()) {
    await release($, c)
    return
  }
  const kind: CompactKind = readyAt !== undefined ? 'away' : 'request'
  // Set before the call, so a hold armed meanwhile cannot read the size from before this compaction.
  const wasCompacted = c.compactedSinceTurn
  c.compactedSinceTurn = true
  c.gen += 1
  c.installing = readyAt ?? null
  // A failed install leaves nothing to hold for (the summary was made already), so no new hold
  // until a turn ends; a failed request leaves the flag as it was.
  const failed = async (reason: string) => {
    if (readyAt === undefined) c.compactedSinceTurn = wasCompacted
    await setNotice($, { kind: 'error', text: c.t.failed(reason) })
    if (readyAt !== undefined) await release($, c)
  }
  try {
    let result
    try {
      c.ownCompacting = true
      result = await $.session.compact(q.instructions ? { instructions: q.instructions } : {})
    } catch (err) {
      c.ownCompacting = false
      // An install the person or a turn overtook (the call rejects once a turn runs) is core's now,
      // at their prompt: a /compact after that turn would compact again, with a fresh summary.
      if (isStale()) {
        c.compactedSinceTurn = wasCompacted
        await release($, c)
        return
      }
      // The desktop app runs Claude Code as an SDK session, where a plugin cannot compact directly
      // yet ("not available in a headless (-p / SDK) session"): run /compact there instead.
      const failure = await compactViaCommand($, c, q.instructions)
      if (failure !== null) await failed(failure)
      return
    } finally {
      c.ownCompacting = false
    }
    if (result.skip !== undefined) {
      await failed(result.skip)
      return
    }
    // Outside the try: a failure to show the row must not count as a failed compaction and run another.
    await afterCompaction($, c, kind, result.tokensBefore, result.tokensAfter, readyAt, readyAt !== undefined && result.usage !== undefined)
  } finally {
    c.installing = null
  }
}

/**
 * Runs /compact, as the person would; its `manual` compaction is marked as the mod's, and the
 * session.compact hook shows it. Resolves null once that compaction is done, else why it was not:
 * the command refused, the compaction vetoed, or none raised at all.
 */
async function compactViaCommand($: EngineInterface, c: Ctx, instructions?: string): Promise<string | null> {
  c.requestPending = true
  c.requestOutcome = null
  try {
    const ran = await $.command.run({ command: 'compact', args: instructions ?? '' })
    const outcome = c.requestOutcome as { skip?: string } | null
    if (outcome && outcome.skip === undefined) return null
    return outcome?.skip ?? ran?.text?.trim() ?? c.t.notCompacted
  } catch (err) {
    $.ui.log(`/compact failed: ${String(err)}`, { to: 'debug' })
    return err instanceof Error ? err.message : String(err)
  } finally {
    // The compaction, if any, has run by now: a later /compact is the person's.
    c.requestPending = false
  }
}

/** The compact_session call: queue the compaction for the turn's end. */
function queueFromTool(c: Ctx, e: { agentId?: string }) {
  if (e.agentId) return { deny: 'Only the main conversation can compact the session.' }
  const raw = (e as { instructions?: unknown }).instructions
  const instructions = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  const text = c.queued !== null ? c.t.toolDuplicate : c.t.toolQueued
  c.queued = { instructions }
  // A plugin tool's result is text (or content blocks): an object fails the engine's output check.
  return { result: text }
}

async function onIdle($: EngineInterface, c: Ctx) {
  if (c.status !== 'idle') return
  await runQueued($, c)
  await arm($, c)
}

function queueIdle($: EngineInterface, c: Ctx) {
  c.idleChain = c.idleChain.then(() => onIdle($, c)).catch(() => {})
}

async function warnLimit($: EngineInterface, c: Ctx, percent: number) {
  try {
    await $.prompt.submit({ text: c.t.limitNotice(Math.floor(percent)), wait: false })
  } catch (err) {
    $.ui.log(`limit notice failed: ${String(err)}`, { to: 'debug' })
  }
}

/**
 * A crossing seen at session.measure waits for a step whose response calls a tool: only then is a
 * turn running for the notice to join. Sent on a text-only last response, it would start a turn of
 * its own once this one ended. Dropped at the turn's end, and the window is marked warned only once
 * the notice goes out, so the next working turn is told.
 */
async function checkLimit($: EngineInterface, c: Ctx, limits: readonly RateLimit[]) {
  const check = limitCrossed(limits, c.limitPercent, await read($, warnedUntil), await $.clock.now())
  if (!check.crossed) return
  c.pendingLimits = limits
  if (c.stepHasTools) await deliverLimit($, c)
}

/** Decides and records inside one `update`, so two module instances across a reload cannot both warn. */
async function deliverLimit($: EngineInterface, c: Ctx) {
  const limits = c.pendingLimits
  if (!limits) return
  c.pendingLimits = null
  const now = await $.clock.now()
  let percent: number | null = null
  await update($, warnedUntil, prev => {
    const check = limitCrossed(limits, c.limitPercent, prev, now)
    percent = check.crossed ? check.percent : null
    return check.crossed ? check.until : prev
  })
  if (percent !== null) void warnLimit($, c, percent)
}

async function onPersonPrompt($: EngineInterface, c: Ctx) {
  c.personSinceIdle = true
  c.personEpoch += 1
  // A ready summary not installed yet goes in at this very prompt, by core.
  if (c.queued?.readyAt !== undefined) c.queued = null
  c.compactedSinceTurn = false
  await release($, c)
  const current = await read($, notice)
  if (current) await setNotice($, null)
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
    inMainTurn: false,
    personSinceIdle: false,
    queued: null,
    installing: null,
    personEpoch: 0,
    compactedSinceTurn: false,
    hold: null,
    gen: 0,
    idleChain: Promise.resolve(),
    isWindows: null,
    requestPending: false,
    pendingLimits: null,
    stepHasTools: false,
    ownCompacting: false,
    requestOutcome: null,
    readyAt: null,
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // A reload starts over with no helper and no ready summary in mind: those rows from before are stale.
    await clearHoldNotice($)
    const left = await read($, notice)
    if (left?.kind === 'ready') await setNotice($, null)
    await registerTool($)
    // A (re)load hears no idle edge for a session already idle: read the state and act on it.
    const info = await $.session.info().catch(() => null)
    if (info?.state?.status === 'idle') {
      c.status = 'idle'
      queueIdle($, c)
    }
    return started
  })

  // Answered at tool.call, ahead of the permission check: queuing a compaction asks nobody, so an
  // agent wrapping up at the usage limit while the person is away is not left waiting on a dialog.
  // tool.run answers the same where a call reaches it another way.
  on('tool.call', { tool: 'mcp__compact-while-away__compact_session' }, async ($, e) => queueFromTool(c, e))
    .catch(() => ({ deny: 'compact-while-away could not queue the compaction.' }))
  on('tool.run', { tool: 'mcp__compact-while-away__compact_session' }, async ($, e) => queueFromTool(c, e))
    .catch(() => ({ deny: 'compact-while-away could not queue the compaction.' }))

  on('session.state', async ($, e, next) => {
    const result = await next(e)
    c.status = e.status
    if (e.status === 'idle') {
      c.personSinceIdle = false
      queueIdle($, c)
    }
    // Busy alone does not release: a background agent or the idle compaction itself is busy too.
    // The person writing, a compaction, a main turn's end (re-planned at idle), the deadline and
    // the session's end release the hold.
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (PERSON_ORIGINS.includes(e.origin?.kind ?? '')) await onPersonPrompt($, c)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      c.inMainTurn = true
      // A plan being made right now is for the size before this turn.
      c.gen += 1
      if (c.hold) c.hold.turnSince = true
      c.stepHasTools = false
    }
    return next(e)
  })

  // Each model request of a main turn: whether its response calls a tool decides whether the turn
  // goes on, and so whether a waiting limit notice can join it.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    c.stepHasTools = false
    const result = yield* next(e)
    c.stepHasTools = result.toolUses.length > 0
    if (c.stepHasTools && c.pendingLimits) await deliverLimit($, c).catch(() => {})
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      c.inMainTurn = false
      // A crossing no step could deliver waits for the next working turn (its window stays unwarned).
      c.pendingLimits = null
      c.stepHasTools = false
      // A compaction earlier in the turn no longer blocks a hold: the turn may have grown the
      // conversation back. A size still from before it is refused anyway (holdPlan's stale check).
      // The mod's own /compact runs as a turn: its compaction still holds the flag until it is done.
      if (!c.requestPending) c.compactedSinceTurn = false
      // A ready summary covers the conversation it ran over: a turn that answered something else
      // (not the person's, whose compaction installed it and cleared it) leaves it stale.
      if (c.readyAt !== null) {
        c.readyAt = null
        const current = await read($, notice)
        if (current?.kind === 'ready') await setNotice($, null)
      }
      // A turn that started while held (a background task, /loop, a message: not the person, whose
      // prompt already released it) renewed the cache, so the deadline is from the old expiry.
      // Let it go; the idle edge plans a new one.
      if (c.hold?.turnSince) await release($, c)
      // The idle edge may come before the turn's end: try again now that the turn is over.
      if (c.status === 'idle') queueIdle($, c)
    }
    return next(e)
  })

  // The mod's own compaction (trigger `plugin`, while ownCompacting) is handled where it is made, in
  // runQueued; in an SDK session it runs as /compact, a `manual` one marked by requestPending.
  // Another plugin's compaction is any other: it ends the hold and gets a row.
  on('session.compact', { trigger: ['auto', 'manual', 'plugin'] }, async ($, e, next) => {
    if (e.trigger === 'plugin' && c.ownCompacting) return next(e)
    const wasAway = !c.personSinceIdle && !c.inMainTurn
    const result = await next(e)
    if (e.agentId) return result
    if (e.trigger === 'manual' && c.requestPending) c.requestOutcome = result.skip !== undefined ? { skip: result.skip } : {}
    if (result.skip !== undefined) return result
    // The mod's /compact installing a ready summary is shown at the time it was ready, and says so
    // when core wrote it anew (a request of its own) instead of reusing it.
    const installing = e.trigger === 'manual' && c.requestPending ? c.installing : null
    // A summary ready ahead of time goes in at the person's prompt; core reusing it makes no request.
    const fromReady = e.trigger === 'auto' && c.readyAt !== null && result.usage === undefined ? c.readyAt : undefined
    const kind: CompactKind =
      e.trigger === 'manual' && c.requestPending
        ? installing !== null ? 'away' : 'request'
        : e.trigger === 'auto' && (wasAway || fromReady !== undefined) ? 'away' : 'other'
    const atMs = installing ?? fromReady
    await afterCompaction($, c, kind, result.tokensBefore, result.tokensAfter, atMs, installing !== null && result.usage !== undefined)
    return result
  }).catch(($, e, next) => next(e))

  // Idle compaction computes its summary ahead of time, while the cache is warm, and installs it at
  // the next prompt; the mod installs it right away instead, so the person away pays for no cold
  // cache and sees the compaction. A precompute inside a main turn is a background one: nothing there.
  // Only one that began and ended while the person was away and the mod held the laptop is idle
  // compaction's: one begun in a turn may finish after it, and without a hold there is nothing to end.
  on('session.compact', { trigger: 'precompute' }, async ($, e, next) => {
    const busyBefore = c.inMainTurn || c.personSinceIdle
    const result = await next(e)
    if (e.agentId || result.skip !== undefined || busyBefore || c.inMainTurn || c.personSinceIdle || !c.hold) return result
    await onSummaryReady($, c)
    // Queued only once the delay is over, so no idle edge before then runs it early. By then the
    // person, a turn or another compaction may have taken the summary (readyAt cleared or renewed).
    // A compaction the tool queued keeps its instructions.
    const at = c.readyAt
    const epoch = c.personEpoch
    $.clock.after(INSTALL_DELAY_MS, () => {
      if (at === null || c.readyAt !== at || c.personEpoch !== epoch) return
      c.queued ??= { readyAt: at, personEpoch: epoch }
      queueIdle($, c)
    })
    return result
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    // Only a running main turn is told, and only once a step calls a tool (checkLimit): the notice
    // must join a turn, never start one of its own.
    if (c.inMainTurn && e.rateLimits?.length) await checkLimit($, c, e.rateLimits).catch(() => {})
    return result
  })

  on('session.end', async ($, e, next) => {
    // A /clear goes on in the same process: an install still waiting would compact the new conversation.
    c.readyAt = null
    if (c.queued?.readyAt !== undefined) c.queued = null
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
