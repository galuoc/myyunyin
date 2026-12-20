/**
 * 按日报表的「最新一天对比」：程序先把数字算好，AI 只负责解读，避免 AI 自己在几十天 × 几十列里算错
 * - 工作表前 6 行里有一格是「日期」就当作按日表；日期列为空的行沿用上一行日期（如充值渠道表每天多行）
 * - 「日期」行右边第一个空表头之后的列不算（如充值渠道表右侧的区间汇总块）
 * - 非数字列（如 渠道名称）当作分组键；「赠送金额：x 领取金额：y」这种一格多值的拆成 列名·赠送金额 等子指标
 * - 每个指标算：最新一天、前一天、前 7 天均值、上周同日，以及各自的变化 %
 */

export interface DailySheet {
  name: string
  rows: string[][]
}

export interface DailyComparison {
  /** 所有按日表里最新的日期 */
  latestDate: string
  /** 给 AI 的对比文本 */
  text: string
  /** 按日表只保留表头和最近 recentDays 天的行；其他表原样 */
  recentSheets: DailySheet[]
}

const DATE_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/

/** 「2026-12-17」「2026/12/17 00:00」或 Excel 序列号 → YYYY-MM-DD */
export function normalizeDate(cell: string): string {
  const s = String(cell || '').trim()
  const m = DATE_RE.exec(s)
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s))
    if (n > 30000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + n * 86400_000).toISOString().slice(0, 10)
  }
  return ''
}

function parseNum(cell: string): number | null {
  const s = String(cell ?? '').trim().replace(/,/g, '')
  if (!s) return null
  if (/^-?\d+(\.\d+)?%$/.test(s)) return Number(s.slice(0, -1)) / 100
  if (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(s)) return Number(s)
  return null
}

/** 「赠送金额：3233000 领取金额：3330050.24 领取人数：531」→ { 赠送金额: 3233000, ... }；不是这种格式返回 null */
function parseCompound(cell: string): Record<string, number> | null {
  const out: Record<string, number> = {}
  let n = 0
  for (const m of String(cell || '').matchAll(/([^\s：:，,;；]+)\s*[：:]\s*(-?[\d,]+(?:\.\d+)?)/g)) {
    out[m[1]] = Number(m[2].replace(/,/g, ''))
    n++
  }
  return n >= 2 ? out : null
}

function addDays(d: string, n: number): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
}

function fmtNum(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '-'
  const a = Math.abs(v)
  if (a !== 0 && a < 1) return String(Number(v.toFixed(4)))
  if (a < 100) return String(Number(v.toFixed(2)))
  return Math.round(v).toLocaleString('en-US')
}

function fmtPct(cur: number | null, base: number | null): string {
  if (cur === null || base === null || !Number.isFinite(cur) || !Number.isFinite(base)) return '-'
  if (base === 0) return cur === 0 ? '0%' : '新增'
  const p = ((cur - base) / Math.abs(base)) * 100
  return `${p > 0 ? '+' : ''}${p.toFixed(1)}%`
}

interface ParsedSheet {
  name: string
  headerIdx: number
  dateCol: number
  /** 分组键列（非数字列），如 渠道名称 */
  keyCols: number[]
  /** date → key → metric → value（同一天多行：金额人数相加，率 / 比例取平均） */
  data: Map<string, Map<string, Map<string, number>>>
  /** 指标出现顺序 */
  metrics: string[]
  /** 数据行对应的日期（沿用上一行后），用于裁剪 */
  rowDates: Map<number, string>
}

