<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'
import {
  buildWorksheetXml,
  getExcelColName,
  triggerMultiSheetXlsxDownload,
  type ExcelCellItem,
} from '../../tab3/utils/excelExport'
import ChannelGroupPicker from './ChannelGroupPicker.vue'
import { matchGroupName } from '../utils/channelGroups'

/** 渠道每日报表：选一个注册渠道（或全部），按天看注册 → 首充 → 二充 / 复充 → n 日留存 */

interface RetentionCell {
  amount: number
  users: number
  rate: number
}

interface DailyRow {
  date: string
  currency: string
  registerCount: number
  payUsers: number
  payAmount: number
  firstAmount: number
  firstRate: number | null
  firstCount: number
  registerFirstCount: number
  secondCount: number
  secondRate: number | null
  repeatAmount: number
  repeatRate: number | null
  repeatCount: number
  /** 与 retentionDays 一一对应；日期未到为 null */
  retention: (RetentionCell | null)[]
  updatedAt: string
}

interface ChannelDailyPayload {
  channels: { name: string; registerCount: number }[]
  retentionDays: number[]
  rowsByChannel: Record<string, DailyRow[]>
}

const props = defineProps<{
  report: ChannelDailyPayload | null
}>()

const ALL_KEY = '__ALL__'
const CURRENCY_NAMES: Record<string, string> = { VND: '越南盾', IDR: '印尼盾' }

/** 选中的注册渠道；空 = 全部渠道 */
const selectedChannels = ref<string[]>([])

watch(
  () => props.report,
  (val) => {
    if (val) selectedChannels.value = selectedChannels.value.filter((c) => val.rowsByChannel[c])
  }
)

const retentionDays = computed(() => props.report?.retentionDays || [])

/** 下拉框选项：渠道 + 注册人数 */
const channelOptions = computed(() => (props.report?.channels || []).map((c) => ({ name: c.name, count: c.registerCount })))

