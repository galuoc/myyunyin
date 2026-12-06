<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { RECALL_SOURCE_LABELS, type RecallClaimRow, type RecallSource } from './recallRecords'
import GiftBarChart from './giftCharts/GiftBarChart.vue'
import GiftLineChart from './giftCharts/GiftLineChart.vue'

/**
 * 赠送数据报表：配送记录（已按配送日期 / 标识查好）的领取、成本，以及配送前后 N 天的充值对比
 * - 每条配送单独算：配送前 N 天有没有充值、配送后 N 天有没有充值（同一会员多次配送会各算一次）
 * - 成本 = 实际领取金额 + 超级加倍奖励；带来充值 = 配送后 N 天的成功充值；净入金 = 充值 − 提现 − 成本
 * - 每日趋势按自然日（领取 / 充值 / 超级加倍发生的那天），配送后第 N 天按离配送的时间，
 *   所以只送了一天也能看到之后每天的变化
 * 只是前后对比，不等于因果；配送后还没满 N 天的记录单独提示
 */

const props = defineProps<{ rows: RecallClaimRow[]; loading: boolean }>()
const windowDays = defineModel<number>('windowDays', { required: true })

const sourceFilter = ref<RecallSource | 'all'>('all')
const SOURCES: { id: RecallSource | 'all'; label: string }[] = [
  { id: 'all', label: '全部来源' },
  { id: 'recall', label: RECALL_SOURCE_LABELS.recall },
  { id: 'recharge', label: RECALL_SOURCE_LABELS.recharge },
  { id: 'import', label: RECALL_SOURCE_LABELS.import },
]

const rowSource = (r: RecallClaimRow): RecallSource => r.source || 'recall'
const list = computed(() => props.rows.filter((r) => sourceFilter.value === 'all' || rowSource(r) === sourceFilter.value))
/** 数据端还是旧版本：没有前后对比的字段 */
const missingWindow = computed(() => list.value.length > 0 && list.value[0].postRechargeCount === undefined)
/** 数据端没有每笔充值 / 提现明细（每日趋势要用） */
const missingEvents = computed(() => list.value.length > 0 && list.value[0].postRecharges === undefined)

const fmtMoney = (v: number) => formatNumberWithCommas(Math.round(v))
const fmtPct = (v: number) => `${(v * 100).toFixed(1)}%`
const axisPct = (v: number) => `${Math.round(v * 100)}%`
const ratio = (a: number, b: number) => (b > 0 ? a / b : 0)

const distTs = (r: RecallClaimRow) => Date.parse(`${r.distributeTime.replace(' ', 'T')}+07:00`)

interface Agg {
  count: number
  users: number
  amount: number
  claimed: number
  claimedAmount: number
  superDoubleAmount: number
  cost: number
  preUsers: number
  preAmount: number
  postUsers: number
  postAmount: number
  withdrawUsers: number
  withdrawAmount: number
}
function aggregate(rows: RecallClaimRow[]): Agg {
  const a: Agg = { count: rows.length, users: new Set(rows.map((r) => r.account)).size, amount: 0, claimed: 0, claimedAmount: 0, superDoubleAmount: 0, cost: 0, preUsers: 0, preAmount: 0, postUsers: 0, postAmount: 0, withdrawUsers: 0, withdrawAmount: 0 }
  for (const r of rows) {
    a.amount += r.amount
    if (r.claimStatus === 'claimed') a.claimed++
    a.claimedAmount += r.claimedAmount
    a.superDoubleAmount += r.superDoubleAmount
    if ((r.preRechargeCount ?? 0) > 0) a.preUsers++
    a.preAmount += r.preRechargeAmount ?? 0
    if ((r.postRechargeCount ?? 0) > 0) a.postUsers++
    a.postAmount += r.postRechargeAmount ?? 0
    if ((r.postWithdrawCount ?? 0) > 0) a.withdrawUsers++
    a.withdrawAmount += r.postWithdrawAmount ?? 0
  }
  a.cost = a.claimedAmount + a.superDoubleAmount
  return a
}

const total = computed(() => aggregate(list.value))
/** 配送后还没满 N 天的（充值还会继续增加） */
const incomplete = computed(() => {
  const now = Date.now()
  return list.value.filter((r) => distTs(r) + windowDays.value * 86_400_000 > now).length
})

