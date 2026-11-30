/* Check visibility and source ordering without starting the rest of the dashboard. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceStatus } from './device-status.js'

test('movement alert displays only for true, including a latch retained during an IMU outage', () => {
  const banner = { hidden: true }
  const show = deviceStatus(banner, {})
  const now = Date.now()
  for (const [i, moved] of [undefined, true, false, true, undefined].entries()) {
    show({ device_moved: moved, imu_valid: false }, new Date(now + i).toISOString())
    assert.equal(banner.hidden, moved !== true)
  }
})

test('ECS control telemetry takes over from history and ignores older control responses', () => {
  const banner = { hidden: true }
  const voice = {}
  const show = deviceStatus(banner, voice)
  const now = Date.now()
  show({ device_moved: false }, new Date(now + 2).toISOString())
  assert.equal(voice.textContent, '语音 —')
  show({ device_moved: true, tts_muted: true }, new Date(now).toISOString(), true)
  assert.equal(banner.hidden, false)
  show({ device_moved: false, tts_muted: false }, new Date(now + 3).toISOString())
  show({ device_moved: false }, new Date(now - 1).toISOString(), true)
  assert.equal(banner.hidden, false)
  assert.equal(voice.textContent, '语音 静音')
  show({ device_moved: false, tts_muted: false }, new Date(now + 1).toISOString(), true)
  assert.equal(banner.hidden, true)
  assert.equal(voice.textContent, '语音 开启')
})
