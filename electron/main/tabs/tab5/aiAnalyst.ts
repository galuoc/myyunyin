import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app, safeStorage, shell } from 'electron'
import { readConfig, writeConfig, type Tab5StoredAiConfig } from '../../core/configStore'
import type { Tab1SiteId } from '../tab1/config'
import { sanitizeChatMessages } from './aiAttachments'
import { runClaudeAnalysis, testClaudeConnection } from './aiProviders/claudeProvider'
import { cachedCodexExe, codexLoggedIn, findCodexExe, runCodexAnalysis, testCodexConnection } from './aiProviders/codexProvider'
import { localLlama, type LocalChatMessage } from './aiProviders/localProvider'

/**
 * Tab5「AI 数据分析」：可选 OpenAI（Responses API，POST /responses）或 Anthropic Claude（官方 SDK），
 * 通过工具调用让模型自己写只读 SQL 查本地 SQLite，再根据结果给出分析结论。
 * - API Key 用 Electron safeStorage 加密后存入 browser-config.json，只在主进程使用，不回传渲染进程
 * - 模型生成的 SQL 在独立子进程中以只读连接执行并带超时，慢查询不会卡住主进程
 */

/** codex = 本机 Codex 桌面版（ChatGPT 账号登录，不用 API Key） */
export type Tab5AiProvider = 'openai' | 'claude' | 'codex'
const PROVIDERS: Tab5AiProvider[] = ['openai', 'claude', 'codex']
/** 推理强度：低 / 中 / 高 / 最高 */
export type Tab5AiEffort = 'low' | 'medium' | 'high' | 'max'
const EFFORTS: Tab5AiEffort[] = ['low', 'medium', 'high', 'max']
const normalizeEffort = (v: unknown, fallback: Tab5AiEffort): Tab5AiEffort =>
  EFFORTS.includes(v as Tab5AiEffort) ? (v as Tab5AiEffort) : fallback
/**
 * OpenAI 推理强度被模型拒绝时依次降级：GPT-6.3 Astra / 6.1 Terra / 6 Luna 文档写明支持 low ~ max，
 * 6.2 Astra / 6.2 Sol 文档没写全（只说不支持 none），max 不行退 xhigh、再退 high，最后不传（用模型默认）
 */
const OPENAI_EFFORT_CHAIN: Record<Tab5AiEffort, (string | null)[]> = {
  low: ['low', null],
  medium: ['medium', null],
  high: ['high', null],
  max: ['max', 'xhigh', 'high', null],
}

export interface Tab5AiConfig {
  provider: Tab5AiProvider
  /** OpenAI 接口地址与模型 */
  baseUrl: string
  model: string
  claudeModel: string
  /** 本机 Codex 用的模型，空 = Codex 自己设置里的默认模型 */
  codexModel: string
  /** codex.exe 路径，空 = 自动找（PATH / Codex 桌面版） */
  codexPath: string
  extraNotes: string
  /** 推理强度，各服务商共用 */
  effort: Tab5AiEffort
}

export interface Tab5AiPublicConfig extends Tab5AiConfig {
  hasApiKey: boolean
  apiKeyMasked: string
  hasClaudeKey: boolean
  claudeKeyMasked: string
  /** 本机 Codex 是否已登录（~/.codex/auth.json 存在） */
  codexLoggedIn: boolean
  /** 已找到的 codex.exe 路径（还没找过为空） */
  codexExe: string
}

/** 随提问附带的文件：图片 / PDF 为 base64，文本类（含已转成 CSV 的表格）为纯文本 */
export interface Tab5AiAttachment {
  name: string
  kind: 'image' | 'pdf' | 'text'
  mediaType: string
  data: string
}

export interface Tab5AiChatMessage {
  role: 'user' | 'assistant'
  content: string
  attachments?: Tab5AiAttachment[]
}

export interface Tab5AiSqlStep {
  sql: string
  purpose: string
  ok: boolean
  rowCount: number
  truncated: boolean
  elapsedMs: number
  error?: string
  previewColumns: string[]
  previewRows: Record<string, any>[]
}

export interface Tab5AiContext {
  siteLabel: string
  currency: string
  dbPath: string
  schema: { table: string; columns: { name: string; type: string }[] }[]
  /**
   * 多站点（群报表机器人跨 201 / 106 查）：run_sql / export_csv 多一个必填 site 参数，按它选库；
   * 各站点表结构相同，schema 用上面这份
   */
  sites?: { id: string; siteLabel: string; currency: string; dbPath: string }[]
}

/** 多站点时给工具加上必填的 site 参数（OpenAI strict 模式不允许可选参数，所以单站点时不加） */
function schemaFor(name: ToolName, siteIds?: string[]) {
  const schema = TOOL_DEFS[name].schema
  if (!siteIds?.length || name === PROPOSE_NAME) return schema
  return {
    ...schema,
    properties: {
      site: { type: 'string', enum: siteIds, description: `查哪个站点的库：${siteIds.join(' / ')}；跨站对比时每个站点分别查` },
      ...schema.properties,
    },
    required: ['site', ...schema.required],
  }
}

const DEFAULT_CONFIG: Tab5AiConfig = {
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-6.2-sol',
  claudeModel: 'claude-opus-5-5',
  codexModel: '',
  codexPath: '',
  extraNotes: '',
  effort: 'high',
}

// 提问来自 Telegram 时追加：回复显示在手机上，表格会被转成逐行卡片
const TELEGRAM_REPLY_HINT = `
## 回复渠道：Telegram 手机端
- 回答会在手机上阅读：先用一两句话给结论，整体尽量控制在 1500 字以内。
- 表格最多 4 列、20 行以内，第一列放日期或名称（窄表格显示为等宽文字，宽表格会转成图片发送）。
- 只用加粗、列表、表格这几种格式，不要用多级标题和分隔线。
- 明细多、用户要下载时用 export_csv 导出文件（文件会作为附件发给用户），回复里只放汇总和关键结论。
`

// 本地小模型：上下文有限，回答要短，一次只做一件事
const LOCAL_MODEL_HINT = `
## 你是运行在本机的小模型
- 先想清楚需要哪几个数字，每次只写一条简单 SQL，拿到结果后再决定是否继续查。
- SQL 只用 SQLite 语法，标点用半角字符；日期过滤一定写上 event_date 范围。
- 查到数据后直接作答，回答控制在 600 字以内，不要编造没有查到的数字。
`

const RUN_SQL_NAME = 'run_sql'
const RUN_SQL_DESCRIPTION = '在本地 SQLite 数据库上执行一条只读 SQL（SELECT / WITH），返回结果行（最多 200 行）。'
const RUN_SQL_SCHEMA = {
  type: 'object' as const,
  properties: {
    sql: { type: 'string', description: '要执行的 SQLite 只读查询' },
    purpose: { type: 'string', description: '这条查询要验证什么（一句话，会展示给用户）' },
  },
  required: ['sql', 'purpose'],
  additionalProperties: false,
}

