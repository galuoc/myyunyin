import fs from 'node:fs'
import path from 'node:path'
import { app, shell } from 'electron'
import { readConfig, writeConfig, type Tab5StoredReportBotConfig } from '../../core/configStore'
import type { Tab1SiteId } from '../tab1/config'
import { parseXlsxAllSheets } from '../tab2/ppBetLimitHelper'
import {
  decryptKey,
  encryptKey,
  maskKey,
  type Tab5AiAnalyst,
  type Tab5AiAttachment,
  type Tab5AiContext,
  type Tab5AiExportFile,
  type Tab5AiUsage,
} from './aiAnalyst'
import { AI_MAX_TOTAL_BYTES, attachmentFromBuffer } from './aiAttachments'
import { htmlToPlain, markdownToTelegramBlocks, packTelegramMessages } from './telegramFormat'
import { renderTablePng } from './tableImage'
import { buildDailyComparison } from './reportDaily'
import { buildSiteDigest, weekdayOf } from './dailyDigest'
import {
  RB_MENU_BTN,
  RB_MENU_BTN_SET,
  buildCategoryMenu,
  buildMainReplyKeyboard,
  buildOrderLookup,
  buildSyncStatus,
  buildUserLookup,
  escHtml,
  normalizeScope,
  runQuickQuery,
  scopeLabel,
  utc7NowDate,
  type RbMenuPayload,
  type RbSiteDbInfo,
  type RbSiteScope,
  type TgInlineButton,
} from './reportBotMenu'

/**
 * Tab5「群报表 AI 分析」：一个独立的 Telegram 机器人（Token 不能和 201 / 106 的问答机器人共用），专门分析表格
 * - 监听群里发的表格文件（Excel 每个工作表都读、CSV），每份表格都完整存到本机（原文件 + 每个工作表一份 CSV + meta.json + analysis.md），方便以后再分析
 * - 用配好的云端 AI（ChatGPT / Claude，用哪个站点的 AI 设置可选）找异常和明显提升；有上一期同类表格时一起给 AI 对比
 * - 分析规则放在本机文件里：通用规则 + 每类表格（文件名去掉日期数字后相同）的专属规则，每次分析都读最新的
 * - 分析结果精简后发到指定的群（填群 ID）
 * - 群里 @机器人 提问（可带多张图片 / 多个文件，或回复某条消息）：和 Tab5「AI 数据分析」一样能查库，而且 201 / 106 两个站点的库都能查；
 *   只在设置里配了的群（「只监听这些群」+「发送到群」）回答，私聊和其他群不回答
 * 注意：机器人要在 BotFather 关掉 Group Privacy（或设为群管理员），否则收不到群里的文件
 *
 * 本机目录（userData/tab5-report-bot）：
 *   README.md                       目录说明
 *   reports.json                    所有表格的索引（界面用）
 *   rules/_通用规则.md               所有表格都用的规则
 *   rules/<表格类型>.md               某一类表格的专属规则
 *   tables/<YYYY-MM-DD>/<时间>_<文件名>/
 *       original.<扩展名>             原文件
 *       sheets/01_<工作表名>.csv      每个工作表一份 CSV（UTF-8 带 BOM，Excel 可直接打开）
 *       meta.json                     来源群、发送人、时间、工作表行列数、表格类型
 *       analysis.md                   AI 分析结论（分析后才有）
 */

export type RbStatus = 'received' | 'queued' | 'analyzing' | 'done' | 'error'

/** 机器人见过的群 */
export interface RbChat {
  id: string
  title: string
  type: string
  lastSeenAt: number
}

export interface RbSheetInfo {
  name: string
  rows: number
  cols: number
  /** 这个工作表导出的 CSV 路径 */
  csvPath?: string
}

export interface RbReport {
  id: string
  chatId: string
  chatTitle: string
  fromName: string
  fileName: string
  /** 表格类型：文件名去掉扩展名、数字、符号后的部分，同类表格共用专属规则、互相对比 */
  typeKey: string
  /** 这份表格的目录 */
  dir: string
  /** 原文件 */
  path: string
  size: number
  caption: string
  messageId: number
  receivedAt: number
  sheets: RbSheetInfo[]
  status: RbStatus
  analysis?: string
  error?: string
  model?: string
  usage?: Tab5AiUsage
  analyzedAt?: number
  compareWithId?: string
  compareWithName?: string
  sentAt?: number
  sendError?: string
  /** 文件名里的项目编号（如 201 / 106 / 202） */
  project?: string
  /** 表格里最新的日期（按日的表才有） */
  dataDate?: string
  /** 分析结果发到哪个群、发出的消息 ID：群里回复这些消息提问时能找回这份表格 */
  sentChatId?: string
  sentMessageIds?: number[]
}

/** 某天全部表格的汇总 */
export interface RbSummary {
  id: string
  date: string
  reportIds: string[]
  text: string
  model?: string
  usage?: Tab5AiUsage
  createdAt: number
  sentAt?: number
  sendError?: string
}

export interface RbPublicConfig {
  enabled: boolean
  hasToken: boolean
  tokenMasked: string
  /** 分析结果发到这个群 */
  targetChatId: string
  /** 只监听这些群（逗号分隔的群 ID），空 = 机器人所在的群都监听 */
  sourceChatIds: string
  autoAnalyze: boolean
  autoSend: boolean
  /** 用哪个站点的 AI 设置（服务商、Key、模型） */
  aiSiteId: Tab1SiteId
  /** 每条分析的字数上限 */
  maxChars: number
  /** 允许在配置的群里 @机器人 提问（能查 201 / 106 的库） */
  qaEnabled: boolean
  /** 每日 AI 日报：每天定时分析各站点前一天的数据，发到「发送到群」 */
  digestEnabled: boolean
  /** HH:MM（UTC+7） */
  digestTime: string
  digestSites: Tab1SiteId[]
  /** 最近一次定时日报跑的是哪天（UTC+7 的执行日期） */
  digestLastRun: string
}

/** 每日 AI 日报（一个站点一天一条） */
export interface RbDigest {
  id: string
  siteId: Tab1SiteId
  /** 分析的是哪天的数据 */
  date: string
  trigger: 'schedule' | 'manual'
  status: 'running' | 'done' | 'error'
  /** 进行到哪一步 */
  stage?: string
  text?: string
  error?: string
  model?: string
  usage?: Tab5AiUsage
  sqlCount?: number
  /** 后台日运营报表的更新时间 */
  dataUpdateTime?: string
  at: number
  finishedAt?: number
  sentAt?: number
  sendError?: string
  sentChatId?: string
  sentMessageIds?: number[]
}

/** 群里 @机器人 的一次提问 */
export interface RbQa {
  id: string
  chatId: string
  chatTitle: string
  fromName: string
  fromId: number
  messageId: number
  question: string
  /** 随提问一起的文件 / 图片（已存到本机 qa 目录） */
  files: { name: string; path: string; size: number }[]
  status: 'running' | 'done' | 'error'
  answer?: string
  error?: string
  model?: string
  usage?: Tab5AiUsage
  /** 查了几次库，各查的哪个站点 */
  sqlCount?: number
  sqlSites?: string[]
  exports?: string[]
  /** 这次提问用到的群里报表 */
  reportFile?: string
  at: number
  answeredAt?: number
}

export interface RbState {
  config: RbPublicConfig
  running: boolean
  botUsername: string
  /** getMe 的 can_read_all_group_messages：false 说明没关隐私模式，群里的文件收不到 */
  canReadAllGroupMessages: boolean | null
  statusText: string
  lastError: string
  aiReady: boolean
  dataDir: string
  chats: RbChat[]
  /** 最近的表格（界面只显示这么多，本机全部保留） */
  reports: RbReport[]
  totalReports: number
  summaries: RbSummary[]
  /** 正在分析 / 汇总的表格 ID 或 summary:日期 */
  busyIds: string[]
  /** 最近的提问（新的在前） */
  qa: RbQa[]
  /** 可以 @机器人 提问的群 ID（「只监听这些群」+「发送到群」） */
  qaChatIds: string[]
  /** 最近的每日 AI 日报（新的在前） */
  digests: RbDigest[]
}

const API_BASE = 'https://api.telegram.org'
const POLL_TIMEOUT_SEC = 25
const RETRY_DELAY_MS = 5_000
const TG_MESSAGE_LIMIT = 4000
const MAX_FILE_BYTES = 20 * 1024 * 1024
/** 推给界面的表格条数；本机全部保留不删 */
const STATE_REPORTS = 300
const MAX_SUMMARIES = 60
/** 本期表格给 AI 的最大字符数；上一期对比用的少一些 */
const CURRENT_BUDGET_CHARS = 90_000
const PREVIOUS_BUDGET_CHARS = 40_000
const TABLE_EXTS = new Set(['.xlsx', '.xlsm', '.csv', '.tsv'])
const DEFAULT_MAX_CHARS = 600
const GENERAL_RULES_NAME = '_通用规则'
/** 提问记录保留条数 */
const MAX_QA = 300
const STATE_QA = 60
/** 同时最多回答几个提问（每个群同一时间只答一个） */
const QA_MAX_CONCURRENT = 2
/** 带给 AI 的同群最近几轮问答 */
const QA_CONTEXT_TURNS = 6
const QA_DEFAULT_RANGE_DAYS = 30
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
/** 相册（多图 / 多文件）在 Telegram 里是多条消息，等这么久收齐 */
const MEDIA_GROUP_WAIT_MS = 1_500
/** 问题里有这些词、又没发文件时，当成在问本群最近一份报表 */
const MAX_DIGESTS = 120
const DEFAULT_DIGEST_TIME = '00:32'
/** 错过定时（程序没开 / 机器人没启动）时，这么久之内补跑；再晚就不补了，免得白天突然发 */
const DIGEST_CATCHUP_MS = 6 * 3600_000
const DIGEST_RULES_NAME = '_每日日报'
const DEFAULT_DIGEST_RULES = `# 每日 AI 日报的分析规则（201 / 106 前一天的数据）
# 每行一条，AI 每次写日报都会读这里最新的内容。以 # 开头的行是注释。
# 数据由程序按固定口径算好：总盘（后台日运营报表）、充值渠道、提现、会员输赢、彩金按活动、首充按渠道。

- 只写值得管理层注意的变化：金额 / 人数较前 7 天均值或上周同日变化超过 20%，比例类（杀率、提现/充值、首充率、彩金/充值）变化超过 2 个百分点。
- 风险优先：充提差为负、提现/充值 > 90%、杀率 < 2% 或为负、单个会员当天提现或赢钱占比高（> 15%）、注册当天或近几天就大额提现的新会员。
- 杀率低或平台输赢差时，看是不是被少数会员赢走（会员输赢前 5 的占比），点名账号。
- 注册 / 首充大跌时，看首充按渠道是哪个渠道跌的，点名渠道。
- 充值渠道：成功率比前 7 天跌超过 10 个百分点、渠道停用或换渠道，要说。
- 彩金：单个活动领取比前 7 天日均涨超过 50% 且金额不小，要点名活动；彩金/充值超过 20% 要说。
- 好的变化也写（📈），比如杀率、充提差、首充明显好于均值。
`
const REPORT_WORDS = /报表|表格|这个表|这份|这张|上面|上一份|刚才|刚刚|刚发|重新分析|再分析|文件/
const QA_HELP = [
  '🤖 表格分析机器人：@我 + 问题即可，例如：',
  '@{bot} 201 昨天的充值、提现和首充人数？',
  '@{bot} 对比 201 和 106 最近 7 天的杀率',
  '可以同时发多张图片 / 多个文件（Excel、CSV、PDF、图片），在说明里 @我 提问；也可以回复某条文件消息并 @我。',
].join('\n')
const DEFAULT_GENERAL_RULES = `# 通用分析规则（所有表格都用）
# 每行一条，AI 每次分析都会读这里最新的内容。可以在页面上改，也可以直接改这个文件。
# 以 # 开头的行是注释，不会发给 AI。

- 重点看最新一天（或最新一期）和之前的对比，变化超过 20% 的都要说。
- 提现 / 充值比例明显偏高、杀率（盈亏率）为负或明显偏低，算异常。
- 数据明显录错（负数、合计对不上、某天整行为 0）要指出来。
`