function parseSheet(s: DailySheet): ParsedSheet | null {
  // 表头行：前 6 行里，下面大部分是日期的那一列所在的行（表头叫「日期」「统计日期」「时间」都行）
  let headerIdx = -1
  let dateCol = -1
  let bestDates = 0
  for (let i = 0; i < Math.min(6, s.rows.length); i++) {
    const width = s.rows[i].length
    for (let j = 0; j < width; j++) {
      if (!String(s.rows[i][j] ?? '').trim() || normalizeDate(String(s.rows[i][j]))) continue
      let dates = 0
      let filled = 0
      for (const r of s.rows.slice(i + 1, i + 400)) {
        const v = String(r[j] ?? '').trim()
        if (!v) continue
        filled++
        if (normalizeDate(v)) dates++
      }
      if (dates >= 3 && dates / filled >= 0.5 && dates > bestDates) {
        bestDates = dates
        headerIdx = i
        dateCol = j
      }
    }
    if (headerIdx >= 0) break
  }
  if (headerIdx < 0) return null
  const header = s.rows[headerIdx]
  // 日期列右边第一个空表头之后不算（右侧汇总块）
  let endCol = header.length
  for (let j = dateCol + 1; j < header.length; j++) {
    if (!String(header[j] || '').trim()) {
      endCol = j
      break
    }
  }
  const body = s.rows.slice(headerIdx + 1)
  const cols: number[] = []
  for (let j = 0; j < endCol; j++) if (j !== dateCol && String(header[j] || '').trim()) cols.push(j)

  // 非数字列 = 分组键（超过一半的非空值既不是数字也不是一格多值）
  const keyCols = cols.filter((j) => {
    let text = 0
    let filled = 0
    for (const r of body) {
      const v = String(r[j] ?? '').trim()
      if (!v) continue
      filled++
      if (parseNum(v) === null && !parseCompound(v)) text++
    }
    return filled > 0 && text / filled > 0.5
  })
  const metricCols = cols.filter((j) => !keyCols.includes(j))
  // 重复的表头（如奖金表每个活动后面都有「比例」「总奖金比例」）加上左边最近的唯一表头：VIP领取·比例
  const headCount = new Map<string, number>()
  for (const j of cols) {
    const h = String(header[j]).trim()
    headCount.set(h, (headCount.get(h) ?? 0) + 1)
  }
  const colName = new Map<number, string>()
  let base = ''
  for (const j of cols) {
    const h = String(header[j]).trim()
    if ((headCount.get(h) ?? 0) > 1) colName.set(j, base ? `${base}·${h}` : h)
    else {
      base = h
      colName.set(j, h)
    }
  }

  const data = new Map<string, Map<string, Map<string, number>>>()
  /** 同一天同一组的行数，率 / 比例最后除以它 */
  const counts = new Map<string, Map<string, Map<string, number>>>()
  const isRatio = (name: string) => /率|比例|占比|比$|RTP|rate|%/i.test(name)
  const metrics: string[] = []
  const metricSeen = new Set<string>()
  const rowDates = new Map<number, string>()
  let curDate = ''
  body.forEach((r, bi) => {
    const raw = String(r[dateCol] ?? '').trim()
    const d = normalizeDate(raw)
    if (d) curDate = d
    else if (raw) return // 「合计」之类，不算
    if (!curDate) return
    if (!r.slice(0, endCol).some((c, j) => j !== dateCol && String(c ?? '').trim())) return
    rowDates.set(headerIdx + 1 + bi, curDate)
    const key = keyCols.map((j) => String(r[j] ?? '').trim()).join(' / ') || '全部'
    let byKey = data.get(curDate)
    if (!byKey) data.set(curDate, (byKey = new Map()))
    let m = byKey.get(key)
    if (!m) byKey.set(key, (m = new Map()))
    let cByKey = counts.get(curDate)
    if (!cByKey) counts.set(curDate, (cByKey = new Map()))
    let cm = cByKey.get(key)
    if (!cm) cByKey.set(key, (cm = new Map()))
    for (const j of metricCols) {
      const name = colName.get(j) || String(header[j]).trim()
      const cell = String(r[j] ?? '')
      const comp = parseCompound(cell)
      const entries: [string, number][] = comp
        ? Object.entries(comp).map(([k, v]) => [`${name}·${k}`, v])
        : (() => {
            const v = parseNum(cell)
            return v === null ? [] : [[name, v] as [string, number]]
          })()
      for (const [mk, v] of entries) {
        m.set(mk, (m.get(mk) ?? 0) + v)
        cm.set(mk, (cm.get(mk) ?? 0) + 1)
        if (!metricSeen.has(mk)) {
          metricSeen.add(mk)
          metrics.push(mk)
        }
      }
    }
  })
  for (const [d, byKey] of data) {
    for (const [key, m] of byKey) {
      const cm = counts.get(d)?.get(key)
      for (const [mk, v] of m) {
        const n = cm?.get(mk) ?? 1
        if (n > 1 && isRatio(mk)) m.set(mk, v / n)
      }
    }
  }
  if (data.size < 2) return null
  return { name: s.name, headerIdx, dateCol, keyCols, data, metrics, rowDates }
}

