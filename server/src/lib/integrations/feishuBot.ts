// 飞书自建机器人桥接（对齐 Codex bot 的常驻入口语义：@ 触发、按聊天隔离会话、审批/选择/结果回传原聊天）。
// 设计红线：
// 1. 默认关闭；未配置 feishu_bot.enabled=true 时本模块不加载 SDK、不建连接、不改任何主链路行为。
// 2. 不另造 agent 内核：收到消息后经本机 /api/chat/start 复用 aivoice 现有 agent 循环、工具、CU 与 cuOutcomeGate 证据闸门。
// 3. 飞书长连接要求 handler 3 秒内返回不抛异常：事件回调只入队并立即 Ack，任务异步执行；卡片回调只做本机快调用并立刻返回。
// 4. 会话与去重状态只落本机 dataDir（用户数据不入库）。

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { loadConfig, saveConfig, type ConfigStore } from '../../config.js'
import { extractUploadTextAsync } from '../tools/extract.js'

export interface FeishuBotConfig {
  enabled?: boolean
  /** ws=飞书官方长连接（本地免公网 IP，推荐）；webhook=HTTP 回调（需公网 HTTPS） */
  mode?: 'ws' | 'webhook'
  app_id?: string
  app_secret?: string
  /** webhook 模式必填，用于验签与可选加密 */
  encrypt_key?: string
  /** 留空放行所有；非空则只处理名单内的 chat_id */
  allow_chats?: string[]
  /** 留空放行所有；非空则只处理名单内的 open_id */
  allow_users?: string[]
  /** 绑定工作区路径（决定技能清单与文件工具范围），留空则不绑定 */
  ws_id?: string
  /** 群聊是否必须 @ 机器人，默认 true */
  group_require_mention?: boolean
  /** 单条回复最大字符数，超长自动分片，默认 3000 */
  max_reply_chars?: number
}

export interface FeishuBotStatus {
  enabled: boolean
  mode: 'ws' | 'webhook'
  running: boolean
  sdk_loaded: boolean
  last_error: string
  sessions: number
  busy: number
  pending_choices: number
  setup_hint: string
}

const SETUP_HINT = '飞书开放平台建企业自建应用 → 开启机器人能力 → 权限加 im:message:readonly、im:resource → 事件订阅 im.message.receive_v1（选「长连接」）→ 回调配置加 card.action.trigger（选「长连接」）→ 在设置页「飞书 BOT」或 ios/config.json 填 feishu_bot { enabled:true, app_id, app_secret } → 重启服务。'
const DEDUP_MAX = 500
const SYS_CMD_RE = /^\/(new|status|help|stop)\b/i
const HISTORY_MAX_MESSAGES = 24
const HISTORY_ENTRY_MAX_CHARS = 6000
const HISTORY_MAX_CONVS = 100
const CARD_TEXT_LIMIT = 24000
const MEDIA_MAX_BYTES = 20 * 1024 * 1024
const IMAGE_MAX_BYTES = 8 * 1024 * 1024
const CARDS_MAX = 200

export interface ParsedFeishuMessage {
  kind: 'text' | 'post' | 'image' | 'file' | 'audio' | 'other'
  text: string
  imageKeys: string[]
  fileKey: string
  fileName: string
}

export interface CardActionInfo {
  chatId: string
  messageId: string
  operatorOpenId: string
  value: Record<string, any>
}

interface CardMeta {
  kind: 'confirm' | 'choice'
  card: any
  chatId: string
  ts: number
  resolved: boolean
}

let runtime: {
  client: any
  wsClient: any
  port: number
  dataDir: string
  cfg: FeishuBotConfig
  seen: Set<string>
  seenOrder: string[]
  convMap: Map<string, string>
  busy: Set<string>
  last_error: string
  histories: Map<string, any[]>
  pendingChoice: Map<string, { id: string; convId: string; allowCustom: boolean; ts: number }>
  cards: Map<string, CardMeta>
} | null = null

/** 每个飞书 chat 映射到独立 aivoice 会话，避免群与私聊、群与群之间串上下文 */
export function feishuConvId(chatId: string): string {
  return 'feishu_' + createHash('sha256').update(String(chatId || '')).digest('hex').slice(0, 24)
}

/** 解析飞书 message.content（JSON 字符串 {text}），并去掉 @ 提及占位符 */
export function parseFeishuText(content: string, mentions?: any[]): string {
  let text = ''
  try {
    const obj = JSON.parse(String(content || ''))
    text = String(obj?.text || '')
  } catch {
    text = String(content || '')
  }
  for (const m of mentions || []) {
    const key = String(m?.key || '')
    if (key) text = text.split(key).join('')
  }
  return text.replace(/@_user_\d+/g, '').trim()
}

/** 解析任意消息类型（text/post/image/file/audio）为统一结构：文本 + 图片 key 列表 + 文件 key */
export function parseFeishuMessage(msg: any): ParsedFeishuMessage {
  const type = String(msg?.message_type || 'text')
  const raw = String(msg?.content || '')
  const mentions = Array.isArray(msg?.mentions) ? msg.mentions : []
  const empty: ParsedFeishuMessage = { kind: 'other', text: '', imageKeys: [], fileKey: '', fileName: '' }
  if (type === 'text') {
    return { kind: 'text', text: parseFeishuText(raw, mentions), imageKeys: [], fileKey: '', fileName: '' }
  }
  if (type === 'image') {
    let key = ''
    try { key = String(JSON.parse(raw)?.image_key || '') } catch { /* ignore */ }
    return { kind: 'image', text: '', imageKeys: key ? [key] : [], fileKey: '', fileName: '' }
  }
  if (type === 'file') {
    let key = ''
    let name = 'file'
    try {
      const o = JSON.parse(raw)
      key = String(o?.file_key || '')
      name = String(o?.file_name || 'file')
    } catch { /* ignore */ }
    return { kind: 'file', text: '', imageKeys: [], fileKey: key, fileName: name }
  }
  if (type === 'audio' || type === 'media') {
    let key = ''
    try { key = String(JSON.parse(raw)?.file_key || '') } catch { /* ignore */ }
    return { kind: 'audio', text: '', imageKeys: [], fileKey: key, fileName: type === 'audio' ? 'voice.opus' : 'media.bin' }
  }
  if (type === 'post') {
    let obj: any = null
    try { obj = JSON.parse(raw) } catch { /* ignore */ }
    if (!obj || typeof obj !== 'object') return { ...empty, kind: 'post' }
    const body: any = obj?.content ? obj : (obj?.zh_cn || obj?.en_us || obj?.ja_jp || Object.values(obj)[0]) || {}
    const lines: string[] = []
    const imageKeys: string[] = []
    const title = String(body?.title || '').trim()
    if (title) lines.push(title)
    const rows = Array.isArray(body?.content) ? body.content : []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      let line = ''
      for (const seg of row) {
        if (!seg || typeof seg !== 'object') continue
        const tag = String(seg.tag || '')
        if (tag === 'text' || tag === 'a' || tag === 'code_block' || tag === 'md') line += String(seg.text || '')
        else if (tag === 'at') line += `@${String(seg.user_name || seg.user_id || '')}`
        else if (tag === 'img') {
          const k = String(seg.image_key || '')
          if (k) imageKeys.push(k)
        }
      }
      if (line.trim()) lines.push(line.trim())
    }
    let text = lines.join('\n')
    for (const m of mentions) {
      const key = String(m?.key || '')
      if (key) text = text.split(key).join('')
    }
    return { kind: 'post', text: text.replace(/@_user_\d+/g, '').trim(), imageKeys, fileKey: '', fileName: '' }
  }
  return empty
}

