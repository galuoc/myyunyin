<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'
import { dateText } from './recallDistributeSettings'
import { fetchClaims, flushPendingRecords, localRecordsToUpload, uploadLocalRecords, type RecallClaimRow } from './recallRecords'

/**
 * 召回领取：召回赠送「立即配送」记下的配送记录，对上同一个库的优惠明细和充值（都在 Tab6 的数据来源库）
 * - 配送的彩金有没有领、什么时候领、领了多少
 * - 配送后的超级加倍奖励、回充（到这个会员下一次配送前）
 * 用本机数据时，优惠明细 / 充值不是最新可点「同步最新数据」；连远程时可把本机旧配送记录补传过去
 */

const props = defineProps<{ siteId: string; local: boolean }>()

type ClaimRow = RecallClaimRow

const ROW_HEIGHT = 32
const today = new Date()
const startDate = ref(dateText(new Date(today.getTime() - 6 * 86_400_000)))
const endDate = ref(dateText(today))
const tag = ref('')
const statusFilter = ref<'' | 'claimed' | 'unclaimed' | 'notFound'>('')
const keyword = ref('')

const rows = ref<ClaimRow[]>([])
const tags = ref<string[]>([])
const rewardsLatest = ref('')
const overview = ref<{ total: number; first: string; last: string } | null>(null)
const loading = ref(false)
const syncing = ref(false)
const error = ref('')

async function query() {
  loading.value = true
  error.value = ''
  try {
    const res = await fetchClaims({
      startTs: new Date(`${startDate.value || '1970-01-01'}T00:00:00`).getTime(),
      endTs: new Date(`${endDate.value || '2999-12-31'}T23:59:59.999`).getTime(),
      tag: tag.value.trim() || null,
    })
    rows.value = res.rows
    overview.value = res.overview || null
    tags.value = res.tags
    rewardsLatest.value = res.rewardsLatest
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}

async function syncAndQuery() {
  syncing.value = true
  error.value = ''
  try {
    const res = await window.browserAPI.tab6.recallClaimsSync()
    if (!res.ok) throw new Error(res.error || '同步失败')
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    syncing.value = false
  }
  await query()
}

// 本机库里以前只记在本机的配送记录：连远程时提示补传到对方库
const localToUpload = ref(0)
const uploading = ref(false)
async function checkLocalRecords() {
  if (props.local) return
  try {
    localToUpload.value = (await localRecordsToUpload(props.siteId)).records.length
  } catch {
    localToUpload.value = 0
  }
}
async function uploadLocal() {
  if (!window.confirm(`把本机的 ${localToUpload.value} 条旧配送记录补传到数据库（对方电脑）？重复的会自动忽略`)) return
  uploading.value = true
  error.value = ''
  try {
    await uploadLocalRecords(props.siteId)
    localToUpload.value = 0
    await query()
  } catch (err: any) {
    error.value = `补传失败：${err?.message || err}`
  } finally {
    uploading.value = false
  }
}

void flushPendingRecords(props.siteId).finally(() => query())
void checkLocalRecords()

const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return rows.value.filter(
    (r) =>
      (!statusFilter.value || r.claimStatus === statusFilter.value) &&
      (!k || r.account.toLowerCase().includes(k) || r.userId.includes(k))
  )
})

const summary = computed(() => {
  const list = filtered.value
  const sum = (f: (r: ClaimRow) => number) => list.reduce((s, r) => s + f(r), 0)
  const claimed = list.filter((r) => r.claimStatus === 'claimed').length
  return {
    count: list.length,
    users: new Set(list.map((r) => r.account)).size,
    amount: sum((r) => r.amount),
    claimed,
    claimRate: list.length ? claimed / list.length : 0,
    claimedAmount: sum((r) => r.claimedAmount),
    notFound: list.filter((r) => r.claimStatus === 'notFound').length,
    superDoubleUsers: new Set(list.filter((r) => r.superDoubleCount > 0).map((r) => r.account)).size,
    superDoubleAmount: sum((r) => r.superDoubleAmount),
    rechargeUsers: new Set(list.filter((r) => r.rechargeCount > 0).map((r) => r.account)).size,
    rechargeAmount: sum((r) => r.rechargeAmount),
  }
})

const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(filtered, ROW_HEIGHT)

