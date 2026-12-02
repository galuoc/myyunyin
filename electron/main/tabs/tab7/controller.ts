import { ipcMain, type WebContentsView } from 'electron'
import { formatNowTimeText } from '../../core/configStore'
import { parseCsvToRows, parseXlsxBufferToRows } from '../tab4/controller'
import { TAB7_CONFIG } from './config'
import type {
  Tab7ChangeItem,
  Tab7ConfigRow,
  Tab7Lottery,
  Tab7ScriptState,
} from '../../../../src/types/browser'

/**
 * 窗口 7：PL 游戏配置（su.tt9527lo.com）赔率 / 单项限红导出与批量修改
 * - 接口都在窗口 7 页面里用 fetch 同源请求，带页面登录用的 Bearer Token
 * - Token 来源：页面自己发请求时的 Authorization 头（注入钩子记录）→ localStorage / sessionStorage 里的 JWT → 侧边栏手动粘贴；只放内存，不落盘
 * - 修改接口（按后台页面实际请求）：value / showRate = 要改成的值，expectedValue / expectedShowRate = 线上当前值（后端拿它做冲突校验）
 *   expectedShowRate 必须和线上 showRate 原样一致（线上为空就传 null，否则会报「配置已被其他管理员修改」）；改完重新拉详情核对是否生效
 */

export const TAB7_GAME_TYPE_LABELS: Record<string, string> = {
  lottery28: '28类',
  quick3: '快三',
  aus5: '澳洲幸运5',
  aus10: '澳洲幸运10',
  marksix: '六合彩',
}

interface DetailItem {
  id: string
  group: string
  item: string
  itemType: string
  rate: string
  showRate: string
  maxAmount: string
}

interface LotteryDetail {
  lotteryCode: string
  lotteryName: string
  gameType: string
  categoryName: string
  items: DetailItem[]
}

const SAVE_INTERVAL_MS = 150
const SAVE_MAX_ATTEMPTS = 3
/** 提交修改 / 拉详情的并发数 */
const CONCURRENCY = 5
const SAVE_RETRY_DELAY_MS = 1000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 统一数值字符串：去掉 Excel 浮点尾差（4.2000000001 → 4.2）、千分位逗号；空 / null → '' */
/** 最多 limit 个任务同时跑；fn 内部自己处理异常 */
async function runPool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/**
 * 线上展示赔率原值（为空就是空串，提交时转 null）
 * 必须原样保留字符串：后端按字符串比对 expectedShowRate，线上 "2.90" 传 "2.9" 也会报冲突
 */
function effectiveShowRate(it: { rate: string; showRate: string }): string {
  return it.showRate ?? ''
}

function normalizeNumStr(val: any): string {
  if (val === null || val === undefined) return ''
  const s = String(val).trim().replace(/,/g, '')
  if (!s || s.toLowerCase() === 'null') return ''
  const n = Number(s)
  return Number.isFinite(n) ? String(Number(n.toFixed(6))) : s
}

export class Tab7Controller {
  private manualToken = ''
  private detailCache = new Map<string, LotteryDetail>()
  private shouldStop = false

  public state: Tab7ScriptState = {
    hasToken: false,
    tokenSource: '',
    catalog: [],
    isLoadingCatalog: false,
    isFetching: false,
    fetchProgressText: '待导出（先登录窗口 7，再选择彩种导出）',
    fetchedLotteries: 0,
    totalLotteries: 0,
    exportedRows: 0,
    importedFileName: '',
    importedRowCount: 0,
    changes: [],
    isUpdating: false,
    updateProgressCount: 0,
    updateTotalCount: 0,
    updateSuccessCount: 0,
    updateFailCount: 0,
    lastActionText: '就绪',
    errorMessage: '',
    logs: [],
  }

  constructor(
    private readonly viewGetter: () => WebContentsView | null,
    private readonly notifyRenderer: (channel: string, payload: any) => void
  ) {
    this.registerIpcHandlers()
  }

  public getPayload(): Tab7ScriptState {
    return { ...this.state }
  }

