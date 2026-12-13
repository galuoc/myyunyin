import path from 'node:path'
import { findHeaderCol, streamXlsxSheetRows } from './userExcelImporter'

/**
 * 后台「优惠明细」导出的 .xlsx 流式解析。每行转成和 /rewardRecord/list 接口同样字段名的原始记录，
 * 交给 controller 的 mapRewardRecords 映射，大类 / 小类 / 名称 / 金额的口径和同步来的完全一样。
 * 表头：单号 活动id 优惠名称 会员币种 会员id 会员账号 优惠来源 来源类型 领取状态 赠送金额 发放时间 可领取时间 领取时间 过期时间
 * 单号不是纯数字的行（末尾的「总统计」）跳过
 */
export async function streamParseRewardExcel(
  filePath: string,
  onBatch: (rawRows: any[]) => void,
  onProgress?: (info: { fileName: string; parsedRows: number }) => void
): Promise<{ fileName: string; totalParsed: number; skipped: number; minDate: string; maxDate: string }> {
  const fileName = path.basename(filePath)
  const BATCH_SIZE = 2000
  let col: Record<string, number> | null = null
  let batch: any[] = []
  let totalParsed = 0
  let skipped = 0
  let minDate = ''
  let maxDate = ''

  await streamXlsxSheetRows(filePath, (cells) => {
    if (!col) {
      col = {
        id: findHeaderCol(cells, /^单号$/),
        activityId: findHeaderCol(cells, /^活动id$/i),
        activityName: findHeaderCol(cells, /^优惠名称$/),
        currency: findHeaderCol(cells, /^会员币种$|^币种$/),
        userId: findHeaderCol(cells, /^会员id$/i),
        account: findHeaderCol(cells, /^会员账号$/),
        taskType: findHeaderCol(cells, /^优惠来源$/),
        taskSonType: findHeaderCol(cells, /^来源类型$/),
        isGet: findHeaderCol(cells, /^领取状态$/),
        prize: findHeaderCol(cells, /^赠送金额$/),
        createTime: findHeaderCol(cells, /^发放时间$/),
        getTime: findHeaderCol(cells, /^领取时间$/),
      }
      const lack = (['id', 'taskType', 'isGet', 'prize', 'createTime'] as const).filter((k) => col![k] < 0)
      if (lack.length > 0 || (col.userId < 0 && col.account < 0)) {
        throw new Error(`${fileName} 表头不像优惠明细导出（缺少 单号 / 优惠来源 / 领取状态 / 赠送金额 / 发放时间 / 会员id 等列）`)
      }
      return
    }
    const get = (i: number) => (i >= 0 && i < cells.length ? (cells[i] || '').trim() : '')
    const id = get(col.id)
    if (!/^\d+$/.test(id)) {
      if (cells.some((c) => (c || '').trim())) skipped++
      return
    }
    const createTime = get(col.createTime)
    const day = createTime.slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      if (!minDate || day < minDate) minDate = day
      if (!maxDate || day > maxDate) maxDate = day
    }
    batch.push({
      id,
      userId: get(col.userId),
      userAccount: get(col.account),
      taskType: get(col.taskType),
      taskSonType: get(col.taskSonType),
      activityName: get(col.activityName),
      activityId: get(col.activityId),
      prizeNum: get(col.prize),
      isGet: get(col.isGet),
      createTime,
      getTime: get(col.getTime),
      userCurrencyDesc: get(col.currency),
    })
    totalParsed++
    if (batch.length >= BATCH_SIZE) {
      onBatch(batch)
      batch = []
      onProgress?.({ fileName, parsedRows: totalParsed })
    }
  })
  if (batch.length > 0) {
    onBatch(batch)
    onProgress?.({ fileName, parsedRows: totalParsed })
  }
  return { fileName, totalParsed, skipped, minDate, maxDate }
}
