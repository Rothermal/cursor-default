import { shouldBlockDiscardUnsyncedGame } from './gameSyncFingerprint'
import {
  listDirtyParkedGameRecords,
  listParkedGameRecords,
  type ParkedGameRecord,
} from './gameParking'

/**
 * SYN-1A: lets a flush wait for the sync worker to finish the games it cares about, without
 * waiting for the whole worker loop. Unrelated games that keep failing and becoming due again
 * can keep the loop running for as long as they like; a flush must still settle.
 */
interface SyncWaiter {
  owner: object
  userId: string
  /** False once the account lifetime that asked has ended; its storage must not be read. */
  isCurrent: () => boolean
  matches: (record: ParkedGameRecord) => boolean
  /** Attempts numbered above this started after the flush asked to wait. */
  sinceAttempt: number
  resolve: () => void
}

export interface SyncWaitState {
  waiters: SyncWaiter[]
  attemptCount: number
  /** Local game id -> number of its latest attempt that has finished. */
  finishedAttempts: Map<string, number>
  attemptingId: string | null
}

export function createSyncWaitState(): SyncWaitState {
  return { waiters: [], attemptCount: 0, finishedAttempts: new Map(), attemptingId: null }
}

/** Call just before the worker starts uploading one record; returns that attempt's number. */
export function beginSyncAttempt(state: SyncWaitState, localGameId: string): number {
  state.attemptCount += 1
  state.attemptingId = localGameId
  return state.attemptCount
}

/** Call after the attempt settles, however it settled. */
export function finishSyncAttempt(state: SyncWaitState, localGameId: string, attempt: number): void {
  if (state.attemptingId === localGameId) state.attemptingId = null
  state.finishedAttempts.set(localGameId, attempt)
  notifySyncWaiters(state)
}

/**
 * A matching record is settled when it has nothing left to upload, when an attempt that started
 * after the flush asked has finished (it carried every edit made before the flush), or when the
 * worker will not pick it up now (not due, held, or local only) and is not uploading it.
 */
function waiterSettled(state: SyncWaitState, waiter: SyncWaiter): boolean {
  // A stale account's flush reports the account change itself; reading its storage now would
  // migrate the manifest away from the signed-in account.
  if (!waiter.isCurrent()) return true
  const records = listParkedGameRecords(waiter.userId).filter(waiter.matches)
  if (records.length === 0) return true
  const due = new Set(listDirtyParkedGameRecords(waiter.userId).map(record => record.localGameId))
  return records.every(record => {
    if (!record.sync.dirty && !shouldBlockDiscardUnsyncedGame(record.gameState, false)) return true
    if ((state.finishedAttempts.get(record.localGameId) ?? 0) > waiter.sinceAttempt) return true
    return !due.has(record.localGameId) && state.attemptingId !== record.localGameId
  })
}

export function notifySyncWaiters(state: SyncWaitState, endedOwner?: object): void {
  state.waiters = state.waiters.filter(waiter => {
    if (waiter.owner === endedOwner || waiterSettled(state, waiter)) {
      waiter.resolve()
      return false
    }
    return true
  })
}

/** Register before asking the worker to run, so no attempt can finish unobserved. */
export function addSyncWaiter(
  state: SyncWaitState,
  owner: object,
  userId: string,
  isCurrent: () => boolean,
  matches: (record: ParkedGameRecord) => boolean
): { promise: Promise<void>; settleIfIdle: (workerOwner: object | null) => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  const waiter: SyncWaiter = { owner, userId, isCurrent, matches, sinceAttempt: state.attemptCount, resolve }
  state.waiters.push(waiter)
  return {
    promise,
    // When this owner has no running worker, nothing will notify the waiter again.
    settleIfIdle: workerOwner => {
      if (workerOwner === owner) {
        notifySyncWaiters(state)
        return
      }
      state.waiters = state.waiters.filter(entry => entry !== waiter)
      resolve()
    },
  }
}
