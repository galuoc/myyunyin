<script setup lang="ts">
/**
 * 按注册来源查会员名单（放在「会员注册来源转化」下面）
 * - 日期可选按注册日期或首充日期，默认跟页面上的日期范围；注册来源可多选，不选 = 全部来源
 * - 会员ID 重复只认第一个（注册最早的），后面的不要
 * - 活跃按成功充值 / 提现算，可筛最近 N 天没充提的（从没充提的也算没活跃）
 */
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../../tab3/utils/excelExport'
import { useVirtualRows } from '../../../composables/useVirtualRows'

interface SourceMember {
  userId: string
  account: string
  source: string
  registerChannel: string
  registerTime: string
  firstRechargeTime: string
  firstRechargeAmount: number
  totalRecharge: number
  totalWithdraw: number
  netDiff: number
  lastRechargeTs: number
  lastWithdrawTs: number
  lastActiveTs: number
  inactiveDays: number | null
  rechargeCount: number
  withdrawCount: number
  /** 有成功充值或提现的天数；数据端旧版本没有 */
  activeDays?: number
}
interface SourceMembersResult {
  sourceOptions: { source: string; count: number }[]
  members: SourceMember[]
  duplicates: number
  total: number
}

const props = defineProps<{
  startDate: string
  endDate: string
  siteId?: string
  /** 查数据：Tab5 本机 / Tab6 远程各自传进来 */
  query: (input: { menu: 'sourceMembers'; startDate: string; endDate: string; filters: Record<string, any> }) => Promise<any>
}>()

/** 按哪个日期筛：注册日期 / 首充日期 */
const dateField = ref<'register' | 'first'>('register')
const DATE_FIELD_LABEL = { register: '注册', first: '首充' } as const
/** 日期：默认跟页面上的日期范围，可单独改（UTC+7） */
const regStart = ref(props.startDate)
const regEnd = ref(props.endDate)
const isDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d)
const utc7Date = (offsetDays: number) => new Date(Date.now() + 7 * 3600_000 + offsetDays * 86400000).toISOString().slice(0, 10)
const DATE_PRESETS = [
  { label: '今天', days: 0 },
  { label: '近7天', days: 6 },
  { label: '近30天', days: 29 },
  { label: '近90天', days: 89 },
  { label: '近180天', days: 179 },
]
function applyPreset(days: number) {
  regStart.value = utc7Date(-days)
  regEnd.value = utc7Date(0)
}
const dateInvalid = computed(() => !isDate(regStart.value) || !isDate(regEnd.value) || regStart.value > regEnd.value)

const options = ref<{ source: string; count: number }[]>([])
const optionsError = ref('')
const selected = ref<string[]>([])
const sourceKeyword = ref('')
const deposit = ref<'all' | 'yes' | 'no'>('yes')
const INACTIVE_PRESETS = [0, 3, 7, 15, 30, 60]
const inactiveDays = ref(7)
/** 盈余率 = 充提差 ÷ 累计充值，单位 %；空 = 不限。查出来后在页面上即时筛，不用重新查询 */
const surplusMin = ref<number | ''>('')
const surplusMax = ref<number | ''>('')
const surplusOn = computed(() => surplusMin.value !== '' || surplusMax.value !== '')
const surplusRate = (m: SourceMember) => (m.totalRecharge > 0 ? m.netDiff / m.totalRecharge : null)
const surplusDesc = computed(() =>
  surplusOn.value ? `盈余率 ${surplusMin.value === '' ? '不限' : `${surplusMin.value}%`} ~ ${surplusMax.value === '' ? '不限' : `${surplusMax.value}%`}` : ''
)

const loading = ref(false)
const error = ref('')
const result = ref<SourceMembersResult | null>(null)
/** 结果对应的查询条件（显示在表头，避免改了筛选没点查询看错） */
const resultDesc = ref('')

const shownOptions = computed(() => {
  const kw = sourceKeyword.value.trim().toLowerCase()
  return kw ? options.value.filter((o) => o.source.toLowerCase().includes(kw)) : options.value
})
/** 全选：有搜索词时只把搜到的加进来（已选的保留） */
function selectAllShown() {
  selected.value = [...new Set([...selected.value, ...shownOptions.value.map((o) => o.source)])]
}
function toggleSource(s: string) {
  selected.value = selected.value.includes(s) ? selected.value.filter((x) => x !== s) : [...selected.value, s]
}