/** 判断是否应该处理这条事件；白名单、发送者、群聊 @ 要求都在这里收口 */
export function shouldHandleFeishuEvent(ev: any, cfg: FeishuBotConfig): boolean {
  if (!ev || !cfg || cfg.enabled !== true) return false
  const msg = ev?.message || {}
  const sender = ev?.sender || {}
  if (sender.sender_type && sender.sender_type !== 'user') return false
  const chatId = String(msg.chat_id || '')
  if (!chatId) return false
  const allows = Array.isArray(cfg.allow_chats) ? cfg.allow_chats.filter(Boolean) : []
  if (allows.length && !allows.includes(chatId)) return false
  const users = Array.isArray(cfg.allow_users) ? cfg.allow_users.filter(Boolean) : []
  if (users.length && !users.includes(String(sender?.sender_id?.open_id || ''))) return false
  const chatType = String(msg.chat_type || '')
  if (chatType === 'group' && cfg.group_require_mention !== false) {
    const mentions = Array.isArray(msg.mentions) ? msg.mentions : []
    if (!mentions.length) return false
  }
  return true
}

/** 超长回复分片，避免飞书单条消息长度限制 */
export function splitFeishuReply(text: string, maxChars = 3000): string[] {
  const limit = Math.max(200, Math.min(8000, Math.trunc(maxChars) || 3000))
  const s = String(text || '').trim()
  if (!s) return []
  if (s.length <= limit) return [s]
  const parts: string[] = []
  let rest = s
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.6) cut = limit
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts
}

/* ---------------- 卡片构造（统一 Card JSON 2.0，patch 前后版本一致） ---------------- */

function plainText(content: string) {
  return { tag: 'plain_text', content: String(content || '') }
}

function md(content: string) {
  return { tag: 'markdown', content: String(content || '') }
}

function cardButton(label: string, type: 'default' | 'primary' | 'danger', value: Record<string, any>) {
  return { tag: 'button', text: plainText(label), type, behaviors: [{ type: 'callback', value }] }
}

function baseCard(title: string, template: string, elements: any[]): any {
  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    header: { template, title: plainText(title.slice(0, 80)) },
    body: { elements },
  }
}

export function confirmCardTitle(tool: string): string {
  if (['ws_write_file', 'ws_edit_file', 'ws_replace_in_files', 'ws_notebook_edit'].includes(tool)) return '需要确认 · 写入文件'
  if (tool === 'ws_run_command') return '需要确认 · 执行命令'
  if (tool === 'cu_desktop') return '需要确认 · 桌面操作'
  return '需要确认 · ' + (tool || '操作')
}

/** 确认卡：展示工具/范围/对象/预览，按钮回调 value={a:'confirm', id, ok, s}；resolved 时去掉按钮 */
export function buildConfirmCard(card: any, resolved?: { ok: boolean; by?: string }): any {
  const tool = String(card?.tool || '')
  const ws = String(card?.ws || '')
  const path = String(card?.path || '')
  const preview = String(card?.preview || '')
  const lines: string[] = []
  if (ws) lines.push(`**范围**：${ws}`)
  if (path) lines.push(`**对象**：\`${path.replace(/`/g, "'")}\``)
  if (card?.exists) lines.push('**提示**：目标已存在，覆盖前会先备份')
  if (Number(card?.chars) > 0) lines.push(`**内容长度**：${Number(card.chars)} 字符`)
  if (preview) lines.push('```\n' + preview.slice(0, 1200) + '\n```')
  const elements: any[] = [md(lines.join('\n') || '（无附加信息）')]
  if (resolved) {
    elements.push(md(resolved.ok ? '已允许执行。' : '已拒绝执行。'))
    return baseCard(confirmCardTitle(tool) + (resolved.ok ? ' · 已允许' : ' · 已拒绝'), resolved.ok ? 'green' : 'red', elements)
  }
  const id = String(card?.id || '')
  const brief = { t: tool, p: path.slice(0, 120) }
  elements.push(cardButton('允许', 'primary', { a: 'confirm', id, ok: true, s: false, ...brief }))
  elements.push(cardButton('本会话都允许', 'default', { a: 'confirm', id, ok: true, s: true, ...brief }))
  elements.push(cardButton('拒绝', 'danger', { a: 'confirm', id, ok: false, s: false, ...brief }))
  return baseCard(confirmCardTitle(tool), 'orange', elements)
}

