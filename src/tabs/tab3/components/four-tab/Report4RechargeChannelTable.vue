<script setup lang="ts">
import { computed } from 'vue'
import type { Tab3RechargeChannelDayRow } from '../../../../types/browser'
import { formatNumberWithCommas, formatRatioValue } from '../../utils/formatters'

const props = defineProps<{
  rows: Tab3RechargeChannelDayRow[]
  selectedDate: string
}>()

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
}>()

export interface ComputedChannelItem {
  tripartiteId: string
  channelName: string
  orderCount: number
  orderAmount: number
  orderRatio: number
  successCount: number
  successAmount: number
  successRate: number
  amountRatio: number
}

export interface ComputedRechargeDayGroup {
  reportDate: string
  totalOrderCount: number
  totalOrderAmount: number
  totalSuccessCount: number
  totalSuccessAmount: number
  channels: ComputedChannelItem[]
}

const DEFAULT_CHANNELS = [
  { tripartiteId: '1000017', channelName: 'BANKPAY' },
  { tripartiteId: '1000016', channelName: 'TARSPAY' },
  { tripartiteId: '1000015', channelName: 'YPAY' },
  { tripartiteId: '1000013', channelName: 'Cas9' },
]

const dayGroups = computed<ComputedRechargeDayGroup[]>(() => {
  return props.rows.map((dayRow) => {
    const rawChannels = DEFAULT_CHANNELS.map((def) => {
      const found = dayRow.channels?.find(
        (c) => c.tripartiteId === def.tripartiteId || c.channelName === def.channelName
      )
      return {
        tripartiteId: def.tripartiteId,
        channelName: def.channelName,
        orderCount: Number(found?.orderCount ?? 0),
        orderAmount: Number(found?.orderAmount ?? 0),
        successCount: Number(found?.successCount ?? 0),
        successAmount: Number(found?.successAmount ?? 0),
      }
    })

    const totalOrderCount = rawChannels.reduce((sum, c) => sum + c.orderCount, 0)
    const totalOrderAmount = rawChannels.reduce((sum, c) => sum + c.orderAmount, 0)
    const totalSuccessCount = rawChannels.reduce((sum, c) => sum + c.successCount, 0)
    const totalSuccessAmount = rawChannels.reduce((sum, c) => sum + c.successAmount, 0)

    const channels: ComputedChannelItem[] = rawChannels.map((c) => ({
      ...c,
      orderRatio: totalOrderCount > 0 ? c.orderCount / totalOrderCount : 0,
      successRate: c.orderCount > 0 ? c.successCount / c.orderCount : 0,
      amountRatio: totalSuccessAmount > 0 ? c.successAmount / totalSuccessAmount : 0,
    }))

    return {
      reportDate: dayRow.reportDate,
      totalOrderCount,
      totalOrderAmount,
      totalSuccessCount,
      totalSuccessAmount,
      channels,
    }
  })
})

/**
 * 右侧汇总表：对当前展示的所有日期按 4 个渠道分别汇总
 */
const summaryRangeLabel = computed(() => {
  if (props.rows.length === 0) return '-'
  const dates = props.rows.map((r) => r.reportDate).sort()
  const minDate = dates[0]
  const maxDate = dates[dates.length - 1]
  return minDate === maxDate
    ? `${minDate} (共1天)`
    : `${minDate} ~ ${maxDate} (共${dates.length}天)`
})