  public broadcastState(): void {
    this.notifyRenderer('tab7:state-updated', this.getPayload())
  }

  private getWebContents() {
    const view = this.viewGetter()
    if (!view || view.webContents.isDestroyed()) return null
    if (!(view.webContents.getURL() || '').startsWith(TAB7_CONFIG.allowedOrigin)) return null
    return view.webContents
  }

  /** 页面加载完注入钩子：记录页面自己请求接口时带的 Authorization */
  public async onDidFinishLoad(): Promise<void> {
    const wc = this.getWebContents()
    if (!wc) return
    try {
      await wc.executeJavaScript(
        `(function() {
          if (window.__TAB7_AUTH_HOOKED__) return;
          window.__TAB7_AUTH_HOOKED__ = true;
          const save = (v) => {
            if (typeof v === 'string' && /^Bearer\\s+\\S+/i.test(v)) window.__TAB7_AUTH__ = v.replace(/^Bearer\\s+/i, '').trim();
          };
          const oSet = XMLHttpRequest.prototype.setRequestHeader;
          XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
            try { if (String(k).toLowerCase() === 'authorization') save(v); } catch (e) {}
            return oSet.apply(this, arguments);
          };
          const oFetch = window.fetch;
          window.fetch = function(input, init) {
            try {
              const h = init && init.headers;
              if (h) save(h instanceof Headers ? h.get('authorization') : (h.authorization || h.Authorization));
            } catch (e) {}
            return oFetch.apply(this, arguments);
          };
        })()`,
        true
      )
    } catch {}
    await this.refreshTokenStatus()
  }

  /** 找当前可用的 Token；返回空串表示没找到 */
  private async resolveToken(): Promise<{ token: string; source: string }> {
    const wc = this.getWebContents()
    if (wc) {
      try {
        const found = await wc.executeJavaScript(
          `(function() {
            const valid = (t) => {
              try {
                const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
                return !p.exp || Number(p.exp) * 1000 > Date.now() ? Number(p.exp || 0) : -1;
              } catch (e) { return -1; }
            };
            if (window.__TAB7_AUTH__ && valid(window.__TAB7_AUTH__) >= 0) return { token: window.__TAB7_AUTH__, source: '页面请求' };
            const re = /eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/g;
            const list = [];
            for (const st of [localStorage, sessionStorage]) {
              for (let i = 0; i < st.length; i++) {
                const m = (st.getItem(st.key(i)) || '').match(re);
                if (m) list.push(...m);
              }
            }
            const mc = (document.cookie || '').match(re);
            if (mc) list.push(...mc);
            let best = '', bestExp = -1;
            for (const t of list) {
              const exp = valid(t);
              if (exp >= 0 && exp >= bestExp) { best = t; bestExp = exp; }
            }
            return { token: best, source: best ? '页面存储' : '' };
          })()`,
          true
        )
        if (found?.token) return { token: String(found.token), source: String(found.source) }
      } catch {}
    }
    if (this.manualToken) return { token: this.manualToken, source: '手动填写' }
    return { token: '', source: '' }
  }

  private async refreshTokenStatus(): Promise<string> {
    const { token, source } = await this.resolveToken()
    this.state.hasToken = Boolean(token)
    this.state.tokenSource = source
    this.broadcastState()
    return token
  }

