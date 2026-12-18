# compact-while-away: design

Date: 2026-12-12. Status: approved in chat.

## Why

Claude Code's built-in idle compaction (`idleCompaction`, on by default) compacts a long
conversation about an hour after the last request, while the one-hour prompt cache is still
warm. That turns a later cold resend of the whole context (2x input price on the 1h TTL) into
a cheap warm compaction (0.05x–0.1x read plus a summary).

On a Modern Standby laptop it almost never fires: the screen turns off after 3–5 minutes,
the machine enters standby and the Claude Code process is suspended long before the hour is
up. In 23 eligible idle breaks (Nov 23 – Dec 11) idle compaction ran once, in a break where
the laptop stayed awake. The desktop app's "Keep computer awake while Claude works" holds the
machine only while a turn runs (transcripts show Claude working through hours of screen-off),
then lets go.

Two related wishes from the same conversation:
- the agent should be able to compact its own session when the user asks it to
  ("когда закончишь — сожми сессию");
- when the five-hour usage window is nearly spent, a working agent should wrap up safely
  (nothing left broken, a handoff written, the session compacted).

## Goals

1. **Keep awake for idle compaction.** After a turn ends, if the conversation is big enough
   for idle compaction (context ≥ `minTokens`, default 100 000, and ≥ Claude Code's own
   `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, 200 000 unless lowered), on the 1h cache TTL and the
   cache is warm, hold a Windows "system required" power request so the machine does not
   sleep (the screen still turns off). Release on: any compaction of the main conversation,
   the person writing a prompt, session end, or `holdMinutes` (default 70) after the hold
   started, or the end of a main turn that started while holding (re-planned at the next idle,
   since that turn renewed the cache). A busy state alone (a background agent, the compaction
   itself) does not release. By default hold only on AC power (`power: ac`); `power: always`
   holds on battery too.
2. **Agent-callable compaction.** A tool `compact_session({ instructions? })`. Compaction
   cannot run mid-turn, so the tool queues it and the mod runs `$.session.compact` right after
   the turn ends. In an SDK session (the desktop app's Code tab) `$.session.compact` is not
   offered yet; there the mod runs `/compact` through `$.command.run` and marks the manual
   compaction it makes as its own. The tool description says to call it only when the user asked for it (or
   when the mod's own limit notice asks), as the last action of a turn.
3. **Usage-limit wrap-up.** When the `five_hour` window reaches `limitPercent` (default 95)
   while the main conversation is busy, inject one notice into the running turn
   (`$.prompt.submit({ wait: false })`), sent only once a step of that turn calls a tool, so it
   joins the turn; a crossing on a text-only last response waits for the next working turn: finish the current step to a working state, start
   nothing big, write a handoff (done / left / how to continue) as the final message, then
   call `compact_session` with instructions to keep the handoff. Once per window: the time the
   warned window resets is kept in `$.state` (`warnedUntil`), so a reload of the module does not
   warn again, and times are compared, not the `resetsAt` string. Nothing happens while idle.
4. **Visible result.** A row above the prompt (`AbovePrompt` band):
   - while holding: `Waiting for idle compaction until HH:MM · the laptop won't sleep`;
   - once Claude Code has computed the idle summary ahead of time (`session.compact` with
     `trigger: 'precompute'`, main conversation, begun and finished outside a main turn and the
     person's prompt, while a hold runs): the row reads
     `Summary ready at HH:MM · compacting the session now`, and 5 s later (once core has kept the
     summary; queued only then, so an idle edge in between does not run it early) the mod installs it through its own compaction path (`$.session.compact`, or
     `/compact` in an SDK session), which reuses the kept summary. Core alone would install it only
     at the next prompt: the session would sit uncompacted, and a cold-cache guard such as
     cache-tax would price the whole old context. The row then reads
     `…compacted at <ready time> while you were away`, plus `· summary written anew` when core made
     a request of its own instead of reusing it. The hold stays until the install is over (done,
     failed or cancelled), so the laptop does not sleep before it; a failed install starts no new
     hold until a turn ends (the precompute will not come again). The person sending anything
     first (a prompt, or a command answered locally with no turn), the session ending (`/clear`
     goes on in the same process), or a main turn ending
     first (the summary no longer covers the conversation), cancels the install, also one already
     started whose call then fails (no `/compact` retry after the person's turn); a summary that
     goes in at the person's prompt instead (an `auto` compaction core answers without a request,
     so no `usage`) is shown the same way, at its ready time. What Claude Code 2.1.352 says of
     itself (its settings text): the background summary is made "so that /compact finds it
     ready", and core sends it in place of the context only once the prompt cache has expired.
     So installing at ready time gives up the last ~5 warm minutes of full context, by the
     person's choice (they return after hours or days). The precompute's `instructions` are left
     alone: core's own summary already reads as a handoff (request, files, errors, checks, all
     user messages, pending tasks, current work, next step), and a summary made with other
     instructions than the install's might not be reused;
   - after any compaction of the main conversation:
     `Session compacted at HH:MM while you were away · 312k → 41k tokens` (or
     `…compacted on request…`, or a plain `Session compacted at HH:MM · …` for `/compact` and
     threshold auto-compaction). It stays until the user's next prompt.
   Text in English or Russian (`language` option).
5. Raise nothing else: the threshold itself is set by the user in settings
   (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=100000`, the documented floor).

## Non-goals

- Compacting by itself on a timer (the built-in idle compaction does the compacting).
- Compacting conversations under 100k (re-caching them is cheap; the built-in floor is 100k).
- Keeping the cache warm (cache-tax does that; the two can coexist).
- macOS/Linux wake holds (the tool and limit features work anywhere; the hold is Windows-only
  and reports itself unavailable elsewhere).

## Anti-goals

- Holding the machine awake after the user's work is done for longer than the cap, or on
  battery by default (a laptop in a bag must not run for an hour).
- The agent compacting without being asked.
- Waking an idle session to tell it about the limit.

## Approaches considered

1. **Own idle timer that compacts** (davidar/claude-idle-compact and forks): the timer is
   frozen by standby just like the built-in one. Rejected.
2. **Keep-awake helper + built-in idle compaction** (chosen): the smallest piece that fixes
   the real cause; Claude Code keeps owning when and how to compact.
3. **Lower screen-off timeout / Windows settings**: global side effects (OLED screen on for an
   hour). Rejected.

## How (builder's calls)

- Hold helper: `scripts/hold-awake.ps1`, started with `$.process.spawn`; it calls
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` every 15 s while allowed
  (AC check with `-AcOnly`), clears it when not, exits by itself after `-MaxMinutes`.
  Killing the spawn stream (`return()`) releases it; the module unloading kills it too.
- Decisions live in pure functions (`hooks/logic.ts`) with unit tests; `hooks/register.ts`
  wires events, timers and UI.
- `$.state` atoms `notice` (the band row) and `warnedUntil` (the limit window already warned
  about), declared in `types/index.d.ts`.
- Options (`userConfig`): `power` (ac|always), `minTokens` (100000), `holdMinutes` (70),
  `limitPercent` (95, 0 = off), `language` (en|ru).
