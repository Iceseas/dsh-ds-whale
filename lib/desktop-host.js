/**
 * dsh-ds-whale — 桌面挂件模式（Host 侧）
 *
 * 把鲸鱼从 Harness 的页面里“请出来”：
 *   - 复用本机已缓存的 Electron 运行时（~/.dsh/electron/electron.exe，dsh-pet 用过的那份；
 *     也可以用 DSH_WHALE_ELECTRON 指向自己的 electron）。
 *   - 起一个只监听 127.0.0.1 随机端口的小服务，桌面窗口从它读余额、头像，
 *     并用一个随机路径令牌防止别的本机进程乱调。
 *   - Electron 子进程显示一个无边框、透明、置顶的小窗口；窗口里是一只可拖动的鲸鱼
 *     和它的余额小气泡。关闭桌面窗口或点“收回 Harness”后，原挂件自动回来。
 *
 * 所有状态都留在本机；不引入任何新依赖。
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.join(HERE, 'desktop-app')
const MAIN_FILE = path.join(APP_DIR, 'main.cjs')
const PAGE_FILE = path.join(APP_DIR, 'index.html')

/** 桌面窗口布局：和 desktop-app/index.html 的 CSS 保持一致 */
export const DESKTOP_LAYOUT = Object.freeze({
  pad: 10,
  gap: 10,
  bubbleWidth: 170,
  /** 再小的形象也要给气泡留够高度 */
  minHeight: 136,
  whale: 124
})

export function desktopLayout(scale) {
  const s = Math.max(0.6, Math.min(2, Number(scale) || 1))
  const px = Math.round(DESKTOP_LAYOUT.whale * s)
  const width = DESKTOP_LAYOUT.pad * 2 + DESKTOP_LAYOUT.bubbleWidth + DESKTOP_LAYOUT.gap + px
  const height = Math.round(Math.max(px + DESKTOP_LAYOUT.pad * 2, DESKTOP_LAYOUT.minHeight))
  return { scale: s, px, width, height }
}

/** 找可用的 Electron 运行时。找不到不抛错，只回报 null，让上层降级。 */
export function findElectronRuntime(dshHomeDir) {
  const exeName = process.platform === 'win32' ? 'electron.exe' : 'electron'
  const candidates = []
  if (process.platform === 'darwin') {
    const appName = process.env.DSH_WHALE_ELECTRON || ''
    if (appName) candidates.push(appName)
    candidates.push(path.join(dshHomeDir || '', 'electron', 'Electron.app', 'Contents', 'MacOS', 'Electron'))
    candidates.push(path.join(os.homedir(), '.dsh', 'electron', 'Electron.app', 'Contents', 'MacOS', 'Electron'))
  }
  if (process.env.DSH_WHALE_ELECTRON) candidates.push(process.env.DSH_WHALE_ELECTRON)
  if (dshHomeDir) candidates.push(path.join(dshHomeDir, 'electron', exeName))
  candidates.push(path.join(os.homedir(), '.dsh', 'electron', exeName))
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const st = fs.statSync(candidate)
      if (st.isFile() && st.size > 1024 * 1024) return path.resolve(candidate)
    } catch {}
  }
  return null
}

function json(res, status, body) {
  try {
    const text = JSON.stringify(body == null ? {} : body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-length': Buffer.byteLength(text)
    })
    res.end(text)
  } catch {}
}

function text(res, status, body, type) {
  try {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? '' : body), 'utf8')
    res.writeHead(status, {
      'content-type': type || 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-length': buf.length
    })
    res.end(buf)
  } catch {}
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    const max = Number(limit) > 0 ? Number(limit) : 64 * 1024
    const chunks = []
    let size = 0
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      resolve(v)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > max) {
        finish(undefined)
        try {
          req.destroy()
        } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return finish({})
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(undefined)
      }
    })
    req.on('error', () => finish(undefined))
    req.on('aborted', () => finish(undefined))
  })
}

