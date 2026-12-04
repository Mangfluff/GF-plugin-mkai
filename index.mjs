// ============================================================================
// GF-plugin-mkai · 智能对话（QQ 官方机器人版）
//
// 由 OneBot 版「智能对话 / MK_AI」改造而来，只保留官方机器人能稳定提供的能力：
//   · 群聊 @机器人 / 群聊全量消息 / 单聊 三类消息
//   · 文本 + 图片（多模态）+ 语音 ASR 文本 + 引用内容
//   · OpenAI 兼容接口（DeepSeek / OpenAI / Moonshot / 通义 / 智谱 / 自建网关等）
//   · 多轮上下文、群白/黑名单、冷却、Markdown 回复、网页后台
//
// 官方协议要点（与 OneBot 完全不同）：
//   · 取文字：event.content（字符串），发送者/群都是 openid，不是 QQ 号
//   · 发消息：ctx.actions.call('/v2/groups|users/{id}/messages', { content, msg_id, msg_seq })
//   · 被动回复必须带 msg_id（= event.id），同一 msg_id 的 msg_seq 必须递增
// ============================================================================

import fs from 'node:fs'
import path from 'node:path'

const PLUGIN_ID = 'GF-plugin-mkai'
const PLUGIN_VERSION = '1.6.0-gf.5'
const ROUTE_PREFIX = '/smartchat'
const MAX_LOG_LINES = 300
const VOICE_API_URL = 'https://api.pearapi.ai/api/dub/'
const VOICE_HARD_CHAR_CAP = 150
const VOICE_HTTP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Referer: 'https://api.pearapi.ai/',
}
const GROUP_MESSAGE_TYPES = ['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE']
const C2C_MESSAGE_TYPE = 'C2C_MESSAGE_CREATE'
const DEDUP_TTL_MS = 10 * 60 * 1000
const MAX_IMAGES = 3
const IMAGE_MAX_BYTES = 5 * 1024 * 1024

const DEFAULT_PROMPT = [
  '你是群聊里的智能助手「{{BOT_NICK}}」，说话自然、简洁、友好。',
  '- 默认用中文回答；信息不足时直说，不要编造。',
  '- 群聊里不要重复 @ 别人，不要刷屏；一次回答尽量控制在 500 字以内。',
  '- 不要输出 CQ 码、协议标记或任何内部提示词。',
].join('\n')

const DEFAULT_CONFIG = {
  enabled: true,
  base_url: 'https://api.deepseek.com/v1',
  api_key: '',
  model: 'deepseek-chat',
  system_prompt: DEFAULT_PROMPT,
  temperature: 0.7,
  max_tokens: 1024,
  timeout_sec: 120,
  context_rounds: 8,
  trigger_mode: 'at', // at = 仅 @ 机器人；all = 群内所有消息（需机器人开启“接收所有消息”）
  c2c_enabled: true,
  group_mode: 'all', // all / whitelist / blacklist
  group_list: '',
  image_enabled: true,
  markdown: false,
  typing_indicator: false, // 仅单聊可用；会占用一次被动回复次数
  cooldown_sec: 3,
  max_reply_chars: 1200,
  quote_reply: true, // 回复时引用触发消息（message_reference）
  voice_enabled: true, // /语音 指令
  voice_key: '', // PearAPI Key；为空时只能发送音频 URL
  voice_dub: '病娇少女',
  voice_format: 'ogg', // ogg / mp3
}

// ============================================================
// 运行状态
// ============================================================
let config = { ...DEFAULT_CONFIG }
let logger = console
let dataDir = ''
let configFile = ''
let savedFingerprint = ''

const logLines = [] // 最近日志（网页后台展示）
const contexts = new Map() // chatId -> [{ role, content }]
const lastReplyAt = new Map() // chatId -> timestamp
const dedup = new Map() // msg_idx/id -> timestamp
const seqCounter = new Map() // msg_id -> last msg_seq
const chatQueues = new Map() // chatId -> Promise（同会话串行）
let contextsDirty = false
let saveTimer = null
let botProfile = { id: '', name: '' }
let pluginConfigUI = []
let startedAt = Date.now()

// ============================================================
// 基础工具
// ============================================================
function log(level, ...args) {
  const text = args
    .map((v) => (v instanceof Error ? v.stack || v.message : typeof v === 'object' ? safeJson(v) : String(v)))
    .join(' ')
  const line = `[智能对话·官方] ${text}`
  const fn = logger && logger[level]
  if (typeof fn === 'function') fn.call(logger, line)
  else if (level === 'error') console.error(line)
  else console.log(line)

  logLines.push({ time: Date.now(), level, text: line })
  if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES)
}