  /** 在窗口 7 页面里同源请求接口；成功条件 code === 0 */
  private async apiRequest(method: 'GET' | 'POST', path: string, body?: any): Promise<any> {
    const wc = this.getWebContents()
    if (!wc) throw new Error('窗口 7 未打开 su.tt9527lo.com，请先在窗口 7 打开并登录后台')
    const token = await this.refreshTokenStatus()
    if (!token) throw new Error('没拿到登录 Token：请先在窗口 7 登录（或在侧边栏手动粘贴 Token）')
    const res = await wc.executeJavaScript(
      `(async function() {
        try {
          const headers = { 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN', 'Authorization': 'Bearer ' + ${JSON.stringify(token)} };
          const init = { method: ${JSON.stringify(method)}, headers, credentials: 'include', cache: 'no-store' };
          const body = ${JSON.stringify(body === undefined ? null : JSON.stringify(body))};
          if (body !== null) { headers['Content-Type'] = 'application/json'; init.body = body; }
          const res = await fetch(location.origin + ${JSON.stringify(path)}, init);
          const text = await res.text();
          let json = null;
          try { json = JSON.parse(text); } catch (e) {}
          if (res.status === 401 || res.status === 403) return { ok: false, error: 'HTTP ' + res.status + '（登录过期或无权限，请在窗口 7 重新登录）' };
          if (!json) return { ok: false, error: 'HTTP ' + res.status + ' 返回的不是 JSON：' + text.slice(0, 120) };
          if (json.code !== 0) {
            // 把接口返回的完整内容带回来，方便核对是哪个参数不对
            const detail = json.data !== undefined && json.data !== null ? '，data=' + JSON.stringify(json.data).slice(0, 200) : '';
            return { ok: false, error: (json.msg || json.message || '接口返回失败') + '（code ' + json.code + detail + '）' };
          }
          return { ok: true, data: json.data };
        } catch (err) {
          return { ok: false, error: err && err.message ? err.message : '请求异常' };
        }
      })()`,
      true
    )
    if (!res?.ok) throw new Error(res?.error || '请求失败')
    return res.data
  }

  private pushLog(ok: boolean, mode: string, source: string, steps: Array<{ name: string; ok: boolean; message: string }>) {
    this.state.logs.unshift({ ok, mode, source, timeText: formatNowTimeText(), steps })
    this.state.logs = this.state.logs.slice(0, 30)
  }

  public async loadCatalog(): Promise<Tab7Lottery[]> {
    this.state.isLoadingCatalog = true
    this.state.errorMessage = ''
    this.broadcastState()
    try {
      const data = await this.apiRequest('GET', '/api/game/pl/catalog')
      const list: Tab7Lottery[] = (Array.isArray(data) ? data : [])
        .filter((x: any) => x && x.lotteryCode)
        .map((x: any) => ({
          gameType: String(x.gameType || ''),
          lotteryCode: String(x.lotteryCode),
          lotteryName: String(x.lotteryName || x.lotteryCode),
        }))
      this.state.catalog = list
      this.state.lastActionText = `已加载彩种目录：${list.length} 个彩种`
      return list
    } catch (err: any) {
      this.state.errorMessage = err?.message || '加载彩种目录失败'
      throw err
    } finally {
      this.state.isLoadingCatalog = false
      this.broadcastState()
    }
  }

  private async fetchDetail(lotteryCode: string): Promise<LotteryDetail> {
    const d = await this.apiRequest('GET', `/api/game/pl/config/detail?lotteryCode=${encodeURIComponent(lotteryCode)}&_t=${Date.now()}`)
    const str = (v: any) => (v === null || v === undefined ? '' : String(v))
    const detail: LotteryDetail = {
      lotteryCode,
      lotteryName: str(d?.nameZh) || this.state.catalog.find((c) => c.lotteryCode === lotteryCode)?.lotteryName || lotteryCode,
      gameType: str(d?.gameType),
      categoryName: str(d?.categoryName),
      items: (Array.isArray(d?.items) ? d.items : []).map((it: any) => ({
        id: str(it.id),
        group: str(it.group),
        item: str(it.item),
        itemType: str(it.itemType),
        rate: str(it.rate),
        showRate: str(it.showRate),
        maxAmount: str(it.maxAmount),
      })),
    }
    this.detailCache.set(lotteryCode, detail)
    return detail
  }

