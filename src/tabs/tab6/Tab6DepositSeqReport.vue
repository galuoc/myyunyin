<script setup lang="ts">
/**
 * 运营数据分析 · 首存 / 2存 / 3存
 * - 一批 = 首充日期是这天的会员（会员列表里的首充时间）；注册渠道（如 LeGo/fb2）、注册来源（如 Instagram）可多选，不选 = 全部
 * - 2存 = 至少充了 2 笔成功充值，3存 = 至少 3 笔；占比 = ÷ 首存人数
 * - 当天 = 只算首充那天的笔数；累计 = 首充那天起到现在（越近的日期累计时间越短）
 * - 筛选、分组都在页面上算，不用重新查
 */
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import GiftLineChart from './giftCharts/GiftLineChart.vue'
import { SERIES_COLORS } from './giftCharts/chartUtils'

interface SeqMember {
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
const totalRow = computed(() => {
  const t = emptyAgg()
  for (const r of dailyRows.value) for (const k of Object.keys(t) as (keyof Agg)[]) t[k] += r[k]
  return t
})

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
const groupTotal = computed(() => {
  const t = emptyAgg()
  for (const r of groupRows.value) for (const k of Object.keys(t) as (keyof Agg)[]) t[k] += r[k]
  return t
})
function pickDay(d: string) {
  groupDay.value = groupDay.value === d ? '' : d
}

// ===== 折线：每天 2存 / 3存 占比 =====
const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
const chartRows = computed(() => [...dailyRows.value].reverse())
const chartCategories = computed(() => chartRows.value.map((r) => shortDate(r.key)))
const chartSeries = computed(() => [
  { name: '2存 当天', color: SERIES_COLORS[0], values: chartRows.value.map((r) => ratio(r.same2, r.first)) },
  { name: '3存 当天', color: SERIES_COLORS[1], values: chartRows.value.map((r) => ratio(r.same3, r.first)) },
  { name: '2存 累计', color: SERIES_COLORS[0], dashed: true, values: chartRows.value.map((r) => ratio(r.total2, r.first)) },
  { name: '3存 累计', color: SERIES_COLORS[1], dashed: true, values: chartRows.value.map((r) => ratio(r.total3, r.first)) },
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

// ===== 导出 =====
const COLS: { label: string; value: (r: Agg) => string | number }[] = [
  { label: '注册', value: (r) => r.reg },
  { label: '首存', value: (r) => r.first },
  { label: '首充率', value: (r) => pctText(ratio(r.first, r.reg)) },
  { label: '2存(当天)', value: (r) => r.same2 },
  { label: '2存占比(当天)', value: (r) => pctText(ratio(r.same2, r.first)) },
  { label: '3存(当天)', value: (r) => r.same3 },
  { label: '3存占比(当天)', value: (r) => pctText(ratio(r.same3, r.first)) },
  { label: '2存(累计)', value: (r) => r.total2 },
  { label: '2存占比(累计)', value: (r) => pctText(ratio(r.total2, r.first)) },
  { label: '3存(累计)', value: (r) => r.total3 },
  { label: '3存占比(累计)', value: (r) => pctText(ratio(r.total3, r.first)) },
]
function sheet(title: string, firstCol: string, rows: ({ key: string } & Agg)[], total: Agg) {
  const head: ExcelCellItem[] = [firstCol, ...COLS.map((c) => c.label)].map((h) => ({ value: h, isHeader: true }))
  const body = [...rows.map((r) => [r.key, ...COLS.map((c) => c.value(r))]), ['合计', ...COLS.map((c) => c.value(total))]]
  const widths = [firstCol === '日期' ? 12 : 34, ...COLS.map(() => 13)]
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
      { name: '每日', xml: sheet(`首存2存3存 每日（${props.siteId}）　｜　${range}　｜　${filterDesc.value}`, '日期', dailyRows.value, totalRow.value) },
      {
        name: '分组',
        xml: sheet(
          `首存2存3存 按${groupLabel}（${props.siteId}）　｜　${groupDay.value ? `首充 ${groupDay.value}` : range}　｜　${filterDesc.value}`,
          groupLabel,
          groupRows.value,
          groupTotal.value
        ),
      },
    ],
    `首存2存3存_${props.siteId}_${stamp}.xlsx`
  )
}
</script>

<template>
  <div class="seq-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🔁 首存 / 2存 / 3存 · 按首充日期，看各注册渠道、注册来源的复充</span>
        <button class="btn-mini" :disabled="!report" @click="exportExcel">📥 导出</button>
      </div>
      <div v-if="!report" class="empty-box">{{ loading ? '查询中...' : '选好日期后点「刷新分析」（数据端旧版本没有这个查询，要先更新数据端）' }}</div>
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
            选项后面的数字是范围内的首存人数。两边都选 = 同时满足（如渠道 LeGo/fb2 + 来源 Instagram）。2存 = 至少 2 笔成功充值，3存 = 至少 3 笔，占比都 ÷ 首存人数；
            「当天」只算首充那天，「累计」算到现在（越近的日期累计时间越短）。测试号不算。
          </div>
        </div>