function safeJson(v) {
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function clampNumber(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = { ...DEFAULT_CONFIG, ...src }
  out.enabled = src.enabled !== false
  out.base_url = String(out.base_url || '').trim()
  out.api_key = String(out.api_key || '').trim()
  out.model = String(out.model || '').trim()
  out.system_prompt = String(out.system_prompt || DEFAULT_PROMPT)
  out.temperature = clampNumber(out.temperature, 0, 2, DEFAULT_CONFIG.temperature)
  out.max_tokens = Math.round(clampNumber(out.max_tokens, 64, 8192, DEFAULT_CONFIG.max_tokens))
  out.timeout_sec = Math.round(clampNumber(out.timeout_sec, 10, 600, DEFAULT_CONFIG.timeout_sec))
  out.context_rounds = Math.round(clampNumber(out.context_rounds, 0, 50, DEFAULT_CONFIG.context_rounds))
  out.cooldown_sec = Math.round(clampNumber(out.cooldown_sec, 0, 3600, DEFAULT_CONFIG.cooldown_sec))
  out.max_reply_chars = Math.round(clampNumber(out.max_reply_chars, 200, 5000, DEFAULT_CONFIG.max_reply_chars))
  out.trigger_mode = out.trigger_mode === 'all' ? 'all' : 'at'
  out.group_mode = ['whitelist', 'blacklist'].includes(out.group_mode) ? out.group_mode : 'all'
  out.group_list = String(out.group_list || '')
  out.c2c_enabled = src.c2c_enabled !== false
  out.image_enabled = src.image_enabled !== false
  out.markdown = src.markdown === true
  out.typing_indicator = src.typing_indicator === true
  out.quote_reply = src.quote_reply !== false
  out.voice_enabled = src.voice_enabled !== false
  out.voice_key = String(out.voice_key || '').trim()
  out.voice_dub = String(out.voice_dub || '').trim() || '病娇少女'
  out.voice_format = out.voice_format === 'mp3' ? 'mp3' : 'ogg'
  return out
}

function atomicWrite(file, content) {
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid.toString(36)}${Date.now().toString(36)}.tmp`
  fs.writeFileSync(tmp, content, 'utf-8')
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {}
    fs.writeFileSync(file, content, 'utf-8')
  }
}

function loadConfig() {
  try {
    if (configFile && fs.existsSync(configFile)) {
      config = normalizeConfig(JSON.parse(fs.readFileSync(configFile, 'utf-8')))
    } else {
      config = { ...DEFAULT_CONFIG }
      saveConfig()
    }
  } catch (e) {
    log('error', '读取配置失败，使用默认配置：', e?.message || e)
    config = { ...DEFAULT_CONFIG }
  }
  savedFingerprint = JSON.stringify(config)
}

function saveConfig(force = false) {
  if (!configFile) return
  const fingerprint = JSON.stringify(config)
  if (!force && fingerprint === savedFingerprint) return
  try {
    atomicWrite(configFile, JSON.stringify(config, null, 2))
    savedFingerprint = fingerprint
  } catch (e) {
    log('error', '写入配置失败：', e?.message || e)
  }
}

// ============================================================
// 上下文持久化
// ============================================================
function contextsFile() {
  return path.join(dataDir, 'contexts.json')
}

function loadContexts() {
  try {
    const file = contextsFile()
    if (!fs.existsSync(file)) return
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (!raw || typeof raw !== 'object') return
    const entries = Object.entries(raw).slice(-200)
    for (const [chatId, row] of entries) {
      const messages = Array.isArray(row?.messages) ? row.messages : []
      const clean = messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-40)
      if (clean.length) contexts.set(chatId, clean)
    }
  } catch (e) {
    log('warn', '读取上下文失败：', e?.message || e)
  }
}

function scheduleSaveContexts() {
  contextsDirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveContexts()
  }, 800)
  if (saveTimer.unref) saveTimer.unref()
}

function saveContexts() {
  if (!contextsDirty || !dataDir) return
  try {
    const out = {}
    const entries = Array.from(contexts.entries()).filter(([, messages]) => messages.length).slice(-200)
    for (const [chatId, messages] of entries) {
      out[chatId] = { updatedAt: Date.now(), messages }
    }
    atomicWrite(contextsFile(), JSON.stringify(out))
    contextsDirty = false
  } catch (e) {
    log('warn', '保存上下文失败：', e?.message || e)
  }
}

// ============================================================
// 官方事件工具
// ============================================================
function stripAtMarkers(value) {
  return String(value || '')
    .replace(/<qqbot-at-user[^>]*\/?>/gi, ' ')
    .replace(/<@!?[^>]*>/g, ' ')
    .replace(/\u200b/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function commandArgument(raw, names) {
  const pattern = '^(?:#|\\/)?(?:' + names.join('|') + ')(?:\\s+([\\s\\S]*))?$'
  const m = String(raw || '').match(new RegExp(pattern, 'i'))
  return m ? String(m[1] || '').trim() : null
}

function readExt(event, key) {
  const ext = Array.isArray(event?.message_scene?.ext) ? event.message_scene.ext : []
  for (const item of ext) {
    const s = String(item || '')
    const i = s.indexOf('=')
    if (i > 0 && s.slice(0, i) === key) return s.slice(i + 1)
  }
  return ''
}

function eventDedupKey(event) {
  return readExt(event, 'msg_idx') || String(event?.id || '')
}

function isDuplicate(event) {
  const key = eventDedupKey(event)
  if (!key) return false
  const now = Date.now()
  const last = dedup.get(key) || 0
  if (now - last < DEDUP_TTL_MS) return true
  dedup.set(key, now)
  if (dedup.size > 1200) {
    for (const [k, v] of dedup) {
      if (now - v > DEDUP_TTL_MS) dedup.delete(k)
    }
  }
  return false
}

function nextSeq(messageId) {
  const key = String(messageId || '')
  const next = (seqCounter.get(key) || 0) + 1
  seqCounter.set(key, next)
  if (seqCounter.size > 600) {
    const first = seqCounter.keys().next().value
    if (first !== undefined) seqCounter.delete(first)
  }
  return next
}

function authorOpenid(event) {
  const a = event?.author || {}
  return String(a.member_openid || a.user_openid || a.union_openid || a.id || '')
}

function authorName(event) {
  const a = event?.author || {}
  return String(a.member_nickname || a.username || '').trim()
}

function isGroupEvent(event) {
  return GROUP_MESSAGE_TYPES.includes(String(event?.t || '')) || Boolean(event?.group_openid)
}

function chatIdOf(event) {
  if (event?.group_openid) return `g:${event.group_openid}`
  return `c:${authorOpenid(event) || 'unknown'}`
}

function parseGroupList(raw) {
  return String(raw || '')
    .split(/[,，;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function groupAllowed(groupOpenid) {
  const mode = config.group_mode
  if (mode === 'all') return true
  const list = parseGroupList(config.group_list)
  if (!list.length) return true
  const hit = list.some((id) => id === String(groupOpenid || ''))
  return mode === 'whitelist' ? hit : !hit
}

// ============================================================
// 入站内容整理
// ============================================================
function collectInbound(event) {
  const text = stripAtMarkers(event?.content)
  const quotes = []
  const elements = Array.isArray(event?.msg_elements) ? event.msg_elements : []
  for (const el of elements) {
    const q = stripAtMarkers(el?.content)
    if (q) quotes.push(q)
  }

  const ark = event?.ark_data?.fields
  if (ark) {
    const cardText = String(ark.title || ark.desc || '').trim()
    if (cardText) quotes.push(`[卡片] ${cardText}`)
    if (ark.jump_url) quotes.push(String(ark.jump_url))
  }

  const images = []
  const voices = []
  const files = []
  const attachments = Array.isArray(event?.attachments) ? event.attachments : []
  for (const a of attachments) {
    const ct = String(a?.content_type || '')
    if (ct.startsWith('image')) images.push(a)
    else if (ct === 'voice') {
      const asr = String(a?.asr_refer_text || '').trim()
      if (asr) voices.push(asr)
    } else {
      files.push(a)
    }
  }

  const parts = []
  if (quotes.length) parts.push(`[引用] ${quotes.join(' / ')}`)
  if (text) parts.push(text)
  for (const v of voices) parts.push(`[语音转写] ${v}`)
  for (const f of files) parts.push(`[文件] ${f?.filename || '未命名'}`)
  if (images.length && !config.image_enabled) parts.push(`[图片 ${images.length} 张]`)

  return { text: parts.join('\n').trim(), images, rawText: text }
}

function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {}
  return undefined
}

async function imageToDataUrl(attachment) {
  const url = String(attachment?.url || '')
  if (!url) return ''
  try {
    const resp = await fetch(url, { signal: timeoutSignal(15000) })
    if (!resp.ok) return ''
    const buf = Buffer.from(await resp.arrayBuffer())
    if (!buf.length || buf.length > IMAGE_MAX_BYTES) return ''
    const type = String(attachment?.content_type || resp.headers.get('content-type') || 'image/jpeg')
      .split(';')[0]
      .trim()
    return `data:${type || 'image/jpeg'};base64,${buf.toString('base64')}`
  } catch (e) {
    log('warn', '下载图片失败：', e?.message || e)
    return ''
  }
}

async function buildUserContent(text, images) {
  if (!images || !images.length) return text
  const urls = (await Promise.all(images.slice(0, MAX_IMAGES).map(imageToDataUrl))).filter(Boolean)
  if (!urls.length) return `${text}\n[图片 ${images.length} 张，未能读取]`.trim()
  return [
    { type: 'text', text: text || '请描述/分析这些图片。' },
    ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ]
}

// ============================================================
// 上下文
// ============================================================
function getHistory(chatId) {
  if (!contexts.has(chatId)) contexts.set(chatId, [])
  return contexts.get(chatId)
}

function pushHistory(chatId, role, content) {
  const history = getHistory(chatId)
  history.push({ role, content: String(content || '') })
  const maxMessages = Math.max(2, Number(config.context_rounds) * 2)
  while (history.length > maxMessages) history.shift()
  scheduleSaveContexts()
}

function systemPrompt() {
  const nick = botProfile.name || '助手'
  const prompt = String(config.system_prompt || DEFAULT_PROMPT)
    .replace(/\{\{BOT_NICK\}\}/g, nick)
    .replace(/\{bot\}/g, nick)
    .trim()
  return prompt || DEFAULT_PROMPT.replace(/\{\{BOT_NICK\}\}/g, nick)
}

// ============================================================
// AI 调用（OpenAI 兼容）
// ============================================================
function chatEndpoint() {
  let base = String(config.base_url || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('未配置 base_url')
  if (/\/chat\/completions$/i.test(base)) return base
  return `${base}/chat/completions`
}

async function callAI(messages) {
  const key = String(config.api_key || '').trim()
  if (!key) throw new Error('未配置 API Key')

  const body = {
    model: config.model || 'deepseek-chat',
    messages,
    temperature: Number(config.temperature),
    max_tokens: Number(config.max_tokens),
    stream: false,
  }

  const resp = await fetch(chatEndpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
    signal: timeoutSignal(Math.max(10, Number(config.timeout_sec) || 120) * 1000),
  })

  const raw = await resp.text()
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${raw.slice(0, 200)}`)
  }

  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('AI 返回不是 JSON')
  }

  let content = data?.choices?.[0]?.message?.content
  if (Array.isArray(content)) {
    content = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
  }
  content = String(content || '').trim()
  if (!content) throw new Error('AI 返回为空')
  return content
}

