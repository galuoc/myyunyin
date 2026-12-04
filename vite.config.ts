import fs from 'node:fs'
import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { electronSimple } from 'vite-plugin-electron/multi-env'
import { notBundle } from 'vite-plugin-electron/plugin'

const VALID_TABS = new Set(['tab1', 'tab2', 'tab3', 'tab4', 'tab5', 'tab6', 'tab7'])

function parseHiddenTabs(raw?: string): string[] {
  if (!raw) return []
  return Array.from(
    new Set(
      raw
        .split(/[,，\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => VALID_TABS.has(s))
    )
  )
}

/**
 * 打包类型（build-variants.json）：VITE_BUILD_VARIANT = all / 201 / 106，默认 all
 * 决定程序能看哪些站点、更新走哪个通道；scripts/build-release.mjs 打包时按类型设置
 */
function loadBuildVariant(name?: string) {
  const cfg = JSON.parse(fs.readFileSync('build-variants.json', 'utf8'))
  const key = String(name || 'all').trim() || 'all'
  const v = cfg.variants?.[key]
  if (!v) throw new Error(`build-variants.json 里没有打包类型「${key}」`)
  const base = String(cfg.updateServerBase || '').replace(/\/+$/, '')
  return { key, sites: v.sites as string[], feedUrl: `${base}/${v.channel}/` }
}

// https://vitejs.dev/config/
export default defineConfig(({ command, mode }) => {
  fs.rmSync('dist-electron', { recursive: true, force: true })

  const env = loadEnv(mode, process.cwd(), '')
  const hiddenTabs = parseHiddenTabs(env.VITE_HIDDEN_TABS)
  const variant = loadBuildVariant(env.VITE_BUILD_VARIANT)
  const sharedDefine = {
    __HIDDEN_TABS__: JSON.stringify(hiddenTabs),
    __BUILD_VARIANT__: JSON.stringify(variant.key),
    __ALLOWED_SITES__: JSON.stringify(variant.sites),
    __UPDATE_FEED_URL__: JSON.stringify(variant.feedUrl),
  }

  const isServe = command === 'serve'
  const isBuild = command === 'build'
  const sourcemap = isServe || !!process.env.VSCODE_DEBUG

  return {
    define: sharedDefine,
    plugins: [
      vue(),
      electronSimple({
        main: {
          input: 'electron/main/index.ts',
          plugins: [notBundle()],
          options: {
            define: sharedDefine,
            build: {
              sourcemap,
              minify: isBuild,
              outDir: 'dist-electron/main',
            },
          },
        },
        preload: {
          input: 'electron/preload/index.ts',
          plugins: [notBundle()],
          options: {
            build: {
              sourcemap: sourcemap ? 'inline' : undefined, // #332
              minify: isBuild,
              outDir: 'dist-electron/preload',
            },
          },
        },
        // Polyfill the Electron and Node.js API for Renderer process.
        // If you want to use Node.js in Renderer process, the `nodeIntegration` needs to be enabled in the Main process.
        // See 👉 https://github.com/electron-vite/vite-plugin-electron-renderer
        // renderer: {},
      }),
    ],
    clearScreen: false,
  }
})
