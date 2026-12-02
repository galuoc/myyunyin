import { ipcMain, type WebContentsView } from 'electron'
import zlib from 'node:zlib'
import { formatNowTimeText, readConfig, writeConfig } from '../../core/configStore'
import { scheduleCookieSnapshot } from '../../core/cookieStore'
import { TAB4_CONFIG } from './config'
import type {
  Tab4OddsItem,
  Tab4OddsDiffItem,
  Tab4ScriptState,
} from '../../../../src/types/browser'

export const GAME_TYPE_LABELS: Record<string, string> = {
  '': '全部',
  lottery28: '28类',
  quick3: '快三',
  aus5: '澳洲幸运5',
  aus10: '澳洲幸运10',
  marksix: '六合彩',
}

function unescapeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
}

function colLettersToIndex(letters: string): number {
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64)
  }
  return idx - 1
}

/**
 * 基于 ZIP Central Directory + Node.js zlib.inflateRawSync 解析 .xlsx 文件所有单元格行
 */
export function parseXlsxBufferToRows(buf: Buffer): string[][] {
  // 查找 End of Central Directory (EOCD: 0x06054b50)
  let eocdOffset = -1
  const minEocdSearch = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minEocdSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('不是有效的 .xlsx (ZIP) 文件格式')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  const files = new Map<string, string>()
  let ptr = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break
    const compressionMethod = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const fileNameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOffset = buf.readUInt32LE(ptr + 42)
    const fileName = buf.subarray(ptr + 46, ptr + 46 + fileNameLen).toString('utf8')

    ptr += 46 + fileNameLen + extraLen + commentLen

    if (
      fileName === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(fileName)
    ) {
      if (localHeaderOffset + 30 > buf.length) continue
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
      const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize)

      let contentBuf: Buffer
      if (compressionMethod === 0) {
        contentBuf = compressedSlice
      } else if (compressionMethod === 8) {
        contentBuf = zlib.inflateRawSync(compressedSlice)
      } else {
        continue
      }
      files.set(fileName, contentBuf.toString('utf8'))
    }
  }

  // 1. 解析 sharedStrings.xml
  const sharedStrings: string[] = []
  const sstXml = files.get('xl/sharedStrings.xml')
  if (sstXml) {
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g
    let siMatch: RegExpExecArray | null
    while ((siMatch = siRegex.exec(sstXml)) !== null) {
      const siBody = siMatch[1]
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tMatch: RegExpExecArray | null
      let text = ''
      while ((tMatch = tRegex.exec(siBody)) !== null) {
        text += unescapeXmlEntities(tMatch[1])
      }
      sharedStrings.push(text)
    }
  }

  // 2. 找到第一个工作表 sheet1.xml
  const sheetXml =
    files.get('xl/worksheets/sheet1.xml') ||
    Array.from(files.entries()).find(([k]) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))?.[1]

  if (!sheetXml) {
    throw new Error('在 Excel 文件中未找到工作表数据 (sheet1.xml)')
  }

  const rows: string[][] = []
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowBody = rowMatch[1]
    const rowCells: string[] = []
    let nextFallbackCol = 0

    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let cellMatch: RegExpExecArray | null
    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cellMatch[1] || ''
      const cellInner = cellMatch[2] || ''

      const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs)
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : nextFallbackCol
      nextFallbackCol = colIdx + 1

      const typeMatch = /\bt="([^"]+)"/.exec(attrs)
      const cellType = typeMatch ? typeMatch[1] : ''

      let cellValue = ''
      if (cellType === 's') {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellInner)
        if (vMatch) {
          const sstIdx = Number(vMatch[1].trim())
          cellValue = sharedStrings[sstIdx] ?? ''
        }
      } else if (cellType === 'inlineStr') {
        const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
        let tMatch: RegExpExecArray | null
        while ((tMatch = tRegex.exec(cellInner)) !== null) {
          cellValue += unescapeXmlEntities(tMatch[1])
        }
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellInner)
        if (vMatch) {
          cellValue = unescapeXmlEntities(vMatch[1].trim())
        } else {
          const tMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(cellInner)
          if (tMatch) {
            cellValue = unescapeXmlEntities(tMatch[1])
          }
        }
      }

      while (rowCells.length <= colIdx) {
        rowCells.push('')
      }
      rowCells[colIdx] = cellValue
    }

    if (rowCells.some((c) => c.trim() !== '')) {
      rows.push(rowCells)
    }
  }

  return rows
}

