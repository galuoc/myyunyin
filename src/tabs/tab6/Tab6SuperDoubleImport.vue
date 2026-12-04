<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { useVirtualRows } from '../../composables/useVirtualRows'

/**
 * 导入超级加倍档次：读方案表格（档次名称 + 第N阶 充值金额 / 倍数），逐条在后台新增
 * - 写后台用本机窗口 1 的登录态；同名档次（后台已有）自动跳过，重复点「全部导入」不会重复建
 * - 可先「测试导入第一条」，到后台确认无误再全部导入
 */

const props = defineProps<{
  siteId: string
  /** 后台现有档次名称（刷新档次后更新） */
  existingNames: string[]
  /** 从后台重新同步档次 */
  refreshRules: () => Promise<void>
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

interface ImportItem {
  line: number
  name: string
  tiers: { rechargeAmount: number; bonusMultiple: number }[]
  status: 'pending' | 'running' | 'ok' | 'fail'
  message: string
}

const ROW_HEIGHT = 30

// 新增档次的固定设置：按站点存在本机
const settingsKey = () => `tab6SuperDoubleImport_${props.siteId}`
function loadSettings() {
  const def = { auditMultiple: '3', validDays: '7', rechargeMethodIds: '1000017,1000016,1000015,1000013' }
  try {
    return { ...def, ...JSON.parse(localStorage.getItem(settingsKey()) || '{}') }
  } catch {
    return def
  }
}
const settings = ref(loadSettings())
watch(
  settings,
  (v) => {
    try {
      localStorage.setItem(settingsKey(), JSON.stringify(v))
    } catch {}
  },
  { deep: true }
)

const fileName = ref('')
const items = ref<ImportItem[]>([])
const parseErrors = ref<string[]>([])
const error = ref('')
const busy = ref(false)
const stopping = ref(false)

const existing = computed(() => new Set(props.existingNames))
const isExisting = (it: ImportItem) => it.status !== 'ok' && existing.value.has(it.name)
const pendingItems = computed(() => items.value.filter((it) => it.status !== 'ok' && !existing.value.has(it.name)))
const okCount = computed(() => items.value.filter((it) => it.status === 'ok').length)
const failCount = computed(() => items.value.filter((it) => it.status === 'fail').length)
const existCount = computed(() => items.value.filter(isExisting).length)

const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(items, ROW_HEIGHT)

async function pickFile() {
  error.value = ''
  const res = await window.browserAPI.tab6.pickSuperDoubleImport()
  if (!res.ok) return (error.value = res.error)
  if (res.canceled) return
  fileName.value = res.fileName
  parseErrors.value = res.errors
  items.value = res.items.map((it) => ({ ...it, status: 'pending', message: '' }))
  scrollToTop()
  if (items.value.length === 0) error.value = '表格里没有可导入的档次'
}

function buildInput(it: ImportItem) {
  return {
    name: it.name,
    // it 是响应式代理，IPC 只能传普通对象
    tiers: it.tiers.map((t) => ({ rechargeAmount: Number(t.rechargeAmount), bonusMultiple: Number(t.bonusMultiple) })),
    auditMultiple: Number(settings.value.auditMultiple),
    validDays: Number(settings.value.validDays),
    rechargeMethodIds: String(settings.value.rechargeMethodIds)
      .split(/[,，\s]+/)
      .filter(Boolean)
      .map(Number),
  }
}

function checkSettings(): boolean {
  const s = buildInput(items.value[0])
  if (!(s.auditMultiple > 0)) error.value = '稽核倍数要大于 0'
  else if (!Number.isInteger(s.validDays) || s.validDays < 1) error.value = '有效天数要是正整数'
  else if (s.rechargeMethodIds.length === 0 || s.rechargeMethodIds.some((n) => !Number.isInteger(n) || n <= 0)) error.value = '充值方式 ID 要是逗号分隔的数字'
  else return true
  return false
}

async function createOne(it: ImportItem) {
  it.status = 'running'
  it.message = ''
  try {
    const res = await window.browserAPI.tab6.createSuperDoubleRule(buildInput(it))
    it.status = res.ok ? 'ok' : 'fail'
    it.message = res.ok ? '已新增' : res.message
  } catch (err: any) {
    it.status = 'fail'
    it.message = err?.message || String(err)
  }
}

/** 先从后台刷新档次，已有同名的不再建 */
async function syncExisting() {
  try {
    await props.refreshRules()
  } catch {}
}

async function testFirst() {
  error.value = ''
  if (items.value.length === 0 || !checkSettings()) return
  busy.value = true
  try {
    await syncExisting()
    const it = pendingItems.value[0]
    if (!it) return (error.value = '表格里的档次后台都已经有了')
    await createOne(it)
    await syncExisting()
  } finally {
    busy.value = false
  }
}

async function importAll() {
  error.value = ''
  if (items.value.length === 0 || !checkSettings()) return
  busy.value = true
  stopping.value = false
  try {
    await syncExisting()
    const list = pendingItems.value.slice()
    if (list.length === 0) return (error.value = '表格里的档次后台都已经有了')
    if (!window.confirm(`将在 ${props.siteId} 后台新增 ${list.length} 个超级加倍档次（启用状态），确定导入？`)) return
    // 一条一条来，失败的记下继续；失败的可以再点一次全部导入重试（会先刷新，已建成的不会重复）
    for (const it of list) {
      if (stopping.value) break
      await createOne(it)
    }
    await syncExisting()
  } finally {
    busy.value = false
    stopping.value = false
  }
}

const statusText = (it: ImportItem) => {
  if (it.status === 'ok') return '✅ 已新增'
  if (it.status === 'running') return '⏳ 提交中'
  if (it.status === 'fail') return `❌ ${it.message}`
  return isExisting(it) ? '后台已有，跳过' : '待导入'
}
const tiersText = (it: ImportItem) =>
  it.tiers.map((t) => `${formatNumberWithCommas(t.rechargeAmount)}×${t.bonusMultiple}`).join('　')
</script>

<template>
  <div class="modal-mask" @click.self="!busy && emit('close')">
    <div class="modal-panel import-panel">
      <div class="modal-header">
        <span>导入超级加倍档次到 {{ siteId }} 后台</span>
        <button class="modal-close" :disabled="busy" @click="emit('close')">×</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <button class="btn-mini" :disabled="busy" @click="pickFile">📂 选择表格</button>
          <span v-if="fileName" class="text-xs">{{ fileName }}：{{ items.length }} 个档次</span>
          <span v-else class="text-muted text-xs">用「超级加倍档次方案」表格（第一个工作表：档次名称、第1~4阶 充值金额 / 倍数）</span>
        </div>
        <div class="form-row">
          <span class="form-label">稽核倍数</span>
          <input v-model="settings.auditMultiple" class="num-input short" />
          <span class="form-label">有效天数</span>
          <input v-model="settings.validDays" class="num-input short" />
          <span class="form-label">充值方式ID</span>
          <input v-model="settings.rechargeMethodIds" class="num-input ids-input" />
        </div>
        <div class="text-muted text-xs">
          其余照后台现有档次：按充值金额阶梯加倍、赠送金额的倍数、全部平台、玩家自领、启用。同名档次后台已有就跳过；用本机窗口 1 的后台登录。
        </div>
        <div v-if="items.length" class="form-row">
          <span class="text-xs">
            待导入 <b>{{ pendingItems.length }}</b>，后台已有 {{ existCount }}，本次成功 <b class="text-emerald">{{ okCount }}</b>，失败
            <b class="text-red">{{ failCount }}</b>
          </span>
        </div>
        <div v-if="error" class="text-red text-xs">⚠️ {{ error }}</div>
        <div v-for="(e, i) in parseErrors" :key="i" class="text-red text-xs">{{ e }}</div>

        <div v-if="items.length" ref="containerRef" class="table-wrap import-list" @scroll="onScroll">
          <table class="data-table list-table">
            <thead>
              <tr>
                <th>#</th>
                <th>表格行</th>
                <th>档次名称</th>
                <th>阶梯（充值×倍数）</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="5"></td></tr>
              <tr v-for="{ row: it, index: i } in visibleRows" :key="it.line" :style="{ height: `${ROW_HEIGHT}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ it.line }}</td>
                <td>{{ it.name }}</td>
                <td class="mono">{{ tiersText(it) }}</td>
                <td
                  :class="{ 'text-emerald': it.status === 'ok', 'text-red': it.status === 'fail', 'text-muted': isExisting(it) }"
                  :title="it.message"
                >
                  {{ statusText(it) }}
                </td>
              </tr>
              <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="5"></td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="modal-footer">
        <button v-if="busy" class="btn-mini" :disabled="stopping" @click="stopping = true">{{ stopping ? '正在停止...' : '⏹ 停止' }}</button>
        <button class="btn-mini" :disabled="busy || pendingItems.length === 0" @click="testFirst">🧪 测试导入第一条</button>
        <button class="btn-mini btn-primary" :disabled="busy || pendingItems.length === 0" @click="importAll">
          {{ busy ? '导入中...' : `📥 全部导入（${pendingItems.length}）` }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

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
  width: 900px;
  max-width: 94vw;
  max-height: 88vh;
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

.modal-body {
  flex: 1;
  overflow: hidden;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid #e2e8f0;
}

.btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
}

.form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: #334155;
}

.form-label {
  font-weight: 600;
}

.num-input {
  width: 72px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: #ffffff;
  color: #0f172a;
}

.num-input.short {
  width: 52px;
}

.ids-input {
  width: 260px;
}

.import-list {
  flex: 1;
  min-height: 200px;
  max-height: 50vh;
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

.import-list .data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
