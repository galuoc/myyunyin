<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, getExcelColName, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'

/**
 * 提现通道：日期范围内每笔成功提现，按通道分列（表头 = 通道名，下面一格一笔金额，按时间先后），可导出
 */

interface WithdrawRow {
  channel: string
  amount: number
  time: string
  account: string
  orderNo: string
  /** 后台 financeAuditWithdrawType：1 自动转账、2 手动、0 没记到（旧数据端或加这列之前同步的单） */
  transferType?: number
}

const props = defineProps<{
  data: any
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

const allRows = computed<WithdrawRow[] | null>(() => (Array.isArray(props.data?.rows) ? props.data.rows : null))

/** 转账方式筛选：all / 1 自动转账 / 2 手动 / 0 未记录 */
type TransferFilter = 'all' | 1 | 2 | 0
const TRANSFER_TEXT: Record<number, string> = { 1: '自动转账', 2: '手动转账', 0: '未记录' }
const transferText = (r: WithdrawRow) => TRANSFER_TEXT[r.transferType ?? 0]
const transfer = ref<TransferFilter>('all')
const transferCounts = computed(() => {
  const n: Record<number, number> = { 0: 0, 1: 0, 2: 0 }
  for (const r of allRows.value ?? []) n[r.transferType ?? 0]++
  return n
})
const list = computed<WithdrawRow[] | null>(() =>
  allRows.value && transfer.value !== 'all' ? allRows.value.filter((r) => (r.transferType ?? 0) === transfer.value) : allRows.value
)
const transferLabel = computed(() => (transfer.value === 'all' ? '' : `　｜　${TRANSFER_TEXT[transfer.value]}`))

/** 每个通道一列，金额多的通道在前 */
const channels = computed(() => {
  const map = new Map<string, WithdrawRow[]>()
  for (const r of list.value ?? []) {
    const arr = map.get(r.channel) ?? []
    arr.push(r)
    map.set(r.channel, arr)
  }
  return [...map.entries()]
    .map(([name, rows]) => ({ name, rows, total: rows.reduce((s, r) => s + r.amount, 0), ...splitByTransfer(rows) }))
    .sort((a, b) => b.total - a.total)
})
const grandTotal = computed(() => channels.value.reduce((s, c) => s + c.total, 0))
const grandCount = computed(() => list.value?.length ?? 0)

/** 自动 / 手动出款的笔数和金额 */
function splitByTransfer(rows: WithdrawRow[]) {
  const out = { autoCount: 0, autoTotal: 0, manualCount: 0, manualTotal: 0 }
  for (const r of rows) {
    if (r.transferType === 1) {
      out.autoCount++
      out.autoTotal += r.amount
    } else if (r.transferType === 2) {
      out.manualCount++
      out.manualTotal += r.amount
    }
  }
  return out
}
const grandSplit = computed(() => splitByTransfer(list.value ?? []))
const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '-')
const isManual = (r?: WithdrawRow) => r?.transferType === 2
/** 「转账方式」列的颜色：自动蓝、手动橙、未记录灰 */
const TYPE_CLASS: Record<number, string> = { 1: 'wc-type-auto', 2: 'wc-type-manual', 0: 'wc-type-none' }
const typeClass = (r?: WithdrawRow) => (r ? TYPE_CLASS[r.transferType ?? 0] ?? TYPE_CLASS[0] : '')

/** 第 i 行 = 各通道的第 i 笔 */
const lines = computed(() => {
  const n = Math.max(0, ...channels.value.map((c) => c.rows.length))
  return Array.from({ length: n }, (_, i) => i)
})

const ROW_HEIGHT = 30
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(lines, ROW_HEIGHT)

const money = (v: number) => formatNumberWithCommas(Number(v.toFixed(2)))
const cellTitle = (r?: WithdrawRow) => (r ? `${r.time}　${transferText(r)}${r.orderNo ? `　订单 ${r.orderNo}` : ''}` : '')

/** 每个通道一种颜色（页面和导出一致）：表头深色 + 格子浅色；Excel 样式号见 tab3/utils/excelExport.ts 的 cellXfs */
const PALETTE = [
  { head: '#1e3a8a', tint: '#eff6ff', xHead: 28, xText: 15, xNum: 16 },
  { head: '#065f46', tint: '#f0fdfa', xHead: 8, xText: 24, xNum: 25 },
  { head: '#c2410c', tint: '#fffbeb', xHead: 29, xText: 21, xNum: 22 },
  { head: '#6d28d9', tint: '#faf5ff', xHead: 30, xText: 18, xNum: 19 },
]
const colorOf = (i: number) => PALETTE[i % PALETTE.length]