/**
 * 解析 CSV 文本为二维数组
 */
export function parseCsvToRows(csvText: string): string[][] {
  const clean = csvText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = clean.split('\n').filter((l) => l.trim().length > 0)
  return lines.map((line) => {
    const cells: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"'
          i++
        } else if (ch === '"') {
          inQuotes = false
        } else {
          cur += ch
        }
      } else {
        if (ch === '"') {
          inQuotes = true
        } else if (ch === ',') {
          cells.push(cur.trim())
          cur = ''
        } else {
          cur += ch
        }
      }
    }
    cells.push(cur.trim())
    return cells
  })
}

function normalizeRateStr(val: any): string {
  if (val === null || val === undefined) return ''
  const s = String(val).trim()
  if (!s) return ''
  const n = Number(s)
  if (Number.isFinite(n)) {
    // 消除 Excel 浮点数精度尾差，如 1.9700000000000002 -> 1.97
    return String(Number(n.toFixed(6)))
  }
  return s
}

function parseNullableCell(val: string | undefined): any {
  if (val === undefined || val === null) return null
  const trimmed = String(val).trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return null
  return trimmed
}

function parseNullableNumOrStr(val: string | undefined): any {
  const parsed = parseNullableCell(val)
  if (parsed === null) return null
  const n = Number(parsed)
  return Number.isFinite(n) ? n : parsed
}

export class Tab4Controller {
  private viewGetter: () => WebContentsView | null
  private notifyRenderer: (channel: string, payload: any) => void

  private cachedServerItemsById = new Map<number, Tab4OddsItem>()
  private importedItems: Tab4OddsItem[] = []
  private changedItems: Tab4OddsItem[] = []
  private shouldStopUpdate = false
  private lastUserActiveTimestamp = Date.now()

  public state: Tab4ScriptState = {
    selectedGameType: 'marksix',
    autoRefreshEnabled: false,
    autoRefreshMinutes: 10,
    lastAutoRefreshTime: '',
    lastUserActiveTimestamp: Date.now(),
    isFetching: false,
    fetchProgressText: '待拉取 (选择分类后点击导出赔率列表)',
    fetchedCount: 0,
    totalCount: 0,
    exportedCount: 0,
    importedFileName: '',
    importedTotalCount: 0,
    changedCount: 0,
    diffPreviewList: [],
    onlyUpdateChanged: true,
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
    viewGetter: () => WebContentsView | null,
    notifyRenderer: (channel: string, payload: any) => void
  ) {
    this.viewGetter = viewGetter
    this.notifyRenderer = notifyRenderer
    this.loadPersistedState()
    this.registerIpcHandlers()
  }

  public loadPersistedState(): void {
    const data = readConfig()
    if (typeof data.tab4AutoRefreshEnabled === 'boolean') {
      this.state.autoRefreshEnabled = data.tab4AutoRefreshEnabled
    }
    if (typeof data.tab4AutoRefreshMinutes === 'number' && data.tab4AutoRefreshMinutes >= 1) {
      this.state.autoRefreshMinutes = Math.floor(data.tab4AutoRefreshMinutes)
    }
    if (typeof data.tab4LastAutoRefreshTime === 'string') {
      this.state.lastAutoRefreshTime = data.tab4LastAutoRefreshTime
    }
  }

  public saveState(): void {
    writeConfig({
      tab4AutoRefreshEnabled: this.state.autoRefreshEnabled,
      tab4AutoRefreshMinutes: this.state.autoRefreshMinutes,
      tab4LastAutoRefreshTime: this.state.lastAutoRefreshTime,
    })
  }

  public getPayload(): Tab4ScriptState {
    return {
      ...this.state,
      lastUserActiveTimestamp: this.lastUserActiveTimestamp,
    }
  }