const statusText = (r: ClaimRow) => (r.claimStatus === 'claimed' ? '已领取' : r.claimStatus === 'unclaimed' ? '未领取' : '未找到')
const ruleText = (r: ClaimRow) => (r.ruleId ? `${r.ruleId}${r.ruleName ? ` ${r.ruleName}` : ''}` : '-')
const pct = (v: number) => `${(v * 100).toFixed(1)}%`

function exportExcel() {
  const list = filtered.value
  if (list.length === 0) return
  const headers = ['配送时间', '标识', '账号', '会员ID', '配送金额', '超级加倍档次', '领取状态', '领取时间', '实际领取金额', '超级加倍奖励次数', '超级加倍奖励金额', '配送后充值笔数', '配送后充值金额']
  const s = summary.value
  const title: ExcelCellItem[] = [
    {
      value: `召回领取（${props.siteId}）　｜　${startDate.value} ~ ${endDate.value}${tag.value ? `　｜　标识 ${tag.value}` : ''}　｜　${s.count} 条，领取率 ${pct(s.claimRate)}，实际领取 ${formatNumberWithCommas(s.claimedAmount)}`,
      isHeader: true,
    },
  ]
  const head: ExcelCellItem[] = headers.map((h) => ({ value: h, isHeader: true }))
  const data = list.map((r) => [
    r.distributeTime,
    r.tag,
    r.account,
    r.userId,
    r.amount,
    ruleText(r),
    statusText(r),
    r.claimTime,
    { value: r.claimedAmount, customStyleIdx: 22 } as ExcelCellItem,
    r.superDoubleCount,
    r.superDoubleAmount,
    r.rechargeCount,
    r.rechargeAmount,
  ])
  const widths = [20, 18, 24, 12, 12, 36, 10, 20, 14, 12, 14, 12, 14]
  const last = String.fromCharCode(64 + headers.length)
  const xml = buildWorksheetXml([title, head, ...data], widths, 1, [`A1:${last}1`], 22, 2)
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '召回领取', xml }], `召回领取_${props.siteId}_${stamp}.xlsx`)
}
</script>

