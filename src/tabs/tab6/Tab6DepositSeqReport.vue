<script setup lang="ts">
/**
 * 运营数据分析 · 首存复存转化分析
 * - 一批 = 首充日期是这天的会员（会员列表里的首充时间）；注册渠道（如 LeGo/fb2）、注册来源（如 Instagram）可多选，不选 = 全部
 * - 2存 = 至少充了 2 笔成功充值，3存 = 至少 3 笔；占比 = ÷ 首存人数
 * - 当天 = 只算首充那天的笔数；累计 = 首充那天起到现在（越近的日期累计时间越短）
 * - 筛选、分组都在页面上算，不用重新查
 */
import { computed, ref, watch } from 'vue'
import { useVirtualRows } from '../../composables/useVirtualRows'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import GiftLineChart from './giftCharts/GiftLineChart.vue'
import { SERIES_COLORS } from './giftCharts/chartUtils'

interface SeqMember {
  /** 会员信息（数据端旧版本没有，弹窗名单要用） */
  uid?: string
  account?: string
  ft?: string
  tr?: number
  tw?: number
  d: string
  ch: string
  src: string
  same: number
  total: number
}
interface SeqReport {
  startDate: string
  endDate: string
  members: SeqMember[]
  registers: { d: string; ch: string; src: string; n: number }[]
}

const props = defineProps<{
  data: any
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

const report = computed<SeqReport | null>(() => (props.data && Array.isArray(props.data.members) && Array.isArray(props.data.registers) ? props.data : null))

// ===== 筛选：注册渠道 / 注册来源 多选 =====
type Dim = 'ch' | 'src'
const DIM_LABEL: Record<Dim, string> = { ch: '注册渠道', src: '注册来源' }
const selected = ref<Record<Dim, string[]>>({ ch: [], src: [] })
const keyword = ref<Record<Dim, string>>({ ch: '', src: '' })

/** 选项按首存人数从多到少 */
function optionsOf(dim: Dim) {
  const m = new Map<string, number>()
  for (const r of report.value?.members ?? []) m.set(r[dim], (m.get(r[dim]) ?? 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }))
}
const options = computed(() => ({ ch: optionsOf('ch'), src: optionsOf('src') }))
const shownOptions = (dim: Dim) => {
  const kw = keyword.value[dim].trim().toLowerCase()
  return kw ? options.value[dim].filter((o) => o.value.toLowerCase().includes(kw)) : options.value[dim]
}
function toggle(dim: Dim, v: string) {
  const cur = selected.value[dim]
  selected.value[dim] = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v]
}
function selectAll(dim: Dim) {
  selected.value[dim] = [...new Set([...selected.value[dim], ...shownOptions(dim).map((o) => o.value)])]
}
const pass = (r: { ch: string; src: string }) =>
  (!selected.value.ch.length || selected.value.ch.includes(r.ch)) && (!selected.value.src.length || selected.value.src.includes(r.src))

// ===== 汇总 =====
interface Agg {
  reg: number
  first: number
  same2: number
  same3: number
  total2: number
  total3: number
}
const emptyAgg = (): Agg => ({ reg: 0, first: 0, same2: 0, same3: 0, total2: 0, total3: 0 })
function addMember(a: Agg, m: SeqMember) {
  a.first++
  if (m.same >= 2) a.same2++
  if (m.same >= 3) a.same3++
  if (m.total >= 2) a.total2++
  if (m.total >= 3) a.total3++
}
const ratio = (n: number, base: number) => (base > 0 ? n / base : null)
const pctText = (p: number | null) => (p === null ? '-' : `${(p * 100).toFixed(1)}%`)

const filteredMembers = computed(() => (report.value?.members ?? []).filter(pass))
const filteredRegisters = computed(() => (report.value?.registers ?? []).filter(pass))