async function loadOptions() {
  optionsError.value = ''
  try {
    const res = await props.query({ menu: 'sourceMembers', startDate: regStart.value, endDate: regEnd.value, filters: { optionsOnly: true, dateField: dateField.value } })
    if (!res?.ok) {
      optionsError.value = res?.error || '查询失败'
      return
    }
    if (!Array.isArray(res.data?.sourceOptions)) {
      optionsError.value = '数据端版本太旧，没有这个查询，请先更新数据端'
      return
    }
    if (dateField.value === 'first' && res.data.dateField !== 'first') {
      optionsError.value = '数据端版本较旧，还不支持按首充日期查，请先更新数据端'
      options.value = []
      return
    }
    options.value = res.data.sourceOptions
  } catch (e: any) {
    optionsError.value = String(e?.message || e)
  }
}

/** 来源太多时只列前几个，全选了就写「全部来源」 */
function sourceDesc() {
  const sel = selected.value
  if (!sel.length || options.value.every((o) => sel.includes(o.source))) return `全部来源（${options.value.length} 个）`
  return sel.length <= 5 ? `来源：${sel.join('、')}` : `来源：${sel.slice(0, 5).join('、')} 等 ${sel.length} 个`
}
async function runQuery() {
  loading.value = true
  error.value = ''
  try {
    const filters = { sources: [...selected.value], deposit: deposit.value, inactiveDays: inactiveDays.value, dateField: dateField.value }
    const res = await props.query({ menu: 'sourceMembers', startDate: regStart.value, endDate: regEnd.value, filters })
    if (!res?.ok) {
      error.value = res?.error || '查询失败'
      return
    }
    if (!Array.isArray(res.data?.members)) {
      error.value = '数据端版本太旧，没有这个查询，请先更新数据端'
      return
    }
    if (dateField.value === 'first' && res.data.dateField !== 'first') {
      error.value = '数据端版本较旧，还不支持按首充日期查，请先更新数据端'
      return
    }
    result.value = res.data
    scrollToTop()
    resultDesc.value = [
      `${DATE_FIELD_LABEL[dateField.value]} ${regStart.value} ~ ${regEnd.value}`,
      sourceDesc(),
      { all: '充没充值都要', yes: '只看首充过的', no: '只看没充过值的' }[deposit.value],
      inactiveDays.value > 0 ? `最近 ${inactiveDays.value} 天没充提` : '不限活跃',
    ].join('　｜　')
  } catch (e: any) {
    error.value = String(e?.message || e)
  } finally {
    loading.value = false
  }
}

// 换日期：来源人数要重算，旧结果作废
// 页面上的日期变了，这里跟着变；也可以单独改
watch(
  () => [props.startDate, props.endDate],
  () => {
    regStart.value = props.startDate
    regEnd.value = props.endDate
  }
)
// 换日期 / 站点：来源人数要重算，旧结果作废
watch(
  () => [regStart.value, regEnd.value, dateField.value, props.siteId],
  () => {
    if (!isDate(regStart.value) || !isDate(regEnd.value) || regStart.value > regEnd.value) return
    result.value = null
    void loadOptions()
  },
  { immediate: true }
)

/** 按没活跃天数从少到多（同天数按最后充提时间从近到远），从没充提的放最后；表格、复制、导出都按这个顺序 */
const members = computed(() =>
  (result.value?.members ?? [])
    .filter((m) => {
      if (!surplusOn.value) return true
      const r = surplusRate(m)
      if (r === null) return false
      if (surplusMin.value !== '' && r * 100 < surplusMin.value) return false
      if (surplusMax.value !== '' && r * 100 > surplusMax.value) return false
      return true
    })
    .sort((a, b) => {
    if (a.inactiveDays === null || b.inactiveDays === null) return (a.inactiveDays === null ? 1 : 0) - (b.inactiveDays === null ? 1 : 0)
    return a.inactiveDays - b.inactiveDays || b.lastActiveTs - a.lastActiveTs
  })
)
const ROW_HEIGHT = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(members, ROW_HEIGHT)

