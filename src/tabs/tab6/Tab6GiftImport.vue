<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { useVirtualRows } from '../../composables/useVirtualRows'
import Tab6RecallDistribute from './Tab6RecallDistribute.vue'

/**
 * 导入配送：读一个 .xlsx 的所有工作表（每个表都要有「彩金」列，「会员账号」「会员ID」至少一列；
 * 只有 ID 没账号的行按 ID 配送，账号用本地会员库补，查不到时记录里用「ID:xxx」），
 * 按彩金归类后用同一个超级加倍档次批量配送；配送记录来源记为 import，在「赠送领取」里单独看
 * 导入的名单和选的档次按站点存在本机 localStorage，不改任何数据
 */

const props = defineProps<{
  siteId: string
  rules: { id: number; name: string; status: number }[]
  ruleName: (id: string) => string
  ruleTitle: (id: string) => string
  sentStats: Map<string, { count: number; lastTime: string; tags: string[] }>
  usedTags: string[]
  statsError: string
  reloadStats: () => Promise<void>
}>()

interface ImportRow {
  sheet: string
  line: number
  userId: string
  account: string
  amount: number
  /** 表格里没账号，按会员 ID 配送 */
  byId?: boolean
}
interface ImportState {
  fileName: string
  importedAt: string
  sheets: { name: string; count: number; errors: string[] }[]
  /** 不配送的工作表 */
  excludedSheets: string[]
  rows: ImportRow[]
  ruleId: string
}

const ROW_HEIGHT = 30
const storageKey = () => `tab6GiftImport_${props.siteId}`
const emptyState = (): ImportState => ({ fileName: '', importedAt: '', sheets: [], excludedSheets: [], rows: [], ruleId: '' })
function loadState(): ImportState {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey()) || 'null')
    if (saved && Array.isArray(saved.rows)) return { ...emptyState(), ...saved }
  } catch {}
  return emptyState()
}
const state = ref<ImportState>(loadState())
watch(
  state,
  (s) => {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(s))
    } catch {}
  },
  { deep: true }
)
watch(
  () => props.siteId,
  () => {
    state.value = loadState()
  }
)

const picking = ref(false)
const error = ref('')

async function pickFile() {
  picking.value = true
  error.value = ''
  try {
    const res = await window.browserAPI.tab6.pickGiftImport()
    if (!res.ok) throw new Error(res.error)
    if (res.canceled) return
    const rows: ImportRow[] = []
    for (const sh of res.sheets) for (const r of sh.rows) rows.push({ sheet: sh.name, ...r })
    if (rows.length === 0) throw new Error('表格里没有可配送的会员（每个工作表要有「彩金」列，以及「会员账号」或「会员ID」列）')
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    state.value = {
      ...state.value,
      fileName: res.fileName,
      importedAt: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
      sheets: res.sheets.map((sh) => ({ name: sh.name, count: sh.rows.length, errors: sh.errors })),
      excludedSheets: [],
      rows,
    }
  } catch (err: any) {
    error.value = err?.message || String(err)
  } finally {
    picking.value = false
  }
}

function clearImport() {
  if (!window.confirm('清空导入的名单？')) return
  state.value = { ...emptyState(), ruleId: state.value.ruleId }
}

function toggleSheet(name: string) {
  const list = state.value.excludedSheets
  state.value.excludedSheets = list.includes(name) ? list.filter((x) => x !== name) : [...list, name]
}

/** 后台还在的档次才用 */
const ruleId = computed(() => (props.rules.some((r) => String(r.id) === state.value.ruleId) ? state.value.ruleId : ''))
const ruleOptions = computed(() => props.rules.filter((r) => r.status === 1 || String(r.id) === state.value.ruleId))

/** 认人用的：有账号用账号，只有 ID（本地库也查不到账号）用「ID:xxx」，配送记录 / 已送统计也按它 */
const memberKey = (r: { account: string; userId: string }) => r.account || `ID:${r.userId}`
/** 只有 ID、本地库查不到账号的人数 */
const noAccountCount = computed(() => listRows.value.filter((r) => !r.account).length)

