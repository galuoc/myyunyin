<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../../tab3/utils/excelExport'
import { useVirtualRows } from '../../../composables/useVirtualRows'

/**
 * 首存养客统计表：点某天「首存养客人数」弹出的会员明细（实时查，会员 / 充值数据是最新的，和快照里的人数可能差几个）
 * 可按养客类型、存数、有没有提现、关键词筛
 */

const props = defineProps<{
  date: string
  /** Tab6 远程查看时经共享服务查对方电脑 */
  remote?: boolean
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

interface PatronUser {
  userId: string
  account: string
  registerSource: string
  registerChannel: string
  registerTime: string
  firstRechargeTime: string
  firstRechargeAmount: number
  patronType: string
  patronOpenCount: number
  /** 当天开启的养客关闭时的实际使用金额（没关闭的不算） */
  patronOpenAmount: number
  patronPresetAmount?: number
  patronNotClosedCount?: number
  patronLastStatus: string
  patronLastTime: string
  rechargeCount: number
  withdrawCount: number
  totalRecharge: number
  totalWithdraw: number
  netDiff: number
  balance: number
  secondRechargeTime: string
  secondRechargeAmount: number
  thirdRechargeTime: string
  thirdRechargeAmount: number
  lastRechargeTime: string
  lastWithdrawTime: string
  lastLoginTime: string
}

// 和统计表「养客二存 / 三存 / 四存」同口径：充值笔数 ≥ n
const STAGE_OPTIONS = [
  { value: 0, label: '全部存数' },
  { value: -1, label: '只有首存' },
  { value: 2, label: '二存' },
  { value: 3, label: '三存' },
  { value: 4, label: '四存' },
]

const rows = ref<PatronUser[]>([])
const isLoading = ref(false)
const error = ref('')
const typeFilter = ref('')
const stageFilter = ref(0)
const withdrawFilter = ref<'all' | 'yes' | 'no'>('all')
const keyword = ref('')

const typeOptions = computed(() => [...new Set(rows.value.map((r) => r.patronType).filter(Boolean))])
const matchStage = (r: PatronUser, n: number) => (n === 0 ? true : n === -1 ? r.rechargeCount <= 1 : r.rechargeCount >= n)
const matchOthers = (r: PatronUser) => {
  if (typeFilter.value && r.patronType !== typeFilter.value) return false
  if (withdrawFilter.value === 'yes' && r.withdrawCount < 1) return false
  if (withdrawFilter.value === 'no' && r.withdrawCount >= 1) return false
  const kw = keyword.value.trim().toLowerCase()
  if (kw && !r.userId.toLowerCase().includes(kw) && !r.account.toLowerCase().includes(kw)) return false
  return true
}
const stageCount = (n: number) => rows.value.filter((r) => matchStage(r, n) && matchOthers(r)).length
const filteredRows = computed(() => rows.value.filter((r) => matchStage(r, stageFilter.value) && matchOthers(r)))

const ROW_HEIGHT = 32
const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(filteredRows, ROW_HEIGHT)
watch([typeFilter, stageFilter, withdrawFilter, keyword], () => scrollToTop())

const summary = computed(() => {
  const list = filteredRows.value
  return {
    open: list.reduce((s, r) => s + r.patronOpenAmount, 0),
    recharge: list.reduce((s, r) => s + r.totalRecharge, 0),
    withdraw: list.reduce((s, r) => s + r.totalWithdraw, 0),
  }
})

async function load() {
  isLoading.value = true
  error.value = ''
  try {
    const input = { menu: 'compare' as const, startDate: props.date, endDate: props.date, filters: { firstDepositPatronUsers: true } }
    const res: any = props.remote
      ? await window.browserAPI.tab6.queryAnalytics(input)
      : await window.browserAPI.tab5.queryAnalytics(input)
    if (!res?.ok) throw new Error(res?.error || '查询失败')
    // 数据端旧版本不认这个参数，会返回整张报表（对象）而不是数组
    if (!Array.isArray(res.data)) throw new Error('数据端版本太旧，没有这个查询，请先更新数据端')
    rows.value = res.data
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    isLoading.value = false
  }
}

const stageName = (n: number) => (n <= 0 ? '-' : n === 1 ? '首存' : `${n}存`)
const money = (v: number) => formatNumberWithCommas(v)
const COLUMNS: { label: string; width: number; value: (r: PatronUser) => string | number }[] = [
  { label: '会员ID', width: 14, value: (r) => r.userId },
  { label: '账号', width: 16, value: (r) => r.account },
  { label: '注册来源', width: 14, value: (r) => r.registerSource },
  { label: '注册渠道', width: 14, value: (r) => r.registerChannel },
  { label: '注册时间', width: 20, value: (r) => r.registerTime },
  { label: '首存时间', width: 20, value: (r) => r.firstRechargeTime },
  { label: '首存金额', width: 12, value: (r) => r.firstRechargeAmount },
  { label: '养客类型', width: 10, value: (r) => r.patronType },
  { label: '手动开启次数', width: 10, value: (r) => r.patronOpenCount },
  { label: '养客实际使用', width: 14, value: (r) => r.patronOpenAmount },
  { label: '预设额度', width: 12, value: (r) => r.patronPresetAmount ?? '' },
  { label: '未关闭次数', width: 10, value: (r) => r.patronNotClosedCount ?? '' },
  { label: '养客最后状态', width: 14, value: (r) => r.patronLastStatus },
  { label: '存数', width: 8, value: (r) => stageName(r.rechargeCount) },
  { label: '二存时间', width: 20, value: (r) => r.secondRechargeTime },
  { label: '二存金额', width: 12, value: (r) => r.secondRechargeAmount || '' },
  { label: '三存时间', width: 20, value: (r) => r.thirdRechargeTime },
  { label: '三存金额', width: 12, value: (r) => r.thirdRechargeAmount || '' },
  { label: '累计充值', width: 14, value: (r) => r.totalRecharge },
  { label: '提现次数', width: 10, value: (r) => r.withdrawCount },
  { label: '累计提现', width: 14, value: (r) => r.totalWithdraw },
  { label: '充提差', width: 14, value: (r) => r.netDiff },
  { label: '余额', width: 12, value: (r) => r.balance },
  { label: '最近充值', width: 20, value: (r) => r.lastRechargeTime },
  { label: '最近提现', width: 20, value: (r) => r.lastWithdrawTime },
  { label: '最后登录', width: 20, value: (r) => r.lastLoginTime },
]

function copyIds() {
  void navigator.clipboard.writeText(filteredRows.value.map((r) => r.userId).join('\n'))
}
function exportExcel() {
  if (!filteredRows.value.length) return
  const head: ExcelCellItem[] = COLUMNS.map((c) => ({ value: c.label, isHeader: true }))
  const data = filteredRows.value.map((r) => COLUMNS.map((c) => c.value(r)))
  triggerMultiSheetXlsxDownload(
    [{ name: '首存养客会员', xml: buildWorksheetXml([head, ...data], COLUMNS.map((c) => c.width), 1) }],
    `首存养客会员_${props.date}.xlsx`
  )
}

onMounted(load)
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal-panel">
      <div class="modal-header">
        <span>👥 {{ date }} 首存养客会员（{{ formatNumberWithCommas(rows.length) }} 人）</span>
        <button class="modal-close" @click="emit('close')">×</button>
      </div>

      <div class="filter-bar">
        <input v-model="keyword" class="stage-select kw-input" placeholder="搜会员ID / 账号" />
        <select v-model="typeFilter" class="stage-select">
          <option value="">全部养客类型</option>
          <option v-for="t in typeOptions" :key="t" :value="t">{{ t }}</option>
        </select>
        <select v-model.number="stageFilter" class="stage-select">
          <option v-for="o in STAGE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}（{{ stageCount(o.value) }}）</option>
        </select>
        <select v-model="withdrawFilter" class="stage-select">
          <option value="all">提没提现都要</option>
          <option value="yes">提过现</option>
          <option value="no">没提过现</option>
        </select>
        <span class="filter-count">
          当前 {{ filteredRows.length }} 人 · 养客 {{ money(summary.open) }} · 充值 {{ money(summary.recharge) }} · 提现 {{ money(summary.withdraw) }}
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
              <th>注册来源</th>
              <th>注册时间</th>
              <th>首存时间</th>
              <th class="text-right">首存金额</th>
              <th>养客类型</th>
              <th class="text-right" title="当天被手动开启的次数">开启次数</th>
              <th class="text-right" title="当天开启的养客关闭时的实际使用金额，还没关闭的不算">实际使用</th>
              <th>养客状态</th>
              <th class="text-right">存数</th>
              <th>二存</th>
              <th>三存</th>
              <th class="text-right">累计充值</th>
              <th class="text-right">提现次数</th>
              <th class="text-right">累计提现</th>
              <th class="text-right">充提差</th>
              <th class="text-right">余额</th>
              <th>最近充值</th>
              <th>最近提现</th>
              <th>最后登录</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRows.length === 0">
              <td colspan="22" class="empty-cell">没有符合条件的会员</td>
            </tr>
            <tr v-if="padTop > 0" :style="{ height: `${padTop}px` }"><td colspan="22"></td></tr>
            <tr v-for="{ row: r, index: i } in visibleRows" :key="`${r.userId}-${i}`" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono text-muted">{{ i + 1 }}</td>
              <td class="mono font-bold">{{ r.userId }}</td>
              <td>{{ r.account }}</td>
              <td :title="r.registerChannel">{{ r.registerSource || '-' }}</td>
              <td class="mono">{{ r.registerTime }}</td>
              <td class="mono">{{ r.firstRechargeTime }}</td>
              <td class="text-right mono">{{ money(r.firstRechargeAmount) }}</td>
              <td>{{ r.patronType || '-' }}</td>
              <td class="text-right mono">{{ r.patronOpenCount }}</td>
              <td class="text-right mono text-emerald" :title="`预设额度 ${money(r.patronPresetAmount ?? 0)}${r.patronNotClosedCount ? `，还有 ${r.patronNotClosedCount} 次没关闭` : ''}`">
                {{ money(r.patronOpenAmount) }}<span v-if="r.patronNotClosedCount" class="text-muted">（{{ r.patronNotClosedCount }} 次未关）</span>
              </td>
              <td :title="r.patronLastTime">{{ r.patronLastStatus || '-' }}</td>
              <td class="text-right mono font-bold">{{ stageName(r.rechargeCount) }}</td>
              <td class="mono">{{ r.secondRechargeTime ? `${r.secondRechargeTime.slice(5, 16)} · ${money(r.secondRechargeAmount)}` : '-' }}</td>
              <td class="mono">{{ r.thirdRechargeTime ? `${r.thirdRechargeTime.slice(5, 16)} · ${money(r.thirdRechargeAmount)}` : '-' }}</td>
              <td class="text-right mono highlight-blue">{{ money(r.totalRecharge) }}</td>
              <td class="text-right mono">{{ r.withdrawCount }}</td>
              <td class="text-right mono highlight-amber">{{ money(r.totalWithdraw) }}</td>
              <td class="text-right mono font-bold" :class="r.netDiff >= 0 ? 'text-emerald' : 'text-red'">{{ money(r.netDiff) }}</td>
              <td class="text-right mono">{{ money(r.balance) }}</td>
              <td class="mono">{{ r.lastRechargeTime || '-' }}</td>
              <td class="mono">{{ r.lastWithdrawTime || '-' }}</td>
              <td class="mono">{{ r.lastLoginTime || '-' }}</td>
            </tr>
            <tr v-if="padBottom > 0" :style="{ height: `${padBottom}px` }"><td colspan="22"></td></tr>
          </tbody>
        </table>
      </div>
      <div class="dialog-note">
        实时查询，会员和充值数据是最新的，人数可能和快照里的「首存养客人数」差几个 | 开启次数 / 实际使用只算当天手动开启的，实际使用 = 关闭（手动 / 达成条件 / 超时）时用掉的金额，鼠标放上去看预设额度 |
        存数 = 成功充值笔数 | 鼠标放在注册来源上看注册渠道，放在养客状态上看操作时间
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 999;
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
