<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatNumberWithCommas } from '../tab3/utils/formatters'
import { useVirtualRows } from '../../composables/useVirtualRows'
import TagComboInput from '../../components/TagComboInput.vue'
import { last7DaysRange, useRecallDistributeSettings } from './recallDistributeSettings'
import { saveRecallRecords } from './recallRecords'

/**
 * 召回赠送「立即配送」：把名单按（赠送金额 + 超级加倍档次）分批，调用后台活动配送 /activity/distribute
 * - 同金额同档次的账号合并成一批（每批最多 BATCH_SIZE 人，同一账号在一批里只出现一次）
 * - 成功的批次记进本机 Tab5 配送记录（带标识）；可按「时间范围 + 标识」跳过送过的 / 送满 N 次的
 * - 一批一批顺序提交，不自动重试；结果未知时整个停下，需到后台核对
 */

const props = defineProps<{
  siteId: string
  /** byId = 按会员 ID 配送（导入配送里表格没账号的）；这种行 account 可能为空 */
  rows: { rowKey: string; userId: string; account: string; amount: number; ruleId: string; byId?: boolean }[]
  ruleName: (id: string) => string
  /** 时间范围内每个账号送过几次（按弹窗的标识 / 范围设置统计） */
  sentStats: Map<string, { count: number; lastTime: string; tags: string[] }>
  /** 用过的标识 */
  usedTags: string[]
  statsError: string
  /** 重新读配送记录 */
  reloadStats: () => Promise<void>
  /** 记进配送记录的来源：召回 / 按充值日期 / 导入配送 */
  source: 'recall' | 'recharge' | 'import'
}>()
const emit = defineEmits<{ (e: 'close'): void }>()

const BATCH_SIZE = 50
const ROW_HEIGHT = 30

interface Batch {
  idx: number
  amount: number
  ruleId: string
  /** 按会员 ID 配送（后台 userType 1） */
  byId: boolean
  users: { account: string; userId: string }[]
  status: 'pending' | 'running' | 'ok' | 'fail' | 'unknown'
  message: string
}

const settings = useRecallDistributeSettings(props.siteId)

const lastKey = () => `tab6RecallDistributeLast_${props.siteId}`
const lastRun = ref<{ time: string; activityId: string; tag: string; okBatches: number; failBatches: number; people: number; amount: number } | null>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(lastKey()) || 'null')
    } catch {
      return null
    }
  })()
)

/** 按充值日期菜单手动填了活动 ID：用它配送，并且不开超级加倍 */
const customActivity = computed(() => props.source === 'recharge' && !!String(settings.value.rechargeActivityId ?? '').trim())
/** 这次配送用的活动 ID */
const activityId = computed(() =>
  customActivity.value ? String(settings.value.rechargeActivityId).trim() : String(settings.value.activityId).trim()
)

const sentCount = (account: string) => props.sentStats.get(account)?.count ?? 0
/** 认人用的：有账号用账号，只有 ID 用「ID:xxx」（配送记录 / 已送统计也按它） */
const memberKey = (u: { account: string; userId: string }) => u.account || `ID:${u.userId}`

/** 按「送过的怎么处理」筛出这次要送的名单行，并统计跳过原因 */
const plan = computed(() => {
  const s = settings.value
  const maxTimes = Math.max(0, Math.floor(Number(s.maxTimes) || 0))
  const used = new Map<string, number>()
  const rows: typeof props.rows = []
  let noRule = 0
  let zero = 0
  let sent = 0
  for (const row of props.rows) {
    // 手动活动 ID 不开超级加倍：档次清空，也不因为没档次跳过
    const r = customActivity.value ? { ...row, ruleId: '' } : row
    if (!(r.amount > 0) || !(r.byId ? r.userId : r.account)) {
      zero++
      continue
    }
    if (!r.ruleId && !s.includeNoRule && !customActivity.value) {
      noRule++
      continue
    }
    const key = memberKey(r)
    const history = sentCount(key)
    if (s.repeatMode === 'skipSent' && history > 0) {
      sent++
      continue
    }
    if (s.repeatMode === 'maxTimes') {
      // 送满 N 次不再送：这次最多补到 N 次
      const n = used.get(key) ?? 0
      if (history + n >= maxTimes) {
        sent++
        continue
      }
      used.set(key, n + 1)
    }
    rows.push(r)
  }
  return { rows, skipped: { noRule, zero, sent } }
})
const skipped = computed(() => plan.value.skipped)