/** 导出当前所选渠道的报表（与页面表格一致，含平均值行） */
function exportExcel() {
  const list = rows.value
  if (list.length === 0) return
  const days = retentionDays.value
  const FIXED = ['统计日期', '币种', '注册人数', '充值总人数', '充值总金额', '首充金额', '首充比例', '首充人数', '注册且首充人数', '二充人数', '二充比例', '复充金额', '复充比例', '复充人数']
  const lastCol = FIXED.length + days.length * 3
  const head1: ExcelCellItem[] = [
    ...FIXED.map((t) => ({ value: t, isHeader: true })),
    ...days.flatMap((d) => [`${d}日`, '', ''].map((t) => ({ value: t, isHeader: true }))),
    { value: '更新时间', isHeader: true },
  ]
  const head2: ExcelCellItem[] = [
    ...FIXED.map(() => ({ value: '', isHeader: true })),
    ...days.flatMap(() => ['充值金额', '留存人数', '留存率'].map((t) => ({ value: t, isHeader: true }))),
    { value: '', isHeader: true },
  ]
  // 第 1 行标题：点分组 → 分组名；勾选了渠道 → 全部勾选的渠道名；都没有 → 全部渠道
  const range = `${list[list.length - 1].date}_${list[0].date}`
  const titleText = activeGroupName.value
    ? `分组：${activeGroupName.value}`
    : selectedChannels.value.length > 0
      ? `渠道：${selectedChannels.value.join('、')}`
      : '全部渠道'
  const titleRow: ExcelCellItem[] = [
    { value: `${titleText}　｜　统计日期 ${list[list.length - 1].date} ~ ${list[0].date}`, isHeader: true },
  ]
  // 表头在第 2、3 行
  const merges = [
    `A1:${getExcelColName(lastCol)}1`,
    ...[...FIXED.keys(), lastCol].map((i) => `${getExcelColName(i)}2:${getExcelColName(i)}3`),
    ...days.map((_, i) => {
      const start = FIXED.length + i * 3
      return `${getExcelColName(start)}2:${getExcelColName(start + 2)}2`
    }),
  ]
  const num = (v: number): ExcelCellItem => ({ value: Number(v.toFixed(2)) })
  const pct = (v: number | null): ExcelCellItem => (v === null ? { value: '' } : { value: v, isPercent: true })
  const dataRows: ExcelCellItem[][] = list.map((r) => [
    { value: r.date },
    { value: currencyText(r.currency) },
    num(r.registerCount),
    num(r.payUsers),
    num(r.payAmount),
    num(r.firstAmount),
    pct(r.firstRate ?? 0),
    num(r.firstCount),
    num(r.registerFirstCount),
    num(r.secondCount),
    pct(r.secondRate),
    num(r.repeatAmount),
    pct(r.repeatRate ?? 0),
    num(r.repeatCount),
    ...r.retention.flatMap((c) => (c ? [num(c.amount), num(c.users), pct(c.rate)] : [{ value: '-' }, { value: '-' }, { value: '-' }])),
    { value: r.updatedAt || '-' },
  ])
  const a = average.value
  const avgRow: ExcelCellItem[] = [
    { value: '平均值' },
    { value: '' },
    num(a.registerCount),
    num(a.payUsers),
    num(a.payAmount),
    num(a.firstAmount),
    pct(a.firstRate),
    num(a.firstCount),
    num(a.registerFirstCount),
    num(a.secondCount),
    pct(a.secondRate),
    num(a.repeatAmount),
    pct(a.repeatRate),
    num(a.repeatCount),
    ...a.retention.flatMap((c) => (c ? [num(c.amount), num(c.users), pct(c.rate)] : [{ value: '-' }, { value: '-' }, { value: '-' }])),
    { value: '' },
  ]
  const widths = [12, 8, 10, 10, 16, 16, 10, 10, 14, 10, 10, 16, 10, 10, ...days.flatMap(() => [16, 10, 10]), 20]
  const xml = buildWorksheetXml([titleRow, head1, head2, ...dataRows, avgRow], widths, 1, merges, 22, 3)
  const channelTag = selectedChannels.value.length === 0 ? '全部渠道' : activeGroupName.value || selectedChannels.value.join('+')
  const safeTag = channelTag.replace(/[\\/:*?"<>|]/g, '-').slice(0, 60)
  triggerMultiSheetXlsxDownload([{ name: '渠道每日报表', xml }], `渠道每日报表_${safeTag}_${range}.xlsx`)
}

/** 当前所选正好是某个渠道分组（各报表共用）时显示分组名 */
const activeGroupName = computed(() => matchGroupName(selectedChannels.value, (c) => !!props.report?.rowsByChannel[c]))

const safeRate = (a: number, b: number) => (b > 0 ? a / b : null)

/** 多个渠道按天合并：会员只属于一个注册渠道，人数 / 金额直接相加，比例重新计算 */
function mergeRows(list: DailyRow[][]): DailyRow[] {
  if (list.length === 1) return list[0]
  const base = list[0] || []
  return base.map((first, idx) => {
    const same = list.map((rs) => rs[idx]).filter(Boolean)
    const sum = (fn: (r: DailyRow) => number) => same.reduce((s, r) => s + fn(r), 0)
    const registerCount = sum((r) => r.registerCount)
    const firstCount = sum((r) => r.firstCount)
    const secondCount = sum((r) => r.secondCount)
    const repeatCount = sum((r) => r.repeatCount)
    return {
      date: first.date,
      currency: same.find((r) => r.currency)?.currency || '',
      registerCount,
      payUsers: sum((r) => r.payUsers),
      payAmount: sum((r) => r.payAmount),
      firstAmount: sum((r) => r.firstAmount),
      firstRate: safeRate(firstCount, registerCount),
      firstCount,
      registerFirstCount: sum((r) => r.registerFirstCount),
      secondCount,
      secondRate: safeRate(secondCount, firstCount),
      repeatAmount: sum((r) => r.repeatAmount),
      repeatRate: safeRate(repeatCount, firstCount),
      repeatCount,
      retention: first.retention.map((cell, i) => {
        if (!cell) return null
        const users = same.reduce((s, r) => s + (r.retention[i]?.users || 0), 0)
        return {
          amount: same.reduce((s, r) => s + (r.retention[i]?.amount || 0), 0),
          users,
          rate: firstCount > 0 ? users / firstCount : 0,
        }
      }),
      updatedAt: same.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), ''),
    }
  })
}

const rows = computed<DailyRow[]>(() => {
  const byChannel = props.report?.rowsByChannel || {}
  const sel = selectedChannels.value.filter((c) => byChannel[c])
  if (sel.length === 0) return byChannel[ALL_KEY] || []
  return mergeRows(sel.map((c) => byChannel[c]))
})

