<script setup lang="ts">
/**
 * 首充用户赢钱跑路（放在「按注册来源查会员」下面）
 * - 首充日期在范围内的会员（会员ID 重复只认第一个），注册来源可多选对比，第一行固定是全部来源合计
 * - 赢钱 = 累计提现 ≥ 累计充值（打平也算，要提过现）
 * - 没回来 = 赢钱的人里，从「回访日」0 点（UTC+7）起没有成功充值也没有成功提现；回访日默认今天
 * - 复用 sourceMembers 查询（dateField = first, deposit = yes），数据端不用改
 */
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'

interface Member {
  userId: string
  source: string
  totalRecharge: number
  totalWithdraw: number
  lastActiveTs: number
}
interface StatRow {
  source: string
  first: number
  win: number
  gone: number
}

const props = defineProps<{
  startDate: string
  endDate: string
  siteId?: string
  query: (input: { menu: 'sourceMembers'; startDate: string; endDate: string; filters: Record<string, any> }) => Promise<any>
}>()

const isDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d)
const utc7Date = (offsetDays: number) => new Date(Date.now() + 7 * 3600_000 + offsetDays * 86400000).toISOString().slice(0, 10)
const DATE_PRESETS = [
  { label: '昨天', from: -1, to: -1 },
  { label: '今天', from: 0, to: 0 },
  { label: '近7天', from: -6, to: 0 },
  { label: '近30天', from: -29, to: 0 },
]

/** 首充日期：默认跟页面上的日期范围，可单独改（UTC+7） */
const firstStart = ref(props.startDate)
const firstEnd = ref(props.endDate)
/** 回访日：从这天 0 点起没充提 = 没回来 */
const backDate = ref(utc7Date(0))
const dateInvalid = computed(() => !isDate(firstStart.value) || !isDate(firstEnd.value) || firstStart.value > firstEnd.value || !isDate(backDate.value))
function applyPreset(p: { from: number; to: number }) {
  firstStart.value = utc7Date(p.from)
  firstEnd.value = utc7Date(p.to)
}
const backLabel = computed(() => (backDate.value === utc7Date(0) ? '今日' : `${backDate.value.slice(5)} 起`))

const options = ref<{ source: string; count: number }[]>([])
const optionsError = ref('')
const selected = ref<string[]>([])
const sourceKeyword = ref('')
const shownOptions = computed(() => {
  const kw = sourceKeyword.value.trim().toLowerCase()
  return kw ? options.value.filter((o) => o.source.toLowerCase().includes(kw)) : options.value
})
function toggleSource(s: string) {
  selected.value = selected.value.includes(s) ? selected.value.filter((x) => x !== s) : [...selected.value, s]
}

const loading = ref(false)
const error = ref('')
const members = ref<Member[] | null>(null)
/** 结果对应的条件（改了筛选没点查询也不会看错） */
const resultDesc = ref('')
const resultBackDate = ref('')
const resultBackLabel = ref('')
const resultSources = ref<string[]>([])

async function loadOptions() {
  optionsError.value = ''
  try {
    const res = await props.query({ menu: 'sourceMembers', startDate: firstStart.value, endDate: firstEnd.value, filters: { optionsOnly: true, dateField: 'first' } })
    if (!res?.ok) {
      optionsError.value = res?.error || '查询失败'
      return
    }
    if (!Array.isArray(res.data?.sourceOptions) || res.data.dateField !== 'first') {
      optionsError.value = '数据端版本较旧，还不支持按首充日期查，请先更新数据端'
      options.value = []
      return
    }
    options.value = res.data.sourceOptions
  } catch (e: any) {
    optionsError.value = String(e?.message || e)
  }
}