// ① 配送前 vs 配送后充值率：全部 / 已领取 / 未领取
const claimedRows = computed(() => list.value.filter((r) => r.claimStatus === 'claimed'))
const unclaimedRows = computed(() => list.value.filter((r) => r.claimStatus === 'unclaimed'))
const lift = computed(() => {
  const groups = [
    { name: '全部配送', a: total.value },
    { name: '已领取', a: aggregate(claimedRows.value) },
    { name: '未领取', a: aggregate(unclaimedRows.value) },
  ]
  return {
    categories: groups.map((g) => `${g.name}（${formatNumberWithCommas(g.a.count)}）`),
    series: [
      { name: `配送前 ${windowDays.value} 天充值率`, values: groups.map((g) => ratio(g.a.preUsers, g.a.count)) },
      { name: `配送后 ${windowDays.value} 天充值率`, values: groups.map((g) => ratio(g.a.postUsers, g.a.count)) },
    ],
  }
})

// ② 每日趋势（自然日，UTC+7）：从第一次配送那天到「最后一次配送 + N 天」（不超过今天）
const DAY_MS = 86_400_000
const utc7Date = (ts: number) => new Date(ts + 7 * 3_600_000).toISOString().slice(0, 10)
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
interface DayStat {
  date: string
  dist: number
  distCum: number
  usersCum: number
  claimed: number
  claimedCum: number
  rechargeUsers: number
  rechargeAmount: number
  cost: number
  costCum: number
  rechargeCum: number
}
const daily = computed<DayStat[]>(() => {
  const rows = list.value
  if (rows.length === 0 || missingEvents.value) return []
  const today = utc7Date(Date.now())
  const dates = rows.map((r) => r.distributeTime.slice(0, 10)).sort()
  const first = dates[0]
  const lastEnd = addDays(dates[dates.length - 1], windowDays.value)
  const last = lastEnd < today ? lastEnd : today
  const m = new Map<string, { dist: number; newUsers: number; claimed: number; rechargeUsers: Set<string>; rechargeAmount: number; cost: number }>()
  const get = (d: string) => {
    let v = m.get(d)
    if (!v) m.set(d, (v = { dist: 0, newUsers: 0, claimed: 0, rechargeUsers: new Set(), rechargeAmount: 0, cost: 0 }))
    return v
  }
  const seenUser = new Set<string>()
  // 同一个人送了几次，同一笔充值会出现在几条配送里：按账号 + 时间 + 金额去重
  const seenRecharge = new Set<string>()
  for (const r of [...rows].sort((a, b) => (a.distributeTime < b.distributeTime ? -1 : 1))) {
    const d = r.distributeTime.slice(0, 10)
    get(d).dist++
    if (!seenUser.has(r.account)) {
      seenUser.add(r.account)
      get(d).newUsers++
    }
    if (r.claimStatus === 'claimed' && r.claimTime) {
      const c = get(r.claimTime.slice(0, 10))
      c.claimed++
      c.cost += r.claimedAmount
    }
    for (const [ts, money] of r.superDoubleEvents ?? []) get(utc7Date(ts)).cost += money
    for (const [ts, money] of r.postRecharges ?? []) {
      const k = `${r.account}|${ts}|${money}`
      if (seenRecharge.has(k)) continue
      seenRecharge.add(k)
      const c = get(utc7Date(ts))
      c.rechargeUsers.add(r.account)
      c.rechargeAmount += money
    }
  }
  const out: DayStat[] = []
  let distCum = 0
  let usersCum = 0
  let claimedCum = 0
  let costCum = 0
  let rechargeCum = 0
  for (let d = first; d <= last; d = addDays(d, 1)) {
    const v = m.get(d)
    distCum += v?.dist ?? 0
    usersCum += v?.newUsers ?? 0
    claimedCum += v?.claimed ?? 0
    costCum += v?.cost ?? 0
    rechargeCum += v?.rechargeAmount ?? 0
    out.push({
      date: d,
      dist: v?.dist ?? 0,
      distCum,
      usersCum,
      claimed: v?.claimed ?? 0,
      claimedCum,
      rechargeUsers: v?.rechargeUsers.size ?? 0,
      rechargeAmount: v?.rechargeAmount ?? 0,
      cost: v?.cost ?? 0,
      costCum,
      rechargeCum,
    })
  }
  return out
})
const dailyChart = computed(() => {
  const d = daily.value
  return {
    categories: d.map((x) => x.date.slice(5)),
    rates: [
      { name: '累计领取率', values: d.map((x) => ratio(x.claimedCum, x.distCum)) },
      { name: '当天充值率', values: d.map((x) => ratio(x.rechargeUsers, x.usersCum)) },
    ],
    money: [
      { name: '当天赠送成本', values: d.map((x) => x.cost) },
      { name: '当天充值', values: d.map((x) => x.rechargeAmount) },
    ],
    cum: [
      { name: '累计赠送成本', values: d.map((x) => x.costCum) },
      { name: '累计充值', values: d.map((x) => x.rechargeCum) },
    ],
  }
})

