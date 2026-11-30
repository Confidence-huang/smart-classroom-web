/* 防移动卡与语音状态共用遥测。ECS 优先使用正式流，其他入口通过公开遥测更新。 */
import { newerTelemetryTimestamp, TELEMETRY_STALE_MS } from './telemetry-time.js'

// 依次为卡片颜色、状态胶囊、主要读数和说明。
const movementLabels = {
  simulated: ['idle', '模拟数据', '状态未知', '等待实板遥测'],
  moved: ['error', '告警', '移动或倾斜', '请检查设备安装位置'],
  staleAlarm: ['error', '上次告警', '移动或倾斜', '遥测已过期，请检查设备安装位置'],
  stale: ['warn', '已超时', '状态未知', '等待新的设备遥测'],
  unavailable: ['warn', '不可用', '状态未知', '未收到有效的 LIS2DH12 数据'],
  stable: ['live', '监测中', '设备稳定', 'LIS2DH12 三轴加速度监测'],
}

function movementState(telemetry, stale) {
  if (telemetry.simulated === true) return 'simulated'
  // 设备可能在告警锁存后掉线，超时或 IMU 无效都不能视为已消警。
  if (telemetry.device_moved === true) return stale ? 'staleAlarm' : 'moved'
  if (stale) return 'stale'
  return telemetry.imu_valid === true && telemetry.device_moved === false ? 'stable' : 'unavailable'
}

export function deviceStatus(movement, voice) {
  let fromControl = false  // 正式流可接管历史流，之后历史轮询不再覆盖卡片。
  let displayedAt = 0      // 最近一次通过顺序校验的遥测时间，单位 ms。
  let latestTelemetry     // 断线后保留最近的告警状态，定时更新时效提示。
  let previousMovement

  function refreshMovement(now = Date.now()) {
    if (!latestTelemetry) return // 等待首报时使用 HTML 自带的待上报状态。
    const current = movementState(latestTelemetry, now - displayedAt >= TELEMETRY_STALE_MS)
    if (current === previousMovement) return // 同一状态不重复写入 DOM 或播报状态。
    previousMovement = current
    const [tone, badge, value, detail] = movementLabels[current]
    movement.card.dataset.tone = tone
    movement.pill.className = `pill pill-${tone}`
    movement.pill.textContent = badge
    movement.value.textContent = value
    movement.detail.textContent = detail
  }

  function update(telemetry, observedAt, control = false) {
    if (fromControl && !control) return // 历史响应可能在正式遥测之后到达。
    const time = newerTelemetryTimestamp(observedAt, control && !fromControl ? 0 : displayedAt)
    if (time === null) return
    fromControl = control
    displayedAt = time
    latestTelemetry = telemetry
    refreshMovement()
    voice.textContent = telemetry.tts_muted === true ? '语音 静音' : telemetry.tts_muted === false ? '语音 开启' : '语音 —'
  }

  return { update, refreshMovement }
}
