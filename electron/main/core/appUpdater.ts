import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import electronUpdater from 'electron-updater'
import { readConfig } from './configStore'
import { BUILD_VARIANT } from '../tabs/tab1/config'

declare const __UPDATE_FEED_URL__: string | undefined

/**
 * 应用内自更新（electron-updater，generic 服务器），由右上角「UP」按钮手动触发：
 * 点击检查 → 有新版本自动下载（按钮显示进度）→ 下载完弹窗询问是否立即重启安装
 * - 更新地址默认 APP_UPDATE_DEFAULT_URL（按打包类型分通道），all 包可在 browser-config.json 的 appUpdateUrl 覆盖
 * - 更新服务器目前只提供 Windows 包（latest.yml + Setup.exe + blockmap），build:win 打包后由 scripts/upload-release.mjs 自动上传
 * - 开发模式（npm run dev）不支持
 */

/** 更新地址按打包类型走各自的通道（build-variants.json），201 / 106 包只会更新到同类型的包 */
export const APP_UPDATE_DEFAULT_URL =
  typeof __UPDATE_FEED_URL__ === 'string' && __UPDATE_FEED_URL__ ? __UPDATE_FEED_URL__ : 'http://192.168.18.69:11190/update/win/'

export interface AppUpdateState {
  status: 'idle' | 'checking' | 'downloading' | 'downloaded' | 'error'
  currentVersion: string
  newVersion: string
  percent: number
  error: string
}

const { autoUpdater } = electronUpdater

const state: AppUpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
  newVersion: '',
  percent: 0,
  error: '',
}

let started = false

export function setupAppUpdater(getWindow: () => BrowserWindow | null): void {
  // Mac 关窗后点 Dock 会重新 createWindow，事件与 IPC 只注册一次
  if (started) return
  started = true
  const emit = () => getWindow()?.webContents.send('app-update:state', { ...state })
  const setState = (patch: Partial<AppUpdateState>) => {
    Object.assign(state, patch)
    emit()
  }
  const showBox = (options: Electron.MessageBoxOptions) => {
    const win = getWindow()
    return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
  }

  const promptInstall = async () => {
    const { response } = await showBox({
      type: 'info',
      title: '更新已下载',
      message: `新版本 ${state.newVersion} 已下载完成（当前 ${state.currentVersion}）`,
      detail: '立即重启即可完成更新；选择「稍后」会在下次退出程序时自动安装。',
      buttons: ['立即重启更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) autoUpdater.quitAndInstall()
  }

  if (app.isPackaged) {
    // 手动改更新地址（browser-config.json 的 appUpdateUrl）只对 all 包生效，避免单站点包被更新成别的类型
    const custom = BUILD_VARIANT === 'all' ? String(readConfig().appUpdateUrl || '').trim() : ''
    const url = custom || APP_UPDATE_DEFAULT_URL
    // 更新服务器（Flask send_file）只支持单段 Range，差量更新要逐段请求，否则多段请求返回 416 会退回全量下载
    autoUpdater.setFeedURL({ provider: 'generic', url, useMultipleRangeRequest: false })
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true

    autoUpdater.on('update-available', (info) => {
      setState({ status: 'downloading', newVersion: info.version, percent: 0 })
    })
    autoUpdater.on('update-not-available', () => {
      setState({ status: 'idle' })
      void showBox({ type: 'info', title: '检查更新', message: `已是最新版本（${state.currentVersion}）` })
    })
    autoUpdater.on('download-progress', (p) => {
      setState({ percent: Math.floor(p.percent || 0) })
    })
    autoUpdater.on('update-downloaded', (info) => {
      setState({ status: 'downloaded', newVersion: info.version, percent: 100 })
      void promptInstall()
    })
    autoUpdater.on('error', (err) => {
      const msg = err?.message || String(err)
      // 下载中途出错时按钮回到可重试状态
      setState({ status: 'error', error: msg })
      void showBox({ type: 'error', title: '更新失败', message: '检查或下载更新失败', detail: msg })
    })
  }

  ipcMain.handle('app-update:get-state', () => ({ ...state }))
  ipcMain.handle('app-update:check', async () => {
    if (!app.isPackaged) {
      await showBox({ type: 'info', title: '检查更新', message: '开发模式不支持自动更新，请在打包后的程序里使用' })
      return { ...state }
    }
    if (state.status === 'downloaded') {
      await promptInstall()
      return { ...state }
    }
    if (state.status === 'checking' || state.status === 'downloading') return { ...state }
    setState({ status: 'checking', error: '' })
    // 失败由 'error' 事件统一处理
    autoUpdater.checkForUpdates().catch(() => { })
    return { ...state }
  })
}
