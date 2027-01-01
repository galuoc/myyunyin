<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'
import Tab6GiftReport from './Tab6GiftReport.vue'
import TagComboInput from '../../components/TagComboInput.vue'
import { dateText } from './recallDistributeSettings'
import {
  RECALL_SOURCE_LABELS,
  fetchClaims,
  flushPendingRecords,
  localRecordsToUpload,
  uploadLocalRecords,
  type RecallClaimRow,
  type RecallClaimsPageParams,
  type RecallClaimsSummary,
  type RecallSource,
} from './recallRecords'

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

/** 顶部菜单：按配送来源看（召回 / 按充值日期 / 导入配送），all = 全部 */
type SourceTab = RecallSource | 'all'
const SOURCE_TABS: { id: SourceTab; label: string }[] = [
  { id: 'recall', label: `🔥 ${RECALL_SOURCE_LABELS.recall}` },
  { id: 'recharge', label: `📅 ${RECALL_SOURCE_LABELS.recharge}` },
  { id: 'import', label: `📥 ${RECALL_SOURCE_LABELS.import}` },
  { id: 'all', label: '全部' },
]
const sourceKey = () => `tab6ClaimsSource_${props.siteId}`
const sourceTab = ref<SourceTab>(
  (() => {
    try {
      const v = localStorage.getItem(sourceKey())
      return SOURCE_TABS.some((t) => t.id === v) ? (v as SourceTab) : 'recall'
    } catch {
      return 'recall'
    }
  })()
)
function setSource(t: SourceTab) {
  view.value = 'list'
  sourceTab.value = t
  try {
    localStorage.setItem(sourceKey(), t)
  } catch {}
}
const rowSource = (r: ClaimRow): RecallSource => r.source || 'recall'
/** 每个菜单的条数（只按配送日期 / 标识，不算下面的筛选） */
const sourceCounts = computed(() => {
  if (paged.value) return srvSourceCounts.value ?? { recall: 0, recharge: 0, import: 0, all: 0 }
  const c: Record<SourceTab, number> = { recall: 0, recharge: 0, import: 0, all: rows.value.length }
  for (const r of rows.value) c[rowSource(r)]++
  return c
})
/** 有没有超级加倍奖励 / 配送后充值 */
const superDoubleFilter = ref<'' | 'yes' | 'no'>('')
const rechargeFilter = ref<'' | 'yes' | 'no'>('')

/** 点表头排序：再点一次换方向，第三次恢复默认（配送时间从新到旧）；没领取 / 没有的始终排最后 */
type SortKey = 'claimTime' | 'superDouble' | 'recharge'
const sortKey = ref<SortKey | null>(null)
const sortDesc = ref(true)
function toggleSort(key: SortKey) {
  if (sortKey.value !== key) {
    sortKey.value = key
    sortDesc.value = true
  } else if (sortDesc.value) {
    sortDesc.value = false
  } else {
    sortKey.value = null
  }
}
const sortMark = (key: SortKey) => (sortKey.value !== key ? '↕' : sortDesc.value ? '↓' : '↑')

/** 整段的全部行：数据报表用；数据来源是旧版本（不支持分页）时列表也用它 */
const rows = ref<ClaimRow[]>([])
const tags = ref<string[]>([])
const rewardsLatest = ref('')
const overview = ref<{ total: number; first: string; last: string } | null>(null)
const loading = ref(false)

/** list = 领取明细（按来源菜单）；report = 数据报表 */
const view = ref<'list' | 'report'>('list')
/** 数据报表：配送前后各看几天的充值 */
const windowDays = ref(7)
watch(windowDays, () => query())
const syncing = ref(false)
const error = ref('')