  public broadcastState(): void {
    this.notifyRenderer('tab4:state-updated', this.getPayload())
  }

  private getTab4WebContents() {
    const view = this.viewGetter()
    if (!view || view.webContents.isDestroyed()) return null
    const url = view.webContents.getURL() || ''
    if (!url.startsWith(TAB4_CONFIG.allowedOrigin)) return null
    return view.webContents
  }

  public async injectIdleTracker(): Promise<boolean> {
    const wc = this.getTab4WebContents()
    if (!wc) return false
    try {
      await wc.executeJavaScript(
        `(function() {
          if (window.__IDLE_TRACKER_INITIALIZED__) return;
          window.__IDLE_TRACKER_INITIALIZED__ = true;
          window.__LAST_ACTIVE_TIME__ = Date.now();
          let lastRecord = 0;
          const markActive = () => {
            const now = Date.now();
            if (now - lastRecord > 800) {
              lastRecord = now;
              window.__LAST_ACTIVE_TIME__ = now;
            }
          };
          ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'click'].forEach((evt) => {
            window.addEventListener(evt, markActive, { passive: true, capture: true });
          });
        })()`,
        true
      )
      return true
    } catch {
      return false
    }
  }

  public async onDidFinishLoad(): Promise<void> {
    if (this.state.autoRefreshEnabled) {
      this.lastUserActiveTimestamp = Date.now()
      await this.injectIdleTracker()
    }
  }

  public async checkIdleKeepAlive(): Promise<void> {
    if (!this.state.autoRefreshEnabled) return
    const wc = this.getTab4WebContents()
    if (!wc || wc.isLoading()) return

    try {
      const pageActive = await wc.executeJavaScript(`window.__LAST_ACTIVE_TIME__ || 0`, true)
      if (typeof pageActive === 'number' && pageActive > this.lastUserActiveTimestamp) {
        this.lastUserActiveTimestamp = pageActive
        this.broadcastState()
      }
    } catch {}

    const minutes = Math.max(1, Number(this.state.autoRefreshMinutes) || 10)
    const thresholdMs = minutes * 60 * 1000
    const idleMs = Date.now() - this.lastUserActiveTimestamp

    if (idleMs >= thresholdMs) {
      this.lastUserActiveTimestamp = Date.now()
      try {
        const pingStatus = await wc.executeJavaScript(
          `(async function() {
            const url = location.origin + '/dashboard/todayFocus/data';
            const res = await fetch(url, {
              method: 'GET',
              headers: {
                'Accept': 'application/json, text/javascript, */*; q=0.01',
                'X-Requested-With': 'XMLHttpRequest',
                'Accept-Language': 'zh-CN'
              },
              credentials: 'include'
            });
            return res.ok ? '成功' : ('HTTP ' + res.status);
          })()`,
          true
        )
        this.state.lastAutoRefreshTime = `${formatNowTimeText()} (${pingStatus || '成功'})`
        scheduleCookieSnapshot()
      } catch {
        this.state.lastAutoRefreshTime = `${formatNowTimeText()} (失败)`
      }
      this.saveState()
      this.broadcastState()
    }
  }

  public onTick(): void {
    this.checkIdleKeepAlive()
  }

