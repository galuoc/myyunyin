import { app, BrowserWindow, Menu, session } from 'electron'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import {
  PARTITION_NAME,
  setupPersistentAuthSession,
  snapshotSessionCookies,
} from './core/cookieStore'
import { ViewManager } from './core/viewManager'
import { setupAppUpdater } from './core/appUpdater'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

process.env.APP_ROOT = path.join(__dirname, '../..')

export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')
export const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

if (process.platform === 'win32' && os.release().startsWith('6.1')) {
  app.disableHardwareAcceleration()
}

if (process.platform === 'win32') {
  app.setAppUserModelId(app.getName())
}

if (!VITE_DEV_SERVER_URL && !app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

let win: BrowserWindow | null = null
let viewManager: ViewManager | null = null
const preload = path.join(__dirname, '../preload/index.mjs')
const indexHtml = path.join(RENDERER_DIST, 'index.html')

async function createWindow() {
  // 移除 Electron 默认顶部菜单栏 (View 放大/缩小/全屏、Window、Help 等默认菜单)
  Menu.setApplicationMenu(null)

  await setupPersistentAuthSession()

  const appIconPath = path.join(process.env.VITE_PUBLIC, 'icon.png')
  if (process.platform === 'darwin' && app.dock) {
    try {
      app.dock.setIcon(appIconPath)
    } catch {}
  }

  win = new BrowserWindow({
    title: '后台管理',
    width: 1280,
    height: 840,
    minWidth: 640,
    minHeight: 480,
    autoHideMenuBar: true,
    icon: appIconPath,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  viewManager = new ViewManager(win)
  setupAppUpdater(() => win)

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(indexHtml)
  }

  win.webContents.on('did-finish-load', () => {
    viewManager?.syncNavState()
    viewManager?.tab1Controller.broadcastState()
    viewManager?.tab2Controller.broadcastState()
    viewManager?.tab3Controller.broadcastState()
    viewManager?.tab4Controller.broadcastState()
    viewManager?.tab5Controller?.broadcastState()
  })
}

app.whenReady().then(createWindow)

app.on('before-quit', async () => {
  try {
    const ses = session.fromPartition(PARTITION_NAME)
    await snapshotSessionCookies(ses)
    ses.flushStorageData()
  } catch {}
})

app.on('window-all-closed', async () => {
  viewManager?.destroy()
  viewManager = null
  win = null
  try {
    const ses = session.fromPartition(PARTITION_NAME)
    await snapshotSessionCookies(ses)
    ses.flushStorageData()
  } catch {}
  if (process.platform !== 'darwin') app.quit()
})

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

app.on('activate', () => {
  const allWindows = BrowserWindow.getAllWindows()
  if (allWindows.length) {
    allWindows[0].focus()
  } else {
    createWindow()
  }
})