const money = (v: number) => (Number.isFinite(v) ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00')
const avgText = (v: number) => v.toFixed(2)
const rateText = (v: number | null) => (v === null ? '' : formatRatioValue(v))
const currencyText = (c: string) => CURRENCY_NAMES[c] || c || '-'

/** 平均值行：人数 / 金额按天平均，比例 = 合计相除；留存只算日期已到的天 */
const average = computed(() => {
  const list = rows.value
  const n = list.length || 1
  const sum = (fn: (r: DailyRow) => number) => list.reduce((s, r) => s + fn(r), 0)
  const ratio = (a: number, b: number) => (b > 0 ? a / b : 0)
  const totalReg = sum((r) => r.registerCount)
  const totalFirst = sum((r) => r.firstCount)
  return {
    registerCount: totalReg / n,
    payUsers: sum((r) => r.payUsers) / n,
    payAmount: sum((r) => r.payAmount) / n,
    firstAmount: sum((r) => r.firstAmount) / n,
    firstRate: ratio(totalFirst, totalReg),
    firstCount: totalFirst / n,
    registerFirstCount: sum((r) => r.registerFirstCount) / n,
    secondCount: sum((r) => r.secondCount) / n,
    secondRate: ratio(sum((r) => r.secondCount), totalFirst),
    repeatAmount: sum((r) => r.repeatAmount) / n,
    repeatRate: ratio(sum((r) => r.repeatCount), totalFirst),
    repeatCount: sum((r) => r.repeatCount) / n,
    retention: retentionDays.value.map((_, i) => {
      const ready = list.filter((r) => r.retention[i])
      if (ready.length === 0) return null
      const users = ready.reduce((s, r) => s + r.retention[i]!.users, 0)
      return {
        amount: ready.reduce((s, r) => s + r.retention[i]!.amount, 0) / ready.length,
        users: users / ready.length,
        rate: ratio(users, ready.reduce((s, r) => s + r.firstCount, 0)),
      }
    }),
  }
})
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>📅 渠道每日报表</span>
      <div class="header-tools">
        <button class="btn-mini" :disabled="rows.length === 0" @click="exportExcel">📥 导出报表</button>
        <span class="tool-label">注册渠道</span>
        <ChannelGroupPicker v-model="selectedChannels" :options="channelOptions" count-label="注册" />
      </div>
    </div>
    <div class="table-wrap report-wrap">
      <table class="data-table report-table">
        <thead>
          <tr>
            <th rowspan="2" class="sticky-col">统计日期</th>
            <th rowspan="2">币种</th>
            <th rowspan="2" class="text-right">注册人数</th>
            <th rowspan="2" class="text-right">充值总人数</th>
            <th rowspan="2" class="text-right">充值总金额</th>
            <th rowspan="2" class="text-right">首充金额</th>
            <th rowspan="2" class="text-right">首充比例</th>
            <th rowspan="2" class="text-right">首充人数</th>
            <th rowspan="2" class="text-right">注册且首充人数</th>
            <th rowspan="2" class="text-right">二充人数</th>
            <th rowspan="2" class="text-right">二充比例</th>
            <th rowspan="2" class="text-right">复充金额</th>
            <th rowspan="2" class="text-right">复充比例</th>
            <th rowspan="2" class="text-right">复充人数</th>
            <th v-for="d in retentionDays" :key="d" colspan="3" class="text-center group-th">{{ d }}日</th>
            <th rowspan="2">更新时间</th>
          </tr>
          <tr>
            <template v-for="d in retentionDays" :key="d">
              <th class="text-right group-start">充值金额</th>
              <th class="text-right">留存人数</th>
              <th class="text-right">留存率</th>
            </template>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rows.length === 0">
            <td :colspan="15 + retentionDays.length * 3" class="empty-cell">暂无数据</td>
          </tr>
          <tr v-for="r in rows" :key="r.date">
            <td class="mono sticky-col">{{ r.date }}</td>
            <td>{{ currencyText(r.currency) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.registerCount) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.payUsers) }}</td>
            <td class="text-right mono">{{ money(r.payAmount) }}</td>
            <td class="text-right mono">{{ money(r.firstAmount) }}</td>
            <td class="text-right mono">{{ rateText(r.firstRate ?? 0) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.firstCount) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.registerFirstCount) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.secondCount) }}</td>
            <td class="text-right mono">{{ rateText(r.secondRate) }}</td>
            <td class="text-right mono">{{ money(r.repeatAmount) }}</td>
            <td class="text-right mono">{{ rateText(r.repeatRate ?? 0) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.repeatCount) }}</td>
            <template v-for="(cell, i) in r.retention" :key="i">
              <td class="text-right mono group-start">{{ cell ? money(cell.amount) : '-' }}</td>
              <td class="text-right mono">{{ cell ? formatNumberWithCommas(cell.users) : '-' }}</td>
              <td class="text-right mono">{{ cell ? formatRatioValue(cell.rate) : '-' }}</td>
            </template>
            <td class="mono">{{ r.updatedAt || '-' }}</td>
          </tr>
        </tbody>
        <tfoot v-if="rows.length > 0">
          <tr>
            <td class="sticky-col avg-label">平均值</td>
            <td></td>
            <td class="text-right mono">{{ avgText(average.registerCount) }}</td>
            <td class="text-right mono">{{ avgText(average.payUsers) }}</td>
            <td class="text-right mono">{{ money(average.payAmount) }}</td>
            <td class="text-right mono">{{ money(average.firstAmount) }}</td>
            <td class="text-right mono">{{ formatRatioValue(average.firstRate) }}</td>
            <td class="text-right mono">{{ avgText(average.firstCount) }}</td>
            <td class="text-right mono">{{ avgText(average.registerFirstCount) }}</td>
            <td class="text-right mono">{{ avgText(average.secondCount) }}</td>
            <td class="text-right mono">{{ formatRatioValue(average.secondRate) }}</td>
            <td class="text-right mono">{{ money(average.repeatAmount) }}</td>
            <td class="text-right mono">{{ formatRatioValue(average.repeatRate) }}</td>
            <td class="text-right mono">{{ avgText(average.repeatCount) }}</td>
            <template v-for="(cell, i) in average.retention" :key="i">
              <td class="text-right mono group-start">{{ cell ? money(cell.amount) : '-' }}</td>
              <td class="text-right mono">{{ cell ? avgText(cell.users) : '-' }}</td>
              <td class="text-right mono">{{ cell ? formatRatioValue(cell.rate) : '-' }}</td>
            </template>
            <td></td>
          </tr>
        </tfoot>
      </table>
    </div>
    <div class="report-note">
      按页面选择的日期区间逐天列出，渠道 = 会员注册渠道，可多选（多个渠道合并统计，不选 = 全部渠道），常用组合可在下拉框顶部存为分组（只存在这台电脑）| 首充比例 = 首充人数 ÷ 注册人数 | 注册且首充 = 当天注册、至今已首充 |
      二充 = 当天首充、至今充值 ≥ 2 笔 | 复充 = 当天首充、当天就充了 ≥ 2 笔（复充金额不含首充那笔）|
      n 日 = 当天首充的人在第 n 天（首充当天算第 1 天）的充值，留存率 ÷ 首充人数，日期未到显示 - |
      平均值：人数 / 金额按天平均，比例按合计计算 | 更新时间 = 这一行用到的最后一笔充值时间
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.header-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tool-label {
  color: #64748b;
  font-size: 12px;
  font-weight: 500;
}
.report-wrap {
  max-height: 620px;
}
/* 两行表头整体吸顶，避免第二行被滚动内容盖住 */
.report-table thead {
  position: sticky;
  top: 0;
  z-index: 3;
}
.report-table thead th {
  position: static;
  border-right: 1px solid #e2e8f0;
}
.report-table tfoot td {
  position: sticky;
  bottom: 0;
  background: #f1f5f9;
  font-weight: 700;
  border-top: 1px solid #cbd5e1;
  z-index: 1;
}
.report-table td.sticky-col,
.report-table th.sticky-col {
  position: sticky;
  left: 0;
  background: #ffffff;
  z-index: 2;
}
.report-table thead th.sticky-col {
  background: #f8fafc;
  z-index: 4;
}
.report-table tfoot td.sticky-col {
  background: #f1f5f9;
  z-index: 3;
}
.group-th {
  text-align: center;
}
.group-start {
  border-left: 1px solid #e2e8f0;
}
.avg-label {
  color: #059669;
}
.report-note {
  padding: 8px 14px;
  border-top: 1px solid #e2e8f0;
  color: #64748b;
  font-size: 11.5px;
  line-height: 1.6;
}
</style>
