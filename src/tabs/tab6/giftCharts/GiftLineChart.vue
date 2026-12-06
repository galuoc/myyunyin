<script setup lang="ts">
import { computed, ref } from 'vue'
import { niceTicks, seriesColor, shortNumber, useWidth, type LineSeries } from './chartUtils'

/**
 * 折线图（SVG）：同一个纵轴的几条线，2px 线宽，点少时画 8px 圆点；
 * 悬停显示竖线 + 这一天所有系列的值；线尾直接标系列名；值为 null 的点不画，线在那里断开；
 * 点图例可以隐藏 / 显示某条线（纵轴按显示的线重新算）
 */
const props = withDefaults(
  defineProps<{
    categories: string[]
    series: LineSeries[]
    format: (v: number) => string
    height?: number
    axisFormat?: (v: number) => string
    /** 纵轴最大值（比例图固定 100% 用），不填按数据 */
    max?: number
    /** 一开始就隐藏的线（系列名），线多时只先显示几条关键的 */
    initialHidden?: string[]
  }>(),
  { height: 240 }
)

const { el, width } = useWidth()
const PAD = { top: 16, right: 76, bottom: 34, left: 52 }
const hover = ref<number | null>(null)

/** 点图例隐藏的线（按系列名）；颜色仍按原来的位置取，隐藏别的线不会变色 */
const hidden = ref<Set<string>>(new Set(props.initialHidden ?? []))
function toggleSeries(name: string) {
  const next = new Set(hidden.value)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  hidden.value = next
}
const visible = computed(() => props.series.map((s, k) => ({ s, k })).filter(({ s }) => !hidden.value.has(s.name)))

const layout = computed(() => {
  const w = Math.max(240, width.value)
  const h = props.height
  const plotW = w - PAD.left - PAD.right
  const plotH = h - PAD.top - PAD.bottom
  const dataMax = Math.max(0, ...visible.value.flatMap(({ s }) => s.values.filter((v): v is number => v !== null)))
  const ticks = niceTicks(props.max ?? dataMax)
  const top = ticks[ticks.length - 1] || 1
  const n = props.categories.length
  const x = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (plotW * i) / (n - 1))
  const y = (v: number) => PAD.top + plotH - (Math.max(0, v) / top) * plotH
  const lines = visible.value.map(({ s, k }) => ({
    k,
    name: s.name,
    color: seriesColor(s, k),
    dashed: !!s.dashed,
    d: s.values
      .map((v, i) => (v === null ? '' : `${i && s.values[i - 1] !== null ? 'L' : 'M'}${x(i)},${y(v)}`))
      .filter(Boolean)
      .join(' '),
    pts: s.values.map((v, i) => (v === null ? null : { cx: x(i), cy: y(v) })),
    endY: y(lastValue(s.values)),
  }))
  // 线尾标签避免重叠：按 y 排开，最少隔 14px
  const ends = [...lines].sort((a, b) => a.endY - b.endY)
  for (let i = 1; i < ends.length; i++) if (ends[i].endY - ends[i - 1].endY < 14) ends[i].endY = ends[i - 1].endY + 14
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 64))))
  return { w, h, plotW, plotH, ticks, x, y, lines, showDots: n <= 31, labelEvery, n }
})

/** 最后一个有值的点（线尾标签放在它的高度） */
function lastValue(values: (number | null)[]): number {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null) return values[i]!
  return 0
}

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
      <span
        v-for="(s, k) in series"
        :key="s.name"
        class="legend-item legend-toggle"
        :class="{ off: hidden.has(s.name) }"
        :title="hidden.has(s.name) ? '点击显示这条线' : '点击隐藏这条线'"
        @click="toggleSeries(s.name)"
      >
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
            <template v-for="(p, i) in l.pts" :key="i">
              <circle v-if="p" :cx="p.cx" :cy="p.cy" :r="hover === i ? 5 : 4" :fill="l.color" class="dot" />
            </template>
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
        <div v-for="{ s, k } in visible" :key="s.name" class="tip-row">
          <i class="swatch line" :class="{ dashed: s.dashed }" :style="{ '--c': seriesColor(s, k), background: s.dashed ? undefined : seriesColor(s, k) }"></i>
          <span>{{ s.name }}</span>
          <b>{{ s.values[hover] === null ? '-' : format(s.values[hover] ?? 0) }}</b>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./chart.css"></style>
<style scoped>
.legend-toggle {
  cursor: pointer;
  user-select: none;
}
.legend-toggle.off {
  color: #cbd5e1;
  text-decoration: line-through;
}
.legend-toggle.off .swatch {
  opacity: 0.3;
}
</style>
