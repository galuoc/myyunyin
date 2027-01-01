<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { formatRatioValue, formatNumberWithCommas } from '../../tab3/utils/formatters'
import {
  type ExcelCellItem,
  buildWorksheetXml,
  triggerMultiSheetXlsxDownload,
} from '../../tab3/utils/excelExport'
import { buildUsdNoteSheet } from '../../tab3/utils/fourTabComputations'
import Tab5GiftCohortUsersDialog from './Tab5GiftCohortUsersDialog.vue'
import Tab5PatronUsersDialog from './Tab5PatronUsersDialog.vue'

const props = defineProps<{
  items: any[]
  giftCohort: any[]
  /** 养客 vs 非养客 留存对比（实时）；undefined = 数据端旧版本，不显示 */
  retention?: any[]
  startDate: string
  endDate: string
  /** Tab6 远程查看：会员明细经共享服务查对方电脑 */
  remote?: boolean
  /** 金额已换算成 USD 时的汇率说明：导出时表名、文件名标 USD，并多一张说明表 */
  usdNote?: string
}>()

const selectedDate = ref('')

watch(
  () => props.items,
  (list) => {
    if (!list || list.length === 0) return
    if (!selectedDate.value || !list.some((i) => i.targetDate === selectedDate.value)) {
      selectedDate.value = list[0].targetDate
    }
  },
  { immediate: true }
)

const currentAnalysis = computed(() => {
  if (!props.items || props.items.length === 0) return null
  return props.items.find((i) => i.targetDate === selectedDate.value) || props.items[0]
})

// 快照生成时间按 UTC+7 显示
/** 养客金额口径：新快照 = 关闭时实际使用金额，旧快照 = 开启时预设额度 */
const basisTitle = (item: any) =>
  item.patronAmountBasis === 'closeDay'
    ? '这天关闭（手动关闭 / 达成条件关闭 / 超时关闭）的养客实际使用金额，前几天开、这天关的也算这天；首存 / 二存 / 三存按配对的那次开启分'
    : '这天的快照生成得早，金额是手动开启时的预设额度（不是实际使用金额）'