const round2 = (v: number) => Math.round(v * 100) / 100
/** 每次平均充值 = 累计充值 ÷ 充值次数 */
const perRecharge = (m: SourceMember) => (m.rechargeCount > 0 ? round2(m.totalRecharge / m.rechargeCount) : null)

/**
 * 汇总：合计 = 当前筛出来的会员加总；平均 = 合计 ÷ 人数
 * - 首充金额只除首充过的人，活跃天数 / 没活跃只除有值的人（从没充提的不算）
 * - 盈余率、每次平均充值按合计相除（整体值），放在平均行
 */
const summary = computed(() => {
  const list = members.value
  const sum = (fn: (m: SourceMember) => number) => list.reduce((s, m) => s + fn(m), 0)
  const avgOf = (rows: SourceMember[], fn: (m: SourceMember) => number) => (rows.length ? round2(rows.reduce((s, m) => s + fn(m), 0) / rows.length) : null)
  const total = {
    firstRechargeAmount: sum((m) => m.firstRechargeAmount),
    recharge: sum((m) => m.totalRecharge),
    withdraw: sum((m) => m.totalWithdraw),
    netDiff: sum((m) => m.netDiff),
    rechargeCount: sum((m) => m.rechargeCount),
    withdrawCount: sum((m) => m.withdrawCount),
  }
  const perHead = (v: number) => (list.length ? round2(v / list.length) : 0)
  return {
    count: list.length,
    never: list.filter((m) => !m.lastActiveTs).length,
    total,
    avg: {
      firstRechargeAmount: avgOf(list.filter((m) => m.firstRechargeAmount > 0), (m) => m.firstRechargeAmount),
      recharge: perHead(total.recharge),
      withdraw: perHead(total.withdraw),
      netDiff: perHead(total.netDiff),
      surplusRate: total.recharge > 0 ? total.netDiff / total.recharge : null,
      rechargeCount: perHead(total.rechargeCount),
      perRecharge: total.rechargeCount > 0 ? round2(total.recharge / total.rechargeCount) : null,
      withdrawCount: perHead(total.withdrawCount),
      activeDays: avgOf(list.filter((m) => m.activeDays !== undefined), (m) => m.activeDays ?? 0),
      inactiveDays: avgOf(list.filter((m) => m.inactiveDays !== null), (m) => m.inactiveDays ?? 0),
    },
  }
})
type Summary = typeof summary.value

