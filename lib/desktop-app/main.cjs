/**
 * dsh-ds-whale 桌面挂件 —— Electron 主进程（独立子进程）
 *
 * 做法：整张桌面（primary display 的工作区）铺一层透明、置顶、默认鼠标穿透的覆盖层，
 * 里面挂的是和 Harness 里完全相同的那份 WhaleDock（React 客户端），所以功能天然一致。
 *   1. 默认 setIgnoreMouseEvents(true, { forward: true })：透明区域点得到桌面/其它窗口；
 *      页面监听转发的 mousemove，光标一旦落到鲸鱼/气泡/面板上就通过 IPC 把鼠标收回来。
 *   2. 鲸鱼自己的拖动、位置存档、右键菜单、详情面板、天气、设置全由同一份 WhaleDock 完成。
 *   3. 页面用到的 localStorage（位置/大小/折叠状态）会经同步到数据目录下的 JSON，重启不丢。
 *   4. 设置面板打开时，整个窗口临时接管鼠标（主进程 whale-modal）。
 */
'use strict'

const { app, BrowserWindow, ipcMain, screen, shell } = require('electron')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const argv = {}
for (const raw of process.argv.slice(1)) {
  if (!raw.startsWith('--')) continue
  const eq = raw.indexOf('=')
  if (eq < 3) continue
  argv[raw.slice(2, eq)] = raw.slice(eq + 1)
}

const apiBase = String(argv['api-base'] || '').replace(/\/+$/, '')
const dataDir = String(argv['data-dir'] || '')
const preloadPath = path.join(__dirname, 'preload.cjs')
const seedX = argv['seed-x'] !== undefined ? Number(argv['seed-x']) : NaN
const seedY = argv['seed-y'] !== undefined ? Number(argv['seed-y']) : NaN

function log(line) {
  try {
    console.log('[whale-desktop ' + new Date().toISOString() + '] ' + line)
  } catch {}
}

if (!apiBase) {
  log('missing --api-base')
  app.exit(2)
}

/* 自己的 Chromium 数据目录，不碰 DSH / dsh-pet 的缓存 */
try {
  const profileDir = path.join(dataDir || app.getPath('temp'), 'dsh-ds-whale-desktop-profile')
  fs.mkdirSync(profileDir, { recursive: true })
  app.setName('dsh-ds-whale-desktop')
  app.setPath('userData', profileDir)
} catch (err) {
  log('setPath failed: ' + String((err && err.message) || err))
}
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

let win = null
let modalOpen = false
let pointerInteractive = false

/* ---------------- 鲸鱼 localStorage 的持久化 ----------------
   每一轮覆盖层服务的端口都不同，localStorage 的 origin 会跟着端口变；
   所以页面里把 dsh-ds-whale* 的键同步到这里，下次开窗再灌回浏览器。 */
const kvFile = path.join(dataDir || app.getPath('temp'), 'dsh-ds-whale-desktop-state.json')
let kv = {}
try {
  const parsed = JSON.parse(fs.readFileSync(kvFile, 'utf8'))
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of Object.keys(parsed)) {
      if (key.indexOf('dsh-ds-whale') === 0 && typeof parsed[key] === 'string') kv[key] = parsed[key]
    }
  }
} catch {}
let kvTimer = null
function flushKv() {
  if (kvTimer) {
    clearTimeout(kvTimer)
    kvTimer = null
  }
  try {
    if (!dataDir) return
    fs.mkdirSync(dataDir, { recursive: true })
    const tmp = kvFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(kv), 'utf8')
    fs.renameSync(tmp, kvFile)
  } catch {}
}
function scheduleKv() {
  if (kvTimer) return
  kvTimer = setTimeout(() => {
    kvTimer = null
    flushKv()
  }, 120)
}

ipcMain.on('whale-kv-all', (event) => {
  try {
    event.returnValue = Object.assign({}, kv)
  } catch {
    event.returnValue = {}
  }
})
ipcMain.on('whale-kv-set', (_event, payload) => {
  const key = String((payload && payload.key) || '')
  if (key.indexOf('dsh-ds-whale') !== 0) return
  kv[key] = String(payload.value == null ? '' : payload.value)
  scheduleKv()
})
ipcMain.on('whale-kv-delete', (_event, key) => {
  const k = String(key || '')
  if (k.indexOf('dsh-ds-whale') !== 0) return
  if (Object.prototype.hasOwnProperty.call(kv, k)) {
    delete kv[k]
    scheduleKv()
  }
})
ipcMain.on('whale-kv-clear', () => {
  kv = {}
  scheduleKv()
})

/* ---------------- 鼠标穿透 / 弹层 / 收回 ---------------- */
function applyMouseIgnore() {
  if (!win || win.isDestroyed()) return
  try {
    win.setIgnoreMouseEvents(!modalOpen && !pointerInteractive, { forward: true })
  } catch {}
}

