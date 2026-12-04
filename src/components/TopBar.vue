<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import type { AppUpdateState, NavState, TabId } from '../types/browser'
import { MULTI_SITE } from '../allowedSites'

const props = defineProps<{
  navState: NavState
}>()

const emit = defineEmits<{
  (e: 'switch-tab', tabId: TabId): void
  (e: 'local-zoom', factor: number): void
}>()

const ALL_TABS: TabId[] = ['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6', 'tab7']
const BUILD_HIDDEN_TABS = new Set<TabId>(
  (typeof __HIDDEN_TABS__ !== 'undefined' && Array.isArray(__HIDDEN_TABS__)
    ? __HIDDEN_TABS__
    : []
  ).filter((t): t is TabId => ALL_TABS.includes(t as TabId))
)
const DEFAULT_ORDER: TabId[] = (() => {
  const visible = ALL_TABS.filter((id) => !BUILD_HIDDEN_TABS.has(id))
  return visible.length > 0 ? visible : ['tab1']
})()

const TAB_META: Record<
  TabId,
  { iconText: string; iconClass: string; defaultTitle: string; tooltip: string }
> = {
  tab1: {
    iconText: '1',
    iconClass: 't1',
    defaultTitle: '后台管理',
    tooltip: '窗口 1：后台管理 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab2: {
    iconText: '→',
    iconClass: 't2',
    defaultTitle: '数据中心',
    tooltip: '窗口 2：数据中心 https://zk.omgsoft.cc/ (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab3: {
    iconText: '★',
    iconClass: 't3',
    defaultTitle: '自定义窗口',
    tooltip: '窗口 3：自定义内容窗口 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab4: {
    iconText: '4',
    iconClass: 't4',
    defaultTitle: '游戏中心',
    tooltip: '窗口 4：游戏中心 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab5: {
    iconText: '5',
    iconClass: 't5',
    defaultTitle: '数据仓库',
    tooltip: '窗口 5：内置 SQLite 数据仓库与定时采集分析 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab6: {
    iconText: '6',
    iconClass: 't6',
    defaultTitle: '远程数据',
    tooltip: '窗口 6：连接另一台电脑的数据仓库，只读查看 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
  tab7: {
    iconText: '7',
    iconClass: 't7',
    defaultTitle: '限红配置',
    tooltip: '窗口 7：PL 游戏配置 赔率 / 单项限红导出与批量修改 (可按住拖动调整顺序 / 按 Command + ` 快速切换)',
  },
}

const localTabOrder = ref<TabId[]>([...DEFAULT_ORDER])
const draggingTabId = ref<TabId | null>(null)
const dragOverTabId = ref<TabId | null>(null)

watch(
  () => [props.navState.tabOrder, props.navState.hiddenTabs] as const,
  ([nextOrder, hiddenTabs]) => {
    if (draggingTabId.value) return
    const hiddenSet = new Set<TabId>([
      ...BUILD_HIDDEN_TABS,
      ...(Array.isArray(hiddenTabs) ? hiddenTabs : []),
    ])
    if (Array.isArray(nextOrder) && nextOrder.length > 0) {
      const filtered = nextOrder.filter((id) => !hiddenSet.has(id))
      if (filtered.length > 0) {
        localTabOrder.value = filtered
        return
      }
    }
    const fallback = ALL_TABS.filter((id) => !hiddenSet.has(id))
    localTabOrder.value = fallback.length > 0 ? fallback : ['tab1']
  },
  { immediate: true }
)

const zoomPercent = computed(() => {
  const factor = props.navState.zoomFactor || 1
  return `${Math.round(factor * 100)}%`
})

function handleSwitchTab(tabId: TabId) {
  if (props.navState.activeTabId !== tabId) {
    emit('switch-tab', tabId)
    window.browserAPI.switchTab(tabId)
  }
}

function handleTabDragStart(tabId: TabId, e: DragEvent) {
  draggingTabId.value = tabId
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', tabId)
  }
}

function handleTabDragOver(targetTabId: TabId) {
  if (!draggingTabId.value || draggingTabId.value === targetTabId) return
  dragOverTabId.value = targetTabId
  const list = [...localTabOrder.value]
  const fromIdx = list.indexOf(draggingTabId.value)
  const toIdx = list.indexOf(targetTabId)
  if (fromIdx === -1 || toIdx === -1) return
  list.splice(fromIdx, 1)
  list.splice(toIdx, 0, draggingTabId.value)
  localTabOrder.value = list
}

function commitTabOrder() {
  if (!draggingTabId.value) return
  draggingTabId.value = null
  dragOverTabId.value = null
  window.browserAPI?.setTabOrder?.([...localTabOrder.value])
}

