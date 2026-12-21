<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  channelGroups,
  deleteChannelGroup,
  groupAvailable,
  matchGroupName,
  saveChannelGroup,
  type ChannelGroup,
} from '../utils/channelGroups'

/**
 * 注册渠道多选下拉：搜索、全选、清空，顶部是渠道分组（本机保存，各报表共用）
 * v-model = 选中的渠道，空 = 全部渠道
 */

const props = withDefaults(
  defineProps<{
    modelValue: string[]
    /** 可选的渠道；count 显示在名字右边 */
    options: { name: string; count?: number }[]
    /** count 前面的字，如「注册」「首充」 */
    countLabel?: string
    /** 下拉框靠哪边展开 */
    align?: 'left' | 'right'
  }>(),
  { countLabel: '', align: 'right' }
)
const emit = defineEmits<{ (e: 'update:modelValue', v: string[]): void }>()

const open = ref(false)
const keyword = ref('')
const newGroupName = ref('')
const groupError = ref('')
const btnRef = ref<HTMLElement | null>(null)
const popRef = ref<HTMLElement | null>(null)
const popStyle = ref<Record<string, string>>({})

const POP_WIDTH = 300

function updatePopPosition() {
  const btn = btnRef.value
  if (!btn) return
  const rect = btn.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const rawLeft = props.align === 'left' ? rect.left : rect.right - POP_WIDTH
  const left = Math.max(8, Math.min(rawLeft, vw - POP_WIDTH - 8))
  const spaceBelow = vh - rect.bottom - 12
  const spaceAbove = rect.top - 12

  if (spaceBelow < 240 && spaceAbove > spaceBelow) {
    popStyle.value = {
      left: `${left}px`,
      bottom: `${vh - rect.top + 4}px`,
      maxHeight: `${Math.max(180, Math.min(540, spaceAbove))}px`,
    }
  } else {
    popStyle.value = {
      left: `${left}px`,
      top: `${rect.bottom + 4}px`,
      maxHeight: `${Math.max(180, Math.min(540, spaceBelow))}px`,
    }
  }
}

function toggleOpen() {
  groupError.value = ''
  if (!open.value) {
    updatePopPosition()
    open.value = true
  } else {
    open.value = false
  }
}

function onWindowScroll(e: Event) {
  if (popRef.value && e.target instanceof Node && popRef.value.contains(e.target)) return
  updatePopPosition()
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('resize', updatePopPosition)
    window.addEventListener('scroll', onWindowScroll, true)
  } else {
    window.removeEventListener('resize', updatePopPosition)
    window.removeEventListener('scroll', onWindowScroll, true)
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', updatePopPosition)
  window.removeEventListener('scroll', onWindowScroll, true)
})

const optionSet = computed(() => new Set(props.options.map((o) => o.name)))
const has = (ch: string) => optionSet.value.has(ch)
const selected = computed(() => props.modelValue)
const set = (v: string[]) => emit('update:modelValue', v)

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return kw ? props.options.filter((c) => c.name.toLowerCase().includes(kw)) : props.options
})

const activeGroupName = computed(() => matchGroupName(selected.value, has))

const pickerText = computed(() => {
  if (activeGroupName.value) return `分组：${activeGroupName.value}`
  const sel = selected.value
  if (sel.length === 0) return '全部渠道'
  if (sel.length <= 2) return sel.join('、')
  return `${sel.slice(0, 2).join('、')} 等 ${sel.length} 个`
})

function toggle(name: string) {
  set(selected.value.includes(name) ? selected.value.filter((c) => c !== name) : [...selected.value, name])
}

function selectAllFiltered() {
  set(Array.from(new Set([...selected.value, ...filtered.value.map((c) => c.name)])))
}

function applyGroup(g: ChannelGroup) {
  set(groupAvailable(g, has))
}

function saveCurrent() {
  const name = newGroupName.value.trim()
  groupError.value = ''
  if (!name) return (groupError.value = '请填分组名')
  if (selected.value.length === 0) return (groupError.value = '先在下面勾选渠道')
  saveChannelGroup(name, selected.value)
  newGroupName.value = ''
}
</script>