const summaryChannels = computed<ComputedChannelItem[]>(() => {
  const agg = DEFAULT_CHANNELS.map((def) => ({
    tripartiteId: def.tripartiteId,
    channelName: def.channelName,
    orderCount: 0,
    orderAmount: 0,
    successCount: 0,
    successAmount: 0,
  }))

  for (const dayRow of props.rows) {
    DEFAULT_CHANNELS.forEach((def, idx) => {
      const found = dayRow.channels?.find(
        (c) => c.tripartiteId === def.tripartiteId || c.channelName === def.channelName
      )
      if (found) {
        agg[idx].orderCount += Number(found.orderCount ?? 0)
        agg[idx].orderAmount = Number(
          (agg[idx].orderAmount + Number(found.orderAmount ?? 0)).toFixed(2)
        )
        agg[idx].successCount += Number(found.successCount ?? 0)
        agg[idx].successAmount = Number(
          (agg[idx].successAmount + Number(found.successAmount ?? 0)).toFixed(2)
        )
      }
    })
  }

  const grandTotalOrderCount = agg.reduce((sum, c) => sum + c.orderCount, 0)
  const grandTotalSuccessAmount = agg.reduce((sum, c) => sum + c.successAmount, 0)

  return agg.map((c) => ({
    ...c,
    orderRatio: grandTotalOrderCount > 0 ? c.orderCount / grandTotalOrderCount : 0,
    successRate: c.orderCount > 0 ? c.successCount / c.orderCount : 0,
    amountRatio: grandTotalSuccessAmount > 0 ? c.successAmount / grandTotalSuccessAmount : 0,
  }))
})
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>📊 报表四：充值渠道数据 (左表：每日渠道明细 | 右表：当前展示日期 4 渠道汇总)</span>
      <span class="sub-note">
        接口：POST /transferMoney/list | 成功单数/金额 = 支付成功(2) + 补单完成(13) | 导出 Excel 时右侧隔一格自动生成 4 渠道 SUMIF 汇总表
      </span>
    </div>
    <div class="table-scroll max-h-table">
      <div class="report4-dual-layout">
        <!-- 左表：每日 4 渠道明细表 (A1:I1) -->
        <div class="dual-table-col">
          <table class="data-table">
            <thead>
              <tr>
                <th title="A1 日期 (占4个渠道行数合并)">日期 (A1)</th>
                <th title="B1 渠道名称 (BANKPAY / TARSPAY / YPAY / Cas9)">渠道名称 (B1)</th>
                <th class="text-right" title="C1 拉单数 (orderStatus为空时的 data.total)">
                  拉单数 (C1)
                </th>
                <th
                  class="text-right"
                  title="D1 拉单金额 (orderStatus为空时的 data.summaryRechargeMoney)"
                >
                  拉单金额 (D1)
                </th>
                <th class="text-right" title="E1 单数比例 = 该渠道拉单数 / 当日4渠道总拉单数">
                  单数比例 (E1)
                </th>
                <th
                  class="text-right"
                  title="F1 成功单数 = 支付成功(2) + 补单完成(13) 的 data.total"
                >
                  成功单数 (F1)
                </th>
                <th
                  class="text-right"
                  title="G1 成功金额 = 支付成功(2) + 补单完成(13) 的 data.summaryRechargeMoney"
                >
                  成功金额 (G1)
                </th>
                <th class="text-right" title="H1 成功率 = 成功单数 / 拉单数">成功率 (H1)</th>
                <th class="text-right" title="I1 金额占比 = 该渠道成功金额 / 当日4渠道总成功金额">
                  金额占比 (I1)
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="dayGroups.length === 0">
                <td colspan="9" class="empty-cell">
                  暂无充值渠道数据，请点击上方「🔍 搜索并拉取数据」同步拉取
                </td>
              </tr>
              <template v-for="group in dayGroups" :key="`ch-day-${group.reportDate}`">
                <tr
                  v-for="(ch, chIdx) in group.channels"
                  :key="`${group.reportDate}-${ch.tripartiteId}`"
                  :class="[
                    `channel-row-${chIdx % 4}`,
                    {
                      'day-end-row': chIdx === group.channels.length - 1,
                      'active-cache-row': group.reportDate === selectedDate,
                    },
                  ]"
                  @click="emit('update:selectedDate', group.reportDate)"
                >
                  <td
                    v-if="chIdx === 0"
                    :rowspan="group.channels.length"
                    class="mono font-bold merged-date-cell"
                  >
                    {{ group.reportDate }}
                  </td>
                  <td class="font-bold">
                    <span class="channel-badge" :class="`channel-badge-${chIdx % 4}`">
                      {{ ch.channelName }}
                    </span>
                  </td>
                  <td class="text-right mono">{{ ch.orderCount.toLocaleString('en-US') }}</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(ch.orderAmount) }}</td>
                  <td class="text-right mono">{{ formatRatioValue(ch.orderRatio) }}</td>
                  <td class="text-right mono highlight-emerald font-bold">
                    {{ ch.successCount.toLocaleString('en-US') }}
                  </td>
                  <td class="text-right mono highlight-blue font-bold">
                    {{ formatNumberWithCommas(ch.successAmount) }}
                  </td>
                  <td
                    class="text-right mono font-bold"
                    :class="
                      ch.successRate >= 0.5
                        ? 'cell-positive'
                        : ch.orderCount > 0
                          ? 'cell-negative'
                          : ''
                    "
                  >
                    {{ formatRatioValue(ch.successRate) }}
                  </td>
                  <td class="text-right mono">{{ formatRatioValue(ch.amountRatio) }}</td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <!-- 中间间隔一格 (对应 Excel 的 J 列空白间隔列) -->
        <div class="dual-table-spacer" title="对应 Excel 第 J 列空白间隔格"></div>

        <!-- 右表：当前展示范围 4 渠道数据汇总表 (K1:S5) -->
        <div class="dual-table-col summary-table-col">
          <table class="data-table">
            <thead>
              <tr>
                <th title="K1 汇总日期范围 (占4行合并)">汇总范围 (K1)</th>
                <th title="L1 渠道名称">渠道名称 (L1)</th>
                <th class="text-right" title="M1 拉单数汇总 = SUMIF(B列, 渠道, C列)">
                  拉单数汇总 (M1)
                </th>
                <th class="text-right" title="N1 拉单金额汇总 = SUMIF(B列, 渠道, D列)">
                  拉单金额汇总 (N1)
                </th>
                <th class="text-right" title="O1 单数比例 = M / SUM(M2:M5)">单数比例 (O1)</th>
                <th class="text-right" title="P1 成功单数汇总 = SUMIF(B列, 渠道, F列)">
                  成功单数汇总 (P1)
                </th>
                <th class="text-right" title="Q1 成功金额汇总 = SUMIF(B列, 渠道, G列)">
                  成功金额汇总 (Q1)
                </th>
                <th class="text-right" title="R1 成功率 = P / M">成功率 (R1)</th>
                <th class="text-right" title="S1 金额占比 = Q / SUM(Q2:Q5)">金额占比 (S1)</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="dayGroups.length === 0">
                <td colspan="9" class="empty-cell">暂无汇总数据</td>
              </tr>
              <template v-else>
                <tr
                  v-for="(ch, chIdx) in summaryChannels"
                  :key="`sum-ch-${ch.tripartiteId}`"
                  :class="[
                    `channel-row-${chIdx % 4}`,
                    { 'day-end-row': chIdx === summaryChannels.length - 1 },
                  ]"
                >
                  <td
                    v-if="chIdx === 0"
                    :rowspan="summaryChannels.length"
                    class="mono font-bold merged-date-cell summary-range-cell"
                  >
                    <div>📊 渠道汇总</div>
                    <div class="summary-sub-date">{{ summaryRangeLabel }}</div>
                  </td>
                  <td class="font-bold">
                    <span class="channel-badge" :class="`channel-badge-${chIdx % 4}`">
                      {{ ch.channelName }}
                    </span>
                  </td>
                  <td class="text-right mono font-bold">
                    {{ ch.orderCount.toLocaleString('en-US') }}
                  </td>
                  <td class="text-right mono font-bold">
                    {{ formatNumberWithCommas(ch.orderAmount) }}
                  </td>
                  <td class="text-right mono">{{ formatRatioValue(ch.orderRatio) }}</td>
                  <td class="text-right mono highlight-emerald font-bold">
                    {{ ch.successCount.toLocaleString('en-US') }}
                  </td>
                  <td class="text-right mono highlight-blue font-bold">
                    {{ formatNumberWithCommas(ch.successAmount) }}
                  </td>
                  <td
                    class="text-right mono font-bold"
                    :class="
                      ch.successRate >= 0.5
                        ? 'cell-positive'
                        : ch.orderCount > 0
                          ? 'cell-negative'
                          : ''
                    "
                  >
                    {{ formatRatioValue(ch.successRate) }}
                  </td>
                  <td class="text-right mono">{{ formatRatioValue(ch.amountRatio) }}</td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>
