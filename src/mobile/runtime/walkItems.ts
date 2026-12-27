import type { StorageAdapter } from '@core/adapters'
import {
  addDrops,
  advanceItemProgress,
  applyGenerated,
  buildItemPrompt,
  normalizeCollection,
  parseItemReply,
  type DropContext,
  type ItemWeather,
  type JourneyMapId,
  type WalkCollection,
  type WalkItem
} from '@core/walk/items'
import { liveMoveGuide, prepareReveal } from '@core/walk/treasureDraw'
import { fillStory, keepAll, mergeBacklog } from '@core/walk/batch'
import { loadWalkState, localDay, updateWalkState } from './walk'
import { walkItemsKey } from './walkKeys'

/** 拾物的手機 runtime：落地、收集、揭曉（`docs/walk-items-design.md`）。 */

export async function loadCollection(storage: StorageAdapter): Promise<WalkCollection> {
  return normalizeCollection(await storage.readJson<unknown>(walkItemsKey))
}

let queue: Promise<unknown> = Promise.resolve()

export function updateCollection(
  storage: StorageAdapter,
  fn: (c: WalkCollection) => WalkCollection
): Promise<WalkCollection> {
  const run = queue.then(async () => {
    const before = await loadCollection(storage)
    const after = fn(before)
    if (after !== before) await storage.writeJson(walkItemsKey, after)
    return after
  })
  queue = run.catch(() => {})
  return run
}

const WEATHER_TIMEOUT_MS = 5000

/**
 * 掉落 → 收藏。先寫收藏再清掉落；中途中斷時重做，以 id 去重。
 * 物品先出現，不等天氣；查到後再補上，`weatherDone` 等補完。
 */
export async function collectWalkDrops(
  storage: StorageAdapter,
  getWeather: () => Promise<ItemWeather | null>,
  now: number = Date.now()
): Promise<{ weatherDone: Promise<void> }> {
  const { pendingDrops } = await loadWalkState(storage)
  if (pendingDrops.length === 0) return { weatherDone: Promise.resolve() }
  const today = localDay(now)
  const known = new Set((await loadCollection(storage)).seen)
  // 久沒開的箱子在這裡合成禮包；今天的不動
  await updateCollection(storage, (c) => mergeBacklog(addDrops(c, pendingDrops), today))
  const moved = new Set(pendingDrops.map((d) => d.id))
  await updateWalkState(storage, (s) => ({ ...s, pendingDrops: s.pendingDrops.filter((d) => !moved.has(d.id)) }))
  const fresh = new Set(pendingDrops.filter((d) => d.day === today && !known.has(d.id)).map((d) => d.id))
  return { weatherDone: fresh.size > 0 ? addWeather(storage, fresh, getWeather) : Promise.resolve() }
}

async function addWeather(
  storage: StorageAdapter,
  ids: ReadonlySet<string>,
  getWeather: () => Promise<ItemWeather | null>
): Promise<void> {
  const weather = await Promise.race([
    getWeather().catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), WEATHER_TIMEOUT_MS))
  ])
  if (!weather) return
  await updateCollection(storage, (c) => ({
    ...c,
    // 已經打開的不補：故事已經照沒有天氣寫了
    items: c.items.map((i) => (ids.has(i.id) && !i.map && !i.name && !i.weather ? { ...i, weather } : i))
  })).catch((e) => console.warn('[Walk] 補天氣失敗:', e))
}

/** 測試版用：只推進撿東西的進度，不動步數與里程。 */
export async function simulateWalkSteps(
  storage: StorageAdapter,
  steps: number,
  ctx: DropContext,
  now: number = Date.now()
): Promise<void> {
  const day = localDay(now)
  await updateWalkState(storage, (s) => {
    const r = advanceItemProgress(s.itemProgress, steps, { day, stepsToday: s.creditedByDay[day] ?? 0 }, ctx)
    return { ...s, itemProgress: r.progress, pendingDrops: [...s.pendingDrops, ...r.drops] }
  })
}

export type RevealResult =
  | { ok: true; item: WalkItem }
  | { ok: false; reason: 'not_found' | 'no_key' | 'no_character' | 'no_points' | 'failed' }

