<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'
import Tab6RulePicker from './Tab6RulePicker.vue'

/**
 * 召回赠送（超级加倍）：① 按「距今未充值 / 未登录天数、累计充值」筛出首充过的老会员
 * ② 按累计充值 / 充提差 / 盈余率分档算赠送金额 ③ 导出名单
 * 筛选条件和方案按站点存在本机 localStorage；赠送金额只在本机计算，不改任何数据
 */

const props = defineProps<{ siteId: string }>()

interface RecallRow {
  userId: string
  account: string
  registerChannel: string
  vipLevel: number
  registerTime: string
  firstRechargeTime: string
  firstRechargeAmount: number
  totalRecharge: number
  totalWithdraw: number
  rechargeCount: number
  balance: number
  netDiff: number
  surplusRate: number
  lastRechargeTime: string
  lastRechargeFromFirst: boolean
  noRechargeDays: number
  lastLoginTime: string
  noLoginDays: number | null
}

type Basis = 'recharge' | 'net' | 'surplus' | 'days'
type InactiveType = 'recharge' | 'login'
type DateType = 'firstRecharge' | 'register'
interface Tier {
  min: string
  max: string
  amount: string
  percent: string
  cap: string
  /** 赠送下限：固定金额 + 比例算出来不足下限就按下限（如固定 0、只送充提差比例时保底） */
  floor: string
  /** 随机加金额范围（整数）：每条赠送再随机加 [最少, 最多]，让每人金额不一样；封顶时先扣掉最多值 */
  randMin: string
  randMax: string
  /**
   * 档次占比上限（%）：赠送金额 × 档次最大赠送倍数 ÷ 档次最大充值金额 超过它就不能命中这个档次，
   * 换所选的其他档次；都超过则档次留空（空 = 不限制）
   */
  ratioMax: string
  /** 赠送次数范围：每个会员在 [最少, 最多] 里随机抽次数，名单里就出现几条（都空 = 1 次） */
  timesMin: string
  timesMax: string
  /** 超级加倍档次 ID（可多选；会员每条赠送从中随机命中一个，空 = 不选） */
  ruleIds: string[]
  /** 这一档抽赠送次数用的随机种子：保存这一档时换新的，这一档的会员次数重新抽 */
  seed: number
  /** 按天数细分（未充值 / 未登录天数）：填了就按细分给档次和金额，没命中任何一段的会员不送 */
  dayRules: DayRule[]
}
interface DayRule {
  daysMin: string
  daysMax: string
  ruleIds: string[]
  amount: string
}
interface SuperDoubleRule {
  id: number
  name: string
  status: number
  statusName: string
  doubleModeName: string
  tiers: { rechargeAmount: number; bonusMultiple: number; auditMultiple: number }[]
}
interface Plan {
  /** 按未充值还是未登录天数筛（二选一） */
  inactiveType: InactiveType
  minDays: string
  maxDays: string
  minTotalRecharge: string
  /** 只处理这段时间注册 / 首充的会员（空 = 不限） */
  dateType: DateType
  startDate: string
  endDate: string
  basis: Basis
  tiers: Tier[]
  roundTo: number
  onlyHit: boolean
  /** 随机抽名额的种子：不点「重新随机」结果就不变 */
  seed: number
}

const BASIS_OPTIONS: { value: Basis; label: string; unit: string }[] = [
  { value: 'net', label: '充提差', unit: '' },
  { value: 'recharge', label: '累计充值', unit: '' },
  { value: 'surplus', label: '盈余率', unit: '%' },
  // 跟着上面筛选选的「未充值 / 未登录」走
  { value: 'days', label: '天数', unit: '天' },
]
/** 名单表格行高（px），按需渲染要固定行高 */
const LIST_ROW_HEIGHT = 32

const newSeed = () => Math.floor(Math.random() * 2 ** 31)
const emptyTier = (): Tier => ({ min: '', max: '', amount: '', percent: '', cap: '', floor: '', randMin: '', randMax: '', ratioMax: '', timesMin: '', timesMax: '', ruleIds: [], dayRules: [], seed: newSeed() })
const emptyDayRule = (): DayRule => ({ daysMin: '', daysMax: '', ruleIds: [], amount: '' })
const defaultPlan = (): Plan => ({
  inactiveType: 'recharge',
  minDays: '7',
  maxDays: '',
  minTotalRecharge: '',
  dateType: 'firstRecharge',
  startDate: '',
  endDate: '',
  basis: 'net',
  tiers: [],
  roundTo: 1,
  onlyHit: true,
  seed: newSeed(),
})

const toRuleIds = (x: any): string[] =>
  Array.isArray(x?.ruleIds) ? x.ruleIds.map(String) : x?.ruleId ? [String(x.ruleId)] : []

const isBlankTier = (t: Tier) =>
  !t.min && !t.max && !t.amount && !t.percent && !t.cap && t.ruleIds.length === 0 && !t.timesMin && !t.timesMax && t.dayRules.length === 0

