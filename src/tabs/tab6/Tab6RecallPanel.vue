<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'
import Tab6SuperDoubleImport from './Tab6SuperDoubleImport.vue'
import Tab6RecallDistribute from './Tab6RecallDistribute.vue'
import Tab6GiftImport from './Tab6GiftImport.vue'
import { rangeToTs, useRecallDistributeSettings } from './recallDistributeSettings'
import { fetchRecordStats, flushPendingRecords } from './recallRecords'

/**
 * 活动赠送（超级加倍）：① 按「距今未充值 / 未登录天数」（召回）或「某几天有充值」、累计充值筛出首充过的会员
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
  /** 最后充值那天 + 前一天的平均每笔充值（本地没有充值记录时是首充金额） */
  recentAvgRecharge: number
  recentRechargeCount: number
  /** 最后一次充值那天（UTC+7 自然日）的充值合计（本地没有充值记录时是首充金额）；旧版本没有 */
  lastDayRecharge?: number
  /** 最近一段时间每天的成功充值（UTC+7，日期:金额，逗号分隔；更旧的版本只有日期）；旧版本没有 */
  rechargeDates?: string
  /** 同期每天的成功提现（日期:金额）；旧版本没有 */
  withdrawDates?: string
}

type Basis = 'recharge' | 'net' | 'surplus' | 'days' | 'avgRecharge' | 'lastDayRecharge'
type InactiveType = 'recharge' | 'login'
/** 顶部菜单：召回（按距今未充值 / 未登录天数筛）；充值日期（最近有充值的会员，档位里按充值日期细分）；导入配送（导入表格名单） */
type PanelMode = 'recall' | 'recharge' | 'import'
type DateType = 'firstRecharge' | 'register'
interface Tier {
  /** 这一档按什么分（每档自己选） */
  basis: Basis
  min: string
  max: string
  /** 赠送金额范围：每条赠送在 [最少, 最多] 里随机一个（只填一个 = 固定金额） */
  amountMin: string
  amountMax: string
  percent: string
  cap: string
  /** 赠送下限：固定金额 + 比例算出来不足下限就按下限（如固定 0、只送充提差比例时保底） */
  floor: string
  /** 随机加金额范围（整数）：每条赠送再随机加 [最少, 最多]，让每人金额不一样；封顶时先扣掉最多值 */
  randMin: string
  randMax: string
  /**
   * 档次占比范围（%）：每一阶占比 = 赠送金额 × 这一阶 bonusMultiple ÷ 这一阶 rechargeAmount；
   * 程序在所有启用的超级加倍档次里找每一阶占比都在范围内的，命中多个随机一个，没有就留空（都空 = 不分配档次）
   */
  ratioMin: string
  ratioMax: string
  /** 赠送次数范围：每个会员在 [最少, 最多] 里随机抽次数，名单里就出现几条（都空 = 1 次） */
  timesMin: string
  timesMax: string
  /** 这一档抽赠送次数用的随机种子：保存这一档时换新的，这一档的会员次数重新抽 */
  seed: number
  /** 细分（未充值 / 未登录天数，或某天~某天有充值）：填了就按细分给金额，没命中任何一行的会员不送 */
  dayRules: DayRule[]
  /** 这一档筛哪些会员（每档自己的条件，保存档位后按它去查） */
  filter: TierFilter
  /**
   * 盈余率分布：赠送金额在范围里抽到的位置，-100% = 最少、0 = 中间、100% = 最多；
   * 每行一段和它的概率（按比例换算），先按概率抽中一段，再在这段里均匀随机。没填 = 整个范围均匀随机（旧方案没有这个字段）
   */
  bias?: BiasSeg[]
}
interface TierFilter {
  /** 按未充值还是未登录天数筛（二选一） */
  inactiveType: InactiveType
  minDays: string
  maxDays: string
  /** 天数算法：hours 满 24 小时算一天；calendar 按日历日（昨天充的今天算 1 天） */
  dayMode: DayMode
  minTotalRecharge: string
  /** 只处理这段时间注册 / 首充的会员（空 = 不限） */
  dateType: DateType
  startDate: string
  endDate: string
}
interface BiasSeg {
  from: string
  to: string
  weight: string
}
interface DayRule {
  /** days：按未充值 / 未登录天数；date：某天~某天（含首尾）有成功充值；firstDeposit：某天~某天（含首尾）首充 */
  kind: 'days' | 'date' | 'firstDeposit'
  dateStart: string
  dateEnd: string
  daysMin: string
  daysMax: string
  amountMin: string
  amountMax: string
  /** 按充值日期菜单的充值日期 / 首充日期行：送基数的百分之几（代替赠送金额范围），和 rechargePctMax 组成范围 */
  rechargePct: string
  /** 百分比上限；只填一个就是固定百分比（旧方案没有这个字段） */
  rechargePctMax?: string
}
interface SuperDoubleRule {
  id: number
  name: string
  status: number
  statusName: string
  doubleModeName: string
  tiers: { rechargeAmount: number; bonusMultiple: number; auditMultiple: number }[]
}
type DayMode = 'hours' | 'calendar'

interface Plan {
  tiers: Tier[]
  roundTo: number
  onlyHit: boolean
  /** 按充值日期菜单：所有会员都用这一个超级加倍档次（不按占比自动匹配） */
  fixedRuleId: string
  /** 随机抽名额的种子：不点「重新随机」结果就不变 */
  seed: number
}

const BASIS_OPTIONS: { value: Basis; label: string; unit: string }[] = [
  { value: 'net', label: '充提差', unit: '' },
  { value: 'recharge', label: '累计充值', unit: '' },
  { value: 'surplus', label: '盈余率', unit: '%' },
  // 最后充值那天和前一天的平均每笔充值
  { value: 'avgRecharge', label: '近两天平均充值', unit: '' },
  // 最后一次充值那天（按日历）的充值合计；选它时「额外 %」也按它算
  { value: 'lastDayRecharge', label: '最后充值日总额', unit: '' },
  // 跟着上面筛选选的「未充值 / 未登录」走
  { value: 'days', label: '天数', unit: '天' },
]
/** 名单表格行高（px），按需渲染要固定行高 */
const LIST_ROW_HEIGHT = 32

const newSeed = () => Math.floor(Math.random() * 2 ** 31)
const emptyFilter = (): TierFilter => ({
  inactiveType: 'recharge', minDays: '', maxDays: '', dayMode: 'hours', minTotalRecharge: '', dateType: 'firstRecharge', startDate: '', endDate: '',
})
const emptyTier = (): Tier => ({
  filter: emptyFilter(),
  basis: 'avgRecharge',
  min: '', max: '', amountMin: '', amountMax: '', percent: '', cap: '', floor: '', randMin: '', randMax: '',
  ratioMin: '', ratioMax: '', timesMin: '', timesMax: '', dayRules: [], seed: newSeed(),
})
const emptyBiasSeg = (): BiasSeg => ({ from: '', to: '', weight: '' })
const emptyDayRule = (): DayRule => ({ kind: 'days', dateStart: '', dateEnd: '', daysMin: '', daysMax: '', amountMin: '', amountMax: '', rechargePct: '', rechargePctMax: '' })
const defaultPlan = (): Plan => ({
  tiers: [],
  roundTo: 1,
  onlyHit: true,
  fixedRuleId: '',
  seed: newSeed(),
})

/** 旧版单个赠送金额 amount 转成范围；旧版手动选的档次 ruleId / ruleIds 不再使用 */
function migrateAmount<T extends { amountMin: string; amountMax: string }>(x: any, base: T): T {
  const { amount, ruleId, ruleIds, ...rest } = x || {}
  const out = { ...base, ...rest }
  if (amount !== undefined && rest.amountMin === undefined && rest.amountMax === undefined) {
    out.amountMin = String(amount ?? '')
    out.amountMax = String(amount ?? '')
  }
  return out
}

const isBlankTier = (t: Tier) =>
  !t.min && !t.max && !t.amountMin && !t.amountMax && !t.percent && !t.cap && !t.timesMin && !t.timesMax && t.dayRules.length === 0

const modeKey = () => `tab6RecallMode_${props.siteId}`
function loadMode(): PanelMode {
  try {
    const m = localStorage.getItem(modeKey())
    return m === 'recharge' || m === 'import' ? m : 'recall'
  } catch {
    return 'recall'
  }
}
const mode = ref<PanelMode>(loadMode())
/** 充值日期最多往回看几天（和数据端返回的充值日期一致） */
const RECHARGE_LOOKBACK_DAYS = 120

