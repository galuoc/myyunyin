<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import TopBar from './components/TopBar.vue'
import AppLockLayer from './components/AppLockLayer.vue'
import AutoLoginModal from './components/AutoLoginModal.vue'
import Tab1Sidebar from './tabs/tab1/Tab1Sidebar.vue'
import Tab2Sidebar from './tabs/tab2/Tab2Sidebar.vue'
import Tab3Sidebar from './tabs/tab3/Tab3Sidebar.vue'
import Tab4Sidebar from './tabs/tab4/Tab4Sidebar.vue'
import Tab7Sidebar from './tabs/tab7/Tab7Sidebar.vue'
import Tab3View from './tabs/tab3/Tab3View.vue'
import Tab5View from './tabs/tab5/Tab5View.vue'
import Tab6View from './tabs/tab6/Tab6View.vue'
import type { NavState, TabId } from './types/browser'

const navState = ref<NavState>({
  activeTabId: 'tab1',
  tabTitles: {
    tab1: '后台管理',
    tab2: '数据中心',
    tab3: '自定义窗口',
    tab4: '游戏中心',
    tab5: '数据仓库',
    tab6: '远程数据',
    tab7: '限红配置',
  },
  url: 'https://bswxqf6c.5apu2kwc.com/',
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  title: '后台管理',
  isAudioMuted: false,
  isToolbarVisible: false,
  isSidebarVisible: false,
  zoomFactor: 1,
  isFindBarVisible: false,
  findState: {
    text: '',
    activeMatchOrdinal: 0,
    matches: 0,
  },
})

const isLockBlocking = ref(false)
const isAutoLoginBlocking = ref(false)

// 侧边栏当前查看的脚本面板（切换顶部标签时自动跟随切换到对应窗口的脚本面板，也可手动点选查看）
const activeSidebarTab = ref<TabId>('tab1')

const hiddenTabsSet = computed(() => {
  const buildHidden =
    typeof __HIDDEN_TABS__ !== 'undefined' && Array.isArray(__HIDDEN_TABS__)
      ? (__HIDDEN_TABS__ as TabId[])
      : []
  const runtimeHidden = Array.isArray(navState.value.hiddenTabs) ? navState.value.hiddenTabs : []
  return new Set<TabId>([...buildHidden, ...runtimeHidden])
})

function isTabVisible(tabId: TabId): boolean {
  return !hiddenTabsSet.value.has(tabId)
}

watch(
  () => navState.value.activeTabId,
  (newTabId) => {
    activeSidebarTab.value = newTabId
  }
)

let offNavListener: (() => void) | null = null

function handleSwitchTab(tabId: TabId) {
  navState.value.activeTabId = tabId
  activeSidebarTab.value = tabId
}

function handleLocalZoom(factor: number) {
  navState.value.zoomFactor = factor
}

function handleCloseSidebar() {
  window.browserAPI.closeSidebar()
}

onMounted(async () => {
  const initial = await window.browserAPI.getNavState()
  if (initial) {
    navState.value = initial
    activeSidebarTab.value = initial.activeTabId
  }
  offNavListener = window.browserAPI.onNavStateUpdated((next) => {
    navState.value = next
  })
})

onUnmounted(() => {
  if (offNavListener) offNavListener()
})
</script>

<template>
  <!-- 软件锁：锁屏层与设置弹窗（Shift+Alt+P）；锁住或弹窗时底下界面不可操作 -->
  <AppLockLayer :tab-titles="navState.tabTitles" @blocking="isLockBlocking = $event" />

  <!-- 隐秘自动登录配置弹窗（Shift+Alt+L 唤出，界面无入口） -->
  <AutoLoginModal @blocking="isAutoLoginBlocking = $event" />

  <div class="app-shell" :inert="isLockBlocking || isAutoLoginBlocking || undefined">
    <!-- 顶部 Chrome 风格多标签栏常驻显示；后退前进与地址栏默认隐藏 (Shift+Cmd+J 切换显隐) -->
    <TopBar
      :nav-state="navState"
      @switch-tab="handleSwitchTab"
      @local-zoom="handleLocalZoom"
    />

    <!-- 主体内容区：左侧为网页视图占位区（窗口1/窗口2由 Electron WebContentsView 挂载覆盖，窗口3直接渲染 Vue 组件），右侧为自定义脚本侧边栏 -->
    <div class="workspace-row">
      <main class="page-viewport" :style="{ zoom: navState.zoomFactor || 1 }">
        <Tab3View v-if="isTabVisible('tab3')" v-show="navState.activeTabId === 'tab3'" />
        <Tab5View v-if="isTabVisible('tab5')" v-show="navState.activeTabId === 'tab5'" />
        <Tab6View v-if="isTabVisible('tab6')" v-show="navState.activeTabId === 'tab6'" />
      </main>

      <!-- 右侧自定义脚本侧边栏 (Shift+Cmd+L 显隐) -->
      <aside v-show="navState.isSidebarVisible" class="script-sidebar">
        <div class="sidebar-header">
          <div class="sidebar-header-title">
            <span>自定义脚本</span>
            <span class="shortcut-tag">⇧⌘L</span>
          </div>
          <button
            class="close-btn"
            title="隐藏侧边栏 (Shift+Command+L)"
            @click="handleCloseSidebar"
          >
            关闭窗口
          </button>
        </div>

        <!-- 侧边栏内窗口脚本切换器（自动跟随顶部标签，也可手动切换查看） -->
        <div class="sidebar-tab-switcher">
          <button
            v-if="isTabVisible('tab1')"
            class="s-tab-btn"
            :class="{ active: activeSidebarTab === 'tab1' }"
            @click="activeSidebarTab = 'tab1'"
          >
            窗口1(后台)
          </button>
          <button
            v-if="isTabVisible('tab2')"
            class="s-tab-btn"
            :class="{ active: activeSidebarTab === 'tab2' }"
            @click="activeSidebarTab = 'tab2'"
          >
            窗口2(数据)
          </button>
          <button
            v-if="isTabVisible('tab3')"
            class="s-tab-btn"
            :class="{ active: activeSidebarTab === 'tab3' }"
            @click="activeSidebarTab = 'tab3'"
          >
            窗口3(报表)
          </button>
          <button
            v-if="isTabVisible('tab4')"
            class="s-tab-btn"
            :class="{ active: activeSidebarTab === 'tab4' }"
            @click="activeSidebarTab = 'tab4'"
          >
            窗口4(游戏)
          </button>
          <button
            v-if="isTabVisible('tab7')"
            class="s-tab-btn"
            :class="{ active: activeSidebarTab === 'tab7' }"
            @click="activeSidebarTab = 'tab7'"
          >
            窗口7(限红)
          </button>
        </div>

        <div class="sidebar-content">
          <Tab1Sidebar v-if="isTabVisible('tab1')" v-show="activeSidebarTab === 'tab1'" />
          <Tab2Sidebar v-if="isTabVisible('tab2')" v-show="activeSidebarTab === 'tab2'" />
          <Tab3Sidebar v-if="isTabVisible('tab3')" v-show="activeSidebarTab === 'tab3'" />
          <Tab4Sidebar v-if="isTabVisible('tab4')" v-show="activeSidebarTab === 'tab4'" />
          <Tab7Sidebar v-if="isTabVisible('tab7')" v-show="activeSidebarTab === 'tab7'" />
        </div>
      </aside>
    </div>
  </div>
</template>
