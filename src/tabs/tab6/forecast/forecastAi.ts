import storeSrc from './forecastStore.ts?raw'
import {
  ACTIVITY_DEFS,
  PERIOD_DAYS,
  activityDailyBudgetFor,
  dailyBonusBudget,
  rechargeBonusAvgPct,
  rechargeBonusDaily,
  todayUtc7,
  type ActivityId,
  type ForecastConfig,
  type ForecastResult,
} from './forecastStore'

/**
 * 活动预测 AI：把活动规则说明（文档）、配置类型定义（forecastStore 源码里的注释）、当前配置和测算结果拼成一段文字，
 * 主进程再接上数据库表结构和业务口径作为系统提示词；AI 用 propose_changes 提的改动在这里校验、应用、撤销
 */

/** 每个活动的规则、测算方法、实际数据在哪、哪些是校准参数（AI 读的文档） */
const ACTIVITY_DOCS: Record<ActivityId, string> = {
  vipUpgrade:
    '每天发。会员历史总打码够下一级的「晋级需再打码」(levels[i].need) 就升级，发这一级的晋级奖金 (levels[i].bonus)。测算按每个会员每天的打码从起始等级一天天往上升；' +
    '没拉历史底数时用起始进度假设（可按同期实际校准）。实际：rewards task_type = 2 且 task_name 含「VIP升级」。',
  vipWeekly:
    '每周（周一~周日）发。会员当周打码 ≥ rules[等级].threshold 且充值 ≥ rules[等级].recharge 才发；payMode = fixed 发固定金额 fixed，' +
    'payMode = pct 发 打码 × pct + fixed，不超过 cap（0 = 不封顶）。下标 = VIP 等级。实际：rewards task_type = 2 且 task_name 含「周俸禄」（拿不准先 DISTINCT task_name）。',
  vipMonthly: '和周俸禄一样，按自然月算。实际：rewards task_type = 2 且 task_name 含「月俸禄」。',
  checkin:
    '签到：第 N 天要当天充值 ≥ X 且打码 ≥ Y 才能签，签了发固定金额（或当天充值 × 百分比）+ 额外奖励。mode：streak 连签（断了从第 1 天重来）/ cumulative 累计 / weekday 按星期；' +
    'weeklyReset 是否每周一重置（后台实际不重置）。测算会往前多查 14 天接上签到进度。用户不一定每天来点，测算一般比实际高 20~30%。实际：rewards task_type = 6 且 task_son_type = 13，按金额对回第几天。',
  patron:
    '养客：新会员首存 / 二存 / 三存，指定注册来源才进；二存 / 三存前提现过不进；赠送 = 存款 × pct%，不超过 max。「来源 ID 之前没用过」本地查不到，用进入率折算（校准参数）。实际：patrons 表 op_type = 1。',
  newbie:
    '新人存款：会员前几笔（stages 有几组就是几存）成功充值，按第几笔用对应档位，金额够哪一档发哪一档（只发最高一档），充值时马上发；测算 × 领取率（校准参数）。' +
    '实际：rewards task_type = 9，task_name 含「新人福利充值」。',
  dailyBet:
    '每日累计投注：会员当天打码 ≥ 某档门槛就发这一档（只发最高一档，不叠加），第二天 00:15 左右发。实际：rewards task_type = 10 且 task_son_type = 31，按发放日期 − 1 天对回投注日期。',
  dailyLoss: '每日累计亏损：当天亏损（−输赢）≥ 某档门槛发这一档，规则同每日累计投注。实际：task_type = 10、task_son_type = 36（发放日期 − 1 天）。',
  dailyRecharge: '每日累计充值：当天充值 ≥ 某档门槛发这一档，规则同每日累计投注。实际：task_type = 10、task_son_type = 29（发放日期 − 1 天）。',
  skyBox:
    '天降宝箱（12-09 后改名电子游戏彩池）：后台按 R% 和新 / 老用户概率随机掉，奖金按当天充值落档（tiers）。本地还原不了下注过程，测算 = 当天充值够档的会员 × hitRate% × 档位平均奖金；' +
    '12-11 起固定 2000、每人每天最多一次。hitRate 是校准参数（用同期实际算）。实际：rewards task_type = 6 且 task_son_type = 53。',
  redPacket:
    '抢红包：每天几个时间段放红包，每段有总额 / 总个数；当天累计充值够档的会员能抢，按档位随机金额（min~max）、dayLimit / slotLimit 限抢。测算 = 每档会员数 × perUser（人均每天抢到几个，校准参数）× 平均金额，' +
    '每天不超过时间段数 × 每段总额。实际：rewards task_type = 6 且 task_son_type = 12。',
  agent:
    '全民代理：代理拿直属下级（users.agent_account）当天有效投注 × 比例（按下级投注够哪档、游戏类别占比 mix 加权），第二天 00:05 发。requireSelfBet 要求代理自己当天也投注；' +
    '会员表上下级关系不全，所以再乘 factor（校准参数）。实际：rewards task_type = 7（发放日期 − 1 天）。',
  rebate:
    '返水：会员当天有效投注够哪一档，返水 = 有效投注 × 这一档比例；本地没有分类别投注，全部按 useGame（默认电子 slot）的比例算。实时领取。实际：rewards task_type = 8（按领取日期）。',
  shareWheel:
    '分享转盘：邀请 / 充值 / 打码等条件获得抽奖次数，抽到领取金额 claimAmount 后可领（领取条件 claimCond）。本地没有邀请和抽奖数据，测算 = claimsPerDay × claimAmount，' +
    'claimsPerDay 手填（参考近期每天实际领取次数的中位数）；其他规则只是照抄后台配置，不参与测算。实际：rewards task_type = 6 且 task_son_type = 17。',
}

