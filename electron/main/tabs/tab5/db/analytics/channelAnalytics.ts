import type { DatabaseSync } from 'node:sqlite'

/**
 * 渠道分析与渠道留存
 */
export class ChannelAnalytics {
  constructor(private readonly db: DatabaseSync) {}

  public getChannelAnalysis(startDate: string, endDate: string, todayDate?: string) {
    const payRows: any[] = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(channel_name, ''), NULLIF(tripartite_id, ''), '未知渠道') AS channelName,
           COUNT(*) AS totalOrders,
           SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS successOrders,
           COALESCE(SUM(order_money), 0) AS totalOrderMoney,
           COALESCE(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 0) AS successAmount
         FROM recharges
         WHERE event_date >= ? AND event_date <= ?
         GROUP BY COALESCE(NULLIF(channel_name, ''), NULLIF(tripartite_id, ''), '未知渠道')
         ORDER BY successAmount DESC`
      )
      .all(startDate, endDate)

    const totalSuccessPay = payRows.reduce((s, r) => s + Number(r.successAmount ?? 0), 0)

    const paymentChannels = payRows.map((r) => {
      const totalOrders = Number(r.totalOrders ?? 0)
      const successOrders = Number(r.successOrders ?? 0)
      const successAmount = Number(Number(r.successAmount ?? 0).toFixed(2))
      return {
        channelName: String(r.channelName),
        totalOrders,
        successOrders,
        successRate: totalOrders > 0 ? successOrders / totalOrders : 0,
        totalOrderMoney: Number(Number(r.totalOrderMoney ?? 0).toFixed(2)),
        successAmount,
        amountShare: totalSuccessPay > 0 ? successAmount / totalSuccessPay : 0,
      }
    })

    const regRows: any[] = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(channel_source, ''), '自然/未知') AS channelSource,
           COUNT(*) AS registerCount,
           SUM(CASE WHEN first_recharge_amount > 0 THEN 1 ELSE 0 END) AS firstDepositCount,
           COALESCE(SUM(first_recharge_amount), 0) AS firstDepositAmount,
           COALESCE(SUM(total_recharge), 0) AS totalRecharge,
           COALESCE(SUM(total_withdraw), 0) AS totalWithdraw
         FROM users
         WHERE is_test = 0 AND register_date >= ? AND register_date <= ?
         GROUP BY COALESCE(NULLIF(channel_source, ''), '自然/未知')
         ORDER BY registerCount DESC
         LIMIT 50`
      )
      .all(startDate, endDate)

    const registerChannels = regRows.map((r) => {
      const registerCount = Number(r.registerCount ?? 0)
      const firstDepositCount = Number(r.firstDepositCount ?? 0)
      const totalRecharge = Number(Number(r.totalRecharge ?? 0).toFixed(2))
      const totalWithdraw = Number(Number(r.totalWithdraw ?? 0).toFixed(2))
      return {
        channelSource: String(r.channelSource),
        registerCount,
        firstDepositCount,
        conversionRate: registerCount > 0 ? firstDepositCount / registerCount : 0,
        firstDepositAmount: Number(Number(r.firstDepositAmount ?? 0).toFixed(2)),
        totalRecharge,
        totalWithdraw,
        netDiff: Number((totalRecharge - totalWithdraw).toFixed(2)),
      }
    })

    const channelRetention = this.getChannelRetention(startDate, endDate, todayDate || endDate)
    const channelDaily = this.getChannelDailyReport(startDate, endDate, todayDate || endDate)

    return { paymentChannels, registerChannels, channelRetention, channelDaily }
  }

  /**
   * 按注册来源查会员名单：注册日期（或首充日期，dateField）在范围内、来源在 sources 里（不选 = 全部）
   * - 会员ID 重复只留第一次出现的（按注册时间最早）
   * - 活跃按成功充值 / 提现算（活跃天数 = 有充提的日期数）：inactiveDays > 0 时只留最近 N 天没充提的（从没充提的也算没活跃）
   * - deposit：all 全部 / yes 首充过的 / no 没充过值的
   * - 另返回范围内各来源人数，给多选用
   */
  public getSourceMembers(
    startDate: string,
    endDate: string,
    opts: {
      sources?: string[]
      inactiveDays?: number
      deposit?: 'all' | 'yes' | 'no'
      /** 日期按注册日期还是首充日期筛，默认注册 */
      dateField?: 'register' | 'first'
      optionsOnly?: boolean
      nowMs?: number
    } = {}
  ) {
    const SRC = `COALESCE(NULLIF(channel_source, ''), '自然/未知')`
    const dateField = opts.dateField === 'first' ? 'first' : 'register'
    const DATE_WHERE =
      dateField === 'first'
        ? `first_recharge_time <> '' AND substr(first_recharge_time, 1, 10) >= ? AND substr(first_recharge_time, 1, 10) <= ?`
        : `register_date >= ? AND register_date <= ?`
    const sourceOptions = (
      this.db
        .prepare(
          `SELECT ${SRC} AS source, COUNT(*) AS n FROM users
           WHERE is_test = 0 AND ${DATE_WHERE}
           GROUP BY ${SRC} ORDER BY n DESC`
        )
        .all(startDate, endDate) as any[]
    ).map((r) => ({ source: String(r.source), count: Number(r.n) || 0 }))
    if (opts.optionsOnly) return { sourceOptions, members: [], duplicates: 0, total: 0, inactiveDays: 0, dateField, nowMs: Date.now() }

    const sources = (opts.sources ?? []).map((s) => String(s)).filter(Boolean)
    const inactiveDays = Math.max(0, Math.floor(Number(opts.inactiveDays) || 0))
    const nowMs = Number(opts.nowMs) || Date.now()
    const cutoff = inactiveDays > 0 ? nowMs - inactiveDays * 86400000 : 0

    const rows: any[] = this.db
      .prepare(
        `SELECT u.user_id, u.account, ${SRC} AS source, u.register_channel, u.register_time, u.register_ts,
                u.first_recharge_time, u.first_recharge_amount, u.total_recharge, u.total_withdraw,
                u.recharge_count, u.withdraw_count, u.balance,
                (SELECT MAX(r.event_ts) FROM recharges r WHERE r.user_id = u.user_id AND r.is_success = 1) AS last_recharge_ts,
                (SELECT MAX(w.event_ts) FROM withdraws w WHERE w.user_id = u.user_id AND w.is_success = 1) AS last_withdraw_ts
         FROM users u
         WHERE u.is_test = 0 AND ${DATE_WHERE.replace(/(first_recharge_time|register_date)/g, 'u.$1')}
           ${opts.deposit === 'yes' ? 'AND (u.first_recharge_amount > 0 OR u.total_recharge > 0)' : ''}
           ${opts.deposit === 'no' ? 'AND u.first_recharge_amount <= 0 AND u.total_recharge <= 0' : ''}
           ${sources.length ? `AND ${SRC} IN (${sources.map(() => '?').join(',')})` : ''}
         ORDER BY u.register_ts ASC, u.rowid ASC`
      )
      .all(startDate, endDate, ...sources)

    // 活跃天数 = 有成功充值或成功提现的日期数（UTC+7 自然日）
    const activeDayMap = new Map<string, number>()
    if (rows.length) {
      for (const r of this.db
        .prepare(
          `SELECT user_id, COUNT(DISTINCT d) AS n FROM (
             SELECT user_id, event_date AS d FROM recharges WHERE is_success = 1 AND user_id <> ''
             UNION ALL
             SELECT user_id, event_date AS d FROM withdraws WHERE is_success = 1 AND user_id <> ''
           ) GROUP BY user_id`
        )
        .all() as any[])
        activeDayMap.set(String(r.user_id), Number(r.n) || 0)
    }

    const seen = new Set<string>()
    let duplicates = 0
    const members: any[] = []
    for (const r of rows) {
      const id = String(r.user_id || r.account || '').trim()
      if (!id) continue
      if (seen.has(id)) {
        duplicates++
        continue
      }
      seen.add(id)
      const lastRecharge = Number(r.last_recharge_ts) || 0
      const lastWithdraw = Number(r.last_withdraw_ts) || 0
      const lastActive = Math.max(lastRecharge, lastWithdraw)
      if (cutoff && lastActive >= cutoff) continue
      const totalRecharge = Number(r.total_recharge) || 0
      const totalWithdraw = Number(r.total_withdraw) || 0
      members.push({
        userId: id,
        account: String(r.account || ''),
        source: String(r.source),
        registerChannel: String(r.register_channel || ''),
        registerTime: String(r.register_time || ''),
        firstRechargeTime: String(r.first_recharge_time || ''),
        firstRechargeAmount: Number(r.first_recharge_amount) || 0,
        totalRecharge,
        totalWithdraw,
        netDiff: Number((totalRecharge - totalWithdraw).toFixed(2)),
        rechargeCount: Number(r.recharge_count) || 0,
        withdrawCount: Number(r.withdraw_count) || 0,
        balance: Number(r.balance) || 0,
        lastRechargeTs: lastRecharge,
        lastWithdrawTs: lastWithdraw,
        lastActiveTs: lastActive,
        /** 距今几天没充提；从没充提为 null */
        activeDays: activeDayMap.get(String(r.user_id)) ?? 0,
        inactiveDays: lastActive ? Math.floor((nowMs - lastActive) / 86400000) : null,
      })
    }
    return { sourceOptions, members, duplicates, total: seen.size, inactiveDays, dateField, nowMs }
  }

  /**
   * 提现通道明细：日期范围内每笔成功提现（按提现日期 event_date），按时间先后；页面按通道分列显示 / 导出
   * 通道名取 channel_name，没有就用三方 ID
   */
  public getWithdrawChannels(startDate: string, endDate: string) {
    const rows: any[] = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(channel_name), ''), NULLIF(tripartite_id, ''), '未知通道') AS channel,
                actual_money AS amount,
                COALESCE(NULLIF(complete_time, ''), create_time) AS time,
                user_account AS account,
                order_no AS orderNo,
                finance_withdraw_type AS transferType
         FROM withdraws
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ?
         ORDER BY event_ts, order_key`
      )
      .all(startDate, endDate)
    return {
      rows: rows.map((r) => ({
        channel: String(r.channel),
        amount: Number(Number(r.amount ?? 0).toFixed(2)),
        time: String(r.time ?? ''),
        account: String(r.account ?? ''),
        orderNo: String(r.orderNo ?? ''),
        /** 1 自动转账、2 手动、0 没记到 */
        transferType: Number(r.transferType) || 0,
      })),
    }
  }

  /**
   * 存款统计：范围内每天、每个注册渠道，第 1 ~ 10 笔成功充值（首充、2存…10存）各有多少人
   * - 第几存按会员全部时间的成功充值先后排；本机订单没同步全的老会员，用会员表的累计充值次数补上前面缺的笔数
   * - 同一天充了第 2、3 笔的会员，2存、3存各算一次
   * - 另带每天各渠道的充值人数 / 金额
   * - same = 1：这个会员的首充也在同一天（页面勾「只看当天首充的人」时 2存起只算这些）
   */
  public getDepositCount(startDate: string, endDate: string) {
    const CH = `COALESCE(NULLIF(TRIM(u.register_channel), ''), '自然/未知')`
    const SEQ = `MAX(0, u.recharge_count - s.n) + s.rn`
    // 本机订单齐全（累计充值次数没超过本机笔数）且第 1 笔的日期 = 这一笔的日期
    const SAME = `CASE WHEN u.recharge_count <= s.n AND s.fd = s.d THEN 1 ELSE 0 END`
    const seqRows = this.db
      .prepare(
        `WITH s AS (
           SELECT r.user_id, r.event_date AS d, r.actual_money AS amt,
                  ROW_NUMBER() OVER (PARTITION BY r.user_id ORDER BY r.event_ts, r.order_key) AS rn,
                  COUNT(*) OVER (PARTITION BY r.user_id) AS n,
                  FIRST_VALUE(r.event_date) OVER (PARTITION BY r.user_id ORDER BY r.event_ts, r.order_key) AS fd
           FROM recharges r
           WHERE r.is_success = 1 AND r.user_id <> ''
             AND r.user_id IN (SELECT user_id FROM recharges WHERE is_success = 1 AND event_date >= ? AND event_date <= ?)
         )
         SELECT s.d AS d, ${CH} AS ch, ${SEQ} AS seq, ${SAME} AS same, COUNT(*) AS users, COALESCE(SUM(s.amt), 0) AS amount
         FROM s JOIN users u ON u.user_id = s.user_id
         WHERE u.is_test = 0 AND s.d >= ? AND s.d <= ? AND ${SEQ} <= 10
         GROUP BY 1, 2, 3, 4`
      )
      .all(startDate, endDate, startDate, endDate) as any[]
    const payerRows = this.db
      .prepare(
        `SELECT r.event_date AS d, ${CH} AS ch, COUNT(DISTINCT r.user_id) AS users, COALESCE(SUM(r.actual_money), 0) AS amount
         FROM recharges r JOIN users u ON u.user_id = r.user_id
         WHERE r.is_success = 1 AND u.is_test = 0 AND r.event_date >= ? AND r.event_date <= ?
         GROUP BY 1, 2`
      )
      .all(startDate, endDate) as any[]
    return {
      startDate,
      endDate,
      rows: seqRows.map((r) => ({
        d: String(r.d),
        ch: String(r.ch),
        seq: Number(r.seq),
        same: Number(r.same) === 1 ? 1 : 0,
        users: Number(r.users) || 0,
        amount: Number(Number(r.amount ?? 0).toFixed(2)),
      })),
      payers: payerRows.map((r) => ({
        d: String(r.d),
        ch: String(r.ch),
        users: Number(r.users) || 0,
        amount: Number(Number(r.amount ?? 0).toFixed(2)),
      })),
    }
  }

  /**
   * 首存复存转化（2存 / 3存）：首充日期在范围内的会员（按首充那天算一批），每人带注册渠道、注册来源、成功充值笔数
   * - 当天笔数 = 首充那天的成功充值笔数；累计笔数 = 首充那天起到现在的
   * - 另带范围内每天各渠道 + 来源的注册人数（算首充率用）
   * - 按渠道 / 来源筛选和汇总放在页面上做，改筛选不用重新查
   */
  public getDepositSequence(startDate: string, endDate: string) {
    const CH = `COALESCE(NULLIF(TRIM(u.register_channel), ''), '自然/未知')`
    const SRC = `COALESCE(NULLIF(u.channel_source, ''), '自然/未知')`
    const members = (
      this.db
        .prepare(
          `SELECT u.user_id AS uid, u.account, u.first_recharge_time AS ft, u.total_recharge AS tr, u.total_withdraw AS tw,
                  substr(u.first_recharge_time, 1, 10) AS d, ${CH} AS ch, ${SRC} AS src,
                  (SELECT COUNT(*) FROM recharges r WHERE r.user_id = u.user_id AND r.is_success = 1 AND r.event_date = substr(u.first_recharge_time, 1, 10)) AS same,
                  (SELECT COUNT(*) FROM recharges r WHERE r.user_id = u.user_id AND r.is_success = 1 AND r.event_date >= substr(u.first_recharge_time, 1, 10)) AS total
           FROM users u
           WHERE u.is_test = 0 AND u.first_recharge_time <> ''
             AND substr(u.first_recharge_time, 1, 10) >= ? AND substr(u.first_recharge_time, 1, 10) <= ?`
        )
        .all(startDate, endDate) as any[]
    ).map((r) => {
      // 首充那笔本地没同步到时至少算 1 笔
      const same = Math.max(1, Number(r.same) || 0)
      return {
        uid: String(r.uid),
        account: String(r.account || ''),
        ft: String(r.ft || ''),
        tr: Number(r.tr) || 0,
        tw: Number(r.tw) || 0,
        d: String(r.d),
        ch: String(r.ch),
        src: String(r.src),
        same,
        total: Math.max(same, Number(r.total) || 0),
      }
    })
    const registers = (
      this.db
        .prepare(
          `SELECT u.register_date AS d, ${CH} AS ch, ${SRC} AS src, COUNT(*) AS n FROM users u
           WHERE u.is_test = 0 AND u.register_date >= ? AND u.register_date <= ?
           GROUP BY 1, 2, 3`
        )
        .all(startDate, endDate) as any[]
    ).map((r) => ({ d: String(r.d), ch: String(r.ch), src: String(r.src), n: Number(r.n) || 0 }))
    return { startDate, endDate, members, registers }
  }

  public getChannelRetention(startDate: string, endDate: string, todayDate: string) {
    const BUCKETS = [
      { key: 'd0', label: '今日(当日复充)', shortLabel: '今日', offsetDays: 0 },
      { key: 'd1', label: '昨日(次日留存)', shortLabel: '次日', offsetDays: 1 },
      { key: 'd3', label: '3日留存', shortLabel: '3日', offsetDays: 2 },
      { key: 'd5', label: '5日留存', shortLabel: '5日', offsetDays: 4 },
      { key: 'd7', label: '7日留存', shortLabel: '7日', offsetDays: 6 },
      { key: 'd14', label: '14日留存', shortLabel: '14日', offsetDays: 13 },
      { key: 'd30', label: '30日留存', shortLabel: '30日', offsetDays: 29 },
      { key: 'd60', label: '60日留存', shortLabel: '60日', offsetDays: 59 },
    ] as const

    const dateToDayNum = (d: string): number => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d)
      if (!m) return 0
      return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000)
    }

    const todayDay = dateToDayNum(todayDate) || Math.floor(Date.now() / 86400000)

    // 1. 统计各 register_channel 在区间内的注册人数
    const regCountRows: any[] = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(TRIM(register_channel), ''), '自然/未知') AS channelName,
           COUNT(*) AS registerCount
         FROM users
         WHERE is_test = 0 AND register_date >= ? AND register_date <= ?
         GROUP BY COALESCE(NULLIF(TRIM(register_channel), ''), '自然/未知')`
      )
      .all(startDate, endDate)

    const regCountMap = new Map<string, number>()
    let totalRegisterCount = 0
    for (const r of regCountRows) {
      const ch = String(r.channelName || '自然/未知')
      const cnt = Number(r.registerCount ?? 0)
      regCountMap.set(ch, cnt)
      totalRegisterCount += cnt
    }

    // 2. 拉取区间内首充会员队列 (按 register_channel)
    const cohortRows: any[] = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(TRIM(register_channel), ''), '自然/未知') AS channelName,
           account,
           substr(first_recharge_time, 1, 10) AS firstDate
         FROM users
         WHERE is_test = 0 AND first_recharge_time != ''
           AND substr(first_recharge_time, 1, 10) >= ?
           AND substr(first_recharge_time, 1, 10) <= ?`
      )
      .all(startDate, endDate)

    // 3. 拉取从 startDate 起至 todayDate 的成功充值日明细（用于计算 D0 ~ D60 复充/留存）
    const maxEventDate = todayDate >= endDate ? todayDate : endDate
    const rechargeRows: any[] = this.db
      .prepare(
        `SELECT user_account AS account, event_date AS eventDate, COUNT(*) AS cnt
         FROM recharges
         WHERE is_success = 1 AND event_date >= ? AND event_date <= ?
         GROUP BY user_account, event_date`
      )
      .all(startDate, maxEventDate)

    // account(lowercase) -> Map<dayNum, orderCount>
    const userRechargeDays = new Map<string, Map<number, number>>()
    for (const r of rechargeRows) {
      const acct = String(r.account || '').trim().toLowerCase()
      const dayNum = dateToDayNum(String(r.eventDate || ''))
      if (!acct || !dayNum) continue
      let m = userRechargeDays.get(acct)
      if (!m) {
        m = new Map<number, number>()
        userRechargeDays.set(acct, m)
      }
      m.set(dayNum, (m.get(dayNum) || 0) + Number(r.cnt ?? 1))
    }

    interface BucketAcc {
      eligible: number
      exactCount: number
      cumCount: number
    }
    interface ChannelAcc {
      channelName: string
      registerCount: number
      firstDepositCount: number
      buckets: Record<string, BucketAcc>
    }

    const createAcc = (channelName: string, registerCount: number): ChannelAcc => {
      const buckets: Record<string, BucketAcc> = {}
      for (const b of BUCKETS) {
        buckets[b.key] = { eligible: 0, exactCount: 0, cumCount: 0 }
      }
      return { channelName, registerCount, firstDepositCount: 0, buckets }
    }

    const allAcc = createAcc('全部渠道汇总', totalRegisterCount)
    const chMap = new Map<string, ChannelAcc>()

    const getOrCreateCh = (ch: string): ChannelAcc => {
      let acc = chMap.get(ch)
      if (!acc) {
        acc = createAcc(ch, regCountMap.get(ch) || 0)
        chMap.set(ch, acc)
      }
      return acc
    }

    for (const u of cohortRows) {
      const ch = String(u.channelName || '自然/未知')
      const acct = String(u.account || '').trim().toLowerCase()
      const d0 = dateToDayNum(String(u.firstDate || ''))
      if (!acct || !d0) continue

      const chAcc = getOrCreateCh(ch)
      chAcc.firstDepositCount++
      allAcc.firstDepositCount++

      const dayCounts = userRechargeDays.get(acct)
      const d0Orders = dayCounts?.get(d0) || 0

      // 预计算该用户在 (d0, d0+59] 内最早一次复充的相对天数，加速区间累计判断
      let minFollowupDiff = Infinity
      if (dayCounts) {
        for (const dayNum of dayCounts.keys()) {
          const diff = dayNum - d0
          if (diff >= 1 && diff < minFollowupDiff) {
            minFollowupDiff = diff
          }
        }
      }

      for (const b of BUCKETS) {
        if (d0 + b.offsetDays > todayDay) continue
        chAcc.buckets[b.key].eligible++
        allAcc.buckets[b.key].eligible++

        if (b.offsetDays === 0) {
          if (d0Orders >= 2) {
            chAcc.buckets[b.key].exactCount++
            chAcc.buckets[b.key].cumCount++
            allAcc.buckets[b.key].exactCount++
            allAcc.buckets[b.key].cumCount++
          }
        } else {
          if (dayCounts && dayCounts.has(d0 + b.offsetDays)) {
            chAcc.buckets[b.key].exactCount++
            allAcc.buckets[b.key].exactCount++
          }
          if (minFollowupDiff <= b.offsetDays) {
            chAcc.buckets[b.key].cumCount++
            allAcc.buckets[b.key].cumCount++
          }
        }
      }
    }

    // 把只有注册但暂无首充的渠道也纳入列表（仅展示，首充为 0）
    for (const [ch, regCnt] of regCountMap.entries()) {
      if (!chMap.has(ch) && regCnt > 0) {
        chMap.set(ch, createAcc(ch, regCnt))
      }
    }

    const formatRow = (acc: ChannelAcc, isTotal = false) => {
      const bucketsOut: Record<
        string,
        {
          eligible: number
          exactCount: number
          exactRate: number | null
          cumCount: number
          cumRate: number | null
        }
      > = {}
      for (const b of BUCKETS) {
        const st = acc.buckets[b.key]
        bucketsOut[b.key] = {
          eligible: st.eligible,
          exactCount: st.exactCount,
          exactRate: st.eligible > 0 ? Number((st.exactCount / st.eligible).toFixed(6)) : null,
          cumCount: st.cumCount,
          cumRate: st.eligible > 0 ? Number((st.cumCount / st.eligible).toFixed(6)) : null,
        }
      }
      return {
        channelName: acc.channelName,
        isTotal,
        registerCount: acc.registerCount,
        firstDepositCount: acc.firstDepositCount,
        conversionRate:
          acc.registerCount > 0 ? Number((acc.firstDepositCount / acc.registerCount).toFixed(6)) : 0,
        buckets: bucketsOut,
      }
    }

    const channels = Array.from(chMap.values())
      .sort((a, b) => b.firstDepositCount - a.firstDepositCount || b.registerCount - a.registerCount)
      .map((acc) => formatRow(acc, false))

    return {
      startDate,
      endDate,
      todayDate,
      buckets: BUCKETS.map((b) => ({
        key: b.key,
        label: b.label,
        shortLabel: b.shortLabel,
        offsetDays: b.offsetDays,
      })),
      summary: formatRow(allAcc, true),
      channels,
    }
  }

  /**
   * 渠道每日报表：按 register_channel × 日期，一行一天（全部渠道另算一份）
   * - 注册人数：当天注册；注册且首充人数：当天注册、至今已首充
   * - 首充人数 / 首充金额：首充时间在当天（不论哪天注册）；首充比例 = 首充人数 ÷ 注册人数
   * - 充值总人数 / 金额：该渠道会员当天成功充值
   * - 二充人数：当天首充、至今成功充值 ≥ 2 笔；复充人数：当天首充、当天就充了 ≥ 2 笔，复充金额 = 这些人当天除首充外的充值
   * - n 日：当天首充的人在第 n 天（首充日算第 1 天）的充值金额 / 有充值人数 / 留存率（÷ 首充人数），日期未到为 null
   */
  public getChannelDailyReport(startDate: string, endDate: string, todayDate: string) {
    const RETENTION_DAYS = [2, 3, 4, 7, 14, 30, 60]
    const ALL_KEY = '__ALL__'
    const dayNum = (d: string): number => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d)
      return m ? Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : 0
    }
    const dayStr = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10)
    const startDay = dayNum(startDate)
    const endDay = dayNum(endDate)
    const todayDay = dayNum(todayDate) || endDay
    if (!startDay || !endDay || endDay < startDay) return { channels: [], retentionDays: RETENTION_DAYS, rowsByChannel: {} }
    const chExpr = `COALESCE(NULLIF(TRIM(u.register_channel), ''), '自然/未知')`

    interface RetCell { amount: number; users: number }
    interface DayAcc {
      registerCount: number
      registerFirstCount: number
      payUsers: number
      payAmount: number
      firstCount: number
      firstAmount: number
      secondCount: number
      repeatCount: number
      repeatAmount: number
      ret: RetCell[]
      updatedAt: string
    }
    const newDay = (): DayAcc => ({
      registerCount: 0,
      registerFirstCount: 0,
      payUsers: 0,
      payAmount: 0,
      firstCount: 0,
      firstAmount: 0,
      secondCount: 0,
      repeatCount: 0,
      repeatAmount: 0,
      ret: RETENTION_DAYS.map(() => ({ amount: 0, users: 0 })),
      updatedAt: '',
    })
    const accs = new Map<string, Map<number, DayAcc>>()
    const currencyCount = new Map<string, Map<string, number>>()
    const registerTotals = new Map<string, number>()
    const get = (ch: string, day: number): DayAcc => {
      let m = accs.get(ch)
      if (!m) accs.set(ch, (m = new Map()))
      let a = m.get(day)
      if (!a) m.set(day, (a = newDay()))
      return a
    }
    // 同时累加到具体渠道和「全部渠道」
    const both = (ch: string, day: number, fn: (a: DayAcc) => void) => {
      fn(get(ch, day))
      fn(get(ALL_KEY, day))
    }
    const touch = (a: DayAcc, t: string) => {
      if (t && t > a.updatedAt) a.updatedAt = t
    }

    // 1. 注册
    const regRows: any[] = this.db
      .prepare(
        `SELECT ${chExpr} AS ch, u.register_date AS d, u.currency AS currency, COUNT(*) AS cnt,
           SUM(CASE WHEN u.first_recharge_time != '' THEN 1 ELSE 0 END) AS firstCnt
         FROM users u
         WHERE u.is_test = 0 AND u.register_date >= ? AND u.register_date <= ?
         GROUP BY ch, d, currency`
      )
      .all(startDate, endDate)
    for (const r of regRows) {
      const ch = String(r.ch)
      const cnt = Number(r.cnt ?? 0)
      both(ch, dayNum(String(r.d)), (a) => {
        a.registerCount += cnt
        a.registerFirstCount += Number(r.firstCnt ?? 0)
      })
      registerTotals.set(ch, (registerTotals.get(ch) || 0) + cnt)
      const cur = String(r.currency || '')
      if (cur) {
        for (const k of [ch, ALL_KEY]) {
          let m = currencyCount.get(k)
          if (!m) currencyCount.set(k, (m = new Map()))
          m.set(cur, (m.get(cur) || 0) + cnt)
        }
      }
    }

    // 2. 当天成功充值（人数按会员去重）
    const payRows: any[] = this.db
      .prepare(
        `SELECT ${chExpr} AS ch, r.event_date AS d, COUNT(DISTINCT r.user_id) AS users,
           COALESCE(SUM(r.actual_money), 0) AS amount,
           MAX(COALESCE(NULLIF(r.complete_time, ''), r.create_time)) AS lastTime
         FROM recharges r JOIN users u ON u.user_id = r.user_id
         WHERE u.is_test = 0 AND r.is_success = 1 AND r.event_date >= ? AND r.event_date <= ?
         GROUP BY ch, d`
      )
      .all(startDate, endDate)
    for (const r of payRows) {
      const users = Number(r.users ?? 0)
      const amount = Number(r.amount ?? 0)
      const t = String(r.lastTime || '')
      both(String(r.ch), dayNum(String(r.d)), (a) => {
        a.payUsers += users
        a.payAmount += amount
        touch(a, t)
      })
    }

    // 3. 首充队列 + 之后每天的充值
    const cohortRows: any[] = this.db
      .prepare(
        `SELECT u.user_id AS userId, ${chExpr} AS ch, substr(u.first_recharge_time, 1, 10) AS d,
           u.first_recharge_amount AS firstAmount
         FROM users u
         WHERE u.is_test = 0 AND u.first_recharge_time != ''
           AND substr(u.first_recharge_time, 1, 10) >= ? AND substr(u.first_recharge_time, 1, 10) <= ?`
      )
      .all(startDate, endDate)
    const lastDay = Math.max(endDay, todayDay)
    const followRows: any[] = this.db
      .prepare(
        `SELECT r.user_id AS userId, r.event_date AS d, COUNT(*) AS cnt, COALESCE(SUM(r.actual_money), 0) AS amount,
           MAX(COALESCE(NULLIF(r.complete_time, ''), r.create_time)) AS lastTime
         FROM recharges r JOIN users u ON u.user_id = r.user_id
         WHERE u.is_test = 0 AND r.is_success = 1 AND r.event_date >= ? AND r.event_date <= ?
           AND u.first_recharge_time != ''
           AND substr(u.first_recharge_time, 1, 10) >= ? AND substr(u.first_recharge_time, 1, 10) <= ?
         GROUP BY r.user_id, r.event_date`
      )
      .all(startDate, dayStr(lastDay), startDate, endDate)
    const userDays = new Map<string, Map<number, { cnt: number; amount: number; lastTime: string }>>()
    for (const r of followRows) {
      const uid = String(r.userId)
      let m = userDays.get(uid)
      if (!m) userDays.set(uid, (m = new Map()))
      m.set(dayNum(String(r.d)), { cnt: Number(r.cnt ?? 0), amount: Number(r.amount ?? 0), lastTime: String(r.lastTime || '') })
    }

    for (const u of cohortRows) {
      const d0 = dayNum(String(u.d))
      if (!d0) continue
      const days = userDays.get(String(u.userId))
      const firstAmount = Number(u.firstAmount ?? 0)
      let totalOrders = 0
      if (days) for (const [d, v] of days) if (d >= d0) totalOrders += v.cnt
      const d0Info = days?.get(d0)
      both(String(u.ch), d0, (a) => {
        a.firstCount++
        a.firstAmount += firstAmount
        if (totalOrders >= 2) a.secondCount++
        if (d0Info && d0Info.cnt >= 2) {
          a.repeatCount++
          a.repeatAmount += Math.max(0, d0Info.amount - firstAmount)
        }
        RETENTION_DAYS.forEach((n, i) => {
          const info = days?.get(d0 + n - 1)
          if (!info) return
          a.ret[i].users++
          a.ret[i].amount += info.amount
          touch(a, info.lastTime)
        })
        if (d0Info) touch(a, d0Info.lastTime)
      })
    }

    const round2 = (v: number) => Number(v.toFixed(2))
    const rate = (a: number, b: number) => (b > 0 ? a / b : null)
    const rowsByChannel: Record<string, any[]> = {}
    const channelKeys = new Set<string>([ALL_KEY, ...accs.keys()])
    for (const ch of channelKeys) {
      const m = accs.get(ch)
      const curMap = currencyCount.get(ch)
      const currency = curMap ? [...curMap.entries()].sort((a, b) => b[1] - a[1])[0][0] : ''
      const rows: any[] = []
      for (let d = endDay; d >= startDay; d--) {
        const a = m?.get(d) || newDay()
        rows.push({
          date: dayStr(d),
          currency,
          registerCount: a.registerCount,
          payUsers: a.payUsers,
          payAmount: round2(a.payAmount),
          firstAmount: round2(a.firstAmount),
          firstRate: rate(a.firstCount, a.registerCount),
          firstCount: a.firstCount,
          registerFirstCount: a.registerFirstCount,
          secondCount: a.secondCount,
          secondRate: rate(a.secondCount, a.firstCount),
          repeatAmount: round2(a.repeatAmount),
          repeatRate: rate(a.repeatCount, a.firstCount),
          repeatCount: a.repeatCount,
          // 第 n 天还没到 → null（页面显示 -）
          retention: RETENTION_DAYS.map((n, i) =>
            d + n - 1 > todayDay
              ? null
              : { amount: round2(a.ret[i].amount), users: a.ret[i].users, rate: a.firstCount > 0 ? a.ret[i].users / a.firstCount : 0 }
          ),
          updatedAt: a.updatedAt,
        })
      }
      rowsByChannel[ch] = rows
    }

    const channels = [...channelKeys]
      .filter((k) => k !== ALL_KEY)
      .map((name) => ({ name, registerCount: registerTotals.get(name) || 0 }))
      .sort((a, b) => b.registerCount - a.registerCount || a.name.localeCompare(b.name))

    return { channels, retentionDays: RETENTION_DAYS, rowsByChannel }
  }
}
