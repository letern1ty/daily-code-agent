import { expect, test } from 'vitest'
import { shiftKnowledgeCalendarDate } from './knowledgeBackfill'
import { knowledgeDiscoveryDayWindow } from './knowledgeSessionDiscovery'

test('日历递增跨午夜、DST、闰日和年界，不按运行时刻减24小时', () => {
  expect(shiftKnowledgeCalendarDate('2024-02-28', 1)).toBe('2024-02-29')
  expect(shiftKnowledgeCalendarDate('2024-02-29', 1)).toBe('2024-03-01')
  expect(shiftKnowledgeCalendarDate('2026-01-01', -1)).toBe('2025-12-31')
  for (const [date, hours] of [['2026-03-08', 23], ['2026-11-01', 25]] as const) {
    const window = knowledgeDiscoveryDayWindow(date, 'America/New_York')
    expect(window.end.getTime() - window.start.getTime()).toBe(hours * 3600000)
    expect(knowledgeDiscoveryDayWindow(shiftKnowledgeCalendarDate(date, 1), 'America/New_York').start).toEqual(window.end)
  }
})