  /** 导出：逐个彩种拉详情，展开成表格行（表格由侧边栏生成） */
  public async handleExport(lotteryCodes: string[]) {
    if (this.state.isFetching || this.state.isUpdating) {
      return { ok: false, rows: [] as Tab7ConfigRow[], message: '正在执行其他操作，请稍候' }
    }
    this.state.isFetching = true
    this.state.errorMessage = ''
    this.state.fetchedLotteries = 0
    this.state.totalLotteries = lotteryCodes.length
    this.broadcastState()
    const rows: Tab7ConfigRow[] = []
    const failed: string[] = []
    try {
      if (lotteryCodes.length === 0) throw new Error('请至少选择一个彩种')
      const rowsByCode: Tab7ConfigRow[][] = lotteryCodes.map(() => [])
      let fatalErr: any = null
      await runPool(lotteryCodes, CONCURRENCY, async (code, idx) => {
        if (fatalErr) return
        try {
          const d = await this.fetchDetail(code)
          for (const it of d.items) {
            rowsByCode[idx].push({
              gameType: d.gameType,
              categoryName: d.categoryName,
              lotteryCode: d.lotteryCode,
              lotteryName: d.lotteryName,
              itemId: it.id,
              group: it.group,
              item: it.item,
              itemType: it.itemType,
              rate: it.rate,
              showRate: it.showRate,
              maxAmount: it.maxAmount,
            })
          }
        } catch (err: any) {
          failed.push(`${code}：${err?.message || err}`)
          // Token / 页面问题每个彩种都会失败，直接停
          if (/Token|窗口 7|HTTP 40[13]/.test(String(err?.message))) fatalErr = err
        }
        this.state.fetchedLotteries++
        this.state.fetchProgressText = `正在拉取彩种详情（${this.state.fetchedLotteries}/${lotteryCodes.length}，同时 ${CONCURRENCY} 个）...`
        this.broadcastState()
      })
      if (fatalErr) throw fatalErr
      rows.push(...rowsByCode.flat())
      this.state.exportedRows = rows.length
      const msg = `导出 ${lotteryCodes.length - failed.length} 个彩种、${rows.length} 个投注项${failed.length ? `，${failed.length} 个彩种失败` : ''}`
      this.state.fetchProgressText = `${formatNowTimeText()} - ${msg}`
      this.state.lastActionText = msg
      if (failed.length) this.state.errorMessage = failed.slice(0, 5).join('；')
      this.pushLog(failed.length === 0, 'tab7_export', '导出赔率 / 限红', [
        { name: '导出', ok: failed.length === 0, message: msg },
        ...failed.slice(0, 10).map((f) => ({ name: '失败', ok: false, message: f })),
      ])
      return { ok: rows.length > 0, rows, message: msg }
    } catch (err: any) {
      const msg = err?.message || '导出失败'
      this.state.errorMessage = msg
      this.state.fetchProgressText = `${formatNowTimeText()} - 失败：${msg}`
      this.pushLog(false, 'tab7_export', '导出赔率 / 限红', [{ name: '导出', ok: false, message: msg }])
      return { ok: false, rows: [] as Tab7ConfigRow[], message: msg }
    } finally {
      this.state.isFetching = false
      this.broadcastState()
    }
  }

  /** 导入：读表格 → 拉涉及彩种的最新详情 → 对比出要改的赔率 / 限红 */
  public async handleParseImport(fileName: string, base64Data: string) {
    if (this.state.isUpdating || this.state.isFetching) {
      return { ok: false, message: '正在执行其他操作，请稍候', state: this.getPayload() }
    }
    this.state.errorMessage = ''
    this.state.isFetching = true
    this.broadcastState()
    try {
      const buf = Buffer.from(base64Data, 'base64')
      const rows = /\.csv$/i.test(fileName) ? parseCsvToRows(buf.toString('utf8')) : parseXlsxBufferToRows(buf)
      if (rows.length < 2) throw new Error('表格里没有数据行')

      // 按导出表头括号里的英文字段定位列，用户调整列顺序也能认
      const header = rows[0].map((h) => String(h || '').trim().toLowerCase())
      const col = (key: string) => header.findIndex((h) => h.includes(`(${key})`) || h === key)
      const cLottery = col('lotterycode')
      const cItem = col('itemid')
      const cRate = col('rate')
      const cShow = col('showrate')
      const cLimit = col('maxamount')
      if (cLottery < 0 || cItem < 0 || (cRate < 0 && cLimit < 0)) {
        throw new Error('表头不对：需要「彩种代码(lotteryCode)」「投注项ID(itemId)」以及「赔率(rate)」或「单项限红(maxAmount)」列，请用本窗口导出的表格修改')
      }

      interface ImportRow { lotteryCode: string; itemId: string; rate: string; showRate: string; maxAmount: string; line: number }
      const imported: ImportRow[] = []
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r]
        const lotteryCode = String(row[cLottery] ?? '').trim()
        const itemId = String(row[cItem] ?? '').trim()
        if (!lotteryCode || !itemId) continue
        imported.push({
          lotteryCode,
          itemId,
          rate: cRate >= 0 ? normalizeNumStr(row[cRate]) : '',
          showRate: cShow >= 0 ? normalizeNumStr(row[cShow]) : '',
          maxAmount: cLimit >= 0 ? normalizeNumStr(row[cLimit]) : '',
          line: r + 1,
        })
      }
      if (imported.length === 0) throw new Error('没有读到有效行（彩种代码 / 投注项ID 为空）')

