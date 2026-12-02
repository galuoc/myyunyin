<script setup lang="ts">
import type { Tab3DataCategoryRow } from '../../../../types/browser'
import { REWARD_TASK_COLUMNS, formatNumberWithCommas } from '../../utils/formatters'

defineProps<{
  history: Tab3DataCategoryRow[]
  selectedDate: string
}>()

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
}>()
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>📊 报表二：数据分类 (/rewardRecord/list {{ REWARD_TASK_COLUMNS.length - 1 }} 类奖励 + 窗口 2 养客总额)</span>
      <span class="sub-note">
        活动领取已扣减天降宝箱与超级加倍；总金额含养客总额；每格展示三行：赠送金额 / 领取人数 / 参与人数
      </span>
    </div>
    <div class="table-scroll max-h-table">
      <table class="data-table">
        <thead>
          <tr>
            <th>日期</th>
            <th class="text-right">总金额</th>
            <th v-for="col in REWARD_TASK_COLUMNS" :key="col.taskType">
              {{ col.headerTag ? `${col.label} (${col.headerTag})` : col.label }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!history || history.length === 0">
            <td :colspan="2 + REWARD_TASK_COLUMNS.length" class="empty-cell">
              暂无数据分类缓存，请点击上方「🔍 搜索并拉取数据」同步拉取
            </td>
          </tr>
          <tr
            v-for="catRow in history"
            :key="`cat-${catRow.reportDate}`"
            :class="{ 'active-cache-row': catRow.reportDate === selectedDate }"
            @click="emit('update:selectedDate', catRow.reportDate)"
          >
            <td class="mono font-bold">{{ catRow.reportDate }}</td>
            <td class="text-right mono highlight-emerald font-bold">
              {{ formatNumberWithCommas(catRow.totalAmount) }}
            </td>
            <td
              v-for="col in REWARD_TASK_COLUMNS"
              :key="`${catRow.reportDate}-${col.taskType}`"
              class="multiline-task-cell mono"
            >
              <div>
                赠送金额：<b class="highlight-blue">{{
                  formatNumberWithCommas(catRow.tasks?.[col.taskType]?.prizeAmount ?? 0)
                }}</b>
              </div>
              <div>
                领取人数：<b class="highlight-emerald">{{
                  catRow.tasks?.[col.taskType]?.claimedCount ?? 0
                }}</b>
              </div>
              <div>
                参与人数：<b>{{ catRow.tasks?.[col.taskType]?.participantCount ?? 0 }}</b>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>

