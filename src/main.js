/*
智慧教室消息入口：用户提交连接信息后订阅 EMQX，再把收到的测试消息或遥测快照显示在页面。
只有 type=telemetry 的消息才写测量值；type=link_test 只证明消息到达。
调用方式：由 index.html 加载，页面上点击“连接并接收数据”。
*/
import mqtt from 'mqtt'              // 浏览器经 WSS 使用 MQTT，不依赖电脑串口。
import { publicApiBase } from './public-api.js' // 使用部署配置选择只读 API。
import { newerTelemetryTimestamp, TELEMETRY_STALE_MS } from './telemetry-time.js' // 两个接收入口使用同一时间校验。
import { deviceStatus } from './device-status.js' // 将同一条遥测用于防移动卡和语音状态。
import { startOfflineEvents } from './offline-events.js' // 断网历史使用独立 API 和卡片。
import { startUploadedDiagnostics } from './uploaded-diagnostics.js'
import { evaluateEcoStatus, summarizeEcoHistory, TREND_THRESHOLDS } from './eco-diagnostics.js' // 纯前端节能策略诊断。
import './style.css'                 // 看板在电脑和手机上共用同一套布局。

// --- 页面数据 ---
const elements = Object.fromEntries( // 所有可变区域集中列出，便于队友找显示位置。
  ['broker-pill','connection-detail','data-pill','last-updated','people-count','temperature-c','humidity-pct','light-lux','light-unit','light-badge','air-conn-pill','air-quality','air-detail','net-state','people-source','temperature-source','humidity-source','light-source','link-pill','link-summary','flow-broker','flow-browser','receipt-label','message-list','message-count','latest-message','latest-message-time','history-list','history-count','history-status','open-agent-drawer','close-agent-drawer','anda-drawer-backdrop','anda-agent-drawer','agent-entry-pill','agent-entry-model-tag','anda-chat-view','anda-config-view','open-agent-config','back-to-chat','close-config-drawer','anda-topbar-model','anda-welcome-screen','anda-messages-list','anda-agent-form','anda-agent-input','anda-agent-submit','anda-platform-name','anda-platform-desc','anda-cfg-base-url','anda-cfg-key','anda-cfg-model','anda-toggle-key','anda-test-btn','anda-enter-chat-btn','anda-test-status','settings-dialog','connection-form','broker-host','broker-user','broker-password','telemetry-topic','history-api-url','form-message','settings-button','disconnect-button','close-settings']
    .map(id => [id, document.getElementById(id)])
)

const linkTopic = 'classroom/demo/ec200u/link_test'  // 已经由 EC200U 和在线调试页实测的主题。
const ecsSite = import.meta.env.MODE === 'ecs'       // ECS 构建使用同源历史 API；Pages 构建优先使用只读 HTTPS API。
const publicApiUrl = ecsSite ? '' : publicApiBase(location.href, import.meta.env.VITE_PUBLIC_API_URL)
// The public page links to the separate authenticated operator console when provisioned.
const operatorUrl = (import.meta.env.VITE_CONTROL_DASHBOARD_URL || '').trim()
if (URL.canParse(operatorUrl)) {
  const url = new URL(operatorUrl)
  const localDemo = location.hostname === '127.0.0.1' && url.origin === 'http://127.0.0.1:1880'
  if ((url.protocol === 'https:' || localDemo) && !url.username && !url.password) {
    const link = document.getElementById('operator-link')
    link.href = url.href
    link.hidden = false
  }
}
const publicApiMode = !ecsSite && Boolean(publicApiUrl)
const readings = {                            // 约定草案；队长确认数据字段后只改这里。
  people_count: 'people-count',                // K230 识别出的当前人数。
  temperature_c: 'temperature-c',              // 温度，单位摄氏度。
  humidity_pct: 'humidity-pct',                // 相对湿度，单位百分比。
  light_lux: 'light-lux',                      // 环境照度，单位 lx。
}
const state = { client: null, telemetryTopic: '', lastTelemetry: 0, simulated: false, historyAPI: '', historyConnected: false, messages: 0, agentEnabled: false, agentBusy: false, agentModel: '', lastAgentStatusCheckAt: 0 } // 仅在当前页面内存中保留连接和显示状态。
const { update: showDeviceStatus, refreshMovement } = deviceStatus({
  card: document.getElementById('movement-card'),
  pill: document.getElementById('movement-pill'),
  value: document.getElementById('movement-state'),
  detail: document.getElementById('movement-detail'),
}, document.getElementById('lcd-badge-voice'))

// --- 更新连接反馈 ---
function showConnection(label, detail, kind) {
  elements['broker-pill'].textContent = label       // 用户先看到云端连接是否成功。
  elements['broker-pill'].className = `pill pill-${kind}`
  elements['connection-detail'].textContent = detail
  elements['disconnect-button'].hidden = !state.client
}

// --- 更新数据新鲜度 ---
function showFreshness() {
  const age = Date.now() - state.lastTelemetry       // 以校验后的设备采样时间判断，重放不会刷新。
  const live = (state.client?.connected || state.historyConnected) && age < TELEMETRY_STALE_MS
  const label = !state.lastTelemetry ? '等待数据' : state.simulated ? live ? '模拟数据（非实测）' : '模拟数据已过期' : live ? '实时数据' : '数据已过期'
  elements['data-pill'].textContent = label
  elements['data-pill'].className = `pill pill-${live ? 'live' : state.lastTelemetry ? 'warn' : 'idle'}`
  refreshMovement() // 断线后没有新样本时，防移动卡仍会独立更新为超时。
}

// --- 保留最近消息供联调核对 ---
function showMessage(topic, label, payload) {
  if (!state.messages) elements['message-list'].replaceChildren() // 第一条到达时移除空提示。
  const row = document.createElement('li')
  const time = document.createElement('time')
  const body = document.createElement('div')
  const title = document.createElement('strong')
  const preview = document.createElement('code')
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  title.textContent = label
  preview.textContent = `${topic} · ${payload.slice(0, 180)}` // textContent 防止消息内容变成网页代码。
  body.append(title, preview)
  row.append(time, body)
  elements['message-list'].prepend(row)
  if (elements['message-list'].children.length > 20) elements['message-list'].lastElementChild.remove()
  state.messages += 1
  elements['message-count'].textContent = `${state.messages} 条`
  elements['latest-message'].textContent = label          // 页面上方同步提示，避免只在底部日志里出现。
  elements['latest-message-time'].textContent = `本机接收 ${time.textContent}`
}

function adcU16ToPct(raw) {
  return Math.max(0, Math.min(100, Math.round((raw * 100) / 65535)))
}

function formatLightReading(row) {
  if (Number.isInteger(row.light_raw_u16)) return `${adcU16ToPct(row.light_raw_u16)}%`
  if (typeof row.light_lux === 'number' && Number.isFinite(row.light_lux)) return `${row.light_lux} lx`
  return '—'
}