<template>
  <div class="channel-picker">
    <button ref="btnRef" class="channel-select" :title="selected.join('、')" @click="toggleOpen">
      <span class="picker-text">{{ pickerText }}</span>
      <span class="picker-arrow">▾</span>
    </button>
    <Teleport to="body">
      <div v-if="open" class="picker-mask" @click="open = false"></div>
      <div v-if="open" ref="popRef" class="picker-pop" :style="popStyle">
        <div class="group-box">
          <div class="group-title">渠道分组（只存在这台电脑，各报表共用）</div>
          <div class="group-chips">
            <span
              v-for="g in channelGroups"
              :key="g.name"
              class="group-chip"
              :class="{ 'group-active': g.name === activeGroupName }"
              :title="g.channels.join('、')"
              @click="applyGroup(g)"
            >
              {{ g.name }}
              <span class="picker-count">{{ groupAvailable(g, has).length }}/{{ g.channels.length }}</span>
              <button class="group-del" title="删除分组" @click.stop="deleteChannelGroup(g.name)">✕</button>
            </span>
            <span v-if="channelGroups.length === 0" class="picker-empty">还没有分组：勾选下面的渠道后起名保存</span>
          </div>
          <div class="group-save">
            <input v-model="newGroupName" class="picker-search" placeholder="分组名（同名会覆盖）" @keyup.enter="saveCurrent" />
            <button class="btn-mini" @click="saveCurrent">保存所选（{{ selected.length }}）</button>
          </div>
          <div v-if="groupError" class="group-error">{{ groupError }}</div>
        </div>
        <input v-model="keyword" class="picker-search" placeholder="搜索渠道" />
        <div class="picker-actions">
          <button class="btn-mini" @click="selectAllFiltered">全选{{ keyword ? '搜索结果' : '' }}</button>
          <button class="btn-mini" @click="set([])">清空（看全部渠道）</button>
        </div>
        <div class="picker-list">
          <label v-for="c in filtered" :key="c.name" class="picker-item">
            <input type="checkbox" :checked="selected.includes(c.name)" @change="toggle(c.name)" />
            <span class="picker-name">{{ c.name }}</span>
            <span v-if="c.count !== undefined" class="picker-count">{{ countLabel }} {{ formatNumberWithCommas(c.count) }}</span>
          </label>
          <div v-if="filtered.length === 0" class="picker-empty">没有匹配的渠道</div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.channel-picker {
  position: relative;
}
.channel-select {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  font-size: 12px;
  width: 240px;
  cursor: pointer;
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
  z-index: 2000;
}
.picker-pop {
  position: fixed;
  z-index: 2001;
  width: 300px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.16);
  padding: 8px;
  font-weight: 400;
  box-sizing: border-box;
}
.picker-search {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  flex-shrink: 0;
}
.picker-actions {
  display: flex;
  gap: 6px;
  margin: 6px 0;
  flex-shrink: 0;
}
.picker-list {
  flex: 1;
  min-height: 80px;
  max-height: 320px;
  overflow-y: auto;
}
.picker-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 4px;
  border-radius: 4px;
  font-size: 12px;
  cursor: pointer;
}
.picker-item:hover {
  background: #f1f5f9;
}
.picker-name {
  flex: 1;
  color: #0f172a;
}
.picker-count {
  color: #94a3b8;
}
.group-box {
  margin-bottom: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid #e2e8f0;
  flex-shrink: 0;
}
.group-title {
  font-size: 11.5px;
  color: #64748b;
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
  padding: 3px 4px 3px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 12px;
  font-size: 12px;
  color: #0f172a;
  cursor: pointer;
}
.group-chip:hover {
  background: #f1f5f9;
}
.group-chip.group-active {
  background: rgba(37, 99, 235, 0.12);
  border-color: rgba(59, 130, 246, 0.55);
}
.group-del {
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 12px;
  padding: 0 2px;
}
.group-del:hover {
  color: #dc2626;
}
.group-save {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.group-save .btn-mini {
  white-space: nowrap;
}
.group-error {
  margin-top: 4px;
  color: #dc2626;
  font-size: 11.5px;
}
.picker-empty {
  padding: 8px;
  color: #94a3b8;
  font-size: 12px;
}
.btn-mini {
  padding: 3px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #fff;
  font-size: 12px;
  cursor: pointer;
}
.btn-mini:hover {
  background: #f1f5f9;
}
</style>
