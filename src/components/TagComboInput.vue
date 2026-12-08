<script setup lang="ts">
/**
 * 可输入的下拉框（代替原生 datalist）：
 * - 点输入框就弹出全部选项；已经有值时也列全部（当前值高亮），开始打字才按关键词筛
 * - 上下键选、回车确定、Esc 关闭；有值时右边 × 一键清空
 * - 下拉挂到 body 上用 fixed 定位，不会被弹窗 / 表格的 overflow 裁掉
 * placeholder 等属性落到 input 上；父组件的 scoped 样式到不了里面的 input，宽度用 width 传
 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  modelValue: string
  options: string[]
  emptyText?: string
  /** 输入框宽度，如 '220px'；不传按内容默认宽 */
  width?: string
}>()
const emit = defineEmits<{ (e: 'update:modelValue', v: string): void }>()

const inputRef = ref<HTMLInputElement | null>(null)
const open = ref(false)
/** 打开后有没有打过字：没打过就列全部 */
const typed = ref(false)
const hover = ref(-1)
const pos = ref({ left: 0, top: 0, width: 0 })

const shown = computed(() => {
  const kw = typed.value ? props.modelValue.trim().toLowerCase() : ''
  return kw ? props.options.filter((o) => o.toLowerCase().includes(kw)) : props.options
})

function place() {
  const r = inputRef.value?.getBoundingClientRect()
  if (r) pos.value = { left: r.left, top: r.bottom + 2, width: Math.max(r.width, 180) }
}
function show() {
  if (open.value) return
  typed.value = false
  place()
  open.value = true
  hover.value = props.options.indexOf(props.modelValue)
  window.addEventListener('scroll', place, true)
  window.addEventListener('resize', place)
  void nextTick(() => document.querySelector('.tag-combo-item.on')?.scrollIntoView({ block: 'nearest' }))
}
function hide() {
  open.value = false
  window.removeEventListener('scroll', place, true)
  window.removeEventListener('resize', place)
}
onBeforeUnmount(hide)

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLInputElement).value)
  show()
  typed.value = true
  hover.value = -1
}
function pick(v: string) {
  emit('update:modelValue', v)
  hide()
}
function clear() {
  emit('update:modelValue', '')
  inputRef.value?.focus()
  typed.value = false
  show()
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (!open.value) return show()
    const n = shown.value.length
    if (!n) return
    hover.value = e.key === 'ArrowDown' ? (hover.value + 1) % n : (hover.value - 1 + n) % n
    void nextTick(() => document.querySelector('.tag-combo-item.hover')?.scrollIntoView({ block: 'nearest' }))
  } else if (e.key === 'Enter' && open.value) {
    const v = shown.value[hover.value]
    if (v !== undefined) {
      e.preventDefault()
      pick(v)
    } else hide()
  } else if (e.key === 'Escape' && open.value) {
    e.preventDefault()
    hide()
  }
}
</script>

<template>
  <span class="tag-combo">
    <input
      ref="inputRef"
      v-bind="$attrs"
      class="tag-combo-input"
      :style="width ? { width } : undefined"
      :value="modelValue"
      autocomplete="off"
      @input="onInput"
      @focus="show"
      @click="show"
      @blur="hide"
      @keydown="onKeydown"
    />
    <button v-if="modelValue" type="button" class="tag-combo-clear" title="清空" @mousedown.prevent @click="clear">×</button>
    <Teleport to="body">
      <div
        v-if="open"
        class="tag-combo-menu"
        :style="{ left: `${pos.left}px`, top: `${pos.top}px`, minWidth: `${pos.width}px` }"
        @mousedown.prevent
      >
        <div
          v-for="(o, i) in shown"
          :key="o"
          class="tag-combo-item"
          :class="{ on: o === modelValue, hover: i === hover }"
          @mouseenter="hover = i"
          @click="pick(o)"
        >
          {{ o }}
        </div>
        <div v-if="!shown.length" class="tag-combo-empty">{{ options.length ? '没有匹配的，回车直接用输入的' : emptyText || '还没有可选的' }}</div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.tag-combo {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.tag-combo-input {
  box-sizing: border-box;
  height: 28px;
  padding: 0 22px 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #ffffff;
  color: #0f172a;
  font-size: 12px;
}
.tag-combo-input:focus {
  outline: none;
  border-color: #2563eb;
}
.tag-combo-clear {
  position: absolute;
  right: 4px;
  border: none;
  background: transparent;
  color: #94a3b8;
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}
.tag-combo-clear:hover {
  color: #dc2626;
}
.tag-combo-menu {
  position: fixed;
  z-index: 10000;
  max-width: 420px;
  max-height: 260px;
  overflow-y: auto;
  padding: 4px 0;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
  font-size: 12px;
  color: #0f172a;
}
.tag-combo-item {
  padding: 5px 10px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.tag-combo-item.hover {
  background: #f1f5f9;
}
.tag-combo-item.on {
  color: #1d4ed8;
  font-weight: 600;
}
.tag-combo-empty {
  padding: 6px 10px;
  color: #94a3b8;
}
</style>