// --- 仅按已约定格式显示真实遥测 ---
function showTelemetry(data, receivedAt = new Date().toISOString()) {
  const capturedAt = newerTelemetryTimestamp(data.captured_at, state.lastTelemetry)
  if (capturedAt === null) return
  for (const [field, id] of Object.entries(readings)) {      // 每条遥测是完整快照，缺字段显示为“—”。
    const value = data[field]
    elements[id].textContent = typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
  }
  const hasOnboardAdc = Number.isInteger(data.light_raw_u16)
  const useLuxFallback = !hasOnboardAdc && typeof data.light_lux === 'number' && Number.isFinite(data.light_lux)
  if (hasOnboardAdc) elements['light-lux'].textContent = String(adcU16ToPct(data.light_raw_u16))
  else if (!useLuxFallback) elements['light-lux'].textContent = '—'
  elements['light-unit'].textContent = useLuxFallback ? 'lx' : '%'
  if (elements['light-badge']) elements['light-badge'].textContent = useLuxFallback ? 'BH1750' : '板载光敏'
  state.lastTelemetry = capturedAt // 只有有效、较新的样本才能推进时间。
  showDeviceStatus(data, data.captured_at) // Pages 和手动 MQTT 连接使用公开遥测。
  state.simulated = data.simulated === true       // 看板显式区分模拟和真实采样。
  const simulatedSource = data.source === 'stm32_micropython_sim' ? '板端模拟 · 非传感器实测' : '电脑生成 · 非实物采集'
  elements['people-source'].textContent = state.simulated ? simulatedSource : data.people_count == null ? 'K230 尚未接入' : '来自 K230，经 STM32 上报'
  elements['temperature-source'].textContent = state.simulated ? simulatedSource : '板载 AHT20 实测'
  elements['humidity-source'].textContent = state.simulated ? simulatedSource : '板载 AHT20 实测'
  elements['light-source'].textContent = state.simulated ? simulatedSource : useLuxFallback ? '外接 BH1750 实测' : 'EC200U 扩展板光敏电阻 (相对亮度)'
  updateAirCard(data)
  elements['last-updated'].textContent = `${state.simulated ? '模拟 · ' : ''}接收 ${new Date(receivedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
  showFreshness()
}

function updateAirCard(data) {
  const pill = elements['air-conn-pill']
  const value = elements['air-quality']
  const detail = elements['air-detail']
  if (!pill || !value || !detail) return
  if (data.air_valid === true && typeof data.eco2_ppm === 'number') {
    const tvoc = typeof data.tvoc_ppb === 'number' ? data.tvoc_ppb : 0
    const poor = data.eco2_ppm >= 2000 || tvoc >= 660
    const fair = !poor && (data.eco2_ppm >= 1000 || tvoc >= 220)
    pill.textContent = '已连接'
    pill.className = 'pill pill-live'
    value.textContent = poor ? 'POOR' : fair ? 'FAIR' : 'GOOD'
    detail.textContent = `eCO₂ ${data.eco2_ppm} ppm · TVOC ${tvoc} ppb`
    return
  }
  if (data.air_status === 1) {
    pill.textContent = '暖机中'
    pill.className = 'pill pill-warn'
    value.textContent = 'WARM'
    detail.textContent = 'SGP30 预热中（约 15 秒）'
    return
  }
  if (data.air_valid === false) {
    pill.textContent = '未连接'
    pill.className = 'pill pill-warn'
    value.textContent = '—'
    detail.textContent = 'SGP30 未连接或通信异常'
    return
  }
  pill.textContent = '未上报'
  pill.className = 'pill pill-idle'
  value.textContent = '—'
  detail.textContent = '当前固件未上报空气数据'
}

// --- 从历史服务读取已入库快照并显示最近五条 ---
async function refreshHistory() {
  if (!state.historyAPI) return
  try {
    const response = await fetch(`${state.historyAPI}/api/telemetry`, { cache: 'no-store' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    state.historyConnected = data.broker_connected
    const apiDriven = ecsSite || (publicApiMode && !state.client)
    if (apiDriven) {
      const okLabel = ecsSite ? '接收服务已连接' : '免密已连接'
      const okDetail = ecsSite
        ? 'ECS 正在订阅设备主题，等待新的上报。'
        : '只读历史 API 正在订阅 EMQX 设备主题，页面每 5 秒自动刷新。'
      const warnDetail = ecsSite
        ? 'ECS 历史服务仍可读，正在等待 MQTT 重连。'
        : '只读历史 API 仍可读，正在等待 EMQX 重连。'
      showConnection(data.broker_connected ? okLabel : '接收服务断开',
        data.broker_connected ? okDetail : warnDetail,
        data.broker_connected ? 'live' : 'warn')
    }
    elements['history-count'].textContent = `${data.history.length} 条`
    elements['history-status'].textContent = `订阅主题：${data.topic} · ${data.broker_connected ? '云端已连接' : '云端暂时断开'}`
    elements['history-list'].replaceChildren()
    for (const row of data.history.slice(0, 6)) {
      const item = document.createElement('li')
      const time = document.createElement('time')
      time.textContent = `${row.simulated ? '模拟 · ' : ''}#${row.seq} · ${new Date(row.received_at).toLocaleString('zh-CN')}`
      const people = row.people_count == null ? '人数待接入' : `${row.people_count} 人`
      const light = formatLightReading(row)
      const air = row.air_valid && row.eco2_ppm != null ? ` · eCO₂ ${row.eco2_ppm} ppm` : ''
      item.append(time, `${people} · ${row.temperature_c} °C · ${row.humidity_pct}% · ${light}${air}`)
      elements['history-list'].append(item)     // textContent 路径，不执行云端载荷中的 HTML。
    }
    if (typeof updateTrendSamples === 'function') updateTrendSamples(data.history)
    if (data.latest) {
      // SQLite returns 0/1 for air validity; the card also receives boolean MQTT snapshots.
      const { air_valid, ...latest } = data.latest
      const airValid = air_valid === 1 ? true : air_valid === 0 ? false : air_valid
      showTelemetry({ ...latest, air_valid: airValid }, latest.received_at)
    }
    if (apiDriven && data.latest) {
      elements['latest-message'].textContent = `${data.latest.simulated ? '模拟样本' : '设备遥测'} #${data.latest.seq}`
      elements['latest-message-time'].textContent = `云端入库 ${new Date(data.latest.received_at).toLocaleString('zh-CN')}`
      if (!data.latest.simulated) {
        const ageMs = Date.now() - Date.parse(data.latest.received_at)
        const active = data.broker_connected && Number.isFinite(ageMs) && ageMs < TELEMETRY_STALE_MS
        if (elements['net-state']) elements['net-state'].textContent = active ? 'ONLINE' : 'OFFLINE'
        if (elements['link-pill']) {
          elements['link-pill'].textContent = active ? '已连接' : '已超时'
          elements['link-pill'].className = `pill pill-${active ? 'live' : 'warn'}`
        }
        const ageSec = Number.isFinite(ageMs) ? Math.max(0, Math.round(ageMs / 1000)) : null
        elements['link-summary'].textContent = active
          ? `#${data.latest.seq}${ageSec != null ? ` · ${ageSec} 秒前` : ''}`
          : `上报超时 · #${data.latest.seq}`
      }
      if (!state.messages && elements['message-list'] && elements['message-count']) {
        const recent = data.history.slice(0, 4)
        elements['message-list'].replaceChildren()
        for (const row of recent) {
          const li = document.createElement('li')
          const t = document.createElement('time')
          t.textContent = new Date(row.received_at).toLocaleTimeString('zh-CN', { hour12: false })
          const body = document.createElement('div')
          const strong = document.createElement('strong')
          strong.textContent = `${row.simulated ? '模拟样本' : '云端入库'} #${row.seq}`
          const code = document.createElement('code')
          const light = formatLightReading(row)
          const air = row.air_valid && row.eco2_ppm != null ? ` · eCO₂ ${row.eco2_ppm} ppm` : ''
          code.textContent = `${row.people_count ?? '—'} 人 · ${row.temperature_c} °C · ${row.humidity_pct}% · ${light}${air}`
          body.append(strong, code)
          li.append(t, body)
          elements['message-list'].append(li)
        }
        elements['message-count'].textContent = `最近 ${recent.length} 条`
      }
    }
    showFreshness()
    if (!state.agentEnabled && !state.agentBusy && Date.now() - state.lastAgentStatusCheckAt >= 15_000) {
      refreshAgentStatus()
    }
  } catch (error) {
    state.historyConnected = false
    if (ecsSite) showConnection('接收服务不可达', '无法读取 ECS 历史 API。', 'error')
    else if (publicApiMode && !state.client) showConnection('接收服务不可达', '无法读取只读 HTTPS 历史 API，可稍后刷新或使用手动 WSS 调试。', 'error')
    elements['history-status'].textContent = `历史服务不可达：${error.message}`
  }
}

