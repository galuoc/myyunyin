<script setup lang="ts">
import { ref, watch, onMounted } from 'vue'

const props = defineProps<{
  modelValue: string
  placeholder?: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', val: string): void
}>()

const editorRef = ref<HTMLDivElement | null>(null)
let isInternalChange = false

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function isBoldElement(el: HTMLElement): boolean {
  const fw = (el.style?.fontWeight || '').trim().toLowerCase()
  if (fw === 'normal' || fw === 'lighter' || fw === '400' || fw === '300') {
    return false
  }
  if (fw === 'bold' || fw === 'bolder') return true
  const num = Number(fw)
  if (Number.isFinite(num) && num >= 600) return true
  const tag = el.tagName.toUpperCase()
  if (tag === 'B' || tag === 'STRONG' || /^H[1-6]$/.test(tag)) return true
  return false
}

/**
 * 将粘贴或编辑器内的 DOM 节点清洗为只保留 <b>/<i>/<u>/<br> 和换行的干净结构
 */
function sanitizeInlineNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = escapeHtml(node.nodeValue || '')
    // 同时支持 **加粗** 语法自动转 <b>
    return raw.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return ''

  const el = node as HTMLElement
  const tag = el.tagName.toUpperCase()
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'META' || tag === 'LINK') {
    return ''
  }
  if (tag === 'BR') {
    return '\n'
  }

  let inner = ''
  el.childNodes.forEach((child) => {
    inner += sanitizeInlineNode(child)
  })

  if (isBoldElement(el)) {
    inner = inner
      .split('\n')
      .map((part) => (part ? `<b>${part}</b>` : ''))
      .join('\n')
  } else if (tag === 'I' || tag === 'EM') {
    inner = inner
      .split('\n')
      .map((part) => (part ? `<i>${part}</i>` : ''))
      .join('\n')
  } else if (tag === 'U') {
    inner = inner
      .split('\n')
      .map((part) => (part ? `<u>${part}</u>` : ''))
      .join('\n')
  }

  const isBlock =
    tag === 'P' ||
    tag === 'DIV' ||
    tag === 'LI' ||
    tag === 'TR' ||
    tag === 'BLOCKQUOTE' ||
    /^H[1-6]$/.test(tag)

  if (isBlock) {
    return inner + '\n'
  }
  return inner
}

function convertRootToParagraphHtml(root: HTMLElement): string {
  const rawLinesText = sanitizeInlineNode(root)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // 移除末尾多余的单个换行
    .replace(/\n$/, '')

  if (!rawLinesText.replace(/<[^>]+>/g, '').trim()) {
    return ''
  }

  const lines = rawLinesText.split('\n')
  return lines
    .map((line) => {
      const cleaned = line.trim()
      return `<p>${cleaned ? line : '<br/>'}</p>`
    })
    .join('')
}

function valueToEditorHtml(val: string): string {
  const raw = String(val || '').trim()
  if (!raw) return ''
  if (/<(p|div|br|b|strong|i|em|u)[\s>/]/i.test(raw)) {
    // 已经是 HTML，确保换行符也转为段落
    if (!/^<p[\s>]/i.test(raw) && raw.includes('\n')) {
      return raw
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => `<p>${line.trim() ? line : '<br/>'}</p>`)
        .join('')
    }
    return raw
  }
  const lines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  return lines
    .map((line) => {
      const escaped = escapeHtml(line).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      return `<p>${escaped.trim() ? escaped : '<br/>'}</p>`
    })
    .join('')
}

function syncFromProps(val: string) {
  const el = editorRef.value
  if (!el) return
  const nextHtml = valueToEditorHtml(val)
  if (el.innerHTML !== nextHtml) {
    el.innerHTML = nextHtml
  }
}

onMounted(() => {
  syncFromProps(props.modelValue)
})

watch(
  () => props.modelValue,
  (nextVal) => {
    if (isInternalChange) {
      isInternalChange = false
      return
    }
    syncFromProps(nextVal)
  }
)