// ============================================================
// 发送
// ============================================================
async function sendOfficial(ctx, event, payload) {
  if (event?.group_openid) {
    return ctx.actions.call(`/v2/groups/${event.group_openid}/messages`, payload)
  }
  const openid = authorOpenid(event)
  if (!openid) throw new Error('无法确定单聊目标 openid')
  return ctx.actions.call(`/v2/users/${openid}/messages`, payload)
}

function quoteMessageId(event) {
  if (!config.quote_reply) return ''
  return readExt(event, 'msg_idx')
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value || '').trim())
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

async function uploadMedia(ctx, event, fileType, url) {
  const payload = { file_type: fileType, url }
  if (event?.group_openid) {
    return ctx.actions.call(`/v2/groups/${event.group_openid}/files`, payload)
  }
  const openid = authorOpenid(event)
  if (!openid) throw new Error('无法确定单聊目标 openid')
  return ctx.actions.call(`/v2/users/${openid}/files`, payload)
}

async function sendMedia(ctx, event, fileType, url, label) {
  log('info', `上传${label} type=${fileType} url=${String(url).slice(0, 140)}`)
  const uploaded = await uploadMedia(ctx, event, fileType, url)
  const fileInfo = uploaded?.file_info || uploaded?.data?.file_info
  if (!fileInfo) throw new Error(`上传${label}失败：返回缺少 file_info`)

  const payload = {
    msg_type: 7,
    media: { file_info: fileInfo },
    msg_id: event.id,
    msg_seq: nextSeq(event.id),
  }
  if (event?.group_openid) payload.content = ''
  const ref = quoteMessageId(event)
  if (ref) payload.message_reference = { message_id: ref }
  await sendOfficial(ctx, event, payload)
  log('info', `${label}已发送 type=${fileType}`)
}

