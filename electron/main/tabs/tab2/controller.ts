import { ipcMain, type WebContentsView } from 'electron'
import { formatNowTimeText, readConfig, writeConfig } from '../../core/configStore'
import { TAB2_CONFIG } from './config'
import { TAB2_INJECTED_SCRIPT } from './injectedScript'
import {
  executeTab2EncryptedRequest,
  TAB2_SAMPLE_TOKEN,
  type Tab2RequestResult,
} from './transportCrypto'
import {
  PP_DEFAULT_AGENT_ID,
  parsePpBetLimitExcel,
  computePpBetLimitUpdate,
  computePgBetLimitUpdate,
  type SlotGameVendor,
  type PpImportedGameItem,
  type PpGamePreviewItem,
} from './ppBetLimitHelper'

export interface Tab2TestRequestInput {
  method: 'GET' | 'POST'
  url: string
  paramsText?: string
  dataText?: string
  token?: string
}

export class Tab2Controller {
  private viewGetter: () => WebContentsView | null
  private notifyRenderer: (channel: string, payload: any) => void
  private ppImportedItems: PpImportedGameItem[] = []
  private ppPreviewRawMap = new Map<number, PpGamePreviewItem>()
  private shouldStopPpBatch = false

  public state = {
    enabled: false,
    lastRunText: '',
    token: TAB2_SAMPLE_TOKEN,
    lastTestResult: null as Tab2RequestResult | null,
    logs: [] as any[],
    ppBetLimit: {
      vendor: 'PP' as SlotGameVendor,
      agentId: PP_DEFAULT_AGENT_ID,
      fileName: '',
      sheet1Count: 0,
      sheet2Count: 0,
      matchedCount: 0,
      unmatchedNames: [] as string[],
      isPreviewing: false,
      previewItems: [] as Omit<PpGamePreviewItem, 'rawDetail'>[],
      isRunning: false,
      currentIndex: 0,
      totalToRun: 0,
      successCount: 0,
      failCount: 0,
      statusText: '',
      lastRunText: '',
      recentResults: [] as Array<{
        gameId: number
        gameName: string
        ok: boolean
        summary: string
      }>,
    },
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
    if (typeof data.tab2ScriptEnabled === 'boolean') {
      this.state.enabled = data.tab2ScriptEnabled
    }
    if (typeof data.tab2LastRunText === 'string') {
      this.state.lastRunText = data.tab2LastRunText
    }
    if (typeof data.tab2Token === 'string' && data.tab2Token.trim()) {
      this.state.token = data.tab2Token.trim()
    }
    if (Array.isArray(data.tab2Logs)) {
      this.state.logs = data.tab2Logs.slice(0, 30)
    }
  }

  public saveState(): void {
    writeConfig({
      tab2ScriptEnabled: this.state.enabled,
      tab2LastRunText: this.state.lastRunText,
      tab2Token: this.state.token,
      tab2Logs: this.state.logs.slice(0, 30),
    })
  }

  public getPayload() {
    return {
      enabled: this.state.enabled,
      lastRunText: this.state.lastRunText,
      token: this.state.token,
      lastTestResult: this.state.lastTestResult,
      logs: this.state.logs,
      ppBetLimit: this.state.ppBetLimit,
    }
  }

  public broadcastState(): void {
    this.notifyRenderer('tab2:state-updated', this.getPayload())
  }

  private getTab2WebContents() {
    const view = this.viewGetter()
    if (!view || view.webContents.isDestroyed()) return null
    const url = view.webContents.getURL() || ''
    // 严格校验域名：仅在窗口2对应的 https://zk.omgsoft.cc 下允许注入与执行
    if (!url.startsWith(TAB2_CONFIG.allowedOrigin)) return null
    return view.webContents
  }

  public async injectScript(): Promise<boolean> {
    const wc = this.getTab2WebContents()
    if (!wc) return false
    try {
      await wc.executeJavaScript(TAB2_INJECTED_SCRIPT, true)
      return true
    } catch (err: any) {
      console.error('[Tab2Controller] 注入脚本失败:', err?.message)
      return false
    }
  }

