/* 用轻量 DOM 替身检查状态卡文案、遥测时效和来源优先级。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceStatus } from './device-status.js'
import { TELEMETRY_STALE_MS } from './telemetry-time.js'

function movementElements() {
  return { card: { dataset: {} }, pill: { textContent: '待上报' }, value: {}, detail: {} }
}

test('movement card reports stable, alarm, unavailable and simulated states', () => {
  const movement = movementElements()
  const { update, refreshMovement } = deviceStatus(movement, {})
  const now = Date.now()
  refreshMovement(now)
  assert.equal(movement.pill.textContent, '待上报')

  // IMU 无效时仍应显示设备已锁存的告警。模拟样本不会触发真实告警。
  const samples = [
    [{ device_moved: false, imu_valid: true }, 'live', '设备稳定'],
    [{ device_moved: true, imu_valid: true }, 'error', '移动或倾斜'],
    [{ device_moved: true, imu_valid: false }, 'error', '移动或倾斜'],
    [{ device_moved: false, imu_valid: false }, 'warn', '状态未知'],
    [{ device_moved: false, imu_valid: true }, 'live', '设备稳定'],
    [{ imu_valid: true }, 'warn', '状态未知'],
    [{ device_moved: true, imu_valid: true, simulated: true }, 'idle', '状态未知'],
  ]
  for (const [i, [telemetry, tone, label]] of samples.entries()) {
    update(telemetry, new Date(now + i).toISOString())
    assert.equal(movement.pill.className, `pill pill-${tone}`)
    assert.equal(movement.card.dataset.tone, tone)
    assert.equal(movement.value.textContent, label)
  }
})

test('movement card expires without new telemetry and retains a previous alarm', () => {
  const movement = movementElements()
  const { update, refreshMovement } = deviceStatus(movement, {})
  const now = Date.now()
  const sample = offset => new Date(now + offset).toISOString()

  update({ device_moved: false, imu_valid: true }, sample(0))
  refreshMovement(now + TELEMETRY_STALE_MS - 1)
  assert.equal(movement.value.textContent, '设备稳定')
  refreshMovement(now + TELEMETRY_STALE_MS)
  assert.equal(movement.pill.textContent, '已超时')

  update({ device_moved: true }, sample(1))
  refreshMovement(now + 1 + TELEMETRY_STALE_MS)
  assert.equal(movement.pill.textContent, '上次告警')
  assert.equal(movement.value.textContent, '移动或倾斜')

  update({ device_moved: false, imu_valid: true }, sample(2))
  assert.equal(movement.pill.textContent, '监测中')
})

test('ECS control telemetry takes over from history and ignores older control responses', () => {
  const movement = movementElements()
  const voice = {}
  const { update } = deviceStatus(movement, voice)
  const now = Date.now()
  update({ device_moved: false }, new Date(now + 2).toISOString())
  assert.equal(voice.textContent, '语音 —')
  update({ device_moved: true, tts_muted: true }, new Date(now).toISOString(), true)
  assert.equal(movement.pill.textContent, '告警')
  update({ device_moved: false, tts_muted: false }, new Date(now + 3).toISOString())
  update({ device_moved: false }, new Date(now - 1).toISOString(), true)
  assert.equal(movement.pill.textContent, '告警')
  assert.equal(voice.textContent, '语音 静音')
  update({ device_moved: false, imu_valid: true, tts_muted: false }, new Date(now + 1).toISOString(), true)
  assert.equal(movement.pill.textContent, '监测中')
  assert.equal(voice.textContent, '语音 开启')
})
