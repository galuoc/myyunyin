<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'

/** 新人赠送六存效果：某首存日的会员明细，可按是否发布优惠、存数筛选 */

const props = defineProps<{
  date: string
  /** Tab6 远程查看时经共享服务查对方电脑 */
  remote?: boolean
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

interface CohortUser {
  userId: string
  account: string
  registerTime: string
  registerChannel: string
  firstRechargeTime: string
  firstRechargeAmount: number
  giftCount: number
  giftClaimedCount: number
  giftClaimedAmount: number
  /** 第 1、2、3… 次赠送是否已领 */
  giftClaims: boolean[]
  depositCount: number
  totalDeposit: number
  lastDepositTime: string
}

// 与表格「二存 / 三存…」同口径：达到第 n 存（充值笔数 ≥ n）
const STAGE_OPTIONS = [
  { value: 0, label: '全部存数' },
  { value: 2, label: '二存' },
  { value: 3, label: '三存' },
  { value: 4, label: '四存' },
  { value: 5, label: '五存' },
  { value: 6, label: '六存' },
  { value: -1, label: '只有首存（没有二存）' },
]
const STAGE_NAMES = ['-', '首存', '二存', '三存', '四存', '五存']

const rows = ref<CohortUser[]>([])
const isLoading = ref(false)
const error = ref('')
const giftFilter = ref<'all' | 'gift' | 'noGift'>('all')
const claimFilter = ref<'all' | 'claimed' | 'unclaimed'>('all')
const stageFilter = ref(0)

const matchStage = (r: CohortUser, n: number) => (n === -1 ? r.depositCount <= 1 : r.depositCount >= n)

/**
 * 发布 / 领取看第几次赠送（与分阶段漏斗「第 n 次赠送人数 / 已领人数」同口径）：
 * 选二存~五存看第 n 次，六存看第 5 次（赠送最多 5 次），全部存数 / 只有首存看第 1 次
 */
function giftIndexOf(stage: number): number {
  if (stage >= 2) return Math.min(stage, 5)
  return 1
}

function matchGift(r: CohortUser, stage: number): boolean {
  const k = giftIndexOf(stage)
  const published = r.giftClaims.length >= k
  const claimed = r.giftClaims[k - 1] === true
  if (giftFilter.value === 'gift' && !published) return false
  if (giftFilter.value === 'noGift' && published) return false
  if (claimFilter.value === 'claimed' && !claimed) return false
  if (claimFilter.value === 'unclaimed' && claimed) return false
  return true
}

const stageCount = (n: number) => rows.value.filter((r) => matchStage(r, n) && matchGift(r, n)).length

const filteredRows = computed(() =>
  rows.value.filter((r) => matchStage(r, stageFilter.value) && matchGift(r, stageFilter.value))
)

const currentGiftIndex = computed(() => giftIndexOf(stageFilter.value))
const GIFT_INDEX_NAMES = ['', '第 1 次', '第 2 次', '第 3 次', '第 4 次', '第 5 次']

function stageGiftText(r: CohortUser): string {
  const k = currentGiftIndex.value
  if (r.giftClaims.length < k) return '未发布'
  return r.giftClaims[k - 1] ? '已领' : '未领'
}

function stageName(n: number) {
  return n >= 6 ? `${n}存` : STAGE_NAMES[n]
}

async function load() {
  isLoading.value = true
  error.value = ''
  try {
    const input = { menu: 'compare' as const, startDate: props.date, endDate: props.date, filters: { giftCohortUsers: true } }
    const res: any = props.remote
      ? await window.browserAPI.tab6.queryAnalytics(input)
      : await window.browserAPI.tab5.queryAnalytics(input)
    if (!res?.ok) throw new Error(res?.error || '查询失败')
    rows.value = Array.isArray(res.data) ? res.data : []
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    isLoading.value = false
  }
}

function copyIds() {
  void navigator.clipboard.writeText(filteredRows.value.map((r) => r.userId).join('\n'))
}

onMounted(load)
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal-panel">
      <div class="modal-header">
        <span>👥 {{ date }} 首存会员（{{ formatNumberWithCommas(rows.length) }} 人）</span>
        <button class="modal-close" @click="emit('close')">×</button>
      </div>

      <div class="filter-bar">
        <select v-model="giftFilter" class="stage-select">
          <option value="all">全部发布状态</option>
          <option value="gift">{{ GIFT_INDEX_NAMES[currentGiftIndex] }}已发布</option>
          <option value="noGift">{{ GIFT_INDEX_NAMES[currentGiftIndex] }}未发布</option>
        </select>
        <select v-model="claimFilter" class="stage-select">
          <option value="all">全部领取状态</option>
          <option value="claimed">{{ GIFT_INDEX_NAMES[currentGiftIndex] }}已领取</option>
          <option value="unclaimed">{{ GIFT_INDEX_NAMES[currentGiftIndex] }}未领取</option>
        </select>
        <select v-model.number="stageFilter" class="stage-select">
          <option v-for="o in STAGE_OPTIONS" :key="o.value" :value="o.value">
            {{ o.label }}（{{ stageCount(o.value) }}）
          </option>
        </select>
        <span class="filter-count">当前 {{ filteredRows.length }} 人</span>
        <button class="btn-mini" :disabled="filteredRows.length === 0" @click="copyIds">复制会员ID</button>
      </div>

      <div class="dialog-body">
        <div v-if="isLoading" class="empty-cell">加载中...</div>
        <div v-else-if="error" class="empty-cell error-text">⚠️ {{ error }}</div>
        <table v-else class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th>注册渠道</th>
              <th>注册时间</th>
              <th>首存时间</th>
              <th class="text-right">首存金额</th>
              <th class="text-right">{{ GIFT_INDEX_NAMES[currentGiftIndex] }}赠送</th>
              <th class="text-right">当天赠送次数</th>
              <th class="text-right">已领赠送</th>
              <th class="text-right">存数</th>
              <th class="text-right">充值总额</th>
              <th>最近充值</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRows.length === 0">
              <td colspan="13" class="empty-cell">没有符合条件的会员</td>
            </tr>
            <tr v-for="(r, i) in filteredRows" :key="r.userId">
              <td class="mono">{{ i + 1 }}</td>
              <td class="mono">{{ r.userId }}</td>
              <td>{{ r.account }}</td>
              <td>{{ r.registerChannel || '-' }}</td>
              <td class="mono">{{ r.registerTime }}</td>
              <td class="mono">{{ r.firstRechargeTime }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.firstRechargeAmount) }}</td>
              <td class="text-right mono font-bold"
                :class="stageGiftText(r) === '已领' ? 'text-emerald' : stageGiftText(r) === '未领' ? 'highlight-amber' : 'text-red'">
                {{ stageGiftText(r) }}
              </td>
              <td class="text-right mono">{{ r.giftCount > 0 ? `${r.giftCount} 次` : '-' }}</td>
              <td class="text-right mono">
                {{ r.giftClaimedCount > 0 ? `${r.giftClaimedCount} 次 / ${formatNumberWithCommas(r.giftClaimedAmount)}` : '-' }}
              </td>
              <td class="text-right mono font-bold">{{ stageName(r.depositCount) }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.totalDeposit) }}</td>
              <td class="mono">{{ r.lastDepositTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="dialog-note">
        只算首存当天发放的「新人福利充值」| 选二存~五存时，发布 / 领取看第 n 次赠送（六存看第 5 次，全部存数看第 1 次），人数与分阶段漏斗一致 |
        二存 / 三存… = 充值达到第 n 笔
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>

<style scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 999;
}

.modal-panel {
  width: 1180px;
  max-width: 94vw;
  /* 固定高度：切换筛选时弹窗大小不跳动，表格在内部滚动 */
  height: 80vh;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.12);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  font-weight: 700;
  font-size: 13.5px;
  color: #0f172a;
}

.modal-close {
  border: none;
  background: transparent;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  line-height: 1;
}

.filter-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 1px solid #e2e8f0;
  font-size: 12.5px;
}

.stage-select {
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
}

.filter-count {
  color: #64748b;
}

.dialog-body {
  flex: 1;
  overflow: auto;
}

.dialog-note {
  padding: 8px 16px;
  border-top: 1px solid #e2e8f0;
  color: #64748b;
  font-size: 11.5px;
}

.error-text {
  color: #dc2626;
}

.data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