        <div class="seq-kpis">
          <div class="seq-kpi"><span>首存</span><b>{{ formatNumberWithCommas(totalRow.first) }}</b><small>首充率 {{ pctText(ratio(totalRow.first, totalRow.reg)) }}</small></div>
          <div class="seq-kpi"><span>2存占比 · 当天</span><b>{{ pctText(ratio(totalRow.same2, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.same2) }} 人</small></div>
          <div class="seq-kpi"><span>3存占比 · 当天</span><b>{{ pctText(ratio(totalRow.same3, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.same3) }} 人</small></div>
          <div class="seq-kpi"><span>2存占比 · 累计</span><b>{{ pctText(ratio(totalRow.total2, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.total2) }} 人</small></div>
          <div class="seq-kpi"><span>3存占比 · 累计</span><b>{{ pctText(ratio(totalRow.total3, totalRow.first)) }}</b><small>{{ formatNumberWithCommas(totalRow.total3) }} 人</small></div>
        </div>

        <div class="chart-block">
          <div class="chart-title">每天 2存 / 3存 占比</div>
          <div class="chart-sub">实线 = 首充当天，虚线 = 累计到现在。点图例可隐藏某条线。</div>
          <GiftLineChart :categories="chartCategories" :series="chartSeries" :format="fmtPct" :axis-format="axisPct" :height="260" />
        </div>
      </template>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>📅 每日 · 点某天看下面那天的渠道 / 来源明细</span>
      </div>
      <div class="table-wrap seq-scroll">
        <table class="data-table seq-table">
          <thead>
            <tr>
              <th rowspan="2">首充日期</th>
              <th rowspan="2" class="text-right">注册</th>
              <th rowspan="2" class="text-right">首存</th>
              <th rowspan="2" class="text-right">首充率</th>
              <th colspan="4" class="text-center grp">首充当天</th>
              <th colspan="4" class="text-center grp">累计到现在</th>
            </tr>
            <tr>
              <th class="text-right">2存</th>
              <th class="text-right">2存占比</th>
              <th class="text-right">3存</th>
              <th class="text-right">3存占比</th>
              <th class="text-right">2存</th>
              <th class="text-right">2存占比</th>
              <th class="text-right">3存</th>
              <th class="text-right">3存占比</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dailyRows" :key="r.key" class="seq-click" :class="{ picked: groupDay === r.key }" @click="pickDay(r.key)">
              <td class="mono">{{ r.key }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.reg) }}</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(r.first) }}</td>
              <td class="text-right mono">{{ pctText(ratio(r.first, r.reg)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.same2) }}</td>
              <td class="text-right mono highlight-blue font-bold">{{ pctText(ratio(r.same2, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.same3) }}</td>
              <td class="text-right mono highlight-blue font-bold">{{ pctText(ratio(r.same3, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.total2) }}</td>
              <td class="text-right mono text-emerald font-bold">{{ pctText(ratio(r.total2, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.total3) }}</td>
              <td class="text-right mono text-emerald font-bold">{{ pctText(ratio(r.total3, r.first)) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td class="font-bold">合计</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRow.reg) }}</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(totalRow.first) }}</td>
              <td class="text-right mono">{{ pctText(ratio(totalRow.first, totalRow.reg)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRow.same2) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(totalRow.same2, totalRow.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRow.same3) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(totalRow.same3, totalRow.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRow.total2) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(totalRow.total2, totalRow.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(totalRow.total3) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(totalRow.total3, totalRow.first)) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>🧩 按渠道 / 来源 · {{ groupDay ? `首充 ${groupDay}` : '整个日期范围' }}</span>
        <div class="seq-row">
          <button v-for="g in ([['both', '渠道 + 来源'], ['ch', '注册渠道'], ['src', '注册来源']] as [GroupBy, string][])" :key="g[0]" class="mode-tab" :class="{ active: groupBy === g[0] }" @click="groupBy = g[0]">
            {{ g[1] }}
          </button>
          <select v-model="groupDay" class="select-input">
            <option value="">整个日期范围</option>
            <option v-for="d in [...days].reverse()" :key="d" :value="d">{{ d }}</option>
          </select>
        </div>
      </div>
      <div class="table-wrap seq-scroll">
        <table class="data-table seq-table">
          <thead>
            <tr>
              <th rowspan="2">{{ { both: '注册渠道 ｜ 注册来源', ch: '注册渠道', src: '注册来源' }[groupBy] }}</th>
              <th rowspan="2" class="text-right">注册</th>
              <th rowspan="2" class="text-right">首存</th>
              <th rowspan="2" class="text-right">首充率</th>
              <th colspan="4" class="text-center grp">首充当天</th>
              <th colspan="4" class="text-center grp">累计到现在</th>
            </tr>
            <tr>
              <th class="text-right">2存</th>
              <th class="text-right">2存占比</th>
              <th class="text-right">3存</th>
              <th class="text-right">3存占比</th>
              <th class="text-right">2存</th>
              <th class="text-right">2存占比</th>
              <th class="text-right">3存</th>
              <th class="text-right">3存占比</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!groupRows.length">
              <td colspan="12" class="empty-cell">没有首存会员</td>
            </tr>
            <tr v-for="r in groupRows" :key="r.key">
              <td class="font-bold">{{ r.key }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.reg) }}</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(r.first) }}</td>
              <td class="text-right mono">{{ pctText(ratio(r.first, r.reg)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.same2) }}</td>
              <td class="text-right mono highlight-blue font-bold">{{ pctText(ratio(r.same2, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.same3) }}</td>
              <td class="text-right mono highlight-blue font-bold">{{ pctText(ratio(r.same3, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.total2) }}</td>
              <td class="text-right mono text-emerald font-bold">{{ pctText(ratio(r.total2, r.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.total3) }}</td>
              <td class="text-right mono text-emerald font-bold">{{ pctText(ratio(r.total3, r.first)) }}</td>
            </tr>
          </tbody>
          <tfoot v-if="groupRows.length">
            <tr>
              <td class="font-bold">合计</td>
              <td class="text-right mono">{{ formatNumberWithCommas(groupTotal.reg) }}</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(groupTotal.first) }}</td>
              <td class="text-right mono">{{ pctText(ratio(groupTotal.first, groupTotal.reg)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(groupTotal.same2) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(groupTotal.same2, groupTotal.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(groupTotal.same3) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(groupTotal.same3, groupTotal.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(groupTotal.total2) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(groupTotal.total2, groupTotal.first)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(groupTotal.total3) }}</td>
              <td class="text-right mono font-bold">{{ pctText(ratio(groupTotal.total3, groupTotal.first)) }}</td>
            </tr>
          </tfoot>
        </table>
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