      // 每个涉及的彩种都重新拉一次线上详情，作为修改前的值
      const codes = Array.from(new Set(imported.map((r) => r.lotteryCode)))
      const details = new Map<string, LotteryDetail>()
      for (let i = 0; i < codes.length; i++) {
        this.state.lastActionText = `正在核对线上数据 ${i + 1}/${codes.length}：${codes[i]}`
        this.broadcastState()
        details.set(codes[i], await this.fetchDetail(codes[i]))
      }

      const changes: Tab7ChangeItem[] = []
      const warnings: string[] = []
      const isNum = (v: string) => v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0
      for (const r of imported) {
        const d = details.get(r.lotteryCode)
        const live = d?.items.find((it) => it.id === r.itemId)
        if (!d || !live) {
          warnings.push(`第 ${r.line} 行：线上找不到 ${r.lotteryCode} #${r.itemId}`)
          continue
        }
        const base = { lotteryCode: r.lotteryCode, lotteryName: d.lotteryName, itemId: r.itemId, item: live.item, status: 'pending' as const, message: '' }
        // 空单元格 = 不改
        const newRate = r.rate || normalizeNumStr(live.rate)
        const oldShow = effectiveShowRate(live)
        const oldShowNum = normalizeNumStr(oldShow)
        // 没填展示赔率：线上为空就保持为空；线上展示赔率和赔率数值相同（如 2.90 / 2.9）就跟着新赔率改；否则保持原值
        const newShow = r.showRate || (oldShowNum && oldShowNum === normalizeNumStr(live.rate) ? newRate : oldShow)
        if (newRate !== normalizeNumStr(live.rate) || normalizeNumStr(newShow) !== oldShowNum) {
          if (!isNum(newRate) || (newShow !== '' && !isNum(newShow))) {
            warnings.push(`第 ${r.line} 行：赔率不是有效数字（${r.rate || '-'} / ${r.showRate || '-'}）`)
          } else {
            changes.push({
              ...base,
              key: `${r.lotteryCode}#${r.itemId}#odds`,
              kind: 'odds',
              oldValue: live.rate,
              newValue: newRate,
              oldShowRate: oldShow,
              newShowRate: newShow,
            })
          }
        }
        if (r.maxAmount && r.maxAmount !== normalizeNumStr(live.maxAmount)) {
          if (!isNum(r.maxAmount)) {
            warnings.push(`第 ${r.line} 行：限红不是有效数字（${r.maxAmount}）`)
          } else {
            changes.push({
              ...base,
              key: `${r.lotteryCode}#${r.itemId}#limit`,
              kind: 'limit',
              oldValue: live.maxAmount,
              newValue: r.maxAmount,
              oldShowRate: '',
              newShowRate: '',
            })
          }
        }
      }

