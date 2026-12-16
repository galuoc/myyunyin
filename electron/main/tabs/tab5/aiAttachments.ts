import path from 'node:path'
import type { Tab5AiAttachment, Tab5AiChatMessage } from './aiAnalyst'
import { xlsxToCsvText } from './userExcelImporter'

/** 带给 AI 的文件：图片 / PDF 转 base64，Excel 转 CSV 文本，文本类直接读（Telegram 机器人和窗口 6 活动预测 AI 共用） */

// AI 接口单张图片上限 5MB
export const AI_MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const AI_MAX_TEXT_CHARS = 150_000
// 一次带给 AI 的文件总大小上限（base64 后约 27MB，留在 AI 接口单次请求上限内）
export const AI_MAX_TOTAL_BYTES = 20 * 1024 * 1024
export const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
export const TEXT_EXTS = new Set(['.csv', '.tsv', '.txt', '.json', '.md', '.log', '.sql', '.xml', '.html', '.htm', '.yaml', '.yml'])

export function sniffImageType(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp'
  }
  return ''
}

/** 文件内容转成 AI 可用的附件；不支持的类型抛出可直接给用户看的中文说明 */
export function attachmentFromBuffer(name: string, mimeType: string, buf: Buffer): Tab5AiAttachment {
  const ext = path.extname(name).toLowerCase()
  const mime = String(mimeType || '').toLowerCase()
  if (IMAGE_TYPES[ext] || Object.values(IMAGE_TYPES).includes(mime)) {
    if (buf.length > AI_MAX_IMAGE_BYTES) throw new Error('图片超过 5MB，AI 无法读取，请压缩后重新发送')
    // 按文件头判断真实格式：扩展名可能和内容不一致，类型对不上 AI 接口会直接报错
    const mediaType = sniffImageType(buf)
    if (!mediaType) throw new Error('无法识别这张图片的格式，请转成 JPG 或 PNG 后重新发送')
    return { name, kind: 'image', mediaType, data: buf.toString('base64') }
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    return { name, kind: 'pdf', mediaType: 'application/pdf', data: buf.toString('base64') }
  }
  if (ext === '.xlsx') {
    return { name, kind: 'text', mediaType: 'text/csv', data: xlsxToCsvText(buf) }
  }
  if (TEXT_EXTS.has(ext) || mime.startsWith('text/')) {
    const text = buf.toString('utf8')
    return {
      name,
      kind: 'text',
      mediaType: 'text/plain',
      data: text.length > AI_MAX_TEXT_CHARS ? `${text.slice(0, AI_MAX_TEXT_CHARS)}\n…（内容过长已截断）` : text,
    }
  }
  if (ext === '.xls') throw new Error('暂不支持旧版 .xls，请另存为 .xlsx 或 CSV 后重新发送')
  throw new Error(`暂不支持 ${ext || '这种'} 文件，支持图片、PDF、Excel(.xlsx)、CSV、TXT、JSON`)
}

const IMAGE_MEDIA = new Set(Object.values(IMAGE_TYPES))

/** 页面 / 别的电脑传来的对话：附件只留格式对的，类型不对的丢掉，总大小超了报错 */
export function sanitizeChatMessages(list: unknown): Tab5AiChatMessage[] {
  let total = 0
  const out: Tab5AiChatMessage[] = []
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    const msg: Tab5AiChatMessage = { role: m.role, content: String(m.content ?? '') }
    if (m.role === 'user' && Array.isArray(m.attachments)) {
      const atts: Tab5AiAttachment[] = []
      for (const a of m.attachments) {
        if (!a || typeof a.data !== 'string' || !a.data) continue
        const name = String(a.name || '附件').slice(0, 200)
        if (a.kind === 'image' && IMAGE_MEDIA.has(a.mediaType)) atts.push({ name, kind: 'image', mediaType: a.mediaType, data: a.data })
        else if (a.kind === 'pdf') atts.push({ name, kind: 'pdf', mediaType: 'application/pdf', data: a.data })
        else if (a.kind === 'text') atts.push({ name, kind: 'text', mediaType: String(a.mediaType || 'text/plain'), data: a.data.slice(0, AI_MAX_TEXT_CHARS) })
        else continue
        total += a.data.length
      }
      if (atts.length) msg.attachments = atts
    }
    out.push(msg)
  }
  // base64 / 文本长度粗算，超过就别发给 AI 了
  if (total > (AI_MAX_TOTAL_BYTES * 4) / 3) throw new Error('附件太大（合计超过 20MB），请减少或压缩后再发')
  return out
}
