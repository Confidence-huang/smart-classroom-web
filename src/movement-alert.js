/* Bind the movement banner to public telemetry until the ECS control stream reports. */
import { newerTelemetryTimestamp } from './telemetry-time.js' // Discard older responses from polling.

export function movementAlert(banner) {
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
  }
}
