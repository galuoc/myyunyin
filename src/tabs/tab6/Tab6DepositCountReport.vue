<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'

/**
 * 存款统计：范围内每天首充、2存…10存各多少人（第几存按会员全部时间的成功充值先后），可按注册渠道筛选，下面按渠道汇总
 */

interface SeqRow {
  d: string
  ch: string
  seq: number
  /** 1 = 这个会员的首充也在同一天；老数据端没有这个字段 */
  same?: number
  users: number
  amount: number
}
interface PayerRow {
  d: string
  ch: string
  users: number
  amount: number
}

const props = defineProps<{
  data: any
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

const SEQS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const seqLabel = (n: number) => (n === 1 ? '首充' : `${n}存`)

const report = computed<{ startDate: string; endDate: string; rows: SeqRow[]; payers: PayerRow[] } | null>(() =>
  Array.isArray(props.data?.rows) && Array.isArray(props.data?.payers) ? props.data : null
)

/** 选中的渠道，空 = 全部 */
const channels = ref<string[]>([])
const metric = ref<'users' | 'amount'>('users')
/** 勾上：2存起只算首充也在同一天的会员 */
const sameDayOnly = ref(false)
/** 数据端是否带了 same 字段（老版本没有，勾选不可用） */
const hasSameField = computed(() => !!report.value?.rows.some((r) => r.same !== undefined))
const sameOn = computed(() => sameDayOnly.value && hasSameField.value)
const chSet = computed(() => new Set(channels.value))
const chOk = (ch: string) => !channels.value.length || chSet.value.has(ch)
/** 这条记录要不要算：勾了只看当天首充时，2存起只算 same = 1 的 */
const rowOk = (s: SeqRow) => s.seq === 1 || !sameOn.value || s.same === 1
const channelLabel = computed(() => (channels.value.length ? channels.value.join('、') : '全部'))
watch(report, () => {
  const has = new Set(channelSummary.value.map((c) => c.ch))
  channels.value = channels.value.filter((ch) => has.has(ch))
})

const chOpen = ref(false)
const chBox = ref<HTMLElement | null>(null)
function onDocClick(e: MouseEvent) {
  if (chOpen.value && chBox.value && !chBox.value.contains(e.target as Node)) chOpen.value = false
}
onMounted(() => document.addEventListener('mousedown', onDocClick))
onUnmounted(() => document.removeEventListener('mousedown', onDocClick))

/** 范围内每一天（没人充值的日子也列出来） */
const dates = computed(() => {
  const r = report.value
  if (!r) return []
  const out: string[] = []
  for (let t = Date.parse(`${r.startDate}T00:00:00Z`), end = Date.parse(`${r.endDate}T00:00:00Z`); t <= end; t += 86400_000) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
})

interface Cell {
  users: number
  amount: number
}
const emptyCells = () => SEQS.map(() => ({ users: 0, amount: 0 }))

/** 每天一行：充值人数 / 金额 + 首充…10存（按选的渠道） */
const dayRows = computed(() => {
  const r = report.value
  if (!r) return []
  const map = new Map<string, { payers: Cell; seq: Cell[] }>()
  for (const d of dates.value) map.set(d, { payers: { users: 0, amount: 0 }, seq: emptyCells() })
  for (const p of r.payers) {
    if (!chOk(p.ch)) continue
    const row = map.get(p.d)
    if (!row) continue
    row.payers.users += p.users
    row.payers.amount += p.amount
  }
  for (const s of r.rows) {
    if (!chOk(s.ch) || !rowOk(s)) continue
    const cell = map.get(s.d)?.seq[s.seq - 1]
    if (!cell) continue
    cell.users += s.users
    cell.amount += s.amount
  }
  return dates.value.map((d) => ({ d, ...map.get(d)! }))
})

const total = computed(() => {
  const t = { payers: { users: 0, amount: 0 }, seq: emptyCells() }
  for (const r of dayRows.value) {
    t.payers.users += r.payers.users
    t.payers.amount += r.payers.amount
    r.seq.forEach((c, i) => {
      t.seq[i].users += c.users
      t.seq[i].amount += c.amount
    })
  }
  return t
})

/** 按渠道汇总（不受上面的渠道筛选影响），首充多的在前 */
const channelSummary = computed(() => {
  const r = report.value
  if (!r) return []
  const map = new Map<string, Cell[]>()
  for (const s of r.rows) {
    if (!rowOk(s)) continue
    const cells = map.get(s.ch) ?? emptyCells()
    cells[s.seq - 1].users += s.users
    cells[s.seq - 1].amount += s.amount
    map.set(s.ch, cells)
  }
  const payerMap = new Map<string, Cell>()
  for (const p of r.payers) {
    const c = payerMap.get(p.ch) ?? { users: 0, amount: 0 }
    c.users += p.users
    c.amount += p.amount
    payerMap.set(p.ch, c)
  }
  return [...new Set([...map.keys(), ...payerMap.keys()])]
    .map((ch) => ({ ch, payers: payerMap.get(ch) ?? { users: 0, amount: 0 }, seq: map.get(ch) ?? emptyCells() }))
    .sort((a, b) => b.seq[0].users - a.seq[0].users || b.payers.amount - a.payers.amount)
})

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const show = (c: Cell) => (metric.value === 'users' ? formatNumberWithCommas(c.users) : money(c.amount))
const cellTitle = (c: Cell, label: string) => `${label}：${formatNumberWithCommas(c.users)} 人，${money(c.amount)}`
/** 2存起每格后面的小括号：占这一行首充的百分比（人数模式按人数，金额模式按金额） */
const ofFirst = (c: Cell, first: Cell) => {
  const base = metric.value === 'users' ? first.users : first.amount
  const v = metric.value === 'users' ? c.users : c.amount
  return base > 0 && v > 0 ? `(${((v / base) * 100).toFixed(1)}%)` : ''
}
/** 点汇总表一行：加入 / 移出选中的渠道 */
const pick = (ch: string) => {
  channels.value = chSet.value.has(ch) ? channels.value.filter((x) => x !== ch) : [...channels.value, ch]
}

function exportExcel() {
  if (!report.value) return
  const range = `${props.startDate} ~ ${props.endDate}`
  const site = props.siteId ? `（${props.siteId}）` : ''
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  const heads = ['充值人数', '充值金额', ...SEQS.map(seqLabel)]
  const lastCol = String.fromCharCode(65 + heads.length)
  const toRow = (first: string, payers: Cell, seq: Cell[]) => [first, payers.users, payers.amount, ...seq.map((c) => c.users)]
  const dayTitle = `存款统计（人数）${site}　｜　${range}　｜　渠道：${channelLabel.value}${sameOn.value ? '　｜　2存起只算当天首充的人' : ''}`
  const head: ExcelCellItem[] = ['日期', ...heads].map((v) => ({ value: v, isHeader: true }))
  const dayBody = [
    ...dayRows.value.map((r) => toRow(r.d, r.payers, r.seq)),
    [{ value: '合计', isHeader: true }, ...toRow('', total.value.payers, total.value.seq).slice(1)],
  ]
  const amtTitle = `存款统计（金额）${site}　｜　${range}　｜　渠道：${channelLabel.value}${sameOn.value ? '　｜　2存起只算当天首充的人' : ''}`
  const amtBody = [
    ...dayRows.value.map((r) => [r.d, r.payers.users, r.payers.amount, ...r.seq.map((c) => c.amount)]),
    [{ value: '合计', isHeader: true }, total.value.payers.users, total.value.payers.amount, ...total.value.seq.map((c) => c.amount)],
  ]
  const chTitle = `存款统计 · 按渠道（人数）${site}　｜　${range}`
  const chHead: ExcelCellItem[] = ['注册渠道', ...heads].map((v) => ({ value: v, isHeader: true }))
  const chBody = channelSummary.value.map((c) => toRow(c.ch, c.payers, c.seq))
  const widths = [14, 12, 16, ...SEQS.map(() => 10)]
  triggerMultiSheetXlsxDownload(
    [
      { name: '每天人数', xml: buildWorksheetXml([[{ value: dayTitle, isHeader: true }], head, ...dayBody], widths, 1, [`A1:${lastCol}1`], 22, 2) },
      { name: '每天金额', xml: buildWorksheetXml([[{ value: amtTitle, isHeader: true }], head, ...amtBody], [14, 12, 16, ...SEQS.map(() => 14)], 1, [`A1:${lastCol}1`], 22, 2) },
      { name: '按渠道', xml: buildWorksheetXml([[{ value: chTitle, isHeader: true }], chHead, ...chBody], [20, 12, 16, ...SEQS.map(() => 10)], 1, [`A1:${lastCol}1`], 22, 2) },
    ],
    `存款统计_${props.siteId || ''}_${now}.xlsx`
  )
}
</script>

<template>
  <div class="dc-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>🧮 存款统计 · 每天第几笔存款各多少人（第几存按会员全部时间的成功充值先后）</span>
        <div class="dc-tools">
          <span class="dc-label">渠道</span>
          <div ref="chBox" class="dc-ch">
            <button class="select-input dc-ch-btn" :title="channelLabel" @click="chOpen = !chOpen">
              {{ channels.length ? (channels.length === 1 ? channels[0] : `已选 ${channels.length} 个渠道`) : '全部渠道' }} ▾
            </button>
            <div v-if="chOpen" class="dc-ch-pop">
              <label class="dc-ch-item dc-ch-all">
                <input type="checkbox" :checked="!channels.length" @change="channels = []" />
                全部渠道
              </label>
              <label v-for="c in channelSummary" :key="c.ch" class="dc-ch-item">
                <input type="checkbox" :checked="chSet.has(c.ch)" @change="pick(c.ch)" />
                <span class="dc-ch-name">{{ c.ch }}</span>
                <span class="dc-ch-n">首充 {{ c.seq[0].users }}</span>
              </label>
            </div>
          </div>
          <label class="dc-same" :title="hasSameField ? '勾上：2存、3存…只算首充也在这一天的会员（当天首充后又复充）；不勾：所有会员' : '数据端版本太旧，没有这个数据，需先升级数据端'">
            <input v-model="sameDayOnly" type="checkbox" :disabled="!hasSameField" />
            2存起只看当天首充的人
          </label>
          <button class="btn-mini" :class="{ 'dc-on': metric === 'users' }" @click="metric = 'users'">人数</button>
          <button class="btn-mini" :class="{ 'dc-on': metric === 'amount' }" @click="metric = 'amount'">金额</button>
          <button class="btn-mini" :disabled="!report" @click="exportExcel">📥 导出</button>
        </div>
      </div>
      <div v-if="!report" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
      <div v-else class="table-wrap dc-list">
        <table class="data-table dc-table">
          <thead>
            <tr>
              <th>日期</th>
              <th class="text-right" title="当天有成功充值的会员数（去重）">充值人数</th>
              <th class="text-right">充值金额</th>
              <th v-for="n in SEQS" :key="n" class="text-right" :class="{ 'dc-first': n === 1 }">{{ seqLabel(n) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in dayRows" :key="r.d">
              <td class="mono">{{ r.d }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.payers.users) }}</td>
              <td class="text-right mono">{{ money(r.payers.amount) }}</td>
              <template v-for="(c, i) in r.seq" :key="i">
                <td class="text-right mono" :class="{ 'dc-first': i === 0, 'dc-zero': !c.users }" :title="cellTitle(c, seqLabel(i + 1))">{{ show(c) }}<span v-if="i > 0" class="dc-pct">{{ ofFirst(c, r.seq[0]) }}</span></td>
              </template>
            </tr>
          </tbody>
          <tfoot>
            <tr class="dc-total">
              <td>合计</td>
              <td class="text-right mono" title="每天充值人数相加（同一个人不同天会重复算）">{{ formatNumberWithCommas(total.payers.users) }}</td>
              <td class="text-right mono">{{ money(total.payers.amount) }}</td>
              <template v-for="(c, i) in total.seq" :key="i">
                <td class="text-right mono" :class="{ 'dc-first': i === 0 }" :title="cellTitle(c, seqLabel(i + 1))">{{ show(c) }}<span v-if="i > 0" class="dc-pct">{{ ofFirst(c, total.seq[0]) }}</span></td>
              </template>
            </tr>
          </tfoot>
        </table>
      </div>
      <div class="panel-note">
        首充 = 当天充了这辈子第 1 笔，2存 = 第 2 笔…；2存起括号里是占同一行首充的百分比（切到金额时按金额算）；勾「2存起只看当天首充的人」= 2存、3存…只算这一天首充、当天又复充的会员；同一天连续充了第 2、3 笔的会员，2存、3存各算一次。本机订单没同步全的老会员，用会员表的累计充值次数补上前面缺的笔数。渠道 = 注册渠道，已排除测试会员。
      </div>
    </div>

    <div v-if="report" class="panel-card">
      <div class="panel-header">
        <span>📊 按渠道汇总 · 点一行加入 / 移出上面的渠道筛选（可多选）</span>
      </div>
      <div class="table-wrap dc-list">
        <table class="data-table dc-table">
          <thead>
            <tr>
              <th>注册渠道</th>
              <th class="text-right" title="每天充值人数相加">充值人数</th>
              <th class="text-right">充值金额</th>
              <th v-for="n in SEQS" :key="n" class="text-right" :class="{ 'dc-first': n === 1 }">{{ seqLabel(n) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in channelSummary" :key="c.ch" class="dc-click" :class="{ picked: chSet.has(c.ch) }" @click="pick(c.ch)">
              <td class="font-bold">{{ c.ch }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(c.payers.users) }}</td>
              <td class="text-right mono">{{ money(c.payers.amount) }}</td>
              <template v-for="(s, i) in c.seq" :key="i">
                <td class="text-right mono" :class="{ 'dc-first': i === 0, 'dc-zero': !s.users }" :title="cellTitle(s, seqLabel(i + 1))">{{ show(s) }}<span v-if="i > 0" class="dc-pct">{{ ofFirst(s, c.seq[0]) }}</span></td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.dc-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.dc-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dc-ch {
  position: relative;
}
.dc-ch-btn {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  text-align: left;
}
.dc-ch-pop {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 30;
  min-width: 240px;
  max-height: 360px;
  overflow: auto;
  padding: 6px;
  background: #fff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.15);
}
.dc-ch-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 4px;
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
}
.dc-ch-item:hover {
  background: #f1f5f9;
}
.dc-ch-all {
  border-bottom: 1px solid #e2e8f0;
  margin-bottom: 4px;
  font-weight: 600;
}
.dc-ch-name {
  flex: 1;
}
.dc-ch-n {
  color: #94a3b8;
  font-size: 11.5px;
}
.dc-same {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  color: #334155;
  cursor: pointer;
  white-space: nowrap;
}
.dc-label {
  font-size: 12.5px;
  color: #64748b;
}
.dc-on {
  background: #1e3a8a;
  border-color: #1e3a8a;
  color: #fff;
}
.empty-box {
  padding: 40px 16px;
  text-align: center;
  color: #64748b;
}
.dc-list {
  max-height: max(420px, calc(100vh - 320px));
  overflow: auto;
}
.dc-table td,
.dc-table th {
  white-space: nowrap;
}
.dc-first {
  background: #eff6ff;
  font-weight: 600;
}
.dc-pct {
  margin-left: 3px;
  font-size: 11px;
  font-weight: 400;
  color: #94a3b8;
}
.dc-zero {
  color: #cbd5e1;
}
.dc-total td {
  position: sticky;
  bottom: 0;
  background: #f1f5f9;
  font-weight: 700;
}
.dc-total td.dc-first {
  background: #dbeafe;
}
.dc-click {
  cursor: pointer;
}
.dc-click:hover td {
  background: #f8fafc;
}
.dc-click.picked td {
  background: #fef3c7;
}
.panel-note {
  padding: 8px 16px 12px;
  font-size: 12px;
  color: #64748b;
}
</style>