// ===== 列表分页：筛选 / 排序 / 汇总在数据来源那边做，一次只传一页（几万条一次传完要几十 MB，远程很慢） =====
const PAGE_SIZE = 500
const page = ref(0)
/** 数据来源支持分页（新版本）；旧版本不支持时退回整段拿回来在本页筛 */
const paged = ref(true)
const pageRows = ref<ClaimRow[]>([])
const pageTotal = ref(0)
const srvSummary = ref<RecallClaimsSummary | null>(null)
const srvSourceCounts = ref<Record<SourceTab, number> | null>(null)
/** 整段数据（rows）对应的查询条件：数据报表切过去时条件没变就不重查 */
const fullKey = ref('')
let seq = 0

const rangeInput = () => ({
  startTs: new Date(`${startDate.value || '1970-01-01'}T00:00:00`).getTime(),
  endTs: new Date(`${endDate.value || '2999-12-31'}T23:59:59.999`).getTime(),
  tag: tag.value.trim() || null,
  windowDays: windowDays.value,
})
const pageParams = (offset: number, limit: number, refresh = false): RecallClaimsPageParams => ({
  offset,
  limit,
  source: sourceTab.value,
  status: statusFilter.value,
  superDouble: superDoubleFilter.value,
  recharge: rechargeFilter.value,
  keyword: keyword.value.trim(),
  sortKey: sortKey.value,
  sortDesc: sortDesc.value,
  refresh,
})
function applyMeta(res: Awaited<ReturnType<typeof fetchClaims>>) {
  overview.value = res.overview || null
  tags.value = res.tags
  rewardsLatest.value = res.rewardsLatest
}

/** 列表：取当前页（refresh = 让数据来源重算，不用它缓存的整段结果） */
async function loadList(refresh: boolean) {
  const my = ++seq
  loading.value = true
  error.value = ''
  try {
    const input = rangeInput()
    const res = await fetchClaims({ ...input, page: pageParams(page.value * PAGE_SIZE, PAGE_SIZE, refresh) })
    if (my !== seq) return
    applyMeta(res)
    if (res.paged) {
      paged.value = true
      pageRows.value = res.rows
      pageTotal.value = res.total ?? res.rows.length
      srvSummary.value = res.summary ?? null
      srvSourceCounts.value = res.sourceCounts ?? null
      // 删掉筛选后页数变少：跳到最后一页
      const last = Math.max(0, Math.ceil(pageTotal.value / PAGE_SIZE) - 1)
      if (page.value > last) {
        page.value = last
        return loadList(false)
      }
    } else {
      // 旧版本数据来源：返回的是整段
      paged.value = false
      rows.value = res.rows
      fullKey.value = JSON.stringify(input)
    }
  } catch (err: any) {
    if (my === seq) error.value = err?.message || String(err)
  } finally {
    if (my === seq) loading.value = false
  }
}

/** 数据报表：要整段（含逐笔充值 / 超级加倍明细） */
async function loadReport(force: boolean) {
  const input = rangeInput()
  const key = JSON.stringify(input)
  if (!force && key === fullKey.value) return
  const my = ++seq
  loading.value = true
  error.value = ''
  try {
    const res = await fetchClaims(input)
    if (my !== seq) return
    applyMeta(res)
    rows.value = res.rows
    fullKey.value = key
  } catch (err: any) {
    if (my === seq) error.value = err?.message || String(err)
  } finally {
    if (my === seq) loading.value = false
  }
}

/** 「查询」按钮：按当前视图重新查（重算，不用缓存） */
async function query() {
  if (view.value === 'report') return loadReport(true)
  page.value = 0
  fullKey.value = ''
  return loadList(true)
}

watch(view, (v) => {
  if (v === 'report') void loadReport(false)
})
// 换筛选 / 排序：回到第一页，用数据来源缓存的整段结果重新分页（旧版本数据来源在本页筛，不用查）
function refilter() {
  if (!paged.value) return
  page.value = 0
  void loadList(false)
}
watch([sourceTab, statusFilter, superDoubleFilter, rechargeFilter, sortKey, sortDesc], refilter)
let kwTimer: ReturnType<typeof setTimeout> | undefined
watch(keyword, () => {
  clearTimeout(kwTimer)
  kwTimer = setTimeout(refilter, 300)
})
function goPage(p: number) {
  page.value = p
  void loadList(false)
  containerRef.value?.scrollTo({ top: 0 })
}
const pageCount = computed(() => Math.max(1, Math.ceil(pageTotal.value / PAGE_SIZE)))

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