const days = computed(() => {
  const r = report.value
  if (!r) return []
  const out: string[] = []
  for (let d = r.startDate; d <= r.endDate; ) {
    out.push(d)
    const t = new Date(`${d}T00:00:00Z`)
    t.setUTCDate(t.getUTCDate() + 1)
    d = t.toISOString().slice(0, 10)
  }
  return out
})

/** 每天一行（新的在上） */
const dailyRows = computed(() => {
  const map = new Map<string, Agg>(days.value.map((d) => [d, emptyAgg()]))
  for (const m of filteredMembers.value) {
    const a = map.get(m.d)
    if (a) addMember(a, m)
  }
  for (const r of filteredRegisters.value) {
    const a = map.get(r.d)
    if (a) a.reg += r.n
  }
  return [...map.entries()].map(([d, a]) => ({ key: d, ...a })).reverse()
})
const sumAgg = (rows: Agg[]) => {
  const t = emptyAgg()
  for (const r of rows) for (const k of Object.keys(t) as (keyof Agg)[]) t[k] += r[k]
  return t
}
const totalRow = computed(() => sumAgg(dailyRows.value))

/** 不看渠道 / 来源筛选的全部会员（算「占全部 2存 / 3存」的分母） */
function aggAll(day: string) {
  const a = emptyAgg()
  for (const m of report.value?.members ?? []) if (!day || m.d === day) addMember(a, m)
  for (const r of report.value?.registers ?? []) if (!day || r.d === day) a.reg += r.n
  return a
}
const allByDay = computed(() => new Map(days.value.map((d) => [d, aggAll(d)])))
const allTotal = computed(() => sumAgg([...allByDay.value.values()]))

// ===== 分组表：按渠道 / 来源 / 渠道 + 来源，可看某一天 =====
type GroupBy = 'ch' | 'src' | 'both'
const groupBy = ref<GroupBy>('both')
/** '' = 整个日期范围 */
const groupDay = ref('')
watch(report, () => {
  if (groupDay.value && !days.value.includes(groupDay.value)) groupDay.value = ''
})
const groupKey = (r: { ch: string; src: string }) => (groupBy.value === 'ch' ? r.ch : groupBy.value === 'src' ? r.src : `${r.ch} ｜ ${r.src}`)
const groupRows = computed(() => {
  const map = new Map<string, Agg>()
  const get = (k: string) => {
    let a = map.get(k)
    if (!a) map.set(k, (a = emptyAgg()))
    return a
  }
  for (const m of filteredMembers.value) if (!groupDay.value || m.d === groupDay.value) addMember(get(groupKey(m)), m)
  for (const r of filteredRegisters.value) if (!groupDay.value || r.d === groupDay.value) get(groupKey(r)).reg += r.n
  return [...map.entries()]
    .map(([key, a]) => ({ key, ...a }))
    .filter((r) => r.first > 0)
    .sort((a, b) => b.first - a.first || b.reg - a.reg)
})
const groupTotal = computed(() => sumAgg(groupRows.value))
/** 分组表的「全部」：同一天（或整个区间）所有渠道来源 */
const groupAll = computed(() => (groupDay.value ? allByDay.value.get(groupDay.value) ?? emptyAgg() : allTotal.value))
function pickDay(d: string) {
  groupDay.value = groupDay.value === d ? '' : d
}

// ===== 折线：每日批次 2存率 / 3存率趋势 =====
const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const chartRows = computed(() => [...dailyRows.value].reverse())
const chartCategories = computed(() => chartRows.value.map((r) => shortDate(r.key)))
const chartSeries = computed(() => [
  { name: '2存率 首日', color: SERIES_COLORS[0], values: chartRows.value.map((r) => ratio(r.same2, r.first)) },
  { name: '3存率 首日', color: SERIES_COLORS[1], values: chartRows.value.map((r) => ratio(r.same3, r.first)) },
  { name: '2存率 累计', color: SERIES_COLORS[0], dashed: true, values: chartRows.value.map((r) => ratio(r.total2, r.first)) },
  { name: '3存率 累计', color: SERIES_COLORS[1], dashed: true, values: chartRows.value.map((r) => ratio(r.total3, r.first)) },
])
const fmtPct = (v: number) => pctText(v)
const axisPct = (v: number) => `${Number((v * 100).toFixed(1))}%`