/**
 * @param {object} opts
 * @param {object} opts.store              createStore() 的返回值（读写运行时 settings / desktopPos）
 * @param {() => object} opts.getState     返回 statePayload(ctx, store)
 * @param {() => Promise<object>} opts.refreshNow  刷新余额 / 官网用量并返回 statePayload
 * @param {(mood: string, size: number, rev: string) => ({buf: Buffer, etag: string}|null)} opts.getAvatar
 * @param {() => string} opts.dataHome     当前数据目录
 * @param {string} opts.dshHome             $DSH_HOME
 * @param {string} [opts.electronPath]      强制指定 Electron 可执行文件（测试用）
 * @param {(line: string) => void} [opts.logger]
 */
export function createDesktopManager(opts) {
  const store = opts.store
  const getState = opts.getState
  const refreshNow = opts.refreshNow
  const getAvatar = opts.getAvatar
  const dataHomeDir = typeof opts.dataHome === 'function' ? opts.dataHome : () => String(opts.dataHome || '')
  const logger = typeof opts.logger === 'function' ? opts.logger : null
  const electronPath = opts.electronPath || findElectronRuntime(opts.dshHome)
  const apiRoutes = Array.isArray(opts.routes) ? opts.routes : []
  const token = crypto.randomBytes(18).toString('hex')
  const prefix = '/' + token

  let server = null
  let serverPromise = null
  let port = 0
  let child = null
  let childPid = 0
  let disposed = false
  let expectExit = false
  let starting = null
  let readyResolve = null
  let readyAt = 0
  let autoTimer = null
  let lastError = null

  function logLine(line) {
    if (!logger) return
    try {
      logger('[dsh-ds-whale:desktop] ' + line)
    } catch {}
  }

  function appendLog(line) {
    try {
      const dir = dataHomeDir()
      if (!dir) return
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, 'dsh-ds-whale-desktop.log'), line + '\n')
    } catch {}
  }

  function publish() {
    store.state.desktop = {
      supported: !!electronPath,
      open: !!(child && childPid) && !expectExit,
      busy: !!starting,
      error: lastError || null
    }
    return store.state.desktop
  }

  function openRouter(req, res) {
    return new Promise((resolve) => {
      let url
      try {
        url = new URL(String(req.url || '/'), 'http://127.0.0.1')
      } catch {
        json(res, 400, { ok: false, error: 'bad-url' })
        return resolve()
      }

      /* 桌面窗口里挂的是同一份 WhaleDock，它调用的 /api/dsh-ds-whale/* 全部直接交给
         插件自己的路由处理器（同一套逻辑、同一份 store），不需要再写第二套接口。 */
      if (url.pathname.startsWith('/api/dsh-ds-whale/')) {
        const route = apiRoutes.find((r) => r && r.path === url.pathname)
        if (!route) {
          json(res, 404, { ok: false, error: 'not-found' })
          return resolve()
        }
        Promise.resolve()
          .then(() => route.handler(req, res))
          .catch((err) => {
            logLine('api failed: ' + url.pathname + ' ' + String((err && err.message) || err))
            try {
              if (!res.headersSent) json(res, 500, { ok: false, error: 'internal' })
              else res.end()
            } catch {}
          })
          .finally(() => resolve())
        return
      }

      if (url.pathname !== prefix && !url.pathname.startsWith(prefix + '/')) {
        text(res, 404, 'not found')
        return resolve()
      }
      const rel = url.pathname.slice(prefix.length) || '/'
      const method = String(req.method || 'GET').toUpperCase()

      const run = async () => {
        if (method === 'GET' && (rel === '/' || rel === '/index.html')) {
          let html = ''
          try {
            html = fs.readFileSync(PAGE_FILE, 'utf8')
          } catch {
            text(res, 500, 'desktop page missing')
            return
          }
          const boot = {
            version: '1.4.0'
          }
          const seedX = Number(url.searchParams.get('seedX'))
          const seedY = Number(url.searchParams.get('seedY'))
          if (Number.isFinite(seedX) && Number.isFinite(seedY) && url.searchParams.has('seedX') && url.searchParams.has('seedY')) {
            boot.seedX = seedX
            boot.seedY = seedY
          }
          const safeBoot = JSON.stringify(boot).replace(/</g, '\\u003c')
          html = html.replace('__WHALE_DESKTOP_BOOT_JSON__', () => safeBoot)
          try {
            const buf = Buffer.from(html, 'utf8')
            res.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              'content-security-policy':
                "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'none'",
              'content-length': buf.length
            })
            res.end(buf)
          } catch {}
          return
        }

        /* 桌面覆盖层用的静态资源：React 运行时（DSH 自带的那份）和同一份 Whale 客户端。 */
        if (method === 'GET' && rel === '/bootstrap.js') {
          try {
            text(res, 200, fs.readFileSync(path.join(APP_DIR, 'bootstrap.js')), 'text/javascript; charset=utf-8')
          } catch {
            text(res, 404, 'bootstrap missing')
          }
          return
        }
        if (method === 'GET' && rel === '/whale-client.js') {
          try {
            text(res, 200, fs.readFileSync(path.join(HERE, 'client.js')), 'text/javascript; charset=utf-8')
          } catch {
            text(res, 404, 'client missing')
          }
          return
        }
        if (method === 'GET' && rel.startsWith('/vendor/')) {
          const name = rel.slice('/vendor/'.length)
          if (!/^[a-zA-Z0-9_.-]+\.js$/.test(name)) {
            text(res, 404, 'not found')
            return
          }
          try {
            text(res, 200, fs.readFileSync(path.join(APP_DIR, 'vendor', name)), 'text/javascript; charset=utf-8')
          } catch {
            text(res, 404, 'vendor missing')
          }
          return
        }

        if (method === 'GET' && rel === '/state') {
          try {
            json(res, 200, getState())
          } catch (err) {
            json(res, 500, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
          }
          return
        }

        if (method === 'GET' && rel === '/avatar.png') {
          const mood = String(url.searchParams.get('mood') || 'calm')
          const size = url.searchParams.get('size') === '128' ? 128 : 512
          const rev = String(url.searchParams.get('v') || '')
          let asset = null
          try {
            asset = getAvatar(mood, size, rev)
          } catch {}
          if (!asset || !asset.buf) {
            text(res, 404, 'avatar missing')
            return
          }
          const inm = req.headers['if-none-match']
          if (inm && asset.etag && String(inm) === String(asset.etag)) {
            res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' })
            res.end()
            return
          }
          try {
            res.writeHead(200, {
              'content-type': 'image/png',
              'cache-control': 'no-cache',
              etag: asset.etag || undefined,
              'referrer-policy': 'no-referrer',
              'content-length': asset.buf.length
            })
            res.end(asset.buf)
          } catch {}
          return
        }

        if (method === 'POST' && rel === '/refresh') {
          try {
            req.resume()
            const payload = await refreshNow()
            json(res, 200, payload)
          } catch (err) {
            json(res, 500, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
          }
          return
        }

        if (method === 'POST' && rel === '/pos') {
          const body = (await readBody(req, 2048)) || {}
          const x = Number(body.x)
          const y = Number(body.y)
          if (Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 100000 && Math.abs(y) < 100000) {
            store.state.desktopPos = { x: Math.round(x), y: Math.round(y) }
            try {
              store.schedule && store.schedule()
            } catch {}
            json(res, 200, { ok: true })
          } else {
            json(res, 400, { ok: false, error: 'bad-position' })
          }
          return
        }

        if (method === 'POST' && rel === '/ready') {
          req.resume()
          readyAt = Date.now()
          if (readyResolve) {
            const resolveReady = readyResolve
            readyResolve = null
            try {
              resolveReady(true)
            } catch {}
          }
          json(res, 200, { ok: true })
          return
        }

        if (method === 'POST' && (rel === '/close' || rel === '/recall')) {
          req.resume()
          json(res, 200, { ok: true })
          setTimeout(() => {
            try {
              closeDesktop('user')
            } catch {}
          }, 60)
          return
        }

        json(res, 404, { ok: false, error: 'not-found' })
      }

      run()
        .catch((err) => {
          logLine('http handler failed: ' + String((err && err.message) || err))
          try {
            if (!res.headersSent) json(res, 500, { ok: false, error: 'internal' })
            else res.end()
          } catch {}
        })
        .finally(() => resolve())
    })
  }

  function ensureServer() {
    if (server && port) return Promise.resolve(port)
    if (serverPromise) return serverPromise
    serverPromise = new Promise((resolve, reject) => {
      let settled = false
      const s = http.createServer((req, res) => {
        openRouter(req, res).catch(() => {})
      })
      s.on('error', (err) => {
        if (settled) {
          logLine('server error after listen: ' + String((err && err.message) || err))
          return
        }
        settled = true
        serverPromise = null
        reject(err)
      })
      s.listen(0, '127.0.0.1', () => {
        if (settled) return
        settled = true
        server = s
        serverPromise = null
        try {
          port = s.address().port
        } catch {
          port = 0
        }
        try {
          s.unref && s.unref()
        } catch {}
        resolve(port)
      })
    })
    return serverPromise
  }

  function waitReady(ms) {
    if (readyAt) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (readyResolve === finish) readyResolve = null
        resolve(!!ok)
      }
      readyResolve = finish
      const timer = setTimeout(() => finish(false), Math.max(1000, Number(ms) || 15000))
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
  }

  function onChildExit(ch, code, signal) {
    if (child !== ch) return
    const expected = expectExit
    child = null
    childPid = 0
    expectExit = false
    if (readyResolve) {
      const resolveReady = readyResolve
      readyResolve = null
      try {
        resolveReady(false)
      } catch {}
    }
    appendLog(`--- exited code=${code == null ? '' : code} signal=${signal || ''} expected=${expected} ---`)
    if (!expected && !disposed) {
      /* 用户点了窗口关闭（Alt+F4 / 任务栏关闭）或子进程异常退出：回 Harness */
      try {
        if (store.state.settings.desktopMode) {
          store.state.settings.desktopMode = false
          store.schedule && store.schedule()
        }
      } catch {}
      if (code && code !== 0) lastError = 'exited:' + code
    }
    publish()
  }

  function spawnDesktop(args) {
    const dir = dataHomeDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {}
    try {
      fs.appendFileSync(path.join(dir, 'dsh-ds-whale-desktop.log'), `\n--- launch ${new Date().toISOString()} ---\n`)
    } catch {}
    const env = Object.assign({}, process.env)
    /* 宿主自己跑在 ELECTRON_RUN_AS_NODE=1 里；子进程要用完整的 Electron，必须去掉它 */
    delete env.ELECTRON_RUN_AS_NODE
    env.DSH_WHALE_DESKTOP = '1'
    const ch = spawn(electronPath, args, {
      cwd: dir || undefined,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
      detached: false
    })
    const append = (chunk) => {
      try {
        fs.appendFileSync(path.join(dir, 'dsh-ds-whale-desktop.log'), chunk)
      } catch {}
    }
    if (ch.stdout) ch.stdout.on('data', (d) => append(String(d)))
    if (ch.stderr) ch.stderr.on('data', (d) => append(String(d)))
    ch.on('error', (err) => {
      appendLog('spawn error: ' + String((err && err.message) || err))
      if (child === ch) {
        child = null
        childPid = 0
        expectExit = false
        lastError = 'spawn-failed'
        if (readyResolve) {
          const resolveReady = readyResolve
          readyResolve = null
          try {
            resolveReady(false)
          } catch {}
        }
        publish()
      }
    })
    ch.on('exit', (code, signal) => onChildExit(ch, code, signal))
    return ch
  }

  async function openDesktop(openOpts) {
    openOpts = openOpts || {}
    if (disposed) return publish()
    if (starting) return starting
    if (child && childPid) return publish()
    lastError = null
    if (!electronPath) {
      lastError = 'no-electron-runtime'
      publish()
      return store.state.desktop
    }
    if (!fs.existsSync(MAIN_FILE)) {
      lastError = 'desktop-app-missing'
      publish()
      return store.state.desktop
    }

    starting = (async () => {
      try {
        const p = await ensureServer()
        if (!p) throw new Error('server-listen-failed')
        let seedX = null
        let seedY = null
        const anchorX = Number(openOpts.anchorX)
        const anchorY = Number(openOpts.anchorY)
        if (
          Number.isFinite(anchorX) &&
          Number.isFinite(anchorY) &&
          Math.abs(anchorX) < 100000 &&
          Math.abs(anchorY) < 100000 &&
          (anchorX !== 0 || anchorY !== 0)
        ) {
          /* 第一次放桌面时，让鲸鱼出现在它在 Harness 窗口里的屏幕位置。
             之后的位置由桌面窗口自己的 localStorage（已持久化到数据目录）记住。 */
          seedX = Math.round(anchorX)
          seedY = Math.round(anchorY)
        }

        readyAt = 0
        await new Promise((r) => setTimeout(r, 30))
        if (disposed) return publish()
        const args = [
          MAIN_FILE,
          '--api-base=http://127.0.0.1:' + p + prefix,
          '--data-dir=' + dataHomeDir()
        ]
        if (seedX != null && seedY != null) args.push('--seed-x=' + seedX, '--seed-y=' + seedY)
        let ch
        try {
          ch = spawnDesktop(args)
        } catch (err) {
          lastError = 'spawn-failed'
          appendLog('spawn threw: ' + String((err && err.message) || err))
          return publish()
        }
        if (!ch || !ch.pid) {
          lastError = 'spawn-failed'
          return publish()
        }
        child = ch
        childPid = ch.pid
        publish()

        const ok = await waitReady(15000)
        if (disposed) return publish()
        if (!ok) {
          if (child === ch) {
            lastError = 'ready-timeout'
            expectExit = true
            try {
              ch.kill()
            } catch {}
          }
          publish()
          return store.state.desktop
        }
        if (child !== ch || !childPid) {
          if (!lastError) lastError = 'exited-before-ready'
          publish()
          return store.state.desktop
        }
        try {
          store.state.settings.desktopMode = true
          store.schedule && store.schedule()
        } catch {}
        lastError = null
        appendLog('desktop overlay ready')
        publish()
      } catch (err) {
        lastError = 'open-failed:' + String((err && err.message) || err).slice(0, 120)
        appendLog('open failed: ' + String((err && err.stack) || err))
      }
      return store.state.desktop || null
    })()

    publish()
    try {
      return await starting
    } finally {
      starting = null
      if (!disposed) publish()
    }
  }

  function killChildTree(ch, force) {
    if (!ch) return
    try {
      ch.kill(force ? 'SIGKILL' : 'SIGTERM')
    } catch {}
    if (!force) {
      try {
        const t = setTimeout(() => {
          try {
            if (child === ch) ch.kill('SIGKILL')
          } catch {}
        }, 1400)
        if (t && typeof t.unref === 'function') t.unref()
      } catch {}
    }
  }

  function closeDesktop(reason) {
    const user = reason !== 'keep'
    if (user) {
      try {
        store.state.settings.desktopMode = false
        store.schedule && store.schedule()
      } catch {}
    }
    lastError = null
    if (child) {
      const ch = child
      expectExit = true
      killChildTree(ch, false)
    }
    publish()
    return store.state.desktop
  }

  function autoStart() {
    if (disposed) return
    if (!store.state.settings.desktopMode) return
    if (!electronPath) {
      lastError = 'no-electron-runtime'
      try {
        store.state.settings.desktopMode = false
        store.schedule && store.schedule()
      } catch {}
      publish()
      return
    }
    if (autoTimer) clearTimeout(autoTimer)
    autoTimer = setTimeout(() => {
      autoTimer = null
      if (disposed) return
      if (!store.state.settings.desktopMode) return
      openDesktop({ auto: true }).catch(() => {})
    }, 900)
    if (autoTimer && typeof autoTimer.unref === 'function') autoTimer.unref()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (autoTimer) {
      clearTimeout(autoTimer)
      autoTimer = null
    }
    if (readyResolve) {
      const resolveReady = readyResolve
      readyResolve = null
      try {
        resolveReady(false)
      } catch {}
    }
    if (child) {
      expectExit = true
      const ch = child
      try {
        ch.kill()
      } catch {}
      try {
        const t = setTimeout(() => {
          try {
            ch.kill('SIGKILL')
          } catch {}
        }, 900)
        if (t && typeof t.unref === 'function') t.unref()
      } catch {}
    }
    if (server) {
      const s = server
      server = null
      port = 0
      try {
        s.close()
      } catch {}
      try {
        s.closeAllConnections && s.closeAllConnections()
      } catch {}
    }
    serverPromise = null
  }

  const manager = {
    electronPath,
    get port() {
      return port
    },
    get token() {
      return token
    },
    get pid() {
      return childPid
    },
    open: openDesktop,
    close: closeDesktop,
    autoStart,
    dispose,
    status: () => (store.state.desktop ? Object.assign({}, store.state.desktop) : publish()),
    publish
  }
  publish()
  return manager
}
