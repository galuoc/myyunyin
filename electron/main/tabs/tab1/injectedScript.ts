/**
 * 窗口 1 (201 / 106 后台管理) 专属浏览器端注入脚本
 * 严格限定仅在 201 或 106 后台域名下执行
 */
export const TAB1_INJECTED_SCRIPT = `
(function () {
  'use strict';

  const ALLOWED_ORIGINS = [
    'https://201-prod-sys-5ffg2bphnb3i0wm8.xm7hejrqef.com',
    'https://106-prod-sys-7ucxxndd6ccc4ngw.fcqzkut4gu.com',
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
    recharge: {
      id: 20,
      applyRate: '0.04',
      restoreRate: '0.02',
    },
  };

  // ==========================================
  // 2. 通用请求与工具函数
  // ==========================================
  function getApiBase() {
    return location.origin + '/';
  }

  function getBaseUrl() {
    return location.origin;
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
  // 5. 业务模块三：三方充值费率维护 (RechargeTripartite: id=20)
  // ==========================================
  async function fetchRechargeTripartiteDetail(id = CONFIG.recharge.id) {
    const response = await fetch(
      getApiBase() + 'rechargeTripartite/getById?id=' + id,
      {
        method: 'GET',
        headers: getStandardHeaders(false),
        credentials: 'include',
      }
    );

    if (!response.ok) {
      throw new Error('获取充值配置详情失败 (HTTP ' + response.status + ')');
    }
    const res = await response.json();
    if (!res || !res.data) {
      throw new Error('未获取到 id=' + id + ' 的三方充值详情数据');
    }
    return res.data;
  }

  function buildRechargeTripartitePayload(detail, targetRate) {
    return {
      id: String(detail.id),
      currency: (detail.currencyIdList || []).map(String),
      clientType: (detail.clientTypeIdList || []).map(String),
      icon: detail.icon || '',
      requireUsername: String(detail.requireUsername ?? '0'),
      comment: detail.comment || '',
      rechargeEnableStatus: String(detail.rechargeEnableStatus ?? '1'),
      rechargeFeeRate: String(detail.rechargeFeeRate ?? '0'),
      rechargeMinMoney: String(detail.rechargeMinMoney ?? '10000'),
      rechargeMaxMoney: String(detail.rechargeMaxMoney ?? '10000000'),
      rechargeGiveRate: String(targetRate),
      rechargeRecommendAmounts: detail.rechargeRecommendAmounts || '',
      rechargeFriendlyReminder: detail.rechargeFriendlyReminder || '',
      withdrawEnableStatus: String(detail.withdrawEnableStatus ?? '1'),
      withdrawFeeRate: String(detail.withdrawFeeRate ?? '0'),
      withdrawMinMoney: String(detail.withdrawMinMoney ?? '50000'),
      withdrawMaxMoney: String(detail.withdrawMaxMoney ?? '50000000'),
      withdrawRecommendAmounts: detail.withdrawRecommendAmounts || '',
      withdrawFriendlyReminder: detail.withdrawFriendlyReminder || '',
    };
  }

  async function updateRechargeGiveRate(targetRate) {
    const detail = await fetchRechargeTripartiteDetail(CONFIG.recharge.id);
    const payload = buildRechargeTripartitePayload(detail, targetRate);

    const response = await fetch(getApiBase() + 'rechargeTripartite/update', {
      method: 'POST',
      headers: getStandardHeaders(true),
      credentials: 'include',
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error('更新充值赠送比例失败 (HTTP ' + response.status + '): ' + errText);
    }
    return await response.json();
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
  async function executeTask(mode = 'apply', source = '定时任务') {
    const isApply = mode === 'apply';
    const title = isApply
      ? '【周四 00:00 修改】(' + source + ')'
      : '【周四 23:59 恢复】(' + source + ')';

    const steps = [];

    try {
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

    try {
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

    const targetRate = isApply
      ? CONFIG.recharge.applyRate
      : CONFIG.recharge.restoreRate;
    try {
      const res = await updateRechargeGiveRate(targetRate);
      steps.push({
        name: '充值比例(' + targetRate + ')',
        ok: true,
        message: res?.msg || '成功',
      });
    } catch (err) {
      steps.push({
        name: '充值比例(' + targetRate + ')',
        ok: false,
        message: err.message || '执行失败',
      });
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
    const url = getBaseUrl() + '/rechargeTripartite/getById?id=' + CONFIG.recharge.id + '&_=' + Date.now();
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
  const TARGET_WITHDRAW_STATUSES = ['支付成功', '支付失败'];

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

  async function fetchWithdrawList(pageSize = 100) {
    const url = getBaseUrl() + '/withdraw/list?offset=0&limit=' + pageSize + '&userAccount=&orderStatus=&startTime=&endTime=&timeSearchType=2&tripartiteId=&financeAuditWithdrawType=&withdrawOrderMoney=&testTierFilter=2&pageNumber=1&pageSize=' + pageSize + '&_=' + Date.now();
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
    const url = getBaseUrl() + '/message/announcement/list?title=&status=&language=&currency=&announcementType=&_=' + Date.now();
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

    const listIdSet = new Set();
    const pendingOrdersInList = [];
    for (const item of list) {
      const id = Number(item?.id) || 0;
      if (!id) continue;
      listIdSet.add(id);
      if (pendingSet.has(id)) {
        pendingOrdersInList.push(item);
      }
    }
    pendingOrdersInList.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

    for (const cachedId of Array.from(pendingSet)) {
      if (!listIdSet.has(cachedId)) {
        pendingSet.delete(cachedId);
      }
    }

    const pushedRecords = [];
    const todayStr = getTodayDateString();

    for (const order of pendingOrdersInList) {
      const orderId = Number(order.id);
      const statusText = order?.orderStatusFormatter;

      if (!TARGET_WITHDRAW_STATUSES.includes(statusText)) {
        continue;
      }

      const userAccount = String(order.userAccount || '').trim();
      if (!userAccount) {
        pendingSet.delete(orderId);
        continue;
      }

      const isSuccess = statusText === '支付成功';
      const activeTitleTpl = isSuccess ? successTitleTemplate : failTitleTemplate;
      const activeContentTpl = isSuccess ? successContentTemplate : failContentTemplate;
      const renderedTitle = renderTemplateText(activeTitleTpl, order).trim();
      const renderedContent = renderTemplateText(activeContentTpl, order).trim();

      try {
        await createAnnouncementPush({
          title: renderedTitle,
          content: renderedContent,
          userAccount,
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

        pendingSet.delete(orderId);

        pushedRecords.push({
          ok: true,
          orderId,
          userAccount,
          orderStatusFormatter: statusText,
          title: renderedTitle,
          approvedMsgIds,
        });
      } catch (err) {
        pushedRecords.push({
          ok: false,
          orderId,
          userAccount,
          orderStatusFormatter: statusText,
          title: renderedTitle,
          error: err.message || '推送或审核异常',
        });
      }
    }

    if (pushedRecords.length > 0) {
      const toastSteps = pushedRecords.map((r) => ({
        name: '#' + r.orderId + ' ' + r.userAccount + ' (' + r.orderStatusFormatter + ')',
        ok: r.ok,
        message: r.ok
          ? '已推送并审核(' + (r.approvedMsgIds.join(',') || '完成') + ')'
          : r.error || '失败',
      }));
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
      message:
        pushedRecords.length > 0
          ? '已推 ' + pushedRecords.length + ' 条 | 待推缓存: ' + remainingPendingIds.length + ' 条'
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
    } catch (err) {
      steps.push({
        name: '新用户消息推送',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    const allOk = steps.every((s) => s.ok);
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
    } catch (err) {
      steps.push({
        name: '自定义多用户推送',
        ok: false,
        message: err.message || '执行失败',
      });
    }

    const allOk = steps.every((s) => s.ok);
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

  window.__AUTO_SCRIPT__ = {
    version: '2.6.0',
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
    showPageToast,
  };
})();
`