const filterDesc = computed(() =>
  (['ch', 'src'] as Dim[])
    .map((dim) => {
      const sel = selected.value[dim]
      if (!sel.length || sel.length === options.value[dim].length) return `${DIM_LABEL[dim]}：全部`
      return `${DIM_LABEL[dim]}：${sel.length <= 5 ? sel.join('、') : `${sel.slice(0, 5).join('、')} 等 ${sel.length} 个`}`
    })
    .join('　｜　')
)

// ===== 表格列（两张表和导出共用）；all = 同批次不筛选的全部会员 =====
type Cell = { label: string; group?: 'd0' | 'cum'; pick?: keyof Agg; value: (r: Agg, all: Agg) => string | number; text?: (r: Agg, all: Agg) => string; cls?: string }
const num = (k: keyof Agg) => (r: Agg) => r[k]
const fmtNum = (k: keyof Agg) => (r: Agg) => formatNumberWithCommas(r[k])
function seqCells(group: 'd0' | 'cum'): Cell[] {
  const [k2, k3] = (group === 'd0' ? ['same2', 'same3'] : ['total2', 'total3']) as (keyof Agg)[]
  const rateCls = group === 'd0' ? 'highlight-blue font-bold' : 'text-emerald font-bold'
  return [
    { label: '2存', group, pick: k2, value: num(k2), text: fmtNum(k2) },
    { label: '2存率', group, value: (r) => pctText(ratio(r[k2], r.first)), cls: rateCls },
    { label: '占全部2存', group, value: (r, all) => pctText(ratio(r[k2], all[k2])), cls: 'share' },
    { label: '3存', group, pick: k3, value: num(k3), text: fmtNum(k3) },
    { label: '3存率', group, value: (r) => pctText(ratio(r[k3], r.first)), cls: rateCls },
    { label: '占全部3存', group, value: (r, all) => pctText(ratio(r[k3], all[k3])), cls: 'share' },
  ]
}
const CELLS: Cell[] = [
  { label: '注册', value: num('reg'), text: fmtNum('reg') },
  { label: '首存', value: num('first'), text: fmtNum('first'), cls: 'font-bold' },
  { label: '首充率', value: (r) => pctText(ratio(r.first, r.reg)) },
  ...seqCells('d0'),
  ...seqCells('cum'),
]
const GROUP_LABEL = { d0: '首日（D0）', cum: '累计（至今）' } as const
const BASE_CELLS = CELLS.filter((c) => !c.group)
const D0_CELLS = CELLS.filter((c) => c.group === 'd0')
const cellText = (c: Cell, r: Agg, all: Agg) => (c.text ? c.text(r, all) : String(c.value(r, all)))

