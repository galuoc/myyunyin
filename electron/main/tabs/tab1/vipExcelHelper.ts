import { parseXlsxAllSheets } from '../tab2/ppBetLimitHelper'

export interface VipExcelRow {
  level: number
  needCode: number
  needRecharge: number | null
  promoteBonus: number
  weekCode: number
  weekRecharge: number
  weekSalary: number
  weekSalaryFixed: number
  weekTotalTop: number
  monthCode: number
  monthRecharge: number
  monthSalary: number
  monthSalaryFixed: number
  monthTotalTop: number
}

export interface VipServerItem {
  vipAwardId: number
  vipId?: number
  level: number
  currency?: string
  needRecharge?: string | number | null
  needCode?: string | number | null
  promoteBonus?: string | number | null
  lastMonthRecharge?: string | number | null
  lastMonthCode?: string | number | null
  monthRecharge?: string | number | null
  monthCode?: string | number | null
  monthSalary?: string | number | null
  monthSalaryFixed?: string | number | null
  monthTotalTop?: string | number | null
  weekRecharge?: string | number | null
  weekCode?: string | number | null
  weekSalary?: string | number | null
  weekSalaryFixed?: string | number | null
  weekTotalTop?: string | number | null
  dayRecharge?: string | number | null
  dayCode?: string | number | null
  daySalary?: string | number | null
  daySalaryFixed?: string | number | null
  dayTotalTop?: string | number | null
  [key: string]: any
}

export interface VipFieldDiff {
  field: string
  label: string
  oldVal: string
  newVal: string
}

export interface VipDiffRow {
  level: number
  vipAwardId: number | null
  matched: boolean
  currency: string
  changes: VipFieldDiff[]
  updatePayload: Record<string, any> | null
  lastResult?: {
    ok: boolean
    message: string
    timeText: string
  }
}

export interface VipExcelParseResult {
  sheetName: string
  hasNeedRechargeCol: boolean
  rows: VipExcelRow[]
}

function parseCellNumber(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0
  const cleaned = String(raw).replace(/,/g, '').replace(/%/g, '').trim()
  if (!cleaned || cleaned === '-') return 0
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : 0
}

/**
 * 金额格式化为后台要求的千分位两位小数，如 1000000 -> "1,000,000.00"
 */
