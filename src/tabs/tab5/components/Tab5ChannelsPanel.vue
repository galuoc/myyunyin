<script setup lang="ts">
import { ref } from 'vue'
import { formatNumberWithCommas, formatRatioValue } from '../../tab3/utils/formatters'
import Tab5ChannelRetentionPanel from './Tab5ChannelRetentionPanel.vue'
import Tab5ChannelDailyReportPanel from './Tab5ChannelDailyReportPanel.vue'
import Tab5SourceMembersTable from './Tab5SourceMembersTable.vue'
import Tab5WinRunawayTable from './Tab5WinRunawayTable.vue'

defineProps<{
  data: {
    paymentChannels?: any[]
    registerChannels?: any[]
    channelRetention?: any
    channelDaily?: any
  } | null
  /** 传了才显示「按注册来源查会员」表 */
  startDate?: string
  endDate?: string
  siteId?: string
  query?: (input: { menu: 'sourceMembers'; startDate: string; endDate: string; filters: Record<string, any> }) => Promise<any>
}>()

const activeSubTab = ref<'overview' | 'retention' | 'daily'>('overview')
</script>

<template>
  <div class="subtab-bar">
    <button
      class="subtab-btn"
      :class="{ active: activeSubTab === 'overview' }"
      @click="activeSubTab = 'overview'"
    >
      💳 充值通道 & 注册来源
    </button>
    <button
      class="subtab-btn"
      :class="{ active: activeSubTab === 'retention' }"
      @click="activeSubTab = 'retention'"
    >
      📈 渠道留存分析 (registerChannelName)
    </button>
    <button
      class="subtab-btn"
      :class="{ active: activeSubTab === 'daily' }"
      @click="activeSubTab = 'daily'"
    >
      📅 渠道每日报表
    </button>
  </div>

  <template v-if="activeSubTab === 'overview'">
    <div class="panel-card">
      <div class="panel-header">
        <span>💳 三方充值通道表现</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>充值渠道</th>
              <th class="text-right">拉单数</th>
              <th class="text-right">成功单数</th>
              <th class="text-right">成功率</th>
              <th class="text-right">拉单金额</th>
              <th class="text-right">成功金额</th>
              <th class="text-right">金额占比</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!data?.paymentChannels || data.paymentChannels.length === 0">
              <td colspan="7" class="empty-cell">暂无充值通道数据</td>
            </tr>
            <tr v-for="ch in data?.paymentChannels || []" :key="ch.channelName">
              <td class="font-bold">{{ ch.channelName }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(ch.totalOrders) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(ch.successOrders) }}</td>
              <td class="text-right mono font-bold text-emerald">
                {{ formatRatioValue(ch.successRate) }}
              </td>
              <td class="text-right mono">{{ formatNumberWithCommas(ch.totalOrderMoney) }}</td>
              <td class="text-right mono highlight-blue font-bold">
                {{ formatNumberWithCommas(ch.successAmount) }}
              </td>
              <td class="text-right mono">{{ formatRatioValue(ch.amountShare) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>📣 会员注册来源转化 (按 channelSource 聚合)</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>注册来源</th>
              <th class="text-right">注册人数</th>
              <th class="text-right">首充人数</th>
              <th class="text-right">首充转化率</th>
              <th class="text-right">首充总额</th>
              <th class="text-right">累计充值</th>
              <th class="text-right">累计提现</th>
              <th class="text-right">充提差</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!data?.registerChannels || data.registerChannels.length === 0">
              <td colspan="8" class="empty-cell">暂无会员来源数据</td>
            </tr>
            <tr v-for="rc in data?.registerChannels || []" :key="rc.channelSource">
              <td class="font-bold">{{ rc.channelSource }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(rc.registerCount) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(rc.firstDepositCount) }}</td>
              <td class="text-right mono text-emerald">
                {{ formatRatioValue(rc.conversionRate) }}
              </td>
              <td class="text-right mono">{{ formatNumberWithCommas(rc.firstDepositAmount) }}</td>
              <td class="text-right mono highlight-blue">
                {{ formatNumberWithCommas(rc.totalRecharge) }}
              </td>
              <td class="text-right mono highlight-amber">
                {{ formatNumberWithCommas(rc.totalWithdraw) }}
              </td>
              <td
                class="text-right mono font-bold"
                :class="rc.netDiff >= 0 ? 'text-emerald' : 'text-red'"
              >
                {{ formatNumberWithCommas(rc.netDiff) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <Tab5SourceMembersTable
      v-if="query && startDate && endDate"
      :start-date="startDate"
      :end-date="endDate"
      :site-id="siteId"
      :query="query"
    />
    <Tab5WinRunawayTable
      v-if="query && startDate && endDate"
      :start-date="startDate"
      :end-date="endDate"
      :site-id="siteId"
      :query="query"
    />
  </template>

  <Tab5ChannelDailyReportPanel
    v-else-if="activeSubTab === 'daily'"
    :report="data?.channelDaily || null"
  />

  <Tab5ChannelRetentionPanel
    v-else
    :retention="data?.channelRetention || null"
  />
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.subtab-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
}
.subtab-btn {
  border: 1px solid transparent;
  background: transparent;
  color: #64748b;
  font-size: 12.5px;
  font-weight: 600;
  padding: 7px 14px;
  border-radius: 7px;
  cursor: pointer;
}
.subtab-btn:hover {
  background: #f1f5f9;
  color: #1e293b;
}
.subtab-btn.active {
  background: rgba(37, 99, 235, 0.22);
  border-color: rgba(59, 130, 246, 0.55);
  color: #0f172a;
}
</style>