/** 选择卡：展示问题/背景/选项，按钮回调 value={a:'choice', id, opt, ot}；resolved 时去掉按钮 */
export function buildChoiceCard(card: any, resolved?: { optionId?: string; optionTitle?: string }): any {
  const question = String(card?.question || '请选择一个方案')
  const context = String(card?.context || '')
  const options = Array.isArray(card?.options) ? card.options : []
  const id = String(card?.id || '')
  const elements: any[] = []
  if (context) elements.push(md(context))
  if (resolved) {
    const picked = String(resolved.optionTitle || '')
    elements.push(md(picked ? `已选择：**${picked}**` : '已取消选择。'))
    return baseCard('已处理 · ' + question.slice(0, 40), 'green', elements)
  }
  const optLines = options.map((o: any, i: number) => {
    const detail = o?.detail ? `\n   ${String(o.detail).slice(0, 160)}` : ''
    return `${i + 1}. **${String(o?.title || '')}**${o?.recommended ? '（推荐）' : ''}${detail}`
  })
  if (optLines.length) elements.push(md(optLines.join('\n')))
  if (card?.allow_custom !== false) elements.push(md('也可直接回复文字，作为自定义回答。'))
  for (const o of options) {
    const title = String(o?.title || '')
    if (!title) continue
    elements.push(cardButton(`${title}${o?.recommended ? ' · 推荐' : ''}`.slice(0, 40), o?.recommended ? 'primary' : 'default', {
      a: 'choice', id, opt: String(o?.id || ''), ot: title.slice(0, 40),
    }))
  }
  elements.push(cardButton('取消', 'default', { a: 'choice', id, opt: '', ot: '' }))
  return baseCard(question.slice(0, 60), 'blue', elements)
}

/** 流式进度卡：工具活动行 + 当前正文尾部 + 已用时；运行中反复 patch 同一张卡 */
export function buildProgressCard(state: { title?: string; lines?: string[]; answer?: string; elapsedSec?: number; toolCount?: number }): any {
  const title = String(state.title || '正在处理…')
  const lines = Array.isArray(state.lines) ? state.lines.slice(-6) : []
  const answer = String(state.answer || '').trim()
  const elements: any[] = []
  if (lines.length) elements.push(md(lines.map((l) => `- ${String(l).slice(0, 120)}`).join('\n')))
  if (answer) {
    const tail = answer.length > 1500 ? '…' + answer.slice(-1500) : answer
    elements.push(md(tail))
  } else if (!lines.length) {
    elements.push(md('正在思考…'))
  }
  const secs = Math.max(0, Math.round(Number(state.elapsedSec) || 0))
  const foot = `已用时 ${secs}s${state.toolCount ? ` · 工具 ${state.toolCount} 次` : ''}`
  elements.push(md(foot))
  return baseCard(title, 'turquoise', elements)
}

/** 收尾卡：成功/停止/出错 + 最终正文（超长截断，剩余部分由调用方分条补发） */
export function buildFinalCard(state: { ok: boolean; stopped?: boolean; answer: string; notices?: string; elapsedSec?: number; toolCount?: number }): any {
  const elapsed = Math.max(0, Math.round(Number(state.elapsedSec) || 0))
  const title = state.stopped ? `已停止 · 用时 ${elapsed}s` : state.ok ? `已完成 · 用时 ${elapsed}s` : `任务出错 · 用时 ${elapsed}s`
  const template = state.stopped ? 'grey' : state.ok ? 'green' : 'red'
  const elements: any[] = []
  const answer = String(state.answer || '').trim()
  if (answer) {
    elements.push(md(answer.length > CARD_TEXT_LIMIT ? answer.slice(0, CARD_TEXT_LIMIT) + '\n\n…（内容过长，剩余部分分条发送）' : answer))
  }
  if (state.notices) elements.push(md(String(state.notices)))
  if (!elements.length) elements.push(md('任务已结束，没有可回传的文本结果。'))
  if (state.toolCount) elements.push(md(`共调用工具 ${Number(state.toolCount) || 0} 次`))
  return baseCard(title, template, elements)
}

/** 卡片回调解析：兼容长连接扁平事件（EventDispatcher.parse 已展开 event）与 webhook 的 event 子对象 */
export function parseCardAction(ev: any): CardActionInfo | null {
  const e = ev && typeof ev === 'object' ? ev : {}
  const rawValue = e?.action?.value
  let value: Record<string, any> = {}
  if (rawValue && typeof rawValue === 'object') value = rawValue
  else if (typeof rawValue === 'string') {
    try {
      const parsed = JSON.parse(rawValue)
      if (parsed && typeof parsed === 'object') value = parsed
    } catch { /* ignore */ }
  }
  const chatId = String(e?.context?.open_chat_id || e?.open_chat_id || '')
  const messageId = String(e?.context?.open_message_id || e?.open_message_id || '')
  const operatorOpenId = String(e?.operator?.open_id || e?.open_id || '')
  if (!chatId || !messageId || !operatorOpenId) return null
  return { chatId, messageId, operatorOpenId, value }
}

/** 卡片操作准入：未启用拒绝；白名单与消息事件同一套口径（allow_users / allow_chats） */
export function cardActionAllowed(act: { chatId: string; operatorOpenId: string }, cfg: FeishuBotConfig): boolean {
  if (!act || !cfg || cfg.enabled !== true) return false
  const users = Array.isArray(cfg.allow_users) ? cfg.allow_users.filter(Boolean) : []
  if (users.length && !users.includes(act.operatorOpenId)) return false
  const chats = Array.isArray(cfg.allow_chats) ? cfg.allow_chats.filter(Boolean) : []
  if (chats.length && act.chatId && !chats.includes(act.chatId)) return false
  return true
}

/* ---------------- 本机状态持久化 ---------------- */

function sessionFile(dataDir: string): string {
  return join(dataDir || process.cwd(), 'feishu_bot_sessions.json')
}

function historyFile(dataDir: string): string {
  return join(dataDir || process.cwd(), 'feishu_bot_history.json')
}

function loadConvMap(dataDir: string): Map<string, string> {
  try {
    const p = sessionFile(dataDir)
    if (!existsSync(p)) return new Map()
    const obj = JSON.parse(readFileSync(p, 'utf-8'))
    const out = new Map<string, string>()
    for (const [k, v] of Object.entries(obj || {})) {
      if (typeof k === 'string' && typeof v === 'string') out.set(k, v)
    }
    return out
  } catch {
    return new Map()
  }
}

function saveConvMap(dataDir: string, map: Map<string, string>): void {
  try {
    writeFileSync(sessionFile(dataDir), JSON.stringify(Object.fromEntries(map), null, 2), 'utf-8')
  } catch { /* 状态落盘失败不影响收发 */ }
}

