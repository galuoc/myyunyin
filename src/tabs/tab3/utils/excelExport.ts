export interface ExcelCellItem {
  value: string | number | null
  formula?: string // Excel 公式（不含等号，如 "C3+D3"、"K3/SUM($F$3:F3)"、"R3/P3"、"1-V3"）
  signed?: boolean // 是否启用正负数颜色区分 (正数绿色、负数红色)
  isPercent?: boolean // 是否使用 0.00% 百分比数值格式
  isHeader?: boolean // 是否强制作为表头样式渲染
  headerStyleIdx?: number
  wrapText?: boolean // 是否启用自动换行 (多行文本单元格使用 s=13)
  customStyleIdx?: number // 自定义样式索引 (如表4日期格及各渠道浅色行背景)
  isBlankSpacer?: boolean // 是否作为纯空白间隔列(无边框、不输出单元格节点)
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function getExcelColName(colIndex: number): string {
  let n = colIndex + 1
  let name = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

export function buildWorksheetXml(
  rows: (string | number | null | ExcelCellItem)[][],
  colWidths: number[],
  headerStyleIndex = 1,
  mergeRanges: string[] = [],
  dataRowHeight = 25,
  freezeTopRows?: number,
  /** 单独指定某几行的行高（键 = 行号，从 1 开始），文字多要换行的行用 */
  rowHeights?: Record<number, number>
): string {
  const secondRowFirstCell = rows[1]?.[0]
  const isSecondRowHeader =
    typeof secondRowFirstCell === 'object' &&
    secondRowFirstCell !== null &&
    'isHeader' in secondRowFirstCell &&
    !!secondRowFirstCell.isHeader
  const resolvedFreezeRows =
    freezeTopRows !== undefined ? freezeTopRows : isSecondRowHeader ? 2 : 1
  const sheetViewsXml =
    resolvedFreezeRows > 0
      ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${resolvedFreezeRows}" topLeftCell="A${resolvedFreezeRows + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${resolvedFreezeRows + 1}" sqref="A${resolvedFreezeRows + 1}"/></sheetView></sheetViews>`
      : ''
  const colsXml = colWidths
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join('')

  const rowsXml = rows
    .map((row, rIdx) => {
      const rowNum = rIdx + 1
      const firstCell = row[0]
      const isExplicitHeaderRow =
        typeof firstCell === 'object' &&
        firstCell !== null &&
        'isHeader' in firstCell &&
        !!firstCell.isHeader
      const isRowHeader = rIdx === 0 || isExplicitHeaderRow

      const cellsXml = row
        .map((rawCell, cIdx) => {
          const ref = `${getExcelColName(cIdx)}${rowNum}`
          const isObj = typeof rawCell === 'object' && rawCell !== null && 'value' in rawCell
          const val = isObj ? (rawCell as ExcelCellItem).value : (rawCell as string | number | null)
          const formula = isObj ? (rawCell as ExcelCellItem).formula : undefined
          const signed = isObj ? !!(rawCell as ExcelCellItem).signed : false
          const isPercent = isObj ? !!(rawCell as ExcelCellItem).isPercent : false
          const wrapText = isObj ? !!(rawCell as ExcelCellItem).wrapText : false
          const customStyleIdx = isObj ? (rawCell as ExcelCellItem).customStyleIdx : undefined
          const isBlankSpacer = isObj ? !!(rawCell as ExcelCellItem).isBlankSpacer : false
          if (isBlankSpacer) {
            return ''
          }
          const cellIsHeader = isObj ? !!(rawCell as ExcelCellItem).isHeader : rIdx === 0
          const customHeaderStyle =
            isObj && (rawCell as ExcelCellItem).headerStyleIdx !== undefined
              ? (rawCell as ExcelCellItem).headerStyleIdx!
              : headerStyleIndex

          if (cellIsHeader) {
            return `<c r="${ref}" s="${customHeaderStyle}" t="inlineStr"><is><t>${escapeXml(
              String(val ?? '')
            )}</t></is></c>`
          }

          // 空单元格（人工填写列或合并单元格占位）：仅带边框，不写入数值
          if ((val === null || val === '') && !formula) {
            return `<c r="${ref}" s="${customStyleIdx ?? 2}"/>`
          }

          // 含公式单元格
          if (formula) {
            const numVal = typeof val === 'number' && Number.isFinite(val) ? val : 0
            let styleIdx = customStyleIdx ?? (isPercent ? 9 : 2)
            if (signed || numVal < 0) {
              if (isPercent) {
                styleIdx = numVal > 0 ? 10 : numVal < 0 ? 11 : styleIdx
              } else {
                styleIdx = numVal > 0 ? 3 : numVal < 0 ? 4 : styleIdx
              }
            }
            return `<c r="${ref}" s="${styleIdx}"><f>${escapeXml(formula)}</f><v>${numVal}</v></c>`
          }

          if (typeof val === 'number' && Number.isFinite(val)) {
            let styleIdx = customStyleIdx ?? (isPercent ? 9 : 2) // 9=百分比0.00%, 2=千分位数字
            if (signed || val < 0) {
              if (isPercent) {
                styleIdx = val > 0 ? 10 : val < 0 ? 11 : styleIdx
              } else {
                styleIdx = val > 0 ? 3 : val < 0 ? 4 : styleIdx
              }
            }
            return `<c r="${ref}" s="${styleIdx}"><v>${val}</v></c>`
          }

          const strVal = String(val ?? '')
          let strStyleIdx = customStyleIdx ?? (cIdx === 0 ? 0 : 5) // 首列居中，其余右对齐文本
          if (wrapText || strVal.includes('\n')) {
            strStyleIdx = 13 // 自动换行左对齐文本
          } else if (signed) {
            const numPart = parseFloat(strVal.replace(/[,%]/g, ''))
            if (Number.isFinite(numPart)) {
              strStyleIdx = numPart > 0 ? 6 : numPart < 0 ? 7 : strStyleIdx
            }
          } else if (strVal.startsWith('-')) {
            strStyleIdx = 7
          }

          return `<c r="${ref}" s="${strStyleIdx}" t="inlineStr"><is><t>${escapeXml(
            strVal
          )}</t></is></c>`
        })
        .join('')
      return `<row r="${rowNum}" ht="${rowHeights?.[rowNum] ?? (isRowHeader ? 30 : dataRowHeight)}" customHeight="1">${cellsXml}</row>`
    })
    .join('')

  const mergeXml =
    mergeRanges.length > 0
      ? `<mergeCells count="${mergeRanges.length}">${mergeRanges
          .map((ref) => `<mergeCell ref="${ref}"/>`)
          .join('')}</mergeCells>`
      : ''

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${sheetViewsXml}
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml}</sheetData>
  ${mergeXml}
</worksheet>`
}

export function getSharedExcelStylesXml(): string {
  // s=0: 居中普通文本(带边框)
  // s=1: 表1表头(深蓝底 #1E3A8A + 白字加粗 + 边框)
  // s=2: 普通数值(#,##0.## 右对齐 + 边框)
  // s=3: 正数数值(绿字加粗 #15803D + 浅绿底 #ECFDF5 + #,##0.## + 边框)
  // s=4: 负数数值(红字加粗 #DC2626 + 浅红底 #FEF2F2 + #,##0.## + 边框)
  // s=5: 右对齐普通文本/百分比(带边框)
  // s=6: 正数百分比文本(绿字加粗 #15803D + 浅绿底 #ECFDF5 + 右对齐 + 边框)
  // s=7: 负数百分比文本(红字加粗 #DC2626 + 浅红底 #FEF2F2 + 右对齐 + 边框)
  // s=8: 表2表头(深青绿底 #065F46 + 白字加粗 + 边框)
  // s=9: 普通百分比数值(0.00% 右对齐 + 边框)
  // s=10: 正数百分比数值(绿字加粗 #15803D + 浅绿底 #ECFDF5 + 0.00% + 边框)
  // s=11: 负数百分比数值(红字加粗 #DC2626 + 浅红底 #FEF2F2 + 0.00% + 边框)
  // s=12: 顶部大标题行(深靛蓝底 #0F172A + 白字14pt加粗居中 + 边框)
  // s=13: 自动换行左对齐文本(带边框)
  // s=14: 表4合并日期格(浅蓝灰底 #E2E8F0 + 深蓝字加粗 #1E3A8A + 居中)
  // s=15..17: 渠道0 BANKPAY (浅蓝底 #EFF6FF: 15=居中文本, 16=千分位数值, 17=百分比)
  // s=18..20: 渠道1 TARSPAY (浅紫底 #FAF5FF: 18=居中文本, 19=千分位数值, 20=百分比)
  // s=21..23: 渠道2 YPAY    (浅琥珀底 #FFFBEB: 21=居中文本, 22=千分位数值, 23=百分比)
  // s=24..26: 渠道3 Cas9    (浅青绿底 #F0FDFA + 下粗边框: 24=居中文本, 25=千分位数值, 26=百分比)
  // s=27: 表4合并日期格底部行(浅蓝灰底 #E2E8F0 + 深蓝字加粗 #1E3A8A + 居中 + 下粗边框)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0.##"/>
    <numFmt numFmtId="165" formatCode="0.00%"/>
  </numFmts>
  <fonts count="6">
    <font><sz val="12"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FF15803D"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FFDC2626"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FF1E3A8A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="14">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFECFDF5"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF2F2"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF065F46"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFAF5FF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFBEB"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF0FDFA"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFC2410C"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF6D28D9"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="4">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF475569"/></left>
      <right style="thin"><color rgb="FF475569"/></right>
      <top style="thin"><color rgb="FF475569"/></top>
      <bottom style="medium"><color rgb="FF334155"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="medium"><color rgb="FF1E293B"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="31">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="3" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="5" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="3" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="4" fillId="6" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="5" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="8" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="0" fillId="8" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="9" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="9" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="0" fillId="9" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="10" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="10" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="0" fillId="10" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="11" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="11" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="165" fontId="0" fillId="11" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="5" fillId="7" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="12" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="1" fillId="13" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
  </cellXfs>
</styleSheet>`
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

export function createStoredZip(files: { name: string; content: string }[]): Uint8Array {
  const encoder = new TextEncoder()
  const entries = files.map((f) => {
    const nameBytes = encoder.encode(f.name)
    const dataBytes = encoder.encode(f.content)
    const crc = crc32(dataBytes)
    return { nameBytes, dataBytes, crc, offset: 0 }
  })

  let offset = 0
  const localChunks: Uint8Array[] = []
  for (const entry of entries) {
    entry.offset = offset
    const header = new Uint8Array(30 + entry.nameBytes.length)
    const view = new DataView(header.buffer)
    view.setUint32(0, 0x04034b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 0x0800, true) // UTF-8
    view.setUint16(8, 0, true) // Stored (0)
    view.setUint16(10, 0, true)
    view.setUint16(12, 0x2100, true)
    view.setUint32(14, entry.crc, true)
    view.setUint32(18, entry.dataBytes.length, true)
    view.setUint32(22, entry.dataBytes.length, true)
    view.setUint16(26, entry.nameBytes.length, true)
    view.setUint16(28, 0, true)
    header.set(entry.nameBytes, 30)

    localChunks.push(header, entry.dataBytes)
    offset += header.length + entry.dataBytes.length
  }

  const centralStart = offset
  const centralChunks: Uint8Array[] = []
  for (const entry of entries) {
    const cd = new Uint8Array(46 + entry.nameBytes.length)
    const view = new DataView(cd.buffer)
    view.setUint32(0, 0x02014b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 20, true)
    view.setUint16(8, 0x0800, true)
    view.setUint16(10, 0, true)
    view.setUint16(12, 0, true)
    view.setUint16(14, 0x2100, true)
    view.setUint32(16, entry.crc, true)
    view.setUint32(20, entry.dataBytes.length, true)
    view.setUint32(24, entry.dataBytes.length, true)
    view.setUint16(28, entry.nameBytes.length, true)
    view.setUint16(30, 0, true)
    view.setUint16(32, 0, true)
    view.setUint16(34, 0, true)
    view.setUint16(36, 0, true)
    view.setUint32(38, 0, true)
    view.setUint32(42, entry.offset, true)
    cd.set(entry.nameBytes, 46)

    centralChunks.push(cd)
    offset += cd.length
  }

  const centralSize = offset - centralStart
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(4, 0, true)
  eocdView.setUint16(6, 0, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, centralStart, true)
  eocdView.setUint16(20, 0, true)

  const totalLength = offset + eocd.length
  const out = new Uint8Array(totalLength)
  let pos = 0
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    out.set(chunk, pos)
    pos += chunk.length
  }
  return out
}

export function triggerMultiSheetXlsxDownload(
  sheets: { name: string; xml: string }[],
  filename: string
) {
  const sheetOverrides = sheets
    .map(
      (_, idx) =>
        `  <Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('\n')

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheetOverrides}
</Types>`

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`

  const workbookSheetsXml = sheets
    .map(
      (s, idx) =>
        `    <sheet name="${escapeXml(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`
    )
    .join('\n')

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
${workbookSheetsXml}
  </sheets>
</workbook>`

  const sheetRelsXml = sheets
    .map(
      (_, idx) =>
        `  <Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`
    )
    .join('\n')

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheetRelsXml}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

  const zipFiles = [
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: relsXml },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
    { name: 'xl/styles.xml', content: getSharedExcelStylesXml() },
    ...sheets.map((s, idx) => ({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      content: s.xml,
    })),
  ]

  const zipBytes = createStoredZip(zipFiles)
  const blob = new Blob([zipBytes.buffer as ArrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '')
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

