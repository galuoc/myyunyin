<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { Tab5ShareLogEntry } from '../../../types/browser'
import { renderSimpleMarkdown } from '../utils/simpleMarkdown'
import { ALL_PRESETS, formatCost } from '../utils/aiModels'
import { ACTIVITY_DEFS } from '../../tab6/forecast/forecastStore'

/**
 * 数据共享的访问记录：别的电脑用窗口 6 查了什么、问了 AI 什么（问题、回答、AI 查过的 SQL、提的改动、花了多少钱），
 * 对方的 AI 提问还在跑时这里实时看到进度，也可以在本机停掉
 */

const emit = defineEmits<{ (e: 'close'): void }>()

const list = ref<Tab5ShareLogEntry[]>([])
const filter = ref<'all' | 'ai' | 'query' | 'error'>('all')
const selectedId = ref('')

const MENU_LABELS: Record<string, string> = {
  overview: '原始数据纵览',
  daily: '每日数据',
  sameTime: '同时段对比',
  orders: '数据检索',
  compare: '运营报表统计',
  channels: '渠道与来源分析',
  rewards: '优惠彩金结构',
  recall: '活动赠送',
  abuse: '疑似刷子',
  rechargeTier: '充值分层与留存',
  retentionUsers: '留存会员',
  sourceMembers: '来源会员',
  depositSeq: '首存复存',
  betRatio: '投注充值比',
  forecast: '活动预测',
}
const activityLabel = (id: string) => {
  const d = ACTIVITY_DEFS.find((x) => x.id === id)
  return d ? `${d.icon} ${d.label}` : id
}
const KIND_LABELS = { query: '🔎 查询', ai: '🤖 AI 提问', other: '⚙️ 其他', denied: '⛔ 密码错误' }

function targetText(e: Tab5ShareLogEntry): string {
  if (e.kind === 'query') return MENU_LABELS[e.target] || e.target
  if (e.kind === 'ai') return activityLabel(e.target)
  return e.target ? activityLabel(e.target) : ''
}
function summaryText(e: Tab5ShareLogEntry): string {
  if (e.kind === 'ai') return e.ai?.question || ''
  return e.detail
}

const filtered = computed(() =>
  list.value.filter((e) =>
    filter.value === 'all' ? true : filter.value === 'error' ? e.status === 'error' || e.kind === 'denied' : e.kind === filter.value
  )
)
const counts = computed(() => ({
  ai: list.value.filter((e) => e.kind === 'ai').length,
  query: list.value.filter((e) => e.kind === 'query').length,
  error: list.value.filter((e) => e.status === 'error' || e.kind === 'denied').length,
  running: list.value.filter((e) => e.status === 'running').length,
}))
const selected = computed(() => list.value.find((e) => e.id === selectedId.value) ?? null)

const fmtTime = (ts: number) => {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const fmtMs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} 分钟` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} 秒` : `${ms} ms`)
const modelLabel = (id?: string) => ALL_PRESETS.find((m) => m.id === id)?.label || id || ''

// 还在跑的显示已用时间
const now = ref(Date.now())
const timer = setInterval(() => (now.value = Date.now()), 1000)

function stopAi(e: Tab5ShareLogEntry) {
  if (confirm('停止对方电脑这次 AI 提问？对方会收到「已停止」。')) void window.browserAPI.tab5.shareAiStop(e.id)
}
async function clearAll() {
  if (!confirm('清空全部访问记录？')) return
  await window.browserAPI.tab5.shareClearLog()
}

