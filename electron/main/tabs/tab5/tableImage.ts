import { BrowserWindow } from 'electron'

/**
 * 把表格渲染成 PNG（用于 Telegram 发送宽表格）：隐藏的离屏窗口加载一段静态 HTML，截取表格区域。
 * 页面不加载任何外部资源、不开启 Node 集成，单元格内容全部转义。
 */

const RENDER_TIMEOUT_MS = 15_000
// 截图按 2 倍尺寸绘制，手机上看更清晰
const SCALE = 2

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function cellHtml(raw: string): string {
  return escapeHtml(raw).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '$1')
}

function buildHtml(head: string[], rows: string[][], rightAlign: boolean[]): string {
  const th = head.map((h, i) => `<th class="${rightAlign[i] ? 'r' : ''}">${cellHtml(h)}</th>`).join('')
  const tr = rows
    .map((r) => `<tr>${head.map((_, i) => `<td class="${rightAlign[i] ? 'r' : ''}">${cellHtml(r[i] ?? '')}</td>`).join('')}</tr>`)
    .join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; background: #ffffff; }
    body { padding: ${8 * SCALE}px; display: inline-block; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
    table { border-collapse: collapse; font-size: ${14 * SCALE}px; color: #0f172a; }
    th, td { border: ${SCALE}px solid #e2e8f0; padding: ${6 * SCALE}px ${12 * SCALE}px; white-space: nowrap; text-align: left; }
    th { background: #f1f5f9; font-weight: 700; }
    tr:nth-child(even) td { background: #f8fafc; }
    .r { text-align: right; font-variant-numeric: tabular-nums; }
  </style></head><body><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></body></html>`
}

export async function renderTablePng(head: string[], rows: string[][], rightAlign: boolean[]): Promise<Buffer> {
  const win = new BrowserWindow({
    show: false,
    width: 1600,
    height: 1200,
    webPreferences: {
      offscreen: true,
      javascript: true,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  const timer = setTimeout(() => {
    if (!win.isDestroyed()) win.destroy()
  }, RENDER_TIMEOUT_MS)
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildHtml(head, rows, rightAlign))}`)
    const size: { w: number; h: number } = await win.webContents.executeJavaScript(
      `(() => { const r = document.body.getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) } })()`
    )
    // 窗口要足够大才能完整截到表格
    win.setContentSize(Math.max(size.w, 100), Math.max(size.h, 100))
    await new Promise((r) => setTimeout(r, 150))
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: size.w, height: size.h })
    if (img.isEmpty()) throw new Error('表格截图为空')
    return img.toPNG()
  } finally {
    clearTimeout(timer)
    if (!win.isDestroyed()) win.destroy()
  }
}