function buildBatches(): Batch[] {
  const groups = new Map<string, { amount: number; ruleId: string; byId: boolean; users: { account: string; userId: string }[] }>()
  for (const r of plan.value.rows) {
    const byId = !!r.byId
    const k = `${r.amount}|${r.ruleId}|${byId ? 'id' : 'acc'}`
    if (!groups.has(k)) groups.set(k, { amount: r.amount, ruleId: r.ruleId, byId, users: [] })
    groups.get(k)!.users.push({ account: r.account, userId: r.userId })
  }
  const out: Batch[] = []
  for (const g of groups.values()) {
    // 同一账号在一组里出现多次（送多次）：拆到不同批次
    const batches: { account: string; userId: string }[][] = []
    for (const u of g.users) {
      let b = batches.find((x) => x.length < BATCH_SIZE && !x.some((y) => memberKey(y) === memberKey(u)))
      if (!b) batches.push((b = []))
      b.push(u)
    }
    for (const users of batches) {
      out.push({ idx: out.length + 1, amount: g.amount, ruleId: g.ruleId, byId: g.byId, users, status: 'pending', message: '' })
    }
  }
  return out
}

const batches = ref<Batch[]>(buildBatches())
watch(plan, () => {
  if (!busy.value) batches.value = buildBatches()
})

// 改了标识 / 时间范围 / 只算本标识：重新读配送记录
watch(
  () => [settings.value.tag, settings.value.rangeStart, settings.value.rangeEnd, settings.value.onlyThisTag],
  () => {
    if (!busy.value) void props.reloadStats()
  }
)
// 每次打开弹窗「送过」的时间范围都重置成近 7 日（放在上面的 watch 之后，范围变了会重新读配送记录）
Object.assign(settings.value, last7DaysRange())

const pendingBatches = computed(() => batches.value.filter((b) => b.status === 'pending'))
const totalPeople = computed(() => pendingBatches.value.reduce((s, b) => s + b.users.length, 0))
const totalAmount = computed(() => pendingBatches.value.reduce((s, b) => s + b.amount * b.users.length, 0))
const okCount = computed(() => batches.value.filter((b) => b.status === 'ok').length)
const failCount = computed(() => batches.value.filter((b) => b.status === 'fail' || b.status === 'unknown').length)

const { containerRef, onScroll, visibleRows, padTop, padBottom } = useVirtualRows(batches, ROW_HEIGHT)

const busy = ref(false)
const stopping = ref(false)
const error = ref('')

function checkSettings(): boolean {
  error.value = ''
  const s = settings.value
  if (!/^\d+$/.test(activityId.value)) error.value = '活动 ID 要是数字'
  else if (!(Number(s.playCodeMul) >= 0) || String(s.playCodeMul).trim() === '') error.value = '打码倍数要填数字'
  else if (!(Number(s.playCodeLimit) >= 0) || String(s.playCodeLimit).trim() === '') error.value = '打码限制要填数字'
  else if (!String(s.tag).trim()) error.value = '请填配送标识（用来记录和判断是否送过）'
  else if (s.repeatMode === 'maxTimes' && !(Number(s.maxTimes) >= 1)) error.value = '「送满几次不再送」要填 1 以上的数字'
  else return true
  return false
}

