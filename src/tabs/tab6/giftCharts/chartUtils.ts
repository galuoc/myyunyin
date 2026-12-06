import { onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * 图表分类色，按固定顺序取（dataviz 参考调色板 8 色，相邻色色盲可分辨；第 3 个对比度偏低，图上带数值标签或悬停提示）。
 * 超过 8 个系列不要再生成新颜色
 */
export const SERIES_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'] as const

export interface ChartSeries {
  name: string
  values: number[]
  /** 固定颜色（系列可勾选时用，颜色跟着系列走，不随位置变） */
  color?: string
  /** 虚线、不画圆点（均线等辅助线） */
  dashed?: boolean
}

/** 折线图的系列：值可以是 null（那天没有数据，线断开） */
export interface LineSeries extends Omit<ChartSeries, 'values'> {
  values: (number | null)[]
}

/** 系列颜色：有固定颜色用固定的，否则按位置取 */
export const seriesColor = (s: { color?: string }, k: number) => s.color ?? SERIES_COLORS[k % SERIES_COLORS.length]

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
