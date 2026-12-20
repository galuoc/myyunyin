/**
 * 窗口 1 (201 / 106 后台管理) 专属浏览器端注入脚本
 * 严格限定仅在 201 或 106 后台域名下执行
 */
export const TAB1_INJECTED_SCRIPT = `
(function () {
  'use strict';

  const ALLOWED_ORIGINS = [
    'https://201-prod-sys-5ffg2bphnb3i0wm8.xm7hejrqef.com',
    'https://bswxqf6c.5apu2kwc.com',
  ];
  if (!ALLOWED_ORIGINS.some((origin) => window.location.href.startsWith(origin))) {
    return;
  }

  try {
    localStorage.removeItem('captured_headers');
    localStorage.removeItem('api_base_url');
  } catch (_) {}

  // ==========================================
  // 1. 核心配置常量
  // ==========================================
  const CONFIG = {
    activity: {
      targetId: '227',
      restoreAfterId: '215',
    },
    promotion: {
      targetId: '50',
      restoreAfterId: '49',
    },
    // 充值通道展示规则：周四 00:00 改 0.04，周五 00:00 改回 0.02
    payChannelRates: {
      targets: [
        { ruleId: 3, accountCode: 'QRIS' },
        { ruleId: 1, accountCode: '203001' },
      ],
      applyRate: '0.04',
      restoreRate: '0.02',
    },
  };

  // ==========================================
  // 2. 通用请求与工具函数
  // ==========================================
  // 106 换了新系统：接口在 /sys-admin/site 下，每个请求都要带 x-site-id（和 tab1/config.ts 的 apiBase / apiHeaders 一致）
  const SITE_API = {
    'https://bswxqf6c.5apu2kwc.com': { prefix: '/sys-admin/site', headers: { 'x-site-id': '202' } },
  }[location.origin] || { prefix: '', headers: {} };

  // 本脚本里的 fetch 都自动带上站点请求头
  const nativeFetch = window.fetch.bind(window);
  const fetch = (url, options = {}) =>
    nativeFetch(url, { ...options, headers: { ...(options.headers || {}), ...SITE_API.headers } });

  function getApiBase() {
    return location.origin + SITE_API.prefix + '/';
  }

  function getBaseUrl() {
    return location.origin + SITE_API.prefix;
  }

  function getStandardHeaders(isPost = false) {
    const headers = {
      Accept: isPost ? '*/*' : 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      lang: 'zh-CN',
    };
    if (isPost) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  function parseIdsFromResponse(res) {
    const listData =
      res?.rows ||
      res?.data?.rows ||
      res?.data?.list ||
      (Array.isArray(res) ? res : []);
    return listData
      .map((item) => String(item.id || item.activityId || item.promotionId))
      .filter(Boolean);
  }

  function buildOrderPayload(orderedIds) {
    return orderedIds.map((id, index) => ({
      id: String(id),
      orderNum: index + 1,
    }));
  }

  function reorderIds(ids, targetId, actionType, referenceId = null) {
    const arr = ids.map((id) => String(id));
    const target = String(targetId);
    const ref = referenceId !== null ? String(referenceId) : null;

    const index = arr.indexOf(target);
    if (index === -1) {
      throw new Error('列表中未找到目标 ID: ' + target);
    }

    arr.splice(index, 1);

    if (actionType === 'top') {
      arr.unshift(target);
    } else if (actionType === 'after' && ref !== null) {
      const refIndex = arr.indexOf(ref);
      if (refIndex !== -1) {
        arr.splice(refIndex + 1, 0, target);
      } else {
        arr.push(target);
      }
    }

    return arr;
  }

  // ==========================================
  // 3. 业务模块一：活动管理 (Activity: 227 ↔ 215)
  // ==========================================
  async function fetchActivityIds() {
    const params = new URLSearchParams({
      type: '',
      category: '',
      searchType: 'id',
      status: '3',
      id: '',
      _: Date.now(),
    });

    const response = await fetch(getApiBase() + 'activity/list?' + params.toString(), {
      method: 'GET',
      headers: getStandardHeaders(false),
      credentials: 'include',
    });

    if (!response.ok) {
      throw new Error('获取活动列表失败 (HTTP ' + response.status + ')');
    }
    const res = await response.json();
    const ids = parseIdsFromResponse(res);
    if (!ids.length) {
      throw new Error('未获取到有效活动列表数据 (请确认已登录后台)');
    }
    return ids;
  }

  async function updateActivityOrder(orderedIds) {
    const payload = buildOrderPayload(orderedIds);
    const response = await fetch(getApiBase() + 'activity/updateOrder', {
      method: 'POST',
      headers: getStandardHeaders(true),
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error('更新活动排序失败 (HTTP ' + response.status + '): ' + errText);
    }
    return await response.json();
  }

  async function applyActivityTop() {
    const ids = await fetchActivityIds();
    const newOrder = reorderIds(ids, CONFIG.activity.targetId, 'top');
    return await updateActivityOrder(newOrder);
  }

  async function restoreActivityOrder() {
    const ids = await fetchActivityIds();
    const newOrder = reorderIds(
      ids,
      CONFIG.activity.targetId,
      'after',
      CONFIG.activity.restoreAfterId
    );
    return await updateActivityOrder(newOrder);
  }

  // ==========================================
  // 4. 业务模块二：轮播图管理 (Promotion: 50 ↔ 49)
  // ==========================================
  async function fetchPromotionIds() {
    const params = new URLSearchParams({
      promotionName: '',
      status: '',
      promotionType: '',
      language: '',
      currency: '',
      jumpType: '',
      _: Date.now(),
    });

    const response = await fetch(
      getApiBase() + 'message/promotion/list?' + params.toString(),
      {
        method: 'GET',
        headers: getStandardHeaders(false),
        credentials: 'include',
      }
    );

    if (!response.ok) {
      throw new Error('获取轮播图列表失败 (HTTP ' + response.status + ')');
    }
    const res = await response.json();
    const ids = parseIdsFromResponse(res);
    if (!ids.length) {
      throw new Error('未获取到有效轮播图列表数据 (请确认已登录后台)');
    }
    return ids;
  }

  async function updatePromotionOrder(orderedIds) {
    const payload = buildOrderPayload(orderedIds);
    const response = await fetch(getApiBase() + 'message/promotion/updateOrder', {
      method: 'POST',
      headers: getStandardHeaders(true),
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error('更新轮播图排序失败 (HTTP ' + response.status + '): ' + errText);
    }
    return await response.json();
  }

  async function applyPromotionTop() {
    const ids = await fetchPromotionIds();
    const newOrder = reorderIds(ids, CONFIG.promotion.targetId, 'top');
    return await updatePromotionOrder(newOrder);
  }

  async function restorePromotionOrder() {
    const ids = await fetchPromotionIds();
    const newOrder = reorderIds(
      ids,
      CONFIG.promotion.targetId,
      'after',
      CONFIG.promotion.restoreAfterId
    );
    return await updatePromotionOrder(newOrder);
  }

  // ==========================================
  // 5. 业务模块三：充值通道展示规则赠送比例 (payChannelDisplayRule)
  //    周四 00:00 改成 applyRate，周五 00:00 改回 restoreRate；只改目标通道的 giveRate，其他通道原样提交
  // ==========================================
  async function fetchPayChannelRule(ruleId) {
    const response = await fetch(
      getApiBase() + 'payChannelDisplayRule/detail?id=' + ruleId + '&_=' + Date.now(),
      {
        method: 'GET',
        headers: getStandardHeaders(false),
        credentials: 'include',
      }
    );
    if (!response.ok) {
      throw new Error('获取充值通道规则 id=' + ruleId + ' 失败 (HTTP ' + response.status + ')');
    }
    const res = await response.json();
    const data = res && res.data;
    if (!data) {
      throw new Error('未获取到充值通道规则 id=' + ruleId + ' 的详情 (请确认已登录后台)');
    }
    return data;
  }

  // 详情里的通道列表：优先常见字段名，否则找第一个元素带 accountCode 的数组
  function findPayChannelItems(data) {
    const isItems = (v) => Array.isArray(v) && v.length > 0 && v[0] && v[0].accountCode !== undefined;
    if (isItems(data)) return data;
    for (const key of ['items', 'itemList', 'details', 'channels', 'list']) {
      if (isItems(data[key])) return data[key];
    }
    for (const v of Object.values(data)) {
      if (isItems(v)) return v;
    }
    return null;
  }

  async function updatePayChannelGiveRate(ruleId, accountCode, targetRate) {
    const detail = await fetchPayChannelRule(ruleId);
    const items = findPayChannelItems(detail);
    if (!items) {
      throw new Error('充值通道规则 id=' + ruleId + ' 的详情里没有通道列表');
    }
    const target = items.find((it) => String(it.accountCode) === String(accountCode));
    if (!target) {
      throw new Error('充值通道规则 id=' + ruleId + ' 里没有通道 ' + accountCode);
    }
    const before = target.giveRate;
    const payload = {
      id: ruleId,
      items: items.map((it) => ({
        accountCode: it.accountCode,
        enableStatus: it.enableStatus,
        minMoney: it.minMoney ?? null,
        maxMoney: it.maxMoney ?? null,
        giveRate: String(it.accountCode) === String(accountCode) ? Number(targetRate) : (it.giveRate ?? null),
      })),
    };

    const response = await fetch(getApiBase() + 'payChannelDisplayRule/updateItems', {
      method: 'POST',
      headers: getStandardHeaders(true),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error('更新通道赠送比例失败 (HTTP ' + response.status + '): ' + errText);
    }
    const res = await response.json();
    if (res && res.code !== undefined && res.code !== 200 && res.code !== 0) {
      throw new Error(res.msg || res.message || ('code ' + res.code));
    }

    // 回读确认
    const after = findPayChannelItems(await fetchPayChannelRule(ruleId)) || [];
    const now = after.find((it) => String(it.accountCode) === String(accountCode));
    if (!now || Number(now.giveRate) !== Number(targetRate)) {
      throw new Error('提交后回读 giveRate=' + (now ? now.giveRate : '无') + '，未变成 ' + targetRate);
    }
    return { msg: (before ?? '空') + ' → ' + now.giveRate };
  }

  async function runPayChannelRates(steps, targetRate) {
    for (const t of CONFIG.payChannelRates.targets) {
      const name = '通道 ' + t.accountCode + '(规则' + t.ruleId + ') → ' + targetRate;
      try {
        const res = await updatePayChannelGiveRate(t.ruleId, t.accountCode, targetRate);
        steps.push({ name, ok: true, message: res.msg || '成功' });
      } catch (err) {
        steps.push({ name, ok: false, message: err.message || '执行失败' });
      }
    }
  }

  // ==========================================
  // 6. 页面非阻塞通知提示
  // ==========================================
  function showPageToast(title, steps, isSuccess) {
    try {
      const existing = document.getElementById('electron-auto-script-toast');
      if (existing) existing.remove();

      const toast = document.createElement('div');
      toast.id = 'electron-auto-script-toast';
      toast.style.cssText =
        'position: fixed; bottom: 20px; right: 20px; z-index: 2147483647;' +
        'background: #1e293b; color: #f8fafc; padding: 14px 16px;' +
        'border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,0.45);' +
        'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;' +
        'font-size: 12px; border-left: 4px solid ' + (isSuccess ? '#10b981' : '#f59e0b') + ';' +
        'min-width: 280px; max-width: 380px; line-height: 1.6; transition: opacity 0.3s ease;';

      const stepLines = steps
        .map(
          (s) =>
            '<div style="display:flex;justify-content:space-between;gap:8px;margin-top:4px;">' +
              '<span style="color:#cbd5e1;">' + s.name + '</span>' +
              '<span style="color:' + (s.ok ? '#34d399' : '#f87171') + ';font-weight:600;">' + s.message + '</span>' +
            '</div>'
        )
        .join('');

      toast.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-weight:600;font-size:13px;">' +
          '<span>' + title + '</span>' +
          '<span id="electron-toast-close" style="cursor:pointer;color:#94a3b8;padding:0 4px;">✕</span>' +
        '</div>' +
        stepLines;

      document.body.appendChild(toast);
      const closeBtn = document.getElementById('electron-toast-close');
      if (closeBtn) {
        closeBtn.onclick = () => toast.remove();
      }
      setTimeout(() => {
        if (toast.parentNode) toast.remove();
      }, 10000);
    } catch (_) {}
  }

  // ==========================================
  // 7. 周四批量执行入口
  // ==========================================
  // mode：apply = 周四 00:00 全部修改；restore = 全部恢复（手动）；
  //       restoreOrder = 周四 23:59 只恢复活动 / 轮播图；restoreRate = 周五 00:00 只恢复通道赠送比例
  async function executeTask(mode = 'apply', source = '定时任务') {
    const isApply = mode === 'apply';
    const doOrder = mode !== 'restoreRate';
    const doRate = mode !== 'restoreOrder';
    const title =
      mode === 'apply'
        ? '【周四 00:00 修改】(' + source + ')'
        : mode === 'restoreOrder'
          ? '【周四 23:59 恢复活动/轮播图】(' + source + ')'
          : mode === 'restoreRate'
            ? '【周五 00:00 恢复通道赠送比例】(' + source + ')'
            : '【恢复】(' + source + ')';

    const steps = [];

    if (doOrder) try {
      const res = isApply ? await applyActivityTop() : await restoreActivityOrder();
      steps.push({
        name: isApply ? '活动(227置顶)' : '活动(227恢复至215后)',
        ok: true,
        message: res?.msg || '成功',
      });
    } catch (err) {
      steps.push({
        name: isApply ? '活动(227置顶)' : '活动(227恢复至215后)',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    if (doOrder) try {
      const res = isApply ? await applyPromotionTop() : await restorePromotionOrder();
      steps.push({
        name: isApply ? '轮播图(50置顶)' : '轮播图(50恢复至49后)',
        ok: true,
        message: res?.msg || '成功',
      });
    } catch (err) {
      steps.push({
        name: isApply ? '轮播图(50置顶)' : '轮播图(50恢复至49后)',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    if (doRate) {
      await runPayChannelRates(
        steps,
        isApply ? CONFIG.payChannelRates.applyRate : CONFIG.payChannelRates.restoreRate
      );
    }

    const allOk = steps.every((s) => s.ok);
    showPageToast(title, steps, allOk);

    return {
      ok: allOk,
      mode,
      source,
      timestamp: new Date().toISOString(),
      steps,
    };
  }

  // ==========================================
  // 8. 页面无操作闲置检测与静默接口保活
  // ==========================================
  if (!window.__IDLE_TRACKER_INITIALIZED__) {
    window.__IDLE_TRACKER_INITIALIZED__ = true;
    window.__LAST_ACTIVE_TIME__ = Date.now();
    let lastRecord = 0;
    const markActive = () => {
      const now = Date.now();
      if (now - lastRecord > 800) {
        lastRecord = now;
        window.__LAST_ACTIVE_TIME__ = now;
      }
    };
    ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'click'].forEach((evt) => {
      window.addEventListener(evt, markActive, { passive: true, capture: true });
    });
  }

  async function keepAlivePing() {
    const url = getBaseUrl() + '/payChannelDisplayRule/detail?id=' + CONFIG.payChannelRates.targets[0].ruleId + '&_=' + Date.now();
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
    });
    return res.ok ? '成功' : ('HTTP ' + res.status);
  }

  // ==========================================
  // 9. 提现列表轮询监听 + 自动消息推送与自动审核通过
  // ==========================================
  // 最终状态 → 推送分组：成功 / 失败 / 取消（风控、财务的取消和拒绝、超时关闭都算取消）
  const WITHDRAW_STATUS_GROUP = {
    '支付成功': 'success',
    '支付失败': 'fail',
    '风控审核取消': 'cancel',
    '风控审核拒绝': 'cancel',
    '财务审核取消': 'cancel',
    '财务审核拒绝': 'cancel',
    '超时关闭': 'cancel',
  };
  const WITHDRAW_GROUP_LABEL = { success: '支付成功', fail: '支付失败', cancel: '取消' };
  // 待推订单被新单挤出第一页时，最多往后翻这么多页去找它的最新状态
  const WITHDRAW_MAX_PAGES = 5;

  function getTodayDateString() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function renderTemplateText(template, item) {
    if (!template) return '';
    return String(template).replace(/\\{(\\w+)\\}/g, (match, key) => {
      if (item && item[key] !== undefined && item[key] !== null) {
        return String(item[key]);
      }
      return match;
    });
  }

  function wrapHtmlParagraph(text) {
    const raw = String(text || '')
      .replace(/\\r\\n/g, '\\n')
      .replace(/\\r/g, '\\n')
      .replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<b>$1</b>')
      .trim();
    if (!raw) return '<p></p>';
    if (/^<p[\\s>]/i.test(raw)) {
      return raw.replace(/\\n/g, '<br/>');
    }
    const lines = raw.split('\\n');
    return lines
      .map((line) => '<p>' + (line.trim() ? line : '<br/>') + '</p>')
      .join('');
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
    if (typeof AbortController === 'undefined') {
      return await fetch(url, options);
    }
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('请求超时 (' + Math.round(timeoutMs / 1000) + 's)');
      }
      throw err;
    } finally {
      clearTimeout(timerId);
    }
  }

  async function fetchWithdrawList(pageSize = 100, pageNumber = 1) {
    const url = getBaseUrl() + '/withdraw/list?offset=' + (pageNumber - 1) * pageSize + '&limit=' + pageSize + '&userAccount=&orderStatus=&startTime=&endTime=&timeSearchType=2&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=2&pageNumber=' + pageNumber + '&pageSize=' + pageSize + '&_=' + Date.now();
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
    }, 15000);

    if (!res.ok) {
      throw new Error('拉取提现列表失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200 || !json.data || !Array.isArray(json.data.result)) {
      throw new Error(json?.msg || '提现列表返回格式异常');
    }
    return json.data.result;
  }

  async function createAnnouncementPush({ title, content, userAccount, dateStr }) {
    const payload = {
      title,
      announcementType: '2',
      language: '6',
      currency: '0',
      startTime: dateStr,
      endTime: dateStr,
      isPopup: '0',
      isGiftBonus: '0',
      giftBonusDetails: '[]',
      enablePushNotification: '1',
      content: wrapHtmlParagraph(content),
      modalTypeBeforeLogin: '2',
      modalTypeAfterLogin: '2',
      beforeLoginPopupTimes: null,
      beforeLoginPopupIntervalMinutes: null,
      afterLoginPopupTimes: null,
      afterLoginPopupIntervalMinutes: null,
      recipientType: '2',
      recipientDetails: String(userAccount || '').trim(),
      displayEntrance: '2',
    };

    const res = await fetchWithTimeout(getBaseUrl() + '/message/announcement/update', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    }, 15000);

    if (!res.ok) {
      throw new Error('提交消息推送失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || '提交消息推送返回失败');
    }
    return json;
  }

  async function fetchAnnouncementList() {
    const url = getBaseUrl() + '/message/announcement/list?offset=0&limit=100&title=&status=&language=&currency=&announcementType=&_=' + Date.now();
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
    }, 15000);

    if (!res.ok) {
      throw new Error('拉取消息列表失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200 || !json.data || !Array.isArray(json.data.list)) {
      throw new Error(json?.msg || '消息列表返回格式异常');
    }
    return json.data.list;
  }

  async function approveAnnouncementById(id) {
    const res = await fetchWithTimeout(getBaseUrl() + '/message/announcement/update', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify({
        id: String(id),
        isPop: 1,
      }),
    }, 15000);

    if (!res.ok) {
      throw new Error('审核消息(ID=' + id + ')失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || ('审核消息(ID=' + id + ')返回失败'));
    }
    return json;
  }

  async function deleteAnnouncementById(id) {
    const res = await fetchWithTimeout(getBaseUrl() + '/message/announcement/del', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify({ id: String(id) }),
    }, 15000);
    if (!res.ok) {
      throw new Error('删除消息(ID=' + id + ')失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || ('删除消息(ID=' + id + ')返回失败'));
    }
    return json;
  }

  // 拉到的消息列表里状态是「已过期」的逐条删除；删除失败不影响推送结果
  async function deleteExpiredAnnouncements(msgList) {
    const deletedIds = [];
    const errors = [];
    for (const m of msgList) {
      if (String(m?.status || '').trim() !== '已过期' || !m?.id) continue;
      try {
        await deleteAnnouncementById(m.id);
        deletedIds.push(m.id);
      } catch (err) {
        errors.push(err.message || ('删除 ' + m.id + ' 失败'));
      }
    }
    return { deletedIds, errors };
  }

  function expiredCleanupStep(cleanup) {
    if (!cleanup || (cleanup.deletedIds.length === 0 && cleanup.errors.length === 0)) return null;
    return {
      name: '删除已过期消息',
      ok: cleanup.errors.length === 0,
      message:
        (cleanup.deletedIds.length ? '已删 ' + cleanup.deletedIds.length + ' 条 (ID: ' + cleanup.deletedIds.join(', ') + ')' : '') +
        (cleanup.errors.length ? ' 失败: ' + cleanup.errors.join('; ') : ''),
    };
  }

  async function pollRechargeAndPush(options = {}) {
    const rawBaseId = options.baselineId;
    const successTitleTemplate = String(
      options.successTitleTemplate ?? options.titleTemplate ?? ''
    ).trim();
    const successContentTemplate = String(
      options.successContentTemplate ?? options.contentTemplate ?? ''
    ).trim();
    const failTitleTemplate = String(
      options.failTitleTemplate ?? options.titleTemplate ?? ''
    ).trim();
    const failContentTemplate = String(
      options.failContentTemplate ?? options.contentTemplate ?? ''
    ).trim();
    const templates = {
      success: { title: successTitleTemplate, content: successContentTemplate },
      fail: { title: failTitleTemplate, content: failContentTemplate },
      cancel: {
        title: String(options.cancelTitleTemplate ?? '').trim(),
        content: String(options.cancelContentTemplate ?? '').trim(),
      },
    };

    const pendingSet = new Set(
      Array.isArray(options.pendingOrderIds)
        ? options.pendingOrderIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
        : []
    );

    const list = await fetchWithdrawList(100);
    const maxIdInList = list.reduce((max, item) => {
      const curId = Number(item?.id) || 0;
      return curId > max ? curId : max;
    }, 0);

    const parsedBase =
      rawBaseId !== '' && rawBaseId !== null && rawBaseId !== undefined ? Number(rawBaseId) : NaN;
    if (!Number.isFinite(parsedBase) || parsedBase <= 0) {
      return {
        ok: true,
        initializedBaseline: true,
        baselineId: maxIdInList,
        latestListId: maxIdInList,
        pendingOrderIds: [],
        pushedRecords: [],
        message: '已初始化最新提现ID: ' + maxIdInList,
      };
    }

    for (const item of list) {
      const id = Number(item?.id) || 0;
      if (id > parsedBase) {
        pendingSet.add(id);
      }
    }

    const nextBaselineId = Math.max(parsedBase, maxIdInList);

    // 待推订单被新单挤出第一页时往后翻页找（最多 WITHDRAW_MAX_PAGES 页），不再直接丢掉
    let allLoaded = list.length < 100;
    const minIdOf = (arr) => arr.reduce((m, it) => {
      const v = Number(it?.id) || 0;
      return v > 0 && v < m ? v : m;
    }, Infinity);
    let minLoadedId = minIdOf(list);
    for (let page = 2; page <= WITHDRAW_MAX_PAGES && !allLoaded; page++) {
      const minPending = Array.from(pendingSet).reduce((m, v) => (v < m ? v : m), Infinity);
      if (!(minPending < minLoadedId)) break;
      const more = await fetchWithdrawList(100, page);
      if (more.length < 100) allLoaded = true;
      if (!more.length) break;
      list.push(...more);
      for (const item of more) {
        const id = Number(item?.id) || 0;
        if (id > parsedBase) pendingSet.add(id);
      }
      minLoadedId = Math.min(minLoadedId, minIdOf(more));
    }

    const listIdSet = new Set();
    const pendingOrdersInList = [];
    for (const item of list) {
      const id = Number(item?.id) || 0;
      if (!id || listIdSet.has(id)) continue;
      listIdSet.add(id);
      if (pendingSet.has(id)) {
        pendingOrdersInList.push(item);
      }
    }
    pendingOrdersInList.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

    // 只丢掉翻过的范围内确实找不到的单（被删了）；比翻到的最小 ID 还早的先留着，下一轮再找
    for (const cachedId of Array.from(pendingSet)) {
      if (!listIdSet.has(cachedId) && (allLoaded || cachedId > minLoadedId)) {
        pendingSet.delete(cachedId);
      }
    }

    const pushedRecords = [];
    const todayStr = getTodayDateString();

    // 本次拉到、已是最终状态的订单：按 成功 / 失败 / 取消 分三组，每组一条消息推给这组全部用户
    const groups = { success: [], fail: [], cancel: [] };
    const cleanupSteps = [];
    for (const order of pendingOrdersInList) {
      const groupKey = WITHDRAW_STATUS_GROUP[String(order?.orderStatusFormatter || '').trim()];
      if (!groupKey) {
        continue;
      }
      if (!String(order.userAccount || '').trim()) {
        pendingSet.delete(Number(order.id));
        continue;
      }
      groups[groupKey].push(order);
    }

    for (const key of ['success', 'fail', 'cancel']) {
      const orders = groups[key];
      if (orders.length === 0) continue;
      const users = Array.from(new Set(orders.map((o) => String(o.userAccount).trim())));
      const statusText = WITHDRAW_GROUP_LABEL[key];
      const tpl = templates[key];
      if (!tpl.title) {
        // 没填这一组的模板：不推，订单移出待推缓存，免得每轮重复报错
        for (const o of orders) pendingSet.delete(Number(o.id));
        pushedRecords.push({
          ok: false,
          orderIds: orders.map((o) => Number(o.id)),
          userAccounts: users,
          orderStatusFormatter: statusText,
          title: '',
          error: '没填「' + statusText + '」的消息标题，已跳过',
        });
        continue;
      }
      // 一条消息发多人：模板里的 {字段} 只有这组订单都一样时才替换成值，否则留空（如 {userAccount}）
      const common = {};
      for (const k of Object.keys(orders[0] || {})) {
        const v = orders[0][k];
        common[k] = orders.every((o) => o[k] === v) ? v : '';
      }
      const renderedTitle = renderTemplateText(tpl.title, common).trim();
      const renderedContent = renderTemplateText(tpl.content, common).trim();

      try {
        await createAnnouncementPush({
          title: renderedTitle,
          content: renderedContent,
          userAccount: users.join(','),
          dateStr: todayStr,
        });

        const msgList = await fetchAnnouncementList();
        const unapprovedItems = msgList.filter((m) => {
          const isSameTitle = String(m?.title || '').trim() === renderedTitle;
          const isUnapproved = m?.status === '待审核' || m?.status === '未审核';
          return isSameTitle && isUnapproved;
        });

        const approvedMsgIds = [];
        for (const msgItem of unapprovedItems) {
          await approveAnnouncementById(msgItem.id);
          approvedMsgIds.push(msgItem.id);
        }
        const cleanupStep = expiredCleanupStep(await deleteExpiredAnnouncements(msgList));
        if (cleanupStep) cleanupSteps.push(cleanupStep);

        for (const o of orders) pendingSet.delete(Number(o.id));
        pushedRecords.push({
          ok: true,
          orderIds: orders.map((o) => Number(o.id)),
          userAccounts: users,
          orderStatusFormatter: statusText,
          title: renderedTitle,
          approvedMsgIds,
        });
      } catch (err) {
        // 失败的订单留在待推缓存，下一轮再一起推
        pushedRecords.push({
          ok: false,
          orderIds: orders.map((o) => Number(o.id)),
          userAccounts: users,
          orderStatusFormatter: statusText,
          title: renderedTitle,
          error: err.message || '推送或审核异常',
        });
      }
    }

    if (pushedRecords.length > 0) {
      const toastSteps = pushedRecords.map((r) => ({
        name: r.orderStatusFormatter + ' ' + r.userAccounts.length + '人 (' + r.orderIds.length + '单)',
        ok: r.ok,
        message: r.ok
          ? '已推送并审核(' + (r.approvedMsgIds.join(',') || '完成') + ')'
          : r.error || '失败',
      })).concat(cleanupSteps);
      showPageToast(
        '提现状态消息推送',
        toastSteps,
        pushedRecords.every((r) => r.ok)
      );
    }

    const remainingPendingIds = Array.from(pendingSet);

    return {
      ok: true,
      initializedBaseline: false,
      baselineId: nextBaselineId,
      latestListId: maxIdInList,
      pendingOrderIds: remainingPendingIds,
      pushedRecords,
      cleanupSteps,
      message:
        pushedRecords.length > 0
          ? '已推 ' + pushedRecords.reduce((n, r) => n + (r.ok ? r.userAccounts.length : 0), 0) + ' 人 | 待推缓存: ' + remainingPendingIds.length + ' 条'
          : '最新ID: ' + nextBaselineId + ' | 待推缓存: ' + remainingPendingIds.length + ' 条',
    };
  }

  // ==========================================
  // 10. 给所有新用户推送消息 (写死参数: isPopup=1, modalTypeAfterLogin=1, recipientType=3, recipientDetails=13)
  // ==========================================
  async function createNewUsersAnnouncementPush({ title, content, dateStr }) {
    const payload = {
      title,
      announcementType: '2',
      language: '6',
      currency: '0',
      startTime: dateStr,
      endTime: dateStr,
      isPopup: '1',
      isGiftBonus: '0',
      giftBonusDetails: '[]',
      enablePushNotification: '1',
      content: wrapHtmlParagraph(content),
      modalTypeBeforeLogin: '2',
      modalTypeAfterLogin: '1',
      beforeLoginPopupTimes: null,
      beforeLoginPopupIntervalMinutes: null,
      afterLoginPopupTimes: null,
      afterLoginPopupIntervalMinutes: null,
      recipientType: '3',
      recipientDetails: '13',
      displayEntrance: '2',
    };

    const res = await fetch(getBaseUrl() + '/message/announcement/update', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error('提交新用户消息推送失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || '提交新用户消息推送返回失败');
    }
    return json;
  }

  async function pushToAllNewUsers(options = {}) {
    const title = String(options.title || '').trim();
    const content = String(options.content || '').trim();
    if (!title) {
      throw new Error('请填写新用户推送标题');
    }
    if (!content) {
      throw new Error('请填写新用户推送内容');
    }

    const todayStr = getTodayDateString();
    const steps = [];
    const approvedMsgIds = [];

    try {
      const createRes = await createNewUsersAnnouncementPush({
        title,
        content,
        dateStr: todayStr,
      });
      steps.push({
        name: '创建新用户消息(recipient=13)',
        ok: true,
        message: createRes?.msg || '成功',
      });

      const msgList = await fetchAnnouncementList();
      const unapprovedItems = msgList.filter((m) => {
        const isSameTitle = String(m?.title || '').trim() === title;
        const isUnapproved = m?.status === '待审核' || m?.status === '未审核';
        return isSameTitle && isUnapproved;
      });

      for (const msgItem of unapprovedItems) {
        await approveAnnouncementById(msgItem.id);
        approvedMsgIds.push(msgItem.id);
      }

      steps.push({
        name: '自动审核通过',
        ok: true,
        message: approvedMsgIds.length > 0 ? ('ID: ' + approvedMsgIds.join(', ')) : '已完成',
      });
      const cleanupStep = expiredCleanupStep(await deleteExpiredAnnouncements(msgList));
      if (cleanupStep) steps.push(cleanupStep);
    } catch (err) {
      steps.push({
        name: '新用户消息推送',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    // 删除已过期消息失败不算推送失败
    const allOk = steps.every((s) => s.ok || s.name === '删除已过期消息');
    showPageToast('新用户消息推送 (层级13)', steps, allOk);

    return {
      ok: allOk,
      title,
      approvedMsgIds,
      steps,
      message: allOk
        ? '已推送并审核 (' + (approvedMsgIds.join(',') || '成功') + ')'
        : (steps.find((s) => !s.ok)?.message || '推送失败'),
    };
  }

  // ==========================================
  // 11. 自定义多用户批量推送消息 (写死参数: isPopup=1, modalTypeAfterLogin=1, recipientType=2, recipientDetails="galuo,galuo8")
  // ==========================================
  function normalizeBatchRecipients(rawText) {
    const parts = String(rawText || '')
      .split(/[,\\r\\n，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return Array.from(new Set(parts));
  }

  async function createBatchUsersAnnouncementPush({ title, content, recipientDetails, dateStr }) {
    const payload = {
      title,
      announcementType: '2',
      language: '6',
      currency: '0',
      startTime: dateStr,
      endTime: dateStr,
      isPopup: '1',
      isGiftBonus: '0',
      giftBonusDetails: '[]',
      enablePushNotification: '1',
      content: wrapHtmlParagraph(content),
      modalTypeBeforeLogin: '2',
      modalTypeAfterLogin: '1',
      beforeLoginPopupTimes: null,
      beforeLoginPopupIntervalMinutes: null,
      afterLoginPopupTimes: null,
      afterLoginPopupIntervalMinutes: null,
      recipientType: '2',
      recipientDetails,
      displayEntrance: '2',
    };

    const res = await fetch(getBaseUrl() + '/message/announcement/update', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error('提交多用户消息推送失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || '提交多用户消息推送返回失败');
    }
    return json;
  }

  async function pushToBatchUsers(options = {}) {
    const title = String(options.title || '').trim();
    const content = String(options.content || '').trim();
    const userList = normalizeBatchRecipients(options.recipients || options.recipientDetails || '');
    if (userList.length === 0) {
      throw new Error('请填写至少一个接收用户名');
    }
    if (!title) {
      throw new Error('请填写多用户推送标题');
    }
    if (!content) {
      throw new Error('请填写多用户推送内容');
    }

    const recipientDetails = userList.join(',');
    const todayStr = getTodayDateString();
    const steps = [];
    const approvedMsgIds = [];

    try {
      const createRes = await createBatchUsersAnnouncementPush({
        title,
        content,
        recipientDetails,
        dateStr: todayStr,
      });
      steps.push({
        name: '创建多用户消息 (' + userList.length + '人)',
        ok: true,
        message: createRes?.msg || '成功',
      });

      const msgList = await fetchAnnouncementList();
      const unapprovedItems = msgList.filter((m) => {
        const isSameTitle = String(m?.title || '').trim() === title;
        const isUnapproved = m?.status === '待审核' || m?.status === '未审核';
        return isSameTitle && isUnapproved;
      });

      for (const msgItem of unapprovedItems) {
        await approveAnnouncementById(msgItem.id);
        approvedMsgIds.push(msgItem.id);
      }

      steps.push({
        name: '自动审核通过',
        ok: true,
        message: approvedMsgIds.length > 0 ? ('ID: ' + approvedMsgIds.join(', ')) : '已完成',
      });
      const cleanupStep = expiredCleanupStep(await deleteExpiredAnnouncements(msgList));
      if (cleanupStep) steps.push(cleanupStep);
    } catch (err) {
      steps.push({
        name: '自定义多用户推送',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    // 删除已过期消息失败不算推送失败
    const allOk = steps.every((s) => s.ok || s.name === '删除已过期消息');
    showPageToast('自定义多用户消息推送', steps, allOk);

    return {
      ok: allOk,
      title,
      userCount: userList.length,
      recipientDetails,
      approvedMsgIds,
      steps,
      message: allOk
        ? '已向 ' + userList.length + ' 人推送并审核 (' + (approvedMsgIds.join(',') || '成功') + ')'
        : (steps.find((s) => !s.ok)?.message || '推送失败'),
    };
  }

  // ==========================================
  // 12. 影视集数积分观看批量设置 (/IndonesiaVideo/video-info/list -> /IndonesiaVideo/video-info/setting/save)
  // ==========================================
  async function fetchVideoInfoListPage({ pageNumber = 1, pageSize = 10 } = {}) {
    const payload = {
      pageNumber: Number(pageNumber) || 1,
      pageSize: Number(pageSize) || 10,
      name: null,
      tabId: null,
      accessType: null,
      recommend: null,
      sourceStatus: null,
      offline: null,
      sortField: null,
    };

    const res = await fetch(getBaseUrl() + '/IndonesiaVideo/video-info/list', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error('拉取影视列表第 ' + pageNumber + ' 页失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || (json.code !== 200 && !json.success) || !json.data) {
      throw new Error(json?.msg || ('拉取影视列表第 ' + pageNumber + ' 页返回格式异常'));
    }
    return json.data;
  }

  async function saveVideoEpisodePointSettings({
    vodIds = [],
    actionMode = 'point',
    freeEpisodes = '1,2',
    episodePointPrice = 20,
  } = {}) {
    const cleanIds = (Array.isArray(vodIds) ? vodIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (cleanIds.length === 0) {
      return { ok: true, skipped: true, msg: '本页无符合条件视频' };
    }

    const isFreeAll = actionMode === 'free_all';
    const payload = isFreeAll
      ? {
          vodIds: cleanIds,
          accessType: 0,
          recommend: 0,
          recommendSort: 0,
          offline: 0,
        }
      : {
          vodIds: cleanIds,
          accessType: 2,
          recommend: 0,
          recommendSort: 0,
          offline: 0,
          episodeConfig: true,
          freeEpisodes: String(freeEpisodes || '1,2').trim(),
          episodePointPrice: Number(episodePointPrice) || 20,
          vodPointPrice: null,
        };

    const res = await fetch(getBaseUrl() + '/IndonesiaVideo/video-info/setting/save', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error('保存影视设置失败 (vodIds=' + cleanIds.join(',') + '): HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || (json.code !== 200 && !json.success)) {
      throw new Error(json?.msg || '保存影视设置返回失败');
    }
    return json;
  }

  async function processVideoPointSinglePage(options = {}) {
    const actionMode = options.actionMode === 'free_all' ? 'free_all' : 'point';
    const isFreeAll = actionMode === 'free_all';
    const pageNumber = Math.max(1, Number(options.pageNumber) || 1);
    const pageSize = Math.max(1, Number(options.pageSize) || 10);
    const minEpisodeCount =
      options.minEpisodeCount !== undefined && options.minEpisodeCount !== null
        ? Number(options.minEpisodeCount)
        : 2;
    const freeEpisodes = String(options.freeEpisodes || '1,2').trim();
    const episodePointPrice =
      options.episodePointPrice !== undefined && options.episodePointPrice !== null
        ? Number(options.episodePointPrice)
        : 20;
    const skipAlreadyConfigured = Boolean(options.skipAlreadyConfigured);

    const pageData = await fetchVideoInfoListPage({ pageNumber, pageSize });
    const list = Array.isArray(pageData.result) ? pageData.result : [];
    const total = Number(pageData.total) || 0;
    const totalPages = Number(pageData.totalPages) || Math.ceil(total / pageSize) || 1;

    const matchedOverMin = [];
    const targetVodIds = [];
    let skippedAlreadyCount = 0;

    for (const item of list) {
      const vodId = Number(item?.vodId);
      const epCount = Number(item?.episodeCount) || 0;
      if (!vodId || epCount <= minEpisodeCount) {
        continue;
      }
      matchedOverMin.push(vodId);

      if (skipAlreadyConfigured) {
        const isAlreadySame = isFreeAll
          ? Number(item?.accessType) === 0
          : Number(item?.accessType) === 2 &&
            String(item?.freeEpisodes ?? '').trim() === freeEpisodes &&
            Number(item?.episodePointPrice) === episodePointPrice;
        if (isAlreadySame) {
          skippedAlreadyCount++;
          continue;
        }
      }
      targetVodIds.push(vodId);
    }

    let saveMsg = '本页无需要提交的视频';
    if (targetVodIds.length > 0) {
      const saveRes = await saveVideoEpisodePointSettings({
        vodIds: targetVodIds,
        actionMode,
        freeEpisodes,
        episodePointPrice,
      });
      saveMsg = saveRes?.msg || '操作成功';
    }

    return {
      ok: true,
      pageNo: Number(pageData.pageNo) || pageNumber,
      pageSize,
      total,
      totalPages,
      scannedCount: list.length,
      matchedCount: matchedOverMin.length,
      updatedCount: targetVodIds.length,
      skippedAlreadyCount,
      vodIds: targetVodIds,
      saveMsg,
    };
  }

  // ==========================================
  // 13. VIP 等级奖励配置查询与修改 (/vipAward/list -> /vipAward/update)
  // ==========================================
  async function fetchVipAwardList(currency = 0) {
    const url =
      getBaseUrl() +
      '/vipAward/list?currency=' +
      encodeURIComponent(String(currency ?? 0)) +
      '&_=' +
      Date.now();
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
    });

    if (!res.ok) {
      throw new Error('获取 VIP 列表失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || '获取 VIP 列表返回异常');
    }
    const list = Array.isArray(json.data) ? json.data : [];
    return {
      ok: true,
      list,
      msg: json.msg || 'success',
    };
  }

  async function updateVipAward(payload) {
    if (!payload || !payload.vipAwardId) {
      throw new Error('缺少 vipAwardId，无法提交 VIP 修改');
    }
    const res = await fetch(getBaseUrl() + '/vipAward/update', {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        lang: 'zh-CN',
      },
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error('修改 VIP 失败: HTTP ' + res.status);
    }
    const json = await res.json();
    if (!json || json.code !== 200) {
      throw new Error(json?.msg || '修改 VIP 返回失败');
    }
    return {
      ok: true,
      code: json.code,
      msg: json.msg || 'success',
      data: json.data ?? null,
    };
  }

  window.__AUTO_SCRIPT__ = {
    version: '2.7.0',
    config: CONFIG,
    executeTask,
    runApply: (source = '手动触发') => executeTask('apply', source),
    runRestore: (source = '手动触发') => executeTask('restore', source),
    getLastActiveTime: () => window.__LAST_ACTIVE_TIME__ || Date.now(),
    keepAlivePing,
    pollRechargeAndPush,
    pushToAllNewUsers,
    pushToBatchUsers,
    processVideoPointSinglePage,
    fetchVipAwardList,
    updateVipAward,
    showPageToast,
  };
})();
`

