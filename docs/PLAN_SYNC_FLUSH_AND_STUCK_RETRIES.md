# SYN-1 - Finalize waits for sync; stuck games stop retrying

**Status:** Approved (#525). SYN-1A implemented for review; SYN-1B next.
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

1. Keep the running sync in a ref as `{ ownerId, promise }`
   (`syncRunRef`). `runCloudSync()` sets it when it claims the worker and clears
   it in the existing `finally`.
2. When a run is in flight for the **same** account, `runCloudSync()` sets
   `queueAnotherSyncRef` and returns that run's promise. The existing do/while
   loop already makes the running pass pick up the queued work, so the promise
   resolves only after the follow-up pass.
3. When the in-flight run belongs to a **different** account (A's upload still
   pending after B signs in), B never joins A's promise. B's flush awaits A's
   promise only as a worker-release signal, rechecks `isCurrentAccount()` (a
   further account change returns `ACCOUNT_CHANGED_REASON`), then calls
   `runCloudSync()` again, which starts or joins B's own run. It repeats until
   the run it awaited belongs to B. The existing `setSyncRetryTick` hand-off
   stays as the background path.
4. The three flush callers keep their current checks. They just run after the
   upload really finished.
5. The flush ignores other games' failures, as it does today. Only the target
   game's records decide the result.

Tests:
- A flush that starts while a background run is uploading resolves `ok` once
  that run settles.
- A flush that starts mid-run, after an edit that the run did not include,
  still uploads that edit before it resolves.
- Account switch: A's and B's uploads are both deferred. Releasing A alone does
  not settle B's flush. B's flush resolves only after B's own upload settles,
  and returns `ACCOUNT_CHANGED_REASON` if the account changes again meanwhile.

### SYN-1B: hold games whose error cannot fix itself

There are two kinds of stuck game, and they are held differently.

**Finalized elsewhere (event games).** This is the Wayzata case.

1. When an event-game sync fails with `Finalized primary streams cannot accept
   event writes` or `Finalized <sport> game binding is incompatible`, the
   client reads `games.status` for that game. Only a confirmed `final` changes
   anything. Otherwise the error goes through the normal path below.
2. On a confirmed final, the record gets `gameStatus: 'final'`, `status:
   'error'` and the existing message "Game was finalized elsewhere. Unsynced
   stats could not be saved."
3. Today `normalizeSyncState` keeps debt on a final game only for Baseball
   (`isHeldBaseballFinal`). A final Basketball game drops out of
   `hasTrackedSyncPayload` and is normalized to `dirty: false` even when the
   save passes `dirty: true`. SYN-1B generalizes that helper to
   `isHeldEventFinal`: an event-authority Basketball, Hockey or Baseball game
   with a cloud `gameId` and `gameStatus: 'final'`. Soccer is excluded because
   its final games already sync audit rows. The existing Baseball rules then
   apply unchanged to all three sports:
   - `dirty` survives save and reload, so the discard guard
     (`shouldBlockDiscardUnsyncedGame`) still protects the edits.
   - `listDirtyParkedGameRecords` skips the record.
   - `hasSyncPrereqs` stays false, so a final game is never written.
4. Retry happens only through a confirmed cloud reopen. The existing reopen
   flow refreshes the matching parked binding to `gameStatus: 'in_progress'`
   (Basketball `onReopened` and the shared settlement callback). The record
   then leaves `isHeldEventFinal`, the payload is syncable again, and the
   fingerprint mismatch makes it dirty and due at once (`nextAttemptAt: null`,
   `lastError` cleared). Opening the game or tapping Sync while it is still
   final makes no attempt and shows the final message.

**Retryable by the owner (any sport).** This is the Baseball roster case.

5. Postgres unique violations (`duplicate key value violates unique
   constraint`) save the record with `status: 'error'`, the error text, debt
   kept (the game is not final, so the fingerprint mismatch already keeps
   `dirty: true`), and a new `sync.held: true`. `normalizeSyncState` preserves
   `held`. `listDirtyParkedGameRecords` skips held records.
6. A held record retries once when the owner acts on it: a local edit (payload
   fingerprint change), opening it, or tapping a Sync button for it. Each clears
   `held` and makes one attempt.

**Everything else.**

7. Other non-network errors keep today's backoff (up to 30 seconds) for the
   first five attempts, then wait 5, 15 and 60 minutes. Network errors keep
   today's behavior.
8. The retry timer today caps its wait at 30 seconds and does not depend on
   `syncRetryTick`. With only a not-yet-due record, the early wake finds
   nothing due, changes no queue field, and nothing re-arms the timer, so the
   retry can be missed for good. Two rules replace that:
   - **The timer arms only for future deadlines.** It waits until the earliest
     `nextAttemptAt` that is still later than now among eligible records (held
     records and held finals are excluded), and its effect also depends on
     `syncRetryTick`, so an early wake re-arms for the remaining time. A record
     that is already due never arms a zero-delay timer, so a busy worker cannot
     cause a stream of immediate wakes. Browsers clamp delays above about
     24.8 days, which is far beyond 60 minutes.
   - **The worker owns already-due records.** Before it releases, the worker
     re-lists eligible records and runs another pass if any are due that it
     has not attempted in this run. Each attempt either cleans the record or
     sets a future `nextAttemptAt`, so the loop ends. A deadline that passes
     while another game uploads is therefore picked up by the running worker,
     not by the timer.

Tests:
- Basketball and Hockey finalized-elsewhere: the record is marked final, keeps
  `dirty: true` across save and a reload of storage, is skipped by the queue,
  is blocked from discard, and makes no write. After a confirmed reopen it
  becomes due and uploads once. Existing Baseball final tests stay unchanged.
- An unconfirmed "finalized" error (status read says `in_progress` or fails)
  follows the normal backoff.
- A unique violation holds the record. An edit, open or manual Sync clears the
  hold and makes exactly one attempt.
- Backoff with fake timers, one dirty game, and no edits, connectivity changes
  or other games: no upload before each deadline, and exactly one attempt at
  each of 5, 15 and 60 minutes.
- Busy worker: game A's upload is deferred, and game B's deadline passes. The
  timer does not re-arm at zero delay. The wake count stays bounded (at most
  one per future deadline) while A is pending. Releasing A makes B upload
  exactly once in the same worker run.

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
   (1B.3 and 1B.5), because a fixed error should cost no network traffic, and
   the game's error stays visible.
3. **Backoff ladder for other errors (1B.7)?** Recommend 5, 15 and 60 minutes
   after five fast attempts.

## 5. Owner device recovery

No data change is required for the Centinial game. The cloud has every event.
Once 1A ships, Sync and Review finalizes it even while other games sync. Once
1B ships, the Wayzata and Baseball test copies show their error and stop
retrying. Clearing or exporting them stays the owner's choice.

## 6. Delivery record

- **SYN-1A:** `GameContext` keeps `syncRunRef` (`{ owner, promise }`) for the
  running worker pass. `runOwnCloudSync(matches)` (used by `flushCloudSync`,
  `flushCloudGameSync` and deleted-source recovery) awaits another account's
  pass only as a release signal, rechecks the account, then registers a waiter
  in `src/lib/syncWaiters.ts` and starts or joins its own pass. The waiter
  settles when every matching game is clean, has finished an upload that
  started after the flush asked, or is not due and not uploading; it never
  waits for unrelated games, which can keep the worker loop running. Stale
  waiters settle without reading storage. `GameContextSyncLifetime.test.ts`
  covers joining a background upload, a mid-pass edit, an A/B account
  hand-off, a further account change, and a target that settles while
  unrelated uploads keep running (automatic effects on). The worker re-reads
  each queued record just before uploading it, so an edit made while an
  earlier game uploaded is sent instead of the batch's older snapshot.
  `flushCloudSync` judges the active game by its own record; the global
  pending flag still applies when that record is missing.
