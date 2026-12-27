import { describe, expect, it } from 'vitest'
import { normalizeWalkSettings, normalizeWalkState } from '@core/walk'
import {
  buildEveningNotifyPrompt,
  buildMorningNotifyPrompt,
  lastDailyAt,
  nextDailyAt,
  normalizeNotifySlot,
  todayFinds,
  walkNotifyKindOf
} from '@core/walk/notify'

const at = (y: number, mo: number, d: number, h: number, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime()

describe('早晚通知時間', () => {
  it('還沒到就排今天，過了或正好就排明天', () => {
    expect(nextDailyAt('08:00', at(2026, 11, 30, 7, 59))).toBe(at(2026, 11, 30, 8))
    expect(nextDailyAt('08:00', at(2026, 11, 30, 8))).toBe(at(2026, 12, 1, 8))
    expect(nextDailyAt('22:30', at(2026, 12, 31, 23))).toBe(at(2027, 1, 1, 22, 30))
  })

  it('lastDailyAt 是現在之前最近一次', () => {
    expect(lastDailyAt('22:00', at(2026, 11, 30, 22, 0) + 15_000)).toBe(at(2026, 11, 30, 22))
    expect(lastDailyAt('22:00', at(2026, 11, 30, 9))).toBe(at(2026, 11, 29, 22))
  })

  it('格式不對就用預設', () => {
    expect(normalizeNotifySlot({ enabled: false, time: '25:00' }, { enabled: true, time: '08:00' })).toEqual({ enabled: false, time: '08:00' })
    expect(normalizeNotifySlot(null, { enabled: true, time: '22:00' })).toEqual({ enabled: true, time: '22:00' })
  })

  it('舊設定檔補上預設早 8 晚 10、皆開', () => {
    const s = normalizeWalkSettings({ enabled: true })
    expect(s.morningNotify).toEqual({ enabled: true, time: '08:00' })
    expect(s.eveningNotify).toEqual({ enabled: true, time: '22:00' })
    expect(normalizeWalkState({}).notifiedDay).toEqual({})
  })

  it('鬧鐘 id 對應', () => {
    expect(walkNotifyKindOf('walk-morning')).toBe('morning')
    expect(walkNotifyKindOf('walk-evening')).toBe('evening')
    expect(walkNotifyKindOf('abc')).toBeNull()
  })
})

describe('今日寶物', () => {
  it('已揭曉給名字，未揭曉與未搬入的只算數量，不算別天', () => {
    const r = todayFinds(
      [
        { day: '2026-11-30', status: 'kept', name: '銅鈴' },
        { day: '2026-11-30', status: 'unopened' },
        { day: '2026-11-29', status: 'kept', name: '舊的' }
      ],
      [{ day: '2026-11-30' }, { day: '2026-11-28' }],
      '2026-11-30'
    )
    expect(r).toEqual({ foundNames: ['銅鈴'], unopenedCount: 2 })
  })
})

describe('prompt', () => {
  it('早安不帶地名，拿不到天氣時明講別編', () => {
    const p = buildMorningNotifyPrompt({ speakerName: 'A', characterNames: ['A'], weather: null })
    expect(p).toContain('不要編造天氣')
    const q = buildMorningNotifyPrompt({ speakerName: 'A', characterNames: ['A'], weather: { description: '小雨', temperatureC: 21.6, kind: 'current' } })
    expect(q).toContain('小雨，22°C')
  })

  it('晚安步數讀不到時不說成沒走路', () => {
    const p = buildEveningNotifyPrompt({ speakerName: 'A', characterNames: ['A'], steps: 0, km: 0, foundNames: [], unopenedCount: 0, maybeIncomplete: true })
    expect(p).toContain('不要說成沒走路')
    const q = buildEveningNotifyPrompt({ speakerName: 'A', characterNames: ['A', 'B'], steps: 6543, km: 4.6, foundNames: ['銅鈴'], unopenedCount: 1, maybeIncomplete: false })
    expect(q).toContain('6,543 步')
    expect(q).toContain('「銅鈴」')
    expect(q).not.toContain('可能還沒同步')
  })
})