const RECHARGE_BONUS_DOC =
  '笔笔充（rechargeBonus）：每笔充值送 pct%，每周 memberWeekday（0 = 周日）会员日送 memberDayPct%。没有工具页，每天 = 平均日总充值 × (6 × pct + memberDayPct) ÷ 7 %。实际：daily_op_reports.recharge_gift。'

/** forecastStore 源码里配置类型定义那一段（带注释），AI 照着它认路径和含义 */
const typeDefs = (() => {
  const end = storeSrc.indexOf('/** 预算按多少天算一个周期 */')
  return (end > 0 ? storeSrc.slice(0, end) : storeSrc.slice(0, 30_000)).replace(/^import[^\n]*\n/gm, '').trim()
})()

const round = (v: number) => Number(v.toFixed(2))

function resultText(r: ForecastResult | null): string {
  if (!r) return '（还没算）'
  const head = `${r.startDate} ~ ${r.endDate}（${r.days} 天）派发 ${round(r.payout)}，人数 ${r.users}，同期充值 ${round(r.recharge)}，折合每天 ${round(r.payout / Math.max(1, r.days))}`
  const rows = (r.breakdown ?? []).slice(0, 40).map((b) => `    - ${b.label}：${b.count} 次 / ${round(b.payout)}`)
  return [head, ...rows, ...((r.breakdown?.length ?? 0) > 40 ? [`    - …共 ${r.breakdown!.length} 行`] : [])].join('\n')
}

/** 去掉测算结果后的配置（结果另外列，省 token，也避免 AI 去改它） */
function configForAi(c: ForecastConfig) {
  const activities: Record<string, any> = {}
  for (const [id, a] of Object.entries(c.activities)) {
    const { lastResult: _l, stdResult: _s, ...rest } = a as any
    activities[id] = rest
  }
  return { avgDailyRecharge: c.avgDailyRecharge, bonusPct: c.bonusPct, rechargeBonus: c.rechargeBonus, activities }
}

/** 拼给 AI 的页面上下文：文档 + 类型定义 + 预算 / 测算汇总 + 当前配置 JSON */
export function buildForecastContext(c: ForecastConfig, siteLabel: string): string {
  const bonusDaily = dailyBonusBudget(c)
  const totalShare = ACTIVITY_DEFS.reduce((s, d) => s + (Number(c.activities[d.id].sharePct) || 0), 0) + (Number(c.rechargeBonus.sharePct) || 0)
  const summary = ACTIVITY_DEFS.map((d) => {
    const a = c.activities[d.id]
    const daily = activityDailyBudgetFor(c, d.id, a.stdResult)
    return [
      `### ${d.icon} ${d.label}（activities.${d.id}，周期 ${d.period === 'day' ? '天' : d.period === 'week' ? '周' : '月'}）`,
      `- 占活动彩金 ${a.sharePct}% → 每天预算 ${round(daily)}，每期预算 ${round(daily * PERIOD_DAYS[d.period])}`,
      `- 规则说明：${ACTIVITY_DOCS[d.id]}`,
      `- 固定周期测算（周俸禄上周、月俸禄上月、其他昨天）：${resultText(a.stdResult)}`,
      `- 用户在页面上最近一次测算：${resultText(a.lastResult)}`,
    ].join('\n')
  }).join('\n\n')
  const rb = c.rechargeBonus
  return `## 站点与总预算
- 站点：${siteLabel}，今天（UTC+7）${todayUtc7()}
- 平均日总充值 avgDailyRecharge = ${c.avgDailyRecharge ?? '未填'}，活动彩金占比 bonusPct = ${c.bonusPct}% → 每天活动彩金 ${round(bonusDaily)}
- 各活动（含笔笔充）已分配 ${round(totalShare)}% 活动彩金

## 各活动预算、规则说明和测算结果
${summary}

### 🔁 笔笔充（rechargeBonus）
- 占活动彩金 ${rb.sharePct}% → 每天预算 ${round((bonusDaily * (Number(rb.sharePct) || 0)) / 100)}
- 规则说明：${RECHARGE_BONUS_DOC}
- 按现在配置平均赠送 ${round(rechargeBonusAvgPct(rb))}% → 每天 ${round(rechargeBonusDaily(c))}

## 配置的类型定义（forecastStore.ts 源码，注释就是字段含义）
\`\`\`ts
${typeDefs}
\`\`\`

## 当前配置 JSON（propose_changes 的 path 按这个写；测算结果已单独列在上面）
\`\`\`json
${JSON.stringify(configForAi(c))}
\`\`\`
`
}