// ===== 点 2存 / 3存 弹出会员名单；可反选看「不是这个渠道 / 来源」的 =====
type Detail = { table: 'daily' | 'group'; rowKey: string | null; k: keyof Agg }
const detail = ref<Detail | null>(null)
const invert = ref(false)
const PICK_LABEL: Partial<Record<keyof Agg, string>> = { same2: '2存（首日）', same3: '3存（首日）', total2: '2存（累计）', total3: '3存（累计）' }
const PICK_MIN: Partial<Record<keyof Agg, [keyof SeqMember, number]>> = { same2: ['same', 2], same3: ['same', 3], total2: ['total', 2], total3: ['total', 3] }
function openDetail(table: Detail['table'], rowKey: string | null, c: Cell) {
  if (!c.pick) return
  detail.value = { table, rowKey, k: c.pick }
  invert.value = false
}
/** 弹窗的日期范围：每日表那一天 / 合计 = 整个区间；分组表跟着上面选的那天 */
function inScope(m: SeqMember, d: Detail) {
  if (d.table === 'daily') return d.rowKey === null || m.d === d.rowKey
  return !groupDay.value || m.d === groupDay.value
}
/** 这一行本身的渠道 / 来源条件 */
function inRow(m: SeqMember, d: Detail) {
  if (!pass(m)) return false
  return d.table === 'group' && d.rowKey !== null ? groupKey(m) === d.rowKey : true
}
const detailRowLabel = computed(() => {
  const d = detail.value
  if (!d) return ''
  if (d.table === 'group' && d.rowKey !== null) return d.rowKey
  return filterDesc.value
})
const detailScopeLabel = computed(() => {
  const d = detail.value
  if (!d) return ''
  const day = d.table === 'daily' ? d.rowKey : groupDay.value || null
  return day ? `首充批次 ${day}` : `首充 ${report.value?.startDate} ~ ${report.value?.endDate}`
})
const detailList = computed(() => {
  const d = detail.value
  if (!d) return []
  const [field, min] = PICK_MIN[d.k] ?? ['total', 2]
  return (report.value?.members ?? [])
    .filter((m) => inScope(m, d) && Number(m[field]) >= min && inRow(m, d) !== invert.value)
    .sort((a, b) => b.total - a.total || b.same - a.same)
})
const hasMemberInfo = computed(() => (report.value?.members ?? []).some((m) => m.uid))
const MODAL_ROW = 32
const { containerRef: modalRef, onScroll: onModalScroll, visibleRows: modalRows, padTop: modalPadTop, padBottom: modalPadBottom, scrollToTop: modalTop } =
  useVirtualRows(detailList, MODAL_ROW)
watch([detail, invert], () => modalTop())
function copyDetailIds() {
  void navigator.clipboard.writeText(detailList.value.map((m) => m.uid ?? '').join('\n'))
}
const MEMBER_COLS: { label: string; width: number; value: (m: SeqMember) => string | number }[] = [
  { label: '会员ID', width: 14, value: (m) => m.uid ?? '' },
  { label: '账号', width: 16, value: (m) => m.account ?? '' },
  { label: '注册渠道', width: 16, value: (m) => m.ch },
  { label: '注册来源', width: 18, value: (m) => m.src },
  { label: '首充时间', width: 20, value: (m) => m.ft ?? m.d },
  { label: '首日笔数', width: 10, value: (m) => m.same },
  { label: '累计笔数', width: 10, value: (m) => m.total },
  { label: '累计充值', width: 14, value: (m) => m.tr ?? '' },
  { label: '累计提现', width: 14, value: (m) => m.tw ?? '' },
]
function exportDetail() {
  const d = detail.value
  if (!d || !detailList.value.length) return
  const title = `${PICK_LABEL[d.k]} 会员（${props.siteId}）　｜　${detailScopeLabel.value}　｜　${invert.value ? '反选：不是 ' : ''}${detailRowLabel.value}`
  const head: ExcelCellItem[] = MEMBER_COLS.map((c) => ({ value: c.label, isHeader: true }))
  const widths = MEMBER_COLS.map((c) => c.width)
  const rows = detailList.value.map((m) => MEMBER_COLS.map((c) => c.value(m)))
  const stamp = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [{ name: '会员名单', xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, ...rows], widths, 1, [`A1:${getExcelColName(widths.length - 1)}1`], 22, 2) }],
    `复存会员_${props.siteId}_${stamp}.xlsx`
  )
}

