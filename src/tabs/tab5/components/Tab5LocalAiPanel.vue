<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { Tab5LocalAiState } from '../../../types/browser'

const state = ref<Tab5LocalAiState | null>(null)
const form = ref({
  rootDir: '',
  modelFile: '',
  ctxSize: 32768,
  gpuLayers: -1,
  autoStart: true,
  idleStopMinutes: 30,
})
const busy = ref<'' | 'save' | 'start' | 'stop' | 'restart' | 'test'>('')
const msg = ref<{ ok: boolean; text: string } | null>(null)
const showLog = ref(false)
const now = ref(Date.now())

const CTX_OPTIONS = [8192, 16384, 32768, 65536]

const statusMeta = computed(() => {
  switch (state.value?.status) {
    case 'running':
      return { cls: 'pill-ok', text: '🟢 运行中' }
    case 'starting':
      return { cls: 'pill-warn', text: '⏳ 正在加载模型...' }
    case 'error':
      return { cls: 'pill-err', text: '❌ 出错' }
    default:
      return { cls: 'pill-muted', text: '⚪ 未启动' }
  }
})

const modelOptions = computed(() =>
  (state.value?.models || []).map((p) => ({ path: p, name: p.split(/[\\/]/).pop() || p }))
)

const uptimeText = computed(() => {
  const s = state.value
  if (!s || s.status !== 'running' || !s.startedAt) return ''
  const min = Math.floor((now.value - s.startedAt) / 60000)
  return min < 60 ? `${min} 分钟` : `${Math.floor(min / 60)} 小时 ${min % 60} 分钟`
})

function fillForm(s: Tab5LocalAiState) {
  form.value = { ...s.config }
}

async function load() {
  if (!window.browserAPI?.tab5?.localGetState) return
  const s = await window.browserAPI.tab5.localGetState()
  state.value = s
  fillForm(s)
}

async function run<T>(kind: typeof busy.value, fn: () => Promise<T>): Promise<T | undefined> {
  if (busy.value) return
  busy.value = kind
  msg.value = null
  try {
    return await fn()
  } finally {
    busy.value = ''
  }
}

async function save(silent = false) {
  const s = await window.browserAPI.tab5.localSaveConfig({ ...form.value })
  state.value = s
  fillForm(s)
  if (!silent) msg.value = { ok: true, text: '已保存，重启模型后生效' }
}

async function pickDir() {
  const dir = await window.browserAPI.tab5.localPickDir()
  if (!dir) return
  form.value.rootDir = dir
  form.value.modelFile = ''
  await save(true)
}

function startModel() {
  void run('start', async () => {
    await save(true)
    const s = await window.browserAPI.tab5.localStart()
    state.value = s
    msg.value = s.status === 'running' ? { ok: true, text: '模型已启动' } : { ok: false, text: s.error || '启动失败' }
  })
}

function stopModel() {
  void run('stop', async () => {
    state.value = await window.browserAPI.tab5.localStop()
    msg.value = { ok: true, text: '已停止，显存已释放' }
  })
}

function restartModel() {
  void run('restart', async () => {
    await save(true)
    const s = await window.browserAPI.tab5.localRestart()
    state.value = s
    msg.value = s.status === 'running' ? { ok: true, text: '模型已重启' } : { ok: false, text: s.error || '重启失败' }
  })
}

function testModel() {
  void run('test', async () => {
    const res = await window.browserAPI.tab5.localTest()
    msg.value = res.ok
      ? { ok: true, text: `回复：${res.reply || '(空)'} · 用时 ${((res.elapsedMs || 0) / 1000).toFixed(1)} 秒` }
      : { ok: false, text: res.error || '测试失败' }
  })
}

let offState: (() => void) | null = null
let clock: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  void load()
  offState =
    window.browserAPI?.tab5?.onLocalState?.((s) => {
      state.value = s
    }) || null
  clock = setInterval(() => (now.value = Date.now()), 30_000)
})
onUnmounted(() => {
  offState?.()
  if (clock) clearInterval(clock)
})
</script>