function trimHistory(arr: any[]): any[] {
  const out = arr
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, HISTORY_ENTRY_MAX_CHARS) }))
  return out.slice(-HISTORY_MAX_MESSAGES)
}

function loadHistories(dataDir: string): Map<string, any[]> {
  const out = new Map<string, any[]>()
  try {
    const p = historyFile(dataDir)
    if (!existsSync(p)) return out
    const obj = JSON.parse(readFileSync(p, 'utf-8'))
    for (const [k, v] of Object.entries(obj || {})) {
      if (typeof k === 'string' && Array.isArray(v) && v.length) out.set(k, trimHistory(v))
      if (out.size >= HISTORY_MAX_CONVS) break
    }
  } catch { /* ignore */ }
  return out
}

function saveHistories(rt: NonNullable<typeof runtime>): void {
  try {
    while (rt.histories.size > HISTORY_MAX_CONVS) {
      const first = rt.histories.keys().next().value
      if (first === undefined) break
      rt.histories.delete(first)
    }
    writeFileSync(historyFile(rt.dataDir), JSON.stringify(Object.fromEntries(rt.histories), null, 2), 'utf-8')
  } catch { /* 历史落盘失败不影响本轮 */ }
}

function seenPush(rt: NonNullable<typeof runtime>, messageId: string): boolean {
  if (rt.seen.has(messageId)) return false
  rt.seen.add(messageId)
  rt.seenOrder.push(messageId)
  while (rt.seenOrder.length > DEDUP_MAX) {
    const old = rt.seenOrder.shift()
    if (old) rt.seen.delete(old)
  }
  return true
}

/* ---------------- 飞书收发 ---------------- */

async function feishuSendText(rt: NonNullable<typeof runtime>, chatId: string, text: string, replyToMsgId?: string): Promise<string> {
  if (!rt.client || !text.trim()) return ''
  let lastId = ''
  const parts = splitFeishuReply(text, rt.cfg.max_reply_chars)
  for (const part of parts) {
    try {
      const r = await rt.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: part }),
          ...(replyToMsgId ? { reply_in_thread: false } : {}),
        },
      })
      lastId = String(r?.data?.message_id || lastId)
    } catch (e: any) {
      rt.last_error = `send: ${String(e?.message || e).slice(0, 200)}`
    }
  }
  return lastId
}

async function feishuSendCard(rt: NonNullable<typeof runtime>, chatId: string, card: any): Promise<string> {
  if (!rt.client || !card) return ''
  try {
    const r = await rt.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
    })
    return String(r?.data?.message_id || '')
  } catch (e: any) {
    rt.last_error = `sendCard: ${String(e?.message || e).slice(0, 200)}`
    return ''
  }
}

async function feishuPatchCard(rt: NonNullable<typeof runtime>, messageId: string, card: any): Promise<boolean> {
  if (!rt.client || !messageId || !card) return false
  try {
    await rt.client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } })
    return true
  } catch (e: any) {
    rt.last_error = `patch: ${String(e?.message || e).slice(0, 200)}`
    return false
  }
}

async function downloadMessageResource(rt: NonNullable<typeof runtime>, messageId: string, fileKey: string, type: 'image' | 'file'): Promise<Buffer | null> {
  try {
    const r = await rt.client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    })
    const stream = r.getReadableStream()
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of stream) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += b.length
      if (total > MEDIA_MAX_BYTES) return null
      chunks.push(b)
    }
    return Buffer.concat(chunks)
  } catch (e: any) {
    rt.last_error = `media: ${String(e?.message || e).slice(0, 200)}`
    return null
  }
}

function sniffImageMime(buf: Buffer): string {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return 'image/png'
}

function saveMediaFile(rt: NonNullable<typeof runtime>, buf: Buffer, name: string): string {
  try {
    const dir = join(rt.dataDir || process.cwd(), 'feishu_bot_media')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const ext = (String(name || '').match(/\.[a-zA-Z0-9]{1,8}$/) || [''])[0]!.toLowerCase()
    const file = join(dir, createHash('sha1').update(buf).digest('hex').slice(0, 16) + ext)
    writeFileSync(file, buf)
    return file
  } catch {
    return ''
  }
}

