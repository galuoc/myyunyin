<script setup lang="ts">
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'

defineProps<{
  rows: any[]
  startDate: string
  endDate: string
}>()
</script>

<template>
  <div class="panel-card">
    <div class="panel-header">
      <span>📈 每日收支与活跃明细 ({{ startDate }} ~ {{ endDate }})</span>
      <span class="panel-note">共 {{ (rows || []).length }} 天</span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>日期</th>
            <th class="text-right">新增会员</th>
            <th class="text-right">首充人数</th>
            <th class="text-right">充值人数</th>
            <th class="text-right">充值成功率</th>
            <th class="text-right">充值成功额</th>
            <th class="text-right">提现人数</th>
            <th class="text-right">提现成功额</th>
            <th class="text-right">充提差</th>
            <th class="text-right">盈余率</th>
            <th class="text-right">优惠总额</th>
            <th class="text-right">彩金占比</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows || rows.length === 0">
            <td colspan="12" class="empty-cell">当前日期范围暂无数据</td>
          </tr>
          <tr v-for="row in rows || []" :key="row.date">
            <td class="mono font-bold">{{ row.date }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.newUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.firstDepositUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.rechargeUsers) }}</td>
            <td class="text-right mono">{{ formatRatioValue(row.rechargeSuccessRate) }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(row.rechargeAmount) }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.withdrawUsers) }}</td>
            <td class="text-right mono highlight-amber">
              {{ formatNumberWithCommas(row.withdrawAmount) }}
            </td>
            <td
              class="text-right mono font-bold"
              :class="row.netDiff >= 0 ? 'text-emerald' : 'text-red'"
            >
              {{ formatNumberWithCommas(row.netDiff) }}
            </td>
            <td
              class="text-right mono"
              :class="row.surplusRate >= 0 ? 'text-emerald' : 'text-red'"
            >
              {{ formatRatioValue(row.surplusRate) }}
            </td>
            <td class="text-right mono highlight-purple">
              {{ formatNumberWithCommas(row.rewardAmount) }}
            </td>
            <td class="text-right mono">{{ formatRatioValue(row.rewardRatio) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

