import { onBeforeUnmount, onMounted, ref } from 'vue'

/** 赠送报表图表配色：分类色按固定顺序取（已用 dataviz 校验：浅色底上色盲可分辨；第 3 个对比度偏低，图上都带数值标签） */
export const SERIES_COLORS = ['#2a78d6', '#eb6834', '#1baf7a'] as const

export interface ChartSeries {
  name: string
  values: number[]
}

/** 容器宽度（随窗口变化） */
export function useWidth() {
  const el = ref<HTMLElement | null>(null)
  const width = ref(600)
  let ro: ResizeObserver | null = null
  onMounted(() => {
    if (!el.value) return
    width.value = el.value.clientWidth || 600
    ro = new ResizeObserver(() => {
      if (el.value) width.value = el.value.clientWidth || width.value
    })
    ro.observe(el.value)
  })
  onBeforeUnmount(() => ro?.disconnect())
  return { el, width }
}

/** 0 起的整齐刻度：返回最大刻度值和刻度列表 */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const ticks: number[] = []
  for (let v = 0; v <= max + step * 0.999; v += step) ticks.push(Number(v.toFixed(10)))
  return ticks
}

/** 坐标轴上的短数字：1.2万 / 3.5亿 */
export function shortNumber(v: number): string {
  const a = Math.abs(v)
  if (a >= 1e8) return `${Number((v / 1e8).toFixed(1))}亿`
  if (a >= 1e4) return `${Number((v / 1e4).toFixed(1))}万`
  return `${Number(v.toFixed(2))}`
}
