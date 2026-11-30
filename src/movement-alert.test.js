/* Check visibility and source ordering without starting the rest of the dashboard. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { movementAlert } from './movement-alert.js'

test('movement alert displays only for true, including a latch retained during an IMU outage', () => {
  const banner = { hidden: true }
  const show = movementAlert(banner)
  const now = Date.now()
  for (const [i, moved] of [undefined, true, false, true, undefined].entries()) {
    show({ device_moved: moved, imu_valid: false }, new Date(now + i).toISOString())
    assert.equal(banner.hidden, moved !== true)
  }
})

test('ECS control telemetry takes over from history and ignores older control responses', () => {
  const banner = { hidden: true }
  const show = movementAlert(banner)
  const now = Date.now()
  show({ device_moved: false }, new Date(now + 2).toISOString())
  show({ device_moved: true }, new Date(now).toISOString(), true)
  assert.equal(banner.hidden, false)
  show({ device_moved: false }, new Date(now + 3).toISOString())
  show({ device_moved: false }, new Date(now - 1).toISOString(), true)
  assert.equal(banner.hidden, false)
  show({ device_moved: false }, new Date(now + 1).toISOString(), true)
  assert.equal(banner.hidden, true)
})