let off: (() => void) | null = null
onMounted(async () => {
  off = window.browserAPI.tab5.onShareLog((ev) => {
    if (ev.cleared) {
      list.value = []
      selectedId.value = ''
      return
    }
    const e = ev.entry
    if (!e) return
    const i = list.value.findIndex((x) => x.id === e.id)
    if (i >= 0) list.value[i] = e
    else {
      list.value.unshift(e)
      if (list.value.length > 300) list.value.length = 300
    }
  })
  list.value = (await window.browserAPI.tab5.shareGetLog()) || []
  const firstAi = list.value.find((e) => e.kind === 'ai')
  if (firstAi) selectedId.value = firstAi.id
})
onUnmounted(() => {
  off?.()
  clearInterval(timer)
})
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal-panel log-panel">
      <div class="modal-header">
        <span>👀 访问记录 · 别的电脑通过数据共享查了什么、问了 AI 什么</span>
        <button class="modal-close" @click="emit('close')">×</button>
      </div>

      <div class="log-bar">
        <div class="seg">
          <button :class="{ active: filter === 'all' }" @click="filter = 'all'">全部 {{ list.length }}</button>
          <button :class="{ active: filter === 'ai' }" @click="filter = 'ai'">🤖 AI 提问 {{ counts.ai }}</button>
          <button :class="{ active: filter === 'query' }" @click="filter = 'query'">🔎 查询 {{ counts.query }}</button>
          <button :class="{ active: filter === 'error' }" @click="filter = 'error'">出错 / 被拒 {{ counts.error }}</button>
        </div>
        <span v-if="counts.running" class="running-tip">⏳ {{ counts.running }} 个请求进行中</span>
        <span class="log-hint">只留最近 300 条（窗口 6 轮询的库概况不记）</span>
        <button class="btn-mini" :disabled="!list.length" @click="clearAll">清空</button>
      </div>

      <div class="log-body">
        <div class="log-list">
          <div v-if="!filtered.length" class="log-empty">还没有记录。开启「🌐 数据共享」后，别的电脑在窗口 6 查数据、问 AI 都会记在这里。</div>
          <div
            v-for="e in filtered"
            :key="e.id"
            class="log-row"
            :class="{ active: e.id === selectedId, err: e.status === 'error' || e.kind === 'denied', run: e.status === 'running' }"
            @click="selectedId = e.id"
          >
            <div class="row-top">
              <span class="mono">{{ fmtTime(e.ts) }}</span>
              <span class="mono ip">{{ e.ip }}</span>
              <span v-if="e.siteId" class="site">{{ e.siteId }}</span>
              <span class="kind">{{ KIND_LABELS[e.kind] }}</span>
              <span class="tgt">{{ targetText(e) }}</span>
              <span class="st">
                <template v-if="e.status === 'running'">⏳ {{ fmtMs(now - e.ts) }}</template>
                <template v-else-if="e.status === 'error'">✗ {{ fmtMs(e.elapsedMs) }}</template>
                <template v-else>✓ {{ fmtMs(e.elapsedMs) }}</template>
              </span>
            </div>
            <div class="row-sum">{{ summaryText(e) }}<span v-if="e.error" class="err-text"> · {{ e.error }}</span></div>
          </div>
        </div>

        <div class="log-detail">
          <div v-if="!selected" class="log-empty">点左边一条看详情。</div>
          <template v-else>
            <div class="d-head">
              <b>{{ KIND_LABELS[selected.kind] }}</b> {{ targetText(selected) }}
              <span class="log-hint">{{ fmtTime(selected.ts) }} · {{ selected.ip }}{{ selected.siteId ? ` · 站点 ${selected.siteId}` : '' }} · {{ selected.url }}</span>
              <button v-if="selected.kind === 'ai' && selected.status === 'running'" class="btn-mini warn" @click="stopAi(selected)">停止</button>
            </div>
            <div v-if="selected.error" class="d-err">⚠️ {{ selected.error }}</div>

            <template v-if="selected.ai">
              <div class="d-label">问题<span v-if="selected.ai.rounds > 1" class="log-hint">（这个活动的第 {{ selected.ai.rounds }} 轮对话）</span></div>
              <div class="d-q">{{ selected.ai.question }}</div>

              <div class="d-label">AI 查了 {{ selected.ai.steps.length }} 步</div>
              <div v-for="(s, j) in selected.ai.steps" :key="j" class="d-step" :class="{ bad: !s.ok }">
                <div>{{ s.ok ? '✓' : '✗' }} {{ s.purpose }} <span class="log-hint">{{ s.sql ? `${s.rowCount} 行 · ${s.elapsedMs}ms` : '' }}</span></div>
                <pre v-if="s.sql" class="mono">{{ s.sql }}</pre>
                <div v-if="s.error" class="err-text">{{ s.error }}</div>
              </div>
              <div v-if="selected.status === 'running'" class="log-hint">⏳ {{ modelLabel(selected.ai.model) || 'AI' }} 分析中，已用 {{ fmtMs(now - selected.ts) }}…</div>

              <template v-if="selected.ai.reply">
                <div class="d-label">AI 的回答</div>
                <div class="md d-reply" v-html="renderSimpleMarkdown(selected.ai.reply)"></div>
              </template>

              <template v-if="selected.ai.proposals.length">
                <div class="d-label">AI 提的改动（{{ selected.ai.proposals.length }} 条，对方确认后才会改对方电脑上的配置）</div>
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>参数</th>
                      <th class="text-right">改成</th>
                      <th>原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(p, j) in selected.ai.proposals" :key="j">
                      <td class="mono">{{ p.path }}</td>
                      <td class="text-right mono">{{ p.value }}</td>
                      <td>{{ p.reason }}</td>
                    </tr>
                  </tbody>
                </table>
              </template>
              <div v-if="selected.ai.usage" class="log-hint">{{ formatCost(selected.ai.model, selected.ai.usage) }}（花的是本机的 API 额度）</div>
            </template>
            <div v-else class="d-q">{{ selected.detail || '-' }}</div>
          </template>
        </div>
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
.log-panel {
  width: min(1200px, 94vw);
  height: 86vh;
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
.btn-mini.warn {
  color: #dc2626;
  border-color: #fecaca;
}
.log-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid #e2e8f0;
  flex-wrap: wrap;
}
.seg {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  overflow: hidden;
}
.seg button {
  border: none;
  background: #ffffff;
  color: #334155;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
.seg button + button {
  border-left: 1px solid #cbd5e1;
}
.seg button.active {
  background: #2563eb;
  color: #ffffff;
}
.running-tip {
  font-size: 12px;
  color: #b45309;
  font-weight: 700;
}
.log-hint {
  font-size: 11.5px;
  color: #64748b;
  margin-left: 6px;
}
.log-bar .btn-mini {
  margin-left: auto;
}
.log-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(380px, 42%) 1fr;
}
.log-list {
  overflow-y: auto;
  border-right: 1px solid #e2e8f0;
}
.log-empty {
  padding: 20px;
  color: #64748b;
  font-size: 12.5px;
  line-height: 1.8;
}
.log-row {
  padding: 7px 12px;
  border-bottom: 1px solid #f1f5f9;
  cursor: pointer;
  font-size: 12px;
  color: #334155;
}
.log-row:hover {
  background: #f8fafc;
}
.log-row.active {
  background: #eff6ff;
}
.log-row.run {
  border-left: 3px solid #f59e0b;
}
.log-row.err .st {
  color: #b91c1c;
}
.row-top {
  display: flex;
  gap: 8px;
  align-items: center;
}
.row-top .ip {
  color: #64748b;
}
.row-top .site {
  padding: 0 5px;
  border-radius: 4px;
  background: #f1f5f9;
  font-size: 11px;
}
.row-top .kind {
  font-weight: 700;
}
.row-top .st {
  margin-left: auto;
  white-space: nowrap;
  color: #15803d;
}
.row-sum {
  margin-top: 2px;
  color: #475569;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.err-text {
  color: #b91c1c;
}
.log-detail {
  overflow-y: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
  color: #0f172a;
}
.d-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.d-head .btn-mini {
  margin-left: auto;
}
.d-err {
  color: #b91c1c;
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 6px;
  padding: 6px 10px;
}
.d-label {
  font-weight: 700;
  font-size: 12.5px;
  color: #334155;
  margin-top: 4px;
}
.d-q {
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 8px;
  padding: 8px 12px;
  white-space: pre-wrap;
}
.d-step {
  font-size: 12px;
  color: #475569;
}
.d-step.bad {
  color: #b91c1c;
}
.d-step pre {
  margin: 2px 0 0;
  padding: 6px 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 5px;
  white-space: pre-wrap;
  font-size: 11.5px;
}
.d-reply {
  line-height: 1.7;
}
.md :deep(table) {
  border-collapse: collapse;
  font-size: 12px;
  margin: 6px 0;
}
.md :deep(th),
.md :deep(td) {
  border: 1px solid #e2e8f0;
  padding: 3px 8px;
}
.md :deep(th) {
  background: #f8fafc;
}
</style>
