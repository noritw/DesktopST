import type { StorageAdapter } from '@core/adapters'
import {
  buildEveningNotifyPrompt,
  buildMorningNotifyPrompt,
  lastDailyAt,
  nextDailyAt,
  todayFinds,
  WALK_NOTIFY_IDS,
  WALK_NOTIFY_KINDS,
  type WalkNotifyKind
} from '@core/walk/notify'
import { pickRandom, stepsToKm, type WalkSettings, type WalkWeather } from '@core/walk'
import { cancelNativeAlarm, scheduleNativeAlarm } from '../adapters/nativeAlarms'
import { loadWalkSettings, loadWalkState, localDay, updateWalkState } from './walk'
import { loadCollection } from './walkItems'

/**
 * 陪伴同行早晚定時通知（`docs/walk-together-design.md` §7.4）。
 *
 * 兩條路共用 {@link runWalkNotify}：
 * - App 活著：JS 計時器準點觸發，講完發通知，再把原生鬧鐘推到明天。
 * - App 被劃掉：原生鬧鐘晚 15 秒響，起 headless WebView 走 `runReminderHeadless`。
 * 用 `notifiedDay` 防重講：哪條先講完，另一條就略過。
 */

const DAY_MS = 24 * 60 * 60 * 1000
/** 跟 `reminderScheduler.ts` 的 `NATIVE_ALARM_GRACE_MS` 同理：讓 App 活著時 JS 先講 */
const NATIVE_GRACE_MS = 15_000

export function slotOf(s: WalkSettings, kind: WalkNotifyKind): WalkSettings['morningNotify'] {
  return kind === 'morning' ? s.morningNotify : s.eveningNotify
}

export function walkNotifyActive(s: WalkSettings, kind: WalkNotifyKind): boolean {
  return s.enabled && slotOf(s, kind).enabled
}

/** 早安通知開著時，今日初次問候不講（§7.4）。 */
export async function morningNotifyReplacesGreeting(storage: StorageAdapter): Promise<boolean> {
  return walkNotifyActive(await loadWalkSettings(storage), 'morning')
}

/** 依設定註冊／取消原生鬧鐘。設定一改、App 一開都要呼叫。 */
export async function armWalkNotifyAlarms(storage: StorageAdapter, now = Date.now()): Promise<void> {
  const s = await loadWalkSettings(storage)
  for (const kind of WALK_NOTIFY_KINDS) {
    const id = WALK_NOTIFY_IDS[kind]
    if (!walkNotifyActive(s, kind)) {
      await cancelNativeAlarm(id)
      continue
    }
    const at = nextDailyAt(slotOf(s, kind).time, now)
    await scheduleNativeAlarm({
      id,
      triggerAtMs: at + NATIVE_GRACE_MS,
      occurrenceAtMs: at,
      title: '陪伴同行',
      // 沒有快取台詞：生成失敗就不發（§7.3）
      body: '',
      wakeMode: 'always',
      inactiveBehavior: 'skip',
      repeatEveryMs: DAY_MS
    })
  }
}

let timers: ReturnType<typeof setTimeout>[] = []

/** App 活著時的 JS 計時器；到點呼叫 `fire`。設定改了就重叫一次。 */
export async function armWalkNotifyTimers(
  storage: StorageAdapter,
  fire: (kind: WalkNotifyKind) => Promise<void>
): Promise<void> {
  for (const t of timers) clearTimeout(t)
  timers = []
  const s = await loadWalkSettings(storage)
  for (const kind of WALK_NOTIFY_KINDS) {
    if (!walkNotifyActive(s, kind)) continue
    const delay = nextDailyAt(slotOf(s, kind).time, Date.now()) - Date.now()
    // 最多一天，不會碰到 setTimeout 24.85 天上限
    timers.push(
      setTimeout(() => {
        void fire(kind).finally(() => armWalkNotifyTimers(storage, fire))
      }, delay)
    )
  }
}

export interface WalkNotifyDeps {
  storage: StorageAdapter
  companions: readonly { id: string; name: string; muted: boolean }[]
  getWeather: () => Promise<WalkWeather | null>
  /** 回傳講出來的內容；失敗回 null */
  speak: (characterId: string, prompt: string) => Promise<{ title: string; body: string; characterId: string } | null>
  /** 原生先讀好的今日步數（headless 晚安用） */
  nativeSteps?: number
  now?: number
}

export type WalkNotifyResult =
  | { spoke: true; title: string; body: string; characterId: string }
  | { spoke: false; reason: 'disabled' | 'already' | 'late' | 'no_character' | 'failed' }

/** 太晚才輪到（手機睡死、開機補跑）就不講：晚安在半夜三點跳出來只會嚇人 */
const LATE_LIMIT_MS = 2 * 60 * 60 * 1000

export async function runWalkNotify(kind: WalkNotifyKind, deps: WalkNotifyDeps): Promise<WalkNotifyResult> {
  const settings = await loadWalkSettings(deps.storage)
  const now = deps.now ?? Date.now()
  const today = localDay(now)
  if (!walkNotifyActive(settings, kind)) return { spoke: false, reason: 'disabled' }

  const state = await loadWalkState(deps.storage)
  if (state.notifiedDay[kind] === today) return { spoke: false, reason: 'already' }
  if (now - lastDailyAt(slotOf(settings, kind).time, now) > LATE_LIMIT_MS) return { spoke: false, reason: 'late' }

  const speakers = deps.companions.filter((c) => !c.muted)
  if (speakers.length === 0) return { spoke: false, reason: 'no_character' }
  const speaker = pickRandom(speakers)
  const names = deps.companions.map((c) => c.name)

  let prompt: string
  if (kind === 'morning') {
    const weather = await deps.getWeather().catch(() => null)
    prompt = buildMorningNotifyPrompt({ speakerName: speaker.name, characterNames: names, weather })
  } else {
    const stored = state.creditedByDay[today]
    const steps = Math.max(stored ?? 0, deps.nativeSteps ?? 0)
    const collection = await loadCollection(deps.storage)
    const { foundNames, unopenedCount } = todayFinds(collection.items, state.pendingDrops, today)
    prompt = buildEveningNotifyPrompt({
      speakerName: speaker.name,
      characterNames: names,
      steps,
      km: stepsToKm(steps, settings),
      foundNames,
      unopenedCount,
      // 原生沒讀到、只能用 App 上次同步的數字
      maybeIncomplete: deps.nativeSteps === undefined
    })
  }

  const r = await deps.speak(speaker.id, prompt).catch(() => null)
  if (!r) return { spoke: false, reason: 'failed' }

  const used = { ...state.pendingByDay }
  await updateWalkState(deps.storage, (s) => {
    const next = { ...s, notifiedDay: { ...s.notifiedDay, [kind]: today } }
    if (kind !== 'evening') return next
    // 晚安講過的步數算已講，隔天開 App 不重講同一段路（扣快照量，生成中新走的留著）
    const pendingByDay: Record<string, number> = {}
    for (const [day, n] of Object.entries(s.pendingByDay)) {
      const left = n - (used[day] ?? 0)
      if (left > 0) pendingByDay[day] = left
    }
    return { ...next, pendingByDay }
  })
  return { spoke: true, ...r }
}
