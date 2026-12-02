<script setup lang="ts">
import { ref, computed } from 'vue'
import { formatNumberWithCommas } from '../../tab3/utils/formatters'

interface SchemaTable {
  table: string
  columns: { name: string; type: string }[]
}

const props = defineProps<{
  schema: SchemaTable[]
  startDate: string
  endDate: string
}>()

const sqlText = ref(
  `SELECT event_date, COUNT(*) AS orders, SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END) AS deposit_total\nFROM recharges\nWHERE event_date >= '${props.startDate}' AND event_date <= '${props.endDate}'\nGROUP BY event_date\nORDER BY event_date DESC\nLIMIT 30`
)
const maxRows = ref(1000)
const isRunning = ref(false)
const activeSchemaTable = ref('')
const result = ref<{
  ok: boolean
  columns: string[]
  rows: Record<string, any>[]
  rowCount: number
  truncated: boolean
  elapsedMs: number
  error?: string
} | null>(null)

const templates = computed(() => [
  {
    label: '近区间每日充值',
    sql: `SELECT event_date, COUNT(*) AS orders, SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) AS succ_orders, ROUND(SUM(CASE WHEN is_success = 1 THEN actual_money ELSE 0 END), 2) AS succ_amount\nFROM recharges\nWHERE event_date >= '${props.startDate}' AND event_date <= '${props.endDate}'\nGROUP BY event_date\nORDER BY event_date DESC`,
  },
  {
    label: '区间首充用户明细',
    sql: `SELECT user_id, account, channel_source, register_channel, first_recharge_time, first_recharge_amount, total_recharge, total_withdraw, net_diff\nFROM users\nWHERE substr(first_recharge_time, 1, 10) >= '${props.startDate}' AND substr(first_recharge_time, 1, 10) <= '${props.endDate}'\nORDER BY first_recharge_ts DESC\nLIMIT 200`,
  },
  {
    label: '返水 TOP 30 会员',
    sql: `SELECT user_account, COUNT(*) AS cnt, ROUND(SUM(prize_amount), 2) AS total_rebate\nFROM rewards\nWHERE task_type = 8 AND is_test = 0 AND event_date >= '${props.startDate}' AND event_date <= '${props.endDate}'\nGROUP BY user_account\nORDER BY total_rebate DESC\nLIMIT 30`,
  },
  {
    label: '日运营报表 (含测试彩金)',
    sql: `SELECT report_date, login_members, game_effective_bet, game_profit_loss, gift_total, test_gift_total, ROUND(gift_total - test_gift_total, 2) AS net_gift\nFROM daily_op_reports\nWHERE report_date >= '${props.startDate}' AND report_date <= '${props.endDate}'\nORDER BY report_date DESC`,
  },
  {
    label: '养客手动开启汇总',
    sql: `SELECT event_date, COUNT(*) AS open_cnt, COUNT(DISTINCT account3d_id) AS unique_users, ROUND(SUM(preset_amount), 2) AS preset_total\nFROM patrons\nWHERE op_type = 1 AND event_date >= '${props.startDate}' AND event_date <= '${props.endDate}'\nGROUP BY event_date\nORDER BY event_date DESC`,
  },
])

const selectedSchemaObj = computed<SchemaTable | null>(() => {
  if (!props.schema || props.schema.length === 0) return null
  if (activeSchemaTable.value) {
    return props.schema.find((s) => s.table === activeSchemaTable.value) || null
  }
  return null
})

function applyTemplate(sql: string) {
  sqlText.value = sql
  void runSql()
}

function insertToken(token: string) {
  sqlText.value = sqlText.value ? `${sqlText.value}${sqlText.value.endsWith(' ') ? '' : ' '}${token}` : token
}

async function runSql() {
  if (!window.browserAPI?.tab5?.executeSql || isRunning.value) return
  isRunning.value = true
  try {
    result.value = await window.browserAPI.tab5.executeSql(sqlText.value, maxRows.value)
  } finally {
    isRunning.value = false
  }
}

function handleKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault()
    void runSql()
  }
}

function exportCsv() {
  if (!result.value?.ok || result.value.columns.length === 0) return
  const cols = result.value.columns
  const escapeCsv = (val: any) => {
    const s = val === null || val === undefined ? '' : String(val)
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
    return s
  }
  const lines = [cols.map(escapeCsv).join(',')]
  for (const row of result.value.rows) {
    lines.push(cols.map((c) => escapeCsv(row[c])).join(','))
  }
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `tab5_sql_result_${Date.now()}.csv`
  a.click()
  URL.revokeObjectURL(url)
}
</script>

