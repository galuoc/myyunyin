import {
  ACTIVITY_DEFS,
  AGENT_GAMES,
  PATRON_TIER_LABELS,
  REBATE_GAMES,
  SHARE_WHEEL_CLAIM_CONDS,
  SHARE_WHEEL_COND_LABELS,
  WEEKDAY_LABELS,
  newbieStageLabel,
  type ForecastConfig,
  type ShareWheelInviteCond,
} from './forecastStore'

/**
 * 活动预测导入：读回「📥 导出 Excel」导出的表（发给别人改过数值再发回来），按每页的位置把数值写回配置。
 * 只认导出时能改的数值（占比、门槛、奖励、比例、校准参数等），测算结果、说明文字、算出来的比例不读；
 * 行数也按表来：表里多的行照最后一行加上，少的把本地最后几行删掉。先列出所有改动给人确认，确认后才写进本地配置
 */

export interface ImportChange {
  /** 哪一页 */
  sheet: string
  /** 改的是什么（给人看） */
  label: string
  oldValue: unknown
  newValue: unknown
  /** 数值不好看懂时（比如星期几存的是 0 ~ 6）给人看的写法 */
  oldText?: string
  newText?: string
  apply: () => void
}
export interface ImportResult {
  /** 表头里的站点（导出时的站点） */
  siteId: string
  changes: ImportChange[]
  warnings: string[]
}

type Rows = string[][]
const cell = (rows: Rows, r: number, c: number) => String(rows[r]?.[c] ?? '').trim()
/** 规则参数行：第一列是名称，值是名称后面第一个不空的格子（名称合并了几列） */
function paramOf(rows: Rows, name: string): string | null {
  for (const row of rows) {
    if (String(row[0] ?? '').trim() !== name) continue
    for (let c = 1; c < row.length; c++) {
      const v = String(row[c] ?? '').trim()
      if (v) return v
    }
    return ''
  }
  return null
}
/** 表格里的数：去掉千分位、%、空格；空的返回 null（不改） */
function toNum(v: string): number | null {
  const s = String(v ?? '').replace(/[,\s，]/g, '')
  if (!s || s === '-') return null
  const n = Number(s.replace(/%$/, ''))
  if (!Number.isFinite(n)) return NaN
  return s.endsWith('%') ? n / 100 : n
}
/**
 * 导出时就是百分比格式的（占比、进入率…）：配置里是 10 表示 10%；读到「10%」取 10，读到不带 % 的小数（格式被改成常规）× 100
 */
const pctNum = (v: string) => {
  const s = String(v ?? '').trim()
  if (s.endsWith('%')) return toNum(s.slice(0, -1))
  const n = toNum(s)
  return n === null || Number.isNaN(n) ? n : round(n * 100)
}
/**
 * 导出时是普通数字、单位本来就是 %（返水 / 代理佣金比例，0.6 = 0.6%）：别人把格子改成百分比再填「0.6%」时，Excel 存的是 0.006，读到「0.6%」取 0.6
 */
const rateNum = (v: string) => {
  const s = String(v ?? '').trim()
  return toNum(s.endsWith('%') ? s.slice(0, -1) : s)
}
const round = (n: number) => Number(n.toFixed(8))
const yesNo = (v: string) => (v === '是' ? true : v === '否' ? false : null)