async function localPost(rt: NonNullable<typeof runtime>, path: string, body: any): Promise<any> {
  try {
    const res = await fetch(`http://127.0.0.1:${rt.port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    return await res.json().catch(() => null)
  } catch (e: any) {
    rt.last_error = `local: ${String(e?.message || e).slice(0, 160)}`
    return null
  }
}

function rememberCard(rt: NonNullable<typeof runtime>, id: string, meta: CardMeta): void {
  rt.cards.set(id, meta)
  while (rt.cards.size > CARDS_MAX) {
    const first = rt.cards.keys().next().value
    if (first === undefined) break
    rt.cards.delete(first)
  }
}

/* ---------------- 用户消息 → Agent 载荷（含图片/文件） ---------------- */

async function buildUserContent(rt: NonNullable<typeof runtime>, msgId: string, parsed: ParsedFeishuMessage): Promise<{ content: any; historyText: string; notes: string[] }> {
  let text = parsed.text.trim().slice(0, 8000)
  const notes: string[] = []
  const images: string[] = []
  for (const key of parsed.imageKeys) {
    const buf = await downloadMessageResource(rt, msgId, key, 'image')
    if (!buf || !buf.length) { notes.push('图片下载失败'); continue }
    const mime = sniffImageMime(buf)
    const saved = saveMediaFile(rt, buf, 'image.' + mime.split('/')[1])
    if (saved) notes.push(`已接收图片（${Math.round(buf.length / 1024)}KB）`)
    if (buf.length > IMAGE_MAX_BYTES) { notes.push('图片过大未载入上下文'); continue }
    images.push(`data:${mime};base64,${buf.toString('base64')}`)
  }
  if (parsed.fileKey) {
    const name = parsed.fileName || 'file'
    const buf = await downloadMessageResource(rt, msgId, parsed.fileKey, 'file')
    if (buf && buf.length) {
      const saved = saveMediaFile(rt, buf, name)
      let extracted = ''
      let truncated = false
      try {
        const r = await extractUploadTextAsync(name, buf, 24_000)
        if (!r.err && r.text) { extracted = r.text; truncated = !!r.truncated }
      } catch { /* 解析失败按二进制处理 */ }
      if (extracted) {
        text += `\n\n【附件文件：${name}${truncated ? '（内容超长已截断）' : ''}】\n${extracted}`
        notes.push(`已读取附件 ${name}`)
      } else {
        text += `\n\n【用户发送了文件：${name}${saved ? `，已保存到 ${saved}` : ''}，无法直接解析为文本（可能是扫描件/二进制文件）】`
        notes.push(`附件 ${name} 已保存`)
      }
    } else {
      notes.push('文件下载失败')
    }
  }
  let historyText = parsed.text.trim()
  if (!historyText) {
    historyText = images.length ? '（发送了图片）' : parsed.fileKey ? `（发送了文件：${parsed.fileName || 'file'}）` : '（空消息）'
  }
  historyText = historyText.slice(0, 2000)
  let content: any
  if (images.length) {
    content = [{ type: 'text', text: text || '看看这张图片' }, ...images.map((u) => ({ type: 'image_url', image_url: { url: u } }))]
  } else {
    content = text || '（空消息）'
  }
  return { content, historyText, notes }
}

/* ---------------- 确认卡 / 选择卡发送与回调 ---------------- */

async function sendConfirmCard(rt: NonNullable<typeof runtime>, chatId: string, card: any): Promise<void> {
  const id = String(card?.id || '')
  if (!id) return
  rememberCard(rt, id, { kind: 'confirm', card, chatId, ts: Date.now(), resolved: false })
  const mid = await feishuSendCard(rt, chatId, buildConfirmCard(card))
  if (!mid) {
    await feishuSendText(rt, chatId, `[需确认] ${confirmCardTitle(String(card.tool || ''))}：${String(card.path || '').slice(0, 120)}（请在电脑端 aivoice 处理）`)
  }
}

async function sendChoiceCard(rt: NonNullable<typeof runtime>, chatId: string, card: any): Promise<void> {
  const id = String(card?.id || '')
  if (!id) return
  rememberCard(rt, id, { kind: 'choice', card, chatId, ts: Date.now(), resolved: false })
  if (card?.allow_custom !== false) {
    rt.pendingChoice.set(chatId, { id, convId: String(card?.conv_id || ''), allowCustom: true, ts: Date.now() })
  }
  const mid = await feishuSendCard(rt, chatId, buildChoiceCard(card))
  if (!mid) {
    await feishuSendText(rt, chatId, `[需选择] ${String(card.question || '').slice(0, 120)}（请在电脑端 aivoice 处理）`)
  }
}

/** 飞书卡片回传交互（card.action.trigger）：审批/选择直接回传本机确认接口，3 秒内返回 toast + 更新后的卡片 */
export async function handleFeishuCardAction(ev: any): Promise<any> {
  const rt = runtime
  if (!rt) return { toast: { type: 'error', content: 'aivoice 飞书 bot 未运行' } }
  const act = parseCardAction(ev)
  if (!act) return {}
  if (!cardActionAllowed(act, rt.cfg)) return { toast: { type: 'error', content: '没有权限操作这张卡片' } }
  const v = act.value || {}
  const kind = String(v.a || '')
  const id = String(v.id || '').slice(0, 24)
  const meta = rt.cards.get(id)
  if (kind === 'confirm') {
    const ok = v.ok === true || v.ok === 'true'
    const session = v.s === true || v.s === 'true'
    const r = await localPost(rt, '/api/tool_confirm', { id, ok, session, tool: String(v.t || '') })
    if (r?.ok) {
      if (meta) meta.resolved = true
      const card = meta?.kind === 'confirm'
        ? buildConfirmCard(meta.card, { ok, by: act.operatorOpenId })
        : buildFinalCard({ ok, answer: ok ? '已允许执行。' : '已拒绝执行。' })
      return {
        toast: { type: ok ? 'success' : 'info', content: ok ? (session ? '已允许（本会话同类操作都放行）' : '已允许') : '已拒绝' },
        card: { type: 'raw', data: card },
      }
    }
    return { toast: { type: 'warning', content: String(r?.error || '确认已过期或已处理') } }
  }
  if (kind === 'choice') {
    const opt = String(v.opt || '')
    const r = await localPost(rt, '/api/answer-choice', { id, option_id: opt, custom: '' })
    if (r?.ok) {
      if (meta) meta.resolved = true
      for (const [cid, pc] of rt.pendingChoice) {
        if (pc.id === id) rt.pendingChoice.delete(cid)
      }
      const card = meta?.kind === 'choice'
        ? buildChoiceCard(meta.card, { optionId: opt, optionTitle: String(v.ot || '') })
        : buildFinalCard({ ok: true, answer: opt ? '已选择。' : '已取消选择。' })
      return {
        toast: { type: 'success', content: opt ? '已选择' : '已取消' },
        card: { type: 'raw', data: card },
      }
    }
    return { toast: { type: 'warning', content: String(r?.error || '选择已过期或已处理') } }
  }
  return { toast: { type: 'info', content: '已收到' } }
}

/* ---------------- 单轮执行：流式进度卡 + 审批/选择回传 + 最终结果 ---------------- */

async function runAivoiceTurn(rt: NonNullable<typeof runtime>, chatId: string, convId: string, parsed: ParsedFeishuMessage, msgId: string): Promise<void> {
  const startedAt = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30 * 60_000)
  const elapsedSec = () => (Date.now() - startedAt) / 1000
  let progressMsgId = await feishuSendCard(rt, chatId, buildProgressCard({ title: '正在处理…', elapsedSec: 0 }))
  let answer = ''
  let errored = ''
  let stopped = false
  let userHistoryText = parsed.text.trim().slice(0, 2000)
  const toolLines: string[] = []
  let toolCount = 0
  let patching = false
  let patchAgain = false
  const patchProgress = async () => {
    if (!progressMsgId) return
    if (patching) { patchAgain = true; return }
    patching = true
    try {
      await feishuPatchCard(rt, progressMsgId, buildProgressCard({
        title: '正在处理…', lines: toolLines, answer, elapsedSec: elapsedSec(), toolCount,
      }))
    } finally {
      patching = false
      if (patchAgain) { patchAgain = false; void patchProgress() }
    }
  }
  const ticker = setInterval(() => { void patchProgress() }, 1500)
  ticker.unref?.()
  try {
    const user = await buildUserContent(rt, msgId, parsed)
    userHistoryText = user.historyText
    if (user.notes.length) toolLines.push(...user.notes.slice(0, 4))
    const history = rt.histories.get(convId) || []
    const messages = [...history, { role: 'user', content: user.content }]
    const res = await fetch(`http://127.0.0.1:${rt.port}/api/chat/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conv_id: convId,
        ws_id: String(rt.cfg.ws_id || ''),
        messages,
        tools: true,
        search: 'auto',
        source: 'feishu_bot',
      }),
      signal: ctrl.signal,
    })
    if (!res.ok || !res.body) {
      errored = `aivoice 请求失败（HTTP ${res.status}）`
    } else {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      let streamDone = false
      while (!streamDone) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let idx = buf.indexOf('\n\n')
        while (idx >= 0) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (data === '[DONE]') { streamDone = true; break }
            let obj: any
            try { obj = JSON.parse(data) } catch { continue }
            if (obj?.error && !obj?.status) {
              errored = String(obj.error).slice(0, 300)
              streamDone = true
              break
            }
            if (typeof obj?.delta === 'string') answer += obj.delta
            if (obj?.status === 'stopped') stopped = true
            if (obj?.tool && typeof obj.tool === 'object') {
              const t = obj.tool
              if (t.status === 'done' && t.quiet !== true) {
                toolCount += 1
                const sum = String(t.summary || t.label || t.name || '').trim()
                if (sum) {
                  toolLines.push(sum.slice(0, 100))
                  if (toolLines.length > 20) toolLines.splice(0, toolLines.length - 20)
                  void patchProgress()
                }
              }
            }
            if (obj?.confirm && typeof obj.confirm === 'object' && obj.confirm.id) {
              void sendConfirmCard(rt, chatId, obj.confirm)
            }
            if (obj?.choice && typeof obj.choice === 'object' && obj.choice.id) {
              void sendChoiceCard(rt, chatId, obj.choice)
            }
          }
          idx = buf.indexOf('\n\n')
        }
      }
    }
  } catch (e: any) {
    errored = `任务执行异常：${String(e?.message || e).slice(0, 200)}`
  } finally {
    clearInterval(ticker)
    clearTimeout(timer)
  }

  try {
    const finalAnswer = answer.trim()
    const ok = !errored && !stopped
    const unresolved = [...rt.cards.values()].filter((m) => m.chatId === chatId && m.ts >= startedAt && !m.resolved)
    const extraNotice = unresolved.length ? '还有确认/选择卡待处理，超时未处理将自动按拒绝/取消继续。' : ''
    const bodyText = finalAnswer || (errored ? `错误：${errored}` : '任务已结束，没有可回传的文本结果。')
    try {
      if (finalAnswer) {
        const hist = rt.histories.get(convId) || []
        hist.push({ role: 'user', content: userHistoryText })
        hist.push({ role: 'assistant', content: finalAnswer })
        rt.histories.set(convId, trimHistory(hist))
        saveHistories(rt)
      }
    } catch { /* 历史落盘失败不影响回传 */ }
    const cardAnswer = bodyText.length > CARD_TEXT_LIMIT ? bodyText.slice(0, CARD_TEXT_LIMIT) : bodyText
    const overflow = bodyText.length > CARD_TEXT_LIMIT ? bodyText.slice(CARD_TEXT_LIMIT) : ''
    const finalCard = buildFinalCard({ ok, stopped, answer: cardAnswer, notices: extraNotice, elapsedSec: elapsedSec(), toolCount })
    if (progressMsgId) {
      const patched = await feishuPatchCard(rt, progressMsgId, finalCard)
      if (!patched) {
        for (const part of splitFeishuReply(bodyText + (extraNotice ? `\n\n${extraNotice}` : ''), rt.cfg.max_reply_chars)) {
          await feishuSendText(rt, chatId, part)
        }
      } else if (overflow) {
        for (const part of splitFeishuReply(overflow, rt.cfg.max_reply_chars)) await feishuSendText(rt, chatId, part)
      }
    } else {
      for (const part of splitFeishuReply(bodyText + (extraNotice ? `\n\n${extraNotice}` : ''), rt.cfg.max_reply_chars)) {
        await feishuSendText(rt, chatId, part)
      }
    }
  } catch (e: any) {
    rt.last_error = `finalize: ${String(e?.message || e).slice(0, 200)}`
  } finally {
    rt.busy.delete(chatId)
  }
}