  public async onDidFinishLoad(): Promise<void> {
    // 页面加载完成后始终注入 WebCrypto Hook 与 __TAB2_AUTO_SCRIPT__ 工具对象
    await this.injectScript()
    // 尝试自动同步窗口2已登录的 Token
    await this.extractPageToken(true)
  }

  /**
   * 从窗口2 (https://zk.omgsoft.cc/) localStorage 中提取当前登录的 Bearer Token
   */
  public async extractPageToken(silent = false): Promise<{ ok: boolean; token: string; message: string }> {
    await this.injectScript()
    const wc = this.getTab2WebContents()
    if (!wc) {
      return {
        ok: false,
        token: this.state.token,
        message: '窗口2 (zk.omgsoft.cc) 尚未就绪，使用当前已保存的 Token',
      }
    }

    try {
      const pageToken = await wc.executeJavaScript(
        `window.__TAB2_AUTO_SCRIPT__ ? window.__TAB2_AUTO_SCRIPT__.getAccessToken() : ''`,
        true
      )
      if (typeof pageToken === 'string' && pageToken.trim()) {
        this.state.token = pageToken.trim()
        this.saveState()
        this.broadcastState()
        return {
          ok: true,
          token: this.state.token,
          message: '已成功从窗口2提取最新登录 Token',
        }
      }
      return {
        ok: false,
        token: this.state.token,
        message: silent ? '' : '窗口2当前未检测到登录态 localStorage Token，保留现有 Token',
      }
    } catch (err: any) {
      return {
        ok: false,
        token: this.state.token,
        message: err?.message || '提取 Token 失败',
      }
    }
  }

  /**
   * 获取当前可用的 Bearer Token（优先尝试从窗口2实时同步，否则使用已保存/默认 Token）
   */
  public async resolveActiveToken(): Promise<string> {
    const extracted = await this.extractPageToken(true)
    if (extracted.ok && extracted.token) {
      return extracted.token
    }
    return (this.state.token || TAB2_SAMPLE_TOKEN).trim()
  }

  /**
   * 执行 GET / POST 加密请求测试并解析返回内容
   */
  public async runEncryptedRequestTest(input: Tab2TestRequestInput, source = '加密请求测试') {
    const method = (input.method || 'GET').toUpperCase() as 'GET' | 'POST'
    const url = (input.url || '/v2/user/getUserPatronControlLogList').trim()

    let tokenToUse = (input.token ?? this.state.token).trim()
    if (!tokenToUse) {
      const extracted = await this.extractPageToken(true)
      tokenToUse = extracted.token || TAB2_SAMPLE_TOKEN
    } else {
      this.state.token = tokenToUse
    }

    let parsedParams: any = undefined
    if (input.paramsText && input.paramsText.trim()) {
      const rawParams = input.paramsText.trim()
      if (rawParams.startsWith('{')) {
        try {
          parsedParams = JSON.parse(rawParams)
        } catch {
          parsedParams = rawParams
        }
      } else {
        parsedParams = rawParams
      }
    }

    let parsedData: any = undefined
    if (method === 'POST' && input.dataText && input.dataText.trim()) {
      const rawData = input.dataText.trim()
      try {
        parsedData = JSON.parse(rawData)
      } catch {
        parsedData = rawData
      }
    }

    const result = await executeTab2EncryptedRequest({
      url,
      method,
      params: parsedParams,
      data: parsedData,
      token: tokenToUse,
    })

    this.state.lastTestResult = result
    this.state.lastRunText = `${formatNowTimeText()} (${result.ok ? '成功' : '失败'} ${result.durationMs}ms)`

    const totalInfo =
      result.decryptedData?.data?.total !== undefined
        ? ` | total: ${result.decryptedData.data.total}`
        : ''
    const listLenInfo = Array.isArray(result.decryptedData?.data?.list)
      ? ` | list: ${result.decryptedData.data.list.length}条`
      : ''

    this.state.logs.unshift({
      ok: result.ok,
      mode: 'tab2_encrypted_request',
      source,
      timeText: formatNowTimeText(),
      steps: [
        {
          name: `${result.method} ${result.pathname}`,
          ok: result.ok,
          message: result.ok
            ? `HTTP ${result.status} | msg: ${result.decryptedData?.msg || 'OK'}${totalInfo}${listLenInfo} (${result.durationMs}ms)`
            : `失败: ${result.error || result.decryptedData?.msg || `HTTP ${result.status}`}`,
        },
      ],
    })
    this.state.logs = this.state.logs.slice(0, 30)
    this.saveState()
    this.broadcastState()
    return result
  }

