# compact-while-away Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code mod that keeps a Windows laptop awake until built-in idle compaction runs, lets the agent queue a compaction for after its turn, and tells a working agent to wrap up near the five-hour limit.

**Architecture:** Pure decision functions in `hooks/logic.ts`; event wiring, the hold helper process and the band in `hooks/register.ts`; `scripts/hold-awake.ps1` holds the power request while it runs.

**Tech Stack:** Claude Code mods API 2.1.345 (`claude-code`, `claude-code/testing`), TypeScript, Windows PowerShell 5.1.

**Spec:** `docs/design.md`

## Global Constraints

- Options/defaults: `power` ac|always = ac; `minTokens` 100000; `holdMinutes` 70; `limitPercent` 95 (0 = off); `language` en|ru = en.
- Only the main conversation (no `agentId`) counts for holds, notices and limit warnings.
- Tool `compact_session`, input `{ instructions?: string }`, `isDeferred: false`; it only queues; compaction runs after the turn ends.
- Helper exits by itself after `-MaxMinutes`.
- No personal paths or data in the repo.

## Review Focus

- A hold never released (reload, session end, compaction during hold): helper self-expires; `release()` on every exit path.
- Repeated idle `session.state`: never two helpers.
- Queued compaction failing or skipped: show it, clear the queue, no retry loop.
- Limit notice more than once per window, or while idle.
- Queued compaction and hold on the same idle edge: compaction first, then re-evaluate (context now small → no hold).

---

### Task 1: Decision logic — `hooks/logic.ts`, test `hooks/logic.test.ts`

Produces:
- `holdPlan({ tokens?, ttl?, isWarm?, expiresAt?, now, minTokens, holdMinutes })` → `{ hold: true, until }` with `until = min(expiresAt + 3 min, now + holdMinutes)` (no expiresAt → now + holdMinutes), or `{ hold: false, reason: 'small'|'ttl'|'cold'|'unknown' }`.
- `limitCrossed(limits, threshold, warnedKey)` → `{ crossed: true, key, percent }` only for `five_hour` with `percentUsed >= threshold > 0` and `key = resetsAt ?? 'unknown'` ≠ `warnedKey`; else `{ crossed: false }`.
- `fmtTokens(312345) = '312k'`, `fmtTokens(1234000) = '1.2M'`; `fmtTime(ms)` = local `HH:MM`.
- `copy(lang)` with `holding(until)`, `compacted(kind, at, before?, after?)`, `limitNotice(percent)`, `toolQueued`, `toolDuplicate`, `failed(reason)`.

- [ ] Tests for each branch above; implement; `claude plugin test` passes.

### Task 2: Hold helper — `scripts/hold-awake.ps1`

- [ ] `-MaxMinutes [int]`, `-AcOnly [switch]`; P/Invoke `SetThreadExecutionState`; every 15 s: allowed → `0x80000001`, not → `0x80000000`; print state changes; `finally` clears. Verify a 1-minute run exits on its own and prints `holding`.

### Task 3: Mod wiring — manifest, `hooks/register.ts`, `types/index.d.ts`, test `hooks/register.test.ts`

- [ ] Tests (engine stood in by `on(...)`): tool call queues and answers; idle `session.state` after it runs `session.compact` with the instructions and sets the notice; `prompt.submit` clears the notice; `session.measure` with five_hour 96 while busy submits one `wait: false` prompt, a second measure does not; idle → no submit.
- [ ] Implement; `claude plugin validate`, `tsc`, `claude plugin test` pass.

### Task 4: Live check, install, threshold, review

- [ ] Dev-load in this session; call `compact_session`; see the band and the compaction.
- [ ] Install from `~/claude-mods/compact-while-away` (git repo, folder marketplace), options `language: ru`; `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=100000` in `~/.claude/settings.json` env.
- [ ] Fresh-agent review; fix important findings; repeat until clean. README.
