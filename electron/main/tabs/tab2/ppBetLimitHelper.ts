import zlib from 'node:zlib'

export const PP_DEFAULT_AGENT_ID = 106124

export type SlotGameVendor = 'PP' | 'PG'

export interface PpImportedGameItem {
  vendor: SlotGameVendor
  gameId: number
  gameName: string
  minBet: number
  maxBet: number
  pgCsValues?: number[]
  pgCsRawText?: string
  matched: boolean
  sheet1Name?: string
}

export interface PpGamePreviewItem {
  vendor: SlotGameVendor
  gameId: number
  gameName: string
  targetMinBet: number
  targetMaxBet: number
  pgCsRawText?: string
  pgAmountDisplayText?: string
  lines: number
  levelsText: string
  oldAmountRaw: string
  newAmountRaw: string
  oldMinLimit: number
  oldMaxLimit: number
  newMinLimit: number
  newMaxLimit: number
  actualMinTotalBet: number
  actualMaxTotalBet: number
  oldDefaultRaw: string
  newDefaultRaw: string
  oldDefaultDesc: string
  newDefaultDesc: string
  newDefaultTotalBet: number
  ok: boolean
  error?: string
  rawDetail?: Record<string, any>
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

function parseSheetXmlToRows(sheetXml: string, sharedStrings: string[]): string[][] {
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
        }
      }

      while (rowCells.length <= colIdx) {
        rowCells.push('')
      }
      rowCells[colIdx] = cellValue
    }

    if (rowCells.some((v) => String(v || '').trim() !== '')) {
      rows.push(rowCells)
    }
  }
  return rows
}

/**
 * 解析多工作表 .xlsx 文件（纯 Node.js ZIP + zlib，无需外部依赖）
 */
export function parseXlsxAllSheets(buf: Buffer): { name: string; rows: string[][] }[] {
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
      fileName === 'xl/workbook.xml' ||
      fileName === 'xl/_rels/workbook.xml.rels' ||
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

  // 解析 workbook.xml.rels: rId -> Target (e.g. worksheets/sheet1.xml)
  const relMap = new Map<string, string>()
  const relsXml = files.get('xl/_rels/workbook.xml.rels') || ''
  const relRegex = /<Relationship\b([^>]+?)\/?>/g
  let relMatch: RegExpExecArray | null
  while ((relMatch = relRegex.exec(relsXml)) !== null) {
    const attrs = relMatch[1]
    const idM = /\bId="([^"]+)"/.exec(attrs)
    const targetM = /\bTarget="([^"]+)"/.exec(attrs)
    if (idM && targetM) {
      const target = targetM[1].replace(/^\/?/, '')
      relMap.set(idM[1], target.startsWith('xl/') ? target : `xl/${target}`)
    }
  }

  const result: { name: string; rows: string[][] }[] = []
  const wbXml = files.get('xl/workbook.xml') || ''
  const sheetTagRegex = /<sheet\b([^>]+?)\/?>/g
  let shMatch: RegExpExecArray | null
  let fallbackIdx = 1
  while ((shMatch = sheetTagRegex.exec(wbXml)) !== null) {
    const attrs = shMatch[1]
    const nameM = /\bname="([^"]+)"/.exec(attrs)
    const rIdM = /\br:id="([^"]+)"/.exec(attrs)
    const name = nameM ? unescapeXmlEntities(nameM[1]) : `Sheet${fallbackIdx}`
    const path = (rIdM && relMap.get(rIdM[1])) || `xl/worksheets/sheet${fallbackIdx}.xml`
    fallbackIdx++
    const xml = files.get(path)
    if (xml) {
      result.push({ name, rows: parseSheetXmlToRows(xml, sharedStrings) })
    }
  }

  if (result.length === 0) {
    const sortedSheetKeys = Array.from(files.keys())
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort()
    for (const k of sortedSheetKeys) {
      result.push({ name: k, rows: parseSheetXmlToRows(files.get(k)!, sharedStrings) })
    }
  }

  return result
}