const storageKey = () => `tab6RecallPlan_${props.siteId}`
function loadPlan(): Plan {
  try {
    const raw = localStorage.getItem(storageKey())
    if (raw) {
      const saved = JSON.parse(raw)
      const p = { ...defaultPlan(), ...saved }
      // 旧版分开存的未充值 / 未登录天数
      if (saved.inactiveType === undefined && (saved.minNoRechargeDays !== undefined || saved.minNoLoginDays !== undefined)) {
        const useLogin = !saved.minNoRechargeDays && !saved.maxNoRechargeDays && (saved.minNoLoginDays || saved.maxNoLoginDays)
        p.inactiveType = useLogin ? 'login' : 'recharge'
        p.minDays = (useLogin ? saved.minNoLoginDays : saved.minNoRechargeDays) || ''
        p.maxDays = (useLogin ? saved.maxNoLoginDays : saved.maxNoRechargeDays) || ''
      }
      if (!Array.isArray(p.tiers)) p.tiers = []
      p.tiers = p.tiers
        .map((t: any) => ({
          ...emptyTier(),
          ...t,
          seed: Number(t.seed) || newSeed(),
          ruleIds: toRuleIds(t),
          // 旧版单选档次 ruleId 转成多选 ruleIds
          dayRules: (Array.isArray(t.dayRules) ? t.dayRules : []).map((d: any) => ({ ...emptyDayRule(), ...d, ruleIds: toRuleIds(d) })),
        }))
        // 旧版默认留的空白档位
        .filter((t: Tier) => !isBlankTier(t))
      return p
    }
  } catch {}
  return defaultPlan()
}

const plan = ref<Plan>(loadPlan())
watch(
  plan,
  (p) => {
    try {
      localStorage.setItem(storageKey(), JSON.stringify(p))
    } catch {}
  },
  { deep: true }
)

const rows = ref<RecallRow[]>([])
const truncated = ref(false)
const isLoading = ref(false)
const error = ref('')
const queriedText = ref('')

const toNum = (s: string): number | null => {
  const t = String(s ?? '').trim().replace(/,/g, '')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function conditionText(): string {
  const p = plan.value
  const range = (label: string, min: string, max: string, unit = '天') => {
    const a = toNum(min)
    const b = toNum(max)
    if (a === null && b === null) return ''
    if (a !== null && b !== null) return `${label} ${a}~${b}${unit}`
    return a !== null ? `${label} ≥${a}${unit}` : `${label} ≤${b}${unit}`
  }
  const dateLabel = p.dateType === 'register' ? '注册' : '首充'
  const dateText =
    p.startDate && p.endDate
      ? `${dateLabel} ${p.startDate}~${p.endDate}`
      : p.startDate
        ? `${dateLabel} ${p.startDate} 起`
        : p.endDate
          ? `${dateLabel} ${p.endDate} 前`
          : ''
  const parts = [
    dateText,
    range(p.inactiveType === 'login' ? '未登录' : '未充值', p.minDays, p.maxDays),
    toNum(p.minTotalRecharge) !== null ? `累计充值 ≥${formatNumberWithCommas(toNum(p.minTotalRecharge)!)}` : '',
  ].filter(Boolean)
  return parts.length ? parts.join('，') : '全部首充会员'
}

async function query() {
  isLoading.value = true
  error.value = ''
  const p = plan.value
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'recall',
      filters: {
        minNoRechargeDays: p.inactiveType === 'recharge' ? toNum(p.minDays) : null,
        maxNoRechargeDays: p.inactiveType === 'recharge' ? toNum(p.maxDays) : null,
        minNoLoginDays: p.inactiveType === 'login' ? toNum(p.minDays) : null,
        maxNoLoginDays: p.inactiveType === 'login' ? toNum(p.maxDays) : null,
        minTotalRecharge: toNum(p.minTotalRecharge),
        dateType: p.dateType,
        startDate: p.startDate || null,
        endDate: p.endDate || null,
      },
    })
    if (!res?.ok) {
      // 对方电脑还是旧版本：共享服务的菜单白名单里没有 recall
      if (/不允许查询这个页面/.test(String(res?.error))) {
        throw new Error('对方电脑的程序还是旧版本，不支持「召回赠送」。请对方更新程序并重启后再试（或断开远程，用本机数据）')
      }
      throw new Error(res?.error || '查询失败')
    }
    if (!res.data || !Array.isArray(res.data.rows)) {
      throw new Error('对方电脑的程序版本较旧，还不支持召回筛选，请先更新对方程序')
    }
    rows.value = res.data.rows
    truncated.value = !!res.data.truncated
    queriedText.value = conditionText()
  } catch (err: any) {
    error.value = err?.message || String(err)
    rows.value = []
  } finally {
    isLoading.value = false
  }
}

// ===== 超级加倍档次（对方 Tab5 本地表；超过 10 分钟没同步会先从后台重拉） =====
const rules = ref<SuperDoubleRule[]>([])
const rulesSyncedAt = ref(0)
const rulesError = ref('')
const rulesLoading = ref(false)

async function loadRules(force = false) {
  rulesLoading.value = true
  rulesError.value = ''
  try {
    const res: any = await window.browserAPI.tab6.queryAnalytics({
      menu: 'recall',
      filters: { superDoubleRules: true, forceSync: force },
    })
    if (!res?.ok) throw new Error(res?.error || '获取档次失败')
    if (!res.data || !Array.isArray(res.data.rules)) throw new Error('对方电脑的程序版本较旧，还不支持档次，请先更新对方程序')
    rules.value = res.data.rules
    rulesSyncedAt.value = Number(res.data.syncedAt || 0)
    if (res.data.syncError) rulesError.value = `从后台同步失败，显示的是上次同步的档次：${res.data.syncError}`
  } catch (err: any) {
    rulesError.value = err?.message || String(err)
  } finally {
    rulesLoading.value = false
  }
}

const ruleById = computed(() => new Map(rules.value.map((r) => [String(r.id), r])))
const ruleName = (id: string) => (id ? ruleById.value.get(String(id))?.name || `#${id}（后台已没有）` : '')
/** 档次的最大赠送倍数 / 最大充值金额（取阶梯里各自的最大值） */
function ruleMax(id: string): { mult: number; recharge: number } | null {
  const r = ruleById.value.get(id)
  if (!r || r.tiers.length === 0) return null
  return {
    mult: Math.max(...r.tiers.map((t) => Number(t.bonusMultiple) || 0)),
    recharge: Math.max(...r.tiers.map((t) => Number(t.rechargeAmount) || 0)),
  }
}

