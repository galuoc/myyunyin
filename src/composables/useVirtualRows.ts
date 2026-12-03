import { computed, ref, watch, type Ref } from 'vue'

/**
 * 表格按需渲染（虚拟滚动）：只渲染滚动容器可见范围内的行，上下用占位行撑出总高度
 * - 行高固定（rowHeight），单元格内容需单行不换行
 * - 用法：容器绑 ref="containerRef" 和 @scroll="onScroll"，tbody 里先放
 *   <tr :style="{ height: padTop + 'px' }" />，再 v-for visibleRows，最后放 padBottom 占位行
 * - 数据量大的表格（几百行以上）都用它，避免一次性渲染卡顿
 */
export function useVirtualRows<T>(list: Ref<T[]>, rowHeight: number, overscan = 10) {
  const containerRef = ref<HTMLElement | null>(null)
  const scrollTop = ref(0)
  const viewHeight = ref(600)

  const onScroll = (e: Event) => {
    const el = e.target as HTMLElement
    scrollTop.value = el.scrollTop
    viewHeight.value = el.clientHeight || viewHeight.value
  }

  const startIndex = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight) - overscan))
  const endIndex = computed(() =>
    Math.min(list.value.length, Math.ceil((scrollTop.value + viewHeight.value) / rowHeight) + overscan)
  )
  const visibleRows = computed(() =>
    list.value.slice(startIndex.value, endIndex.value).map((row, i) => ({ row, index: startIndex.value + i }))
  )
  const padTop = computed(() => startIndex.value * rowHeight)
  const padBottom = computed(() => Math.max(0, (list.value.length - endIndex.value) * rowHeight))

  /** 数据整体变了（重新查询 / 换筛选）回到顶部 */
  const scrollToTop = () => {
    scrollTop.value = 0
    if (containerRef.value) containerRef.value.scrollTop = 0
  }
  watch(
    () => list.value.length,
    () => {
      if (containerRef.value) viewHeight.value = containerRef.value.clientHeight || viewHeight.value
      // 数据变短时滚动位置可能超出范围
      const maxTop = Math.max(0, list.value.length * rowHeight - viewHeight.value)
      if (scrollTop.value > maxTop) scrollToTop()
    }
  )

  return { containerRef, onScroll, visibleRows, padTop, padBottom, scrollToTop }
}
