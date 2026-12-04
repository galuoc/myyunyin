<script setup lang="ts">
import { computed, ref } from 'vue'
import { SERIES_COLORS, niceTicks, shortNumber, useWidth, type ChartSeries } from './chartUtils'

/**
 * 分组柱状图（SVG）：每个分类一组柱，同一个纵轴；柱顶 4px 圆角，柱间 2px 空隙，
 * 柱少时直接标数值，悬停一组显示所有系列的值
 */
const props = withDefaults(
  defineProps<{
    categories: string[]
    series: ChartSeries[]
    format: (v: number) => string
    height?: number
    /** 纵轴刻度格式，默认短数字 */
    axisFormat?: (v: number) => string
  }>(),
  { height: 240 }
)

const { el, width } = useWidth()
const PAD = { top: 22, right: 12, bottom: 34, left: 52 }
const hover = ref<number | null>(null)

const layout = computed(() => {
  const w = Math.max(240, width.value)
  const h = props.height
  const plotW = w - PAD.left - PAD.right
  const plotH = h - PAD.top - PAD.bottom
  const max = Math.max(0, ...props.series.flatMap((s) => s.values))
  const ticks = niceTicks(max)
  const top = ticks[ticks.length - 1] || 1
  const n = Math.max(1, props.categories.length)
  const band = plotW / n
  const groupW = Math.min(band * 0.72, props.series.length * 34)
  const gap = 2
  const barW = Math.max(2, (groupW - gap * (props.series.length - 1)) / props.series.length)
  const y = (v: number) => PAD.top + plotH - (Math.max(0, v) / top) * plotH
  const bars = props.categories.flatMap((_, i) =>
    props.series.map((s, k) => {
      const v = s.values[i] ?? 0
      const x = PAD.left + band * i + (band - groupW) / 2 + k * (barW + gap)
      const y0 = PAD.top + plotH
      const y1 = y(v)
      const r = Math.min(4, barW / 2, Math.max(0, y0 - y1))
      // 只圆顶部两个角，底部贴着基线
      const d =
        y0 - y1 <= 0
          ? ''
          : `M${x},${y0} V${y1 + r} Q${x},${y1} ${x + r},${y1} H${x + barW - r} Q${x + barW},${y1} ${x + barW},${y1 + r} V${y0} Z`
      return { key: `${i}-${k}`, i, k, x, y1, barW, d, v }
    })
  )
  // 柱不多时每根柱标数值
  const showLabels = props.categories.length * props.series.length <= 16 && barW >= 18
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 64))))
  return { w, h, plotH, band, ticks, top, y, bars, showLabels, labelEvery }
})

const axisFmt = (v: number) => (props.axisFormat ? props.axisFormat(v) : shortNumber(v))
const tipStyle = computed(() => {
  if (hover.value === null) return {}
  const L = layout.value
  const cx = PAD.left + L.band * (hover.value + 0.5)
  const left = Math.min(Math.max(cx, 90), L.w - 90)
  return { left: `${left}px`, top: `${PAD.top}px` }
})
</script>

<template>
  <div ref="el" class="chart">
    <div v-if="series.length > 1" class="legend">
      <span v-for="(s, k) in series" :key="s.name" class="legend-item">
        <i class="swatch" :style="{ background: SERIES_COLORS[k % SERIES_COLORS.length] }"></i>{{ s.name }}
      </span>
    </div>
    <div class="plot">
      <svg :width="layout.w" :height="layout.h" role="img" @mouseleave="hover = null">
        <g class="grid">
          <template v-for="t in layout.ticks" :key="t">
            <line :x1="PAD.left" :x2="layout.w - PAD.right" :y1="layout.y(t)" :y2="layout.y(t)" :class="{ base: t === 0 }" />
            <text :x="PAD.left - 6" :y="layout.y(t) + 4" text-anchor="end">{{ axisFmt(t) }}</text>
          </template>
        </g>
        <rect
          v-if="hover !== null"
          class="hover-band"
          :x="PAD.left + layout.band * hover"
          :y="PAD.top"
          :width="layout.band"
          :height="layout.plotH"
        />
        <path v-for="b in layout.bars" :key="b.key" :d="b.d" :fill="SERIES_COLORS[b.k % SERIES_COLORS.length]" />
        <template v-if="layout.showLabels">
          <text v-for="b in layout.bars" :key="`l${b.key}`" class="val" :x="b.x + b.barW / 2" :y="b.y1 - 5" text-anchor="middle">
            {{ format(b.v) }}
          </text>
        </template>
        <g class="xaxis">
          <template v-for="(c, i) in categories" :key="c">
            <text v-if="i % layout.labelEvery === 0" :x="PAD.left + layout.band * (i + 0.5)" :y="layout.h - PAD.bottom + 16" text-anchor="middle">
              {{ c }}
            </text>
          </template>
        </g>
        <!-- 悬停区域比柱子大：整组 -->
        <rect
          v-for="(c, i) in categories"
          :key="`h${c}`"
          class="hit"
          :x="PAD.left + layout.band * i"
          :y="PAD.top"
          :width="layout.band"
          :height="layout.plotH"
          @mouseenter="hover = i"
        />
      </svg>
      <div v-if="hover !== null" class="tip" :style="tipStyle">
        <div class="tip-title">{{ categories[hover] }}</div>
        <div v-for="(s, k) in series" :key="s.name" class="tip-row">
          <i class="swatch" :style="{ background: SERIES_COLORS[k % SERIES_COLORS.length] }"></i>
          <span>{{ s.name }}</span>
          <b>{{ format(s.values[hover] ?? 0) }}</b>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./chart.css"></style>
