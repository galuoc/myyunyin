import { ref } from 'vue'

/**
 * 渠道分组：只存本机 localStorage，所有用到渠道多选的报表共用（📅 渠道每日报表、🧮 存款统计…）
 * 模块级 ref：同一个窗口里一处改了，其他报表立刻同步
 */
export interface ChannelGroup {
  name: string
  channels: string[]
}

/** 沿用渠道每日报表原来的 key，已存的分组不丢 */
const GROUP_STORAGE_KEY = 'tab5ChannelDailyGroups'

function loadGroups(): ChannelGroup[] {
  try {
    const list = JSON.parse(localStorage.getItem(GROUP_STORAGE_KEY) || '[]')
    return Array.isArray(list) ? list.filter((g) => g && typeof g.name === 'string' && Array.isArray(g.channels)) : []
  } catch {
    return []
  }
}

export const channelGroups = ref<ChannelGroup[]>(loadGroups())

function persist() {
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(channelGroups.value))
  } catch {
    // 存不了就只在本次打开期间有效
  }
}

// 别的窗口改了分组也同步过来
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === GROUP_STORAGE_KEY) channelGroups.value = loadGroups()
  })
}

/** 保存分组，同名覆盖 */
export function saveChannelGroup(name: string, channels: string[]) {
  const existing = channelGroups.value.find((g) => g.name === name)
  if (existing) existing.channels = [...channels]
  else channelGroups.value.push({ name, channels: [...channels] })
  persist()
}

export function deleteChannelGroup(name: string) {
  channelGroups.value = channelGroups.value.filter((g) => g.name !== name)
  persist()
}

/** 分组里当前报表有的渠道 */
export function groupAvailable(g: ChannelGroup, has: (ch: string) => boolean): string[] {
  return g.channels.filter(has)
}

/** 当前所选正好是某个分组（按当前报表有的渠道比）时返回分组名 */
export function matchGroupName(selected: string[], has: (ch: string) => boolean): string {
  if (!selected.length) return ''
  const same = (a: string[]) => a.length === selected.length && a.every((x) => selected.includes(x))
  return channelGroups.value.find((g) => same(groupAvailable(g, has)))?.name || ''
}
