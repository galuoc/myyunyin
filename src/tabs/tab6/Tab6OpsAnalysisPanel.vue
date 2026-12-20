<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { buildWorksheetXml, triggerMultiSheetXlsxDownload, type ExcelCellItem } from '../tab3/utils/excelExport'
import { useVirtualRows } from '../../composables/useVirtualRows'
import Tab6RechargeTierReport from './Tab6RechargeTierReport.vue'
import Tab6DepositSeqReport from './Tab6DepositSeqReport.vue'
import Tab6BetRatioReport from './Tab6BetRatioReport.vue'
import Tab6WithdrawChannelReport from './Tab6WithdrawChannelReport.vue'
import Tab6DepositCountReport from './Tab6DepositCountReport.vue'

/**
 * 运营数据分析：顶部子菜单「疑似刷子」「充值分层与留存」，子菜单由 Tab6View 记着，切换时按子菜单重新查询。
 * 数据端只出每个会员的指标（日期范围内有成功提现的会员），这里按规则打分；规则开关、权重、阈值存在本机
 */

interface AbuseCandidate {
  userId: string
  account: string
  vipLevel: number
  channel: string
  parentAccount: string
  agentAccount: string
  registerTime: string
  firstRechargeTime: string
  lastLoginTime: string
  rechargeSum: number
  rechargeCount: number
  withdrawSum: number
  withdrawCount: number
  rangeWithdrawSum?: number
  rangeWithdrawCount?: number
  rewardSum: number
  rewardCount: number
  rewardTypes: number
  /** 数据端旧版本没有下面这些字段 */
  newbieClaimCount?: number
  newbieClaimSum?: number
  firstWithdrawTime: string
  lastWithdrawTime: string
  minRechargeToWithdrawMin?: number | null
  lastRechargeTime: string
  flowCount: number
  flowValidBet: number
  flowRecharge: number
  /** 历史平均打码倍数（提现前有效投注合计 ÷ 上次充值合计） */
  avgBetMultiple?: number | null
}

export type OpsSubTab = 'abuse' | 'rechargeTier' | 'depositSeq' | 'betRatio' | 'depositCount' | 'withdrawChannels'

const props = defineProps<{
  /** 当前子菜单查到的数据（结构跟着子菜单） */
  data: any
  subTab: OpsSubTab
  loading: boolean
  siteId: string
  startDate: string
  endDate: string
}>()
const emit = defineEmits<{ 'update:subTab': [OpsSubTab] }>()

const SUB_TABS: { id: OpsSubTab; label: string }[] = [
  { id: 'abuse', label: '🕵️ 疑似刷子' },
  { id: 'rechargeTier', label: '💰 充值分层与留存' },
  { id: 'depositSeq', label: '📈 首存复存转化' },
  { id: 'betRatio', label: '🎲 投注充值比' },
  { id: 'depositCount', label: '🧮 存款统计' },
  { id: 'withdrawChannels', label: '💸 提现通道' },
]
/** 疑似刷子的数据；切到别的子菜单、数据还没换过来时为 null */
const abuseData = computed<{ rows: AbuseCandidate[]; hasFlows: boolean } | null>(() =>
  props.subTab === 'abuse' && Array.isArray(props.data?.rows) ? props.data : null
)

// ===== 规则 =====
type RuleId = 'loss' | 'depend' | 'rechargeQuick' | 'leave' | 'shortLife' | 'multiPromo' | 'lowBet' | 'highBet'

/** 后台时间文本（UTC+7）转毫秒 */
const textMs = (t: string) => {
  if (!t) return 0
  const ms = Date.parse(`${t.slice(0, 19).replace(' ', 'T')}+07:00`)
  return Number.isFinite(ms) ? ms : 0
}
/** 只算优惠，不算养客 */
const bonusOf = (c: AbuseCandidate) => c.rewardSum
/** 累计优惠占累计充值的比例；没充值但拿了优惠算无穷大 */
const dependRatio = (c: AbuseCandidate) => (c.rechargeSum > 0 ? bonusOf(c) / c.rechargeSum : bonusOf(c) > 0 ? Infinity : 0)
/** 最后一笔提现之后没有再充值 */
const noRechargeAfter = (c: AbuseCandidate) => !c.lastRechargeTime || c.lastRechargeTime < c.lastWithdrawTime

