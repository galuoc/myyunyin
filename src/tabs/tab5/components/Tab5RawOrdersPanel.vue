<script setup lang="ts">
import type { Tab5SyncSource } from '../../../types/browser'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'

export interface Tab5RawFilterState {
  status: string
  channel: string
  registerChannel: string
  firstDeposit: string
  userTimeMode: 'register' | 'firstRecharge' | 'all'
  userSort: 'register' | 'firstRecharge' | 'totalRecharge' | 'totalWithdraw' | 'netDiff'
  taskType: string
  claimed: string
  testMode: 'normal' | 'onlyTest'
  opType: string
  patronType: string
  minAmount: string
  maxAmount: string
}

const SOURCE_LABELS: { source: Tab5SyncSource; label: string }[] = [
  { source: 'users', label: '会员列表' },
  { source: 'recharges', label: '充值列表' },
  { source: 'withdraws', label: '提现列表' },
  { source: 'rewards', label: '优惠明细' },
  { source: 'patrons', label: '养客记录' },
]

const props = defineProps<{
  source: Tab5SyncSource
  keyword: string
  filters: Tab5RawFilterState
  page: number
  pageSize: number
  data: {
    total?: number
    summary?: { labelA: string; valA: number; labelB: string; valB: number }
    rows?: any[]
  } | null
}>()

const emit = defineEmits<{
  (e: 'update:source', val: Tab5SyncSource): void
  (e: 'update:keyword', val: string): void
  (e: 'update:filters', val: Tab5RawFilterState): void
  (e: 'search'): void
  (e: 'reset-filters'): void
  (e: 'page-change', delta: number): void
}>()

function patchFilter<K extends keyof Tab5RawFilterState>(key: K, val: Tab5RawFilterState[K], triggerSearch = false) {
  emit('update:filters', { ...props.filters, [key]: val })
  if (triggerSearch) emit('search')
}
</script>

