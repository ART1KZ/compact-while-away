// Pure decisions of compact-while-away: no engine calls, so tests run them directly.

const MIN = 60_000
/** How long past the cache expiry the hold lasts, so idle compaction has time to finish. */
const EXPIRY_MARGIN_MS = 3 * MIN

export type HoldInput = {
  /** Context tokens of the main conversation's last request. */
  tokens?: number
  /**
   * The engine's `promptCache.recacheTokens`: absent from a compaction to the next response,
   * which is how a stale `tokens` (the size before a compaction) is told apart.
   */
  recacheTokens?: number
  ttl?: '5m' | '1h'
  isWarm?: boolean
  /** When the prompt cache expires, in ms since the epoch. */
  expiresAt?: number
  now: number
  minTokens: number
  holdMinutes: number
}

export type HoldPlan = { hold: true; until: number } | { hold: false; reason: 'small' | 'ttl' | 'cold' | 'unknown' | 'stale' }

/** Whether to keep the machine awake for idle compaction, and until when. */
export function holdPlan(i: HoldInput): HoldPlan {
  if (i.tokens === undefined) return { hold: false, reason: 'unknown' }
  if (i.recacheTokens === undefined) return { hold: false, reason: 'stale' }
  if (i.tokens < i.minTokens) return { hold: false, reason: 'small' }
  if (i.ttl !== '1h') return { hold: false, reason: 'ttl' }
  if (!i.isWarm || (i.expiresAt !== undefined && i.expiresAt <= i.now)) return { hold: false, reason: 'cold' }
  const cap = i.now + i.holdMinutes * MIN
  const until = i.expiresAt === undefined ? cap : Math.min(i.expiresAt + EXPIRY_MARGIN_MS, cap)
  return { hold: true, until }
}

/** Claude Code's own idle-compaction floor and default (CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS). */
const IDLE_MIN_FLOOR = 100_000
const IDLE_MIN_DEFAULT = 200_000

/** The size Claude Code's idle compaction starts at: holding below it waits for nothing. */
export function idleThreshold(env: string | undefined): number {
  const n = env === undefined || env.trim() === '' ? NaN : Number(env)
  return Number.isFinite(n) ? Math.max(IDLE_MIN_FLOOR, n) : IDLE_MIN_DEFAULT
}

export type RateLimit = { kind: string; percentUsed: number; resetsAt?: string }
export type LimitCheck = { crossed: true; until: number; percent: number } | { crossed: false }

const FIVE_HOURS = 300 * MIN

/** How far a window's reported reset time may drift and still be the same window. */
const RESET_SLACK_MS = MIN

/**
 * The five-hour window at or past `threshold`, once per window: `warnedUntil` is when the window
 * already warned about resets (ms). With a reset time the window itself decides, not the clock, so a
 * late reading of the warned window stays warned and the next window is still told; without one the
 * window counts as five hours from the notice.
 */
export function limitCrossed(limits: readonly RateLimit[], threshold: number, warnedUntil: number | null, now: number): LimitCheck {
  if (!(threshold > 0)) return { crossed: false }
  const w = limits.find(l => l.kind === 'five_hour')
  if (!w || w.percentUsed < threshold) return { crossed: false }
  const reset = w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt)
  if (Number.isFinite(reset)) {
    if (warnedUntil !== null && reset <= warnedUntil + RESET_SLACK_MS) return { crossed: false }
    return { crossed: true, until: reset, percent: w.percentUsed }
  }
  if (warnedUntil !== null && now < warnedUntil) return { crossed: false }
  return { crossed: true, until: now + FIVE_HOURS, percent: w.percentUsed }
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

/** Local wall-clock time, HH:MM. */
export function fmtTime(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export type Lang = 'en' | 'ru'
/** Who compacted: idle compaction while the person was away, the mod on request, or anyone else (/compact, the threshold). */
export type CompactKind = 'away' | 'request' | 'other'

const TOOL = 'compact_session'

function sizes(before?: number, after?: number): string {
  return before !== undefined && after !== undefined ? ` · ${fmtTokens(before)} → ${fmtTokens(after)}` : ''
}

export function copy(lang: Lang) {
  if (lang === 'ru') {
    return {
      holding: (until: string) => `Жду сжатия сессии в простое до ${until} · ноутбук не уснёт, экран гаснет как обычно`,
      holdingOnBattery: (until: string) => `Жду сжатия сессии до ${until}, но ноутбук на батарее, поэтому не держу его`,
      ready: (at: string) => `Итог сжатия готов в ${at} · сейчас сожму сессию`,
      compacted: (kind: CompactKind, at: string, before?: number, after?: number, fresh?: boolean) =>
        (kind === 'away' ? `Сессия сжата в ${at}, пока тебя не было` : kind === 'request' ? `Сессия сжата в ${at} по запросу` : `Сессия сжата в ${at}`) +
        sizes(before, after) +
        (fresh ? ' · итог написан заново' : ''),
      failed: (reason: string) => `Не удалось сжать сессию: ${reason}`,
      notCompacted: '/compact отработал, но сессию не сжал',
      toolQueued: 'Сжатие поставлено в очередь: оно начнётся сразу после конца этого хода. Закончи ход обычным финальным сообщением.',
      toolDuplicate: 'Сжатие уже стоит в очереди; новые указания заменили прежние.',
      limitNotice: (percent: number) =>
        `[compact-while-away] Израсходовано ${percent}% пятичасового лимита. Заверши работу аккуратно: ` +
        'доведи текущий шаг до рабочего состояния (ничего не оставляй сломанным или наполовину изменённым), новых крупных шагов не начинай. ' +
        'Затем последним сообщением напиши итог: что сделано, что осталось, как продолжить. ' +
        `После этого вызови инструмент ${TOOL} с instructions: «сохрани итог, список оставшихся дел и изменённые файлы». ` +
        'Если ты уже заканчиваешь — просто закончи так же.',
    }
  }
  return {
    holding: (until: string) => `Waiting for idle compaction until ${until} · the laptop won't sleep, the screen still turns off`,
    holdingOnBattery: (until: string) => `Waiting for idle compaction until ${until}, but on battery, so not holding the laptop awake`,
    ready: (at: string) => `Summary ready at ${at} · compacting the session now`,
    compacted: (kind: CompactKind, at: string, before?: number, after?: number, fresh?: boolean) =>
      (kind === 'away' ? `Session compacted at ${at} while you were away` : kind === 'request' ? `Session compacted at ${at} on request` : `Session compacted at ${at}`) +
      sizes(before, after) +
      (fresh ? ' · summary written anew' : ''),
    failed: (reason: string) => `Could not compact the session: ${reason}`,
    notCompacted: '/compact ran but did not compact the session',
    toolQueued: 'Compaction queued: it starts right after this turn ends. Finish the turn with your usual final message.',
    toolDuplicate: 'Compaction was already queued; these instructions replace the earlier ones.',
    limitNotice: (percent: number) =>
      `[compact-while-away] ${percent}% of the five-hour usage limit is used. Wrap up safely: ` +
      'bring the current step to a working state (leave nothing broken or half-changed) and start nothing big. ' +
      'Then write a handoff as your final message: what is done, what is left, how to continue. ' +
      `Then call the ${TOOL} tool with instructions: "keep the handoff, the list of remaining work and the changed files". ` +
      'If you are already finishing, finish the same way.',
  }
}