/** 这次要送的：勾选的工作表；同一个账号出现多次只送第一次 */
const activeRows = computed(() => {
  const excluded = new Set(state.value.excludedSheets)
  const seen = new Set<string>()
  const out: (ImportRow & { rowKey: string })[] = []
  let dup = 0
  for (const r of state.value.rows) {
    if (excluded.has(r.sheet)) continue
    const key = memberKey(r).toLowerCase()
    if (seen.has(key)) {
      dup++
      continue
    }
    seen.add(key)
    out.push({ ...r, rowKey: `${r.sheet}#${r.line}` })
  }
  return { rows: out, dup }
})
const listRows = computed(() => activeRows.value.rows)

/** 按彩金归类 */
const byAmount = computed(() => {
  const m = new Map<number, number>()
  for (const r of listRows.value) m.set(r.amount, (m.get(r.amount) || 0) + 1)
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([amount, count]) => ({ amount, count, total: amount * count }))
})
const totalAmount = computed(() => listRows.value.reduce((s, r) => s + r.amount, 0))
const sheetTotal = (name: string) => state.value.rows.filter((r) => r.sheet === name).reduce((s, r) => s + r.amount, 0)
const allErrors = computed(() => state.value.sheets.flatMap((sh) => sh.errors.map((e) => `${sh.name}：${e}`)))

const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(listRows, ROW_HEIGHT)

const sentText = (account: string) => {
  const x = props.sentStats.get(account)
  return x ? `${x.count} 次` : ''
}
const sentTitle = (account: string) => {
  const x = props.sentStats.get(account)
  return x ? `最近 ${x.lastTime}；标识：${x.tags.join('、') || '-'}` : ''
}

const showDistribute = ref(false)
const distributeRows = computed(() =>
  listRows.value.map((r) => ({ rowKey: r.rowKey, userId: r.userId, account: r.account, amount: r.amount, ruleId: ruleId.value, byId: !!r.byId }))
)
</script>

