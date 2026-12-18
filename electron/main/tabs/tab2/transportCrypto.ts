/**
 * 窗口 2 (https://zk.omgsoft.cc/ -> https://dash.omgapi.cc/api)
 * 传输层加解密客户端 (还原自 bootstrap-BR6-1cXq.js)
 *
 * 加密规则总结：
 * 1. 每次请求随机生成 256-bit AES-GCM 会话密钥 (aesKey)、12字节 iv、24字节 request_id
 * 2. 使用内置 RSA-OAEP (SHA-256) 公钥 (key_id: fa7503787950d74d8501725e) 加密导出后的 raw aesKey 得到 encrypted_key
 * 3. 构造内层明文 JSON:
 *    {
 *      timestamp: Date.now(),
 *      query: "k1=v1&k2=v2",          // GET/POST 的 URL 查询参数
 *      body: base64(utf8(postBody)),  // GET 时为空字符串 ""，POST 时为 JSON 字符串的 base64
 *      content_type: "application/json;charset=utf-8"
 *    }
 * 4. 构造 AES-GCM additionalData (AAD):
 *    `${version}\n${key_id}\n${METHOD}\n${pathname}\n${request_id}\nrequest`
 * 5. 使用 AES-GCM 加密内层明文得到 ciphertext，组装成信封 (envelope):
 *    { version: 1, session: "new", key_id, request_id, iv, ciphertext, encrypted_key }
 * 6. 发送规则：
 *    - Header 必须附带 `X-API-Transport: 1`、`Content-Type: application/json;charset=utf-8`、`Authorization: Bearer <token>`
 *    - GET / HEAD 请求：清空原 URL query，将信封序列化放入 `?_transport=<encodeURIComponent(JSON.stringify(envelope))>`
 *    - POST 等请求：清空原 URL query，将信封 JSON 作为请求体 body 发送
 * 7. 响应解密规则：
 *    - 服务端返回 { version, key_id, iv, ciphertext, request_id }
 *    - 构造响应 AAD: `${version}\n${key_id}\n${METHOD}\n${pathname}\n${request_id}\nresponse\n${status}`
 *    - 用本次请求的同一个 aesKey + 响应 iv 进行 AES-GCM 解密，得到外层 JSON:
 *      { body: "<base64>", content_type: "...", session: "...", session_ttl: 600 }
 *    - 将 outer.body 进行 Base64 解码并按 UTF-8 解析为 JSON，即为真实业务响应数据
 */

export const TAB2_TRANSPORT_PUBLIC_KEY = {
  keyID: 'fa7503787950d74d8501725e',
  spkiBase64:
    'MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEApn5TjxOQxFBJNIJB13XBRraCUKrPuFwA6RTi3enKryj66tBVJ9Kx2VP0786VounE9uq29wnMIPmbnko1nt8YHw8OCTuY5jYbQOt91jtKZWyGBDgthFH00d/72/Q4pgfbJr3MLev0Lap+gycakqvQYFLCP9pt6buaSR+xY5At3Mv9jolYOfWkhZnsHD/jN/Ai1CXLQIswKpzxsbBwEfnbh9jWrgqi/oBJVrnasrQbY485ZG/EWiH3ISu4ohHKgLDUW9FyEFwQBeNf38+2srzEp7w9BEE3RC2ikGLwKo3f73yeQ/7LoDLRcNK289wmdbfj8JfNR8WQPqTi0yv3C+OWvfAg+03wU7qEyZPOoXLkEWLZPKK4BEnTojzKsDTDZaLVvhTm8o7ymQx4HU5iPnqGwsJKj9cQROcLp3JVCVOHdwCZ8DtGK+zLVuV6atmeR0ThJKPHi+ShR4LV8j5CsJzbHeRwKhSj88Tu4V2bAc2juTpZu4BhJbdXWThj+7IYPS3lAgMBAAE=',
}

export const TAB2_DEFAULT_API_BASE = 'https://dash.omgapi.cc/api'

export const TAB2_SAMPLE_TOKEN =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJsb2dfa2V5IjoiNzc5MjIxNjA5MTI4NzcxNTg0IiwidWlkIjo4MzksIm5hbWUiOiJhZG1pbmx1byIsIm9wZXJhdGVkX2lkIjo2MzAsIm1hbmFnZXJfdHlwZSI6MywiaXNzIjoibWFzdGVyIiwic3ViIjoidG9rZW4iLCJpYXQiOjE3OTUyNDAxMDh9.-7AXkaQ2tNG6AnUBP9_pn9HV-tE8nuxap3GeVt6KO00'

export interface Tab2EncryptedRequestOptions {
  baseURL?: string
  url: string
  method?: 'GET' | 'POST' | string
  params?: Record<string, any> | string
  data?: any
  token?: string
  headers?: Record<string, string>
}

