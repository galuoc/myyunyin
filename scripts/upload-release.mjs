// 打包完成后把 Windows 安装包上传到更新服务器（npm run build:win 最后一步自动执行，也可单独运行 node scripts/upload-release.mjs）
// 上传 release/<版本号>/ 下的 latest.yml、Setup.exe、Setup.exe.blockmap；服务器会核对 sha512 / 大小，最后才替换 latest.yml
// 配置（环境变量优先，其次读 .env.production / .env）：
//   UPDATE_SERVER_URL  更新服务器根地址，默认 http://192.168.18.47:8190
//   UPLOAD_TOKEN       上传密钥（与服务器启动时的 UPLOAD_TOKEN 一致）
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')

function readEnvFiles() {
  const out = {}
  for (const name of ['.env', '.env.production']) {
    const file = path.join(ROOT, name)
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m) out[m[1]] = m[2]
    }
  }
  return out
}

const env = { ...readEnvFiles(), ...process.env }
const serverUrl = String(env.UPDATE_SERVER_URL || 'http://192.168.18.47:8190').replace(/\/+$/, '')
const token = String(env.UPLOAD_TOKEN || '')
if (!token) {
  console.error('❌ 缺少 UPLOAD_TOKEN：请在 .env.production 里加 UPLOAD_TOKEN=你的密钥，或运行时设置环境变量')
  process.exit(1)
}

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const builder = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'))
const outDir = path.join(ROOT, String(builder.directories?.output || 'release/${version}').replace('${version}', version))

const latestYml = path.join(outDir, 'latest.yml')
if (!fs.existsSync(latestYml)) {
  console.error(`❌ 找不到 ${latestYml}，请先运行 npm run build:win`)
  process.exit(1)
}
// latest.yml 里 url 就是安装包文件名
const installerName = fs.readFileSync(latestYml, 'utf8').match(/^\s*-?\s*url:\s*(.+?)\s*$/m)?.[1]?.replace(/^['"]|['"]$/g, '')
if (!installerName || !fs.existsSync(path.join(outDir, installerName))) {
  console.error(`❌ latest.yml 指向的安装包 ${installerName || '(空)'} 不在 ${outDir}`)
  process.exit(1)
}

const files = [latestYml, path.join(outDir, installerName)]
const blockmap = path.join(outDir, `${installerName}.blockmap`)
if (fs.existsSync(blockmap)) files.push(blockmap)
else console.warn('⚠️ 没有 .blockmap，客户端只能全量下载更新')

const form = new FormData()
for (const f of files) {
  form.append('files', new Blob([fs.readFileSync(f)]), path.basename(f))
}

console.log(`⬆️  上传 v${version} 到 ${serverUrl} ...`)
for (const f of files) console.log(`   ${path.basename(f)}  ${(fs.statSync(f).size / 1024 / 1024).toFixed(1)} MB`)

const resp = await fetch(`${serverUrl}/api/upload`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
  body: form,
}).catch((err) => {
  console.error(`❌ 连接更新服务器失败：${err?.cause?.message || err?.message || err}`)
  process.exit(1)
})
const text = await resp.text()
if (!resp.ok) {
  console.error(`❌ 上传失败 HTTP ${resp.status}：${text.slice(0, 500)}`)
  process.exit(1)
}
console.log(`✅ 上传完成：${text.slice(0, 500)}`)
