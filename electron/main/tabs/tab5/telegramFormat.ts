/**
 * 把 AI 回复的 Markdown 转成 Telegram HTML（parse_mode=HTML）。
 * Telegram 只支持 b / i / code / pre / a / blockquote 等少数标签，不支持表格和标题：
 * - 标题 → 加粗；列表 → •；代码块 → <pre>
 * - 表格：手机一行放得下的窄表格 → 等宽 <pre> 对齐表格；更宽的表格交给发送端渲染成图片（附带 <pre> 版本作兜底）
 * 返回按块切分的结果，发送时再按 Telegram 单条长度上限打包，保证不会把标签从中间截断
 */

export type TgBlock =
  | { kind: 'html'; html: string }
  | { kind: 'table'; head: string[]; rows: string[][]; rightAlign: boolean[]; preHtml: string }

// 手机竖屏等宽字体一行大约放得下的显示宽度（中文按 2 计）
const MAX_PRE_TABLE_WIDTH = 34

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 行内格式：先转义，再处理代码 / 链接 / 粗体；代码内容不参与粗体替换 */
function inline(raw: string): string {
  const codes: string[] = []
  let s = escapeHtml(raw).replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${c}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  s = s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<b>$1</b>')
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)])
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

/** 等宽字体下的显示宽度：中日韩及全角字符占 2 格 */
export function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1
  }
  return w
}

function plainCell(s: string): string {
  return s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim()
}

function isNumericCell(s: string): boolean {
  return /^[\s\-−+~≈约]*[\d,.]+\s*(%|万|亿|倍|人|笔|x)?$/.test(plainCell(s))
}

function buildTableBlock(head: string[], rows: string[][], sepLine: string): TgBlock {
  const sep = splitRow(sepLine)
  const cols = head.length
  const norm = rows.map((r) => Array.from({ length: cols }, (_, i) => r[i] ?? ''))
  // 分隔行写了右对齐（---:），或该列除表头外全是数字，就右对齐
  const rightAlign = head.map(
    (_, i) => /:\s*$/.test(sep[i] || '') || (norm.length > 0 && norm.every((r) => !r[i] || isNumericCell(r[i])))
  )
  const plainHead = head.map(plainCell)
  const plainRows = norm.map((r) => r.map(plainCell))
  const widths = plainHead.map((h, i) => Math.max(displayWidth(h), ...plainRows.map((r) => displayWidth(r[i]))))
  const pad = (s: string, i: number) => {
    const gap = ' '.repeat(Math.max(0, widths[i] - displayWidth(s)))
    return rightAlign[i] ? gap + s : s + gap
  }
  const line = (cells: string[]) => cells.map(pad).join('  ').replace(/\s+$/, '')
  const rule = widths.map((w) => '─'.repeat(w)).join('  ')
  const preHtml = `<pre>${escapeHtml([line(plainHead), rule, ...plainRows.map(line)].join('\n'))}</pre>`
  const totalWidth = widths.reduce((a, b) => a + b, 0) + 2 * (cols - 1)
  if (totalWidth <= MAX_PRE_TABLE_WIDTH) return { kind: 'html', html: preHtml }
  return { kind: 'table', head, rows: norm, rightAlign, preHtml }
}

/** 按显示宽度截断（中文占 2 格），超出用 … 结尾 */
export function truncateWidth(s: string, max: number): string {
  if (displayWidth(s) <= max) return s
  let out = ''
  for (const ch of s) {
    if (displayWidth(out + ch) > max - 1) break
    out += ch
  }
  return `${out}…`
}

/**
 * 纯文本单元格 → 等宽对齐的 <pre> 表格（中文按 2 格对齐）。手机上超宽时代码块可以左右滑动。
 * rightAlign 不传时：除表头外全是数字的列右对齐；footer 是表格底部的合计行（上面加一条分隔线）
 */
export function preTable(head: string[], rows: string[][], opts: { rightAlign?: boolean[]; footer?: string[] } = {}): string {
  const cols = head.length
  const norm = (r: string[]) => Array.from({ length: cols }, (_, i) => String(r[i] ?? ''))
  const body = rows.map(norm)
  const foot = opts.footer ? norm(opts.footer) : null
  const all = [...body, ...(foot ? [foot] : [])]
  const right = opts.rightAlign ?? head.map((_, i) => body.length > 0 && body.every((r) => !r[i] || isNumericCell(r[i])))
  const widths = head.map((h, i) => Math.max(displayWidth(h), ...all.map((r) => displayWidth(r[i]))))
  const pad = (s: string, i: number) => {
    const gap = ' '.repeat(Math.max(0, widths[i] - displayWidth(s)))
    return right[i] ? gap + s : s + gap
  }
  const line = (cells: string[]) => cells.map(pad).join(' ').replace(/\s+$/, '')
  const rule = widths.map((w) => '─'.repeat(w)).join(' ')
  const out = [line(head), rule, ...body.map(line), ...(foot ? [rule, line(foot)] : [])]
  return `<pre>${escapeHtml(out.join('\n'))}</pre>`
}

export function markdownToTelegramBlocks(md: string): TgBlock[] {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n')
  const blocks: TgBlock[] = []
  const push = (html: string) => blocks.push({ kind: 'html', html })
  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    if (/^```/.test(line.trim())) {
      const buf: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i].trim())) buf.push(lines[i++])
      i++
      push(`<pre>${escapeHtml(buf.join('\n'))}</pre>`)
      continue
    }

    const h = /^#{1,6}\s+(.*)$/.exec(line)
    if (h) {
      push(`<b>${inline(h[1].replace(/\*\*/g, ''))}</b>`)
      i++
      continue
    }

    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = splitRow(line)
      const sepLine = lines[i + 1]
      i += 2
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(splitRow(lines[i++]))
      blocks.push(buildTableBlock(head, rows, sepLine))
      continue
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        const ordered = /^\s*(\d+)\./.exec(lines[i])
        const text = lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, '')
        items.push(`${ordered ? `${ordered[1]}.` : '•'} ${inline(text)}`)
        i++
      }
      push(items.join('\n'))
      continue
    }

    if (/^\s*>/.test(line)) {
      const buf: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(inline(lines[i++].replace(/^\s*>\s?/, '')))
      push(`<blockquote>${buf.join('\n')}</blockquote>`)
      continue
    }

    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line) || !line.trim()) {
      i++
      continue
    }

    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|```|\s*([-*+]|\d+\.)\s+|\s*\||\s*>)/.test(lines[i])
    ) {
      para.push(inline(lines[i++]))
    }
    if (para.length === 0) para.push(inline(lines[i++]))
    push(para.join('\n'))
  }
  return blocks
}

/** 把块打包成不超过 limit 的消息；单块超长时退化为转义后的纯文本切片 */
export function packTelegramMessages(blocks: string[], limit: number): string[] {
  const out: string[] = []
  let cur = ''
  for (const block of blocks) {
    if (block.length > limit) {
      if (cur) out.push(cur)
      cur = ''
      const plain = escapeHtml(htmlToPlain(block))
      for (let p = 0; p < plain.length; p += limit) out.push(plain.slice(p, p + limit))
      continue
    }
    const next = cur ? `${cur}\n\n${block}` : block
    if (next.length > limit) {
      out.push(cur)
      cur = block
    } else {
      cur = next
    }
  }
  if (cur) out.push(cur)
  return out
}

/** HTML 被 Telegram 拒收时的纯文本兜底 */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}