async function runQuery() {
  loading.value = true
  error.value = ''
  try {
    // 来源不在这里筛：要算全部来源合计，分来源在前端拆
    const filters = { sources: [], deposit: 'yes', inactiveDays: 0, dateField: 'first' }
    const res = await props.query({ menu: 'sourceMembers', startDate: firstStart.value, endDate: firstEnd.value, filters })
    if (!res?.ok) {
      error.value = res?.error || '查询失败'
      return
    }
    if (!Array.isArray(res.data?.members) || res.data.dateField !== 'first') {
      error.value = '数据端版本较旧，还不支持按首充日期查，请先更新数据端'
      return
    }
    members.value = res.data.members
    resultBackDate.value = backDate.value
    resultBackLabel.value = backLabel.value
    resultSources.value = [...selected.value]
    const range = firstStart.value === firstEnd.value ? firstStart.value : `${firstStart.value} ~ ${firstEnd.value}`
    resultDesc.value = `首充 ${range}　｜　回访日 ${backDate.value}`
  } catch (e: any) {
    error.value = String(e?.message || e)
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.startDate, props.endDate],
  () => {
    firstStart.value = props.startDate
    firstEnd.value = props.endDate
  }
)
// 换首充日期 / 站点：来源人数要重算，旧结果作废
watch(
  () => [firstStart.value, firstEnd.value, props.siteId],
  () => {
    if (!isDate(firstStart.value) || !isDate(firstEnd.value) || firstStart.value > firstEnd.value) return
    members.value = null
    void loadOptions()
  },
  { immediate: true }
)

const isWin = (m: Member) => m.totalWithdraw > 0 && m.totalWithdraw >= m.totalRecharge

/** 第一行全部来源合计；选了来源就列选的，没选就列全部来源（按首充人数从多到少） */
const rows = computed<StatRow[]>(() => {
  const list = members.value
  if (!list) return []
  const backTs = Date.parse(`${resultBackDate.value}T00:00:00+07:00`)
  const map = new Map<string, StatRow>()
  const total: StatRow = { source: '全部来源', first: 0, win: 0, gone: 0 }
  for (const m of list) {
    let r = map.get(m.source)
    if (!r) map.set(m.source, (r = { source: m.source, first: 0, win: 0, gone: 0 }))
    const win = isWin(m)
    const gone = win && !(m.lastActiveTs >= backTs)
    for (const x of [total, r]) {
      x.first++
      if (win) x.win++
      if (gone) x.gone++
    }
  }
  const picked = resultSources.value.length
    ? resultSources.value.map((s) => map.get(s) ?? { source: s, first: 0, win: 0, gone: 0 })
    : [...map.values()].sort((a, b) => b.first - a.first)
  return [total, ...picked]
})

const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-')