// ===== 应用 AI 的改动 =====

export interface AppliedChange {
  path: string
  reason: string
  ok: boolean
  error?: string
  oldValue?: unknown
  newValue?: unknown
}

/** activities.vipWeekly.rules[3].fixed → ['activities', 'vipWeekly', 'rules', 3, 'fixed'] */
function parsePath(path: string): (string | number)[] | null {
  const keys: (string | number)[] = []
  for (const part of String(path).trim().split('.')) {
    const m = part.match(/^([A-Za-z_$][\w$]*)?((?:\[\d+\])*)$/)
    if (!m || (!m[1] && !m[2])) return null
    if (m[1]) keys.push(m[1])
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) keys.push(Number(idx[1]))
  }
  return keys.length ? keys : null
}

const kindOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)

/** 找到路径的父对象和最后一个键；路径不存在或碰到测算结果返回错误 */
function locate(root: any, path: string): { parent: any; key: string | number } | { error: string } {
  const keys = parsePath(path)
  if (!keys) return { error: '路径格式不对' }
  if (keys.some((k) => k === 'lastResult' || k === 'stdResult')) return { error: '不能改测算结果' }
  let cur = root
  for (const k of keys.slice(0, -1)) {
    if (cur === null || typeof cur !== 'object' || !(k in cur)) return { error: '路径不存在' }
    cur = cur[k]
  }
  const key = keys[keys.length - 1]
  if (cur === null || typeof cur !== 'object' || !(key in cur)) return { error: '路径不存在' }
  return { parent: cur, key }
}

/** 先校验不改：路径存在、值是合法 JSON、类型和原来一样（数字要是有限数） */
export function checkChange(cfg: ForecastConfig, p: { path: string; value: string }): { ok: true; oldValue: unknown; newValue: unknown } | { ok: false; error: string } {
  const loc = locate(cfg, p.path)
  if ('error' in loc) return { ok: false, error: loc.error }
  let next: unknown
  try {
    next = JSON.parse(p.value)
  } catch {
    return { ok: false, error: `值不是合法 JSON：${p.value}` }
  }
  const old = loc.parent[loc.key]
  // 原来是 null（如还没填的平均日充值）允许填数字
  if (kindOf(old) !== kindOf(next) && !(old === null && typeof next === 'number')) {
    return { ok: false, error: `类型不对：原来是 ${kindOf(old)}，给的是 ${kindOf(next)}` }
  }
  if (typeof next === 'number' && !Number.isFinite(next)) return { ok: false, error: '数字不合法' }
  return { ok: true, oldValue: old, newValue: next }
}

/** 应用一批改动，返回每条结果（成功的带旧值，撤销用） */
export function applyChanges(cfg: ForecastConfig, list: { path: string; value: string; reason: string }[]): AppliedChange[] {
  return list.map((p) => {
    const chk = checkChange(cfg, p)
    if (!chk.ok) return { path: p.path, reason: p.reason, ok: false, error: chk.error }
    const loc = locate(cfg, p.path) as { parent: any; key: string | number }
    loc.parent[loc.key] = JSON.parse(JSON.stringify(chk.newValue))
    return { path: p.path, reason: p.reason, ok: true, oldValue: chk.oldValue, newValue: chk.newValue }
  })
}

/** 撤销：按应用顺序倒着把旧值写回去 */
export function revertChanges(cfg: ForecastConfig, applied: AppliedChange[]) {
  for (const a of [...applied].reverse()) {
    if (!a.ok) continue
    const loc = locate(cfg, a.path)
    if (!('error' in loc)) loc.parent[loc.key] = JSON.parse(JSON.stringify(a.oldValue ?? null))
  }
}

/** 界面上显示值：数组 / 对象缩成一行 JSON，太长截断 */
export function showValue(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 120 ? `${s.slice(0, 120)}…` : String(s)
}