const EXPORT_NAME = 'export_csv'
const EXPORT_DESCRIPTION =
  '把一条只读 SQL（SELECT / WITH）的完整结果导出为 CSV 文件（最多 20 万行），文件会直接发给用户下载。' +
  '用户要求导出、下载、要明细，或结果超过 200 行不便在回复里展示时使用。只返回导出行数和前几行预览，不返回全部数据。'
const EXPORT_SCHEMA = {
  type: 'object' as const,
  properties: {
    sql: { type: 'string', description: '要导出的 SQLite 只读查询，列名尽量用中文别名（AS "日期"）方便用户阅读' },
    filename: { type: 'string', description: '文件名（不含扩展名），如「近30天渠道留存」' },
    purpose: { type: 'string', description: '这份文件包含什么（一句话，会展示给用户）' },
  },
  required: ['sql', 'filename', 'purpose'],
  additionalProperties: false,
}

// 活动预测用：AI 提出配置改动（不直接改，交给界面确认 / 自动应用）
const PROPOSE_NAME = 'propose_changes'
const PROPOSE_DESCRIPTION =
  '提出活动预测配置的修改建议（每条一个参数）。不会直接生效，界面会列出来让用户确认，或在用户开了「自动应用」时直接应用。' +
  '只在你确定要改配置时调用，一次把所有改动放进 changes；path 必须是配置 JSON 里已有的路径。'
const PROPOSE_SCHEMA = {
  type: 'object' as const,
  properties: {
    summary: { type: 'string', description: '这批改动一句话说明（会展示给用户）' },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '从配置根开始的路径，如 bonusPct、rechargeBonus.pct、activities.skyBox.hitRate、activities.vipWeekly.rules[3].fixed',
          },
          value: { type: 'string', description: '新值的 JSON 写法：数字 2000、小数 0.23、布尔 true、字符串 "bet"，数组 / 对象整段替换' },
          reason: { type: 'string', description: '为什么这么改（引用查到的数字）' },
        },
        required: ['path', 'value', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'changes'],
  additionalProperties: false,
}

/** AI 提出的一条配置改动（value 是 JSON 文本，界面解析后再应用） */
export interface Tab5AiProposal {
  path: string
  value: string
  reason: string
}

function isProposeInput(input: unknown): input is { summary: string; changes: Tab5AiProposal[] } {
  return (
    !!input &&
    typeof input === 'object' &&
    typeof (input as any).summary === 'string' &&
    Array.isArray((input as any).changes) &&
    (input as any).changes.every((c: any) => c && typeof c.path === 'string' && typeof c.value === 'string')
  )
}

function isToolInput(name: string, input: unknown): input is Record<string, unknown> {
  return name === PROPOSE_NAME ? isProposeInput(input) : name === EXPORT_NAME ? isExportInput(input) : isRunSqlInput(input)
}

/** chat 的可选项：活动预测等页面换掉系统提示词、加上 propose_changes 工具，没有本地库时不给查 SQL */
export interface Tab5AiChatOptions {
  instructions?: string
  /** 接在系统提示词（默认的或 instructions）后面的补充说明，如群报表机器人的提问场景 */
  extraInstructions?: string
  propose?: boolean
  noSql?: boolean
}

function isExportInput(input: unknown): input is { sql: string; filename: string; purpose: string } {
  return isRunSqlInput(input) && typeof (input as any).filename === 'string'
}

/** AI 导出给用户下载的文件 */
export interface Tab5AiExportFile {
  name: string
  path: string
  rowCount: number
  /** 实际写入的行数（超过上限时小于 rowCount） */
  written: number
}

function isRunSqlInput(input: unknown): input is { sql: string; purpose: string } {
  return (
    !!input &&
    typeof input === 'object' &&
    typeof (input as any).sql === 'string' &&
    typeof (input as any).purpose === 'string'
  )
}

export function maskKey(key: string): string {
  return key ? `${key.slice(0, 3)}••••${key.slice(-4)}` : ''
}

const MAX_TOOL_ROUNDS = 12
const LOCAL_MAX_TOOL_ROUNDS = 8
// 本地模型上下文小，工具结果回传更短
const LOCAL_TOOL_RESULT_MAX_CHARS = 6_000
const SQL_TIMEOUT_MS = 30_000
const SQL_MAX_ROWS = 200
const EXPORT_MAX_ROWS = 200_000
const EXPORT_TIMEOUT_MS = 120_000
// 单次工具结果回传给模型的最大字符数，避免大结果集撑爆上下文
const TOOL_RESULT_MAX_CHARS = 24_000
const PREVIEW_ROWS = 20

// 子进程脚本：只读连接执行查询，边迭代边计数，只保留前 maxRows 行，避免大结果集占满内存；
// 带 outPath 时把结果（最多 exportMaxRows 行）边查边写成 CSV（UTF-8 BOM，Excel 打开不乱码）
const SQL_CHILD_CODE = `
const fs = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', () => {
  let db
  let out
  try {
    const { dbPath, sql, maxRows, outPath, exportMaxRows } = JSON.parse(input)
    db = new DatabaseSync(dbPath, { readOnly: true })
    const stmt = db.prepare(sql)
    const rows = []
    let rowCount = 0
    if (outPath) {
      const cell = (v) => {
        if (v === null || v === undefined) return ''
        const s = String(v)
        return /[",\\r\\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
      }
      const fd = fs.openSync(outPath, 'w')
      let cols = null
      let buf = '\\ufeff'
      for (const row of stmt.iterate()) {
        if (!cols) {
          cols = Object.keys(row)
          buf += cols.map(cell).join(',') + '\\r\\n'
        }
        if (rowCount < exportMaxRows) buf += cols.map((c) => cell(row[c])).join(',') + '\\r\\n'
        if (rows.length < maxRows) rows.push(row)
        rowCount++
        if (buf.length > 1048576) {
          fs.writeSync(fd, buf)
          buf = ''
        }
      }
      if (!cols) buf += stmt.columns().map((c) => cell(c.name)).join(',') + '\\r\\n'
      fs.writeSync(fd, buf)
      fs.closeSync(fd)
    } else {
      for (const row of stmt.iterate()) {
        if (rowCount < maxRows) rows.push(row)
        rowCount++
      }
    }
    out = { ok: true, rows, rowCount }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) }
  } finally {
    try { db && db.close() } catch {}
  }
  process.stdout.write(JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? Number(v) : v)))
})
`

function stripSql(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
    .replace(/;+\s*$/g, '')
    .trim()
}

type SqlRunResult = { ok: boolean; rows: any[]; rowCount: number; elapsedMs: number; error?: string }

function exportsRoot(siteId: Tab1SiteId): string {
  return path.join(app.getPath('userData'), siteId === '201' ? 'tab5-ai-exports' : `tab5-ai-exports-${siteId}`)
}