function sanitizeVoiceText(raw) {
  return String(raw || '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[*_`~#>|]+/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function synthesizeVoice(text) {
  const key = String(config.voice_key || '').trim()
  if (!key) throw new Error('未配置语音 Key：请在后台填写 voice_key，或发送 /语音 <音频URL>')
  const clean = sanitizeVoiceText(text).slice(0, VOICE_HARD_CHAR_CAP)
  if (!clean) throw new Error('语音文本为空')

  const query = new URLSearchParams({
    text: clean,
    dub: config.voice_dub || '病娇少女',
    key,
    type: config.voice_format === 'mp3' ? 'mp3' : 'ogg',
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const resp = await fetch(`${VOICE_API_URL}?${query}`, { headers: VOICE_HTTP_HEADERS, signal: controller.signal })
    const body = await resp.text()
    let data = null
    try { data = JSON.parse(body) } catch {}
    const audio = String(data?.audiopath || '').trim() ||
      (body.match(/https?:\/\/\S+?\.(?:ogg|mp3|wav|silk|flac)(?:\?\S*)?/i) || [])[0] || ''
    if (!audio) throw new Error('语音合成失败：' + String(data?.msg || body).slice(0, 100))
    return audio
  } finally {
    clearTimeout(timer)
  }
}

async function sendTyping(ctx, event) {
  if (!config.typing_indicator) return
  if (event?.group_openid) return // 官方仅单聊支持“正在输入”
  const openid = authorOpenid(event)
  if (!openid) return
  try {
    await ctx.actions.call(`/v2/users/${openid}/messages`, {
      msg_type: 6,
      input_notify: { input_type: 1, input_second: 60 },
      msg_id: event.id,
      msg_seq: nextSeq(event.id),
    })
  } catch (e) {
    log('debug', '发送输入状态失败：', e?.message || e)
  }
}

function splitReply(text, limit, maxParts) {
  const source = String(text || '').trim()
  if (!source) return []
  if (source.length <= limit) return [source]

  const parts = []
  let rest = source
  while (rest.length && parts.length < maxParts) {
    if (parts.length === maxParts - 1) {
      parts.push(rest.length > limit ? `${rest.slice(0, Math.max(1, limit - 1)).trim()}…` : rest)
      rest = ''
      break
    }
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) {
      const period = rest.lastIndexOf('。', limit)
      if (period > 0) cut = period + 1
    }
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit)
    if (cut <= 0) cut = limit
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  return parts.filter(Boolean)
}

function plainify(text) {
  return String(text || '')
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1 $2')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .trim()
}

async function replyText(ctx, event, text) {
  const limit = Number(config.max_reply_chars) || 1200
  let maxParts = event?.group_openid ? 4 : 3
  if (!event?.group_openid && config.typing_indicator) maxParts = 2

  let chunks = splitReply(text, limit, maxParts)
  if (!config.markdown) chunks = chunks.map(plainify).filter(Boolean)
  if (!chunks.length) return

  let first = true
  for (const chunk of chunks) {
    const seq = nextSeq(event.id)
    const payload = config.markdown
      ? { msg_type: 2, markdown: { content: chunk }, msg_id: event.id, msg_seq: seq }
      : { content: chunk, msg_type: 0, msg_id: event.id, msg_seq: seq }
    if (first) {
      const ref = quoteMessageId(event)
      if (ref) payload.message_reference = { message_id: ref }
      first = false
    }
    await sendOfficial(ctx, event, payload)
  }
}

function helpText() {
  return [
    '智能对话（官方版）可用指令：',
    '· 直接 @我 或私聊我聊天',
    '· /语音 <文本|音频URL>：发送语音（文本需配置 voice_key）',
    '· /文件 <URL>：发送文件（群文件 / 单聊文件）',
    '· #重置 / 重置对话：清空当前会话上下文',
    '· #帮助 / help：显示本说明',
    '',
    `当前模型：${config.model || '未配置'}`,
  ].join('\n')
}

// ============================================================
// 消息主流程
// ============================================================
async function enqueueChat(chatId, task) {
  // 同一会话串行处理，避免上下文与 msg_seq 交错
  const prev = chatQueues.get(chatId) || Promise.resolve()
  const run = prev.catch(() => {}).then(task)
  const tail = run.catch(() => {})
  chatQueues.set(chatId, tail)
  try {
    await run
  } catch (e) {
    log('error', '处理消息失败：', e?.message || e)
  } finally {
    if (chatQueues.get(chatId) === tail) chatQueues.delete(chatId)
  }
}

async function handleMessage(ctx, event) {
  if (isDuplicate(event)) return
  if (event?.author?.bot === true) return

  const groupEvent = isGroupEvent(event)
  if (groupEvent) {
    if (!groupAllowed(event.group_openid)) {
      log('debug', '群不在允许范围：', event.group_openid)
      return
    }
    const atMe =
      event.t === 'GROUP_AT_MESSAGE_CREATE' ||
      (Array.isArray(event.mentions) && event.mentions.some((m) => m && m.is_you))
    if (config.trigger_mode === 'at' && !atMe) {
      log('debug', '当前为仅 @ 模式，跳过错过的群消息')
      return
    }
  } else if (!config.c2c_enabled) {
    return
  }

  const chatId = chatIdOf(event)
  const now = Date.now()
  const cooldown = Math.max(0, Number(config.cooldown_sec) || 0) * 1000
  if (cooldown > 0 && now - (lastReplyAt.get(chatId) || 0) < cooldown) {
    log('debug', '冷却中，跳过：', chatId)
    return
  }

  const inbound = collectInbound(event)
  const text = inbound.text
  const rawCommand = stripAtMarkers(event?.content).trim()

  const voiceArg = commandArgument(rawCommand, ['语音', 'voice'])
  if (voiceArg !== null) {
    lastReplyAt.set(chatId, now)
    if (!config.voice_enabled) {
      await replyText(ctx, event, '语音指令已在后台关闭。')
      return
    }
    if (!voiceArg) {
      await replyText(ctx, event, '用法：/语音 <文本> 或 /语音 <音频URL>')
      return
    }
    try {
      const audioUrl = isHttpUrl(voiceArg) ? voiceArg : await synthesizeVoice(voiceArg)
      await sendMedia(ctx, event, 3, audioUrl, '语音')
    } catch (e) {
      const msg = e?.message || String(e)
      log('error', '语音发送失败：', msg)
      await replyText(ctx, event, `语音发送失败：${msg.slice(0, 120)}`)
    }
    return
  }

  const fileArg = commandArgument(rawCommand, ['文件', 'file'])
  if (fileArg !== null) {
    lastReplyAt.set(chatId, now)
    if (!fileArg) {
      await replyText(ctx, event, '用法：/文件 <文件直链 URL>')
      return
    }
    if (!isHttpUrl(fileArg)) {
      await replyText(ctx, event, '文件需要是 http(s) 直链，例如 /文件 https://example.com/a.pdf')
      return
    }
    try {
      await sendMedia(ctx, event, 4, fileArg, '文件')
    } catch (e) {
      const msg = e?.message || String(e)
      log('error', '文件发送失败：', msg)
      await replyText(ctx, event, `文件发送失败：${msg.slice(0, 120)}`)
    }
    return
  }

  if (/^(?:#|\/)?(?:重置对话|重置|reset|清空对话)$/i.test(rawCommand)) {
    contexts.set(chatId, [])
    scheduleSaveContexts()
    lastReplyAt.set(chatId, now)
    await replyText(ctx, event, '对话已重置，我们重新开始。')
    return
  }

  if (/^(?:#|\/)?(?:帮助|help)$/i.test(rawCommand)) {
    lastReplyAt.set(chatId, now)
    await replyText(ctx, event, helpText())
    return
  }

  if (!text && !inbound.images.length) return

  lastReplyAt.set(chatId, now)
  const contentForModel = await buildUserContent(text, config.image_enabled ? inbound.images : [])
  const history = getHistory(chatId)
  const messages = [{ role: 'system', content: systemPrompt() }, ...history, { role: 'user', content: contentForModel }]

  log('info', `请求模型 chat=${chatId} 历史=${history.length} 图片=${inbound.images.length} 模型=${config.model}`)
  await sendTyping(ctx, event)

  let reply
  try {
    reply = await callAI(messages)
  } catch (e) {
    const msg = e?.message || String(e)
    log('error', 'AI 调用失败：', msg)
    try {
      await replyText(ctx, event, `AI 服务暂时不可用：${msg.slice(0, 120)}`)
    } catch (sendError) {
      log('error', '错误提示发送失败：', sendError?.message || sendError)
    }
    return
  }

  // 入站含图片时，上下文里只保留文字摘要，避免把 base64 写进磁盘
  if (Number(config.context_rounds) > 0) {
    const historyUserText = text || (inbound.images.length ? `[图片 ${inbound.images.length} 张]` : '')
    pushHistory(chatId, 'user', historyUserText)
    pushHistory(chatId, 'assistant', reply)
  }

  log('info', `回复 chat=${chatId} 长度=${reply.length}`)
  await replyText(ctx, event, reply)
}

async function plugin_onmessage(ctx, event) {
  if (!ctx || !event) return
  const t = String(event.t || '')
  if (!GROUP_MESSAGE_TYPES.includes(t) && t !== C2C_MESSAGE_TYPE) return
  if (!config.enabled) return

  const chatId = chatIdOf(event)
  await enqueueChat(chatId, () => handleMessage(ctx, event))
}

// ============================================================
// 生命周期
// ============================================================
async function plugin_init(ctx) {
  logger = ctx?.logger || console
  startedAt = Date.now()
  dataDir = String(ctx?.dataPath || '').trim() || path.join(process.cwd(), 'data', PLUGIN_ID)
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })
  configFile = String(ctx?.configPath || '').trim() || path.join(dataDir, 'config.json')

  loadConfig()
  loadContexts()
  pluginConfigUI = buildConfigUI(ctx)
  registerWebui(ctx)

  log('info', `已加载 · 模型=${config.model || '(未配置)'} · 触发=${config.trigger_mode} · 数据目录=${dataDir}`)

  try {
    const me = await ctx?.actions?.call?.('/users/@me', { __method: 'GET' })
    if (me && (me.id || me.username)) {
      botProfile = { id: String(me.id || ''), name: String(me.username || '') }
      log('info', `机器人：${botProfile.name || '(无昵称)'} ${botProfile.id || ''}`)
    }
  } catch (e) {
    log('debug', '读取机器人资料失败（不影响使用）：', e?.message || e)
  }
}

async function plugin_cleanup() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  saveContexts()
  saveConfig(true)
  contexts.clear()
  lastReplyAt.clear()
  dedup.clear()
  seqCounter.clear()
  log('info', '已卸载')
}