function handleReloadOrStop() {
  if (props.navState.isLoading) {
    window.browserAPI.stop()
  } else {
    window.browserAPI.reload()
  }
}

function goBack() {
  window.browserAPI.goBack()
}
function goForward() {
  window.browserAPI.goForward()
}
function goHome() {
  window.browserAPI.goHome()
}
function toggleAudioMute() {
  window.browserAPI.toggleAudioMute()
}
function toggleSidebar() {
  window.browserAPI.toggleSidebar()
}
function toggleDevTools() {
  window.browserAPI.toggleDevTools()
}
function adjustZoom(action: 'in' | 'out' | 'reset') {
  window.browserAPI?.adjustZoom?.(action)
}
function toggleFindBar() {
  window.browserAPI?.openFindBar?.()
}

const activeSiteId = computed<'201' | '106'>(() =>
  props.navState.activeSiteId === '106' ? '106' : '201'
)

function handleToggleSite() {
  const nextSite: '201' | '106' = activeSiteId.value === '201' ? '106' : '201'
  void window.browserAPI?.switchSite?.(nextSite)
}

// ===== 右上角 UP：检查并下载应用更新 =====
const updateState = ref<AppUpdateState | null>(null)
const updateBtnText = computed(() => {
  const st = updateState.value
  if (st?.status === 'checking') return '检测中…'
  if (st?.status === 'downloading') return `下载 ${st.percent}%`
  if (st?.status === 'downloaded') return '重启更新'
  return 'UP'
})
const updateBtnTitle = computed(() => {
  const st = updateState.value
  const cur = st?.currentVersion ? `当前版本 ${st.currentVersion}` : ''
  if (st?.status === 'downloading') return `正在下载新版本 ${st.newVersion}`
  if (st?.status === 'downloaded') return `新版本 ${st.newVersion} 已下载，点击重启安装`
  if (st?.status === 'error') return `${cur}；上次更新失败：${st.error}，点击重试`
  return `${cur}，点击检查更新`
})

function handleCheckUpdate() {
  void window.browserAPI.appUpdate?.check()
}

let offUpdateState: (() => void) | null = null
onMounted(async () => {
  if (!window.browserAPI.appUpdate) return
  offUpdateState = window.browserAPI.appUpdate.onState((st) => (updateState.value = st))
  updateState.value = await window.browserAPI.appUpdate.getState()
})
onUnmounted(() => offUpdateState?.())
</script>

<template>
  <header class="toolbar-wrapper" :class="{
    'with-navbar': navState.isToolbarVisible,
  }">
    <!-- 第一行：常驻显示的仿 Chrome 多窗口标签切换栏（支持拖拽调整顺序） + 右侧快捷缩放/搜索/静音/脚本按钮 -->
    <div class="tab-strip" @dragover.prevent @drop.prevent="commitTabOrder">
      <div v-for="tabId in localTabOrder" :key="tabId" class="chrome-tab" :class="{
        active: navState.activeTabId === tabId,
        dragging: draggingTabId === tabId,
        'drag-over': dragOverTabId === tabId && draggingTabId !== tabId,
      }" draggable="true" :title="TAB_META[tabId].tooltip" @click="handleSwitchTab(tabId)"
        @dragstart="handleTabDragStart(tabId, $event)" @dragover.prevent="handleTabDragOver(tabId)"
        @drop.prevent="commitTabOrder" @dragend="commitTabOrder">
        <span class="tab-icon" :class="TAB_META[tabId].iconClass">{{
          TAB_META[tabId].iconText
          }}</span>
        <span class="tab-title">{{
          navState.tabTitles[tabId] || TAB_META[tabId].defaultTitle
          }}</span>
      </div>

      <!-- 标签栏右侧常驻快捷控制：站点切换、缩放控制、页内搜索、静音与脚本栏 -->
      <div class="tab-strip-actions">
        <span v-if="!MULTI_SITE" class="strip-action-btn site-toggle-btn" :class="activeSiteId === '106' ? 'site-106' : 'site-201'">
          🌐 {{ activeSiteId === '106' ? '106 (106124)' : '201 (106001)' }}
        </span>
        <button v-else class="strip-action-btn site-toggle-btn" :class="activeSiteId === '106' ? 'site-106' : 'site-201'"
          :title="activeSiteId === '106'
              ? '当前：106 站点 (agentId: 106124) — 点击或按 Shift+Cmd/Ctrl+S 切换至 201 站点'
              : '当前：201 站点 (agentId: 106001) — 点击或按 Shift+Cmd/Ctrl+S 切换至 106 站点'
            " @click="handleToggleSite">
          🌐 {{ activeSiteId === '106' ? '106 (106124)' : '201 (106001)' }} ⇄
        </button>

        <div class="zoom-group" title="缩放当前窗口分辨率 (Cmd/Ctrl + - / +，点击百分比恢复 100%)">
          <button class="zoom-btn" title="缩小页面 (Cmd/Ctrl + -)" @click="adjustZoom('out')">−</button>
          <button class="zoom-val-btn" title="恢复 100% 默认比例 (Cmd/Ctrl + 0)" @click="adjustZoom('reset')">
            {{ zoomPercent }}
          </button>
          <button class="zoom-btn" title="放大页面 (Cmd/Ctrl + +)" @click="adjustZoom('in')">+</button>
        </div>

        <button class="strip-action-btn update-btn" :class="{ ready: updateState?.status === 'downloaded' }"
          :disabled="updateState?.status === 'checking' || updateState?.status === 'downloading'"
          :title="updateBtnTitle" @click="handleCheckUpdate">
          {{ updateBtnText }}
        </button>
      </div>
    </div>

    <!-- 第二行：后退前进与只读地址栏（默认隐藏，按 Shift+Cmd/Ctrl+J 切换显示/隐藏） -->
    <div v-show="navState.isToolbarVisible" class="nav-bar">
      <button class="nav-btn" title="后退" :disabled="!navState.canGoBack" @click="goBack">
        ←
      </button>
      <button class="nav-btn" title="前进" :disabled="!navState.canGoForward" @click="goForward">
        →
      </button>
      <button class="nav-btn" :title="navState.isLoading ? '停止加载' : '刷新 (Cmd/Ctrl+R)'" @click="handleReloadOrStop">
        {{ navState.isLoading ? '✕' : '↻' }}
      </button>
      <button class="nav-btn" title="回到当前窗口默认主页" @click="goHome">
        主页
      </button>

      <div class="url-box" title="当前窗口固定网址（只读不可修改）">
        <span class="lock-icon">🔒</span>
        <input id="url-input" type="text" readonly :value="navState.url" />
      </div>

      <div class="loading-bar" :class="{ active: navState.isLoading }"></div>
    </div>
  </header>
