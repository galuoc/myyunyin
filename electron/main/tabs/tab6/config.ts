export const TAB6_CONFIG = {
  id: 'tab6' as const,
  defaultTitle: '远程数据',
  url: 'local://remote-data-warehouse',
}

/** 单次请求超时：运营报表统计在对方电脑上可能要算几秒 */
export const TAB6_REQUEST_TIMEOUT_MS = 60_000
