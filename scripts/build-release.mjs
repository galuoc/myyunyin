// 按打包类型出包（build-variants.json）：全部 / 只看 201 / 只看 106
//
// 用法：
//   node scripts/build-release.mjs --platform win --variants all,201,106 --upload
//   --platform   win（默认）/ mac
//   --variants   逗号分隔，默认 all；可选 build-variants.json 里的类型名
//   --upload     打完 Windows 包后上传到更新服务器（各类型上传到自己的通道）
//   --no-bump    不升版本号（默认先 npm version patch 一次，几个类型共用同一个版本号）
//
// 每个类型：用 VITE_BUILD_VARIANT 重新 vite build（写死能看的站点和更新通道），再用 electron-builder 打包，
// 输出到 release/<版本号>/<类型>/；appId / productName / 更新地址按类型覆盖 electron-builder.json
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const args = process.argv.slice(2)
const argValue = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def
}
const platform = argValue('--platform', 'win')
const upload = args.includes('--upload')
const bump = !args.includes('--no-bump')

const variantsCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'build-variants.json'), 'utf8'))
const variantNames = argValue('--variants', 'all')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
for (const v of variantNames) {
  if (!variantsCfg.variants?.[v]) {
    console.error(`❌ build-variants.json 里没有打包类型「${v}」，可选：${Object.keys(variantsCfg.variants || {}).join(', ')}`)
    process.exit(1)
  }
}
if (!['win', 'mac'].includes(platform)) {
  console.error('❌ --platform 只能是 win 或 mac')
  process.exit(1)
}

function run(cmd, cmdArgs, env = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}${Object.keys(env).length ? `   (${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')})` : ''}`)
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } })
  if (r.status !== 0) {
    console.error(`❌ 命令失败：${cmd} ${cmdArgs.join(' ')}`)
    process.exit(r.status || 1)
  }
}

run('npx', ['vue-tsc', '--noEmit'])
if (bump) run('npm', ['version', 'patch', '--no-git-tag-version'])
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const baseBuilder = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'))
const updateBase = String(variantsCfg.updateServerBase || '').replace(/\/+$/, '')

const { build, Platform } = await import('electron-builder')

const outputs = []
for (const name of variantNames) {
  const v = variantsCfg.variants[name]
  const feedUrl = `${updateBase}/${v.channel}/`
  console.log(`\n========== 打包类型 ${name}：站点 ${v.sites.join(' + ')}，${v.productName}，v${version}，更新通道 ${v.channel} ==========`)

  run('npx', ['vite', 'build'], { VITE_BUILD_VARIANT: name })

  const outDir = `release/${version}/${name}`
  const config = {
    ...baseBuilder,
    appId: v.appId,
    productName: v.productName,
    directories: { ...(baseBuilder.directories || {}), output: outDir },
    // 更新下载缓存目录也按类型分开，同一台电脑装了几种包时互不干扰
    publish: (baseBuilder.publish || [{ provider: 'generic' }]).map((p) => ({
      ...p,
      url: feedUrl,
      ...(name === 'all' ? {} : { updaterCacheDirName: `electron-vue-vite-updater-${name}` }),
    })),
  }
  // 配置写成文件再交给 electron-builder：直接传对象时 publish 过不了它的配置校验
  const configFile = path.join(ROOT, `release/${version}/electron-builder-${name}.json`)
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2))
  await build({
    targets: platform === 'win' ? Platform.WINDOWS.createTarget() : Platform.MAC.createTarget(),
    config: configFile,
    publish: 'never',
  })
  outputs.push({ name, channel: v.channel, outDir: path.join(ROOT, outDir) })
}

if (upload) {
  if (platform !== 'win') {
    console.warn('⚠️ 更新服务器只提供 Windows 包，Mac 包不上传')
  } else {
    for (const o of outputs) {
      run('node', ['scripts/upload-release.mjs', '--dir', o.outDir, '--channel', o.channel])
    }
  }
}

console.log('\n✅ 完成：')
for (const o of outputs) console.log(`   ${o.name.padEnd(4)} → ${path.relative(ROOT, o.outDir)}（更新通道 ${o.channel}）`)