<template>
  <div class="panel-card local-panel">
    <div class="panel-header">
      <div class="title-col">
        <span>🖥️ 本地 AI 模型</span>
        <span class="panel-note">
          用本机显卡跑 llama.cpp + GGUF 模型，201 / 106 共用。数据只在本机处理，不发给任何外部服务。
        </span>
      </div>
      <span class="pill" :class="statusMeta.cls">{{ statusMeta.text }}</span>
    </div>

    <div class="body">
      <!-- 运行状态 & 操作 -->
      <div class="status-card">
        <div class="status-grid">
          <div><span class="k">模型</span><b class="mono">{{ state?.modelPath ? state.modelPath.split(/[\\/]/).pop() : '未找到' }}</b></div>
          <div><span class="k">程序</span><b class="mono">{{ state?.serverExe ? 'llama-server.exe ✓' : '未找到' }}</b></div>
          <div><span class="k">端口</span><b class="mono">{{ state?.port ? `127.0.0.1:${state.port}` : '-' }}</b></div>
          <div><span class="k">已运行</span><b>{{ uptimeText || '-' }}</b></div>
          <div><span class="k">进行中请求</span><b>{{ state?.activeRequests || 0 }}</b></div>
          <div>
            <span class="k">自动停止</span>
            <b>{{ state?.config.idleStopMinutes ? `空闲 ${state.config.idleStopMinutes} 分钟后` : '不自动停止' }}</b>
          </div>
        </div>
        <div v-if="state?.error" class="text-red err-line">{{ state.error }}</div>
        <div class="actions">
          <button
            v-if="state?.status !== 'running'"
            class="btn-mini btn-primary"
            :disabled="!!busy || state?.status === 'starting'"
            @click="startModel"
          >
            {{ busy === 'start' || state?.status === 'starting' ? '⏳ 加载中（约 10~60 秒）...' : '▶ 启动模型' }}
          </button>
          <button v-else class="btn-mini btn-danger" :disabled="!!busy" @click="stopModel">⏹ 停止模型</button>
          <button class="btn-mini" :disabled="!!busy || state?.status === 'starting'" @click="restartModel">
            {{ busy === 'restart' ? '重启中...' : '↻ 重启' }}
          </button>
          <button class="btn-mini" :disabled="!!busy || state?.status === 'starting'" @click="testModel">
            {{ busy === 'test' ? '测试中...' : '💬 测试对话' }}
          </button>
          <button class="btn-mini" @click="showLog = !showLog">{{ showLog ? '收起日志' : '📄 查看日志' }}</button>
          <span v-if="msg" :class="msg.ok ? 'text-emerald' : 'text-red'" class="msg">{{ msg.text }}</span>
        </div>
        <pre v-if="showLog" class="log-box">{{ state?.logTail || '（暂无日志）' }}</pre>
      </div>

      <!-- 设置 -->
      <div class="settings-grid">
        <label class="field field-wide">
          <span class="field-label">LocalDataAI 目录</span>
          <div class="row">
            <input v-model="form.rootDir" class="field-input mono flex1" placeholder="例如 C:\...\LocalDataAI" @change="save(true)" />
            <button class="btn-mini" @click="pickDir">选择目录...</button>
          </div>
          <span class="field-hint">会在这个目录下自动查找 llama-server.exe 和 .gguf 模型文件（也可直接填 llama-server.exe 所在目录）。</span>
        </label>
        <label class="field">
          <span class="field-label">模型文件</span>
          <select v-model="form.modelFile" class="field-input">
            <option v-if="modelOptions.length === 0" value="">（目录下没有找到 .gguf）</option>
            <option v-for="m in modelOptions" :key="m.path" :value="m.name">{{ m.name }}</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">上下文长度</span>
          <select v-model.number="form.ctxSize" class="field-input">
            <option v-for="c in CTX_OPTIONS" :key="c" :value="c">{{ c.toLocaleString('en-US') }} tokens</option>
          </select>
          <span class="field-hint">查库的系统提示比较长，建议 32K；显存不足时调小。</span>
        </label>
        <label class="field">
          <span class="field-label">GPU 层数 (-ngl)</span>
          <input v-model.number="form.gpuLayers" type="number" min="-1" max="999" class="field-input mono" />
          <span class="field-hint">-1 = 按显存自动分配（推荐，模型比显存大时必须用）；99 = 全部放显卡；0 = 只用 CPU（很慢）。</span>
        </label>
        <label class="field">
          <span class="field-label">空闲自动停止（分钟）</span>
          <input v-model.number="form.idleStopMinutes" type="number" min="0" max="1440" class="field-input mono" />
          <span class="field-hint">0 = 一直运行。停止后释放显存，下次提问会自动重新加载。</span>
        </label>
        <label class="field check-field">
          <input v-model="form.autoStart" type="checkbox" />
          <span>有人提问时自动启动模型</span>
        </label>
      </div>
      <div class="actions">
        <button class="btn-mini btn-primary" :disabled="!!busy" @click="run('save', () => save())">保存设置</button>
      </div>

      <div class="usage-box">
        <div class="group-title">📌 怎么用</div>
        <ul>
          <li><b>Telegram 机器人</b>：授权用户<b>直接发问题</b>（不带 <code>/ai</code>）就用本地模型；发 <code>/ai 问题</code> 仍用「AI 数据分析」里配置的云端服务商。</li>
          <li><b>AI 数据分析</b>页面：输入框旁边切换「本地 / 云端」即可。</li>
          <li>本地模型只能读文字和表格文件（xlsx / csv / txt），图片和 PDF 请用云端 AI。</li>
          <li>9B 小模型适合查数、简单对比；复杂的归因分析建议用云端 AI。</li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.local-panel {
  display: flex;
  flex-direction: column;
}
.title-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.body {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pill-err {
  background: rgba(220, 38, 38, 0.14);
  color: #dc2626;
}
.status-card {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 12px;
  background: #f8fafc;
}
.status-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px 14px;
  font-size: 12.5px;
}
.status-grid .k {
  color: #64748b;
  margin-right: 6px;
}
.err-line {
  margin-top: 8px;
  font-size: 12px;
  white-space: pre-wrap;
}
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.msg {
  font-size: 12px;
}
.log-box {
  margin-top: 10px;
  max-height: 260px;
  overflow: auto;
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 6px;
  padding: 8px;
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
.settings-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 14px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.field-wide {
  grid-column: 1 / -1;
}
.field-label {
  font-size: 12px;
  font-weight: 600;
  color: #334155;
}
.field-input {
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 12.5px;
  background: #ffffff;
}
.field-hint {
  font-size: 11px;
  color: #64748b;
  line-height: 1.4;
}
.check-field {
  flex-direction: row;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  align-self: center;
}
.row {
  display: flex;
  gap: 8px;
}
.flex1 {
  flex: 1;
  min-width: 0;
}
.btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
.btn-primary:disabled {
  opacity: 0.5;
}
.btn-danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.45);
}
.usage-box {
  font-size: 12.5px;
  color: #334155;
  border-top: 1px dashed #e2e8f0;
  padding-top: 10px;
}
.usage-box ul {
  margin: 6px 0 0;
  padding-left: 20px;
  line-height: 1.8;
}
.group-title {
  font-weight: 600;
}
code {
  background: #f1f5f9;
  border-radius: 4px;
  padding: 0 4px;
}
</style>
