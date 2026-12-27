import { ITEM_KINDS, applyGenerated, findItemKind, patchItem, type ItemRarity, type ItemText, type JourneyMapId, type WalkCollection, type WalkItem } from './items'
import { prepareReveal } from './treasureDraw'

/**
 * 一鍵收下與回歸整併。
 *
 * 目標是「走路累積成就感」，不是整理道具：久沒開的箱子不該變成一份待辦清單。
 * - 一鍵收下不呼叫 AI：名稱、說明、絕招都照道具表／角色寶物清單，故事等點開那件才補。
 * - 前幾天累積太多箱子時合成少數幾個回歸禮包，稀有度保底往上提；今天掉的不動。
 */

/** 前幾天沒開的箱子超過這個數量就整併 */
export const BUNDLE_THRESHOLD = 6
/** 平均幾個箱子合成一個禮包 */
export const BUNDLE_RATIO = 4
/** 整併後至少留幾個 */
export const BUNDLE_MIN = 3

const RANK: Record<ItemRarity, number> = { common: 0, uncommon: 1, rare: 2 }
const UP: Record<ItemRarity, ItemRarity> = { common: 'uncommon', uncommon: 'rare', rare: 'rare' }
const rarityOf = (i: WalkItem): ItemRarity => findItemKind(i.kindId)?.rarity ?? 'common'

/** 不呼叫 AI 直接收下一件。已經有名字的原樣回傳；定不出道具（沒有地圖）也原樣回傳。 */
export function keepQuietly(c: WalkCollection, id: string, map: JourneyMapId | undefined, now: number): WalkCollection {
  const before = c.items.find((i) => i.id === id)
  if (!before || before.name) return c
  const prepared = prepareReveal(c, id, map)
  const item = prepared.items.find((i) => i.id === id)!
  const name = item.treasureName
  if (!name) return c
  const text: ItemText = { name, story: '' }
  const kept = applyGenerated(prepared, id, text, now)
  return kept === prepared ? c : patchItem(kept, id, { storyPending: true })
}

export interface KeepAllResult {
  collection: WalkCollection
  /** 這次收下的物品 id，依稀有度由高到低 */
  kept: string[]
}

/** 一次收下多件；`limit` 是點數夠付的件數。 */
export function keepAll(
  c: WalkCollection,
  ids: readonly string[],
  map: JourneyMapId | undefined,
  now: number,
  limit = Infinity
): KeepAllResult {
  let next = c
  const kept: string[] = []
  for (const id of ids) {
    if (kept.length >= limit) break
    const after = keepQuietly(next, id, map, now)
    if (after !== next) kept.push(id)
    next = after
  }
  const byId = new Map(next.items.map((i) => [i.id, i]))
  kept.sort((a, b) => RANK[rarityOf(byId.get(b)!)] - RANK[rarityOf(byId.get(a)!)])
  return { collection: next, kept }
}

/** 補上一鍵收下時沒寫的故事。名稱、說明、絕招維持照表的，不讓模型改。 */
export function fillStory(c: WalkCollection, id: string, text: ItemText): WalkCollection {
  const item = c.items.find((i) => i.id === id)
  if (!item?.storyPending) return c
  return patchItem(c, id, {
    story: text.story,
    place: item.look ? undefined : text.place,
    omen: item.omen ?? text.omen,
    storyPending: undefined
  })
}

/**
 * 前幾天沒開、也還沒定下道具的箱子太多時，合成少數幾個禮包。
 * 留稀有度最高的幾個，第一個再往上提一級；其餘的收掉。點數不受影響。
 */
export function mergeBacklog(c: WalkCollection, today: string, random: () => number = Math.random): WalkCollection {
  const old = c.items.filter((i) => i.status === 'unopened' && !i.treasureId && !i.name && i.day < today && !i.bundle)
  if (old.length <= BUNDLE_THRESHOLD) return c
  const keep = Math.max(BUNDLE_MIN, Math.ceil(old.length / BUNDLE_RATIO))
  const ranked = [...old].sort((a, b) => RANK[rarityOf(b)] - RANK[rarityOf(a)] || b.day.localeCompare(a.day))
  const winners = ranked.slice(0, keep)
  const drop = new Set(ranked.slice(keep).map((i) => i.id))
  const share = Math.floor(old.length / keep)
  let extra = old.length - share * keep
  const patch = new Map<string, Partial<WalkItem>>()
  winners.forEach((w, idx) => {
    const size = share + (extra-- > 0 ? 1 : 0)
    const p: Partial<WalkItem> = { bundle: size }
    if (idx === 0) {
      const up = UP[rarityOf(w)]
      if (up !== rarityOf(w)) {
        const pool = ITEM_KINDS.filter((k) => k.rarity === up)
        p.kindId = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))].id
      }
    }
    patch.set(w.id, p)
  })
  return {
    ...c,
    items: c.items.filter((i) => !drop.has(i.id)).map((i) => (patch.has(i.id) ? { ...i, ...patch.get(i.id) } : i))
  }
}