export function formatVipAmount(num: number): string {
  const safe = Number.isFinite(num) ? num : 0
  const fixed = safe.toFixed(2)
  const [intPart, decPart] = fixed.split('.')
  const withCommas = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${withCommas}.${decPart}`
}

/**
 * 比例格式化为后台要求的四位小数，如 0.002 -> "0.0020"
 */
export function formatVipRatio(num: number): string {
  const safe = Number.isFinite(num) ? num : 0
  return safe.toFixed(4)
}

/**
 * 从活动预测导出的 .xlsx 中解析「VIP」工作表
 */
export function parseVipExcelBuffer(buf: Buffer): VipExcelParseResult {
  const sheets = parseXlsxAllSheets(buf)
  if (!sheets.length) {
    throw new Error('Excel 文件中没有可读取的工作表')
  }

  let vipSheet = sheets.find((s) => s.name.trim().toUpperCase() === 'VIP')
  if (!vipSheet) {
    vipSheet = sheets.find((s) =>
      s.rows.some((row) => row.some((c) => String(c || '').trim() === '晋级奖金'))
    )
  }
  if (!vipSheet) {
    throw new Error('未找到「VIP」工作表（或包含「晋级奖金」表头的工作表）')
  }

  const rows = vipSheet.rows
  const headRow = rows.find((row) => row.some((c) => String(c || '').trim() === '晋级奖金'))
  if (!headRow) {
    throw new Error(`工作表「${vipSheet.name}」中未找到「晋级奖金」表头行`)
  }

  const colOf = (re: RegExp, from = 0): number =>
    headRow.findIndex((c, idx) => idx >= from && re.test(String(c || '').trim()))

  const needCol = colOf(/^需(再|累计)打码$/)
  const rechargeCol = colOf(/^需(再|累计)存款$/)
  const bonusCol = colOf(/^晋级奖金$/)
  const wkCol = colOf(/^打码\s*≥$/)
  const moCol = wkCol >= 0 ? colOf(/^打码\s*≥$/, wkCol + 1) : -1

  if (needCol < 0 || bonusCol < 0 || wkCol < 0 || moCol < 0) {
    throw new Error(
      `工作表「${vipSheet.name}」表头列不完整（需再打码=${needCol}, 晋级奖金=${bonusCol}, 周打码=${wkCol}, 月打码=${moCol}）`
    )
  }

  const parsed: VipExcelRow[] = []
  const seenLevels = new Set<number>()

  for (const row of rows) {
    const firstCell = String(row[0] ?? '').trim()
    const m = /^VIP\s*(\d+)$/i.exec(firstCell)
    if (!m) continue
    const level = Number(m[1])
    if (!Number.isFinite(level) || seenLevels.has(level)) continue
    seenLevels.add(level)

    parsed.push({
      level,
      needCode: parseCellNumber(row[needCol]),
      needRecharge: rechargeCol >= 0 ? parseCellNumber(row[rechargeCol]) : null,
      promoteBonus: parseCellNumber(row[bonusCol]),
      weekCode: parseCellNumber(row[wkCol]),
      weekRecharge: parseCellNumber(row[wkCol + 1]),
      weekSalary: parseCellNumber(row[wkCol + 2]),
      weekSalaryFixed: parseCellNumber(row[wkCol + 3]),
      weekTotalTop: parseCellNumber(row[wkCol + 4]),
      monthCode: parseCellNumber(row[moCol]),
      monthRecharge: parseCellNumber(row[moCol + 1]),
      monthSalary: parseCellNumber(row[moCol + 2]),
      monthSalaryFixed: parseCellNumber(row[moCol + 3]),
      monthTotalTop: parseCellNumber(row[moCol + 4]),
    })
  }

  parsed.sort((a, b) => a.level - b.level)

  if (parsed.length === 0) {
    throw new Error(`工作表「${vipSheet.name}」中未解析到任何 VIP0 / VIP1 ... 等级行`)
  }

  return {
    sheetName: vipSheet.name,
    hasNeedRechargeCol: rechargeCol >= 0,
    rows: parsed,
  }
}

function isNumEqual(a: number, b: number, eps = 1e-7): boolean {
  return Math.abs(a - b) <= eps
}

/**
 * 对比 Excel 目标配置与后台 /vipAward/list 列表，生成差异明细与 /vipAward/update 提交载荷
 */
export function buildVipDiffRows(
  excelRows: VipExcelRow[],
  serverList: VipServerItem[],
  prevResults?: Map<number, VipDiffRow['lastResult']>
): {
  rows: VipDiffRow[]
  matchedCount: number
  changedCount: number
  unmatchedLevels: number[]
} {
  const serverByLevel = new Map<number, VipServerItem>()
  for (const item of serverList || []) {
    const lv = Number(item?.level)
    if (Number.isFinite(lv)) {
      serverByLevel.set(lv, item)
    }
  }

  const diffRows: VipDiffRow[] = []
  const unmatchedLevels: number[] = []
  let matchedCount = 0
  let changedCount = 0

  for (const ex of excelRows) {
    const srv = serverByLevel.get(ex.level)
    const lastResult = prevResults?.get(ex.level)

    if (!srv) {
      unmatchedLevels.push(ex.level)
      diffRows.push({
        level: ex.level,
        vipAwardId: null,
        matched: false,
        currency: '',
        changes: [],
        updatePayload: null,
        lastResult,
      })
      continue
    }

    matchedCount++
    const changes: VipFieldDiff[] = []

    const compareField = (
      field: string,
      label: string,
      targetNum: number,
      kind: 'amount' | 'ratio'
    ) => {
      const oldNum = parseCellNumber(srv[field])
      const fmt = kind === 'ratio' ? formatVipRatio : formatVipAmount
      if (!isNumEqual(oldNum, targetNum)) {
        changes.push({
          field,
          label,
          oldVal: fmt(oldNum),
          newVal: fmt(targetNum),
        })
      }
    }

    compareField('needCode', '需再打码', ex.needCode, 'amount')
    if (ex.needRecharge !== null) {
      compareField('needRecharge', '需再存款', ex.needRecharge, 'amount')
    }
    compareField('promoteBonus', '晋级奖金', ex.promoteBonus, 'amount')

    compareField('weekCode', '周打码≥', ex.weekCode, 'amount')
    compareField('weekRecharge', '周充值≥', ex.weekRecharge, 'amount')
    compareField('weekSalary', '周比例', ex.weekSalary, 'ratio')
    compareField('weekSalaryFixed', '周固定值', ex.weekSalaryFixed, 'amount')
    compareField('weekTotalTop', '周封顶', ex.weekTotalTop, 'amount')

    compareField('monthCode', '月打码≥', ex.monthCode, 'amount')
    compareField('monthRecharge', '月充值≥', ex.monthRecharge, 'amount')
    compareField('monthSalary', '月比例', ex.monthSalary, 'ratio')
    compareField('monthSalaryFixed', '月固定值', ex.monthSalaryFixed, 'amount')
    compareField('monthTotalTop', '月封顶', ex.monthTotalTop, 'amount')

    if (changes.length > 0) {
      changedCount++
    }

    // 保留后台原有未在 Excel 中配置的字段（上月/日俸禄等），只覆盖 Excel 对应字段
    const updatePayload: Record<string, any> = {
      needCode: formatVipAmount(ex.needCode),
      needRecharge:
        ex.needRecharge !== null
          ? formatVipAmount(ex.needRecharge)
          : formatVipAmount(parseCellNumber(srv.needRecharge)),
      promoteBonus: formatVipAmount(ex.promoteBonus),
      lastMonthCode: formatVipAmount(parseCellNumber(srv.lastMonthCode)),
      lastMonthRecharge: formatVipAmount(parseCellNumber(srv.lastMonthRecharge)),
      monthCode: formatVipAmount(ex.monthCode),
      monthRecharge: formatVipAmount(ex.monthRecharge),
      monthSalary: formatVipRatio(ex.monthSalary),
      monthSalaryFixed: formatVipAmount(ex.monthSalaryFixed),
      monthTotalTop: formatVipAmount(ex.monthTotalTop),
      weekCode: formatVipAmount(ex.weekCode),
      weekRecharge: formatVipAmount(ex.weekRecharge),
      weekSalary: formatVipRatio(ex.weekSalary),
      weekSalaryFixed: formatVipAmount(ex.weekSalaryFixed),
      weekTotalTop: formatVipAmount(ex.weekTotalTop),
      dayCode: formatVipAmount(parseCellNumber(srv.dayCode)),
      dayRecharge: formatVipAmount(parseCellNumber(srv.dayRecharge)),
      daySalary: formatVipRatio(parseCellNumber(srv.daySalary)),
      daySalaryFixed: formatVipAmount(parseCellNumber(srv.daySalaryFixed)),
      dayTotalTop: formatVipAmount(parseCellNumber(srv.dayTotalTop)),
      vipAwardId: Number(srv.vipAwardId),
    }

    diffRows.push({
      level: ex.level,
      vipAwardId: Number(srv.vipAwardId),
      matched: true,
      currency: String(srv.currency || ''),
      changes,
      updatePayload,
      lastResult,
    })
  }

  return {
    rows: diffRows,
    matchedCount,
    changedCount,
    unmatchedLevels,
  }
}

