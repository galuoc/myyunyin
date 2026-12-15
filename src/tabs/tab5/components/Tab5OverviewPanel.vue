<script setup lang="ts">
import { ref, computed } from 'vue'
import type { Tab5SyncSource, Tab5WarehouseState } from '../../../types/browser'
import {
  formatNumberWithCommas,
  formatRatioValue,
  getUtc7DateByOffset,
} from '../../tab3/utils/formatters'

const SOURCE_LABELS: { source: Tab5SyncSource; label: string; api: string }[] = [
  { source: 'users', label: '会员列表', api: '/user/list' },
  { source: 'recharges', label: '充值列表', api: '/transferMoney/list' },
  { source: 'withdraws', label: '提现列表', api: '/withdraw/list' },
  { source: 'rewards', label: '优惠明细', api: '/rewardRecord/list' },
  { source: 'patrons', label: '养客记录', api: '/v2/user/getUserPatronControlLogList' },
]

const props = defineProps<{
  analyticsData: any
  warehouseState: Tab5WarehouseState
  checkingSource: Tab5SyncSource | ''
  missingCheckResult: any
  /** 只读（Tab6 远程查看）：不显示同步管理入口 */
  readonly?: boolean
}>()

const emit = defineEmits<{
  (e: 'check-missing', payload: { source: Tab5SyncSource; startDate: string; endDate: string }): void
  (
    e: 'resync-source',
    payload: {
      source: Tab5SyncSource
      startDate?: string
      endDate?: string
      resumePending?: boolean
      mode?: 'unclaimed' | 'sonTypes' | 'sonTypesMissing'
      sonGroups?: ('activity' | 'daily')[]
    }
  ): void
  (e: 'stop-sync'): void
  (e: 'clear-table', source: Tab5SyncSource): void
  (e: 'resync-channel-stats', payload: { startDate: string; endDate: string }): void
  (e: 'clear-channel-stats'): void
  (e: 'refresh-vip-levels'): void
  (e: 'close-missing'): void
}>()

// 渠道统计不走 5 表的分页回溯，在同步管理表格里单独占一行
const CHANNEL_STATS_SOURCE = 'channelStats' as const
const channelStats = computed(() => props.warehouseState.channelStats)

// 左上角「数据处理与同步管理」弹窗开关（默认隐藏）
const showSyncDrawer = ref(false)

// unclaimed：优惠明细所选时间段内本地未领取的记录，按会员 ID 一个一个查，刷新领取状态
// sonTypes：按创建日期逐天同步小类（活动领取 6-8 / 11 / 12 / 13 / 15 / 16 / 17 / 55，每日任务 10-29 / 31 / 36）
// sonTypesMissing：补缺小类，不用选日期，只同步本地还有小类没写上的那些创建日期
const dateModalMode = ref<'check' | 'resync' | 'unclaimed' | 'sonTypes' | 'sonTypesMissing' | ''>('')
/** 小类同步 / 补缺小类要同步哪几组：活动领取小类已经同步好了，默认只勾每日任务 */
const sonGroupActivity = ref(false)
const sonGroupDaily = ref(true)
const isSonMode = computed(() => dateModalMode.value === 'sonTypes' || dateModalMode.value === 'sonTypesMissing')
const dateModalSource = ref<Tab5SyncSource | typeof CHANNEL_STATS_SOURCE | ''>('')
const dateModalLabel = ref('')
const modalStartDate = ref(getUtc7DateByOffset(0))
const modalEndDate = ref(getUtc7DateByOffset(0))
const resyncAllWindow = ref(false)

function openDateModal(mode: 'check' | 'resync' | 'unclaimed' | 'sonTypes' | 'sonTypesMissing', source: Tab5SyncSource | typeof CHANNEL_STATS_SOURCE, label: string) {
  dateModalMode.value = mode
  dateModalSource.value = source
  dateModalLabel.value = label
  modalStartDate.value = getUtc7DateByOffset(0)
  modalEndDate.value = getUtc7DateByOffset(0)
  resyncAllWindow.value = false
}

// 点「重同步」：有未完成的按日期段重同步时先询问是否继续，取消则重新选择日期段
function onResyncClick(source: Tab5SyncSource, label: string) {
  const pending = props.warehouseState.pendingResyncs?.[source]
  if (pending) {
    const doneText =
      pending.resumeDate > pending.startDate ? `，已完成到 ${addDays(pending.resumeDate, -1)}` : ''
    if (
      window.confirm(
        `「${label}」上次重同步 ${pending.startDate} ~ ${pending.endDate} 未完成${doneText}。\n\n` +
        `确定：从 ${pending.resumeDate} 继续同步到 ${pending.endDate}\n取消：重新选择时间`
      )
    ) {
      emit('resync-source', { source, resumePending: true })
      return
    }
  }
  openDateModal('resync', source, label)
}