</template>

<style scoped>
.toolbar-wrapper {
  height: 40px;
  width: 100%;
  display: flex;
  flex-direction: column;
  background: #dee1e6;
  user-select: none;
  overflow: hidden;
  flex-shrink: 0;
}

.toolbar-wrapper.with-navbar {
  height: 88px;
}

.tab-strip {
  height: 40px;
  display: flex;
  align-items: flex-end;
  padding: 6px 12px 0 12px;
  gap: 4px;
  background: #dee1e6;
  border-bottom: 1px solid #d1d5db;
}

.toolbar-wrapper.with-navbar .tab-strip {
  border-bottom: none;
}

.chrome-tab {
  position: relative;
  height: 34px;
  min-width: 150px;
  max-width: 230px;
  flex: 1;
  padding: 0 14px;
  border-radius: 10px 10px 0 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 500;
  color: #4b5563;
  background: transparent;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.chrome-tab:hover:not(.active) {
  background: rgba(255, 255, 255, 0.5);
  color: #1f2937;
}

.chrome-tab.active {
  background: #f3f4f6;
  color: #111827;
  font-weight: 600;
  box-shadow: 0 -1px 4px rgba(0, 0, 0, 0.06);
  z-index: 2;
}

.chrome-tab.dragging {
  opacity: 0.55;
  cursor: grabbing;
}

.chrome-tab.drag-over {
  box-shadow: inset 0 0 0 1.5px #3b82f6;
}

.chrome-tab:not(.active)::after {
  content: '';
  position: absolute;
  right: -2px;
  top: 8px;
  height: 16px;
  width: 1px;
  background: #9ca3af;
  opacity: 0.55;
}

.tab-icon {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
}

.tab-icon.t1 {
  background: #2563eb;
  color: #ffffff;
}

.tab-icon.t2 {
  background: #4f46e5;
  color: #ffffff;
}

.tab-icon.t3 {
  background: #059669;
  color: #ffffff;
}

.tab-icon.t4 {
  background: #d97706;
  color: #ffffff;
}

.tab-icon.t5 {
  background: #7c3aed;
  color: #ffffff;
}

.tab-icon.t6 {
  background: #0d9488;
  color: #ffffff;
}

.tab-icon.t7 {
  background: #db2777;
  color: #ffffff;
}

.tab-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.tab-script-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(37, 99, 235, 0.12);
  color: #2563eb;
  flex-shrink: 0;
}

.tab-strip-actions {
  margin-left: auto;
  height: 34px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 3px;
}