interface RuleDef {
  id: RuleId
  label: string
  /** 规则说明，{p} 换成参数 */
  desc: string
  weight: number
  param?: { default: number; unit: string }
  test: (c: AbuseCandidate, p: number) => boolean
}

const RULES: RuleDef[] = [
  {
    id: 'loss',
    label: '倒贴',
    desc: '累计提现 ≥ 累计充值，而且领过优惠',
    weight: 1,
    test: (c) => c.withdrawSum >= c.rechargeSum && bonusOf(c) > 0,
  },
  {
    id: 'depend',
    label: '优惠依赖',
    desc: '累计优惠 ≥ 累计充值的 {p}%',
    weight: 1,
    param: { default: 50, unit: '%' },
    test: (c, p) => bonusOf(c) > 0 && dependRatio(c) >= p / 100,
  },
  {
    id: 'rechargeQuick',
    label: '充完就提',
    desc: '充值后 {p} 分钟内就提现',
    weight: 2,
    param: { default: 60, unit: '分钟' },
    test: (c, p) => c.minRechargeToWithdrawMin != null && c.minRechargeToWithdrawMin <= p,
  },
  {
    id: 'leave',
    label: '提完就走',
    desc: '最后一笔提现后没再充值，已过 {p} 天',
    weight: 2,
    param: { default: 3, unit: '天' },
    test: (c, p) => noRechargeAfter(c) && Date.now() - textMs(c.lastWithdrawTime) >= p * 86400_000,
  },
  {
    id: 'shortLife',
    label: '短命号',
    desc: '首充到最后一笔提现 ≤ {p} 天，提现后没再充值',
    weight: 1,
    param: { default: 1, unit: '天' },
    test: (c, p) => {
      // 提现后还在充值的是继续玩的会员，不算短命
      if (!noRechargeAfter(c)) return false
      const first = textMs(c.firstRechargeTime)
      return first > 0 && textMs(c.lastWithdrawTime) - first <= p * 86400_000
    },
  },
  {
    id: 'multiPromo',
    label: '多活动叠加',
    desc: '累计领过 ≥ {p} 种优惠',
    weight: 1,
    param: { default: 5, unit: '种' },
    test: (c, p) => c.rewardTypes >= p,
  },
  {
    id: 'lowBet',
    label: '打码倍数低',
    desc: '历史平均打码倍数（提现前有效投注 ÷ 上次充值）< {p} 倍',
    weight: 3,
    param: { default: 3.5, unit: '倍' },
    test: (c, p) => c.avgBetMultiple != null && c.avgBetMultiple < p,
  },
  {
    id: 'highBet',
    label: '打码充足',
    desc: '历史平均打码倍数 > {p} 倍，像正常玩家，减分',
    weight: -2,
    param: { default: 7, unit: '倍' },
    test: (c, p) => c.avgBetMultiple != null && c.avgBetMultiple > p,
  },
]

/** 新人首充送（任务中心-新人福利充值）：201 前 6 次充值送，106 前 3 次 */
const NEWBIE_TIMES_DEFAULT: Record<string, number> = { '201': 6, '106': 3 }

interface RuleConfig {
  enabled: Record<RuleId, boolean>
  weights: Record<RuleId, number>
  params: Record<RuleId, number>
  threshold: number
  /** 前提：累计充值不超过新人送的次数、而且领过新人送，才可能是刷子 */
  newbieGate: boolean
  newbieTimes: Record<string, number>
}

