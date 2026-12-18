<script setup lang="ts">
import { computed } from 'vue'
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
}

const props = defineProps<{
  data: any
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()

const list = computed<WithdrawRow[] | null>(() => (Array.isArray(props.data?.rows) ? props.data.rows : null))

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
const cellTitle = (r?: WithdrawRow) => (r ? `${r.time}　${r.account}${r.orderNo ? `　订单 ${r.orderNo}` : ''}` : '')

function exportExcel() {
  if (!channels.value.length) return
  const chs = channels.value
  const range = `${props.startDate} ~ ${props.endDate}`
  const site = props.siteId ? `（${props.siteId}）` : ''
  const lastCol = getExcelColName(chs.length)
  const title = `提现通道成功提现明细${site}　｜　${range}　｜　${grandCount.value} 笔，合计 ${money(grandTotal.value)}`
  const head: ExcelCellItem[] = [{ value: '#', isHeader: true }, ...chs.map((c) => ({ value: c.name, isHeader: true }))]
  const countRow: ExcelCellItem[] = [{ value: '笔数', isHeader: true }, ...chs.map((c) => ({ value: c.rows.length, isHeader: true }))]
  const sumRow: ExcelCellItem[] = [{ value: '合计', isHeader: true }, ...chs.map((c) => ({ value: Number(c.total.toFixed(2)), isHeader: true }))]
  const body = lines.value.map((i) => [i + 1, ...chs.map((c) => c.rows[i]?.amount ?? null)])
  // 第二张表：逐笔明细，方便核对
  const detailHead = ['#', '通道', '金额', '时间', '账号', '订单号'].map((v) => ({ value: v, isHeader: true }))
  const detail = (list.value ?? []).map((r, i) => [i + 1, r.channel, r.amount, r.time, r.account, r.orderNo])
  const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, '')
  triggerMultiSheetXlsxDownload(
    [
      {
        name: '按通道',
        xml: buildWorksheetXml([[{ value: title, isHeader: true }], head, countRow, sumRow, ...body], [8, ...chs.map(() => 18)], 1, [`A1:${lastCol}1`], 22, 4),
      },
      {
        name: '逐笔明细',
        xml: buildWorksheetXml([[{ value: title, isHeader: true }], detailHead, ...detail], [8, 18, 16, 20, 20, 26], 1, ['A1:F1'], 22, 2),
      },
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
    <div v-if="!list" class="empty-box">{{ loading ? '查询中...' : '选择日期区间后点击「刷新分析」（如提示无数据，需先升级数据端）' }}</div>
    <div v-else-if="!list.length" class="empty-box">这段时间没有成功提现</div>
    <template v-else>
      <div class="wc-summary">
        共 <b>{{ formatNumberWithCommas(grandCount) }}</b> 笔，合计 <b class="mono">{{ money(grandTotal) }}</b>，{{ channels.length }} 个通道；鼠标放在金额上能看时间、账号、订单号
      </div>
      <div ref="containerRef" class="table-wrap wc-list" @scroll="onScroll">
        <table class="data-table wc-table">
          <thead>
            <tr>
              <th>#</th>
              <th v-for="c in channels" :key="c.name" class="text-right">{{ c.name }}</th>
            </tr>
            <tr class="wc-sum">
              <th>笔数</th>
              <th v-for="c in channels" :key="c.name" class="text-right mono">{{ formatNumberWithCommas(c.rows.length) }}</th>
            </tr>
            <tr class="wc-sum">
              <th>合计</th>
              <th v-for="c in channels" :key="c.name" class="text-right mono">{{ money(c.total) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td :colspan="channels.length + 1"></td></tr>
            <tr v-for="{ index: i } in visibleRows" :key="i" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono wc-idx">{{ i + 1 }}</td>
              <td v-for="c in channels" :key="c.name" class="text-right mono" :title="cellTitle(c.rows[i])">
                {{ c.rows[i] ? money(c.rows[i].amount) : '' }}
              </td>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td :colspan="channels.length + 1"></td></tr>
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
  background: #f8fafc;
  z-index: 1;
}
.wc-table thead tr:nth-child(1) th {
  top: 0;
}
.wc-table thead tr:nth-child(2) th {
  top: 32px;
}
.wc-table thead tr:nth-child(3) th {
  top: 64px;
}
.wc-sum th {
  font-weight: 600;
  color: #334155;
}
.wc-idx {
  color: #94a3b8;
}
</style>
