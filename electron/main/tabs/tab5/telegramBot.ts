import fs from 'node:fs'
import path from 'node:path'
import { app, Notification, shell } from 'electron'
import { readConfig, writeConfig, type Tab5StoredTelegramConfig } from '../../core/configStore'
import type { Tab1SiteId } from '../tab1/config'
import {
  decryptKey,
  encryptKey,
  maskKey,
  type Tab5AiAnalyst,
  type Tab5AiAttachment,
  type Tab5AiContext,
  type Tab5AiExportFile,
  type Tab5AiSqlStep,
  type Tab5AiUsage,
} from './aiAnalyst'
import { htmlToPlain, markdownToTelegramBlocks, packTelegramMessages } from './telegramFormat'
import { renderTablePng } from './tableImage'
import { xlsxToCsvText } from './userExcelImporter'

/**
 * Tab5 Telegram AI 机器人：长轮询 getUpdates 接收私聊消息，「/ai 问题」交给 AI 数据分析回答。
 * - 新用户需在本机页面授权后才能提问（pending → approved / rejected / blocked）
 * - 每个 Telegram 用户一个独立会话（上下文与对话记录按用户 ID 分开）
 * - 只处理私聊，避免查询结果在群里外泄；全局限制并发分析数，其余排队
 * - 授权用户发来的图片 / 文件保存到本机；回复（引用）文件消息发 /ai，或发文件时说明写 /ai，文件会随问题交给 AI
 */

export type TgUserStatus = 'pending' | 'approved' | 'rejected' | 'blocked'
/** cloud = /ai 开头，用接口设置里的云端服务商；local = 普通文字，用本机模型 */
type TgEngine = 'cloud' | 'local'

export interface TgUser {
  id: number
  firstName: string
  lastName: string
  username: string
  status: TgUserStatus
  requestedAt: number
  decidedAt?: number
  lastMessageAt?: number
}

/** 用户发来并已保存到本机的文件 */
export interface TgAttachmentMeta {
  name: string
  path: string
  mime: string
  size: number
  /** 用户发文件的消息 ID，以及机器人回复「已保存」的消息 ID：引用其中任一条都能找到这个文件 */
  messageId?: number
  botMessageId?: number
}

export interface TgChatEntry {
  role: 'user' | 'assistant'
  content: string
  at: number
  /** 旧记录只有单个 attachment，新记录统一写 attachments */
  attachment?: TgAttachmentMeta
  attachments?: TgAttachmentMeta[]
  /** 只是收到文件的记录，不是提问 */
  fileOnly?: boolean
  /** AI 导出并发给用户的文件 */
  files?: Tab5AiExportFile[]
  steps?: Tab5AiSqlStep[]
  usage?: Tab5AiUsage
  model?: string
  error?: string
}

export interface TgBotState {
  siteId: Tab1SiteId
  enabled: boolean
  running: boolean
  hasToken: boolean
  tokenMasked: string
  botUsername: string
  statusText: string
  lastError: string
  users: TgUser[]
  chats: Record<string, TgChatEntry[]>
  busyUserIds: number[]
  queuedUserIds: number[]
}

const API_BASE = 'https://api.telegram.org'
const POLL_TIMEOUT_SEC = 25
const RETRY_DELAY_MS = 5_000
const MAX_CONCURRENT = 2
const MAX_ENTRIES_PER_USER = 100
// 带给 AI 的最近对话条数（问答各算一条）
const CONTEXT_ENTRIES = 20
const STORED_PREVIEW_ROWS = 10
const TG_MESSAGE_LIMIT = 4000
const DEFAULT_RANGE_DAYS = 30
// Telegram Bot API 只能下载 20MB 以内的文件、上传 50MB 以内的文件；AI 接口单张图片上限 5MB
const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_TEXT_CHARS = 150_000
// 一次带给 AI 的文件总大小上限（base64 后约 27MB，留在 AI 接口单次请求上限内）
const MAX_TOTAL_AI_BYTES = 20 * 1024 * 1024
// 多图 / 多文件（相册）在 Telegram 里是多条消息，等这么久收齐后再合并处理
const MEDIA_GROUP_WAIT_MS = 1_500
const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
const TEXT_EXTS = new Set(['.csv', '.tsv', '.txt', '.json', '.md', '.log', '.sql', '.xml', '.html', '.htm', '.yaml', '.yml'])

