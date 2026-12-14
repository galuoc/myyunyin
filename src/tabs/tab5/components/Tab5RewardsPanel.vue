<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'
import Tab5RewardsComparePanel from './Tab5RewardsComparePanel.vue'

const props = defineProps<{
  /** { rows, totalRecharge }；Tab6 连旧版本主机时可能只有 rows 数组 */
  data: any
  /** 页面上选的日期（时段对比默认用它当「调整后」） */
  startDate?: string
  endDate?: string
  /** 时段对比自己查另一段时间；不传就没有对比菜单 */
  query?: (input: { menu: 'rewards'; startDate: string; endDate: string }) => Promise<any>
}>()

type RewardsView = 'breakdown' | 'compare'
const view = ref<RewardsView>('breakdown')
const canCompare = computed(() => !!props.query && !!props.startDate && !!props.endDate)

const rows = computed<any[]>(() => (Array.isArray(props.data) ? props.data : props.data?.rows || []))
const totalRecharge = computed<number | null>(() =>
  Array.isArray(props.data) || props.data?.totalRecharge === undefined ? null : Number(props.data.totalRecharge)
)
/** 数据来源的程序还是旧版本：返回的行里没有 isPatron 字段，也就没有养客 */
const missingPatron = computed(() => rows.value.length > 0 && rows.value.every((r) => r.isPatron === undefined))
const totalBonus = computed(() => Number(rows.value.reduce((s, r) => s + Number(r.totalAmount ?? 0), 0).toFixed(2)))
const bonusRatio = computed(() =>
  totalRecharge.value && totalRecharge.value > 0 ? totalBonus.value / totalRecharge.value : null
)
/** 数据来源的程序还是旧版本：返回的行里没有领取金额 */
const missingClaimed = computed(() => rows.value.length > 0 && rows.value.every((r) => r.claimedAmount === undefined))
/** 总领取：按领取时间落在区间内的已领取金额（养客 = 区间内关闭的实际使用金额），不一定是区间内发的 */
const totalClaimed = computed(() =>
  missingClaimed.value ? null : Number(rows.value.reduce((s, r) => s + Number(r.claimedAmount ?? 0), 0).toFixed(2))
)
const claimedRatio = computed(() =>
  totalClaimed.value !== null && totalRecharge.value && totalRecharge.value > 0 ? totalClaimed.value / totalRecharge.value : null
)
const CLAIMED_USERS_TITLE = '和领取金额同口径：领取时间在所选范围内的会员数（去重）；养客 = 这几天关闭养客的会员数'
const CLAIMED_TITLE = '按领取时间算：领取时间在所选范围内的已领取金额，前几天发、这几天领的也算；养客 = 这几天关闭的养客实际使用金额'
</script>

