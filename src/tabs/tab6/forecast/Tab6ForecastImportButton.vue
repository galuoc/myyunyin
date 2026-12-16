<script setup lang="ts">
import { computed, ref } from 'vue'
import { useForecastConfig } from './forecastStore'
import { parseForecastImport, showImportValue, type ImportResult } from './forecastImport'

/**
 * 导入「📥 导出 Excel」导出的表（发给别人改过数值再发回来）：读出和本地不一样的数值，列出来勾选，确认后写进本地配置（本地缓存）
 */

const props = defineProps<{ siteId: string }>()
const cfg = useForecastConfig(props.siteId)

const fileInput = ref<HTMLInputElement | null>(null)
const loading = ref(false)
const fileName = ref('')
const result = ref<(ImportResult & { checked: boolean[] }) | null>(null)
const doneText = ref('')

const readBase64 = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(f)
  })

async function onPick(e: Event) {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (!f) return
  loading.value = true
  doneText.value = ''
  try {
    if (!/\.xlsx$/i.test(f.name)) throw new Error('只能导入 .xlsx（活动预测导出的表；WPS / Excel 改完保存成 .xlsx）')
    const res = await window.browserAPI.tab6.readXlsx(await readBase64(f))
    if (!res.ok) throw new Error(res.error)
    const parsed = parseForecastImport(cfg.value, res.sheets)
    fileName.value = f.name
    result.value = { ...parsed, checked: parsed.changes.map(() => true) }
  } catch (err: any) {
    alert(`导入失败：${err?.message || err}`)
  } finally {
    loading.value = false
  }
}

const groups = computed(() => {
  const map = new Map<string, number[]>()
  result.value?.changes.forEach((c, i) => {
    const list = map.get(c.sheet) ?? []
    list.push(i)
    map.set(c.sheet, list)
  })
  return [...map.entries()]
})
const checkedCount = computed(() => result.value?.checked.filter(Boolean).length ?? 0)
const siteMismatch = computed(() => !!result.value?.siteId && result.value.siteId !== props.siteId)
function toggleSheet(idx: number[], on: boolean) {
  for (const i of idx) result.value!.checked[i] = on
}
function apply() {
  const r = result.value
  if (!r) return
  if (siteMismatch.value && !confirm(`这个表是站点 ${r.siteId} 导出的，现在是站点 ${props.siteId}，确定要导入到 ${props.siteId}？`)) return
  let n = 0
  r.changes.forEach((c, i) => {
    if (!r.checked[i]) return
    c.apply()
    n++
  })
  result.value = null
  doneText.value = `已导入 ${n} 处改动，到各活动页点「计算」看新的测算`
}
</script>

<template>
  <input ref="fileInput" type="file" accept=".xlsx" hidden @change="onPick" />
  <button class="btn-mini" :disabled="loading" title="导入之前导出的 Excel（别人改过数值再发回来），确认后改掉本地的配置" @click="fileInput?.click()">
    {{ loading ? '⏳ 读取中…' : '📤 导入 Excel' }}
  </button>
  <span v-if="doneText" class="fc-hint fi-done">✓ {{ doneText }}</span>

  <div v-if="result" class="fi-mask" @click.self="result = null">
    <div class="fi-dialog">
      <div class="fi-head">
        <b>📤 导入 {{ fileName }}</b>
        <span class="fc-hint">站点 {{ siteId }}；和本地不一样的 {{ result.changes.length }} 处，勾选的会写进本地配置</span>
        <button class="btn-mini fi-close" @click="result = null">×</button>
      </div>
      <div v-if="siteMismatch" class="fc-warn fc-bad">⚠️ 这个表是站点 {{ result.siteId }} 导出的，现在打开的是站点 {{ siteId }}</div>
      <div v-for="(w, i) in result.warnings" :key="i" class="fc-warn">⚠️ {{ w }}</div>
      <div class="fi-body">
        <div v-if="!result.changes.length" class="fi-empty">表里的数值和本地一样，没有要改的</div>
        <div v-for="[sheet, idx] in groups" :key="sheet" class="fi-group">
          <div class="fi-group-head">
            <b>{{ sheet }}</b>
            <span class="fc-hint">{{ idx.length }} 处</span>
            <button class="btn-mini" @click="toggleSheet(idx, true)">全选</button>
            <button class="btn-mini" @click="toggleSheet(idx, false)">全不选</button>
          </div>
          <table class="data-table">
            <thead>
              <tr>
                <th></th>
                <th>改什么</th>
                <th class="text-right">本地</th>
                <th class="text-right">表里</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="i in idx" :key="i" :class="{ 'fi-off': !result.checked[i] }">
                <td><input v-model="result.checked[i]" type="checkbox" /></td>
                <td>{{ result.changes[i].label }}</td>
                <td class="text-right mono">{{ result.changes[i].oldText ?? showImportValue(result.changes[i].oldValue) }}</td>
                <td class="text-right mono font-bold">{{ result.changes[i].newText ?? showImportValue(result.changes[i].newValue) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="fi-foot">
        <span class="fc-hint">只读能改的数值（占比、门槛、奖励、比例、参数），测算结果和说明文字不读；行数也按表来（表里多的加上、少的删掉，都在上面列着）</span>
        <button class="btn-mini" @click="result = null">取消</button>
        <button class="btn-mini btn-primary" :disabled="!checkedCount" @click="apply">导入勾选的 {{ checkedCount }} 处</button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../tab5/styles/tab5Shared.css"></style>
<style scoped src="./forecast.css"></style>
<style scoped>
.fi-done {
  color: #15803d;
}
.fi-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.fi-dialog {
  width: min(880px, 92vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  background: #fff;
  border-radius: 10px;
  box-shadow: 0 12px 40px rgba(15, 23, 42, 0.25);
  color: #0f172a;
}
.fi-head,
.fi-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
}
.fi-head {
  border-bottom: 1px solid #e2e8f0;
}
.fi-foot {
  border-top: 1px solid #e2e8f0;
}
.fi-foot .fc-hint {
  flex: 1;
}
.fi-close {
  margin-left: auto;
}
.fi-body {
  overflow-y: auto;
  padding: 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.fi-empty {
  padding: 30px;
  text-align: center;
  color: #64748b;
}
.fi-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.fi-off td {
  color: #94a3b8;
}
</style>
