<div align="center">

# compact-while-away

**Long Claude Code sessions that are cheap to come back to.**

A Claude Code mod that keeps a Windows laptop awake until idle compaction runs, lets Claude
compact its own session when you ask, and wraps work up safely before the five-hour limit runs out.

[![Claude Code mod](https://img.shields.io/badge/Claude%20Code-mod-D97757)](https://code.claude.com/docs)
[![Platform: Windows](https://img.shields.io/badge/keep--awake-Windows-0078D4)](#requirements)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Languages: en, ru](https://img.shields.io/badge/UI-en%20%7C%20ru-lightgrey)](#options)

[Install](#install) · [What it does](#what-it-does) · [Options](#options) · [FAQ](#faq) · [По-русски](#по-русски)

</div>

---

## The problem

When you leave a long conversation idle, Claude Code compacts it about an hour after the last
request, while the one-hour prompt cache is still warm (`idleCompaction`, on by default). A warm
compaction costs a fraction of re-sending the whole context once the cache has gone cold, so
coming back to a 300k-token session stays cheap.

On a laptop with Modern Standby that hour almost never passes. The screen turns off after a few
minutes, Windows suspends Claude Code, the cache goes cold, and your next prompt pays for the
whole context again.

## What it does

### 1. Keeps the laptop awake until idle compaction runs

When a turn ends and the conversation is big enough (100k tokens by default) on a warm
one-hour cache, the mod asks Windows to keep the system running. **The screen still turns off.**
It lets go as soon as the compaction has run, when you write again, when the session ends, or
after 70 minutes at most. By default it holds only on AC power.

Claude Code computes that summary ahead of time, a few minutes before the cache expires, but on
its own puts it in only when you next write: until then the session still holds the whole old
context. The mod compacts the session with that summary as soon as it is ready, so you come back
to a compacted session and the transcript shows it, and then lets the laptop sleep.

### 2. Lets Claude compact its own session when you ask

Tell Claude *"compact the session when you're done"* and it calls the `compact_session` tool
as its last step. The compaction runs right after the turn ends, so the final message makes it
into the summary. Claude never calls the tool on its own initiative.

### 3. Wraps up before the five-hour limit

When 95% of the five-hour usage window is used while Claude is working, the mod tells it to:

1. bring the current step to a working state, with nothing left broken or half-changed;
2. start nothing big;
3. write a handoff: what is done, what is left, how to continue;
4. compact the session, keeping that handoff.

This happens once per five-hour window (a reload of the mod does not repeat it), only while Claude
is working through tool calls, so it joins that work: it never starts a turn of its own or wakes
an idle session.

### You can see it happen

A row above the prompt box shows what the mod is doing and every compaction of the conversation:
your `/compact`, the automatic one, or the mod's own. It stays until you write again:

```text
Waiting for idle compaction until 15:41 · the laptop won't sleep, the screen still turns off
Summary ready at 15:33 · compacting the session now
Session compacted at 15:33 while you were away · 312k → 41k
Session compacted at 18:02 on request · 245k → 38k
Session compacted at 19:10 · 410k → 45k
```

## Install

In a Claude Code terminal session:

```text
/plugin install compact-while-away --marketplace ART1KZ/compact-while-away
```

Answer `y` to add the marketplace, then pick a scope (user is the usual choice).

From a shell:

```sh
claude plugin install compact-while-away --marketplace ART1KZ/compact-while-away
```

In the desktop app: click **+** next to the prompt box, then **Plugins** → **Add marketplace**
with `ART1KZ/compact-while-away`, then **Add plugin**.

### Lower the idle-compaction threshold (recommended)

Claude Code idle-compacts only conversations of at least 200k tokens by default. To match the
mod's default of 100k (Claude Code's floor), add this to `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "100000" } }
```

### Requirements

- Claude Code 2.1.290 or later, with mods. Works in the terminal, VS Code and the desktop app's
  Code tab.
- A one-hour prompt cache: the default on a Claude subscription; otherwise set `promptCacheTtl`
  to `"1h"`.
- Windows with Windows PowerShell 5.1 (built in) for the keep-awake part. Compaction on request
  and the limit wrap-up work on any OS.

## Usage

Nothing to do for the keep-awake part: finish a turn, walk away, and come back to a compacted
session.

To have Claude compact after a task, say so in your prompt:

> Refactor the parser, run the tests, and compact the session when you're done.

## Options

Set them when installing, or later in Claude Code's config menu (`/config` in a terminal session), under compact-while-away:

| Option | Default | What it does |
| --- | --- | --- |
| Keep awake on | `ac` | `ac`: hold only on AC power. `always`: on battery too. |
| Minimum context | `100000` | Hold only for conversations at least this big, and never below Claude Code's own threshold (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, 200000 unless lowered). |
| Longest hold (minutes) | `70` | Never hold longer than this after a turn ends (1–180). |
| Wrap up at (%) | `95` | Five-hour usage at which Claude is asked to wrap up. `0` turns it off. |
| Language | `en` | `en` or `ru`, for the row above the prompt and the notice to Claude. |

## How it works

- **Keep-awake.** `scripts/hold-awake.ps1` calls
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` every 15 seconds. It stops when
  the mod ends it, when Claude Code's process is gone, or at its own time limit; the request
  ends with the process. The hold lasts until a few minutes past the cache's expiry, and never
  longer than *Longest hold*. Nothing is installed and no Windows setting is changed.
- **Compaction on request.** A session cannot compact in the middle of a turn, so the tool only
  queues the compaction, and the mod runs it once the turn is over. In the desktop app it runs
  `/compact`, exactly as if you had typed it.
- **Limit wrap-up.** The mod watches the five-hour window Claude Code reports and sends one
  notice into the running turn when it crosses the threshold.

Everything runs locally. The mod makes no network requests and sends nothing anywhere.

## FAQ

**Will it drain my battery?**
Not by default: on battery the mod does not hold the laptop and says so in the row. Choose
`always` if you want it to.

**Does it keep the screen on?**
No. It only keeps the system from sleeping, and the screen turns off as usual.

**I never saw idle compaction happen. Why?**
It needs all of these: auto-compaction on, a one-hour prompt cache, a conversation above the
threshold, and about an hour idle with the computer awake. The last one is what this mod fixes.
In the desktop app Claude Code's own notice shows only in Verbose view, but the mod's row shows
either way.

**Can Claude compact on its own whenever it likes?**
No. The tool's description tells Claude to call it only when you asked, or when the mod's own
limit notice asks.

**How do I remove it?**

```sh
claude plugin uninstall compact-while-away
```

## Development

```sh
claude plugin test .      # unit tests for the decisions and the hooks
claude plugin validate .  # manifest, marketplace and hooks module
```

The design and the implementation plan are in [`docs/`](docs).

## License

[MIT](LICENSE) © ART1KZ

---

## По-русски

**Длинные сессии Claude Code, к которым дёшево возвращаться.**

Claude Code сам сжимает длинную сессию примерно через час простоя, пока кэш промпта ещё тёплый.
Это стоит в разы меньше, чем отправить весь контекст заново после остывания кэша. Но на ноутбуке
с Modern Standby экран гаснет через пару минут, Windows усыпляет Claude Code, и этот час так и
не наступает.

Что делает мод:

1. **Не даёт ноутбуку уснуть, пока сессия не сожмётся.** Экран гаснет как обычно. Мод
   отпускает ноутбук после сжатия, когда ты снова пишешь, или максимум через 70 минут.
   По умолчанию только от сети.
2. **Сжимает сессию по просьбе.** Напиши «когда закончишь — сожми сессию», и Claude последним
   шагом вызовет инструмент `compact_session`. Сжатие начнётся сразу после конца хода, так что
   итог попадёт в сводку. Сам, без просьбы, Claude его не вызывает.
3. **Аккуратно завершает работу у лимита.** Когда израсходовано 95% пятичасового лимита, мод
   просит работающего агента довести шаг до рабочего состояния, написать итог (что сделано, что
   осталось, как продолжить) и сжать сессию.

Над полем ввода видно, держится ли ноутбук и когда сессия была сжата: твоим `/compact`,
автоматически или самим модом. Строка остаётся, пока ты не напишешь снова. Чтобы строки были
по-русски, выбери язык `ru` в настройках плагина.

Установка, в терминальной сессии Claude Code:

```text
/plugin install compact-while-away --marketplace ART1KZ/compact-while-away
```

И снизь порог сжатия в простое до 100 000 токенов в `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS": "100000" } }
```