function emitCurrentHtml() {
  const el = editorRef.value
  if (!el) return
  const html = convertRootToParagraphHtml(el)
  isInternalChange = true
  emit('update:modelValue', html)
}

function handleInput() {
  emitCurrentHtml()
}

function handlePaste(e: ClipboardEvent) {
  e.preventDefault()
  const clipboard = e.clipboardData
  if (!clipboard) return

  const htmlData = clipboard.getData('text/html')
  const textData = clipboard.getData('text/plain')

  let cleanHtml = ''
  if (htmlData && htmlData.trim()) {
    const parser = new DOMParser()
    const doc = parser.parseFromString(htmlData, 'text/html')
    cleanHtml = convertRootToParagraphHtml(doc.body)
  }

  if (!cleanHtml && textData) {
    const lines = textData.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    cleanHtml = lines
      .map((line) => {
        const escaped = escapeHtml(line).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        return `<p>${escaped.trim() ? escaped : '<br/>'}</p>`
      })
      .join('')
  }

  if (cleanHtml) {
    document.execCommand('insertHTML', false, cleanHtml)
    emitCurrentHtml()
  }
}

function toggleBold() {
  const el = editorRef.value
  if (!el) return
  el.focus()
  document.execCommand('bold', false)
  emitCurrentHtml()
}

function handleKeydown(e: KeyboardEvent) {
  const isCmdOrCtrl = navigator.platform.toLowerCase().includes('mac') ? e.metaKey : e.ctrlKey
  if (isCmdOrCtrl && !e.shiftKey && !e.altKey && (e.key || '').toLowerCase() === 'b') {
    e.preventDefault()
    toggleBold()
  }
}
</script>

<template>
  <div class="rich-editor-wrap">
    <div class="rich-toolbar">
      <button
        type="button"
        class="rich-tool-btn"
        title="选中文字点击加粗 / 取消加粗 (Cmd/Ctrl + B)"
        @mousedown.prevent="toggleBold"
      >
        <b>B</b> 加粗
      </button>
      <span class="rich-toolbar-tip">支持粘贴自动保留加粗与换行，或用 **文字** 加粗</span>
    </div>
    <div
      ref="editorRef"
      class="rich-editor-area"
      contenteditable="true"
      :data-placeholder="placeholder || '请输入消息内容...'"
      @input="handleInput"
      @blur="emitCurrentHtml"
      @paste="handlePaste"
      @keydown="handleKeydown"
    ></div>
  </div>
</template>

<style scoped>
.rich-editor-wrap {
  display: flex;
  flex-direction: column;
  border: 1px solid #475569;
  border-radius: 6px;
  background: #1e293b;
  overflow: hidden;
  transition: border-color 0.15s;
}

.rich-editor-wrap:focus-within {
  border-color: #38bdf8;
}

.rich-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  background: #0f172a;
  border-bottom: 1px solid #334155;
}

.rich-tool-btn {
  height: 22px;
  padding: 0 8px;
  border: 1px solid #475569;
  border-radius: 4px;
  background: #1e293b;
  color: #f8fafc;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  transition: all 0.15s;
}

.rich-tool-btn:hover {
  background: #334155;
  border-color: #60a5fa;
  color: #60a5fa;
}

.rich-toolbar-tip {
  font-size: 10px;
  color: #94a3b8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rich-editor-area {
  min-height: 84px;
  max-height: 240px;
  overflow-y: auto;
  padding: 7px 9px;
  color: #f8fafc;
  font-size: 12px;
  line-height: 1.55;
  outline: none;
  word-break: break-word;
  user-select: text;
}

.rich-editor-area:empty::before {
  content: attr(data-placeholder);
  color: #64748b;
  pointer-events: none;
}

.rich-editor-area :deep(p) {
  margin: 0;
  min-height: 1.45em;
}

.rich-editor-area :deep(b),
.rich-editor-area :deep(strong) {
  font-weight: 700;
  color: #fde047;
}
</style>