export interface RevealDeps<C extends { name: string }> {
  storage: StorageAdapter
  itemId: string
  /** 打開時所在的地圖 */
  map?: JourneyMapId
  hasApiKey: boolean
  findCharacter: (id: string) => C | null
  generate: (character: C, prompt: string, signal: AbortSignal) => Promise<string>
  timeoutMs?: number
  /** 由無名變有名的那一次才呼叫，失敗不影響揭曉 */
  onRevealed?: () => Promise<void>
  /** 開箱要付點數：先確認夠不夠，揭曉成功才扣（失敗重試不重扣） */
  pay?: { check: () => Promise<boolean>; charge: () => Promise<void> }
}

const inFlight = new Map<string, Promise<RevealResult>>()

/** 同一件同時只生成一次：連點不會花兩次錢。 */
export function revealWalkItem<C extends { name: string }>(deps: RevealDeps<C>): Promise<RevealResult> {
  const running = inFlight.get(deps.itemId)
  if (running) return running
  const p = doReveal(deps).finally(() => inFlight.delete(deps.itemId))
  inFlight.set(deps.itemId, p)
  return p
}

async function doReveal<C extends { name: string }>(deps: RevealDeps<C>): Promise<RevealResult> {
  // 地圖與寶物先存再生成，重試時不變
  const before = await updateCollection(deps.storage, (c) => prepareReveal(c, deps.itemId, deps.map))
  const item = before.items.find((i) => i.id === deps.itemId)
  if (!item) return { ok: false, reason: 'not_found' }
  const storyOnly = !!item.name && !!item.storyPending
  if (item.name && !storyOnly) return { ok: true, item }
  if (!deps.hasApiKey) return { ok: false, reason: 'no_key' }
  const character = deps.findCharacter(item.finderId)
  if (!character) return { ok: false, reason: 'no_character' }
  if (!storyOnly && deps.pay && !(await deps.pay.check())) return { ok: false, reason: 'no_points' }

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? 60_000)
  try {
    const prompt = buildItemPrompt(item, character.name, liveMoveGuide(item.kindId, character.name))
    const text = parseItemReply(await deps.generate(character, prompt, abort.signal), item.look ? item.treasureName : undefined)
    if (text?.move?.startsWith(character.name)) text.move = text.move.slice(character.name.length)
    if (!text) return { ok: false, reason: 'failed' }
    if (storyOnly) {
      // 一鍵收下時已經付過點數、算過開箱，這裡只補故事
      const c = await updateCollection(deps.storage, (cur) => fillStory(cur, item.id, text))
      const done = c.items.find((i) => i.id === item.id)
      return done ? { ok: true, item: done } : { ok: false, reason: 'not_found' }
    }
    const c = await updateCollection(deps.storage, (cur) => applyGenerated(cur, item.id, text, Date.now()))
    const done = c.items.find((i) => i.id === item.id)
    if (done) await deps.pay?.charge().catch((e) => console.warn('[Walk] 扣點失敗:', e))
    if (done) await deps.onRevealed?.().catch((e) => console.warn('[Walk] 開箱計數失敗:', e))
    return done ? { ok: true, item: done } : { ok: false, reason: 'not_found' }
  } catch (e) {
    console.warn('[Walk] 揭曉失敗:', e)
    return { ok: false, reason: 'failed' }
  } finally {
    clearTimeout(timer)
  }
}

export interface KeepAllDeps {
  storage: StorageAdapter
  map?: JourneyMapId
  /** 點數夠付幾件 */
  affordable: () => Promise<number>
  /** 收下後一次扣掉 n 件的點數 */
  charge: (n: number) => Promise<void>
  /** 每收下一件呼叫一次（過招出現的計數） */
  onEach?: () => Promise<void>
  now?: number
}

/** 一鍵收下所有還沒開的箱子，不呼叫 AI。回傳收下的物品，稀有的排前面。 */
export async function keepAllWalkItems(deps: KeepAllDeps): Promise<{ kept: WalkItem[]; left: number }> {
  const limit = await deps.affordable()
  let kept: string[] = []
  const c = await updateCollection(deps.storage, (cur) => {
    const ids = cur.items.filter((i) => i.status === 'unopened').map((i) => i.id)
    const r = keepAll(cur, ids, deps.map, deps.now ?? Date.now(), limit)
    kept = r.kept
    return r.collection
  })
  if (kept.length > 0) await deps.charge(kept.length).catch((e) => console.warn('[Walk] 扣點失敗:', e))
  for (let k = 0; k < kept.length; k++) await deps.onEach?.().catch(() => {})
  const byId = new Map(c.items.map((i) => [i.id, i]))
  return { kept: kept.map((id) => byId.get(id)!), left: c.items.filter((i) => i.status === 'unopened').length }
}