      // 同一投注项ID在不同彩种填了不同目标值：如果是共用配置，后提交的会覆盖先提交的
      const targetById = new Map<string, Set<string>>()
      for (const c of changes) {
        const k = `${c.itemId}#${c.kind}`
        if (!targetById.has(k)) targetById.set(k, new Set())
        targetById.get(k)!.add(`${normalizeNumStr(c.newValue)}/${normalizeNumStr(c.newShowRate)}`)
      }
      for (const [k, set] of targetById) {
        if (set.size > 1) {
          const [id, kind] = k.split('#')
          warnings.push(`投注项ID ${id} 在多个彩种里填了不同的${kind === 'odds' ? '赔率' : '限红'}（${Array.from(set).join(' / ')}），如果是共用配置，最后提交的会生效`)
        }
      }

      this.state.importedFileName = fileName
      this.state.importedRowCount = imported.length
      this.state.changes = changes
      this.state.updateProgressCount = 0
      this.state.updateTotalCount = 0
      this.state.updateSuccessCount = 0
      this.state.updateFailCount = 0
      const oddsCnt = changes.filter((c) => c.kind === 'odds').length
      const msg = `已导入「${fileName}」${imported.length} 行：赔率变动 ${oddsCnt} 条，限红变动 ${changes.length - oddsCnt} 条${warnings.length ? `，${warnings.length} 行有问题已跳过` : ''}`
      this.state.lastActionText = msg
      if (warnings.length) this.state.errorMessage = warnings.slice(0, 6).join('；') + (warnings.length > 6 ? ' …' : '')
      return { ok: true, message: msg, state: this.getPayload() }
    } catch (err: any) {
      this.state.errorMessage = err?.message || '解析导入表格失败'
      return { ok: false, message: this.state.errorMessage, state: this.getPayload() }
    } finally {
      this.state.isFetching = false
      this.broadcastState()
    }
  }

  /** 逐条提交修改，最后按彩种重新拉详情核对 */
  public async handleRunUpdate(): Promise<Tab7ScriptState> {
    if (this.state.isUpdating || this.state.isFetching) return this.getPayload()
    const targets = this.state.changes.filter((c) => c.status !== 'ok')
    if (targets.length === 0) {
      this.state.errorMessage = '没有待修改的行（请先导入修改后的表格）'
      this.broadcastState()
      return this.getPayload()
    }

    this.shouldStop = false
    this.state.isUpdating = true
    this.state.errorMessage = ''
    this.state.updateProgressCount = 0
    this.state.updateTotalCount = targets.length
    this.state.updateSuccessCount = 0
    this.state.updateFailCount = 0
    this.broadcastState()

    const touched = new Set<string>()
    try {
      // 提交前再拉一次最新值，避免表格导入后线上又被别人改过
      const codes = Array.from(new Set(targets.map((c) => c.lotteryCode)))
      this.state.lastActionText = `提交前核对线上值：${codes.length} 个彩种`
      this.broadcastState()
      await runPool(codes, CONCURRENCY, async (code) => {
        const d = await this.fetchDetail(code)
        for (const c of targets.filter((t) => t.lotteryCode === code)) {
          const live = d.items.find((it) => it.id === c.itemId)
          if (!live) continue
          if (c.kind === 'odds') {
            c.oldValue = live.rate
            c.oldShowRate = effectiveShowRate(live)
          } else {
            c.oldValue = live.maxAmount
          }
        }
      })

      // 同时提交 CONCURRENCY 行；同一投注项ID的修改放在同一个任务里先后提交，避免互相冲突
      // 投注项ID 可能被多个彩种共用（如澳门 / 香港六合彩同一个 1525），改了一个另一个也跟着变
      const itemGroups = new Map<string, Tab7ChangeItem[]>()
      for (const c of targets) {
        const k = c.itemId
        if (!itemGroups.has(k)) itemGroups.set(k, [])
        itemGroups.get(k)!.push(c)
      }
      let stopAll = false
      let doneCount = 0
      const submitOne = async (c: Tab7ChangeItem, refreshLive: boolean) => {
        const i = targets.indexOf(c)
        if (refreshLive) {
          // 同组前面已提交过（可能是共用的同一条配置），重新拉线上值再判断
          try {
            const live = (await this.fetchDetail(c.lotteryCode)).items.find((it) => it.id === c.itemId)
            if (live) {
              c.oldValue = c.kind === 'odds' ? live.rate : live.maxAmount
              if (c.kind === 'odds') c.oldShowRate = effectiveShowRate(live)
            }
          } catch {}
        }
        const sameAsLive =
          normalizeNumStr(c.oldValue) === normalizeNumStr(c.newValue) &&
          (c.kind === 'limit' || normalizeNumStr(c.oldShowRate) === normalizeNumStr(c.newShowRate))
        if (sameAsLive) {
          c.status = 'ok'
          c.message = '线上已是目标值'
          this.state.updateSuccessCount++
        } else {
          const buildBody = () =>
            c.kind === 'odds'
              ? {
                  lotteryCode: c.lotteryCode,
                  itemId: c.itemId,
                  value: c.newValue,
                  expectedValue: c.oldValue || null,
                  showRate: c.newShowRate || null,
                  expectedShowRate: c.oldShowRate || null,
                  reason: '',
                }
              : {
                  lotteryCode: c.lotteryCode,
                  itemId: c.itemId,
                  value: c.newValue,
                  expectedValue: c.oldValue || null,
                  showRate: null,
                  expectedShowRate: null,
                  reason: '',
                }
          const path = c.kind === 'odds' ? '/api/game/pl/config/odds/save' : '/api/game/pl/config/item-limit/save'
          let body = buildBody()
          // 失败最多重试到第 3 次，仍失败就跳过这一行继续下一行；每次重试前重新拉线上值
          //（后端按 expectedValue 做冲突校验，线上值变了会报「配置已被其他管理员修改」）
          let fatal = false
          for (let attempt = 1; attempt <= SAVE_MAX_ATTEMPTS; attempt++) {
            if (attempt > 1) {
              this.state.lastActionText = `第 ${i + 1} 行失败，正在第 ${attempt} 次重试：${c.lotteryCode} #${c.itemId}`
              this.broadcastState()
              await sleep(SAVE_RETRY_DELAY_MS)
              try {
                const live = (await this.fetchDetail(c.lotteryCode)).items.find((it) => it.id === c.itemId)
                if (live) {
                  c.oldValue = c.kind === 'odds' ? live.rate : live.maxAmount
                  if (c.kind === 'odds') c.oldShowRate = effectiveShowRate(live)
                }
              } catch {}
              const done =
                normalizeNumStr(c.oldValue) === normalizeNumStr(c.newValue) &&
                (c.kind === 'limit' || normalizeNumStr(c.oldShowRate) === normalizeNumStr(c.newShowRate))
              if (done) {
                c.status = 'ok'
                c.message = '线上已是目标值'
                this.state.updateSuccessCount++
                break
              }
              body = buildBody()
            }
            try {
              await this.apiRequest('POST', path, body)
              c.status = 'ok'
              c.message = attempt > 1 ? `已提交（第 ${attempt} 次重试成功）` : '已提交'
              this.state.updateSuccessCount++
              touched.add(c.lotteryCode)
              break
            } catch (err: any) {
              const msg = String(err?.message || '提交失败')
              // 登录 / 窗口问题重试也没用，整批停下
              fatal = /Token|窗口 7|HTTP 40[13]/.test(msg)
              if (fatal || attempt === SAVE_MAX_ATTEMPTS) {
                c.status = 'fail'
                c.message = `${fatal ? '' : `重试 ${SAVE_MAX_ATTEMPTS} 次仍失败，已跳过：`}${msg}｜提交内容 ${JSON.stringify(body)}`
                this.state.updateFailCount++
                break
              }
            }
          }
          if (fatal) {
            this.state.errorMessage = c.message
            stopAll = true
          }
          await sleep(SAVE_INTERVAL_MS)
        }
        this.state.updateProgressCount = ++doneCount
        this.state.lastActionText = `正在修改 ${doneCount}/${targets.length}（同时 ${CONCURRENCY} 个，成功 ${this.state.updateSuccessCount}，失败 ${this.state.updateFailCount}）`
        this.state.changes = [...this.state.changes]
        this.broadcastState()
      }
      await runPool(Array.from(itemGroups.values()), CONCURRENCY, async (group) => {
        for (let k = 0; k < group.length; k++) {
          if (this.shouldStop || stopAll) return
          await submitOne(group[k], k > 0)
        }
      })

      // 核对：接口返回成功但线上值没变的标成失败
      let verifyFail = 0
      for (const code of touched) {
        this.state.lastActionText = `核对修改结果：${code}`
        this.broadcastState()
        const d = await this.fetchDetail(code)
        for (const c of targets.filter((t) => t.lotteryCode === code && t.status === 'ok' && t.message.startsWith('已提交'))) {
          const live = d.items.find((it) => it.id === c.itemId)
          const liveVal = c.kind === 'odds' ? live?.rate : live?.maxAmount
          const showOk = c.kind === 'limit' || normalizeNumStr(live?.showRate) === normalizeNumStr(c.newShowRate)
          if (normalizeNumStr(liveVal) === normalizeNumStr(c.newValue) && showOk) {
            c.message = '已生效'
          } else {
            c.status = 'fail'
            c.message = `接口返回成功，但线上仍是 ${liveVal ?? '-'}${showOk ? '' : `（展示 ${live?.showRate || '-'}）`}`
            verifyFail++
            this.state.updateSuccessCount--
            this.state.updateFailCount++
          }
        }
      }

      const msg = `${this.shouldStop ? '已停止' : '修改完成'}：成功 ${this.state.updateSuccessCount} 条，失败 ${this.state.updateFailCount} 条${verifyFail ? `（其中 ${verifyFail} 条核对未生效）` : ''}`
      this.state.lastActionText = `${formatNowTimeText()} - ${msg}`
      this.pushLog(this.state.updateFailCount === 0 && !this.shouldStop, 'tab7_update', `批量修改（${this.state.importedFileName || '导入表格'}）`, [
        { name: '结果', ok: this.state.updateFailCount === 0, message: msg },
        ...targets
          .filter((c) => c.status === 'fail')
          .slice(0, 20)
          .map((c) => ({ name: `${c.lotteryCode} #${c.itemId} ${c.item}`, ok: false, message: c.message })),
      ])
    } catch (err: any) {
      this.state.errorMessage = err?.message || '批量修改异常'
      this.state.lastActionText = `${formatNowTimeText()} - 异常：${this.state.errorMessage}`
    } finally {
      this.state.changes = [...this.state.changes]
      this.state.isUpdating = false
      this.shouldStop = false
      this.broadcastState()
    }
    return this.getPayload()
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('tab7:get-state', async () => {
      await this.refreshTokenStatus()
      return this.getPayload()
    })
    ipcMain.handle('tab7:set-manual-token', async (_, token: string) => {
      this.manualToken = String(token || '').replace(/^Bearer\s+/i, '').trim()
      await this.refreshTokenStatus()
      return this.getPayload()
    })
    ipcMain.handle('tab7:load-catalog', async () => {
      try {
        await this.loadCatalog()
      } catch {}
      return this.getPayload()
    })
    ipcMain.handle('tab7:export', async (_, input: { lotteryCodes: string[] }) =>
      this.handleExport(Array.isArray(input?.lotteryCodes) ? input.lotteryCodes.map(String) : [])
    )
    ipcMain.handle('tab7:parse-import', async (_, input: { fileName: string; base64Data: string }) =>
      this.handleParseImport(input?.fileName || 'limits.xlsx', input?.base64Data || '')
    )
    ipcMain.handle('tab7:run-update', async () => this.handleRunUpdate())
    ipcMain.handle('tab7:stop-update', () => {
      this.shouldStop = true
      return this.getPayload()
    })
    ipcMain.handle('tab7:clear-import', () => {
      if (!this.state.isUpdating) {
        this.state.changes = []
        this.state.importedFileName = ''
        this.state.importedRowCount = 0
        this.state.errorMessage = ''
        this.broadcastState()
      }
      return this.getPayload()
    })
    ipcMain.handle('tab7:clear-logs', () => {
      this.state.logs = []
      this.broadcastState()
      return this.getPayload()
    })
  }
}
