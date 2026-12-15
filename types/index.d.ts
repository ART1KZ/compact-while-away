/** The row above the prompt: a hold in progress, a summary ready ahead of time, a compaction that happened, or a failure. */
export type Notice = { kind: 'hold' | 'ready' | 'done' | 'error'; text: string }

declare module 'claude-code' {
  interface PluginState {
    'compact-while-away': {
      notice: Notice | null
      /** When the five-hour window already warned about resets, in ms since the epoch. */
      warnedUntil: number | null
    }
  }
}