export interface Tab2EncryptedEnvelope {
  version: number
  session: string
  key_id: string
  request_id: string
  iv: string
  ciphertext: string
  encrypted_key?: string
}

export interface Tab2RequestResult {
  ok: boolean
  status: number
  method: string
  targetUrl: string
  pathname: string
  innerPlaintext: {
    timestamp: number
    query: string
    bodyPreview: string
    content_type: string
  }
  requestEnvelope: Tab2EncryptedEnvelope
  rawEncryptedResponse: any
  outerMetadata?: {
    content_type?: string
    content_disposition?: string
    session?: string
    session_ttl?: number
  }
  decryptedData: any
  error?: string
  durationMs: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64Url(b64url: string): Uint8Array {
  return fromBase64(b64url.replaceAll('-', '+').replaceAll('_', '/'))
}

function buildAAD(
  envelope: { version: number; key_id: string; request_id: string; session?: string },
  method: string,
  path: string,
  suffix: string
): Uint8Array {
  const prefix = `${envelope.version}\n${envelope.key_id}\n${method}\n${path}\n${envelope.request_id}\n`
  return encoder.encode(
    prefix + (envelope.version === 2 ? `${envelope.session}\n` : '') + suffix
  )
}

function buildV2InnerPlaintext(
  meta: { t: number; q: string; c: string },
  bodyBytes: Uint8Array
): Uint8Array {
  const metaBytes = encoder.encode(JSON.stringify(meta))
  const out = new Uint8Array(4 + metaBytes.length + bodyBytes.length)
  new DataView(out.buffer).setUint32(0, metaBytes.length)
  out.set(metaBytes, 4)
  out.set(bodyBytes, 4 + metaBytes.length)
  return out
}

function parseV2ResponsePlaintext(buf: ArrayBuffer): {
  metadata: { c: string; d?: string }
  bytes: Uint8Array
} {
  if (buf.byteLength < 4) throw new Error('加密响应格式无效 (v2)')
  const metaLen = new DataView(buf).getUint32(0)
  if (metaLen > buf.byteLength - 4) throw new Error('加密响应格式无效 (v2)')
  const metadata = JSON.parse(decoder.decode(new Uint8Array(buf, 4, metaLen)))
  return {
    metadata,
    bytes: new Uint8Array(buf.slice(4 + metaLen)),
  }
}

interface Tab2TransportSession {
  key: CryptoKey
  ticket: string
  expiresAt: number
}

let cachedTransportSession: Tab2TransportSession | null = null

export function clearTab2TransportSession(): void {
  cachedTransportSession = null
}

export function serializeQueryParams(params?: Record<string, any> | string): string {
  if (!params) return ''
  if (typeof params === 'string') {
    return params.replace(/^\?/, '')
  }
  const parts: string[] = []
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === false) continue
    if (Array.isArray(v)) {
      for (const item of v) {
        parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(item))}`)
      }
    } else {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    }
  }
  return parts.join('&')
}

export function normalizeApiUrl(rawUrl: string, baseURL = TAB2_DEFAULT_API_BASE): URL {
  const trimmed = (rawUrl || '').trim()
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed)
    // 如果传入了 ?_transport=... 的完整抓包链接，自动剥离 _transport 参数以便重新发起请求
    if (parsed.searchParams.has('_transport')) {
      parsed.searchParams.delete('_transport')
    }
    return parsed
  }
  const cleanBase = baseURL.replace(/\/$/, '') + '/'
  const cleanRelative = trimmed.replace(/^\/api\//, '/').replace(/^\/(?!\/)/, '')
  return new URL(cleanRelative, cleanBase)
}

let cachedRsaPublicKey: CryptoKey | null = null

async function getRsaPublicKey(): Promise<CryptoKey> {
  if (!cachedRsaPublicKey) {
    cachedRsaPublicKey = await crypto.subtle.importKey(
      'spki',
      fromBase64(TAB2_TRANSPORT_PUBLIC_KEY.spkiBase64),
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt']
    )
  }
  return cachedRsaPublicKey
}

/**
 * 执行加密请求并自动解密响应 (支持 GET 与 POST，支持 v1 握手建立会话票据 + v2 复用会话密钥避免高频 RSA-OAEP 触发 403 限流)
 */
export async function executeTab2EncryptedRequest(
  options: Tab2EncryptedRequestOptions,
  _isRetry = false
): Promise<Tab2RequestResult> {
  const startTime = Date.now()
  const upperMethod = (options.method || 'GET').toUpperCase()
  const fullUrl = normalizeApiUrl(options.url, options.baseURL)
  const pathname = decodeURIComponent(fullUrl.pathname)

  const now = Date.now()
  if (cachedTransportSession && cachedTransportSession.expiresAt <= now) {
    cachedTransportSession = null
  }
  const activeSession = cachedTransportSession

  const aesKey = activeSession
    ? activeSession.key
    : await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      )

  const ivBytes = crypto.getRandomValues(new Uint8Array(12))
  const reqIdBytes = crypto.getRandomValues(new Uint8Array(24))
  const request_id = toBase64(reqIdBytes).replaceAll('+', '-').replaceAll('/', '_')

  const envelope: Tab2EncryptedEnvelope = {
    version: activeSession ? 2 : 1,
    session: activeSession ? activeSession.ticket : 'new',
    key_id: TAB2_TRANSPORT_PUBLIC_KEY.keyID,
    request_id,
    iv: toBase64(ivBytes),
    ciphertext: '',
  }

  const contentType = 'application/json;charset=utf-8'
  let bodyBytes = new Uint8Array(0)
  let bodyPreview = ''

  if (
    options.data !== undefined &&
    options.data !== null &&
    upperMethod !== 'GET' &&
    upperMethod !== 'HEAD'
  ) {
    bodyPreview =
      typeof options.data === 'string' ? options.data : JSON.stringify(options.data)
    bodyBytes = encoder.encode(bodyPreview)
  }

  const extraQuery = serializeQueryParams(options.params)
  const queryStr = [fullUrl.search.slice(1), extraQuery].filter(Boolean).join('&')
  const timestamp = Date.now()

  const innerPlaintextBytes = activeSession
    ? buildV2InnerPlaintext({ t: timestamp, q: queryStr, c: contentType }, bodyBytes)
    : encoder.encode(
        JSON.stringify({
          timestamp,
          query: queryStr,
          body: toBase64(bodyBytes),
          content_type: contentType,
        })
      )

  let encryptedKeyBuf: ArrayBuffer | undefined
  if (!activeSession) {
    const rsaPubKey = await getRsaPublicKey()
    const rawAesKey = await crypto.subtle.exportKey('raw', aesKey)
    encryptedKeyBuf = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaPubKey, rawAesKey)
  }

  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: ivBytes,
      additionalData: buildAAD(envelope, upperMethod, pathname, 'request'),
    },
    aesKey,
    innerPlaintextBytes
  )

  if (encryptedKeyBuf) {
    envelope.encrypted_key = toBase64(new Uint8Array(encryptedKeyBuf))
  }

  let transportPayload: any
  if (activeSession) {
    const packed = new Uint8Array(36 + cipherBuf.byteLength)
    packed.set(ivBytes, 0)
    packed.set(reqIdBytes, 12)
    packed.set(new Uint8Array(cipherBuf), 36)
    transportPayload = {
      g: 2,
      k: `${TAB2_TRANSPORT_PUBLIC_KEY.keyID}.${activeSession.ticket}`,
      d: toBase64Url(packed),
    }
    envelope.ciphertext = toBase64(new Uint8Array(cipherBuf))
  } else {
    envelope.ciphertext = toBase64(new Uint8Array(cipherBuf))
    transportPayload = envelope
  }

  fullUrl.search = ''
  let requestUrl = fullUrl.toString()
  let fetchBody: string | undefined = undefined

  if (upperMethod === 'GET' || upperMethod === 'HEAD') {
    requestUrl += `?_transport=${encodeURIComponent(JSON.stringify(transportPayload))}`
  } else {
    fetchBody = JSON.stringify(transportPayload)
  }

  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN',
    'content-type': contentType,
    'x-api-transport': '1',
    origin: 'https://zk.omgsoft.cc',
    referer: 'https://zk.omgsoft.cc/',
    'sec-ch-ua': '"Not/A)Brand";v="99", "Chromium";v="148"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'cross-site',
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.7778.280 Safari/537.36',
    ...(options.headers || {}),
  }

  if (options.token) {
    const cleanToken = options.token.trim()
    headers['authorization'] = cleanToken.startsWith('Bearer ')
      ? cleanToken
      : `Bearer ${cleanToken}`
  }

  try {
    const resp = await fetch(requestUrl, {
      method: upperMethod,
      headers,
      body: fetchBody,
    })

    const rawText = await resp.text()
    let rawJson: any = rawText
    try {
      rawJson = JSON.parse(rawText)
    } catch { }

    // 若服务端返回 TRANSPORT_SESSION_EXPIRED 或在复用 v2 会话时遇到 403，清空会话并自动用 v1 重试一次
    if (
      !_isRetry &&
      (rawJson?.code === 'TRANSPORT_SESSION_EXPIRED' ||
        rawJson?.code === 'TRANSPORT_CONFIG_CHANGED' ||
        (activeSession && (resp.status === 403 || resp.status === 401)))
    ) {
      cachedTransportSession = null
      return await executeTab2EncryptedRequest(options, true)
    }

    const isV2Resp =
      envelope.version === 2 &&
      rawJson &&
      typeof rawJson === 'object' &&
      rawJson.g === 2 &&
      typeof rawJson.d === 'string'

    const isV1Resp =
      rawJson &&
      typeof rawJson === 'object' &&
      typeof rawJson.ciphertext === 'string' &&
      typeof rawJson.iv === 'string'

    if (isV2Resp || isV1Resp) {
      let respIv: Uint8Array
      let respCipher: Uint8Array

      if (isV2Resp) {
        const packedResp = fromBase64Url(rawJson.d)
        if (packedResp.length < 28) {
          throw new Error('加密响应格式无效 (v2 长度不足)')
        }
        respIv = packedResp.subarray(0, 12)
        respCipher = packedResp.subarray(12)
      } else {
        if (
          rawJson.version !== envelope.version ||
          rawJson.key_id !== envelope.key_id ||
          rawJson.request_id !== envelope.request_id
        ) {
          throw new Error('加密响应校验失败 (version / key_id / request_id 不匹配)')
        }
        respIv = fromBase64(rawJson.iv)
        respCipher = fromBase64(rawJson.ciphertext)
      }

      const decryptedBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: respIv,
          additionalData: buildAAD(
            envelope,
            upperMethod,
            pathname,
            `response\n${resp.status}`
          ),
        },
        aesKey,
        respCipher
      )

      let decodedBodyBytes: Uint8Array
      let outerMeta: {
        content_type?: string
        content_disposition?: string
        session?: string
        session_ttl?: number
      } = {}

      if (isV2Resp) {
        const parsedV2 = parseV2ResponsePlaintext(decryptedBuf)
        decodedBodyBytes = parsedV2.bytes
        outerMeta = {
          content_type: parsedV2.metadata.c,
          content_disposition: parsedV2.metadata.d,
          session: activeSession?.ticket,
        }
      } else {
        const outer = JSON.parse(decoder.decode(decryptedBuf))
        decodedBodyBytes = fromBase64(outer.body || '')
        outerMeta = {
          content_type: outer.content_type,
          content_disposition: outer.content_disposition,
          session: outer.session,
          session_ttl: outer.session_ttl,
        }
        // 保存 v1 握手返回的 session ticket，后续请求自动升级为 v2 (g:2) 会话复用模式
        if (
          typeof outer.session === 'string' &&
          /^[\w-]{91}$/.test(outer.session) &&
          typeof outer.session_ttl === 'number' &&
          Number.isFinite(outer.session_ttl) &&
          outer.session_ttl > 30
        ) {
          cachedTransportSession = {
            key: aesKey,
            ticket: outer.session,
            expiresAt: startTime + (Math.min(outer.session_ttl, 600) - 30) * 1000,
          }
        }
      }

      const decodedBodyText = decoder.decode(decodedBodyBytes)
      let parsedBody: any = decodedBodyText
      try {
        parsedBody = JSON.parse(decodedBodyText)
      } catch { }

      return {
        ok: resp.ok && (parsedBody?.code === 0 || parsedBody?.code === 1 || parsedBody?.code === 200),
        status: resp.status,
        method: upperMethod,
        targetUrl: fullUrl.toString(),
        pathname,
        innerPlaintext: {
          timestamp,
          query: queryStr,
          bodyPreview,
          content_type: contentType,
        },
        requestEnvelope: envelope,
        rawEncryptedResponse: rawJson,
        outerMetadata: outerMeta,
        decryptedData: parsedBody,
        durationMs: Date.now() - startTime,
      }
    }

    return {
      ok: false,
      status: resp.status,
      method: upperMethod,
      targetUrl: fullUrl.toString(),
      pathname,
      innerPlaintext: {
        timestamp,
        query: queryStr,
        bodyPreview,
        content_type: contentType,
      },
      requestEnvelope: envelope,
      rawEncryptedResponse: rawJson,
      decryptedData: rawJson,
      error:
        rawJson?.msg ||
        rawJson?.message ||
        `响应未包含加密字段 ciphertext (HTTP ${resp.status}: ${String(rawText || '(空)')
          .replace(/\s+/g, ' ')
          .slice(0, 160)})`,
      durationMs: Date.now() - startTime,
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      method: upperMethod,
      targetUrl: fullUrl.toString(),
      pathname,
      innerPlaintext: {
        timestamp,
        query: queryStr,
        bodyPreview,
        content_type: contentType,
      },
      requestEnvelope: envelope,
      rawEncryptedResponse: null,
      decryptedData: null,
      error: err?.message || '请求或解密异常',
      durationMs: Date.now() - startTime,
    }
  }
}

