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
const TRANSFER_TEXT: Record<number, string> = { 1: '自动转账', 2: '手动', 0: '未记录' }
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
    .map(([name, rows]) => ({ name, rows, total: rows.reduce((s, r) => s + r.amount, 0) }))
    .sort((a, b) => b.total - a.total)
})
const grandTotal = computed(() => channels.value.reduce((s, c) => s + c.total, 0))
const grandCount = computed(() => list.value?.length ?? 0)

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
  // 每个通道两列：账号 + 金额；第 2 行通道名横向合并，第 3 行账号 / 金额，第 4、5 行笔数 / 合计（合并两列）
  const col = (ci: number, k: 0 | 1) => getExcelColName(1 + ci * 2 + k)
  const lastCol = col(chs.length - 1, 1)
  const head: ExcelCellItem[] = [{ value: '#', isHeader: true }]
  const sub: ExcelCellItem[] = [{ value: '', isHeader: true }]
  const countRow: ExcelCellItem[] = [{ value: '笔数', isHeader: true, headerStyleIdx: 14 }]
  const sumRow: ExcelCellItem[] = [{ value: '合计', isHeader: true, headerStyleIdx: 14 }]
  const merges = [`A1:${lastCol}1`, 'A2:A3']
  chs.forEach((c, ci) => {
    const p = colorOf(ci)
    head.push({ value: c.name, isHeader: true, headerStyleIdx: p.xHead }, { value: '', isHeader: true, headerStyleIdx: p.xHead })
    sub.push({ value: '账号', isHeader: true, headerStyleIdx: p.xHead }, { value: '金额', isHeader: true, headerStyleIdx: p.xHead })
    countRow.push({ value: c.rows.length, customStyleIdx: p.xNum }, { value: null, customStyleIdx: p.xNum })
    sumRow.push({ value: Number(c.total.toFixed(2)), customStyleIdx: p.xNum }, { value: null, customStyleIdx: p.xNum })
    for (const r of [2, 4, 5]) merges.push(`${col(ci, 0)}${r}:${col(ci, 1)}${r}`)
  })
  const body = lines.value.map((i) => {
    const row: (number | ExcelCellItem)[] = [i + 1]
    chs.forEach((c, ci) => {
      const p = colorOf(ci)
      const r = c.rows[i]
      row.push({ value: r?.account ?? null, customStyleIdx: p.xText }, { value: r?.amount ?? null, customStyleIdx: p.xNum })
    })
    return row
  })
  const widths = [8, ...chs.flatMap(() => [20, 16])]
  // 第二张表：逐笔明细，方便核对
  const detailHead = ['#', '通道', '账号', '金额', '转账方式', '时间', '订单号'].map((v) => ({ value: v, isHeader: true }))
  const detail = (list.value ?? []).map((r, i) => [i + 1, r.channel, r.account, r.amount, transferText(r), r.time, r.orderNo])
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [
      // 锁定前 5 行（标题、通道名、账号 / 金额、笔数、合计）
      { name: '按通道', xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, sub, countRow, sumRow, ...body], widths, 1, merges, 22, 5) },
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
      <button class="btn-mini" :class="{ 'wc-on': transfer === 2 }" @click="transfer = 2">手动 {{ transferCounts[2] }}</button>
      <button v-if="transferCounts[0]" class="btn-mini" :class="{ 'wc-on': transfer === 0 }" title="这些单同步时还没记转账方式（数据端更新前同步的），重新同步那几天就有" @click="transfer = 0">未记录 {{ transferCounts[0] }}</button>
    </div>
    <div v-if="!list" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
    <div v-else-if="!list.length" class="empty-box">{{ allRows?.length ? '这个转账方式没有成功提现' : '这段时间没有成功提现' }}</div>
    <template v-else>
      <div class="wc-summary">
        共 <b>{{ formatNumberWithCommas(grandCount) }}</b> 笔，合计 <b class="mono">{{ money(grandTotal) }}</b>，{{ channels.length }} 个通道；鼠标放在格子上能看时间、转账方式、订单号
      </div>
      <div ref="containerRef" class="table-wrap wc-list" @scroll="onScroll">
        <table class="data-table wc-table">
          <thead>
            <tr>
              <th rowspan="2" class="wc-idx-head">#</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="2" class="wc-ch" :style="{ background: colorOf(ci).head }">{{ c.name }}</th>
            </tr>
            <tr>
              <template v-for="(c, ci) in channels" :key="c.name">
                <th class="wc-ch wc-ch-sub" :style="{ background: colorOf(ci).head }">账号</th>
                <th class="wc-ch wc-ch-sub text-right" :style="{ background: colorOf(ci).head }">金额</th>
              </template>
            </tr>
            <tr class="wc-sum">
              <th>笔数</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="2" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ formatNumberWithCommas(c.rows.length) }}</th>
            </tr>
            <tr class="wc-sum">
              <th>合计</th>
              <th v-for="(c, ci) in channels" :key="c.name" colspan="2" class="text-right mono" :style="{ background: colorOf(ci).tint }">{{ money(c.total) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td :colspan="channels.length * 2 + 1"></td></tr>
            <tr v-for="{ index: i } in visibleRows" :key="i" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono wc-idx">{{ i + 1 }}</td>
              <template v-for="(c, ci) in channels" :key="c.name">
                <td class="mono wc-acc" :style="{ background: colorOf(ci).tint }" :title="cellTitle(c.rows[i])">{{ c.rows[i]?.account ?? '' }}</td>
                <td class="text-right mono" :style="{ background: colorOf(ci).tint }" :title="cellTitle(c.rows[i])">{{ c.rows[i] ? money(c.rows[i].amount) : '' }}</td>
              </template>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td :colspan="channels.length * 2 + 1"></td></tr>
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
