<script setup lang="ts">
import { formatNumberWithCommas } from '../../tab3/utils/formatters'

defineProps<{
  rows: any[]
  keyword: string
  sortBy: 'recharge' | 'withdraw' | 'net' | 'reward'
}>()

const emit = defineEmits<{
  (e: 'update:keyword', val: string): void
  (e: 'update:sortBy', val: 'recharge' | 'withdraw' | 'net' | 'reward'): void
  (e: 'search'): void
}>()
</script>

<template>
  <div class="panel-card">
    <div class="panel-header filter-header">
      <span>👑 会员充提与净贡献排行 (Top 150)</span>
      <div class="inline-filters">
        <input
          :value="keyword"
          type="text"
          class="search-input"
          placeholder="搜索账号 / UID / 渠道..."
          @input="emit('update:keyword', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <select
          :value="sortBy"
          class="select-input"
          @change="emit('update:sortBy', ($event.target as HTMLSelectElement).value as any)"
        >
          <option value="recharge">按充值额排序</option>
          <option value="withdraw">按提现额排序</option>
          <option value="net">按充提差排序</option>
          <option value="reward">按优惠额排序</option>
        </select>
        <button class="btn-mini" @click="emit('search')">搜索</button>
      </div>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>#</th>
            <th>会员账号</th>
            <th>渠道来源</th>
            <th class="text-right">VIP</th>
            <th class="text-right">充值笔数</th>
            <th class="text-right">充值总额</th>
            <th class="text-right">提现笔数</th>
            <th class="text-right">提现总额</th>
            <th class="text-right">充提差</th>
            <th class="text-right">优惠总额</th>
            <th>注册时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows || rows.length === 0">
            <td colspan="11" class="empty-cell">暂无匹配的会员统计数据</td>
          </tr>
          <tr v-for="(u, idx) in rows || []" :key="u.account">
            <td class="mono text-muted">{{ Number(idx) + 1 }}</td>
            <td class="mono font-bold">{{ u.account }}</td>
            <td>{{ u.channelSource }}</td>
            <td class="text-right mono">V{{ u.vipLevel }}</td>
            <td class="text-right mono">{{ u.rechargeCount }}</td>
            <td class="text-right mono highlight-blue font-bold">
              {{ formatNumberWithCommas(u.rechargeAmount) }}
            </td>
            <td class="text-right mono">{{ u.withdrawCount }}</td>
            <td class="text-right mono highlight-amber">
              {{ formatNumberWithCommas(u.withdrawAmount) }}
            </td>
            <td
              class="text-right mono font-bold"
              :class="u.netDiff >= 0 ? 'text-emerald' : 'text-red'"
            >
              {{ formatNumberWithCommas(u.netDiff) }}
            </td>
            <td class="text-right mono highlight-purple">
              {{ formatNumberWithCommas(u.rewardAmount) }}
            </td>
            <td class="mono text-xs text-muted">{{ u.registerTime }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