<template>
  <div class="gift-import">
    <div class="panel-card">
      <div class="panel-header">
        <span>📥 导入配送（每个工作表要有「彩金」列，以及「会员账号」或「会员ID」列，没账号的按 ID 配送；全部送同一个超级加倍档次）</span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="picking" @click="pickFile">{{ picking ? '读取中...' : '📂 选择表格' }}</button>
          <button v-if="state.rows.length" class="btn-mini" @click="clearImport">清空</button>
        </div>
      </div>
      <div class="cond-row">
        <template v-if="state.fileName">
          <span>已导入 <b>{{ state.fileName }}</b>（{{ state.importedAt }}），共 {{ formatNumberWithCommas(state.rows.length) }} 行</span>
        </template>
        <span v-else class="text-muted">还没导入表格，点「选择表格」</span>
      </div>
      <div v-if="error" class="cond-row text-red">⚠️ {{ error }}</div>

      <div v-if="state.sheets.length" class="cond-row">
        <span class="tool-label">工作表</span>
        <label v-for="sh in state.sheets" :key="sh.name" class="sheet-chip" :class="{ off: state.excludedSheets.includes(sh.name) }">
          <input type="checkbox" :checked="!state.excludedSheets.includes(sh.name)" @change="toggleSheet(sh.name)" />
          {{ sh.name }} <span class="mono">{{ formatNumberWithCommas(sh.count) }} 人 / {{ formatNumberWithCommas(sheetTotal(sh.name)) }}</span>
          <span v-if="sh.errors.length" class="text-red">（{{ sh.errors.length }} 行有问题）</span>
        </label>
      </div>

      <div class="cond-row">
        <span class="tool-label">全部送的超级加倍档次</span>
        <select v-model="state.ruleId" class="text-input rule-select">
          <option value="">不分配档次</option>
          <option v-for="r in ruleOptions" :key="r.id" :value="String(r.id)" :title="ruleTitle(String(r.id))">
            {{ r.id }} {{ r.name }}{{ r.status === 1 ? '' : '（已停用）' }}
          </option>
        </select>
        <span v-if="state.ruleId && !ruleId" class="text-red text-xs">⚠️ 选的档次在后台已经没有了，请重新选</span>
      </div>

      <div v-if="listRows.length" class="summary-row">
        <div class="stat"><span>这次配送</span><b>{{ formatNumberWithCommas(listRows.length) }} 人</b></div>
        <div class="stat"><span>彩金合计</span><b>{{ formatNumberWithCommas(totalAmount) }}</b></div>
        <div v-for="g in byAmount" :key="g.amount" class="stat">
          <span>彩金 {{ formatNumberWithCommas(g.amount) }}</span>
          <b>{{ formatNumberWithCommas(g.count) }} 人 / {{ formatNumberWithCommas(g.total) }}</b>
        </div>
      </div>
      <div v-if="activeRows.dup || noAccountCount || allErrors.length" class="cond-row text-xs">
        <span v-if="activeRows.dup" class="text-red">同一个账号出现多次的 {{ activeRows.dup }} 行只送第一次。</span>
        <span v-if="noAccountCount" class="text-muted">有 {{ noAccountCount }} 人只有 ID、本地会员库查不到账号：照样按 ID 配送，但「赠送领取」对不上这些人的领取 / 回充。</span>
        <details v-if="allErrors.length">
          <summary class="text-red">{{ allErrors.length }} 行没读进来（点开看）</summary>
          <div v-for="(e, i) in allErrors" :key="i" class="text-muted">{{ e }}</div>
        </details>
      </div>
    </div>

    <div class="panel-card">
      <div class="panel-header">
        <span>名单（{{ formatNumberWithCommas(listRows.length) }} 人）</span>
        <div class="header-tools">
          <span v-if="statsError" class="text-red text-xs">⚠️ 读配送记录失败：{{ statsError }}</span>
          <button class="btn-mini btn-primary" :disabled="listRows.length === 0" @click="showDistribute = true">🚀 立即配送</button>
        </div>
      </div>
      <div ref="containerRef" class="table-wrap list-wrap" @scroll="onScroll">
        <table class="data-table list-table">
          <thead>
            <tr>
              <th>#</th>
              <th>工作表</th>
              <th class="text-right">行号</th>
              <th>会员ID</th>
              <th>账号</th>
              <th class="text-right">彩金</th>
              <th>超级加倍档次</th>
              <th class="text-right">已送</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="listRows.length === 0">
              <td colspan="8" class="empty-cell">没有名单</td>
            </tr>
            <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="8"></td></tr>
            <tr v-for="{ row: r, index: i } in visibleRows" :key="r.rowKey" :style="{ height: `${ROW_HEIGHT}px` }">
              <td class="mono">{{ i + 1 }}</td>
              <td>{{ r.sheet }}</td>
              <td class="text-right mono">{{ r.line }}</td>
              <td class="mono">{{ r.userId || '-' }}</td>
              <td :title="r.byId ? '表格里没账号，按会员 ID 配送' : ''">
                {{ r.account || '（本地库没有）' }}<span v-if="r.byId" class="by-id">按ID</span>
              </td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(r.amount) }}</td>
              <td>{{ ruleId ? `${ruleId} ${ruleName(ruleId)}` : '-' }}</td>
              <td class="text-right mono" :title="sentTitle(memberKey(r))">{{ sentText(memberKey(r)) }}</td>
            </tr>
            <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="8"></td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <Tab6RecallDistribute
      v-if="showDistribute"
      :site-id="siteId"
      :rows="distributeRows"
      :rule-name="ruleName"
      :sent-stats="sentStats"
      :used-tags="usedTags"
      :stats-error="statsError"
      :reload-stats="reloadStats"
      source="import"
      @close="showDistribute = false"
    />
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.gift-import {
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

.cond-row:last-child {
  padding-bottom: 10px;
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

.rule-select {
  max-width: 360px;
}

.sheet-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
  cursor: pointer;
}

.sheet-chip.off {
  opacity: 0.5;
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
  min-width: 110px;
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
  max-height: calc(100vh - 260px);
  min-height: 300px;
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
  box-shadow: inset 0 -1px 0 #cbd5e1;
}

.by-id {
  margin-left: 4px;
  padding: 0 4px;
  border-radius: 4px;
  background: #e0f2fe;
  color: #0369a1;
  font-size: 11px;
}

.btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
}
</style>
