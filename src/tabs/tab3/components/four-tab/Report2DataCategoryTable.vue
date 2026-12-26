<script setup lang="ts">
import { computed } from 'vue'
import type { Tab3DataCategoryRow } from '../../../../types/browser'
import { REWARD_TASK_COLUMNS, type RewardTaskColumn, formatNumberWithCommas } from '../../utils/formatters'

const props = defineProps<{
  history: Tab3DataCategoryRow[]
  selectedDate: string
  /** Tab5：显示领取金额（按领取时间算）；数据里没有领取金额（Tab3 / 旧数据端）时不显示 */
  showClaimed?: boolean
  /** 报表列（Tab5 活动领取按 taskSonType 拆开）；不传用 Tab3 的列 */
  columns?: RewardTaskColumn[]
  /** 每天的充值人数（报表一 depositMembers）；传了就多一列充值人数，每格多两行：参与 / 充值、领取 / 充值 */
  depositMembers?: Record<string, number>
}>()
const COLS = computed(() => props.columns ?? REWARD_TASK_COLUMNS)
const ratioOn = computed(() => !!props.depositMembers)
const depOf = (date: string) => Number(props.depositMembers?.[date] ?? 0)
const pctOf = (n: number | undefined, date: string) => {
  const d = depOf(date)
  return d > 0 ? `${((Number(n ?? 0) / d) * 100).toFixed(2)}%` : '-'
}
const claimedOn = computed(() => !!props.showClaimed && props.history.some((r) => r.totalClaimedAmount !== undefined))

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
}>()
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>📊 报表二：数据分类 (/rewardRecord/list {{ COLS.length - 1 }} 类奖励 + 窗口 2 养客总额)</span>
      <span class="sub-note">
        <template v-if="claimedOn">
          活动领取已扣减{{ columns ? '打码 / 自定义 / 抢红包 / 签到 / 救援金 / 幸运注单 / 分享转盘 / 回归彩金、' : '' }}天降宝箱与超级加倍；{{ columns ? '任务中心-每日已扣减 10-29 / 10-31 / 10-36；' : '' }}总金额 / 总领取金额都含养客；每格：赠送金额 / 领取金额 / 领取人数 / 参与人数；
          赠送金额 / 参与人数按发放那天；领取金额 / 领取人数按领取时间算在领取那天（前几天发、这天领的也算这天）；养客的领取金额 / 领取人数 = 这天关闭的养客实际使用金额 / 人数
        </template>
        <template v-else>活动领取已扣减天降宝箱与超级加倍；总金额含养客总额；每格展示三行：赠送金额 / 领取人数 / 参与人数</template>
      </span>
    </div>
    <div class="table-scroll max-h-table">
      <table class="data-table">
        <thead>
          <tr>
            <th>日期</th>
            <th class="text-right">总金额</th>
            <th v-if="claimedOn" class="text-right" title="按领取时间算，含养客（这天关闭的实际使用金额）">总领取金额</th>
            <th v-if="ratioOn" class="text-right" title="报表一的充值人数，用作下面两个比例的分母">充值人数</th>
            <th v-for="col in COLS" :key="col.taskType">
              {{ col.headerTag ? `${col.label} (${col.headerTag})` : col.label }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!history || history.length === 0">
            <td :colspan="(claimedOn ? 3 : 2) + (ratioOn ? 1 : 0) + COLS.length" class="empty-cell">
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
            <td v-if="claimedOn" class="text-right mono highlight-blue font-bold">
              {{ catRow.totalClaimedAmount === undefined ? '-' : formatNumberWithCommas(catRow.totalClaimedAmount) }}
            </td>
            <td v-if="ratioOn" class="text-right mono font-bold">
              {{ formatNumberWithCommas(depOf(catRow.reportDate)) }}
            </td>
            <td
              v-for="col in COLS"
              :key="`${catRow.reportDate}-${col.taskType}`"
              class="multiline-task-cell mono"
            >
              <div>
                赠送金额：<b class="highlight-blue">{{
                  formatNumberWithCommas(catRow.tasks?.[col.taskType]?.prizeAmount ?? 0)
                }}</b>
              </div>
              <div v-if="claimedOn">
                领取金额：<b class="highlight-emerald">{{
                  catRow.tasks?.[col.taskType]?.claimedAmount === undefined
                    ? '-'
                    : formatNumberWithCommas(catRow.tasks[col.taskType].claimedAmount!)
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
              <template v-if="ratioOn">
                <div title="参与人数 ÷ 当天充值人数">
                  参与/充值：<b class="ratio-val">{{ pctOf(catRow.tasks?.[col.taskType]?.participantCount, catRow.reportDate) }}</b>
                </div>
                <div title="领取人数 ÷ 当天充值人数">
                  领取/充值：<b class="ratio-val">{{ pctOf(catRow.tasks?.[col.taskType]?.claimedCount, catRow.reportDate) }}</b>
                </div>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>
<style scoped>
.ratio-val {
  color: #fbbf24;
  font-weight: 700;
}
</style>