// 两个菜单的筛选条件和档位分开存
const storageKey = () => (mode.value === 'recharge' ? `tab6RechargeGiftPlan_${props.siteId}` : `tab6RecallPlan_${props.siteId}`)
function loadPlan(): Plan {
  try {
    const raw = localStorage.getItem(storageKey())
    if (raw) {
      const saved = JSON.parse(raw)
      // 旧版整个方案共用一套顶部筛选条件：搬到每个档位里
      const legacy: TierFilter = { ...emptyFilter() }
      for (const k of Object.keys(legacy) as (keyof TierFilter)[]) if (typeof saved[k] === 'string') (legacy as any)[k] = saved[k]
      // 更旧的版本分开存未充值 / 未登录天数
      if (saved.inactiveType === undefined && (saved.minNoRechargeDays !== undefined || saved.minNoLoginDays !== undefined)) {
        const useLogin = !saved.minNoRechargeDays && !saved.maxNoRechargeDays && (saved.minNoLoginDays || saved.maxNoLoginDays)
        legacy.inactiveType = useLogin ? 'login' : 'recharge'
        legacy.minDays = (useLogin ? saved.minNoLoginDays : saved.minNoRechargeDays) || ''
        legacy.maxDays = (useLogin ? saved.maxNoLoginDays : saved.maxNoRechargeDays) || ''
      }
      if (legacy.inactiveType !== 'login') legacy.inactiveType = 'recharge'
      if (legacy.dayMode !== 'calendar') legacy.dayMode = 'hours'
      if (legacy.dateType !== 'register') legacy.dateType = 'firstRecharge'
      const p: any = { ...defaultPlan() }
      for (const k of ['roundTo', 'onlyHit', 'fixedRuleId', 'seed'] as const) if (saved[k] !== undefined) p[k] = saved[k]
      p.tiers = Array.isArray(saved.tiers) ? saved.tiers : []
      p.tiers = p.tiers
        .map((t: any) => ({
          ...migrateAmount(t, emptyTier()),
          // 旧版整个方案共用一个分档依据
          basis: BASIS_OPTIONS.some((b) => b.value === t.basis) ? t.basis : BASIS_OPTIONS.some((b) => b.value === saved.basis) ? saved.basis : 'net',
          seed: Number(t.seed) || newSeed(),
          filter: { ...emptyFilter(), ...(t.filter && typeof t.filter === 'object' ? t.filter : legacy) },
          dayRules: (Array.isArray(t.dayRules) ? t.dayRules : []).map((d: any) => migrateAmount(d, emptyDayRule())),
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

/** 档位筛选条件的文字：首充 12-01~12-05，未充值 ≥3天，按日历，累计充值 ≥1,000 */
function filterText(f: TierFilter): string {
  const range = (label: string, min: string, max: string, unit = '天') => {
    const a = toNum(min)
    const b = toNum(max)
    if (a === null && b === null) return ''
    if (a !== null && b !== null) return `${label} ${a}~${b}${unit}`
    return a !== null ? `${label} ≥${a}${unit}` : `${label} ≤${b}${unit}`
  }
  if (mode.value === 'recharge') return `近 ${RECHARGE_LOOKBACK_DAYS} 天有充值，${f.dayMode === 'calendar' ? '天数按日历' : '天数满24小时'}`
  const dateLabel = f.dateType === 'register' ? '注册' : '首充'
  const dateText =
    f.startDate && f.endDate
      ? `${dateLabel} ${f.startDate}~${f.endDate}`
      : f.startDate
        ? `${dateLabel} ${f.startDate} 起`
        : f.endDate
          ? `${dateLabel} ${f.endDate} 前`
          : ''
  const parts = [
    dateText,
    range(f.inactiveType === 'login' ? '未登录' : '未充值', f.minDays, f.maxDays),
    f.dayMode === 'calendar' ? '按日历' : '满24小时',
    toNum(f.minTotalRecharge) !== null ? `累计充值 ≥${formatNumberWithCommas(toNum(f.minTotalRecharge)!)}` : '',
  ].filter(Boolean)
  return parts.join('，')
}

/** 最近 RECHARGE_LOOKBACK_DAYS 天的第一天（UTC+7） */
function rechargeLookbackStart(): string {
  return new Date(Date.now() + 7 * 3_600_000 - (RECHARGE_LOOKBACK_DAYS - 1) * 86_400_000).toISOString().slice(0, 10)
}

/** 档位的筛选条件 → 查数据的参数（按充值日期菜单只要最近有充值的会员，具体哪几天在档位细分里选） */
function queryFilters(f: TierFilter) {
  const recallMode = mode.value === 'recall'
  return {
    minNoRechargeDays: recallMode && f.inactiveType === 'recharge' ? toNum(f.minDays) : null,
    maxNoRechargeDays: recallMode && f.inactiveType === 'recharge' ? toNum(f.maxDays) : null,
    minNoLoginDays: recallMode && f.inactiveType === 'login' ? toNum(f.minDays) : null,
    maxNoLoginDays: recallMode && f.inactiveType === 'login' ? toNum(f.maxDays) : null,
    rechargeStartDate: recallMode ? null : rechargeLookbackStart(),
    dayMode: f.dayMode,
    minTotalRecharge: recallMode ? toNum(f.minTotalRecharge) : null,
    dateType: f.dateType,
    startDate: recallMode ? f.startDate || null : null,
    endDate: recallMode ? f.endDate || null : null,
  }
}

/** 每一档查出来的会员（userId → 行；天数按这一档的算法），和 plan.tiers 一一对应 */
const tierRows = ref<Map<string, RecallRow>[]>([])

/**
 * 按每个档位自己的筛选条件去查会员（条件一样的档位只查一次），合在一起是名单的候选人；
 * 进页面不自动查，保存档位 / 点「查询」才查
 */
async function query() {
  const p = plan.value
  const recallMode = mode.value === 'recall'
  if (p.tiers.length === 0) {
    clearRows()
    return
  }
  isLoading.value = true
  error.value = ''
  try {
    const cache = new Map<string, any>()
    const datas: any[] = []
    for (const t of p.tiers) {
      const filters = queryFilters(t.filter)
      const key = JSON.stringify(filters)
      if (!cache.has(key)) {
        const res: any = await window.browserAPI.tab6.queryAnalytics({ menu: 'recall', filters })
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
        cache.set(key, res.data)
      }
      datas.push(cache.get(key))
    }
    tierRows.value = datas.map((d) => new Map((d.rows as RecallRow[]).map((r) => [r.userId, r])))
    // 名单候选人：各档查出来的会员合在一起（同一个会员取排在前面那档的数据）
    const union = new Map<string, RecallRow>()
    for (const d of datas) for (const r of d.rows as RecallRow[]) if (!union.has(r.userId)) union.set(r.userId, r)
    rows.value = [...union.values()]
    const all = rows.value
    // 查数据的那台电脑（本机主进程或远程对方）还是旧版本：没有近两天平均充值
    if (all.length > 0 && all[0].recentAvgRecharge === undefined) {
      error.value = '查数据的程序还是旧版本，没有「近两天平均充值」，按它分档的档位都不会命中。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本没有最后充值日总额
    else if (all.length > 0 && all[0].lastDayRecharge === undefined && p.tiers.some((t) => t.basis === 'lastDayRecharge')) {
      error.value = '查数据的程序还是旧版本，没有「最后充值日总额」，按它分档的档位都不会命中。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本不认识「某天~某天有充值」，查出来的是没按充值日期筛的会员
    else if (!recallMode && !datas[0].rechargeRange) {
      rows.value = []
      tierRows.value = []
      error.value = '查数据的程序还是旧版本，不支持「某天~某天有充值」筛选。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本没有充值日期：按充值日期细分的都不会命中
    else if (all.length > 0 && all[0].rechargeDates === undefined && p.tiers.some((t) => t.dayRules.some((d) => d.kind === 'date'))) {
      error.value = '查数据的程序还是旧版本，没有会员的充值日期，按「充值日期」细分的行都不会命中。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本充值日期不带金额：按充值总额百分比算出来都是 0
    else if (
      !recallMode &&
      // 看数据本身：有充值日期的会员里没有一条带金额（日期:金额）才算旧版本
      !all.some((r) => (r.rechargeDates ?? '').includes(':')) &&
      all.some((r) => !!r.rechargeDates) &&
      p.tiers.some((t) => t.dayRules.some((d) => d.kind === 'date' && amountRange(d.rechargePct, d.rechargePctMax ?? '') !== null))
    ) {
      error.value = '查数据的程序还是旧版本，没有每天的充值金额，按充值总额百分比算出来都是 0。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本没有每天的提现：按日期算的充提差 / 盈余率会把提现当 0
    else if (
      all.length > 0 &&
      all[0].withdrawDates === undefined &&
      p.tiers.some((t) => (t.basis === 'net' || t.basis === 'surplus') && t.dayRules.some(isDatedRule))
    ) {
      error.value = '查数据的程序还是旧版本，没有每天的提现，按日期算的充提差 / 盈余率会把提现当成 0。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    // 旧版本不认识「按日历算」，天数还是满 24 小时算的
    else if (p.tiers.some((t, i) => t.filter.dayMode === 'calendar' && datas[i].dayMode !== 'calendar')) {
      error.value = '查数据的程序还是旧版本，不支持「按日历算」天数，现在显示的还是满 24 小时算的。本机请完全退出程序再打开；连远程的请对方更新程序并重启'
    }
    truncated.value = datas.some((d) => !!d.truncated)
    queriedText.value = [...new Set(p.tiers.map((t) => filterText(t.filter)))].join('；')
  } catch (err: any) {
    error.value = err?.message || String(err)
    rows.value = []
    tierRows.value = []
  } finally {
    isLoading.value = false
  }
}

/** 清空查过的会员（进页面 / 换菜单 / 换站点不自动查，等保存档位或点「查询」） */
function clearRows() {
  rows.value = []
  tierRows.value = []
  queriedText.value = ''
  error.value = ''
  truncated.value = false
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

const showImport = ref(false)
const showDistribute = ref(false)
const ruleNameList = computed(() => rules.value.map((r) => r.name))

const ruleById = computed(() => new Map(rules.value.map((r) => [String(r.id), r])))
const ruleName = (id: string) => (id ? ruleById.value.get(String(id))?.name || `#${id}（后台已没有）` : '')
/** 档次的全部可用阶梯（倍数、充值金额都 > 0） */
function ruleSteps(r: SuperDoubleRule): { mult: number; recharge: number }[] {
  return r.tiers
    .map((t) => ({ mult: Number(t.bonusMultiple) || 0, recharge: Number(t.rechargeAmount) || 0 }))
    .filter((t) => t.mult > 0 && t.recharge > 0)
}

/** 参与自动匹配的档次：后台启用的、并且有可用阶梯 */
const candidateRules = computed(() =>
  rules.value
    .filter((r) => r.status === 1)
    .map((r) => ({ id: String(r.id), steps: ruleSteps(r) }))
    .filter((c) => c.steps.length > 0)
)

/** 每一阶的占比 = 赠送金额 × 这一阶 bonusMultiple ÷ 这一阶 rechargeAmount（小数） */
function ruleRatios(id: string, bonus: number): number[] | null {
  const c = candidateRules.value.find((x) => x.id === id)
  return c ? c.steps.map((t) => (bonus * t.mult) / t.recharge) : null
}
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

function switchMode(m: PanelMode) {
  if (mode.value === m) return
  mode.value = m
  try {
    localStorage.setItem(modeKey(), m)
  } catch {}
  // 导入配送不用筛选和档位
  if (m === 'import') return
  plan.value = loadPlan()
  clearRows()
}

watch(
  () => props.siteId,
  () => {
    mode.value = loadMode()
    plan.value = loadPlan()
    clearRows()
    void loadRules()
  },
  { immediate: true }
)

// ===== 赠送方案 =====
/** 这一档按未充值还是未登录天数 */
const daysLabelOf = (t: Tier) => (t.filter.inactiveType === 'login' ? '未登录天数' : '未充值天数')
function basisMeta(t: Tier) {
  const b = BASIS_OPTIONS.find((x) => x.value === t.basis) || BASIS_OPTIONS[0]
  return b.value === 'days' ? { ...b, label: daysLabelOf(t) } : b
}

function basisValue(r: RecallRow, t: Tier): number {
  const basis = t.basis
  if (basis === 'days') {
    const d = userDays(r, t)
    return d === null ? NaN : d
  }
  if (basis === 'recharge') return r.totalRecharge
  if (basis === 'surplus') return Number((r.surplusRate * 100).toFixed(4))
  if (basis === 'avgRecharge') return r.recentAvgRecharge ?? NaN
  if (basis === 'lastDayRecharge') return r.lastDayRecharge ?? NaN
  return r.netDiff
}

function tierLabel(t: Tier): string {
  const unit = basisMeta(t).unit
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
/** 天数是整数，两端都包含：1~1 = 正好 1 天，1~3 = 1、2、3 天 */
const inDayRange = (v: number, min: string, max: string) => {
  const a = toNum(min)
  const b = toNum(max)
  return (a === null || v >= a) && (b === null || v <= b)
}

/** 会员的天数（跟着这一档筛选选的未充值 / 未登录走） */
function userDays(r: RecallRow, t: Tier): number | null {
  return t.filter.inactiveType === 'login' ? r.noLoginDays : r.noRechargeDays
}

interface Resolved {
  tierIdx: number
  /** 命中的天数细分行，-1 = 档位没细分 */
  dayIdx: number
  /** 赠送金额范围，没填 = null（只送比例 / 下限） */
  amount: [number, number] | null
  /** 命中这一档用的会员数据（天数按这一档的算法） */
  row: RecallRow
}

/** 金额范围：只填一个 = 固定金额，都没填 = null */
function amountRange(minS: string, maxS: string): [number, number] | null {
  const lo = toNum(minS)
  const hi = toNum(maxS)
  if (lo === null && hi === null) return null
  let a = Math.max(0, lo ?? hi!)
  let b = Math.max(0, hi ?? lo!)
  if (a > b) [a, b] = [b, a]
  return [a, b]
}

/**
 * 从上往下找第一个满足的档位（下限 ≤ 值 < 上限）；档位有天数细分时还要命中其中一段，
 * 用那一段的档次和金额，否则用档位自己的
 */
/** 会员在 start~end（含首尾，空 = 不限）有没有成功充值 */
function rechargedBetween(r: RecallRow, start: string, end: string): boolean {
  if (!r.rechargeDates) return false
  return r.rechargeDates.split(',').some((x) => {
    const d = x.slice(0, 10)
    return (!start || d >= start) && (!end || d <= end)
  })
}
/** 「日期:金额,日期:金额」里 start~end（含首尾）的金额合计 */
function sumBetween(list: string | undefined, start: string, end: string): number {
  if (!list) return 0
  let sum = 0
  for (const x of list.split(',')) {
    const d = x.slice(0, 10)
    if ((!start || d >= start) && (!end || d <= end)) sum += Number(x.slice(11)) || 0
  }
  return sum
}
/** 会员在 start~end（含首尾）的成功充值总额；更旧的版本没有金额返回 0 */
const rechargeSumBetween = (r: RecallRow, start: string, end: string) => sumBetween(r.rechargeDates, start, end)
/** 填了日期的细分行（充值日期 / 首充日期）：档位的累计充值、累计提现、充提差、盈余率都只算这几天 */
const isDatedRule = (d: DayRule) => (d.kind === 'date' || d.kind === 'firstDeposit') && (!!d.dateStart || !!d.dateEnd)
function scopedRow<T extends RecallRow>(r: T, d: DayRule | null): T {
  if (!d || !isDatedRule(d)) return r
  const totalRecharge = Number(rechargeSumBetween(r, d.dateStart, d.dateEnd).toFixed(2))
  const totalWithdraw = Number(sumBetween(r.withdrawDates, d.dateStart, d.dateEnd).toFixed(2))
  const netDiff = Number((totalRecharge - totalWithdraw).toFixed(2))
  return { ...r, totalRecharge, totalWithdraw, netDiff, surplusRate: totalRecharge > 0 ? netDiff / totalRecharge : 0 }
}
/** 会员的首充日期在 start~end（含首尾，空 = 不限） */
function firstDepositBetween(r: RecallRow, start: string, end: string): boolean {
  const d = (r.firstRechargeTime || '').slice(0, 10)
  return !!d && (!start || d >= start) && (!end || d <= end)
}
function dayRuleHit(r: RecallRow, d: DayRule, days: number | null): boolean {
  if (d.kind === 'date') return (!!d.dateStart || !!d.dateEnd) && rechargedBetween(r, d.dateStart, d.dateEnd)
  if (d.kind === 'firstDeposit') return (!!d.dateStart || !!d.dateEnd) && firstDepositBetween(r, d.dateStart, d.dateEnd)
  return days !== null && inDayRange(days, d.daysMin, d.daysMax)
}
/** 按充值日期菜单的充值日期 / 首充日期行：赠送金额 = 基数 × 百分比，不按金额范围 */
const usesRechargePct = (d: DayRule) => mode.value === 'recharge' && (d.kind === 'date' || d.kind === 'firstDeposit')
/** 百分比的基数：充值日期行 = 这几天充值总额，首充日期行 = 首充金额 */
function pctBase(r: RecallRow, d: DayRule): number {
  return d.kind === 'firstDeposit' ? Number(r.firstRechargeAmount) || 0 : rechargeSumBetween(r, d.dateStart, d.dateEnd)
}
/** 细分行的赠送金额：充值日期 / 首充日期行按百分比算成固定金额，其他按金额范围；没填 = null */
function dayRuleAmount(r: RecallRow, d: DayRule): [number, number] | null {
  if (!usesRechargePct(d)) return amountRange(d.amountMin, d.amountMax)
  const pct = amountRange(d.rechargePct, d.rechargePctMax ?? '')
  if (!pct) return null
  const base = pctBase(r, d)
  return [(base * pct[0]) / 100, (base * pct[1]) / 100]
}
function pctRangeText(d: DayRule): string {
  const r = amountRange(d.rechargePct, d.rechargePctMax ?? '')
  if (!r) return ''
  return r[0] === r[1] ? `${r[0]}%` : `${r[0]}~${r[1]}%`
}

function resolveTier(userId: string): Resolved | null {
  for (let i = 0; i < plan.value.tiers.length; i++) {
    const t = plan.value.tiers[i]
    // 不符合这一档的筛选条件（这一档没查到这个会员）
    const r = tierRows.value[i]?.get(userId)
    if (!r) continue
    const days = userDays(r, t)
    const basisOk = (row: RecallRow) => {
      const v = basisValue(row, t)
      return !Number.isNaN(v) && inRange(v, t.min, t.max)
    }
    if (t.dayRules.length > 0) {
      // 有日期的细分行：累计充值 / 充提差按这一行的日期算，再看在不在档位范围里
      const j = t.dayRules.findIndex((d) => dayRuleHit(r, d, days) && basisOk(scopedRow(r, d)) && dayRuleAmount(r, d) !== null)
      if (j < 0) continue
      return { tierIdx: i, dayIdx: j, amount: dayRuleAmount(r, t.dayRules[j]), row: r }
    }
    if (!basisOk(r)) continue
    const amount = amountRange(t.amountMin, t.amountMax)
    if (amount !== null || toNum(t.percent) !== null || toNum(t.floor) !== null) {
      return { tierIdx: i, dayIdx: -1, amount, row: r }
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
 * 基础金额（不含随机加的部分）：抽到的赠送金额 + 充提差 × 比例，不足下限按下限；
 * 封顶时先扣掉随机加的最多值（封顶 - 随机最大），保证加上随机后也不超过封顶
 */
function calcBonus(r: RecallRow, t: Tier, amount: number): number {
  let bonus = amount
  const pct = toNum(t.percent)
  // 比例按充提差算，会员赢钱（充提差 ≤ 0）时比例部分为 0；按最后充值日总额分档的按那天充值总额算
  const pctBaseAmount = t.basis === 'lastDayRecharge' ? r.lastDayRecharge ?? 0 : r.netDiff
  if (pct !== null && pctBaseAmount > 0) bonus += (pctBaseAmount * pct) / 100
  const floor = toNum(t.floor)
  if (floor !== null && bonus < floor) bonus = floor
  const cap = toNum(t.cap)
  const capBase = cap === null ? null : Math.max(0, cap - (randRange(t)?.[1] ?? 0))
  if (capBase !== null && bonus > capBase) bonus = capBase
  const step = plan.value.roundTo > 0 ? plan.value.roundTo : 1
  return Math.max(0, Math.floor(bonus / step) * step)
}

/** 有效的盈余率分段：区间夹到 -100~100、概率 > 0 */
function biasSegs(t: Tier): { from: number; to: number; weight: number }[] {
  return (t.bias || [])
    .map((b) => {
      let from = Math.min(100, Math.max(-100, toNum(b.from) ?? -100))
      let to = Math.min(100, Math.max(-100, toNum(b.to) ?? 100))
      if (from > to) [from, to] = [to, from]
      return { from, to, weight: toNum(b.weight) ?? 0 }
    })
    .filter((b) => b.weight > 0)
}

/**
 * 按盈余率分布抽金额在范围里的位置（0 = 最少，1 = 最多）：先按概率抽一段，再在段里均匀随机；
 * 没设分布返回 null（调用方按原来的均匀随机）。r1、r2 是两个 32 位随机数
 */
function biasFraction(segs: { from: number; to: number; weight: number }[], r1: number, r2: number): number | null {
  if (segs.length === 0) return null
  const total = segs.reduce((sum, b) => sum + b.weight, 0)
  let x = (r1 / 2 ** 32) * total
  let seg = segs[segs.length - 1]
  for (const b of segs) {
    if (x < b.weight) {
      seg = b
      break
    }
    x -= b.weight
  }
  const rate = seg.from + (r2 / 2 ** 32) * (seg.to - seg.from)
  return (rate + 100) / 200
}

/** 档位列表里的分布说明：-100~0% 占 20 / 0~100% 占 80 */
const biasText = (t: Tier) => {
  const segs = biasSegs(t)
  if (segs.length === 0) return ''
  const total = segs.reduce((sum, b) => sum + b.weight, 0)
  return segs.map((b) => `${b.from}~${b.to}% 占 ${Number(((b.weight / total) * 100).toFixed(1))}%`).join(' / ')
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

type MatchedRow = RecallRow & {
  tierIdx: number
  dayIdx: number
  amount: [number, number] | null
  /** 命中的是充值日期 / 首充日期行（按 %）时：算百分比的基数（那几天充值总额 / 首充金额），其他 = null */
  rangeSum: number | null
  /** 命中有日期的细分行时，累计充值 / 累计提现 / 充提差 / 盈余率只算这段日期（如 12-04~12-04），否则空 */
  scopeText: string
}

/** 命中档位后的全部会员（抽次数、抽金额前） */
const matchedRows = computed<MatchedRow[]>(() =>
  rows.value.map((u) => {
    const res = resolveTier(u.userId)
    const r = res?.row ?? u
    const d = res && res.dayIdx >= 0 ? plan.value.tiers[res.tierIdx].dayRules[res.dayIdx] : null
    return {
      ...scopedRow(r, d),
      scopeText: d && isDatedRule(d) ? `${d.dateStart.slice(5) || '不限'}~${d.dateEnd.slice(5) || '不限'}` : '',
      tierIdx: res?.tierIdx ?? -1,
      dayIdx: res?.dayIdx ?? -1,
      amount: res?.amount ?? null,
      rangeSum: d && usesRechargePct(d) ? Number(pctBase(r, d).toFixed(2)) : null,
    }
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

type ListRow = MatchedRow & {
  bonus: number
  times: number
  seq: number
  rowKey: string
  ruleId: string
  /** 命中档次每一阶的占比 */
  ruleRatios: number[] | null
  /** 设了占比范围但没有档次落在范围内（档次留空） */
  ruleMiss: boolean
}

/**
 * 名单：一个会员抽到几次就展开成几条；每条各自随机赠送金额，再按占比范围自动匹配超级加倍档次
 * （同一种子结果不变，保存这一档 / 重新随机时重抽）
 */
/** 按充值日期菜单：会员是档位筛出来的，只列命中的 */
const onlyHit = computed(() => mode.value === 'recharge' || plan.value.onlyHit)
/** 按充值日期菜单：固定档次（后台里还在的才用） */
const fixedRuleId = computed(() => {
  const id = plan.value.fixedRuleId
  return mode.value === 'recharge' && id && ruleById.value.has(id) ? id : ''
})

const computedRows = computed(() => {
  const seed = plan.value.seed
  const fixedMode = mode.value === 'recharge'
  const step = plan.value.roundTo > 0 ? plan.value.roundTo : 1
  const out: ListRow[] = []
  const users = matchedRows.value
    .filter((r) => !onlyHit.value || r.tierIdx >= 0)
    .sort((a, b) => a.tierIdx - b.tierIdx || b.netDiff - a.netDiff)
  for (const r of users) {
    const tier = r.tierIdx >= 0 ? plan.value.tiers[r.tierIdx] : null
    if (!tier) {
      out.push({ ...r, bonus: 0, times: 1, seq: 1, rowKey: `${r.userId}#1`, ruleId: '', ruleRatios: null, ruleMiss: false })
      continue
    }
    const times = drawTimes(tier, seed, r.userId)
    const rr = randRange(tier)
    const ratioLo = toNum(tier.ratioMin)
    const ratioHi = toNum(tier.ratioMax)
    const useRatio = !fixedMode && (ratioLo !== null || ratioHi !== null)
    const segs = biasSegs(tier)
    const userRows: ListRow[] = []
    for (let k = 1; k <= times; k++) {
      const rand = (salt: number) => randKey((seed ^ tier.seed ^ Math.imul(k, salt)) >>> 0, r.userId)
      // 赠送金额在范围里随机：范围够大时按取整单位抽（如取整 100 就抽 100 的倍数）；设了盈余率分布就按分布偏向最少 / 最多
      let amount = 0
      if (r.amount) {
        const [lo, hi] = r.amount
        const a = Math.ceil(lo / step)
        const b = Math.floor(hi / step)
        const [from, to, unit] = a <= b ? [a, b, step] : [Math.round(lo), Math.round(hi), 1]
        const frac = biasFraction(segs, rand(0x27d4eb2d), rand(0x165667b1))
        const idx = frac === null ? rand(0x27d4eb2d) % (to - from + 1) : Math.min(to - from, Math.floor(frac * (to - from + 1)))
        amount = (from + idx) * unit
      }
      // 再随机加一个整数金额
      const extra = rr ? rr[0] + (randKey((seed ^ tier.seed ^ Math.imul(k, 0x85ebca6b) ^ 0x5bd1e995) >>> 0, r.userId) % (rr[1] - rr[0] + 1)) : 0
      const bonus = calcBonus(r, tier, amount) + extra
      // 占比落在范围内的档次里随机命中一个；都不在就留空
      let ruleId = fixedMode ? fixedRuleId.value : ''
      if (useRatio) {
        const eps = 1e-9
        // 每一阶的占比都要在范围内才算命中
        const eligible = candidateRules.value.filter((c) =>
          c.steps.every((t) => {
            const pct = ((bonus * t.mult) / t.recharge) * 100
            return (ratioLo === null || pct >= ratioLo - eps) && (ratioHi === null || pct <= ratioHi + eps)
          })
        )
        if (eligible.length) ruleId = eligible[rand(0x9e3779b9) % eligible.length].id
      }
      userRows.push({
        ...r,
        bonus,
        times,
        seq: k,
        rowKey: `${r.userId}#${k}`,
        ruleId,
        ruleRatios: ruleId ? ruleRatios(ruleId, bonus) : null,
        ruleMiss: useRatio && !ruleId,
      })
    }
    // 只列有赠送的：金额全是 0 又没档次的会员不列
    if (onlyHit.value && userRows.every((x) => x.bonus <= 0 && !x.ruleId)) continue
    out.push(...userRows)
  }
  return out
})

// ===== 配送记录（本机 Tab5）：名单「已送」标记 + 配送弹窗判断送过的 =====
const distSettings = useRecallDistributeSettings(props.siteId)
const sentStats = ref(new Map<string, { count: number; lastTime: string; tags: string[] }>())
const usedTags = ref<string[]>([])
const statsError = ref('')
async function loadSentStats() {
  const s = distSettings.value
  try {
    const res = await fetchRecordStats({
      ...rangeToTs(s),
      tag: s.onlyThisTag && String(s.tag).trim() ? String(s.tag).trim() : null,
    })
    sentStats.value = new Map(res.stats.map((x) => [x.account, x]))
    usedTags.value = res.tags
    statsError.value = ''
  } catch (err: any) {
    statsError.value = err?.message || String(err)
  }
}
// 先补写之前没写进数据库的配送记录，再读
void flushPendingRecords(props.siteId).finally(() => loadSentStats())
const sentHeadTitle = computed(() => {
  const s = distSettings.value
  return `${s.rangeStart || '不限'} ~ ${s.rangeEnd || '不限'} 内配送过的次数${s.onlyThisTag && s.tag ? `（只算标识「${s.tag}」）` : '（所有标识）'}，在「立即配送」弹窗里改`
})
const sentText = (account: string) => {
  const x = sentStats.value.get(account)
  return x ? `${x.count} 次` : ''
}
const sentTitle = (account: string) => {
  const x = sentStats.value.get(account)
  return x ? `最近 ${x.lastTime}；标识：${x.tags.join('、') || '-'}` : ''
}

/** 立即配送用：名单每一条的账号、金额、档次 */
const distributeRows = computed(() =>
  computedRows.value.map((r) => ({ rowKey: r.rowKey, userId: r.userId, account: r.account, amount: r.bonus, ruleId: r.ruleId }))
)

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
  // 新档位的筛选条件沿用上一档的
  if (i < 0 && plan.value.tiers.length > 0) draft.value.filter = { ...plan.value.tiers[plan.value.tiers.length - 1].filter }
  if (i < 0) draft.value.dayRules = [{ ...emptyDayRule(), kind: mode.value === 'recharge' ? 'date' : 'days' }]
  editingIdx.value = i
}
function addBiasSeg() {
  if (!draft.value.bias) draft.value.bias = []
  draft.value.bias.push(emptyBiasSeg())
}
function closeTierDialog() {
  editingIdx.value = null
}
function saveTier() {
  const t: Tier = JSON.parse(JSON.stringify(draft.value))
  t.bias = (t.bias || []).filter((b) => b.from || b.to || b.weight)
  t.dayRules = t.dayRules.filter((d) =>
    d.kind === 'date' || d.kind === 'firstDeposit'
      ? d.dateStart || d.dateEnd || d.amountMin || d.amountMax || d.rechargePct || d.rechargePctMax
      : d.daysMin || d.daysMax || d.amountMin || d.amountMax
  )
  // 保存后这一档的会员赠送次数重新抽
  t.seed = newSeed()
  if (editingIdx.value !== null && editingIdx.value >= 0) plan.value.tiers.splice(editingIdx.value, 1, t)
  else plan.value.tiers.push(t)
  closeTierDialog()
  // 会员按档位里的条件筛：保存后按新条件重新查，名单马上出来
  void query()
}
function removeTier(i: number) {
  plan.value.tiers.splice(i, 1)
  // 查过的会员跟着档位走，不用重查
  if (tierRows.value.length > i) tierRows.value.splice(i, 1)
  if (plan.value.tiers.length === 0) clearRows()
}
function moveTier(i: number, delta: number) {
  const j = i + delta
  if (j < 0 || j >= plan.value.tiers.length) return
  const list = plan.value.tiers
  ;[list[i], list[j]] = [list[j], list[i]]
  const tr = tierRows.value
  if (tr.length > Math.max(i, j)) [tr[i], tr[j]] = [tr[j], tr[i]]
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
const amountRangeText = (min: string, max: string) => {
  const r = amountRange(min, max)
  if (!r) return '-'
  return r[0] === r[1] ? formatNumberWithCommas(r[0]) : `${formatNumberWithCommas(r[0])} ~ ${formatNumberWithCommas(r[1])}`
}
const dayRuleAmountText = (d: DayRule) =>
  usesRechargePct(d) ? (pctRangeText(d) ? `${d.kind === 'firstDeposit' ? '首充金额' : '充值总额'} × ${pctRangeText(d)}` : '-') : amountRangeText(d.amountMin, d.amountMax)
const ratioRangeText = (t: Tier) => {
  const a = toNum(t.ratioMin)
  const b = toNum(t.ratioMax)
  if (a === null && b === null) return ''
  if (a !== null && b !== null) return `${a}% ~ ${b}%`
  return a !== null ? `≥ ${a}%` : `≤ ${b}%`
}
const timesText = (t: Tier) =>
  !t.timesMin && !t.timesMax ? '1 次' : t.timesMin && t.timesMax && t.timesMin !== t.timesMax ? `${t.timesMin}~${t.timesMax} 次` : `${t.timesMin || t.timesMax} 次`
function resetPlan() {
  plan.value = defaultPlan()
  clearRows()
}
/** 细分行的条件文字：1~3天 / 12-01~12-02 充值 */
const dayRuleText = (d: DayRule) =>
  d.kind === 'date' || d.kind === 'firstDeposit'
    ? `${d.dateStart ? d.dateStart.slice(5) : '不限'}~${d.dateEnd ? d.dateEnd.slice(5) : '不限'} ${d.kind === 'date' ? '有充值' : '首充'}`
    : rangeText(d.daysMin, d.daysMax, '天')
const tierText = (idx: number, dayIdx = -1, ruleId = '') => {
  if (idx < 0) return '-'
  const t = plan.value.tiers[idx]
  const d = dayIdx >= 0 ? t.dayRules[dayIdx] : null
  const parts = [`第 ${idx + 1} 档`]
  if (d) parts.push(dayRuleText(d))
  const rn = ruleName(ruleId)
  if (rn) parts.push(rn)
  return parts.join(' · ')
}

const fmtRate = (r: number) => `${(r * 100).toFixed(2)}%`
const SCOPE_TH = '命中有日期的细分行（充值日期 / 首充日期）的会员只算那几天，斜体加虚线显示；其他是历史累计'
const scopeTitle = (r: MatchedRow) => (r.scopeText ? `只算 ${r.scopeText} 这几天（命中的细分行的日期）` : '历史累计（会员列表）')
/** 各阶占比，如 6.00% / 11.00% / 9.00% / 8.00% */
const ratiosText = (list: number[] | null) => (list ? list.map(fmtRate).join(' / ') : '')
const fmtDays = (d: number | null) => (d === null ? '-' : `${d} 天`)

function copyColumn(key: 'userId' | 'account') {
  // 和名单 / 导出一致：送几次就出现几行
  void navigator.clipboard.writeText(computedRows.value.map((r) => r[key]).join('\n'))
}

function exportExcel() {
  const list = computedRows.value
  if (list.length === 0) return
  const withRange = mode.value === 'recharge'
  const headers = [
    '会员ID', '账号', '注册渠道', 'VIP', '注册时间', '首充时间', '首充金额', '累计充值', '累计提现', '充提差', '盈余率',
    '余额', '充值笔数', '近两天平均充值', '最后充值日总额', '最后充值时间', '未充值天数', '最后登录时间', '未登录天数', '命中档位', '档次ID', '档次名称', '档次占比', '第几次', ...(withRange ? ['区间充值 / 首充'] : []), '赠送金额',
  ]
  const title: ExcelCellItem[] = [
    {
      value: `活动赠送名单（${props.siteId}）　｜　${queriedText.value}　｜　${list.length} 条（${userCount.value} 人），赠送合计 ${formatNumberWithCommas(totalBonus.value)}`,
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
    r.recentAvgRecharge,
    r.lastDayRecharge ?? '-',
    r.lastRechargeFromFirst ? `${r.lastRechargeTime}（早于本地记录）` : r.lastRechargeTime,
    r.noRechargeDays,
    r.lastLoginTime || '-',
    r.noLoginDays ?? '-',
    r.tierIdx >= 0 ? `${tierText(r.tierIdx, r.dayIdx)}（${basisMeta(plan.value.tiers[r.tierIdx]).label} ${tierLabel(plan.value.tiers[r.tierIdx])}）` : '未命中',
    r.ruleId || '',
    ruleName(r.ruleId),
    ratiosText(r.ruleRatios),
    `${r.seq}/${r.times}`,
    ...(withRange ? [r.rangeSum ?? '-'] : []),
    { value: r.bonus, customStyleIdx: 22 } as ExcelCellItem,
  ])
  const widths = [12, 16, 16, 6, 20, 20, 12, 14, 14, 14, 10, 12, 9, 14, 30, 10, 20, 10, 22, 8, 36, 10, 8, ...(withRange ? [14] : []), 12]
  const last = String.fromCharCode(64 + headers.length)
  const xml = buildWorksheetXml([title, head, ...dataRows], widths, 1, [`A1:${last}1`], 22, 2)
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '活动赠送名单', xml }], `活动赠送名单_${props.siteId}_${stamp}.xlsx`)
}
</script>

<template>
  <div class="recall-wrap">
    <div class="mode-tabs">
      <button class="mode-tab" :class="{ active: mode === 'recall' }" @click="switchMode('recall')">🔥 召回</button>
      <button class="mode-tab" :class="{ active: mode === 'recharge' }" @click="switchMode('recharge')">📅 按充值日期</button>
      <button class="mode-tab" :class="{ active: mode === 'import' }" @click="switchMode('import')">📥 导入配送</button>
      <span class="text-muted text-xs">
        {{
          mode === 'recall'
            ? '按距今未充值 / 未登录天数筛回归会员'
            : mode === 'recharge'
              ? `近 ${RECHARGE_LOOKBACK_DAYS} 天有充值的会员，在档位里选哪几天充值的送多少`
              : '导入表格名单，按表格里的彩金送，档次全部一样'
        }}；各菜单的设置分开保存
      </span>
    </div>
    <Tab6GiftImport
      v-if="mode === 'import'"
      :site-id="siteId"
      :rules="rules"
      :rule-name="ruleName"
      :rule-title="ruleTitleById"
      :sent-stats="sentStats"
      :used-tags="usedTags"
      :stats-error="statsError"
      :reload-stats="loadSentStats"
    />
    <template v-else>
    <!-- 查询状态：会员按每个档位里的筛选条件查，进来不自动查 -->
    <div class="mode-status">
      <template v-if="error"><span class="text-red">⚠️ {{ error }}</span></template>
      <template v-else-if="isLoading">正在按档位条件查会员...</template>
      <template v-else-if="plan.tiers.length === 0">先「＋ 加档位」，在档位弹窗里填筛选条件，保存后按条件查会员</template>
      <template v-else-if="queriedText">
        符合档位条件的会员 <b class="highlight-blue">{{ formatNumberWithCommas(rows.length) }}</b> 人（只看首充过的会员；{{ queriedText }}）
        <span v-if="truncated" class="text-red">，人数太多只取了前面一部分，请收紧条件</span>
      </template>
      <template v-else>还没查询：保存 / 编辑档位后会按档位条件查，或点右边「查询」</template>
      <button class="btn-mini" :disabled="isLoading || plan.tiers.length === 0" @click="query">{{ isLoading ? '查询中...' : '🔍 查询' }}</button>
    </div>

    <!-- ② 赠送方案 -->
    <div class="panel-card">
      <div class="panel-header">
        <span>① 赠送金额方案</span>
        <div class="header-tools">
          <span class="tool-label">金额取整到</span>
          <select v-model.number="plan.roundTo" class="select-input">
            <option :value="1">1</option>
            <option :value="100">100</option>
            <option :value="1000">1,000</option>
            <option :value="10000">10,000</option>
          </select>
          <label v-if="mode === 'recall'" class="tool-label check"><input v-model="plan.onlyHit" type="checkbox" /> 只列出有赠送的会员</label>
          <button class="btn-mini" title="重新随机抽每个会员的赠送次数" @click="reroll">🎲 重新随机</button>
          <button class="btn-mini" @click="resetPlan">重置</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table tier-table">
          <thead>
            <tr>
              <th>档位</th>
              <th>分档条件</th>
              <th>天数 / 日期细分 → 赠送金额</th>
              <th>赠送次数</th>
              <th>额外：比例 / 下限 / 封顶 / 随机加</th>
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
              <td class="mono">
                {{ basisMeta(t).label }} {{ rangeText(t.min, t.max, basisMeta(t).unit) }}
                <div class="text-muted text-xs">{{ filterText(t.filter) }}</div>
              </td>
              <td>
                <template v-if="t.dayRules.length > 0">
                  <div v-for="(d, j) in t.dayRules" :key="j" class="day-line">
                    <span class="mono day-range">{{ dayRuleText(d) }}</span>
                    <b class="mono">→ {{ dayRuleAmountText(d) }}</b>
                  </div>
                </template>
                <div v-else class="day-line">
                  <span class="text-muted">不分天数</span>
                  <b class="mono">→ {{ amountRangeText(t.amountMin, t.amountMax) }}</b>
                </div>
              </td>
              <td class="mono">{{ timesText(t) }}</td>
              <td class="mono">
                {{ t.percent ? `+${t.percent}%${t.basis === 'lastDayRecharge' ? '（最后充值日总额）' : ''}` : '-' }} / {{ t.floor ? amountText(t.floor) : '-' }} /
                {{ t.cap ? amountText(t.cap) : '不封顶' }} / {{ t.randMin || t.randMax ? `+${t.randMin || 0}~${t.randMax || t.randMin}` : '-' }}
                <div class="text-muted text-xs">档次占比 {{ ratioRangeText(t) || '不分配档次' }}</div>
                <div v-if="biasText(t)" class="text-muted text-xs">盈余率 {{ biasText(t) }}</div>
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
          从上往下命中第一个满足的档位（下限 ≤ 值 &lt; 上限，空 = 不限）；档位里按未充值 / 未登录天数细分，如 1~1 天、2~3 天、4~7 天各送什么（天数两头都算）。
          赠送次数 1~2 = 每个会员随机送 1 或 2 次，名单出现对应条数，点「重新随机」重抽；盈余率 = 充提差 ÷ 累计充值。方案自动保存在这台电脑。
        </span>
      </div>
      <div v-if="mode === 'recharge'" class="tier-actions rules-bar">
        <span class="tool-label">全部会员送的超级加倍档次</span>
        <select v-model="plan.fixedRuleId" class="select-input fixed-rule">
          <option value="">不分配档次</option>
          <option v-for="r in rules.filter((x) => x.status === 1 || String(x.id) === plan.fixedRuleId)" :key="r.id" :value="String(r.id)" :title="ruleTitle(r)">
            {{ r.id }} {{ r.name }}{{ r.status === 1 ? '' : '（已停用）' }}
          </option>
        </select>
        <span v-if="plan.fixedRuleId && !fixedRuleId" class="text-red text-xs">⚠️ 选的档次在后台已经没有了，请重新选</span>
        <span v-else class="text-muted text-xs">命中档位的会员都用这个档次，不按占比匹配</span>
      </div>
      <div class="tier-actions rules-bar">
        <span class="text-xs">
          超级加倍档次 {{ rules.length }} 个（启用且有阶梯、参与自动匹配的 {{ candidateRules.length }} 个），{{ rulesLoading ? '正在从后台同步...' : `上次同步 ${rulesSyncedText}` }}
        </span>
        <button class="btn-mini" :disabled="rulesLoading" @click="loadRules(true)">🔄 刷新档次</button>
        <button class="btn-mini" @click="showImport = true">📤 导入档次到后台</button>
        <span v-if="rulesError" class="text-red text-xs">⚠️ {{ rulesError }}</span>
      </div>
    </div>

    <Tab6SuperDoubleImport
      v-if="showImport"
      :site-id="siteId"
      :existing-names="ruleNameList"
      :refresh-rules="() => loadRules(true)"
      @close="showImport = false"
    />

    <Tab6RecallDistribute
      v-if="showDistribute"
      :site-id="siteId"
      :rows="distributeRows"
      :rule-name="ruleName"
      :sent-stats="sentStats"
      :used-tags="usedTags"
      :stats-error="statsError"
      :reload-stats="loadSentStats"
      :source="mode === 'recharge' ? 'recharge' : 'recall'"
      @close="showDistribute = false"
    />

    <!-- 档位弹窗 -->
    <div v-if="showTierDialog" class="modal-mask" @click.self="closeTierDialog">
      <div class="modal-panel">
        <div class="modal-header">
          <span>{{ editingIdx !== null && editingIdx >= 0 ? `编辑第 ${editingIdx + 1} 档` : '添加档位' }}</span>
          <button class="modal-close" @click="closeTierDialog">×</button>
        </div>
        <div class="modal-body">
          <div class="form-section">
            <div class="form-section-title">
              筛选会员
              <span class="text-muted text-xs">（只看首充过的会员；保存后按这里的条件去查，每档可以不一样）</span>
            </div>
            <div class="cond-grid">
              <div v-if="mode === 'recall'" class="cond">
                <select v-model="draft.filter.dateType" class="select-input">
                  <option value="firstRecharge">首充日期</option>
                  <option value="register">注册日期</option>
                </select>
                <input v-model="draft.filter.startDate" type="date" class="date-input" />
                <span class="cond-sep">~</span>
                <input v-model="draft.filter.endDate" type="date" class="date-input" />
                <button v-if="draft.filter.startDate || draft.filter.endDate" class="btn-mini" @click="draft.filter.startDate = ''; draft.filter.endDate = ''">不限</button>
              </div>
              <div class="cond">
                <template v-if="mode === 'recall'">
                  <select v-model="draft.filter.inactiveType" class="select-input">
                    <option value="recharge">距今未充值</option>
                    <option value="login">距今未登录</option>
                  </select>
                  <input v-model="draft.filter.minDays" class="num-input" placeholder="不限" />
                  <span class="cond-sep">~</span>
                  <input v-model="draft.filter.maxDays" class="num-input" placeholder="不限" />
                  <span class="cond-unit">天</span>
                </template>
                <span v-else class="cond-label">未充值天数（细分用）</span>
                <select
                  v-model="draft.filter.dayMode"
                  class="select-input"
                  title="满24小时：最后时间到现在每满 24 小时算 1 天；按日历：按日期相差几天（UTC+7），昨天的今天就算 1 天"
                >
                  <option value="hours">满24小时算1天</option>
                  <option value="calendar">按日历算</option>
                </select>
              </div>
              <label v-if="mode === 'recall'" class="cond">
                <span class="cond-label">累计充值 ≥</span>
                <input v-model="draft.filter.minTotalRecharge" class="num-input wide" placeholder="不限" />
              </label>
            </div>
          </div>

          <div class="form-row">
            <select v-model="draft.basis" class="select-input">
              <option v-for="b in BASIS_OPTIONS" :key="b.value" :value="b.value">{{ b.value === 'days' ? daysLabelOf(draft) : b.label }}</option>
            </select>
            <input v-model="draft.min" class="num-input wide" placeholder="不限" />
            <span class="cond-sep">≤ 值 &lt;</span>
            <input v-model="draft.max" class="num-input wide" placeholder="不限" />
            <span class="cond-unit">{{ basisMeta(draft).unit }}</span>
            <span class="text-muted text-xs">
              都空 = 所有会员<template v-if="draft.basis === 'avgRecharge'">；近两天平均充值 = 最后一次充值那天和前一天的成功充值 ÷ 笔数</template
              ><template v-else-if="draft.basis === 'lastDayRecharge'">；最后充值日总额 = 最后一次充值那天（按日历，UTC+7）的成功充值合计，下面「额外 %」按它算</template>
            </span>
          </div>

          <div class="form-section">
            <div class="form-section-title">
              细分条件
              <span class="text-muted text-xs">
                （天数含两头；日期含首尾、UTC+7，只看近 120 天，上面的累计充值 / 充提差也只算这几天<template v-if="mode === 'recharge'">；% 可填范围随机，如 4~5</template>。从上往下命中第一行）
              </span>
            </div>
            <table class="data-table day-table">
              <thead>
                <tr>
                  <th>条件</th>
                  <th>{{ mode === 'recharge' ? '赠送金额（充值日期行按充值总额 %，首充日期行按首充金额 %）' : '赠送金额范围' }}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(d, j) in draft.dayRules" :key="j">
                  <td class="times-cell">
                    <select v-model="d.kind" class="select-input">
                      <option value="days">{{ daysLabelOf(draft) }}</option>
                      <option value="date">充值日期</option>
                      <option v-if="mode === 'recharge' || d.kind === 'firstDeposit'" value="firstDeposit">首充日期</option>
                    </select>
                    <template v-if="d.kind === 'date' || d.kind === 'firstDeposit'">
                      <input v-model="d.dateStart" type="date" class="date-input" />
                      <span class="cond-sep">~</span>
                      <input v-model="d.dateEnd" type="date" class="date-input" />
                    </template>
                    <template v-else>
                      <input v-model="d.daysMin" class="num-input short" placeholder="不限" />
                      <span class="cond-sep">~</span>
                      <input v-model="d.daysMax" class="num-input short" placeholder="不限" />
                      <span class="cond-unit">天</span>
                    </template>
                  </td>
                  <td v-if="usesRechargePct(d)" class="times-cell">
                    <span class="cond-unit">{{ d.kind === 'firstDeposit' ? '首充金额' : '这几天充值总额' }} ×</span>
                    <input v-model="d.rechargePct" class="num-input short" placeholder="最少" />
                    <span class="cond-sep">~</span>
                    <input v-model="d.rechargePctMax" class="num-input short" placeholder="最多" />
                    <span class="cond-unit">%</span>
                  </td>
                  <td v-else class="times-cell">
                    <input v-model="d.amountMin" class="num-input wide" placeholder="最少" />
                    <span class="cond-sep">~</span>
                    <input v-model="d.amountMax" class="num-input wide" placeholder="最多" />
                  </td>
                  <td><button class="btn-mini" @click="draft.dayRules.splice(j, 1)">删除</button></td>
                </tr>
                <tr v-if="draft.dayRules.length === 0">
                  <td colspan="3" class="empty-cell">不分天数：用下面的「不分天数时」设置</td>
                </tr>
              </tbody>
            </table>
            <button class="btn-mini add-day" @click="draft.dayRules.push(emptyDayRule())">＋ 加一行</button>
          </div>

          <div v-if="draft.dayRules.length === 0" class="form-row">
            <span class="form-label">不分天数时</span>
            <input v-model="draft.amountMin" class="num-input wide" placeholder="最少" />
            <span class="cond-sep">~</span>
            <input v-model="draft.amountMax" class="num-input wide" placeholder="最多" />
            <span class="text-muted text-xs">赠送金额范围</span>
          </div>

          <div class="form-section">
            <div class="form-section-title">
              盈余率分布
              <span class="text-muted text-xs">
                （赠送金额在范围里抽到的位置：-100% = 靠近最少，0 = 中间，100% = 靠近最多。先按概率抽中一段，再在这段里随机；
                概率按比例换算，不用凑满 100；不填 = 整个范围平均随机）
              </span>
            </div>
            <table v-if="draft.bias && draft.bias.length" class="data-table day-table">
              <thead>
                <tr>
                  <th>盈余率区间</th>
                  <th>概率</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(b, j) in draft.bias" :key="j">
                  <td class="times-cell">
                    <input v-model="b.from" class="num-input short" placeholder="-100" />
                    <span class="cond-sep">~</span>
                    <input v-model="b.to" class="num-input short" placeholder="100" />
                    <span class="cond-unit">%</span>
                  </td>
                  <td class="times-cell">
                    <input v-model="b.weight" class="num-input short" placeholder="0" />
                    <span class="cond-unit">%</span>
                  </td>
                  <td><button class="btn-mini" @click="draft.bias.splice(j, 1)">删除</button></td>
                </tr>
              </tbody>
            </table>
            <div class="add-day bias-actions">
              <button class="btn-mini" @click="addBiasSeg">＋ 加一段</button>
              <button
                class="btn-mini"
                title="-100%~0 占 20%，0~100% 占 80%"
                @click="draft.bias = [{ from: '-100', to: '0', weight: '20' }, { from: '0', to: '100', weight: '80' }]"
              >
                偏向最多
              </button>
              <button
                class="btn-mini"
                title="-100%~0 占 80%，0~100% 占 20%"
                @click="draft.bias = [{ from: '-100', to: '0', weight: '80' }, { from: '0', to: '100', weight: '20' }]"
              >
                偏向最少
              </button>
              <span v-if="draft.bias && draft.bias.length" class="text-muted text-xs">{{ biasText(draft) || '概率都是 0，按平均随机' }}</span>
            </div>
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
            <span class="cond-unit">+ {{ draft.basis === 'lastDayRecharge' ? '最后充值日总额' : '充提差' }} ×</span>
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

          <div v-if="mode === 'recall'" class="form-row">
            <span class="form-label">档次占比范围</span>
            <input v-model="draft.ratioMin" class="num-input short" placeholder="不限" />
            <span class="cond-sep">~</span>
            <input v-model="draft.ratioMax" class="num-input short" placeholder="不限" />
            <span class="cond-unit">%</span>
            <span class="text-muted text-xs">
              赠送金额在范围里随机，每条算一遍：每一阶占比 = 赠送金额 × 这一阶倍数 ÷ 这一阶充值金额；
              每一阶占比都在范围内的超级加倍档次随机命中一个，都不满足就留空；两个都空 = 不分配档次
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
          ② 赠送名单：<b class="highlight-blue">{{ formatNumberWithCommas(computedRows.length) }}</b> 条（{{ formatNumberWithCommas(userCount) }} 人），
          赠送合计 <b class="text-emerald">{{ formatNumberWithCommas(totalBonus) }}</b>
        </span>
        <div class="header-tools">
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="copyColumn('userId')">复制会员ID</button>
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="copyColumn('account')">复制账号</button>
          <button class="btn-mini" :disabled="computedRows.length === 0" @click="exportExcel">📥 导出名单</button>
          <button class="btn-mini btn-primary" :disabled="computedRows.length === 0" @click="showDistribute = true">🚀 立即配送</button>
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
              <th class="text-right" :title="SCOPE_TH">累计充值</th>
              <th class="text-right" :title="SCOPE_TH">累计提现</th>
              <th class="text-right" :title="SCOPE_TH">充提差</th>
              <th class="text-right" :title="SCOPE_TH">盈余率</th>
              <th class="text-right">余额</th>
              <th class="text-right">近两天均充</th>
              <th class="text-right" title="最后一次充值那天（按日历，UTC+7）的成功充值合计">最后充值日总额</th>
              <th>最后充值</th>
              <th class="text-right">未充值</th>
              <th>最后登录</th>
              <th class="text-right">未登录</th>
              <th>档位</th>
              <th class="text-right">第几次</th>
              <th>档次ID</th>
              <th>档次名称</th>
              <th class="text-right">档次占比</th>
              <th v-if="mode === 'recharge'" class="text-right" title="命中充值日期行 = 那几天的成功充值总额；命中首充日期行 = 首充金额。赠送金额按它的百分比算">区间充值 / 首充</th>
              <th class="text-right">赠送金额</th>
              <th class="text-right" :title="sentHeadTitle">已送</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isLoading">
              <td colspan="24" class="empty-cell">查询中...</td>
            </tr>
            <tr v-else-if="computedRows.length === 0">
              <td colspan="24" class="empty-cell">
                {{ rows.length > 0 ? '没有会员命中赠送档位，请检查方案' : '没有符合条件的会员' }}
              </td>
            </tr>
            <template v-else>
              <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="24"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.rowKey" :style="{ height: `${LIST_ROW_HEIGHT}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td class="mono">{{ r.userId }}</td>
                <td>{{ r.account }}</td>
                <td>{{ r.registerChannel || '-' }}</td>
                <td class="text-right mono">{{ r.vipLevel }}</td>
                <td class="text-right mono" :class="{ 'range-scoped': r.scopeText }" :title="scopeTitle(r)">{{ formatNumberWithCommas(r.totalRecharge) }}</td>
                <td class="text-right mono" :class="{ 'range-scoped': r.scopeText }" :title="scopeTitle(r)">{{ formatNumberWithCommas(r.totalWithdraw) }}</td>
                <td class="text-right mono" :class="[r.netDiff >= 0 ? 'text-emerald' : 'text-red', { 'range-scoped': r.scopeText }]" :title="scopeTitle(r)">
                  {{ formatNumberWithCommas(r.netDiff) }}
                </td>
                <td class="text-right mono" :class="{ 'range-scoped': r.scopeText }" :title="scopeTitle(r)">{{ fmtRate(r.surplusRate) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.balance) }}</td>
                <td
                  class="text-right mono"
                  :title="r.lastRechargeFromFirst ? '本地没有充值记录，用首充金额' : `最后充值那天和前一天共 ${r.recentRechargeCount} 笔`"
                >
                  {{ r.recentAvgRecharge === undefined ? "-" : formatNumberWithCommas(r.recentAvgRecharge) }}
                </td>
                <td class="text-right mono">{{ r.lastDayRecharge === undefined ? '-' : formatNumberWithCommas(r.lastDayRecharge) }}</td>
                <td class="mono" :title="r.lastRechargeFromFirst ? '本地没有这个会员的充值记录（早于同步起点），按首充时间算' : ''">
                  {{ r.lastRechargeTime }}<span v-if="r.lastRechargeFromFirst" class="text-muted">*</span>
                </td>
                <td class="text-right mono">{{ fmtDays(r.noRechargeDays) }}</td>
                <td class="mono">{{ r.lastLoginTime || '-' }}</td>
                <td class="text-right mono">{{ fmtDays(r.noLoginDays) }}</td>
                <td :title="tierText(r.tierIdx, r.dayIdx)">{{ tierText(r.tierIdx, r.dayIdx) }}</td>
                <td class="text-right mono">{{ r.seq }}/{{ r.times }}</td>
                <td class="mono">{{ r.ruleId || '-' }}</td>
                <td :title="r.ruleId ? ruleTitleById(r.ruleId) : ''">{{ ruleName(r.ruleId) || (r.ruleMiss ? '（没有档次在占比范围内，留空）' : '-') }}</td>
                <td class="text-right mono" :title="ratiosText(r.ruleRatios)">{{ ratiosText(r.ruleRatios) || '-' }}</td>
                <td v-if="mode === 'recharge'" class="text-right mono">{{ r.rangeSum === null ? '-' : formatNumberWithCommas(r.rangeSum) }}</td>
                <td class="text-right mono font-bold text-emerald">{{ formatNumberWithCommas(r.bonus) }}</td>
                <td class="text-right" :title="sentTitle(r.account)">
                  <span v-if="sentText(r.account)" class="sent-badge">✔ {{ sentText(r.account) }}</span>
                </td>
              </tr>
              <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="24"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
      <div class="panel-note">
        最后充值带 * 的：本地没有该会员的充值记录（早于同步起点），按首充时间算，实际未充值天数可能更短。按档位、充提差从高到低排。
      </div>
    </div>
    </template>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.recall-wrap {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.mode-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mode-status {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  background: #ffffff;
  font-size: 12.5px;
  color: #334155;
}

.fixed-rule {
  max-width: 360px;
}

.mode-tab {
  padding: 6px 16px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #ffffff;
  color: #475569;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.mode-tab:hover {
  border-color: #93c5fd;
}

.mode-tab.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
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

.bias-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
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

.sent-badge {
  display: inline-block;
  padding: 0 6px;
  border-radius: 999px;
  background: #dcfce7;
  color: #15803d;
  font-size: 11.5px;
  line-height: 18px;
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

.range-scoped {
  font-style: italic;
  text-decoration: underline dotted #94a3b8;
}
</style>