/** 占比 = 赠送金额 × 最大赠送倍数 ÷ 最大充值金额（小数）；档次没有阶梯数据时返回 null（不限制） */
function ruleRatio(id: string, bonus: number): number | null {
  const m = ruleMax(id)
  if (!m || m.recharge <= 0) return null
  return (bonus * m.mult) / m.recharge
}

const ruleNames = (ids: string[]) => ids.map(ruleName).join('、')
const ruleNamesShort = (ids: string[]) =>
  ids.length === 0 ? '不选档次' : ids.length === 1 ? ruleName(ids[0]) : `${ruleName(ids[0])} 等 ${ids.length} 个`
const ruleTitleById = (id: string) => {
  const r = ruleById.value.get(id)
  return r ? ruleTitle(r) : ''
}
const rulesSyncedText = computed(() => {
  if (!rulesSyncedAt.value) return '未同步'
  const d = new Date(rulesSyncedAt.value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
})
const ruleTitle = (r: SuperDoubleRule) =>
  `${r.doubleModeName}｜${r.tiers.map((t) => `充${formatNumberWithCommas(t.rechargeAmount)}送${t.bonusMultiple}倍（${t.auditMultiple}倍流水）`).join('，')}`

watch(
  () => props.siteId,
  () => {
    plan.value = loadPlan()
    rows.value = []
    queriedText.value = ''
    void query()
    void loadRules()
  },
  { immediate: true }
)

// ===== 赠送方案 =====
const daysLabel = computed(() => (plan.value.inactiveType === 'login' ? '未登录天数' : '未充值天数'))
const basisMeta = computed(() => {
  const b = BASIS_OPTIONS.find((x) => x.value === plan.value.basis) || BASIS_OPTIONS[0]
  return b.value === 'days' ? { ...b, label: daysLabel.value } : b
})

function basisValue(r: RecallRow): number {
  if (plan.value.basis === 'days') {
    const d = plan.value.inactiveType === 'login' ? r.noLoginDays : r.noRechargeDays
    return d === null ? NaN : d
  }
  if (plan.value.basis === 'recharge') return r.totalRecharge
  if (plan.value.basis === 'surplus') return Number((r.surplusRate * 100).toFixed(4))
  return r.netDiff
}

function tierLabel(t: Tier): string {
  const unit = basisMeta.value.unit
  const a = toNum(t.min)
  const b = toNum(t.max)
  const f = (n: number) => (unit ? `${n}${unit}` : formatNumberWithCommas(n))
  if (a === null && b === null) return '全部'
  if (a !== null && b !== null) return `${f(a)} ~ ${f(b)}`
  return a !== null ? `≥ ${f(a)}` : `< ${f(b!)}`
}

const inRange = (v: number, min: string, max: string) => {
  const a = toNum(min)
  const b = toNum(max)
  return (a === null || v >= a) && (b === null || v < b)
}

/** 会员的天数（跟着筛选选的未充值 / 未登录走） */
function userDays(r: RecallRow): number | null {
  return plan.value.inactiveType === 'login' ? r.noLoginDays : r.noRechargeDays
}

interface Resolved {
  tierIdx: number
  /** 命中的天数细分行，-1 = 档位没细分 */
  dayIdx: number
  ruleIds: string[]
  amount: number | null
}

/**
 * 从上往下找第一个满足的档位（下限 ≤ 值 < 上限）；档位有天数细分时还要命中其中一段，
 * 用那一段的档次和金额，否则用档位自己的
 */
function resolveTier(r: RecallRow): Resolved | null {
  const v = basisValue(r)
  if (Number.isNaN(v)) return null
  const days = userDays(r)
  for (let i = 0; i < plan.value.tiers.length; i++) {
    const t = plan.value.tiers[i]
    if (!inRange(v, t.min, t.max)) continue
    if (t.dayRules.length > 0) {
      if (days === null) continue
      const j = t.dayRules.findIndex(
        (d) => inRange(days, d.daysMin, d.daysMax) && (toNum(d.amount) !== null || d.ruleIds.length > 0)
      )
      if (j < 0) continue
      return { tierIdx: i, dayIdx: j, ruleIds: t.dayRules[j].ruleIds, amount: toNum(t.dayRules[j].amount) }
    }
    if (toNum(t.amount) !== null || toNum(t.percent) !== null || t.ruleIds.length > 0) {
      return { tierIdx: i, dayIdx: -1, ruleIds: t.ruleIds, amount: toNum(t.amount) }
    }
  }
  return null
}

/** 随机加金额范围（整数），都没填返回 null */
function randRange(t: Tier): [number, number] | null {
  const lo = toNum(t.randMin)
  const hi = toNum(t.randMax)
  if (lo === null && hi === null) return null
  let a = Math.max(0, Math.round(lo ?? 0))
  let b = Math.max(0, Math.round(hi ?? lo ?? 0))
  if (a > b) [a, b] = [b, a]
  return [a, b]
}

/**
 * 基础金额（不含随机部分）：固定金额 + 充提差 × 比例，不足下限按下限；
 * 封顶时先扣掉随机最多值（封顶 - 随机最大），保证加上随机后也不超过封顶
 */
function calcBonus(r: RecallRow, res: Resolved | null): number {
  if (!res) return 0
  const t = plan.value.tiers[res.tierIdx]
  let bonus = res.amount ?? 0
  const pct = toNum(t.percent)
  // 比例按充提差算，会员赢钱（充提差 ≤ 0）时比例部分为 0
  if (pct !== null && r.netDiff > 0) bonus += (r.netDiff * pct) / 100
  const floor = toNum(t.floor)
  if (floor !== null && bonus < floor) bonus = floor
  const cap = toNum(t.cap)
  const capBase = cap === null ? null : Math.max(0, cap - (randRange(t)?.[1] ?? 0))
  if (capBase !== null && bonus > capBase) bonus = capBase
  const step = plan.value.roundTo > 0 ? plan.value.roundTo : 1
  return Math.max(0, Math.floor(bonus / step) * step)
}

/** 按种子给每个会员一个固定的随机数（同一种子结果不变） */
function randKey(seed: number, userId: string): number {
  let h = (seed ^ 0x811c9dc5) >>> 0
  for (let i = 0; i < userId.length; i++) {
    h ^= userId.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  // murmur3 收尾混合：会员ID只差一两位时结果也充分打散（取余时低位不偏）
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

type MatchedRow = RecallRow & { tierIdx: number; dayIdx: number; bonus: number; ruleIds: string[] }

/** 命中档位后的全部会员（抽次数前） */
const matchedRows = computed<MatchedRow[]>(() =>
  rows.value.map((r) => {
    const res = resolveTier(r)
    return { ...r, tierIdx: res?.tierIdx ?? -1, dayIdx: res?.dayIdx ?? -1, bonus: calcBonus(r, res), ruleIds: res?.ruleIds || [] }
  })
)

/** 这一档每个会员送几次：在 [最少, 最多] 里按种子随机（只填一个就是固定次数） */
function drawTimes(t: Tier, seed: number, userId: string): number {
  const lo = toNum(t.timesMin)
  const hi = toNum(t.timesMax)
  if (lo === null && hi === null) return 1
  let min = Math.max(0, Math.floor(lo ?? hi ?? 1))
  let max = Math.max(0, Math.floor(hi ?? lo ?? 1))
  if (min > max) [min, max] = [max, min]
  return min + (randKey((seed ^ t.seed) >>> 0, userId) % (max - min + 1))
}

/** 名单：一个会员抽到几次就展开成几条 */
const computedRows = computed(() => {
  const seed = plan.value.seed
  const out: (MatchedRow & { times: number; seq: number; rowKey: string; ruleId: string; ruleRatio: number | null })[] = []
  const users = matchedRows.value
    .filter(
      (r) =>
        !plan.value.onlyHit ||
        r.bonus > 0 ||
        (r.tierIdx >= 0 && (r.ruleIds.length > 0 || (randRange(plan.value.tiers[r.tierIdx])?.[1] ?? 0) > 0))
    )
    .sort((a, b) => a.tierIdx - b.tierIdx || b.bonus - a.bonus || b.netDiff - a.netDiff)
  for (const r of users) {
    const tier = r.tierIdx >= 0 ? plan.value.tiers[r.tierIdx] : null
    const times = tier ? drawTimes(tier, seed, r.userId) : 1
    // 选了多个档次：每一条各自随机命中一个（同一种子结果不变，保存这一档 / 重新随机时重抽）
    const ids = r.ruleIds
    for (let k = 1; k <= times; k++) {
      // 每条再随机加一个整数金额（同一种子结果不变）
      const rr = tier ? randRange(tier) : null
      const extra = rr ? rr[0] + (randKey((seed ^ tier!.seed ^ Math.imul(k, 0x85ebca6b) ^ 0x5bd1e995) >>> 0, r.userId) % (rr[1] - rr[0] + 1)) : 0
      const bonus = r.bonus + extra
      // 选了多个档次：只在占比不超上限的档次里随机命中一个；都超了就留空
      const limit = tier ? toNum(tier.ratioMax) : null
      const eligible = limit === null ? ids : ids.filter((id) => (ruleRatio(id, bonus) ?? 0) <= limit / 100)
      const pick = eligible.length > 1 && tier ? randKey((seed ^ tier.seed ^ Math.imul(k, 0x9e3779b9)) >>> 0, r.userId) % eligible.length : 0
      const ruleId = eligible.length ? eligible[pick] : ''
      out.push({ ...r, bonus, times, seq: k, rowKey: `${r.userId}#${k}`, ruleId, ruleRatio: ruleId ? ruleRatio(ruleId, bonus) : null })
    }
  }
  return out
})

/** 名单里的会员人数（去重） */
const userCount = computed(() => new Set(computedRows.value.map((r) => r.userId)).size)

// 名单可能几万行：只渲染可见区域
const {
  containerRef: listRef,
  onScroll: onListScroll,
  visibleRows,
  padTop,
  padBottom,
  scrollToTop,
} = useVirtualRows(computedRows, LIST_ROW_HEIGHT)
watch(rows, () => scrollToTop())

const totalBonus = computed(() => computedRows.value.reduce((s, r) => s + r.bonus, 0))

const tierSummary = computed(() =>
  plan.value.tiers.map((t, i) => {
    const list = computedRows.value.filter((r) => r.tierIdx === i)
    return {
      label: tierLabel(t),
      users: new Set(list.map((r) => r.userId)).size,
      count: list.length,
      bonus: list.reduce((s, r) => s + r.bonus, 0),
    }
  })
)

function reroll() {
  plan.value.seed = newSeed()
  plan.value.tiers.forEach((t) => (t.seed = newSeed()))
}

// 档位弹窗：编辑一份副本，点保存才写回方案
const editingIdx = ref<number | null>(null)
const draft = ref<Tier>(emptyTier())
const showTierDialog = computed(() => editingIdx.value !== null)

function openTierDialog(i = -1) {
  const src = i >= 0 ? plan.value.tiers[i] : emptyTier()
  draft.value = JSON.parse(JSON.stringify(src))
  // 新档位默认带一行天数细分，方便直接填 1~3 天
  if (i < 0) draft.value.dayRules = [emptyDayRule()]
  editingIdx.value = i
}
function closeTierDialog() {
  editingIdx.value = null
}
function saveTier() {
  const t: Tier = JSON.parse(JSON.stringify(draft.value))
  t.dayRules = t.dayRules.filter((d) => d.daysMin || d.daysMax || d.ruleIds.length > 0 || d.amount)
  // 保存后这一档的会员赠送次数重新抽
  t.seed = newSeed()
  if (editingIdx.value !== null && editingIdx.value >= 0) plan.value.tiers.splice(editingIdx.value, 1, t)
  else plan.value.tiers.push(t)
  closeTierDialog()
}
function removeTier(i: number) {
  plan.value.tiers.splice(i, 1)
}
function moveTier(i: number, delta: number) {
  const j = i + delta
  if (j < 0 || j >= plan.value.tiers.length) return
  const list = plan.value.tiers
  ;[list[i], list[j]] = [list[j], list[i]]
}

const rangeText = (min: string, max: string, unit = '') => {
  const a = toNum(min)
  const b = toNum(max)
  const f = (n: number) => (unit ? `${n}${unit}` : formatNumberWithCommas(n))
  if (a === null && b === null) return '不限'
  if (a !== null && b !== null) return `${f(a)} ~ ${f(b)}`
  return a !== null ? `≥ ${f(a)}` : `< ${f(b!)}`
}
const amountText = (v: string) => (toNum(v) !== null ? formatNumberWithCommas(toNum(v)!) : '-')
const timesText = (t: Tier) =>
  !t.timesMin && !t.timesMax ? '1 次' : t.timesMin && t.timesMax && t.timesMin !== t.timesMax ? `${t.timesMin}~${t.timesMax} 次` : `${t.timesMin || t.timesMax} 次`
function resetPlan() {
  plan.value = defaultPlan()
}
const tierText = (idx: number, dayIdx = -1, ruleId = '') => {
  if (idx < 0) return '-'
  const t = plan.value.tiers[idx]
  const d = dayIdx >= 0 ? t.dayRules[dayIdx] : null
  const parts = [`第 ${idx + 1} 档`]
  if (d) parts.push(rangeText(d.daysMin, d.daysMax, '天'))
  const rn = ruleName(ruleId)
  if (rn) parts.push(rn)
  return parts.join(' · ')
}

const fmtRate = (r: number) => `${(r * 100).toFixed(2)}%`
const fmtDays = (d: number | null) => (d === null ? '-' : `${d} 天`)

function copyColumn(key: 'userId' | 'account') {
  // 和名单 / 导出一致：送几次就出现几行
  void navigator.clipboard.writeText(computedRows.value.map((r) => r[key]).join('\n'))
}

function exportExcel() {
  const list = computedRows.value
  if (list.length === 0) return
  const headers = [
    '会员ID', '账号', '注册渠道', 'VIP', '注册时间', '首充时间', '首充金额', '累计充值', '累计提现', '充提差', '盈余率',
    '余额', '充值笔数', '最后充值时间', '未充值天数', '最后登录时间', '未登录天数', '命中档位', '档次ID', '档次名称', '档次占比', '第几次', '赠送金额',
  ]
  const title: ExcelCellItem[] = [
    {
      value: `召回赠送名单（${props.siteId}）　｜　${queriedText.value}　｜　按${basisMeta.value.label}分档　｜　${list.length} 条（${userCount.value} 人），赠送合计 ${formatNumberWithCommas(totalBonus.value)}`,
      isHeader: true,
    },
  ]
  const head: ExcelCellItem[] = headers.map((h) => ({ value: h, isHeader: true }))
  const dataRows = list.map((r) => [
    r.userId,
    r.account,
    r.registerChannel || '-',
    r.vipLevel,
    r.registerTime,
    r.firstRechargeTime,
    r.firstRechargeAmount,
    r.totalRecharge,
    r.totalWithdraw,
    { value: r.netDiff, signed: true } as ExcelCellItem,
    { value: r.surplusRate, isPercent: true } as ExcelCellItem,
    r.balance,
    r.rechargeCount,
    r.lastRechargeFromFirst ? `${r.lastRechargeTime}（早于本地记录）` : r.lastRechargeTime,
    r.noRechargeDays,
    r.lastLoginTime || '-',
    r.noLoginDays ?? '-',
    r.tierIdx >= 0 ? `${tierText(r.tierIdx, r.dayIdx)}（${basisMeta.value.label} ${tierLabel(plan.value.tiers[r.tierIdx])}）` : '未命中',
    r.ruleId || '',
    ruleName(r.ruleId),
    r.ruleRatio === null ? '' : ({ value: r.ruleRatio, isPercent: true } as ExcelCellItem),
    `${r.seq}/${r.times}`,
    { value: r.bonus, customStyleIdx: 22 } as ExcelCellItem,
  ])
  const widths = [12, 16, 16, 6, 20, 20, 12, 14, 14, 14, 10, 12, 9, 30, 10, 20, 10, 22, 8, 36, 10, 8, 12]
  const last = String.fromCharCode(64 + headers.length)
  const xml = buildWorksheetXml([title, head, ...dataRows], widths, 1, [`A1:${last}1`], 22, 2)
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '召回赠送名单', xml }], `召回赠送名单_${props.siteId}_${stamp}.xlsx`)
}
</script>

