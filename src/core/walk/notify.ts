/**
 * 陪伴同行的早晚定時通知（`docs/walk-together-design.md` §7.4）。
 *
 * 純邏輯：時間換算、今日寶物挑選、prompt。排程與發話在 `mobile/runtime/walkNotify.ts`。
 */

import type { WalkWeather } from './index'

export type WalkNotifyKind = 'morning' | 'evening'

export interface WalkNotifySlot {
  enabled: boolean
  /** 當地時間 `HH:MM` */
  time: string
}

export const WALK_NOTIFY_KINDS: readonly WalkNotifyKind[] = ['morning', 'evening']

/** 原生鬧鐘 id。`walk-` 開頭的鬧鐘不歸提醒管，提醒整批重排時不會被清掉。 */
export const WALK_NOTIFY_IDS: Record<WalkNotifyKind, string> = {
  morning: 'walk-morning',
  evening: 'walk-evening'
}

export const DEFAULT_WALK_NOTIFY: Record<WalkNotifyKind, WalkNotifySlot> = {
  morning: { enabled: true, time: '08:00' },
  evening: { enabled: true, time: '22:00' }
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function normalizeNotifySlot(raw: unknown, fallback: WalkNotifySlot): WalkNotifySlot {
  if (typeof raw !== 'object' || raw === null) return { ...fallback }
  const o = raw as Record<string, unknown>
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : fallback.enabled,
    time: typeof o.time === 'string' && TIME_RE.test(o.time) ? o.time : fallback.time
  }
}

export function walkNotifyKindOf(id: string): WalkNotifyKind | null {
  for (const k of WALK_NOTIFY_KINDS) if (WALK_NOTIFY_IDS[k] === id) return k
  return null
}

/** 下一次 `HH:MM`（當地時間）的時刻；正好是現在或已過就排明天。 */
export function nextDailyAt(time: string, now: number): number {
  const m = TIME_RE.exec(time)
  const [h, min] = m ? [Number(m[1]), Number(m[2])] : [8, 0]
  const d = new Date(now)
  d.setHours(h, min, 0, 0)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/** 這一次通知「原本排定」的時刻：現在之前（含）最近一次的 `HH:MM`。 */
export function lastDailyAt(time: string, now: number): number {
  const next = nextDailyAt(time, now)
  const d = new Date(next)
  d.setDate(d.getDate() - 1)
  return d.getTime()
}

export function buildMorningNotifyPrompt(input: {
  speakerName: string
  characterNames: readonly string[]
  weather: WalkWeather | null
}): string {
  const names = input.characterNames.map((n) => `「${n}」`).join('、')
  const lines = ['[陪伴同行・早安]', `現在是早上，使用者剛起床。今天會跟${names}一起走。`]
  if (input.weather) {
    const label = input.weather.kind === 'forecast' ? '今天天氣預報' : '目前天氣'
    lines.push(`${label}：${input.weather.description}，${Math.round(input.weather.temperatureC)}°C。`)
  } else {
    lines.push('今天的天氣資料拿不到，不要編造天氣。')
  }
  lines.push(
    '',
    `請由「${input.speakerName}」用自己的語氣跟使用者道早安：`,
    input.weather ? '- 說說今天的天氣，順便講適不適合出門走走（要帶傘、注意冷熱也可以提）' : '- 簡短問候，邀使用者今天出門走走',
    '- 天氣不符合世界觀時，用角色能理解的方式轉化',
    '- 不要虛構使用者的行程或感受，不要催促',
    '- 不要條列；2～3 句'
  )
  return lines.join('\n')
}

export function buildEveningNotifyPrompt(input: {
  speakerName: string
  characterNames: readonly string[]
  steps: number
  km: number
  /** 今天找到的東西名稱（已揭曉的）；未揭曉的另算數量 */
  foundNames: readonly string[]
  unopenedCount: number
  /** 步數可能還沒同步完整 */
  maybeIncomplete: boolean
}): string {
  const names = input.characterNames.map((n) => `「${n}」`).join('、')
  const lines = ['[陪伴同行・今日結算]', `現在是晚上，一天快結束了。使用者今天跟${names}一起走。`]
  if (input.steps > 0) {
    lines.push(`今天走了 ${input.steps.toLocaleString('en-US')} 步（約 ${input.km.toFixed(1)} 公里）${input.maybeIncomplete ? '，數字可能還沒同步完整' : ''}。`)
  } else {
    lines.push(input.maybeIncomplete ? '今天的步數還沒同步過來，不要說成沒走路。' : '今天幾乎沒有走路。')
  }
  if (input.foundNames.length > 0) lines.push(`今天找到的東西：${input.foundNames.map((n) => `「${n}」`).join('、')}。`)
  if (input.unopenedCount > 0) lines.push(`今天還撿到 ${input.unopenedCount} 個箱子，打開 App 就能一次全部收下。`)
  if (input.foundNames.length === 0 && input.unopenedCount === 0) lines.push('今天沒有找到東西。')
  lines.push(
    '',
    `請由「${input.speakerName}」用自己的語氣，幫使用者把今天收個尾：`,
    '- 提一下今天的步數和找到的東西，用說話的方式，不要列數據',
    '- 箱子是今天的收穫，不是待辦：可以說「等你回來一起收下」，不要叫使用者去整理、去開箱',
    '- 再加一兩句閒聊（今天的小感想、明天的期待之類），然後道晚安',
    '- 不要評論走得多或少，不要說教或催促',
    '- 不要虛構使用者的行為、感受或去過的地方',
    '- 不要條列；3～4 句'
  )
  return lines.join('\n')
}

/** 今天找到的東西：已揭曉的給名字，沒揭曉的（含還沒搬進收藏的掉落）只算數量。 */
export function todayFinds(
  items: readonly { day: string; status: string; name?: string }[],
  pendingDrops: readonly { day: string }[],
  today: string
): { foundNames: string[]; unopenedCount: number } {
  const mine = items.filter((i) => i.day === today)
  const foundNames = mine.filter((i) => i.status === 'kept' && i.name).map((i) => i.name as string)
  const unopenedCount =
    mine.filter((i) => !(i.status === 'kept' && i.name)).length + pendingDrops.filter((d) => d.day === today).length
  return { foundNames: foundNames.slice(0, 5), unopenedCount }
}
