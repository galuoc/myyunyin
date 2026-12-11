<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'

/**
 * 留存表点格子弹出的会员明细：某天某种基准的会员，D+k 那天有没有再充值，以及各自的充值情况（实时查）
 * k = 0 是点了基准人数，只看这批会员
 */

const props = defineProps<{
  kind: 'base' | 'newId' | 'lostBack' | 'firstDeposit'
  kindLabel: string
  baseLabel: string
  date: string
  k: number
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

interface RetentionUser {
  userId: string
  account: string
  registerSource: string
  registerChannel: string
  registerTime: string
  firstRechargeTime: string
  firstRechargeAmount: number
  vipLevel: string
  baseAmount: number
  baseCount: number
  retained: boolean
  targetAmount: number
  targetCount: number
  followDays: number
  followAmount: number
  totalRecharge: number
  totalWithdraw: number
  rechargeCount: number
  withdrawCount: number
  balance: number
  lastLoginTime: string
}

const rows = ref<RetentionUser[]>([])
const target = ref('')
const followLastDay = ref('')
const isLoading = ref(false)
const error = ref('')
const keyword = ref('')
// 点 D+k 默认只看再充值的人；点基准人数看全部
const retainFilter = ref<'all' | 'yes' | 'no'>(props.k > 0 ? 'yes' : 'all')

const retainedCount = computed(() => rows.value.filter((r) => r.retained).length)
const filteredRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return rows.value.filter((r) => {
    if (retainFilter.value === 'yes' && !r.retained) return false
    if (retainFilter.value === 'no' && r.retained) return false
    if (kw && !r.userId.toLowerCase().includes(kw) && !r.account.toLowerCase().includes(kw)) return false
    return true
  })
})

const ROW_HEIGHT = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(filteredRows, ROW_HEIGHT)
watch([retainFilter, keyword], () => scrollToTop())

const summary = computed(() => {
  const list = filteredRows.value
  return {
    base: list.reduce((s, r) => s + r.baseAmount, 0),
    target: list.reduce((s, r) => s + r.targetAmount, 0),
    follow: list.reduce((s, r) => s + r.followAmount, 0),
  }
})

async function load() {
  isLoading.value = true
  error.value = ''
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'retentionUsers',
      startDate: props.date,
      endDate: props.date,
      filters: { kind: props.kind, k: props.k },
    })
    if (!res?.ok) throw new Error(res?.error || '查询失败')
    if (!Array.isArray(res.data?.users)) throw new Error('数据端版本太旧，没有这个查询，请先更新数据端')
    rows.value = res.data.users
    target.value = res.data.target || ''
    followLastDay.value = res.data.followLastDay || ''
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    isLoading.value = false
  }
}

const money = (v: number) => formatNumberWithCommas(v)
const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '-')
const title = computed(() =>
  props.k > 0
    ? `${props.kindLabel} · ${props.date} 的${props.baseLabel}，D+${props.k}（${target.value || '…'}）再充值 ${retainedCount.value} / ${rows.value.length} 人（${pct(retainedCount.value, rows.value.length)}）`
    : `${props.kindLabel} · ${props.date} 的${props.baseLabel}（${rows.value.length} 人）`
)

const COLUMNS: { label: string; width: number; value: (r: RetentionUser) => string | number }[] = [
  { label: '会员ID', width: 14, value: (r) => r.userId },
  { label: '账号', width: 16, value: (r) => r.account },
  { label: 'VIP', width: 6, value: (r) => r.vipLevel },
  { label: '注册来源', width: 14, value: (r) => r.registerSource },
  { label: '注册时间', width: 20, value: (r) => r.registerTime },
  { label: '首充时间', width: 20, value: (r) => r.firstRechargeTime },
  { label: '首充金额', width: 12, value: (r) => r.firstRechargeAmount },
  { label: `${props.date} 充值`, width: 14, value: (r) => r.baseAmount },
  { label: `${props.date} 笔数`, width: 8, value: (r) => r.baseCount },
  ...(props.k > 0
    ? [
        { label: `D+${props.k} 再充值`, width: 10, value: (r: RetentionUser) => (r.retained ? '是' : '否') },
        { label: `D+${props.k} 充值`, width: 14, value: (r: RetentionUser) => r.targetAmount },
        { label: `D+${props.k} 笔数`, width: 8, value: (r: RetentionUser) => r.targetCount },
      ]
    : []),
  { label: '15天内再充值天数', width: 10, value: (r) => r.followDays },
  { label: '15天内再充值金额', width: 14, value: (r) => r.followAmount },
  { label: '累计充值', width: 14, value: (r) => r.totalRecharge },
  { label: '充值笔数', width: 8, value: (r) => r.rechargeCount },
  { label: '累计提现', width: 14, value: (r) => r.totalWithdraw },
  { label: '提现笔数', width: 8, value: (r) => r.withdrawCount },
  { label: '余额', width: 12, value: (r) => r.balance },
  { label: '最后登录', width: 20, value: (r) => r.lastLoginTime },
]

function copyIds() {
  void navigator.clipboard.writeText(filteredRows.value.map((r) => r.userId).join('\n'))
}
function exportExcel() {
  if (!filteredRows.value.length) return
  const head: ExcelCellItem[] = COLUMNS.map((c) => ({ value: c.label, isHeader: true }))
  const data = filteredRows.value.map((r) => COLUMNS.map((c) => c.value(r)))
  const suffix = props.k > 0 ? `_D+${props.k}` : ''
  triggerMultiSheetXlsxDownload(
    [{ name: '留存会员', xml: buildWorksheetXml([head, ...data], COLUMNS.map((c) => c.width), 1) }],
    `留存会员_${props.baseLabel}_${props.date}${suffix}.xlsx`
  )
}