<template>
  <div class="claims-wrap">
    <div class="panel-card">
      <div class="panel-header">
        <span>📬 召回领取（召回赠送「立即配送」的记录，对上本机优惠明细和充值）</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading || syncing" @click="query">{{ loading ? '查询中...' : '🔍 查询' }}</button>
          <button v-if="local" class="btn-mini" :disabled="loading || syncing" title="跑一轮本机 Tab5 增量同步后再查" @click="syncAndQuery">
            {{ syncing ? '同步中...' : '🔄 同步最新数据' }}
          </button>
          <button v-if="!local && localToUpload > 0" class="btn-mini" :disabled="uploading" @click="uploadLocal">
            {{ uploading ? '补传中...' : `⬆️ 补传本机旧配送记录（${localToUpload}）` }}
          </button>
          <button class="btn-mini" :disabled="filtered.length === 0" @click="exportExcel">📥 导出</button>
        </div>
      </div>
      <div class="cond-row">
        <span class="tool-label">配送日期</span>
        <input v-model="startDate" type="date" class="text-input date-input" />
        <span>~</span>
        <input v-model="endDate" type="date" class="text-input date-input" />
        <span class="tool-label">标识</span>
        <input v-model="tag" class="text-input" list="recall-claim-tags" placeholder="全部标识" />
        <datalist id="recall-claim-tags">
          <option v-for="t in tags" :key="t" :value="t" />
        </datalist>
        <span class="tool-label">领取状态</span>
        <select v-model="statusFilter" class="text-input">
          <option value="">全部</option>
          <option value="claimed">已领取</option>
          <option value="unclaimed">未领取</option>
          <option value="notFound">未找到</option>
        </select>
        <input v-model="keyword" class="text-input" placeholder="搜账号 / 会员ID" />
      </div>
      <div class="cond-row text-xs text-muted">
        {{ local ? '本机' : '对方电脑' }}优惠明细最新到 <b>{{ rewardsLatest || '无数据' }}</b>；在这之后领取的还看不到{{ local ? '，点「同步最新数据」更新' : '，等对方同步' }}。
        「未找到」= 优惠明细里还没有这笔配送的记录（还没同步到，或后台还没审核）。
        <template v-if="overview">
          现在查的库（{{ local ? '本机' : '对方电脑' }}，站点 {{ siteId }}）里共有配送记录 <b>{{ formatNumberWithCommas(overview.total) }}</b> 条<template v-if="overview.total">，{{ overview.first }} ~ {{ overview.last }}</template>。
        </template>
      </div>
      <div v-if="error" class="cond-row text-red text-xs">⚠️ {{ error }}</div>
      <div class="summary-row">
        <div class="stat"><span>配送</span><b>{{ formatNumberWithCommas(summary.count) }} 条 / {{ formatNumberWithCommas(summary.users) }} 人</b></div>
        <div class="stat"><span>配送金额</span><b>{{ formatNumberWithCommas(summary.amount) }}</b></div>
        <div class="stat"><span>已领取</span><b class="text-emerald">{{ formatNumberWithCommas(summary.claimed) }} 条（{{ pct(summary.claimRate) }}）</b></div>
        <div class="stat"><span>实际领取金额</span><b class="text-emerald">{{ formatNumberWithCommas(summary.claimedAmount) }}</b></div>
        <div class="stat"><span>未找到</span><b>{{ formatNumberWithCommas(summary.notFound) }} 条</b></div>
        <div class="stat"><span>超级加倍奖励</span><b>{{ summary.superDoubleUsers }} 人 / {{ formatNumberWithCommas(summary.superDoubleAmount) }}</b></div>
        <div class="stat"><span>配送后充值</span><b>{{ summary.rechargeUsers }} 人 / {{ formatNumberWithCommas(summary.rechargeAmount) }}</b></div>
      </div>
    </div>

    <div class="panel-card">
      <div ref="containerRef" class="table-wrap list-wrap" @scroll="onScroll">
        <table class="data-table list-table">
          <thead>
            <tr>
              <th>#</th>
              <th>配送时间</th>
              <th>标识</th>
              <th>账号</th>
              <th>会员ID</th>
              <th class="text-right">配送金额</th>
              <th>超级加倍档次</th>
              <th>领取状态</th>
              <th>领取时间</th>
              <th class="text-right">实际领取金额</th>
              <th class="text-right">超级加倍奖励</th>
              <th class="text-right">配送后充值</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filtered.length === 0">
              <td colspan="12" class="empty-cell">{{ loading ? '查询中...' : '没有配送记录' }}</td>
            </tr>
            <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="12"></td></tr>
            <tr v-for="{ row: r, index: i } in visibleRows" :key="r.id" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono">{{ i + 1 }}</td>
              <td class="mono">{{ r.distributeTime }}</td>
              <td>{{ r.tag || '-' }}</td>
              <td>{{ r.account }}</td>
              <td class="mono">{{ r.userId }}</td>
              <td class="text-right mono">{{ formatNumberWithCommas(r.amount) }}</td>
              <td :title="ruleText(r)">{{ ruleText(r) }}</td>
              <td :class="{ 'text-emerald': r.claimStatus === 'claimed', 'text-muted': r.claimStatus === 'notFound' }">{{ statusText(r) }}</td>
              <td class="mono">{{ r.claimTime || '-' }}</td>
              <td class="text-right mono font-bold" :class="{ 'text-emerald': r.claimedAmount > 0 }">{{ formatNumberWithCommas(r.claimedAmount) }}</td>
              <td class="text-right mono">{{ r.superDoubleCount ? `${r.superDoubleCount} 次 / ${formatNumberWithCommas(r.superDoubleAmount)}` : '-' }}</td>
              <td class="text-right mono">{{ r.rechargeCount ? `${r.rechargeCount} 笔 / ${formatNumberWithCommas(r.rechargeAmount)}` : '-' }}</td>
            </tr>
            <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="12"></td></tr>
          </tbody>
        </table>
      </div>
      <div class="panel-note">
        实际领取金额 = 配送的彩金已领取时的金额；超级加倍奖励、配送后充值都算到这个会员下一次配送之前。配送记录存在数据库里（连远程就是对方电脑的库），几台电脑共用。
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.claims-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.header-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cond-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 16px 0;
  font-size: 12.5px;
  color: #334155;
}

.tool-label {
  font-weight: 600;
  color: #475569;
}

.text-input {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.date-input {
  width: 130px;
}

.summary-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 120px;
  padding: 8px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
  font-size: 12px;
  color: #64748b;
}

.stat b {
  font-size: 14px;
  color: #0f172a;
}

.list-wrap {
  max-height: 600px;
  overflow: auto;
}

.list-table td {
  white-space: nowrap;
  padding-top: 0;
  padding-bottom: 0;
}

.list-table .pad-row td {
  padding: 0;
  border: none;
}

.list-wrap .data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