const README = `# 群报表 AI 分析 · 本机数据目录

机器人从 Telegram 群里收到的每一份表格都完整保存在这里，方便以后再分析。

- reports.json：所有表格的索引（id、来源群、发送人、时间、状态、分析结论）
- rules/_通用规则.md：所有表格都用的分析规则
- rules/<表格类型>.md：某一类表格的专属规则（表格类型 = 文件名去掉扩展名、日期数字和符号）
- tables/<YYYY-MM-DD>/<时间>_<文件名>/
  - original.*：原文件
  - sheets/NN_<工作表名>.csv：每个工作表一份 CSV（UTF-8 带 BOM）
  - meta.json：来源群、发送人、收到时间（UTC+7）、表格类型、各工作表行列数
  - analysis.md：AI 分析结论（分析后才有，重新分析会覆盖）

- qa/<YYYY-MM-DD>/：群里 @机器人 提问时带的图片 / 文件（提问和回答记录在 reports.json 的 qa 里）

时间都是 UTC+7。规则文件改完立即生效（下一次分析时读取）。
`

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

function utc7Text(ts: number): string {
  return new Date(ts + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
}

function utc7Date(ts: number): string {
  return new Date(ts + 7 * 3600_000).toISOString().slice(0, 10)
}

function utc7HHMM(ts: number): string {
  return new Date(ts + 7 * 3600_000).toISOString().slice(11, 16)
}

function utc7DateOffset(days: number): string {
  return new Date(Date.now() + 7 * 3600_000 + days * 86400_000).toISOString().slice(0, 10)
}

type TgFile = { fileId: string; name: string; mime: string; size: number }

function utc7DateShift(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400_000).toISOString().slice(0, 10)
}

/** 每日日报给 AI 的说明 */
function digestInstructions(siteId: string, date: string, maxChars: number, rules: string, complete: boolean): string {
  return `
# 现在的任务：给运营群写 ${siteId} 站 ${date}（${weekdayOf(date)}）的每日日报
用户消息里的数据是程序按固定口径从本地库算好的（总盘来自后台日运营报表），数字以它为准，不要改写、不要自己重算总数。
${complete ? '' : '⚠️ 这天的后台报表更新时间早于次日 0 点，数据可能还没跑完：第一句先说明。\n'}
## 输出格式（Telegram 手机阅读：不用表格、不用 # 标题、不用代码块）
📊 ${siteId} 日报 · ${date.slice(5)} ${weekdayOf(date)}
一句话结论：这天整体好还是差，最关键的一两个原因。

⚠️ 重点
- 2~5 条，按对盈利影响大小排序

📈 亮点
- 0~2 条，没有就整段不写

💡 建议
- 1~3 条，具体到渠道 / 活动 / 会员账号 / 要核对的东西

## 写法
- 每条一行：先说结论，再给关键数字和对比，如「充值 1.84 亿，较 7 天均值 -17.7%、较上周同日 -17.1%」。大数字用万 / 亿，比例保留 1~2 位小数。
- 只写真正值得注意的，正常波动不写；同一件事不要在几条里重复。
- 把数据互相印证找原因：注册 / 首充跌 → 看是哪个渠道跌的；杀率低或平台输赢差 → 看是不是被少数会员赢走；提现多 → 看是不是集中在几个会员、是不是新注册就大额提现。点名渠道、活动、会员账号。
- 程序给的数据不够判断原因时，可以用 run_sql 查本地库补充（最多 3 次，只查 ${date} 及之前的数据）；还是判断不了就写「待核实」，不要猜。
- 全文不超过 ${maxChars} 字。

## 用户定的日报规则
${rules || '（无）'}
`
}

/** 文件名里的项目编号：「后台日运营综合报表202_2026-11-01_2026-12-18」→ 202（日期里的数字不算） */
function projectOf(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName)).replace(/\d{4}[-_.]?\d{1,2}[-_.]?\d{1,2}/g, ' ')
  return /(?:^|[^\d])(\d{3})(?!\d)/.exec(base)?.[1] || ''
}

/** 消息里的图片（取最大尺寸）或文件 */
function fileFromMessage(msg: any): TgFile | null {
  if (Array.isArray(msg?.photo) && msg.photo.length > 0) {
    const p = msg.photo.reduce((a: any, b: any) => (Number(b.file_size || 0) >= Number(a.file_size || 0) ? b : a))
    return { fileId: String(p.file_id), name: `photo_${msg.message_id}.jpg`, mime: 'image/jpeg', size: Number(p.file_size || 0) }
  }
  if (msg?.document?.file_id) {
    const d = msg.document
    return { fileId: String(d.file_id), name: String(d.file_name || `file_${msg.message_id}`), mime: String(d.mime_type || ''), size: Number(d.file_size || 0) }
  }
  return null
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function safeFileName(s: string, max = 80): string {
  return s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, max) || '未命名'
}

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

/** 简单 CSV / TSV 解析（支持引号） */
function parseDelimited(text: string, sep: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === sep) {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

/** 读表格的所有工作表；去掉整行空白和行尾空格子 */
export function readReportSheets(filePath: string, fileName: string): { name: string; rows: string[][] }[] {
  const ext = path.extname(fileName).toLowerCase()
  const buf = fs.readFileSync(filePath)
  let sheets: { name: string; rows: string[][] }[]
  if (ext === '.xlsx' || ext === '.xlsm') sheets = parseXlsxAllSheets(buf)
  else if (ext === '.csv') {
    const text = buf.toString('utf8').replace(/^﻿/, '')
    sheets = [{ name: path.basename(fileName, ext), rows: parseDelimited(text, text.includes('\t') && !text.includes(',') ? '\t' : ',') }]
  } else if (ext === '.tsv') sheets = [{ name: path.basename(fileName, ext), rows: parseDelimited(buf.toString('utf8').replace(/^﻿/, ''), '\t') }]
  else if (ext === '.xls') throw new Error('不支持旧版 .xls，请另存为 .xlsx 后重新发')
  else throw new Error(`不支持 ${ext || '这种'} 文件，只分析 Excel(.xlsx) 和 CSV`)
  return sheets.map((s) => ({
    name: s.name,
    rows: s.rows
      .map((r) => {
        const cells = r.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim())
        while (cells.length && cells[cells.length - 1] === '') cells.pop()
        return cells
      })
      .filter((r) => r.length > 0),
  }))
}

/** 长小数缩短到 4 位，省 token */
function compactCell(c: string): string {
  return /^-?\d+\.\d{5,}$/.test(c) ? String(Number(Number(c).toFixed(4))) : c
}

/** 所有工作表转成给 AI 看的文本：每张表一段，超出预算时保留开头和结尾 */
export function sheetsToText(sheets: { name: string; rows: string[][] }[], budget: number): string {
  if (!sheets.length) return '（文件里没有工作表）'
  const per = Math.max(4000, Math.floor(budget / sheets.length))
  return sheets
    .map((s) => {
      const cols = s.rows.reduce((m, r) => Math.max(m, r.length), 0)
      const head = `### 工作表「${s.name}」（${s.rows.length} 行 × ${cols} 列）`
      if (!s.rows.length) return `${head}\n（空表）`
      const lines = s.rows.map((r) => r.map(compactCell).join('\t'))
      const full = lines.join('\n')
      if (full.length <= per) return `${head}\n${full}`
      const top: string[] = []
      let used = 0
      let i = 0
      for (; i < lines.length && used + lines[i].length < per * 0.75; i++) {
        top.push(lines[i])
        used += lines[i].length + 1
      }
      const tail: string[] = []
      let tailUsed = 0
      for (let j = lines.length - 1; j >= i && tailUsed + lines[j].length < per * 0.25; j--) {
        tail.unshift(lines[j])
        tailUsed += lines[j].length + 1
      }
      const omitted = lines.length - top.length - tail.length
      return `${head}\n${top.join('\n')}\n…（中间省略 ${omitted} 行）…\n${tail.join('\n')}`
    })
    .join('\n\n')
}

/** 表格类型：文件名去掉扩展名、日期（含「12月18日」这类写法）和数字、空白符号；文件名全是数字时用工作表名 */
export function tableTypeKey(fileName: string, sheetNames: string[] = []): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/\d+\s*(年|月|日|号|期|周)/g, '')
      .replace(/\d+/g, '')
      .replace(/[\s\-_.()（）【】\[\]~～,，、:：#&+=@!！'"]+/g, '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .slice(0, 60)
  const key = clean(path.basename(fileName, path.extname(fileName)))
  if (key) return key
  const bySheets = clean(sheetNames.join('+'))
  return bySheets ? `表_${bySheets}` : '未命名表格'
}

function toCsv(rows: string[][]): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n')
}

/** 规则文件去掉 # 注释行和空行 */
function rulesForAi(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith('#'))
    .join('\n')
    .trim()
}

export class Tab5ReportBot {
  private running = false
  private pollAbort: AbortController | null = null
  private offset = 0
  private botUsername = ''
  private canReadAll: boolean | null = null
  private statusText = '未启动'
  private lastError = ''
  private reports: RbReport[] = []
  private summaries: RbSummary[] = []
  private busy = new Set<string>()
  private queue: string[] = []
  private working = false
  private saveTimer: NodeJS.Timeout | null = null
  private qa: RbQa[] = []
  /** 正在回答的群 */
  private qaBusyChats = new Set<string>()
  private qaActive = 0
  private qaQueue: (() => Promise<void>)[] = []
  private mediaGroups = new Map<string, { msgs: any[]; timer: ReturnType<typeof setTimeout> }>()
  private digests: RbDigest[] = []
  private digestTimer: NodeJS.Timeout | null = null
  private digestRunning = false
  /** 每个群里每个用户各自记住的默认查询站点（all / 201 / 106），互不干扰 */
  private userSiteScope = new Map<string, RbSiteScope>()
  /** 交互式「查会员 / 查单」待输入状态（key: chatId:userId，有效期 2 分钟） */
  private pendingLookup = new Map<string, { kind: 'user' | 'order'; scope: RbSiteScope; expiresAt: number }>()
  /** 正在手动触发同步的站点，防重复点击 */
  private syncInFlight = new Set<string>()

  constructor(
    private readonly getAnalyst: (siteId: Tab1SiteId) => Tab5AiAnalyst,
    private readonly notify: (state: RbState) => void,
    /** 各站点的库（Tab5 没启用该站点时为 null） */
    private readonly getContext: (siteId: Tab1SiteId) => Tab5AiContext | null = () => null,
    /** 写日报前让 Tab5 把该站点的日运营报表 / 会员投注再同步一次，保证是最新的 */
    private readonly refreshSite: (siteId: Tab1SiteId, date: string) => Promise<void> = async () => {}
  ) {
    this.load()
    this.ensureDataDir()
    // 上次退出时还在分析 / 排队的，改回「未分析」，需要的话手动再分析
    for (const r of this.reports) if (r.status === 'analyzing' || r.status === 'queued') r.status = 'received'
    if (this.readStored().enabled && this.getToken()) void this.start()
    this.digestTimer = setInterval(() => void this.checkDigestSchedule(), 30_000)
  }

  // ---------- 持久化 ----------

  private readStored(): Tab5StoredReportBotConfig {
    return readConfig().tab5ReportBot || {}
  }

  private writeStored(patch: Partial<Tab5StoredReportBotConfig>) {
    writeConfig({ tab5ReportBot: { ...this.readStored(), ...patch } })
  }

  private getToken(): string {
    const s = this.readStored()
    return decryptKey(s.tokenEnc, s.tokenPlain)
  }

  private root(): string {
    return path.join(app.getPath('userData'), 'tab5-report-bot')
  }

  private rulesDir(): string {
    return path.join(this.root(), 'rules')
  }

  private indexPath(): string {
    return path.join(this.root(), 'reports.json')
  }

  /** 建目录、写说明和默认通用规则（已有的不覆盖） */
  private ensureDataDir() {
    try {
      fs.mkdirSync(this.rulesDir(), { recursive: true })
      fs.mkdirSync(path.join(this.root(), 'tables'), { recursive: true })
      fs.writeFileSync(path.join(this.root(), 'README.md'), README, 'utf-8')
      const general = this.rulePath(GENERAL_RULES_NAME)
      if (!fs.existsSync(general)) fs.writeFileSync(general, DEFAULT_GENERAL_RULES, 'utf-8')
      const digestRules = this.rulePath(DIGEST_RULES_NAME)
      if (!fs.existsSync(digestRules)) fs.writeFileSync(digestRules, DEFAULT_DIGEST_RULES, 'utf-8')
    } catch (err) {
      console.error('[Tab5ReportBot] 建数据目录失败:', err)
    }
  }