onMounted(load)
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal-panel">
      <div class="modal-header">
        <span>👥 {{ title }}</span>
        <button class="modal-close" @click="emit('close')">×</button>
      </div>

      <div class="filter-bar">
        <input v-model="keyword" class="stage-select kw-input" placeholder="搜会员ID / 账号" />
        <select v-if="k > 0" v-model="retainFilter" class="stage-select">
          <option value="yes">D+{{ k }} 再充值了（{{ retainedCount }}）</option>
          <option value="no">D+{{ k }} 没充值（{{ rows.length - retainedCount }}）</option>
          <option value="all">全部（{{ rows.length }}）</option>
        </select>
        <span class="filter-count">
          当前 {{ filteredRows.length }} 人 · {{ date }} 充值 {{ money(summary.base) }}
          <template v-if="k > 0"> · D+{{ k }} 充值 {{ money(summary.target) }}</template>
          · 15天内再充值 {{ money(summary.follow) }}
        </span>
        <button class="btn-mini" :disabled="filteredRows.length === 0" @click="copyIds">复制会员ID</button>
        <button class="btn-mini" :disabled="filteredRows.length === 0" @click="exportExcel">导出</button>
      </div>

      <div ref="containerRef" class="dialog-body" @scroll="onScroll">
        <div v-if="isLoading" class="empty-cell">加载中...</div>
        <div v-else-if="error" class="empty-cell error-text">⚠️ {{ error }}</div>
        <table v-else class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th>VIP</th>
              <th>注册来源</th>
              <th>注册时间</th>
              <th>首充</th>
              <th class="text-right">{{ date.slice(5) }} 充值</th>
              <template v-if="k > 0">
                <th class="text-center">D+{{ k }}</th>
                <th class="text-right">D+{{ k }} 充值</th>
              </template>
              <th class="text-right" :title="`D+1 ~ D+15（只算已过完的天${followLastDay ? `，到 ${followLastDay}` : ''}）里有几天再充值`">15天内再充值天数</th>
              <th class="text-right">15天内再充值金额</th>
              <th class="text-right">累计充值</th>
              <th class="text-right">累计提现</th>
              <th class="text-right">余额</th>
              <th>最后登录</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRows.length === 0">
              <td colspan="16" class="empty-cell">没有符合条件的会员</td>
            </tr>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="16"></td></tr>
            <tr v-for="{ row: r, index: i } in visibleRows" :key="r.userId" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono text-muted">{{ i + 1 }}</td>
              <td class="mono font-bold">{{ r.userId }}</td>
              <td>{{ r.account }}</td>
              <td class="mono">{{ r.vipLevel || '-' }}</td>
              <td :title="r.registerChannel">{{ r.registerSource || '-' }}</td>
              <td class="mono">{{ r.registerTime || '-' }}</td>
              <td class="mono">{{ r.firstRechargeTime ? `${r.firstRechargeTime.slice(0, 16)} · ${money(r.firstRechargeAmount)}` : '-' }}</td>
              <td class="text-right mono">{{ money(r.baseAmount) }}<span class="text-muted">（{{ r.baseCount }} 笔）</span></td>
              <template v-if="k > 0">
                <td class="text-center" :class="r.retained ? 'text-emerald font-bold' : 'text-muted'">{{ r.retained ? '✓ 充了' : '没充' }}</td>
                <td class="text-right mono">
                  <template v-if="r.retained">{{ money(r.targetAmount) }}<span class="text-muted">（{{ r.targetCount }} 笔）</span></template>
                  <template v-else>-</template>
                </td>
              </template>
              <td class="text-right mono font-bold">{{ r.followDays }}</td>
              <td class="text-right mono">{{ money(r.followAmount) }}</td>
              <td class="text-right mono highlight-blue">{{ money(r.totalRecharge) }}<span class="text-muted">（{{ r.rechargeCount }} 笔）</span></td>
              <td class="text-right mono highlight-amber">{{ money(r.totalWithdraw) }}<span class="text-muted">（{{ r.withdrawCount }} 笔）</span></td>
              <td class="text-right mono">{{ money(r.balance) }}</td>
              <td class="mono">{{ r.lastLoginTime || '-' }}</td>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="16"></td></tr>
          </tbody>
        </table>
      </div>
      <div class="dialog-note">
        实时查询，口径和留存表一致：充值按到账日期、只算成功充值、测试号不算 | 15天内再充值 = D+1 ~ D+15 里已经过完的天 |
        累计充值 / 提现、余额是会员表里的最新值 | 鼠标放在注册来源上看注册渠道
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 3100;
}
.modal-panel {
  width: 1400px;
  max-width: 96vw;
  height: 82vh;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.12);
  overflow: hidden;
}
.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  font-weight: 700;
  font-size: 13.5px;
  color: #0f172a;
}
.modal-close {
  border: none;
  background: transparent;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  line-height: 1;
}
.filter-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 1px solid #e2e8f0;
  font-size: 12.5px;
}
.stage-select {
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}
.kw-input {
  width: 150px;
}
.filter-count {
  color: #64748b;
}
.dialog-body {
  flex: 1;
  overflow: auto;
}
.dialog-body td,
.dialog-body th {
  white-space: nowrap;
}
.dialog-note {
  padding: 8px 16px;
  border-top: 1px solid #e2e8f0;
  color: #64748b;
  font-size: 11.5px;
}
.error-text {
  color: #dc2626;
}
.data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