<template>
  <div class="panel-card">
    <!-- 第一行：切表 + 关键词搜索 -->
    <div class="panel-header filter-header">
      <div class="inline-filters">
        <button
          v-for="s in SOURCE_LABELS"
          :key="s.source"
          class="tab-pill"
          :class="{ active: source === s.source }"
          @click="emit('update:source', s.source)"
        >
          {{ s.label }}
        </button>
      </div>
      <div class="inline-filters">
        <input
          :value="keyword"
          type="text"
          class="search-input"
          placeholder="账号 / UID / 订单号 / 关键词..."
          @input="emit('update:keyword', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <button class="btn-mini btn-search" @click="emit('search')">🔍 检索</button>
        <button class="btn-mini" @click="emit('reset-filters')">重置</button>
      </div>
    </div>

    <!-- 第二行：按当前表动态展示专属筛选条件 -->
    <div class="sub-filter-bar">
      <!-- 会员列表筛选 -->
      <template v-if="source === 'users'">
        <select
          :value="filters.userTimeMode"
          class="select-input"
          title="日期筛选口径"
          @change="patchFilter('userTimeMode', ($event.target as HTMLSelectElement).value as any, true)"
        >
          <option value="register">按注册日期</option>
          <option value="firstRecharge">按首充日期</option>
          <option value="all">不限日期(全库)</option>
        </select>
        <select
          :value="filters.firstDeposit"
          class="select-input"
          @change="patchFilter('firstDeposit', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">首充状态: 全部</option>
          <option value="yes">已首充</option>
          <option value="no">未首充</option>
        </select>
        <input
          :value="filters.channel"
          type="text"
          class="search-input filter-sm"
          placeholder="渠道来源 (如 Facebook)"
          @input="patchFilter('channel', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.registerChannel"
          type="text"
          class="search-input filter-sm"
          placeholder="注册渠道 (如 LeGo/fb5)"
          @input="patchFilter('registerChannel', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.minAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="总充值 ≥"
          @input="patchFilter('minAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.maxAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="总充值 ≤"
          @input="patchFilter('maxAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <select
          :value="filters.userSort"
          class="select-input"
          @change="patchFilter('userSort', ($event.target as HTMLSelectElement).value as any, true)"
        >
          <option value="register">排序: 注册时间↓</option>
          <option value="firstRecharge">排序: 首充时间↓</option>
          <option value="totalRecharge">排序: 总充值↓</option>
          <option value="totalWithdraw">排序: 总提现↓</option>
          <option value="netDiff">排序: 充提差↓</option>
        </select>
        <select
          :value="filters.testMode"
          class="select-input"
          title="测试层级会员也存在本地，默认不显示"
          @change="patchFilter('testMode', ($event.target as HTMLSelectElement).value as any, true)"
        >
          <option value="normal">用户层级: 只看正常用户</option>
          <option value="onlyTest">用户层级: 只看测试用户</option>
        </select>
      </template>

      <!-- 充值列表筛选 -->
      <template v-else-if="source === 'recharges'">
        <select
          :value="filters.status"
          class="select-input"
          @change="patchFilter('status', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">订单状态: 全部</option>
          <option value="success">支付成功</option>
          <option value="pending">支付中 / 补单审核中</option>
          <option value="fail">失败 / 超时 / 取消</option>
        </select>
        <select
          :value="filters.channel"
          class="select-input"
          @change="patchFilter('channel', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">充值通道: 全部</option>
          <option value="BANKPAY">BANKPAY</option>
          <option value="TARSPAY">TARSPAY</option>
          <option value="YPAY">YPAY</option>
          <option value="Cas9">Cas9</option>
        </select>
        <input
          :value="filters.minAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="实到金额 ≥"
          @input="patchFilter('minAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.maxAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="实到金额 ≤"
          @input="patchFilter('maxAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
      </template>

      <!-- 提现列表筛选 -->
      <template v-else-if="source === 'withdraws'">
        <select
          :value="filters.status"
          class="select-input"
          @change="patchFilter('status', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">出款状态: 全部</option>
          <option value="success">出款成功</option>
          <option value="pending">审核中 / 支付中</option>
          <option value="fail">拒绝 / 失败 / 退回</option>
        </select>
        <input
          :value="filters.channel"
          type="text"
          class="search-input filter-sm"
          placeholder="出款通道 / 银行关键词"
          @input="patchFilter('channel', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.minAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="出款金额 ≥"
          @input="patchFilter('minAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.maxAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="出款金额 ≤"
          @input="patchFilter('maxAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
      </template>

      <!-- 养客记录筛选 -->
      <template v-else-if="source === 'patrons'">
        <select
          :value="filters.opType"
          class="select-input"
          @change="patchFilter('opType', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">操作状态: 全部</option>
          <option value="1">手动开启 (1)</option>
          <option value="3">达成条件关闭 (3)</option>
          <option value="0">自动开启 (0)</option>
          <option value="2">手动关闭 (2)</option>
          <option value="4">超时关闭 (4)</option>
        </select>
        <select
          :value="filters.patronType"
          class="select-input"
          @change="patchFilter('patronType', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">养客档位: 全部</option>
          <option value="0">快速养客</option>
          <option value="1">慢速养客</option>
          <option value="2">极速养客</option>
        </select>
        <input
          :value="filters.minAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="预设额度 ≥"
          @input="patchFilter('minAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.maxAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="预设额度 ≤"
          @input="patchFilter('maxAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
      </template>

      <!-- 优惠明细筛选 -->
      <template v-else>
        <select
          :value="filters.taskType"
          class="select-input"
          @change="patchFilter('taskType', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">优惠分类: 全部</option>
          <option value="2">VIP领取 (2)</option>
          <option value="6">活动领取 (6)</option>
          <option value="6-53">天降宝箱 (6-53)</option>
          <option value="6-52">超级加倍 (6-52)</option>
          <option value="7">代理佣金 (7)</option>
          <option value="8">返水领取 (8)</option>
          <option value="9">任务中心-新人 (9)</option>
          <option value="10">任务中心-每日 (10)</option>
          <option value="11">任务中心-每周 (11)</option>
          <option value="12">利息宝 (12)</option>
          <option value="13">公告 (13)</option>
          <option value="14">APP下载奖励 (14)</option>
        </select>
        <select
          :value="filters.claimed"
          class="select-input"
          @change="patchFilter('claimed', ($event.target as HTMLSelectElement).value, true)"
        >
          <option value="">领取状态: 全部</option>
          <option value="1">已领取</option>
          <option value="0">未领取</option>
        </select>
        <input
          :value="filters.minAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="赠送金额 ≥"
          @input="patchFilter('minAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <input
          :value="filters.maxAmount"
          type="number"
          class="search-input filter-num mono"
          placeholder="赠送金额 ≤"
          @input="patchFilter('maxAmount', ($event.target as HTMLInputElement).value)"
          @keyup.enter="emit('search')"
        />
        <select
          :value="filters.testMode"
          class="select-input"
          title="切换查看正常用户（本地SQLite）或测试层级用户（实时查询窗口1）"
          @change="patchFilter('testMode', ($event.target as HTMLSelectElement).value as any, true)"
        >
          <option value="normal">用户层级: 只看正常用户</option>
          <option value="onlyTest">用户层级: 只看测试用户</option>
        </select>
      </template>

      <!-- 右侧实时筛选汇总 -->
      <div v-if="data?.summary" class="filter-summary mono">
        <span>匹配 <b>{{ formatNumberWithCommas(data?.total ?? 0) }}</b> 条</span>
        <span>
          {{ data.summary.labelA }}:
          <b class="highlight-blue">{{ formatNumberWithCommas(data.summary.valA) }}</b>
        </span>
        <span>
          {{ data.summary.labelB }}:
          <b class="text-emerald">{{ formatNumberWithCommas(data.summary.valB) }}</b>
        </span>
      </div>
    </div>

    <div class="table-wrap">
      <table v-if="source === 'users'" class="data-table">
        <thead>
          <tr>
            <th>UID</th>
            <th>账号</th>
            <th>渠道来源</th>
            <th>注册渠道</th>
            <th class="text-right">VIP</th>
            <th class="text-right">首充金额</th>
            <th>首充时间</th>
            <th class="text-right">总充值(次)</th>
            <th class="text-right">总提现(次)</th>
            <th class="text-right">总充提差额</th>
            <th>最后活跃</th>
            <th>注册时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!data?.rows || data.rows.length === 0">
            <td colspan="12" class="empty-cell">无符合条件的会员记录</td>
          </tr>
          <tr v-for="r in data?.rows || []" :key="r.user_id">
            <td class="mono text-muted">{{ r.user_id }}</td>
            <td class="mono font-bold">{{ r.account }}</td>
            <td>{{ r.channel_source || '-' }}</td>
            <td class="text-xs">{{ r.register_channel || '-' }}</td>
            <td class="text-right mono">V{{ r.vip_level }}</td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.first_recharge_amount) }}</td>
            <td class="mono text-xs text-muted">{{ r.first_recharge_time || '-' }}</td>
            <td class="text-right mono highlight-blue">
              {{ formatNumberWithCommas(r.total_recharge) }} ({{ r.recharge_count }})
            </td>
            <td class="text-right mono highlight-amber">
              {{ formatNumberWithCommas(r.total_withdraw) }} ({{ r.withdraw_count }})
            </td>
            <td
              class="text-right mono font-bold"
              :class="(r.net_diff ?? 0) >= 0 ? 'text-emerald' : 'text-red'"
            >
              {{ formatNumberWithCommas(r.net_diff ?? r.total_recharge - r.total_withdraw) }}
            </td>
            <td class="mono text-xs text-muted">{{ r.last_login_time || '-' }}</td>
            <td class="mono text-xs text-muted">{{ r.register_time || '-' }}</td>
          </tr>
        </tbody>
      </table>

      <table v-else-if="source === 'recharges'" class="data-table">
        <thead>
          <tr>
            <th>ID / 订单号</th>
            <th>会员账号</th>
            <th>渠道</th>
            <th>状态</th>
            <th class="text-right">下单金额</th>
            <th class="text-right">实到金额</th>
            <th>创建时间</th>
            <th>完成时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!data?.rows || data.rows.length === 0">
            <td colspan="8" class="empty-cell">无符合条件的充值记录</td>
          </tr>
          <tr v-for="r in data?.rows || []" :key="r.order_key">
            <td class="mono text-xs">
              <div>{{ r.order_key }}</div>
              <div v-if="r.order_no" class="text-muted">{{ r.order_no }}</div>
            </td>
            <td class="mono font-bold">
              {{ r.user_account }}
              <span v-if="r.is_test" class="pill pill-warn" style="margin-left: 4px">测试</span>
            </td>
            <td>{{ r.channel_name || '-' }}</td>
            <td>
              <span class="pill" :class="r.is_success ? 'pill-ok' : 'pill-muted'">
                {{ r.order_status_text }}
              </span>
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.order_money) }}</td>
            <td class="text-right mono highlight-blue font-bold">
              {{ formatNumberWithCommas(r.actual_money) }}
            </td>
            <td class="mono text-xs text-muted">{{ r.create_time }}</td>
            <td class="mono text-xs text-muted">{{ r.complete_time || '-' }}</td>
          </tr>
        </tbody>
      </table>

      <table v-else-if="source === 'withdraws'" class="data-table">
        <thead>
          <tr>
            <th>ID / 订单号</th>
            <th>会员账号</th>
            <th>渠道/银行</th>
            <th>状态</th>
            <th class="text-right">申请金额</th>
            <th class="text-right">实际出款</th>
            <th class="text-right">手续费</th>
            <th>创建时间</th>
            <th>完成时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!data?.rows || data.rows.length === 0">
            <td colspan="9" class="empty-cell">无符合条件的提现记录</td>
          </tr>
          <tr v-for="r in data?.rows || []" :key="r.order_key">
            <td class="mono text-xs">
              <div>{{ r.order_key }}</div>
              <div v-if="r.order_no" class="text-muted">{{ r.order_no }}</div>
            </td>
            <td class="mono font-bold">
              {{ r.user_account }}
              <span v-if="r.is_test" class="pill pill-warn" style="margin-left: 4px">测试</span>
            </td>
            <td>{{ r.channel_name || '-' }}</td>
            <td>
              <span class="pill" :class="r.is_success ? 'pill-ok' : 'pill-muted'">
                {{ r.order_status_text }}
              </span>
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.order_money) }}</td>
            <td class="text-right mono highlight-amber font-bold">
              {{ formatNumberWithCommas(r.actual_money) }}
            </td>
            <td class="text-right mono">{{ formatNumberWithCommas(r.fee) }}</td>
            <td class="mono text-xs text-muted">{{ r.create_time }}</td>
            <td class="mono text-xs text-muted">{{ r.complete_time || '-' }}</td>
          </tr>
        </tbody>
      </table>

      <table v-else-if="source === 'patrons'" class="data-table">
        <thead>
          <tr>
            <th>UID</th>
            <th>会员账号</th>
            <th>状态</th>
            <th>养客类型</th>
            <th class="text-right">预设养客额度</th>
            <th class="text-right">实际赠送</th>
            <th class="text-right">投注局数</th>
            <th>记录时间 (UTC+7)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!data?.rows || data.rows.length === 0">
            <td colspan="8" class="empty-cell">无符合条件的养客记录</td>
          </tr>
          <tr v-for="r in data?.rows || []" :key="r.record_key">
            <td class="mono text-muted">{{ r.account3d_id }}</td>
            <td class="mono font-bold">
              {{ r.user_account }}
              <span v-if="r.is_test" class="pill pill-warn" style="margin-left: 4px">测试</span>
            </td>
            <td>
              <span
                class="pill"
                :class="r.op_type === 1 ? 'pill-ok' : r.op_type === 3 ? 'pill-warn' : 'pill-muted'"
              >
                {{ r.op_type_text }}
              </span>
            </td>
            <td>{{ r.patron_type_text || '-' }}</td>
            <td class="text-right mono highlight-blue font-bold">
              {{ formatNumberWithCommas(r.preset_amount) }}
            </td>
            <td class="text-right mono highlight-purple">
              {{ formatNumberWithCommas(r.gift_amount) }}
            </td>
            <td class="text-right mono">{{ r.bet_count }}</td>
            <td class="mono text-xs text-muted">{{ r.save_time || '-' }}</td>
          </tr>
        </tbody>
      </table>

      <table v-else class="data-table">
        <thead>
          <tr>
            <th>会员账号</th>
            <th>类型</th>
            <th>活动/任务名称</th>
            <th class="text-right">赠送金额</th>
            <th>领取状态</th>
            <th>领取时间</th>
            <th>创建时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!data?.rows || data.rows.length === 0">
            <td colspan="7" class="empty-cell">无符合条件的优惠记录</td>
          </tr>
          <tr v-for="r in data?.rows || []" :key="r.record_key">
            <td class="mono font-bold">
              {{ r.user_account }}
              <span v-if="r.is_test" class="pill pill-warn" style="margin-left: 4px">测试</span>
            </td>
            <td class="mono">
              {{ r.task_son_type ? `${r.task_type}-${r.task_son_type}` : r.task_type }}
            </td>
            <td>{{ r.task_name || '-' }}</td>
            <td class="text-right mono highlight-purple font-bold">
              {{ formatNumberWithCommas(r.prize_amount) }}
            </td>
            <td>
              <span class="pill" :class="r.is_claimed ? 'pill-ok' : 'pill-muted'">
                {{ r.is_claimed ? '已领取' : '未领取' }}
              </span>
            </td>
            <td class="mono text-xs text-muted">{{ r.get_time || '-' }}</td>
            <td class="mono text-xs text-muted">{{ r.create_time }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="pager-bar">
      <span class="text-xs text-muted">
        共 {{ formatNumberWithCommas(data?.total ?? 0) }} 条 · 第 {{ page }} 页
      </span>
      <div class="inline-filters">
        <button class="btn-mini" :disabled="page <= 1" @click="emit('page-change', -1)">
          上一页
        </button>
        <button
          class="btn-mini"
          :disabled="page * pageSize >= (data?.total ?? 0)"
          @click="emit('page-change', 1)"
        >
          下一页
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.sub-filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 14px;
  background: #ffffff;
  border-bottom: 1px solid #e2e8f0;
}
.filter-sm {
  width: 155px;
}
.filter-num {
  width: 112px;
}
.btn-search {
  background: #2563eb;
  border-color: #3b82f6;
  color: #ffffff;
  font-weight: 600;
}
.btn-search:hover {
  background: #1d4ed8;
}
.filter-summary {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 12px;
  font-size: 11.5px;
  color: #64748b;
}
.check-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #334155;
  padding: 4px 8px;
  border-radius: 6px;
  background: #f1f5f9;
  border: 1px solid #cbd5e1;
  cursor: pointer;
  user-select: none;
}
</style>