  public async executeTaskNow(source = '手动执行') {
    await this.runEncryptedRequestTest(
      {
        method: 'GET',
        url: '/v2/user/getUserPatronControlLogList',
        paramsText: JSON.stringify({ page: 1, limit: 20 }),
        token: this.state.token,
      },
      source
    )
    return this.getPayload()
  }

  public onTick(): void {
    // 预留给窗口 2 定时轮询任务使用（仅当 this.state.enabled 为 true 时在窗口 2 执行）
  }

  private async fetchPpGameDetail(
    agentId: number,
    gameId: number,
    token: string
  ): Promise<Record<string, any>> {
    const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms))
    let res = await executeTab2EncryptedRequest({
      url: '/v2/config/getSlotsPgGameDetail',
      method: 'GET',
      params: { agent_id: agentId, game_id: gameId },
      token,
    })
    for (
      let retry = 1;
      !res.ok && (res.status === 403 || res.status === 429 || res.status === 0) && retry <= 2;
      retry++
    ) {
      await sleepMs(400 * retry)
      res = await executeTab2EncryptedRequest({
        url: '/v2/config/getSlotsPgGameDetail',
        method: 'GET',
        params: { agent_id: agentId, game_id: gameId },
        token,
      })
    }
    if (!res.ok) {
      throw new Error(res.error || res.decryptedData?.msg || `查询详情失败 (HTTP ${res.status})`)
    }
    const data = res.decryptedData?.data
    if (!data || typeof data !== 'object') {
      throw new Error(res.decryptedData?.msg || '详情返回数据为空')
    }
    return data
  }

  private async updatePpGameConfig(
    payload: Record<string, any>,
    token: string
  ): Promise<Tab2RequestResult> {
    const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms))
    let res = await executeTab2EncryptedRequest({
      url: '/v2/config/updateSlotsPgGameConfig',
      method: 'POST',
      data: payload,
      token,
    })
    for (
      let retry = 1;
      !res.ok && (res.status === 403 || res.status === 429 || res.status === 0) && retry <= 2;
      retry++
    ) {
      await sleepMs(400 * retry)
      res = await executeTab2EncryptedRequest({
        url: '/v2/config/updateSlotsPgGameConfig',
        method: 'POST',
        data: payload,
        token,
      })
    }
    return res
  }

  public handlePpParseExcel(input: { fileName: string; base64Data: string }) {
    try {
      const parsed = parsePpBetLimitExcel(input.base64Data)
      this.ppImportedItems = parsed.items
      this.ppPreviewRawMap.clear()

      const pp = this.state.ppBetLimit
      pp.vendor = parsed.vendor
      pp.fileName = input.fileName || `${parsed.vendor}游戏限红.xlsx`
      pp.sheet1Count = parsed.sheet1Count
      pp.sheet2Count = parsed.sheet2Count
      pp.matchedCount = parsed.matchedCount
      pp.unmatchedNames = parsed.unmatchedNames.slice(0, 50)
      pp.previewItems = []
      pp.recentResults = []
      pp.currentIndex = 0
      pp.totalToRun = parsed.matchedCount
      pp.successCount = 0
      pp.failCount = 0
      pp.statusText = `已识别 [${parsed.vendor} 模式]：共 ${parsed.sheet2Count} 款游戏，匹配限红 ${parsed.matchedCount} 款${
        parsed.unmatchedNames.length > 0 ? `，未匹配 ${parsed.unmatchedNames.length} 款` : ''
      }。请点击「先审核前 3 条」预览改动值。`
      this.broadcastState()
      return {
        ok: true,
        message: pp.statusText,
        state: this.getPayload(),
      }
    } catch (err: any) {
      const msg = err?.message || '解析 Excel 失败'
      this.state.ppBetLimit.statusText = `导入失败: ${msg}`
      this.broadcastState()
      return {
        ok: false,
        message: msg,
        state: this.getPayload(),
      }
    }
  }

  public async handlePpPreviewFirst3(input?: { agentId?: number; token?: string }) {
    const pp = this.state.ppBetLimit
    if (pp.isPreviewing || pp.isRunning) return this.getPayload()

    const matchedItems = this.ppImportedItems.filter((it) => it.matched)
    if (matchedItems.length === 0) {
      pp.statusText = '请先导入包含 Sheet1 和 Sheet2 的 PP 游戏限红 Excel 文件'
      this.broadcastState()
      return this.getPayload()
    }

    const agentId = Number(input?.agentId) || 0
    if (!agentId) {
      pp.statusText = '请先选择目标商户 (agent_id)'
      this.broadcastState()
      return this.getPayload()
    }
    pp.agentId = agentId
    pp.isPreviewing = true
    pp.previewItems = []
    this.ppPreviewRawMap.clear()
    pp.statusText = `正在查询前 3 条游戏详情并计算改动值 (代理 ${agentId})...`
    this.broadcastState()

    try {
      const token = (input?.token || '').trim() || (await this.resolveActiveToken())
      const first3 = matchedItems.slice(0, 3)

      for (let i = 0; i < first3.length; i++) {
        const item = first3[i]
        pp.statusText = `正在查询预检第 ${i + 1}/${first3.length} 条：${item.gameName} (${item.gameId})...`
        this.broadcastState()

        try {
          const detail = await this.fetchPpGameDetail(agentId, item.gameId, token)
          const preview =
            item.vendor === 'PG'
              ? computePgBetLimitUpdate(
                  detail,
                  item.pgCsValues || [],
                  item.pgCsRawText || '',
                  item.gameName
                )
              : computePpBetLimitUpdate(detail, item.minBet, item.maxBet, item.gameName)
          this.ppPreviewRawMap.set(item.gameId, preview)
          const { rawDetail: _omit, ...publicPreview } = preview
          pp.previewItems.push(publicPreview)
        } catch (err: any) {
          pp.previewItems.push({
            vendor: item.vendor,
            gameId: item.gameId,
            gameName: item.gameName,
            targetMinBet: item.minBet,
            targetMaxBet: item.maxBet,
            lines: 0,
            levelsText: '-',
            oldAmountRaw: '-',
            newAmountRaw: '-',
            oldMinLimit: 0,
            oldMaxLimit: 0,
            newMinLimit: 0,
            newMaxLimit: 0,
            actualMinTotalBet: 0,
            actualMaxTotalBet: 0,
            oldDefaultRaw: '-',
            newDefaultRaw: '-',
            oldDefaultDesc: '-',
            newDefaultDesc: '-',
            newDefaultTotalBet: 0,
            ok: false,
            error: err?.message || '查询失败',
          })
        }
        this.broadcastState()
      }

      const okCount = pp.previewItems.filter((p) => p.ok).length
      pp.statusText = `前 ${first3.length} 条预检完成（成功 ${okCount} 条），请先核对下方「旧值 → 新值」，确认无误后再提交修改`
    } catch (err: any) {
      pp.statusText = `预检异常: ${err?.message || '失败'}`
    } finally {
      pp.isPreviewing = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  public async handlePpRunBatch(input?: {
    mode?: 'first3' | 'all'
    agentId?: number
    token?: string
  }) {
    const pp = this.state.ppBetLimit
    if (pp.isRunning || pp.isPreviewing) return this.getPayload()

    const matchedItems = this.ppImportedItems.filter((it) => it.matched)
    if (matchedItems.length === 0) {
      pp.statusText = '请先导入 PP 游戏限红 Excel 文件'
      this.broadcastState()
      return this.getPayload()
    }

    const mode: 'first3' | 'all' = input?.mode === 'all' ? 'all' : 'first3'
    const targetList = mode === 'first3' ? matchedItems.slice(0, 3) : matchedItems
    const agentId = Number(input?.agentId) || 0
    if (!agentId) {
      pp.statusText = '请先选择目标商户 (agent_id)'
      this.broadcastState()
      return this.getPayload()
    }
    const modeLabel = mode === 'first3' ? '前 3 条测试提交' : `全部 ${targetList.length} 条批量修改`

    this.shouldStopPpBatch = false
    pp.agentId = agentId
    pp.isRunning = true
    pp.currentIndex = 0
    pp.totalToRun = targetList.length
    pp.successCount = 0
    pp.failCount = 0
    pp.recentResults = []
    pp.statusText = `[${modeLabel}] 正在启动 (代理 ${agentId})...`
    this.broadcastState()

    try {
      const token = (input?.token || '').trim() || (await this.resolveActiveToken())
      const CONCURRENCY = 3

      const processSingleItem = async (item: PpImportedGameItem) => {
        try {
          // 若前3条已有同一商户刚预检过的 rawDetail，直接复用，否则现查详情
          let calc = this.ppPreviewRawMap.get(item.gameId)
          if (!calc || !calc.rawDetail || Number(calc.rawDetail.agent_id) !== agentId) {
            const detail = await this.fetchPpGameDetail(agentId, item.gameId, token)
            calc =
              item.vendor === 'PG'
                ? computePgBetLimitUpdate(
                    detail,
                    item.pgCsValues || [],
                    item.pgCsRawText || '',
                    item.gameName
                  )
                : computePpBetLimitUpdate(detail, item.minBet, item.maxBet, item.gameName)
          }

          const updatePayload = {
            ...calc.rawDetail,
            agent_id: agentId,
            game_id: item.gameId,
            a_slots_amount: calc.newAmountRaw,
            a_slots_defaultamount: calc.newDefaultRaw,
          }

          const updRes = await this.updatePpGameConfig(updatePayload, token)
          if (!updRes.ok) {
            throw new Error(
              updRes.error || updRes.decryptedData?.msg || `修改失败 (HTTP ${updRes.status})`
            )
          }

          pp.successCount++
          pp.recentResults.unshift({
            gameId: item.gameId,
            gameName: item.gameName,
            ok: true,
            summary:
              calc.vendor === 'PG'
                ? `PG | 档位 [${calc.pgAmountDisplayText}] | 默认 ${calc.newDefaultRaw}`
                : `PP ${calc.lines}线 | 上下限 ${calc.newMinLimit}~${calc.newMaxLimit} | 默认 ${calc.newDefaultDesc}`,
          })
        } catch (err: any) {
          pp.failCount++
          pp.recentResults.unshift({
            gameId: item.gameId,
            gameName: item.gameName,
            ok: false,
            summary: err?.message || '执行失败',
          })
        } finally {
          pp.currentIndex++
          pp.recentResults = pp.recentResults.slice(0, 300)
          pp.statusText = `[${modeLabel} · 并发${CONCURRENCY}] (${pp.currentIndex}/${targetList.length}) 成功 ${pp.successCount} / 失败 ${pp.failCount} · 最近: ${item.gameName} (${item.gameId})`
          this.broadcastState()
        }
      }

      // 第 1 条先单独执行，确保 v1 -> v2 传输会话握手完成后再开启 3 并发
      if (targetList.length > 0 && !this.shouldStopPpBatch) {
        const first = targetList[0]
        pp.statusText = `[${modeLabel} · 并发${CONCURRENCY}] (0/${targetList.length}) 正在初始化会话: ${first.gameName} (${first.gameId})...`
        this.broadcastState()
        await processSingleItem(first)
      }

      if (targetList.length > 1 && !this.shouldStopPpBatch) {
        let nextIdx = 1
        const workerCount = Math.min(CONCURRENCY, targetList.length - 1)
        const workers = Array.from({ length: workerCount }, async () => {
          while (!this.shouldStopPpBatch) {
            const idx = nextIdx++
            if (idx >= targetList.length) break
            await processSingleItem(targetList[idx])
          }
        })
        await Promise.all(workers)
      }

      const stopped = this.shouldStopPpBatch
      const summaryText = `[${modeLabel}] ${stopped ? '已手动停止' : '执行完成'}：成功 ${pp.successCount} 条，失败 ${pp.failCount} 条 (共 ${pp.currentIndex}/${targetList.length})`
      pp.statusText = summaryText
      pp.lastRunText = `${formatNowTimeText()} - ${summaryText}`

      this.state.logs.unshift({
        ok: pp.failCount === 0,
        mode: 'tab2_pp_bet_limit',
        source: `PP游戏限红 · ${modeLabel}`,
        timeText: formatNowTimeText(),
        steps: [
          {
            name: `代理 ${agentId} (${pp.fileName || 'Excel'})`,
            ok: pp.failCount === 0,
            message: `成功 ${pp.successCount} / 失败 ${pp.failCount} / 共 ${pp.currentIndex} 条`,
          },
        ],
      })
      this.state.logs = this.state.logs.slice(0, 30)
      this.saveState()
    } catch (err: any) {
      pp.statusText = `[${modeLabel}] 异常中断: ${err?.message || '失败'}`
      pp.lastRunText = `${formatNowTimeText()} (${pp.statusText})`
    } finally {
      pp.isRunning = false
      this.shouldStopPpBatch = false
      this.broadcastState()
    }

    return this.getPayload()
  }

  public handlePpStopBatch() {
    if (this.state.ppBetLimit.isRunning) {
      this.shouldStopPpBatch = true
      this.state.ppBetLimit.statusText = '正在停止 (等待当前游戏处理完成)...'
      this.broadcastState()
    }
    return this.getPayload()
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('tab2:get-state', () => this.getPayload())

    ipcMain.handle('tab2:set-enabled', async (_, enabled: boolean) => {
      this.state.enabled = Boolean(enabled)
      this.saveState()
      if (this.state.enabled) {
        await this.injectScript()
      }
      this.broadcastState()
      return this.getPayload()
    })

    ipcMain.handle('tab2:run-now', async () => {
      return await this.executeTaskNow('立即测试')
    })

    ipcMain.handle('tab2:test-request', async (_, input: Tab2TestRequestInput) => {
      return await this.runEncryptedRequestTest(input, `${input.method || 'GET'} 测试`)
    })

    ipcMain.handle('tab2:extract-token', async () => {
      return await this.extractPageToken(false)
    })

    ipcMain.handle('tab2:decrypt-captured', async (_, rawResponseText: string, status = 200) => {
      await this.injectScript()
      const wc = this.getTab2WebContents()
      if (!wc) {
        return {
          ok: false,
          error: '窗口2 (zk.omgsoft.cc) 页面未打开，无法查找页面会话密钥',
        }
      }
      try {
        return await wc.executeJavaScript(
          `window.__TAB2_AUTO_SCRIPT__.decryptCapturedResponse(${JSON.stringify(rawResponseText)}, ${Number(status) || 200})`,
          true
        )
      } catch (err: any) {
        return {
          ok: false,
          error: err?.message || '解密失败',
        }
      }
    })

    ipcMain.handle(
      'tab2:decrypt-curl',
      async (_, input: { curlText?: string; rawResponseText?: string; status?: number } = {}) => {
        await this.injectScript()
        const wc = this.getTab2WebContents()
        if (!wc) {
          return {
            ok: false,
            error: '窗口2 (zk.omgsoft.cc) 页面未打开，无法查找页面会话密钥',
          }
        }
        try {
          return await wc.executeJavaScript(
            `window.__TAB2_AUTO_SCRIPT__.decryptCurlAndResponse(${JSON.stringify({
              curlText: input?.curlText || '',
              rawResponseText: input?.rawResponseText || '',
              status: Number(input?.status) || 200,
            })})`,
            true
          )
        } catch (err: any) {
          return {
            ok: false,
            error: err?.message || '解密失败',
          }
        }
      }
    )

    ipcMain.handle(
      'tab2:pp-parse-excel',
      (_, input: { fileName: string; base64Data: string }) => {
        return this.handlePpParseExcel(input)
      }
    )

    ipcMain.handle(
      'tab2:pp-preview-first3',
      async (_, input?: { agentId?: number; token?: string }) => {
        return await this.handlePpPreviewFirst3(input)
      }
    )

    ipcMain.handle(
      'tab2:pp-run-batch',
      async (_, input?: { mode?: 'first3' | 'all'; agentId?: number; token?: string }) => {
        return await this.handlePpRunBatch(input)
      }
    )

    ipcMain.handle('tab2:pp-stop-batch', () => {
      return this.handlePpStopBatch()
    })

    ipcMain.handle('tab2:clear-logs', () => {
      this.state.logs = []
      this.saveState()
      this.broadcastState()
      return this.getPayload()
    })
  }
}