/** 时间戳按 UTC+7 显示 */
function tsText(ts: number) {
  if (!ts) return ''
  return new Date(ts + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')
}
const rateText = (r: number | null) => (r === null ? '-' : `${(r * 100).toFixed(1)}%`)
const inactiveText = (m: SourceMember) => (m.inactiveDays === null ? '从没充提' : `${m.inactiveDays} 天`)

function copyIds() {
  void navigator.clipboard.writeText(members.value.map((m) => m.userId).join('\n'))
}

type Cell = string | number
/** total / avg：合计行、平均行的值，不填 = 空着 */
const COLUMNS: { label: string; width: number; right?: boolean; value: (m: SourceMember) => Cell; total?: (s: Summary) => Cell; avg?: (s: Summary) => Cell }[] = [
  { label: '会员ID', width: 14, value: (m) => m.userId },
  { label: '账号', width: 16, value: (m) => m.account },
  { label: '注册来源', width: 18, value: (m) => m.source },
  { label: '注册渠道', width: 14, value: (m) => m.registerChannel },
  { label: '注册时间', width: 20, value: (m) => m.registerTime },
  { label: '首充时间', width: 20, value: (m) => m.firstRechargeTime },
  { label: '首充金额', right: true, width: 12, value: (m) => m.firstRechargeAmount, total: (s) => s.total.firstRechargeAmount, avg: (s) => s.avg.firstRechargeAmount ?? '-' },
  { label: '累计充值', right: true, width: 14, value: (m) => m.totalRecharge, total: (s) => s.total.recharge, avg: (s) => s.avg.recharge },
  { label: '累计提现', right: true, width: 14, value: (m) => m.totalWithdraw, total: (s) => s.total.withdraw, avg: (s) => s.avg.withdraw },
  { label: '充提差', right: true, width: 14, value: (m) => m.netDiff, total: (s) => s.total.netDiff, avg: (s) => s.avg.netDiff },
  { label: '盈余率', right: true, width: 10, value: (m) => rateText(surplusRate(m)), avg: (s) => rateText(s.avg.surplusRate) },
  { label: '充值次数', right: true, width: 10, value: (m) => m.rechargeCount, total: (s) => s.total.rechargeCount, avg: (s) => s.avg.rechargeCount },
  { label: '每次平均充值', right: true, width: 14, value: (m) => perRecharge(m) ?? '-', avg: (s) => s.avg.perRecharge ?? '-' },
  { label: '提现次数', right: true, width: 10, value: (m) => m.withdrawCount, total: (s) => s.total.withdrawCount, avg: (s) => s.avg.withdrawCount },
  { label: '活跃天数', right: true, width: 10, value: (m) => m.activeDays ?? '-', avg: (s) => s.avg.activeDays ?? '-' },
  { label: '最后充值', width: 18, value: (m) => tsText(m.lastRechargeTs) },
  { label: '最后提现', width: 18, value: (m) => tsText(m.lastWithdrawTs) },
  { label: '没活跃', right: true, width: 10, value: (m) => inactiveText(m), avg: (s) => (s.avg.inactiveDays === null ? '-' : `${s.avg.inactiveDays} 天`) },
]
/** 合计行、平均行（表格底部、导出都用）；第一列放行名 */
const footRows = computed(() => {
  const s = summary.value
  return [
    { label: `合计（${formatNumberWithCommas(s.count)} 人）`, cells: COLUMNS.map((c) => (c.total ? c.total(s) : '')) },
    { label: '平均', cells: COLUMNS.map((c) => (c.avg ? c.avg(s) : '')) },
  ]
})
const cellText = (v: Cell) => (typeof v === 'number' ? formatNumberWithCommas(v) : v)

function exportExcel() {
  if (!members.value.length) return
  const head: ExcelCellItem[] = COLUMNS.map((c) => ({ value: c.label, isHeader: true }))
  const rows = members.value.map((m) => COLUMNS.map((c) => c.value(m)))
  // 行名用表头样式，数字保持数值格式
  const foot: (Cell | ExcelCellItem)[][] = footRows.value.map((r) => r.cells.map((v, i) => (i === 0 ? { value: r.label, isHeader: true } : v)))
  const widths = COLUMNS.map((c) => c.width)
  const last = getExcelColName(widths.length - 1)
  const title = `注册来源会员名单${props.siteId ? `（${props.siteId}）` : ''}　｜　${resultDesc.value}${surplusOn.value ? `　｜　${surplusDesc.value}` : ''}`
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [{ name: '会员名单', xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, ...rows, ...foot], widths, 1, [`A1:${last}1`], 22, 2) }],
    `注册来源会员名单_${props.siteId || ''}_${now}.xlsx`
  )
}
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>👥 按注册来源查会员 · 会员ID 重复只认第一个，活跃按充值 / 提现算</span>
      <div class="sm-tools">
        <button class="btn-mini" :disabled="!members.length" @click="copyIds">📋 复制会员ID</button>
        <button class="btn-mini" :disabled="!members.length" @click="exportExcel">📥 导出</button>
      </div>
    </div>

    <div class="sm-filters">
      <div class="sm-row">
        <span class="sm-label">日期</span>
        <button class="sm-chip" :class="{ on: dateField === 'register' }" @click="dateField = 'register'">注册日期</button>
        <button class="sm-chip" :class="{ on: dateField === 'first' }" @click="dateField = 'first'">首充日期</button>
        <input v-model="regStart" type="date" class="sm-input" />
        <span class="sm-hint">~</span>
        <input v-model="regEnd" type="date" class="sm-input" />
        <button v-for="p in DATE_PRESETS" :key="p.label" class="sm-chip" @click="applyPreset(p.days)">{{ p.label }}</button>
        <span v-if="dateInvalid" class="sm-hint sm-bad">开始日期不能晚于结束日期</span>
        <span v-else class="sm-hint">默认跟页面上的日期，可单独改；按首充日期时只含首充过的会员；改了来源人数会重新算</span>
      </div>
      <div class="sm-row">
        <span class="sm-label">注册来源</span>
        <input v-model="sourceKeyword" class="sm-input" placeholder="搜索来源" />
        <span class="sm-hint">{{ selected.length ? `已选 ${selected.length} 个` : '不选 = 全部来源' }}</span>
        <button class="btn-mini" :disabled="!shownOptions.length" @click="selectAllShown">{{ sourceKeyword.trim() ? '全选搜到的' : '全选' }}</button>
        <button v-if="selected.length" class="btn-mini" @click="selected = []">清空</button>
      </div>
      <div v-if="optionsError" class="sm-error">{{ optionsError }}</div>
      <div v-else class="sm-chips">
        <button
          v-for="o in shownOptions"
          :key="o.source"
          class="sm-chip"
          :class="{ on: selected.includes(o.source) }"
          @click="toggleSource(o.source)"
        >
          {{ o.source }} <em>{{ formatNumberWithCommas(o.count) }}</em>
        </button>
        <span v-if="!shownOptions.length" class="sm-hint">这个日期范围没有注册的会员</span>
      </div>
      <div class="sm-row">
        <span class="sm-label">充值</span>
        <select v-model="deposit" class="select-input">
          <option value="yes">只看首充过的</option>
          <option value="no">只看没充过值的</option>
          <option value="all">充没充值都要</option>
        </select>
        <span class="sm-label">没活跃</span>
        <button
          v-for="d in INACTIVE_PRESETS"
          :key="d"
          class="sm-chip"
          :class="{ on: inactiveDays === d }"
          @click="inactiveDays = d"
        >
          {{ d === 0 ? '不限' : `${d} 天` }}
        </button>
        <input v-model.number="inactiveDays" type="number" min="0" class="sm-input sm-days" title="自定义天数，0 = 不限" />
        <span class="sm-hint">= 最近 N 天没有成功充值也没有成功提现</span>
        <button class="btn-mini sm-go" :disabled="loading || dateInvalid" @click="runQuery">{{ loading ? '查询中...' : '🔍 查询' }}</button>
      </div>
      <div class="sm-row">
        <span class="sm-label">盈余率</span>
        <input v-model.number="surplusMin" type="number" class="sm-input sm-days" placeholder="不限" />
        <span class="sm-hint">% ~</span>
        <input v-model.number="surplusMax" type="number" class="sm-input sm-days" placeholder="不限" />
        <span class="sm-hint">%　= 充提差 ÷ 累计充值，可填负数（如 -100 ~ 0 = 提得比充得多）；改了马上筛，不用重新查询；没充过值的不参与</span>
        <button v-if="surplusOn" class="btn-mini" @click="(surplusMin = ''), (surplusMax = '')">清空</button>
      </div>
    </div>

    <div v-if="error" class="sm-error">{{ error }}</div>
    <template v-if="result">
      <div class="sm-summary">
        <span class="sm-desc">{{ resultDesc }}<template v-if="surplusOn">　｜　{{ surplusDesc }}</template></span>
        <span>共 <b>{{ formatNumberWithCommas(summary.count) }}</b> 人</span>
        <span v-if="summary.never">其中从没充提 {{ formatNumberWithCommas(summary.never) }}</span>
        <span>累计充值 {{ formatNumberWithCommas(Math.round(summary.total.recharge)) }}</span>
        <span>累计提现 {{ formatNumberWithCommas(Math.round(summary.total.withdraw)) }}</span>
        <span>人均充值 {{ formatNumberWithCommas(summary.avg.recharge) }}</span>
        <span>每次平均充值 {{ summary.avg.perRecharge === null ? '-' : formatNumberWithCommas(summary.avg.perRecharge) }}</span>
        <span v-if="result.duplicates">去掉重复会员ID {{ formatNumberWithCommas(result.duplicates) }} 个</span>
      </div>
      <div ref="containerRef" class="table-wrap sm-list" @scroll="onScroll">
        <table class="data-table sm-table">
          <thead>
            <tr>
              <th>#</th>
              <th v-for="c in COLUMNS" :key="c.label" :class="{ 'text-right': c.right }">{{ c.label }}{{ c.label === '没活跃' ? ' ↑' : '' }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!members.length">
              <td :colspan="COLUMNS.length + 1" class="empty-cell">没有符合条件的会员</td>
            </tr>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td :colspan="COLUMNS.length + 1"></td></tr>
            <tr v-for="{ row: m, index: i } in visibleRows" :key="m.userId" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="text-muted mono">{{ i + 1 }}</td>
              <td class="mono font-bold">{{ m.userId }}</td>
              <td>{{ m.account }}</td>
              <td>{{ m.source }}</td>
              <td>{{ m.registerChannel || '-' }}</td>
              <td class="mono">{{ m.registerTime }}</td>
              <td class="mono">{{ m.firstRechargeTime || '-' }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(m.firstRechargeAmount) }}</td>
              <td class="text-right mono highlight-blue">{{ formatNumberWithCommas(m.totalRecharge) }}</td>
              <td class="text-right mono highlight-amber">{{ formatNumberWithCommas(m.totalWithdraw) }}</td>
              <td class="text-right mono font-bold" :class="m.netDiff >= 0 ? 'text-emerald' : 'text-red'">{{ formatNumberWithCommas(m.netDiff) }}</td>
              <td class="text-right mono">{{ rateText(surplusRate(m)) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(m.rechargeCount) }}</td>
              <td class="text-right mono highlight-blue">{{ cellText(perRecharge(m) ?? '-') }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(m.withdrawCount) }}</td>
              <td class="text-right mono" title="有成功充值或提现的天数">{{ m.activeDays ?? '-' }}</td>
              <td class="mono">{{ tsText(m.lastRechargeTs) || '-' }}</td>
              <td class="mono">{{ tsText(m.lastWithdrawTs) || '-' }}</td>
              <td class="text-right mono" :class="{ 'text-muted': m.inactiveDays === null }">{{ inactiveText(m) }}</td>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td :colspan="COLUMNS.length + 1"></td></tr>
          </tbody>
          <tfoot v-if="members.length">
            <tr v-for="r in footRows" :key="r.label">
              <td class="sm-foot-label" :colspan="2">{{ r.label }}</td>
              <td v-for="(v, i) in r.cells.slice(1)" :key="i" class="mono" :class="{ 'text-right': COLUMNS[i + 1].right }">{{ cellText(v) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </template>
    <div v-else-if="!error" class="panel-note">选好来源和条件后点「查询」。</div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.sm-tools {
  display: flex;
  gap: 6px;
}
.sm-filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.sm-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sm-label {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  margin-right: 2px;
}
.sm-label:not(:first-child) {
  margin-left: 10px;
}
.sm-hint {
  font-size: 11.5px;
  color: #64748b;
}
.sm-bad {
  color: #dc2626;
}
.sm-input {
  height: 28px;
  padding: 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12px;
}
.sm-days {
  width: 64px;
}
.sm-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 96px;
  overflow-y: auto;
}
.sm-chip {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 999px;
  cursor: pointer;
}
.sm-chip em {
  font-style: normal;
  color: #94a3b8;
  margin-left: 2px;
}
.sm-chip.on {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
.sm-go {
  margin-left: auto;
}
.sm-error {
  margin: 8px 14px;
  font-size: 12px;
  color: #dc2626;
}
.sm-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  padding: 8px 14px;
  font-size: 12px;
  color: #334155;
}
.sm-desc {
  color: #64748b;
  flex-basis: 100%;
}
.sm-list {
  max-height: 520px;
  overflow: auto;
}
.sm-table td,
.sm-table th {
  white-space: nowrap;
}
/* 合计 / 平均固定在表格底部 */
.sm-table tfoot tr {
  height: 32px;
}
.sm-table tfoot td {
  position: sticky;
  background: #f0fdf4;
  font-weight: 700;
  color: #0f172a;
  z-index: 1;
}
.sm-table tfoot tr:first-child td {
  bottom: 32px;
  box-shadow: inset 0 2px 0 #86efac;
}
.sm-table tfoot tr:last-child td {
  bottom: 0;
}
.sm-foot-label {
  color: #059669;
}
</style>