// --- MQTT 消息进入页面 ---
function receive(topic, bytes) {
  const raw = bytes.toString()                    // 外部数据只在这里解析一次。
  let data
  try { data = JSON.parse(raw) } catch { showMessage(topic, '无法解析的消息', raw); return }
  if (topic === linkTopic && data?.type === 'link_test') {
    if (elements['net-state']) elements['net-state'].textContent = 'ONLINE'
    if (elements['link-pill']) { elements['link-pill'].textContent = '已连接'; elements['link-pill'].className = 'pill pill-live' }
    elements['link-summary'].textContent = `链路测试 · 序号 ${data.seq ?? '—'}`
    showMessage(topic, '4G 链路测试', raw)
    return
  }
  if (topic === linkTopic && data?.type === 'manual_test') {
    showMessage(topic, 'EMQX 手动测试已收到（未经过 4G）', raw) // 手动发布只证明云端到网页。
    return
  }
  if (topic === state.telemetryTopic && data?.type === 'telemetry') {
    showTelemetry(data)                          // 只有正式遥测主题和类型同时匹配才刷新读数。
    if (data.simulated === false && ['stm32_micropython_aht20_ldr', 'stm32_c_hal_ec200u'].includes(data.source)) {
      if (elements['net-state']) elements['net-state'].textContent = 'ONLINE'
      if (elements['link-pill']) { elements['link-pill'].textContent = '已连接'; elements['link-pill'].className = 'pill pill-live' }
      elements['link-summary'].textContent = `#${data.seq ?? '—'} · 本机实时接收`
    }
    showMessage(topic, '教室实时数据', raw)
    return
  }
  showMessage(topic, '未约定的消息', raw)           // 联调时保留原文，避免悄悄丢掉新格式。
}

// --- 建立本次浏览器会话的订阅 ---
function openConnection(event) {
  event.preventDefault()
  state.client?.end(true)                         // 重连前关闭旧客户端，防止重复订阅。
  const host = elements['broker-host'].value.trim()
  const user = elements['broker-user'].value.trim()
  const password = elements['broker-password'].value
  state.telemetryTopic = elements['telemetry-topic'].value.trim()
  state.historyAPI = elements['history-api-url'].value.trim().replace(/\/$/, '')
  if (state.historyAPI && !state.historyAPI.startsWith('https://') && location.hostname !== '127.0.0.1') {
    elements['form-message'].textContent = '公开网站的历史 API 必须使用 HTTPS'
    return
  }
  const URL = `wss://${host}:8084/mqtt`           // EMQX Serverless 浏览器加密连接端口。
  state.client = mqtt.connect(URL, {               // 密码只进入 MQTT 客户端内存，不写入文件或本地存储。
    username: user, password,
    clientId: `classroom_web_${crypto.randomUUID().slice(0, 12)}`,
    clean: true, connectTimeout: 10_000, reconnectPeriod: 3_000,
  })
  elements['broker-password'].value = ''          // 输入框立即清空，避免留在表单里。
  elements['settings-dialog'].close()
  showConnection('连接中', '正在连接 EMQX，成功后自动订阅消息。', 'warn')
  const client = state.client
  client.on('connect', () => {
    client.subscribe([...new Set([linkTopic, state.telemetryTopic])], { qos: 1 }, error => {
      if (error) { showConnection('订阅失败', error.message, 'error'); return }
      showConnection('云端已连接', '正在等待 EC200U 上报新消息。', 'live')
    })
  })
  client.on('message', receive)
  client.on('reconnect', () => showConnection('重连中', '网络中断，正在重新连接。', 'warn'))
  client.on('error', error => showConnection('连接异常', error.message, 'error'))
  client.on('close', () => { if (state.client === client) showConnection('已断开', '连接中断，等待自动重连。', 'warn') })
  refreshHistory()                               // 可选历史服务不影响 MQTT 实时订阅。
  refreshAgentStatus()
}