.strip-action-btn {
  height: 26px;
  padding: 0 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
  color: #334155;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}

.strip-action-btn:hover {
  background: #ffffff;
}

.update-btn {
  font-weight: 700;
  color: #2563eb;
  min-width: 44px;
}

.update-btn:disabled {
  cursor: default;
  opacity: 0.75;
}

.update-btn.ready {
  background: #dcfce7;
  border-color: #86efac;
  color: #15803d;
}

.strip-action-btn.active {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.strip-action-btn.muted {
  background: #fee2e2;
  border-color: #fca5a5;
  color: #b91c1c;
}

.nav-bar {
  position: relative;
  height: 48px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  background: #f3f4f6;
  border-bottom: 1px solid #d1d5db;
}

.nav-btn {
  height: 32px;
  min-width: 32px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #ffffff;
  cursor: pointer;
  font-size: 13px;
  color: #374151;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s, color 0.15s, opacity 0.15s;
}

.nav-btn:hover:not(:disabled) {
  background: #e5e7eb;
}

.nav-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.nav-btn.active {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.nav-btn.muted {
  background: #fee2e2;
  border-color: #fca5a5;
  color: #b91c1c;
}

.nav-btn.muted:hover:not(:disabled) {
  background: #fecaca;
}

.url-box {
  flex: 1;
  height: 32px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  border: 1px solid #d1d5db;
  border-radius: 999px;
  background: #e5e7eb;
  color: #4b5563;
}

.lock-icon {
  font-size: 12px;
  flex-shrink: 0;
}

#url-input {
  flex: 1;
  height: 100%;
  border: none;
  background: transparent;
  font-size: 13px;
  color: #374151;
  outline: none;
  cursor: default;
}

.loading-bar {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2px;
  width: 100%;
  background: linear-gradient(90deg, transparent, #2563eb, #60a5fa, transparent);
  background-size: 200% 100%;
  animation: loading-slide 1.2s infinite linear;
  display: none;
}

.loading-bar.active {
  display: block;
}

@keyframes loading-slide {
  0% {
    background-position: 200% 0;
  }

  100% {
    background-position: -200% 0;
  }
}

.zoom-group {
  height: 26px;
  display: inline-flex;
  align-items: center;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  background: #f8fafc;
  overflow: hidden;
}

.zoom-btn {
  height: 100%;
  width: 24px;
  border: none;
  background: transparent;
  color: #334155;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s;
}

.zoom-btn:hover {
  background: #e2e8f0;
}

.zoom-val-btn {
  height: 100%;
  min-width: 44px;
  padding: 0 4px;
  border: none;
  border-left: 1px solid #e2e8f0;
  border-right: 1px solid #e2e8f0;
  background: #ffffff;
  color: #1e293b;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}

.zoom-val-btn:hover {
  background: #f1f5f9;
}

.floating-find-bar {
  position: fixed;
  z-index: 99999;
  width: 360px;
  max-width: calc(100vw - 48px);
  height: 38px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  box-shadow:
    0 10px 25px -5px rgba(15, 23, 42, 0.35),
    0 4px 10px -2px rgba(15, 23, 42, 0.2);
}

.find-icon {
  font-size: 13px;
  color: #64748b;
  flex-shrink: 0;
}

.find-input {
  flex: 1;
  min-width: 110px;
  height: 100%;
  border: none;
  background: transparent;
  font-size: 13px;
  color: #0f172a;
  outline: none;
}

.find-count {
  font-size: 12px;
  font-weight: 600;
  color: #475569;
  white-space: nowrap;
  flex-shrink: 0;
  padding: 0 4px;
}

.find-count.no-match {
  color: #dc2626;
}

.find-divider {
  width: 1px;
  height: 18px;
  background: #e2e8f0;
  flex-shrink: 0;
}

.find-icon-btn {
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #334155;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 0.15s, color 0.15s;
}

.find-icon-btn:hover:not(:disabled) {
  background: #f1f5f9;
  color: #0f172a;
}

.find-icon-btn.close:hover {
  background: #fee2e2;
  color: #dc2626;
}

.find-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.site-toggle-btn {
  font-weight: 700;
  letter-spacing: 0.2px;
}

.site-toggle-btn.site-201 {
  background: rgba(37, 99, 235, 0.14);
  border-color: rgba(59, 130, 246, 0.45);
  color: #1d4ed8;
}

.site-toggle-btn.site-201:hover {
  background: rgba(37, 99, 235, 0.22);
}

.site-toggle-btn.site-106 {
  background: rgba(147, 51, 234, 0.16);
  border-color: rgba(168, 85, 247, 0.5);
  color: #7e22ce;
}

.site-toggle-btn.site-106:hover {
  background: rgba(147, 51, 234, 0.25);
}
</style>