// ===== 导出 =====
function sheet(title: string, firstCol: string, rows: ({ key: string } & Agg)[], total: Agg, allOf: (key: string) => Agg, allTotalAgg: Agg) {
  const label = (c: Cell) => (c.group ? `${c.label}(${c.group === 'd0' ? '首日' : '累计'})` : c.label)
  const head: ExcelCellItem[] = [firstCol, ...CELLS.map(label)].map((h) => ({ value: h, isHeader: true }))
  const body = [
    ...rows.map((r) => [r.key, ...CELLS.map((c) => c.value(r, allOf(r.key)))]),
    ['合计', ...CELLS.map((c) => c.value(total, allTotalAgg))],
  ]
  const widths = [firstCol === '日期' ? 12 : 34, ...CELLS.map(() => 13)]
  return buildWorksheetXml([[{ value: title, isHeader: true }], head, ...body], widths, 1, [`A1:${getExcelColName(widths.length - 1)}1`], 22, 2)
}
function exportExcel() {
  const r = report.value
  if (!r) return
  const range = `首充 ${r.startDate} ~ ${r.endDate}`
  const groupLabel = { ch: '注册渠道', src: '注册来源', both: '注册渠道 ｜ 注册来源' }[groupBy.value]
  const stamp = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [
      { name: '每日批次', xml: sheet(`首存复存转化 · 每日批次（${props.siteId}）　｜　${range}　｜　${filterDesc.value}`, '日期', dailyRows.value, totalRow.value, (d) => allByDay.value.get(d) ?? emptyAgg(), allTotal.value) },
      {
        name: '渠道来源拆分',
        xml: sheet(
          `首存复存转化 · 按${groupLabel}（${props.siteId}）　｜　${groupDay.value ? `首充 ${groupDay.value}` : range}　｜　${filterDesc.value}`,
          groupLabel,
          groupRows.value,
          groupTotal.value,
          () => groupAll.value,
          groupAll.value
        ),
      },
    ],
    `首存复存转化_${props.siteId}_${stamp}.xlsx`
  )
}
</script>

