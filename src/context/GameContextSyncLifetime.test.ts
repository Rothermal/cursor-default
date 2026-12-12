import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GameProvider } from './GameContext'
import { createInitialState } from '../lib/gameReducer'
import { sports } from '../config/sports'
import { createBaseballEventGameState } from '../lib/baseball/setupBuilder'
import { baseballSetup } from '../lib/baseball/testFixtures'
import { saveActiveGameState, parkActiveGame, getActiveLocalGameId, getParkedGameRecord, saveParkedGameRecordState } from '../lib/gameParking'
import type { GameState } from '../types'
import { resetCurrentAuthUserIdForTests, setCurrentAuthUserId } from '../lib/authIdentity'

const harness = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, userId: 'account-a', state: null as unknown,
  dispatch: vi.fn(), sync: vi.fn(), automatic: false, renderRequested: false,
  effects: [] as Array<() => void>, cleanups: [] as Array<() => void>,
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useReducer: () => [harness.state, harness.dispatch],
  useState: (initial: unknown) => {
    const index = harness.cursor++
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === 'function' ? initial() : initial
    return [harness.slots[index], (value: unknown) => {
      const next = typeof value === 'function' ? value(harness.slots[index]) : value
      if (harness.automatic && !Object.is(next, harness.slots[index])) harness.renderRequested = true
      harness.slots[index] = next
    }]
  },
  useRef: (initial: unknown) => {
    const index = harness.cursor++
    if (!(index in harness.slots)) harness.slots[index] = { current: initial }
    return harness.slots[index]
  },
  useCallback: (callback: unknown, deps: unknown[]) => {
    const index = harness.cursor++
    const previous = harness.slots[index] as { callback: unknown; deps: unknown[] } | undefined
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) harness.slots[index] = { callback, deps }
    return (harness.slots[index] as { callback: unknown }).callback
  },
  useEffect: (effect: () => (() => void) | undefined, deps: unknown[]) => {
    // Drive account lifetime and optional automatic-sync effects, not unrelated persistence.
    const lifetimeEffect = deps.length === 1 && typeof deps[0] === 'object' && deps[0] !== null && 'active' in deps[0]
    const queueEffect = deps.length === 6 && typeof deps[3] === 'function' && typeof deps[4] === 'number'
    const debounceEffect = deps.length === 4 && typeof deps[0] === 'function' && typeof deps[1] === 'boolean'
    if (!lifetimeEffect && (!harness.automatic || (!queueEffect && !debounceEffect))) return
    const index = harness.cursor++
    const previous = harness.slots[index] as { deps: unknown[]; cleanup?: () => void } | undefined
    if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return
    previous?.cleanup?.()
    const slot = { deps, cleanup: undefined as (() => void) | undefined }
    harness.slots[index] = slot
    harness.effects.push(() => { slot.cleanup = effect(); if (slot.cleanup) harness.cleanups.push(slot.cleanup) })
  },
  useLayoutEffect: (effect: () => void) => { if (harness.automatic) effect() },
}))
vi.mock('./AuthContext', () => ({ useAuth: () => ({ user: { id: harness.userId }, isConfigured: true }) }))
vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../lib/baseball/cloudSync', async original => ({ ...await original<typeof import('../lib/baseball/cloudSync')>(),
  syncBaseballEventGameToCloud: (...args: unknown[]) => harness.sync(...args),
}))
vi.mock('../lib/cloudSync', async original => ({ ...await original<typeof import('../lib/cloudSync')>(),
  syncGameSnapshotToCloud: (...args: unknown[]) => harness.sync(...args),
}))

class MemoryStorage {
  store = new Map<string, string>()
  writes: string[] = []
  getItem(key: string) { return this.store.get(key) ?? null }
  setItem(key: string, value: string) { this.writes.push(key); this.store.set(key, value) }
  removeItem(key: string) { this.writes.push(key); this.store.delete(key) }
}
function render() {
  harness.cursor = 0; harness.effects = []; harness.renderRequested = false
  const value = GameProvider({ children: null }).props.value
  harness.effects.forEach(effect => effect())
  return value
}
async function drain() { for (let i = 0; i < 16; i += 1) await Promise.resolve() }
async function drainAutomaticRenders() {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve()
    if (harness.renderRequested) render()
  }
}
function fixture(kind: string): GameState {
  if (kind === 'baseball') {
    const created = createBaseballEventGameState({ sport: sports.find(sport => sport.id === 'baseball')!,
      setup: baseballSetup(), teamName: 'Home', date: '2026-10-18', cloudPolicy: 'automatic' })
    if (!created.ok) throw new Error(created.message)
    return created.state
  }
  return { ...createInitialState(), sport: sports.find(sport => sport.id === 'basketball')!,
    gameInfo: { teamName: 'Home', opponentName: 'Away', date: '2026-10-18', tournamentName: '', tournamentId: null },
    players: [{ id: 'p1', name: 'Alex', number: '1', stats: {} }],
  }
}
beforeEach(() => {
  setCurrentAuthUserId('account-a')
  harness.slots = []; harness.cursor = 0; harness.userId = 'account-a'
  harness.automatic = false; harness.renderRequested = false; harness.effects = []; harness.cleanups = []
  harness.dispatch.mockClear(); harness.sync.mockReset()
  vi.stubGlobal('localStorage', new MemoryStorage())
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('window', { clearTimeout: vi.fn() })
})
afterEach(() => { harness.cleanups.forEach(cleanup => cleanup()); resetCurrentAuthUserIdForTests(); vi.unstubAllGlobals() })