/** 单条事件入口（长连接与 Webhook 共用）：只做去重/命令/入队，3 秒内必须返回 */
export async function handleFeishuEvent(ev: any, cfgOverride?: FeishuBotConfig): Promise<void> {
  const rt = runtime
  if (!rt) return
  const cfg = cfgOverride || rt.cfg
  const msg = ev?.message || {}
  const chatId = String(msg.chat_id || '')
  const msgId = String(msg.message_id || '')
  if (!chatId || !msgId) return
  if (!seenPush(rt, msgId)) return
  const parsed = parseFeishuMessage(msg)
  const text = parsed.text.trim()
  const hasMedia = parsed.imageKeys.length > 0 || !!parsed.fileKey
  if (!text && !hasMedia) return
  if (text && SYS_CMD_RE.test(text)) {
    const cmd = String(text.trim().split(/\s+/)[0] || '').toLowerCase()
    if (cmd === '/new') {
      const conv = feishuConvId(chatId) + '_' + randomBytes(4).toString('hex')
      rt.convMap.set(chatId, conv)
      saveConvMap(rt.dataDir, rt.convMap)
      rt.pendingChoice.delete(chatId)
      await feishuSendText(rt, chatId, '已开启新会话。')
    } else if (cmd === '/stop') {
      const conv = rt.convMap.get(chatId) || feishuConvId(chatId)
      const r = await localPost(rt, '/api/chat/cancel', { conv_id: conv })
      rt.pendingChoice.delete(chatId)
      await feishuSendText(rt, chatId, r?.cancelled ? '已请求停止当前任务。' : '当前没有在跑的任务。')
    } else if (cmd === '/status') {
      await feishuSendText(rt, chatId, `aivoice 飞书 bot 运行中｜会话 ${rt.convMap.get(chatId) || feishuConvId(chatId)}｜${rt.busy.has(chatId) ? '正在执行任务' : '空闲'}｜当前排队 ${rt.busy.size}`)
    } else {
      await feishuSendText(rt, chatId, '指令：/new 开启新会话，/stop 停止当前任务，/status 查看状态；其余消息（可带图片/文件，群里需 @）直接交给 aivoice Agent 处理，确认/选择卡可在飞书里直接点。')
    }
    return
  }
  // 选择卡待答期间：用户直接回复文字 = 自定义回答（不必等电脑端）
  const pc = rt.pendingChoice.get(chatId)
  if (pc && text && pc.allowCustom) {
    const r = await localPost(rt, '/api/answer-choice', { id: pc.id, option_id: '', custom: text.slice(0, 2000) })
    if (r?.ok) {
      rt.pendingChoice.delete(chatId)
      const meta = rt.cards.get(pc.id)
      if (meta) meta.resolved = true
      await feishuSendText(rt, chatId, `已收到自定义回答：${text.slice(0, 80)}`)
      return
    }
    rt.pendingChoice.delete(chatId)
  }
  if (rt.busy.has(chatId)) {
    await feishuSendText(rt, chatId, '当前聊天还有任务在跑，请等它结束再发下一条（发 /stop 可停止）。', msgId)
    return
  }
  let convId = rt.convMap.get(chatId)
  if (!convId) {
    convId = feishuConvId(chatId)
    rt.convMap.set(chatId, convId)
    saveConvMap(rt.dataDir, rt.convMap)
  }
  rt.busy.add(chatId)
  // 不 await：长连接 handler 必须立即 Ack，避免飞书 3 秒超时重推
  void runAivoiceTurn(rt, chatId, convId, parsed, msgId).catch((e: any) => {
    rt.busy.delete(chatId)
    if (runtime) runtime.last_error = `turn: ${String(e?.message || e).slice(0, 200)}`
    void feishuSendText(rt, chatId, `任务执行异常：${String(e?.message || e).slice(0, 200)}`, msgId)
  })
}