async function sendBatch(b: Batch): Promise<void> {
  b.status = 'running'
  b.message = ''
  try {
    const s = settings.value
    const res = await window.browserAPI.tab6.recallDistribute({
      activityId: activityId.value,
      tag: String(s.tag).trim(),
      users: b.users.map((u) => ({ account: u.account, userId: u.userId })),
      byId: b.byId,
      amount: b.amount,
      playCodeMul: Number(s.playCodeMul),
      playCodeLimit: Number(s.playCodeLimit),
      superDoubleRuleId: b.ruleId,
      frontRemark: String(s.frontRemark || ''),
      backendRemark: String(s.backendRemark || ''),
    })
    if (res.ok) {
      b.status = 'ok'
      b.message = res.message || '成功'
      // 配送记录写到数据来源库（连远程就是对方的库）；没写成的下次自动补写
      const saveErr = await saveRecallRecords(
        props.siteId,
        b.users.map((u) => ({
          source: props.source,
          tag: String(s.tag).trim(),
          account: memberKey(u),
          userId: u.userId,
          amount: b.amount,
          ruleId: b.ruleId,
          activityId: activityId.value,
          distributeTime: res.distributeTime || '',
          distributeTs: res.distributeTs || Date.now(),
        }))
      )
      if (saveErr) b.message = `${b.message}（配送记录暂未写进数据库：${saveErr}，之后会自动补写）`
    } else {
      // 「结果未知」：请求可能已经生效，不能当失败重发
      b.status = /结果未知/.test(res.message) ? 'unknown' : 'fail'
      b.message = res.message
    }
  } catch (err: any) {
    b.status = 'unknown'
    b.message = `结果未知：${err?.message || err}`
  }
}

async function run(list: Batch[]) {
  if (list.length === 0 || !checkSettings()) return
  const people = list.reduce((s, b) => s + b.users.length, 0)
  const amount = list.reduce((s, b) => s + b.amount * b.users.length, 0)
  const ok = window.confirm(
    `将在 ${props.siteId} 后台活动 ${activityId.value}${customActivity.value ? '（不开超级加倍）' : ''} 配送 ${list.length} 批、${people} 人次，合计 ${formatNumberWithCommas(amount)}，标识「${settings.value.tag}」，确定？`
  )
  if (!ok) return
  busy.value = true
  stopping.value = false
  let okBatches = 0
  let failBatches = 0
  let sentPeople = 0
  let sentAmount = 0
  try {
    for (const b of list) {
      if (stopping.value) break
      await sendBatch(b)
      if (b.status === 'ok') {
        okBatches++
        sentPeople += b.users.length
        sentAmount += b.amount * b.users.length
      } else {
        failBatches++
      }
      if (b.status === 'unknown') {
        error.value = '有一批结果未知，已停止。请先到后台配送记录核对这一批是否已发，再决定是否继续'
        break
      }
    }
  } finally {
    busy.value = false
    stopping.value = false
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    lastRun.value = {
      time: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      activityId: activityId.value,
      tag: String(settings.value.tag),
      okBatches,
      failBatches,
      people: sentPeople,
      amount: sentAmount,
    }
    try {
      localStorage.setItem(lastKey(), JSON.stringify(lastRun.value))
    } catch {}
    // 名单的「已送」标记跟着刷新（弹窗里已提交的批次状态保留，不重算）
    await props.reloadStats()
  }
}

/** 批次里的人：按 ID 配送的列 ID，否则列账号 */
const batchUsers = (b: Batch) => b.users.map((u) => (b.byId ? u.userId : u.account)).join(',')

/** 测试：只配送第一批里的第一个账号 */
async function testFirst() {
  const first = pendingBatches.value[0]
  if (!first) return
  if (first.users.length === 1) return run([first])
  // 把第一个账号拆成单独一批
  const single: Batch = { ...first, idx: 0, users: [first.users[0]], status: 'pending', message: '' }
  first.users = first.users.slice(1)
  batches.value = [single, ...batches.value]
  await run([single])
}

// ===== 配送后审核：后台「奖励审核」里本活动的待审核记录，逐条审核通过 =====
interface AuditItem {
  id: string
  activityId: string
  activityName: string
  account: string
  amount: number
  createTime: string
  status: 'pending' | 'running' | 'ok' | 'fail'
  message: string
}
const auditItems = ref<AuditItem[]>([])
const auditLoaded = ref(false)
const auditLoading = ref(false)
const auditBusy = ref(false)
const auditError = ref('')
const auditOtherCount = ref(0)
/** 只审核名单里的账号（默认开），关掉则审核这个活动全部待审核记录 */
const auditOnlyList = ref(true)
const listAccounts = computed(() => new Set(props.rows.map((r) => r.account)))
const auditTargets = computed(() =>
  auditItems.value.filter((x) => !auditOnlyList.value || listAccounts.value.has(x.account))
)
const auditPending = computed(() => auditTargets.value.filter((x) => x.status === 'pending'))
const auditOk = computed(() => auditItems.value.filter((x) => x.status === 'ok').length)
const auditFail = computed(() => auditItems.value.filter((x) => x.status === 'fail').length)
const auditAmount = computed(() => auditPending.value.reduce((s, x) => s + x.amount, 0))