// 下面的 filtered / sorted / 本地汇总只在旧版本数据来源（不分页）时用
const filtered = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return rows.value.filter(
    (r) =>
      (sourceTab.value === 'all' || rowSource(r) === sourceTab.value) &&
      (!statusFilter.value || r.claimStatus === statusFilter.value) &&
      (!superDoubleFilter.value || (r.superDoubleCount > 0) === (superDoubleFilter.value === 'yes')) &&
      (!rechargeFilter.value || (r.rechargeCount > 0) === (rechargeFilter.value === 'yes')) &&
      (!k || r.account.toLowerCase().includes(k) || r.userId.includes(k))
  )
})

const sorted = computed(() => {
  const key = sortKey.value
  if (!key) return filtered.value
  const dir = sortDesc.value ? -1 : 1
  const has = (r: ClaimRow) =>
    key === 'claimTime' ? !!r.claimTime : key === 'superDouble' ? r.superDoubleCount > 0 : r.rechargeCount > 0
  return [...filtered.value].sort((a, b) => {
    const ha = has(a)
    const hb = has(b)
    if (ha !== hb) return ha ? -1 : 1
    if (!ha) return 0
    if (key === 'claimTime') return a.claimTime < b.claimTime ? -dir : a.claimTime > b.claimTime ? dir : 0
    if (key === 'recharge') return (a.rechargeAmount - b.rechargeAmount || a.rechargeCount - b.rechargeCount) * dir
    return (a.superDoubleAmount - b.superDoubleAmount || a.superDoubleCount - b.superDoubleCount) * dir
  })
})

const summary = computed<RecallClaimsSummary>(() => {
  if (paged.value && srvSummary.value) return srvSummary.value
  const list = paged.value ? [] : filtered.value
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
    superDoubleCount: sum((r) => r.superDoubleCount),
    unclaimed: list.filter((r) => r.claimStatus === 'unclaimed').length,
    rechargeCount: sum((r) => r.rechargeCount),
    rechargeUsers: new Set(list.filter((r) => r.rechargeCount > 0).map((r) => r.account)).size,
    rechargeAmount: sum((r) => r.rechargeAmount),
  }
})

/** 表格显示的行：分页时是当前页，旧版本数据来源时是本页筛好的全部 */
const displayRows = computed(() => (paged.value ? pageRows.value : sorted.value))
/** 筛选后的总条数 / 当前页第一行的序号偏移 */
const listTotal = computed(() => (paged.value ? pageTotal.value : filtered.value.length))
const rowOffset = computed(() => (paged.value ? page.value * PAGE_SIZE : 0))
const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(displayRows, ROW_HEIGHT)

const statusText = (r: ClaimRow) => (r.claimStatus === 'claimed' ? '已领取' : r.claimStatus === 'unclaimed' ? '未领取' : '未找到')
const ruleText = (r: ClaimRow) => (r.ruleId ? `${r.ruleId}${r.ruleName ? ` ${r.ruleName}` : ''}` : '-')
const pct = (v: number) => `${(v * 100).toFixed(1)}%`