/**
 * 在独立子进程（Electron 以 Node 模式运行）里用只读连接执行 SQL，超时直接 kill。
 * 不用 worker_threads：SQLite 原生查询执行中 worker.terminate() 无法打断，还会卡住调用方线程
 */
function runReadOnlySqlInChild(dbPath: string, rawSql: string, outPath?: string): Promise<SqlRunResult> {
  const timeoutMs = outPath ? EXPORT_TIMEOUT_MS : SQL_TIMEOUT_MS
  const t0 = Date.now()
  const sql = stripSql(rawSql)
  if (!/^(SELECT|WITH)\b/i.test(sql)) {
    return Promise.resolve({ ok: false, rows: [], rowCount: 0, elapsedMs: 0, error: '只允许 SELECT / WITH 只读查询' })
  }
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|PRAGMA)\b/i.test(sql)) {
    return Promise.resolve({ ok: false, rows: [], rowCount: 0, elapsedMs: 0, error: '检测到写操作关键字，已拦截' })
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', SQL_CHILD_CODE], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (res: Omit<SqlRunResult, 'elapsedMs'>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (child.exitCode === null) child.kill('SIGKILL')
      resolve({ ...res, elapsedMs: Date.now() - t0 })
    }
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          rows: [],
          rowCount: 0,
          error: `查询超过 ${timeoutMs / 1000} 秒已终止，请缩小日期范围或简化查询（避免相关子查询）`,
        }),
      timeoutMs
    )
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => (stderr += c))
    child.on('error', (err) => finish({ ok: false, rows: [], rowCount: 0, error: err?.message || String(err) }))
    child.on('close', () => {
      try {
        const out = JSON.parse(stdout)
        finish({ ok: !!out.ok, rows: out.rows || [], rowCount: Number(out.rowCount || 0), error: out.error })
      } catch {
        finish({ ok: false, rows: [], rowCount: 0, error: stderr.trim().slice(0, 300) || '查询进程异常退出' })
      }
    })
    child.stdin.end(
      JSON.stringify({ dbPath, sql, maxRows: outPath ? PREVIEW_ROWS : SQL_MAX_ROWS, outPath, exportMaxRows: EXPORT_MAX_ROWS })
    )
  })
}

function nowUtc7Text(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
}

function buildSystemPrompt(ctx: Tab5AiContext, startDate: string, endDate: string, extraNotes: string): string {
  const schemaText = ctx.schema
    .map((t) => `- ${t.table}(${t.columns.map((c) => `${c.name} ${c.type}`.trim()).join(', ')})`)
    .join('\n')
  return `你是这个博彩运营后台的数据分析师。你可以调用 run_sql 工具查询本地 SQLite 数据库（只读），根据查询结果回答问题、分析原因并给出建议；需要给用户文件下载时调用 export_csv。

## 基本信息
${
    ctx.sites?.length
      ? `- 可以查 ${ctx.sites.length} 个站点，各自一个独立的库、表结构相同：${ctx.sites.map((s) => `${s.id}（${s.siteLabel}，货币 ${s.currency}）`).join('、')}。run_sql / export_csv 必须用 site 参数指定查哪个站点；用户没说站点时按问题判断，判断不了就都查并分开列；跨站对比时分别查再合并，不同货币不要直接相加。`
      : `- 站点：${ctx.siteLabel}，货币：${ctx.currency}`
  }
- 所有日期都是 UTC+7，日期字段格式 YYYY-MM-DD；*_ts 字段为毫秒时间戳
- 现在是 ${nowUtc7Text()}（UTC+7）：今天（${nowUtc7Text().slice(0, 10)}）还没结束，今天的任何数据都只到现在，不是全天
- 用户当前在界面上选择的日期区间：${startDate} ~ ${endDate}（用户没指定时间时默认用这个区间）

## 表结构
${schemaText}

## 业务口径（重要）
- users：会员表。first_recharge_time 首充时间（substr(first_recharge_time,1,10) 为首充日期），channel_source 注册来源（如 Facebook / Instagram），register_channel 注册渠道，total_recharge / total_withdraw / recharge_count / withdraw_count 为累计充提。is_test = 1 为测试层级会员，统计注册、首充、渠道等时一律加 is_test = 0 排除。
- recharges / withdraws：充值 / 提现订单。is_success = 1 才是成功单，金额用 actual_money，event_date 为到账日期，user_id 关联 users.user_id。
- rewards：优惠彩金明细。task_type：2 VIP领取、6 活动领取（task_son_type 53 天降宝箱、52 超级加倍）、7 代理佣金、8 返水、9 任务中心-新人（task_name 含「新人福利充值」的是新人充值赠送）、10 任务中心-每日、11 每周、12 利息宝、13 公告、14 APP下载奖励。is_claimed = 1 已领取；is_test = 1 为测试层级，统计时一般排除；prize_amount 为金额；event_date 为创建日期。
- patrons：养客记录。op_type = 1 为手动开启，preset_amount 为预设养客额度，account3d_id 一般即会员 user_id（106 站从 2026-12-10 起变成 15 位的另一种编号，对不上 users.user_id，要按 user_account 对会员账号；user_account 有时为空），event_date 为日期。
- daily_op_reports：平台官方日运营报表（最权威的日汇总）。total_deposit 充值总额，game_effective_bet 有效投注，game_profit_loss 平台实际游戏输赢，game_kill_rate 杀率，gift_total 彩金总额，test_gift_total 测试彩金，first_deposit_members 首充人数，raw_update_time 为后台算这一行的时间。
  - ⚠️ 这张表每天只在 00:30 左右同步一次，同步时会顺带拉到「今天」那一行，但那时今天才过半小时：raw_update_time 早于 report_date 次日 00:00 的行（今天那行一定是）只是凌晨快照，数字远小于实际，绝对不能当成今天 / 全天的数据，也不能拿去和其他天对比。
  - 只有 raw_update_time ≥ 次日 00:00 的日期才是完整的一天；问「昨天 / 最近几天 / 某天」时用这些完整日期。
  - 问「今天 / 实时 / 到现在」：充值、提现用 recharges / withdraws（is_success = 1 AND event_date = 今天）汇总，注册、首充用 users（register_date / first_recharge_time 是今天，is_test = 0），并写明数据截至最新一笔订单的时间（MAX(event_ts) 换成 UTC+7）；有效投注、平台输赢、杀率、彩金今天没有实时汇总，直接说明今天看不到，不要拿 daily_op_reports 今天那行凑数。
- first_deposit_patron_snapshots：每日首充养客统计快照，payload 为 JSON 文本（可用 json_extract 取字段）。
- channel_stats：后台「注册渠道统计」，每个 统计日期 report_date + 渠道 channel_id 一行，同时包含后台「渠道留存统计」和「渠道转化统计」两张报表的列。数据按渠道归因，是分析渠道质量、投放效果的首选表。
  - 渠道信息：channel_name 渠道名，channel_type_desc 渠道类型，agent_account 代理账号。
  - 「官网」「TG」「后台」等是 channel_name 的取值（渠道名），不是访问端：用户问「官网访问量 / 官网注册 / 官网首充」时用 WHERE channel_name = '官网' 过滤，访问量默认取 visit_total；不要把所有渠道的 visit_pc + visit_h5 当成官网访问量。拿不准某个词是渠道名时，先 SELECT DISTINCT channel_name 确认。
  - users.register_channel 为空的会员，对应后台渠道统计里的「官网」渠道。
  - 留存 / 充值：new_user_count 新增会员，new_agent_count 新增代理，reg_and_pay_user_count 新增且首充人数（当天注册且首充），first_pay_user_count 首充人数，second_pay_user_count / third_pay_user_count 二充 / 三充人数，first_day_second_pay_user_count / first_day_third_pay_user_count 当日首充且二充 / 三充人数，recharge_conversion_rate 充值转换率（百分数数值，如 27.13 表示 27.13%），total_pay_user_count / total_pay_amount 充值人数 / 金额，withdraw_user_count / withdraw_amount 提现人数 / 金额，bet_user_count / bet_amount 投注人数 / 金额，user_net_win_loss 会员输赢（负数表示会员输、平台赢）；*_amount 为对应金额。
  - 转化 / 访问：visit_total / visit_total_new 访问合计 / 新增合计，visit_pc、visit_h5、pwa_visit_android / pwa_visit_ios、app_visit_android / app_visit_ios、fast_app_launch、native_app_launch 为各端访问，带 _new 的为新增；install_app / install_pwa / install_app_fast 为原生 App / PWA / 极速 App 的下载安装点击；op_visit_* / op_click_* / op_install_* / op_register_* 为 OP 落地页访问 / 下载点击 / 安装量 / 注册量（_android 安卓，_ios iOS）；new_user_bet_count 新增且投注人数。
  - 常用转化漏斗：访问(visit_total) → 新增会员(new_user_count) → 新增且首充(reg_and_pay_user_count) → 二充(second_pay_user_count)；汇总多天或多个渠道时先 SUM 再相除，不要对比率字段直接求平均。
- game_daily_stats：后台「游戏统计汇总」（按天 report_date + 游戏 game_id 一行），包含 platform_name 厂商（如 PG/PP/JILI）、game_type_name 游戏类型（如 电子/真人/捕鱼）、game_name 游戏名、bet_count 注单数、user_count 投注人数、bet 投注额、valid_bet 有效投注、win 派彩、bet_win 平台游戏输赢（正数 = 平台赢、负数 = 平台亏）、kill_rate 杀率（百分数数值，如 4.93 表示 4.93%）。汇总多天或按厂商汇总杀率时用 SUM(bet_win) / SUM(bet) * 100，不要直接 AVG(kill_rate)。

## 查询要求
- 只能写 SELECT / WITH 查询，每次结果最多返回 ${SQL_MAX_ROWS} 行，请尽量在 SQL 里聚合、排序、LIMIT。
- 表很大（rewards、recharges 上百万行），务必先按 event_date 等有索引的字段过滤；不要写逐行相关子查询，改用 GROUP BY / JOIN。
- 一次查不清就多查几次，先确认数据再下结论，不要编造数字。
- 用户要导出 / 下载 / 明细，或结果行数多到不适合放进回复时，用 export_csv 导出完整结果，回复里说明文件包含什么，不要把几百行贴进回复。

## 回答要求
- 用中文回答，先给结论，再给关键数字（可用 Markdown 表格），最后给原因分析和可执行的建议。
- 用户可能附带图片、PDF 或表格文件：先读懂文件内容，需要时再查数据库核对或补充，回答里说明哪些结论来自文件、哪些来自数据库。
- 说明你用了什么口径（如按到账日期、是否排除测试层级），数据不足以下结论时要直说。
${extraNotes.trim() ? `\n## 补充业务说明（用户提供）\n${extraNotes.trim()}\n` : ''}`
}

