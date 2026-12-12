/** The row above the prompt: a hold in progress, a compaction that happened, or a failure. */
export type Notice = { kind: 'hold' | 'done' | 'error'; text: string }

declare module 'claude-code' {
  interface PluginState {
    'compact-while-away': {
      notice: Notice | null
      /** When the five-hour window already warned about resets, in ms since the epoch. */
      warnedUntil: number | null
    }
  }
}