describe('sync settlement account isolation', () => {
  it.each(['success', 'rejection'])('does not overwrite newer Baseball finalization on stale sync %s', async settlement => {
    const initial = fixture('baseball')
    const state = { ...initial, cloudSync: { ...initial.cloudSync, gameId: 'cloud-a', gameStatus: 'in_progress' } }
    harness.state = state
    saveActiveGameState(state, 'account-a')
    let resolve!: (value: unknown) => void, reject!: (value: unknown) => void
    harness.sync.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no }))
    const api = render(), pending = api.flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())
    api.markBaseballCloudGameFinalized('cloud-a')
    const id = getActiveLocalGameId('account-a')!, before = getParkedGameRecord(id, 'account-a')!
    harness.dispatch.mockClear()
    if (settlement === 'success') resolve({ gameId: 'cloud-a', gameStatus: 'in_progress', syncedState: state,
      seasonId: null, teamId: null, playerIdMap: {}, syncedAt: '2026-10-19' })
    else reject(new Error('Old sync failed'))
    await pending
    expect(getParkedGameRecord(id, 'account-a')).toEqual(before)
    expect(before.gameState.cloudSync.gameStatus).toBe('final')
    expect(before.sync.dirty).toBe(true)
    expect(harness.dispatch).not.toHaveBeenCalled()
  })
  it.each([
    ['auth-before-render', 'success'], ['auth-before-render', 'rejection'],
    ['unmount', 'success'], ['unmount', 'rejection'],
    ['A-to-B-to-A', 'success'], ['A-to-B-to-A', 'rejection'],
  ])('rejects stale %s work on %s without touching current storage', async (transition, settlement) => {
    const first = fixture('baseball')
    harness.state = first
    saveActiveGameState(first, 'account-a')
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    harness.sync.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no }))
    const pending = render().flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())
    if (transition === 'unmount') harness.cleanups.forEach(cleanup => cleanup())
    else {
      setCurrentAuthUserId('account-b')
      if (transition === 'A-to-B-to-A') {
        harness.userId = 'account-b'; render()
        harness.userId = 'account-a'; setCurrentAuthUserId('account-a'); render()
      }
    }
    const owner = transition === 'auth-before-render' ? 'account-b' : 'account-a'
    saveActiveGameState({ ...first, gameInfo: { ...first.gameInfo!, opponentName: 'Current game' } }, owner)
    const storage = localStorage as unknown as MemoryStorage
    const before = new Map(storage.store)
    const writes = storage.writes.length
    harness.dispatch.mockClear()
    if (settlement === 'rejection') reject(new Error('Account changed'))
    else resolve({ gameId: 'stale-cloud-a' })
    expect(await pending).toMatchObject({ ok: false })
    expect(storage.store).toEqual(before)
    expect(storage.writes).toHaveLength(writes)
    expect(harness.dispatch).not.toHaveBeenCalled()
    expect(harness.sync).toHaveBeenCalledOnce()
  })
  it.each(['success', 'rejection'])('automatically drains B after its queued worker waits for stale A %s', async settlement => {
    harness.automatic = true
    let timerId = 0
    const timers = new Map<number, { callback: () => void; delay: number }>()
    vi.stubGlobal('window', {
      setTimeout: (callback: () => void, delay: number) => { const id = ++timerId; timers.set(id, { callback, delay }); return id },
      clearTimeout: (id: number) => timers.delete(id),
    })
    const first = fixture('baseball')
    harness.state = first
    saveActiveGameState(first, 'account-a')
    let finishA!: (value: unknown) => void
    let rejectA!: (reason: unknown) => void
    let finishB!: (value: unknown) => void
    const pendingA = new Promise((resolve, reject) => { finishA = resolve; rejectA = reject })
    const pendingB = new Promise(resolve => { finishB = resolve })
    harness.sync.mockImplementation((input: { userId: string }) => input.userId === 'account-a' ? pendingA : pendingB)
    render()
    await drainAutomaticRenders()
    expect(harness.sync).toHaveBeenCalledOnce()

    harness.userId = 'account-b'; setCurrentAuthUserId('account-b')
    const second = fixture('baseball')
    harness.state = second
    saveActiveGameState(second, 'account-b')
    const bId = getActiveLocalGameId('account-b')!
    render()
    await drainAutomaticRenders()
    const debounce = [...timers.entries()].find(([, timer]) => timer.delay === 150)
    expect(debounce).toBeDefined()
    timers.delete(debounce![0]); debounce![1].callback()
    await drainAutomaticRenders()
    expect(harness.sync).toHaveBeenCalledOnce()
    expect(getParkedGameRecord(bId, 'account-b')?.sync).toMatchObject({ dirty: true, nextAttemptAt: null })
    const storage = localStorage as unknown as MemoryStorage
    const before = new Map(storage.store)
    const writes = storage.writes.length
    expect(harness.renderRequested).toBe(false)

    if (settlement === 'rejection') rejectA(new Error('Account changed'))
    else finishA({ gameId: 'cloud-a' })
    await drain()
    expect(storage.store).toEqual(before)
    expect(storage.writes).toHaveLength(writes)
    await drainAutomaticRenders()
    expect(harness.sync).toHaveBeenCalledTimes(2)
    expect(harness.sync.mock.calls[1][0]).toMatchObject({ userId: 'account-b', localGameId: bId })
    finishB({ seasonId: null, teamId: null, gameId: 'cloud-b', gameStatus: 'in_progress',
      playerIdMap: {}, syncedAt: '2026-10-18T12:00:00.000Z', syncedState: second })
    await drainAutomaticRenders()
    expect(getActiveLocalGameId('account-b')).toBe(bId)
    expect(getParkedGameRecord(bId, 'account-b')).toMatchObject({ ownerId: 'account-b', sync: { dirty: false },
      gameState: { cloudSync: { gameId: 'cloud-b', status: 'synced' } } })
    expect(harness.sync).toHaveBeenCalledTimes(2)
  })
  it('settles a current-account sync normally', async () => {
    const state = fixture('baseball')
    harness.state = state
    saveActiveGameState(state, 'account-a')
    harness.sync.mockResolvedValue({ seasonId: null, teamId: null, gameId: 'cloud-a', gameStatus: 'in_progress',
      playerIdMap: {}, syncedAt: '2026-10-18T12:00:00.000Z', syncedState: state })
    expect(await render().flushCloudSync()).toEqual({ ok: true })
    expect(harness.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'HYDRATE_STATE' }))
    expect(render().parkedGames[0]).toMatchObject({ cloudGameId: 'cloud-a', syncDirty: false, syncStatus: 'synced' })
  })
  it.each([
    ['baseball', 'success'], ['baseball', 'rejection'], ['aggregate', 'success'], ['aggregate', 'rejection'],
  ])('preserves B storage when A %s sync settles with %s', async (kind, settlement) => {
    const first = fixture(kind)
    saveActiveGameState(first, 'account-a')
    parkActiveGame('account-a')
    saveActiveGameState({ ...first, gameInfo: { ...first.gameInfo!, opponentName: 'Second game' } }, 'account-a')
    harness.state = first
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    harness.sync.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no }))
    const pending = render().flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())
    harness.userId = 'account-b'; setCurrentAuthUserId('account-b')
    const second = fixture('aggregate')
    harness.state = second
    saveActiveGameState(second, 'account-b')
    render()
    const storage = localStorage as unknown as MemoryStorage
    const before = new Map(storage.store)
    const writes = storage.writes.length
    harness.dispatch.mockClear()
    if (settlement === 'rejection') reject(new Error('Account changed'))
    else resolve({ seasonId: null, teamId: null, gameId: 'cloud-a', gameStatus: 'in_progress', playerIdMap: {}, syncedAt: '2026-10-18T12:00:00.000Z' })
    expect(await pending).toMatchObject({ ok: false })
    expect(storage.store).toEqual(before)
    expect(storage.writes).toHaveLength(writes)
    expect(harness.dispatch).not.toHaveBeenCalled()
    expect(harness.sync).toHaveBeenCalledOnce()
  })
})

