<script lang="ts">
import { ref } from 'vue'

/** 档次分组：按站点存在本机 localStorage，所有选择框共用一份 */
export interface RuleGroup {
  name: string
  ruleIds: string[]
}

const groupStore = ref<Record<string, RuleGroup[]>>({})
const groupKey = (siteId: string) => `tab6SuperDoubleGroups_${siteId}`

function ensureGroups(siteId: string): RuleGroup[] {
  if (!groupStore.value[siteId]) {
    let list: RuleGroup[] = []
    try {
      const raw = localStorage.getItem(groupKey(siteId))
      const parsed = raw ? JSON.parse(raw) : []
      if (Array.isArray(parsed)) {
        list = parsed
          .filter((g) => g && typeof g.name === 'string' && Array.isArray(g.ruleIds))
          .map((g) => ({ name: g.name, ruleIds: g.ruleIds.map(String) }))
      }
    } catch {}
    groupStore.value = { ...groupStore.value, [siteId]: list }
  }
  return groupStore.value[siteId]
}

function saveGroups(siteId: string, list: RuleGroup[]) {
  groupStore.value = { ...groupStore.value, [siteId]: list }
  try {
    localStorage.setItem(groupKey(siteId), JSON.stringify(list))
  } catch {}
}
</script>

<script setup lang="ts">
import { computed } from 'vue'

/** 超级加倍档次多选：顶部是档次分组（点一下套用，可把当前勾选存成分组） */

interface PickerRule {
  id: number
  name: string
  status: number
  statusName: string
}

const props = defineProps<{
  modelValue: string[]
  rules: PickerRule[]
  siteId: string
  /** 鼠标停留时显示档次阶梯说明 */
  ruleTitle?: (id: string) => string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', v: string[]): void }>()

const open = ref(false)
const btnRef = ref<HTMLElement | null>(null)
const popStyle = ref<Record<string, string>>({})
const POP_WIDTH = 340
const POP_MAX_HEIGHT = 440

/** 下拉层用 fixed 定位：放在会滚动的弹窗里也不会被裁掉；下方放不下就往上开 */
function toggleOpen() {
  groupError.value = ''
  if (open.value) return (open.value = false)
  const rect = btnRef.value?.getBoundingClientRect()
  if (rect) {
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - POP_WIDTH - 8))
    const below = window.innerHeight - rect.bottom - 8
    popStyle.value =
      below >= POP_MAX_HEIGHT || below >= rect.top
        ? { left: `${left}px`, top: `${rect.bottom + 4}px`, maxHeight: `${Math.max(200, below - 4)}px` }
        : { left: `${left}px`, bottom: `${window.innerHeight - rect.top + 4}px`, maxHeight: `${Math.max(200, rect.top - 12)}px` }
  }
  open.value = true
}
const keyword = ref('')
const groupName = ref('')
const groupError = ref('')

const groups = computed(() => ensureGroups(props.siteId))
const selected = computed(() => new Set(props.modelValue))
const ruleIds = computed(() => new Set(props.rules.map((r) => String(r.id))))

const nameOf = (id: string) => props.rules.find((r) => String(r.id) === id)?.name || `#${id}（后台已没有）`

const filteredRules = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  return k ? props.rules.filter((r) => r.name.toLowerCase().includes(k) || String(r.id) === k) : props.rules
})

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))
const activeGroupName = computed(() => {
  if (props.modelValue.length === 0) return ''
  return groups.value.find((g) => sameSet(g.ruleIds, props.modelValue))?.name || ''
})

const buttonText = computed(() => {
  if (props.modelValue.length === 0) return '不选档次'
  if (activeGroupName.value) return `分组：${activeGroupName.value}（${props.modelValue.length}）`
  if (props.modelValue.length === 1) return nameOf(props.modelValue[0])
  return `已选 ${props.modelValue.length} 个档次`
})

function toggle(id: string) {
  const next = selected.value.has(id) ? props.modelValue.filter((x) => x !== id) : [...props.modelValue, id]
  emit('update:modelValue', next)
}

function applyGroup(g: RuleGroup) {
  // 后台已删除的档次不再套用
  emit('update:modelValue', g.ruleIds.filter((id) => ruleIds.value.has(id) || props.rules.length === 0))
}

function saveAsGroup() {
  groupError.value = ''
  const name = groupName.value.trim()
  if (!name) return (groupError.value = '请填分组名称')
  if (props.modelValue.length === 0) return (groupError.value = '先勾选要放进分组的档次')
  // 同名覆盖
  const list = groups.value.filter((g) => g.name !== name)
  list.push({ name, ruleIds: [...props.modelValue] })
  saveGroups(props.siteId, list)
  groupName.value = ''
}

