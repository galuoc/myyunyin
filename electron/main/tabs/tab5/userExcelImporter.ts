import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'
import type { Tab5UserRecord } from './database'

function unescapeXml(str: string): string {
  if (!str.includes('&')) return str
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

function parseMoney(val: string): number {
  if (!val) return 0
  const cleaned = val.replace(/[,%\s]/g, '')
  const n = Number(cleaned)
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0
}

function parseIntSafe(val: string): number {
  if (!val) return 0
  const m = /-?\d+/.exec(val.replace(/,/g, ''))
  return m ? Number(m[0]) || 0 : 0
}

function parseTimestampMs(raw: string): number {
  const str = (raw || '').trim()
  if (!str) return 0
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    const parsed = Date.parse(str.slice(0, 19).replace(' ', 'T') + '+07:00')
    if (Number.isFinite(parsed)) return parsed
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const parsed = Date.parse(str + 'T00:00:00+07:00')
    if (Number.isFinite(parsed)) return parsed
  }
  const fb = Date.parse(str)
  return Number.isFinite(fb) ? fb : 0
}

interface ZipEntryMeta {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

function readZipCentralDirectory(buf: Buffer): Map<string, ZipEntryMeta> {
  // 从文件尾向前找 End of Central Directory (0x06054b50)
  const minOffset = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('不是有效的 .xlsx (ZIP) 文件格式')
  }

  const cdCount = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  const entries = new Map<string, ZipEntryMeta>()

  let ptr = cdOffset
  for (let i = 0; i < cdCount && ptr + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break
    const method = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const uncompressedSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOffset = buf.readUInt32LE(ptr + 42)
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    entries.set(name, { name, method, compressedSize, uncompressedSize, localHeaderOffset })
    ptr += 46 + nameLen + extraLen + commentLen
  }

  return entries
}

function extractZipEntryRawSlice(buf: Buffer, entry: ZipEntryMeta): Buffer {
  const lh = entry.localHeaderOffset
  if (buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`ZIP 条目损坏: ${entry.name}`)
  }
  const nameLen = buf.readUInt16LE(lh + 26)
  const extraLen = buf.readUInt16LE(lh + 28)
  const dataStart = lh + 30 + nameLen + extraLen
  return buf.subarray(dataStart, dataStart + entry.compressedSize)
}

function readZipEntryBuffer(buf: Buffer, entry: ZipEntryMeta): Buffer {
  const slice = extractZipEntryRawSlice(buf, entry)
  if (entry.method === 0) return slice
  if (entry.method === 8) return zlib.inflateRawSync(slice)
  throw new Error(`不支持的 ZIP 压缩方式: ${entry.method}`)
}

function parseSharedStrings(xml: string): string[] {
  const list: string[] = []
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = siRegex.exec(xml)) !== null) {
    const inner = m[1]
    let text = ''
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRegex.exec(inner)) !== null) {
      text += unescapeXml(tm[1])
    }
    list.push(text)
  }
  return list
}

/**
 * 会员 ID 在 Excel 里常是数字单元格，文件里存成 6.2106378E7 / 62106378.0 这样的写法，
 * 原样当 ID 会和同步来的 62106378 变成两个会员；能还原成整数的就还原，其余原样返回
 */
export function normalizeNumericId(raw: string): string {
  const s = raw.trim()
  if (!/^\d+(\.\d+)?(e\+?\d+)?$/i.test(s) || /^\d+$/.test(s)) return s
  const n = Number(s)
  return Number.isSafeInteger(n) ? String(n) : s
}

/** percentStyles：百分比格式的样式序号，这些格子里的数字按显示的样子给（0.002 → "0.2%"） */
function parseSingleRowCells(rowBody: string, sharedStrings: string[], percentStyles?: Set<number>): string[] {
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
        cellValue = sharedStrings[Number(vMatch[1].trim())] ?? ''
      }
    } else if (cellType === 'inlineStr') {
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tMatch: RegExpExecArray | null
      while ((tMatch = tRegex.exec(cellInner)) !== null) {
        cellValue += unescapeXml(tMatch[1])
      }
    } else {
      const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellInner)
      if (vMatch) {
        cellValue = unescapeXml(vMatch[1].trim())
      }
      const style = Number(/\bs="(\d+)"/.exec(attrs)?.[1] ?? -1)
      if (percentStyles?.has(style) && cellValue !== '' && (cellType === '' || cellType === 'n') && Number.isFinite(Number(cellValue))) {
        cellValue = `${Number((Number(cellValue) * 100).toFixed(10))}%`
      }
    }

    while (rowCells.length <= colIdx) rowCells.push('')
    rowCells[colIdx] = cellValue
  }
  return rowCells
}

