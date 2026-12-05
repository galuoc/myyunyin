<script setup lang="ts">
import { computed, ref } from 'vue'
import { niceTicks, seriesColor, shortNumber, useWidth, type ChartSeries } from './chartUtils'

/**
 * 折线图（SVG）：同一个纵轴的几条线，2px 线宽，点少时画 8px 圆点；
 * 悬停显示竖线 + 这一天所有系列的值；线尾直接标系列名
 */
const props = withDefaults(
  defineProps<{
    categories: string[]
    series: ChartSeries[]
    format: (v: number) => string
    height?: number
    axisFormat?: (v: number) => string
    /** 纵轴最大值（比例图固定 100% 用），不填按数据 */
    max?: number
  }>(),
  { height: 240 }
)

const { el, width } = useWidth()
const PAD = { top: 16, right: 76, bottom: 34, left: 52 }
const hover = ref<number | null>(null)

const layout = computed(() => {
  const w = Math.max(240, width.value)
  const h = props.height
  const plotW = w - PAD.left - PAD.right
  const plotH = h - PAD.top - PAD.bottom
  const dataMax = Math.max(0, ...props.series.flatMap((s) => s.values))
  const ticks = niceTicks(props.max ?? dataMax)
  const top = ticks[ticks.length - 1] || 1
  const n = props.categories.length
  const x = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (plotW * i) / (n - 1))
  const y = (v: number) => PAD.top + plotH - (Math.max(0, v) / top) * plotH
  const lines = props.series.map((s, k) => ({
    k,
    name: s.name,
    color: seriesColor(s, k),
    dashed: !!s.dashed,
    d: s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join(' '),
    pts: s.values.map((v, i) => ({ cx: x(i), cy: y(v) })),
    endY: y(s.values[n - 1] ?? 0),
  }))
  // 线尾标签避免重叠：按 y 排开，最少隔 14px
  const ends = [...lines].sort((a, b) => a.endY - b.endY)
  for (let i = 1; i < ends.length; i++) if (ends[i].endY - ends[i - 1].endY < 14) ends[i].endY = ends[i - 1].endY + 14
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 64))))
  return { w, h, plotW, plotH, ticks, x, y, lines, showDots: n <= 31, labelEvery, n }
})

const axisFmt = (v: number) => (props.axisFormat ? props.axisFormat(v) : shortNumber(v))

function onMove(e: MouseEvent) {
  const L = layout.value
  if (L.n === 0) return
  const rect = (e.currentTarget as SVGElement).getBoundingClientRect()
  const px = e.clientX - rect.left
  const i = L.n <= 1 ? 0 : Math.round(((px - PAD.left) / L.plotW) * (L.n - 1))
  hover.value = Math.min(L.n - 1, Math.max(0, i))
}
const tipStyle = computed(() => {
  if (hover.value === null) return {}
  const L = layout.value
  const left = Math.min(Math.max(L.x(hover.value), 90), L.w - 90)
  return { left: `${left}px`, top: `${PAD.top}px` }
})
</script>

<template>
  <div ref="el" class="chart">
    <div v-if="series.length > 1" class="legend">
      <span v-for="(s, k) in series" :key="s.name" class="legend-item">
        <i class="swatch line" :class="{ dashed: s.dashed }" :style="{ '--c': seriesColor(s, k), background: s.dashed ? undefined : seriesColor(s, k) }"></i>{{ s.name }}
      </span>
    </div>
    <div class="plot">
      <svg :width="layout.w" :height="layout.h" role="img" @mousemove="onMove" @mouseleave="hover = null">
        <g class="grid">
          <template v-for="t in layout.ticks" :key="t">
            <line :x1="PAD.left" :x2="layout.w - PAD.right" :y1="layout.y(t)" :y2="layout.y(t)" :class="{ base: t === 0 }" />
            <text :x="PAD.left - 6" :y="layout.y(t) + 4" text-anchor="end">{{ axisFmt(t) }}</text>
          </template>
        </g>
        <line
          v-if="hover !== null"
          class="crosshair"
          :x1="layout.x(hover)"
          :x2="layout.x(hover)"
          :y1="PAD.top"
          :y2="PAD.top + layout.plotH"
        />
        <g v-for="l in layout.lines" :key="l.name">
          <path
            :d="l.d"
            fill="none"
            :stroke="l.color"
            stroke-width="2"
            stroke-linejoin="round"
            :stroke-dasharray="l.dashed ? '6 4' : undefined"
          />
          <template v-if="layout.showDots && !l.dashed">
            <circle
              v-for="(p, i) in l.pts"
              :key="i"
              :cx="p.cx"
              :cy="p.cy"
              :r="hover === i ? 5 : 4"
              :fill="l.color"
              class="dot"
            />
          </template>
          <text class="end-label" :x="layout.w - PAD.right + 8" :y="l.endY + 4">{{ l.name }}</text>
        </g>
        <g class="xaxis">
          <template v-for="(c, i) in categories" :key="c">
            <text v-if="i % layout.labelEvery === 0" :x="layout.x(i)" :y="layout.h - PAD.bottom + 16" text-anchor="middle">{{ c }}</text>
          </template>
        </g>
      </svg>
      <div v-if="hover !== null" class="tip" :style="tipStyle">
        <div class="tip-title">{{ categories[hover] }}</div>
        <div v-for="(s, k) in series" :key="s.name" class="tip-row">
          <i class="swatch line" :class="{ dashed: s.dashed }" :style="{ '--c': seriesColor(s, k), background: s.dashed ? undefined : seriesColor(s, k) }"></i>
          <span>{{ s.name }}</span>
          <b>{{ format(s.values[hover] ?? 0) }}</b>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./chart.css"></style>