  /**
   * 分页拉取指定 gameType 的全部赔率列表
   */
  public async fetchAllOddsFromServer(gameType: string): Promise<Tab4OddsItem[]> {
    const wc = this.getTab4WebContents()
    if (!wc) {
      throw new Error('窗口4 (游戏中心) 未就绪或尚未登录进入页面')
    }

    const pageSize = 200
    let offset = 0
    let total = 0
    const allItems: Tab4OddsItem[] = []

    while (true) {
      const pageResult = await wc.executeJavaScript(
        `(async function() {
          try {
            if (location.pathname.toLowerCase().includes('login')) {
              return { ok: false, error: '当前处于登录页，请先在窗口4登录游戏中心' };
            }
            const gameType = ${JSON.stringify(gameType || '')};
            const offset = ${offset};
            const limit = ${pageSize};
            const url = location.origin + '/plottery/odds/list?gameType=' + encodeURIComponent(gameType) + '&offset=' + offset + '&limit=' + limit;
            const res = await fetch(url, {
              method: 'GET',
              headers: {
                'Accept': '*/*',
                'Accept-Language': 'zh-CN',
                'X-Requested-With': 'XMLHttpRequest'
              },
              credentials: 'include'
            });
            if (res.redirected && res.url.toLowerCase().includes('login')) {
              return { ok: false, error: '登录已过期，请先在窗口4重新登录游戏中心' };
            }
            if (!res.ok) {
              return { ok: false, error: 'HTTP ' + res.status + (res.status === 401 || res.status === 403 ? ' (未登录或无权限)' : '') };
            }
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            if (contentType.includes('text/html')) {
              return { ok: false, error: '尚未在窗口4登录或会话已过期，请先在窗口4登录' };
            }
            const json = await res.json();
            if (!json || (json.code !== 200 && !json.success) || !json.data || !Array.isArray(json.data.list)) {
              return { ok: false, error: (json && json.msg) ? json.msg : '未获取到数据 (请确认已在窗口4登录游戏中心)' };
            }
            return {
              ok: true,
              total: Number(json.data.total) || 0,
              list: json.data.list
            };
          } catch (err) {
            return { ok: false, error: err && err.message ? err.message : '请求异常' };
          }
        })()`,
        true
      )

      if (!pageResult || !pageResult.ok) {
        throw new Error(pageResult?.error || '拉取赔率列表失败')
      }

      const list: Tab4OddsItem[] = pageResult.list || []
      total = Number(pageResult.total) || 0
      allItems.push(...list)

      this.state.fetchedCount = allItems.length
      this.state.totalCount = total
      this.state.fetchProgressText = `正在拉取赔率数据: ${allItems.length} / ${total} 条...`
      this.broadcastState()

      if (list.length === 0 || allItems.length >= total) {
        break
      }
      offset += list.length
    }

    for (const item of allItems) {
      if (item && Number.isFinite(Number(item.id))) {
        this.cachedServerItemsById.set(Number(item.id), item)
      }
    }

    return allItems
  }