<style scoped>
.report4-dual-layout {
  display: flex;
  align-items: flex-start;
  min-width: max-content;
}

.dual-table-col {
  flex: 0 0 auto;
}

.dual-table-spacer {
  width: 28px;
  flex: 0 0 28px;
  align-self: stretch;
  background: var(--t5l-bg-0b1120, #0b1120);
  border-left: 1px dashed var(--t5l-border-334155, #334155);
  border-right: 1px dashed var(--t5l-border-334155, #334155);
}

.merged-date-cell {
  vertical-align: middle;
  text-align: center;
  background: linear-gradient(180deg, var(--t5l-bg-16263d, #16263d) 0%, var(--t5l-bg-0f1b2d, #0f1b2d) 100%) !important;
  color: var(--t5l-color-38bdf8, #38bdf8) !important;
  font-size: 14px;
  letter-spacing: 0.3px;
  border-right: 2px solid var(--t5l-border-334155, #334155) !important;
  border-bottom: 2.5px solid #94a3b8 !important;
}

.summary-range-cell {
  min-width: 140px;
  line-height: 1.5;
}

.summary-sub-date {
  font-size: 11.5px;
  color: var(--t5l-color-94a3b8, #94a3b8);
  font-weight: 500;
  margin-top: 2px;
}

/* 4个渠道各自的浅色背景区分 */
.data-table tbody tr.channel-row-0 {
  background: rgba(59, 130, 246, 0.1) !important; /* BANKPAY: 浅蓝 */
}

.data-table tbody tr.channel-row-1 {
  background: rgba(168, 85, 247, 0.1) !important; /* TARSPAY: 浅紫 */
}

.data-table tbody tr.channel-row-2 {
  background: rgba(245, 158, 11, 0.1) !important; /* YPAY: 浅琥珀黄 */
}

.data-table tbody tr.channel-row-3 {
  background: rgba(20, 184, 166, 0.1) !important; /* Cas9: 浅青绿 */
}

.data-table tbody tr.channel-row-0:hover,
.data-table tbody tr.channel-row-1:hover,
.data-table tbody tr.channel-row-2:hover,
.data-table tbody tr.channel-row-3:hover {
  filter: brightness(1.18);
}

/* 每天最后一行加粗底部分隔线，方便区分不同日期 */
.data-table tbody tr.day-end-row td {
  border-bottom: 2.5px solid #94a3b8 !important;
}

/* 渠道名称浅色胶囊标签 */
.channel-badge {
  display: inline-block;
  padding: 2px 10px;
  border-radius: 5px;
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.3px;
}

.channel-badge-0 {
  color: var(--t5l-color-60a5fa, #60a5fa);
  background: rgba(59, 130, 246, 0.18);
  border: 1px solid rgba(59, 130, 246, 0.38);
}

.channel-badge-1 {
  color: var(--t5l-color-c084fc, #c084fc);
  background: rgba(168, 85, 247, 0.18);
  border: 1px solid rgba(168, 85, 247, 0.38);
}

.channel-badge-2 {
  color: var(--t5l-color-fbbf24, #fbbf24);
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(245, 158, 11, 0.38);
}

.channel-badge-3 {
  color: var(--t5l-color-2dd4bf, #2dd4bf);
  background: rgba(20, 184, 166, 0.18);
  border: 1px solid rgba(20, 184, 166, 0.38);
}
</style>