const HELP_TEXT = [
  '🤖 数据分析机器人',
  '',
  '直接发问题 —— 本地 AI 查询后台数据并分析（数据不出本机），例如：',
  '昨天的充值、提现和首充人数是多少？',
  '',
  '/ai 你的问题 —— 改用云端 AI（更强，适合复杂分析），例如：',
  '/ai 分析最近 30 天各渠道首充用户的留存差异',
  '',
  '📎 发文件（Excel .xlsx、CSV、TXT）时直接写上问题，或发完后回复（引用）那条消息再提问，AI 会结合文件分析；一次可发多张图片 / 多个文件；',
  '图片和 PDF 只有云端 AI 能读，请用 /ai 提问。',
  '',
  '首次使用需要管理员授权。',
].join('\n')

function utc7DateOffset(days: number): string {
  return new Date(Date.now() + 7 * 3600_000 + days * 86400_000).toISOString().slice(0, 10)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

/** 按 Telegram 单条消息长度上限切分，尽量在换行处断开 */
function splitMessage(text: string): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > TG_MESSAGE_LIMIT) {
    let cut = rest.lastIndexOf('\n', TG_MESSAGE_LIMIT)
    if (cut < TG_MESSAGE_LIMIT * 0.5) cut = TG_MESSAGE_LIMIT
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest.trim()) out.push(rest)
  return out
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function sniffImageType(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp'
  }
  return ''
}