function normalizeGameNameKey(name: string): string {
  return String(name || '')
    .trim()
    .replace(/[\s\-–—_:：·•.,，!！'’"“”()（）]+/g, '')
    .toLowerCase()
}

function parseNumericCell(val: string | number | undefined): number {
  const cleaned = String(val ?? '')
    .replace(/,/g, '')
    .trim()
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : 0
}

/**
 * 解析 PP / PG 游戏限红 Excel（自动识别 PP / PG）：
 * - PG 模式：表头含「投注大小(cs)」或工作表名含 PG
 *   - Sheet 1 (PG游戏限红汇总): GID + 游戏名称 + 投注大小(cs)
 *   - Sheet 2 (Sheet1/Sheet2): 游戏名称 + 游戏ID
 * - PP 模式：
 *   - Sheet 1 (PP游戏限红汇总): 中文名 + 常规最小(sc×l) + 常规最大(sc×l)
 *   - Sheet 2 (Sheet1/Sheet2): 游戏名称 + 游戏ID
 */
export function parsePpBetLimitExcel(base64Data: string): {
  vendor: SlotGameVendor
  items: PpImportedGameItem[]
  sheet1Count: number
  sheet2Count: number
  matchedCount: number
  unmatchedNames: string[]
} {
  const buf = Buffer.from(base64Data, 'base64')
  const sheets = parseXlsxAllSheets(buf)
  if (sheets.length < 2) {
    throw new Error(`Excel 仅包含 ${sheets.length} 个工作表，需要包含限红汇总表与游戏ID表`)
  }

  const limitSheet =
    sheets.find((s) =>
      (s.rows[0] || []).some((h) => /投注大小\(cs\)|常规最小|常规最大|最小投注/i.test(h))
    ) || sheets[0]
  const idSheet =
    sheets.find(
      (s) => s !== limitSheet && (s.rows[0] || []).some((h) => /游戏id|game_id|\bid\b/i.test(h))
    ) ||
    sheets.find((s) => s !== limitSheet) ||
    sheets[1]

  const s1Header = limitSheet.rows[0] || []
  const pgCsCol = s1Header.findIndex((h) => /投注大小\s*\(\s*cs\s*\)|^cs$/i.test(h))
  const isPgMode = pgCsCol >= 0 || /pg/i.test(limitSheet.name)
  const vendor: SlotGameVendor = isPgMode ? 'PG' : 'PP'

  // 解析游戏ID表 (Sheet1 / Sheet2) 表头列索引
  const s2Header = idSheet.rows[0] || []
  let s2NameCol = s2Header.findIndex((h) => /游戏名称|游戏中文名|中文名|名称/.test(h))
  let s2IdCol = s2Header.findIndex((h) => /游戏id|game_id|id/i.test(h))
  if (s2NameCol < 0) s2NameCol = 0
  if (s2IdCol < 0) s2IdCol = 1

  if (isPgMode) {
    let s1GidCol = s1Header.findIndex((h) => /^gid$|游戏id|game_id/i.test(h.trim()))
    let s1NameCol = s1Header.findIndex((h) => /游戏名称|游戏中文名|中文名/.test(h))
    if (s1NameCol < 0) s1NameCol = 2
    const csCol = pgCsCol >= 0 ? pgCsCol : 5

    type PgEntry = { name: string; gid: number; csValues: number[]; csRawText: string }
    const byGid = new Map<number, PgEntry>()
    const byExactName = new Map<string, PgEntry>()
    const byNormName = new Map<string, PgEntry>()
    let sheet1Count = 0

    for (let i = 1; i < limitSheet.rows.length; i++) {
      const row = limitSheet.rows[i]
      const rawName = String(row[s1NameCol] || '').trim()
      const gid = s1GidCol >= 0 ? Math.floor(parseNumericCell(row[s1GidCol])) : 0
      const csRawText = String(row[csCol] || '').trim()
      const csValues = csRawText
        .split(/[,，\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
      if ((!rawName && !gid) || csValues.length === 0) continue

      sheet1Count++
      const entry: PgEntry = { name: rawName, gid, csValues, csRawText }
      if (gid > 0) byGid.set(gid, entry)
      if (rawName) {
        byExactName.set(rawName, entry)
        byNormName.set(normalizeGameNameKey(rawName), entry)
      }
    }

    const items: PpImportedGameItem[] = []
    const unmatchedNames: string[] = []
    const seenGameIds = new Set<number>()

    for (let i = 1; i < idSheet.rows.length; i++) {
      const row = idSheet.rows[i]
      const gameName = String(row[s2NameCol] || '').trim()
      const gameId = Math.floor(parseNumericCell(row[s2IdCol]))
      if (!gameId || gameId <= 0 || seenGameIds.has(gameId)) continue
      seenGameIds.add(gameId)

      const matched =
        byGid.get(gameId) ||
        byExactName.get(gameName) ||
        byNormName.get(normalizeGameNameKey(gameName))
      if (matched) {
        items.push({
          vendor: 'PG',
          gameId,
          gameName: gameName || matched.name,
          minBet: matched.csValues[0] * 1000,
          maxBet: matched.csValues[matched.csValues.length - 1] * 1000,
          pgCsValues: matched.csValues,
          pgCsRawText: matched.csRawText,
          matched: true,
          sheet1Name: matched.name,
        })
      } else {
        items.push({
          vendor: 'PG',
          gameId,
          gameName,
          minBet: 0,
          maxBet: 0,
          matched: false,
        })
        unmatchedNames.push(`${gameName || '未命名'} (${gameId})`)
      }
    }

    return {
      vendor: 'PG',
      items,
      sheet1Count,
      sheet2Count: items.length,
      matchedCount: items.filter((it) => it.matched).length,
      unmatchedNames,
    }
  }

  // PP 模式：解析限红表 (PP游戏限红汇总) 表头列索引：优先匹配「常规最小(sc×l)」「常规最大(sc×l)」与「中文名」
  let s1NameCol = s1Header.findIndex((h) => /游戏中文名|中文名/.test(h))
  if (s1NameCol < 0) s1NameCol = s1Header.findIndex((h) => /游戏名称|名称/.test(h))
  let s1MinCol = s1Header.findIndex((h) => /常规最小/.test(h))
  if (s1MinCol < 0) s1MinCol = s1Header.findIndex((h) => /最小投注|min/i.test(h))
  let s1MaxCol = s1Header.findIndex((h) => /常规最大/.test(h))
  if (s1MaxCol < 0) s1MaxCol = s1Header.findIndex((h) => /最大投注|max/i.test(h))
  if (s1NameCol < 0) s1NameCol = 0
  if (s1MinCol < 0) s1MinCol = 3
  if (s1MaxCol < 0) s1MaxCol = 4

  const limitByExactName = new Map<string, { name: string; minBet: number; maxBet: number }>()
  const limitByNormName = new Map<string, { name: string; minBet: number; maxBet: number }>()
  let sheet1Count = 0

  for (let i = 1; i < limitSheet.rows.length; i++) {
    const row = limitSheet.rows[i]
    const rawName = String(row[s1NameCol] || '').trim()
    if (!rawName) continue
    const minBet = parseNumericCell(row[s1MinCol])
    const maxBet = parseNumericCell(row[s1MaxCol])
    if (minBet <= 0 && maxBet <= 0) continue
    sheet1Count++
    const entry = { name: rawName, minBet, maxBet }
    limitByExactName.set(rawName, entry)
    limitByNormName.set(normalizeGameNameKey(rawName), entry)
  }

  const items: PpImportedGameItem[] = []
  const unmatchedNames: string[] = []
  const seenGameIds = new Set<number>()

  for (let i = 1; i < idSheet.rows.length; i++) {
    const row = idSheet.rows[i]
    const gameName = String(row[s2NameCol] || '').trim()
    const gameId = Math.floor(parseNumericCell(row[s2IdCol]))
    if (!gameId || gameId <= 0 || seenGameIds.has(gameId)) continue
    seenGameIds.add(gameId)

    const matchedLimit =
      limitByExactName.get(gameName) || limitByNormName.get(normalizeGameNameKey(gameName))
    if (matchedLimit) {
      items.push({
        vendor: 'PP',
        gameId,
        gameName,
        minBet: matchedLimit.minBet,
        maxBet: matchedLimit.maxBet,
        matched: true,
        sheet1Name: matchedLimit.name,
      })
    } else {
      items.push({
        vendor: 'PP',
        gameId,
        gameName,
        minBet: 0,
        maxBet: 0,
        matched: false,
      })
      unmatchedNames.push(`${gameName || '未命名'} (${gameId})`)
    }
  }

  return {
    vendor,
    items,
    sheet1Count,
    sheet2Count: items.length,
    matchedCount: items.filter((it) => it.matched).length,
    unmatchedNames,
  }
}

/**
 * PG 游戏限红计算：
 * - a_slots_amount = 表格 投注大小(cs) 每一项 × 1000（页面金额）再 × 10000（接口单位），逗号拼接
 * - a_slots_defaultamount = 第一档下注接口值 + ";10"（如 cs 第一档 0.01 -> 10 -> "100000;10"）
 */
export function computePgBetLimitUpdate(
  detail: Record<string, any>,
  csValues: number[],
  csRawText: string,
  gameName: string
): PpGamePreviewItem {
  const gameId = Number(detail?.game_id || detail?.id || 0)
  const fixedParams = String(detail?.a_slots_fixed_parameters || '1,2,3,4,5,6,7,8,9,10;20')
  const [levelsPart = '1,2,3,4,5,6,7,8,9,10', linesPart = '20'] = fixedParams.split(';')
  const levels = levelsPart
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
  const minLevel = levels[0] || 1
  const maxLevel = levels[levels.length - 1] || 10
  const lines = Math.max(1, Number(linesPart.trim()) || 1)

  const oldAmountRaw = String(detail?.a_slots_amount || '')
  const oldParts = oldAmountRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n))
  const oldMinLimit = oldParts.length > 0 ? Number((oldParts[0] / 10000).toFixed(2)) : 0
  const oldMaxLimit =
    oldParts.length > 0 ? Number((oldParts[oldParts.length - 1] / 10000).toFixed(2)) : 0

  const oldDefaultRaw = String(detail?.a_slots_defaultamount || '')
  const [oldDefApiStr = '0', oldDefLvStr = '1'] = oldDefaultRaw.split(';')
  const oldDefCoin = Number((Number(oldDefApiStr) / 10000).toFixed(2))
  const oldDefLv = Number(oldDefLvStr) || 1
  const oldDefaultDesc = `${oldDefCoin} × 等级${oldDefLv}`

  // PG 规则：表格 投注大小(cs) 乘 1000 为页面档位，再乘 10000 为接口值
  const displayValues = csValues.map((v) => Number((v * 1000).toFixed(2)))
  const apiValues = displayValues.map((v) => Math.round(v * 10000))
  const newAmountRaw = apiValues.join(',')
  const pgAmountDisplayText = displayValues.join(', ')

  const firstDisplayVal = displayValues[0] || 0
  const firstApiVal = apiValues[0] || 0
  const defaultLevel = 10
  const newDefaultRaw = `${firstApiVal};${defaultLevel}`
  const newDefaultTotalBet = Number((firstDisplayVal * defaultLevel * lines).toFixed(2))
  const newDefaultDesc = `${firstDisplayVal} × 等级${defaultLevel}`

  return {
    vendor: 'PG',
    gameId,
    gameName,
    targetMinBet: firstDisplayVal,
    targetMaxBet: displayValues[displayValues.length - 1] || 0,
    pgCsRawText: csRawText,
    pgAmountDisplayText,
    lines,
    levelsText: `${minLevel}~${maxLevel}`,
    oldAmountRaw,
    newAmountRaw,
    oldMinLimit,
    oldMaxLimit,
    newMinLimit: firstDisplayVal,
    newMaxLimit: displayValues[displayValues.length - 1] || 0,
    actualMinTotalBet: Number((firstDisplayVal * minLevel * lines).toFixed(2)),
    actualMaxTotalBet: Number(
      ((displayValues[displayValues.length - 1] || 0) * maxLevel * lines).toFixed(2)
    ),
    oldDefaultRaw,
    newDefaultRaw,
    oldDefaultDesc,
    newDefaultDesc,
    newDefaultTotalBet,
    ok: true,
    rawDetail: detail,
  }
}

/**
 * 根据接口返回的 a_slots_fixed_parameters (如 "1,2,3,4,5,6,7,8,9,10;20")
 * 及表格里的常规最小投注、常规最大投注，计算新的：
 * 1. a_slots_amount ("下限*10000,上限*10000")
 * 2. a_slots_defaultamount ("默认单押额*10000;默认等级")，目标总押注约 1000（能 1000 优先 1000）
 */
export function computePpBetLimitUpdate(
  detail: Record<string, any>,
  targetMinBet: number,
  targetMaxBet: number,
  gameName: string
): PpGamePreviewItem {
  const gameId = Number(detail?.game_id || detail?.id || 0)
  const fixedParams = String(detail?.a_slots_fixed_parameters || '1,2,3,4,5,6,7,8,9,10;20')
  const [levelsPart = '1,2,3,4,5,6,7,8,9,10', linesPart = '20'] = fixedParams.split(';')
  const levels = levelsPart
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
  if (levels.length === 0) {
    levels.push(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)
  }
  const minLevel = levels[0]
  const maxLevel = levels[levels.length - 1]
  const lines = Math.max(1, Number(linesPart.trim()) || 1)

  // 解析旧值
  const oldAmountRaw = String(detail?.a_slots_amount || '')
  const [oldMinApiStr = '0', oldMaxApiStr = '0'] = oldAmountRaw.split(',')
  const oldMinLimit = Number((Number(oldMinApiStr) / 10000).toFixed(2))
  const oldMaxLimit = Number((Number(oldMaxApiStr) / 10000).toFixed(2))

  const oldDefaultRaw = String(detail?.a_slots_defaultamount || '')
  const [oldDefCoinApiStr = '0', oldDefLvStr = '1'] = oldDefaultRaw.split(';')
  const oldDefCoin = Number((Number(oldDefCoinApiStr) / 10000).toFixed(2))
  const oldDefLv = Number(oldDefLvStr) || 1
  const oldDefTotal = Number((oldDefCoin * oldDefLv * lines).toFixed(2))
  const oldDefaultDesc = `${oldDefCoin} × 等级${oldDefLv} × ${lines}线 = ${oldDefTotal}`

  // 计算新设定下限值 / 设定上限值
  const newMinLimit = Number((targetMinBet / (minLevel * lines)).toFixed(2))
  const newMaxLimit = Number((targetMaxBet / lines).toFixed(2))
  const newMinApi = Math.round(newMinLimit * 10000)
  const newMaxApi = Math.round(newMaxLimit * 10000)
  const newAmountRaw = `${newMinApi},${newMaxApi}`

  const actualMinTotalBet = Number((newMinLimit * minLevel * lines).toFixed(2))
  const actualMaxTotalBet = Number((newMaxLimit * lines).toFixed(2))

  // 按后台页面押注档位生成规则构造候选单押额列表，从中选出最接近 1000（能 1000 则取 1000）的 (单押额, 等级)
  const minCoin = newMinLimit
  const maxCoin = Number((newMaxLimit / maxLevel).toFixed(2))
  const candidateCoinSet = new Set<number>([minCoin, maxCoin])
  const interpRatios = [0.0004, 0.002, 0.01, 0.04, 0.1, 0.2, 0.4]
  if (maxCoin > minCoin) {
    for (const r of interpRatios) {
      const c = Math.floor(minCoin + (maxCoin - minCoin) * r)
      if (c >= minCoin && c <= maxCoin && c > 0) {
        candidateCoinSet.add(c)
      }
    }
  }
  const candidateCoins = Array.from(candidateCoinSet).sort((a, b) => a - b)

  const TARGET_DEFAULT_BET = 1000
  let bestCoin = minCoin
  let bestLevel = minLevel
  let bestTotal = Number((minCoin * minLevel * lines).toFixed(2))
  let bestDiff = Math.abs(bestTotal - TARGET_DEFAULT_BET)

  for (const coin of candidateCoins) {
    for (const lv of levels) {
      const total = Number((coin * lv * lines).toFixed(2))
      const diff = Math.abs(total - TARGET_DEFAULT_BET)
      const isBetter =
        diff < bestDiff - 1e-6 ||
        (Math.abs(diff - bestDiff) <= 1e-6 &&
          ((total >= TARGET_DEFAULT_BET && bestTotal < TARGET_DEFAULT_BET) ||
            (total === bestTotal && coin < bestCoin)))
      if (isBetter) {
        bestCoin = coin
        bestLevel = lv
        bestTotal = total
        bestDiff = diff
      }
    }
  }

  const newDefaultRaw = `${Math.round(bestCoin * 10000)};${bestLevel}`
  const newDefaultDesc = `${bestCoin} × 等级${bestLevel} × ${lines}线 = ${bestTotal}`

  return {
    vendor: 'PP',
    gameId,
    gameName,
    targetMinBet,
    targetMaxBet,
    lines,
    levelsText: `${minLevel}~${maxLevel}`,
    oldAmountRaw,
    newAmountRaw,
    oldMinLimit,
    oldMaxLimit,
    newMinLimit,
    newMaxLimit,
    actualMinTotalBet,
    actualMaxTotalBet,
    oldDefaultRaw,
    newDefaultRaw,
    oldDefaultDesc,
    newDefaultDesc,
    newDefaultTotalBet: bestTotal,
    ok: true,
    rawDetail: detail,
  }
}