ipcMain.on('whale-mouse', (_event, interactive) => {
  pointerInteractive = !!interactive
  if (!modalOpen) applyMouseIgnore()
})
ipcMain.on('whale-modal', (_event, open) => {
  modalOpen = !!open
  applyMouseIgnore()
  if (modalOpen && win && !win.isDestroyed()) {
    try {
      win.focus()
    } catch {}
  }
})

function postJson(pathname, body) {
  try {
    const target = new URL(apiBase + pathname)
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') return
    const payload = Buffer.from(JSON.stringify(body == null ? {} : body), 'utf8')
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length
        }
      },
      (res) => {
        try {
          res.resume()
        } catch {}
      }
    )
    req.on('error', () => {})
    req.setTimeout(1800, () => {
      try {
        req.destroy()
      } catch {}
    })
    req.end(payload)
  } catch {}
}

ipcMain.on('whale-recall', () => {
  postJson('/close', {})
  setTimeout(() => {
    try {
      app.quit()
    } catch {}
  }, 320)
})

function showOverlay() {
  if (!win || win.isDestroyed()) return
  try {
    win.showInactive()
  } catch {
    try {
      win.show()
    } catch {}
  }
  try {
    win.setAlwaysOnTop(true, 'screen-saver')
  } catch {}
  applyMouseIgnore()
}

async function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea
  log('overlay workArea ' + JSON.stringify(wa))
  win = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    title: '小鲸鱼桌面挂件',
    icon: path.join(__dirname, '..', '..', 'assets', 'whale-128.png'),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  })
  try {
    win.setAlwaysOnTop(true, 'screen-saver')
  } catch {}
  try {
    win.setMenuBarVisibility(false)
  } catch {}
  win.setIgnoreMouseEvents(true, { forward: true })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(String(url || ''))) {
      try {
        shell.openExternal(String(url))
      } catch {}
    }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!String(url || '').startsWith(apiBase)) {
      try {
        event.preventDefault()
      } catch {}
      if (/^https?:\/\//i.test(String(url || ''))) {
        try {
          shell.openExternal(String(url))
        } catch {}
      }
    }
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    log('renderer gone: ' + (details && details.reason))
    try {
      app.quit()
    } catch {}
  })
  win.webContents.on('did-fail-load', (_event, code, desc, url) => {
    log('load failed ' + code + ' ' + desc + ' ' + url)
  })
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    log('preload error in ' + preloadPath + ': ' + String((error && error.stack) || error))
  })
  win.webContents.on('console-message', (event, levelOrDetails, message, line, sourceId) => {
    var detail = levelOrDetails
    var lvl = levelOrDetails
    var msg = message
    if (detail && typeof detail === 'object') {
      lvl = detail.level
      msg = detail.message
    }
    if (lvl === 2 || lvl === 3 || lvl === 'warning' || lvl === 'error') {
      log('page console [' + String(lvl) + '] ' + String(msg == null ? '' : msg).slice(0, 800))
    }
  })
  win.webContents.on('did-finish-load', () => {
    postJson('/ready', { pid: process.pid, width: wa.width, height: wa.height })
    /* 极少数情况下 transparent window 的 ready-to-show 不触发；这里兜底显示 */
    setTimeout(() => {
      if (!win || win.isDestroyed()) return
      if (!win.isVisible()) showOverlay()
      else applyMouseIgnore()
    }, 700)
  })
  win.once('ready-to-show', () => {
    showOverlay()
  })
  win.on('closed', () => {
    win = null
    flushKv()
    try {
      app.quit()
    } catch {}
  })

  let url = apiBase + '/'
  if (Number.isFinite(seedX) && Number.isFinite(seedY)) {
    /* 宿主给的锚点是屏幕坐标（CSS/DIP）；覆盖层从工作区左上角开始，换算成页面内坐标 */
    const localX = Math.round(seedX - wa.x)
    const localY = Math.round(seedY - wa.y)
    url += '?seedX=' + encodeURIComponent(localX) + '&seedY=' + encodeURIComponent(localY)
  }
  try {
    await win.loadURL(url)
  } catch (err) {
    log('loadURL failed: ' + String((err && err.message) || err))
    try {
      app.quit()
    } catch {}
  }
}

app.on('window-all-closed', () => {
  try {
    app.quit()
  } catch {}
})
app.on('before-quit', () => {
  flushKv()
})
process.on('uncaughtException', (err) => {
  log('uncaughtException: ' + String((err && err.stack) || err))
})
process.on('unhandledRejection', (err) => {
  log('unhandledRejection: ' + String((err && err.stack) || err))
})

app.whenReady().then(createWindow).catch((err) => {
  log('whenReady failed: ' + String((err && err.stack) || err))
  try {
    app.quit()
  } catch {}
})
