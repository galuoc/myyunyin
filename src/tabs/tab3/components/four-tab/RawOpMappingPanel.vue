<script setup lang="ts">
import type { Tab3BackendDailyReportItem } from '../../../../types/browser'

defineProps<{
  item: Tab3BackendDailyReportItem
  history: Tab3BackendDailyReportItem[]
  selectedDate: string
}>()

const emit = defineEmits<{
  (e: 'update:selectedDate', val: string): void
}>()

function onSelectChange(event: Event) {
  const target = event.target as HTMLSelectElement
  emit('update:selectedDate', target.value)
}
</script>

<template>
  <div class="sub-section">
    <div class="sub-header">
      <span>
        📋 窗口 1 运营报表接口原始数据映射 (/report/operationalStatic/dailyOperationReport/list + 留存报表)
      </span>
      <div class="inline-row">
        <span class="sub-note">切换查看日期：</span>
        <select :value="selectedDate" class="form-select raw-date-select" @change="onSelectChange">
          <option v-for="r in history" :key="r.reportDate" :value="r.reportDate">
            {{ r.reportDate }}
          </option>
        </select>
      </div>
    </div>
    <div class="raw-mapping-grid">
      <div class="raw-kv"><span>日期</span><b class="mono">{{ item.reportDate }}</b></div>
      <div class="raw-kv"><span>币种</span><b>{{ item.currencyDesc }}</b></div>
      <div class="raw-kv"><span>账号余额</span><b class="mono">{{ item.accountBalance }}</b></div>
      <div class="raw-kv"><span>访问量</span><b class="mono">{{ item.channelLinkUniqueIpCount }}</b></div>
      <div class="raw-kv"><span>新增代理人数</span><b class="mono">{{ item.newAgents }}</b></div>
      <div class="raw-kv"><span>注册</span><b class="mono">{{ item.newMembersRegistered }}</b></div>
      <div class="raw-kv">
        <span>首充</span><b class="mono highlight-blue">{{ item.firstDepositMembers }}</b>
      </div>
      <div class="raw-kv"><span>登录</span><b class="mono">{{ item.loginMembers }}</b></div>
      <div class="raw-kv"><span>充值人数</span><b class="mono">{{ item.depositMembers }}</b></div>
      <div class="raw-kv"><span>充值次数</span><b class="mono">{{ item.depositTimes }}</b></div>
      <div class="raw-kv"><span>提现人数</span><b class="mono">{{ item.withdrawMembers }}</b></div>
      <div class="raw-kv"><span>提现次数</span><b class="mono">{{ item.withdrawTimes }}</b></div>
      <div class="raw-kv"><span>大R玩家(人)</span><b class="mono">{{ item.bigPlayers }}</b></div>
      <div class="raw-kv"><span>首充金额</span><b class="mono">{{ item.firstDepositAmount }}</b></div>
      <div class="raw-kv"><span>充值总额</span><b class="mono">{{ item.totalDeposit }}</b></div>
      <div class="raw-kv"><span>转账充值</span><b class="mono">{{ item.transferDeposit }}</b></div>
      <div class="raw-kv"><span>三方充值</span><b class="mono">{{ item.thirdPartyDeposit }}</b></div>
      <div class="raw-kv"><span>提现总额</span><b class="mono">{{ item.totalWithdraw }}</b></div>
      <div class="raw-kv"><span>转账提现</span><b class="mono">{{ item.transferWithdraw }}</b></div>
      <div class="raw-kv"><span>充提差</span><b class="mono">{{ item.depositWithdrawDiff }}</b></div>
      <div class="raw-kv"><span>手动上分</span><b class="mono">{{ item.manualAdd }}</b></div>
      <div class="raw-kv"><span>手动下分</span><b class="mono">{{ item.manualSub }}</b></div>
      <div class="raw-kv"><span>投注人数</span><b class="mono">{{ item.gameBetMembers }}</b></div>
      <div class="raw-kv"><span>有效投注</span><b class="mono">{{ item.gameEffectiveBet }}</b></div>
      <div class="raw-kv"><span>杀率</span><b class="mono">{{ item.gameKillRate }}</b></div>
      <div class="raw-kv"><span>游戏盈亏</span><b class="mono">{{ item.gameProfitLoss }}</b></div>
      <div class="raw-kv"><span>投注未结算</span><b class="mono">{{ item.gameBetSettlementNo }}</b></div>
      <div class="raw-kv"><span>游戏账变</span><b class="mono">{{ item.gameCapital }}</b></div>
      <div class="raw-kv"><span>投充比</span><b class="mono">{{ item.betToDepositRatio }}</b></div>
      <div class="raw-kv"><span>佣金</span><b class="mono">{{ item.commission }}</b></div>
      <div class="raw-kv"><span>优惠总额</span><b class="mono">{{ item.giftTotal }}</b></div>
      <div class="raw-kv"><span>活动奖励</span><b class="mono">{{ item.activityRewards }}</b></div>
      <div class="raw-kv"><span>返水</span><b class="mono">{{ item.vipBackwater }}</b></div>
      <div class="raw-kv"><span>VIP奖励</span><b class="mono">{{ item.vipRewards }}</b></div>
      <div class="raw-kv"><span>充值优惠</span><b class="mono">{{ item.rechargeGift }}</b></div>
      <div class="raw-kv">
        <span>留存报表:注册且首充</span>
        <b class="mono highlight-emerald">{{ item.firstRechargeAndRegisterUserCount }}</b>
      </div>
      <div class="raw-kv"><span>更新时间</span><b class="mono">{{ item.updateTime }}</b></div>
    </div>
  </div>
</template>

<style scoped src="../../styles/tab3Shared.css"></style>