  public async handleFetchOddsList(gameType: string) {
    if (this.state.isFetching) {
      return {
        ok: false,
        items: [],
        total: 0,
        message: '正在拉取中，请稍候',
        state: this.getPayload(),
      }
    }

    this.state.selectedGameType = gameType
    this.state.isFetching = true
    this.state.errorMessage = ''
    this.state.fetchedCount = 0
    this.state.totalCount = 0
    const label = GAME_TYPE_LABELS[gameType] || gameType || '全部'
    this.state.fetchProgressText = `开始拉取【${label}】赔率列表...`
    this.broadcastState()

    try {
      const items = await this.fetchAllOddsFromServer(gameType)
      this.state.exportedCount = items.length
      const msg = `成功导出【${label}】共 ${items.length} 条赔率数据`
      this.state.fetchProgressText = `${formatNowTimeText()} - ${msg}`
      this.state.lastActionText = msg
      this.state.logs.unshift({
        ok: true,
        mode: 'odds_export',
        source: `导出赔率 (${label})`,
        timeText: formatNowTimeText(),
        steps: [{ name: `拉取 ${label} 赔率列表`, ok: true, message: `共 ${items.length} 条` }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.broadcastState()

      return {
        ok: true,
        items,
        total: items.length,
        message: msg,
        state: this.getPayload(),
      }
    } catch (err: any) {
      const errMsg = err?.message || '拉取赔率失败'
      this.state.errorMessage = errMsg
      this.state.fetchProgressText = `${formatNowTimeText()} - 失败: ${errMsg}`
      this.state.logs.unshift({
        ok: false,
        mode: 'odds_export',
        source: `导出赔率 (${label})`,
        timeText: formatNowTimeText(),
        steps: [{ name: `拉取 ${label} 赔率列表`, ok: false, message: errMsg }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.broadcastState()

      return {
        ok: false,
        items: [],
        total: 0,
        message: errMsg,
        state: this.getPayload(),
      }
    } finally {
      this.state.isFetching = false
      this.broadcastState()
    }
  }

  public async handleParseImportExcel(fileName: string, base64Data: string) {
    try {
      this.state.errorMessage = ''
      const buf = Buffer.from(base64Data, 'base64')
      const isCsv = /\.csv$/i.test(fileName)
      const rows = isCsv ? parseCsvToRows(buf.toString('utf8')) : parseXlsxBufferToRows(buf)

      if (rows.length < 2) {
        throw new Error('导入的表格中没有有效数据行')
      }

      // 动态识别表头列索引，同时提供标准导出列位置回退
      const headerRow = rows[0].map((h) => String(h || '').trim())
      const findCol = (keywords: string[], fallbackIdx: number): number => {
        const idx = headerRow.findIndex((h) => {
          const lower = h.toLowerCase()
          return keywords.some((kw) => lower === kw.toLowerCase() || lower.includes(kw.toLowerCase()))
        })
        return idx !== -1 ? idx : fallbackIdx
      }

      const idCol = findCol(['id'], 0)
      const gameTypeCol = findCol(['游戏分类代码', 'gametype'], 1)
      const groupNameCol = findCol(['玩法分组', 'groupname'], 3)
      const itemCol = findCol(['投注项名称', '投注项', 'item'], 4)
      const codeCol = findCol(['玩法代码', 'code'], 5)
      const rateCol = findCol(['结算赔率', 'rate'], 6)
      const showRateCol = findCol(['展示赔率', 'showrate'], 7)
      const lotteryCodeCol = findCol(['lotterycode', '彩种代码'], 8)
      const categoryCodeCol = findCol(['categorycode', '分类代码'], 9)
      const nameEnCol = findCol(['nameen', '英文名'], 10)
      const nameIdCol = findCol(['nameid', '印尼名'], 11)
      const nameViCol = findCol(['namevi', '越南名'], 12)
      const itemTypeCol = findCol(['itemtype', '项类型'], 13)
      const luckyNumbersCol = findCol(['luckynumbers', '幸运号'], 14)
      const maxAmountCol = findCol(['maxamount', '最大限额'], 15)
      const sortCol = findCol(['sort', '排序'], 16)

      const parsedItems: Tab4OddsItem[] = []
      const gameTypesInFile = new Set<string>()

      for (let r = 1; r < rows.length; r++) {
        const row = rows[r]
        const rawId = Number(String(row[idCol] ?? '').trim())
        if (!Number.isFinite(rawId) || rawId <= 0) continue

        const gt = String(row[gameTypeCol] ?? '').trim()
        if (gt) gameTypesInFile.add(gt)

        const rateStr = normalizeRateStr(row[rateCol])
        const showRateStr = normalizeRateStr(row[showRateCol])

        parsedItems.push({
          id: rawId,
          gameType: gt,
          lotteryCode: parseNullableCell(row[lotteryCodeCol]),
          categoryCode: parseNullableCell(row[categoryCodeCol]),
          groupName: parseNullableCell(row[groupNameCol]),
          item: parseNullableCell(row[itemCol]),
          code: parseNullableCell(row[codeCol]),
          nameEn: parseNullableCell(row[nameEnCol]),
          nameId: parseNullableCell(row[nameIdCol]),
          nameVi: parseNullableCell(row[nameViCol]),
          rate: rateStr,
          showRate: showRateStr,
          itemType: parseNullableNumOrStr(row[itemTypeCol]),
          luckyNumbers: parseNullableCell(row[luckyNumbersCol]),
          maxAmount: parseNullableNumOrStr(row[maxAmountCol]),
          sort: parseNullableNumOrStr(row[sortCol]),
        })
      }

      if (parsedItems.length === 0) {
        throw new Error('未能从表格中解析出有效的赔率记录 (请确认包含 ID、结算赔率、展示赔率 列)')
      }

      // 如果本地尚未缓存对应 ID 的线上数据，尝试静默拉取最新线上数据以精确对比变更并补全完整字段
      const hasUncachedId = parsedItems.some((it) => !this.cachedServerItemsById.has(it.id))
      if (hasUncachedId && this.getTab4WebContents()) {
        try {
          if (gameTypesInFile.size === 1) {
            const singleGt = Array.from(gameTypesInFile)[0]
            await this.fetchAllOddsFromServer(singleGt)
          } else {
            await this.fetchAllOddsFromServer('')
          }
        } catch {
          // 静默忽略拉取异常，直接使用表格自身完整列数据
        }
      }

      // 与线上/缓存数据进行合并与变更对比
      const mergedItems: Tab4OddsItem[] = []
      const changedList: Tab4OddsItem[] = []
      const diffPreviews: Tab4OddsDiffItem[] = []

      for (const imported of parsedItems) {
        const serverOrig = this.cachedServerItemsById.get(imported.id)
        const merged: Tab4OddsItem = serverOrig
          ? {
              ...serverOrig,
              rate: imported.rate !== '' ? imported.rate : String(serverOrig.rate ?? ''),
              showRate:
                imported.showRate !== '' ? imported.showRate : String(serverOrig.showRate ?? ''),
            }
          : imported

        mergedItems.push(merged)

        if (serverOrig) {
          const oldRate = normalizeRateStr(serverOrig.rate)
          const newRate = normalizeRateStr(merged.rate)
          const oldShowRate = normalizeRateStr(serverOrig.showRate)
          const newShowRate = normalizeRateStr(merged.showRate)

          if (oldRate !== newRate || oldShowRate !== newShowRate) {
            changedList.push(merged)
            diffPreviews.push({
              id: merged.id,
              gameType: merged.gameType,
              groupName: String(merged.groupName || ''),
              item: String(merged.item || ''),
              code: String(merged.code || ''),
              oldRate,
              newRate,
              oldShowRate,
              newShowRate,
            })
          }
        } else {
          // 若无缓存基线，则默认全部视为待修改项
          changedList.push(merged)
          diffPreviews.push({
            id: merged.id,
            gameType: merged.gameType,
            groupName: String(merged.groupName || ''),
            item: String(merged.item || ''),
            code: String(merged.code || ''),
            oldRate: '--',
            newRate: normalizeRateStr(merged.rate),
            oldShowRate: '--',
            newShowRate: normalizeRateStr(merged.showRate),
          })
        }
      }

      this.importedItems = mergedItems
      this.changedItems = changedList
      this.state.importedFileName = fileName
      this.state.importedTotalCount = mergedItems.length
      this.state.changedCount = changedList.length
      this.state.diffPreviewList = diffPreviews.slice(0, 100)

      const summaryMsg = `已导入「${fileName}」共 ${mergedItems.length} 条，识别到 ${changedList.length} 条赔率变更`
      this.state.lastActionText = summaryMsg
      this.broadcastState()

      return {
        ok: true,
        importedCount: mergedItems.length,
        changedCount: changedList.length,
        message: summaryMsg,
        state: this.getPayload(),
      }
    } catch (err: any) {
      const errMsg = err?.message || '解析导入表格失败'
      this.state.errorMessage = errMsg
      this.broadcastState()
      return {
        ok: false,
        importedCount: 0,
        changedCount: 0,
        message: errMsg,
        state: this.getPayload(),
      }
    }
  }

  /**
   * 逐条调用 POST /plottery/odds/update 修改赔率
   */
  public async handleRunBatchUpdate(onlyUpdateChanged?: boolean): Promise<Tab4ScriptState> {
    if (this.state.isUpdating) return this.getPayload()
    if (typeof onlyUpdateChanged === 'boolean') {
      this.state.onlyUpdateChanged = onlyUpdateChanged
    }

    const wc = this.getTab4WebContents()
    if (!wc) {
      this.state.errorMessage = '窗口4 (游戏中心) 未就绪或尚未进入页面'
      this.broadcastState()
      return this.getPayload()
    }

    if (this.importedItems.length === 0) {
      this.state.errorMessage = '请先导入修改后的赔率表格文件'
      this.broadcastState()
      return this.getPayload()
    }

    const targets = this.state.onlyUpdateChanged ? this.changedItems : this.importedItems
    if (targets.length === 0) {
      this.state.errorMessage =
        '未检测到任何赔率变动行（如需强制重新提交全部行，请切换为「全部逐条修改」）'
      this.broadcastState()
      return this.getPayload()
    }

    this.shouldStopUpdate = false
    this.state.isUpdating = true
    this.state.errorMessage = ''
    this.state.updateProgressCount = 0
    this.state.updateTotalCount = targets.length
    this.state.updateSuccessCount = 0
    this.state.updateFailCount = 0
    this.state.lastActionText = `开始逐条修改赔率 (共 ${targets.length} 条)...`
    this.broadcastState()

    const stepLogs: Array<{ name: string; ok: boolean; message: string }> = []

    try {
      for (let i = 0; i < targets.length; i++) {
        if (this.shouldStopUpdate) {
          stepLogs.push({
            name: '手动中止',
            ok: false,
            message: `已在第 ${i} / ${targets.length} 条处停止`,
          })
          break
        }

        const item = targets[i]
        const updatePayload = {
          id: Number(item.id),
          gameType: item.gameType ?? null,
          lotteryCode: item.lotteryCode ?? null,
          categoryCode: item.categoryCode ?? null,
          groupName: item.groupName ?? null,
          item: item.item ?? null,
          code: item.code ?? null,
          nameEn: item.nameEn ?? null,
          nameId: item.nameId ?? null,
          nameVi: item.nameVi ?? null,
          rate: String(item.rate ?? '').trim(),
          showRate: String(item.showRate ?? '').trim(),
          itemType: item.itemType ?? null,
          luckyNumbers: item.luckyNumbers ?? null,
          maxAmount: item.maxAmount ?? null,
          sort: item.sort ?? null,
        }

        const res = await wc.executeJavaScript(
          `(async function() {
            try {
              const payload = ${JSON.stringify(updatePayload)};
              const response = await fetch(location.origin + '/plottery/odds/update', {
                method: 'POST',
                headers: {
                  'Accept': '*/*',
                  'Content-Type': 'application/json',
                  'Cache-Control': 'no-cache',
                  'Pragma': 'no-cache'
                },
                credentials: 'include',
                body: JSON.stringify(payload)
              });
              if (response.redirected && response.url.toLowerCase().includes('login')) {
                return { ok: false, error: '登录已过期，请先在窗口4重新登录' };
              }
              if (!response.ok) {
                return { ok: false, error: 'HTTP ' + response.status };
              }
              const ct = (response.headers.get('content-type') || '').toLowerCase();
              if (ct.includes('text/html')) {
                return { ok: false, error: '尚未登录或会话已过期，请先在窗口4登录' };
              }
              const json = await response.json();
              if (!json || (json.code !== 200 && !json.success)) {
                return { ok: false, error: (json && json.msg) ? json.msg : '修改失败' };
              }
              return { ok: true, msg: json.msg || '操作成功' };
            } catch (err) {
              return { ok: false, error: err && err.message ? err.message : '请求异常' };
            }
          })()`,
          true
        )

        this.state.updateProgressCount = i + 1
        if (res && res.ok) {
          this.state.updateSuccessCount++
          this.cachedServerItemsById.set(Number(item.id), { ...item })
          if (stepLogs.length < 40) {
            stepLogs.push({
              name: `#${item.id} ${item.groupName || ''}-${item.item || ''}`,
              ok: true,
              message: `结算:${updatePayload.rate} / 展示:${updatePayload.showRate}`,
            })
          }
        } else {
          this.state.updateFailCount++
          stepLogs.push({
            name: `#${item.id} ${item.groupName || ''}-${item.item || ''}`,
            ok: false,
            message: res?.error || '修改失败',
          })
        }

        this.state.lastActionText = `正在逐条修改: ${this.state.updateProgressCount} / ${this.state.updateTotalCount} (成功 ${this.state.updateSuccessCount}, 失败 ${this.state.updateFailCount})`
        this.broadcastState()
      }

      // 更新剩余未提交的变更列表
      const updatedChanges: Tab4OddsItem[] = []
      const updatedPreviews: Tab4OddsDiffItem[] = []
      for (const imported of this.importedItems) {
        const serverOrig = this.cachedServerItemsById.get(imported.id)
        if (!serverOrig) continue
        const oldRate = normalizeRateStr(serverOrig.rate)
        const newRate = normalizeRateStr(imported.rate)
        const oldShowRate = normalizeRateStr(serverOrig.showRate)
        const newShowRate = normalizeRateStr(imported.showRate)
        if (oldRate !== newRate || oldShowRate !== newShowRate) {
          updatedChanges.push(imported)
          updatedPreviews.push({
            id: imported.id,
            gameType: imported.gameType,
            groupName: String(imported.groupName || ''),
            item: String(imported.item || ''),
            code: String(imported.code || ''),
            oldRate,
            newRate,
            oldShowRate,
            newShowRate,
          })
        }
      }
      this.changedItems = updatedChanges
      this.state.changedCount = updatedChanges.length
      this.state.diffPreviewList = updatedPreviews.slice(0, 100)

      const finishMsg = `${this.shouldStopUpdate ? '已停止' : '批量修改完成'}：成功 ${this.state.updateSuccessCount} 条，失败 ${this.state.updateFailCount} 条`
      this.state.lastActionText = `${formatNowTimeText()} - ${finishMsg}`
      this.state.logs.unshift({
        ok: this.state.updateFailCount === 0 && !this.shouldStopUpdate,
        mode: 'odds_update',
        source: `批量修改赔率 (${this.state.importedFileName || '导入表格'})`,
        timeText: formatNowTimeText(),
        steps:
          stepLogs.length > 0
            ? stepLogs.slice(0, 25)
            : [{ name: '批量修改赔率', ok: true, message: finishMsg }],
      })
      this.state.logs = this.state.logs.slice(0, 30)
    } catch (err: any) {
      const errMsg = err?.message || '批量修改赔率异常'
      this.state.errorMessage = errMsg
      this.state.lastActionText = `${formatNowTimeText()} - 异常: ${errMsg}`
    } finally {
      this.state.isUpdating = false
      this.shouldStopUpdate = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('tab4:get-state', () => this.getPayload())

    ipcMain.handle('tab4:set-auto-refresh', async (_, patch: any = {}) => {
      if (typeof patch.enabled === 'boolean') {
        this.state.autoRefreshEnabled = patch.enabled
      }
      if (patch.minutes !== undefined) {
        this.state.autoRefreshMinutes = Math.max(
          1,
          Math.min(1440, Math.floor(Number(patch.minutes) || 10))
        )
      }
      this.lastUserActiveTimestamp = Date.now()
      this.saveState()
      if (this.state.autoRefreshEnabled) {
        await this.injectIdleTracker()
      }
      this.broadcastState()
      return this.getPayload()
    })

    ipcMain.handle('tab4:fetch-odds-list', async (_, input: { gameType: string }) => {
      return await this.handleFetchOddsList(input?.gameType ?? '')
    })

    ipcMain.handle(
      'tab4:parse-import-excel',
      async (_, input: { fileName: string; base64Data: string }) => {
        return await this.handleParseImportExcel(input?.fileName || 'odds.xlsx', input?.base64Data || '')
      }
    )

    ipcMain.handle('tab4:set-only-update-changed', (_, onlyUpdateChanged: boolean) => {
      this.state.onlyUpdateChanged = Boolean(onlyUpdateChanged)
      this.broadcastState()
      return this.getPayload()
    })

    ipcMain.handle('tab4:run-batch-update', async (_, input?: { onlyUpdateChanged?: boolean }) => {
      return await this.handleRunBatchUpdate(input?.onlyUpdateChanged)
    })

    ipcMain.handle('tab4:stop-batch-update', () => {
      this.shouldStopUpdate = true
      return this.getPayload()
    })

    ipcMain.handle('tab4:clear-logs', () => {
      this.state.logs = []
      this.broadcastState()
      return this.getPayload()
    })
  }
}