export function feishuBotStatus(): FeishuBotStatus {
  const rt = runtime
  return {
    enabled: rt?.cfg?.enabled === true,
    mode: rt?.cfg?.mode === 'webhook' ? 'webhook' : 'ws',
    running: !!rt && (!!rt.wsClient || rt?.cfg?.mode === 'webhook'),
    sdk_loaded: !!rt?.client,
    last_error: String(rt?.last_error || ''),
    sessions: rt?.convMap.size || 0,
    busy: rt?.busy.size || 0,
    pending_choices: rt?.pendingChoice.size || 0,
    setup_hint: SETUP_HINT,
  }
}

/** 启动飞书 bot：未启用时直接返回，不触碰任何外部资源 */
export async function startFeishuBot(store: ConfigStore, port: number): Promise<void> {
  if (runtime) return
  const cfg = (loadConfig(store)?.feishu_bot || {}) as FeishuBotConfig
  if (cfg.enabled !== true) return
  const mode = cfg.mode === 'webhook' ? 'webhook' : 'ws'
  if (!cfg.app_id || !cfg.app_secret) {
    console.warn('[feishu-bot] 已启用但缺少 app_id / app_secret，跳过启动')
    return
  }
  if (mode === 'webhook' && !cfg.encrypt_key) {
    console.warn('[feishu-bot] webhook 模式必须配置 encrypt_key 验签，跳过启动')
    return
  }
  let Lark: any
  try {
    Lark = await import('@larksuiteoapi/node-sdk')
  } catch {
    console.warn('[feishu-bot] 未安装 @larksuiteoapi/node-sdk，跳过启动')
    return
  }
  const client = new Lark.Client({ appId: cfg.app_id, appSecret: cfg.app_secret })
  runtime = {
    client,
    wsClient: null,
    port,
    dataDir: store.dataDir,
    cfg: { ...cfg, mode },
    seen: new Set(),
    seenOrder: [],
    convMap: loadConvMap(store.dataDir),
    busy: new Set(),
    last_error: '',
    histories: loadHistories(store.dataDir),
    pendingChoice: new Map(),
    cards: new Map(),
  }
  if (mode === 'ws') {
    try {
      const wsClient = new Lark.WSClient({ appId: cfg.app_id, appSecret: cfg.app_secret })
      const dispatcher = new Lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data: any) => {
          try {
            const cur = runtime?.cfg
            if (cur && shouldHandleFeishuEvent(data, cur)) await handleFeishuEvent(data)
          } catch (e: any) {
            if (runtime) runtime.last_error = `event: ${String(e?.message || e).slice(0, 200)}`
          }
        },
        'card.action.trigger': async (data: any) => {
          try {
            return await handleFeishuCardAction(data)
          } catch (e: any) {
            if (runtime) runtime.last_error = `card: ${String(e?.message || e).slice(0, 200)}`
            return { toast: { type: 'error', content: '处理失败，请重试' } }
          }
        },
      })
      void wsClient.start({ eventDispatcher: dispatcher }).catch((e: any) => {
        if (runtime) runtime.last_error = `ws: ${String(e?.message || e).slice(0, 200)}`
      })
      runtime.wsClient = wsClient
      console.log('[feishu-bot] 长连接已启动（消息 + 卡片回调，仅处理已授权聊天）')
    } catch (e: any) {
      runtime.last_error = `ws: ${String(e?.message || e).slice(0, 200)}`
      console.warn('[feishu-bot] 长连接启动失败：', runtime.last_error)
    }
  } else {
    console.log('[feishu-bot] Webhook 模式就绪：POST /feishu/event + POST /feishu/card')
  }
}

export function stopFeishuBot(): void {
  const rt = runtime
  runtime = null
  if (!rt) return
  try { rt.wsClient?.stop?.() } catch { /* ignore */ }
}

/** 配置保存后热重启：停止旧连接（如有）并按最新配置重新启动 */
export async function restartFeishuBot(store: ConfigStore, port?: number): Promise<void> {
  const p = Number(port || runtime?.port || 0)
  stopFeishuBot()
  if (p > 0) await startFeishuBot(store, p)
}