describe('flush waits for the running sync (SYN-1A)', () => {
  function boundBaseball(gameId: string, opponentName?: string): GameState {
    const base = fixture('baseball')
    return { ...base,
      gameInfo: opponentName ? { ...base.gameInfo!, opponentName } : base.gameInfo,
      cloudSync: { ...base.cloudSync, gameId, gameStatus: 'in_progress' } }
  }
  function synced(state: GameState) {
    return { seasonId: null, teamId: null, gameId: state.cloudSync.gameId, gameStatus: 'in_progress',
      playerIdMap: {}, syncedAt: '2026-12-12T16:43:48.000Z', syncedState: state }
  }
  function track<T>(promise: Promise<T>) {
    const tracked = { settled: false, promise }
    void promise.then(() => { tracked.settled = true })
    return tracked
  }

  it('joins a background upload instead of reporting unsynced changes', async () => {
    const state = boundBaseball('cloud-a')
    harness.state = state
    saveActiveGameState(state, 'account-a')
    let finish!: (value: unknown) => void
    harness.sync.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const api = render()
    const background = api.flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())

    const flush = track(api.flushCloudGameSync('cloud-a'))
    await drain()
    expect(flush.settled).toBe(false)

    finish(synced(state))
    expect(await flush.promise).toEqual({ ok: true })
    expect(await background).toEqual({ ok: true })
    expect(harness.sync).toHaveBeenCalledOnce()
  })

  it('uploads an edit made during the running pass before resolving', async () => {
    const state = boundBaseball('cloud-a')
    const edited = boundBaseball('cloud-a', 'Edited mid-upload')
    harness.state = state
    saveActiveGameState(state, 'account-a')
    let finishFirst!: (value: unknown) => void
    harness.sync
      .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
      .mockResolvedValueOnce(synced(edited))
    const api = render()
    void api.flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())

    saveActiveGameState(edited, 'account-a')
    harness.state = edited
    const flush = track(api.flushCloudGameSync('cloud-a'))
    finishFirst(synced(state))

    expect(await flush.promise).toEqual({ ok: true })
    expect(harness.sync).toHaveBeenCalledTimes(2)
    expect(harness.sync.mock.calls[1][0]).toMatchObject({
      state: { gameInfo: { opponentName: 'Edited mid-upload' } },
    })
    const id = getActiveLocalGameId('account-a')!
    expect(getParkedGameRecord(id, 'account-a')?.sync.dirty).toBe(false)
  })

  it('does not let another account\'s upload settle this account\'s flush', async () => {
    const first = boundBaseball('cloud-a')
    harness.state = first
    saveActiveGameState(first, 'account-a')
    let finishA!: (value: unknown) => void
    let finishB!: (value: unknown) => void
    const pendingA = new Promise(resolve => { finishA = resolve })
    const pendingB = new Promise(resolve => { finishB = resolve })
    harness.sync.mockImplementation((input: { userId: string }) =>
      input.userId === 'account-a' ? pendingA : pendingB)
    void render().flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())

    harness.userId = 'account-b'; setCurrentAuthUserId('account-b')
    const second = boundBaseball('cloud-b')
    harness.state = second
    saveActiveGameState(second, 'account-b')
    const flushB = track(render().flushCloudGameSync('cloud-b'))
    await drain()
    expect(flushB.settled).toBe(false)

    finishA(synced(first))
    await drain()
    expect(flushB.settled).toBe(false)
    expect(harness.sync).toHaveBeenCalledTimes(2)
    expect(harness.sync.mock.calls[1][0]).toMatchObject({ userId: 'account-b' })

    finishB(synced(second))
    expect(await flushB.promise).toEqual({ ok: true })
  })

  it('returns the account-changed reason when the account changes again while waiting', async () => {
    const first = boundBaseball('cloud-a')
    harness.state = first
    saveActiveGameState(first, 'account-a')
    let finishA!: (value: unknown) => void
    harness.sync.mockReturnValueOnce(new Promise(resolve => { finishA = resolve }))
    void render().flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())

    harness.userId = 'account-b'; setCurrentAuthUserId('account-b')
    const second = boundBaseball('cloud-b')
    harness.state = second
    saveActiveGameState(second, 'account-b')
    const flushB = render().flushCloudGameSync('cloud-b')
    setCurrentAuthUserId('account-c')
    finishA(synced(first))

    expect(await flushB).toMatchObject({ ok: false })
    expect(harness.sync).toHaveBeenCalledOnce()
  })

  it('settles once the target game is done while unrelated games keep retrying', async () => {
    harness.automatic = true
    let timerId = 0
    const timers = new Map<number, { callback: () => void; delay: number }>()
    vi.stubGlobal('window', {
      setTimeout: (callback: () => void, delay: number) => { const id = ++timerId; timers.set(id, { callback, delay }); return id },
      clearTimeout: (id: number) => timers.delete(id),
    })
    const unrelatedOne = boundBaseball('cloud-u1', 'Unrelated one')
    const unrelatedTwo = boundBaseball('cloud-u2', 'Unrelated two')
    const target = boundBaseball('cloud-t', 'Target')
    saveActiveGameState(unrelatedOne, 'account-a'); parkActiveGame('account-a')
    saveActiveGameState(unrelatedTwo, 'account-a'); parkActiveGame('account-a')
    saveActiveGameState(target, 'account-a')
    harness.state = target
    const targetId = getActiveLocalGameId('account-a')!
    let finishTarget!: (value: unknown) => void
    const unrelated: Array<(reason: unknown) => void> = []
    harness.sync.mockImplementation((input: { localGameId: string }) => input.localGameId === targetId
      ? new Promise(resolve => { finishTarget = resolve })
      : new Promise((_, reject) => { unrelated.push(reject) }))
    const api = render()
    await drainAutomaticRenders()
    expect(harness.sync).toHaveBeenCalledOnce()
    expect(harness.sync.mock.calls[0][0]).toMatchObject({ localGameId: targetId })

    const flush = track(api.flushCloudGameSync('cloud-t'))
    await drainAutomaticRenders()
    expect(flush.settled).toBe(false)

    finishTarget(synced(target))
    await drainAutomaticRenders()
    expect(unrelated).toHaveLength(1)
    expect(flush.settled).toBe(true)
    expect(await flush.promise).toEqual({ ok: true })

    // The worker keeps going on the unrelated games; the flush stayed settled throughout.
    unrelated[0](new Error('network timeout'))
    await drainAutomaticRenders()
    expect(unrelated).toHaveLength(2)
    expect(getParkedGameRecord(targetId, 'account-a')?.sync.dirty).toBe(false)
  })

  function twoDirtyGames() {
    const parked = boundBaseball('cloud-b', 'Parked game')
    saveActiveGameState(parked, 'account-a'); parkActiveGame('account-a')
    const parkedId = Object.keys(JSON.parse(localStorage.getItem('statkeeper_games_manifest')!).summaries)[0]
    const active = boundBaseball('cloud-a', 'Active game')
    saveActiveGameState(active, 'account-a')
    harness.state = active
    return { active, activeId: getActiveLocalGameId('account-a')!, parked, parkedId }
  }

  it('uploads the current copy of a queued game edited while an earlier upload was pending', async () => {
    const { active, activeId, parked, parkedId } = twoDirtyGames()
    let finishActive!: (value: unknown) => void
    harness.sync.mockImplementation((input: { localGameId: string; state: GameState }) =>
      input.localGameId === activeId
        ? new Promise(resolve => { finishActive = resolve })
        : Promise.resolve(synced(input.state)))
    const api = render()
    void api.flushCloudSync()
    await vi.waitFor(() => expect(harness.sync).toHaveBeenCalledOnce())

    const edited = { ...parked, gameInfo: { ...parked.gameInfo!, opponentName: 'Edited while queued' } }
    saveParkedGameRecordState(parkedId, edited, 'account-a')
    const flush = track(api.flushCloudGameSync('cloud-b'))
    finishActive(synced(active))

    expect(await flush.promise).toEqual({ ok: true })
    expect(harness.sync).toHaveBeenCalledTimes(2)
    expect(harness.sync.mock.calls[1][0]).toMatchObject({
      localGameId: parkedId, state: { gameInfo: { opponentName: 'Edited while queued' } },
    })
    expect(getParkedGameRecord(parkedId, 'account-a')).toMatchObject({
      sync: { dirty: false }, gameState: { gameInfo: { opponentName: 'Edited while queued' } },
    })
  })

  it('judges the active-game flush by the active game while another game is still uploading', async () => {
    const { active, activeId, parkedId } = twoDirtyGames()
    const parkedUploads: Array<(value: unknown) => void> = []
    harness.sync.mockImplementation((input: { localGameId: string; state: GameState }) =>
      input.localGameId === activeId
        ? Promise.resolve(synced(active))
        : new Promise(resolve => { parkedUploads.push(resolve) }))
    const flush = track(render().flushCloudSync())
    await vi.waitFor(() => expect(parkedUploads).toHaveLength(1))

    expect(await flush.promise).toEqual({ ok: true })
    expect(getParkedGameRecord(parkedId, 'account-a')?.sync.dirty).toBe(true)
    parkedUploads[0](synced(getParkedGameRecord(parkedId, 'account-a')!.gameState))
  })
})
