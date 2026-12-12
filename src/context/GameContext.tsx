import {
  createContext,
  useContext,
  useReducer,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  type ReactNode,
} from 'react'
import { localGameDiscardError, type LocalGameDiscardOptions } from '../lib/localGameDiscard'
import { basketballSetupAccountScope, loadBasketballSetupDraft, clearBasketballSetupDraft } from '../lib/basketball/setupDraft'
import type {
  GameState,
  GameAction,
  CloudSyncState,
  CloudSyncStatus,
  SportConfig,
} from '../types'
import { useAuth } from './AuthContext'
import {
  syncGameSnapshotToCloud,
  loadLatestCloudGame,
  loadCloudGameById,
  getLastOpenedPreferenceSupport,
} from '../lib/cloudSync'
import {
  SoccerCloudRecoveryError,
  syncSoccerEventGameToCloud,
} from '../lib/soccer/cloudSync'
import {
  BasketballCloudRecoveryError,
  syncBasketballEventGameToCloud,
} from '../lib/basketball/cloudSync'
import { enableBasketballEventCloud } from '../lib/basketball/enableCloudSync'
import { HockeyCloudRecoveryError, syncHockeyEventGameToCloud } from '../lib/hockey/cloudSync'
import { enableHockeyEventCloud } from '../lib/hockey/enableCloudSync'
import { BaseballCloudRecoveryError, syncBaseballEventGameToCloud } from '../lib/baseball/cloudSync'
import { enableBaseballEventCloud } from '../lib/baseball/enableCloudSync'
import { isCurrentAuthUser } from '../lib/authIdentity'
import {
  applyBasketballReopenHandoff,
  loadBasketballReopenHandoff,
  type BasketballReopenHandoff,
} from '../lib/basketball/reopenHandoff'
import { applyHockeyReopenHandoff, type HockeyReopenHandoff } from '../lib/hockey/reopenHandoff'
import { applyBaseballReopenHandoff, type BaseballReopenHandoff } from '../lib/baseball/reopenHandoff'
import { loadBaseballCloudGameStatus, type BaseballCloudGameStatus } from '../lib/baseball/cloudLifecycle'
import {
  pauseRunningBasketballClockForWorkflow,
  shouldInterceptRunningBasketballClock,
  type BasketballWorkflowAction,
} from '../lib/basketball/productionClockPolicy'
import {
  pauseRunningHockeyClockForWorkflow,
  shouldInterceptRunningHockeyClock,
} from '../lib/hockey/live'
import {
  eventConflictRecoveryFingerprint,
  resolveEventConflictInState,
  settledEventSyncBase,
} from '../lib/gameEvents/eventConflictResolution'
import {
  deletedSourcePlayerRecoverySettlementPatch,
  deletedSourceRecoveryTeamId,
} from '../lib/gameEvents/deletedSourceRecovery'
import { eventCloudTransportAdapterForSport } from '../lib/eventCloudTransportAdapters'
import { supabase } from '../lib/supabase'
import { isPersistedSyncLastErrorNetworkish, logClientSyncError } from '../lib/logClientSyncError'
import { sanitizePlayerIdMapForCloud } from '../lib/uuidValidation'
import { playerIdMapForRoster, shotChartForRoster } from '../lib/rosterAlignment'
import { normalizeGameEventStream } from '../lib/gameEvents/stream'
import {
  addSyncWaiter,
  beginSyncAttempt,
  createSyncWaitState,
  finishSyncAttempt,
  notifySyncWaiters,
} from '../lib/syncWaiters'
import { normalizeSportGameState } from '../lib/sportGameState/state'
import { eventCloudPolicyForState, normalizeEventCloudPolicyState } from '../lib/eventCloudPolicy'
import { retiredGameAuthorityForHydration } from '../lib/legacyGameRetirement'
import { getBasketballEventCreationPolicy } from '../lib/sportAvailability'
import { rebuildGameEventProjection } from '../lib/gameEvents/projection'
import { gameEventProjectors, gameEventRegistry } from '../lib/gameEvents/runtime'
import { sports } from '../config/sports'
import {
  buildGameSyncFingerprint,
  canHydrateAsActiveGame,
  currentPeriodForCloudHydrate,
  shouldBlockDiscardUnsyncedGame,
  shouldDeferCloudResumeHydration,
  shouldRejectSkippedFinalSync,
  shouldSkipAutoHydrateForDifferentCloudGame,
  withLastSyncedGameFingerprint,
  cloudSyncRouteForState,
  isEventCloudSyncEligible,
  isCloudSyncEligible,
  isSoccerEventCloudSyncEligible,
} from '../lib/gameSyncFingerprint'
import {
  createInitialCloudSyncState,
  createInitialState,
  gameReducer,
} from '../lib/gameReducer'
import {
  activeCloudSyncStateAction,
  resolvedCloudGameStatus,
} from '../lib/cloudSyncState'
import {
  activateParkedGame,
  beginNewActiveParkedGame,
  commitGameSetupState,
  discardParkedGame as discardParkedGameStorage,
  getActiveLocalGameId,
  getParkedGameRecord,
  hasDirtyParkedGames,
  listDirtyParkedGameRecords,
  listParkedGameRecords,
  listParkedGames,
  loadActiveParkedGameState,
  parkActiveGame,
  parkedGameStorageErrorMessage,
  saveActiveGameState,
  saveActiveGameStateAtomically,
  saveParkedGameRecordState,
  saveParkedGameRecordStateAtomically,
  type ParkedGameRecord,
  type ParkedGameSummary,
} from '../lib/gameParking'

import {
  GAME_STORAGE_KEY,
  getPendingSyncFlag,
  setPendingSyncFlag,
} from '../lib/gameStorageKeys'

const ACCOUNT_CHANGED_REASON = 'The signed-in account changed. Try again.'

/** Basketball's durable server receipt, or a sport-owned handoff from the manager's reopen result. */
export type EventReopenHandoff = BasketballReopenHandoff | HockeyReopenHandoff | BaseballReopenHandoff

export { GAME_STORAGE_KEY } from '../lib/gameStorageKeys'

const CLOUD_RESUME_TARGETS_KEY = 'statkeeper_cloud_resume_targets'
/** One row per user+message: persisted `cloudSync.lastError` uploaded to `client_sync_errors`. */
const SYNC_LAST_ERROR_BACKFILL_PREFIX = 'statkeeper_sync_err_backfill:'

const CLOUD_SYNC_STATUSES: CloudSyncStatus[] = [
  'offline',
  'idle',
  'syncing',
  'synced',
  'error',
]

function workflowConfirmationMessage(action: BasketballWorkflowAction): string {
  switch (action) {
    case 'park_commit':
      return 'Park the current game and continue?'
    case 'setup_replace_commit':
      return 'Park the current game and continue with this setup?'
    case 'new_game_commit':
      return 'Park the current game and start another?'
    case 'resume_commit':
      return 'Park the current game and open the selected game?'
    case 'reload_commit':
      return 'Reload to apply the app update? Your current game remains saved.'
    case 'setup_visit':
    case 'setup_edit':
    case 'setup_cancel':
    case 'route_navigation':
    case 'workspace_tab':
      return 'Continue?'
  }
}

function normalizeCloudStatus(value: unknown, fallback: CloudSyncStatus): CloudSyncStatus {
  if (typeof value === 'string' && CLOUD_SYNC_STATUSES.includes(value as CloudSyncStatus)) {
    return value as CloudSyncStatus
  }

  return fallback
}

function hasSyncPrereqs(state: GameState, isConfigured: boolean, userId: string | null): boolean {
  return Boolean(
    isConfigured &&
    userId &&
    supabase &&
    state.sport &&
    state.gameInfo &&
    isCloudSyncEligible(state) &&
    (
      state.cloudSync.gameStatus !== 'final' ||
      isSoccerEventCloudSyncEligible(state)
    )
  )
}

function canSyncState(
  state: GameState,
  isConfigured: boolean,
  userId: string | null,
  isOnline: boolean
): boolean {
  return Boolean(isOnline && hasSyncPrereqs(state, isConfigured, userId))
}

function getInitialOnlineState(): boolean {
  if (typeof navigator === 'undefined') {
    return true
  }
  return navigator.onLine
}

function isLikelyNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /(network|offline|failed to fetch|fetch failed|timeout)/i.test(message)
}