const exporting = ref(false)
async function exportExcel() {
  let list: ClaimRow[] = sorted.value
  if (paged.value) {
    // 分页时导出要当前筛选 / 排序下的全部行（limit 0），用数据来源缓存的结果
    exporting.value = true
    try {
      const res = await fetchClaims({ ...rangeInput(), page: pageParams(0, 0) })
      list = res.rows
    } catch (err: any) {
      error.value = `导出失败：${err?.message || err}`
      return
    } finally {
      exporting.value = false
    }
  }
  if (list.length === 0) return
  const headers = ['来源', '配送时间', '标识', '账号', '会员ID', '配送金额', '超级加倍档次', '领取状态', '领取时间', '实际领取金额', '超级加倍奖励次数', '超级加倍奖励金额', '配送后充值笔数', '配送后充值金额']
  const s = summary.value
  const title: ExcelCellItem[] = [
    {
      value: `赠送领取 ${SOURCE_TABS.find((t) => t.id === sourceTab.value)?.label ?? ''}（${props.siteId}）　｜　${startDate.value} ~ ${endDate.value}${tag.value ? `　｜　标识 ${tag.value}` : ''}　｜　${s.count} 条，领取率 ${pct(s.claimRate)}，实际领取 ${formatNumberWithCommas(s.claimedAmount)}`,
      isHeader: true,
    },
  ]
  const head: ExcelCellItem[] = headers.map((h) => ({ value: h, isHeader: true }))
  const data = list.map((r) => [
    RECALL_SOURCE_LABELS[rowSource(r)],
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
  const widths = [10, 20, 18, 24, 12, 12, 36, 10, 20, 14, 12, 14, 12, 14]
  const last = String.fromCharCode(64 + headers.length)
  const xml = buildWorksheetXml([title, head, ...data], widths, 1, [`A1:${last}1`], 22, 2)
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '赠送领取', xml }], `赠送领取_${props.siteId}_${stamp}.xlsx`)
}
</script>

