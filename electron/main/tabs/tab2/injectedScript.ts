/**
 * 窗口 2 (数据中心 https://zk.omgsoft.cc/) 专属浏览器端注入脚本
 * 严格限定仅在 https://zk.omgsoft.cc 域名下注入与执行，绝不在窗口 1 或窗口 3 执行
 *
 * 包含能力：
 * 1. 自动从 zk.omgsoft.cc 的 localStorage (*-core-access) 或请求头提取当前登录 Bearer Token
 * 2. 完整内置 RSA-OAEP + AES-GCM 传输层加密请求器 (get / post / request) 与响应解密器
 * 3. Hook 页面自身的 WebCrypto (crypto.subtle.encrypt/decrypt)，自动缓存每次请求的 request_id 与对应 AES 会话密钥，
 *    支持在面板中直接粘贴页面 Network 抓包到的加密响应 JSON 进行离线解密还原
 */
export const TAB2_INJECTED_SCRIPT = `
(function () {
  'use strict';

  if (!window.location.href.startsWith('https://zk.omgsoft.cc')) {
    return;
  }

  if (window.__TAB2_AUTO_SCRIPT__ && window.__TAB2_AUTO_SCRIPT__.version === '2.1.0') {
    return;
  }

  const PUBLIC_KEY_CONFIG = {
    keyID: 'fa7503787950d74d8501725e',
    spkiBase64:
      'MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEApn5TjxOQxFBJNIJB13XBRraCUKrPuFwA6RTi3enKryj66tBVJ9Kx2VP0786VounE9uq29wnMIPmbnko1nt8YHw8OCTuY5jYbQOt91jtKZWyGBDgthFH00d/72/Q4pgfbJr3MLev0Lap+gycakqvQYFLCP9pt6buaSR+xY5At3Mv9jolYOfWkhZnsHD/jN/Ai1CXLQIswKpzxsbBwEfnbh9jWrgqi/oBJVrnasrQbY485ZG/EWiH3ISu4ohHKgLDUW9FyEFwQBeNf38+2srzEp7w9BEE3RC2ikGLwKo3f73yeQ/7LoDLRcNK289wmdbfj8JfNR8WQPqTi0yv3C+OWvfAg+03wU7qEyZPOoXLkEWLZPKK4BEnTojzKsDTDZaLVvhTm8o7ymQx4HU5iPnqGwsJKj9cQROcLp3JVCVOHdwCZ8DtGK+zLVuV6atmeR0ThJKPHi+ShR4LV8j5CsJzbHeRwKhSj88Tu4V2bAc2juTpZu4BhJbdXWThj+7IYPS3lAgMBAAE=',
  };

  const DEFAULT_API_BASE = 'https://dash.omgapi.cc/api';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  // 缓存页面自身或脚本发起请求时的 request_id -> 上下文 & sessionTicket -> AES Key（挂载到 window 以便热升级保留）
  const capturedSessions = window.__TAB2_CAPTURED_SESSIONS__ || new Map();
  window.__TAB2_CAPTURED_SESSIONS__ = capturedSessions;
  const capturedBySessionTicket = window.__TAB2_CAPTURED_TICKETS__ || new Map();
  window.__TAB2_CAPTURED_TICKETS__ = capturedBySessionTicket;
  let lastCapturedToken = '';

  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCodePoint(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  function fromBase64(b64) {
    const clean = String(b64 || '').trim();
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function fromBase64Url(b64url) {
    return fromBase64(String(b64url || '').replaceAll('-', '+').replaceAll('_', '/'));
  }

  function parseV2BinaryPlaintext(buf) {
    if (!buf || buf.byteLength < 4) {
      throw new Error('v2 明文二进制格式无效');
    }
    const metaLen = new DataView(buf).getUint32(0);
    if (metaLen > buf.byteLength - 4) {
      throw new Error('v2 明文元数据长度异常');
    }
    const metaText = decoder.decode(new Uint8Array(buf, 4, metaLen));
    const metadata = JSON.parse(metaText);
    const bodyBytes = new Uint8Array(buf.slice(4 + metaLen));
    return { metadata, bodyBytes };
  }

  // Hook crypto.subtle.encrypt & decrypt 以捕获页面自身请求的 AES key 与 AAD 上下文
  try {
    if (window.crypto && window.crypto.subtle && window.crypto.subtle.__tab2HookVersion !== '2.1.0') {
      const origEncrypt =
        window.crypto.subtle.__tab2OrigEncrypt ||
        window.crypto.subtle.encrypt.bind(window.crypto.subtle);
      const origDecrypt =
        window.crypto.subtle.__tab2OrigDecrypt ||
        window.crypto.subtle.decrypt.bind(window.crypto.subtle);
      window.crypto.subtle.__tab2OrigEncrypt = origEncrypt;
      window.crypto.subtle.__tab2OrigDecrypt = origDecrypt;

      window.crypto.subtle.encrypt = async function (algorithm, key, data) {
        try {
          if (algorithm && algorithm.name === 'AES-GCM' && algorithm.additionalData) {
            const aadBytes = new Uint8Array(
              algorithm.additionalData instanceof ArrayBuffer
                ? algorithm.additionalData
                : algorithm.additionalData.buffer
            );
            const aadText = decoder.decode(aadBytes);
            const lines = aadText.split('\\n');
            // 格式: version \\n key_id \\n METHOD \\n pathname \\n request_id \\n [session \\n] request
            if (lines.length >= 6 && lines[lines.length - 1] === 'request') {
              const version = Number(lines[0]);
              const key_id = lines[1];
              const method = lines[2];
              const path = lines[3];
              const request_id = lines[4];
              const session = version === 2 ? lines[5] : 'new';
              capturedSessions.set(request_id, {
                version,
                key_id,
                method,
                path,
                request_id,
                session,
                key,
                createdAt: Date.now(),
              });
              if (session && session !== 'new') {
                capturedBySessionTicket.set(session, {
                  key,
                  key_id,
                  updatedAt: Date.now(),
                });
              }
              if (capturedSessions.size > 300) {
                const firstKey = capturedSessions.keys().next().value;
                capturedSessions.delete(firstKey);
              }
              if (capturedBySessionTicket.size > 50) {
                const firstTicket = capturedBySessionTicket.keys().next().value;
                capturedBySessionTicket.delete(firstTicket);
              }
            }
          }
        } catch {}
        return origEncrypt(algorithm, key, data);
      };

      window.crypto.subtle.decrypt = async function (algorithm, key, data) {
        const result = await origDecrypt(algorithm, key, data);
        try {
          if (algorithm && algorithm.name === 'AES-GCM' && algorithm.additionalData) {
            const aadBytes = new Uint8Array(
              algorithm.additionalData instanceof ArrayBuffer
                ? algorithm.additionalData
                : algorithm.additionalData.buffer
            );
            const aadText = decoder.decode(aadBytes);
            const lines = aadText.split('\\n');
            if (lines.length >= 6) {
              const version = Number(lines[0]);
              const key_id = lines[1];
              const request_id = lines[4];
              const sessionFromAad = version === 2 ? lines[5] : '';
              const existing = capturedSessions.get(request_id) || {};
              capturedSessions.set(request_id, {
                ...existing,
                version: existing.version || version,
                key_id: existing.key_id || key_id,
                request_id,
                session: existing.session || sessionFromAad || 'new',
                key,
                lastDecryptedAt: Date.now(),
              });
              if (sessionFromAad && sessionFromAad !== 'new') {
                capturedBySessionTicket.set(sessionFromAad, {
                  key,
                  key_id,
                  updatedAt: Date.now(),
                });
              }
              // v1 握手响应中会下发新的 v2 session ticket，自动绑定该 AES key
              if (version === 1) {
                try {
                  const outerText = decoder.decode(new Uint8Array(result));
                  const outerJson = JSON.parse(outerText);
                  if (outerJson && typeof outerJson.session === 'string' && outerJson.session && outerJson.session !== 'new') {
                    capturedBySessionTicket.set(outerJson.session, {
                      key,
                      key_id,
                      updatedAt: Date.now(),
                    });
                  }
                } catch {}
              }
            }
          }
        } catch {}
        return result;
      };

      window.crypto.subtle.__tab2Hooked = true;
      window.crypto.subtle.__tab2HookVersion = '2.1.0';
    }
  } catch (e) {
    console.warn('[Tab2Script] WebCrypto Hook 提示:', e);
  }

  // 自动提取页面登录的 Bearer Token
  function getAccessToken() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        if (k.includes('core-access') || raw.includes('accessToken')) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken) {
              return parsed.accessToken;
            }
          } catch {}
        }
      }
    } catch {}
    return lastCapturedToken || '';
  }

  function buildAAD(envelope, method, path, suffix) {
    const prefix =
      envelope.version +
      '\\n' +
      envelope.key_id +
      '\\n' +
      method +
      '\\n' +
      path +
      '\\n' +
      envelope.request_id +
      '\\n';
    return encoder.encode(
      prefix + (envelope.version === 2 ? envelope.session + '\\n' : '') + suffix
    );
  }

  function serializeQueryParams(params) {
    if (!params) return '';
    if (typeof params === 'string') return params.replace(/^\\?/, '');
    const parts = [];
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === false) continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(item)));
        }
      } else {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
      }
    }
    return parts.join('&');
  }

  function normalizeApiUrl(rawUrl, baseURL = DEFAULT_API_BASE) {
    const trimmed = (rawUrl || '').trim();
    if (/^https?:\\/\\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      if (parsed.searchParams.has('_transport')) {
        parsed.searchParams.delete('_transport');
      }
      return parsed;
    }
    const cleanBase = baseURL.replace(/\\/$/, '') + '/';
    const cleanRelative = trimmed.replace(/^\\/api\\//, '/').replace(/^\\/(?!\\/)/, '');
    return new URL(cleanRelative, cleanBase);
  }

  let rsaPubKeyPromise = null;
  function getRsaPublicKey() {
    if (!rsaPubKeyPromise) {
      rsaPubKeyPromise = crypto.subtle.importKey(
        'spki',
        fromBase64(PUBLIC_KEY_CONFIG.spkiBase64),
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['encrypt']
      );
    }
    return rsaPubKeyPromise;
  }

  // 发送加密请求并自动解密返回内容 (支持 GET 与 POST)
  async function request(options = {}) {
    const startTime = Date.now();
    const upperMethod = (options.method || 'GET').toUpperCase();
    const fullUrl = normalizeApiUrl(options.url || '/v2/user/getUserPatronControlLogList', options.baseURL);
    const pathname = decodeURIComponent(fullUrl.pathname);

    const rsaPubKey = await getRsaPublicKey();
    const aesKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );

    const ivBytes = crypto.getRandomValues(new Uint8Array(12));
    const reqIdBytes = crypto.getRandomValues(new Uint8Array(24));
    const request_id = toBase64(reqIdBytes).replaceAll('+', '-').replaceAll('/', '_');

    const envelope = {
      version: 1,
      session: 'new',
      key_id: PUBLIC_KEY_CONFIG.keyID,
      request_id,
      iv: toBase64(ivBytes),
      ciphertext: '',
    };

    const contentType = 'application/json;charset=utf-8';
    let bodyBytes = new Uint8Array(0);
    let bodyPreview = '';

    if (options.data !== undefined && options.data !== null && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      bodyPreview = typeof options.data === 'string' ? options.data : JSON.stringify(options.data);
      bodyBytes = encoder.encode(bodyPreview);
    }

    const extraQuery = serializeQueryParams(options.params);
    const queryStr = [fullUrl.search.slice(1), extraQuery].filter(Boolean).join('&');
    const timestamp = Date.now();

    const innerPlaintextBytes = encoder.encode(
      JSON.stringify({
        timestamp,
        query: queryStr,
        body: toBase64(bodyBytes),
        content_type: contentType,
      })
    );

    const rawAesKey = await crypto.subtle.exportKey('raw', aesKey);
    const [encryptedKeyBuf, cipherBuf] = await Promise.all([
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaPubKey, rawAesKey),
      crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: ivBytes,
          additionalData: buildAAD(envelope, upperMethod, pathname, 'request'),
        },
        aesKey,
        innerPlaintextBytes
      ),
    ]);

    envelope.encrypted_key = toBase64(new Uint8Array(encryptedKeyBuf));
    envelope.ciphertext = toBase64(new Uint8Array(cipherBuf));

    // 记录进 capturedSessions
    capturedSessions.set(request_id, {
      version: 1,
      key_id: envelope.key_id,
      method: upperMethod,
      path: pathname,
      request_id,
      session: 'new',
      key: aesKey,
      createdAt: Date.now(),
    });

    fullUrl.search = '';
    let requestUrl = fullUrl.toString();
    let fetchBody = undefined;

    if (upperMethod === 'GET' || upperMethod === 'HEAD') {
      requestUrl += '?_transport=' + encodeURIComponent(JSON.stringify(envelope));
    } else {
      fetchBody = JSON.stringify(envelope);
    }

    const token = options.token || getAccessToken();
    const headers = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'zh-CN',
      'content-type': contentType,
      'x-api-transport': '1',
      ...(options.headers || {}),
    };

    if (token) {
      const cleanToken = token.trim();
      headers['authorization'] = cleanToken.startsWith('Bearer ')
        ? cleanToken
        : 'Bearer ' + cleanToken;
    }

    const resp = await fetch(requestUrl, {
      method: upperMethod,
      headers,
      body: fetchBody,
    });

    const rawJson = await resp.json();

    if (rawJson && typeof rawJson.ciphertext === 'string' && typeof rawJson.iv === 'string') {
      const decryptedBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: fromBase64(rawJson.iv),
          additionalData: buildAAD(envelope, upperMethod, pathname, 'response\\n' + resp.status),
        },
        aesKey,
        fromBase64(rawJson.ciphertext)
      );

      const outer = JSON.parse(decoder.decode(decryptedBuf));
      const decodedBodyText = decoder.decode(fromBase64(outer.body || ''));
      let parsedBody = decodedBodyText;
      try {
        parsedBody = JSON.parse(decodedBodyText);
      } catch {}

      return {
        ok: resp.ok && (parsedBody?.code === 0 || parsedBody?.code === 1),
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
        outerMetadata: {
          content_type: outer.content_type,
          session_ttl: outer.session_ttl,
        },
        decryptedData: parsedBody,
        durationMs: Date.now() - startTime,
      };
    }

    return {
      ok: false,
      status: resp.status,
      method: upperMethod,
      targetUrl: fullUrl.toString(),
      pathname,
      requestEnvelope: envelope,
      rawEncryptedResponse: rawJson,
      decryptedData: rawJson,
      error: rawJson?.msg || rawJson?.message || '未返回加密字段',
      durationMs: Date.now() - startTime,
    };
  }

  async function get(url, params = {}, options = {}) {
    return request({ ...options, url, method: 'GET', params });
  }

  async function post(url, data = {}, options = {}) {
    return request({ ...options, url, method: 'POST', data });
  }

  // 解析 cURL 文本，提取 method / url / pathname / token / _transport 或 POST body
  function parseCurlCommand(curlText) {
    const raw = String(curlText || '').trim();
    if (!raw) {
      throw new Error('请粘贴 cURL 请求或完整加密链接');
    }

    // 1. 提取 URL
    let urlStr = '';
    const urlQuoteMatch = raw.match(/['"](https?:\\/\\/[^'"]+)['"]/i);
    if (urlQuoteMatch) {
      urlStr = urlQuoteMatch[1];
    } else {
      const bareUrlMatch = raw.match(/(https?:\\/\\/[^\\s'"]+)/i);
      if (bareUrlMatch) {
        urlStr = bareUrlMatch[1];
      }
    }
    if (!urlStr) {
      throw new Error('未在输入中识别到合法的 https:// 接口 URL');
    }

    const parsedUrl = new URL(urlStr);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // 2. 提取 Authorization Bearer Token
    let token = '';
    const authMatch = raw.match(/authorization\\s*:\\s*([^'"\\r\\n]+)/i);
    if (authMatch) {
      token = authMatch[1].trim().replace(/^Bearer\\s+/i, '');
    }

    // 3. 提取 POST body (--data-raw / --data-binary / --data / -d)
    let rawBodyStr = '';
    const bodyMatch = raw.match(/(?:--data-raw|--data-binary|--data|-d)\\s+(?:'([^']*)'|"([^"]*)")/i);
    if (bodyMatch) {
      rawBodyStr = (bodyMatch[1] ?? bodyMatch[2] ?? '').trim();
    }

    // 4. 提取 HTTP Method
    let method = '';
    const methodMatch = raw.match(/(?:-X|--request)\\s+['"]?([A-Za-z]+)['"]?/i);
    if (methodMatch) {
      method = methodMatch[1].toUpperCase();
    } else {
      method = rawBodyStr ? 'POST' : 'GET';
    }

    // 5. 提取传输层加密信封 (GET 在 URL ?_transport=... 中，POST 在 body 中)
    let transportRaw = parsedUrl.searchParams.get('_transport') || '';
    if (!transportRaw && rawBodyStr) {
      transportRaw = rawBodyStr;
    }
    if (!transportRaw) {
      throw new Error('未在 cURL 中找到 _transport 参数或加密请求体');
    }

    let transportObj = null;
    try {
      transportObj = JSON.parse(transportRaw);
    } catch {
      try {
        transportObj = JSON.parse(decodeURIComponent(transportRaw));
      } catch {
        throw new Error('解析 _transport JSON 失败');
      }
    }

    let version = 1;
    let key_id = '';
    let session = 'new';
    let request_id = '';
    let ivBytes = null;
    let cipherBytes = null;

    if (
      transportObj &&
      transportObj.g === 2 &&
      typeof transportObj.k === 'string' &&
      typeof transportObj.d === 'string'
    ) {
      version = 2;
      const dotIdx = transportObj.k.indexOf('.');
      if (dotIdx > 0) {
        key_id = transportObj.k.slice(0, dotIdx);
        session = transportObj.k.slice(dotIdx + 1);
      } else {
        key_id = transportObj.k;
        session = '';
      }
      const packed = fromBase64Url(transportObj.d);
      if (packed.length < 36) {
        throw new Error('v2 请求密文 d 长度不足 (< 36 字节)');
      }
      ivBytes = packed.subarray(0, 12);
      const reqIdBytes = packed.subarray(12, 36);
      request_id = toBase64(reqIdBytes).replaceAll('+', '-').replaceAll('/', '_');
      cipherBytes = packed.subarray(36);
    } else if (
      transportObj &&
      typeof transportObj.ciphertext === 'string' &&
      typeof transportObj.iv === 'string'
    ) {
      version = Number(transportObj.version) || 1;
      key_id = String(transportObj.key_id || '');
      session = String(transportObj.session || 'new');
      request_id = String(transportObj.request_id || '');
      ivBytes = fromBase64(transportObj.iv);
      cipherBytes = fromBase64(transportObj.ciphertext);
    } else {
      throw new Error('未能识别的加密传输信封格式（仅支持 g=2 或 version=1 格式）');
    }

    return {
      method,
      url: parsedUrl.origin + parsedUrl.pathname,
      pathname,
      token,
      version,
      key_id,
      session,
      request_id,
      ivBytes,
      cipherBytes,
      rawTransport: transportObj,
    };
  }

  function parseQueryToObject(queryStr) {
    const result = {};
    if (!queryStr) return result;
    const sp = new URLSearchParams(queryStr);
    for (const [k, v] of sp.entries()) {
      if (Object.prototype.hasOwnProperty.call(result, k)) {
        if (Array.isArray(result[k])) {
          result[k].push(v);
        } else {
          result[k] = [result[k], v];
        }
      } else {
        result[k] = v;
      }
    }
    return result;
  }

  // 一键解密 cURL 请求参数 + 对应的加密响应数据（完整支持 v2 g=2 与 v1）
  async function decryptCurlAndResponse(options = {}) {
    const curlText = String(options.curlText || '').trim();
    const rawResponseText = String(options.rawResponseText || '').trim();
    const status = Number(options.status) || 200;

    if (!curlText && rawResponseText) {
      // 仅填了响应时，尝试走旧版按 request_id 解密
      return await decryptCapturedResponse(rawResponseText, status);
    }

    let parsedCurl;
    try {
      parsedCurl = parseCurlCommand(curlText);
    } catch (err) {
      return {
        ok: false,
        error: err.message || '解析 cURL 失败',
      };
    }

    // 优先按 request_id 查找捕获的 AES key，其次按 v2 session ticket 查找
    const sessionByReqId = capturedSessions.get(parsedCurl.request_id);
    const sessionByTicket =
      parsedCurl.session && parsedCurl.session !== 'new'
        ? capturedBySessionTicket.get(parsedCurl.session)
        : null;
    const aesKey = sessionByReqId?.key || sessionByTicket?.key || null;

    const metaSummary = {
      method: parsedCurl.method,
      url: parsedCurl.url,
      pathname: parsedCurl.pathname,
      version: parsedCurl.version,
      key_id: parsedCurl.key_id,
      session: parsedCurl.session,
      request_id: parsedCurl.request_id,
      token: parsedCurl.token,
      keySource: sessionByReqId
        ? 'request_id 精确命中'
        : sessionByTicket
          ? 'session ticket 会话命中'
          : '未命中',
    };

    if (!aesKey) {
      return {
        ok: false,
        meta: metaSummary,
        error:
          '未在当前窗口 2 页面会话中找到该 cURL 对应的 AES 会话密钥（已缓存请求数: ' +
          capturedSessions.size +
          '，会话票据数: ' +
          capturedBySessionTicket.size +
          '）。请确认该 cURL 是在当前未刷新过的窗口 2 (zk.omgsoft.cc) 页面中抓包得到的。',
      };
    }

    const envelopeForAad = {
      version: parsedCurl.version,
      key_id: parsedCurl.key_id,
      request_id: parsedCurl.request_id,
      session: parsedCurl.session,
    };

    // 1. 解密 cURL 请求参数
    let decryptedRequest = null;
    let requestError = '';
    try {
      const reqPlainBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: parsedCurl.ivBytes,
          additionalData: buildAAD(envelopeForAad, parsedCurl.method, parsedCurl.pathname, 'request'),
        },
        aesKey,
        parsedCurl.cipherBytes
      );

      if (parsedCurl.version === 2) {
        const { metadata, bodyBytes } = parseV2BinaryPlaintext(reqPlainBuf);
        const queryStr = String(metadata?.q || '');
        const bodyText = bodyBytes.length > 0 ? decoder.decode(bodyBytes) : '';
        let bodyJson = null;
        if (bodyText) {
          try {
            bodyJson = JSON.parse(bodyText);
          } catch {}
        }
        decryptedRequest = {
          timestamp: metadata?.t ?? null,
          content_type: metadata?.c || '',
          query: queryStr,
          queryParams: parseQueryToObject(queryStr),
          bodyRaw: bodyText,
          body: bodyJson ?? bodyText,
        };
      } else {
        const reqOuter = JSON.parse(decoder.decode(reqPlainBuf));
        const queryStr = String(reqOuter?.query || '');
        const bodyBytes = reqOuter?.body ? fromBase64(reqOuter.body) : new Uint8Array(0);
        const bodyText = bodyBytes.length > 0 ? decoder.decode(bodyBytes) : '';
        let bodyJson = null;
        if (bodyText) {
          try {
            bodyJson = JSON.parse(bodyText);
          } catch {}
        }
        decryptedRequest = {
          timestamp: reqOuter?.timestamp ?? null,
          content_type: reqOuter?.content_type || '',
          query: queryStr,
          queryParams: parseQueryToObject(queryStr),
          bodyRaw: bodyText,
          body: bodyJson ?? bodyText,
        };
      }
    } catch (err) {
      requestError = '解密请求参数失败: ' + (err?.message || 'AES-GCM 校验失败');
    }

    // 2. 若填写了接口返回数据，同时解密响应数据
    let decryptedResponse = null;
    let responseMeta = null;
    let responseError = '';
    if (rawResponseText) {
      try {
        const respObj = JSON.parse(rawResponseText);
        let respIvBytes = null;
        let respCipherBytes = null;
        let isRespV2 = false;

        if (respObj && respObj.g === 2 && typeof respObj.d === 'string') {
          isRespV2 = true;
          const packedResp = fromBase64Url(respObj.d);
          if (packedResp.length < 28) {
            throw new Error('v2 响应密文 d 长度不足 (< 28 字节)');
          }
          respIvBytes = packedResp.subarray(0, 12);
          respCipherBytes = packedResp.subarray(12);
        } else if (
          respObj &&
          typeof respObj.ciphertext === 'string' &&
          typeof respObj.iv === 'string'
        ) {
          respIvBytes = fromBase64(respObj.iv);
          respCipherBytes = fromBase64(respObj.ciphertext);
        } else {
          throw new Error('接口返回数据不是有效的加密 JSON（需要包含 g=2 & d 或 iv & ciphertext）');
        }

        const respPlainBuf = await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: respIvBytes,
            additionalData: buildAAD(
              envelopeForAad,
              parsedCurl.method,
              parsedCurl.pathname,
              'response\\n' + status
            ),
          },
          aesKey,
          respCipherBytes
        );

        let respBodyBytes;
        if (isRespV2) {
          const parsedV2Resp = parseV2BinaryPlaintext(respPlainBuf);
          respBodyBytes = parsedV2Resp.bodyBytes;
          responseMeta = {
            content_type: parsedV2Resp.metadata?.c || '',
            content_disposition: parsedV2Resp.metadata?.d || '',
          };
        } else {
          const outer = JSON.parse(decoder.decode(respPlainBuf));
          respBodyBytes = fromBase64(outer.body || '');
          responseMeta = {
            content_type: outer.content_type || '',
            session: outer.session || '',
            session_ttl: outer.session_ttl ?? null,
          };
        }

        const respBodyText = decoder.decode(respBodyBytes);
        try {
          decryptedResponse = JSON.parse(respBodyText);
        } catch {
          decryptedResponse = respBodyText;
        }
      } catch (err) {
        responseError = '解密返回数据失败: ' + (err?.message || 'AES-GCM 校验失败（请检查响应是否与该 cURL 配对及 HTTP 状态码）');
      }
    }

    const ok = !requestError && (!rawResponseText || !responseError);
    return {
      ok,
      meta: metaSummary,
      decryptedRequest,
      decryptedResponse,
      responseMeta,
      requestError: requestError || undefined,
      responseError: responseError || undefined,
      error: [requestError, responseError].filter(Boolean).join('；') || undefined,
    };
  }

  // 根据已捕获的同会话 request_id 解密抓包到的加密响应
  async function decryptCapturedResponse(rawEncryptedObj, status = 200) {
    const payload = typeof rawEncryptedObj === 'string' ? JSON.parse(rawEncryptedObj) : rawEncryptedObj;
    const reqId = payload?.request_id;
    if (!reqId || !capturedSessions.has(reqId)) {
      return {
        ok: false,
        error: '未在当前页面会话中找到 request_id=' + (reqId || '空') + ' 对应的随机 AES 密钥（v2 g=2 格式请连同 cURL 一起粘贴解密）',
      };
    }
    const ctx = capturedSessions.get(reqId);
    const decryptedBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(payload.iv),
        additionalData: buildAAD(ctx, ctx.method, ctx.path, 'response\\n' + status),
      },
      ctx.key,
      fromBase64(payload.ciphertext)
    );
    const outer = JSON.parse(decoder.decode(decryptedBuf));
    const bodyText = decoder.decode(fromBase64(outer.body || ''));
    let parsed = bodyText;
    try {
      parsed = JSON.parse(bodyText);
    } catch {}
    return {
      ok: true,
      request_id: reqId,
      method: ctx.method,
      path: ctx.path,
      decryptedData: parsed,
    };
  }

  async function executeTab2Task(source = '手动触发') {
    const res = await get('/v2/user/getUserPatronControlLogList', { page: 1, limit: 20 });
    return {
      ok: res.ok,
      source,
      timestamp: new Date().toISOString(),
      decryptedData: res.decryptedData,
      steps: [
        {
          name: '加密请求 getUserPatronControlLogList',
          ok: res.ok,
          message: res.ok
            ? '解密成功，共 ' + (res.decryptedData?.data?.total ?? 0) + ' 条记录 (' + res.durationMs + 'ms)'
            : '请求失败: ' + (res.error || res.status),
        },
      ],
    };
  }

  window.__TAB2_AUTO_SCRIPT__ = {
    __initialized: true,
    version: '2.1.0',
    getAccessToken,
    request,
    get,
    post,
    decryptCapturedResponse,
    decryptCurlAndResponse,
    executeTab2Task,
  };
})();
`