/**
 * 按日表的最新一天对比；没有按日表（或只有 1 天）返回 null
 * @param recentDays 给 AI 看的原始行保留最近几天
 */
export function buildDailyComparison(sheets: DailySheet[], recentDays = 15): DailyComparison | null {
  const parsed = sheets.map(parseSheet)
  const daily = parsed.filter((p): p is ParsedSheet => !!p)
  if (!daily.length) return null
  const latestDate = daily.reduce((m, p) => {
    const last = [...p.data.keys()].sort().pop() || ''
    return last > m ? last : m
  }, '')

  const parts: string[] = []
  for (const p of daily) {
    const dates = [...p.data.keys()].sort()
    const latest = dates[dates.length - 1]
    const prevDate = dates[dates.length - 2]
    const before7 = dates.filter((d) => d < latest && d >= addDays(latest, -7))
    const lastWeek = addDays(latest, -7)
    // 近 3 天 vs 再往前 7 天
    const recent3 = dates.filter((d) => d > addDays(latest, -3))
    const prior7 = dates.filter((d) => d <= addDays(latest, -3) && d > addDays(latest, -10))
    const keys = [...new Set(dates.slice(-8).flatMap((d) => [...p.data.get(d)!.keys()]))]
    const lines: string[] = [
      `### 工作表「${p.name}」：最新 ${latest}${latest !== latestDate ? `（比其他表的 ${latestDate} 旧）` : ''}，前一天 ${prevDate}，均值取 ${before7.length} 天，上周同日 ${p.data.has(lastWeek) ? lastWeek : '无数据'}，近3天 ${recent3[0]}~${latest}（${recent3.length} 天）对比再往前 ${prior7.length} 天`,
      `${p.keyCols.length ? '分组 | ' : ''}指标 | 最新 | 前一天 | 较前一天 | 前7天均值 | 较均值 | 上周同日 | 较上周 | 近3天均值 | 再往前7天均值 | 近3天较之前`,
    ]
    const val = (d: string | undefined, key: string, mk: string): number | null => (d ? (p.data.get(d)?.get(key)?.get(mk) ?? null) : null)
    for (const key of keys) {
      for (const mk of p.metrics) {
        const cur = val(latest, key, mk)
        const prev = val(prevDate, key, mk)
        const hist = before7.map((d) => val(d, key, mk)).filter((v): v is number => v !== null)
        const avg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : null
        const lw = val(lastWeek, key, mk)
        const avgOf = (ds: string[]) => {
          const vs = ds.map((d) => val(d, key, mk)).filter((v): v is number => v !== null)
          return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null
        }
        const r3 = avgOf(recent3)
        const p7 = avgOf(prior7)
        // 最近都是 0 / 没数据的指标不列
        if (![cur, prev, avg, lw].some((v) => v !== null && v !== 0)) continue
        lines.push(
          `${p.keyCols.length ? `${key} | ` : ''}${mk} | ${fmtNum(cur)} | ${fmtNum(prev)} | ${fmtPct(cur, prev)} | ${fmtNum(avg)} | ${fmtPct(cur, avg)} | ${fmtNum(lw)} | ${fmtPct(cur, lw)} | ${fmtNum(r3)} | ${fmtNum(p7)} | ${fmtPct(r3, p7)}`
        )
      }
    }
    parts.push(lines.join('\n'))
  }

  const cutoff = addDays(latestDate, -(recentDays - 1))
  const recentSheets = sheets.map((s, i) => {
    const p = parsed[i]
    if (!p) return s
    return {
      name: s.name,
      rows: s.rows.filter((_, ri) => {
        if (ri <= p.headerIdx) return ri === p.headerIdx // 表头保留；表头上面的合计行去掉
        const d = p.rowDates.get(ri)
        return !!d && d >= cutoff
      }),
    }
  })

  return {
    latestDate,
    text: parts.join('\n\n'),
    recentSheets,
  }
}
