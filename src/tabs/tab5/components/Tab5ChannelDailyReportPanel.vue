<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'
import {
  buildWorksheetXml,
  getExcelColName,
  triggerMultiSheetXlsxDownload,
  type ExcelCellItem,
} from '../../tab3/utils/excelExport'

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
const pickerOpen = ref(false)
const channelKeyword = ref('')

watch(
  () => props.report,
  (val) => {
    if (val) selectedChannels.value = selectedChannels.value.filter((c) => val.rowsByChannel[c])
  }
)

const retentionDays = computed(() => props.report?.retentionDays || [])

const filteredChannelOptions = computed(() => {
  const kw = channelKeyword.value.trim().toLowerCase()
  const list = props.report?.channels || []
  return kw ? list.filter((c) => c.name.toLowerCase().includes(kw)) : list
})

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

const pickerText = computed(() => {
  const sel = selectedChannels.value
  if (sel.length === 0) return '全部渠道'
  if (sel.length <= 2) return sel.join('、')
  return `${sel.slice(0, 2).join('、')} 等 ${sel.length} 个`
})

function toggleChannel(name: string) {
  const sel = selectedChannels.value
  selectedChannels.value = sel.includes(name) ? sel.filter((c) => c !== name) : [...sel, name]
}

function selectAllFiltered() {
  selectedChannels.value = Array.from(new Set([...selectedChannels.value, ...filteredChannelOptions.value.map((c) => c.name)]))
}

// ===== 渠道分组：只存本机 localStorage（Tab5 / Tab6 共用），套用时忽略当前站点没有的渠道 =====
interface ChannelGroup {
  name: string
  channels: string[]
}
const GROUP_STORAGE_KEY = 'tab5ChannelDailyGroups'

function loadGroups(): ChannelGroup[] {
  try {
    const list = JSON.parse(localStorage.getItem(GROUP_STORAGE_KEY) || '[]')
    return Array.isArray(list) ? list.filter((g) => g && typeof g.name === 'string' && Array.isArray(g.channels)) : []
  } catch {
    return []
  }
}

const groups = ref<ChannelGroup[]>(loadGroups())
const newGroupName = ref('')
const groupError = ref('')

function saveGroups() {
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(groups.value))
  } catch {
    // 存不了就只在本次打开期间有效
  }
}

const availableOf = (g: ChannelGroup) => g.channels.filter((c) => props.report?.rowsByChannel[c])

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))

/** 当前所选正好是某个分组时显示分组名 */
const activeGroupName = computed(() => {
  if (selectedChannels.value.length === 0) return ''
  return groups.value.find((g) => sameSet(availableOf(g), selectedChannels.value))?.name || ''
})

function applyGroup(g: ChannelGroup) {
  selectedChannels.value = availableOf(g)
}

function saveCurrentAsGroup() {
  const name = newGroupName.value.trim()
  groupError.value = ''
  if (!name) return (groupError.value = '请填分组名')
  if (selectedChannels.value.length === 0) return (groupError.value = '先在「注册渠道」里勾选渠道')
  const existing = groups.value.find((g) => g.name === name)
  if (existing) existing.channels = [...selectedChannels.value]
  else groups.value.push({ name, channels: [...selectedChannels.value] })
  saveGroups()
  newGroupName.value = ''
}

