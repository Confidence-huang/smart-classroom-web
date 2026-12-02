/* The replay card reads the control service and never sends historical records through live UI code. */
const labels = {
  B1_LOCK: 'B1 启用本地锁定',
  B1_UNLOCK: 'B1 解除本地锁定',
  SENSOR_FAULT: '传感器故障',
  SENSOR_RECOVER: '传感器恢复',
  LOCAL_OUTPUT_CHANGE: '本地输出变化',
}
const sensors = { AHT20: 'AHT20 温湿度', K230: 'K230 视觉' }
const localTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

export function formatOfflineEvent(event) {
  const label = Object.hasOwn(labels, event.kind) ? labels[event.kind] : '设备事件'
  let title = label
  if (Object.hasOwn(sensors, event.sensor)) title += ` · ${sensors[event.sensor]}`
  if (event.kind === 'LOCAL_OUTPUT_CHANGE') {
    title += ` · 风扇 ${event.fan_level ? event.fan_level + ' 档' : '关闭'} · 灯环 ${event.led_out ? '亮' : '灭'}`
  }

  const known = event.time_valid && Number.isInteger(event.ts_utc)
  const original = known ? new Date(event.ts_utc * 1_000) : null
  const elapsed = Math.floor(event.uptime_ms / 1_000)
  const eventTime = original ? `发生于 ${localTime.format(original)}` :
    `发生于设备启动后 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒（设备未校时）`
  const received = Date.parse(event.received_at)
  const receivedTime = Number.isFinite(received) ? ` · 补报接收 ${localTime.format(received)}` : ''
  const device = event.device_id ? ` · ${event.device_id}${event.simulated ? '（模拟设备）' : ''}` : ''
  const dropped = event.dropped_total ? ` · 本次开机队列累计丢弃 ${event.dropped_total} 条` : ''
  return { title, eventTime, receivedTime, device, dropped, iso: original?.toISOString() ?? null }
}

export function startOfflineEvents(apiBase) {
  const card = document.getElementById('offline-events-panel')
  if (!card) return
  const list = document.getElementById('offline-events-list')
  const status = document.getElementById('offline-events-status')
  card.hidden = false
  let pending = false

  async function refresh() {
    if (pending) return
    pending = true
    try {
      const result = await fetch(`${apiBase}/api/events`, {
        cache: 'no-store', signal: AbortSignal.timeout(4_000),
      })
      if (!result.ok) throw Error(`HTTP ${result.status}`)
      const { events } = await result.json()
      if (!Array.isArray(events)) throw Error('Invalid event history')
      const next = document.createDocumentFragment()
      for (const event of events) {
        const view = formatOfflineEvent(event)
        const row = document.createElement('li')
        const title = document.createElement('strong')
        title.textContent = view.title
        const details = document.createElement('span')
        const when = document.createElement(view.iso ? 'time' : 'span')
        if (view.iso) when.dateTime = view.iso
        when.textContent = view.eventTime
        details.append(when, view.device, view.receivedTime, view.dropped)
        row.append(title, details)
        next.append(row)
      }
      list.replaceChildren(next)
      status.textContent = events.length ? `已收到 ${events.length} 条历史补报` : '暂无断网事件补报。'
    } catch {
      status.textContent = list.childElementCount ? '暂时无法刷新，以下为上次收到的历史。' : '暂时无法读取断网历史。'
    } finally {
      pending = false
    }
  }

  refresh()
  setInterval(refresh, 5_000)
}