const TOOL_DEFS = {
  [RUN_SQL_NAME]: { description: RUN_SQL_DESCRIPTION, schema: RUN_SQL_SCHEMA },
  [EXPORT_NAME]: { description: EXPORT_DESCRIPTION, schema: EXPORT_SCHEMA },
  [PROPOSE_NAME]: { description: PROPOSE_DESCRIPTION, schema: PROPOSE_SCHEMA },
} as const
type ToolName = keyof typeof TOOL_DEFS

function toolNames(opts: Tab5AiChatOptions): ToolName[] {
  return [...(opts.noSql ? [] : [RUN_SQL_NAME, EXPORT_NAME]), ...(opts.propose ? [PROPOSE_NAME] : [])] as ToolName[]
}

// Responses API 的函数工具定义（扁平结构，不再嵌套 function 字段）
const openAiTools = (names: ToolName[], siteIds?: string[]) =>
  names.map((n) => ({ type: 'function', name: n, description: TOOL_DEFS[n].description, parameters: schemaFor(n, siteIds), strict: true }))

// 本地 llama-server 用 Chat Completions 的工具格式（嵌套 function 字段）
const LOCAL_TOOLS = [
  { type: 'function', function: { name: RUN_SQL_NAME, description: RUN_SQL_DESCRIPTION, parameters: RUN_SQL_SCHEMA } },
  { type: 'function', function: { name: EXPORT_NAME, description: EXPORT_DESCRIPTION, parameters: EXPORT_SCHEMA } },
]

/** 对话消息转本地模型的消息：文本附件拼进内容，图片 / PDF 本地模型读不了 */
function toLocalMessage(m: Tab5AiChatMessage): LocalChatMessage {
  if (m.role !== 'user' || !m.attachments?.length) return { role: m.role, content: m.content }
  const parts: string[] = []
  for (const a of m.attachments) {
    if (a.kind !== 'text') throw new Error(`本地模型只能读文本类文件，《${a.name}》是图片或 PDF，请改用 /ai 让云端 AI 分析`)
    parts.push(`附件《${a.name}》内容：\n${a.data.length > 12_000 ? `${a.data.slice(0, 12_000)}\n…（内容过长已截断）` : a.data}`)
  }
  parts.push(m.content)
  return { role: 'user', content: parts.join('\n\n') }
}

/** Qwen 偶尔会把 <think> 段落留在正文里，去掉 */
function cleanLocalReply(text: string): string {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim()
}

export interface Tab5AiUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** 从 Responses API 的 output 中取出最终文本 */
function extractOutputText(json: any): string {
  const parts: string[] = []
  for (const item of Array.isArray(json?.output) ? json.output : []) {
    if (item?.type !== 'message') continue
    for (const c of Array.isArray(item.content) ? item.content : []) {
      if (c?.type === 'output_text' && c.text) parts.push(String(c.text))
    }
  }
  return parts.join('\n').trim()
}