async function loadAudits() {
  auditError.value = ''
  auditLoading.value = true
  try {
    const res = await window.browserAPI.tab6.rewardAuditList()
    if (!res.ok) throw new Error(res.error || '获取审核列表失败')
    const mine = res.items.filter((x) => x.activityId === activityId.value)
    auditOtherCount.value = res.items.length - mine.length
    auditItems.value = mine.map((x) => ({ ...x, status: 'pending', message: '' }))
    auditLoaded.value = true
    if (res.skipped > 0) auditError.value = `有 ${res.skipped} 条待审核记录读不到活动 ID，没有列出`
  } catch (err: any) {
    auditError.value = err?.message || String(err)
  } finally {
    auditLoading.value = false
  }
}

async function approveAll() {
  const list = auditPending.value.slice()
  if (list.length === 0) return
  if (!window.confirm(`审核通过活动 ${activityId.value} 的 ${list.length} 条待审核记录，合计 ${formatNumberWithCommas(auditAmount.value)}，确定？`)) return
  auditBusy.value = true
  stopping.value = false
  try {
    // 批量审核：每次最多 AUDIT_BATCH 条
    for (let i = 0; i < list.length; i += AUDIT_BATCH) {
      if (stopping.value) break
      const chunk = list.slice(i, i + AUDIT_BATCH)
      chunk.forEach((it) => (it.status = 'running'))
      const res = await window.browserAPI.tab6.rewardAuditApprove({ ids: chunk.map((it) => it.id) })
      chunk.forEach((it) => {
        it.status = res.ok ? 'ok' : 'fail'
        it.message = res.message
      })
      // 结果未知：可能已经审核了，停下来核对
      if (!res.ok && /结果未知/.test(res.message)) {
        auditError.value = '有一批审核结果未知，已停止。请点「获取待审核」重新拉一次，已通过的就不会再出现'
        break
      }
    }
  } finally {
    auditBusy.value = false
    stopping.value = false
  }
}

/** 批量审核每次提交的条数 */
const AUDIT_BATCH = 100

const auditStatusText = (x: AuditItem) =>
  x.status === 'ok' ? '✅ 已通过' : x.status === 'running' ? '⏳ 审核中' : x.status === 'fail' ? `❌ ${x.message}` : '待审核'

const statusText = (b: Batch) =>
  b.status === 'ok'
    ? '✅ 已配送'
    : b.status === 'running'
      ? '⏳ 提交中'
      : b.status === 'fail'
        ? `❌ ${b.message}`
        : b.status === 'unknown'
          ? `⚠️ ${b.message}`
          : '待配送'
</script>

