// Device HTTPS snapshots are displayed separately from live MQTT telemetry.
const resetNames = { POWER: '上电', PIN: '外部复位', SOFTWARE: '软件复位', WATCHDOG: '看门狗', LOW_POWER: '低功耗复位', UNKNOWN: '未知' }
const milestones = { LTE_REG: 'LTE 注册', MQTT_CONN: 'MQTT 连接', FIRST_PUBACK: '首条遥测确认', FIRST_CMD_APPLIED: '首条指令应用' }
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })

export function describeReport(report) {
  const counts = `传感器错误次数 · AHT20 ${report.sensor_errors.aht20} · K230 ${report.sensor_errors.vision}`
  const boots = report.boots.map(boot => `${resetNames[boot.reset]} · ${time.format(new Date(boot.received_at))}`)
  const steps = report.timeline.map(step => {
    const reason = step.reason === 'BOOT' ? '启动' : '重连'
    return `${reason} · ${milestones[step.event]} · +${(step.dt_ms / 1_000).toFixed(3)} 秒`
  })
  const seen = report.config_seen_version > report.config_version ? ` · 最近尝试版本 ${report.config_seen_version}` : ''
  return [counts, `当前配置版本 ${report.config_version || '默认'}${seen}`,
    ...boots.map(boot => `启动记录 · ${boot}`), ...steps]
}

export function startUploadedDiagnostics(apiBase) {
  const panel = document.getElementById('device-diagnostics-panel')
  const list = document.getElementById('device-diagnostics-list')
  const status = document.getElementById('device-diagnostics-status')

  async function refresh() {
    try {
      const response = await fetch(`${apiBase}/api/diagnostics`, {
        cache: 'no-store', signal: AbortSignal.timeout(4_000),
      })
      // Older installations and sites without an enrolled device leave the card hidden.
      if (!response.ok) throw Error(`HTTP ${response.status}`)
      const { reports } = await response.json()
      const rows = reports.map(report => {
        const row = document.createElement('li')
        const title = document.createElement('strong')
        title.textContent = `${report.device_id} · 接收于 ${time.format(new Date(report.received_at))}`
        row.append(title)
        for (const text of describeReport(report)) {
          const detail = document.createElement('span')
          detail.textContent = text
          row.append(detail)
        }
        return row
      })
      list.replaceChildren(...rows)
      status.textContent = rows.length ? '' : '请在设备的 4G DIAG 页面触发上传。'
      panel.hidden = false
    } catch {
      if (!panel.hidden) status.textContent = '暂时无法刷新设备诊断。'
    }
  }

  refresh()
  setInterval(refresh, 10_000)
}
