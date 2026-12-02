/* Lock the distinction between event time and cloud receipt for the dashboard. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatOfflineEvent } from './offline-events.js'

test('uses the original UTC instant and shows receipt separately', () => {
  const result = formatOfflineEvent({
    kind: 'LOCAL_OUTPUT_CHANGE', fan_level: 3, led_out: 0,
    time_valid: true, ts_utc: 1_796_194_800, uptime_ms: 21_000,
    received_at: '2026-12-02T11:33:00Z', dropped_total: 2,
  })
  assert.match(result.title, /风扇 3 档 · 灯环 灭/)
  assert.equal(result.iso, new Date(1_796_194_800_000).toISOString())
  assert.match(result.eventTime, /^发生于 /)
  assert.match(result.receivedTime, /补报接收/)
  assert.match(result.dropped, /累计丢弃 2 条/)
})

test('shows uptime for untrusted clocks without treating receipt as occurrence', () => {
  const result = formatOfflineEvent({
    kind: 'SENSOR_RECOVER', sensor: 'K230', time_valid: false, ts_utc: null,
    uptime_ms: 125_250, received_at: '2026-12-02T11:33:00Z', dropped_total: 0,
  })
  assert.equal(result.title, '传感器恢复 · K230 视觉')
  assert.equal(result.iso, null)
  assert.match(result.eventTime, /启动后 2 分 5 秒（设备未校时）/)
  assert.match(result.receivedTime, /补报接收/)
})