function addDays(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

function setModalQuickRange(offsetStart: number, offsetEnd = 0, isFullWindow = false) {
  modalStartDate.value = getUtc7DateByOffset(offsetStart)
  modalEndDate.value = getUtc7DateByOffset(offsetEnd)
  resyncAllWindow.value = isFullWindow
}

function closeDateModal() {
  dateModalMode.value = ''
  dateModalSource.value = ''
}

function submitDateModal() {
  if (!dateModalSource.value || !dateModalMode.value) return
  const mode = dateModalMode.value
  const s = dateModalSource.value
  const start = modalStartDate.value
  const end = modalEndDate.value >= start ? modalEndDate.value : start
  const isAll = resyncAllWindow.value
  closeDateModal()
  if (s === CHANNEL_STATS_SOURCE) {
    emit('resync-channel-stats', { startDate: start, endDate: end })
    return
  }
  if (mode === 'check') {
    emit('check-missing', { source: s, startDate: start, endDate: end })
  } else if (mode === 'unclaimed') {
    emit('resync-source', { source: s, startDate: start, endDate: end, mode })
  } else if (mode === 'sonTypes' || mode === 'sonTypesMissing') {
    const sonGroups: ('activity' | 'daily')[] = [
      ...(sonGroupActivity.value ? (['activity'] as const) : []),
      ...(sonGroupDaily.value ? (['daily'] as const) : []),
    ]
    emit(
      'resync-source',
      mode === 'sonTypes' ? { source: s, startDate: start, endDate: end, mode, sonGroups } : { source: s, mode, sonGroups }
    )
  } else {
    emit(
      'resync-source',
      isAll ? { source: s } : { source: s, startDate: start, endDate: end }
    )
  }
}

// 窗口内本地条数 vs 远端总数（远端为最近一次同步时的值，增量期间几条的差异属于正常时间差）
function windowDiff(source: Tab5SyncSource): { text: string; cls: string } {
  const remote = props.warehouseState.syncStates[source]?.totalRemote ?? 0
  const local = props.warehouseState.windowCounts?.[source] ?? 0
  const diff = local - remote
  if (diff === 0) return { text: '一致', cls: 'text-emerald' }
  if (diff < 0) return { text: `缺 ${formatNumberWithCommas(-diff)}`, cls: 'text-red' }
  return { text: `多 ${formatNumberWithCommas(diff)}`, cls: 'highlight-amber' }
}

function confirmAndClear(source: Tab5SyncSource, label: string) {
  if (
    window.confirm(
      `确认清空「${label}」本地全部数据？\n清空后将重置该表回溯进度，可随时点击「↻ 重同步」重新拉取。`
    )
  ) {
    emit('clear-table', source)
  }
}

function confirmAndClearChannelStats() {
  if (window.confirm('确认清空「渠道统计」本地全部数据？\n清空后下一轮同步会自动重新补拉近 150 天。')) {
    emit('clear-channel-stats')
  }
}

const rebateRows = computed<any[]>(() => props.analyticsData?.dailyRebateStats || [])

/** 平均用户充值：区间成功充值金额 ÷ 充值人数；人均笔数、每笔金额 */
const avgRecharge = computed(() => {
  const d = props.analyticsData || {}
  const users = Number(d.rechargeUsers ?? 0)
  const orders = Number(d.rechargeSuccessOrders ?? 0)
  const amount = Number(d.rechargeAmount ?? 0)
  return {
    amount: users > 0 ? Number((amount / users).toFixed(2)) : 0,
    orders: users > 0 ? Number((orders / users).toFixed(2)) : 0,
    perOrder: orders > 0 ? Number((amount / orders).toFixed(2)) : 0,
  }
})

const rebateSummary = computed(() => {
  let dep = 0
  let reb = 0
  let newDep = 0
  let newReb = 0
  let oldDep = 0
  let oldReb = 0
  for (const r of rebateRows.value) {
    dep += Number(r.depositAmount ?? 0)
    reb += Number(r.rebateAmount ?? 0)
    newDep += Number(r.newDepositAmount ?? 0)
    newReb += Number(r.newRebateAmount ?? 0)
    oldDep += Number(r.oldDepositAmount ?? 0)
    oldReb += Number(r.oldRebateAmount ?? 0)
  }
  return {
    dep: Number(dep.toFixed(2)),
    reb: Number(reb.toFixed(2)),
    ratio: dep > 0 ? reb / dep : 0,
    newDep: Number(newDep.toFixed(2)),
    newReb: Number(newReb.toFixed(2)),
    newRatio: newDep > 0 ? newReb / newDep : 0,
    oldDep: Number(oldDep.toFixed(2)),
    oldReb: Number(oldReb.toFixed(2)),
    oldRatio: oldDep > 0 ? oldReb / oldDep : 0,
  }
})
</script>

<template>
  <!-- 左上角数据处理入口条 -->
  <div v-if="!readonly" class="home-toolbar">
    <button
      class="sync-trigger-btn"
      :class="{ busy: warehouseState.isSyncing || Boolean(checkingSource) }"
      title="点击展开 6 张核心表同步进度、查缺漏、单表重同步、清理与同步日志"
      @click="showSyncDrawer = true"
    >
      <span
        class="trigger-dot"
        :class="
          warehouseState.isSyncing || Boolean(checkingSource)
            ? 'dot-busy'
            : warehouseState.isAutoSyncEnabled
              ? 'dot-on'
              : 'dot-off'
        "
      ></span>
      <span>⚙️ 数据处理与同步管理</span>
      <span class="trigger-badge mono">
        {{
          checkingSource
            ? '核对中...'
            : warehouseState.isSyncing
              ? '同步中...'
              : `${SOURCE_LABELS.length + (channelStats ? 1 : 0)} 表`
        }}
      </span>
    </button>
    <span class="panel-note mono">{{ warehouseState.dbPath }}</span>
  </div>

  <!-- 核心 KPI 卡片 -->
  <div v-if="analyticsData" class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">区间充值用户 / 首充</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(analyticsData.rechargeUsers) }}</div>
      <div class="kpi-sub">
        首充 {{ formatNumberWithCommas(analyticsData.firstDepositUsers) }} 人 · 首充额
        {{ formatNumberWithCommas(analyticsData.firstDepositAmount) }} · 注册
        {{ formatNumberWithCommas(analyticsData.newUsers) }}
      </div>
    </div>
    <div class="kpi-card accent-blue">
      <div class="kpi-label">充值成功总额</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(analyticsData.rechargeAmount) }}</div>
      <div class="kpi-sub">
        成功 {{ formatNumberWithCommas(analyticsData.rechargeSuccessOrders) }}/{{
          formatNumberWithCommas(analyticsData.rechargeOrders)
        }}
        单 ({{ formatRatioValue(analyticsData.rechargeSuccessRate) }}) ·
        {{ formatNumberWithCommas(analyticsData.rechargeUsers) }} 人
      </div>
    </div>
    <div class="kpi-card accent-amber">
      <div class="kpi-label">提现成功总额</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(analyticsData.withdrawAmount) }}</div>
      <div class="kpi-sub">
        成功 {{ formatNumberWithCommas(analyticsData.withdrawSuccessOrders) }}/{{
          formatNumberWithCommas(analyticsData.withdrawOrders)
        }}
        单 ({{ formatRatioValue(analyticsData.withdrawSuccessRate) }}) ·
        {{ formatNumberWithCommas(analyticsData.withdrawUsers) }} 人
      </div>
    </div>
    <div class="kpi-card" :class="analyticsData.netDiff >= 0 ? 'accent-emerald' : 'accent-red'">
      <div class="kpi-label">充提差 / 盈余率</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(analyticsData.netDiff) }}</div>
      <div class="kpi-sub">
        盈余率 {{ formatRatioValue(analyticsData.surplusRate) }} · 手续费
        {{ formatNumberWithCommas(analyticsData.withdrawFee) }}
      </div>
    </div>
    <div class="kpi-card accent-purple">
      <div class="kpi-label">优惠彩金总额</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(analyticsData.rewardAmount) }}</div>
      <div class="kpi-sub">
        <template v-if="analyticsData.patronAmount !== undefined">
          优惠 {{ formatNumberWithCommas(analyticsData.rewardOnlyAmount) }} + 养客
          {{ formatNumberWithCommas(analyticsData.patronAmount) }} ·
        </template>
        <span v-else class="text-red" title="查数据的程序是旧版本，优惠彩金总额没有算养客；更新并重启后会含养客">未含养客（数据端旧版本）·</span>
        占充值 {{ formatRatioValue(analyticsData.rewardToDepositRatio) }} · 已领
        {{ formatNumberWithCommas(analyticsData.rewardClaimedRecords) }}/{{
          formatNumberWithCommas(analyticsData.rewardRecords)
        }}
      </div>
    </div>
    <div class="kpi-card accent-amber">
      <div class="kpi-label">平均用户充值金额</div>
      <div class="kpi-val mono">{{ formatNumberWithCommas(avgRecharge.amount) }}</div>
      <div class="kpi-sub">
        充值 {{ formatNumberWithCommas(analyticsData.rechargeAmount) }} ÷
        {{ formatNumberWithCommas(analyticsData.rechargeUsers) }} 人 · 人均
        {{ avgRecharge.orders }} 笔 · 每笔 {{ formatNumberWithCommas(avgRecharge.perOrder) }}
      </div>
    </div>
  </div>

  <!-- KPI 卡片下面插入的内容（Tab6 首页看板） -->
  <slot name="after-kpi" />

  <!-- 首页核心列表：近 7 日全体用户 & 新用户（截至当日提现 ≤ 2 次）每日充值与返水占充值比例 -->
  <div class="panel-card">
    <div class="panel-header filter-header">
      <span>📊 每日充值与返水占充值比例（最多近 7 日 · 全体 vs 新用户）</span>
      <span class="panel-note">
        新用户定义：截至当天累计成功提现 ≤ 2 次（返水取 taskType=8 返水领取）
      </span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>日期</th>
            <th class="text-right">全体充值 (人数)</th>
            <th class="text-right">全体返水 (人数)</th>
            <th class="text-right">全体返水占充值</th>
            <th class="text-right" title="截至当天累计成功提现 ≤ 2 次的用户">新用户充值 (人数)</th>
            <th class="text-right" title="截至当天累计成功提现 ≤ 2 次的用户">新用户返水 (人数)</th>
            <th class="text-right" title="新用户返水总额 / 新用户充值总额">新用户返水占充值</th>
            <th class="text-right" title="截至当天累计成功提现 > 2 次的老用户">老用户返水占充值</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rebateRows.length === 0">
            <td colspan="8" class="empty-cell">当前日期区间暂无充值或返水数据</td>
          </tr>
          <tr v-for="r in rebateRows" :key="r.date">
            <td class="mono font-bold">{{ r.date }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(r.depositAmount) }}
              <span class="text-xs text-muted">({{ r.depositUsers }})</span>
            </td>
            <td class="text-right mono highlight-purple">
              {{ formatNumberWithCommas(r.rebateAmount) }}
              <span class="text-xs text-muted">({{ r.rebateUsers }})</span>
            </td>
            <td class="text-right mono font-bold highlight-amber">
              {{ formatRatioValue(r.rebateRatio) }}
            </td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(r.newDepositAmount) }}
              <span class="text-xs text-muted">({{ r.newDepositUsers }})</span>
            </td>
            <td class="text-right mono highlight-purple">
              {{ formatNumberWithCommas(r.newRebateAmount) }}
              <span class="text-xs text-muted">({{ r.newRebateUsers }})</span>
            </td>
            <td class="text-right mono font-bold text-emerald">
              {{ formatRatioValue(r.newRebateRatio) }}
            </td>
            <td class="text-right mono text-muted">
              {{ formatRatioValue(r.oldRebateRatio) }}
              <span class="text-xs">({{ formatNumberWithCommas(r.oldRebateAmount) }})</span>
            </td>
          </tr>
        </tbody>
        <tfoot v-if="rebateRows.length > 0">
          <tr class="summary-foot-row">
            <td class="font-bold">近 {{ rebateRows.length }} 日合计</td>
            <td class="text-right mono font-bold highlight-blue">
              {{ formatNumberWithCommas(rebateSummary.dep) }}
            </td>
            <td class="text-right mono font-bold highlight-purple">
              {{ formatNumberWithCommas(rebateSummary.reb) }}
            </td>
            <td class="text-right mono font-bold highlight-amber">
              {{ formatRatioValue(rebateSummary.ratio) }}
            </td>
            <td class="text-right mono font-bold highlight-blue">
              {{ formatNumberWithCommas(rebateSummary.newDep) }}
            </td>
            <td class="text-right mono font-bold highlight-purple">
              {{ formatNumberWithCommas(rebateSummary.newReb) }}
            </td>
            <td class="text-right mono font-bold text-emerald">
              {{ formatRatioValue(rebateSummary.newRatio) }}
            </td>
            <td class="text-right mono font-bold text-muted">
              {{ formatRatioValue(rebateSummary.oldRatio) }}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  </div>

  <!-- 数据处理与同步管理弹窗（点击左上角按钮弹出） -->
  <div v-if="showSyncDrawer && !readonly" class="modal-mask" @click.self="showSyncDrawer = false">
    <div class="sync-modal-card">
      <div class="modal-header">
        <span>⚙️ 数据处理与 6 表同步管理</span>
        <button class="modal-close" @click="showSyncDrawer = false">×</button>
      </div>
      <div class="sync-modal-body">
        <div class="panel-card">
          <div class="panel-header">
            <span>🔄 6 张核心表同步进度（从最后一页往前拉取，完成后每 3 分钟增量同步；渠道统计按天同步）</span>
            <span class="mono panel-note">{{ warehouseState.dbPath }}</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>数据表</th>
                  <th>接口</th>
                  <th class="text-right" title="同步窗口内的本地条数，口径与远端一致">本地（近3月）</th>
                  <th class="text-right">远端（近3月）</th>
                  <th class="text-right">差异</th>
                  <th>回溯状态</th>
                  <th>最近错误</th>
                  <th class="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in SOURCE_LABELS" :key="s.source">
                  <td class="font-bold">{{ s.label }}</td>
                  <td class="mono text-muted">{{ s.api }}</td>
                  <td
                    class="text-right mono highlight-blue"
                    :title="`整表共 ${formatNumberWithCommas(warehouseState.tableCounts[s.source])} 条（含窗口外历史数据）`"
                  >
                    {{ formatNumberWithCommas(warehouseState.windowCounts?.[s.source] ?? 0) }}
                  </td>
                  <td class="text-right mono">
                    {{ formatNumberWithCommas(warehouseState.syncStates[s.source]?.totalRemote ?? 0) }}
                  </td>
                  <td class="text-right mono" :class="windowDiff(s.source).cls">
                    {{ windowDiff(s.source).text }}
                  </td>
                  <td>
                    <span
                      class="pill"
                      :class="warehouseState.syncStates[s.source]?.backfillDone ? 'pill-ok' : 'pill-warn'"
                    >
                      {{
                        warehouseState.syncStates[s.source]?.backfillDone
                          ? '✅ 回溯完成 (增量中)'
                          : warehouseState.syncStates[s.source]?.windowStartDate?.startsWith('DAY:')
                            ? `⏳ 回溯 ${warehouseState.syncStates[s.source].windowStartDate.slice(4)} 第 ${warehouseState.syncStates[s.source].nextPage || 1} 页`
                            : warehouseState.syncStates[s.source]?.windowStartDate?.startsWith('CHUNK:')
                              ? `⏳ 第 ${Number(warehouseState.syncStates[s.source].windowStartDate.split(':')[1] || 0) + 1} 段 第 ${warehouseState.syncStates[s.source].nextPage || 1} 页`
                              : warehouseState.syncStates[s.source]?.nextPage > 0
                                ? `⏳ 回溯至第 ${warehouseState.syncStates[s.source].nextPage} 页`
                                : '待启动'
                      }}
                    </span>
                  </td>
                  <td class="text-red text-xs">
                    {{ warehouseState.syncStates[s.source]?.lastError || '-' }}
                  </td>
                  <td class="text-right">
                    <div class="row-actions">
                      <button
                        v-if="checkingSource === s.source"
                        class="btn-mini btn-stop"
                        title="立即停止当前查缺漏任务"
                        @click="emit('stop-sync')"
                      >
                        ⏹ 停止核对
                      </button>
                      <button
                        v-else
                        class="btn-mini"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        title="选择日期段二分跳页比对远端与本地主键，查出缺漏 ID 并自动补齐"
                        @click="openDateModal('check', s.source, s.label)"
                      >
                        🔍 查缺漏并补齐
                      </button>
                      <button
                        v-if="warehouseState.isSyncing && warehouseState.resyncingSource === s.source"
                        class="btn-mini btn-stop"
                        title="立即停止当前单表重同步（等待当前页完成后安全退出）"
                        @click="emit('stop-sync')"
                      >
                        ⏹ 停止
                      </button>
                      <button
                        v-else
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        :title="
                          warehouseState.pendingResyncs?.[s.source]
                            ? `上次重同步 ${warehouseState.pendingResyncs[s.source]!.startDate} ~ ${warehouseState.pendingResyncs[s.source]!.endDate} 未完成，点击可选择继续`
                            : `选择日期段单独重新同步「${s.label}」（不影响其他表）`
                        "
                        @click="onResyncClick(s.source, s.label)"
                      >
                        ↻ 重同步<span v-if="warehouseState.pendingResyncs?.[s.source]" class="highlight-amber">（未完成）</span>
                      </button>
                      <button
                        v-if="s.source === 'rewards' && !(warehouseState.isSyncing && warehouseState.resyncingSource === s.source)"
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        title="所选时间段内本地仍未领取的优惠（所有大类），按会员 ID 一个一个查，刷新领取状态"
                        @click="openDateModal('unclaimed', s.source, '优惠明细未领取')"
                      >
                        ↻ 未领取同步
                      </button>
                      <button
                        v-if="s.source === 'rewards' && !(warehouseState.isSyncing && warehouseState.resyncingSource === s.source)"
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        title="按创建日期逐天同步小类：活动领取 6-8 / 6-11 / 6-12 / 6-13 / 6-15 / 6-16 / 6-17 / 6-55，每日任务 10-29 / 10-31 / 10-36（报表二拆分用）"
                        @click="openDateModal('sonTypes', s.source, '活动领取小类')"
                      >
                        ↻ 小类同步
                      </button>
                      <button
                        v-if="s.source === 'rewards' && !(warehouseState.isSyncing && warehouseState.resyncingSource === s.source)"
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        title="不用选日期：找出本地还有小类没写上的创建日期（红包雨、app签到、每日亏损、每日累计充值等子 ID 是 0 的），只同步这几天"
                        @click="openDateModal('sonTypesMissing', s.source, '缺小类的日期')"
                      >
                        ↻ 补缺小类
                      </button>
                      <button
                        v-if="s.source === 'rewards'"
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        title="不请求后台：按本地优惠明细里的「VIP领取 / VIP升级」奖励（每升一级一条，金额对应等级），把会员表里还是旧等级的会员调上去，只往上调"
                        @click="emit('refresh-vip-levels')"
                      >
                        ⬆️ 更新VIP等级
                      </button>
                      <button
                        class="btn-mini btn-danger"
                        :disabled="Boolean(checkingSource) || warehouseState.isSyncing"
                        :title="`清空「${s.label}」本地全部数据并重置回溯进度`"
                        @click="confirmAndClear(s.source, s.label)"
                      >
                        🗑️ 清理
                      </button>
                    </div>
                  </td>
                </tr>
                <tr v-if="channelStats">
                  <td class="font-bold">渠道统计</td>
                  <td class="mono text-muted">/register/channel/static/list</td>
                  <td
                    class="text-right mono highlight-blue"
                    :title="`共 ${channelStats.dayCount} 天，${channelStats.minDate || '-'} ~ ${channelStats.maxDate || '-'}`"
                  >
                    {{ formatNumberWithCommas(channelStats.count) }}
                  </td>
                  <td class="text-right mono text-muted" title="按天同步，接口不提供跨天总数">
                    {{ channelStats.dayCount }} 天
                  </td>
                  <td
                    class="text-right mono"
                    :class="channelStats.missingDays > 0 ? 'text-red' : 'text-emerald'"
                    title="本地最早日期到昨天之间没有数据的天数（今天每轮刷新，不计入）"
                  >
                    {{ channelStats.count === 0 ? '-' : channelStats.missingDays > 0 ? `缺 ${channelStats.missingDays} 天` : '一致' }}
                  </td>
                  <td>
                    <span class="pill" :class="channelStats.isSyncing || channelStats.count === 0 ? 'pill-warn' : 'pill-ok'">
                      {{
                        channelStats.isSyncing
                          ? '⏳ 重同步中...'
                          : channelStats.count === 0
                            ? '待同步'
                            : `✅ ${channelStats.minDate} 起（${channelStats.lastSyncText}）`
                      }}
                    </span>
                  </td>
                  <td class="text-red text-xs">{{ channelStats.lastError || '-' }}</td>
                  <td class="text-right">
                    <div class="row-actions">
                      <button
                        v-if="channelStats.isSyncing"
                        class="btn-mini btn-stop"
                        title="停止渠道统计重同步（当前这一天拉完后退出）"
                        @click="emit('stop-sync')"
                      >
                        ⏹ 停止
                      </button>
                      <button
                        v-else
                        class="btn-mini btn-resync"
                        :disabled="Boolean(checkingSource)"
                        title="选择日期段重新拉取渠道统计（覆盖更新，不影响其他表）"
                        @click="openDateModal('resync', CHANNEL_STATS_SOURCE, '渠道统计')"
                      >
                        ↻ 重同步
                      </button>
                      <button
                        class="btn-mini btn-danger"
                        :disabled="channelStats.isSyncing"
                        title="清空渠道统计本地全部数据，下一轮同步自动重新补拉"
                        @click="confirmAndClearChannelStats"
                      >
                        🗑️ 清理
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-if="missingCheckResult" class="missing-panel">
            <div class="missing-header">
              <span>
                🔍 二分定位 [{{ missingCheckResult.source }}]（仅查
                <b class="highlight-blue">
                  {{ missingCheckResult.scannedPages }}/{{ missingCheckResult.totalPages }}
                </b>
                页）：远端
                <b>{{ formatNumberWithCommas(missingCheckResult.remoteTotal) }}</b> 条 · 本地
                <b>{{ formatNumberWithCommas(missingCheckResult.localBefore) }}</b> →
                <b class="text-emerald">{{ formatNumberWithCommas(missingCheckResult.localAfter) }}</b>
                条 · 发现缺漏 <b class="highlight-amber">{{ missingCheckResult.missingCount }}</b> 条
                <template v-if="missingCheckResult.repairedCount > 0">
                  （已自动补齐 {{ missingCheckResult.repairedCount }} 条）
                </template>
                <template v-if="missingCheckResult.error">
                  · <span class="text-red">{{ missingCheckResult.error }}</span>
                </template>
              </span>
              <button class="btn-mini" @click="emit('close-missing')">关闭</button>
            </div>
            <div v-if="missingCheckResult.missingItems?.length > 0" class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>缺漏 ID</th>
                    <th>会员账号</th>
                    <th class="text-right">金额</th>
                    <th>状态</th>
                    <th>创建时间</th>
                    <th>完成时间</th>
                    <th class="text-right">所在页码</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in missingCheckResult.missingItems" :key="m.key">
                    <td class="mono font-bold highlight-amber">{{ m.key }}</td>
                    <td class="mono">{{ m.account }}</td>
                    <td class="text-right mono">{{ formatNumberWithCommas(m.amount) }}</td>
                    <td>{{ m.status }}</td>
                    <td class="mono text-xs text-muted">{{ m.createTime || '-' }}</td>
                    <td class="mono text-xs text-muted">{{ m.completeTime || '-' }}</td>
                    <td class="text-right mono">第 {{ m.page }} 页</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-else-if="missingCheckResult.ok" class="empty-box">
              ✅ 远端全部记录均已存在于本地数据库，无缺漏 ID。
            </div>
          </div>
        </div>

        <div class="panel-card">
          <div class="panel-header">
            <span>📝 最近同步日志</span>
          </div>
          <div v-if="warehouseState.logs.length === 0" class="empty-box">
            暂无同步日志，点击左侧「启动定时拉取 (1分钟)」开始采集数据
          </div>
          <div v-else class="log-list">
            <div
              v-for="(log, idx) in warehouseState.logs"
              :key="idx"
              class="log-row"
              :class="log.ok ? 'log-ok' : 'log-err'"
            >
              <span class="mono log-time">{{ log.timeText }}</span>
              <span class="log-msg">{{ log.message }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 查缺漏 / 重同步 时间段选择弹窗 -->
  <div v-if="dateModalSource" class="modal-mask modal-mask-top" @click.self="closeDateModal">
    <div class="modal-card">
      <div class="modal-header">
        <span>
          {{
            dateModalMode === 'check'
              ? '🔍 查缺漏并补齐'
              : dateModalMode === 'unclaimed'
                ? '↻ 未领取同步'
                : dateModalMode === 'sonTypes'
                  ? '↻ 小类同步'
                  : dateModalMode === 'sonTypesMissing'
                    ? '↻ 补缺小类'
                    : '↻ 单独重新同步'
          }}
          — {{ dateModalLabel }}
        </span>
        <button class="modal-close" @click="closeDateModal">×</button>
      </div>
      <div class="modal-body">
        <div v-if="isSonMode" class="son-group-row">
          <label><input v-model="sonGroupActivity" type="checkbox" /> 活动领取小类（6-8 / 6-11 / 6-12 / 6-13 / 6-15 / 6-16 / 6-17 / 6-55）</label>
          <label><input v-model="sonGroupDaily" type="checkbox" /> 每日任务小类（10-29 / 10-31 / 10-36）</label>
        </div>
        <div v-if="dateModalMode !== 'sonTypesMissing'" class="modal-quick-row">
          <button class="btn-mini" @click="setModalQuickRange(0, 0, false)">今天</button>
          <button class="btn-mini" @click="setModalQuickRange(-1, -1, false)">昨天</button>
          <button class="btn-mini" @click="setModalQuickRange(-2, 0, false)">近3天</button>
          <button class="btn-mini" @click="setModalQuickRange(-6, 0, false)">近7天</button>
          <button class="btn-mini" @click="setModalQuickRange(-29, 0, false)">近30天</button>
          <button class="btn-mini" @click="setModalQuickRange(-89, 0, true)">全部近90天</button>
        </div>
        <div v-if="dateModalMode !== 'sonTypesMissing'" class="modal-date-row">
          <input
            v-model="modalStartDate"
            type="date"
            class="search-input mono"
            @change="resyncAllWindow = false"
          />
          <span class="text-muted">至</span>
          <input
            v-model="modalEndDate"
            type="date"
            class="search-input mono"
            @change="resyncAllWindow = false"
          />
        </div>
        <div class="text-xs text-muted">
          <template v-if="dateModalMode === 'check'">
            仅在所选时间段内二分比对远端与本地主键，发现缺漏自动补齐（核对过程中可随时点击「⏹ 停止核对」中止）。
          </template>
          <template v-else-if="dateModalMode === 'unclaimed'">
            所选创建日期段内本地仍是「未领取」的优惠记录（所有大类），按会员 ID 去重后一个一个查（不并发），查到的记录刷新领取状态；会员多时耗时较长，可随时点击「⏹ 停止」。
          </template>
          <template v-else-if="dateModalMode === 'sonTypes'">
            按创建日期逐天，把勾选的小类各查一遍，查到的记录入库并写上小类，报表二才能拆开这几列；每天每个小类至少一次请求，可随时点击「⏹ 停止」。
          </template>
          <template v-else-if="dateModalMode === 'sonTypesMissing'">
            不用选日期：找出本地还有勾选的小类没写上（子 ID 是 0，如红包雨、每日累计充值）的记录，按「创建日期 + 会员 ID + 小类」一组一组查（不并发）；可随时点击「⏹ 停止」。
          </template>
          <template v-else>
            仅重新拉取并覆盖更新所选时间段内的「{{ dateModalLabel }}」数据，不影响其他表与其他日期（拉取中可随时点击「⏹ 停止」）。
          </template>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn-mini" @click="closeDateModal">取消</button>
        <button
          class="btn-mini btn-primary-modal"
          :disabled="isSonMode && !sonGroupActivity && !sonGroupDaily"
          @click="submitDateModal"
        >
          {{
            dateModalMode === 'check'
              ? '🔍 确认开始核对'
              : dateModalMode === 'unclaimed'
                ? '↻ 确认开始未领取同步'
                : dateModalMode === 'sonTypes'
                  ? '↻ 确认开始小类同步'
                  : dateModalMode === 'sonTypesMissing'
                    ? '↻ 确认开始补缺小类'
                    : '↻ 确认开始重同步'
          }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.home-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
}
.sync-trigger-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 13px;
  border-radius: 8px;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #1e293b;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.sync-trigger-btn:hover {
  background: #f1f5f9;
  border-color: #3b82f6;
  color: #0f172a;
}
.sync-trigger-btn.busy {
  border-color: rgba(59, 130, 246, 0.7);
  background: rgba(219,234,254,0.7);
}
.trigger-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.dot-on { background: #10b981; }
.dot-off { background: #64748b; }
.dot-busy { background: #3b82f6; animation: pulse-b 1s infinite; }
@keyframes pulse-b {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.trigger-badge {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.18);
  color: #2563eb;
}

.summary-foot-row td {
  background: rgba(219,234,254,0.7);
  border-top: 1px solid #cbd5e1;
}

.row-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.btn-resync {
  color: #2563eb;
  border-color: rgba(59, 130, 246, 0.45);
  background: rgba(37, 99, 235, 0.14);
}
.btn-resync:hover:not(:disabled) {
  background: rgba(37, 99, 235, 0.3);
  color: #0f172a;
}
.btn-danger {
  color: #b91c1c;
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(220, 38, 38, 0.12);
}
.btn-danger:hover:not(:disabled) {
  background: rgba(220, 38, 38, 0.3);
  color: #0f172a;
}
.btn-stop {
  color: #ffffff;
  border-color: #ef4444;
  background: #dc2626;
  font-weight: 600;
}
.btn-stop:hover {
  background: #b91c1c;
}

.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15,23,42,0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 999;
}
.modal-mask-top {
  z-index: 1050;
}
.sync-modal-card {
  width: 1080px;
  max-width: 94vw;
  max-height: 88vh;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 24px 60px rgba(15,23,42,0.12);
}
.sync-modal-body {
  padding: 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.modal-card {
  width: 420px;
  max-width: 92vw;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 20px 50px rgba(15,23,42,0.12);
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
.modal-close:hover {
  color: #0f172a;
}
.modal-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.son-group-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
  font-size: 12px;
}
.son-group-row label {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.modal-quick-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.modal-date-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.modal-date-row .search-input {
  flex: 1;
}
.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  background: #f8fafc;
  border-top: 1px solid #e2e8f0;
}
.btn-primary-modal {
  background: #2563eb;
  border-color: #3b82f6;
  color: #ffffff;
  font-weight: 600;
}
.btn-primary-modal:hover {
  background: #1d4ed8;
}
</style>