<template>
  <div class="recall-wrap">
    <!-- ① 筛选 -->
    <div class="panel-card">
      <div class="panel-header">
        <span>① 筛选回归用户（只看首充过的会员）</span>
        <button class="btn-mini" :disabled="isLoading" @click="query">{{ isLoading ? '查询中...' : '🔍 查询' }}</button>
      </div>
      <div class="cond-grid">
        <div class="cond">
          <select v-model="plan.dateType" class="select-input">
            <option value="firstRecharge">首充日期</option>
            <option value="register">注册日期</option>
          </select>
          <input v-model="plan.startDate" type="date" class="date-input" />
          <span class="cond-sep">~</span>
          <input v-model="plan.endDate" type="date" class="date-input" />
          <button v-if="plan.startDate || plan.endDate" class="btn-mini" @click="plan.startDate = ''; plan.endDate = ''">不限</button>
        </div>
        <div class="cond">
          <select v-model="plan.inactiveType" class="select-input">
            <option value="recharge">距今未充值</option>
            <option value="login">距今未登录</option>
          </select>
          <input v-model="plan.minDays" class="num-input" placeholder="不限" @keydown.enter="query" />
          <span class="cond-sep">~</span>
          <input v-model="plan.maxDays" class="num-input" placeholder="不限" @keydown.enter="query" />
          <span class="cond-unit">天</span>
        </div>
        <label class="cond">
          <span class="cond-label">累计充值 ≥</span>
          <input v-model="plan.minTotalRecharge" class="num-input wide" placeholder="不限" @keydown.enter="query" />
        </label>
      </div>
      <div class="panel-note">
        <template v-if="error"><span class="text-red">⚠️ {{ error }}</span></template>
        <template v-else-if="queriedText">
          符合条件 <b class="highlight-blue">{{ formatNumberWithCommas(rows.length) }}</b> 人（{{ queriedText }}）
          <span v-if="truncated" class="text-red">，人数太多只取了前 {{ formatNumberWithCommas(rows.length) }} 人，请收紧条件</span>
        </template>
        <template v-else>改好条件后点「查询」</template>
      </div>
    </div>

    <!-- ② 赠送方案 -->
    <div class="panel-card">
      <div class="panel-header">
        <span>② 赠送金额方案</span>
        <div class="header-tools">
          <span class="tool-label">按</span>
          <select v-model="plan.basis" class="select-input">
            <option v-for="b in BASIS_OPTIONS" :key="b.value" :value="b.value">{{ b.value === 'days' ? daysLabel : b.label }}</option>
          </select>
          <span class="tool-label">分档，金额取整到</span>
          <select v-model.number="plan.roundTo" class="select-input">
            <option :value="1">1</option>
            <option :value="100">100</option>
            <option :value="1000">1,000</option>
            <option :value="10000">10,000</option>
          </select>
          <label class="tool-label check"><input v-model="plan.onlyHit" type="checkbox" /> 只列出有赠送的会员</label>
          <button class="btn-mini" title="重新随机抽每个会员的赠送次数" @click="reroll">🎲 重新随机</button>
          <button class="btn-mini" @click="resetPlan">重置</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table tier-table">
          <thead>
            <tr>
              <th>档位</th>
              <th>{{ basisMeta.label }}</th>
              <th>{{ daysLabel }} → 超级加倍档次 / 赠送金额</th>
              <th>赠送次数</th>
              <th>额外：比例 / 下限 / 封顶 / 随机</th>
              <th class="text-right">人数 / 条数</th>
              <th class="text-right">赠送小计</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="plan.tiers.length === 0">
              <td colspan="8" class="empty-cell">还没有档位，点下面「＋ 加档位」</td>
            </tr>
            <tr v-for="(t, i) in plan.tiers" :key="i" class="tier-row">
              <td class="mono">第 {{ i + 1 }} 档</td>
              <td class="mono">{{ rangeText(t.min, t.max, basisMeta.unit) }}</td>
              <td>
                <template v-if="t.dayRules.length > 0">
                  <div v-for="(d, j) in t.dayRules" :key="j" class="day-line">
                    <span class="mono day-range">{{ rangeText(d.daysMin, d.daysMax, '天') }}</span>
                    <span :title="ruleNames(d.ruleIds)">→ {{ ruleNamesShort(d.ruleIds) }}</span>
                    <b class="mono">{{ amountText(d.amount) }}</b>
                  </div>
                </template>
                <div v-else class="day-line">
                  <span class="text-muted">不分天数</span>
                  <span :title="ruleNames(t.ruleIds)">→ {{ ruleNamesShort(t.ruleIds) }}</span>
                  <b class="mono">{{ amountText(t.amount) }}</b>
                </div>
              </td>
              <td class="mono">{{ timesText(t) }}</td>
              <td class="mono">
                {{ t.percent ? `+${t.percent}%` : '-' }} / {{ t.floor ? amountText(t.floor) : '-' }} /
                {{ t.cap ? amountText(t.cap) : '不封顶' }} / {{ t.randMin || t.randMax ? `+${t.randMin || 0}~${t.randMax || t.randMin}` : '-' }}
                <div v-if="t.ratioMax" class="text-muted text-xs">档次占比 ≤ {{ t.ratioMax }}%</div>
              </td>
              <td class="text-right mono">
                {{ formatNumberWithCommas(tierSummary[i]?.users || 0) }} 人 / {{ formatNumberWithCommas(tierSummary[i]?.count || 0) }} 条
              </td>
              <td class="text-right mono font-bold">{{ formatNumberWithCommas(tierSummary[i]?.bonus || 0) }}</td>
              <td class="tier-ops">
                <button class="btn-mini" @click="openTierDialog(i)">编辑</button>
                <button class="btn-mini" :disabled="i === 0" title="上移（优先命中）" @click="moveTier(i, -1)">↑</button>
                <button class="btn-mini" :disabled="i === plan.tiers.length - 1" title="下移" @click="moveTier(i, 1)">↓</button>
                <button class="btn-mini" @click="removeTier(i)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="tier-actions">
        <button class="btn-mini" @click="openTierDialog()">＋ 加档位</button>
        <span class="text-muted text-xs">
          从上往下命中第一个满足的档位（下限 ≤ 值 &lt; 上限，空 = 不限）；档位里按{{ daysLabel }}细分，如 1~3 天、3~5 天各送什么。
          赠送次数 1~2 = 每个会员随机送 1 或 2 次，名单出现对应条数，点「重新随机」重抽；盈余率 = 充提差 ÷ 累计充值。方案自动保存在这台电脑。
        </span>
      </div>
      <div class="tier-actions rules-bar">
        <span class="text-xs">
          超级加倍档次 {{ rules.length }} 个，{{ rulesLoading ? '正在从后台同步...' : `上次同步 ${rulesSyncedText}` }}
        </span>
        <button class="btn-mini" :disabled="rulesLoading" @click="loadRules(true)">🔄 刷新档次</button>
        <span v-if="rulesError" class="text-red text-xs">⚠️ {{ rulesError }}</span>
      </div>
    </div>

    <!-- 档位弹窗 -->
    <div v-if="showTierDialog" class="modal-mask" @click.self="closeTierDialog">
      <div class="modal-panel">
        <div class="modal-header">
          <span>{{ editingIdx !== null && editingIdx >= 0 ? `编辑第 ${editingIdx + 1} 档` : '添加档位' }}</span>
          <button class="modal-close" @click="closeTierDialog">×</button>
        </div>
        <div class="modal-body">
          <div class="form-row">
            <span class="form-label">{{ basisMeta.label }}</span>
            <input v-model="draft.min" class="num-input wide" placeholder="不限" />
            <span class="cond-sep">≤ 值 &lt;</span>
            <input v-model="draft.max" class="num-input wide" placeholder="不限" />
            <span class="cond-unit">{{ basisMeta.unit }}</span>
            <span class="text-muted text-xs">都空 = 所有会员</span>
          </div>

          <div class="form-section">
            <div class="form-section-title">
              按{{ daysLabel }}细分
              <span class="text-muted text-xs">（下限 ≤ 天数 &lt; 上限；没命中任何一行的会员这一档不送）</span>
            </div>
            <table class="data-table day-table">
              <thead>
                <tr>
                  <th>{{ daysLabel }}</th>
                  <th>超级加倍档次（可多选）</th>
                  <th>赠送金额</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(d, j) in draft.dayRules" :key="j">
                  <td class="times-cell">
                    <input v-model="d.daysMin" class="num-input short" placeholder="不限" />
                    <span class="cond-sep">~</span>
                    <input v-model="d.daysMax" class="num-input short" placeholder="不限" />
                    <span class="cond-unit">天</span>
                  </td>
                  <td>
                    <Tab6RulePicker v-model="d.ruleIds" :rules="rules" :site-id="siteId" :rule-title="ruleTitleById" />
                  </td>
                  <td><input v-model="d.amount" class="num-input wide" placeholder="0" /></td>
                  <td><button class="btn-mini" @click="draft.dayRules.splice(j, 1)">删除</button></td>
                </tr>
                <tr v-if="draft.dayRules.length === 0">
                  <td colspan="4" class="empty-cell">不分天数：用下面的「不分天数时」设置</td>
                </tr>
              </tbody>
            </table>
            <button class="btn-mini add-day" @click="draft.dayRules.push(emptyDayRule())">＋ 加一段天数</button>
          </div>

          <div v-if="draft.dayRules.length === 0" class="form-row">
            <span class="form-label">不分天数时</span>
            <Tab6RulePicker v-model="draft.ruleIds" :rules="rules" :site-id="siteId" :rule-title="ruleTitleById" />
            <input v-model="draft.amount" class="num-input wide" placeholder="赠送金额" />
          </div>

          <div class="form-row">
            <span class="form-label">赠送次数</span>
            <input v-model="draft.timesMin" class="num-input short" placeholder="1" />
            <span class="cond-sep">~</span>
            <input v-model="draft.timesMax" class="num-input short" placeholder="1" />
            <span class="cond-unit">次</span>
            <span class="text-muted text-xs">每个会员在范围里随机抽次数，名单出现对应条数</span>
          </div>

          <div class="form-row">
            <span class="form-label">额外</span>
            <span class="cond-unit">+ 充提差 ×</span>
            <input v-model="draft.percent" class="num-input short" placeholder="不用" />
            <span class="cond-unit">%，封顶</span>
            <input v-model="draft.cap" class="num-input wide" placeholder="不封顶" />
            <span class="cond-unit">，下限</span>
            <input v-model="draft.floor" class="num-input wide" placeholder="不设" />
            <span class="text-muted text-xs">都空 = 不加、不封顶、不设下限</span>
          </div>

          <div class="form-row">
            <span class="form-label">随机加</span>
            <input v-model="draft.randMin" class="num-input wide" placeholder="0" />
            <span class="cond-sep">~</span>
            <input v-model="draft.randMax" class="num-input wide" placeholder="不用" />
            <span class="text-muted text-xs">每条赠送再加一个随机整数，让每人金额不一样；有封顶时先按「封顶 − 随机最大值」封，再加随机数</span>
          </div>

          <div class="form-row">
            <span class="form-label">档次占比上限</span>
            <input v-model="draft.ratioMax" class="num-input short" placeholder="不限" />
            <span class="cond-unit">%</span>
            <span class="text-muted text-xs">
              占比 = 赠送金额 × 档次最大赠送倍数 ÷ 档次最大充值金额；超过的档次不命中，换所选的其他档次，都超过则档次留空
            </span>
          </div>

        </div>
        <div class="modal-footer">
          <button class="btn-mini" @click="closeTierDialog">取消</button>
          <button class="btn-mini btn-primary" @click="saveTier">保存</button>
        </div>
      </div>
    </div>

    <!-- ③ 名单 -->
    <div class="panel-card">
      <div class="panel-header">
        <span>
          ③ 赠送名单：<b class="highlight-blue">{{ formatNumberWithCommas(computedRows.length) }}</b> 条（{{ formatNumberWithCommas(userCount) }} 人），
          赠送合计 <b class="text-emerald">{{ formatNumberWithCommas(totalBonus) }}</b>
        </span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="copyColumn('userId')">复制会员ID</button>
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="copyColumn('account')">复制账号</button>
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="exportExcel">📥 导出名单</button>
        </div>
      </div>
      <div ref="listRef" class="table-wrap list-wrap" @scroll="onListScroll">
        <table class="data-table list-table">
          <thead>
            <tr>
              <th>#</th>
              <th>会员ID</th>
              <th>账号</th>
              <th>注册渠道</th>
              <th class="text-right">VIP</th>
              <th class="text-right">累计充值</th>
              <th class="text-right">累计提现</th>
              <th class="text-right">充提差</th>
              <th class="text-right">盈余率</th>
              <th class="text-right">余额</th>
              <th>最后充值</th>
              <th class="text-right">未充值</th>
              <th>最后登录</th>
              <th class="text-right">未登录</th>
              <th>档位</th>
              <th class="text-right">第几次</th>
              <th>档次ID</th>
              <th>档次名称</th>
              <th class="text-right">档次占比</th>
              <th class="text-right">赠送金额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isLoading">
              <td colspan="20" class="empty-cell">查询中...</td>
            </tr>
            <tr v-else-if="computedRows.length === 0">
              <td colspan="20" class="empty-cell">
                {{ rows.length > 0 ? '没有会员命中赠送档位，请检查方案' : '没有符合条件的会员' }}
              </td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="20"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.rowKey" :style="{ height: `${LIST_ROW_HEIGHT}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td>{{ r.registerChannel || '-' }}</td>
                <td class="text-right mono">{{ r.vipLevel }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.totalRecharge) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.totalWithdraw) }}</td>
                <td class="text-right mono" :class="r.netDiff >= 0 ? 'text-emerald' : 'text-red'">
                  {{ formatNumberWithCommas(r.netDiff) }}
                </td>
                <td class="text-right mono">{{ fmtRate(r.surplusRate) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.balance) }}</td>
                <td class="mono" :title="r.lastRechargeFromFirst ? '本地没有这个会员的充值记录（早于同步起点），按首充时间算' : ''">
                  {{ r.lastRechargeTime }}<span v-if="r.lastRechargeFromFirst" class="text-muted">*</span>
                </td>
                <td class="text-right mono">{{ fmtDays(r.noRechargeDays) }}</td>
                <td class="mono">{{ r.lastLoginTime || '-' }}</td>
                <td class="text-right mono">{{ fmtDays(r.noLoginDays) }}</td>
                <td :title="tierText(r.tierIdx, r.dayIdx)">{{ tierText(r.tierIdx, r.dayIdx) }}</td>
                <td class="text-right mono">{{ r.seq }}/{{ r.times }}</td>
                <td class="mono">{{ r.ruleId || '-' }}</td>
                <td :title="ruleName(r.ruleId)">{{ ruleName(r.ruleId) || (r.ruleIds.length ? '（占比超限，留空）' : '-') }}</td>
                <td class="text-right mono">{{ r.ruleRatio === null ? '-' : fmtRate(r.ruleRatio) }}</td>
                <td class="text-right mono font-bold text-emerald">{{ formatNumberWithCommas(r.bonus) }}</td>
              </tr>
              <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="20"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
      <div class="panel-note">
        最后充值带 * 的：本地没有该会员的充值记录（早于同步起点），按首充时间算，实际未充值天数可能更短。按赠送金额从高到低排。
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.recall-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.header-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tool-label {
  font-size: 12px;
  font-weight: 500;
  color: #475569;
}

.tool-label.check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.cond-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 28px;
  padding: 12px 16px 4px;
}

.cond {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: #334155;
}

.cond-label {
  font-weight: 600;
}

.cond-sep,
.cond-unit {
  color: #64748b;
}

.recall-wrap .num-input,
.recall-wrap .date-input,
.recall-wrap .select-input,
.modal-panel .num-input,
.modal-panel .select-input {
  background: #ffffff;
  color: #0f172a;
}

.date-input {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
}

.num-input {
  width: 72px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.num-input.wide {
  width: 120px;
}

.tier-table td {
  padding-top: 5px;
  padding-bottom: 5px;
}

.num-input.short {
  width: 44px;
}

.times-cell {
  white-space: nowrap;
}

.tier-row td {
  vertical-align: top;
  padding-top: 6px;
  padding-bottom: 6px;
}

.day-line {
  display: flex;
  gap: 8px;
  align-items: center;
  white-space: nowrap;
  line-height: 20px;
}

.day-range {
  min-width: 64px;
  color: #2563eb;
}

.tier-ops {
  white-space: nowrap;
}

.tier-ops .btn-mini + .btn-mini {
  margin-left: 4px;
}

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
  width: 760px;
  max-width: 94vw;
  max-height: 86vh;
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
  overflow: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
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
  min-width: 72px;
  font-weight: 600;
}

.form-section {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 10px 12px;
}

.form-section-title {
  font-weight: 600;
  font-size: 12.5px;
  color: #334155;
  margin-bottom: 8px;
}

.day-table td {
  padding-top: 5px;
  padding-bottom: 5px;
}

.add-day {
  margin-top: 8px;
}

.rule-select {
  max-width: 240px;
}

.rules-bar {
  padding-top: 0;
}

.tier-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
}

.list-wrap {
  max-height: 560px;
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

.list-wrap .data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