export interface ImportUsersExcelProgress {
  fileName: string
  parsedRows: number
}

/** 按表头正则找列，找不到为 -1 */
export function findHeaderCol(headers: string[], regex: RegExp): number {
  return headers.findIndex((h) => regex.test((h || '').trim()))
}

/**
 * 流式解压 .xlsx 第一张工作表，逐行回调单元格（第一行表头也会回调）。十万级大表低内存，
 * 解压出的数据按字节分块，用 StringDecoder 拼接，块边界切开的中文不会乱码
 */
export async function streamXlsxSheetRows(filePath: string, onRow: (cells: string[]) => void): Promise<void> {
  const fileName = path.basename(filePath)
  const zipBuf = fs.readFileSync(filePath)
  const entries = readZipCentralDirectory(zipBuf)

  let sharedStrings: string[] = []
  const sstEntry = entries.get('xl/sharedStrings.xml')
  if (sstEntry) {
    sharedStrings = parseSharedStrings(readZipEntryBuffer(zipBuf, sstEntry).toString('utf8'))
  }

  const sheetEntry =
    entries.get('xl/worksheets/sheet1.xml') ||
    Array.from(entries.values()).find((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
  if (!sheetEntry) {
    throw new Error(`未在 ${fileName} 中找到工作表 (sheet1.xml)`)
  }

  const rawSlice = extractZipEntryRawSlice(zipBuf, sheetEntry)
  const decoder = new StringDecoder('utf8')
  let carry = ''

  const consumeChunk = (text: string) => {
    const combined = carry + text
    let searchFrom = 0
    while (true) {
      const openIdx = combined.indexOf('<row', searchFrom)
      if (openIdx < 0) {
        carry = combined.slice(Math.max(searchFrom, combined.length - 16))
        break
      }
      const openEnd = combined.indexOf('>', openIdx)
      if (openEnd < 0) {
        carry = combined.slice(openIdx)
        break
      }
      if (combined[openEnd - 1] === '/') {
        searchFrom = openEnd + 1
        continue
      }
      const closeIdx = combined.indexOf('</row>', openEnd + 1)
      if (closeIdx < 0) {
        carry = combined.slice(openIdx)
        break
      }
      onRow(parseSingleRowCells(combined.slice(openEnd + 1, closeIdx), sharedStrings))
      searchFrom = closeIdx + 6
    }
  }

  if (sheetEntry.method === 0) {
    const CHUNK_BYTES = 1024 * 1024
    for (let off = 0; off < rawSlice.length; off += CHUNK_BYTES) {
      consumeChunk(decoder.write(rawSlice.subarray(off, Math.min(rawSlice.length, off + CHUNK_BYTES))))
    }
  } else if (sheetEntry.method === 8) {
    await new Promise<void>((resolve, reject) => {
      const inflater = zlib.createInflateRaw()
      inflater.on('data', (chunk: Buffer) => {
        try {
          consumeChunk(decoder.write(chunk))
        } catch (err) {
          inflater.destroy()
          reject(err)
        }
      })
      inflater.on('end', () => resolve())
      inflater.on('error', (err) => reject(err))
      inflater.end(rawSlice)
    })
  } else {
    throw new Error(`不支持的 ZIP 压缩方式: ${sheetEntry.method}`)
  }
  consumeChunk(decoder.end())
}

/**
 * 流式解压并分批解析会员报表 .xlsx（支持十万级大文件低内存快速导入）
 */
export async function streamParseUserReportExcel(
  filePath: string,
  onBatch: (records: Tab5UserRecord[]) => void,
  onProgress?: (info: ImportUsersExcelProgress) => void
): Promise<{
  fileName: string
  totalParsed: number
  fileMtimeMs: number
}> {
  const stat = fs.statSync(filePath)
  const fileName = path.basename(filePath)
  const BATCH_SIZE = 2000

  let colMap: Record<string, number> | null = null
  let pendingBatch: Tab5UserRecord[] = []
  let totalParsed = 0

  const findCol = findHeaderCol

  const processRow = (cells: string[]) => {
    if (!colMap) {
      colMap = {
        currency: findCol(cells, /^币种$/),
        userId: findCol(cells, /^会员id$|^uid$/i),
        account: findCol(cells, /^会员账号$|^账号$/),
        registerSource: findCol(cells, /^注册来源$/),
        registerChannel: findCol(cells, /^注册渠道名称$/),
        agentAccount: findCol(cells, /^上级代理账号$/),
        registerTime: findCol(cells, /^注册时间$/),
        vipLevel: findCol(cells, /^vip等级$/i),
        userTier: findCol(cells, /^会员层级$/),
        balance: findCol(cells, /^总余额/),
        firstRechargeAmount: findCol(cells, /^首充金额$/),
        totalRecharge: findCol(cells, /^总充\/提金额$|^总充值/),
        totalWithdraw: findCol(cells, /^总提现金额$|^总提现$/),
        rechargeCount: findCol(cells, /^充值次数$|^总充值次数$/),
        netDiff: findCol(cells, /^总充提差额$|^充提差$/),
        withdrawCount: findCol(cells, /^提现次数$|^总提现次数$/),
        lastLoginTime: findCol(cells, /^最后活跃时间$|^最后登录/),
        channelSource: findCol(cells, /^渠道来源$/),
      }
      if (colMap.userId < 0 && colMap.account < 0) {
        throw new Error(`${fileName} 表头缺少「会员ID」或「会员账号」列，请确认是会员报表`)
      }
      return
    }

    const getCell = (idx: number) => (idx >= 0 && idx < cells.length ? (cells[idx] || '').trim() : '')
    // 测试层级会员也导入，标记 is_test = 1，统计时排除
    const isTest = getCell(colMap.userTier).includes('测试') ? 1 : 0
    const userId = normalizeNumericId(getCell(colMap.userId))
    const account = getCell(colMap.account)
    if (!userId && !account) return

    const regTime = getCell(colMap.registerTime)
    const regTs = parseTimestampMs(regTime)
    const regDate = /^(\d{4}-\d{2}-\d{2})/.exec(regTime)?.[1] || ''
    const lastLogin = getCell(colMap.lastLoginTime)
    const lastActiveTs = parseTimestampMs(lastLogin)

    const totalRecharge = parseMoney(getCell(colMap.totalRecharge))
    const netDiffRaw = getCell(colMap.netDiff)
    const explicitWithdraw = colMap.totalWithdraw >= 0 ? parseMoney(getCell(colMap.totalWithdraw)) : -1
    const netDiff = netDiffRaw !== '' ? parseMoney(netDiffRaw) : 0
    const totalWithdraw =
      explicitWithdraw >= 0
        ? explicitWithdraw
        : Number(Math.max(0, totalRecharge - netDiff).toFixed(2))

    pendingBatch.push({
      userId: userId || account,
      account,
      channelSource: getCell(colMap.channelSource),
      registerChannel: getCell(colMap.registerChannel),
      registerSource: getCell(colMap.registerSource),
      vipLevel: parseIntSafe(getCell(colMap.vipLevel)),
      currency: getCell(colMap.currency),
      balance: parseMoney(getCell(colMap.balance)),
      totalRecharge,
      totalWithdraw,
      netDiff: netDiffRaw !== '' ? netDiff : Number((totalRecharge - totalWithdraw).toFixed(2)),
      rechargeCount: parseIntSafe(getCell(colMap.rechargeCount)),
      withdrawCount: parseIntSafe(getCell(colMap.withdrawCount)),
      firstRechargeAmount: parseMoney(getCell(colMap.firstRechargeAmount)),
      firstRechargeTime: '',
      firstRechargeTs: 0,
      registerTime: regTime,
      registerTs: regTs,
      registerDate: regDate,
      lastLoginTime: lastLogin,
      lastActiveTs,
      parentAccount: '',
      agentAccount: getCell(colMap.agentAccount),
      remark: '',
      isTest,
    })

    totalParsed++
    if (pendingBatch.length >= BATCH_SIZE) {
      onBatch(pendingBatch)
      pendingBatch = []
      onProgress?.({ fileName, parsedRows: totalParsed })
    }
  }

  await streamXlsxSheetRows(filePath, processRow)

  if (pendingBatch.length > 0) {
    onBatch(pendingBatch)
    pendingBatch = []
    onProgress?.({ fileName, parsedRows: totalParsed })
  }

  return {
    fileName,
    totalParsed,
    fileMtimeMs: stat.mtimeMs,
  }
}


/**
 * 把 .xlsx 的各工作表转成 CSV 文本（用于把用户上传的表格交给 AI 阅读）。
 * 每张表最多取 maxRowsPerSheet 行，总长度超过 maxChars 时截断并注明
 */
/** 按工作表名读出每页的所有单元格（字符串，按列号放；数字是原始值，百分比格式的是小数） */
export function xlsxReadSheets(buf: Buffer): { name: string; rows: string[][] }[] {
  const entries = readZipCentralDirectory(buf)
  const read = (name: string) => {
    const e = entries.get(name)
    return e ? readZipEntryBuffer(buf, e).toString('utf8') : ''
  }
  const sstXml = read('xl/sharedStrings.xml')
  const sharedStrings = sstXml ? parseSharedStrings(sstXml) : []
  // 哪些样式是百分比格式（内置 9 / 10，或自定义格式里带 %）：别人在 Excel 里把格子改成百分比再填，存的是小数
  const stylesXml = read('xl/styles.xml')
  const customFmts = new Map<number, string>()
  for (const m of stylesXml.matchAll(/<numFmt\b([^>]*)\/?>/g)) {
    const id = Number(/\bnumFmtId="(\d+)"/.exec(m[1])?.[1])
    const code = unescapeXml(/\bformatCode="([^"]*)"/.exec(m[1])?.[1] ?? '')
    if (Number.isFinite(id)) customFmts.set(id, code)
  }
  const percentStyles = new Set<number>()
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? ''
  ;[...xfs.matchAll(/<xf\b([^>]*?)(?:\/>|>)/g)].forEach((m, i) => {
    const id = Number(/\bnumFmtId="(\d+)"/.exec(m[1])?.[1] ?? 0)
    if (id === 9 || id === 10 || /%/.test((customFmts.get(id) ?? '').replace(/"[^"]*"|\\./g, ''))) percentStyles.add(i)
  })
  // 工作表名在 workbook.xml，对应的文件在 workbook.xml.rels（Excel / WPS 另存后文件序号不一定和名字顺序一样）
  const rels = new Map<string, string>()
  for (const m of read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[1])?.[1]
    const target = /\bTarget="([^"]+)"/.exec(m[1])?.[1]
    if (id && target) rels.set(id, target.replace(/^\/?(xl\/)?/, 'xl/'))
  }
  const out: { name: string; rows: string[][] }[] = []
  for (const m of read('xl/workbook.xml').matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = unescapeXml(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? '')
    const rid = /\br:id="([^"]+)"/.exec(m[1])?.[1] ?? ''
    const xml = read(rels.get(rid) ?? '')
    if (!xml) continue
    const rows: string[][] = []
    for (const r of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const rowNum = Number(/\br="(\d+)"/.exec(r[1])?.[1] ?? rows.length + 1)
      while (rows.length < rowNum - 1) rows.push([])
      rows.push(parseSingleRowCells(r[2], sharedStrings, percentStyles))
    }
    out.push({ name, rows })
  }
  if (out.length === 0) throw new Error('表格里没有工作表')
  return out
}