/** 对话消息转 Responses API 的 input 条目；带附件的用户消息转成多段 content */
function toOpenAiInputItem(m: Tab5AiChatMessage): any {
  if (m.role !== 'user' || !m.attachments?.length) return { role: m.role, content: m.content }
  const parts: any[] = m.attachments.map((a) =>
    a.kind === 'image'
      ? { type: 'input_image', image_url: `data:${a.mediaType};base64,${a.data}` }
      : a.kind === 'pdf'
        ? { type: 'input_file', filename: a.name, file_data: `data:application/pdf;base64,${a.data}` }
        : { type: 'input_text', text: `附件《${a.name}》内容：\n${a.data}` }
  )
  parts.push({ type: 'input_text', text: m.content })
  return { role: 'user', content: parts }
}

type StoredAiConfig = Tab5StoredAiConfig

/** 对话记录里显示的本地模型名，如「Qwen3.5-9B-Q4_K_M（本地）」 */
export function localModelLabel(): string {
  const p = localLlama.resolveModelPath()
  return `${p ? path.basename(p).replace(/\.gguf$/i, '') : '本地模型'}（本地）`
}

export function encryptKey(key: string): { enc?: string; plain?: string } {
  if (safeStorage.isEncryptionAvailable()) return { enc: safeStorage.encryptString(key).toString('base64') }
  return { plain: key }
}

export function decryptKey(enc?: string, plain?: string): string {
  if (enc && safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(enc, 'base64'))
    } catch {
      return ''
    }
  }
  return plain || ''
}

const forecastSessionId = (prefix: string, scope?: string) => `${prefix}:${String(scope || 'all').replace(/[^\w-]/g, '_')}`

export class Tab5AiAnalyst {
  // 每个会话（本机页面 'ui'、Telegram 用户 'tg:<id>'、连接测试 'test'）一个中止控制器，不同会话可以并发分析
  private sessions = new Map<string, AbortController>()
  /** 「模型|设置的推理强度」→ 实际能用的 reasoning.effort（null = 不传），降级试过一次后记住 */
  private openAiEffortOk = new Map<string, string | null>()

  /** 201 / 106 各一个实例，配置（服务商、Key、模型、补充说明）互不影响 */
  constructor(public readonly siteId: Tab1SiteId) {
    // 选了本机 Codex 的话提前找好 codex.exe（第一次要查 Windows 应用包，几秒）
    if (this.getConfig().provider === 'codex') void findCodexExe(this.getConfig().codexPath)
  }

  private readStored(): StoredAiConfig {
    const cfg = readConfig()
    // 还没单独保存过的站点沿用分站点之前的旧配置，保存后就各存各的
    return cfg.tab5AiConfigBySite?.[this.siteId] || cfg.tab5AiConfig || {}
  }

  private getConfig(): Tab5AiConfig {
    const s = this.readStored()
    return {
      provider: PROVIDERS.includes(s.provider as Tab5AiProvider) ? (s.provider as Tab5AiProvider) : DEFAULT_CONFIG.provider,
      baseUrl: s.baseUrl || DEFAULT_CONFIG.baseUrl,
      model: s.model || DEFAULT_CONFIG.model,
      claudeModel: s.claudeModel || DEFAULT_CONFIG.claudeModel,
      codexModel: s.codexModel ?? DEFAULT_CONFIG.codexModel,
      codexPath: s.codexPath ?? DEFAULT_CONFIG.codexPath,
      extraNotes: s.extraNotes ?? DEFAULT_CONFIG.extraNotes,
      effort: normalizeEffort(s.effort, DEFAULT_CONFIG.effort),
    }
  }

  private getApiKey(): string {
    const s = this.readStored()
    return decryptKey(s.apiKeyEnc, s.apiKeyPlain)
  }

  private getClaudeKey(): string {
    const s = this.readStored()
    return decryptKey(s.claudeKeyEnc, s.claudeKeyPlain)
  }

  public getPublicConfig(): Tab5AiPublicConfig {
    const key = this.getApiKey()
    const claudeKey = this.getClaudeKey()
    return {
      ...this.getConfig(),
      hasApiKey: !!key,
      apiKeyMasked: maskKey(key),
      hasClaudeKey: !!claudeKey,
      claudeKeyMasked: maskKey(claudeKey),
      codexLoggedIn: codexLoggedIn(),
      codexExe: cachedCodexExe(),
    }
  }

  /** apiKey / claudeApiKey 传空字符串表示保持原值不变；传 null 表示清除 */
  public saveConfig(
    patch: Partial<Tab5AiConfig> & { apiKey?: string | null; claudeApiKey?: string | null }
  ): Tab5AiPublicConfig {
    const s = this.readStored()
    const next: StoredAiConfig = {
      ...s,
      provider: PROVIDERS.includes(patch.provider as Tab5AiProvider) ? patch.provider : s.provider,
      baseUrl: String(patch.baseUrl ?? s.baseUrl ?? DEFAULT_CONFIG.baseUrl).trim().replace(/\/+$/, '') || DEFAULT_CONFIG.baseUrl,
      model: String(patch.model ?? s.model ?? DEFAULT_CONFIG.model).trim() || DEFAULT_CONFIG.model,
      claudeModel: String(patch.claudeModel ?? s.claudeModel ?? DEFAULT_CONFIG.claudeModel).trim() || DEFAULT_CONFIG.claudeModel,
      codexModel: String(patch.codexModel ?? s.codexModel ?? '').trim(),
      codexPath: String(patch.codexPath ?? s.codexPath ?? '').trim().replace(/^"|"$/g, ''),
      extraNotes: String(patch.extraNotes ?? s.extraNotes ?? ''),
      effort: normalizeEffort(patch.effort ?? s.effort, DEFAULT_CONFIG.effort),
    }
    if (patch.apiKey === null) {
      next.apiKeyEnc = undefined
      next.apiKeyPlain = undefined
    } else if (patch.apiKey && patch.apiKey.trim()) {
      const k = encryptKey(patch.apiKey.trim())
      next.apiKeyEnc = k.enc
      next.apiKeyPlain = k.plain
    }
    if (patch.claudeApiKey === null) {
      next.claudeKeyEnc = undefined
      next.claudeKeyPlain = undefined
    } else if (patch.claudeApiKey && patch.claudeApiKey.trim()) {
      const k = encryptKey(patch.claudeApiKey.trim())
      next.claudeKeyEnc = k.enc
      next.claudeKeyPlain = k.plain
    }
    writeConfig({ tab5AiConfigBySite: { ...readConfig().tab5AiConfigBySite, [this.siteId]: next } })
    if (next.provider === 'codex') void findCodexExe(next.codexPath)
    return this.getPublicConfig()
  }