function deleteGroup(name: string) {
  saveGroups(
    props.siteId,
    groups.value.filter((g) => g.name !== name)
  )
}
</script>

<template>
  <div class="rule-picker">
    <button ref="btnRef" class="picker-btn" :class="{ 'has-value': modelValue.length > 0 }" :title="modelValue.map(nameOf).join('\n')" @click="toggleOpen">
      <span class="picker-text">{{ buttonText }}</span>
      <span class="picker-arrow">▾</span>
    </button>
    <div v-if="open" class="picker-mask" @click="open = false"></div>
    <div v-if="open" class="picker-pop" :style="popStyle">
      <div class="group-box">
        <div class="group-title">档次分组（只存在这台电脑）</div>
        <div class="group-chips">
          <span
            v-for="g in groups"
            :key="g.name"
            class="group-chip"
            :class="{ active: g.name === activeGroupName }"
            :title="g.ruleIds.map(nameOf).join('\n')"
            @click="applyGroup(g)"
          >
            {{ g.name }}（{{ g.ruleIds.length }}）
            <span class="chip-del" title="删除分组" @click.stop="deleteGroup(g.name)">×</span>
          </span>
          <span v-if="groups.length === 0" class="group-empty">还没有分组：勾选档次后在下面起个名字保存</span>
        </div>
        <div class="group-save">
          <input v-model="groupName" class="picker-input" placeholder="分组名称" @keydown.enter="saveAsGroup" />
          <button class="mini-btn" @click="saveAsGroup">保存所选（{{ modelValue.length }}）</button>
        </div>
        <div v-if="groupError" class="group-error">{{ groupError }}</div>
      </div>

      <div class="list-tools">
        <input v-model="keyword" class="picker-input" placeholder="搜索档次" />
        <button class="mini-btn" @click="emit('update:modelValue', [])">清空</button>
      </div>
      <div class="rp-list">
        <label v-for="r in filteredRules" :key="r.id" class="rp-item" :title="ruleTitle ? ruleTitle(String(r.id)) : ''">
          <input type="checkbox" :checked="selected.has(String(r.id))" @change="toggle(String(r.id))" />
          <span class="rp-name">{{ r.name }}</span>
          <span v-if="r.status !== 1" class="rp-off">{{ r.statusName || '停用' }}</span>
        </label>
        <div v-if="filteredRules.length === 0" class="group-empty">没有档次（可点「刷新档次」从后台同步）</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rule-picker {
  position: relative;
  display: inline-block;
}

.picker-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 240px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #64748b;
  font-size: 12px;
  cursor: pointer;
  color-scheme: light;
}

/* 已选档次：浅蓝底蓝字，不用黑色 */
.picker-btn.has-value {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.picker-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-arrow {
  color: #64748b;
}

.picker-mask {
  position: fixed;
  inset: 0;
  z-index: 1000;
}

.picker-pop {
  position: fixed;
  z-index: 1001;
  width: 340px;
  overflow: auto;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.15);
  padding: 10px;
  color: #334155;
  color-scheme: light;
}

.group-box {
  border-bottom: 1px solid #e2e8f0;
  padding-bottom: 8px;
  margin-bottom: 8px;
}

.group-title {
  font-size: 11.5px;
  font-weight: 600;
  color: #475569;
  margin-bottom: 6px;
}

.group-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.group-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 999px;
  font-size: 11.5px;
  cursor: pointer;
  background: #f8fafc;
}

.group-chip.active {
  background: #dbeafe;
  border-color: #3b82f6;
  color: #1d4ed8;
}

.chip-del {
  color: #94a3b8;
}

.chip-del:hover {
  color: #dc2626;
}

.group-empty {
  font-size: 11.5px;
  color: #94a3b8;
}

.group-save,
.list-tools {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.picker-input {
  flex: 1;
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.mini-btn {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}

.mini-btn:hover {
  background: #e2e8f0;
}

.group-error {
  margin-top: 4px;
  font-size: 11.5px;
  color: #dc2626;
}

.rp-list {
  max-height: 260px;
  overflow: auto;
  margin-top: 6px;
}

.rp-item input[type='checkbox'] {
  accent-color: #2563eb;
}

.rp-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 2px;
  font-size: 12px;
  cursor: pointer;
}

.rp-item:hover {
  background: #f1f5f9;
}

.rp-name {
  flex: 1;
}

.rp-off {
  font-size: 11px;
  color: #dc2626;
}
</style>