export function xlsxToCsvText(buf: Buffer, maxRowsPerSheet = 2000, maxChars = 150_000): string {
  const entries = readZipCentralDirectory(buf)
  let sharedStrings: string[] = []
  const sstEntry = entries.get('xl/sharedStrings.xml')
  if (sstEntry) sharedStrings = parseSharedStrings(readZipEntryBuffer(buf, sstEntry).toString('utf8'))

  const sheets = Array.from(entries.values())
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a.name)?.[1]) - Number(/(\d+)\.xml$/.exec(b.name)?.[1]))
  if (sheets.length === 0) throw new Error('表格里没有工作表')

  const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
  const parts: string[] = []
  let total = 0
  for (const [idx, sheet] of sheets.entries()) {
    const xml = readZipEntryBuffer(buf, sheet).toString('utf8')
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    const lines: string[] = []
    let rowCount = 0
    let m: RegExpExecArray | null
    while ((m = rowRegex.exec(xml)) !== null) {
      rowCount++
      if (lines.length < maxRowsPerSheet) lines.push(parseSingleRowCells(m[1], sharedStrings).map(csvCell).join(','))
    }
    const note = rowCount > lines.length ? `（共 ${rowCount} 行，只取前 ${lines.length} 行）` : `（共 ${rowCount} 行）`
    const block = `## 工作表 ${idx + 1}${note}\n${lines.join('\n')}`
    if (total + block.length > maxChars) {
      parts.push(`${block.slice(0, Math.max(0, maxChars - total))}\n…（内容过长已截断）`)
      break
    }
    parts.push(block)
    total += block.length
  }
  return parts.join('\n\n')
}