<template>
  <div class="modal-mask" @click.self="!busy && !auditBusy && emit('close')">
    <div class="modal-panel">
      <div class="modal-header">
        <span>立即配送到 {{ siteId }} 后台（活动配送）</span>
        <button class="modal-close" :disabled="busy || auditBusy" @click="emit('close')">×</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <span class="form-label">活动 ID</span>
          <input v-model="settings.activityId" class="num-input short" />
          <span class="form-label">打码倍数</span>
          <input v-model="settings.playCodeMul" class="num-input short" />
          <span class="form-label">打码限制</span>
          <input v-model="settings.playCodeLimit" class="num-input short" />
        </div>
        <div v-if="source === 'recharge'" class="form-row">
          <span class="form-label">手动活动 ID</span>
          <input v-model="settings.rechargeActivityId" class="num-input short" placeholder="不填" />
          <span class="text-muted text-xs">
            {{ customActivity ? `用活动 ${activityId} 配送，不开超级加倍（名单里的档次不用）` : '不填 = 用上面的活动 ID，按名单档次开超级加倍' }}
          </span>
        </div>
        <div class="form-row">
          <span class="form-label">前台备注</span>
          <input v-model="settings.frontRemark" class="num-input text-input" placeholder="可不填" />
          <span class="form-label">后台备注</span>
          <input v-model="settings.backendRemark" class="num-input text-input" placeholder="可不填" />
        </div>
        <div class="form-section">
          <div class="form-row">
            <span class="form-label">配送标识</span>
            <TagComboInput v-model="settings.tag" :options="usedTags" width="220px" placeholder="如：超级加倍召回-12月第1周" empty-text="还没用过标识，直接输入新的" />
            <span class="text-muted text-xs">记进本机配送记录，名单「已送」按它和下面的范围统计</span>
          </div>
          <div class="form-row">
            <span class="form-label">送过的判断</span>
            <input v-model="settings.rangeStart" type="date" class="num-input date-input" />
            <span>~</span>
            <input v-model="settings.rangeEnd" type="date" class="num-input date-input" />
            <label class="check"><input v-model="settings.onlyThisTag" type="checkbox" /> 只算这个标识</label>
          </div>
          <div class="form-row">
            <span class="form-label">送过的</span>
            <select v-model="settings.repeatMode" class="num-input select-input">
              <option value="skipSent">送过就不再送</option>
              <option value="maxTimes">送满几次不再送</option>
              <option value="send">照样送</option>
            </select>
            <template v-if="settings.repeatMode === 'maxTimes'">
              <input v-model="settings.maxTimes" class="num-input short" />
              <span>次（这次最多补到这个次数）</span>
            </template>
            <label class="check"><input v-model="settings.includeNoRule" type="checkbox" /> 没有超级加倍档次的也配送（不开超级加倍）</label>
          </div>
          <div v-if="statsError" class="text-red text-xs">⚠️ 读配送记录失败：{{ statsError }}</div>
        </div>
        <div class="text-muted text-xs">
          配送时间 = 提交时的当前时间；成功的批次记进数据库的配送记录（连远程就是对方电脑的库，几台电脑共用）；配送金额 = 名单里的赠送金额；开启超级加倍，档次 = 名单里命中的档次。同金额同档次的账号合并成一批（每批最多 {{ BATCH_SIZE }} 人），按顺序提交、不自动重试。参数自动记住。
        </div>
        <div class="form-row text-xs">
          待配送 <b>{{ pendingBatches.length }}</b> 批 / <b>{{ formatNumberWithCommas(totalPeople) }}</b> 人次，合计
          <b class="text-emerald">{{ formatNumberWithCommas(totalAmount) }}</b>；本次成功 {{ okCount }} 批，失败 {{ failCount }} 批
          <span class="text-muted">（跳过：没有档次 {{ skipped.noRule }}、金额为 0 {{ skipped.zero }}、送过 {{ skipped.sent }}）</span>
        </div>
        <div v-if="lastRun" class="text-muted text-xs">
          上次配送：{{ lastRun.time }}，活动 {{ lastRun.activityId }}，标识「{{ lastRun.tag || '-' }}」，成功 {{ lastRun.okBatches }} 批 / {{ lastRun.people }} 人次 / 合计
          {{ formatNumberWithCommas(lastRun.amount) }}，失败 {{ lastRun.failBatches }} 批
        </div>
        <div v-if="error" class="text-red text-xs">⚠️ {{ error }}</div>

        <div ref="containerRef" class="table-wrap batch-list" @scroll="onScroll">
          <table class="data-table list-table">
            <thead>
              <tr>
                <th>#</th>
                <th class="text-right">金额</th>
                <th>超级加倍档次</th>
                <th class="text-right">人数</th>
                <th>账号</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="batches.length === 0">
                <td colspan="6" class="empty-cell">没有要配送的会员</td>
              </tr>
              <tr v-if="padTop > 0" class="pad-row" :style="{ height: `${padTop}px` }"><td colspan="6"></td></tr>
              <tr v-for="{ row: b } in visibleRows" :key="`${b.idx}-${b.ruleId}-${b.amount}`" :style="{ height: `${ROW_HEIGHT}px` }">
                <td class="mono">{{ b.idx || '测试' }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(b.amount) }}</td>
                <td :title="b.ruleId">{{ b.ruleId ? `${b.ruleId} ${ruleName(b.ruleId)}` : '不开超级加倍' }}</td>
                <td class="text-right mono">{{ b.users.length }}</td>
                <td class="accounts" :title="batchUsers(b)">{{ b.byId ? '按ID：' : '' }}{{ batchUsers(b) }}</td>
                <td
                  :class="{ 'text-emerald': b.status === 'ok', 'text-red': b.status === 'fail' || b.status === 'unknown' }"
                  :title="b.message"
                >
                  {{ statusText(b) }}
                </td>
              </tr>
              <tr v-if="padBottom > 0" class="pad-row" :style="{ height: `${padBottom}px` }"><td colspan="6"></td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="audit-section">
        <div class="form-row">
          <span class="form-label">配送后审核</span>
          <button class="btn-mini" :disabled="busy || auditBusy || auditLoading" @click="loadAudits">
            {{ auditLoading ? '获取中...' : '🔍 获取待审核' }}
          </button>
          <label class="check"><input v-model="auditOnlyList" type="checkbox" :disabled="auditBusy" /> 只审核名单里的账号</label>
          <template v-if="auditLoaded">
            <span class="text-xs">
              活动 {{ activityId }} 待审核 <b>{{ auditItems.length }}</b> 条，这次要审核 <b>{{ auditPending.length }}</b> 条（合计
              <b class="text-emerald">{{ formatNumberWithCommas(auditAmount) }}</b>），已通过 {{ auditOk }}，失败 {{ auditFail }}
              <span class="text-muted">（其他活动的待审核 {{ auditOtherCount }} 条不动）</span>
            </span>
          </template>
          <button class="btn-mini btn-primary" :disabled="busy || auditBusy || auditPending.length === 0" @click="approveAll">
            {{ auditBusy ? '审核中...' : `✅ 全部审核通过（${auditPending.length}）` }}
          </button>
        </div>
        <div v-if="auditError" class="text-red text-xs">⚠️ {{ auditError }}</div>
        <div v-if="auditTargets.length" class="table-wrap audit-list">
          <table class="data-table list-table">
            <thead>
              <tr>
                <th>审核ID</th>
                <th>账号</th>
                <th class="text-right">金额</th>
                <th>活动</th>
                <th>时间</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="x in auditTargets.slice(0, 200)" :key="x.id">
                <td class="mono">{{ x.id }}</td>
                <td>{{ x.account || '-' }}</td>
                <td class="text-right mono">{{ formatNumberWithCommas(x.amount) }}</td>
                <td>{{ x.activityId }} {{ x.activityName }}</td>
                <td class="mono">{{ x.createTime }}</td>
                <td :class="{ 'text-emerald': x.status === 'ok', 'text-red': x.status === 'fail' }" :title="x.message">{{ auditStatusText(x) }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="auditTargets.length > 200" class="text-muted text-xs">只显示前 200 条，审核会处理全部 {{ auditTargets.length }} 条</div>
        </div>
      </div>
      <div class="modal-footer">
        <button v-if="busy || auditBusy" class="btn-mini" :disabled="stopping" @click="stopping = true">{{ stopping ? '正在停止...' : '⏹ 停止' }}</button>
        <button class="btn-mini" :disabled="busy || pendingBatches.length === 0" @click="testFirst">🧪 测试配送第一个</button>
        <button class="btn-mini btn-primary" :disabled="busy || pendingBatches.length === 0" @click="run(pendingBatches.slice())">
          {{ busy ? '配送中...' : `🚀 全部配送（${pendingBatches.length} 批）` }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped src="../tab5/styles/tab5Shared.css"></style>

<style scoped>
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
  width: 960px;
  max-width: 94vw;
  max-height: 88vh;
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
  overflow: hidden;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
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
  font-weight: 600;
}

.check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}

.num-input {
  width: 72px;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 12px;
  background: #ffffff;
  color: #0f172a;
}

.num-input.short {
  width: 60px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.text-input {
  width: 220px;
}

.date-input {
  width: 130px;
}

.select-input {
  width: auto;
}

.form-section {
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.audit-section {
  padding: 10px 16px;
  border-top: 1px solid #e2e8f0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.audit-list {
  max-height: 180px;
  overflow: auto;
}

.batch-list {
  flex: 1;
  min-height: 200px;
  max-height: 46vh;
  overflow: auto;
}

.list-table td {
  white-space: nowrap;
  padding-top: 0;
  padding-bottom: 0;
}

.list-table td.accounts {
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.list-table .pad-row td {
  padding: 0;
  border: none;
}

.batch-list .data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
