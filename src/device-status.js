/* Sync the device's movement and voice indicators. ECS prefers its control telemetry. */
import { newerTelemetryTimestamp } from './telemetry-time.js' // Discard older responses from polling.

export function deviceStatus(banner, voice) {
  let fromControl = false
  let displayedAt = 0

  return (telemetry, observedAt, control = false) => {
    if (fromControl && !control) return // The history response can arrive after newer control telemetry.
    const time = newerTelemetryTimestamp(observedAt, control && !fromControl ? 0 : displayedAt)
    if (time === null) return
    fromControl = control
    displayedAt = time
    // A previously latched alarm can still be true while the accelerometer is offline.
    banner.hidden = telemetry.device_moved !== true
    voice.textContent = telemetry.tts_muted === true ? '语音 静音' : telemetry.tts_muted === false ? '语音 开启' : '语音 —'
  }
}
