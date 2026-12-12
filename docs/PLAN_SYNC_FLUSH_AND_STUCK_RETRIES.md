# SYN-1 - Finalize waits for sync; stuck games stop retrying

**Status:** Proposed. Implementation waits for owner approval of this plan.
**Scope:** `src/context/GameContext.tsx` cloud sync worker, `src/lib/gameParking.ts`
retry scheduling, and the finalize/flush callers in Game Info and summaries.
**Trigger:** 2026-12-12 field report. The Basketball game "Rebels vs Centinial"
showed "This game still has local changes that could not be synced" under
Cloud Finalization while the cloud already held all 156 events, with no
conflicts and no sync errors for that game.

## 1. What went wrong

### 1.1 Flush does not wait for a sync that is already running

`flushCloudGameSync`, `flushCloudSync` and `recoverDeletedEventParticipantSources`
call `runCloudSync()` and then read the parked record. When a background run is
already in flight, `runCloudSync` sets `queueAnotherSyncRef` and returns at
once. The flush then reads the record before the upload finishes, sees
`sync.dirty`, and reports a sync failure. Nothing failed. The check just ran
too early.

This dates from HKY-5B2 (2026-10-04). It is not a regression of the #519
same-recorder conflict fix.

### 1.2 Permanently failing games retry every 30 seconds forever

Retry backoff is `min(30s, 1s * 2^attempts)` for every non-network error. Two
parked games on the owner's phone failed 118 times each between 02:13 and 11:20
on 2026-12-12:

| Cloud game | Error | Why it never succeeds |
| --- | --- | --- |
| Basketball, Wayzata, 2026-11-07 (`final` in cloud) | `Basketball game binding failed: Finalized primary streams cannot accept event writes` | The cloud game is final, but the parked copy still has `gameStatus: in_progress` and unsynced local edits, so `hasSyncPrereqs` keeps it eligible. |
| Baseball test game, 2026-09-30 (aggregate) | `Team roster link failed: duplicate key value violates unique constraint "idx_team_players_active_jersey_unique"` | A local player's jersey collides with another active player on the cloud team. Retrying cannot change that. |

Each run uploads these two before it goes idle, so the worker is busy much of
the time. That makes 1.1 frequent, and it delayed the live game's uploads by
up to two minutes per change.

## 2. Proposed changes

### SYN-1A: flush waits for the in-flight run (the user-facing fix)

1. Keep the running sync as a promise in a ref (`syncRunPromiseRef`).
2. `runCloudSync()` returns that promise when a run is in flight, after setting
   `queueAnotherSyncRef`. The existing do/while loop already makes the running
   pass pick up the queued work, so the promise resolves only after the
   follow-up pass.
3. The three flush callers keep their current checks. They just run after the
   upload really finished.
4. The flush ignores other games' failures, as it does today. Only the target
   game's records decide the result.

Tests: a flush that starts while a background run is uploading resolves `ok`
once that run settles. A flush that starts mid-run, after an edit that the run
did not include, still uploads that edit before it resolves.

### SYN-1B: hold games whose error cannot fix itself

1. Add `isPermanentSyncError(message)` for known permanent server rejections:
   - `Finalized primary streams cannot accept event writes`
   - `Finalized <sport> game binding is incompatible`
   - Postgres unique violations (`duplicate key value violates unique constraint`)
2. On a permanent error, save the record with `status: 'error'`, the error text,
   `dirty: true` (the unsynced debt still blocks discard) and a new
   `sync.held: true` flag. `listDirtyParkedGameRecords` skips held records,
   the way it already skips held Baseball finals and conflicts awaiting review.
3. A held record retries only when the owner acts on it: a local edit (payload
   fingerprint change), opening it, or tapping a Sync button for it. Each of
   those clears `held` and makes one attempt.
4. For the finalized-elsewhere case, also set the local `gameStatus: 'final'`
   and use the existing message "Game was finalized elsewhere. Unsynced stats
   could not be saved." This is the same outcome that the `skippedFinalGame`
   path already produces. The local edits stay on the device for export and
   are never discarded automatically.
5. Other non-network errors keep the current backoff up to 30 seconds for the
   first five attempts, then back off to 5, 15 and 60 minutes. Network errors
   keep today's behavior.

Tests: each permanent message holds the record and stops auto-retry. An edit or
a manual Sync clears the hold. The finalized-elsewhere case marks the game final
and keeps the local edits. The long backoff applies after five generic failures.

## 3. Out of scope

- Why the Baseball test roster has a jersey collision. The hold stops the retry
  loop. Fixing the roster data is a separate follow-up if the game matters.
- Changing what Wayzata's kept local edits contain. The owner decides whether to
  export them, reopen the cloud game, or discard the local copy.
- Any server or migration change. Both slices are client only.

## 4. Decisions for the owner (recommendations)

1. **Ship 1A and 1B in one PR or two?** Recommend two PRs, 1A first, because 1A
   alone fixes the finalize button and is small.
2. **Hold, or only back off longer, for permanent errors?** Recommend hold
   (1B.2), because a fixed error should cost no network traffic, and the
   game's error stays visible.
3. **Backoff ladder for other errors (1B.5)?** Recommend 5, 15 and 60 minutes
   after five fast attempts.

## 5. Owner device recovery

No data change is required for the Centinial game. The cloud has every event.
Once 1A ships, Sync and Review finalizes it even while other games sync. Once
1B ships, the Wayzata and Baseball test copies show their error and stop
retrying. Clearing or exporting them stays the owner's choice.