<template>
  <!-- SQL 编辑区 -->
  <div class="panel-card">
    <div class="panel-header filter-header">
      <div class="inline-filters">
        <span>💻 SQL 只读查询控制台</span>
        <span class="panel-note">仅允许 SELECT / WITH / PRAGMA / EXPLAIN · 快捷键 ⌘+Enter / Ctrl+Enter 执行</span>
      </div>
      <div class="inline-filters">
        <select v-model.number="maxRows" class="select-input">
          <option :value="500">最多显示 500 行</option>
          <option :value="1000">最多显示 1,000 行</option>
          <option :value="3000">最多显示 3,000 行</option>
        </select>
        <button class="btn-mini btn-run" :disabled="isRunning" @click="runSql">
          {{ isRunning ? '⏳ 执行中...' : '▶ 执行查询' }}
        </button>
        <button class="btn-mini" @click="sqlText = ''">清空</button>
        <button
          class="btn-mini btn-export"
          :disabled="!result?.ok || result.rows.length === 0"
          @click="exportCsv"
        >
          📥 导出 CSV
        </button>
      </div>
    </div>

    <!-- 快捷模板 -->
    <div class="strip-bar">
      <span class="strip-label">快捷模板:</span>
      <button
        v-for="t in templates"
        :key="t.label"
        class="chip-btn"
        @click="applyTemplate(t.sql)"
      >
        {{ t.label }}
      </button>
    </div>

    <!-- 表结构参考 -->
    <div v-if="schema && schema.length > 0" class="strip-bar schema-bar">
      <span class="strip-label">本地表结构:</span>
      <button
        v-for="s in schema"
        :key="s.table"
        class="chip-btn mono"
        :class="{ active: activeSchemaTable === s.table }"
        @click="activeSchemaTable = activeSchemaTable === s.table ? '' : s.table"
      >
        {{ s.table }} ({{ s.columns.length }})
      </button>
    </div>
    <div v-if="selectedSchemaObj" class="columns-bar">
      <span class="strip-label mono">{{ selectedSchemaObj.table }} 字段 (点击插入):</span>
      <button
        v-for="col in selectedSchemaObj.columns"
        :key="col.name"
        class="col-chip mono"
        :title="`${col.name} (${col.type})`"
        @click="insertToken(col.name)"
      >
        {{ col.name }}
      </button>
    </div>

    <div class="editor-wrap">
      <textarea
        v-model="sqlText"
        class="sql-textarea mono"
        rows="7"
        spellcheck="false"
        placeholder="输入 SQLite SELECT / WITH 查询语句，按 ⌘+Enter 或点击「▶ 执行查询」..."
        @keydown="handleKeydown"
      ></textarea>
    </div>
  </div>

  <!-- 错误提示 -->
  <div v-if="result && !result.ok" class="error-box mono">
    ⚠️ {{ result.error }}
  </div>

  <!-- 查询结果表 -->
  <div v-if="result && result.ok" class="panel-card">
    <div class="panel-header">
      <span>
        📋 查询结果（共 <b class="highlight-blue">{{ formatNumberWithCommas(result.rowCount) }}</b> 行
        <template v-if="result.truncated">
          ，当前展示前 {{ formatNumberWithCommas(result.rows.length) }} 行
        </template>
        ）
      </span>
      <span class="panel-note mono">耗时 {{ result.elapsedMs }} ms · {{ result.columns.length }} 列</span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th style="width: 48px">#</th>
            <th v-for="col in result.columns" :key="col" class="mono">{{ col }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="result.rows.length === 0">
            <td :colspan="Math.max(2, result.columns.length + 1)" class="empty-cell">
              查询成功，返回 0 行数据
            </td>
          </tr>
          <tr v-for="(row, rIdx) in result.rows" :key="rIdx">
            <td class="mono text-muted">{{ rIdx + 1 }}</td>
            <td v-for="col in result.columns" :key="col" class="mono">
              {{ row[col] === null || row[col] === undefined ? 'NULL' : row[col] }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped src="../styles/tab5Shared.css"></style>
<style scoped>
.strip-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 14px;
  background: #ffffff;
  border-bottom: 1px solid #e2e8f0;
}
.schema-bar {
  background: #ffffff;
}
.columns-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 7px 14px;
  background: #f8fafc;
  border-bottom: 1px solid #e2e8f0;
}
.strip-label {
  font-size: 11.5px;
  color: #64748b;
  margin-right: 4px;
}
.chip-btn {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #334155;
  font-size: 11.5px;
  cursor: pointer;
}
.chip-btn:hover {
  border-color: #3b82f6;
  color: #0f172a;
}
.chip-btn.active {
  background: rgba(37, 99, 235, 0.25);
  border-color: #3b82f6;
  color: #0f172a;
}
.col-chip {
  padding: 2px 7px;
  border-radius: 4px;
  border: 1px solid #e2e8f0;
  background: #ffffff;
  color: #2563eb;
  font-size: 11px;
  cursor: pointer;
}
.col-chip:hover {
  border-color: #3b82f6;
  color: #0f172a;
}
.editor-wrap {
  padding: 12px 14px;
  background: #ffffff;
}
.sql-textarea {
  width: 100%;
  box-sizing: border-box;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  color: #1e293b;
  padding: 10px 12px;
  font-size: 12.5px;
  line-height: 1.55;
  resize: vertical;
  outline: none;
}
.sql-textarea:focus {
  border-color: #3b82f6;
}
.btn-run {
  background: #2563eb;
  border-color: #3b82f6;
  color: #ffffff;
  font-weight: 600;
}
.btn-run:hover:not(:disabled) {
  background: #1d4ed8;
}
.btn-export {
  background: rgba(16, 185, 129, 0.16);
  border-color: rgba(16, 185, 129, 0.45);
  color: #059669;
  font-weight: 600;
}
.btn-export:hover:not(:disabled) {
  background: rgba(16, 185, 129, 0.28);
  color: #0f172a;
}
.error-box {
  padding: 10px 14px;
  border-radius: 8px;
  background: #fee2e2;
  border: 1px solid rgba(239, 68, 68, 0.5);
  color: #b91c1c;
  font-size: 12px;
  flex-shrink: 0;
}
</style>