const CONFIG_KEY = 'tab6AbuseRules'
function defaultConfig(): RuleConfig {
  const cfg = { enabled: {}, weights: {}, params: {}, threshold: 7.5, newbieGate: true, newbieTimes: { ...NEWBIE_TIMES_DEFAULT } } as RuleConfig
  for (const r of RULES) {
    cfg.enabled[r.id] = true
    cfg.weights[r.id] = r.weight
    cfg.params[r.id] = r.param?.default ?? 0
  }
  return cfg
}
function loadConfig(): RuleConfig {
  const cfg = defaultConfig()
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null')
    if (saved) {
      Object.assign(cfg.enabled, saved.enabled)
      Object.assign(cfg.weights, saved.weights)
      Object.assign(cfg.params, saved.params)
      Object.assign(cfg.newbieTimes, saved.newbieTimes)
      if (Number.isFinite(saved.threshold)) cfg.threshold = saved.threshold
      if (typeof saved.newbieGate === 'boolean') cfg.newbieGate = saved.newbieGate
    }
  } catch {}
  return cfg
}
const config = ref<RuleConfig>(loadConfig())
watch(
  config,
  (v) => {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(v))
    } catch {}
  },
  { deep: true }
)
const showRules = ref(false)
function resetConfig() {
  config.value = defaultConfig()
}
/** 规则数字框：中文输入法打出的「。」「．」也当小数点，回车或离开输入框时生效；不是数字就恢复原值 */
function onNumChange(target: Record<string, any>, key: string, e: Event) {
  const el = e.target as HTMLInputElement
  const text = el.value.replace(/[。．]/g, '.').replace(/[－—]/g, '-').trim()
  const n = Number(text)
  if (text !== '' && Number.isFinite(n)) target[key] = n
  el.value = String(target[key] ?? '')
}
const ruleDesc = (r: RuleDef) => r.desc.replace('{p}', String(config.value.params[r.id]))
const newbieTimes = computed(() => config.value.newbieTimes[props.siteId] ?? NEWBIE_TIMES_DEFAULT[props.siteId] ?? 6)
/** 不满足新人送前提的原因（充值次数超过、没领过），满足返回空 */
function excludeReason(c: AbuseCandidate): string {
  if (!config.value.newbieGate) return ''
  if (c.rechargeCount > newbieTimes.value) return `充值超过 ${newbieTimes.value} 次`
  if (c.newbieClaimCount === 0) return '没领新人送'
  return ''
}

// ===== 打分 =====
interface ScoredRow {
  c: AbuseCandidate
  score: number
  hits: RuleId[]
  /** 不满足新人送前提的原因，有就不算疑似 */
  excluded: string
  net: number
  bonus: number
  ratio: number
}

const scored = computed<ScoredRow[]>(() => {
  const cfg = config.value
  const active = RULES.filter((r) => cfg.enabled[r.id])
  return (abuseData.value?.rows ?? []).map((c) => {
    const hits = active.filter((r) => r.test(c, cfg.params[r.id])).map((r) => r.id)
    return {
      c,
      hits,
      excluded: excludeReason(c),
      score: hits.reduce((s, id) => s + (cfg.weights[id] || 0), 0),
      net: c.rechargeSum - c.withdrawSum,
      bonus: bonusOf(c),
      ratio: dependRatio(c),
    }
  })
})

const isSuspect = (r: ScoredRow) => !r.excluded && r.score >= config.value.threshold
const level = (r: ScoredRow) => (!isSuspect(r) ? 'low' : r.score >= config.value.threshold + 3 ? 'high' : 'mid')
const levelText = (r: ScoredRow) => ({ high: '高度疑似', mid: '疑似', low: '' })[level(r)]

const viewMode = ref<'suspect' | 'all'>('suspect')
const keyword = ref('')
const ruleFilter = ref<RuleId | ''>('')

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return scored.value.filter((r) => {
    if (viewMode.value === 'suspect' && !isSuspect(r)) return false
    if (ruleFilter.value && !r.hits.includes(ruleFilter.value)) return false
    if (kw && !r.c.account.toLowerCase().includes(kw) && !r.c.userId.includes(kw) && !r.c.channel.toLowerCase().includes(kw)) return false
    return true
  })
})

type SortKey = 'score' | 'recharge' | 'withdraw' | 'net' | 'bonus' | 'ratio' | 'rgap'
const sortKey = ref<SortKey>('score')
const sortDesc = ref(true)
function toggleSort(key: SortKey) {
  if (sortKey.value === key) sortDesc.value = !sortDesc.value
  else {
    sortKey.value = key
    // 间隔越短越可疑，默认从短到长
    sortDesc.value = key !== 'rgap'
  }
}
const sortMark = (key: SortKey) => (sortKey.value !== key ? '↕' : sortDesc.value ? '↓' : '↑')
const sortValue = (r: ScoredRow, key: SortKey): number => {
  switch (key) {
    case 'score':
      return r.score * 1e15 + r.bonus
    case 'recharge':
      return r.c.rechargeSum
    case 'withdraw':
      return r.c.withdrawSum
    case 'net':
      return r.net
    case 'bonus':
      return r.bonus
    case 'ratio':
      return Number.isFinite(r.ratio) ? r.ratio : 1e9
    case 'rgap':
      return r.c.minRechargeToWithdrawMin ?? Number.MAX_SAFE_INTEGER
  }
}
const sorted = computed(() => {
  const key = sortKey.value
  const dir = sortDesc.value ? -1 : 1
  return [...filtered.value].sort((a, b) => (sortValue(a, key) - sortValue(b, key)) * dir)
})