// ③ 配送后第 N 天（D0 = 配送后 24 小时内）：累计领取率、累计充值率（全部 / 已领取 / 未领取）。
//    只算已经到了第 N 天的配送，没到的不进分母
const byOffset = computed(() => {
  const rows = list.value
  const n = windowDays.value
  const now = Date.now()
  const hoursOf = (r: RecallClaimRow, t: string) => (Date.parse(`${t.replace(' ', 'T')}+07:00`) - distTs(r)) / 3_600_000
  const cats: string[] = []
  const claim: (number | null)[] = []
  const rc = { all: [] as (number | null)[], claimed: [] as (number | null)[], unclaimed: [] as (number | null)[] }
  for (let k = 0; k <= n; k++) {
    cats.push(`D${k}`)
    const reached = rows.filter((r) => distTs(r) + k * DAY_MS <= now)
    if (reached.length === 0) {
      claim.push(null)
      rc.all.push(null)
      rc.claimed.push(null)
      rc.unclaimed.push(null)
      continue
    }
    const limit = (k + 1) * 24
    const recharged = (r: RecallClaimRow) => r.firstRechargeHours !== null && r.firstRechargeHours !== undefined && r.firstRechargeHours < limit
    claim.push(ratio(reached.filter((r) => r.claimStatus === 'claimed' && r.claimTime && hoursOf(r, r.claimTime) < limit).length, reached.length))
    const rate = (g: RecallClaimRow[]) => (g.length ? ratio(g.filter(recharged).length, g.length) : null)
    rc.all.push(rate(reached))
    rc.claimed.push(rate(reached.filter((r) => r.claimStatus === 'claimed')))
    rc.unclaimed.push(rate(reached.filter((r) => r.claimStatus === 'unclaimed')))
  }
  return {
    categories: cats,
    series: [
      { name: '累计领取率', values: claim },
      { name: '累计充值率', values: rc.all },
      { name: '已领取的充值率', values: rc.claimed },
      { name: '未领取的充值率', values: rc.unclaimed },
    ],
  }
})

// ③ 按配送金额
const byAmount = computed(() => {
  const m = new Map<number, RecallClaimRow[]>()
  for (const r of list.value) {
    if (!m.has(r.amount)) m.set(r.amount, [])
    m.get(r.amount)!.push(r)
  }
  let keys = [...m.keys()].sort((a, b) => a - b)
  // 金额种类太多时只看人数最多的 8 种
  if (keys.length > 8) keys = [...keys].sort((a, b) => m.get(b)!.length - m.get(a)!.length).slice(0, 8).sort((a, b) => a - b)
  const aggs = keys.map((k) => aggregate(m.get(k)!))
  return {
    categories: keys.map((k, i) => `${formatNumberWithCommas(k)}（${aggs[i].count}）`),
    series: [
      { name: '领取率', values: aggs.map((a) => ratio(a.claimed, a.count)) },
      { name: `配送后${windowDays.value}天充值率`, values: aggs.map((a) => ratio(a.postUsers, a.count)) },
    ],
    trimmed: m.size > keys.length,
  }
})

// ④ 配送后第一笔充值用了多久
const speed = computed(() => {
  const buckets = [
    { name: '1小时内', max: 1 },
    { name: '1-6小时', max: 6 },
    { name: '6-24小时', max: 24 },
    { name: '1-3天', max: 72 },
    { name: `3-${windowDays.value}天`, max: Infinity },
  ].filter((b) => b.max === Infinity || b.max < windowDays.value * 24)
  const counts = buckets.map(() => 0)
  for (const r of list.value) {
    const h = r.firstRechargeHours
    if (h === null || h === undefined) continue
    const i = buckets.findIndex((b) => h < b.max)
    counts[i >= 0 ? i : buckets.length - 1]++
  }
  return { categories: buckets.map((b) => b.name), series: [{ name: '人次', values: counts }] }
})