<template>
  <div class="panel-card">
    <div v-if="canCompare" class="rw-menu">
      <button class="rw-menu-item" :class="{ active: view === 'breakdown' }" @click="view = 'breakdown'">
        📋 类型拆解
      </button>
      <button class="rw-menu-item" :class="{ active: view === 'compare' }" @click="view = 'compare'">
        📈 时段对比
        <span class="rw-menu-sub">活动调整前后</span>
      </button>
    </div>

    <Tab5RewardsComparePanel
      v-if="view === 'compare' && canCompare"
      :key="`${startDate}~${endDate}`"
      :start-date="startDate!"
      :end-date="endDate!"
      :query="query!"
    />

    <template v-else>
    <div class="panel-header">
      <span>🎁 优惠彩金类型拆解</span>
      <div class="bonus-summary">
        <span title="按发布日期算：所选范围内发的全部彩金（含未领取）；养客 = 手动开启预设金额">总赠送 <b class="mono highlight-purple">{{ formatNumberWithCommas(totalBonus) }}</b></span>
        <span :title="CLAIMED_TITLE">总领取 <b class="mono highlight-purple">{{ totalClaimed === null ? '-' : formatNumberWithCommas(totalClaimed) }}</b></span>
        <span>总充值 <b class="mono">{{ totalRecharge === null ? '-' : formatNumberWithCommas(totalRecharge) }}</b></span>
        <span>赠送占总充值 <b class="mono text-emerald">{{ bonusRatio === null ? '-' : formatRatioValue(bonusRatio) }}</b></span>
        <span>领取占总充值 <b class="mono text-emerald">{{ claimedRatio === null ? '-' : formatRatioValue(claimedRatio) }}</b></span>
      </div>
    </div>
    <div v-if="missingPatron" class="patron-warn">
      ⚠️ 查数据的程序还是旧版本，没有养客数据：本机请完全退出程序再打开；连远程的请对方更新程序并重启
    </div>
    <div v-else-if="missingClaimed" class="patron-warn">
      ⚠️ 查数据的程序还是旧版本，没有领取金额：本机请完全退出程序再打开；连远程的请对方更新程序并重启
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>优惠类型</th>
            <th class="text-right">总记录数</th>
            <th class="text-right" title="按发布日期算：所选范围内发的记录里已经领了的条数">已领取数</th>
            <th class="text-right">领取率</th>
            <th class="text-right">独立用户数</th>
            <th class="text-right" title="按发布日期算，含未领取">赠送总额</th>
            <th class="text-right" :title="CLAIMED_TITLE">领取金额</th>
            <th class="text-right" :title="CLAIMED_USERS_TITLE">领取人数</th>
            <th class="text-right">人均金额</th>
            <th class="text-right">占总赠送比例</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows || rows.length === 0">
            <td colspan="10" class="empty-cell">暂无优惠明细数据</td>
          </tr>
          <tr v-for="rw in rows || []" :key="`${rw.taskType}-${rw.taskSonType}-${rw.label}`">
            <td class="font-bold">{{ rw.label }}</td>
            <td class="text-right mono">{{ rw.isRechargeGift ? '-' : formatNumberWithCommas(rw.totalCount) }}</td>
            <td class="text-right mono">{{ rw.isPatron || rw.isRechargeGift ? '-' : formatNumberWithCommas(rw.claimedCount) }}</td>
            <td class="text-right mono text-emerald">{{ rw.isPatron || rw.isRechargeGift ? '-' : formatRatioValue(rw.claimRate) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(rw.uniqueUsers) }}</td>
            <td class="text-right mono highlight-purple font-bold">
              {{ formatNumberWithCommas(rw.totalAmount) }}
            </td>
            <td class="text-right mono highlight-purple">
              {{ rw.claimedAmount === undefined ? '-' : formatNumberWithCommas(rw.claimedAmount) }}
            </td>
            <td class="text-right mono">{{ rw.claimedUsers === undefined ? '-' : formatNumberWithCommas(rw.claimedUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(rw.avgPerUser) }}</td>
            <td class="text-right mono">{{ formatRatioValue(rw.share) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    </template>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.rw-menu {
  display: flex;
  gap: 4px;
  padding: 8px 12px 0;
  border-bottom: 1px solid #e5e7eb;
  background: #fafafa;
}

.rw-menu-item {
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  color: #6b7280;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}

.rw-menu-item:hover {
  color: #374151;
}

.rw-menu-item.active {
  color: #7e22ce;
  border-bottom-color: #7e22ce;
}

.rw-menu-sub {
  margin-left: 4px;
  font-size: 11px;
  font-weight: 400;
  color: #9ca3af;
}

.patron-warn {
  padding: 8px 16px;
  font-size: 12px;
  color: #b45309;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
}

/* 拆分后行数多，按窗口高度显示（共用样式里固定 540px 只能看到一半） */
.table-wrap {
  max-height: max(540px, calc(100vh - 180px));
}

.bonus-summary {
  display: flex;
  gap: 16px;
  font-size: 12.5px;
  font-weight: 500;
}
</style>