const ROW_HEIGHT = 34
const { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop } = useVirtualRows(sorted, ROW_HEIGHT)
watch(abuseData, () => scrollToTop())

// ===== 汇总 =====
const summary = computed(() => {
  const all = scored.value
  const sus = all.filter(isSuspect)
  const sum = (list: ScoredRow[], f: (r: ScoredRow) => number) => list.reduce((s, r) => s + f(r), 0)
  const allBonus = sum(all, (r) => r.bonus)
  const susBonus = sum(sus, (r) => r.bonus)
  return {
    total: all.length,
    suspects: sus.length,
    high: sus.filter((r) => level(r) === 'high').length,
    excluded: all.filter((r) => r.excluded).length,
    susBonus,
    bonusShare: allBonus > 0 ? susBonus / allBonus : 0,
    susRecharge: sum(sus, (r) => r.c.rechargeSum),
    susWithdraw: sum(sus, (r) => r.c.withdrawSum),
    susNet: sum(sus, (r) => r.net),
  }
})
const ruleHitCounts = computed(() => {
  const m = {} as Record<RuleId, number>
  for (const r of RULES) m[r.id] = 0
  for (const r of scored.value) if (isSuspect(r)) for (const id of r.hits) m[id]++
  return m
})

// ===== 显示 =====
const money = (v: number) => formatNumberWithCommas(Math.round(v))
const pct = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '无充值')
const ruleLabel = (id: RuleId) => RULES.find((r) => r.id === id)?.label ?? id
function gapText(min: number | null | undefined) {
  if (min == null) return '-'
  if (min < 60) return `${min} 分钟`
  if (min < 48 * 60) return `${(min / 60).toFixed(1)} 小时`
  return `${(min / 1440).toFixed(1)} 天`
}
const afterText = (c: AbuseCandidate) => (noRechargeAfter(c) ? '没有' : c.lastRechargeTime)
/** 数据端没给的字段显示 - */
const dash = (v: number | null | undefined, f: (v: number) => string = String) => (v == null ? '-' : f(v))
const newbieText = (c: AbuseCandidate) => (c.newbieClaimCount == null ? '-' : `${c.newbieClaimCount} / ${newbieTimes.value}`)
const betText = (c: AbuseCandidate) => (c.avgBetMultiple == null ? '-' : `${c.avgBetMultiple} 倍`)