/** Webhook 验签：HMAC-SHA256(key=encrypt_key, data=timestamp + nonce + rawBody) */
export function verifyFeishuSignature(rawBody: string, timestamp: string, nonce: string, signature: string, encryptKey: string): boolean {
  if (!encryptKey || !timestamp || !nonce || !signature) return false
  const expected = createHash('sha256').update(timestamp + nonce + encryptKey + rawBody).digest('hex')
  return expected.length === signature.length && expected === signature
}

/** 状态与配置路由：挂在 /api/ 下，自动继承主口令/本机回环鉴权 */
export function registerFeishuBotRoutes(app: Hono, store: ConfigStore, getPort?: () => number): void {
  app.get('/api/feishu-bot/status', (c) => c.json({ ok: true, ...feishuBotStatus() }))
  // 非敏感配置回显（绝不返回 app_secret / encrypt_key 明文），供桌面端设置页回填
  app.get('/api/feishu-bot/config', (c) => {
    const cfg = (loadConfig(store)?.feishu_bot || {}) as FeishuBotConfig
    return c.json({
      ok: true,
      enabled: cfg.enabled === true,
      mode: cfg.mode === 'webhook' ? 'webhook' : 'ws',
      app_id: String(cfg.app_id || ''),
      has_secret: !!cfg.app_secret,
      has_encrypt_key: !!cfg.encrypt_key,
      allow_chats: Array.isArray(cfg.allow_chats) ? cfg.allow_chats : [],
      allow_users: Array.isArray(cfg.allow_users) ? cfg.allow_users : [],
      ws_id: String(cfg.ws_id || ''),
      group_require_mention: cfg.group_require_mention !== false,
      max_reply_chars: Number(cfg.max_reply_chars || 3000),
    })
  })
  app.post('/api/feishu-bot/config', async (c) => {
    let body: any
    try { body = await c.req.json() } catch { return c.json({ ok: false, error: '请求体不是 JSON' }, 400) }
    if (!body || typeof body !== 'object') return c.json({ ok: false, error: '缺少配置' }, 400)
    const cfg = loadConfig(store)
    // 只改 feishu_bot 键，绝不触碰 thinkLevel / 模型选中态 / 运营商配置
    const prev = (cfg.feishu_bot || {}) as FeishuBotConfig
    const nextSecret = (v: any, prevVal?: string): string => (v === undefined || v === null || String(v).trim() === '' ? String(prevVal || '') : String(v).trim().slice(0, 200))
    const next: FeishuBotConfig = {
      enabled: body.enabled === true,
      mode: body.mode === 'webhook' ? 'webhook' : 'ws',
      app_id: String(body.app_id ?? prev.app_id ?? '').trim().slice(0, 120),
      app_secret: nextSecret(body.app_secret, prev.app_secret),
      encrypt_key: nextSecret(body.encrypt_key, prev.encrypt_key),
      allow_chats: Array.isArray(body.allow_chats) ? body.allow_chats.map((x: any) => String(x).slice(0, 120)) : prev.allow_chats || [],
      allow_users: Array.isArray(body.allow_users) ? body.allow_users.map((x: any) => String(x).slice(0, 120)) : prev.allow_users || [],
      ws_id: String(body.ws_id ?? prev.ws_id ?? '').trim().slice(0, 400),
      group_require_mention: body.group_require_mention !== undefined ? body.group_require_mention === true : prev.group_require_mention !== false,
      max_reply_chars: Number(body.max_reply_chars ?? prev.max_reply_chars ?? 3000),
    }
    cfg.feishu_bot = next
    saveConfig(store, cfg)
    try {
      await restartFeishuBot(store, getPort ? getPort() : undefined)
    } catch { /* 热重启失败不影响配置落盘 */ }
    const st = feishuBotStatus()
    return c.json({ ok: true, enabled: next.enabled, mode: next.mode, has_secret: !!next.app_secret, running: st.running, last_error: st.last_error })
  })
  // 飞书 Webhook 事件回调（非 /api/ 前缀，不走口令中间件，由飞书签名独立校验；未启用时 404）
  app.post('/feishu/event', async (c) => {
    const rt = runtime
    if (!rt || rt.cfg.mode !== 'webhook') return c.json({ ok: false, error: 'not enabled' }, 404)
    const raw = await c.req.text()
    let obj: any
    try { obj = JSON.parse(raw) } catch { return c.json({ ok: false, error: 'bad json' }, 400) }
    if (obj?.type === 'url_verification') return c.json({ challenge: String(obj.challenge || '') })
    const sig = verifyFeishuSignature(
      raw,
      c.req.header('x-lark-request-timestamp') || '',
      c.req.header('x-lark-request-nonce') || '',
      c.req.header('x-lark-signature') || '',
      String(rt.cfg.encrypt_key || ''),
    )
    if (!sig) return c.json({ ok: false, error: 'signature mismatch' }, 401)
    const ev = obj?.event || obj
    if (String(obj?.header?.event_type || ev?.event || '') === 'im.message.receive_v1') {
      if (shouldHandleFeishuEvent(ev, rt.cfg)) await handleFeishuEvent(ev)
    }
    return c.json({ ok: true })
  })
  // 飞书 Webhook 卡片回传回调：验签后直接返回 {toast, card} 给飞书
  app.post('/feishu/card', async (c) => {
    const rt = runtime
    if (!rt || rt.cfg.mode !== 'webhook') return c.json({ ok: false, error: 'not enabled' }, 404)
    const raw = await c.req.text()
    let obj: any
    try { obj = JSON.parse(raw) } catch { return c.json({ ok: false }, 400) }
    if (obj?.type === 'url_verification') return c.json({ challenge: String(obj.challenge || '') })
    const sig = verifyFeishuSignature(
      raw,
      c.req.header('x-lark-request-timestamp') || '',
      c.req.header('x-lark-request-nonce') || '',
      c.req.header('x-lark-signature') || '',
      String(rt.cfg.encrypt_key || ''),
    )
    if (!sig) return c.json({ ok: false, error: 'signature mismatch' }, 401)
    const ev = obj?.event || obj
    const res = await handleFeishuCardAction(ev)
    return c.json(res || {})
  })
}