function exportExcel() {
  if (!channels.value.length) return
  const chs = channels.value
  const range = `${props.startDate} ~ ${props.endDate}`
  const site = props.siteId ? `（${props.siteId}）` : ''
  const title = `提现通道成功提现明细${site}　｜　${range}${transferLabel.value}　｜　${grandCount.value} 笔，合计 ${money(grandTotal.value)}`
  // 每个通道三列：转账方式 + 账号 + 金额；第 2 行通道名横向合并，第 3 行列名，第 4、5 行笔数 / 合计（合并三列）
  // 第 6、7 行自动 / 手动转账：前两列合并放笔数，第三列放金额
  const col = (ci: number, k: 0 | 1 | 2) => getExcelColName(1 + ci * 3 + k)
  const lastCol = col(chs.length - 1, 2)
  const head: ExcelCellItem[] = [{ value: '#', isHeader: true }]
  const sub: ExcelCellItem[] = [{ value: '', isHeader: true }]
  const countRow: ExcelCellItem[] = [{ value: '笔数', isHeader: true, headerStyleIdx: 14 }]
  const sumRow: ExcelCellItem[] = [{ value: '合计', isHeader: true, headerStyleIdx: 14 }]
  const autoRow: ExcelCellItem[] = [{ value: '自动转账（笔 / 金额）', isHeader: true, headerStyleIdx: 14 }]
  const manualRow: ExcelCellItem[] = [{ value: '手动转账（笔 / 金额）', isHeader: true, headerStyleIdx: 14 }]
  const merges = [`A1:${lastCol}1`, 'A2:A3']
  chs.forEach((c, ci) => {
    const p = colorOf(ci)
    const blank = { value: null, customStyleIdx: p.xNum }
    head.push(
      { value: c.name, isHeader: true, headerStyleIdx: p.xHead },
      { value: '', isHeader: true, headerStyleIdx: p.xHead },
      { value: '', isHeader: true, headerStyleIdx: p.xHead }
    )
    sub.push(
      { value: '转账方式', isHeader: true, headerStyleIdx: p.xHead },
      { value: '账号', isHeader: true, headerStyleIdx: p.xHead },
      { value: '金额', isHeader: true, headerStyleIdx: p.xHead }
    )
    countRow.push({ value: c.rows.length, customStyleIdx: p.xNum }, blank, blank)
    sumRow.push({ value: Number(c.total.toFixed(2)), customStyleIdx: p.xNum }, blank, blank)
    autoRow.push({ value: c.autoCount, customStyleIdx: p.xNum }, blank, { value: Number(c.autoTotal.toFixed(2)), customStyleIdx: p.xNum })
    manualRow.push({ value: c.manualCount, customStyleIdx: p.xNum }, blank, { value: Number(c.manualTotal.toFixed(2)), customStyleIdx: p.xNum })
    for (const r of [2, 4, 5]) merges.push(`${col(ci, 0)}${r}:${col(ci, 2)}${r}`)
    for (const r of [6, 7]) merges.push(`${col(ci, 0)}${r}:${col(ci, 1)}${r}`)
  })
  const body = lines.value.map((i) => {
    const row: (number | ExcelCellItem)[] = [i + 1]
    chs.forEach((c, ci) => {
      const p = colorOf(ci)
      const r = c.rows[i]
      row.push(
        { value: r ? transferText(r) : null, customStyleIdx: p.xText },
        { value: r?.account ?? null, customStyleIdx: p.xText },
        { value: r?.amount ?? null, customStyleIdx: p.xNum }
      )
    })
    return row
  })
  const widths = [20, ...chs.flatMap(() => [11, 20, 16])]
  // 第二张表：逐笔明细，方便核对
  const detailHead = ['#', '通道', '账号', '金额', '转账方式', '时间', '订单号'].map((v) => ({ value: v, isHeader: true }))
  const detail = (list.value ?? []).map((r, i) => [i + 1, r.channel, r.account, r.amount, transferText(r), r.time, r.orderNo])
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [
      // 锁定前 7 行（标题、通道名、列名、笔数、合计、自动、手动）
      { name: '按通道', xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, sub, countRow, sumRow, autoRow, manualRow, ...body], widths, 1, merges, 22, 7) },
      { name: '逐笔明细', xml: buildWorksheetXml([[{ value: title, isHeader: true }], detailHead, ...detail], [8, 18, 20, 16, 12, 20, 26], 1, ['A1:G1'], 22, 2) },
    ],
    `提现通道_${props.siteId || ''}_${now}.xlsx`
  )
}
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>💸 提现通道 · 日期范围内每笔成功提现，按通道分列（按提现时间先后）</span>
      <button class="btn-mini" :disabled="!channels.length" @click="exportExcel">📥 导出</button>
    </div>
    <div v-if="allRows?.length" class="wc-filter">
      <span>转账方式</span>
      <button class="btn-mini" :class="{ 'wc-on': transfer === 'all' }" @click="transfer = 'all'">全部 {{ allRows.length }}</button>
      <button class="btn-mini" :class="{ 'wc-on': transfer === 1 }" @click="transfer = 1">自动转账 {{ transferCounts[1] }}</button>
      <button class="btn-mini" :class="{ 'wc-on': transfer === 2 }" @click="transfer = 2">手动转账 {{ transferCounts[2] }}</button>
      <button v-if="transferCounts[0]" class="btn-mini" :class="{ 'wc-on': transfer === 0 }" title="这些单同步时还没记转账方式（数据端更新前同步的），重新同步那几天就有" @click="transfer = 0">未记录 {{ transferCounts[0] }}</button>
    </div>
    <div v-if="!list" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
    <div v-else-if="!list.length" class="empty-box">{{ allRows?.length ? '这个转账方式没有成功提现' : '这段时间没有成功提现' }}</div>
    <template v-else>
      <div class="wc-summary">
        共 <b>{{ formatNumberWithCommas(grandCount) }}</b> 笔，合计 <b class="mono">{{ money(grandTotal) }}</b>，{{ channels.length }} 个通道；鼠标放在格子上能看时间、订单号
      </div>
      <div class="wc-split">
        <span class="wc-split-item wc-split-auto">
          🤖 自动转账 <b>{{ formatNumberWithCommas(grandSplit.autoCount) }}</b> 笔 · <b class="mono">{{ money(grandSplit.autoTotal) }}</b>
          <em>（金额占 {{ pct(grandSplit.autoTotal, grandTotal) }}）</em>
        </span>
        <span class="wc-split-item wc-split-manual">
          ✋ 手动转账 <b>{{ formatNumberWithCommas(grandSplit.manualCount) }}</b> 笔 · <b class="mono">{{ money(grandSplit.manualTotal) }}</b>
          <em>（金额占 {{ pct(grandSplit.manualTotal, grandTotal) }}）</em>
        </span>
        <span v-if="grandCount - grandSplit.autoCount - grandSplit.manualCount > 0" class="wc-split-item">
          未记录 {{ formatNumberWithCommas(grandCount - grandSplit.autoCount - grandSplit.manualCount) }} 笔
        </span>
      </div>
      <div ref="containerRef" class="table-wrap wc-list" @scroll="onScroll">
        <table class="data-table wc-table">
          <thead>
            <tr>
              <th rowspan="2" class="wc-idx-head">#</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="3" class="wc-ch" :style="{ background: colorOf(ci).head }">{{ c.name }}</th>
            </tr>
            <tr>
              <template v-for="(c, ci) in channels" :key="c.name">
                <th class="wc-ch wc-ch-sub" :style="{ background: colorOf(ci).head }">转账方式</th>
                <th class="wc-ch wc-ch-sub" :style="{ background: colorOf(ci).head }">账号</th>
                <th class="wc-ch wc-ch-sub text-right" :style="{ background: colorOf(ci).head }">金额</th>
              </template>
            </tr>
            <tr class="wc-sum">
              <th>笔数</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="3" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ formatNumberWithCommas(c.rows.length) }}</th>
            </tr>
            <tr class="wc-sum">
              <th>合计</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="3" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ money(c.total) }}</th>
            </tr>
            <tr class="wc-sum wc-sum-auto">
              <th>🤖 自动</th>
              <template v-for="(c, ci) in channels" :key="c.name">
                <th colspan="2" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ formatNumberWithCommas(c.autoCount) }} 笔</th>
                <th class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ money(c.autoTotal) }}</th>
              </template>
            </tr>
            <tr class="wc-sum wc-sum-manual">
              <th>✋ 手动</th>
              <template v-for="(c, ci) in channels" :key="c.name">
                <th colspan="2" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ formatNumberWithCommas(c.manualCount) }} 笔</th>
                <th class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ money(c.manualTotal) }}</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td :colspan="channels.length * 3 + 1"></td></tr>
            <tr v-for="{ index: i } in visibleRows" :key="i" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono wc-idx">{{ i + 1 }}</td>
              <template v-for="(c, ci) in channels" :key="c.name">
                <td class="wc-type" :class="typeClass(c.rows[i])" :style="{ background: colorOf(ci).tint }" :title="cellTitle(c.rows[i])">{{ c.rows[i] ? transferText(c.rows[i]) : '' }}</td>
                <td class="mono wc-acc" :class="{ 'wc-manual': isManual(c.rows[i]) }" :style="{ background: colorOf(ci).tint }" :title="cellTitle(c.rows[i])">{{ c.rows[i]?.account ?? '' }}</td>
                <td class="text-right mono" :class="{ 'wc-manual': isManual(c.rows[i]) }" :style="{ background: colorOf(ci).tint }" :title="cellTitle(c.rows[i])">{{ c.rows[i] ? money(c.rows[i].amount) : '' }}</td>
              </template>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td :colspan="channels.length * 3 + 1"></td></tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.empty-box {
  padding: 40px 16px;
  text-align: center;
  color: #64748b;
}
.wc-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px 0;
  font-size: 12.5px;
  color: #475569;
}
.wc-filter .wc-on {
  background: #1e3a8a;
  border-color: #1e3a8a;
  color: #fff;
}
.wc-summary {
  padding: 8px 16px;
  font-size: 12.5px;
  color: #475569;
}
.wc-list {
  max-height: max(520px, calc(100vh - 260px));
  overflow: auto;
}
.wc-table td,
.wc-table th {
  white-space: nowrap;
}
.wc-table thead th {
  position: sticky;
  z-index: 1;
  height: 30px;
  box-sizing: border-box;
  background: #f8fafc;
}
/* 表头 4 行都固定在顶上：每行 30px 往下排（# 跨前两行） */
.wc-table thead tr:nth-child(1) th {
  top: 0;
}
.wc-table thead tr:nth-child(2) th {
  top: 30px;
}
.wc-table thead tr:nth-child(3) th {
  top: 60px;
}
.wc-table thead tr:nth-child(4) th {
  top: 90px;
}
.wc-table thead tr:nth-child(5) th {
  top: 120px;
}
.wc-table thead tr:nth-child(6) th {
  top: 150px;
}
.wc-sum-auto th {
  color: #1e40af;
  font-weight: 500;
}
.wc-sum-manual th {
  color: #b45309;
  font-weight: 500;
}
.wc-split {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 16px 8px;
  font-size: 12.5px;
  color: #475569;
}
.wc-split-item {
  padding: 3px 10px;
  border-radius: 999px;
  background: #f1f5f9;
}
.wc-split-item em {
  font-style: normal;
  color: #64748b;
}
.wc-split-auto {
  background: #eff6ff;
  color: #1e40af;
}
.wc-split-manual {
  background: #fff7ed;
  color: #b45309;
}
.wc-type {
  font-size: 12px;
  font-weight: 600;
  border-left: 2px solid #fff;
}
.wc-type-auto {
  color: #1d4ed8;
}
.wc-type-manual {
  color: #c2410c;
}
.wc-type-none {
  color: #94a3b8;
}
.wc-manual {
  color: #b45309 !important;
  font-weight: 600;
}
.wc-table thead .wc-idx-head {
  height: 60px;
}
.wc-table thead .wc-ch {
  color: #fff;
  text-align: center;
  border-left: 2px solid #fff;
}
.wc-table thead .wc-ch-sub {
  font-size: 12px;
  font-weight: 500;
  opacity: 0.92;
}
.wc-acc {
  color: #475569;
}
.wc-sum th {
  font-weight: 600;
  color: #334155;
}
.wc-idx {
  color: #94a3b8;
}
</style>