function loadResumeTargets(): Record<string, string> {
  try {
    const saved = localStorage.getItem(CLOUD_RESUME_TARGETS_KEY)
    if (!saved) return {}
    const parsed = JSON.parse(saved) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

function getResumeTarget(userId: string): string | null {
  const targets = loadResumeTargets()
  const gameId = targets[userId]
  return typeof gameId === 'string' && gameId.length > 0 ? gameId : null
}

function setResumeTarget(userId: string, gameId: string | null): void {
  const targets = loadResumeTargets()
  if (gameId) {
    targets[userId] = gameId
  } else {
    delete targets[userId]
  }
  localStorage.setItem(CLOUD_RESUME_TARGETS_KEY, JSON.stringify(targets))
}

function buildHydratedStateFromCloudGame(
  cloudGame: Awaited<ReturnType<typeof loadLatestCloudGame>>,
  localState?: GameState
): GameState | null {
  if (!cloudGame) return null
  const sport = sports.find(item => item.id === cloudGame.sportId)
  if (!sport) return null

  return withLastSyncedGameFingerprint({
    gameDataAuthority: null,
    sport,
    gameInfo: cloudGame.gameInfo,
    players: cloudGame.players,
    activePlayerId: cloudGame.activePlayerId,
    opponentScore: cloudGame.opponentScore,
    homeTeamScore: cloudGame.homeTeamScore,
    homeScoreAdjustment: cloudGame.homeScoreAdjustment,
    notes: cloudGame.notes,
    currentPeriod: localState
      ? currentPeriodForCloudHydrate(localState, cloudGame.gameId)
      : 1,
    teamStatsConfig: cloudGame.teamStatsConfig,
    actionLog: [],
    shotChart: cloudGame.shotChart ?? [],
    eventStream: null,
    sportGameState: null,
    cloudSync: {
      ...createInitialCloudSyncState('synced'),
      seasonId: cloudGame.seasonId ?? null,
      teamId: cloudGame.teamId,
      gameId: cloudGame.gameId,
      gameStatus: cloudGame.status,
      playerIdMap: cloudGame.playerIdMap,
      lastSyncedAt: cloudGame.hydratedAt,
      status: 'synced',
      lastError: null,
      shotChartHydrationDroppedRows: cloudGame.shotChartHydrationDroppedRows ?? 0,
    },
  })
}

function loadState(userId: string | null): GameState {
  try {
    const parkedState = loadActiveParkedGameState(userId)
    const saved = parkedState ? JSON.stringify(parkedState) : localStorage.getItem(GAME_STORAGE_KEY)
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<GameState>
      // Drop cleanly synced finals. Keep skipped-final / fingerprint-ahead locals so reload
      // cannot wipe stats that discard guards are meant to protect. Use pendingDurable=false
      // so a dirty *other* parked game does not force restoring a clean final.
      if (
        parsed.cloudSync?.gameStatus === 'final' &&
        !shouldBlockDiscardUnsyncedGame(parsed as GameState, false)
      ) {
        return createInitialState()
      }
      const fallbackStatus = normalizeCloudStatus(parsed.cloudSync?.status, 'idle')
      const restoredStatus = fallbackStatus === 'syncing' ? 'idle' : fallbackStatus

      const restoredPlayers = Array.isArray(parsed.players) ? parsed.players : []
      const sanitizedMap = sanitizePlayerIdMapForCloud(parsed.cloudSync?.playerIdMap ?? {})

      const restoredState = normalizeEventCloudPolicyState({
        ...createInitialState(restoredStatus),
        ...parsed,
        gameDataAuthority: retiredGameAuthorityForHydration(parsed),
        homeTeamScore: typeof parsed.homeTeamScore === 'number' ? parsed.homeTeamScore : null,
        homeScoreAdjustment: typeof parsed.homeScoreAdjustment === 'number' ? parsed.homeScoreAdjustment : 0,
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
        currentPeriod:
          typeof parsed.currentPeriod === 'number' && parsed.currentPeriod >= 1
            ? Math.floor(parsed.currentPeriod)
            : 1,
        teamStatsConfig: parsed.teamStatsConfig ?? null,
        eventStream: normalizeGameEventStream(parsed.eventStream),
        sportGameState: normalizeSportGameState(parsed.sportGameState),
        basketballCourtOrientation:
          parsed.basketballCourtOrientation === 'flipped' ? 'flipped' : 'standard',
        shotChart: shotChartForRoster(Array.isArray(parsed.shotChart) ? parsed.shotChart : [], restoredPlayers),
        players: restoredPlayers,
        actionLog: Array.isArray(parsed.actionLog) ? parsed.actionLog : [],
        cloudSync: {
          ...createInitialCloudSyncState(restoredStatus),
          ...(parsed.cloudSync ?? {}),
          playerIdMap: playerIdMapForRoster(sanitizedMap, restoredPlayers),
          gameStatus: parsed.cloudSync?.gameStatus ?? null,
          status: restoredStatus,
          shotChartHydrationDroppedRows:
            typeof parsed.cloudSync?.shotChartHydrationDroppedRows === 'number'
              ? Math.max(0, Math.floor(parsed.cloudSync.shotChartHydrationDroppedRows))
              : 0,
          lastSyncedGameFingerprint:
            typeof parsed.cloudSync?.lastSyncedGameFingerprint === 'string'
              ? parsed.cloudSync.lastSyncedGameFingerprint
              : null,
          eventSyncBase:
            parsed.cloudSync?.eventSyncBase && typeof parsed.cloudSync.eventSyncBase === 'object'
              ? parsed.cloudSync.eventSyncBase
              : {},
          eventConflicts: Array.isArray(parsed.cloudSync?.eventConflicts)
            ? parsed.cloudSync.eventConflicts
            : [],
          pendingEventConflictResolutions: Array.isArray(
            parsed.cloudSync?.pendingEventConflictResolutions
          )
            ? parsed.cloudSync.pendingEventConflictResolutions
            : [],
        },
      })
      return rebuildGameEventProjection(
        restoredState,
        gameEventRegistry,
        gameEventProjectors
      ).state
    }
  } catch {
    // ignore parse errors
  }

  return createInitialState()
}

interface GameContextType {
  state: GameState
  dispatch: React.Dispatch<GameAction>
  activeLocalGameId: string | null
  parkedGames: ParkedGameSummary[]
  parkingError: string | null
  clearParkingError: () => void
  prepareActiveGameMutation: (action: BasketballWorkflowAction) => boolean
  startNewGame: (sport: SportConfig) => boolean
  commitGameSetup: (
    nextState: GameState,
    expectedLocalGameId?: string | null,
    beforeCommit?: (localGameId: string) => void
  ) => CommitGameSetupResult
  openGameSnapshot: (state: GameState) => boolean
  parkCurrentGame: () => boolean
  resumeParkedGame: (localGameId: string) => GameState | null
  discardParkedGame: (localGameId: string, options?: LocalGameDiscardOptions) => boolean
  /** Trigger an immediate cloud sync; resolves when the sync attempt finishes. */
  flushCloudSync: () => Promise<FlushCloudSyncResult>
  flushCloudGameSync: (gameId: string) => Promise<FlushCloudSyncResult>
  recoverDeletedEventParticipantSources: () => Promise<FlushCloudSyncResult>
  /** Enable cloud sync for the active local-only Basketball, Hockey or Baseball event game. */
  enableEventCloudSync: () => Promise<FlushCloudSyncResult>
  markEventCloudGameReopened: (
    gameId: string,
    handoff?: EventReopenHandoff | null
  ) => Promise<void>
  markBaseballCloudGameFinalized: (gameId: string) => void
  refreshBaseballCloudGameStatus: (gameId: string, isCurrent?: () => boolean) => Promise<BaseballCloudGameStatus | null>
  resolveEventConflict: (
    eventId: string,
    resolution: 'local' | 'remote'
  ) => { ok: true } | { ok: false; reason: string }
}

export type FlushCloudSyncResult =
  | { ok: true }
  | { ok: false; reason: string }

export type CommitGameSetupResult =
  | { ok: true; localGameId: string }
  | { ok: false; reason: string }

const GameContext = createContext<GameContextType | null>(null)

export function GameProvider({ children }: { children: ReactNode }) {
  const { user, isConfigured } = useAuth()
  const userId = user?.id ?? null
  const [state, dispatch] = useReducer(gameReducer, userId, loadState)
  const [isOnline, setIsOnline] = useState(getInitialOnlineState)
  const [parkedGames, setParkedGames] = useState<ParkedGameSummary[]>(() =>
    listParkedGames(userId)
  )
  const [activeLocalGameId, setActiveLocalGameId] = useState<string | null>(() =>
    getActiveLocalGameId(userId)
  )
  const [parkingError, setParkingError] = useState<string | null>(null)
  const [syncRetryTick, setSyncRetryTick] = useState(0)
  const stateRef = useRef(state)
  const syncInFlightRef = useRef(false)
  const queueAnotherSyncRef = useRef(false)
  /** The running worker pass and the account lifetime that owns it (SYN-1A). */
  const syncRunRef = useRef<{ owner: object; promise: Promise<void> } | null>(null)
  const syncWaitRef = useRef(createSyncWaitState())
  /** Seeded from localStorage so cloud hydration cannot race ahead of the pending-sync restore effect. */
  const pendingSyncRef = useRef(getPendingSyncFlag())
  const debounceTimerRef = useRef<number | null>(null)
  const prevUserIdRef = useRef<string | null>(userId)
  // Async work keeps its original lifetime, even if this account signs back in later.
  const accountRef = useRef({ userId, active: true })
  const baseballStatusGenerationRef = useRef(new Map<string, number>())
  const baseballStatusRequestRef = useRef(new Map<string, number>())
  if (accountRef.current.userId !== userId) {
    accountRef.current.active = false
    accountRef.current = { userId, active: true }
  }
  const account = accountRef.current
  const isCurrentAccount = useCallback(
    () => accountRef.current === account && account.active && isCurrentAuthUser(userId),
    [account, userId]
  )
  useEffect(() => {
    account.active = true
    return () => { account.active = false }
  }, [account])
  // Stale callbacks must stop before storage reads can clear another owner's manifest.
  const isStaleOwner = useCallback(
    (ownerId: string | null) => ownerId !== userId || !isCurrentAccount(),
    [isCurrentAccount, userId]
  )
  const hydratedUserRef = useRef<string | null>(null)
  const eventCloudEligible = isEventCloudSyncEligible(state)

  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])

  /** Upload a previously persisted sync error once (before `client_sync_errors` existed or insert failed). */
  useEffect(() => {
    if (!isConfigured || !userId || !supabase || !isOnline) return
    const msg = state.cloudSync.lastError?.trim()
    if (!msg || state.cloudSync.status !== 'error') return
    if (isPersistedSyncLastErrorNetworkish(msg)) return

    const key = `${SYNC_LAST_ERROR_BACKFILL_PREFIX}${userId}:${msg}`
    try {
      if (localStorage.getItem(key) === '1') return
    } catch {
      return
    }

    let cancelled = false
    void (async () => {
      const ok = await logClientSyncError(userId, msg, stateRef.current, {
        bypassThrottle: true,
        extraContext: { source: 'localStorage_backfill' },
      })
      if (cancelled || !ok) return
      try {
        localStorage.setItem(key, '1')
      } catch {
        // ignore
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    isConfigured,
    userId,
    isOnline,
    state.cloudSync.lastError,
    state.cloudSync.status,
  ])

  useEffect(() => {
    try {
      setParkedGames(saveActiveGameState(state, userId))
      setActiveLocalGameId(getActiveLocalGameId(userId))
    } catch (error) {
      setParkingError(parkedGameStorageErrorMessage(error))
    }
  }, [state, userId])

  useEffect(() => {
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      const resetState = createInitialState(!isConfigured || !isOnline ? 'offline' : 'idle')
      stateRef.current = resetState
      pendingSyncRef.current = false
      dispatch({ type: 'HYDRATE_STATE', state: resetState })
      setParkedGames(listParkedGames(userId))
      setActiveLocalGameId(getActiveLocalGameId(userId))
      hydratedUserRef.current = null
      prevUserIdRef.current = userId
    }
  }, [isConfigured, isOnline, userId])

  const prepareActiveGameMutation = useCallback(
    (action: BasketballWorkflowAction) => {
      if (isStaleOwner(userId)) return false
      const current = stateRef.current
      const hasActiveGame = Boolean(
        current.sport &&
        (current.gameInfo || current.players.length > 0 || current.eventStream || current.sportGameState)
      )
      if (!hasActiveGame) return true

      const runningBasketballClock = shouldInterceptRunningBasketballClock(current, action)
      const runningHockeyClock = shouldInterceptRunningHockeyClock(current, action)
      const runningClock = runningBasketballClock || runningHockeyClock
      if (action === 'reload_commit' && !runningClock) return true

      const message = runningBasketballClock
        ? 'The Basketball clock is running. Pause and continue?'
        : runningHockeyClock
          ? 'The Hockey clock is running. Pause and continue?'
          : workflowConfirmationMessage(action)
      if (!window.confirm(message)) return false
      if (!runningClock) return true

      const paused = runningHockeyClock
        ? pauseRunningHockeyClockForWorkflow(current, action, { recorderUserId: userId })
        : pauseRunningBasketballClockForWorkflow(current, action, {
          recorderUserId: userId,
        })
      if (!paused.ok) {
        setParkingError(paused.message)
        return false
      }
      try {
        setParkedGames(saveActiveGameState(paused.state, userId))
        setActiveLocalGameId(getActiveLocalGameId(userId))
      } catch (error) {
        setParkingError(parkedGameStorageErrorMessage(error))
        return false
      }
      stateRef.current = paused.state
      dispatch({ type: 'HYDRATE_STATE', state: paused.state })
      setParkingError(null)
      return true
    },
    [isStaleOwner, userId]
  )

  const blockUnpreparedRunningClock = useCallback(
    (action: BasketballWorkflowAction) => {
      if (shouldInterceptRunningHockeyClock(stateRef.current, action)) {
        setParkingError('Pause the running Hockey clock before parking or opening another game.')
        return true
      }
      if (!shouldInterceptRunningBasketballClock(stateRef.current, action)) return false
      setParkingError('Pause the running Basketball clock before parking or opening another game.')
      return true
    },
    []
  )

  const startNewGame = useCallback(
    (sport: SportConfig) => {
      if (sport.id === 'baseball' || sport.id === 'basketball' || sport.id === 'hockey') {
        setParkingError(`Start ${sport.name} from its event setup. Existing games remain saved.`)
        return false
      }
      if (blockUnpreparedRunningClock('new_game_commit')) return false
      try {
        saveActiveGameState(stateRef.current, userId)
        beginNewActiveParkedGame(userId)
        setActiveLocalGameId(getActiveLocalGameId(userId))
        setParkedGames(listParkedGames(userId))
        setParkingError(null)
        dispatch({ type: 'SET_SPORT', sport })
        return true
      } catch (error) {
        setParkingError(parkedGameStorageErrorMessage(error))
        return false
      }
    },
    [blockUnpreparedRunningClock, userId]
  )

  const commitGameSetup = useCallback(
    (
      nextState: GameState,
      expectedLocalGameId: string | null = null,
      beforeCommit?: (localGameId: string) => void
    ): CommitGameSetupResult => {
      if (isStaleOwner(userId)) return { ok: false, reason: 'The setup account changed.' }
      if (
        !expectedLocalGameId &&
        blockUnpreparedRunningClock('setup_replace_commit')
      ) {
        return {
          ok: false,
          reason: 'Pause the running Basketball clock before replacing this game.',
        }
      }
      try {
        const committed = commitGameSetupState(
          stateRef.current,
          nextState,
          userId,
          expectedLocalGameId,
          // Creation policy is rechecked at commit; obsolete device preferences cannot choose authority.
          getBasketballEventCreationPolicy().canCreateNewEventGame,
          beforeCommit
        )
        stateRef.current = nextState
        dispatch({ type: 'HYDRATE_STATE', state: nextState })
        setActiveLocalGameId(committed.localGameId)
        setParkedGames(committed.summaries)
        setParkingError(null)
        return { ok: true, localGameId: committed.localGameId }
      } catch (error) {
        const reason = error instanceof Error
          ? error.message
          : parkedGameStorageErrorMessage(error)
        setParkingError(reason)
        return { ok: false, reason }
      }
    },
    [blockUnpreparedRunningClock, isStaleOwner, userId]
  )

  const openGameSnapshot = useCallback(
    (nextState: GameState) => {
      // A page that awaited a cloud read may call this after the account changed.
      if (isStaleOwner(userId)) return false
      if (blockUnpreparedRunningClock('resume_commit')) return false
      let createdLocalGameId: string | null = null
      let previousActiveLocalGameId: string | null = null
      try {
        saveActiveGameState(stateRef.current, userId)
        previousActiveLocalGameId = getActiveLocalGameId(userId)
        createdLocalGameId = beginNewActiveParkedGame(userId)
        saveActiveGameState(nextState, userId)
        stateRef.current = nextState
        dispatch({ type: 'HYDRATE_STATE', state: nextState })
        setActiveLocalGameId(getActiveLocalGameId(userId))
        setParkedGames(listParkedGames(userId))
        setParkingError(null)
        return true
      } catch (error) {
        if (createdLocalGameId) {
          try {
            discardParkedGameStorage(createdLocalGameId, userId)
          } catch {
            // Ignore rollback cleanup failures; the original storage error is surfaced below.
          }
        }
        if (previousActiveLocalGameId) {
          try {
            activateParkedGame(previousActiveLocalGameId, userId)
          } catch {
            // Ignore rollback restore failures; the in-memory game remains unchanged.
          }
        }
        try {
          setActiveLocalGameId(getActiveLocalGameId(userId))
          setParkedGames(listParkedGames(userId))
        } catch {
          // ignore secondary refresh failures
        }
        setParkingError(parkedGameStorageErrorMessage(error))
        return false
      }
    },
    [blockUnpreparedRunningClock, isStaleOwner, userId]
  )

  const parkCurrentGame = useCallback(() => {
    if (blockUnpreparedRunningClock('park_commit')) return false
    try {
      saveActiveGameState(stateRef.current, userId)
      setParkedGames(parkActiveGame(userId))
      setActiveLocalGameId(null)
      setParkingError(null)
      dispatch({ type: 'RESET_GAME' })
      return true
    } catch (error) {
      setParkingError(parkedGameStorageErrorMessage(error))
      return false
    }
  }, [blockUnpreparedRunningClock, userId])

  const resumeParkedGame = useCallback(
    (localGameId: string) => {
      if (isStaleOwner(userId)) return null
      if (
        getActiveLocalGameId(userId) !== localGameId &&
        blockUnpreparedRunningClock('resume_commit')
      ) return null
      try {
        saveActiveGameState(stateRef.current, userId)
        const nextState = activateParkedGame(localGameId, userId)
        if (!nextState) return null
        stateRef.current = nextState
        dispatch({ type: 'HYDRATE_STATE', state: nextState })
        setActiveLocalGameId(localGameId)
        setParkedGames(listParkedGames(userId))
        setParkingError(null)
        return nextState
      } catch (error) {
        setParkingError(parkedGameStorageErrorMessage(error))
        return null
      }
    },
    [blockUnpreparedRunningClock, isStaleOwner, userId]
  )

  const discardParkedGame = useCallback(
    (localGameId: string, options?: LocalGameDiscardOptions) => {
      const record = getParkedGameRecord(localGameId, userId)
      const wasActive = getActiveLocalGameId(userId) === localGameId
      const error = record ? localGameDiscardError({ state: record.gameState, dirty: record.sync.dirty,
        active: wasActive, syncing: syncInFlightRef.current, options }) : 'That local game is no longer available.'
      if (error) {
        setParkingError(error)
        return false
      }

      try {
        setParkedGames(discardParkedGameStorage(localGameId, userId))
        setActiveLocalGameId(getActiveLocalGameId(userId))
        pendingSyncRef.current = hasDirtyParkedGames(userId)
        setPendingSyncFlag(pendingSyncRef.current)
        setParkingError(null)
        try {
          const scope = basketballSetupAccountScope(userId)
          const draft = loadBasketballSetupDraft(scope)
          if (draft?.committedLocalGameId === localGameId) clearBasketballSetupDraft(scope)
          if (userId && record?.gameState.cloudSync.gameId === getResumeTarget(userId)) setResumeTarget(userId, null)
        } catch {
          setParkingError('Local game deleted, but its setup/resume shortcut could not be cleared. Review setup before creating another game.')
        }
        if (wasActive) {
          dispatch({ type: 'RESET_GAME' })
        }
        return true
      } catch (error) {
        setParkingError(parkedGameStorageErrorMessage(error))
        return false
      }
    },
    [userId]
  )

  useEffect(() => {
    if (!isConfigured || !userId || !supabase) return
    if (hydratedUserRef.current === userId) return

    let cancelled = false
    const hydrateFromCloud = async () => {
      // Skip auto-resume when local progress is not yet reflected in the last synced fingerprint,
      // when there is no cloud game id yet, or when `statkeeper_pending_sync` is set (offline / network
      // failure path). Otherwise a cloud fetch can overwrite newer localStorage state (silent data loss).
      if (shouldDeferCloudResumeHydration(stateRef.current, getPendingSyncFlag())) {
        hydratedUserRef.current = userId
        return
      }

      const fingerprintBeforeFetch = buildGameSyncFingerprint(stateRef.current)

      try {
        const preferredGameId = getResumeTarget(userId)
        const latestCloudGame = await loadLatestCloudGame(userId)
        let cloudGame = latestCloudGame

        if (preferredGameId && getLastOpenedPreferenceSupport() === 'missing') {
          const preferredCloudGame = await loadCloudGameById(userId, preferredGameId)
          if (preferredCloudGame && canHydrateAsActiveGame(preferredCloudGame.status)) {
            cloudGame = preferredCloudGame
          } else {
            setResumeTarget(userId, null)
          }
        }
        if (cancelled) return

        const nextState = buildHydratedStateFromCloudGame(cloudGame, stateRef.current)
        if (!nextState) {
          // `null` from API: nothing to resume. Non-null `cloudGame` but null state (e.g. unknown sport):
          // do not mark hydrated — a later retry may succeed if data changes.
          if (cloudGame === null) {
            hydratedUserRef.current = userId
          }
          return
        }

        if (
          shouldSkipAutoHydrateForDifferentCloudGame(
            stateRef.current,
            nextState.cloudSync.gameId
          )
        ) {
          // Local session is already bound to a different cloud game. Manual open parks first;
          // auto-hydrate must not overwrite that active localStorage slot.
          hydratedUserRef.current = userId
          return
        }

        if (nextState.cloudSync.gameId && canHydrateAsActiveGame(nextState.cloudSync.gameStatus ?? '')) {
          setResumeTarget(userId, nextState.cloudSync.gameId)
        }

        if (buildGameSyncFingerprint(stateRef.current) !== fingerprintBeforeFetch) {
          // Local game changed while the cloud fetch was in flight; do not replace it with stale data.
          hydratedUserRef.current = userId
          return
        }

        hydratedUserRef.current = userId
        stateRef.current = nextState
        dispatch({ type: 'HYDRATE_STATE', state: nextState })
      } catch (error) {
        if (cancelled) return
        dispatch({
          type: 'SET_CLOUD_SYNC_STATE',
          cloudSync: {
            status: 'error',
            lastError: error instanceof Error ? error.message : 'Cloud load failed',
          },
        })
      }
    }

    void hydrateFromCloud()
    return () => {
      cancelled = true
    }
  }, [isConfigured, isOnline, userId])

  useEffect(() => {
    if (!userId) return
    if (!state.cloudSync.gameId || eventCloudEligible) return
    if (!canHydrateAsActiveGame(state.cloudSync.gameStatus ?? '')) return
    setResumeTarget(userId, state.cloudSync.gameId)
  }, [eventCloudEligible, state.cloudSync.gameId, state.cloudSync.gameStatus, userId])

  useEffect(() => {
    if ((!isConfigured || !isOnline) && state.cloudSync.status !== 'offline') {
      dispatch({
        type: 'SET_CLOUD_SYNC_STATE',
        cloudSync: {
          status: 'offline',
          lastError: null,
        },
      })
      return
    }

    if (isConfigured && isOnline && state.cloudSync.status === 'offline') {
      dispatch({
        type: 'SET_CLOUD_SYNC_STATE',
        cloudSync: {
          status: 'idle',
          lastError: null,
        },
      })
    }
  }, [isConfigured, isOnline, state.cloudSync.status])

  const refreshParkingState = useCallback(() => {
    if (!isCurrentAccount()) return
    setParkedGames(listParkedGames(userId))
    setActiveLocalGameId(getActiveLocalGameId(userId))
    pendingSyncRef.current = hasDirtyParkedGames(userId)
    setPendingSyncFlag(pendingSyncRef.current)
  }, [isCurrentAccount, userId])

  const syncParkedRecord = useCallback(
    async (record: ParkedGameRecord) => {
      if (!isCurrentAccount()) return
      const snapshot = record.gameState
      const snapshotFingerprint = buildGameSyncFingerprint(snapshot)
      const snapshotRecoveryFingerprint = eventConflictRecoveryFingerprint(snapshot)
      const snapshotUserId = userId
      const baseballGameId = snapshot.sportGameState?.sportId === 'baseball' ? snapshot.cloudSync.gameId : null
      const baseballGeneration = baseballGameId ? baseballStatusGenerationRef.current.get(baseballGameId) ?? 0 : 0
      const lifecycleIsCurrent = () => !baseballGameId ||
        (baseballStatusGenerationRef.current.get(baseballGameId) ?? 0) === baseballGeneration
      if (!getParkedGameRecord(record.localGameId, snapshotUserId)) return

      const isActiveRecord = getActiveLocalGameId(snapshotUserId) === record.localGameId

      if (!canSyncState(snapshot, isConfigured, snapshotUserId, isOnline)) {
        if (!isOnline && hasSyncPrereqs(snapshot, isConfigured, snapshotUserId)) {
          const offlineState: GameState = {
            ...snapshot,
            cloudSync: {
              ...snapshot.cloudSync,
              status: 'offline',
              lastError: null,
            },
          }
          saveParkedGameRecordState(record.localGameId, offlineState, snapshotUserId, {
            dirty: true,
            lastError: null,
            nextAttemptAt: null,
          })
          if (isActiveRecord) {
            dispatch({
              type: 'SET_CLOUD_SYNC_STATE',
              cloudSync: {
                status: 'offline',
                lastError: null,
              },
            })
          }
        }
        return
      }

      const syncingState: GameState = {
        ...snapshot,
        cloudSync: {
          ...snapshot.cloudSync,
          status: 'syncing',
          lastError: null,
        },
      }
      saveParkedGameRecordState(record.localGameId, syncingState, snapshotUserId, {
        dirty: true,
        lastError: null,
        nextAttemptAt: null,
      })
      refreshParkingState()
      if (isActiveRecord) {
        dispatch({
          type: 'SET_CLOUD_SYNC_STATE',
          cloudSync: {
            status: 'syncing',
            lastError: null,
          },
        })
      }

      try {
        const assertCurrent = () => {
          if (!isCurrentAccount()) throw new Error(ACCOUNT_CHANGED_REASON)
          if (!lifecycleIsCurrent()) throw new Error('The Baseball cloud lifecycle changed. Sync again.')
        }
        const syncRoute = cloudSyncRouteForState(snapshot)
        const synced = syncRoute === 'soccer_events'
          ? await syncSoccerEventGameToCloud({
              state: snapshot,
              userId: snapshotUserId!,
              localGameId: record.localGameId,
              assertCurrent,
            })
          : syncRoute === 'basketball_events'
          ? await syncBasketballEventGameToCloud({
              state: snapshot,
              userId: snapshotUserId!,
              localGameId: record.localGameId,
              assertCurrent,
            })
          : syncRoute === 'hockey_events'
          ? await syncHockeyEventGameToCloud({
              state: snapshot,
              userId: snapshotUserId!,
              localGameId: record.localGameId,
              assertCurrent,
            })
          : syncRoute === 'baseball_events'
          ? await syncBaseballEventGameToCloud({
              state: snapshot,
              userId: snapshotUserId!,
              localGameId: record.localGameId,
              assertCurrent,
            })
          : syncRoute === 'aggregate'
          ? await syncGameSnapshotToCloud({
              state: snapshot,
              userId: snapshotUserId!,
            })
          : (() => {
              throw new Error('This game does not support cloud sync.')
            })()
        if (!isCurrentAccount() || !lifecycleIsCurrent()) return
        const latestRecord = getParkedGameRecord(record.localGameId, snapshotUserId)
        if (!latestRecord) return

        const latestState = latestRecord.gameState
        const isStillActiveRecord = getActiveLocalGameId(snapshotUserId) === record.localGameId

        // Reject when either the sync-start snapshot OR post-await local state still has
        // unsynced edits. Checking only `snapshot` let mid-sync edits report success while
        // cloud stayed final and `gameStatus: 'final'` cleared the dirty queue forever.
        if (
          'skippedFinalGame' in synced &&
          synced.skippedFinalGame &&
          (shouldRejectSkippedFinalSync(snapshot) ||
            shouldRejectSkippedFinalSync(latestState))
        ) {
          const errorState: GameState = {
            ...latestState,
            cloudSync: {
              ...latestState.cloudSync,
              gameStatus: 'final',
              status: 'error',
              lastError: 'Game was finalized elsewhere. Unsynced stats could not be saved.',
            },
          }
          saveParkedGameRecordState(record.localGameId, errorState, snapshotUserId, {
            // Stop auto-retry (cloud is final / hasSyncPrereqs false). Fingerprint mismatch
            // still blocks discard via shouldBlockDiscardUnsyncedGame.
            dirty: false,
            attempts: latestRecord.sync.attempts + 1,
            lastError: errorState.cloudSync.lastError,
            nextAttemptAt: null,
          })
          if (isStillActiveRecord) {
            dispatch({
              type: 'SET_CLOUD_SYNC_STATE',
              cloudSync: {
                gameStatus: 'final',
                status: 'error',
                lastError: errorState.cloudSync.lastError,
              },
            })
          }
          return
        }

        const syncedPayloadState = 'syncedState' in synced ? synced.syncedState : snapshot
        const recoveryUnchanged =
          eventConflictRecoveryFingerprint(latestState) === snapshotRecoveryFingerprint
        const localUnchanged =
          buildGameSyncFingerprint(latestState) === snapshotFingerprint && recoveryUnchanged
        const payloadState =
          'syncedState' in synced && localUnchanged ? synced.syncedState : latestState
        const cloudSyncPatch: Partial<CloudSyncState> = {
          seasonId: synced.seasonId,
          teamId: synced.teamId,
          gameId: synced.gameId,
          gameStatus: resolvedCloudGameStatus(
            snapshot.cloudSync.gameStatus,
            synced
          ),
          playerIdMap: synced.playerIdMap,
          status: 'synced',
          lastSyncedAt: synced.syncedAt,
          lastError: null,
          shotChartHydrationDroppedRows:
            'shotChartCloudSync' in synced && synced.shotChartCloudSync === 'synced'
              ? 0
              : snapshot.cloudSync.shotChartHydrationDroppedRows,
          // Sticky until a sync completes with nothing left to repair, so the notice
          // survives the re-render that follows the repairing sync.
          repairedPlayerLinks:
            'repairedPlayerLinks' in synced ? synced.repairedPlayerLinks : undefined,
          ...(syncRoute === 'baseball_events' && 'syncedState' in synced ? {
            tournamentSyncWarning: synced.syncedState.cloudSync.tournamentSyncWarning ?? null,
          } : {}),
          lastSyncedGameFingerprint: buildGameSyncFingerprint(syncedPayloadState),
          eventSyncBase: settledEventSyncBase({
            latestState,
            snapshotState: snapshot,
            syncedState: 'syncedState' in synced ? synced.syncedState : localUnchanged ? syncedPayloadState : null,
            localUnchanged,
            recoveryUnchanged,
          }),
          eventConflicts: localUnchanged
            ? syncedPayloadState.cloudSync.eventConflicts ?? []
            : latestState.cloudSync.eventConflicts ?? [],
          pendingEventConflictResolutions: localUnchanged
            ? syncedPayloadState.cloudSync.pendingEventConflictResolutions ?? []
            : (latestState.cloudSync.pendingEventConflictResolutions ?? []).filter(
                pending => !(snapshot.cloudSync.pendingEventConflictResolutions ?? []).some(
                  uploaded => uploaded.conflictId === pending.conflictId
                )
              ),
          ...deletedSourcePlayerRecoverySettlementPatch(),
        }
        const nextState: GameState = {
          ...payloadState,
          cloudSync: {
            ...payloadState.cloudSync,
            ...cloudSyncPatch,
          },
        }
        saveParkedGameRecordState(record.localGameId, nextState, snapshotUserId, {
          attempts: 0,
          lastError: null,
          nextAttemptAt: null,
        })
        if (
          snapshotUserId &&
          isStillActiveRecord &&
          !isEventCloudSyncEligible(snapshot)
        ) {
          setResumeTarget(snapshotUserId, synced.gameId)
        }
        if (isStillActiveRecord) {
          dispatch(activeCloudSyncStateAction(
            nextState,
            cloudSyncPatch,
            'syncedState' in synced && localUnchanged
          ))
        }
      } catch (error) {
        if (!isCurrentAccount() || !lifecycleIsCurrent()) return
        const networkish = isLikelyNetworkError(error)
        const errMsg = error instanceof Error ? error.message : 'Cloud sync failed'
        const latestRecord = getParkedGameRecord(record.localGameId, snapshotUserId)
        if (!latestRecord) return

        const latestState = latestRecord.gameState
        const canApplyRecovery =
          (error instanceof SoccerCloudRecoveryError ||
            error instanceof BasketballCloudRecoveryError ||
            error instanceof HockeyCloudRecoveryError ||
            error instanceof BaseballCloudRecoveryError) &&
          buildGameSyncFingerprint(latestState) === snapshotFingerprint &&
          eventConflictRecoveryFingerprint(latestState) === snapshotRecoveryFingerprint
        const recoveredState = canApplyRecovery ? error.recoveredState : latestState
        const attempts = latestRecord.sync.attempts + 1
        const retryMs = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5))
        const errorState: GameState = {
          ...recoveredState,
          cloudSync: {
            ...recoveredState.cloudSync,
            ...deletedSourcePlayerRecoverySettlementPatch(),
            status: networkish ? 'offline' : 'error',
            lastError: networkish ? null : errMsg,
          },
        }
        saveParkedGameRecordState(record.localGameId, errorState, snapshotUserId, {
          dirty: true,
          attempts,
          lastError: networkish ? null : errMsg,
          nextAttemptAt: retryMs > 0 ? new Date(Date.now() + retryMs).toISOString() : null,
        })
        if (getActiveLocalGameId(snapshotUserId) === record.localGameId) {
          const errorPatch: Partial<CloudSyncState> = {
            ...deletedSourcePlayerRecoverySettlementPatch(),
            status: networkish ? 'offline' : 'error',
            lastError: networkish ? null : errMsg,
          }
          dispatch(activeCloudSyncStateAction(errorState, errorPatch, canApplyRecovery))
        }
        if (!networkish && snapshotUserId) {
          void logClientSyncError(snapshotUserId, errMsg, latestState)
        }
      } finally {
        refreshParkingState()
      }
    },
    [isConfigured, isCurrentAccount, isOnline, refreshParkingState, userId]
  )

  const runCloudSync = useCallback(async () => {
    if (!isCurrentAccount() || !isConfigured || !userId || !supabase) return

    if (!isOnline) {
      pendingSyncRef.current = hasDirtyParkedGames(userId)
      setPendingSyncFlag(pendingSyncRef.current)
      return
    }

    if (syncInFlightRef.current) {
      queueAnotherSyncRef.current = true
      // Callers that need their own account's upload use runOwnCloudSync, which never
      // treats another account's run as its own.
      return syncRunRef.current?.promise
    }

    syncInFlightRef.current = true
    let releaseRun!: () => void
    const run = { owner: account, promise: new Promise<void>(resolve => { releaseRun = resolve }) }
    syncRunRef.current = run
    try {
      do {
        if (!isCurrentAccount()) return
        queueAnotherSyncRef.current = false
        const dirtyRecords = listDirtyParkedGameRecords(userId)
        if (dirtyRecords.length === 0) break

        for (const listed of dirtyRecords) {
          if (!isCurrentAccount()) return
          // The batch was listed before earlier uploads awaited; upload the record as it is now,
          // so an edit made meanwhile is never replaced by the older snapshot (SYN-1A).
          const record = listDirtyParkedGameRecords(userId)
            .find(candidate => candidate.localGameId === listed.localGameId)
          if (!record) continue
          const attempt = beginSyncAttempt(syncWaitRef.current, record.localGameId)
          try {
            await syncParkedRecord(record)
          } finally {
            finishSyncAttempt(syncWaitRef.current, record.localGameId, attempt)
          }
        }
      } while (queueAnotherSyncRef.current)
    } finally {
      syncInFlightRef.current = false
      if (syncRunRef.current === run) syncRunRef.current = null
      if (queueAnotherSyncRef.current && !isCurrentAccount() && accountRef.current.active) {
        // The current account's effect must claim the released worker, not this stale owner.
        setSyncRetryTick(tick => tick + 1)
      }
      refreshParkingState()
      notifySyncWaiters(syncWaitRef.current, account)
      releaseRun()
    }
  }, [account, isConfigured, isCurrentAccount, isOnline, refreshParkingState, syncParkedRecord, userId])

  /**
   * Resolve once this account's worker has finished the matching games (SYN-1A): an upload that
   * started after this call has settled, or the game has nothing left the worker will send now.
   * Another account's run is awaited only as a worker-release signal. Unrelated games that keep
   * retrying never hold the caller.
   */
  const runOwnCloudSync = useCallback(async (matches: (record: ParkedGameRecord) => boolean) => {
    for (;;) {
      if (!isCurrentAccount() || !userId) return
      const running = syncInFlightRef.current ? syncRunRef.current : null
      if (running && running.owner !== account) {
        await running.promise
        continue
      }
      const waiter = addSyncWaiter(syncWaitRef.current, account, userId, isCurrentAccount, matches)
      void runCloudSync()
      waiter.settleIfIdle(syncInFlightRef.current ? syncRunRef.current?.owner ?? null : null)
      await waiter.promise
      return
    }
  }, [account, isCurrentAccount, runCloudSync, userId])

  const flushCloudSync = useCallback(async (): Promise<FlushCloudSyncResult> => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }
    const flushedId = getActiveLocalGameId(userId)
    await runOwnCloudSync(record => record.localGameId === flushedId)
    if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }
    const activeId = getActiveLocalGameId(userId)
    const activeRecord = activeId ? getParkedGameRecord(activeId, userId) : null
    const s = activeRecord?.gameState ?? stateRef.current
    if (s.cloudSync.status === 'error') {
      return { ok: false, reason: s.cloudSync.lastError ?? 'Cloud sync failed' }
    }
    if (!isOnline || s.cloudSync.status === 'offline') {
      return { ok: false, reason: 'Offline — connect to sync before continuing' }
    }
    // The flush waits only for the active game, so judge it by its own record. Other games'
    // pending uploads stay in the global flag, which still guards hydration and the
    // missing-record fallback.
    const unsynced = activeRecord
      ? activeRecord.sync.dirty || shouldDeferCloudResumeHydration(s, false)
      : shouldDeferCloudResumeHydration(s, getPendingSyncFlag())
    if (unsynced) {
      return { ok: false, reason: 'Latest changes could not be synced. Try again.' }
    }
    return { ok: true }
  }, [isCurrentAccount, isOnline, runOwnCloudSync, userId])

  const recoverDeletedEventParticipantSources = useCallback(
    async (): Promise<FlushCloudSyncResult> => {
      if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }
      const localGameId = getActiveLocalGameId(userId)
      const current = stateRef.current
      if (!localGameId || !getParkedGameRecord(localGameId, userId)) {
        return { ok: false, reason: 'This local game is unavailable.' }
      }
      if (!isEventCloudSyncEligible(current) || !deletedSourceRecoveryTeamId(current)) {
        return { ok: false, reason: 'Historical player recovery requires a team event game.' }
      }

      const recoveryState: GameState = {
        ...current,
        cloudSync: {
          ...current.cloudSync,
          allowDeletedSourcePlayerRecovery: true,
          status: 'idle',
          lastError: null,
        },
      }
      try {
        saveActiveGameState(recoveryState, userId)
      } catch (error) {
        return { ok: false, reason: parkedGameStorageErrorMessage(error) }
      }
      stateRef.current = recoveryState
      dispatch({ type: 'HYDRATE_STATE', state: recoveryState })
      await runOwnCloudSync(record => record.localGameId === localGameId)
      if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }

      const result = getParkedGameRecord(localGameId, userId)?.gameState ?? stateRef.current
      if (result.cloudSync.status === 'error') {
        return { ok: false, reason: result.cloudSync.lastError ?? 'Cloud sync failed' }
      }
      if (result.cloudSync.status === 'offline') {
        return { ok: false, reason: 'Offline - reconnect before preserving player history.' }
      }
      return { ok: true }
    },
    [isCurrentAccount, runOwnCloudSync, userId]
  )

  const flushCloudGameSync = useCallback(async (
    gameId: string
  ): Promise<FlushCloudSyncResult> => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    await runOwnCloudSync(record => record.gameState.cloudSync.gameId === gameId)
    if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }
    if (!isOnline) {
      return { ok: false, reason: 'Offline - connect to sync before continuing' }
    }
    const matching = listParkedGameRecords(userId).filter(
      record => record.gameState.cloudSync.gameId === gameId
    )
    const failed = matching.find(
      record => record.gameState.cloudSync.status === 'error'
    )
    if (failed) {
      return {
        ok: false,
        reason: failed.gameState.cloudSync.lastError ?? 'Cloud sync failed',
      }
    }
    const offline = matching.some(
      record => record.gameState.cloudSync.status === 'offline'
    )
    if (offline) {
      return { ok: false, reason: 'Offline - connect to sync before continuing' }
    }
    if (
      matching.some(record =>
        record.sync.dirty ||
        shouldBlockDiscardUnsyncedGame(record.gameState, record.sync.dirty)
      )
    ) {
      return {
        ok: false,
        reason: 'This game still has local changes that could not be synced.',
      }
    }
    return { ok: true }
  }, [isCurrentAccount, isOnline, runOwnCloudSync, userId])

  const enableEventCloudSync = useCallback(async (): Promise<FlushCloudSyncResult> => {
    if (!isCurrentAccount()) return { ok: false, reason: ACCOUNT_CHANGED_REASON }
    const sportId = stateRef.current.sport?.id
    const label = sportId === 'hockey' ? 'Hockey' : sportId === 'baseball' ? 'Baseball' : 'Basketball'
    if (!isConfigured || !supabase) {
      return { ok: false, reason: `${label} cloud sync requires Supabase configuration.` }
    }
    if (!userId) {
      return { ok: false, reason: `Sign in before enabling ${label} cloud sync.` }
    }
    if (!isOnline) {
      return { ok: false, reason: `Reconnect before enabling ${label} cloud sync.` }
    }

    const localGameId = getActiveLocalGameId(userId)
    const snapshot = stateRef.current
    const snapshotFingerprint = buildGameSyncFingerprint(snapshot)
    if (!localGameId || !getParkedGameRecord(localGameId, userId)) {
      return { ok: false, reason: `This local ${label} game is unavailable.` }
    }

    const assertCurrent = () => {
      if (!isCurrentAccount()) throw new Error(ACCOUNT_CHANGED_REASON)
      const currentRecord = getParkedGameRecord(localGameId, userId)
      if (
        getActiveLocalGameId(userId) !== localGameId ||
        !currentRecord ||
        buildGameSyncFingerprint(stateRef.current) !== snapshotFingerprint ||
        buildGameSyncFingerprint(currentRecord.gameState) !== snapshotFingerprint ||
        eventCloudPolicyForState(stateRef.current) !== 'local_only' ||
        eventCloudPolicyForState(currentRecord.gameState) !== 'local_only'
      ) {
        throw new Error('This game changed while cloud sync was being enabled. Try again.')
      }
    }
    const validateBinding = (gameId: string) => {
      assertCurrent()
      const duplicate = listParkedGameRecords(userId).find(record =>
        record.localGameId !== localGameId && record.gameState.cloudSync.gameId === gameId
      )
      if (duplicate) {
        throw new Error(`Another local game already owns this cloud ${label} game.`)
      }
    }

    let enabled: { state: GameState; cloudGameId: string }
    let summaries: ParkedGameSummary[]
    try {
      const enable = sportId === 'hockey'
        ? enableHockeyEventCloud
        : sportId === 'baseball'
        ? enableBaseballEventCloud
        : enableBasketballEventCloud
      enabled = await enable({
        state: snapshot,
        userId,
        localGameId,
        assertCurrent,
        validateBinding,
      })
      assertCurrent()
      validateBinding(enabled.cloudGameId)
      summaries = saveParkedGameRecordStateAtomically(
        localGameId,
        enabled.state,
        userId,
        {
          dirty: false,
          attempts: 0,
          lastError: null,
          nextAttemptAt: null,
        }
      )
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error
          ? error.message
          : `${label} cloud sync could not be enabled.`,
      }
    }

    stateRef.current = enabled.state
    dispatch({ type: 'HYDRATE_STATE', state: enabled.state })
    try {
      setResumeTarget(userId, enabled.cloudGameId)
    } catch {
      // The resume preference is optional; the confirmed local/cloud binding remains authoritative.
    }
    setParkedGames(summaries)
    setActiveLocalGameId(localGameId)
    pendingSyncRef.current = summaries.some(
      game => game.syncDirty && game.eventCloudPolicy !== 'local_only'
    )
    setPendingSyncFlag(pendingSyncRef.current)
    setParkingError(null)
    return { ok: true }
  }, [isConfigured, isCurrentAccount, isOnline, userId])

  const applyBaseballCloudLifecycle = useCallback((
    gameId: string,
    status: BaseballCloudGameStatus,
    handoff: BaseballReopenHandoff | null = null
  ): boolean => {
    if (!userId || isStaleOwner(userId)) return false
    const matches = (candidate: GameState) => candidate.gameDataAuthority === 'sport_events' &&
      candidate.sportGameState?.sportId === 'baseball' && candidate.cloudSync.gameId === gameId
    const active = stateRef.current
    const activeMatches = matches(active)
    const activeId = getActiveLocalGameId(userId)
    const records = listParkedGameRecords(userId).filter(record => record.ownerId === userId && matches(record.gameState))
    const transition = (current: GameState): GameState => {
      if (handoff) {
        const applied = applyBaseballReopenHandoff(current, userId, gameId, handoff)
        if (!applied.ok) throw new Error(applied.reason)
        return applied.state
      }
      return current.cloudSync.gameStatus === status ? current : {
        ...current, cloudSync: { ...current.cloudSync, gameStatus: status },
      }
    }
    let nextActive = active
    let changed = false
    for (const record of records) {
      const isActive = activeMatches && record.localGameId === activeId
      const source = isActive ? active : record.gameState
      const next = transition(source)
      if (next !== source) {
        changed = true
        const appended = next.eventStream !== source.eventStream
        saveParkedGameRecordStateAtomically(record.localGameId, next, userId, appended ? {
          dirty: true,
          attempts: record.sync.attempts,
          lastError: record.sync.lastError,
          lastSuccessfulSyncRevision: record.sync.lastSuccessfulSyncRevision,
          nextAttemptAt: null,
        } : {
          ...record.sync,
          dirty: record.sync.dirty || shouldBlockDiscardUnsyncedGame(next, false),
        })
      }
      if (isActive) nextActive = next
    }
    if (activeMatches && !records.some(record => record.localGameId === activeId)) {
      // Clean final persistence removes the slot, not the still-mounted React state.
      if (activeId) throw new Error('The active local game changed. Open this recording again.')
      nextActive = transition(active)
      if (nextActive !== active && status !== 'final') saveActiveGameStateAtomically(nextActive, userId)
      changed ||= nextActive !== active
    }
    if (changed) baseballStatusGenerationRef.current.set(gameId, (baseballStatusGenerationRef.current.get(gameId) ?? 0) + 1)
    // Never expose an editable in-memory stream until its durable write succeeded.
    if (nextActive !== active) {
      stateRef.current = nextActive
      dispatch({ type: 'HYDRATE_STATE', state: nextActive })
    }
    setParkedGames(listParkedGames(userId))
    setActiveLocalGameId(getActiveLocalGameId(userId))
    if (changed) setParkingError(null)
    return true
  }, [isStaleOwner, userId])

  const markBaseballCloudGameFinalized = useCallback((gameId: string) => {
    if (isStaleOwner(userId)) return
    baseballStatusGenerationRef.current.set(gameId, (baseballStatusGenerationRef.current.get(gameId) ?? 0) + 1)
    try {
      applyBaseballCloudLifecycle(gameId, 'final')
    } catch (error) {
      setParkingError(parkedGameStorageErrorMessage(error))
    }
  }, [applyBaseballCloudLifecycle, isStaleOwner, userId])

  const refreshBaseballCloudGameStatus = useCallback(async (gameId: string, callerIsCurrent: () => boolean = () => true) => {
    if (!userId || isStaleOwner(userId) || !callerIsCurrent()) return null
    const generation = baseballStatusGenerationRef.current.get(gameId) ?? 0
    const request = (baseballStatusRequestRef.current.get(gameId) ?? 0) + 1
    baseballStatusRequestRef.current.set(gameId, request)
    const isCurrent = () => !isStaleOwner(userId) && callerIsCurrent() &&
      (baseballStatusGenerationRef.current.get(gameId) ?? 0) === generation &&
      baseballStatusRequestRef.current.get(gameId) === request
    try {
      const observedActive = stateRef.current
      const observedActiveId = getActiveLocalGameId(userId)
      const bindings = () => JSON.stringify(listParkedGameRecords(userId).filter(record => record.gameState.cloudSync.gameId === gameId))
      const observedBindings = bindings()
      const status = await loadBaseballCloudGameStatus(gameId)
      if (!isCurrent()) return null
      if (stateRef.current !== observedActive || getActiveLocalGameId(userId) !== observedActiveId ||
        bindings() !== observedBindings) return null
      return applyBaseballCloudLifecycle(gameId, status) ? status : null
    } catch (error) {
      if (isCurrent()) setParkingError(error instanceof Error ? error.message : parkedGameStorageErrorMessage(error))
      return null
    }
  }, [applyBaseballCloudLifecycle, isStaleOwner, userId])

  const markEventCloudGameReopened = useCallback(async (
    gameId: string,
    suppliedHandoff?: EventReopenHandoff | null
  ) => {
    try {
      if (isStaleOwner(userId)) return
      if (suppliedHandoff && 'sportId' in suppliedHandoff && suppliedHandoff.sportId === 'baseball') {
        baseballStatusGenerationRef.current.set(gameId, (baseballStatusGenerationRef.current.get(gameId) ?? 0) + 1)
        applyBaseballCloudLifecycle(gameId, 'in_progress', suppliedHandoff)
        return
      }
      if (suppliedHandoff === null && (
        stateRef.current.sportGameState?.sportId === 'baseball' && stateRef.current.cloudSync.gameId === gameId ||
        listParkedGameRecords(userId).some(record => record.gameState.sportGameState?.sportId === 'baseball' && record.gameState.cloudSync.gameId === gameId)
      )) {
        baseballStatusGenerationRef.current.set(gameId, (baseballStatusGenerationRef.current.get(gameId) ?? 0) + 1)
        applyBaseballCloudLifecycle(gameId, 'in_progress')
        return
      }
      // Only Basketball has a server handoff read; Hockey/Baseball pass a reopen result or null.
      const handoff = suppliedHandoff === undefined
        ? await loadBasketballReopenHandoff(gameId)
        : suppliedHandoff
      if (isStaleOwner(userId)) return
      const matches = listParkedGameRecords(userId).filter(
        record => record.gameState.cloudSync.gameId === gameId
      )
      for (const record of matches) {
        // A copy without a durable receipt learns of a reopen only while it still holds final,
        // so a Game Info visit never clears an unrelated sync error.
        if (
          !handoff &&
          (record.gameState.sportGameState?.sportId === 'hockey' || record.gameState.sportGameState?.sportId === 'baseball') &&
          record.gameState.cloudSync.gameStatus !== 'final'
        ) continue
        const cloudStateChanged = record.gameState.cloudSync.gameStatus !== 'in_progress' ||
          record.gameState.cloudSync.status !== 'idle' ||
          record.gameState.cloudSync.lastError !== null
        const cloudReopenedState: GameState = cloudStateChanged
          ? {
              ...record.gameState,
              cloudSync: {
                ...record.gameState.cloudSync,
                gameStatus: 'in_progress',
                status: 'idle',
                lastError: null,
              },
            }
          : record.gameState
        const applied = handoff && userId
          ? 'sportId' in handoff
            ? applyHockeyReopenHandoff(cloudReopenedState, userId, gameId, handoff)
            : applyBasketballReopenHandoff(cloudReopenedState, userId, gameId, handoff)
          : { ok: true as const, state: cloudReopenedState, changed: cloudStateChanged }
        if (!applied.ok) {
          setParkingError(applied.reason)
          return
        }
        if (!applied.changed) continue
        // A status-only handoff appended nothing to upload.
        const dirty = handoff
          ? !('sportId' in handoff) || applied.state.eventStream !== cloudReopenedState.eventStream
          : false
        saveParkedGameRecordStateAtomically(record.localGameId, applied.state, userId, {
          dirty: dirty ? true : record.sync.dirty,
          nextAttemptAt: dirty ? null : record.sync.nextAttemptAt,
        })
        if (record.localGameId === activeLocalGameId) {
          stateRef.current = applied.state
          dispatch({ type: 'HYDRATE_STATE', state: applied.state })
        }
      }
      setParkedGames(listParkedGames(userId))
      setParkingError(null)
    } catch (error) {
      setParkingError(parkedGameStorageErrorMessage(error))
    }
  }, [activeLocalGameId, applyBaseballCloudLifecycle, isStaleOwner, userId])

  const resolveEventConflict = useCallback(
    (eventId: string, resolution: 'local' | 'remote') => {
      const current = stateRef.current
      const sportId = current.sportGameState?.sportId
      const adapter = eventCloudTransportAdapterForSport(sportId)
      if (!adapter) {
        return { ok: false as const, reason: 'This game does not support event conflict recovery.' }
      }
      const resolved = resolveEventConflictInState(
        current,
        eventId,
        resolution,
        adapter,
        new Date().toISOString()
      )
      if (!resolved.ok) {
        return { ok: false as const, reason: resolved.reason }
      }
      stateRef.current = resolved.state
      dispatch({ type: 'HYDRATE_STATE', state: resolved.state })
      return { ok: true as const }
    },
    []
  )

  const syncFingerprint = buildGameSyncFingerprint(state)
  const queueFingerprint = parkedGames
    .map(
      game =>
        `${game.localGameId}:${game.updatedAt}:${game.syncStatus}:${game.syncDirty}:${game.eventCloudPolicy ?? ''}:${game.syncLastError ?? ''}`
    )
    .join('|')
  const shouldSync = Boolean(
    isConfigured &&
      userId &&
      supabase &&
      isOnline &&
      hasDirtyParkedGames(userId)
  )

  // Restore durable pending-sync flag on load so we sync after reopen when user had been offline
  useEffect(() => {
    pendingSyncRef.current = hasDirtyParkedGames(userId)
    setPendingSyncFlag(pendingSyncRef.current)
  }, [isConfigured, isOnline, queueFingerprint, userId])

  useEffect(() => {
    if (!isOnline || !hasDirtyParkedGames(userId)) return
    if (!isConfigured || !userId || !supabase) return
    void runCloudSync()
  }, [isConfigured, isOnline, queueFingerprint, runCloudSync, syncRetryTick, userId])

  useEffect(() => {
    if (!isConfigured || !isOnline || !userId || !supabase) return
    const nextAttemptMs = listParkedGameRecords(userId)
      .filter(record => record.sync.dirty && record.sync.nextAttemptAt)
      .map(record => Date.parse(record.sync.nextAttemptAt!))
      .filter(ms => !Number.isNaN(ms))
      .sort((a, b) => a - b)[0]
    if (nextAttemptMs == null) return

    const delay = Math.max(0, nextAttemptMs - Date.now())
    const timer = window.setTimeout(() => {
      setSyncRetryTick(tick => tick + 1)
    }, Math.min(delay, 30_000))

    return () => {
      window.clearTimeout(timer)
    }
  }, [isConfigured, isOnline, queueFingerprint, userId])

  useEffect(() => {
    if (!shouldSync) return

    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
    }

    debounceTimerRef.current = window.setTimeout(() => {
      void runCloudSync()
    }, 150)

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
  }, [runCloudSync, shouldSync, syncFingerprint, queueFingerprint])

  return (
    <GameContext.Provider
      value={{
        state,
        dispatch,
        activeLocalGameId,
        parkedGames,
        parkingError,
        clearParkingError: () => setParkingError(null),
        prepareActiveGameMutation,
        startNewGame,
        commitGameSetup,
        openGameSnapshot,
        parkCurrentGame,
        resumeParkedGame,
        discardParkedGame,
        flushCloudSync,
        flushCloudGameSync,
        recoverDeletedEventParticipantSources,
        enableEventCloudSync,
        markEventCloudGameReopened,
        markBaseballCloudGameFinalized,
        refreshBaseballCloudGameStatus,
        resolveEventConflict,
      }}
    >
      {children}
    </GameContext.Provider>
  )
}

export function useGame(): GameContextType {
  const context = useContext(GameContext)
  if (!context) {
    throw new Error('useGame must be used within a GameProvider')
  }
  return context
}