function deleteGroup(name: string) {
  groups.value = groups.value.filter((g) => g.name !== name)
  saveGroups()
}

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
        <div class="channel-picker">
          <button class="channel-select" :title="selectedChannels.join('、')" @click="pickerOpen = !pickerOpen; groupError = ''">
            <span class="picker-text">{{ activeGroupName ? `分组：${activeGroupName}` : pickerText }}</span>
            <span class="picker-arrow">▾</span>
          </button>
          <div v-if="pickerOpen" class="picker-mask" @click="pickerOpen = false"></div>
          <div v-if="pickerOpen" class="picker-pop">
            <div class="group-box">
              <div class="group-title">渠道分组（只存在这台电脑）</div>
              <div class="group-chips">
                <span
                  v-for="g in groups"
                  :key="g.name"
                  class="group-chip"
                  :class="{ 'group-active': g.name === activeGroupName }"
                  :title="g.channels.join('、')"
                  @click="applyGroup(g)"
                >
                  {{ g.name }}
                  <span class="picker-count">{{ availableOf(g).length }}/{{ g.channels.length }}</span>
                  <button class="group-del" title="删除分组" @click.stop="deleteGroup(g.name)">✕</button>
                </span>
                <span v-if="groups.length === 0" class="picker-empty">还没有分组：勾选下面的渠道后起名保存</span>
              </div>
              <div class="group-save">
                <input
                  v-model="newGroupName"
                  class="picker-search"
                  placeholder="分组名（同名会覆盖）"
                  @keyup.enter="saveCurrentAsGroup"
                />
                <button class="btn-mini" @click="saveCurrentAsGroup">保存所选（{{ selectedChannels.length }}）</button>
              </div>
              <div v-if="groupError" class="group-error">{{ groupError }}</div>
            </div>
            <input v-model="channelKeyword" class="picker-search" placeholder="搜索渠道" />
            <div class="picker-actions">
              <button class="btn-mini" @click="selectAllFiltered">全选{{ channelKeyword ? '搜索结果' : '' }}</button>
              <button class="btn-mini" @click="selectedChannels = []">清空（看全部渠道）</button>
            </div>
            <div class="picker-list">
              <label v-for="c in filteredChannelOptions" :key="c.name" class="picker-item">
                <input type="checkbox" :checked="selectedChannels.includes(c.name)" @change="toggleChannel(c.name)" />
                <span class="picker-name">{{ c.name }}</span>
                <span class="picker-count">注册 {{ formatNumberWithCommas(c.registerCount) }}</span>
              </label>
              <div v-if="filteredChannelOptions.length === 0" class="picker-empty">没有匹配的渠道</div>
            </div>
          </div>
        </div>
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
.channel-picker {
  position: relative;
}
.channel-select {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  font-size: 12px;
  width: 240px;
  cursor: pointer;
}
.picker-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.picker-arrow {
  color: #64748b;
}
.picker-mask {
  position: fixed;
  inset: 0;
  z-index: 20;
}
.picker-pop {
  position: absolute;
  right: 0;
  top: calc(100% + 4px);
  z-index: 21;
  width: 300px;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12);
  padding: 8px;
  font-weight: 400;
}
.picker-search {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
}
.picker-actions {
  display: flex;
  gap: 6px;
  margin: 6px 0;
}
.picker-list {
  max-height: 320px;
  overflow-y: auto;
}
.picker-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 4px;
  border-radius: 4px;
  font-size: 12px;
  cursor: pointer;
}
.picker-item:hover {
  background: #f1f5f9;
}
.picker-name {
  flex: 1;
  color: #0f172a;
}
.picker-count {
  color: #94a3b8;
}
.group-box {
  margin-bottom: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid #e2e8f0;
}
.group-title {
  font-size: 11.5px;
  color: #64748b;
  margin-bottom: 6px;
}
.group-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.group-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 4px 3px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  font-size: 12px;
  color: #0f172a;
  cursor: pointer;
}
.group-chip:hover {
  background: #f1f5f9;
}
.group-chip.group-active {
  background: rgba(37, 99, 235, 0.12);
  border-color: rgba(59, 130, 246, 0.55);
}
.group-del {
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 12px;
  padding: 0 2px;
}
.group-del:hover {
  color: #dc2626;
}
.group-save {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.group-save .btn-mini {
  white-space: nowrap;
}
.group-error {
  margin-top: 4px;
  color: #dc2626;
  font-size: 11.5px;
}
.picker-empty {
  padding: 8px;
  color: #94a3b8;
  font-size: 12px;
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
