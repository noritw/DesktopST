import { describe, expect, it } from 'vitest'
import { BUNDLE_MIN, fillStory, keepAll, keepQuietly, mergeBacklog } from '@core/walk/batch'
import { defaultCollection, findItemKind, normalizeCollection, type WalkCollection, type WalkItem } from '@core/walk/items'
import { findMapItem } from '@core/walk/mapItems'

const box = (id: string, over: Partial<WalkItem> = {}): WalkItem => ({
  id,
  day: '2026-12-20',
  kindId: 'lost-c3',
  finderId: 'f',
  finderName: '路人',
  stepsToday: 0,
  status: 'unopened',
  ...over
})
const withItems = (...items: WalkItem[]): WalkCollection => ({ ...defaultCollection(), items })

describe('keepQuietly', () => {
  it('照道具表收下、不寫故事、標記待補', () => {
    const c = keepQuietly(withItems(box('a')), 'a', 'city', 1)
    const i = c.items[0]
    expect(i.status).toBe('kept')
    expect(i.storyPending).toBe(true)
    expect(i.name).toBe(findMapItem(i.treasureId)!.name)
    expect(i.story).toBe('')
    expect(Object.keys(c.discovered)).toContain(i.treasureId)
  })

  it('沒有地圖就不動', () => {
    const c = withItems(box('a'))
    expect(keepQuietly(c, 'a', undefined, 1)).toBe(c)
  })

  it('存檔讀回後保留待補標記', () => {
    const c = normalizeCollection(JSON.parse(JSON.stringify(keepQuietly(withItems(box('a')), 'a', 'city', 1))))
    expect(c.items[0].storyPending).toBe(true)
  })
})

describe('keepAll', () => {
  it('受點數上限限制', () => {
    const r = keepAll(withItems(box('a'), box('b'), box('c')), ['a', 'b', 'c'], 'town', 1, 2)
    expect(r.kept).toHaveLength(2)
    expect(r.collection.items.filter((i) => i.status === 'unopened')).toHaveLength(1)
  })
})

describe('fillStory', () => {
  it('只補故事，名稱不讓模型改', () => {
    const kept = keepQuietly(withItems(box('a')), 'a', 'city', 1)
    const name = kept.items[0].name
    const c = fillStory(kept, 'a', { name: '亂改的名字', story: '從前從前' })
    expect(c.items[0].name).toBe(name)
    expect(c.items[0].story).toBe('從前從前')
    expect(c.items[0].storyPending).toBeUndefined()
  })
})

describe('mergeBacklog', () => {
  const today = '2026-12-23'
  const backlog = (n: number): WalkItem[] => Array.from({ length: n }, (_, k) => box(`o${k}`))

  it('沒超過門檻不動', () => {
    const c = withItems(...backlog(6))
    expect(mergeBacklog(c, today)).toBe(c)
  })

  it('超過門檻合成禮包，總數守恆、今天的不動', () => {
    const c = withItems(...backlog(20), box('t', { day: today }))
    const m = mergeBacklog(c, today, () => 0)
    const bundles = m.items.filter((i) => i.bundle)
    expect(bundles).toHaveLength(5)
    expect(bundles.reduce((s, i) => s + i.bundle!, 0)).toBe(20)
    expect(m.items.some((i) => i.id === 't' && !i.bundle)).toBe(true)
    expect(bundles.filter((i) => findItemKind(i.kindId)!.rarity === 'uncommon')).toHaveLength(1)
  })

  it('至少留下保底數量', () => {
    const m = mergeBacklog(withItems(...backlog(7)), today)
    expect(m.items.filter((i) => i.bundle)).toHaveLength(BUNDLE_MIN)
  })

  it('已經合成過的不再合成', () => {
    const once = mergeBacklog(withItems(...backlog(20)), today)
    expect(mergeBacklog(once, today)).toBe(once)
  })
})
