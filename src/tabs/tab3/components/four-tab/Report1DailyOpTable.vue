<script setup lang="ts">
import type { DailyOpComputedRow, DailyOpSummaryRow } from '../../utils/fourTabComputations'
import { formatNumberWithCommas, formatRatioValue } from '../../utils/formatters'

defineProps<{
  rows: DailyOpComputedRow[]
  summary: DailyOpSummaryRow | null
  selectedDate: string
  /** 只读（Tab6 远程查看）：人工填写的列不可编辑 */
  readonly?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
  (
    e: 'manualBlur',
    payload: {
      reportDate: string
      field: 'adCost' | 'otherTrafficCost' | 'withdrawFee'
      event: Event
    }
  ): void
}>()
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>📊 报表一：后台日运营报表</span>
      <span class="sub-note">
        第 1 行为 SUBTOTAL 与盈余率汇总统计，支持直接在表格内选填「广告消耗 / 自媒体费用 / 提现手续费」
      </span>
    </div>
    <div class="table-scroll max-h-table">
      <table class="data-table">
        <thead>
          <!-- 第 1 行：统计汇总行 (对标 L1综合表 后台日运营报表 Row 1) -->
          <tr v-if="summary" class="summary-subtotal-row">
            <th class="mono font-bold">{{ summary.label }}</th>
            <th class="text-right mono highlight-blue" title="B1 = SUBTOTAL(9,B3:B...)">
              {{ formatNumberWithCommas(summary.totalTrafficCost) }}
            </th>
            <th class="text-right mono" title="C1 = SUBTOTAL(9,C3:C...)">
              {{ formatNumberWithCommas(summary.adCost) }}
            </th>
            <th class="text-right mono" title="D1 = SUBTOTAL(9,D3:D...)">
              {{ formatNumberWithCommas(summary.otherTrafficCost) }}
            </th>
            <th class="text-right mono" title="E1 = SUBTOTAL(9,E3:E...)">
              {{ formatNumberWithCommas(summary.registerCount) }}
            </th>
            <th class="text-right mono highlight-blue" title="F1 = SUBTOTAL(9,F3:F...)">
              {{ formatNumberWithCommas(summary.firstDepositCount) }}
            </th>
            <th class="text-right mono" title="G1 = SUBTOTAL(9,G3:G...)">
              {{ formatNumberWithCommas(summary.activeUsers) }}
            </th>
            <th class="text-right mono" title="H1 = SUBTOTAL(9,H3:H...)">
              {{ formatNumberWithCommas(summary.oldActiveUsers) }}
            </th>
            <th class="text-right mono" title="I1 = SUBTOTAL(9,I3:I...)">
              {{ formatNumberWithCommas(summary.effectiveBet) }}
            </th>
            <th class="text-right mono" title="J1 = SUBTOTAL(9,J3:J...)">
              {{ formatNumberWithCommas(summary.depositUsers) }}
            </th>
            <th class="text-right mono" title="K1 = SUBTOTAL(9,K3:K...)">
              {{ formatNumberWithCommas(summary.withdrawUsers) }}
            </th>
            <th class="text-right mono" title="L1 = SUBTOTAL(9,L3:L...)">
              {{ formatNumberWithCommas(summary.withdrawFee) }}
            </th>
            <th class="text-right mono" title="M1 = SUBTOTAL(9,M3:M...)">
              {{ formatNumberWithCommas(summary.bigPlayers) }}
            </th>
            <th class="text-right mono" title="N1 = SUBTOTAL(9,N3:N...)">
              {{ formatNumberWithCommas(summary.totalDeposit) }}
            </th>
            <th class="text-right mono" title="O1 = SUBTOTAL(9,O3:O...)">
              {{ formatNumberWithCommas(summary.totalWithdraw) }}
            </th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.depositWithdrawDiff > 0
                  ? 'cell-positive'
                  : summary.depositWithdrawDiff < 0
                    ? 'cell-negative'
                    : ''
              "
              title="P1 = SUBTOTAL(9,P3:P...)"
            >
              {{
                summary.depositWithdrawDiff > 0
                  ? `+${formatNumberWithCommas(summary.depositWithdrawDiff)}`
                  : formatNumberWithCommas(summary.depositWithdrawDiff)
              }}
            </th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.surplusRate > 0
                  ? 'cell-positive'
                  : summary.surplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
              title="Q1 = P1 / N1"
            >
              {{
                summary.surplusRate > 0
                  ? `+${formatRatioValue(summary.surplusRate)}`
                  : formatRatioValue(summary.surplusRate)
              }}
            </th>
            <th class="text-right mono" title="R1 = SUBTOTAL(9,R3:R...)">
              {{ formatNumberWithCommas(summary.betUsers) }}
            </th>
            <th
              class="text-right mono font-bold"
              :class="
                summary.gameProfitLoss > 0
                  ? 'cell-positive'
                  : summary.gameProfitLoss < 0
                    ? 'cell-negative'
                    : ''
              "
              title="S1 = SUBTOTAL(9,S3:S...)"
            >
              {{
                summary.gameProfitLoss > 0
                  ? `+${formatNumberWithCommas(summary.gameProfitLoss)}`
                  : formatNumberWithCommas(summary.gameProfitLoss)
              }}
            </th>
            <th class="text-right mono" title="T1 = S1 / I1">
              {{ formatRatioValue(summary.killRateDecimal) }}
            </th>
            <th class="text-right mono" title="U1 = I1 / N1">
              {{ summary.betToDepositRatio.toFixed(2) }}
            </th>
            <th class="text-right mono highlight-blue" title="V1 = 1 - T1">
              {{ formatRatioValue(summary.rtpDecimal) }}
            </th>
          </tr>
          <!-- 第 2 行：字段表头行 (对标 Excel Row 2) -->
          <tr>
            <th title="A2 日期">日期 (A2)</th>
            <th class="text-right" title="B2 = C3 + D3">总流量费用 (B2)</th>
            <th class="text-right" title="C2 人工填">广告消耗 (C2)</th>
            <th class="text-right" title="D2 人工填">自媒体费用 (D2)</th>
            <th class="text-right" title="E2 运营报表：注册">注册 (E2)</th>
            <th class="text-right" title="F2 运营报表：首充">首充 (F2)</th>
            <th class="text-right" title="G2 运营报表：登录">日活跃人数 (G2)</th>
            <th class="text-right" title="H2 = G3 - E3 (登录 - 注册)">老用户日活跃 (H2)</th>
            <th class="text-right" title="I2 运营报表：有效投注">有效投注 (I2)</th>
            <th class="text-right" title="J2 运营报表：充值人数">充值人数 (J2)</th>
            <th class="text-right" title="K2 运营报表：提现人数">提现人数 (K2)</th>
            <th class="text-right" title="L2 人工填">提现手续费 (L2)</th>
            <th class="text-right" title="M2 运营报表：大R玩家(人)">大R玩家 (M2)</th>
            <th class="text-right" title="N2 运营报表：充值总额">充值总额 (N2)</th>
            <th class="text-right" title="O2 运营报表：提现总额">提现总额 (O2)</th>
            <th class="text-right" title="P2 运营报表：充提差额">充提差 (P2)</th>
            <th class="text-right" title="Q2 = P3/N3">盈余率 (Q2)</th>
            <th class="text-right" title="R2 运营报表：投注人数">投注人数 (R2)</th>
            <th class="text-right" title="S2 运营报表：游戏盈亏">平台游戏盈亏 (S2)</th>
            <th class="text-right" title="T2 运营报表：杀率">杀率 (T2)</th>
            <th class="text-right" title="U2 运营报表：投充比">充投比 (U2)</th>
            <th class="text-right" title="V2 = 1 - T3">RTP (V2)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="rows.length === 0">
            <td colspan="22" class="empty-cell">
              暂无数据，请选择日期范围后点击上方「🔍 搜索并拉取数据」
            </td>
          </tr>
          <tr
            v-for="row in rows"
            :key="row.reportDate"
            :class="{ 'active-cache-row': row.reportDate === selectedDate }"
            @click="emit('update:selectedDate', row.reportDate)"
          >
            <td class="mono font-bold">{{ row.reportDate }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(row.totalTrafficCost) }}
            </td>
            <td class="text-right">
              <input
                type="text"
                class="cell-manual-input mono"
                placeholder="人工填"
                :readonly="readonly"
                :value="row.adCost !== null ? row.adCost : ''"
                @blur="
                  emit('manualBlur', {
                    reportDate: row.reportDate,
                    field: 'adCost',
                    event: $event,
                  })
                "
                @click.stop
              />
            </td>
            <td class="text-right">
              <input
                type="text"
                class="cell-manual-input mono"
                placeholder="人工填"
                :readonly="readonly"
                :value="row.otherTrafficCost !== null ? row.otherTrafficCost : ''"
                @blur="
                  emit('manualBlur', {
                    reportDate: row.reportDate,
                    field: 'otherTrafficCost',
                    event: $event,
                  })
                "
                @click.stop
              />
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.registerCount) }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(row.firstDepositCount) }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.activeUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.oldActiveUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.effectiveBet) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.depositUsers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.withdrawUsers) }}</td>
            <td class="text-right">
              <input
                type="text"
                class="cell-manual-input mono"
                placeholder="人工填"
                :readonly="readonly"
                :value="row.withdrawFee !== null ? row.withdrawFee : ''"
                @blur="
                  emit('manualBlur', {
                    reportDate: row.reportDate,
                    field: 'withdrawFee',
                    event: $event,
                  })
                "
                @click.stop
              />
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.bigPlayers) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.totalDeposit) }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.totalWithdraw) }}</td>
            <td
              class="text-right mono font-bold"
              :class="
                row.depositWithdrawDiff > 0
                  ? 'cell-positive'
                  : row.depositWithdrawDiff < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{
                row.depositWithdrawDiff > 0
                  ? `+${formatNumberWithCommas(row.depositWithdrawDiff)}`
                  : formatNumberWithCommas(row.depositWithdrawDiff)
              }}
            </td>
            <td
              class="text-right mono font-bold"
              :class="
                row.surplusRate > 0
                  ? 'cell-positive'
                  : row.surplusRate < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{
                row.surplusRate > 0
                  ? `+${formatRatioValue(row.surplusRate)}`
                  : formatRatioValue(row.surplusRate)
              }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(row.betUsers) }}</td>
            <td
              class="text-right mono font-bold"
              :class="
                row.gameProfitLoss > 0
                  ? 'cell-positive'
                  : row.gameProfitLoss < 0
                    ? 'cell-negative'
                    : ''
              "
            >
              {{
                row.gameProfitLoss > 0
                  ? `+${formatNumberWithCommas(row.gameProfitLoss)}`
                  : formatNumberWithCommas(row.gameProfitLoss)
              }}
            </td>
            <td class="text-right mono">{{ formatRatioValue(row.killRateDecimal) }}</td>
            <td class="text-right mono">{{ row.betToDepositRatio.toFixed(2) }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatRatioValue(row.rtpDecimal) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>