export function parseForecastImport(cfg: ForecastConfig, sheets: { name: string; rows: Rows }[]): ImportResult {
  const changes: ImportChange[] = []
  const warnings: string[] = []
  const byName = new Map(sheets.map((s) => [s.name, s.rows]))
  let sheetName = ''

  /** 新值和旧值不一样才记一条改动 */
  function setVal<T extends object, K extends keyof T>(obj: T, key: K, value: T[K] | null | undefined, label: string, show?: (v: T[K]) => string) {
    if (value === null || value === undefined) return
    if (typeof value === 'number' && Number.isNaN(value)) {
      warnings.push(`「${sheetName}」${label}：不是数字，跳过`)
      return
    }
    const old = obj[key]
    if (JSON.stringify(old) === JSON.stringify(value)) return
    changes.push({ sheet: sheetName, label, oldValue: old, newValue: value, oldText: show?.(old), newText: show?.(value), apply: () => (obj[key] = value) })
  }
  const setNum = <T extends object, K extends keyof T>(obj: T, key: K, v: string | null, label: string) =>
    v === null ? undefined : setVal(obj, key, toNum(v) as T[K] | null, label)
  const setPct = <T extends object, K extends keyof T>(obj: T, key: K, v: string | null, label: string) =>
    v === null ? undefined : setVal(obj, key, pctNum(v) as T[K] | null, label)
  /** 行数按表来：表里多的照最后一行复制一个加到最后，表里少的把本地最后几行删掉 */
  function rowsFor<T>(list: T[], count: number, what: string): T[] {
    // 一行都没读到（表格被改乱了）：不动
    if (count === 0) return list
    const extra = count - list.length
    if (extra < 0) {
      changes.push({ sheet: sheetName, label: `${what}删掉最后 ${-extra} 行（表里只有 ${count} 行）`, oldValue: list.length, newValue: count, apply: () => list.splice(count) })
      return list.slice(0, count)
    }
    if (extra > 0 && list.length > 0) {
      const added = Array.from({ length: extra }, () => JSON.parse(JSON.stringify(list[list.length - 1])) as T)
      changes.push({ sheet: sheetName, label: `${what}加 ${extra} 行`, oldValue: list.length, newValue: count, apply: () => list.push(...added) })
      return [...list, ...added]
    }
    return list
  }
  /** 从表头那一行往下的数据行（第一列不空、不是「合计」） */
  function dataRows(rows: Rows, headFirst: string): number[] {
    const head = rows.findIndex((r) => String(r[0] ?? '').trim() === headFirst)
    if (head < 0) return []
    const out: number[] = []
    for (let r = head + 1; r < rows.length; r++) {
      const v = cell(rows, r, 0)
      if (v === '合计') break
      if (rows[r]?.some((x) => String(x ?? '').trim())) out.push(r)
    }
    return out
  }

  // ===== 预测汇总 =====
  let siteId = ''
  const sum = byName.get('预测汇总')
  if (!sum) throw new Error('不是活动预测导出的表（找不到「预测汇总」页）')
  {
    sheetName = '预测汇总'
    siteId = /（(\d+)）/.exec(cell(sum, 0, 0))?.[1] ?? ''
    setNum(cfg, 'avgDailyRecharge', paramOf(sum, '平均日总充值'), '平均日总充值')
    setPct(cfg, 'bonusPct', paramOf(sum, '活动彩金占比'), '活动彩金占比 %')
    for (let r = 0; r < sum.length; r++) {
      const label = cell(sum, r, 0)
      const def = ACTIVITY_DEFS.find((d) => d.label === label)
      if (def) setPct(cfg.activities[def.id], 'sharePct', cell(sum, r, 1), `${label} 占活动彩金 %`)
      if (label === '笔笔充') {
        const rb = cfg.rechargeBonus
        setPct(rb, 'sharePct', cell(sum, r, 1), '笔笔充 占活动彩金 %')
        // 「每笔 X%，会员日周Y Z%（…）」
        const m = /每笔\s*([\d.]+)%.*?会员日(周.)\s*([\d.]+)%/.exec(cell(sum, r, 5))
        if (m) {
          setVal(rb, 'pct', Number(m[1]), '笔笔充 每笔 %')
          const wd = WEEKDAY_LABELS.indexOf(m[2])
          if (wd >= 0) setVal(rb, 'memberWeekday', wd, '笔笔充 会员日', (v) => WEEKDAY_LABELS[v] ?? String(v))
          setVal(rb, 'memberDayPct', Number(m[3]), '笔笔充 会员日 %')
        }
      }
    }
  }

  // ===== VIP：升级 / 周俸禄 / 月俸禄按等级 =====
  const vip = byName.get('VIP')
  if (vip) {
    sheetName = 'VIP'
    const vu = cfg.activities.vipUpgrade
    const wk = cfg.activities.vipWeekly
    const mo = cfg.activities.vipMonthly
    // 规则参数是一句话：「占活动彩金 6%，每级再打码，打码口径 有效投注，测算 …」
    const up = paramOf(vip, 'VIP升级') ?? ''
    if (/累计打码/.test(up)) setVal(vu, 'needMode', 'cumulative', 'VIP升级 打码方式', (v) => (v === 'cumulative' ? '累计打码' : '每级再打码'))
    else if (/每级再打码/.test(up)) setVal(vu, 'needMode', 'incremental', 'VIP升级 打码方式', (v) => (v === 'cumulative' ? '累计打码' : '每级再打码'))
    for (const [a, name] of [
      [vu, 'VIP升级'],
      [wk, 'VIP周俸禄'],
      [mo, 'VIP月俸禄'],
    ] as const) {
      const text = paramOf(vip, name) ?? ''
      const bf = /打码口径\s*(有效投注|bet)/.exec(text)?.[1]
      if (bf) setVal(a, 'betField', bf === '有效投注' ? 'validBet' : 'bet', `${name} 打码口径`)
      if (a !== vu) {
        const sal = a as typeof wk
        if (/固定金额/.test(text)) setVal(sal, 'payMode', 'fixed', `${name} 发放方式`, (v) => (v === 'fixed' ? '固定金额' : '打码 × 比例'))
        else if (/打码\s*×\s*比例/.test(text)) setVal(sal, 'payMode', 'pct', `${name} 发放方式`, (v) => (v === 'fixed' ? '固定金额' : '打码 × 比例'))
      }
    }
    const lvRows: [number, number][] = []
    vip.forEach((row, r) => {
      const m = /^VIP(\d+)$/.exec(String(row[0] ?? '').trim())
      if (m) lvRows.push([Number(m[1]), r])
    })
    // 按表头找列（旧版导出没有「需再存款」列，周 / 月俸禄的列跟着往前挪）
    const headRow = vip.find((row) => row.some((x) => String(x ?? '').trim() === '晋级奖金')) ?? []
    const colOf = (re: RegExp, from = 0) => headRow.findIndex((x, i) => i >= from && re.test(String(x ?? '').trim()))
    const needCol = colOf(/^需(再|累计)打码$/)
    const rechargeCol = colOf(/^需(再|累计)存款$/)
    const bonusCol = colOf(/^晋级奖金$/)
    const wkCol = colOf(/^打码 ≥$/)
    const moCol = wkCol >= 0 ? colOf(/^打码 ≥$/, wkCol + 1) : -1
    if (needCol < 0 || bonusCol < 0 || wkCol < 0 || moCol < 0) {
      warnings.push('「VIP」找不到表头（需再打码 / 晋级奖金 / 打码 ≥），这一页跳过')
    } else {
      // 三块的等级数可能不一样（升级 31 级、俸禄 25 级），各自数到最后一个有数值的等级
      const levelCount = (cols: number[]) =>
        Math.max(0, ...lvRows.filter(([, r]) => cols.some((c) => c >= 0 && String(vip[r]?.[c] ?? '').trim())).map(([lv]) => lv + 1))
      const range = (c0: number, n: number) => Array.from({ length: n }, (_, i) => c0 + i)
      const levels = rowsFor(vu.levels, levelCount([needCol, rechargeCol, bonusCol]), 'VIP升级等级')
      const wkRules = rowsFor(wk.rules, levelCount(range(wkCol, 5)), '周俸禄等级')
      const moRules = rowsFor(mo.rules, levelCount(range(moCol, 5)), '月俸禄等级')
      for (const [lv, r] of lvRows) {
        if (levels[lv]) {
          setNum(levels[lv], 'need', cell(vip, r, needCol), `VIP${lv} 升级打码`)
          // 旧版导出没有存款列：不动本地的
          if (rechargeCol >= 0) setNum(levels[lv], 'recharge', cell(vip, r, rechargeCol), `VIP${lv} 升级存款`)
          setNum(levels[lv], 'bonus', cell(vip, r, bonusCol), `VIP${lv} 晋级奖金`)
        }
        for (const [rules, c0, name] of [
          [wkRules, wkCol, '周俸禄'],
          [moRules, moCol, '月俸禄'],
        ] as const) {
          const rule = rules[lv]
          if (!rule) continue
          setNum(rule, 'threshold', cell(vip, r, c0), `${name} VIP${lv} 打码 ≥`)
          setNum(rule, 'recharge', cell(vip, r, c0 + 1), `${name} VIP${lv} 充值 ≥`)
          setNum(rule, 'pct', cell(vip, r, c0 + 2), `${name} VIP${lv} 比例`)
          setNum(rule, 'fixed', cell(vip, r, c0 + 3), `${name} VIP${lv} 固定值`)
          setNum(rule, 'cap', cell(vip, r, c0 + 4), `${name} VIP${lv} 封顶`)
        }
      }
    }
  }

  // ===== 签到 =====
  const ckRows = byName.get('签到')
  if (ckRows) {
    sheetName = '签到'
    const ck = cfg.activities.checkin
    setPct(ck, 'sharePct', paramOf(ckRows, '占活动彩金'), '占活动彩金 %')
    const bf = paramOf(ckRows, '打码口径')
    if (bf) setVal(ck, 'betField', bf === '有效投注' ? 'validBet' : 'bet', '打码口径')
    const mode = paramOf(ckRows, '签到方式')
    const MODE = { 连续签到: 'streak', 累计签到: 'cumulative', 按星期几: 'weekday' } as const
    const mk = Object.keys(MODE).find((k) => mode?.startsWith(k)) as keyof typeof MODE | undefined
    if (mk) setVal(ck, 'mode', MODE[mk], '签到方式')
    setVal(ck, 'weeklyReset', yesNo(paramOf(ckRows, '每周一从第 1 天重新开始') ?? ''), '每周一从第 1 天重新开始')
    const rows = dataRows(ckRows, '天').filter((r) => /^第\s*\d+\s*天$/.test(cell(ckRows, r, 0)))
    const days = rowsFor(ck.days, rows.length, '签到天数')
    rows.forEach((r, i) => {
      const d = days[i]
      setVal(d, 'rewardType', cell(ckRows, r, 1) === '当天充值 %' ? 'percent' : cell(ckRows, r, 1) === '固定金额' ? 'fixed' : null, `第 ${i + 1} 天 奖励类型`)
      setNum(d, 'amount', cell(ckRows, r, 2), `第 ${i + 1} 天 奖励金额`)
      setNum(d, 'recharge', cell(ckRows, r, 3), `第 ${i + 1} 天 充值要求`)
      setNum(d, 'bet', cell(ckRows, r, 4), `第 ${i + 1} 天 打码要求`)
      setNum(d, 'extra', cell(ckRows, r, 5), `第 ${i + 1} 天 额外奖励`)
    })
  }

  // ===== 养客 =====
  const ptRows = byName.get('养客')
  if (ptRows) {
    sheetName = '养客'
    const pt = cfg.activities.patron
    setPct(pt, 'sharePct', paramOf(ptRows, '占活动彩金'), '占活动彩金 %')
    const src = paramOf(ptRows, '进养客的注册来源')
    if (src !== null) setVal(pt, 'sources', src === '（没选）' || !src ? [] : src.split(/[、,，]/).map((x) => x.trim()).filter(Boolean), '进养客的注册来源')
    setVal(pt, 'excludeWithdrawn', yesNo(paramOf(ptRows, '二存 / 三存之前提现过的不进') ?? ''), '二存 / 三存之前提现过的不进')
    setPct(pt, 'entryRate', paramOf(ptRows, '进入率'), '进入率 %')
    ptRows.forEach((row, r) => {
      const i = PATRON_TIER_LABELS.indexOf(String(row[0] ?? '').trim())
      const t = pt.tiers[i]
      if (!t) return
      const name = PATRON_TIER_LABELS[i]
      setVal(t, 'enabled', yesNo(cell(ptRows, r, 1)), `${name} 送不送`)
      setPct(t, 'pct', cell(ptRows, r, 2), `${name} 赠送比例 %`)
      setNum(t, 'max', cell(ptRows, r, 3), `${name} 最高赠送`)
    })
  }

  // ===== 每日累计投注 / 亏损 / 充值 =====
  for (const [id, name] of [
    ['dailyBet', '每日累计投注'],
    ['weeklyBet', '每周累计投注'],
    ['dailyLoss', '每日累计亏损'],
    ['dailyRecharge', '每日累计充值'],
  ] as const) {
    const rows0 = byName.get(name)
    if (!rows0) continue
    sheetName = name
    const db = cfg.activities[id]
    setPct(db, 'sharePct', paramOf(rows0, '占活动彩金'), '占活动彩金 %')
    if (id === 'dailyBet' || id === 'weeklyBet') {
      const bf = paramOf(rows0, '打码口径')
      if (bf) setVal(db, 'betField', bf === '有效投注' ? 'validBet' : 'bet', '打码口径')
    }
    const to = /([\d.]+)/.exec(paramOf(rows0, '彩金流水倍数') ?? '')
    if (to) setVal(db, 'turnover', Number(to[1]), '彩金流水倍数')
    const rows = dataRows(rows0, '档')
    const tiers = rowsFor(db.tiers, rows.length, '档位')
    rows.forEach((r, i) => {
      setNum(tiers[i], 'bet', cell(rows0, r, 1), `第 ${i + 1} 档 门槛`)
      setNum(tiers[i], 'reward', cell(rows0, r, 2), `第 ${i + 1} 档 奖励`)
    })
  }

  // ===== 分享转盘 =====
  const swRows = byName.get('分享转盘')
  if (swRows) {
    sheetName = '分享转盘'
    const sw = cfg.activities.shareWheel
    setPct(sw, 'sharePct', paramOf(swRows, '占活动彩金'), '占活动彩金 %')
    setNum(sw, 'inviteCount', paramOf(swRows, '（活动期间）邀请人数'), '邀请人数')
    setNum(sw, 'inviteSpins', paramOf(swRows, '邀请达标抽奖次数'), '邀请达标抽奖次数')
    setNum(sw, 'claimAmount', paramOf(swRows, '设置领取金额'), '设置领取金额')
    setNum(sw, 'spinsToClaim', paramOf(swRows, '达到领取金额的抽奖次数'), '达到领取金额的抽奖次数')
    // 「周期内充值金额大于等于 10000；周期内打码金额大于等于 50000」/「无」
    const condText = paramOf(swRows, '被邀请人满足条件')
    if (condText !== null && condText !== '') {
      const conds: ShareWheelInviteCond[] = []
      for (const part of condText.split(/[；;]/)) {
        for (const kind of ['recharge', 'bet'] as const) {
          const m = new RegExp(`${SHARE_WHEEL_COND_LABELS[kind]}\\s*([\\d.,]+)`).exec(part)
          if (m) conds.push({ kind, value: toNum(m[1]) ?? 0 })
        }
      }
      if (conds.length || condText === '无') {
        setVal(sw, 'inviteConds', conds, '被邀请人满足条件', (v) => v.map((c) => `${SHARE_WHEEL_COND_LABELS[c.kind]} ${c.value}`).join('；') || '无')
      }
    }
    // 「充值次数 0」/「无」
    const claim = paramOf(swRows, '领取条件')
    if (claim === '无') setVal(sw, 'claimCond', '无', '领取条件')
    else if (claim) {
      const cond = SHARE_WHEEL_CLAIM_CONDS.find((c) => c !== '无' && claim.startsWith(c))
      if (cond) {
        setVal(sw, 'claimCond', cond, '领取条件')
        setNum(sw, 'claimCondValue', claim.slice(cond.length).trim() || null, '领取条件数值')
      }
    }
    const per = /每天领取\s*([\d.]+)\s*次/.exec(paramOf(swRows, '测算') ?? '')
    if (per) setVal(sw, 'claimsPerDay', Number(per[1]), '每天领取次数')
    for (const rule of sw.rules) {
      const r = swRows.findIndex((row) => String(row[0] ?? '').trim() === rule.label)
      if (r < 0) continue
      const v = cell(swRows, r, 1)
      setVal(rule, 'value', v === '无需条件' ? 0 : toNum(v), `${rule.label} 条件`)
      setNum(rule, 'spins', cell(swRows, r, 2), `${rule.label} 抽奖次数`)
    }
  }

  // ===== 返水 / 全民代理：第一列是门槛，后面每一类一个比例 =====
  for (const [name, headFirst, games] of [
    ['返水', '有效投注 ≥', REBATE_GAMES],
    ['全民代理', '下级投注 ≥', AGENT_GAMES],
  ] as const) {
    const rows0 = byName.get(name)
    if (!rows0) continue
    sheetName = name
    const a = name === '返水' ? cfg.activities.rebate : cfg.activities.agent
    setPct(a, 'sharePct', paramOf(rows0, '占活动彩金'), '占活动彩金 %')
    const rows = dataRows(rows0, headFirst)
    const tiers = rowsFor(a.tiers as { bet: number; rates: Record<string, number> }[], rows.length, '档位')
    rows.forEach((r, i) => {
      setNum(tiers[i], 'bet', cell(rows0, r, 0), `第 ${i + 1} 档 门槛`)
      games.forEach((g, gi) => {
        const v = rateNum(cell(rows0, r, gi + 1))
        if (v !== null) setVal(tiers[i].rates, g.key, v, `第 ${i + 1} 档 ${g.label} %`)
      })
    })
    if (name === '返水') {
      const rb = cfg.activities.rebate
      const g = REBATE_GAMES.find((x) => (paramOf(rows0, '测算用的类别') ?? '').startsWith(x.label))
      if (g) setVal(rb, 'useGame', g.key, '测算用的类别')
    } else {
      const ag = cfg.activities.agent
      const mixText = paramOf(rows0, '下级投注类别占比') ?? ''
      for (const g of AGENT_GAMES) {
        const m = new RegExp(`${g.label}\\s*([\\d.]+)%`).exec(mixText)
        if (m) setVal(ag.mix, g.key, Number(m[1]), `下级投注 ${g.label} 占比 %`)
      }
      setVal(ag, 'requireSelfBet', yesNo(paramOf(rows0, '只算代理自己当天有投注的') ?? ''), '只算代理自己当天有投注的')
      setNum(ag, 'factor', paramOf(rows0, '系数'), '系数')
      const to = /([\d.]+)/.exec(paramOf(rows0, '流水要求') ?? '')
      if (to) setVal(ag, 'turnover', Number(to[1]), '流水要求（倍）')
    }
  }

  // ===== 抢红包 =====
  const rpRows = byName.get('抢红包')
  if (rpRows) {
    sheetName = '抢红包'
    const rp = cfg.activities.redPacket
    setPct(rp, 'sharePct', paramOf(rpRows, '占活动彩金'), '占活动彩金 %')
    const m = /每天\s*([\d.]+)\s*个时间段.*?总额\s*([\d.,]+).*?总个数\s*([\d.,]+)/.exec(paramOf(rpRows, '时间段') ?? '')
    if (m) {
      setNum(rp, 'slots', m[1], '时间段数')
      setNum(rp, 'slotAmount', m[2], '每段红包总额')
      setNum(rp, 'slotCount', m[3], '每段总个数')
    }
    const rows = dataRows(rpRows, '当天充值 ≥')
    const tiers = rowsFor(rp.tiers, rows.length, '档位')
    rows.forEach((r, i) => {
      const t = tiers[i]
      setNum(t, 'recharge', cell(rpRows, r, 0), `第 ${i + 1} 档 当天充值`)
      setNum(t, 'min', cell(rpRows, r, 1), `第 ${i + 1} 档 随机最小`)
      setNum(t, 'max', cell(rpRows, r, 2), `第 ${i + 1} 档 随机最大`)
      setNum(t, 'dayLimit', cell(rpRows, r, 3), `第 ${i + 1} 档 当天限抢`)
      setNum(t, 'slotLimit', cell(rpRows, r, 4), `第 ${i + 1} 档 每段限抢`)
      setNum(t, 'perUser', cell(rpRows, r, 5), `第 ${i + 1} 档 人均抢到个数`)
    })
  }

  // ===== 天降宝箱 =====
  const sbRows = byName.get('天降宝箱')
  if (sbRows) {
    sheetName = '天降宝箱'
    const sb = cfg.activities.skyBox
    setPct(sb, 'sharePct', paramOf(sbRows, '占活动彩金'), '占活动彩金 %')
    setPct(sb, 'hitRate', paramOf(sbRows, '中奖率'), '中奖率 %')
    const rows = dataRows(sbRows, '档')
    const tiers = rowsFor(sb.tiers, rows.length, '档位')
    rows.forEach((r, i) => {
      const t = tiers[i]
      setNum(t, 'min', cell(sbRows, r, 1), `第 ${i + 1} 档 充值下限`)
      const max = cell(sbRows, r, 2)
      setVal(t, 'max', max === '不限' ? 0 : toNum(max), `第 ${i + 1} 档 充值上限`)
      setNum(t, 'bonusMin', cell(sbRows, r, 3), `第 ${i + 1} 档 彩金下限`)
      setNum(t, 'bonusMax', cell(sbRows, r, 4), `第 ${i + 1} 档 彩金上限`)
    })
  }

  // ===== 新人存款：第一列只在每一笔的第一档写「首存 / 二存…」 =====
  const nbRows = byName.get('新人存款')
  if (nbRows) {
    sheetName = '新人存款'
    const nb = cfg.activities.newbie
    setPct(nb, 'sharePct', paramOf(nbRows, '占活动彩金'), '占活动彩金 %')
    const flow = paramOf(nbRows, '流水') ?? ''
    const fm = /([\d.]+)\s*倍/.exec(flow)
    if (fm) {
      setVal(nb, 'turnoverMode', flow.includes('本金') ? 'bonusPrincipal' : 'bonus', '流水方式')
      setVal(nb, 'turnover', Number(fm[1]), '流水倍数')
    }
    setPct(nb, 'claimRate', paramOf(nbRows, '领取率'), '领取率 %')
    // 先按第一列的「首存 / 二存…」把行分到每一笔，再按表调整笔数和每一笔的档数
    const stageLabels = Array.from({ length: 20 }, (_, i) => newbieStageLabel(i))
    const byStage: number[][] = []
    let si = -1
    for (const r of dataRows(nbRows, '第几笔')) {
      const label = cell(nbRows, r, 0)
      if (label) {
        si = stageLabels.indexOf(label)
        if (si < 0) {
          warnings.push(`「新人存款」认不出「${label}」，这一笔跳过`)
          continue
        }
      }
      if (si < 0) continue
      ;(byStage[si] ??= []).push(r)
    }
    const stages = rowsFor(nb.stages, byStage.length, '存款笔数')
    byStage.forEach((rows, i) => {
      if (!rows?.length || !stages[i]) return
      const tiers = rowsFor(stages[i], rows.length, `${newbieStageLabel(i)}档位`)
      rows.forEach((r, ti) => {
        const name = `${newbieStageLabel(i)} 第 ${ti + 1} 档`
        setNum(tiers[ti], 'deposit', cell(nbRows, r, 1), `${name} 充值 ≥`)
        setNum(tiers[ti], 'reward', cell(nbRows, r, 2), `${name} 奖励`)
      })
    })
  }

  return { siteId, changes, warnings }
}

/** 配置里的英文选项值，给人看的时候换成中文 */
const VALUE_TEXT: Record<string, string> = {
  fixed: '固定金额',
  percent: '当天充值 %',
  streak: '连续签到',
  cumulative: '累计签到',
  weekday: '按星期几',
  bet: '打码量 (bet)',
  validBet: '有效投注',
  bonus: '彩金',
  bonusPrincipal: '彩金 + 本金',
  ...Object.fromEntries(REBATE_GAMES.map((g) => [g.key, g.label])),
}
export const showImportValue = (v: unknown) =>
  v === null || v === undefined
    ? '-'
    : Array.isArray(v)
      ? v.join('、') || '（空）'
      : typeof v === 'boolean'
        ? v ? '是' : '否'
        : typeof v === 'number'
          ? v.toLocaleString('en-US', { maximumFractionDigits: 6 })
          : (VALUE_TEXT[String(v)] ?? String(v))