<template>
  <div class="claims-wrap">
    <div class="mode-tabs">
      <button
        v-for="t in SOURCE_TABS"
        :key="t.id"
        class="mode-tab"
        :class="{ active: view === 'list' && sourceTab === t.id }"
        @click="setSource(t.id)"
      >
        {{ t.label }} <span class="tab-count">{{ formatNumberWithCommas(sourceCounts[t.id]) }}</span>
      </button>
      <button class="mode-tab" :class="{ active: view === 'report' }" @click="view = 'report'">📊 数据报表</button>
    </div>
    <div class="panel-card">
      <div class="panel-header">
        <span v-if="view === 'report'">📬 赠送领取 · 📊 数据报表（先选配送日期和标识，报表按这些配送记录算）</span>
        <span v-else>📬 赠送领取 · {{ SOURCE_TABS.find((t) => t.id === sourceTab)?.label }}（活动赠送「立即配送」的记录，对上本机优惠明细和充值）</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="loading || syncing" @click="query">{{ loading ? '查询中...' : '🔍 查询' }}</button>
          <button v-if="local" class="btn-mini" :disabled="loading || syncing" title="跑一轮本机 Tab5 增量同步后再查" @click="syncAndQuery">
            {{ syncing ? '同步中...' : '🔄 同步最新数据' }}
          </button>
          <button v-if="!local && localToUpload > 0" class="btn-mini" :disabled="uploading" @click="uploadLocal">
            {{ uploading ? '补传中...' : `⬆️ 补传本机旧配送记录（${localToUpload}）` }}
          </button>
          <button v-if="view === 'list'" class="btn-mini" :disabled="listTotal === 0 || exporting" @click="exportExcel">
            {{ exporting ? '导出中...' : '📥 导出' }}
          </button>
        </div>
      </div>
      <div class="cond-row">
        <span class="tool-label">配送日期</span>
        <input v-model="startDate" type="date" class="text-input date-input" />
        <span>~</span>
        <input v-model="endDate" type="date" class="text-input date-input" />
        <span class="tool-label">标识</span>
        <TagComboInput v-model="tag" :options="tags" placeholder="全部标识" empty-text="这段日期没有配送记录" />
        <template v-if="view === 'list'">
        <span class="tool-label">领取状态</span>
        <select v-model="statusFilter" class="text-input">
          <option value="">全部</option>
          <option value="claimed">已领取</option>
          <option value="unclaimed">未领取</option>
          <option value="notFound">未找到</option>
        </select>
        <span class="tool-label">超级加倍</span>
        <select v-model="superDoubleFilter" class="text-input">
          <option value="">全部</option>
          <option value="yes">有奖励</option>
          <option value="no">没有</option>
        </select>
        <span class="tool-label">配送后充值</span>
        <select v-model="rechargeFilter" class="text-input">
          <option value="">全部</option>
          <option value="yes">有充值</option>
          <option value="no">没充值</option>
        </select>
        <input v-model="keyword" class="text-input" placeholder="搜账号 / 会员ID" />
        </template>
      </div>
      <div class="cond-row text-xs text-muted">
        {{ local ? '本机' : '对方电脑' }}优惠明细最新到 <b>{{ rewardsLatest || '无数据' }}</b>；在这之后领取的还看不到{{ local ? '，点「同步最新数据」更新' : '，等对方同步' }}。
        「未找到」= 优惠明细里还没有这笔配送的记录（还没同步到，或后台还没审核）。
        <template v-if="overview">
          现在查的库（{{ local ? '本机' : '对方电脑' }}，站点 {{ siteId }}）里共有配送记录 <b>{{ formatNumberWithCommas(overview.total) }}</b> 条<template v-if="overview.total">，{{ overview.first }} ~ {{ overview.last }}</template>。
        </template>
      </div>
      <div v-if="error" class="cond-row text-red text-xs">⚠️ {{ error }}</div>
      <div v-if="view === 'list'" class="summary-row">
        <div class="stat"><span>配送</span><b>{{ formatNumberWithCommas(summary.count) }} 条 / {{ formatNumberWithCommas(summary.users) }} 人</b></div>
        <div class="stat"><span>配送金额</span><b>{{ formatNumberWithCommas(summary.amount) }}</b></div>
        <div class="stat"><span>已领取</span><b class="text-emerald">{{ formatNumberWithCommas(summary.claimed) }} 条（{{ pct(summary.claimRate) }}）</b></div>
        <div class="stat"><span>实际领取金额</span><b class="text-emerald">{{ formatNumberWithCommas(summary.claimedAmount) }}</b></div>
        <div class="stat"><span>未找到</span><b>{{ formatNumberWithCommas(summary.notFound) }} 条</b></div>
        <div class="stat"><span>超级加倍奖励</span><b>{{ summary.superDoubleUsers }} 人 / {{ formatNumberWithCommas(summary.superDoubleAmount) }}</b></div>
        <div class="stat"><span>配送后充值</span><b>{{ summary.rechargeUsers }} 人 / {{ formatNumberWithCommas(summary.rechargeAmount) }}</b></div>
      </div>
    </div>

    <Tab6GiftReport v-if="view === 'report'" v-model:window-days="windowDays" :rows="rows" :loading="loading" />

    <div v-show="view === 'list'" class="panel-card">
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
              <th class="sort-th" title="点击排序" @click="toggleSort('claimTime')">
                领取时间 <span class="sort-mark" :class="{ active: sortKey === 'claimTime' }">{{ sortMark('claimTime') }}</span>
              </th>
              <th class="text-right">实际领取金额</th>
              <th class="text-right sort-th" title="点击排序（按奖励金额）" @click="toggleSort('superDouble')">
                超级加倍奖励 <span class="sort-mark" :class="{ active: sortKey === 'superDouble' }">{{ sortMark('superDouble') }}</span>
              </th>
              <th class="text-right sort-th" title="点击排序（按充值金额）" @click="toggleSort('recharge')">
                配送后充值 <span class="sort-mark" :class="{ active: sortKey === 'recharge' }">{{ sortMark('recharge') }}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="displayRows.length === 0">
              <td colspan="12" class="empty-cell">{{ loading ? '查询中...' : '没有配送记录' }}</td>
            </tr>
            <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="12"></td></tr>
            <tr v-for="{ row: r, index: i } in visibleRows" :key="r.id" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono">{{ rowOffset + i + 1 }}</td>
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
          <!-- 汇总：跟着当前筛选，固定在表格底部 -->
          <tfoot v-if="listTotal > 0">
            <tr>
              <td colspan="3" class="font-bold">汇总（{{ formatNumberWithCommas(summary.count) }} 条）</td>
              <td colspan="2" class="mono">{{ formatNumberWithCommas(summary.users) }} 人</td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(summary.amount) }}</td>
              <td></td>
              <td class="mono" :title="`已领取 ${summary.claimed} / 未领取 ${summary.unclaimed} / 未找到 ${summary.notFound}`">
                <span class="text-emerald">已领 {{ summary.claimed }}</span> · 未领 {{ summary.unclaimed }} · 未找到 {{ summary.notFound }}
              </td>
              <td class="mono">领取率 {{ pct(summary.claimRate) }}</td>
              <td class="text-right mono font-bold text-emerald">{{ formatNumberWithCommas(summary.claimedAmount) }}</td>
              <td class="text-right mono">{{ summary.superDoubleCount }} 次 / {{ formatNumberWithCommas(summary.superDoubleAmount) }}</td>
              <td class="text-right mono">{{ summary.rechargeCount }} 笔 / {{ formatNumberWithCommas(summary.rechargeAmount) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div v-if="paged && listTotal > PAGE_SIZE" class="pager">
        <button class="btn-mini" :disabled="loading || page === 0" @click="goPage(0)">⏮ 首页</button>
        <button class="btn-mini" :disabled="loading || page === 0" @click="goPage(page - 1)">◀ 上一页</button>
        <span class="mono">
          第 {{ page + 1 }} / {{ pageCount }} 页（{{ formatNumberWithCommas(rowOffset + 1) }} ~
          {{ formatNumberWithCommas(Math.min(rowOffset + PAGE_SIZE, listTotal)) }}，共 {{ formatNumberWithCommas(listTotal) }} 条，每页 {{ PAGE_SIZE }} 条）
        </span>
        <button class="btn-mini" :disabled="loading || page >= pageCount - 1" @click="goPage(page + 1)">下一页 ▶</button>
        <button class="btn-mini" :disabled="loading || page >= pageCount - 1" @click="goPage(pageCount - 1)">末页 ⏭</button>
      </div>
      <div class="panel-note">
        实际领取金额 = 配送的彩金已领取时的金额；超级加倍奖励只算金额 = 领取金额 × 这次档次某一阶倍数的（倍数对不上的是会员参加的别的超级加倍活动）；配送后充值算到这个会员下一次配送之前。配送记录存在数据库里（连远程就是对方电脑的库），几台电脑共用。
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

.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 8px 0 2px;
  font-size: 12px;
}

.mode-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mode-tab {
  padding: 6px 16px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #ffffff;
  color: #475569;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.mode-tab:hover {
  border-color: #93c5fd;
}

.mode-tab.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.tab-count {
  font-size: 11px;
  font-weight: 500;
  opacity: 0.8;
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
  /* 表格自己滚动、表头固定：高度跟着窗口，不让外层页面一起滚 */
  max-height: calc(100vh - 220px);
  min-height: 320px;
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

.list-wrap .data-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: #f1f5f9;
  /* border-collapse 下边框不跟着 sticky 走，用阴影画底线 */
  box-shadow: inset 0 -1px 0 #cbd5e1;
}

.list-wrap .data-table tfoot td {
  position: sticky;
  bottom: 0;
  z-index: 2;
  background: #f1f5f9;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: inset 0 1px 0 #cbd5e1;
}

.sort-th {
  cursor: pointer;
  user-select: none;
}

.sort-th:hover {
  color: #0f172a;
}

.sort-mark {
  color: #cbd5e1;
  font-size: 11px;
}

.sort-mark.active {
  color: #2563eb;
}
</style>
