# compact-while-away

A Claude Code mod that keeps your long sessions cheap to come back to, on a Windows laptop.

Claude Code compacts a long conversation you left idle about an hour after the last request,
while the one-hour prompt cache is still warm (`idleCompaction`, on by default). A warm
compaction costs a fraction of what re-sending the whole context costs once the cache has gone
cold. On a laptop with Modern Standby it almost never runs: the screen turns off after a few
minutes, Windows suspends Claude Code, and the hour never passes.

This mod does three things:

1. **Keeps the laptop awake until idle compaction runs.** When a turn ends and the conversation
   is big enough (100k tokens by default) on a warm one-hour cache, it holds a Windows
   "system required" power request. The screen still turns off. It lets go after the compaction,
   when you write again, when the session ends, or after 70 minutes at most. On AC power only,
   unless you choose otherwise.
2. **Lets Claude compact its own session when you ask.** Say "compact the session when you are
   done" and Claude calls the `compact_session` tool as its last step; the compaction runs right
   after the turn ends, so the final message is in the summary. Claude does not call it unasked.
3. **Wraps up near the five-hour limit.** When 95% of the five-hour usage window is used while
   Claude is working, the mod tells it to bring the current step to a working state, write a
   handoff (done, left, how to continue) and compact. Once per window; nothing happens while idle.

A row above the prompt says when the laptop is being held and, afterwards,
`Session compacted at 14:32 while you were away · 312k → 41k tokens`, until you write again.

## Install

```sh
claude plugin marketplace add <owner>/compact-while-away
claude plugin install compact-while-away@compact-while-away
```

Then lower Claude Code's idle-compaction threshold to match (100000 is its floor, 200000 its
default), in `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "100000" } }
```

Requires Claude Code 2.1.290 or later with mods, a one-hour prompt cache (the default on a
Claude subscription; set `promptCacheTtl` to `"1h"` otherwise) and Windows PowerShell 5.1.
The tool and the limit notice work on any OS; the keep-awake part is Windows-only.

## Options

In `/config`, under compact-while-away:

| Option | Default | What it does |
| --- | --- | --- |
| Keep awake on | `ac` | `ac`: hold only on AC power. `always`: on battery too. |
| Minimum context | `100000` | Hold only for conversations at least this big. Match `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`. |
| Longest hold (minutes) | `70` | Never hold longer than this after a turn ends. |
| Wrap up at (%) | `95` | Five-hour usage at which Claude is asked to wrap up. `0` turns it off. |
| Language | `en` | `en` or `ru`, for the row and the notice. |

## How it holds the laptop

`scripts/hold-awake.ps1` calls `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`
every 15 seconds. It stops when the mod kills it, when Claude Code's process is gone, or after
its own time limit, and the request ends with the process. Nothing is installed or changed in
Windows settings.

## Development

```sh
claude plugin test .
claude plugin validate .
```

Design and plan: `docs/design.md`, `docs/plan.md`.

---

## По-русски

Мод держит ноутбук на Windows активным (экран гаснет как обычно), пока Claude Code не сожмёт
простаивающую длинную сессию, пока кэш ещё тёплый. Даёт Claude инструмент «сжать сессию по
просьбе» и при 95% пятичасового лимита просит работающего агента аккуратно закончить, написать
итог и сжать сессию. Над полем ввода видно, держится ли ноутбук и когда сессия была сжата.