// --- 安大+ 平台展示与预设配置 ---
const PLATFORM_PRESETS = {
  deepseek: {
    name: 'DeepSeek 配置',
    desc: '深度求索，提供高性价比推理与代码能力',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  dashscope: {
    name: '阿里云百炼 · 通义千问配置',
    desc: '阿里云通义大模型，兼具稳定企业级能力与丰富工具调用',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  zhipu: {
    name: '智谱清言 · GLM 配置',
    desc: '国产领先通用大模型，多轮 Tool-Calling 与长文本理解',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5-air',
  },
  siliconflow: {
    name: '硅基流动 · SiliconFlow 配置',
    desc: '一站式大模型推理服务，低延迟聚合开源大模型',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
  },
  custom: {
    name: '自定义 OpenAI 兼容接口',
    desc: '支持接入任意兼容 OpenAI /chat/completions 规范的 API 节点',
    baseUrl: 'https://api.your-domain.com/v1',
    model: 'custom-model',
  },
}

// --- 安大+ 抽屉视图控制 ---
function openAgentDrawer() {
  elements['anda-agent-drawer'].hidden = false
  elements['anda-agent-drawer'].setAttribute('aria-hidden', 'false')
  switchView('chat')
  if (!state.agentEnabled && !state.agentBusy && state.historyAPI) {
    refreshAgentStatus()
  }
}

function closeAgentDrawer() {
  elements['anda-agent-drawer'].hidden = true
  elements['anda-agent-drawer'].setAttribute('aria-hidden', 'true')
}

function switchView(viewName) {
  const isChat = viewName === 'chat'
  elements['anda-chat-view'].hidden = !isChat
  elements['anda-config-view'].hidden = isChat
  if (isChat) {
    setTimeout(() => elements['anda-agent-input']?.focus(), 50)
  }
}

// --- AI 助手状态同步 ---
function updateAgentBadge(label, kind) {
  elements['agent-entry-pill'].textContent = label
  elements['agent-entry-pill'].className = `pill pill-${kind}`
}

function setAgentFormDisabled(disabled) {
  elements['anda-agent-input'].disabled = disabled
  elements['anda-agent-submit'].disabled = disabled
  for (const card of elements['anda-welcome-screen'].querySelectorAll('button')) {
    card.disabled = disabled
  }
}

async function refreshAgentStatus() {
  state.lastAgentStatusCheckAt = Date.now()
  if (!state.historyAPI) {
    state.agentEnabled = false
    updateAgentBadge('需历史 API', 'idle')
    elements['agent-entry-model-tag'].textContent = '待配置'
    elements['anda-topbar-model'].textContent = '需历史 API'
    setAgentFormDisabled(true)
    return
  }
  try {
    const response = await fetch(`${state.historyAPI}/api/agent/status`, { cache: 'no-store' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    state.agentEnabled = Boolean(data.enabled)
    state.agentModel = data.model || 'deepseek-chat'
    elements['agent-entry-model-tag'].textContent = state.agentModel
    elements['anda-topbar-model'].textContent = state.agentModel
    elements['anda-cfg-model'].value = state.agentModel
    if (state.agentEnabled) {
      if (!state.agentBusy) updateAgentBadge(`就绪 · ${state.agentModel}`, 'live')
      setAgentFormDisabled(state.agentBusy)
    } else {
      updateAgentBadge('未配置模型', 'warn')
      setAgentFormDisabled(true)
    }
  } catch {
    state.agentEnabled = false
    updateAgentBadge('助手暂不可达', 'error')
    setAgentFormDisabled(true)
  }
}

// --- 对话流渲染（纯 textContent 渲染，杜绝 XSS） ---
function appendUserMessage(text) {
  elements['anda-welcome-screen'].hidden = true
  const msgEl = document.createElement('div')
  msgEl.className = 'anda-msg anda-msg-user'
  const bubble = document.createElement('div')
  bubble.className = 'anda-msg-user-bubble'
  bubble.textContent = text
  msgEl.append(bubble)
  elements['anda-messages-list'].append(msgEl)
  scrollChatToBottom()
}

function appendAiLoading() {
  const msgEl = document.createElement('div')
  msgEl.className = 'anda-msg anda-msg-ai'
  const card = document.createElement('div')
  card.className = 'anda-msg-ai-card'
  const p = document.createElement('p')
  p.textContent = '正在通过 SQLite Tool-Calling 检索最新实测与趋势数据…'
  card.append(p)
  msgEl.append(card)
  elements['anda-messages-list'].append(msgEl)
  scrollChatToBottom()
  return {
    update(payload, isError = false, onRetry = null) {
      card.replaceChildren()
      if (isError) {
        const errP = document.createElement('p')
        errP.textContent = payload.message || '请求失败，请稍后重试。'
        errP.style.color = '#ae4e48'
        card.append(errP)
        if (typeof onRetry === 'function') {
          const retryBtn = document.createElement('button')
          retryBtn.type = 'button'
          retryBtn.className = 'anda-retry-btn'
          retryBtn.textContent = '重新发送'
          retryBtn.addEventListener('click', () => {
            if (state.agentBusy) return
            retryBtn.disabled = true
            onRetry()
          })
          card.append(retryBtn)
        }
        scrollChatToBottom()
        return
      }

      const lines = String(payload.answer || '').split(/\r?\n+/).map(s => s.trim()).filter(Boolean)
      for (const line of lines.length ? lines : ['（无内容）']) {
        const lineP = document.createElement('p')
        lineP.textContent = line
        card.append(lineP)
      }

      // 证据与时效栏
      const evidence = document.createElement('div')
      evidence.className = 'anda-evidence-box'

      // 工具
      const toolRow = document.createElement('div')
      toolRow.className = 'anda-evidence-row'
      const toolLbl = document.createElement('span')
      toolLbl.className = 'anda-evidence-label'
      toolLbl.textContent = '调用工具'
      const toolTags = document.createElement('div')
      toolTags.className = 'anda-evidence-tags'
      const tools = Array.isArray(payload.tools_used) ? payload.tools_used : []
      if (tools.length === 0) {
        const tag = document.createElement('span')
        tag.className = 'anda-tag'
        tag.textContent = '未调用工具'
        toolTags.append(tag)
      } else {
        for (const t of tools) {
          const tag = document.createElement('span')
          tag.className = 'anda-tag'
          tag.textContent = t.summary ? `${t.name} · ${t.summary}` : t.name
          toolTags.append(tag)
        }
      }
      toolRow.append(toolLbl, toolTags)
      evidence.append(toolRow)

      // 样本序号
      const seqRow = document.createElement('div')
      seqRow.className = 'anda-evidence-row'
      const seqLbl = document.createElement('span')
      seqLbl.className = 'anda-evidence-label'
      seqLbl.textContent = '引用样本'
      const seqTags = document.createElement('div')
      seqTags.className = 'anda-evidence-tags'
      const seqs = Array.isArray(payload.referenced_seqs) ? payload.referenced_seqs : []
      if (seqs.length === 0) {
        const tag = document.createElement('span')
        tag.className = 'anda-tag'
        tag.textContent = '暂无引用样本'
        seqTags.append(tag)
      } else {
        for (const s of seqs) {
          const tag = document.createElement('span')
          tag.className = 'anda-tag anda-tag-seq'
          tag.textContent = `#${s}`
          seqTags.append(tag)
        }
      }
      seqRow.append(seqLbl, seqTags)
      evidence.append(seqRow)

      // 数据边界
      const boundary = payload.data_boundary || {}
      const bText = document.createElement('div')
      bText.className = 'anda-boundary-text'
      const flags = [
        boundary.has_data === false ? '数据库暂无样本' : boundary.simulated ? '模拟数据' : '板端实测',
        boundary.stale ? '数据已过期（>30s）' : '时效正常',
        boundary.people_available ? '人数已接入' : 'K230 人数未接入',
        boundary.lux_calibrated ? '外接 BH1750 照度（lx）' : '光敏未标定 lx（仅 ADC 原码）',
        '只读建议无反控',
      ]
      bText.textContent = `数据边界：${flags.join(' · ')}`
      evidence.append(bText)

      // 元信息
      const meta = document.createElement('div')
      meta.className = 'anda-msg-meta'
      const seconds = ((Number(payload.latency_ms) || 0) / 1000).toFixed(1)
      meta.textContent = `${payload.model || state.agentModel} · 耗时 ${seconds}s · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
      evidence.append(meta)

      card.append(evidence)
      scrollChatToBottom()
    },
  }
}

function scrollChatToBottom() {
  const body = document.getElementById('anda-chat-body')
  if (body) {
    requestAnimationFrame(() => {
      body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' })
    })
  }
}

async function askAgentQuestion({ question = '', preset = '', label = '' }) {
  if (state.agentBusy || !state.historyAPI || !state.agentEnabled) return
  const clean = String(question || '').trim()
  if (!clean && !preset) return
  state.agentBusy = true
  setAgentFormDisabled(true)
  updateAgentBadge('分析中…', 'warn')

  const userText = label || clean
  appendUserMessage(userText)
  const pending = appendAiLoading()
  const retry = () => askAgentQuestion({ question: clean, preset, label })
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 80_000)

  try {
    const response = await fetch(`${state.historyAPI}/api/agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(preset ? { preset } : { question: clean }),
      signal: controller.signal,
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) {
      const fallbackMsg = response.status === 502 || response.status === 504
        ? `网关或上游服务暂不可达（HTTP ${response.status}），请稍后重试。`
        : `请求失败（HTTP ${response.status}）`
      pending.update({ message: payload.message || fallbackMsg }, true, response.status === 400 ? null : retry)
      updateAgentBadge(response.status === 429 ? '已限流' : '调用异常', response.status === 429 ? 'warn' : 'error')
      return
    }
    pending.update(payload, false)
    updateAgentBadge(`就绪 · ${state.agentModel}`, 'live')
    if (!preset) elements['anda-agent-input'].value = ''
  } catch (error) {
    const msg = error?.name === 'AbortError'
      ? '请求超时（超过 80 秒），请稍后重试。'
      : `网络异常：${error.message}`
    pending.update({ message: msg }, true, retry)
    updateAgentBadge(error?.name === 'AbortError' ? '请求超时' : '网络异常', 'error')
  } finally {
    clearTimeout(timeoutId)
    state.agentBusy = false
    setAgentFormDisabled(!state.agentEnabled)
  }
}

// --- 事件绑定 ---
elements['open-agent-drawer'].addEventListener('click', openAgentDrawer)
elements['close-agent-drawer'].addEventListener('click', closeAgentDrawer)
elements['close-config-drawer'].addEventListener('click', closeAgentDrawer)
elements['anda-drawer-backdrop'].addEventListener('click', closeAgentDrawer)
elements['open-agent-config'].addEventListener('click', () => switchView('config'))
elements['back-to-chat'].addEventListener('click', () => switchView('chat'))
elements['anda-enter-chat-btn'].addEventListener('click', () => switchView('chat'))

elements['anda-welcome-screen'].addEventListener('click', event => {
  const card = event.target.closest('button[data-preset]')
  if (!card || card.disabled) return
  askAgentQuestion({ preset: card.dataset.preset, label: card.querySelector('span')?.textContent.trim() })
})

elements['anda-agent-form'].addEventListener('submit', event => {
  event.preventDefault()
  askAgentQuestion({ question: elements['anda-agent-input'].value })
})

// 平台选择切换展示
const tabsContainer = document.querySelector('.anda-platform-tabs')
if (tabsContainer) {
  tabsContainer.addEventListener('click', event => {
    const tab = event.target.closest('button[data-platform]')
    if (!tab) return
    for (const btn of tabsContainer.querySelectorAll('button')) btn.classList.remove('active')
    tab.classList.add('active')
    const key = tab.dataset.platform
    const conf = PLATFORM_PRESETS[key] || PLATFORM_PRESETS.deepseek
    elements['anda-platform-name'].textContent = conf.name
    elements['anda-platform-desc'].textContent = conf.desc
    elements['anda-cfg-base-url'].value = conf.baseUrl
    elements['anda-cfg-model'].value = conf.model
  })
}

// 密文显隐提示
elements['anda-toggle-key'].addEventListener('click', () => {
  const input = elements['anda-cfg-key']
  input.type = input.type === 'password' ? 'text' : 'password'
})

// 测试连接按钮
elements['anda-test-btn'].addEventListener('click', async () => {
  const statusBox = elements['anda-test-status']
  statusBox.hidden = false
  statusBox.textContent = '正在测试连接到 ECS 助手状态接口…'
  const t0 = performance.now()
  try {
    const res = await fetch(`${state.historyAPI || ''}/api/agent/status`, { cache: 'no-store' })
    const ms = Math.round(performance.now() - t0)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    statusBox.textContent = `● 连接正常（往返延迟 ${ms} ms）· 当前后端模型：${data.model || '未识别'} · 限流策略：${data.rate_limit?.per_min || 6} 次/分，全站上限 ${data.rate_limit?.daily_cap || 200} 次/天。`
    statusBox.style.color = '#12674e'
  } catch (error) {
    statusBox.textContent = `× 连接失败：${error.message}`
    statusBox.style.color = '#ae4e48'
  }
})

// --- 原有连接与设置对话框事件 ---
elements['connection-form'].addEventListener('submit', openConnection)
elements['settings-button'].addEventListener('click', () => elements['settings-dialog'].showModal())
elements['close-settings'].addEventListener('click', () => elements['settings-dialog'].close())
elements['disconnect-button'].addEventListener('click', () => {
  state.client?.end(true)                         // 主动断开后清除客户端和密码引用。
  state.client = null
  showConnection('未连接', '已主动断开，可重新输入连接信息。', 'idle')
  showFreshness()
})
setInterval(showFreshness, 1_000)               // 超过 30 秒无遥测时明确提示数据过期。
if (ecsSite) {
  elements['settings-button'].hidden = true         // ECS 服务端持有 MQTT 密码，浏览器不再收集账号。
  elements['flow-broker'].textContent = 'ECS · MQTT + API'
  elements['flow-browser'].textContent = '当前网页 · 免密统一控制'
  elements['receipt-label'].textContent = '服务器接收的最近消息'
  elements['link-summary'].textContent = '正在读取板端 4G 实测数据'
  elements['message-list'].firstElementChild.textContent = 'ECS 接收的消息与去重结果显示在下方历史列表。'
  state.historyAPI = location.origin
  refreshHistory()
} else if (publicApiMode) {
  elements['settings-button'].textContent = '手动 WSS 调试 ↗'
  elements['flow-broker'].textContent = 'EMQX + 只读 API'
  elements['flow-browser'].textContent = '当前网页 · 免密自动刷新'
  elements['receipt-label'].textContent = '云端接收的最新消息'
  elements['link-summary'].textContent = '正在读取板端 4G 实测数据'
  elements['message-list'].firstElementChild.textContent = '免密只读模式：最新实测与历史由只读 API 自动刷新，无需输入密码。'
  elements['history-api-url'].value = publicApiUrl
  state.historyAPI = publicApiUrl
  showConnection('连接中', '正在读取只读 HTTPS 历史 API。', 'warn')
  refreshHistory()
} else if (location.hostname === '127.0.0.1' && location.port === '8899') {
  state.historyAPI = location.origin            // 本地服务与 ECS 转发预览都经同源地址读取历史。
  refreshHistory()
}
refreshAgentStatus()
setInterval(refreshHistory, 5_000)              // 每五秒读取已持久化的最新快照。

// --- 统一硬件控制面板（免密同源 /api/state & POST /api/control） ---
const ctrlEls = {
  pill: document.getElementById('ctrl-conn-pill'),
  status: document.getElementById('ctrl-status-line'),
  fan: document.getElementById('ctrl-fan-level'),
  led: document.getElementById('ctrl-led-out'),
  applyBtn: document.getElementById('ctrl-apply-btn'),
  autoBtn: document.getElementById('ctrl-auto-btn'),
  ecoOffBtn: document.getElementById('ctrl-eco-off-btn'),
  acState: document.getElementById('ctrl-ac-state'),
  acCoolBtn: document.getElementById('ctrl-ac-cool-btn'),
  acHeatBtn: document.getElementById('ctrl-ac-heat-btn'),
  acTemp: document.getElementById('ctrl-ac-temp'),
  acOnBtn: document.getElementById('ctrl-ac-on-btn'),
  acOffBtn: document.getElementById('ctrl-ac-off-btn'),
  lastCmd: document.getElementById('ctrl-last-cmd'),
}
const ctrlState = { device: null, busy: false, acMode: 'COOL', acModeDirty: false, apiBase: (import.meta.env.VITE_CONTROL_API_URL || '').trim().replace(/\/$/, '') }

function renderControlPanel(view) {
  const devices = Array.isArray(view?.devices) ? view.devices : []
  const dev = devices.find(d => !d.simulated) || devices[0] || null
  ctrlState.device = dev
  if (!dev) {
    ctrlEls.pill.textContent = '无设备'
    ctrlEls.pill.className = 'pill pill-idle'
    ctrlEls.status.textContent = '控制服务已连接，等待设备上线遥测。'
    ctrlEls.applyBtn.disabled = ctrlEls.autoBtn.disabled = ctrlEls.acOnBtn.disabled = ctrlEls.acOffBtn.disabled = true
    if (ctrlEls.acCoolBtn) ctrlEls.acCoolBtn.disabled = true
    if (ctrlEls.acHeatBtn) ctrlEls.acHeatBtn.disabled = true
    if (ctrlEls.acState) { ctrlEls.acState.textContent = '未上报'; ctrlEls.acState.className = 'pill pill-idle' }
    if (ctrlEls.ecoOffBtn) ctrlEls.ecoOffBtn.disabled = true
    renderLcdMirror(null)
    refreshEcoDiagnostics()
    return
  }
  const t = dev.telemetry || {}
  if (ecsSite && dev.telemetry && !dev.simulated) {
    showDeviceStatus(t, dev.last_received_at, true) // 正式流独立于兼容历史是否成功落库。
  }
  const online = Boolean(dev.can_control)
  ctrlEls.pill.textContent = dev.connection || (online ? 'ONLINE' : 'STALE')
  ctrlEls.pill.className = `pill ${online ? 'pill-live' : 'pill-warn'}`
  ctrlEls.status.textContent = `${dev.device_id} · 模式 ${t.mode || '—'} · 风扇 ${t.fan_out ? (t.fan_level ?? 1) + ' 档' : '关闭'} · 灯环 ${t.led_out ? '亮' : '灭'}`
  ctrlEls.applyBtn.disabled = ctrlEls.autoBtn.disabled = ctrlState.busy || !online
  if (ctrlEls.ecoOffBtn) ctrlEls.ecoOffBtn.disabled = ctrlState.busy || !online
  const acReady = Boolean(dev.ac_control_available)
  const acModeReady = Boolean(dev.ac_mode_available)
  ctrlEls.acOnBtn.disabled = ctrlEls.acOffBtn.disabled = ctrlState.busy || !online || !acReady
  if (ctrlEls.acCoolBtn) ctrlEls.acCoolBtn.disabled = ctrlState.busy || !online || !acModeReady
  if (ctrlEls.acHeatBtn) ctrlEls.acHeatBtn.disabled = ctrlState.busy || !online || !acModeReady
  if (!ctrlState.acModeDirty && (t.ac_mode === 'COOL' || t.ac_mode === 'HEAT')) ctrlState.acMode = t.ac_mode
  if (ctrlEls.acState) {
    if (t.ac_mode && t.ac_temp_c != null) {
      const modeZh = t.ac_mode === 'HEAT' ? '制热' : '制冷'
      ctrlEls.acState.textContent = t.ac_on ? `${modeZh} · ${t.ac_temp_c}°C` : `已关机（${modeZh} · ${t.ac_temp_c}°C）`
      ctrlEls.acState.className = `pill ${t.ac_on ? 'pill-live' : 'pill-idle'}`
    } else {
      ctrlEls.acState.textContent = acReady ? '已就绪' : '未上报'
      ctrlEls.acState.className = 'pill pill-idle'
    }
  }
  ctrlEls.acCoolBtn?.classList.toggle('active', ctrlState.acMode === 'COOL')
  ctrlEls.acHeatBtn?.classList.toggle('active', ctrlState.acMode === 'HEAT')
  if (!acReady && online) ctrlEls.status.textContent += '（当前固件未上报模拟空调能力）'
  renderLcdMirror(t)
  refreshEcoDiagnostics()

  // 当通过同源 ECS 控制服务访问时，把最新遥测同步到顶部实时卡片
  if (t.seq != null && (ecsSite || !publicApiMode)) {
    if (t.vision_valid && t.count != null) elements['people-count'].textContent = String(t.count)
    if (t.temp_valid && t.temp_c != null) elements['temperature-c'].textContent = Number(t.temp_c).toFixed(2)
    if (t.temp_valid && t.humidity_pct != null) elements['humidity-pct'].textContent = Number(t.humidity_pct).toFixed(2)
    if (t.ts) elements['last-updated'].textContent = new Date(t.ts * 1000).toLocaleTimeString('zh-CN', { hour12: false })
    elements['data-pill'].textContent = online ? '实时数据' : '数据过期'
    elements['data-pill'].className = `pill ${online ? 'pill-live' : 'pill-warn'}`
  }

  const latest = Array.isArray(view.commands) && view.commands[0]
  if (latest) {
    ctrlEls.lastCmd.textContent = `最近控制回执：${latest.command?.cmd_id?.slice(0, 8) || '—'} · 状态 ${latest.state || '—'}`
  }
}

async function refreshControlState() {
  if (!ctrlEls.pill) return
  if (publicApiMode && !ctrlState.apiBase && !ecsSite) {
    ctrlEls.pill.textContent = '只读页'
    ctrlEls.pill.className = 'pill pill-idle'
    ctrlEls.status.textContent = operatorUrl ? '当前为 GitHub Pages 只读看板，点击右上角入口进入统一免密控制页。' : '当前为只读看板（未配置控制后端地址）。'
    return
  }
  try {
    const res = await fetch(`${ctrlState.apiBase}/api/state`, { cache: 'no-store' })
    if (res.status === 401) {
      ctrlEls.pill.textContent = '需认证'
      ctrlEls.pill.className = 'pill pill-warn'
      ctrlEls.status.textContent = '控制服务未开启免密模式（请开启 allow_public_control 或先登录）。'
      return
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    renderControlPanel(await res.json())
  } catch {
    ctrlEls.pill.textContent = '未连接'
    ctrlEls.pill.className = 'pill pill-idle'
    ctrlEls.status.textContent = '暂未连接到控制服务，仅展示公开只读数据。'
  }
}

async function sendControlIntent(intent) {
  if (!ctrlState.device || ctrlState.busy) return
  const t = ctrlState.device.telemetry || {}
  ctrlState.busy = true
  renderControlPanel({ devices: [ctrlState.device], commands: [] })
  try {
    const res = await fetch(`${ctrlState.apiBase}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: ctrlState.device.device_id,
        observed: { boot_id: t.boot_id, control_epoch: t.control_epoch },
        intent,
      }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) {
      ctrlEls.lastCmd.textContent = `下发失败：${data.error || `HTTP ${res.status}`}`
    } else {
      ctrlEls.lastCmd.textContent = `已下发 ${data.command?.cmd_id?.slice(0, 8) || ''}，等待设备 ACK…`
      setTimeout(refreshControlState, 400)
      setTimeout(refreshControlState, 1200)
    }
  } catch (err) {
    ctrlEls.lastCmd.textContent = `请求异常：${err.message}`
  } finally {
    ctrlState.busy = false
    refreshControlState()
  }
}

if (ctrlEls.applyBtn) {
  ctrlEls.applyBtn.addEventListener('click', () => {
    const level = Number(ctrlEls.fan.value) || 0
    const led = Number(ctrlEls.led.value) ? 1 : 0
    sendControlIntent({ mode: 'REMOTE', fan_out: level > 0 ? 1 : 0, fan_level: level, led_out: led })
  })
  ctrlEls.autoBtn.addEventListener('click', () => {
    ctrlState.acModeDirty = false
    sendControlIntent({ mode: 'AUTO' })
  })
  ctrlEls.acOnBtn.addEventListener('click', () => {
    const temp = Math.min(30, Math.max(16, Number(ctrlEls.acTemp.value) || 26))
    const intent = ctrlState.device?.ac_mode_available ? { ac_temp_c: temp, ac_mode: ctrlState.acMode } : { ac_temp_c: temp }
    ctrlState.acModeDirty = false
    sendControlIntent(intent)
  })
  ctrlEls.acOffBtn.addEventListener('click', () => {
    ctrlState.acModeDirty = false
    sendControlIntent({ ac_temp_c: 0 })
  })
  ctrlEls.acCoolBtn?.addEventListener('click', () => {
    ctrlState.acMode = 'COOL'
    ctrlState.acModeDirty = true
    ctrlEls.acCoolBtn?.classList.add('active')
    ctrlEls.acHeatBtn?.classList.remove('active')
  })
  ctrlEls.acHeatBtn?.addEventListener('click', () => {
    ctrlState.acMode = 'HEAT'
    ctrlState.acModeDirty = true
    ctrlEls.acHeatBtn?.classList.add('active')
    ctrlEls.acCoolBtn?.classList.remove('active')
  })
  refreshControlState()
  setInterval(refreshControlState, 3_000)
  if (ecsSite || ctrlState.apiBase) {
    startOfflineEvents(ctrlState.apiBase)
    startUploadedDiagnostics(ctrlState.apiBase)
  }
}

// --- 控制台 UI 交互增强：链路弹窗、日志切换、硬件快捷按钮、SVG 趋势图 ---
const infoDialog = document.getElementById('system-info-dialog')
document.getElementById('system-info-btn')?.addEventListener('click', () => infoDialog?.showModal())
document.getElementById('close-system-info')?.addEventListener('click', () => infoDialog?.close())
infoDialog?.addEventListener('click', e => {
  if (e.target === infoDialog) infoDialog.close()
})

for (const tabBtn of document.querySelectorAll('[data-log-tab]')) {
  tabBtn.addEventListener('click', () => {
    const target = tabBtn.dataset.logTab
    for (const b of document.querySelectorAll('[data-log-tab]')) {
      b.classList.toggle('active', b === tabBtn)
    }
    const livePane = document.getElementById('log-pane-live')
    const histPane = document.getElementById('log-pane-history')
    if (livePane) livePane.hidden = target !== 'live'
    if (histPane) histPane.hidden = target !== 'history'
  })
}

// 风扇档位、灯环、空调温度步进器与底层表单控件双向同步
function syncControlPills() {
  const fanVal = ctrlEls.fan?.value ?? '0'
  for (const btn of document.querySelectorAll('[data-fan-val]')) {
    btn.classList.toggle('active', btn.dataset.fanVal === fanVal)
  }
  const ledVal = ctrlEls.led?.value ?? '0'
  for (const btn of document.querySelectorAll('[data-led-val]')) {
    btn.classList.toggle('active', btn.dataset.ledVal === ledVal)
  }
}

for (const btn of document.querySelectorAll('[data-fan-val]')) {
  btn.addEventListener('click', () => {
    if (ctrlEls.fan) ctrlEls.fan.value = btn.dataset.fanVal
    syncControlPills()
  })
}

for (const btn of document.querySelectorAll('[data-led-val]')) {
  btn.addEventListener('click', () => {
    if (ctrlEls.led) ctrlEls.led.value = btn.dataset.ledVal
    syncControlPills()
  })
}

document.getElementById('ac-temp-minus')?.addEventListener('click', () => {
  if (!ctrlEls.acTemp) return
  const next = Math.max(16, (Number(ctrlEls.acTemp.value) || 26) - 1)
  ctrlEls.acTemp.value = String(next)
})

document.getElementById('ac-temp-plus')?.addEventListener('click', () => {
  if (!ctrlEls.acTemp) return
  const next = Math.min(30, (Number(ctrlEls.acTemp.value) || 26) + 1)
  ctrlEls.acTemp.value = String(next)
})

// 趋势图渲染（基于历史样本绘制轻量 SVG 折线面积图）
const trendState = { metric: 'temp', samples: [] }
const trendMeta = {
  temp: { label: '温度', unit: '°C', extract: r => (r.temperature_c == null ? null : Number(r.temperature_c)) },
  humidity: { label: '湿度', unit: '%', extract: r => (r.humidity_pct == null ? null : Number(r.humidity_pct)) },
  light: {
    label: '光照',
    unit: '%',
    extract: r => (Number.isInteger(r.light_raw_u16) ? adcU16ToPct(r.light_raw_u16) : (r.light_lux == null ? null : Number(r.light_lux))),
  },
  people: { label: '人数', unit: '人', extract: r => (r.people_count == null ? null : Number(r.people_count)) },
}

function renderTrendChart() {
  const svg = document.getElementById('trend-svg')
  const emptyEl = document.getElementById('trend-empty')
  const summaryEl = document.getElementById('trend-summary')
  if (!svg || !emptyEl || !summaryEl) return

  const meta = trendMeta[trendState.metric] || trendMeta.temp
  const points = [...trendState.samples]
    .reverse()
    .map(r => ({ v: meta.extract(r), t: r.received_at }))
    .filter(p => p.v != null && Number.isFinite(p.v))

  if (points.length < 2) {
    svg.replaceChildren()
    emptyEl.hidden = false
    summaryEl.textContent = ''
    return
  }

  emptyEl.hidden = true
  const vals = points.map(p => p.v)
  const rawMin = Math.min(...vals)
  const rawMax = Math.max(...vals)
  let minVal = rawMin
  let maxVal = rawMax
  if (trendState.metric === 'people') {
    minVal = 0
    maxVal = Math.max(5, Math.ceil(rawMax * 1.25))
  } else if (rawMax - rawMin < (trendState.metric === 'light' ? 5 : 1)) {
    const pad = trendState.metric === 'light' ? 5 : 0.8
    const center = (rawMin + rawMax) / 2
    minVal = trendState.metric === 'temp' ? center - pad : Math.max(0, center - pad)
    maxVal = center + pad
  }
  const span = maxVal - minVal || 1
  const padX = 48
  const padY = 20
  const W = 640
  const H = 180

  const coords = points.map((p, idx) => {
    const x = padX + (idx / (points.length - 1)) * (W - padX - 16)
    const y = H - padY - ((p.v - minVal) / span) * (H - padY * 2)
    return [Number(x.toFixed(1)), Number(y.toFixed(1))]
  })

  const lineD = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`).join(' ')
  const areaD = `${lineD} L${coords[coords.length - 1][0]},${H - padY} L${coords[0][0]},${H - padY} Z`

  const ns = 'http://www.w3.org/2000/svg'
  const defs = document.createElementNS(ns, 'defs')
  const grad = document.createElementNS(ns, 'linearGradient')
  grad.id = 'trendGrad'
  grad.setAttribute('x1', '0')
  grad.setAttribute('y1', '0')
  grad.setAttribute('x2', '0')
  grad.setAttribute('y2', '1')
  const s1 = document.createElementNS(ns, 'stop')
  s1.setAttribute('offset', '0%')
  s1.setAttribute('stop-color', '#059669')
  s1.setAttribute('stop-opacity', '0.28')
  const s2 = document.createElementNS(ns, 'stop')
  s2.setAttribute('offset', '100%')
  s2.setAttribute('stop-color', '#0284c7')
  s2.setAttribute('stop-opacity', '0.02')
  grad.append(s1, s2)
  defs.append(grad)

  const gridGroup = document.createElementNS(ns, 'g')
  const fmtTick = v => (trendState.metric === 'people' ? String(Math.round(v)) : trendState.metric === 'light' ? String(Math.round(v)) : v.toFixed(1))
  for (const frac of [0, 0.5, 1]) {
    const gy = Number((H - padY - frac * (H - padY * 2)).toFixed(1))
    const gl = document.createElementNS(ns, 'line')
    gl.setAttribute('x1', String(padX))
    gl.setAttribute('x2', String(W - 16))
    gl.setAttribute('y1', String(gy))
    gl.setAttribute('y2', String(gy))
    gl.setAttribute('stroke', 'rgba(15, 23, 42, 0.08)')
    gl.setAttribute('stroke-width', '1')
    gl.setAttribute('stroke-dasharray', frac === 0 ? '' : '3 4')
    const gt = document.createElementNS(ns, 'text')
    gt.setAttribute('x', String(padX - 6))
    gt.setAttribute('y', String(gy + 4))
    gt.setAttribute('text-anchor', 'end')
    gt.setAttribute('fill', '#64748b')
    gt.setAttribute('font-size', '11')
    gt.setAttribute('font-family', 'JetBrains Mono, Consolas, monospace')
    gt.textContent = fmtTick(minVal + frac * span)
    gridGroup.append(gl, gt)
  }

  const area = document.createElementNS(ns, 'path')
  area.setAttribute('d', areaD)
  area.setAttribute('fill', 'url(#trendGrad)')

  const line = document.createElementNS(ns, 'path')
  line.setAttribute('d', lineD)
  line.setAttribute('fill', 'none')
  line.setAttribute('stroke', '#059669')
  line.setAttribute('stroke-width', '2.4')
  line.setAttribute('stroke-linecap', 'round')
  line.setAttribute('stroke-linejoin', 'round')

  const last = coords[coords.length - 1]
  const lastVal = vals[vals.length - 1]
  const dot = document.createElementNS(ns, 'circle')
  dot.setAttribute('cx', String(last[0]))
  dot.setAttribute('cy', String(last[1]))
  dot.setAttribute('r', '4.5')
  dot.setAttribute('fill', '#059669')
  dot.setAttribute('stroke', '#ffffff')
  dot.setAttribute('stroke-width', '2')

  const valTag = document.createElementNS(ns, 'text')
  valTag.setAttribute('x', String(Math.min(W - 18, last[0] - 8)))
  valTag.setAttribute('y', String(Math.max(14, last[1] - 10)))
  valTag.setAttribute('text-anchor', 'end')
  valTag.setAttribute('fill', '#047857')
  valTag.setAttribute('font-size', '11')
  valTag.setAttribute('font-weight', '600')
  valTag.setAttribute('font-family', 'JetBrains Mono, Consolas, monospace')
  valTag.textContent = `${fmtTick(lastVal)}${meta.unit}`

  svg.replaceChildren(defs, gridGroup, area, line, dot, valTag)

  // 叠加固件同频节能门限参考线（仅当门限落在当前可见刻度区间内时绘制）
  const thresholds = TREND_THRESHOLDS[trendState.metric] || []
  for (const th of thresholds) {
    if (th.value < minVal || th.value > maxVal) continue
    const y = Number((H - padY - ((th.value - minVal) / span) * (H - padY * 2)).toFixed(1))
    const refLine = document.createElementNS(ns, 'line')
    refLine.setAttribute('x1', String(padX))
    refLine.setAttribute('x2', String(W - 16))
    refLine.setAttribute('y1', String(y))
    refLine.setAttribute('y2', String(y))
    refLine.setAttribute('stroke', th.color)
    refLine.setAttribute('stroke-width', '1')
    refLine.setAttribute('stroke-dasharray', '4 4')
    refLine.setAttribute('opacity', '0.7')

    const refText = document.createElementNS(ns, 'text')
    refText.setAttribute('x', String(W - 18))
    refText.setAttribute('y', String(Math.max(12, y - 5)))
    refText.setAttribute('text-anchor', 'end')
    refText.setAttribute('fill', th.color)
    refText.setAttribute('font-size', '11')
    refText.setAttribute('font-family', 'JetBrains Mono, Consolas, monospace')
    refText.textContent = th.label
    svg.append(refLine, refText)
  }

  const avg = (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1)
  const ecoSum = summarizeEcoHistory(trendState.samples)
  const ecoText = ecoSum
    ? ` ｜ 无人待机 ${ecoSum.unoccupiedCount}/${ecoSum.total} 条 · 自然光达标(≥300lx) ${ecoSum.daylightCount}/${ecoSum.total} 条`
    : ''
  summaryEl.textContent = `${meta.label} · 样本 ${points.length} 条 · 最低 ${rawMin}${meta.unit} · 最高 ${rawMax}${meta.unit} · 均值 ${avg}${meta.unit}${ecoText}`
}

function renderLcdMirror(t) {
  const modeEl = document.getElementById('lcd-badge-mode')
  const fanEl = document.getElementById('lcd-badge-fan')
  const ledEl = document.getElementById('lcd-badge-led')
  if (!modeEl || !fanEl || !ledEl) return
  if (!t) {
    modeEl.textContent = 'MODE: —'
    modeEl.className = 'lcd-badge'
    fanEl.textContent = 'FAN: —'
    ledEl.textContent = 'LED: —'
    return
  }
  const mode = t.mode || '—'
  modeEl.textContent = `MODE: ${mode}`
  modeEl.className = `lcd-badge ${mode === 'LOCAL_OFF' ? 'lcd-badge-error' : mode === 'AUTO' ? 'lcd-badge-live' : ''}`.trim()
  const fanLvl = t.fan_out ? (t.fan_level ?? 1) : 0
  fanEl.textContent = `F:${fanLvl}`
  fanEl.className = `lcd-badge ${fanLvl > 0 ? 'lcd-badge-live' : ''}`.trim()
  const ledState = t.led_out ? 1 : 0
  ledEl.textContent = `L:${ledState}`
  ledEl.className = `lcd-badge ${ledState ? 'lcd-badge-live' : ''}`.trim()
}

function refreshEcoDiagnostics(latestTelemetry = null) {
  const pill = document.getElementById('eco-status-pill')
  const detail = document.getElementById('eco-status-detail')
  if (!pill || !detail) return
  if (latestTelemetry) trendState.latestTelemetry = latestTelemetry
  const res = evaluateEcoStatus({
    telemetry: trendState.latestTelemetry || trendState.samples[0] || null,
    controlDevice: ctrlState.device,
  })
  pill.textContent = res.label
  pill.className = `pill pill-${res.tone}`
  detail.textContent = res.detail
}

ctrlEls.ecoOffBtn?.addEventListener('click', () => {
  if (ctrlEls.fan) ctrlEls.fan.value = '0'
  if (ctrlEls.led) ctrlEls.led.value = '0'
  syncControlPills()
  sendControlIntent({ mode: 'REMOTE', fan_out: 0, fan_level: 0, led_out: 0 })
})

function updateTrendSamples(historyRows) {
  if (!Array.isArray(historyRows)) return
  trendState.samples = historyRows.slice(0, 24)
  renderTrendChart()
  refreshEcoDiagnostics(trendState.samples[0] || null)
}

for (const btn of document.querySelectorAll('[data-trend-metric]')) {
  btn.addEventListener('click', () => {
    trendState.metric = btn.dataset.trendMetric || 'temp'
    for (const b of document.querySelectorAll('[data-trend-metric]')) {
      b.classList.toggle('active', b === btn)
    }
    renderTrendChart()
  })
}

// 首次访问启动页：点击“开启节能”后平滑进入控制页面
const gateEl = document.getElementById('gate')
const gateBtn = document.getElementById('gate-btn')
let isGated = Boolean(gateEl && gateBtn)
let onGateLeave = null
if (isGated) {
  document.body.classList.add('is-gated')
  document.body.style.overflow = 'hidden'
  gateBtn.focus()
  gateBtn.addEventListener('click', () => {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    isGated = false
    document.body.classList.remove('is-gated')
    gateEl.classList.add('is-leaving')
    document.body.style.overflow = ''
    onGateLeave?.()
    if (reduced) {
      gateEl.hidden = true
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      gateEl.hidden = true
    }
    gateEl.addEventListener('transitionend', finish, { once: true })
    setTimeout(finish, 760)
  })
}

// 滚动驱动景深进度 + 单向入场 + Bento 光斑微交互
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
const revealBlocks = document.querySelectorAll('.reveal-block')
let currentScrollP = 0
if (reduceMotion || typeof IntersectionObserver === 'undefined') {
  for (const el of revealBlocks) el.classList.add('is-visible')
} else {
  const io = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible')
          io.unobserve(entry.target)
        }
      }
    },
    { threshold: 0.05 }
  )
  for (const el of revealBlocks) io.observe(el)

  let scrollTick = false
  const updateScrollProgress = () => {
    scrollTick = false
    const maxScroll = Math.max(360, window.innerHeight * 0.65)
    currentScrollP = Math.min(1, Math.max(0, window.scrollY / maxScroll))
    document.documentElement.style.setProperty('--scroll-p', currentScrollP.toFixed(4))
  }
  window.addEventListener('scroll', () => {
    if (!scrollTick) {
      scrollTick = true
      requestAnimationFrame(updateScrollProgress)
    }
  }, { passive: true })
  updateScrollProgress()
}

for (const card of document.querySelectorAll('.reading')) {
  card.addEventListener('pointermove', e => {
    const rect = card.getBoundingClientRect()
    card.style.setProperty('--mx', `${e.clientX - rect.left}px`)
    card.style.setProperty('--my', `${e.clientY - rect.top}px`)
  })
}

// 3D 投影空间波场 Canvas（仅在启动页关闭、页面可见且画布在视口内时绘制，避免无效重绘）
const heroCanvas = document.getElementById('hero-canvas')
if (heroCanvas) {
  const ctx = heroCanvas.getContext('2d')
  let phase = 0
  let pointerTilt = 0
  let canvasInView = true
  let rafId = 0
  heroCanvas.addEventListener('pointermove', e => {
    const r = heroCanvas.getBoundingClientRect()
    pointerTilt = ((e.clientX - r.left) / r.width - 0.5) * 0.45
  })
  const renderFrame = () => {
    if (!ctx) return
    const w = heroCanvas.width
    const h = heroCanvas.height
    ctx.clearRect(0, 0, w, h)
    const rows = 14
    const cols = 22
    for (let r = 0; r < rows; r++) {
      const z = r / (rows - 1)
      const yBase = 68 + z * 195
      const alpha = 0.12 + (1 - z) * 0.45
      ctx.beginPath()
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1)
        const x = 24 + u * (w - 48)
        const wave = Math.sin(u * 5.2 + phase + r * 0.42 + currentScrollP * 3) * (10 + (1 - z) * 14)
        const tilt = (u - 0.5) * pointerTilt * 28
        const y = yBase + wave + tilt
        if (c === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.strokeStyle = r % 3 === 0 ? `rgba(5, 150, 105, ${alpha * 1.15})` : `rgba(2, 132, 199, ${alpha * 0.72})`
      ctx.lineWidth = r % 3 === 0 ? 1.8 : 1.1
      ctx.stroke()
    }
  }
  const canAnimate = () => !reduceMotion && !isGated && !document.hidden && canvasInView
  const drawField = () => {
    rafId = 0
    renderFrame()
    if (canAnimate()) {
      phase += 0.018
      rafId = requestAnimationFrame(drawField)
    }
  }
  const syncCanvasLoop = () => {
    if (canAnimate() && !rafId) {
      rafId = requestAnimationFrame(drawField)
    } else if (!canAnimate() && rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
  if (typeof IntersectionObserver !== 'undefined') {
    const canvasIo = new IntersectionObserver(entries => {
      canvasInView = Boolean(entries[0]?.isIntersecting)
      syncCanvasLoop()
    }, { threshold: 0.01 })
    canvasIo.observe(heroCanvas)
  }
  document.addEventListener('visibilitychange', syncCanvasLoop)
  onGateLeave = syncCanvasLoop
  renderFrame()
  syncCanvasLoop()
}