/** 读取已保存的文件，转成 AI 可用的附件；不支持的类型抛出可直接回复给用户的中文说明 */
function loadAttachmentForAi(meta: TgAttachmentMeta): Tab5AiAttachment {
  if (!fs.existsSync(meta.path)) throw new Error('这个文件在本机已被删除，请重新发送')
  const ext = path.extname(meta.name).toLowerCase()
  const mime = meta.mime.toLowerCase()
  if (IMAGE_TYPES[ext] || Object.values(IMAGE_TYPES).includes(mime)) {
    if (meta.size > MAX_IMAGE_BYTES) throw new Error('图片超过 5MB，AI 无法读取，请压缩后重新发送')
    const buf = fs.readFileSync(meta.path)
    // 按文件头判断真实格式：扩展名可能和内容不一致，类型对不上 AI 接口会直接报错
    const mediaType = sniffImageType(buf)
    if (!mediaType) throw new Error('无法识别这张图片的格式，请转成 JPG 或 PNG 后重新发送')
    return { name: meta.name, kind: 'image', mediaType, data: buf.toString('base64') }
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    return { name: meta.name, kind: 'pdf', mediaType: 'application/pdf', data: fs.readFileSync(meta.path).toString('base64') }
  }
  if (ext === '.xlsx') {
    return { name: meta.name, kind: 'text', mediaType: 'text/csv', data: xlsxToCsvText(fs.readFileSync(meta.path)) }
  }
  if (TEXT_EXTS.has(ext) || mime.startsWith('text/')) {
    const text = fs.readFileSync(meta.path, 'utf8')
    return {
      name: meta.name,
      kind: 'text',
      mediaType: 'text/plain',
      data: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n…（内容过长已截断）` : text,
    }
  }
  if (ext === '.xls') throw new Error('暂不支持旧版 .xls，请另存为 .xlsx 或 CSV 后重新发送')
  throw new Error(`暂不支持 ${ext || '这种'} 文件，支持图片、PDF、Excel(.xlsx)、CSV、TXT、JSON`)
}

function entryAttachments(e: TgChatEntry): TgAttachmentMeta[] {
  return e.attachments ?? (e.attachment ? [e.attachment] : [])
}

type TgIncomingFile = { fileId: string; name: string; mime: string; size: number }

function displayName(u: TgUser): string {
  const name = `${u.firstName} ${u.lastName}`.trim()
  return name || (u.username ? `@${u.username}` : String(u.id))
}

export class Tab5TelegramBot {
  private running = false
  private pollAbort: AbortController | null = null
  private offset = 0
  private botUsername = ''
  private statusText = '未启动'
  private lastError = ''
  private chats: Record<string, TgChatEntry[]> = {}
  private busy = new Set<number>()
  private queue: { userId: number; run: () => Promise<void> }[] = []
  private activeCount = 0
  private mediaGroups = new Map<string, { msgs: any[]; timer: ReturnType<typeof setTimeout> }>()
  private saveTimer: NodeJS.Timeout | null = null

  /** 201 / 106 各一个机器人：Token、授权名单、对话记录、收到的文件都分开存，各自查自己站点的库 */
  constructor(
    public readonly siteId: Tab1SiteId,
    private readonly analyst: Tab5AiAnalyst,
    private readonly getContext: () => Tab5AiContext | null,
    private readonly notify: (state: TgBotState) => void
  ) {
    this.chats = this.loadChats()
    if (this.readStored().enabled && this.getToken()) void this.start()
  }

  // ---------- 持久化 ----------

  private readStored(): Tab5StoredTelegramConfig {
    const cfg = readConfig()
    // 分站点之前只有一个机器人，它的配置归 201；106 从空白开始（同一个 Token 不能两边同时收消息）
    return cfg.tab5TelegramConfigBySite?.[this.siteId] || (this.siteId === '201' ? cfg.tab5TelegramConfig : undefined) || {}
  }

  private writeStored(patch: Partial<Tab5StoredTelegramConfig>) {
    writeConfig({
      tab5TelegramConfigBySite: {
        ...readConfig().tab5TelegramConfigBySite,
        [this.siteId]: { ...this.readStored(), ...patch },
      },
    })
  }

  /** 201 沿用原来的文件名，106 加后缀 */
  private dataName(base: string): string {
    return this.siteId === '201' ? base : `${base}-${this.siteId}`
  }

  private getToken(): string {
    const s = this.readStored()
    return decryptKey(s.tokenEnc, s.tokenPlain)
  }

  private getUsers(): TgUser[] {
    return this.readStored().users || []
  }

  private saveUsers(users: TgUser[]) {
    this.writeStored({ users })
  }

  private chatsPath(): string {
    return path.join(app.getPath('userData'), `${this.dataName('tab5-telegram-chats')}.json`)
  }

  private loadChats(): Record<string, TgChatEntry[]> {
    try {
      const p = this.chatsPath()
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8')) || {}
    } catch (err) {
      console.error('[Tab5TelegramBot] 读取对话记录失败:', err)
    }
    return {}
  }

  private scheduleSaveChats() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      try {
        fs.writeFileSync(this.chatsPath(), JSON.stringify(this.chats), 'utf-8')
      } catch (err) {
        console.error('[Tab5TelegramBot] 保存对话记录失败:', err)
      }
    }, 1_000)
  }

  private appendEntry(userId: number, entry: TgChatEntry) {
    const key = String(userId)
    const list = this.chats[key] || []
    list.push(entry)
    this.chats[key] = list.slice(-MAX_ENTRIES_PER_USER)
    this.scheduleSaveChats()
  }

  // ---------- 状态 ----------

  public getState(): TgBotState {
    const token = this.getToken()
    return {
      siteId: this.siteId,
      enabled: !!this.readStored().enabled,
      running: this.running,
      hasToken: !!token,
      tokenMasked: maskKey(token),
      botUsername: this.botUsername,
      statusText: this.statusText,
      lastError: this.lastError,
      users: this.getUsers(),
      chats: this.chats,
      busyUserIds: Array.from(this.busy),
      queuedUserIds: this.queue.map((q) => q.userId),
    }
  }

  private emit() {
    this.notify(this.getState())
  }

  // ---------- Telegram API ----------

  private async api<T = any>(method: string, params: Record<string, any>, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
    const token = this.getToken()
    if (!token) throw new Error('尚未填写 Bot Token')
    const timeout = AbortSignal.timeout(timeoutMs)
    const resp = await fetch(`${API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const json: any = await resp.json().catch(() => null)
    if (!json?.ok) throw new Error(json?.description || `HTTP ${resp.status}`)
    return json.result as T
  }

  private async sendPhoto(chatId: number, png: Buffer) {
    const token = this.getToken()
    if (!token) throw new Error('尚未填写 Bot Token')
    const form = new FormData()
    form.append('chat_id', String(chatId))
    form.append('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'table.png')
    const resp = await fetch(`${API_BASE}/bot${token}/sendPhoto`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    })
    const json: any = await resp.json().catch(() => null)
    if (!json?.ok) throw new Error(json?.description || `HTTP ${resp.status}`)
  }

  /** 把 AI 导出的文件作为附件发给用户 */
  private async sendDocument(chatId: number, file: Tab5AiExportFile) {
    const size = fs.statSync(file.path).size
    if (size > MAX_UPLOAD_BYTES) {
      await this.send(chatId, `📥 ${file.name} 有 ${formatSize(size)}，超过 Telegram 50MB 的上限，已保存在管理员电脑上，请联系管理员获取。`)
      return
    }
    const form = new FormData()
    form.append('chat_id', String(chatId))
    form.append('document', new Blob([new Uint8Array(fs.readFileSync(file.path))], { type: 'text/csv' }), file.name)
    form.append(
      'caption',
      file.written < file.rowCount
        ? `📥 ${file.name}：共 ${file.rowCount} 行，文件包含前 ${file.written} 行`
        : `📥 ${file.name}：共 ${file.rowCount} 行`
    )
    try {
      const resp = await fetch(`${API_BASE}/bot${this.getToken()}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(120_000),
      })
      const json: any = await resp.json().catch(() => null)
      if (!json?.ok) throw new Error(json?.description || `HTTP ${resp.status}`)
    } catch (err: any) {
      await this.send(chatId, `❌ 文件 ${file.name} 发送失败：${err?.message || err}`)
    }
  }

  private async send(chatId: number, text: string) {
    for (const part of splitMessage(text)) {
      try {
        await this.api('sendMessage', { chat_id: chatId, text: part, disable_web_page_preview: true })
      } catch (err: any) {
        this.lastError = `发送消息失败: ${err?.message || err}`
        this.emit()
        return
      }
    }
  }

  private async sendHtml(chatId: number, htmlBlocks: string[]) {
    for (const html of packTelegramMessages(htmlBlocks, TG_MESSAGE_LIMIT)) {
      try {
        await this.api('sendMessage', {
          chat_id: chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        })
      } catch {
        // HTML 被拒收（如标签解析失败）时改发纯文本
        await this.send(chatId, htmlToPlain(html))
      }
    }
  }

  /**
   * 发送 AI 回答：Markdown 转 Telegram HTML；宽表格渲染成图片单独发送，按原文顺序穿插，
   * 图片渲染或上传失败时退回等宽文字表格
   */
  private async sendMarkdown(chatId: number, markdown: string, footer: string) {
    const blocks = markdownToTelegramBlocks(markdown)
    let pending: string[] = []
    for (const block of blocks) {
      if (block.kind === 'html') {
        pending.push(block.html)
        continue
      }
      if (pending.length > 0) await this.sendHtml(chatId, pending)
      pending = []
      try {
        await this.sendPhoto(chatId, await renderTablePng(block.head, block.rows, block.rightAlign))
      } catch (err: any) {
        console.error('[Tab5TelegramBot] 表格图片发送失败，改发文字表格:', err?.message || err)
        pending.push(block.preHtml)
      }
    }
    pending.push(`<i>${footer.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</i>`)
    await this.sendHtml(chatId, pending)
  }

  // ---------- 启停 ----------

  public async saveConfig(patch: { token?: string | null; enabled?: boolean }): Promise<TgBotState> {
    if (patch.token === null) {
      this.writeStored({ tokenEnc: undefined, tokenPlain: undefined })
    } else if (patch.token && patch.token.trim()) {
      const k = encryptKey(patch.token.trim())
      this.writeStored({ tokenEnc: k.enc, tokenPlain: k.plain })
      // 换了 Token 需要重新连接
      if (this.running) this.stop()
    }
    if (patch.enabled !== undefined) this.writeStored({ enabled: patch.enabled })

    const shouldRun = !!this.readStored().enabled && !!this.getToken()
    if (shouldRun && !this.running) await this.start()
    else if (!shouldRun && this.running) this.stop()
    this.emit()
    return this.getState()
  }

  private async start() {
    if (this.running) return
    this.running = true
    this.lastError = ''
    this.statusText = '正在连接 Telegram...'
    this.emit()
    const abort = new AbortController()
    this.pollAbort = abort
    try {
      const me = await this.api<{ username: string }>('getMe', {}, abort.signal)
      this.botUsername = me.username || ''
    } catch (err: any) {
      this.running = false
      this.pollAbort = null
      this.statusText = '连接失败'
      this.lastError = `Bot Token 无效或无法连接 Telegram：${err?.message || err}`
      this.emit()
      return
    }
    this.statusText = `运行中 @${this.botUsername}`
    this.emit()
    void this.pollLoop(abort.signal)
  }

  public stop() {
    this.running = false
    this.pollAbort?.abort()
    this.pollAbort = null
    for (const g of this.mediaGroups.values()) clearTimeout(g.timer)
    this.mediaGroups.clear()
    this.statusText = '已停止'
    this.emit()
  }

  public destroy() {
    this.stop()
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
      try {
        fs.writeFileSync(this.chatsPath(), JSON.stringify(this.chats), 'utf-8')
      } catch {
        // 退出时保存失败不影响关闭
      }
    }
  }

  private async pollLoop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const updates = await this.api<any[]>(
          'getUpdates',
          { offset: this.offset, timeout: POLL_TIMEOUT_SEC, allowed_updates: ['message'] },
          signal,
          (POLL_TIMEOUT_SEC + 10) * 1000
        )
        if (this.lastError) {
          this.lastError = ''
          this.statusText = `运行中 @${this.botUsername}`
          this.emit()
        }
        for (const u of updates) {
          this.offset = Math.max(this.offset, Number(u.update_id) + 1)
          void this.handleUpdate(u).catch((err) => console.error('[Tab5TelegramBot] 处理消息失败:', err))
        }
      } catch (err: any) {
        if (signal.aborted) break
        // 409：同一个 Bot 被别处轮询或设置了 webhook
        this.lastError = `接收消息失败：${err?.message || err}（${RETRY_DELAY_MS / 1000} 秒后重试）`
        this.emit()
        await sleep(RETRY_DELAY_MS, signal)
      }
    }
  }

  // ---------- 消息处理 ----------

  private upsertUser(from: any): TgUser | null {
    const id = Number(from?.id)
    if (!id) return null
    const users = this.getUsers()
    const existing = users.find((u) => u.id === id)
    if (!existing) return null
    existing.firstName = String(from.first_name || '')
    existing.lastName = String(from.last_name || '')
    existing.username = String(from.username || '')
    existing.lastMessageAt = Date.now()
    this.saveUsers(users)
    return existing
  }

  private async handleUpdate(update: any) {
    const msg = update?.message
    const groupId = msg?.media_group_id
    if (!groupId) return this.handleMessages(msg ? [msg] : [])
    // 相册：每张图 / 每个文件是一条消息，说明只在其中一条上，收齐后一起处理
    const key = `${msg.chat?.id}:${groupId}`
    const group = this.mediaGroups.get(key)
    if (group) clearTimeout(group.timer)
    const msgs = [...(group?.msgs || []), msg]
    const timer = setTimeout(() => {
      this.mediaGroups.delete(key)
      msgs.sort((a, b) => Number(a.message_id) - Number(b.message_id))
      void this.handleMessages(msgs).catch((err) => console.error('[Tab5TelegramBot] 处理消息失败:', err))
    }, MEDIA_GROUP_WAIT_MS)
    this.mediaGroups.set(key, { msgs, timer })
  }

  /** msgs 为同一条消息，或同一相册的多条消息 */
  private async handleMessages(msgs: any[]) {
    // 发文件时文字写在 caption 里
    const msg = msgs.find((m) => m?.text || m?.caption) || msgs[0]
    const text = String(msg?.text || msg?.caption || '').trim()
    const fileMsgs = msgs.filter((m) => this.fileFromMessage(m))
    if (!msg?.from || msg.from.is_bot || (!text && fileMsgs.length === 0)) return
    const chatId = Number(msg.chat?.id)
    const m = /^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text)
    const cmd = m ? m[1].toLowerCase() : ''
    const arg = m ? String(m[2] || '').trim() : ''

    if (msg.chat?.type !== 'private') {
      if (cmd === 'ai') await this.send(chatId, '为了数据安全，请私聊机器人使用 /ai 提问。')
      return
    }

    const user = this.upsertUser(msg.from)
    // 「/ai 问题」用云端 AI；不带命令的普通文字直接交给本机模型
    const engine: TgEngine | null = cmd === 'ai' ? 'cloud' : !m && text ? 'local' : null

    // 只发了文件（说明为空或是其他命令）：授权用户保存到本机，等引用时再用
    if (fileMsgs.length > 0 && !engine) {
      if (user?.status !== 'approved') {
        await this.send(chatId, '⛔ 你还没有使用权限，文件没有保存。请先直接发一个问题申请使用。')
        return
      }
      try {
        await this.saveIncomingFiles(user, fileMsgs)
      } catch (err: any) {
        await this.send(chatId, `❌ 文件保存失败：${err?.message || err}`)
      }
      return
    }

    if (!engine) {
      const status = !user
        ? '你还没有申请使用权限，直接发一个问题即可申请。'
        : user.status === 'approved'
          ? '✅ 你已获得授权。'
          : user.status === 'pending'
            ? '⏳ 你的申请正在等待管理员审核。'
            : '⛔ 你没有使用权限。'
      await this.send(chatId, `${HELP_TEXT}\n\n${status}\n你的 Telegram ID：${msg.from.id}`)
      return
    }

    const askText = engine === 'cloud' ? arg : text
    if (!askText) {
      await this.send(chatId, '请在 /ai 后面加上你的问题，例如：/ai 昨天的充值总额是多少？')
      return
    }

    if (!user) {
      this.requestAccess(msg.from)
      await this.send(
        chatId,
        `🔐 已提交使用申请（你的 ID：${msg.from.id}）。管理员审核通过后会通知你，届时请重新发送问题。`
      )
      return
    }
    if (user.status === 'pending') {
      await this.send(chatId, '⏳ 你的申请还在等待管理员审核，通过后会通知你。')
      return
    }
    if (user.status !== 'approved') {
      await this.send(chatId, '⛔ 你没有使用权限。')
      return
    }

    if (this.busy.has(user.id) || this.queue.some((q) => q.userId === user.id)) {
      await this.send(chatId, '⏳ 你的上一个问题还在分析中，请等它回复后再提问。')
      return
    }

    // 附件：提问时一起发的文件本身，或提问引用的那条文件消息
    let question = askText
    let attachments: TgAttachmentMeta[] = []
    const replied = msg.reply_to_message
    try {
      if (fileMsgs.length > 0) {
        attachments = await this.saveIncomingFiles(user, fileMsgs, false)
      } else if (replied) {
        attachments = this.findSavedAttachments(user.id, Number(replied.message_id))
        if (attachments.length === 0 && this.fileFromMessage(replied)) {
          attachments = await this.saveIncomingFiles(user, [replied], false)
        }
      }
    } catch (err: any) {
      await this.send(chatId, `❌ 文件读取失败：${err?.message || err}`)
      return
    }
    // 引用的是普通文字消息（如 AI 之前的回答），把引用内容带上
    if (attachments.length === 0 && replied?.text) question = `${askText}\n\n（引用的消息：${String(replied.text).slice(0, 2000)}）`
    this.enqueue(user, chatId, question, engine, attachments)
  }

  /** 从消息里取出图片（取最大尺寸）或文件 */
  private fileFromMessage(msg: any): TgIncomingFile | null {
    if (Array.isArray(msg?.photo) && msg.photo.length > 0) {
      const p = msg.photo.reduce((a: any, b: any) => (Number(b.file_size || 0) >= Number(a.file_size || 0) ? b : a))
      return { fileId: String(p.file_id), name: `photo_${msg.message_id}.jpg`, mime: 'image/jpeg', size: Number(p.file_size || 0) }
    }
    if (msg?.document?.file_id) {
      const d = msg.document
      return {
        fileId: String(d.file_id),
        name: String(d.file_name || `file_${msg.message_id}`),
        mime: String(d.mime_type || ''),
        size: Number(d.file_size || 0),
      }
    }
    return null
  }

  private filesRoot(): string {
    return path.join(app.getPath('userData'), this.dataName('tab5-telegram-files'))
  }

  /** 引用的消息对应的文件；引用相册里任一张或机器人的「已保存」回复，都取回整组文件 */
  private findSavedAttachments(userId: number, messageId: number): TgAttachmentMeta[] {
    const list = this.chats[String(userId)] || []
    for (let i = list.length - 1; i >= 0; i--) {
      const group = entryAttachments(list[i])
      if (group.some((a) => a.messageId === messageId || a.botMessageId === messageId)) {
        return group.filter((a) => fs.existsSync(a.path))
      }
    }
    return []
  }

  /** 下载一组消息里的文件并记一条「收到文件」；notify 为 true 时回复用户如何引用 */
  private async saveIncomingFiles(user: TgUser, msgs: any[], notify = true): Promise<TgAttachmentMeta[]> {
    const metas: TgAttachmentMeta[] = []
    for (const m of msgs) {
      const file = this.fileFromMessage(m)
      if (file) metas.push(await this.downloadFile(user, m, file))
    }
    if (metas.length === 0) return metas
    if (notify) {
      const first = msgs[0]
      const names = metas.map((a) => `${a.name}（${formatSize(a.size)}）`).join('\n')
      try {
        const sent = await this.api<{ message_id: number }>('sendMessage', {
          chat_id: Number(first.chat?.id),
          reply_to_message_id: Number(first.message_id),
          text:
            metas.length === 1
              ? `📎 已保存：${names}\n要让 AI 结合这个文件分析，请回复（引用）这条消息并发送你的问题（图片 / PDF 请用 /ai 问题）。`
              : `📎 已保存 ${metas.length} 个文件：\n${names}\n要让 AI 结合这些文件分析，请回复（引用）这条消息并发送你的问题（图片 / PDF 请用 /ai 问题）。`,
        })
        for (const a of metas) a.botMessageId = Number(sent?.message_id)
      } catch {
        // 回复失败不影响文件已保存
      }
    }
    this.appendEntry(user.id, {
      role: 'user',
      content: `[文件] ${metas.map((a) => a.name).join('、')}`,
      at: Date.now(),
      attachments: metas,
      fileOnly: true,
    })
    this.emit()
    return metas
  }

  /** 下载文件保存到本机 */
  private async downloadFile(user: TgUser, msg: any, file: TgIncomingFile): Promise<TgAttachmentMeta> {
    if (file.size > MAX_FILE_BYTES) throw new Error('文件超过 20MB，机器人无法下载')
    const info = await this.api<{ file_path: string; file_size?: number }>('getFile', { file_id: file.fileId })
    const resp = await fetch(`${API_BASE}/file/bot${this.getToken()}/${info.file_path}`, {
      signal: AbortSignal.timeout(120_000),
    })
    if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`)
    const buf = Buffer.from(await resp.arrayBuffer())

    const dir = path.join(this.filesRoot(), String(user.id))
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 19).replace(/[-:T]/g, '')
    const safeName = file.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(-100)
    const filePath = path.join(dir, `${stamp}_${safeName}`)
    fs.writeFileSync(filePath, buf)

    return {
      name: file.name,
      path: filePath,
      mime: file.mime,
      size: buf.length,
      messageId: Number(msg.message_id),
    }
  }

  private requestAccess(from: any) {
    const users = this.getUsers()
    const user: TgUser = {
      id: Number(from.id),
      firstName: String(from.first_name || ''),
      lastName: String(from.last_name || ''),
      username: String(from.username || ''),
      status: 'pending',
      requestedAt: Date.now(),
      lastMessageAt: Date.now(),
    }
    users.push(user)
    this.saveUsers(users)
    this.emit()
    if (Notification.isSupported()) {
      new Notification({
        title: 'Telegram 机器人：新的使用申请',
        body: `${displayName(user)}（ID ${user.id}）申请使用 AI 数据分析，请到 Tab5 的 Telegram 机器人页面审核。`,
      }).show()
    }
  }

  private enqueue(user: TgUser, chatId: number, question: string, engine: TgEngine, attachments: TgAttachmentMeta[]) {
    const run = () => this.answer(user, chatId, question, engine, attachments)
    if (this.activeCount < MAX_CONCURRENT) {
      void this.runTask(user.id, run)
      return
    }
    this.queue.push({ userId: user.id, run })
    this.emit()
    void this.send(chatId, `⏳ 当前提问人数较多，你排在第 ${this.queue.length} 位，请稍候。`)
  }

  private async runTask(userId: number, run: () => Promise<void>) {
    this.activeCount++
    this.busy.add(userId)
    this.emit()
    try {
      await run()
    } finally {
      this.busy.delete(userId)
      this.activeCount--
      const next = this.queue.shift()
      this.emit()
      if (next) void this.runTask(next.userId, next.run)
    }
  }

  private async answer(user: TgUser, chatId: number, question: string, engine: TgEngine, attachments: TgAttachmentMeta[]) {
    // 排队期间可能被收回权限
    if (this.getUsers().find((u) => u.id === user.id)?.status !== 'approved') return
    const ctx = this.getContext()
    if (!ctx) {
      await this.send(chatId, '❌ 数据分析模块未启用，请联系管理员。')
      return
    }
    if (engine === 'cloud' && !this.analyst.isReady()) {
      await this.send(chatId, '❌ 管理员还没有配置云端 AI 的 API Key，可以直接发问题（不带 /ai）使用本地 AI。')
      return
    }
    if (engine === 'local' && !this.analyst.isLocalReady()) {
      await this.send(chatId, '❌ 本地 AI 模型未启动或未配置，请联系管理员，或用 /ai 问题 使用云端 AI。')
      return
    }

    const aiAttachments: Tab5AiAttachment[] = []
    if (attachments.reduce((sum, a) => sum + a.size, 0) > MAX_TOTAL_AI_BYTES) {
      await this.send(chatId, '❌ 这次的文件总大小超过 20MB，AI 无法一次读取，请减少文件数量或压缩后重新发送')
      return
    }
    for (const a of attachments) {
      try {
        aiAttachments.push(loadAttachmentForAi(a))
      } catch (err: any) {
        await this.send(chatId, `❌ ${attachments.length > 1 ? `${a.name}：` : ''}${err?.message || err}`)
        return
      }
    }

    // 之前问题里的文件不再重复发送，只在文字里注明，控制费用
    const history = (this.chats[String(user.id)] || [])
      .filter((e) => !e.error && e.content && !e.fileOnly)
      .slice(-CONTEXT_ENTRIES)
      .map((e) => {
        const files = entryAttachments(e)
        return {
          role: e.role,
          content: files.length ? `${e.content}\n（当时附带了文件：${files.map((a) => a.name).join('、')}）` : e.content,
        }
      })
    this.appendEntry(user.id, {
      role: 'user',
      content: question,
      at: Date.now(),
      attachments: attachments.length ? attachments : undefined,
    })
    this.emit()

    const sendTyping = () => void this.api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {})
    sendTyping()
    const typingTimer = setInterval(sendTyping, 4_500)
    try {
      const res = await this.analyst.chat(
        {
          messages: [...history, { role: 'user', content: question, attachments: aiAttachments.length ? aiAttachments : undefined }],
          startDate: utc7DateOffset(-(DEFAULT_RANGE_DAYS - 1)),
          endDate: utc7DateOffset(0),
          channel: 'telegram',
          engine,
        },
        ctx,
        () => {},
        `tg:${user.id}`
      )
      const steps = res.steps.map((s) => ({ ...s, previewRows: s.previewRows.slice(0, STORED_PREVIEW_ROWS) }))
      this.appendEntry(user.id, {
        role: 'assistant',
        content: res.ok ? res.reply : '',
        at: Date.now(),
        steps,
        files: res.files,
        usage: res.usage,
        model: res.model,
        error: res.ok ? undefined : res.error || '分析失败',
      })
      this.emit()
      if (res.ok) {
        await this.sendMarkdown(
          chatId,
          res.reply || '（AI 没有给出回答）',
          `— ${ctx.siteLabel} · ${engine === 'local' ? '本地 AI' : '云端 AI'}`
        )
      }
      else await this.send(chatId, `❌ 分析失败：${res.error || '未知错误'}`)
      // 分析中途失败时，已经导出的文件也照样发出
      for (const f of res.files) await this.sendDocument(chatId, f)
    } finally {
      clearInterval(typingTimer)
    }
  }

  // ---------- 管理操作（本机页面） ----------

  public async setUserStatus(userId: number, status: TgUserStatus): Promise<TgBotState> {
    const users = this.getUsers()
    const user = users.find((u) => u.id === userId)
    if (!user) return this.getState()
    const prev = user.status
    user.status = status
    user.decidedAt = Date.now()
    this.saveUsers(users)
    if (status !== 'approved') this.analyst.stop(`tg:${userId}`)
    this.emit()
    if (prev !== status && this.running) {
      if (status === 'approved') await this.send(userId, '✅ 管理员已授权，现在可以直接发问题（本地 AI）或用 /ai 问题（云端 AI）提问了。')
      else if (prev === 'pending' || prev === 'approved') await this.send(userId, '⛔ 你的使用申请未通过或权限已被收回。')
    }
    return this.getState()
  }

  /** 手动添加并直接授权一个用户 ID（对方需先私聊过机器人，Bot 才能主动给他发消息） */
  public addUser(userId: number, note: string): TgBotState {
    const users = this.getUsers()
    if (!userId || users.some((u) => u.id === userId)) return this.getState()
    users.push({
      id: userId,
      firstName: note.trim(),
      lastName: '',
      username: '',
      status: 'approved',
      requestedAt: Date.now(),
      decidedAt: Date.now(),
    })
    this.saveUsers(users)
    this.emit()
    return this.getState()
  }

  /** 在系统文件管理器中显示收到的文件（只允许机器人文件目录内的路径） */
  public showFile(filePath: string) {
    const root = path.resolve(this.filesRoot())
    const target = path.resolve(String(filePath || ''))
    if (target.startsWith(root + path.sep) && fs.existsSync(target)) shell.showItemInFolder(target)
  }

  public deleteUser(userId: number): TgBotState {
    this.analyst.stop(`tg:${userId}`)
    fs.rmSync(path.join(this.filesRoot(), String(userId)), { recursive: true, force: true })
    this.saveUsers(this.getUsers().filter((u) => u.id !== userId))
    delete this.chats[String(userId)]
    this.scheduleSaveChats()
    this.emit()
    return this.getState()
  }

  public clearChat(userId: number): TgBotState {
    delete this.chats[String(userId)]
    this.scheduleSaveChats()
    this.emit()
    return this.getState()
  }

  public stopUser(userId: number) {
    this.analyst.stop(`tg:${userId}`)
  }
}