// ⑤ 按来源 / 标识
function groupTable(key: (r: RecallClaimRow) => string) {
  const m = new Map<string, RecallClaimRow[]>()
  for (const r of list.value) {
    const k = key(r)
    if (!m.has(k)) m.set(k, [])
    m.get(k)!.push(r)
  }
  return [...m.entries()].map(([name, rows]) => ({ name, a: aggregate(rows) })).sort((x, y) => y.a.count - x.a.count)
}
const bySource = computed(() => groupTable((r) => RECALL_SOURCE_LABELS[rowSource(r)]))
const byTag = computed(() => groupTable((r) => r.tag || '（无标识）'))
const byDistDate = computed(() => groupTable((r) => r.distributeTime.slice(0, 10)).sort((a, b) => (a.name < b.name ? 1 : -1)))
/** 只有一行的分组表没意义，不显示 */
const groupTables = computed(() =>
  [
    { title: '按配送日期', rows: byDistDate.value },
    { title: '按来源', rows: bySource.value },
    { title: '按标识', rows: byTag.value },
  ].filter((t) => t.rows.length > 1)
)
const netOf = (a: Agg) => a.postAmount - a.withdrawAmount - a.cost
</script>

<template>
  <div class="report">
    <div class="panel-card">
      <div class="panel-header">
        <span>📊 赠送效果报表</span>
        <div class="header-tools">
          <select v-model="sourceFilter" class="text-input">
            <option v-for="s in SOURCES" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
          <span class="tool-label">对比窗口</span>
          <select v-model.number="windowDays" class="text-input">
            <option :value="1">前后 1 天</option>
            <option :value="3">前后 3 天</option>
            <option :value="7">前后 7 天</option>
            <option :value="14">前后 14 天</option>
            <option :value="30">前后 30 天</option>
          </select>
        </div>
      </div>
      <div v-if="missingWindow" class="note text-red">⚠️ 查数据的程序还是旧版本，没有配送前后的充值数据，请更新数据端程序（连远程的请对方更新并重启）</div>
      <div v-else-if="loading" class="note">查询中...</div>
      <div v-else-if="list.length === 0" class="note">这段时间没有配送记录</div>
      <template v-else>
        <div class="kpis">
          <div class="kpi"><span>配送</span><b>{{ formatNumberWithCommas(total.count) }} 人次</b><em>{{ formatNumberWithCommas(total.users) }} 人</em></div>
          <div class="kpi"><span>领取率</span><b>{{ fmtPct(ratio(total.claimed, total.count)) }}</b><em>{{ formatNumberWithCommas(total.claimed) }} 人次领取</em></div>
          <div class="kpi"><span>赠送成本</span><b>{{ fmtMoney(total.cost) }}</b><em>领取 {{ fmtMoney(total.claimedAmount) }} + 超级加倍 {{ fmtMoney(total.superDoubleAmount) }}</em></div>
          <div class="kpi">
            <span>配送后 {{ windowDays }} 天充值率</span><b>{{ fmtPct(ratio(total.postUsers, total.count)) }}</b>
            <em>配送前 {{ windowDays }} 天 {{ fmtPct(ratio(total.preUsers, total.count)) }}</em>
          </div>
          <div class="kpi">
            <span>配送后 {{ windowDays }} 天充值</span><b>{{ fmtMoney(total.postAmount) }}</b>
            <em>配送前 {{ windowDays }} 天 {{ fmtMoney(total.preAmount) }}</em>
          </div>
          <div class="kpi">
            <span>充值 ÷ 成本</span><b>{{ total.cost > 0 ? `${ratio(total.postAmount, total.cost).toFixed(2)} 倍` : '-' }}</b>
            <em>每送出 1 块带来的配送后充值</em>
          </div>
          <div class="kpi">
            <span>配送后 {{ windowDays }} 天提现</span><b>{{ fmtMoney(total.withdrawAmount) }}</b>
            <em>{{ formatNumberWithCommas(total.withdrawUsers) }} 人次有提现</em>
          </div>
          <div class="kpi" :class="netOf(total) >= 0 ? 'kpi-good' : 'kpi-bad'">
            <span>净入金</span><b>{{ fmtMoney(netOf(total)) }}</b>
            <em>配送后充值 − 提现 − 赠送成本</em>
          </div>
        </div>
        <div v-if="incomplete" class="note text-xs">
          ⏳ 有 {{ formatNumberWithCommas(incomplete) }} 条配送还没满 {{ windowDays }} 天，配送后充值还会继续增加。
        </div>
      </template>
    </div>

    <template v-if="!missingWindow && list.length">
      <div class="grid2">
        <div class="panel-card chart-card">
          <div class="chart-title">配送前后充值率对比</div>
          <div class="chart-sub">同一批人：配送前 {{ windowDays }} 天 vs 配送后 {{ windowDays }} 天有充值的占比；看领取的人是不是更愿意充值</div>
          <GiftBarChart :categories="lift.categories" :series="lift.series" :format="fmtPct" :axis-format="axisPct" />
        </div>
        <div class="panel-card chart-card">
          <div class="chart-title">配送后多久开始充值</div>
          <div class="chart-sub">配送后 {{ windowDays }} 天内有充值的人次，按第一笔充值离配送的时间分</div>
          <GiftBarChart :categories="speed.categories" :series="speed.series" :format="(v) => formatNumberWithCommas(v)" />
        </div>
      </div>

      <div v-if="missingEvents" class="panel-card note text-red">
        ⚠️ 查数据的程序还是旧版本，没有配送后每笔充值的明细，每日趋势画不出来，请更新数据端程序（连远程的请对方更新并重启）
      </div>
      <template v-else-if="daily.length">
        <div class="grid2">
          <div class="panel-card chart-card">
            <div class="chart-title">每日领取率和充值率</div>
            <div class="chart-sub">按自然日：累计领取率 = 到这天为止领取的人次 ÷ 已配送人次；当天充值率 = 这天有充值的人 ÷ 已配送的人（只算配送后 {{ windowDays }} 天内的充值）</div>
            <GiftLineChart :categories="dailyChart.categories" :series="dailyChart.rates" :format="fmtPct" :axis-format="axisPct" />
          </div>
          <div class="panel-card chart-card">
            <div class="chart-title">配送后第 N 天</div>
            <div class="chart-sub">D0 = 配送后 24 小时内，D1 = 48 小时内……累计到这天的领取率、充值率；还没到第 N 天的配送不算。对比已领取 / 未领取的人充值率差多少</div>
            <GiftLineChart :categories="byOffset.categories" :series="byOffset.series" :format="fmtPct" :axis-format="axisPct" />
          </div>
        </div>
        <div class="grid2">
          <div class="panel-card chart-card">
            <div class="chart-title">每日赠送成本 vs 充值</div>
            <div class="chart-sub">成本按领取 / 超级加倍发生的那天算；充值 = 收到赠送的人这天的充值（配送后 {{ windowDays }} 天内，同一笔不重复算）</div>
            <GiftBarChart :categories="dailyChart.categories" :series="dailyChart.money" :format="fmtMoney" />
          </div>
          <div class="panel-card chart-card">
            <div class="chart-title">累计赠送成本 vs 累计充值</div>
            <div class="chart-sub">两条线的差距就是到这天为止「充值减成本」，充值线一直在成本线上面才算划算</div>
            <GiftLineChart :categories="dailyChart.categories" :series="dailyChart.cum" :format="fmtMoney" />
          </div>
        </div>
        <div class="panel-card">
          <div class="chart-title pad">每日明细</div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th class="text-right">当天配送</th>
                  <th class="text-right">当天领取</th>
                  <th class="text-right">累计领取率</th>
                  <th class="text-right">当天充值人数</th>
                  <th class="text-right">当天充值率</th>
                  <th class="text-right">当天充值</th>
                  <th class="text-right">当天成本</th>
                  <th class="text-right">累计充值 ÷ 累计成本</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="d in [...daily].reverse()" :key="d.date">
                  <td class="mono">{{ d.date }}</td>
                  <td class="text-right mono">{{ d.dist ? formatNumberWithCommas(d.dist) : '-' }}</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(d.claimed) }}</td>
                  <td class="text-right mono">{{ fmtPct(ratio(d.claimedCum, d.distCum)) }}</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(d.rechargeUsers) }}</td>
                  <td class="text-right mono">{{ fmtPct(ratio(d.rechargeUsers, d.usersCum)) }}</td>
                  <td class="text-right mono">{{ fmtMoney(d.rechargeAmount) }}</td>
                  <td class="text-right mono">{{ fmtMoney(d.cost) }}</td>
                  <td class="text-right mono">{{ d.costCum > 0 ? `${ratio(d.rechargeCum, d.costCum).toFixed(2)} 倍` : '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>

      <div v-if="byAmount.categories.length > 1" class="panel-card chart-card">
        <div class="chart-title">不同配送金额的效果</div>
        <div class="chart-sub">括号里是人次{{ byAmount.trimmed ? '；金额种类太多，只显示人次最多的 8 种' : '' }}</div>
        <GiftBarChart :categories="byAmount.categories" :series="byAmount.series" :format="fmtPct" :axis-format="axisPct" />
      </div>

      <div v-for="t in groupTables" :key="t.title" class="panel-card">
        <div class="chart-title pad">{{ t.title }}</div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>{{ t.title.slice(1) }}</th>
                <th class="text-right">配送人次</th>
                <th class="text-right">配送金额</th>
                <th class="text-right">领取率</th>
                <th class="text-right">赠送成本</th>
                <th class="text-right">配送前{{ windowDays }}天充值率</th>
                <th class="text-right">配送后{{ windowDays }}天充值率</th>
                <th class="text-right">提升</th>
                <th class="text-right">配送后{{ windowDays }}天充值</th>
                <th class="text-right">充值 ÷ 成本</th>
                <th class="text-right">配送后{{ windowDays }}天提现</th>
                <th class="text-right">净入金</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="g in t.rows" :key="g.name">
                <td>{{ g.name }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(g.a.count) }}</td>
                <td class="text-right mono">{{ fmtMoney(g.a.amount) }}</td>
                <td class="text-right mono">{{ fmtPct(ratio(g.a.claimed, g.a.count)) }}</td>
                <td class="text-right mono">{{ fmtMoney(g.a.cost) }}</td>
                <td class="text-right mono">{{ fmtPct(ratio(g.a.preUsers, g.a.count)) }}</td>
                <td class="text-right mono">{{ fmtPct(ratio(g.a.postUsers, g.a.count)) }}</td>
                <td
                  class="text-right mono"
                  :class="ratio(g.a.postUsers, g.a.count) - ratio(g.a.preUsers, g.a.count) >= 0 ? 'text-emerald' : 'text-red'"
                >
                  {{ ((ratio(g.a.postUsers, g.a.count) - ratio(g.a.preUsers, g.a.count)) * 100).toFixed(1) }} 个百分点
                </td>
                <td class="text-right mono">{{ fmtMoney(g.a.postAmount) }}</td>
                <td class="text-right mono">{{ g.a.cost > 0 ? `${ratio(g.a.postAmount, g.a.cost).toFixed(2)} 倍` : '-' }}</td>
                <td class="text-right mono">{{ fmtMoney(g.a.withdrawAmount) }}</td>
                <td class="text-right mono" :class="netOf(g.a) >= 0 ? 'text-emerald' : 'text-red'">{{ fmtMoney(netOf(g.a)) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="note text-xs text-muted">
        说明：每条配送单独看前后 {{ windowDays }} 天（同一个人送了几次就算几次）；只是前后对比，不能完全说明是赠送带来的充值，
        召回的会员配送前本来就很少充值，提升会更明显。充值数据来自查数据那台电脑同步到的充值记录。
      </div>
    </template>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
.report {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.header-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

.tool-label {
  font-weight: 600;
  color: #475569;
  font-size: 12px;
  white-space: nowrap;
  flex-shrink: 0;
}

.text-input {
  width: auto;
  flex-shrink: 0;
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.note {
  padding: 10px 16px;
  font-size: 12.5px;
  color: #334155;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 10px;
  padding: 12px 16px;
}

.kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
  font-size: 12px;
  color: #64748b;
}

.kpi b {
  font-size: 18px;
  color: #0f172a;
  font-variant-numeric: tabular-nums;
}

.kpi-good b {
  color: #047857;
}

.kpi-bad b {
  color: #b91c1c;
}

.kpi em {
  font-style: normal;
  font-size: 11.5px;
  color: #64748b;
}

.grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 14px;
}

.chart-card {
  padding: 12px 16px 8px;
  min-width: 0;
}

.chart-title {
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}

.chart-title.pad {
  padding: 12px 16px 6px;
}

.chart-sub {
  margin: 2px 0 8px;
  font-size: 11.5px;
  color: #64748b;
}
</style>