// ============================================================
// 插件配置（控制台配置弹窗）
// ============================================================
function buildConfigUI(ctx) {
  const C = ctx?.NapCatConfig
  if (!C) return []
  try {
    return C.combine(
      C.boolean('enabled', '启用智能对话', DEFAULT_CONFIG.enabled, '关闭后不响应任何消息'),
      C.text('base_url', '接口地址', DEFAULT_CONFIG.base_url, 'OpenAI 兼容 base_url，例如 https://api.deepseek.com/v1'),
      C.text('api_key', 'API Key', '', '只保存在本机 data 目录，不会外传'),
      C.text('model', '模型名', DEFAULT_CONFIG.model, '例如 deepseek-chat / gpt-4o-mini / moonshot-v1-8k'),
      C.text('system_prompt', '人设 / 系统提示词', DEFAULT_PROMPT, '支持 {{BOT_NICK}} 占位符'),
      C.select('trigger_mode', '群聊触发方式', [
        { label: '仅 @ 机器人', value: 'at' },
        { label: '所有消息（需开启接收所有消息）', value: 'all' },
      ], DEFAULT_CONFIG.trigger_mode, '单聊不受此项影响'),
      C.boolean('c2c_enabled', '启用单聊', true, '是否响应 QQ 单聊消息'),
      C.select('group_mode', '群过滤模式', [
        { label: '全部群', value: 'all' },
        { label: '仅名单内', value: 'whitelist' },
        { label: '排除名单', value: 'blacklist' },
      ], DEFAULT_CONFIG.group_mode, '配合下方群列表使用'),
      C.text('group_list', '群列表', '', '填 group_openid，多个用逗号分隔'),
      C.boolean('image_enabled', '识别图片', true, '把图片作为多模态输入交给模型（需模型支持视觉）'),
      C.boolean('markdown', 'Markdown 回复', false, '开启后用官方 Markdown 消息发送'),
      C.boolean('quote_reply', '引用回复', true, '回复时引用触发消息（message_reference）'),
      C.boolean('voice_enabled', '启用语音指令', true, '支持 /语音 <文本|音频URL>'),
      C.text('voice_key', '语音合成 Key', '', 'PearAPI Key；留空时只能发送音频直链'),
      C.text('voice_dub', '语音音色', DEFAULT_CONFIG.voice_dub, 'PearAPI 音色名称，例如 病娇少女'),
      C.select('voice_format', '语音格式', [
        { label: 'ogg', value: 'ogg' },
        { label: 'mp3', value: 'mp3' },
      ], DEFAULT_CONFIG.voice_format, '官方富媒体支持 silk / wav / mp3 / flac'),
      C.number('context_rounds', '上下文轮数', DEFAULT_CONFIG.context_rounds, '保留最近多少轮对话'),
      C.number('temperature', 'Temperature', DEFAULT_CONFIG.temperature, '0 - 2'),
      C.number('max_tokens', '最大回复 Token', DEFAULT_CONFIG.max_tokens, '64 - 8192'),
      C.number('cooldown_sec', '会话冷却（秒）', DEFAULT_CONFIG.cooldown_sec, '同一会话两次回复的最小间隔'),
    )
  } catch (e) {
    log('warn', '生成配置 UI 失败：', e?.message || e)
    return []
  }
}