/** 复制成「首充用户：845 / FB来源：557 …」这种格式，选了几个来源就带几个 */
function copyText() {
  if (!rows.value.length) return
  const [total, ...srcs] = rows.value
  const head = resultDesc.value.split('　｜　')[0].replace('首充 ', '') + '：'
  const lines = [head, `首充用户：${total.first}`]
  for (const s of srcs) lines.push(`${s.source}来源：${s.first}`)
  lines.push(`总赢钱用户：${total.win}`)
  for (const s of srcs) lines.push(`${s.source}赢钱用户：${s.win}`)
  lines.push(`总${resultBackLabel.value}没回来：${total.gone}`)
  for (const s of srcs) lines.push(`${s.source}${resultBackLabel.value}没回来：${s.gone}`)
  void navigator.clipboard.writeText(lines.join('\n'))
}
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>🏃 首充用户赢钱跑路 · 赢钱 = 提现 ≥ 充值，没回来 = 回访日起没充提</span>
      <div class="wr-tools">
        <button class="btn-mini" :disabled="!rows.length" @click="copyText">📋 复制文本</button>
      </div>
    </div>

    <div class="wr-filters">
      <div class="wr-row">
        <span class="wr-label">首充日期</span>
        <input v-model="firstStart" type="date" class="wr-input" />
        <span class="wr-hint">~</span>
        <input v-model="firstEnd" type="date" class="wr-input" />
        <button v-for="p in DATE_PRESETS" :key="p.label" class="wr-chip" @click="applyPreset(p)">{{ p.label }}</button>
        <span class="wr-label">回访日</span>
        <input v-model="backDate" type="date" class="wr-input" />
        <button class="wr-chip" :class="{ on: backDate === utc7Date(0) }" @click="backDate = utc7Date(0)">今天</button>
        <span v-if="dateInvalid" class="wr-hint wr-bad">日期不对：开始不能晚于结束</span>
        <button class="btn-mini wr-go" :disabled="loading || dateInvalid" @click="runQuery">{{ loading ? '查询中...' : '🔍 查询' }}</button>
      </div>
      <div class="wr-row">
        <span class="wr-label">对比来源</span>
        <input v-model="sourceKeyword" class="wr-input" placeholder="搜索来源" />
        <span class="wr-hint">{{ selected.length ? `已选 ${selected.length} 个，按选的顺序列` : '不选 = 列出全部来源' }}；改了来源不用重新查询</span>
        <button v-if="selected.length" class="btn-mini" @click="selected = []">清空</button>
      </div>
      <div v-if="optionsError" class="wr-error">{{ optionsError }}</div>
      <div v-else class="wr-chips">
        <button
          v-for="o in shownOptions"
          :key="o.source"
          class="wr-chip"
          :class="{ on: selected.includes(o.source) }"
          @click="toggleSource(o.source)"
        >
          {{ o.source }} <em>{{ formatNumberWithCommas(o.count) }}</em>
        </button>
        <span v-if="!shownOptions.length" class="wr-hint">这个首充日期范围没有会员</span>
      </div>
    </div>

    <div v-if="error" class="wr-error">{{ error }}</div>
    <template v-if="members">
      <div class="wr-summary">{{ resultDesc }}</div>
      <div class="table-wrap">
        <table class="data-table wr-table">
          <thead>
            <tr>
              <th>注册来源</th>
              <th class="text-right">首充用户</th>
              <th class="text-right">占比</th>
              <th class="text-right">赢钱用户</th>
              <th class="text-right">赢钱率</th>
              <th class="text-right">{{ resultBackLabel }}没回来</th>
              <th class="text-right" title="没回来 ÷ 赢钱用户">跑路率</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in rows" :key="r.source" :class="{ 'wr-total': i === 0 }">
              <td :class="{ 'font-bold': i === 0 }">{{ r.source }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.first) }}</td>
              <td class="text-right mono text-muted">{{ pct(r.first, rows[0].first) }}</td>
              <td class="text-right mono highlight-amber">{{ formatNumberWithCommas(r.win) }}</td>
              <td class="text-right mono">{{ pct(r.win, r.first) }}</td>
              <td class="text-right mono text-red font-bold">{{ formatNumberWithCommas(r.gone) }}</td>
              <td class="text-right mono">{{ pct(r.gone, r.win) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <div v-else-if="!error" class="panel-note">选好首充日期后点「查询」，来源可以多选对比。</div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.wr-tools {
  display: flex;
  gap: 6px;
}
.wr-filters {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid #e2e8f0;
}
.wr-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.wr-label {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  margin-right: 2px;
}
.wr-label:not(:first-child) {
  margin-left: 10px;
}
.wr-hint {
  font-size: 11.5px;
  color: #64748b;
}
.wr-bad {
  color: #dc2626;
}
.wr-input {
  height: 28px;
  padding: 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12px;
}
.wr-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 96px;
  overflow-y: auto;
}
.wr-chip {
  border: 1px solid #cbd5e1;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 999px;
  cursor: pointer;
}
.wr-chip em {
  font-style: normal;
  color: #94a3b8;
  margin-left: 2px;
}
.wr-chip.on {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
.wr-go {
  margin-left: auto;
}
.wr-error {
  margin: 8px 14px;
  font-size: 12px;
  color: #dc2626;
}
.wr-summary {
  padding: 8px 14px;
  font-size: 12px;
  color: #64748b;
}
.wr-table td,
.wr-table th {
  white-space: nowrap;
}
.wr-total td {
  background: #f8fafc;
}
</style>