function exportExcel() {
  const list = sorted.value
  if (list.length === 0) return
  const headers = [
    '风险分', '判定', '命中规则', '排除原因', '账号', '会员ID', 'VIP', '渠道', '代理', '注册时间', '首充时间',
    '累计充值', '充值笔数', '累计提现', '提现笔数', '本期提现', '净入金(充-提)', '累计优惠', '优惠笔数', '优惠种类',
    '新人送领取次数', '优惠占充值', '充值→提现最短', '最后提现', '最后充值', '历史平均打码倍数', '最后登录',
  ]
  const s = summary.value
  const title: ExcelCellItem[] = [
    {
      value: `疑似刷子（${props.siteId}）　｜　${props.startDate} ~ ${props.endDate}　｜　有提现 ${s.total} 人，疑似 ${s.suspects} 人（阈值 ${config.value.threshold} 分），疑似刷子拿走优惠 ${money(s.susBonus)}（占 ${pct(s.bonusShare)}）`,
      isHeader: true,
    },
  ]
  const head: ExcelCellItem[] = headers.map((h) => ({ value: h, isHeader: true }))
  const data = list.map((r) => [
    r.score,
    levelText(r),
    r.hits.map(ruleLabel).join('、'),
    r.excluded,
    r.c.account,
    r.c.userId,
    r.c.vipLevel,
    r.c.channel,
    r.c.agentAccount || r.c.parentAccount,
    r.c.registerTime,
    r.c.firstRechargeTime,
    r.c.rechargeSum,
    r.c.rechargeCount,
    r.c.withdrawSum,
    r.c.withdrawCount,
    r.c.rangeWithdrawSum ?? '-',
    r.net,
    Math.round(r.c.rewardSum),
    r.c.rewardCount,
    r.c.rewardTypes,
    newbieText(r.c),
    pct(r.ratio),
    gapText(r.c.minRechargeToWithdrawMin),
    r.c.lastWithdrawTime,
    afterText(r.c),
    betText(r.c),
    r.c.lastLoginTime,
  ])
  const rulesNote: (string | ExcelCellItem)[][] = [
    [],
    [{ value: '规则（命中加分，总分 ≥ 阈值算疑似，≥ 阈值+3 算高度疑似）', isHeader: true }],
    ...(config.value.newbieGate ? [['前提', `累计充值 ≤ ${newbieTimes.value} 次（新人首充送的次数）而且领过新人送，否则不算疑似`]] : []),
    ...RULES.filter((r) => config.value.enabled[r.id]).map((r) => [`${r.label}（${config.value.weights[r.id] >= 0 ? '+' : ''}${config.value.weights[r.id]} 分）`, ruleDesc(r)]),
  ]
  const widths = [8, 10, 30, 14, 26, 12, 6, 16, 14, 20, 20, 14, 8, 14, 8, 14, 14, 8, 8, 12, 12, 14, 14, 20, 20, 14, 20]
  const last = String.fromCharCode(64 + headers.length)
  const xml = buildWorksheetXml([title, head, ...data, ...rulesNote], widths, 1, [`A1:${last}1`], 22, 2)
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`
  triggerMultiSheetXlsxDownload([{ name: '疑似刷子', xml }], `疑似刷子_${props.siteId}_${stamp}.xlsx`)
}
</script>

<template>
  <div class="ops-wrap">
    <div class="mode-tabs">
      <button v-for="t in SUB_TABS" :key="t.id" class="mode-tab" :class="{ active: subTab === t.id }" @click="emit('update:subTab', t.id)">
        {{ t.label }}
      </button>
    </div>

    <template v-if="subTab === 'abuse'">
      <div class="panel-card">
        <div class="panel-header">
          <span>🕵️ 疑似刷子 · 日期范围内有成功提现的会员，按规则打分（拿优惠打码就提、提完就走）</span>
          <div class="header-tools">
            <button class="btn-mini" @click="showRules = !showRules">{{ showRules ? '收起规则' : '⚙️ 调整规则' }}</button>
            <button class="btn-mini" :disabled="filtered.length === 0" @click="exportExcel">📥 导出</button>
          </div>
        </div>

        <div class="summary-row">
          <div class="stat"><span>有提现会员</span><b>{{ formatNumberWithCommas(summary.total) }} 人</b></div>
          <div v-if="config.newbieGate" class="stat" :title="`累计充值超过 ${newbieTimes} 次或没领过新人送，基本不是刷子`">
            <span>不满足新人送前提</span><b>{{ formatNumberWithCommas(summary.excluded) }} 人</b>
          </div>
          <div class="stat stat-warn">
            <span>疑似刷子（≥ {{ config.threshold }} 分）</span>
            <b>{{ formatNumberWithCommas(summary.suspects) }} 人 · {{ pct(summary.total ? summary.suspects / summary.total : 0) }}</b>
          </div>
          <div class="stat stat-danger"><span>其中高度疑似（≥ {{ config.threshold + 3 }} 分）</span><b>{{ formatNumberWithCommas(summary.high) }} 人</b></div>
          <div class="stat">
            <span>疑似刷子累计拿走的优惠</span>
            <b>{{ money(summary.susBonus) }} · 占 {{ pct(summary.bonusShare) }}</b>
          </div>
          <div class="stat">
            <span>疑似刷子 累计充值 / 提现</span>
            <b>{{ money(summary.susRecharge) }} / {{ money(summary.susWithdraw) }}</b>
          </div>
          <div class="stat">
            <span>疑似刷子 累计净入金（充 − 提）</span>
            <b :class="summary.susNet < 0 ? 'text-red' : 'text-emerald'">{{ money(summary.susNet) }}</b>
          </div>
        </div>

        <div v-if="showRules" class="rules-box">
          <div class="rules-head">
            <span>命中一条加对应分数（填负数就是减分），总分 ≥ <input :value="config.threshold" type="text" inputmode="decimal" class="abuse-num" @change="onNumChange(config, 'threshold', $event)" /> 分算疑似，≥ {{ config.threshold + 3 }} 分算高度疑似</span>
            <button class="btn-mini" @click="resetConfig">恢复默认</button>
          </div>
          <label class="abuse-rule abuse-gate" :class="{ off: !config.newbieGate }">
            <input v-model="config.newbieGate" type="checkbox" />
            <b>前提</b>
            <span class="abuse-rule-desc">
              新人首充送是前
              <input :value="config.newbieTimes[siteId]" type="text" inputmode="numeric" class="abuse-num" @change="onNumChange(config.newbieTimes, siteId, $event)" />
              次充值送（{{ siteId }}）；累计充值超过这个次数、或者没领过新人送的，基本不是刷子，不算疑似
            </span>
          </label>
          <div class="rules-grid">
            <label v-for="r in RULES" :key="r.id" class="abuse-rule" :class="{ off: !config.enabled[r.id] }">
              <input v-model="config.enabled[r.id]" type="checkbox" />
              <b>{{ r.label }}</b>
              <span class="abuse-rule-desc">{{ ruleDesc(r) }}</span>
              <span v-if="r.param" class="abuse-rule-param">
                <input :value="config.params[r.id]" type="text" inputmode="decimal" class="abuse-num" @change="onNumChange(config.params, r.id, $event)" />{{ r.param.unit }}
              </span>
              <span class="abuse-rule-param"><input :value="config.weights[r.id]" type="text" inputmode="decimal" class="abuse-num" @change="onNumChange(config.weights, r.id, $event)" />分</span>
            </label>
          </div>
          <div v-if="abuseData && !abuseData.hasFlows" class="rules-tip">
            「打码倍数低 / 打码充足」要用提现前流水，这些会员还没有数据（新提现同步后才开始有），暂时不会命中。
          </div>
        </div>

        <div class="cond-row">
          <div class="seg">
            <button :class="{ active: viewMode === 'suspect' }" @click="viewMode = 'suspect'">只看疑似</button>
            <button :class="{ active: viewMode === 'all' }" @click="viewMode = 'all'">全部有提现会员</button>
          </div>
          <span class="tool-label">命中规则</span>
          <select v-model="ruleFilter" class="abuse-input">
            <option value="">不限</option>
            <option v-for="r in RULES" :key="r.id" :value="r.id">{{ r.label }}（{{ ruleHitCounts[r.id] }}）</option>
          </select>
          <input v-model="keyword" class="abuse-input" placeholder="搜账号 / 会员ID / 渠道" />
          <span class="text-muted">共 {{ formatNumberWithCommas(filtered.length) }} 人</span>
        </div>

        <div ref="containerRef" class="table-wrap list-wrap" @scroll="onScroll">
          <table class="data-table list-table">
            <thead>
              <tr>
                <th>#</th>
                <th class="sort-th" @click="toggleSort('score')">风险分 <span class="sort-mark" :class="{ active: sortKey === 'score' }">{{ sortMark('score') }}</span></th>
                <th>命中规则</th>
                <th>账号</th>
                <th>会员ID</th>
                <th>渠道</th>
                <th>首充时间</th>
                <th class="text-right sort-th" @click="toggleSort('recharge')">累计充值 <span class="sort-mark" :class="{ active: sortKey === 'recharge' }">{{ sortMark('recharge') }}</span></th>
                <th class="text-right sort-th" @click="toggleSort('withdraw')">累计提现 <span class="sort-mark" :class="{ active: sortKey === 'withdraw' }">{{ sortMark('withdraw') }}</span></th>
                <th class="text-right sort-th" @click="toggleSort('net')">净入金 <span class="sort-mark" :class="{ active: sortKey === 'net' }">{{ sortMark('net') }}</span></th>
                <th class="text-right sort-th" @click="toggleSort('bonus')">累计优惠 <span class="sort-mark" :class="{ active: sortKey === 'bonus' }">{{ sortMark('bonus') }}</span></th>
                <th class="text-right">新人送</th>
                <th class="text-right sort-th" @click="toggleSort('ratio')">占充值 <span class="sort-mark" :class="{ active: sortKey === 'ratio' }">{{ sortMark('ratio') }}</span></th>
                <th class="text-right sort-th" @click="toggleSort('rgap')">充值→提现 <span class="sort-mark" :class="{ active: sortKey === 'rgap' }">{{ sortMark('rgap') }}</span></th>
                <th>最后提现</th>
                <th>提现后充值</th>
                <th class="text-right">平均打码</th>
                <th>最后登录</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="sorted.length === 0">
                <td colspan="18" class="empty-cell">{{ loading ? '查询中...' : abuseData ? '没有符合条件的会员' : '选好日期后点「刷新分析」' }}</td>
              </tr>
              <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="18"></td></tr>
              <tr v-for="{ row: r, index: i } in visibleRows" :key="r.c.userId" :style="{ height: `${ROW_HEIGHT}px` }">
                <td class="mono">{{ i + 1 }}</td>
                <td>
                  <span class="score" :class="`lv-${level(r)}`">{{ r.score }}</span>
                  <span v-if="levelText(r)" class="lv-text" :class="`lv-${level(r)}`">{{ levelText(r) }}</span>
                </td>
                <td class="hits" :title="[r.excluded, ...r.hits.map((id) => ruleLabel(id))].filter(Boolean).join('、')">
                  <span v-for="id in r.hits" :key="id" class="chip" :class="{ 'chip-good': (config.weights[id] || 0) < 0 }">{{ ruleLabel(id) }}</span>
                  <span v-if="r.excluded" class="chip chip-gray">{{ r.excluded }}</span>
                  <span v-else-if="r.hits.length === 0" class="text-muted">-</span>
                </td>
                <td :title="r.c.account">{{ r.c.account }}</td>
                <td class="mono">{{ r.c.userId }}</td>
                <td :title="r.c.agentAccount ? `代理 ${r.c.agentAccount}` : ''">{{ r.c.channel || '-' }}</td>
                <td class="mono">{{ r.c.firstRechargeTime || '-' }}</td>
                <td class="text-right mono">{{ money(r.c.rechargeSum) }} <span class="sub">{{ r.c.rechargeCount }}笔</span></td>
                <td class="text-right mono" :title="`本期（${startDate} ~ ${endDate}）提现 ${dash(r.c.rangeWithdrawSum, money)}，${dash(r.c.rangeWithdrawCount)} 笔`">{{ money(r.c.withdrawSum) }} <span class="sub">{{ r.c.withdrawCount }}笔</span></td>
                <td class="text-right mono font-bold" :class="r.net < 0 ? 'text-red' : 'text-emerald'">{{ money(r.net) }}</td>
                <td class="text-right mono" :title="`优惠 ${money(r.c.rewardSum)}（${r.c.rewardCount} 笔 ${r.c.rewardTypes} 种）`">
                  {{ money(r.bonus) }}
                </td>
                <td class="text-right mono" :title="`新人福利充值领了 ${dash(r.c.newbieClaimCount)} 次，共 ${dash(r.c.newbieClaimSum, money)}`">{{ newbieText(r.c) }}</td>
                <td class="text-right mono">{{ pct(r.ratio) }}</td>
                <td class="text-right mono">{{ gapText(r.c.minRechargeToWithdrawMin) }}</td>
                <td class="mono">{{ r.c.lastWithdrawTime }}</td>
                <td class="mono" :class="{ 'text-red': r.c.lastRechargeTime < r.c.lastWithdrawTime || !r.c.lastRechargeTime }">{{ afterText(r.c) }}</td>
                <td class="text-right mono" :title="r.c.flowCount ? `${r.c.flowCount} 笔提现有流水，有效投注合计 ${money(r.c.flowValidBet)} ÷ 上次充值合计 ${money(r.c.flowRecharge)}` : '没有提现前流水数据'">{{ betText(r.c) }}</td>
                <td class="mono">{{ r.c.lastLoginTime || '-' }}</td>
              </tr>
              <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="18"></td></tr>
            </tbody>
          </table>
        </div>
        <div class="panel-note">
          顶部日期范围只用来挑「这段时间有成功提现」的会员；充值、提现、优惠都是累计（本机库里全部时间），优惠只算已领取、不含养客；鼠标放在累计提现上能看本期提现；「充值→提现」是各笔提现与之前最后一笔成功充值的最短间隔；
          「提现后充值」看全部时间，最后一笔充值早于最后一笔提现就是没有。「新人送」= 领了几次新人福利充值 / 前几次充值送。规则只是筛选线索，提现多也可能是正常赢钱，最终要人工核对。
        </div>
      </div>
    </template>

    <Tab6RechargeTierReport
      v-else-if="subTab === 'rechargeTier'"
      :data="data"
      :loading="loading"
      :site-id="siteId"
      :start-date="startDate"
      :end-date="endDate"
    />

    <Tab6DepositSeqReport
      v-else-if="subTab === 'depositSeq'"
      :data="data"
      :loading="loading"
      :site-id="siteId"
      :start-date="startDate"
      :end-date="endDate"
    />

    <Tab6DepositCountReport
      v-else-if="subTab === 'depositCount'"
      :data="data"
      :loading="loading"
      :site-id="siteId"
      :start-date="startDate"
      :end-date="endDate"
    />

    <Tab6WithdrawChannelReport
      v-else-if="subTab === 'withdrawChannels'"
      :data="data"
      :loading="loading"
      :site-id="siteId"
      :start-date="startDate"
      :end-date="endDate"
    />

    <Tab6BetRatioReport
      v-else-if="subTab === 'betRatio'"
      :data="data"
      :loading="loading"
      :site-id="siteId"
      :start-date="startDate"
      :end-date="endDate"
    />
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.ops-wrap {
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
}

.summary-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 140px;
  padding: 8px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
  font-size: 12px;
  color: #64748b;
}

.stat b {
  font-size: 14px;
  color: #0f172a;
}

.stat-warn {
  border-color: #fcd34d;
  background: #fffbeb;
}

.stat-danger {
  border-color: #fca5a5;
  background: #fef2f2;
}

.rules-box {
  margin: 0 16px 8px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
  font-size: 12.5px;
  color: #334155;
}

.rules-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.rules-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(420px, 1fr));
  gap: 6px 16px;
}

.abuse-rule {
  display: flex;
  align-items: center;
  gap: 6px;
}

.abuse-rule.off {
  opacity: 0.5;
}

.abuse-rule-desc {
  flex: 1;
  color: #64748b;
}

.abuse-rule-param {
  white-space: nowrap;
}

.rules-tip {
  margin-top: 8px;
  color: #b45309;
}

.abuse-num {
  width: 56px;
  padding: 2px 4px;
  margin: 0 2px;
  border: 1px solid #cbd5e1;
  border-radius: 4px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.cond-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 0 16px 8px;
  font-size: 12.5px;
  color: #334155;
}

.seg {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  overflow: hidden;
}

.seg button {
  padding: 4px 10px;
  border: none;
  background: #ffffff;
  color: #475569;
  font-size: 12px;
  cursor: pointer;
}

.seg button.active {
  background: #2563eb;
  color: #ffffff;
}

.tool-label {
  font-weight: 600;
  color: #475569;
}

.abuse-input {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.list-wrap {
  max-height: calc(100vh - 300px);
  min-height: 320px;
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

.list-wrap .data-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: #f1f5f9;
  box-shadow: inset 0 -1px 0 #cbd5e1;
  white-space: nowrap;
}

.sort-th {
  cursor: pointer;
  user-select: none;
}

.sort-th:hover {
  color: #0f172a;
}

.sort-mark {
  color: #cbd5e1;
  font-size: 11px;
}

.sort-mark.active {
  color: #2563eb;
}

.score {
  display: inline-block;
  min-width: 22px;
  padding: 1px 6px;
  border-radius: 4px;
  background: #e2e8f0;
  color: #334155;
  font-weight: 700;
  text-align: center;
}

.score.lv-mid {
  background: #fde68a;
  color: #92400e;
}

.score.lv-high {
  background: #fecaca;
  color: #991b1b;
}

.lv-text {
  margin-left: 4px;
  font-size: 11px;
}

.lv-text.lv-mid {
  color: #b45309;
}

.lv-text.lv-high {
  color: #b91c1c;
}

.hits {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.chip-good {
  background: #ecfdf5 !important;
  color: #047857 !important;
}

.chip-gray {
  background: #f1f5f9 !important;
  color: #64748b !important;
}

.abuse-gate {
  margin-bottom: 8px;
}

.chip {
  display: inline-block;
  margin-right: 4px;
  padding: 0 6px;
  border-radius: 10px;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 11px;
  line-height: 18px;
}

.sub {
  color: #94a3b8;
  font-size: 11px;
}

.text-red {
  color: #dc2626;
}
</style>