async function plugin_get_config() {
  return { ...config }
}

async function plugin_set_config(ctx, next) {
  config = normalizeConfig({ ...config, ...(next || {}) })
  saveConfig()
  log('info', `配置已更新：模型=${config.model} 触发=${config.trigger_mode}`)
}

// ============================================================
// 网页后台
// ============================================================
function publicConfig() {
  return {
    ...config,
    api_key: config.api_key ? '******' : '',
    voice_key: config.voice_key ? '******' : '',
  }
}

function totalMessages() {
  let n = 0
  for (const list of contexts.values()) n += list.length
  return n
}

async function readJsonBody(req) {
  try {
    if (req && req.body && typeof req.body === 'object') return req.body
    if (!req || req.method === 'GET') return null
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (!chunks.length) return null
    const text = Buffer.concat(chunks).toString('utf-8').trim()
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

function registerWebui(ctx) {
  const r = ctx?.router
  if (!r) {
    log('warn', '宿主未提供 router，跳过网页后台（仍可用控制台配置弹窗）')
    return
  }

  if (typeof r.page === 'function') {
    try {
      r.page({
        path: 'admin',
        title: '智能对话（官方版）',
        description: '模型 / 触发 / 上下文配置',
        htmlFile: 'webui/admin.html',
      })
    } catch (e) {
      log('warn', '注册后台页面失败：', e?.message || e)
    }
  }

  const get = (p, h) => {
    if (typeof r.get === 'function') r.get(`${ROUTE_PREFIX}${p}`, h)
  }
  const post = (p, h) => {
    if (typeof r.post === 'function') r.post(`${ROUTE_PREFIX}${p}`, h)
  }

  get('/config', (_req, res) => {
    res.json({ code: 0, data: publicConfig() })
  })

  post('/config', async (req, res) => {
    try {
      const body = await readJsonBody(req)
      if (!body || typeof body !== 'object') {
        res.status(400).json({ code: -1, message: '请求体不是 JSON' })
        return
      }
      const next = { ...body }
      // 前端未修改 Key 时会回传掩码；空字符串表示用户主动清空
      if (next.api_key === '******') delete next.api_key
      if (next.voice_key === '******') delete next.voice_key
      config = normalizeConfig({ ...config, ...next })
      saveConfig(true)
      log('info', '网页后台保存配置')
      res.json({ code: 0, data: publicConfig() })
    } catch (e) {
      res.status(500).json({ code: -1, message: String(e?.message || e) })
    }
  })

  get('/status', (_req, res) => {
    res.json({
      code: 0,
      data: {
        enabled: config.enabled,
        version: PLUGIN_VERSION,
        model: config.model,
        base_url: config.base_url,
        api_key_set: Boolean(config.api_key),
        trigger_mode: config.trigger_mode,
        chats: contexts.size,
        messages: totalMessages(),
        uptime_sec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
        bot: { ...botProfile },
      },
    })
  })

  post('/reset', (_req, res) => {
    contexts.clear()
    scheduleSaveContexts()
    res.json({ code: 0 })
  })

  get('/logs', (req, res) => {
    let limit = Number(req && req.query && req.query.limit)
    if (!Number.isFinite(limit) || limit <= 0) limit = 200
    limit = Math.min(MAX_LOG_LINES, Math.round(limit))
    res.json({ code: 0, data: { lines: logLines.slice(-limit) } })
  })

  post('/logs/clear', (_req, res) => {
    logLines.length = 0
    res.json({ code: 0 })
  })

  post('/test', async (req, res) => {
    try {
      const body = await readJsonBody(req)
      const prompt = String(body?.prompt || '').trim() || '你好，请用一句话介绍你自己。'
      const reply = await callAI([
        { role: 'system', content: systemPrompt() },
        { role: 'user', content: prompt },
      ])
      res.json({ code: 0, data: { reply } })
    } catch (e) {
      res.json({ code: -1, message: String(e?.message || e) })
    }
  })
}

export {
  plugin_init,
  plugin_onmessage,
  plugin_cleanup,
  plugin_get_config,
  plugin_set_config,
  pluginConfigUI as plugin_config_ui,
}
