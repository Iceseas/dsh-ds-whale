/**
 * 桌面覆盖层的引导脚本：
 *   1. 用 DSH 自带的 React 运行时把 lib/client.js 里同一份 WhaleDock 挂起来；
 *   2. 给鲸鱼补一个「收回 Harness」菜单入口（只在桌面覆盖层里出现）；
 *   3. 提供桌面版「小鲸鱼设置」弹层（还是同一份 SettingsSection）；
 *   4. 负责透明区域的鼠标穿透开关（光标落在鲸鱼 UI 上才接管鼠标）。
 */
(function () {
  'use strict'

  window.__DSH_WHALE_DESKTOP_STANDALONE__ = true
  var boot = window.__WHALE_DESKTOP_BOOT__ || {}
  var bridge = window.dshWhaleDesktop || {}
  var records = window.__WHALE_MODULE_RECORDS__

  function fatal(err) {
    try {
      console.error('[whale-desktop]', err)
    } catch {}
    try {
      var el = document.getElementById('fatal')
      if (el) {
        el.hidden = false
        el.textContent = '小鲸鱼桌面挂件加载失败：' + String((err && err.message) || err)
      }
    } catch {}
  }

  function bootWhale() {
    if (!records) throw new Error('module registry missing')

    /* ---------- DSH 自带的 React 运行时（与 dsh-client-ui-react 的 chunk 同格式） ---------- */
    var chunkCache = new Map()
    function loadChunk(name) {
      if (chunkCache.has(name)) return chunkCache.get(name)
      var rec = records.get(name)
      if (!rec) throw new Error('missing chunk: ' + name)
      var req = function (spec) {
        if (spec.slice(0, 2) === './') return loadChunk(spec.slice(2))
        if (spec === 'react') return loadChunk('client.react.js')
        if (spec === 'react/jsx-runtime') return loadChunk('client.react-jsx-runtime.js')
        if (spec === 'react-dom') return loadChunk('client.react-dom.js')
        if (spec === 'react-dom/client') return loadChunk('client.react-dom-client.js')
        throw new Error('unexpected require: ' + spec)
      }
      var exp = rec.factory(req)
      chunkCache.set(name, exp)
      return exp
    }
    var React = loadChunk('client.react.js')
    var ReactDOMClient = loadChunk('client.react-dom-client.js')

    /* ---------- 取同一份 WhaleDock / SettingsSection ---------- */
    var whaleRec = records.get('dsh-ds-whale')
    if (!whaleRec) throw new Error('whale client bundle missing')
    var plugin = whaleRec.factory(function (spec) {
      if (spec === 'react') return React
      throw new Error('unexpected whale require: ' + spec)
    })
    if (!plugin || typeof plugin.apply !== 'function') throw new Error('whale plugin has no apply()')

    var WhaleDock = null
    var SettingsSection = null
    var settingsOpen = false
    var settingsRoot = null
    var fakeSettingsScope = { bind: function () { return {} } }
    var fakeSettingsStore = {
      create: function () {
        return {
          openSection: function () {
            openSettings()
          }
        }
      }
    }
    var fakeCtx = {
      settingsScope: fakeSettingsScope,
      get: function (name) {
        if (name === 'slots') return fakeCtx.slots
        if (name === 'settingsScope') return fakeSettingsScope
        return undefined
      },
      slots: {
        inject: function (name, cb) {
          if (name === 'shell.overlay') {
            try {
              return cb() || function () {}
            } catch (err) {
              console.error('[whale-desktop] overlay inject failed', err)
              return function () {}
            }
          }
          return function () {}
        },
        register: function (def, comp) {
          if (def && def.name === 'shell.overlay' && comp) WhaleDock = comp
          if (def && def.name === 'settings.section' && comp) SettingsSection = comp
          return function () {}
        },
        entries: function (name) {
          if (name === 'sidebar.settings') return [{ store: fakeSettingsStore }]
          return []
        }
      },
      effect: function (fn, label) {
        try {
          var dispose = fn()
          return typeof dispose === 'function' ? dispose : function () {}
        } catch (err) {
          console.error('[whale-desktop] effect failed: ' + String(label || ''), err)
          return function () {}
        }
      }
    }

    plugin.apply(fakeCtx)
    if (!WhaleDock) throw new Error('WhaleDock component was not registered')

    /* ---------- 第一次放出来：沿用它在 Harness 里的屏幕位置 ---------- */
    try {
      if (
        typeof boot.seedX === 'number' &&
        typeof boot.seedY === 'number' &&
        !window.localStorage.getItem('dsh-ds-whale:pos')
      ) {
        window.localStorage.setItem(
          'dsh-ds-whale:pos',
          JSON.stringify({ v: 3, side: 'free', x: Math.round(boot.seedX), y: Math.round(boot.seedY) })
        )
      }
    } catch (err) {}

    /* ---------- 桌面版设置弹层（复用原版 SettingsSection） ---------- */
    function SettingsModal(props) {
      var fallback = React.createElement(
        'div',
        { style: { padding: '24px 4px', color: 'var(--whale-modal-sub, #64748b)' } },
        '当前版本没有提供设置面板。'
      )
      return React.createElement(
        'div',
        {
          className: 'whale-settings-backdrop',
          onMouseDown: function (e) {
            if (e.target === e.currentTarget) props.onClose()
          }
        },
        React.createElement(
          'div',
          { className: 'whale-settings-card', onMouseDown: function (e) { e.stopPropagation() } },
          React.createElement(
            'div',
            { className: 'whale-settings-bar' },
            React.createElement('div', { className: 'whale-settings-title' }, '小鲸鱼设置'),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'whale-settings-close',
                title: '关闭设置',
                'aria-label': '关闭设置',
                onClick: props.onClose
              },
              '✕'
            )
          ),
          React.createElement(
            'div',
            { className: 'whale-settings-body' },
            SettingsSection ? React.createElement(SettingsSection, {}) : fallback
          )
        )
      )
    }

    function openSettings() {
      if (settingsOpen) return
      var el = document.getElementById('settings-root')
      if (!el) return
      settingsOpen = true
      el.hidden = false
      document.documentElement.classList.add('whale-settings-on')
      try {
        if (bridge.setModal) bridge.setModal(true)
      } catch (err) {}
      if (!settingsRoot) settingsRoot = ReactDOMClient.createRoot(el)
      settingsRoot.render(React.createElement(SettingsModal, { onClose: closeSettings }))
    }
    function closeSettings() {
      if (!settingsOpen) return
      settingsOpen = false
      document.documentElement.classList.remove('whale-settings-on')
      try {
        if (settingsRoot) settingsRoot.render(null)
      } catch (err) {}
      var el = document.getElementById('settings-root')
      if (el) el.hidden = true
      try {
        if (bridge.setModal) bridge.setModal(false)
      } catch (err) {}
      lastInteractive = null
      if (lastMouseX >= 0) updateHit(lastMouseX, lastMouseY)
    }

    /* ---------- 透明区域鼠标穿透：命中鲸鱼 UI 才接管 ---------- */
    var lastInteractive = false
    var lastMouseX = -1
    var lastMouseY = -1
    function updateHit(x, y) {
      if (settingsOpen) return
      var el = null
      try {
        el = document.elementFromPoint(x, y)
      } catch (err) {}
      var interactive = !!(
        el &&
        el !== document.documentElement &&
        el !== document.body &&
        el.id !== 'root' &&
        !(el.closest && el.closest('#settings-root')) &&
        !(el.closest && el.closest('#fatal'))
      )
      if (interactive !== lastInteractive) {
        lastInteractive = interactive
        try {
          if (bridge.setInteractive) bridge.setInteractive(interactive)
        } catch (err) {}
      }
    }
    window.addEventListener(
      'mousemove',
      function (e) {
        lastMouseX = e.clientX
        lastMouseY = e.clientY
        updateHit(e.clientX, e.clientY)
      },
      true
    )
    window.addEventListener(
      'mouseleave',
      function () {
        if (settingsOpen) return
        if (lastInteractive) {
          lastInteractive = false
          try {
            if (bridge.setInteractive) bridge.setInteractive(false)
          } catch (err) {}
        }
      },
      true
    )
    window.addEventListener(
      'keydown',
      function (e) {
        if (e.key === 'Escape' && settingsOpen) {
          e.stopPropagation()
          closeSettings()
        }
      },
      true
    )

    /* ---------- 挂载 WhaleDock（和 Harness 里同一份组件） ---------- */
    var rootEl = document.getElementById('root')
    if (!rootEl) throw new Error('#root missing')
    var root = ReactDOMClient.createRoot(rootEl)
    root.render(React.createElement(WhaleDock))
  }

  try {
    bootWhale()
  } catch (err) {
    fatal(err)
  }
})()
