<script setup lang="ts">
import { computed } from 'vue'
import type { BonusTableComputedRow } from '../../utils/fourTabComputations'
import { REWARD_TASK_COLUMNS, type RewardTaskColumn, formatNumberWithCommas, formatRatioValue } from '../../utils/formatters'
import { getExcelColName } from '../../utils/excelExport'

const props = defineProps<{
  rows: BonusTableComputedRow[]
  summary: BonusTableComputedRow | null
  selectedDate: string
  /** Tab5：各类奖金用的是领取金额（按领取时间算），奖金总计 = 总领取金额 */
  claimed?: boolean
  /** 报表列（Tab5 活动领取按 taskSonType 拆开），要和算奖金表行时用的列一致；不传用 Tab3 的列 */
  columns?: RewardTaskColumn[]
}>()
const COLS = computed(() => props.columns ?? REWARD_TASK_COLUMNS)

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
}>()

const totalBonusColName = computed(() => getExcelColName(10 + COLS.value.length * 3))
const totalBonusRatioColName = computed(() => getExcelColName(11 + COLS.value.length * 3))
const totalColCount = computed(() => 12 + COLS.value.length * 3)
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>📊 报表三：奖金表 (联动「后台日运营报表」与「数据分类」{{ COLS.length }} 类奖励{{ claimed ? '领取金额' : '' }}统计，含养客)</span>
      <span class="sub-note">
        共 {{ totalColCount }} 列 (A2:{{ totalBonusRatioColName }}2)，导出 Excel 时第 1 行为 SUBTOTAL 汇总与比例公式，第 3 行起自动写入跨表联动公式
      </span>
    </div>
    <div class="table-scroll max-h-table">
      <table class="data-table">
        <thead>
          <!-- 第 1 行：SUBTOTAL 汇总行 (对标 Excel 奖金表 Row 1) -->
          <tr v-if="summary" class="summary-subtotal-row">
            <th class="mono font-bold">{{ summary.reportDate }}</th>
            <th class="text-right mono">{{ formatRatioValue(summary.rtp) }}</th>
            <th class="text-right mono">{{ formatNumberWithCommas(summary.gameBet) }}</th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.gameProfitLoss > 0
                  ? 'cell-positive'
                  : summary.gameProfitLoss < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatNumberWithCommas(summary.gameProfitLoss) }}
            </th>
            <th class="text-right mono">{{ formatRatioValue(summary.bonusCompRate) }}</th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.idealSurplusRate > 0
                  ? 'cell-positive'
                  : summary.idealSurplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatRatioValue(summary.idealSurplusRate) }}
            </th>
            <th class="text-right mono">{{ formatNumberWithCommas(summary.depositAmount) }}</th>
            <th class="text-right mono">{{ formatNumberWithCommas(summary.withdrawAmount) }}</th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.depositWithdrawDiff > 0
                  ? 'cell-positive'
                  : summary.depositWithdrawDiff < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatNumberWithCommas(summary.depositWithdrawDiff) }}
            </th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.actualSurplusRate > 0
                  ? 'cell-positive'
                  : summary.actualSurplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatRatioValue(summary.actualSurplusRate) }}
            </th>
            <template v-for="cat in summary.categories" :key="`sum-cat-${cat.taskType}`">
              <th class="text-right mono highlight-blue">{{ formatNumberWithCommas(cat.amount) }}</th>
              <th class="text-right mono">{{ formatRatioValue(cat.depositRatio) }}</th>
              <th class="text-right mono">{{ formatRatioValue(cat.totalBonusRatio) }}</th>
            </template>
            <th class="text-right mono highlight-emerald font-bold">
              {{ formatNumberWithCommas(summary.totalBonus) }}
            </th>
            <th class="text-right mono font-bold">
              {{ formatRatioValue(summary.totalBonusDepositRatio) }}
            </th>
          </tr>
          <!-- 第 2 行：字段表头行 (对标 Excel 奖金表 Row 2) -->
          <tr>
            <th title="A2 日期">日期 (A2)</th>
            <th class="text-right" title="B2 = D3/C3 (游戏盈亏 / 游戏投注)">RTP (B2)</th>
            <th class="text-right" title="C2 = 后台日运营报表!I3 (有效投注)">游戏投注 (C2)</th>
            <th class="text-right" title="D2 = 后台日运营报表!U3 (平台游戏盈亏)">游戏盈亏 (D2)</th>
            <th class="text-right" :title="`E2 = ${totalBonusColName}3/D3 (奖金总计 / 游戏盈亏)`">彩金补偿率 (E2)</th>
            <th class="text-right" :title="`F2 = (D3-${totalBonusColName}3)/G3 ((游戏盈亏 - 奖金总计) / 存款金额)`">
              理想盈余率 (F2)
            </th>
            <th class="text-right" title="G2 = 后台日运营报表!P3 (充值总额)">存款金额 (G2)</th>
            <th class="text-right" title="H2 = 后台日运营报表!Q3 (提现总额)">提款金额 (H2)</th>
            <th class="text-right" title="I2 = G3-H3">充提差 (I2)</th>
            <th class="text-right" title="J2 = I3/G3">实际盈余率 (J2)</th>
            <template v-for="(col, idx) in COLS" :key="`hdr-cat-${col.taskType}`">
              <th
                class="text-right"
                :title="`${getExcelColName(10 + idx * 3)}2 从数据分类提取${claimed ? '领取金额（按领取时间算）' : '赠送金额'}`"
              >
                {{ col.label }} ({{ getExcelColName(10 + idx * 3) }}2)
              </th>
              <th
                class="text-right"
                :title="`${getExcelColName(11 + idx * 3)}2 = ${getExcelColName(10 + idx * 3)}3 / G3 (占存款比例)`"
              >
                比例
              </th>
              <th
                class="text-right"
                :title="`${getExcelColName(12 + idx * 3)}2 = ${getExcelColName(10 + idx * 3)}3 / $${totalBonusColName}3 (占总奖金比例)`"
              >
                总奖金比例
              </th>
            </template>
            <th class="text-right" :title="`${totalBonusColName}2 = ${COLS.length}类${claimed ? '领取金额之和 = 总领取金额' : '赠送金额之和'}(含养客)`">奖金总计 ({{ totalBonusColName }}2)</th>
            <th class="text-right" :title="`${totalBonusRatioColName}2 = ${totalBonusColName}3/G3 (奖金总计 / 存款金额)`">比例 ({{ totalBonusRatioColName }}2)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rows.length === 0">
            <td :colspan="12 + COLS.length * 3" class="empty-cell">
              暂无奖金表数据，请点击上方「🔍 搜索并拉取数据」同步拉取
            </td>
          </tr>
          <tr
            v-for="bRow in rows"
            :key="`bonus-${bRow.reportDate}`"
            :class="{ 'active-cache-row': bRow.reportDate === selectedDate }"
            @click="emit('update:selectedDate', bRow.reportDate)"
          >
            <td class="mono font-bold">{{ bRow.reportDate }}</td>
            <td class="text-right mono">{{ formatRatioValue(bRow.rtp) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(bRow.gameBet) }}</td>
            <td
              class="text-right mono font-bold"
              :class="
                bRow.gameProfitLoss > 0
                  ? 'cell-positive'
                  : bRow.gameProfitLoss < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatNumberWithCommas(bRow.gameProfitLoss) }}
            </td>
            <td class="text-right mono">{{ formatRatioValue(bRow.bonusCompRate) }}</td>
            <td
              class="text-right mono font-bold"
              :class="
                bRow.idealSurplusRate > 0
                  ? 'cell-positive'
                  : bRow.idealSurplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatRatioValue(bRow.idealSurplusRate) }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(bRow.depositAmount) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(bRow.withdrawAmount) }}</td>
            <td
              class="text-right mono font-bold"
              :class="
                bRow.depositWithdrawDiff > 0
                  ? 'cell-positive'
                  : bRow.depositWithdrawDiff < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatNumberWithCommas(bRow.depositWithdrawDiff) }}
            </td>
            <td
              class="text-right mono font-bold"
              :class="
                bRow.actualSurplusRate > 0
                  ? 'cell-positive'
                  : bRow.actualSurplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{ formatRatioValue(bRow.actualSurplusRate) }}
            </td>
            <template v-for="cat in bRow.categories" :key="`${bRow.reportDate}-cat-${cat.taskType}`">
              <td class="text-right mono highlight-blue">{{ formatNumberWithCommas(cat.amount) }}</td>
              <td class="text-right mono">{{ formatRatioValue(cat.depositRatio) }}</td>
              <td class="text-right mono">{{ formatRatioValue(cat.totalBonusRatio) }}</td>
            </template>
            <td class="text-right mono highlight-emerald font-bold">
              {{ formatNumberWithCommas(bRow.totalBonus) }}
            </td>
            <td class="text-right mono font-bold">
              {{ formatRatioValue(bRow.totalBonusDepositRatio) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>