  private load() {
    try {
      const p = this.indexPath()
      if (!fs.existsSync(p)) return
      const json = JSON.parse(fs.readFileSync(p, 'utf-8'))
      this.reports = Array.isArray(json?.reports) ? json.reports : []
      for (const r of this.reports) if (!r.project) r.project = projectOf(r.fileName)
      this.summaries = Array.isArray(json?.summaries) ? json.summaries : []
      this.qa = Array.isArray(json?.qa) ? json.qa : []
      // 上次退出时还在回答的，标成失败
      for (const q of this.qa) if (q.status === 'running') Object.assign(q, { status: 'error', error: '程序关闭，回答中断' })
      this.digests = Array.isArray(json?.digests) ? json.digests : []
      for (const d of this.digests) if (d.status === 'running') Object.assign(d, { status: 'error', error: '程序关闭，日报中断' })
    } catch (err) {
      console.error('[Tab5ReportBot] 读取表格索引失败:', err)
    }
  }

  private saveNow() {
    try {
      fs.mkdirSync(this.root(), { recursive: true })
      fs.writeFileSync(this.indexPath(), JSON.stringify({ reports: this.reports, summaries: this.summaries, qa: this.qa, digests: this.digests }, null, 1), 'utf-8')
    } catch (err) {
      console.error('[Tab5ReportBot] 保存表格索引失败:', err)
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveNow()
    }, 1_000)
  }

  private getConfig(): RbPublicConfig {
    const s = this.readStored()
    const token = this.getToken()
    return {
      enabled: !!s.enabled,
      hasToken: !!token,
      tokenMasked: maskKey(token),
      targetChatId: String(s.targetChatId || ''),
      sourceChatIds: String(s.sourceChatIds || ''),
      autoAnalyze: s.autoAnalyze !== false,
      autoSend: !!s.autoSend,
      aiSiteId: s.aiSiteId === '106' ? '106' : '201',
      maxChars: Math.min(3000, Math.max(200, Number(s.maxChars) || DEFAULT_MAX_CHARS)),
      qaEnabled: s.qaEnabled !== false,
      digestEnabled: s.digestEnabled !== false,
      digestTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.digestTime || '')) ? String(s.digestTime) : DEFAULT_DIGEST_TIME,
      digestSites: Array.isArray(s.digestSites) ? s.digestSites.filter((x): x is Tab1SiteId => x === '201' || x === '106') : ['201', '106'],
      digestLastRun: String(s.digestLastRun || ''),
    }
  }

  private getChats(): Record<string, RbChat> {
    return this.readStored().chats || {}
  }

  private analyst(): Tab5AiAnalyst {
    return this.getAnalyst(this.getConfig().aiSiteId)
  }

  // ---------- 规则 ----------

  private rulePath(typeKey: string): string {
    return path.join(this.rulesDir(), `${safeFileName(typeKey, 60)}.md`)
  }

  /** 读规则文件原文；typeKey 为空读通用规则 */
  public getRules(typeKey = ''): { typeKey: string; path: string; text: string } {
    const key = typeKey || GENERAL_RULES_NAME
    const p = this.rulePath(key)
    let text = ''
    try {
      if (fs.existsSync(p)) text = fs.readFileSync(p, 'utf-8')
    } catch {
      text = ''
    }
    return { typeKey: key, path: p, text }
  }

  /** 保存规则；专属规则内容清空时删掉文件 */
  public saveRules(typeKey: string, text: string): { typeKey: string; path: string; text: string } {
    const key = typeKey || GENERAL_RULES_NAME
    const p = this.rulePath(key)
    fs.mkdirSync(this.rulesDir(), { recursive: true })
    if (!String(text).trim() && key !== GENERAL_RULES_NAME) fs.rmSync(p, { force: true })
    else fs.writeFileSync(p, String(text), 'utf-8')
    return this.getRules(key)
  }

  // ---------- 状态 ----------

  public getState(): RbState {
    return {
      config: this.getConfig(),
      running: this.running,
      botUsername: this.botUsername,
      canReadAllGroupMessages: this.canReadAll,
      statusText: this.statusText,
      lastError: this.lastError,
      aiReady: this.analyst().isReady(),
      dataDir: this.root(),
      chats: Object.values(this.getChats()).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
      reports: this.reports.slice(0, STATE_REPORTS),
      totalReports: this.reports.length,
      summaries: this.summaries,
      busyIds: [...this.busy],
      qa: this.qa.slice(0, STATE_QA),
      qaChatIds: [...this.qaChatIds()],
      digests: this.digests.slice(0, 40),
    }
  }

  private emit() {
    this.notify(this.getState())
  }

  // ---------- 配置 ----------

  public async saveConfig(
    patch: Partial<Omit<RbPublicConfig, 'hasToken' | 'tokenMasked'>> & { token?: string | null }
  ): Promise<RbState> {
    const next: Partial<Tab5StoredReportBotConfig> = {}
    if (patch.token === null) {
      next.tokenEnc = undefined
      next.tokenPlain = undefined
    } else if (patch.token && patch.token.trim()) {
      const k = encryptKey(patch.token.trim())
      next.tokenEnc = k.enc
      next.tokenPlain = k.plain
      if (this.running) this.stop()
    }
    if (patch.enabled !== undefined) next.enabled = !!patch.enabled
    if (patch.targetChatId !== undefined) next.targetChatId = String(patch.targetChatId).trim()
    if (patch.sourceChatIds !== undefined) next.sourceChatIds = String(patch.sourceChatIds).trim()
    if (patch.autoAnalyze !== undefined) next.autoAnalyze = !!patch.autoAnalyze
    if (patch.autoSend !== undefined) next.autoSend = !!patch.autoSend
    if (patch.aiSiteId !== undefined) next.aiSiteId = patch.aiSiteId === '106' ? '106' : '201'
    if (patch.maxChars !== undefined) next.maxChars = Number(patch.maxChars) || DEFAULT_MAX_CHARS
    if (patch.qaEnabled !== undefined) next.qaEnabled = !!patch.qaEnabled
    if (patch.digestEnabled !== undefined) next.digestEnabled = !!patch.digestEnabled
    if (patch.digestTime !== undefined) {
      const t = String(patch.digestTime).trim()
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error('日报时间格式要是 HH:MM，比如 00:32')
      // 改了时间：今天如果还没到新时间，允许今天再跑一次
      if (t !== this.getConfig().digestTime && utc7HHMM(Date.now()) < t) next.digestLastRun = ''
      next.digestTime = t
    }
    if (patch.digestSites !== undefined) next.digestSites = (patch.digestSites || []).filter((x) => x === '201' || x === '106')
    this.writeStored(next)

    const shouldRun = !!this.readStored().enabled && !!this.getToken()
    if (shouldRun && !this.running) await this.start()
    else if (!shouldRun && this.running) this.stop()
    this.emit()
    return this.getState()
  }

  public removeChat(chatId: string): RbState {
    const chats = this.getChats()
    delete chats[String(chatId)]
    this.writeStored({ chats })
    this.emit()
    return this.getState()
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

  /** replyTo：回复（引用）群里的那条提问 */
  private replyParams(replyTo?: number) {
    return replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}
  }

  /** 返回发出的消息 ID（回复这些消息提问时能找回对应的报表） */
  private async sendText(chatId: string, text: string, replyTo?: number): Promise<number[]> {
    const ids: number[] = []
    for (const part of splitMessage(text)) {
      const m = await this.api<{ message_id: number }>('sendMessage', { chat_id: chatId, text: part, link_preview_options: { is_disabled: true }, ...this.replyParams(replyTo) })
      ids.push(Number(m?.message_id))
    }
    return ids
  }

  private async sendHtml(chatId: string, blocks: string[], replyTo?: number): Promise<number[]> {
    const ids: number[] = []
    for (const html of packTelegramMessages(blocks, TG_MESSAGE_LIMIT)) {
      try {
        const m = await this.api<{ message_id: number }>('sendMessage', {
          chat_id: chatId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...this.replyParams(replyTo),
        })
        ids.push(Number(m?.message_id))
      } catch (err: any) {
        // HTML 解析失败改发纯文字；群 ID 不对之类的错误照样抛出
        if (!/parse|entit|tag/i.test(String(err?.message || ''))) throw err
        ids.push(...(await this.sendText(chatId, htmlToPlain(html), replyTo)))
      }
    }
    return ids
  }

  /** 把 AI 导出的 CSV 作为附件发到群里 */
  private async sendDocument(chatId: string, file: Tab5AiExportFile, replyTo?: number) {
    const size = fs.statSync(file.path).size
    if (size > MAX_UPLOAD_BYTES) {
      await this.sendText(chatId, `📥 ${file.name} 超过 Telegram 50MB 上限，已保存在管理员电脑上。`, replyTo)
      return
    }
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('document', new Blob([new Uint8Array(fs.readFileSync(file.path))], { type: 'text/csv' }), file.name)
    form.append('caption', file.written < file.rowCount ? `📥 ${file.name}：共 ${file.rowCount} 行，文件包含前 ${file.written} 行` : `📥 ${file.name}：共 ${file.rowCount} 行`)
    if (replyTo) form.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }))
    const resp = await fetch(`${API_BASE}/bot${this.getToken()}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) })
    const json: any = await resp.json().catch(() => null)
    if (!json?.ok) throw new Error(json?.description || `HTTP ${resp.status}`)
  }

  private async sendPhoto(chatId: string, png: Buffer): Promise<number> {
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'table.png')
    const resp = await fetch(`${API_BASE}/bot${this.getToken()}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) })
    const json: any = await resp.json().catch(() => null)
    if (!json?.ok) throw new Error(json?.description || `HTTP ${resp.status}`)
    return Number(json.result?.message_id)
  }

  /** Markdown 转 Telegram HTML 发送，宽表格转图片；返回发出的全部消息 ID */
  private async sendMarkdown(chatId: string, markdown: string, footer: string, replyTo?: number): Promise<number[]> {
    const ids: number[] = []
    const blocks = markdownToTelegramBlocks(markdown)
    let pending: string[] = []
    for (const block of blocks) {
      if (block.kind === 'html') {
        pending.push(block.html)
        continue
      }
      if (pending.length) ids.push(...(await this.sendHtml(chatId, pending, replyTo)))
      pending = []
      try {
        ids.push(await this.sendPhoto(chatId, await renderTablePng(block.head, block.rows, block.rightAlign)))
      } catch {
        pending.push(block.preHtml)
      }
    }
    if (footer) pending.push(`<i>${escapeHtml(footer)}</i>`)
    if (pending.length) ids.push(...(await this.sendHtml(chatId, pending, replyTo)))
    return ids
  }

  // ---------- 启停 ----------

  private async start() {
    if (this.running) return
    this.running = true
    this.lastError = ''
    this.statusText = '正在连接 Telegram...'
    this.emit()
    const abort = new AbortController()
    this.pollAbort = abort
    try {
      const me = await this.api<{ username: string; can_read_all_group_messages?: boolean }>('getMe', {}, abort.signal)
      this.botUsername = me.username || ''
      this.canReadAll = typeof me.can_read_all_group_messages === 'boolean' ? me.can_read_all_group_messages : null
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
    // 注册常用斜杠命令提示（失败不影响运行）
    void this.api(
      'setMyCommands',
      {
        commands: [
          { command: 'menu', description: '弹出底部快捷查询菜单' },
          { command: 'u', description: '查会员档案（用法：/u 账号或ID）' },
          { command: 'o', description: '查充提订单（用法：/o 订单号）' },
          { command: 'chatid', description: '查看当前群 ID' },
        ],
      },
      abort.signal
    ).catch(() => {})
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
    for (const id of this.busy) this.analyst().stop(`rb:${id}`)
    for (const chatId of this.qaBusyChats) this.analyst().stop(`rbqa:${chatId}`)
    if (this.digestTimer) {
      clearInterval(this.digestTimer)
      this.digestTimer = null
    }
    for (const d of this.digests) if (d.status === 'running') this.getAnalyst(d.siteId).stop(`rbdigest:${d.siteId}`)
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.saveNow()
  }

  private async pollLoop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const updates = await this.api<any[]>(
          'getUpdates',
          {
            offset: this.offset,
            timeout: POLL_TIMEOUT_SEC,
            allowed_updates: ['message', 'channel_post', 'my_chat_member', 'callback_query'],
          },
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
          void this.handleUpdate(u).catch((err) => console.error('[Tab5ReportBot] 处理消息失败:', err))
        }
      } catch (err: any) {
        if (signal.aborted) break
        const msg = String(err?.message || err)
        this.lastError = /conflict|terminated by other/i.test(msg)
          ? `这个 Bot Token 正被别的程序使用（比如 201 / 106 的问答机器人也填了同一个 Token），请给表格分析单独建一个机器人。（${RETRY_DELAY_MS / 1000} 秒后重试）`
          : `接收消息失败：${msg}（${RETRY_DELAY_MS / 1000} 秒后重试）`
        this.emit()
        await sleep(RETRY_DELAY_MS, signal)
      }
    }
  }

  // ---------- 消息处理 ----------

  private touchChat(chat: any): RbChat | null {
    const id = String(chat?.id ?? '')
    if (!id || chat?.type === 'private') return null
    const chats = this.getChats()
    const c: RbChat = chats[id] || { id, title: '', type: '', lastSeenAt: 0 }
    c.title = String(chat.title || c.title || id)
    c.type = String(chat.type || c.type)
    c.lastSeenAt = Date.now()
    chats[id] = c
    this.writeStored({ chats })
    return c
  }

  private isSourceChat(chatId: string): boolean {
    const list = this.getConfig()
      .sourceChatIds.split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    return list.length === 0 || list.includes(chatId)
  }

  private async handleUpdate(update: any) {
    if (update?.my_chat_member) {
      // 被拉进群 / 移出群：记下群信息，界面上就能看到群 ID
      this.touchChat(update.my_chat_member.chat)
      this.emit()
      return
    }
    if (update?.callback_query) {
      await this.handleCallbackQuery(update.callback_query)
      return
    }
    const msg = update?.message || update?.channel_post
    if (!msg) return
    const chat = this.touchChat(msg.chat)
    const text = String(msg.text || msg.caption || '').trim()
    const cmdMatch = /^\/([a-zA-Z_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text)
    const cmd = cmdMatch?.[1]?.toLowerCase() || ''
    const cmdTarget = cmdMatch?.[2]?.toLowerCase() || ''
    const cmdArg = (cmdMatch?.[3] || '').trim()
    const isForOtherBot = Boolean(cmdTarget && this.botUsername && cmdTarget !== this.botUsername.toLowerCase())

    if (cmd === 'chatid' && chat && !isForOtherBot) {
      await this.sendText(String(msg.chat.id), `本群 ID：${msg.chat.id}\n群名：${chat.title}`).catch(() => {})
      this.emit()
      return
    }
    // 私聊不回复（只在配置的群里用）
    if (!chat) return
    this.emit()

    // 已配置群里的快捷菜单命令、底部按钮与交互式查询
    if (!msg.from?.is_bot && !isForOtherBot && this.qaChatIds().has(chat.id)) {
      const userId = Number(msg.from?.id || 0)
      if (cmd === 'menu' || cmd === 'start') {
        await this.sendMenuKeyboard(chat.id, Number(msg.message_id))
        return
      }
      if (cmd === 'u') {
        const scope = this.getUserScope(chat.id, userId)
        if (!cmdArg) {
          this.setPendingLookup(chat.id, userId, 'user', scope)
          await this.sendText(
            chat.id,
            `👤 请直接发送要查的【会员账号或会员 ID】（当前范围：${scopeLabel(scope)}，2 分钟内有效；发「取消」可退出）`,
            Number(msg.message_id)
          ).catch(() => {})
        } else {
          await this.sendMenuPayload(chat.id, buildUserLookup(cmdArg, this.availableMenuSites(), scope), Number(msg.message_id))
        }
        return
      }
      if (cmd === 'o') {
        const scope = this.getUserScope(chat.id, userId)
        if (!cmdArg) {
          this.setPendingLookup(chat.id, userId, 'order', scope)
          await this.sendText(
            chat.id,
            `🧾 请直接发送要查的【充值/提现订单号】（当前范围：${scopeLabel(scope)}，2 分钟内有效；发「取消」可退出）`,
            Number(msg.message_id)
          ).catch(() => {})
        } else {
          await this.sendMenuPayload(chat.id, buildOrderLookup(cmdArg, this.availableMenuSites(), scope), Number(msg.message_id))
        }
        return
      }

      // 底部常驻快捷键盘按钮
      if (text && RB_MENU_BTN_SET.has(text)) {
        await this.handleMenuButton(chat, msg, text)
        return
      }

      // 交互式查会员 / 查订单：承接用户刚刚点击「查会员档案 / 查充提订单号」后的下一条输入
      if (text && !text.startsWith('/') && !this.mentionsBot(msg)) {
        const pKey = `${chat.id}:${userId}`
        const pending = this.pendingLookup.get(pKey)
        if (pending) {
          if (Date.now() > pending.expiresAt) {
            this.pendingLookup.delete(pKey)
          } else {
            this.pendingLookup.delete(pKey)
            if (/^(取消|退出|cancel)$/i.test(text)) {
              await this.sendText(chat.id, '已取消本次查询。', Number(msg.message_id)).catch(() => {})
              return
            }
            const sites = this.availableMenuSites()
            const payload =
              pending.kind === 'user'
                ? buildUserLookup(text, sites, pending.scope)
                : buildOrderLookup(text, sites, pending.scope)
            await this.sendMenuPayload(chat.id, payload, Number(msg.message_id))
            return
          }
        }
      }
    }

    // 相册：每张图 / 每个文件是一条消息，@机器人 的说明只在其中一条上，收齐后一起处理
    const groupId = msg.media_group_id
    if (!groupId) return this.handleMessages(chat, [msg])
    const key = `${chat.id}:${groupId}`
    const group = this.mediaGroups.get(key)
    if (group) clearTimeout(group.timer)
    const msgs = [...(group?.msgs || []), msg]
    const timer = setTimeout(() => {
      this.mediaGroups.delete(key)
      msgs.sort((a, b) => Number(a.message_id) - Number(b.message_id))
      void this.handleMessages(chat, msgs).catch((err) => console.error('[Tab5ReportBot] 处理消息失败:', err))
    }, MEDIA_GROUP_WAIT_MS)
    this.mediaGroups.set(key, { msgs, timer })
  }

  // ---------- 底部快捷键盘 + 多层级内联菜单 ----------

  private availableMenuSites(): RbSiteDbInfo[] {
    const out: RbSiteDbInfo[] = []
    for (const id of ['201', '106'] as Tab1SiteId[]) {
      const ctx = this.getContext(id)
      if (ctx?.dbPath) {
        out.push({ id, label: ctx.siteLabel, currency: ctx.currency, dbPath: ctx.dbPath })
      }
    }
    return out
  }

  private getUserScope(chatId: string, userId: number): RbSiteScope {
    const saved = this.userSiteScope.get(`${chatId}:${userId}`)
    const avail = this.availableMenuSites()
    if (saved) {
      if (saved === 'all' && avail.length > 1) return 'all'
      if (avail.some((s) => s.id === saved)) return saved
    }
    return avail.length === 1 ? avail[0].id : 'all'
  }

  private setPendingLookup(chatId: string, userId: number, kind: 'user' | 'order', scope: RbSiteScope) {
    this.pendingLookup.set(`${chatId}:${userId}`, { kind, scope, expiresAt: Date.now() + 2 * 60_000 })
  }

  private async sendHtmlWithMarkup(chatId: string, html: string, replyMarkup?: any, replyTo?: number): Promise<number | null> {
    try {
      const m = await this.api<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        ...this.replyParams(replyTo),
      })
      return Number(m?.message_id || 0) || null
    } catch (err: any) {
      if (!/parse|entit|tag/i.test(String(err?.message || ''))) throw err
      const m = await this.api<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: htmlToPlain(html),
        link_preview_options: { is_disabled: true },
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        ...this.replyParams(replyTo),
      })
      return Number(m?.message_id || 0) || null
    }
  }

  private async editHtmlWithMarkup(
    chatId: string,
    messageId: number,
    html: string,
    inlineKeyboard?: TgInlineButton[][]
  ): Promise<void> {
    try {
      await this.api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
      })
    } catch (err: any) {
      const msg = String(err?.message || '')
      if (/message is not modified/i.test(msg)) return
      if (/parse|entit|tag/i.test(msg)) {
        await this.api('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: htmlToPlain(html),
          link_preview_options: { is_disabled: true },
          ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
        }).catch(() => {})
        return
      }
      throw err
    }
  }

  private async answerCallback(callbackQueryId: string, text?: string, showAlert = false): Promise<void> {
    await this.api('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 190) } : {}),
      ...(showAlert ? { show_alert: true } : {}),
    }).catch(() => {})
  }

  private async sendMenuPayload(chatId: string, payload: RbMenuPayload, replyTo?: number) {
    await this.sendHtmlWithMarkup(
      chatId,
      payload.html,
      payload.inlineKeyboard.length ? { inline_keyboard: payload.inlineKeyboard } : undefined,
      replyTo
    )
  }

  /** 向指定群（默认「发送到群」）发送底部常驻快捷菜单键盘 */
  public async sendMenuKeyboard(chatId?: string, replyTo?: number): Promise<{ ok: boolean; error?: string }> {
    const target = String(chatId || this.getConfig().targetChatId || '').trim()
    if (!target) return { ok: false, error: '还没填发送的群 ID' }
    if (!this.getToken()) return { ok: false, error: '还没填 Bot Token' }
    try {
      const avail = this.availableMenuSites()
      const siteText = avail.length ? avail.map((s) => s.id).join(' / ') : '暂未启用'
      const text = [
        `🧭 <b>201 / 106 运营数据快捷菜单已就绪</b>`,
        `已接入本地库：<b>${escHtml(siteText)}</b>（毫秒级直查，不消耗 AI 额度）`,
        ``,
        `• 点击底部按钮可打开多级菜单、切换单站（201 / 106）或双站`,
        `• 快捷查会员：<code>/u 账号</code> ｜ 快捷查单号：<code>/o 单号</code>`,
        `• 复杂问题可直接 <code>@${escHtml(this.botUsername || '机器人')} + 问题</code> 交由 AI 分析`,
      ].join('\n')
      await this.sendHtmlWithMarkup(target, text, buildMainReplyKeyboard(), replyTo)
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  private async handleMenuButton(chat: RbChat, msg: any, text: string) {
    const userId = Number(msg.from?.id || 0)
    const replyTo = Number(msg.message_id)
    const scope = this.getUserScope(chat.id, userId)
    const sites = this.availableMenuSites()

    switch (text) {
      case RB_MENU_BTN.OVERVIEW:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('ov', scope, sites), replyTo)
        return
      case RB_MENU_BTN.PAY:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('pay', scope, sites), replyTo)
        return
      case RB_MENU_BTN.USERS:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('usr', scope, sites), replyTo)
        return
      case RB_MENU_BTN.CHANNEL:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('ch', scope, sites), replyTo)
        return
      case RB_MENU_BTN.LOOKUP:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('find', scope, sites), replyTo)
        return
      case RB_MENU_BTN.SYSTEM:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('sys', scope, sites), replyTo)
        return
      case RB_MENU_BTN.REALTIME:
        await this.sendMenuPayload(chat.id, runQuickQuery('rt', scope, '', sites), replyTo)
        return
      case RB_MENU_BTN.SITE:
        await this.sendMenuPayload(chat.id, buildCategoryMenu('site', scope, sites), replyTo)
        return
    }
  }

  private buildRecentReportsPayload(chatId: string): RbMenuPayload {
    const list = this.reports.filter((r) => r.chatId === chatId || r.sentChatId === chatId).slice(0, 5)
    const lines: string[] = [`📑 <b>本群最近收到的报表</b>（最新 5 份）`]
    const kb: TgInlineButton[][] = []
    if (!list.length) {
      lines.push(``, `本群暂未收到任何 Excel / CSV 报表文件。`)
    } else {
      lines.push(``)
      const btnRow: TgInlineButton[] = []
      list.forEach((r, idx) => {
        const status = r.status === 'done' ? '✅已分析' : r.status === 'analyzing' ? '⏳分析中' : r.status === 'error' ? '❌失败' : '📄未分析'
        lines.push(
          `${idx + 1}. <code>${escHtml(r.fileName)}</code> · ${status}${r.dataDate ? ` · 最新日 ${escHtml(r.dataDate)}` : ''}`
        )
        btnRow.push({ text: `🔄 重分析 #${idx + 1}`, callback_data: `rbm:act:reanalyze:${idx}` })
        if (btnRow.length === 2 || idx === list.length - 1) {
          kb.push([...btnRow])
          btnRow.length = 0
        }
      })
    }
    kb.push([
      { text: '🔄 刷新列表', callback_data: 'rbm:act:reports' },
      { text: '« 返回系统菜单', callback_data: 'rbm:m:sys:all' },
    ])
    return { html: lines.join('\n'), inlineKeyboard: kb }
  }

  private async triggerMenuAiDiagnosis(
    chat: RbChat,
    from: any,
    replyTo: number,
    topic: string,
    scope: RbSiteScope
  ) {
    if (!this.getConfig().qaEnabled) {
      await this.sendText(chat.id, '❌ 当前未开启「群里提问」，无法调用 AI 解读。', replyTo).catch(() => {})
      return
    }
    if (this.qaBusyChats.has(chat.id)) {
      await this.sendText(chat.id, '⏳ 本群上一个 AI 问题还在分析中，请稍候再试。', replyTo).catch(() => {})
      return
    }
    if (!this.analyst().isReady()) {
      await this.sendText(chat.id, `❌ ${this.getConfig().aiSiteId} 的 AI 设置还没填 API Key。`, replyTo).catch(() => {})
      return
    }
    const today = utc7NowDate()
    const siteHint = scope === 'all' ? '201 和 106 两个站点' : `${scope} 站点`
    const question =
      topic === 'risk'
        ? `请立刻排查 ${siteHint} 今天（${today} 截至目前实时数据）的风控异常：充提差、杀率、通道成功率、大额提现和新号出款，分站点给出精简结论和建议。`
        : topic === 'yd'
          ? `请分析 ${siteHint} 昨天的整体经营表现，对比前一天和前7天均值，指出主要异常、亮点与原因。`
          : `请结合 ${siteHint} 今天（${today} 截至目前实时数据）的充提、杀率、首充和通道成功率，做一个精简的实时经营诊断。`

    const q: RbQa = {
      id: `${chat.id}_${replyTo}_${Date.now()}`,
      chatId: chat.id,
      chatTitle: chat.title,
      fromName: `${from?.first_name || ''} ${from?.last_name || ''}`.trim() || (from?.username ? `@${from.username}` : '群成员'),
      fromId: Number(from?.id || 0),
      messageId: replyTo,
      question,
      files: [],
      status: 'running',
      at: Date.now(),
    }
    this.qa.unshift(q)
    this.qa.splice(MAX_QA)
    this.qaBusyChats.add(chat.id)
    this.emit()
    // 把卡片上程序已算好的数字一起交给 AI（今天用的是订单明细实时汇总，不是 00:30 的日报快照），AI 在此基础上解读，需要时再查库
    let card = ''
    try {
      const [kind, arg] = topic === 'risk' ? ['risk', 'today'] : topic === 'yd' ? ['yd', ''] : ['rt', '']
      card = htmlToPlain(runQuickQuery(kind, scope, arg, this.availableMenuSites()).html)
    } catch {
      card = ''
    }
    const run = () =>
      this.answerQuestion(q, [], card ? `【机器人刚发的数据卡片，程序已算好，数字以此为准】\n${card}`.slice(0, 3000) : '', null)
    if (this.qaActive < QA_MAX_CONCURRENT) void this.runQa(run)
    else this.qaQueue.push(run)
  }

  private async handleCallbackQuery(cq: any) {
    const cqId = String(cq?.id || '')
    const data = String(cq?.data || '')
    const msg = cq?.message
    const chatId = String(msg?.chat?.id ?? '')
    const messageId = Number(msg?.message_id || 0)
    const userId = Number(cq?.from?.id || 0)
    if (!cqId || !data.startsWith('rbm:')) return

    // 没开通的群不回复（只结束按钮的转圈）
    if (!chatId || !this.qaChatIds().has(chatId)) {
      await this.answerCallback(cqId).catch(() => {})
      return
    }

    const chat: RbChat = this.touchChat(msg.chat) || { id: chatId, title: String(msg?.chat?.title || chatId), type: String(msg?.chat?.type || 'group'), lastSeenAt: Date.now() }
    const sites = this.availableMenuSites()
    const parts = data.split(':')
    const action = parts[1]

    try {
      if (action === 'm') {
        const cat = parts[2] as 'ov' | 'pay' | 'usr' | 'ch' | 'find' | 'sys' | 'site'
        const scope = normalizeScope(parts[3])
        const payload = buildCategoryMenu(cat, scope, sites)
        await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
        await this.answerCallback(cqId)
        return
      }

      if (action === 'setsite') {
        const scope = normalizeScope(parts[2])
        this.userSiteScope.set(`${chatId}:${userId}`, scope)
        const payload = buildCategoryMenu('site', scope, sites)
        await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
        await this.answerCallback(cqId, `已切换你的默认站点：${scopeLabel(scope)}`)
        return
      }

      if (action === 'q') {
        const kind = parts[2] || 'rt'
        const scope = normalizeScope(parts[3])
        const arg = parts[4] || ''
        const payload = runQuickQuery(kind, scope, arg, sites)
        await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
        await this.answerCallback(cqId, '已更新')
        return
      }

      if (action === 'lu') {
        const kind = parts[2] === 'o' ? 'order' : 'user'
        const scope = normalizeScope(parts[3])
        const query = parts.slice(4).join(':')
        const payload =
          kind === 'user'
            ? buildUserLookup(query, sites, scope)
            : buildOrderLookup(query, sites, scope)
        await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
        await this.answerCallback(cqId, '已切换')
        return
      }

      if (action === 'ask') {
        const kind = parts[2] === 'order' ? 'order' : 'user'
        const scope = normalizeScope(parts[3])
        this.setPendingLookup(chatId, userId, kind, scope)
        const who = cq?.from?.first_name ? `${escHtml(cq.from.first_name)}，` : ''
        const tip =
          kind === 'user'
            ? `👤 ${who}请直接发送要查的<b>会员账号或会员 ID</b>（范围：${escHtml(scopeLabel(scope))}，2 分钟内有效；发「取消」可退出）`
            : `🧾 ${who}请直接发送要查的<b>充值/提现订单号</b>（范围：${escHtml(scopeLabel(scope))}，2 分钟内有效；发「取消」可退出）`
        await this.sendHtmlWithMarkup(chatId, tip)
        await this.answerCallback(cqId, '请在群里直接发送要查的内容')
        return
      }

      if (action === 'act') {
        const sub = parts[2]
        const arg = parts[3] || 'all'
        if (sub === 'digest') {
          if (this.digestRunning) {
            await this.answerCallback(cqId, '日报正在生成中，请稍候', true)
            return
          }
          const siteId = arg === '201' || arg === '106' ? (arg as Tab1SiteId) : undefined
          await this.answerCallback(cqId, `开始生成 ${siteId ? `${siteId} 站点` : '双站'} 昨日 AI 日报`)
          await this.sendText(
            chatId,
            `🤖 正在同步并生成【${siteId ? `${siteId} 站点` : '201 + 106'}】昨日 AI 日报，完成后将自动发送…`,
            messageId
          ).catch(() => {})
          await this.runDigestNow(siteId, undefined, chatId)
          return
        }

        if (sub === 'ai') {
          const topic = arg
          const scope = normalizeScope(parts[4])
          await this.answerCallback(cqId, '已交给 AI 分析，请稍候…')
          await this.triggerMenuAiDiagnosis(chat, cq.from, messageId, topic, scope)
          return
        }

        if (sub === 'reports') {
          const payload = this.buildRecentReportsPayload(chatId)
          await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
          await this.answerCallback(cqId)
          return
        }

        if (sub === 'reanalyze') {
          const idx = Number(arg)
          const list = this.reports.filter((r) => r.chatId === chatId || r.sentChatId === chatId).slice(0, 5)
          const r = Number.isInteger(idx) ? list[idx] : undefined
          if (!r) {
            await this.answerCallback(cqId, '未找到对应报表', true)
            return
          }
          await this.answerCallback(cqId, `开始重新分析：${r.fileName}`)
          await this.sendText(chatId, `🤖 正在重新分析报表：${r.fileName}…`, messageId).catch(() => {})
          void this.analyzeNow(r.id, true)
          return
        }

        if (sub === 'syncstatus') {
          const payload = buildSyncStatus(sites)
          await this.editHtmlWithMarkup(chatId, messageId, payload.html, payload.inlineKeyboard)
          await this.answerCallback(cqId, '已刷新同步状态')
          return
        }

        if (sub === 'syncnow') {
          const scope = normalizeScope(arg)
          const targetSites: Tab1SiteId[] =
            scope === 'all' ? sites.map((s) => s.id) : sites.filter((s) => s.id === scope).map((s) => s.id)
          if (!targetSites.length) {
            await this.answerCallback(cqId, '没有可同步的站点', true)
            return
          }
          const busy = targetSites.filter((id) => this.syncInFlight.has(id))
          if (busy.length === targetSites.length) {
            await this.answerCallback(cqId, `${busy.join('/')} 正在同步中，请稍候`, true)
            return
          }
          await this.answerCallback(cqId, `开始同步 ${targetSites.join(' / ')} 日运营报表…`)
          const today = utc7NowDate()
          const todo = targetSites.filter((id) => !this.syncInFlight.has(id))
          for (const id of todo) this.syncInFlight.add(id)
          void (async () => {
            const results: string[] = []
            for (const id of todo) {
              try {
                await this.refreshSite(id, today)
                results.push(`✅ ${id} 同步完成`)
              } catch (err: any) {
                results.push(`❌ ${id} 同步失败：${err?.message || err}`)
              } finally {
                this.syncInFlight.delete(id)
              }
            }
            await this.sendText(chatId, `🔄 日运营报表同步结果：\n${results.join('\n')}`).catch(() => {})
          })()
          return
        }

        if (sub === 'hidekb') {
          await this.answerCallback(cqId, '已收起底部菜单')
          await this.sendHtmlWithMarkup(
            chatId,
            '🧹 已收起底部快捷菜单，随时发送 <code>/menu</code> 可重新呼出。',
            { remove_keyboard: true }
          )
          return
        }
      }

      await this.answerCallback(cqId)
    } catch (err: any) {
      await this.answerCallback(cqId, `操作失败：${err?.message || err}`, true)
    }
  }

  /** 一条消息或一个相册：@机器人 的是提问，否则按表格保存 / 分析 */
  private async handleMessages(chat: RbChat, msgs: any[]) {
    if (msgs.some((m) => this.mentionsBot(m))) return this.handleQuestion(chat, msgs)
    for (const msg of msgs) await this.saveTableFromMessage(chat, msg)
  }

  private async saveTableFromMessage(chat: RbChat, msg: any) {
    const doc = msg.document
    if (!doc?.file_id) return
    const fileName = String(doc.file_name || `file_${msg.message_id}`)
    const ext = path.extname(fileName).toLowerCase()
    if (!TABLE_EXTS.has(ext) && ext !== '.xls') return
    if (!this.isSourceChat(chat.id)) return

    try {
      const report = await this.saveReport(msg, chat, doc, fileName)
      if (report.status !== 'error' && this.getConfig().autoAnalyze) this.enqueue(report.id)
    } catch (err: any) {
      this.lastError = `保存表格失败（${fileName}）：${err?.message || err}`
      this.emit()
    }
  }

  /** 下载表格，按「日期 / 时间_文件名」存一个目录：原文件、每个工作表的 CSV、meta.json */
  private async saveReport(msg: any, chat: RbChat, doc: any, fileName: string): Promise<RbReport> {
    if (Number(doc.file_size || 0) > MAX_FILE_BYTES) throw new Error('文件超过 20MB，机器人无法下载')
    const info = await this.api<{ file_path: string }>('getFile', { file_id: doc.file_id })
    const resp = await fetch(`${API_BASE}/file/bot${this.getToken()}/${info.file_path}`, { signal: AbortSignal.timeout(120_000) })
    if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`)
    const buf = Buffer.from(await resp.arrayBuffer())

    const receivedAt = Date.now()
    const stamp = new Date(receivedAt + 7 * 3600_000).toISOString().slice(11, 19).replace(/:/g, '')
    const ext = path.extname(fileName).toLowerCase()
    let dir = path.join(this.root(), 'tables', utc7Date(receivedAt), `${stamp}_${safeFileName(path.basename(fileName, ext), 60)}`)
    if (fs.existsSync(dir)) dir += `_${msg.message_id}`
    fs.mkdirSync(path.join(dir, 'sheets'), { recursive: true })
    const filePath = path.join(dir, `original${ext}`)
    fs.writeFileSync(filePath, buf)

    const from = msg.from || {}
    const report: RbReport = {
      id: `${chat.id}_${msg.message_id}_${receivedAt}`,
      chatId: chat.id,
      chatTitle: chat.title,
      fromName: `${from.first_name || ''} ${from.last_name || ''}`.trim() || (from.username ? `@${from.username}` : String(msg.sender_chat?.title || '')),
      fileName,
      typeKey: tableTypeKey(fileName),
      project: projectOf(fileName),
      dir,
      path: filePath,
      size: buf.length,
      caption: String(msg.caption || '').slice(0, 500),
      messageId: Number(msg.message_id),
      receivedAt,
      sheets: [],
      status: 'received',
    }
    try {
      const sheets = readReportSheets(filePath, fileName)
      report.typeKey = tableTypeKey(fileName, sheets.map((s) => s.name))
      report.dataDate = buildDailyComparison(sheets)?.latestDate
      report.sheets = sheets.map((s, i) => {
        const csvPath = path.join(dir, 'sheets', `${String(i + 1).padStart(2, '0')}_${safeFileName(s.name, 50)}.csv`)
        fs.writeFileSync(csvPath, toCsv(s.rows), 'utf-8')
        return { name: s.name, rows: s.rows.length, cols: s.rows.reduce((m, r) => Math.max(m, r.length), 0), csvPath }
      })
    } catch (err: any) {
      report.status = 'error'
      report.error = err?.message || String(err)
    }
    this.writeMeta(report)
    this.reports.unshift(report)
    this.scheduleSave()
    this.emit()
    return report
  }

  private writeMeta(r: RbReport) {
    try {
      const meta = {
        id: r.id,
        fileName: r.fileName,
        typeKey: r.typeKey,
        chatId: r.chatId,
        chatTitle: r.chatTitle,
        fromName: r.fromName,
        caption: r.caption,
        receivedAt: utc7Text(r.receivedAt) + ' (UTC+7)',
        size: r.size,
        status: r.status,
        error: r.error,
        sheets: r.sheets.map((s) => ({ name: s.name, rows: s.rows, cols: s.cols, csv: s.csvPath ? path.relative(r.dir, s.csvPath) : undefined })),
        analyzedAt: r.analyzedAt ? utc7Text(r.analyzedAt) + ' (UTC+7)' : undefined,
        model: r.model,
        compareWith: r.compareWithName,
      }
      fs.writeFileSync(path.join(r.dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8')
    } catch (err) {
      console.error('[Tab5ReportBot] 写 meta.json 失败:', err)
    }
  }

  // ---------- 群里 @机器人 提问 ----------

  /** 可以提问的群：「只监听这些群」+「发送到群」；都没填就没有（不会对机器人所在的所有群开放） */
  private qaChatIds(): Set<string> {
    const cfg = this.getConfig()
    const ids = cfg.sourceChatIds
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (cfg.targetChatId) ids.push(cfg.targetChatId)
    return new Set(ids)
  }

  /** 消息里 @了机器人，或者是回复机器人的消息（追问） */
  private mentionsBot(msg: any): boolean {
    const name = this.botUsername.toLowerCase()
    if (!name || msg?.from?.is_bot) return false
    const text = String(msg?.text ?? msg?.caption ?? '')
    const ents: any[] = msg?.entities || msg?.caption_entities || []
    if (ents.some((e) => e?.type === 'mention' && text.substr(Number(e.offset), Number(e.length)).toLowerCase() === `@${name}`)) return true
    return String(msg?.reply_to_message?.from?.username || '').toLowerCase() === name
  }

  private async handleQuestion(chat: RbChat, msgs: any[]) {
    const cfg = this.getConfig()
    if (!cfg.qaEnabled) return
    const first = msgs.find((m) => m?.text || m?.caption) || msgs[0]
    const replyTo = Number(first.message_id)
    const reply = (text: string) => this.sendText(chat.id, text, replyTo).catch(() => {})

    // 没开通的群不回复
    if (!this.qaChatIds().has(chat.id)) return
    const question = String(first.text || first.caption || '')
      .replace(new RegExp(`@${this.botUsername}\\b`, 'gi'), '')
      .trim()
    // 文件：这次一起发的，加上回复的那条消息里的（回复的是机器人自己的回答时不算）
    const fileMsgs = msgs.filter((m) => fileFromMessage(m))
    const replied = first.reply_to_message
    const repliedIsBot = String(replied?.from?.username || '').toLowerCase() === this.botUsername.toLowerCase()
    // 回复的是机器人收过的报表文件，或机器人发的分析消息：直接用本机存的那份报表
    let linked = replied ? this.findReportByMessage(chat.id, Number(replied.message_id)) : null
    if (replied && !linked && fileFromMessage(replied)) fileMsgs.push(replied)
    const quoted = replied && !fileFromMessage(replied) ? String(replied.text || replied.caption || '') : ''
    // 没发文件、问的又像是「这个报表 / 上面 / 重新分析」：用本群最近一份报表
    if (!linked && fileMsgs.length === 0 && REPORT_WORDS.test(question)) linked = this.latestReportFor(chat.id)

    if (!question && fileMsgs.length === 0) {
      await reply(QA_HELP.replace(/\{bot\}/g, this.botUsername))
      return
    }
    if (this.qaBusyChats.has(chat.id)) {
      await reply('⏳ 本群上一个问题还在分析，请等它回复后再问。')
      return
    }
    if (!this.analyst().isReady()) {
      await reply(`❌ ${cfg.aiSiteId} 的 AI 设置还没填 API Key，暂时不能回答。`)
      return
    }
    const from = first.from || {}
    const q: RbQa = {
      id: `${chat.id}_${replyTo}_${Date.now()}`,
      chatId: chat.id,
      chatTitle: chat.title,
      fromName: `${from.first_name || ''} ${from.last_name || ''}`.trim() || (from.username ? `@${from.username}` : '未知'),
      fromId: Number(from.id || 0),
      messageId: replyTo,
      question: question || '请分析这些文件',
      files: [],
      reportFile: linked?.fileName,
      status: 'running',
      at: Date.now(),
    }
    this.qa.unshift(q)
    this.qa.splice(MAX_QA)
    this.qaBusyChats.add(chat.id)
    this.emit()
    const run = () => this.answerQuestion(q, fileMsgs, repliedIsBot ? quoted.slice(0, 3000) : quoted.slice(0, 2000), linked)
    if (this.qaActive < QA_MAX_CONCURRENT) void this.runQa(run)
    else {
      this.qaQueue.push(run)
      await reply(`⏳ 前面还有 ${this.qaQueue.length} 个问题在排队，请稍候。`)
    }
  }

  private async runQa(run: () => Promise<void>) {
    this.qaActive++
    try {
      await run()
    } finally {
      this.qaActive--
      const next = this.qaQueue.shift()
      if (next) void this.runQa(next)
    }
  }

  /** 201 / 106 两个库都给 AI（Tab5 里没启用的站点不给） */
  private buildQaContext(): Tab5AiContext | null {
    const list = (['201', '106'] as Tab1SiteId[])
      .map((id) => ({ id, c: this.getContext(id) }))
      .filter((x): x is { id: Tab1SiteId; c: Tab5AiContext } => !!x.c)
    if (!list.length) return null
    return {
      ...list[0].c,
      siteLabel: list.map((x) => x.id).join(' + '),
      sites: list.map((x) => ({ id: x.id, siteLabel: x.c.siteLabel, currency: x.c.currency, dbPath: x.c.dbPath })),
    }
  }

  /** 下载提问带的文件到 qa/<日期>/ */
  private async downloadQaFile(msg: any, file: TgFile): Promise<{ name: string; path: string; size: number; mime: string }> {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} 超过 20MB，机器人无法下载`)
    const info = await this.api<{ file_path: string }>('getFile', { file_id: file.fileId })
    const resp = await fetch(`${API_BASE}/file/bot${this.getToken()}/${info.file_path}`, { signal: AbortSignal.timeout(120_000) })
    if (!resp.ok) throw new Error(`${file.name} 下载失败 HTTP ${resp.status}`)
    const buf = Buffer.from(await resp.arrayBuffer())
    const now = Date.now()
    const dir = path.join(this.root(), 'qa', utc7Date(now))
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date(now + 7 * 3600_000).toISOString().slice(11, 19).replace(/:/g, '')
    const filePath = path.join(dir, `${stamp}_${msg.message_id}_${safeFileName(file.name, 80)}`)
    fs.writeFileSync(filePath, buf)
    return { name: file.name, path: filePath, size: buf.length, mime: file.mime }
  }

  /** 表格用这里的读法（每个工作表都读，按日的表带上最新一天对比）；其他交给通用附件转换（图片、PDF、文本） */
  private toAiAttachment(f: { name: string; path: string; mime: string }): Tab5AiAttachment {
    const ext = path.extname(f.name).toLowerCase()
    if (TABLE_EXTS.has(ext)) {
      const sheets = readReportSheets(f.path, f.name)
      const daily = buildDailyComparison(sheets)
      const data = daily
        ? `# 最新一天（${daily.latestDate}）对比（程序已算好）\n${daily.text}\n\n# 原始表格（按日的表只保留最近 15 天）\n${sheetsToText(daily.recentSheets, 60_000)}`
        : sheetsToText(sheets, CURRENT_BUDGET_CHARS)
      return { name: f.name, kind: 'text', mediaType: 'text/plain', data }
    }
    return attachmentFromBuffer(f.name, f.mime, fs.readFileSync(f.path))
  }

  private async answerQuestion(q: RbQa, fileMsgs: any[], quoted: string, linked: RbReport | null) {
    const typing = () => void this.api('sendChatAction', { chat_id: q.chatId, action: 'typing' }).catch(() => {})
    typing()
    const timer = setInterval(typing, 4_500)
    try {
      const atts: Tab5AiAttachment[] = []
      let total = 0
      for (const m of fileMsgs) {
        const saved = await this.downloadQaFile(m, fileFromMessage(m)!)
        q.files.push({ name: saved.name, path: saved.path, size: saved.size })
        total += saved.size
        if (total > AI_MAX_TOTAL_BYTES) throw new Error('文件合计超过 20MB，AI 一次读不了，请少发几个或压缩后再发')
        atts.push(this.toAiAttachment(saved))
      }
      this.emit()
      const ctx = this.buildQaContext()
      if (!ctx) throw new Error('Tab5 里 201 / 106 的数据都没有启用，查不了库')
      const now = Date.now()
      let reportPart = ''
      if (linked && fs.existsSync(linked.path)) {
        if (!linked.dataDate) linked.dataDate = this.reportDataDate(linked)
        atts.unshift(this.toAiAttachment({ name: linked.fileName, path: linked.path, mime: '' }))
        reportPart = [
          `# 这次提问对应的报表：${linked.fileName}`,
          `项目 ${linked.project || '未知'}，${utc7Text(linked.receivedAt)} 收到，表里最新的一天是 ${linked.dataDate || '未知'}；报表数据在附件里（程序已算好最新一天对比）。`,
          linked.analysis ? `机器人之前对它的分析结论：\n${linked.analysis}` : '',
          `这类报表的分析规则（用户定的）：\n${rulesForAi(this.getRules().text) || '（无）'}\n${rulesForAi(this.getRules(linked.typeKey).text) || ''}`,
        ]
          .filter(Boolean)
          .join('\n')
      }

      // 同群最近几轮问答当上下文，方便追问
      const history = this.qa
        .filter((x) => x.chatId === q.chatId && x.id !== q.id && x.status === 'done' && x.answer)
        .slice(0, QA_CONTEXT_TURNS)
        .reverse()
        .flatMap((x) => [
          { role: 'user' as const, content: `${x.fromName}：${x.question}${x.files.length ? `\n（当时附带：${x.files.map((f) => f.name).join('、')}）` : ''}` },
          { role: 'assistant' as const, content: x.answer! },
        ])
      const content = [
        `现在时间：${utc7Text(now)}（UTC+7）`,
        `${q.fromName} 在 Telegram 群「${q.chatTitle}」里问：${q.question}`,
        quoted ? `（TA 回复（引用）了这条消息：${quoted}）` : '',
        reportPart,
        this.recentReportsText(q.chatId),
      ]
        .filter(Boolean)
        .join('\n\n')
      const res = await this.analyst().chat(
        {
          messages: [...history, { role: 'user', content, attachments: atts.length ? atts : undefined }],
          startDate: utc7DateOffset(-(QA_DEFAULT_RANGE_DAYS - 1)),
          endDate: utc7DateOffset(0),
          channel: 'telegram',
        },
        ctx,
        () => {},
        `rbqa:${q.chatId}`,
        { extraInstructions: this.qaInstructions(now, ctx) }
      )
      q.model = res.model
      q.usage = res.usage
      const sqlSteps = res.steps.filter((s) => s.sql)
      q.sqlCount = sqlSteps.length
      q.sqlSites = [...new Set(sqlSteps.map((s) => /^\[(\w+)\]/.exec(s.purpose)?.[1]).filter((x): x is string => !!x))]
      q.exports = res.files.map((f) => f.name)
      if (!res.ok) throw new Error(res.error || '分析失败')
      q.answer = res.reply.trim() || '（AI 没有给出回答）'
      q.status = 'done'
      clearInterval(timer)
      await this.sendMarkdown(
        q.chatId,
        q.answer,
        `— ${q.sqlSites.length ? `查了 ${q.sqlSites.join(' / ')} 的库` : '没有查库'} · ${res.model}`,
        q.messageId
      )
      for (const f of res.files) {
        await this.sendDocument(q.chatId, f, q.messageId).catch((err) => this.sendText(q.chatId, `❌ 文件 ${f.name} 发送失败：${err?.message || err}`, q.messageId))
      }
    } catch (err: any) {
      q.status = 'error'
      q.error = err?.message || String(err)
      await this.sendText(q.chatId, `❌ ${q.error}`, q.messageId).catch(() => {})
    } finally {
      clearInterval(timer)
      q.answeredAt = Date.now()
      this.qaBusyChats.delete(q.chatId)
      this.scheduleSave()
      this.emit()
    }
  }

  /** 回复的消息对应的报表：群里发的报表文件本身，或机器人发出的分析消息 */
  private findReportByMessage(chatId: string, messageId: number): RbReport | null {
    if (!messageId) return null
    return (
      this.reports.find(
        (r) => (r.chatId === chatId && r.messageId === messageId) || (r.sentChatId === chatId && r.sentMessageIds?.includes(messageId))
      ) || null
    )
  }

  /** 本群最近一份能读的报表（本群收到的，或分析结果发到本群的） */
  private latestReportFor(chatId: string): RbReport | null {
    return this.reports.find((r) => (r.chatId === chatId || r.sentChatId === chatId) && r.sheets.length > 0 && fs.existsSync(r.path)) || null
  }

  private reportDataDate(r: RbReport): string | undefined {
    try {
      return buildDailyComparison(readReportSheets(r.path, r.fileName))?.latestDate
    } catch {
      return undefined
    }
  }

  /** 本群最近收到的报表清单，让 AI 知道「这个报表 / 今天的报表」指哪份 */
  private recentReportsText(chatId: string): string {
    const list = this.reports.filter((r) => r.chatId === chatId || r.sentChatId === chatId).slice(0, 5)
    if (!list.length) return ''
    // 旧记录没存最新日期：补算一次存下来
    for (const r of list) {
      if (!r.dataDate && r.sheets.length && fs.existsSync(r.path)) {
        r.dataDate = this.reportDataDate(r)
        this.scheduleSave()
      }
    }
    return [
      '# 本群最近收到的报表（新的在前）',
      ...list.map(
        (r) =>
          `- ${r.fileName}｜项目 ${r.project || projectOf(r.fileName) || '未知'}｜${utc7Text(r.receivedAt)} 收到｜表里最新一天 ${r.dataDate || '未知'}｜${r.status === 'done' ? '已分析' : '未分析'}`
      ),
    ].join('\n')
  }

  /** 群提问专用说明：时间口径、报表和库的关系、项目对应哪个库 */
  private qaInstructions(now: number, ctx: Tab5AiContext): string {
    const today = utc7Date(now)
    const siteIds = (ctx.sites || []).map((s) => s.id)
    return `
# 你现在在 Telegram 群里回答提问（群报表机器人）
## 先弄清楚用户问的是什么，再决定查什么
- 现在是 ${utc7Text(now)}（UTC+7）。数据库里今天（${today}）的数据只到现在，是不完整的一天。
- 群里发的日运营报表每天发一份、从月初累计到前一天（或前两天）。「今天的报表 / 这个报表 / 上面的报表 / 刚发的」指的是今天在群里收到的那份报表文件（见「本群最近收到的报表」或附件），要分析的是它表里最新的一天，不是今天的日期，也不是数据库里今天的数据。
- 只有用户明确说「今天实时 / 到现在 / 截至目前」时才查今天的库，并写明数据截至几点、不是全天。
- 用户只说「今天 / 昨天 / 最近」又和报表无关时：「昨天」= ${utc7Date(now - 86400_000)}；问「今天」先说明今天还没结束、数据截至现在。
- 问题和某份报表有关时：先基于报表数据回答；需要找原因、核对、补充明细时再查数据库，查的日期要和报表最新一天一致，回答里说明查的是哪天、哪个站点。
- 报表文件名里的三位数字（201 / 106 / 202…）是项目编号。数据库只有 ${siteIds.join('、')} 这几个站点：报表属于这些项目时查对应站点的库；属于其他项目（如 202）时不要拿 ${siteIds.join(' / ')} 的库来回答，直接基于报表分析，并说明没有该项目的数据库。
- 「重新分析 / 再分析一下」= 按报表分析规则（只看表里最新一天，对比前一天 / 前 7 天均值 / 上周同日，近 3 天对比之前）重新给出 ⚠️ 异常 / 📈 提升 / 💡 建议，格式同报表分析，每条一行、带关键数字。
- 引用的是机器人发的「📊 201 日报 · MM-DD」这类每日日报时，追问针对的是那个站点那一天：查库就查那个站点、那一天（及之前做对比）。
- 实在判断不了指哪份报表、哪一天时，按最合理的理解回答，第一句写「按 X 理解」，不要反问。
`
  }

  // ---------- 每日 AI 日报 ----------

  /** 每 30 秒看一次：到点（UTC+7）且今天还没跑过就跑；错过的话 6 小时内补跑 */
  private async checkDigestSchedule() {
    const cfg = this.getConfig()
    if (!cfg.digestEnabled || !cfg.digestSites.length || this.digestRunning) return
    if (!this.running || !cfg.targetChatId) return
    const now = Date.now()
    const today = utc7Date(now)
    if (cfg.digestLastRun === today) return
    const [h, m] = cfg.digestTime.split(':').map(Number)
    const due = Date.parse(`${today}T00:00:00+07:00`) + (h * 60 + m) * 60_000
    if (now < due) return
    this.writeStored({ digestLastRun: today })
    if (now - due > DIGEST_CATCHUP_MS) return
    await this.runDigests(cfg.digestSites, utc7Date(now - 86400_000), 'schedule')
  }

  /** 页面上手动生成：默认昨天、默认配置的站点 */
  /** chatId：群菜单里点的，结果发回点按钮的那个群；页面上点的发到「发送到群」 */
  public async runDigestNow(siteId?: Tab1SiteId, date?: string, chatId?: string): Promise<RbState> {
    if (this.digestRunning) throw new Error('日报正在生成，请稍候')
    const cfg = this.getConfig()
    const sites = siteId ? [siteId] : cfg.digestSites.length ? cfg.digestSites : (['201', '106'] as Tab1SiteId[])
    const d = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : utc7DateOffset(-1)
    void this.runDigests(sites, d, 'manual', chatId)
    return this.getState()
  }

  private async runDigests(sites: Tab1SiteId[], date: string, trigger: RbDigest['trigger'], chatId?: string) {
    this.digestRunning = true
    try {
      // 一个站点一条，按顺序发，群里不会交错
      for (const siteId of sites) await this.runDigest(siteId, date, trigger, chatId)
    } finally {
      this.digestRunning = false
      this.emit()
    }
  }

  private async runDigest(siteId: Tab1SiteId, date: string, trigger: RbDigest['trigger'], chatId?: string) {
    const d: RbDigest = { id: `${siteId}-${date}-${Date.now().toString(36)}`, siteId, date, trigger, status: 'running', stage: '同步数据', at: Date.now() }
    this.digests.unshift(d)
    if (this.digests.length > MAX_DIGESTS) this.digests.length = MAX_DIGESTS
    this.emit()
    const target = chatId || this.getConfig().targetChatId
    try {
      const ctx = this.getContext(siteId)
      if (!ctx) throw new Error(`Tab5 没有启用 ${siteId} 的数据`)
      // 先同步一次，保证昨天的日运营报表 / 会员投注是后台最新的；同步失败也继续用本地已有数据
      let syncNote = ''
      // 最多等 5 分钟，超时就用本地已有数据
      let syncTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          this.refreshSite(siteId, date),
          new Promise((_, rej) => (syncTimer = setTimeout(() => rej(new Error('同步超过 5 分钟')), 5 * 60_000))),
        ])
      } catch (err: any) {
        syncNote = `（写日报前同步失败：${err?.message || err}，用的是本地已有数据）`
      } finally {
        clearTimeout(syncTimer)
      }
      d.stage = '计算指标'
      this.emit()
      const data = buildSiteDigest(ctx.dbPath, siteId, ctx.currency, date)
      if (!data) throw new Error(`本地库还没有 ${date} 的日运营报表${syncNote}`)
      d.dataUpdateTime = data.updateTime
      const analyst = this.getAnalyst(siteId).isReady() ? this.getAnalyst(siteId) : this.analyst()
      if (!analyst.isReady()) throw new Error(`${siteId} 和 ${this.getConfig().aiSiteId} 的 AI 设置都还没填 API Key`)
      d.stage = 'AI 分析'
      this.emit()
      const maxChars = this.getConfig().maxChars
      const rules = rulesForAi(this.getRules(DIGEST_RULES_NAME).text)
      const content = [
        `请写 ${siteId} 站 ${date}（${weekdayOf(date)}）的运营日报。`,
        syncNote,
        `# 程序已算好的数据（${ctx.currency}；数字以这里为准）`,
        data.text,
      ]
        .filter(Boolean)
        .join('\n\n')
      const res = await analyst.chat(
        { messages: [{ role: 'user', content }], startDate: utc7DateShift(date, -14), endDate: date, channel: 'telegram' },
        { ...ctx, sites: undefined },
        () => {},
        `rbdigest:${siteId}`,
        { extraInstructions: digestInstructions(siteId, date, maxChars, rules, data.complete) }
      )
      d.model = res.model
      d.usage = res.usage
      d.sqlCount = res.steps.filter((s) => s.sql).length
      if (!res.ok) throw new Error(res.error || 'AI 分析失败')
      d.text = res.reply.trim()
      if (!d.text) throw new Error('AI 没有给出内容')
      d.status = 'done'
      d.stage = undefined
      d.finishedAt = Date.now()
      this.emit()
      if (target && this.running) {
        try {
          d.sentMessageIds = await this.sendMarkdown(target, d.text, `— ${siteId} · ${date} · 数据更新于 ${data.updateTime || '未知'} · ${res.model}`)
          d.sentChatId = target
          d.sentAt = Date.now()
          d.sendError = undefined
        } catch (err: any) {
          d.sendError = err?.message || String(err)
        }
      }
    } catch (err: any) {
      d.status = 'error'
      d.stage = undefined
      d.error = err?.message || String(err)
      d.finishedAt = Date.now()
      // 定时任务失败也在群里说一声，免得以为没发
      if (trigger === 'schedule' && target && this.running) {
        await this.sendText(target, `❌ ${siteId} ${date} 日报生成失败：${d.error}`).catch(() => {})
      }
    } finally {
      this.scheduleSave()
      this.emit()
    }
  }

  /** 把某条日报（重新）发到群里 */
  public async sendDigest(id: string): Promise<RbState> {
    const d = this.digests.find((x) => x.id === id)
    const target = this.getConfig().targetChatId
    if (!d?.text) throw new Error('这条日报还没有内容')
    if (!target) throw new Error('还没填「发送到群 ID」')
    if (!this.running) throw new Error('机器人没有启动')
    try {
      d.sentMessageIds = await this.sendMarkdown(target, d.text, `— ${d.siteId} · ${d.date} · 数据更新于 ${d.dataUpdateTime || '未知'} · ${d.model || ''}`)
      d.sentChatId = target
      d.sentAt = Date.now()
      d.sendError = undefined
    } catch (err: any) {
      d.sendError = err?.message || String(err)
    }
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  public deleteDigest(id: string): RbState {
    const d = this.digests.find((x) => x.id === id)
    if (d?.status === 'running') this.getAnalyst(d.siteId).stop(`rbdigest:${d.siteId}`)
    this.digests = this.digests.filter((x) => x.id !== id)
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  /** 群里回复某条日报提问时，找回那条日报 */
  private findDigestByMessage(chatId: string, messageId: number): RbDigest | null {
    if (!messageId) return null
    return this.digests.find((d) => d.sentChatId === chatId && d.sentMessageIds?.includes(messageId)) || null
  }

  /** 页面上停止某个群正在回答的问题 */
  public stopQa(chatId: string) {
    this.analyst().stop(`rbqa:${chatId}`)
  }

  public deleteQa(id: string): RbState {
    this.qa = this.qa.filter((x) => x.id !== id)
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  // ---------- 分析 ----------

  private enqueue(id: string) {
    const r = this.reports.find((x) => x.id === id)
    if (!r || this.busy.has(id) || this.queue.includes(id)) return
    r.status = 'queued'
    this.queue.push(id)
    this.emit()
    void this.drain()
  }

  /** 一次分析一份，按收到顺序 */
  private async drain() {
    if (this.working) return
    this.working = true
    try {
      while (this.queue.length) {
        const id = this.queue.shift()!
        await this.analyzeNow(id, this.getConfig().autoSend)
      }
    } finally {
      this.working = false
    }
  }

  /** 页面上点「分析」：排进队列 */
  public analyze(id: string): RbState {
    this.enqueue(id)
    return this.getState()
  }

  /** 找上一期同类表格：同一类（文件名去掉数字后相同）、更早收到、文件能读（分析失败的也算）；优先同一个群 */
  private findPrevious(r: RbReport): RbReport | null {
    const earlier = (x: RbReport) =>
      x.receivedAt < r.receivedAt || (x.receivedAt === r.receivedAt && x.chatId === r.chatId && x.messageId < r.messageId)
    const candidates = this.reports.filter(
      (x) => x.id !== r.id && x.typeKey === r.typeKey && earlier(x) && x.sheets.length > 0 && fs.existsSync(x.path)
    )
    return candidates.find((x) => x.chatId === r.chatId) || candidates[0] || null
  }

  private buildInstructions(maxChars: number, generalRules: string, typeRules: string, typeKey: string): string {
    return `你是博彩 / 游戏运营公司的资深数据分析师，负责审阅群里发的运营表格，帮管理层快速发现问题。

## 任务
1. 表格可能有多个工作表，每个工作表都要看，不能漏掉任何一张。
2. 找出【异常】：指标大幅下滑或异常飙升、比例不合理（如提现 / 充值、杀率、转化率、留存）、数据前后矛盾或明显录错、某渠道 / 游戏 / 日期突然变化。
3. 找出【明显提升】：表现明显变好的指标、渠道、活动。
4. 带日期的报表（给了「最新一天对比」时）：只分析最新那一天和最近几天的走势——今天对比前一天 / 前 7 天均值 / 上周同日，近 3 天均值对比再往前 7 天；变化幅度直接用程序算好的数。更早日期的历史问题不要再报（之前的日报已经报过）。几个对比方向一致、幅度大的才是真异常；只比前一天大变、比均值正常的，多半是前一天本身异常，要说明；单日波动不大但近 3 天持续走低 / 走高的，算趋势要报。
5. 不是按日的报表：提供了上一期同类表格时必须对比，写出变化幅度（%）。
6. 下面的「分析规则」是用户定的，优先级最高，必须逐条检查。

## 输出格式（会直接发到 Telegram 群，务必精简明了）
第一行：📊 表格名（最新数据的日期）
⚠️ 异常：最多 5 条，按严重程度排序
📈 提升：最多 3 条
💡 建议：最多 2 条，没有可省略
- 每条一行，以「- 」开头，先写结论再给关键数字，例如：- 充值 ↓32%：1.2亿 → 8,150万，主要是 XX 渠道下降
- 没有异常就写「✅ 未发现明显异常」；不要复述整张表，不要开场白和总结套话，不要用表格和标题。
- 全文不超过 ${maxChars} 字；数字用千分位，大数字可用万 / 亿。
- 只根据表格内容下结论，看不出来的不要编；Excel 日期可能显示为序列号（如 46000 ≈ 2025-12-09）。

## 分析规则
### 通用规则
${generalRules || '（无）'}
### 这类表格（${typeKey}）的专属规则
${typeRules || '（无）'}`
  }

  private async analyzeNow(id: string, sendAfter: boolean) {
    const r = this.reports.find((x) => x.id === id)
    if (!r) return
    const cfg = this.getConfig()
    const analyst = this.analyst()
    this.busy.add(id)
    r.status = 'analyzing'
    r.error = undefined
    this.emit()
    try {
      if (!analyst.isReady()) throw new Error(`${cfg.aiSiteId} 的 AI 设置还没填 API Key（Tab5 → AI 数据分析里配置）`)
      if (!fs.existsSync(r.path)) throw new Error('文件在本机已被删除')
      const sheets = readReportSheets(r.path, r.fileName)
      // 按日报表：程序先算好最新一天的对比；表里已有历史，不再拿上一份文件对比
      const daily = buildDailyComparison(sheets)
      if (daily) r.dataDate = daily.latestDate
      const prev = daily ? null : this.findPrevious(r)
      let prevText = ''
      if (prev) {
        try {
          prevText = sheetsToText(readReportSheets(prev.path, prev.fileName), PREVIOUS_BUDGET_CHARS)
        } catch {
          prevText = ''
        }
      }
      const content = [
        `文件：${r.fileName}（来自群「${r.chatTitle}」，${r.fromName || '未知'} 发送于 ${utc7Text(r.receivedAt)}，UTC+7）`,
        r.caption ? `发送时的说明：${r.caption}` : '',
        `共 ${sheets.length} 个工作表：${sheets.map((s) => `「${s.name}」${s.rows.length} 行`).join('、')}`,
        '',
        ...(daily
          ? [
              `# 最新一天（${daily.latestDate}）对比（程序已算好，数字以这里为准）`,
              daily.text,
              '',
              '# 原始表格（按日的表只保留最近 15 天，供核对和找原因）',
              sheetsToText(daily.recentSheets, CURRENT_BUDGET_CHARS),
            ]
          : [
              '# 本期表格',
              sheetsToText(sheets, CURRENT_BUDGET_CHARS),
              ...(prevText
                ? ['', `# 上一期同类表格（用于对比）：${prev!.fileName}，收到于 ${utc7Text(prev!.receivedAt)}`, prevText]
                : ['', '（没有找到上一期同类表格，只根据本期数据分析）']),
            ]),
      ].join('\n')

      const instructions = this.buildInstructions(
        cfg.maxChars,
        rulesForAi(this.getRules().text),
        rulesForAi(this.getRules(r.typeKey).text),
        r.typeKey
      )
      const res = await analyst.chat(
        { messages: [{ role: 'user', content }], startDate: '', endDate: '' },
        null,
        () => {},
        `rb:${id}`,
        { instructions, noSql: true }
      )
      if (!res.ok) throw new Error(res.error || '分析失败')
      r.analysis = res.reply.trim() || '（AI 没有给出结论）'
      r.model = res.model
      r.usage = res.usage
      r.analyzedAt = Date.now()
      r.compareWithId = prev?.id
      r.compareWithName = prev?.fileName
      r.status = 'done'
      try {
        fs.writeFileSync(
          path.join(r.dir, 'analysis.md'),
          `<!-- ${r.fileName} · 分析于 ${utc7Text(r.analyzedAt)} (UTC+7) · ${r.model}${prev ? ` · 对比 ${prev.fileName}` : ''} -->\n\n${r.analysis}\n`,
          'utf-8'
        )
      } catch {
        // 写结论文件失败不影响结果
      }
    } catch (err: any) {
      r.status = 'error'
      r.error = err?.message || String(err)
    } finally {
      this.busy.delete(id)
      this.writeMeta(r)
      this.scheduleSave()
      this.emit()
    }
    if (r.status === 'done' && sendAfter) await this.send(id).catch(() => {})
  }

  /** 把分析结果发到目标群 */
  public async send(id: string): Promise<RbState> {
    const r = this.reports.find((x) => x.id === id)
    if (!r?.analysis) return this.getState()
    const target = this.getConfig().targetChatId
    try {
      if (!target) throw new Error('还没填发送的群 ID')
      if (!this.getToken()) throw new Error('还没填 Bot Token')
      r.sentMessageIds = await this.sendMarkdown(target, r.analysis, `📎 ${r.fileName} · ${r.chatTitle}`)
      r.sentChatId = target
      r.sentAt = Date.now()
      r.sendError = undefined
    } catch (err: any) {
      r.sendError = err?.message || String(err)
    }
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  public stopAnalyze(id: string) {
    this.queue = this.queue.filter((x) => x !== id)
    const r = this.reports.find((x) => x.id === id)
    if (r && r.status === 'queued') r.status = 'received'
    this.analyst().stop(`rb:${id}`)
    this.emit()
  }

  /** 删除一份表格（连同它的目录） */
  public deleteReport(id: string): RbState {
    this.stopAnalyze(id)
    const idx = this.reports.findIndex((x) => x.id === id)
    if (idx >= 0) {
      const r = this.reports[idx]
      const tablesRoot = path.resolve(this.root(), 'tables')
      if (r.dir && path.resolve(r.dir).startsWith(tablesRoot + path.sep)) fs.rmSync(r.dir, { recursive: true, force: true })
      this.reports.splice(idx, 1)
    }
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  public showFile(id: string) {
    const r = this.reports.find((x) => x.id === id)
    if (r && fs.existsSync(r.path)) shell.showItemInFolder(r.path)
  }

  /** 在文件管理器打开数据目录；typeKey 给了就定位到那份规则文件 */
  public openDataDir(what: 'root' | 'rules' = 'root') {
    const target = what === 'rules' ? this.rulesDir() : this.root()
    fs.mkdirSync(target, { recursive: true })
    void shell.openPath(target)
  }

  // ---------- 当天汇总 ----------

  /** 把某天（UTC+7）所有已分析的表格结论汇总成一条 */
  public async summarizeDay(date: string, sendAfter: boolean): Promise<RbState> {
    const key = `summary:${date}`
    if (this.busy.has(key)) return this.getState()
    const list = this.reports.filter((r) => utc7Date(r.receivedAt) === date && r.status === 'done' && r.analysis)
    if (!list.length) {
      this.lastError = `${date} 还没有分析完成的表格，无法汇总`
      this.emit()
      return this.getState()
    }
    const cfg = this.getConfig()
    this.busy.add(key)
    this.emit()
    try {
      const analyst = this.analyst()
      if (!analyst.isReady()) throw new Error(`${cfg.aiSiteId} 的 AI 设置还没填 API Key`)
      const content = [
        `日期：${date}（UTC+7），共 ${list.length} 份表格的分析结论：`,
        ...list
          .slice()
          .reverse()
          .map((r, i) => `\n## ${i + 1}. ${r.fileName}（群「${r.chatTitle}」）\n${r.analysis}`),
      ].join('\n')
      const instructions = `你是运营总监的助理。下面是同一天各份表格的 AI 分析结论，请汇总成一条发到管理群的日报。
## 输出格式（Telegram 群，精简明了）
第一行：🗂 表格分析汇总（${date}）
然后每份表格一行：「- 表格名：一句话总体判断 + 最关键的 1 个数字」
最后「🔥 重点关注」：最需要处理的 1~3 件事
- 不要表格和标题，不超过 ${Math.max(cfg.maxChars, 600)} 字，只用下面给的结论，不要编新数字。`
      const res = await analyst.chat(
        { messages: [{ role: 'user', content }], startDate: '', endDate: '' },
        null,
        () => {},
        `rb:${key}`,
        { instructions, noSql: true }
      )
      if (!res.ok) throw new Error(res.error || '汇总失败')
      const summary: RbSummary = {
        id: `${date}_${Date.now()}`,
        date,
        reportIds: list.map((r) => r.id),
        text: res.reply.trim(),
        model: res.model,
        usage: res.usage,
        createdAt: Date.now(),
      }
      this.summaries.unshift(summary)
      this.summaries.splice(MAX_SUMMARIES)
      if (sendAfter) await this.sendSummaryInner(summary)
    } catch (err: any) {
      this.lastError = `汇总失败：${err?.message || err}`
    } finally {
      this.busy.delete(key)
      this.scheduleSave()
      this.emit()
    }
    return this.getState()
  }

  private async sendSummaryInner(s: RbSummary) {
    const target = this.getConfig().targetChatId
    try {
      if (!target) throw new Error('还没填发送的群 ID')
      await this.sendMarkdown(target, s.text, '')
      s.sentAt = Date.now()
      s.sendError = undefined
    } catch (err: any) {
      s.sendError = err?.message || String(err)
    }
  }

  public async sendSummary(id: string): Promise<RbState> {
    const s = this.summaries.find((x) => x.id === id)
    if (s) {
      await this.sendSummaryInner(s)
      this.scheduleSave()
      this.emit()
    }
    return this.getState()
  }

  public deleteSummary(id: string): RbState {
    this.summaries = this.summaries.filter((x) => x.id !== id)
    this.scheduleSave()
    this.emit()
    return this.getState()
  }

  /** 发一条测试消息到目标群，确认群 ID 和机器人权限没问题 */
  public async testSend(): Promise<{ ok: boolean; error?: string }> {
    const target = this.getConfig().targetChatId
    if (!target) return { ok: false, error: '还没填发送的群 ID' }
    try {
      await this.sendText(target, '✅ 表格分析机器人：测试消息，之后分析结果会发到这个群。')
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) }
    }
  }
}