function formatSnapshotAt(ts: number): string {
  return new Date(ts + 7 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')
}

// ===== 新人赠送六存效果 =====
const STAGE_LABELS = ['首存', '二存', '三存', '四存', '五存', '六存']
const giftSelectedDate = ref('')
// 点击某天「首存人数」弹出会员明细
const giftUsersDate = ref('')
// 点击某天「首存养客人数」弹出养客会员明细
const patronUsersDate = ref('')

const giftCohortTotal = computed(() => {
  const list = props.giftCohort || []
  if (list.length === 0) return null
  const sum = (fn: (x: any) => number) => list.reduce((s, x) => s + fn(x), 0)
  return {
    targetDate: '区间合计',
    daysSince: null,
    firstDepositCount: sum((x) => x.firstDepositCount),
    giftUserCount: sum((x) => x.giftUserCount),
    stages: STAGE_LABELS.map((_, i) => ({
      stage: i + 1,
      depositUsers: sum((x) => x.stages[i].depositUsers),
      depositAmount: sum((x) => x.stages[i].depositAmount),
      giftUsers: sum((x) => x.stages[i].giftUsers),
      giftClaimedUsers: sum((x) => x.stages[i].giftClaimedUsers),
      giftClaimedAmount: sum((x) => x.stages[i].giftClaimedAmount),
    })),
    fullGiftUsers: sum((x) => x.fullGiftUsers),
    fullGiftThenDepositUsers: sum((x) => x.fullGiftThenDepositUsers),
    giftClaimedAmount: sum((x) => x.giftClaimedAmount),
    totalDepositAmount: sum((x) => x.totalDepositAmount),
    afterGiftDepositAmount: sum((x) => x.afterGiftDepositAmount),
  }
})

// 选中某个首存日期看分阶段漏斗，未选中时看区间合计
const giftFunnelRow = computed<any>(() => {
  const list = props.giftCohort || []
  return list.find((x) => x.targetDate === giftSelectedDate.value) || giftCohortTotal.value
})

function ratio(a: number, b: number): number {
  return b > 0 ? a / b : 0
}

function stageUsers(row: any, stage: number): number {
  return row.stages[stage - 1].depositUsers
}

// ===== 养客 vs 非养客 留存对比 =====
type RetGroup = {
  users: number
  sameDayRepeat: number
  d1: number | null
  d3: number | null
  d7: number | null
  deposit2: number
  deposit3: number
  deposit4: number
  withdrawUsers: number
  totalRechargeAmount: number
  netAmount: number
}
/** 表格列：key 为分子字段，rate = 占本组人数 */
const RET_RATE_COLS: { key: keyof RetGroup; label: string; title: string }[] = [
  { key: 'sameDayRepeat', label: '当天复充', title: '首充当天充了 2 笔及以上' },
  { key: 'd1', label: '次日复充', title: '首充后第 1 天有成功充值（这天还没过完显示 -）' },
  { key: 'd3', label: '3日内复充', title: '首充后第 1~3 天有成功充值（还没满 3 天显示 -）' },
  { key: 'd7', label: '7日内复充', title: '首充后第 1~7 天有成功充值（还没满 7 天显示 -）' },
  { key: 'deposit2', label: '二存率', title: '到现在累计充值 ≥ 2 笔' },
  { key: 'deposit3', label: '三存率', title: '到现在累计充值 ≥ 3 笔' },
  { key: 'deposit4', label: '四存率', title: '到现在累计充值 ≥ 4 笔' },
  { key: 'withdrawUsers', label: '提现率', title: '到现在提过现' },
]

/** 区间合计：次日 / 3 日 / 7 日只算观察期已满的日期（分母也只算这些天的人） */
const retentionTotal = computed(() => {
  const list = props.retention || []
  if (list.length === 0) return null
  const sumGroup = (pick: (r: any) => RetGroup) => {
    const g: any = { users: 0, sameDayRepeat: 0, deposit2: 0, deposit3: 0, deposit4: 0, withdrawUsers: 0, totalRechargeAmount: 0, netAmount: 0 }
    const win: Record<string, { n: number; d: number }> = { d1: { n: 0, d: 0 }, d3: { n: 0, d: 0 }, d7: { n: 0, d: 0 } }
    for (const r of list) {
      const x = pick(r)
      for (const k of Object.keys(g)) g[k] += Number((x as any)[k] ?? 0)
      for (const k of ['d1', 'd3', 'd7']) {
        if ((x as any)[k] === null || (x as any)[k] === undefined) continue
        win[k].n += (x as any)[k]
        win[k].d += x.users
      }
    }
    g.win = win
    return g
  }
  return { targetDate: '区间合计', patron: sumGroup((r) => r.patron), nonPatron: sumGroup((r) => r.nonPatron) }
})

/** 某组某指标的比例（null = 观察期没过完 / 没人） */
function retRate(g: any, key: keyof RetGroup): number | null {
  if (!g) return null
  if (g.win && (key === 'd1' || key === 'd3' || key === 'd7')) {
    return g.win[key].d > 0 ? g.win[key].n / g.win[key].d : null
  }
  const v = g[key]
  if (v === null || v === undefined || !g.users) return null
  return v / g.users
}
function retRateText(g: any, key: keyof RetGroup): string {
  const r = retRate(g, key)
  return r === null ? '-' : formatRatioValue(r)
}
/** 养客比非养客高 / 低多少个百分点 */
function retDiff(row: any, key: keyof RetGroup): { text: string; cls: string } | null {
  const a = retRate(row.patron, key)
  const b = retRate(row.nonPatron, key)
  if (a === null || b === null) return null
  const pp = (a - b) * 100
  return { text: `${pp >= 0 ? '+' : ''}${pp.toFixed(1)}`, cls: pp > 0.05 ? 'text-emerald' : pp < -0.05 ? 'text-red' : '' }
}
function retAvg(g: any, key: 'totalRechargeAmount' | 'netAmount'): string {
  return g?.users ? formatNumberWithCommas(Number((g[key] / g.users).toFixed(2))) : '-'
}
function retShare(row: any, which: 'patron' | 'nonPatron'): string {
  const all = row.patron.users + row.nonPatron.users
  return all ? formatRatioValue(row[which].users / all) : '-'
}
const retentionRows = computed(() => [...(retentionTotal.value ? [retentionTotal.value] : []), ...(props.retention || [])])

function downloadCombinedExcel() {
  const list = props.items || []
  if (list.length === 0 && (props.giftCohort || []).length === 0 && (props.retention || []).length === 0) return

  const sheet1Headers = [
    '日期',
    '首存人数',
    '首存养客人数',
    '首存养客金额',
    '养客提现人数',
    '养客提现比例',
    '养客提现复存人数',
    '养客提现复存比例',
    '养客二存',
    '二存养客金额',
    '二存比例',
    '二存后首提人数',
    '二存后首提占首存比例',
    '养客三存',
    '三存养客金额',
    '三存比例',
    '四存比例',
  ]
  const sheet1Rows: (string | number)[][] = [sheet1Headers]
  for (const r of list) {
    const m = r.byRegisterOnly
    sheet1Rows.push([
      r.targetDate,
      r.firstDepositCount,
      r.patronManualOpenCount,
      r.presetGiftAmountTotal,
      m.withdrawCount,
      formatRatioValue(m.withdrawRatio),
      m.withdrawRedepositCount,
      formatRatioValue(m.withdrawRedepositRatio),
      m.deposit2Count,
      r.secondDepositPatronAmountTotal,
      formatRatioValue(m.deposit2Ratio),
      r.deposit2ThenFirstWithdrawCount,
      formatRatioValue(r.deposit2ThenFirstWithdrawRatio),
      m.deposit3Count,
      r.thirdDepositPatronAmountTotal ?? '-',
      formatRatioValue(m.deposit3Ratio),
      m.deposit4Ratio === undefined ? '-' : formatRatioValue(m.deposit4Ratio),
    ])
  }

  const sheet2Headers = [
    '日期',
    '充值总额',
    '投注总额',
    '流水倍数',
    '活动彩金',
    '养客总金额',
    '游戏盈利',
    '实际盈利',
    '利润点',
  ]
  const sheet2Rows: (string | number | ExcelCellItem)[][] = [sheet2Headers]
  for (const r of list) {
    const p = r.profitSummary
    sheet2Rows.push([
      p.targetDate,
      p.totalDepositAmount,
      p.totalBetAmount,
      Number(p.turnoverMultiple.toFixed(2)),
      p.activityPrizeAmount,
      p.patronQuotaAmount,
      { value: p.gameProfitAmount, signed: true },
      { value: p.actualProfitAmount, signed: true },
      { value: formatRatioValue(p.profitRate), signed: true },
    ])
  }

  const sheets = [
    {
      name: '首存养客统计表',
      xml: buildWorksheetXml(
        sheet1Rows,
        [16, 14, 16, 18, 16, 16, 18, 18, 14, 18, 14, 18, 22, 14, 18, 14, 14],
        1
      ),
    },
    {
      name: '养客盈利统计表',
      xml: buildWorksheetXml(sheet2Rows, [16, 20, 20, 14, 18, 18, 18, 18, 14], 8),
    },
  ]

  if (retentionRows.value.length > 0) {
    const rRows: (string | number)[][] = [
      ['首充日期', '分组', '人数', '占首存', ...RET_RATE_COLS.map((c) => c.label), '人均充值', '人均充提差'],
    ]
    for (const r of retentionRows.value) {
      for (const [label, which] of [['养客', 'patron'], ['非养客', 'nonPatron']] as const) {
        const g = r[which]
        rRows.push([
          r.targetDate,
          label,
          g.users,
          retShare(r, which),
          ...RET_RATE_COLS.map((c) => retRateText(g, c.key)),
          g.users ? Number((g.totalRechargeAmount / g.users).toFixed(2)) : '-',
          g.users ? Number((g.netAmount / g.users).toFixed(2)) : '-',
        ])
      }
    }
    sheets.push({
      name: '养客vs非养客留存',
      xml: buildWorksheetXml(rRows, [14, 10, 10, 10, ...RET_RATE_COLS.map(() => 12), 16, 16], 1),
    })
  }

  const cohortRows = [...(props.giftCohort || []), ...(giftCohortTotal.value ? [giftCohortTotal.value] : [])]
  if (cohortRows.length > 0) {
    const gRows: (string | number)[][] = [
      [
        '首存日期',
        '距今天数',
        '首存人数',
        '优惠发布人数',
        ...STAGE_LABELS.slice(1).flatMap((l) => [`${l}人数`, `${l}比例`]),
        '五存→六存',
        '领满5次赠送',
        '领满后再充值',
        '已领赠送金额',
        '充值总额',
        '六存及以上充值',
        '赠送/充值',
      ],
    ]
    for (const r of cohortRows) {
      gRows.push([
        r.targetDate,
        r.daysSince ?? '',
        r.firstDepositCount,
        r.giftUserCount,
        ...[2, 3, 4, 5, 6].flatMap((n) => [
          stageUsers(r, n),
          formatRatioValue(ratio(stageUsers(r, n), r.giftUserCount)),
        ]),
        formatRatioValue(ratio(stageUsers(r, 6), stageUsers(r, 5))),
        r.fullGiftUsers,
        r.fullGiftThenDepositUsers,
        r.giftClaimedAmount,
        r.totalDepositAmount,
        r.afterGiftDepositAmount,
        formatRatioValue(ratio(r.giftClaimedAmount, r.totalDepositAmount)),
      ])
    }
    sheets.push({
      name: '新人赠送六存效果',
      xml: buildWorksheetXml(gRows, [14, 10, 10, 12, ...Array(10).fill(10), 12, 12, 14, 16, 18, 18, 12], 1),
    })
  }

  const cur = currentAnalysis.value
  if (cur?.deposit2ThenWithdrawUsers?.length > 0) {
    const d2Rows: (string | number)[][] = [
      [
        '序号',
        '会员ID',
        '会员账号',
        '注册渠道',
        '注册时间',
        '首充时间',
        '首充金额',
        '成功二存时间',
        '二存金额',
        '首次提现成功时间',
        '首提金额',
        '充值次数',
        '提现次数',
        '总充值金额',
        '总提现金额',
        '点控档位',
      ],
    ]
    for (const u of cur.deposit2ThenWithdrawUsers) {
      d2Rows.push([
        u.seq,
        u.userId,
        u.account,
        u.channelSource,
        u.regTime,
        u.firstRechargeTime,
        u.firstRechargeMoney,
        u.secondRechargeTime,
        u.secondRechargeMoney,
        u.firstWithdrawTime,
        u.firstWithdrawMoney,
        u.rechargeTimes,
        u.withdrawTimes,
        u.totalRecharge,
        u.totalWithdraw,
        u.patronSpeed,
      ])
    }
    sheets.push({
      name: `二存后首提养客会员_${cur.targetDate}`.slice(0, 31),
      xml: buildWorksheetXml(
        d2Rows,
        [8, 14, 24, 16, 20, 20, 16, 20, 16, 20, 16, 12, 12, 16, 16, 12],
        1
      ),
    })
  }

  if (cur?.unmatchedFirstDepositUsers?.length > 0) {
    const uRows: (string | number)[][] = [
      [
        '序号',
        '会员ID',
        '会员账号',
        '注册来源',
        '注册渠道',
        '注册时间',
        '首充时间',
        '首充金额',
        '充值次数',
        '提现次数',
        '总充值金额',
        '总提现金额',
        '总充提差额',
        '总余额',
        '最后活跃时间',
      ],
    ]
    for (const u of cur.unmatchedFirstDepositUsers) {
      uRows.push([
        u.seq,
        u.userId,
        u.account,
        u.registerSource,
        u.registerChannelName,
        u.regTime,
        u.firstRechargeTime,
        u.firstRechargeMoney,
        u.rechargeTimes,
        u.withdrawTimes,
        u.totalRecharge,
        u.totalWithdraw,
        u.totalRechargeSubWithdraw,
        u.totalBalance,
        u.lastActiveTime,
      ])
    }
    sheets.push({
      name: `未进养客首充会员_${cur.targetDate}`.slice(0, 31),
      xml: buildWorksheetXml(
        uRows,
        [8, 14, 24, 14, 16, 20, 20, 16, 12, 12, 16, 16, 16, 14, 20],
        1
      ),
    })
  }

  if (props.usdNote) {
    // 统计表已换算 USD；会员明细是另外查的，仍是本币
    for (const sh of sheets) {
      const isDetail = sh.name.includes('会员_')
      sh.name = (isDetail ? `${sh.name}(本币)` : `${sh.name}(USD)`).slice(0, 31)
    }
    sheets.push({
      name: '币种说明',
      xml: buildUsdNoteSheet(props.usdNote, ['会员明细表（表名带「本币」的）没有换算，仍是印尼盾 / 越南盾']),
    })
  }
  triggerMultiSheetXlsxDownload(
    sheets,
    `首存养客综合分析报表${props.usdNote ? '_USD' : ''}_${props.startDate}_${props.endDate}.xlsx`
  )
}
</script>

<template>
  <div class="panel-card">
    <div class="panel-header filter-header">
      <div class="inline-filters">
        <span>🎯 本地 SQLite 首充养客统计分析</span>
        <span class="panel-note">
          每日快照：每天 12:00 (UTC+7) 后生成截至昨天的数据，生成后不再变动（{{ startDate }} ~ {{ endDate }} · 共 {{ items.length }} 天 ·
          活动彩金=日运营报表赠送总额−测试层级彩金）
        </span>
      </div>
      <div class="inline-filters">
        <button class="btn-mini export-btn" :disabled="items.length === 0 && giftCohort.length === 0 && !(retention || []).length"
          @click="downloadCombinedExcel">
          📥 导出 Excel (.xlsx)
        </button>
      </div>
    </div>

    <div class="patron-body">
      <!-- 1. 首存养客统计表 -->
      <div class="sub-card">
        <div class="sub-header">
          <span>📊 首存养客统计表</span>
          <span v-if="currentAnalysis" class="panel-note">
            当前选中 <b>{{ currentAnalysis.targetDate }}</b>
            <template v-if="currentAnalysis.snapshotAt">（快照 {{ formatSnapshotAt(currentAnalysis.snapshotAt)
            }}）</template>
            · 首充:
            <b>{{ currentAnalysis.firstDepositCount }}</b> | 养客人数:
            <b class="highlight-blue">{{ currentAnalysis.patronTotalCount ?? currentAnalysis.patronManualOpenCount }}</b> | 首存养客:
            <b class="text-emerald">{{ formatNumberWithCommas(currentAnalysis.presetGiftAmountTotal) }}</b> | 二存养客:
            <b class="text-emerald">{{ formatNumberWithCommas(currentAnalysis.secondDepositPatronAmountTotal) }}</b> | 三存养客:
            <b class="text-emerald">{{ currentAnalysis.thirdDepositPatronAmountTotal === undefined ? '-' : formatNumberWithCommas(currentAnalysis.thirdDepositPatronAmountTotal) }}</b> |
            未进养客:
            <b class="text-red">{{ currentAnalysis.unmatchedFirstDepositUsers?.length ?? 0 }}</b>
          </span>
        </div>
        <div class="panel-note basis-note">
          养客金额（首存 / 二存 / 三存 / 养客总）= 当天关闭（手动关闭 / 达成条件关闭 / 超时关闭）的实际使用金额，昨天开、今天关的算今天，还没关闭的不算；
          首存 / 二存 / 三存按配对的那次开启分（开启那天是首充日的第 1 次 = 首存，第 3 次及以后 = 三存）；
          改口径之前生成的快照还是开启时的预设额度，鼠标放在金额上可以看是哪种
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="text-right">首存人数</th>
                <th class="text-right">首存养客人数</th>
                <th class="text-right">首存养客金额</th>
                <th class="text-right">养客提现人数</th>
                <th class="text-right">养客提现比例</th>
                <th class="text-right">养客提现复存人数</th>
                <th class="text-right">养客提现复存比例</th>
                <th class="text-right">养客二存</th>
                <th class="text-right">二存养客金额</th>
                <th class="text-right">二存比例</th>
                <th class="text-right">二存后首提人数</th>
                <th class="text-right">二存后首提占首存比例</th>
                <th class="text-right">养客三存</th>
                <th class="text-right">三存养客金额</th>
                <th class="text-right">三存比例</th>
                <th class="text-right">四存比例</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="items.length === 0">
                <td colspan="17" class="empty-cell">当前日期区间暂无首充养客快照（每天 12:00 后生成昨天的数据）</td>
              </tr>
              <tr v-for="item in items" :key="item.targetDate" class="clickable-row"
                :class="{ 'row-active': item.targetDate === selectedDate }" @click="selectedDate = item.targetDate">
                <td class="mono font-bold">{{ item.targetDate }}</td>
                <td class="text-right mono">{{ item.firstDepositCount }}</td>
                <td class="text-right mono highlight-blue">
                  <span class="link-cell" title="查看这天的首存养客会员（会员信息、充值情况）" @click.stop="patronUsersDate = item.targetDate">{{ item.patronManualOpenCount }}</span>
                </td>
                <td class="text-right mono text-emerald" :title="basisTitle(item)">
                  {{ formatNumberWithCommas(item.presetGiftAmountTotal) }}
                </td>
                <td class="text-right mono">{{ item.byRegisterOnly.withdrawCount }}</td>
                <td class="text-right mono">{{ formatRatioValue(item.byRegisterOnly.withdrawRatio) }}</td>
                <td class="text-right mono">{{ item.byRegisterOnly.withdrawRedepositCount }}</td>
                <td class="text-right mono">
                  {{ formatRatioValue(item.byRegisterOnly.withdrawRedepositRatio) }}
                </td>
                <td class="text-right mono">{{ item.byRegisterOnly.deposit2Count }}</td>
                <td class="text-right mono text-emerald" :title="basisTitle(item)">
                  {{ formatNumberWithCommas(item.secondDepositPatronAmountTotal) }}
                </td>
                <td class="text-right mono">{{ formatRatioValue(item.byRegisterOnly.deposit2Ratio) }}</td>
                <td class="text-right mono text-emerald font-bold">
                  {{ item.deposit2ThenFirstWithdrawCount }}
                </td>
                <td class="text-right mono text-emerald font-bold">
                  {{ formatRatioValue(item.deposit2ThenFirstWithdrawRatio) }}
                </td>
                <td class="text-right mono">{{ item.byRegisterOnly.deposit3Count }}</td>
                <td class="text-right mono text-emerald" :title="basisTitle(item)">
                  {{ item.thirdDepositPatronAmountTotal === undefined ? '-' : formatNumberWithCommas(item.thirdDepositPatronAmountTotal) }}
                </td>
                <td class="text-right mono">{{ formatRatioValue(item.byRegisterOnly.deposit3Ratio) }}</td>
                <td class="text-right mono" :title="item.byRegisterOnly.deposit4Count === undefined ? '这天的快照生成得早，没有四存数据' : `养客四存 ${item.byRegisterOnly.deposit4Count} 人`">
                  {{ item.byRegisterOnly.deposit4Ratio === undefined ? '-' : formatRatioValue(item.byRegisterOnly.deposit4Ratio) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 养客 vs 非养客 留存对比（实时） -->
      <div v-if="retention" class="sub-card">
        <div class="sub-header">
          <span>🆚 养客 vs 非养客 留存对比（实时）</span>
          <span class="panel-note">
            每个首充日期的首充会员分两组：养客 = 首充当天进过养客表，其余为非养客 | 复充按充值成功日期算，观察期没满显示 - |
            养客行下面的小字 = 比非养客高 / 低多少个百分点 | 随会员后续充值变化
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table ret-table">
            <thead>
              <tr>
                <th>首充日期</th>
                <th>分组</th>
                <th class="text-right">人数</th>
                <th class="text-right">占首存</th>
                <th v-for="c in RET_RATE_COLS" :key="c.key" class="text-right" :title="c.title">{{ c.label }}</th>
                <th class="text-right" title="本组会员到现在的累计充值 ÷ 人数">人均充值</th>
                <th class="text-right" title="本组会员到现在的累计（充值 − 提现）÷ 人数">人均充提差</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="retentionRows.length === 0">
                <td :colspan="6 + RET_RATE_COLS.length" class="empty-cell">当前日期区间暂无首充会员</td>
              </tr>
              <template v-for="r in retentionRows" :key="`ret-${r.targetDate}`">
                <tr :class="{ 'ret-total': r.targetDate === '区间合计' }">
                  <td rowspan="2" class="mono font-bold ret-date">{{ r.targetDate }}</td>
                  <td class="ret-patron">养客</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(r.patron.users) }}</td>
                  <td class="text-right mono">{{ retShare(r, 'patron') }}</td>
                  <td v-for="c in RET_RATE_COLS" :key="c.key" class="text-right mono">
                    {{ retRateText(r.patron, c.key) }}
                    <span v-if="retDiff(r, c.key)" class="ratio-sub" :class="retDiff(r, c.key)!.cls">{{ retDiff(r, c.key)!.text }}</span>
                  </td>
                  <td class="text-right mono">{{ retAvg(r.patron, 'totalRechargeAmount') }}</td>
                  <td class="text-right mono">{{ retAvg(r.patron, 'netAmount') }}</td>
                </tr>
                <tr :class="['ret-second', { 'ret-total': r.targetDate === '区间合计' }]">
                  <td class="text-muted">非养客</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(r.nonPatron.users) }}</td>
                  <td class="text-right mono">{{ retShare(r, 'nonPatron') }}</td>
                  <td v-for="c in RET_RATE_COLS" :key="c.key" class="text-right mono">{{ retRateText(r.nonPatron, c.key) }}</td>
                  <td class="text-right mono">{{ retAvg(r.nonPatron, 'totalRechargeAmount') }}</td>
                  <td class="text-right mono">{{ retAvg(r.nonPatron, 'netAmount') }}</td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 2. 养客盈利统计表 -->
      <div class="sub-card">
        <div class="sub-header">
          <span>💰 养客盈利统计表</span>
          <span class="panel-note">
            流水倍数=投注/充值 | 活动彩金=日运营giftTotal−测试彩金 | 游戏盈利=投注×0.04 | 实际盈利=游戏盈利-活动彩金-养客总（已关闭的实际使用金额） | 利润点=实际盈利/充值
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>日期</th>
                <th class="text-right">充值总额</th>
                <th class="text-right">投注总额</th>
                <th class="text-right">流水倍数</th>
                <th class="text-right">活动彩金</th>
                <th class="text-right">养客总</th>
                <th class="text-right">游戏盈利</th>
                <th class="text-right">实际盈利</th>
                <th class="text-right">利润点</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="items.length === 0">
                <td colspan="9" class="empty-cell">当前日期区间暂无盈利统计数据</td>
              </tr>
              <tr v-for="item in items" :key="`profit-${item.targetDate}`" class="clickable-row"
                :class="{ 'row-active': item.targetDate === selectedDate }" @click="selectedDate = item.targetDate">
                <td class="mono font-bold">{{ item.profitSummary.targetDate }}</td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(item.profitSummary.totalDepositAmount) }}
                </td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(item.profitSummary.totalBetAmount) }}
                </td>
                <td class="text-right mono highlight-blue">
                  {{ item.profitSummary.turnoverMultiple.toFixed(2) }}
                </td>
                <td class="text-right mono highlight-purple">
                  {{ formatNumberWithCommas(item.profitSummary.activityPrizeAmount) }}
                </td>
                <td class="text-right mono text-emerald" :title="basisTitle(item)">
                  {{ formatNumberWithCommas(item.profitSummary.patronQuotaAmount) }}
                </td>
                <td class="text-right mono font-bold"
                  :class="item.profitSummary.gameProfitAmount >= 0 ? 'text-emerald' : 'text-red'">
                  {{
                    item.profitSummary.gameProfitAmount > 0
                      ? `+${formatNumberWithCommas(item.profitSummary.gameProfitAmount)}`
                      : formatNumberWithCommas(item.profitSummary.gameProfitAmount)
                  }}
                </td>
                <td class="text-right mono font-bold"
                  :class="item.profitSummary.actualProfitAmount >= 0 ? 'text-emerald' : 'text-red'">
                  {{
                    item.profitSummary.actualProfitAmount > 0
                      ? `+${formatNumberWithCommas(item.profitSummary.actualProfitAmount)}`
                      : formatNumberWithCommas(item.profitSummary.actualProfitAmount)
                  }}
                </td>
                <td class="text-right mono font-bold"
                  :class="item.profitSummary.profitRate >= 0 ? 'text-emerald' : 'text-red'">
                  {{
                    item.profitSummary.profitRate > 0
                      ? `+${formatRatioValue(item.profitSummary.profitRate)}`
                      : formatRatioValue(item.profitSummary.profitRate)
                  }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 新人赠送六存效果（实时） -->
      <div class="sub-card">
        <div class="sub-header">
          <span>🎁 新人赠送六存效果</span>
          <span class="panel-note">
            点击首存人数可查看会员明细 | 实时计算，随用户后续充值变化 | 统计对象=当天首存且当天发放过「新人福利充值」赠送的会员（只算首存当天发的赠送） | 比例=达到该存人数/优惠发布人数 |
            五存→六存=赠送结束后的留存
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>首存日期</th>
                <th class="text-right">距今</th>
                <th class="text-right">首存人数</th>
                <th class="text-right">优惠发布人数</th>
                <th v-for="l in STAGE_LABELS.slice(1)" :key="l" class="text-right">{{ l }}</th>
                <th class="text-right">五存→六存</th>
                <th class="text-right">领满5次</th>
                <th class="text-right">领满后再充</th>
                <th class="text-right">已领赠送</th>
                <th class="text-right">充值总额</th>
                <th class="text-right">六存及以上充值</th>
                <th class="text-right">赠送/充值</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="giftCohort.length === 0">
                <td colspan="16" class="empty-cell">当前日期区间暂无新人赠送数据</td>
              </tr>
              <tr v-for="r in [...giftCohort, ...(giftCohortTotal ? [giftCohortTotal] : [])]"
                :key="`gift-${r.targetDate}`" class="clickable-row"
                :class="{ 'row-active': r.targetDate === giftSelectedDate, 'font-bold': r.daysSince === null }"
                @click="giftSelectedDate = r.daysSince === null ? '' : r.targetDate">
                <td class="mono font-bold">{{ r.targetDate }}</td>
                <td class="text-right mono">{{ r.daysSince === null ? '-' : `${r.daysSince}天` }}</td>
                <td v-if="r.daysSince === null" class="text-right mono">{{ formatNumberWithCommas(r.firstDepositCount) }}</td>
                <td v-else class="text-right mono">
                  <span class="link-cell" title="查看这天首存的会员" @click.stop="giftUsersDate = r.targetDate">
                    {{ formatNumberWithCommas(r.firstDepositCount) }}
                  </span>
                </td>
                <td class="text-right mono highlight-blue">{{ formatNumberWithCommas(r.giftUserCount) }}</td>
                <td v-for="n in [2, 3, 4, 5, 6]" :key="n" class="text-right mono">
                  {{ formatNumberWithCommas(stageUsers(r, n)) }}
                  <span class="ratio-sub">{{ formatRatioValue(ratio(stageUsers(r, n), r.giftUserCount)) }}</span>
                </td>
                <td class="text-right mono font-bold text-emerald">
                  {{ formatRatioValue(ratio(stageUsers(r, 6), stageUsers(r, 5))) }}
                </td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.fullGiftUsers) }}</td>
                <td class="text-right mono">
                  {{ formatNumberWithCommas(r.fullGiftThenDepositUsers) }}
                  <span class="ratio-sub">{{ formatRatioValue(ratio(r.fullGiftThenDepositUsers, r.fullGiftUsers))
                  }}</span>
                </td>
                <td class="text-right mono highlight-purple">{{ formatNumberWithCommas(r.giftClaimedAmount) }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(r.totalDepositAmount) }}</td>
                <td class="text-right mono text-emerald">{{ formatNumberWithCommas(r.afterGiftDepositAmount) }}</td>
                <td class="text-right mono">{{ formatRatioValue(ratio(r.giftClaimedAmount, r.totalDepositAmount)) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <template v-if="giftFunnelRow">
          <div class="sub-header">
            <span>
              分阶段漏斗：<b>{{ giftFunnelRow.targetDate }}</b>
              （优惠发布 {{ formatNumberWithCommas(giftFunnelRow.giftUserCount) }} 人）
            </span>
            <span class="panel-note">
              赠送列只算首存当天发放的新人福利 | 第 n 次赠送不一定对应第 n 存（不达标的充值不触发赠送）| 六存一行的充值金额含六存及以上所有充值
            </span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>阶段</th>
                  <th class="text-right">充值人数</th>
                  <th class="text-right">占优惠发布</th>
                  <th class="text-right">较上一存</th>
                  <th class="text-right">充值金额</th>
                  <th class="text-right">第 n 次赠送人数</th>
                  <th class="text-right">已领人数</th>
                  <th class="text-right">已领金额</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="st in giftFunnelRow.stages" :key="`funnel-${st.stage}`">
                  <td class="font-bold">{{ STAGE_LABELS[st.stage - 1] }}{{ st.stage === 6 ? '（赠送结束后）' : '' }}</td>
                  <td class="text-right mono">{{ formatNumberWithCommas(st.depositUsers) }}</td>
                  <td class="text-right mono">{{ formatRatioValue(ratio(st.depositUsers, giftFunnelRow.giftUserCount))
                  }}</td>
                  <td class="text-right mono highlight-blue">
                    {{ st.stage === 1 ? '-' : formatRatioValue(ratio(st.depositUsers, giftFunnelRow.stages[st.stage -
                      2].depositUsers)) }}
                  </td>
                  <td class="text-right mono">{{ formatNumberWithCommas(st.depositAmount) }}</td>
                  <td class="text-right mono">{{ st.stage === 6 ? '-' : formatNumberWithCommas(st.giftUsers) }}</td>
                  <td class="text-right mono">{{ st.stage === 6 ? '-' : formatNumberWithCommas(st.giftClaimedUsers) }}
                  </td>
                  <td class="text-right mono highlight-purple">
                    {{ st.stage === 6 ? '-' : formatNumberWithCommas(st.giftClaimedAmount) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>

      <Tab5GiftCohortUsersDialog
        v-if="giftUsersDate"
        :date="giftUsersDate"
        :remote="remote"
        @close="giftUsersDate = ''"
      />
      <Tab5PatronUsersDialog
        v-if="patronUsersDate"
        :date="patronUsersDate"
        :remote="remote"
        @close="patronUsersDate = ''"
      />

      <!-- 3. 二存或二存以上后才首次提现的养客用户 -->
      <div v-if="currentAnalysis" class="sub-card">
        <div class="sub-header">
          <span>
            ✅ 二存或二存以上后才首次提现的养客用户（{{ currentAnalysis.targetDate }} — 共
            <b class="text-emerald">{{ currentAnalysis.deposit2ThenFirstWithdrawCount }}</b> 人，占首存比例
            <b class="text-emerald">{{ formatRatioValue(currentAnalysis.deposit2ThenFirstWithdrawRatio) }}</b>）
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>序号</th>
                <th>会员ID</th>
                <th>会员账号</th>
                <th>注册渠道</th>
                <th>注册时间</th>
                <th>首充时间</th>
                <th class="text-right">首充金额</th>
                <th>成功二存时间</th>
                <th class="text-right">二存金额</th>
                <th>首次提现成功时间</th>
                <th class="text-right">首提金额</th>
                <th class="text-right">充值次数</th>
                <th class="text-right">提现次数</th>
                <th class="text-right">总充/提金额</th>
                <th>点控档位</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="
                !currentAnalysis.deposit2ThenWithdrawUsers ||
                currentAnalysis.deposit2ThenWithdrawUsers.length === 0
              ">
                <td colspan="15" class="empty-cell">当日暂无符合条件的二存后首提养客会员</td>
              </tr>
              <tr v-for="u in currentAnalysis.deposit2ThenWithdrawUsers" :key="`d2w-${u.userId}`">
                <td class="mono">{{ u.seq }}</td>
                <td class="mono font-bold highlight-blue">{{ u.userId }}</td>
                <td class="mono font-bold">{{ u.account }}</td>
                <td>{{ u.channelSource }}</td>
                <td class="mono">{{ u.regTime }}</td>
                <td class="mono">{{ u.firstRechargeTime }}</td>
                <td class="text-right mono">{{ u.firstRechargeMoney }}</td>
                <td class="mono highlight-blue font-bold">{{ u.secondRechargeTime }}</td>
                <td class="text-right mono highlight-blue">{{ u.secondRechargeMoney }}</td>
                <td class="mono text-emerald font-bold">{{ u.firstWithdrawTime }}</td>
                <td class="text-right mono text-emerald">{{ u.firstWithdrawMoney }}</td>
                <td class="text-right mono">{{ u.rechargeTimes }}</td>
                <td class="text-right mono">{{ u.withdrawTimes }}</td>
                <td class="text-right mono">{{ u.totalRecharge }} / {{ u.totalWithdraw }}</td>
                <td class="mono">{{ u.patronSpeed }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 4. 未进入养客表的当日首充用户 -->
      <div v-if="currentAnalysis" class="sub-card">
        <div class="sub-header">
          <span>
            ⚠️ 未进入养客表的当日首充用户（{{ currentAnalysis.targetDate }} — 共
            <b class="text-red">{{ currentAnalysis.unmatchedFirstDepositUsers?.length ?? 0 }}</b> 人）
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>序号</th>
                <th>会员ID</th>
                <th>会员账号</th>
                <th>注册来源</th>
                <th>注册渠道</th>
                <th>注册时间</th>
                <th>首充时间</th>
                <th class="text-right">首充金额</th>
                <th class="text-right">充值次数</th>
                <th class="text-right">提现次数</th>
                <th class="text-right">总充/提金额</th>
                <th class="text-right">总充提差额</th>
                <th class="text-right">总余额</th>
                <th>最后活跃时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="
                !currentAnalysis.unmatchedFirstDepositUsers ||
                currentAnalysis.unmatchedFirstDepositUsers.length === 0
              ">
                <td colspan="14" class="empty-cell">🎉 当日所有首充用户均已进入养客表</td>
              </tr>
              <tr v-for="u in currentAnalysis.unmatchedFirstDepositUsers" :key="`unm-${u.userId}`">
                <td class="mono">{{ u.seq }}</td>
                <td class="mono font-bold highlight-blue">{{ u.userId }}</td>
                <td class="mono">{{ u.account }}</td>
                <td>{{ u.registerSource }}</td>
                <td>{{ u.registerChannelName }}</td>
                <td class="mono">{{ u.regTime }}</td>
                <td class="mono">{{ u.firstRechargeTime }}</td>
                <td class="text-right mono text-emerald">{{ u.firstRechargeMoney }}</td>
                <td class="text-right mono">{{ u.rechargeTimes }}</td>
                <td class="text-right mono">{{ u.withdrawTimes }}</td>
                <td class="text-right mono">{{ u.totalRecharge }} / {{ u.totalWithdraw }}</td>
                <td class="text-right mono font-bold"
                  :class="String(u.totalRechargeSubWithdraw).startsWith('-') ? 'text-red' : 'text-emerald'">
                  {{ u.totalRechargeSubWithdraw }}
                </td>
                <td class="text-right mono">{{ u.totalBalance }}</td>
                <td class="mono">{{ u.lastActiveTime }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.ratio-sub {
  display: block;
  font-size: 11px;
  opacity: 0.65;
}

.ret-table .ret-date {
  vertical-align: middle;
  border-right: 1px solid #e2e8f0;
}
.ret-table .ret-patron {
  color: #2563eb;
  font-weight: 600;
}
.ret-table tr.ret-second td {
  border-bottom: 2px solid #cbd5e1;
}
.ret-table tr.ret-total td {
  background: rgba(37, 99, 235, 0.06);
  font-weight: 600;
}

.patron-body {
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.sub-card {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  overflow: hidden;
}

.sub-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 12px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
  font-weight: 600;
  font-size: 12.5px;
}

.clickable-row {
  cursor: pointer;
}

.basis-note {
  padding: 0 12px 6px;
}
.link-cell {
  color: #2563eb;
  text-decoration: underline;
  cursor: pointer;
}

.row-active {
  background: rgba(37, 99, 235, 0.1);
}

/* 各统计表：标题栏与表头加深 */
.sub-card .sub-header {
  background: #cbd5e1;
  border-bottom-color: #94a3b8;
  color: #0f172a;
}

.sub-card .data-table th {
  background: #475569;
  color: #ffffff;
  border-bottom-color: #334155;
}

.export-btn {
  background: rgba(16, 185, 129, 0.16);
  border-color: rgba(16, 185, 129, 0.45);
  color: #059669;
  font-weight: 600;
}

.export-btn:hover:not(:disabled) {
  background: rgba(16, 185, 129, 0.28);
  color: #0f172a;
}
</style>
