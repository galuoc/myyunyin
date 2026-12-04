<script setup lang="ts">
import { computed } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'

const props = defineProps<{
  /** { rows, totalRecharge }；Tab6 连旧版本主机时可能只有 rows 数组 */
  data: any
}>()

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
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>🎁 优惠彩金类型拆解（含天降宝箱 6-53 / 超级加倍 6-52、养客）</span>
      <div class="bonus-summary">
        <span>总彩金 <b class="mono highlight-purple">{{ formatNumberWithCommas(totalBonus) }}</b></span>
        <span>总充值 <b class="mono">{{ totalRecharge === null ? '-' : formatNumberWithCommas(totalRecharge) }}</b></span>
        <span>彩金占总充值 <b class="mono text-emerald">{{ bonusRatio === null ? '-' : formatRatioValue(bonusRatio) }}</b></span>
      </div>
    </div>
    <div v-if="missingPatron" class="patron-warn">
      ⚠️ 查数据的程序还是旧版本，没有养客数据：本机请完全退出程序再打开；连远程的请对方更新程序并重启
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>优惠类型</th>
            <th class="text-right">总记录数</th>
            <th class="text-right">已领取数</th>
            <th class="text-right">领取率</th>
            <th class="text-right">独立用户数</th>
            <th class="text-right">赠送总额</th>
            <th class="text-right">人均金额</th>
            <th class="text-right">占总彩金比例</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows || rows.length === 0">
            <td colspan="8" class="empty-cell">暂无优惠明细数据</td>
          </tr>
          <tr v-for="rw in rows || []" :key="`${rw.taskType}-${rw.taskSonType}`">
            <td class="font-bold">{{ rw.label }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(rw.totalCount) }}</td>
            <td class="text-right mono">{{ rw.isPatron ? '-' : formatNumberWithCommas(rw.claimedCount) }}</td>
            <td class="text-right mono text-emerald">{{ rw.isPatron ? '-' : formatRatioValue(rw.claimRate) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(rw.uniqueUsers) }}</td>
            <td class="text-right mono highlight-purple font-bold">
              {{ formatNumberWithCommas(rw.totalAmount) }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(rw.avgPerUser) }}</td>
            <td class="text-right mono">{{ formatRatioValue(rw.share) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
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

.patron-warn {
  padding: 8px 16px;
  font-size: 12px;
  color: #b45309;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
}

.bonus-summary {
  display: flex;
  gap: 16px;
  font-size: 12.5px;
  font-weight: 500;
}
</style>