<template>
  <div class="seq-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>📈 首存复存转化分析 · 按首充批次（Cohort）统计各注册渠道 / 注册来源的 2存、3存转化率</span>
        <button class="btn-mini" :disabled="!report" @click="exportExcel">📥 导出</button>
      </div>
      <div v-if="!report" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
      <template v-else>
        <div class="seq-filters">
          <div v-for="dim in (['ch', 'src'] as Dim[])" :key="dim" class="seq-filter">
            <div class="seq-row">
              <span class="seq-label">{{ DIM_LABEL[dim] }}</span>
              <input v-model="keyword[dim]" class="seq-input" placeholder="搜索" />
              <span class="seq-hint">{{ selected[dim].length ? `已选 ${selected[dim].length} 个` : '不选 = 全部' }}</span>
              <button class="btn-mini" :disabled="!shownOptions(dim).length" @click="selectAll(dim)">{{ keyword[dim].trim() ? '全选搜到的' : '全选' }}</button>
              <button v-if="selected[dim].length" class="btn-mini" @click="selected[dim] = []">清空</button>
            </div>
            <div class="seq-chips">
              <button
                v-for="o in shownOptions(dim)"
                :key="o.value"
                class="seq-chip"
                :class="{ on: selected[dim].includes(o.value) }"
                @click="toggle(dim, o.value)"
              >
                {{ o.value }} <em>{{ formatNumberWithCommas(o.count) }}</em>
              </button>
            </div>
          </div>
          <div class="seq-hint">
            <b>统计口径：</b>以首充日期划分批次（Cohort），会员按注册渠道 / 注册来源归属，两类条件同时选择时取交集；选项数字为区间内首存人数，测试账号已排除。<br />
            · <b>首存</b>：首充日期为当天的会员数；<b>首充率</b> = 首存 ÷ 当日注册数<br />
            · <b>2存率 / 3存率</b>：成功充值 ≥ 2 笔 / ≥ 3 笔的会员 ÷ 首存人数（所选渠道 / 来源内部的转化）<br />
            · <b>占全部 2存 / 3存</b>：所选渠道 / 来源的 2存（3存）人数 ÷ 同批次全部渠道来源的 2存（3存）人数（贡献份额，不受筛选影响）<br />
            · <b>首日（D0）</b>：仅统计首充当天的充值笔数；<b>累计</b>：首充当天至今，近期批次观察期较短，数值会偏低
          </div>
        </div>

        <div class="seq-kpis">
          <div class="seq-kpi"><span>首存</span><b>{{ formatNumberWithCommas(totalRow.first) }}</b><small>首充率 {{ pctText(ratio(totalRow.first, totalRow.reg)) }}</small></div>
          <div class="seq-kpi"><span>2存率 · 首日</span><b>{{ pctText(ratio(totalRow.same2, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.same2) }} 人 · 占全部2存 {{ pctText(ratio(totalRow.same2, allTotal.same2)) }}</small></div>
          <div class="seq-kpi"><span>3存率 · 首日</span><b>{{ pctText(ratio(totalRow.same3, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.same3) }} 人 · 占全部3存 {{ pctText(ratio(totalRow.same3, allTotal.same3)) }}</small></div>
          <div class="seq-kpi"><span>2存率 · 累计</span><b>{{ pctText(ratio(totalRow.total2, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.total2) }} 人 · 占全部2存 {{ pctText(ratio(totalRow.total2, allTotal.total2)) }}</small></div>
          <div class="seq-kpi"><span>3存率 · 累计</span><b>{{ pctText(ratio(totalRow.total3, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.total3) }} 人 · 占全部3存 {{ pctText(ratio(totalRow.total3, allTotal.total3)) }}</small></div>
        </div>

        <div class="chart-block">
          <div class="chart-title">每日批次 2存率 / 3存率趋势</div>
          <div class="chart-sub">实线 = 首日（D0），虚线 = 累计至今；点击图例可显示 / 隐藏对应曲线。</div>
          <GiftLineChart :categories="chartCategories" :series="chartSeries" :format="fmtPct" :axis-format="axisPct" :height="260" />
        </div>
      </template>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>📅 每日批次明细 · 点击日期可在下方查看该批次的渠道 / 来源拆分</span>
      </div>
      <div class="table-wrap seq-scroll">
        <table class="data-table seq-table">
          <thead>
            <tr>
              <th rowspan="2">首充批次</th>
              <th v-for="c in BASE_CELLS" :key="c.label" rowspan="2" class="text-right">{{ c.label }}</th>
              <th v-for="g in (['d0', 'cum'] as const)" :key="g" :colspan="D0_CELLS.length" class="text-center grp">{{ GROUP_LABEL[g] }}</th>
            </tr>
            <tr>
              <th v-for="(c, k) in CELLS.filter((x) => x.group)" :key="k" class="text-right" :class="{ share: c.cls === 'share' }">{{ c.label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dailyRows" :key="r.key" class="seq-click" :class="{ picked: groupDay === r.key }" @click="pickDay(r.key)">
              <td class="mono">{{ r.key }}</td>
              <td v-for="(c, k) in CELLS" :key="k" class="text-right mono" :class="[c.cls, { 'seq-link': c.pick }]" :title="c.pick ? '点击查看会员名单' : undefined" @click="c.pick && ($event.stopPropagation(), openDetail('daily', r.key, c))">{{ cellText(c, r, allByDay.get(r.key) ?? r) }}</td>
            </tr>
          </tbody>
          <tfoot v-if="dailyRows.length">
            <tr>
              <td class="font-bold">合计</td>
              <td v-for="(c, k) in CELLS" :key="k" class="text-right mono" :class="[c.cls === 'share' ? 'share' : 'font-bold', { 'seq-link': c.pick }]" @click="openDetail('daily', null, c)">{{ cellText(c, totalRow, allTotal) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>🧩 渠道 / 来源拆分 · {{ groupDay ? `首充批次 ${groupDay}` : '整个日期区间' }}</span>
        <div class="seq-row">
          <button v-for="g in ([['both', '渠道 + 来源'], ['ch', '注册渠道'], ['src', '注册来源']] as [GroupBy, string][])" :key="g[0]" class="mode-tab" :class="{ active: groupBy === g[0] }" @click="groupBy = g[0]">
            {{ g[1] }}
          </button>
          <select v-model="groupDay" class="select-input">
            <option value="">整个日期区间</option>
            <option v-for="d in [...days].reverse()" :key="d" :value="d">{{ d }}</option>
          </select>
        </div>
      </div>
      <div class="table-wrap seq-scroll">
        <table class="data-table seq-table">
          <thead>
            <tr>
              <th rowspan="2">{{ { both: '注册渠道 ｜ 注册来源', ch: '注册渠道', src: '注册来源' }[groupBy] }}</th>
              <th v-for="c in BASE_CELLS" :key="c.label" rowspan="2" class="text-right">{{ c.label }}</th>
              <th v-for="g in (['d0', 'cum'] as const)" :key="g" :colspan="D0_CELLS.length" class="text-center grp">{{ GROUP_LABEL[g] }}</th>
            </tr>
            <tr>
              <th v-for="(c, k) in CELLS.filter((x) => x.group)" :key="k" class="text-right" :class="{ share: c.cls === 'share' }">{{ c.label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!groupRows.length">
              <td :colspan="CELLS.length + 1" class="empty-cell">没有首存会员</td>
            </tr>
            <tr v-for="r in groupRows" :key="r.key">
              <td class="font-bold">{{ r.key }}</td>
              <td v-for="(c, k) in CELLS" :key="k" class="text-right mono" :class="[c.cls, { 'seq-link': c.pick }]" :title="c.pick ? '点击查看会员名单' : undefined" @click="openDetail('group', r.key, c)">{{ cellText(c, r, groupAll) }}</td>
            </tr>
          </tbody>
          <tfoot v-if="groupRows.length">
            <tr>
              <td class="font-bold">合计</td>
              <td v-for="(c, k) in CELLS" :key="k" class="text-right mono" :class="[c.cls === 'share' ? 'share' : 'font-bold', { 'seq-link': c.pick }]" @click="openDetail('group', null, c)">{{ cellText(c, groupTotal, groupAll) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    <div v-if="detail" class="seq-mask" @click.self="detail = null">
      <div class="seq-modal">
        <div class="seq-modal-head">
          <div>
            <div class="seq-modal-title">{{ PICK_LABEL[detail.k] }} 会员名单 · {{ formatNumberWithCommas(detailList.length) }} 人</div>
            <div class="seq-hint">{{ detailScopeLabel }}　｜　{{ invert ? '反选：不是 ' : '' }}{{ detailRowLabel }}</div>
          </div>
          <button class="btn-mini" @click="detail = null">✕ 关闭</button>
        </div>
        <div class="seq-row seq-modal-tools">
          <button class="mode-tab" :class="{ active: !invert }" @click="invert = false">本渠道 / 来源</button>
          <button class="mode-tab" :class="{ active: invert }" @click="invert = true">反选：不是这个渠道 / 来源</button>
          <span class="seq-hint">反选 = 同一批次、同样达到{{ PICK_LABEL[detail.k] }}，但不属于{{ detail.table === 'group' && detail.rowKey !== null ? '这一行' : '所选渠道 / 来源' }}的会员</span>
          <span class="seq-grow"></span>
          <button class="btn-mini" :disabled="!detailList.length || !hasMemberInfo" @click="copyDetailIds">📋 复制会员ID</button>
          <button class="btn-mini" :disabled="!detailList.length || !hasMemberInfo" @click="exportDetail">📥 导出</button>
        </div>
        <div v-if="!hasMemberInfo" class="seq-hint seq-warn">数据端版本较旧，没有会员ID，需先升级数据端。</div>
        <div ref="modalRef" class="table-wrap seq-modal-list" @scroll="onModalScroll">
          <table class="data-table seq-table">
            <thead>
              <tr>
                <th>#</th>
                <th v-for="c in MEMBER_COLS" :key="c.label" :class="{ 'text-right': c.width <= 14 && c.label !== '会员ID' }">{{ c.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!detailList.length">
                <td :colspan="MEMBER_COLS.length + 1" class="empty-cell">没有会员</td>
              </tr>
              <tr v-if="modalPadTop > 0" :style="{ height: `${modalPadTop}px` }"><td :colspan="MEMBER_COLS.length + 1"></td></tr>
              <tr v-for="{ row: m, index: i } in modalRows" :key="`${m.uid}-${i}`" :style="{ height: `${MODAL_ROW}px` }">
                <td class="text-muted mono">{{ i + 1 }}</td>
                <td class="mono font-bold">{{ m.uid ?? '-' }}</td>
                <td>{{ m.account || '-' }}</td>
                <td>{{ m.ch }}</td>
                <td>{{ m.src }}</td>
                <td class="mono">{{ m.ft || m.d }}</td>
                <td class="text-right mono">{{ m.same }}</td>
                <td class="text-right mono font-bold">{{ m.total }}</td>
                <td class="text-right mono highlight-blue">{{ m.tr === undefined ? '-' : formatNumberWithCommas(m.tr) }}</td>
                <td class="text-right mono highlight-amber">{{ m.tw === undefined ? '-' : formatNumberWithCommas(m.tw) }}</td>
              </tr>
              <tr v-if="modalPadBottom > 0" :style="{ height: `${modalPadBottom}px` }"><td :colspan="MEMBER_COLS.length + 1"></td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>
<style scoped>
.seq-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.empty-box {
  padding: 40px 16px;
  text-align: center;
  color: #64748b;
  font-size: 13px;
}
.seq-filters {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid #e2e8f0;
}
.seq-filter {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.seq-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.seq-label {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
}
.seq-hint {
  font-size: 11.5px;
  color: #64748b;
}
.seq-input {
  height: 28px;
  padding: 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12px;
}
.seq-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 84px;
  overflow-y: auto;
}
.seq-chip {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 999px;
  cursor: pointer;
}
.seq-chip em {
  font-style: normal;
  color: #94a3b8;
  margin-left: 2px;
}
.seq-chip.on {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
.seq-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 10px;
  padding: 12px 16px 0;
}
.seq-kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
}
.seq-kpi span {
  font-size: 12px;
  color: #64748b;
}
.seq-kpi b {
  font-size: 20px;
  color: #0f172a;
}
.seq-kpi small {
  font-size: 11.5px;
  color: #64748b;
}
.chart-block {
  padding: 12px 16px 4px;
}
.chart-title {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
  margin-bottom: 4px;
}
.chart-sub {
  font-size: 12px;
  color: #64748b;
  margin-bottom: 6px;
}
.seq-scroll {
  max-height: 520px;
  overflow: auto;
}
.seq-table td,
.seq-table th {
  white-space: nowrap;
}
.seq-table th.grp {
  border-bottom: 1px solid #e2e8f0;
}
.seq-table .share {
  color: #7c3aed;
}
.seq-link {
  cursor: pointer;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.seq-link:hover {
  color: #2563eb;
}
.seq-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(15, 23, 42, 0.35);
}
.seq-modal {
  display: flex;
  flex-direction: column;
  width: min(1100px, 100%);
  max-height: 86vh;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
}
.seq-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px 8px;
  border-bottom: 1px solid #e2e8f0;
}
.seq-modal-title {
  font-size: 14px;
  font-weight: 700;
  color: #0f172a;
  margin-bottom: 2px;
}
.seq-modal-tools {
  padding: 10px 16px;
}
.seq-grow {
  flex: 1;
}
.seq-warn {
  padding: 0 16px 8px;
  color: #d97706;
}
.seq-modal-list {
  flex: 1;
  min-height: 200px;
  overflow: auto;
  margin: 0 16px 16px;
}
.seq-click {
  cursor: pointer;
}
.seq-click:hover td {
  background: #f1f5f9;
}
.seq-click.picked td {
  background: #eff6ff;
}
.mode-tab {
  padding: 4px 12px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #ffffff;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.mode-tab.active {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
}
</style>