  /**
   * 调用 Responses API（POST /responses）。store=false 不在 OpenAI 侧保存对话，多轮工具调用靠把上一轮 output 原样带回；
   * 推理模型需要带回加密的 reasoning 内容，非推理模型不支持该参数时自动去掉重试
   */
  private async callResponses(
    instructions: string,
    input: any[],
    toolChoice: 'auto' | 'none' | null,
    signal: AbortSignal,
    tools: ToolName[] = [RUN_SQL_NAME, EXPORT_NAME],
    siteIds?: string[]
  ): Promise<any> {
    const cfg = this.getConfig()
    const apiKey = this.getApiKey()
    if (!apiKey) throw new Error('尚未填写 OpenAI API Key')
    const send = async (withReasoningInclude: boolean, effort: string | null) => {
      const body: Record<string, any> = {
        model: cfg.model,
        instructions,
        input: withReasoningInclude ? input : input.filter((it) => it?.type !== 'reasoning'),
        store: false,
      }
      if (effort) body.reasoning = { effort }
      if (toolChoice && tools.length) {
        body.tools = openAiTools(tools, siteIds)
        body.tool_choice = toolChoice
      }
      if (withReasoningInclude) body.include = ['reasoning.encrypted_content']
      const resp = await fetch(`${cfg.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal,
      })
      const text = await resp.text()
      let json: any = null
      try {
        json = JSON.parse(text)
      } catch {
        // 非 JSON 响应（如代理返回的 HTML 错误页）
      }
      return { resp, text, json }
    }

    // 推理强度：之前试出来这个模型能用哪一档就直接用，否则按降级顺序试
    const cacheKey = `${cfg.model}|${cfg.effort}`
    const chain = this.openAiEffortOk.has(cacheKey) ? [this.openAiEffortOk.get(cacheKey)!] : OPENAI_EFFORT_CHAIN[cfg.effort]
    let res!: Awaited<ReturnType<typeof send>>
    for (const effort of chain) {
      res = await send(true, effort)
      const errMsg = String(res.json?.error?.message || res.text)
      const effortRejected =
        res.resp.status === 400 && (res.json?.error?.param === 'reasoning.effort' || /reasoning\.effort|effort/i.test(errMsg))
      if (effortRejected && effort !== null) continue
      if (res.resp.status === 400 && /encrypted|include/i.test(errMsg)) res = await send(false, effort)
      if (res.resp.ok) this.openAiEffortOk.set(cacheKey, effort)
      break
    }
    const { resp, text, json } = res
    if (!resp.ok) {
      const msg = json?.error?.message || text.slice(0, 300) || resp.statusText
      throw new Error(`接口返回 HTTP ${resp.status}: ${msg}`)
    }
    if (!Array.isArray(json?.output)) throw new Error('接口返回格式异常（不是 Responses API 格式，请确认接口地址支持 /responses）')
    if (json.status === 'incomplete') {
      const reason = json?.incomplete_details?.reason || 'unknown'
      if (!extractOutputText(json) && !json.output.some((it: any) => it?.type === 'function_call')) {
        throw new Error(`模型输出不完整（${reason}）`)
      }
    }
    return json
  }

  public async testConnection(): Promise<{ ok: boolean; reply?: string; error?: string }> {
    const cfg = this.getConfig()
    const controller = new AbortController()
    this.sessions.get('test')?.abort()
    this.sessions.set('test', controller)
    try {
      if (cfg.provider === 'codex') {
        return { ok: true, reply: await testCodexConnection(await this.codexExe(), cfg.codexModel, controller.signal) }
      }
      if (cfg.provider === 'claude') {
        const apiKey = this.getClaudeKey()
        if (!apiKey) throw new Error('尚未填写 Claude API Key')
        return { ok: true, reply: await testClaudeConnection(apiKey, cfg.claudeModel, controller.signal) }
      }
      const json = await this.callResponses(
        '你是连通性测试助手。',
        [{ role: 'user', content: '只回复「连接成功」四个字' }],
        null,
        controller.signal
      )
      return { ok: true, reply: extractOutputText(json) }
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) }
    } finally {
      if (this.sessions.get('test') === controller) this.sessions.delete('test')
    }
  }

  public stop(sessionId = 'ui'): void {
    this.sessions.get(sessionId)?.abort()
  }

  public isBusy(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** 当前在活跃中的服务商是否已填 Key */
  public isReady(): boolean {
    const cfg = this.getConfig()
    if (cfg.provider === 'codex') return codexLoggedIn()
    return cfg.provider === 'claude' ? !!this.getClaudeKey() : !!this.getApiKey()
  }

  /** 找 codex.exe，找不到 / 没登录给出能照着做的提示 */
  private async codexExe(): Promise<string> {
    const cfg = this.getConfig()
    const exe = await findCodexExe(cfg.codexPath)
    if (!exe) {
      throw new Error(
        cfg.codexPath
          ? `找不到 ${cfg.codexPath}，请检查 codex.exe 路径`
          : '找不到本机 Codex：请安装 OpenAI Codex 桌面版（或把 codex 命令行加到 PATH），也可以在设置里直接填 codex.exe 路径'
      )
    }
    if (!codexLoggedIn()) throw new Error('本机 Codex 还没登录：请先打开 Codex 桌面版用 ChatGPT 账号登录')
    return exe
  }

  /** 本地模型是否可用（已运行，或允许自动启动且程序和模型文件都在） */
  public isLocalReady(): boolean {
    return localLlama.isReady()
  }

  /** 在系统文件管理器中显示导出的文件（只允许导出目录内的路径） */
  public showExport(filePath: string) {
    const root = path.resolve(exportsRoot(this.siteId))
    const target = path.resolve(String(filePath || ''))
    if (target.startsWith(root + path.sep) && fs.existsSync(target)) shell.showItemInFolder(target)
  }

  /** 执行一次工具调用（run_sql / export_csv）：记录步骤、推送进度，返回回传给模型的内容 */
  private async runTool(
    ctx: Tab5AiContext | null,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    steps: Tab5AiSqlStep[],
    files: Tab5AiExportFile[],
    onStep: (step: Tab5AiSqlStep) => void,
    maxChars = TOOL_RESULT_MAX_CHARS,
    proposals?: Tab5AiProposal[]
  ): Promise<{ content: string; isError: boolean }> {
    if (name === PROPOSE_NAME) {
      if (!proposals || !isProposeInput(args)) return { content: JSON.stringify({ error: '参数不对' }), isError: true }
      proposals.push(...args.changes.map((c) => ({ path: String(c.path), value: String(c.value), reason: String(c.reason || '') })))
      const step: Tab5AiSqlStep = {
        sql: '',
        purpose: `💡 提出 ${args.changes.length} 条配置改动：${args.summary}`,
        ok: true,
        rowCount: args.changes.length,
        truncated: false,
        elapsedMs: 0,
        previewColumns: [],
        previewRows: [],
      }
      steps.push(step)
      onStep(step)
      return { content: JSON.stringify({ recorded: args.changes.length, note: '已交给用户确认，回复里说明改了什么、预计影响' }), isError: false }
    }
    if (!ctx) return { content: JSON.stringify({ error: '没有本地数据库，不能查询' }), isError: true }
    // 多站点：按 site 参数选库
    let dbPath = ctx.dbPath
    let siteTag = ''
    if (ctx.sites?.length) {
      const site = ctx.sites.find((s) => s.id === String(args.site || ''))
      if (!site) return { content: JSON.stringify({ error: `site 必须是 ${ctx.sites.map((s) => s.id).join(' / ')} 之一` }), isError: true }
      dbPath = site.dbPath
      siteTag = `[${site.id}] `
    }
    const sql = String(args.sql || '')
    let exportFile: Tab5AiExportFile | null = null
    let res: SqlRunResult
    if (name === RUN_SQL_NAME) {
      res = await runReadOnlySqlInChild(dbPath, sql)
    } else if (name === EXPORT_NAME) {
      const dir = path.join(exportsRoot(this.siteId), sessionId.replace(/[^\w-]/g, '_'))
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 19).replace(/[-:T]/g, '')
      const base = String(args.filename || '导出').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\.csv$/i, '').slice(0, 60) || '导出'
      const filePath = path.join(dir, `${base}_${stamp}.csv`)
      res = await runReadOnlySqlInChild(dbPath, sql, filePath)
      if (res.ok) {
        exportFile = { name: `${base}.csv`, path: filePath, rowCount: res.rowCount, written: Math.min(res.rowCount, EXPORT_MAX_ROWS) }
        files.push(exportFile)
      } else {
        fs.rmSync(filePath, { force: true })
      }
    } else {
      res = { ok: false, rows: [], rowCount: 0, elapsedMs: 0, error: `未知工具 ${name}` }
    }
    const rows = res.rows
    const step: Tab5AiSqlStep = {
      sql,
      purpose: siteTag + (exportFile ? `📥 导出 ${exportFile.name}：${String(args.purpose || '')}` : String(args.purpose || '')),
      ok: res.ok,
      rowCount: res.rowCount,
      truncated: res.rowCount > rows.length,
      elapsedMs: res.elapsedMs,
      error: res.error,
      previewColumns: rows.length > 0 ? Object.keys(rows[0]) : [],
      previewRows: rows.slice(0, PREVIEW_ROWS),
    }
    steps.push(step)
    onStep(step)
    let content = !res.ok
      ? JSON.stringify({ error: res.error })
      : exportFile
        ? JSON.stringify({
            exported: true,
            fileName: exportFile.name,
            rowCount: res.rowCount,
            writtenRows: exportFile.written,
            note:
              exportFile.written < res.rowCount
                ? `结果超过 ${EXPORT_MAX_ROWS} 行，文件只包含前 ${EXPORT_MAX_ROWS} 行`
                : '文件已生成，会作为附件发给用户',
            previewRows: rows,
          })
        : JSON.stringify({ rowCount: res.rowCount, truncated: step.truncated, rows })
    if (content.length > maxChars) {
      content = `${content.slice(0, maxChars)}…（结果过长已截断，请在 SQL 中聚合或减少列/行）`
    }
    return { content, isError: !res.ok }
  }

  /**
   * 窗口 6 活动预测的 AI：系统提示词 = 数据分析的表结构和业务口径（有本地库时）+ 页面传来的活动规则说明、当前配置和测算结果，
   * 多一个 propose_changes 工具让 AI 提配置改动；没有本地库（只连远程）时不能查 SQL，只按页面数据给建议
   */
  public forecastChat(
    input: { messages: Tab5AiChatMessage[]; startDate: string; endDate: string; forecastContext: string; scope?: string },
    ctx: Tab5AiContext | null,
    onStep: (step: Tab5AiSqlStep) => void,
    /** 会话前缀：本机 'forecast'，别的电脑通过共享服务来的 'remote-forecast'；每个活动一个会话，可以同时问 */
    sessionPrefix = 'forecast'
  ) {
    const cfg = this.getConfig()
    const base = ctx
      ? buildSystemPrompt(ctx, input.startDate, input.endDate, cfg.extraNotes)
      : `你是这个博彩运营后台的活动预算分析师。这台电脑没有本地数据库，不能查 SQL，只能根据下面页面给的数据回答，数据不够时直说需要用户去哪一页看。\n`
    const instructions = `${base}
# 你现在在「活动预测」页面
用户在这里给每个活动配规则、按历史数据测算派发，和预算对照；用户是在某一个活动的页面上问你的，只调整这个活动。你的任务：根据活动规则说明、当前配置、测算结果${ctx ? '和数据库里的实际数据' : ''}，
回答问题、找出测算和实际对不上的原因、给出调整建议；需要改配置时调用 propose_changes（不会直接生效，用户确认后才应用）。

## 要求
- 建议要落到具体参数和数值，说明依据（引用测算 / 实际的数字），并估计改完后每天派发大概变多少、占预算多少。
- 预算 = 平均日总充值 × 活动彩金占比 × 活动占比（sharePct）；要加预算就改这个活动的 sharePct，并提醒用户各活动合计不要超过 100%。
- 改规则时保持档位单调（门槛越高奖励越高），不要随便删档；后台规则是真实上线的，除非用户要求，优先调「校准参数」（命中率、领取率、系数、人均次数等）让测算贴近实际，规则本身只给建议。
- 不确定的地方先查数据确认${ctx ? '（rewards 按 task_type / task_son_type 区分活动，拿不准时先 SELECT DISTINCT task_type, task_son_type, task_name 看看）' : ''}，不要编数字。
- propose_changes 的 path 必须是下面配置 JSON 里已有的路径，数值类型保持一致；不能改 lastResult / stdResult。

${input.forecastContext}`
    // 页面 / 别的电脑传来的对话，附件格式不对的丢掉
    let messages: Tab5AiChatMessage[]
    try {
      messages = sanitizeChatMessages(input.messages)
    } catch (err: any) {
      return Promise.resolve({ ok: false, reply: '', steps: [], files: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: '', proposals: [], error: err?.message || String(err) })
    }
    return this.chat(
      { messages, startDate: input.startDate, endDate: input.endDate },
      ctx,
      onStep,
      forecastSessionId(sessionPrefix, input.scope),
      { instructions, propose: true, noSql: !ctx }
    )
  }

  public stopForecast(scope?: string, sessionPrefix = 'forecast') {
    this.stop(forecastSessionId(sessionPrefix, scope))
  }

  public async chat(
    input: {
      messages: Tab5AiChatMessage[]
      startDate: string
      endDate: string
      channel?: 'telegram'
      /** local = 本机 llama-server 模型；不传按接口设置里选的云端服务商 */
      engine?: 'cloud' | 'local'
    },
    ctx: Tab5AiContext | null,
    onStep: (step: Tab5AiSqlStep) => void,
    sessionId = 'ui',
    opts: Tab5AiChatOptions = {}
  ): Promise<{
    ok: boolean
    reply: string
    steps: Tab5AiSqlStep[]
    files: Tab5AiExportFile[]
    usage: Tab5AiUsage
    model: string
    proposals: Tab5AiProposal[]
    error?: string
  }> {
    const cfg = this.getConfig()
    const usage: Tab5AiUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const isLocal = input.engine === 'local'
    let model = isLocal
      ? localModelLabel()
      : cfg.provider === 'claude'
        ? cfg.claudeModel
        : cfg.provider === 'codex'
          ? `本机 Codex ${cfg.codexModel || '默认模型'}`
          : cfg.model
    const files: Tab5AiExportFile[] = []
    const proposals: Tab5AiProposal[] = []
    if (this.sessions.has(sessionId)) {
      return { ok: false, reply: '', steps: [], files, usage, model, proposals, error: '上一个问题还在分析中' }
    }
    if (!ctx && !opts.noSql) opts = { ...opts, noSql: true }
    const tools = toolNames(opts)
    const siteIds = ctx?.sites?.map((s) => s.id)
    const controller = new AbortController()
    this.sessions.set(sessionId, controller)
    const steps: Tab5AiSqlStep[] = []
    const callTool = (name: string, args: Record<string, unknown>) =>
      this.runTool(ctx, sessionId, name, args, steps, files, onStep, TOOL_RESULT_MAX_CHARS, proposals)
    const instructions =
      (opts.instructions ?? (ctx ? buildSystemPrompt(ctx, input.startDate, input.endDate, cfg.extraNotes) : '')) +
      (opts.extraInstructions ? `\n${opts.extraInstructions}\n` : '') +
      (input.channel === 'telegram' ? TELEGRAM_REPLY_HINT : '') +
      (isLocal ? LOCAL_MODEL_HINT : '')
    try {
      if (isLocal) {
        if (!ctx) throw new Error('本地模型需要本地数据库')
        const messages: LocalChatMessage[] = [
          { role: 'system', content: instructions },
          ...input.messages.map((m) => toLocalMessage(m)),
        ]
        for (let round = 0; round < LOCAL_MAX_TOOL_ROUNDS; round++) {
          const lastRound = round === LOCAL_MAX_TOOL_ROUNDS - 1
          const json = await localLlama.chatCompletion(
            { messages, tools: LOCAL_TOOLS, tool_choice: lastRound ? 'none' : 'auto' },
            controller.signal
          )
          usage.inputTokens += Number(json?.usage?.prompt_tokens || 0)
          usage.outputTokens += Number(json?.usage?.completion_tokens || 0)
          const choice = json?.choices?.[0]
          const msg = choice?.message || {}
          const calls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
          if (calls.length === 0 || lastRound) {
            const reply = cleanLocalReply(msg.content)
            if (!reply && choice?.finish_reason === 'length') throw new Error('回答超过长度上限，请缩小问题范围')
            return { ok: true, reply, steps, files, usage, model, proposals }
          }
          messages.push({ role: 'assistant', content: msg.content || null, tool_calls: calls })
          for (const call of calls) {
            let args: unknown = {}
            try {
              args = JSON.parse(call?.function?.arguments || '{}')
            } catch {
              // 参数不是合法 JSON，错误会回传给模型
            }
            const res = await this.runTool(
              ctx,
              sessionId,
              String(call?.function?.name || ''),
              isRunSqlInput(args) ? args : { sql: '', purpose: '' },
              steps,
              files,
              onStep,
              LOCAL_TOOL_RESULT_MAX_CHARS
            )
            messages.push({ role: 'tool', tool_call_id: String(call?.id || ''), content: res.content })
          }
        }
        return { ok: false, reply: '', steps, files, usage, model, proposals, error: '查询轮次过多，已停止' }
      }

      if (cfg.provider === 'codex') {
        const res = await runCodexAnalysis({
          exePath: await this.codexExe(),
          model: cfg.codexModel,
          effort: cfg.effort,
          system: instructions,
          history: input.messages,
          tools: tools.map((n) => ({ name: n, description: TOOL_DEFS[n].description, inputSchema: schemaFor(n, siteIds) })),
          maxRounds: MAX_TOOL_ROUNDS,
          signal: controller.signal,
          validateToolInput: isToolInput,
          runTool: callTool,
        })
        return { ok: true, reply: res.reply, steps, files, usage: res.usage, model, proposals }
      }

      if (cfg.provider === 'claude') {
        const apiKey = this.getClaudeKey()
        if (!apiKey) throw new Error('尚未填写 Claude API Key')
        const res = await runClaudeAnalysis({
          apiKey,
          model: cfg.claudeModel,
          effort: cfg.effort,
          system: instructions,
          history: input.messages,
          tools: tools.map((n) => ({ name: n, description: TOOL_DEFS[n].description, inputSchema: schemaFor(n, siteIds) })),
          maxRounds: MAX_TOOL_ROUNDS,
          signal: controller.signal,
          validateToolInput: isToolInput,
          runTool: callTool,
        })
        return { ok: true, reply: res.reply, steps, files, usage: res.usage, model: res.model, proposals }
      }

      const items: any[] = input.messages.map((m) => toOpenAiInputItem(m))
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        // 最后一轮禁止再调工具，强制模型基于已有结果作答
        const json = await this.callResponses(
          instructions,
          items,
          round < MAX_TOOL_ROUNDS - 1 ? 'auto' : 'none',
          controller.signal,
          tools,
          siteIds
        )
        usage.inputTokens += Number(json?.usage?.input_tokens || 0)
        usage.outputTokens += Number(json?.usage?.output_tokens || 0)
        model = String(json?.model || model)
        const output: any[] = json.output
        const calls = output.filter((it) => it?.type === 'function_call')
        if (calls.length === 0) {
          return { ok: true, reply: extractOutputText(json), steps, files, usage, model, proposals }
        }
        // 上一轮的 reasoning / function_call 等 output 原样带回，再追加每个调用的结果
        items.push(...output)
        for (const call of calls) {
          let args: unknown = {}
          try {
            args = JSON.parse(call.arguments || '{}')
          } catch {
            // 参数不是合法 JSON 时按空 SQL 处理，错误会回传给模型
          }
          const name = String(call.name || '')
          const res = await callTool(name, isToolInput(name, args) ? args : { sql: '', purpose: '' })
          items.push({ type: 'function_call_output', call_id: call.call_id, output: res.content })
        }
      }
      return { ok: false, reply: '', steps, files, usage, model, proposals, error: '查询轮次过多，已停止' }
    } catch (err: any) {
      if (err?.name === 'AbortError') return { ok: false, reply: '', steps, files, usage, model, proposals, error: '已停止' }
      return { ok: false, reply: '', steps, files, usage, model, proposals, error: err?.message || String(err) }
    } finally {
      this.sessions.delete(sessionId)
    }
  }
}
