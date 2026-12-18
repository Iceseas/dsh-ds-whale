/**
 * dsh-ds-whale — DeepSeek 专用小鲸鱼挂件（Client 侧）
 * 挂在 shell.overlay 浮动层：右下角常驻小鲸鱼 + 可展开面板。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ds-whale',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    const API = '/api/dsh-ds-whale'
    const POS_KEY = 'dsh-ds-whale:pos'
    /** 位置存档版本：v2 = { side, dx, ry }「贴哪一边 + 距那条边多远」；v1 是 { rx, ry }「距右边多远」 */
    const POS_VER = 3
    const SIZE_KEY = 'dsh-ds-whale:size'
    const SEEN_KEY = 'dsh-ds-whale:lastTurn'
    /** 已经提示过的新版号：同一个版本只弹一次 */
    const UPDATE_SEEN_KEY = 'dsh-ds-whale:update-seen'
    /** 侧边隐藏：收起后贴在右边缘；收起状态与窄条纵向位置单独存档 */
    const COLLAPSE_KEY = 'dsh-ds-whale:collapsed'
    const RAIL_KEY = 'dsh-ds-whale:railY'
    const WHALE_PX = 124
    /** 六种立绘场景：calm 是待机主形象，其余五个是表情 */
    const AVATAR_MOODS = ['calm', 'angry', 'blush', 'panic', 'greet', 'think']
    /**
     * 立绘 URL：rev 来自 /state 的 avatars，上传/恢复默认后 rev 变，URL 跟着变，
     * 浏览器图片缓存自然失效（不用重启、不用按 Ctrl+F5）。
     */
    function avatarUrl(size, mood, rev) {
      /* 默认图也用独立的 v=d1：宿主只发包内 assets。
         以前默认用 v=0，页面先于 /state 渲染时会把当时的自定义图缓存到 v=0 上，
         恢复默认后浏览器仍拿旧图 —— d1 就是给默认形象换的新缓存键。 */
      let url = API + '/avatar.png?size=' + size + '&v=' + encodeURIComponent(rev || 'd1')
      if (mood && mood !== 'calm') url += '&mood=' + encodeURIComponent(mood)
      return url
    }
    const HIT_MS = 1500
    /** 戳击台词气泡与气鼓鼓立绘共用的时长：两者同进同出，气泡一收就直接回待机，中间不串别的表情。
        4.2s 太长（用户反馈「持续好久」），收短到 2.5s：够读完一句短台词，又不至于一直气鼓鼓 */
    const POKE_MOOD_MS = 1500
    const BUILD = 'v1.4.0'
    /** 常驻余额气泡：10 秒没有任何互动就自动收起；再碰鲸鱼/气泡会重新出现 */
    const FIELD_IDLE_MS = 10000
    /** 桌面覆盖层里挂的是同一份 WhaleDock：菜单里把「放到桌面」换成「收回 Harness」 */
    const IS_DESKTOP_STANDALONE =
      typeof window !== 'undefined' && !!window.__DSH_WHALE_DESKTOP_STANDALONE__
    /** 点鲸鱼刷新的最小间隔兜底（设置里的 clickCooldownMs 优先） */
    const CLICK_COOLDOWN_MS = 6000
    /** 刷新动效的最短展示时间：请求再快也让用户看见「正在刷新」 */
    const REFRESH_MIN_MS = 620
    /** 开机问候延迟：等首帧布局稳定再冒泡 */
    const GREET_DELAY_MS = 700
    /** 右键菜单宽度 */
    const MENU_W = 214
    /** 右键菜单整体高度上限（5 项 + 底部提示），用来把菜单收回窗口内 */
const MENU_H = 360
    /** 账号服务没给链接时的兜底充值页 */
    const TOPUP_FALLBACK = 'https://platform.deepseek.com/top_up'
    /** 窗口顶部安全区：和官方浮层（dockkit）同一套口径 —— 标题栏高度 + 20px */
    const TOP_GAP = 20

    /* 桌面端窗口是「内容延伸到标题栏下面」的类型（— □ ✕ 浮在画面上），
       webview 视口把标题栏那一截也算进 innerHeight，于是拖到最上面时
       鲸鱼的头会钻到标题栏底下被盖住。DSH 自己在 <html> 上挂了
       data-windows-titlebar + --dsh-windows-titlebar-height（当前 40px），
       全屏时再加 data-fullscreen；读它比猜稳，env() 只作变量尚未就绪时的兜底。 */
    function titlebarInset() {
      let h = 0
      try {
        const html = document.documentElement
        if (html && html.hasAttribute('data-windows-titlebar') && !html.hasAttribute('data-fullscreen')) {
          const css = getComputedStyle(html).getPropertyValue('--dsh-windows-titlebar-height')
          const n = Number.parseFloat(css)
          if (Number.isFinite(n) && n > 0) return n
          const probe = document.createElement('div')
          probe.setAttribute('aria-hidden', 'true')
          probe.style.cssText =
            'position:fixed;left:-9999px;top:0;width:1px;height:env(titlebar-area-height,0px);' +
            'pointer-events:none;visibility:hidden'
          document.body.appendChild(probe)
          h = Math.round(probe.getBoundingClientRect().height) || 0
          probe.remove()
        }
      } catch {}
      return Math.max(0, h)
    }

    /* ---------------- 位置存档 / 视口订阅 ----------------
       0.9.10 起位置按「贴在哪个边 + 距该边多远」存（side + dx + ry）：
       窗口拉大时贴左的鲸鱼继续贴左，不再因为「距右距离」这个绝对值不变而漂到中间。
       v1 的旧存档 { rx, ry } 会按当前视口搬一次（当时靠左的就搬成贴左），位置基本不跳。 */
    function readDockPos() {
      try {
        const raw = window.localStorage.getItem(POS_KEY)
        if (raw) {
          const p = JSON.parse(raw)
          /* v3：自由摆放（side=free + x/y）；v2/v1 老档按原逻辑回退 */
          if (p && p.v === POS_VER && p.side === 'free' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
            return { side: 'free', x: p.x, y: p.y }
          }
          if (
            p &&
            (p.v === POS_VER || p.v === 2) &&
            (p.side === 'left' || p.side === 'right') &&
            Number.isFinite(p.dx) &&
            Number.isFinite(p.ry)
          ) {
            return { side: p.side, dx: p.dx, ry: p.ry }
          }
          if (p && Number.isFinite(p.rx) && Number.isFinite(p.ry)) {
            /* v1 只有「距右边多远」。先原样按贴右还原（视觉和旧版一致），
               等视口量准了再由组件按几何位置决定该贴哪一边，并写回 v2 */
            return { side: 'right', dx: p.rx, ry: p.ry, legacy: true }
          }
        }
      } catch {}
      return { side: 'right', dx: 22, ry: 20 }
    }

    function writeDockPos(p) {
      if (!p) return
      try {
        window.localStorage.setItem(
          POS_KEY,
          JSON.stringify(
            p.side === 'free'
              ? {
                  v: POS_VER,
                  side: 'free',
                  x: Math.round(p.x * 10) / 10,
                  y: Math.round(p.y * 10) / 10
                }
              : {
                  v: POS_VER,
                  side: p.side === 'left' ? 'left' : 'right',
                  dx: Math.round(p.dx * 10) / 10,
                  ry: Math.round(p.ry * 10) / 10
                }
          )
        )
      } catch {}
    }

    function readCollapsed() {
      try {
        return window.localStorage.getItem(COLLAPSE_KEY) === '1'
      } catch {}
      return false
    }

    function writeCollapsed(on) {
      try {
        window.localStorage.setItem(COLLAPSE_KEY, on ? '1' : '0')
      } catch {}
    }

    function readRail() {
      try {
        const raw = window.localStorage.getItem(RAIL_KEY)
        if (raw && raw.charAt(0) === '{') {
          const p = JSON.parse(raw)
          const edge = ['left', 'right', 'top', 'bottom'].indexOf(p && p.edge) >= 0 ? p.edge : 'right'
          const pos = Number(p && p.pos)
          return { edge, pos: Number.isFinite(pos) ? pos : null }
        }
        if (raw != null && raw !== '') {
          const n = Number(raw)
          if (Number.isFinite(n)) return { edge: 'right', pos: n }
        }
      } catch {}
      return { edge: 'right', pos: null }
    }

    function writeRail(r) {
      try {
        window.localStorage.setItem(
          RAIL_KEY,
          JSON.stringify({ edge: r.edge, pos: Math.round(Number(r.pos) || 0) })
        )
      } catch {}
    }

    function readViewport() {
      return {
        vw: Math.max(0, Math.round(window.innerWidth || 0)),
        vh: Math.max(0, Math.round(window.innerHeight || 0)),
        tb: titlebarInset()
      }
    }

    /* 视口尺寸 + 标题栏高度一起订阅：窗口恢复尺寸（Electron 常在首帧之后才把真实大小给 webview）、
       改缩放、切全屏、标题栏样式迟到，任何一种都要重算位置，否则鲸鱼会停在窗外/标题栏底下 */
    function useViewport() {
      const [vp, setVp] = useState(readViewport)
      useEffect(() => {
        let raf = 0
        const apply = () => {
          raf = 0
          const next = readViewport()
          setVp((prev) => (prev.vw === next.vw && prev.vh === next.vh && prev.tb === next.tb ? prev : next))
        }
        const sync = () => {
          if (raf) return
          if (typeof window.requestAnimationFrame === 'function') raf = window.requestAnimationFrame(apply)
          else apply()
        }
        /* 窗口恢复尺寸可能晚于首帧，且个别窗口管理器不发 resize：开头几拍主动补测几次 */
        const timers = [60, 180, 400, 900, 1800].map((ms) => window.setTimeout(apply, ms))
        window.addEventListener('resize', sync)
        window.addEventListener('orientationchange', sync)
        window.addEventListener('focus', sync)
        document.addEventListener('visibilitychange', sync)
        const vv = window.visualViewport
        if (vv && typeof vv.addEventListener === 'function') vv.addEventListener('resize', sync)
        let ro = null
        try {
          if (typeof ResizeObserver === 'function') {
            ro = new ResizeObserver(sync)
            ro.observe(document.documentElement)
          }
        } catch {}
        return () => {
          timers.forEach((t) => window.clearTimeout(t))
          if (raf && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(raf)
          window.removeEventListener('resize', sync)
          window.removeEventListener('orientationchange', sync)
          window.removeEventListener('focus', sync)
          document.removeEventListener('visibilitychange', sync)
          if (vv && typeof vv.removeEventListener === 'function') vv.removeEventListener('resize', sync)
          if (ro) {
            try {
              ro.disconnect()
            } catch {}
          }
        }
      }, [])
      return vp
    }

    /* ---------------- 语言（中英双语，默认跟随系统） ---------------- */

    let LANG = 'zh'

    /** 中文原文 → English；键就是代码里写的中文，改成英文只查这张表 */
    const EN = {
      " / 出 ": " / out ",
      " / 预算 ¥": " / budget ¥",
      " · 今日 ¥": " · today ¥",
      " · 今日已用取官网用量接口（唯一权威口径），本机 token 估算只作对照": " · today's spend comes from the official usage API (the only authoritative source); local token estimates are for reference only",
      " · 起始余额 ¥": " · base balance ¥",
      " · 入 ": " · in ",
      " · 数据只存在本机": " · data stays on this machine",
      " · 与本机估算偏差 ": " · vs local estimate ±",
      " · 预警线 ¥": " · alert line ¥",
      " · 预算 ¥": " · budget ¥",
      " 本机估算": " local estimate",
      " 出 ": " out ",
      " 次请求 · ": " requests · ",
      " 观测消费": " observed spend",
      " 花出去啦，钱包还没皱眉。": " spent. The wallet did not even flinch.",
      " 啦，": " at, ",
      " 了，我记账记到手软。": ", my paws hurt from bookkeeping.",
      " 了……": " left…",
      " 轮": " rounds",
      " 轮记账": " rounds logged",
      " 秒": "s",
      " 哦……这话不便宜，但是值得。": "… not cheap, but worth it.",
      " 全花在这轮上了，我尾巴都竖起来了。": " all in one single round. Even my tail stood up.",
      " 呀，安心聊。": ". Chat away, no worries.",
      "！钱包在发抖，咱悠着点好不好。": "! My wallet is shaking. Easy there, okay?",
      "（待核对余额调整）": " (pending balance adjustment)",
      "（每 4 秒自动重试）": " (retrying every 4s)",
      "（自动重试中，": " (retrying; ",
      "，半根冰棍的钱，我替你记住了。": " — half an ice pop. Filed away.",
      "，比一粒气泡还轻，我都懒得记账。": " — lighter than a bubble, barely worth logging.",
      "，不多不少，正好一口气泡。": ", exactly one bubble of air.",
      "，超过预算 ¥": ", over the ¥",
      "，明天再战？": " budget. Again tomorrow?",
      "，我先替你把账记明白。": ". I will keep the books straight for you.",
      "，我有点心疼了哦。": "… a little sting, honestly.",
      "，我在心里数了三遍。": " — I counted it three times in my head.",
      "[dsh-ds-whale] settings section 注册失败：": "[dsh-ds-whale] failed to register the settings section: ",
      "……嗯，基本等于没花。": "… basically nothing spent.",
      "DeepSeek 小鲸鱼": "DeepSeek whale",
      "DeepSeek 小鲸鱼（慌张）": "DeepSeek whale (panicking)",
      "DeepSeek 小鲸鱼（脸红说话）": "DeepSeek whale (blushing, talking)",
      "DeepSeek 小鲸鱼（气鼓鼓）": "DeepSeek whale (pouting)",
      "DeepSeek 余额": "DeepSeek balance",
      "DeepSeek 余额 ¥": "DeepSeek balance ¥",
      "DeepSeek 账本": "DeepSeek ledger",
      "按模型名 / 日期搜索": "Search by model / date",
      "按页面中线判断，左半边贴左、右半边贴右": "Judged by the page midline: the left half docks left, the right half docks right",
      "版本 ": "version ",
      "保存失败：": "Save failed: ",
      "本机估算": "Local estimate",
      "本轮消耗": "This round",
      "本轮小结": "This turn",
      "比如：小蓝": "e.g. Whale",
      "播报里会这样喊你，留空就不喊名字（最多 16 字）": "How the widget addresses you in voice lines. Leave empty for no name (max 16 chars)",
      "常驻气泡参数": "Always-on bubble fields",
      "充值 ¥": "Top-up ¥",
      "充值后重置基线，避免被算成消费": "Reset the baseline after a top-up so it is not counted as spend",
      "出": "out",
      "当前余额 ¥": "Balance ¥",
      "低于这个数会换成慌张表情并提醒充值；0 = 关闭": "Below this the whale switches to a panicking face and reminds you to top up; 0 = off",
      "对账：官网用量页 ↗": "Reconcile on the official usage page ↗",
      "5 折": "50% off",
      "全价": "full price",
      "高峰": "peak",
      "空闲": "off-peak",
      "距": "to ",
      "工作日": "weekday",
      "周末": "weekend",
      "工作日 09:00–12:00、14:00–18:00 为高峰（全价），其余时段与周末为空闲（5 折）":
        "Weekdays 09:00–12:00 and 14:00–18:00 are peak (full price); other hours and weekends are off-peak (50% off).",
      "工作日 09:00–12:00 · 14:00–18:00 全价，其余时段和周末 5 折":
        "Weekdays 09:00–12:00 & 14:00–18:00 full price; other hours and weekends 50% off",
      "下一段": "next",
      "峰谷": "Peak",
      "峰谷倒计时": "Peak/off-peak clock",
      "刚花了 ": "just spent ",
      "刚这轮 ": "that round: ",
      "高峰期": "peak",
      "关闭": "Close",
      "官网": "official",
      "官网：": "Official: ",
      "官网接口未通，暂用余额下降口径": "Official API unreachable — falling back to balance drop",
      "官网口径": "official",
      "官网用量页 ↗": "Official usage page ↗",
      "还原": "Reset",
      "核对": "Check",
      "记录": "Records",
      "加载中…": "Loading…",
      "价": " pricing",
      "价：缓存": " pricing · cache ",
      "今日": "Today",
      "今日 ¥": "today ¥",
      "今日消费超过它时提醒一次；0 = 不限": "Warn once when today's spend exceeds it; 0 = no limit",
      "今日已用": "Spent today",
      "今日有充值记录 ¥": "Top-up recorded today ¥",
      "今日预算（元）": "Daily budget (CNY)",
      "月度预算（元）": "Monthly budget (CNY)",
      "本月": "This month",
      "本月预算": "Monthly budget",
      "本月账本口径": "this month (ledger)",
      "账本与备份": "Ledger & backup",
      "导出 CSV": "Export CSV",
      "导出 JSON": "Export JSON",
      "导入 JSON": "Import JSON",
      "恢复上一份备份": "Restore latest backup",
      "账本正常": "ledger OK",
      "本对话": "This chat",
      "预计": "Projected",
      "余额还能用 ": "balance lasts ",
      " 天": " days",
      "本月预计 ¥": "projected this month ¥",
      "今日小时花费": "Hourly spend today",
      "余额口径多花 ¥": "balance says ¥",
      "，可能是别的客户端在用同一个 key": " more was spent — maybe another client uses the same key",
      " 轮": " turns",
      "夜间免打扰": "Quiet hours",
      "桌面通知": "Desktop notifications",
      "余额预警": "Balance alert",
      "减少动效": "Reduce motion",
      "关掉挂件 / 气泡 / 面板的动画与过渡，晕动症友好": "Disable widget, bubble and panel animations (motion-sensitivity friendly)",
      "复制更新命令": "Copy update command",
      "外观": "Look",
      "提醒": "Alerts",
      "数据": "Data",
      "已发送系统通知": "Desktop notification sent",
      "通知设置": "Notification settings",
      "Windows 通知被系统关闭了：打开「设置 → 系统 → 通知」把通知打开": "Windows notifications are turned off: open Settings → System → Notifications and enable them",
      "发送失败：": "Send failed: ",
      "靠近边缘自动贴边": "Snap near edges",
      "离左/右边 64px 内松手才吸附；其他地方原样留在空白处，小屏也能自由摆": "Snap only when released within 64px of a side; otherwise stay where dropped (works on small screens too)",
      "自定义价表": "Custom price table",
      "保存价表": "Save price table",
      "清空（用内置）": "Clear (built-in)",
      "内置价表": "built-in rates",
      "JSON 无效，仍用内置价表": "invalid JSON — falling back to built-in rates",
      "自定义生效：": "custom active: ",
      "通知测试": "Notification test",
      "看到这条说明系统通知已经打通": "If you can see this, desktop notifications work",
      "已发送测试通知": "Test notification sent",
      "测试": "Test",
      "估算": "estimated",
      "预算超支": "Over budget",
      "可用余额 ¥": "available ¥",
      "，低于预警线 ¥": ", below the ¥",
      "本月累计超过它时提示一次；0 = 不限": "Alert once when this month's spend passes it; 0 = unlimited",
      "这段时间不响提示音、不弹每轮播报；两格都留空 = 关闭。试听不受影响": "No sounds or turn bubbles during this window; leave both empty to disable. Preview still plays",
      "余额跌破预警线 / 超预算时发系统通知；首次开启会请求浏览器权限": "Desktop notification when balance drops below the alert line or the daily budget is exceeded; the browser asks for permission the first time",
      "今天已经花了 ¥": "we already spent ¥",
      "近 7 天": "Last 7 days",
      "近7天": "7d",
      "就 ": "only ",
      "看用量": "View usage",
      "可用余额": "Available balance",
      "空闲价是高峰价的一半，倒计时告诉你下一次切换还有多久": "Off-peak costs half of peak; the countdown shows when the next switch happens",
      "空闲期": "off-peak",
      "累计充值": "Total top-ups",
      "立即刷新余额": "Refresh balance now",
      "轮次": "Rounds",
      "每轮播报和告警时轻轻响一声": "A soft chime on every voice line and alert",
      "每轮对话结束后弹拟人播报，需要点「知道啦~」才关闭": "A voice bubble pops after each turn; it stays until you tap Got it",
      "每轮消耗播报": "Turn cost announcer",
      "模型占比": "Model share",
      "你的昵称": "Your nickname",
      "昵称、缩放、常驻参数等已移到 DSH 设置 → 插件 → dsh-ds-whale 里改": "Nickname, scale and bubble fields now live in DSH Settings → Plugins → dsh-ds-whale",
      "清空今日": "Clear today",
      "清空全部": "Clear all",
      "清空全部历史": "Clear all history",
      "请求失败：": "Request failed: ",
      "取余额失败：": "Balance fetch failed: ",
      "去充值": "Top up",
      "全部": "All",
      "入": "in",
      "上一轮 ≈ ¥": "Last round ≈ ¥",
      "收起面板": "Close panel",
      "版本": "Version",
      "查看新版": "Check for updates",
      "数据文件：": "Data file: ",
      "数字取自官网用量接口": "Numbers come from the official usage API",
      "刷新": "Refresh",
      "刷新间隔": "Refresh interval",
      "刷新余额": "Refresh balance",
      "刷新中…": "Refreshing…",
      "搜索": "Search",
      "提示音": "Sound",
      "头像的基准尺寸倍数，拖拽时也会按它算边界；气泡会跟着缩，放大到 1.50× 封顶":
        "Multiple of the base avatar size; drag bounds use it too. The bubble shrinks with it but stops growing at 1.50×",
      "头像旁边始终显示的小气泡内容，最多 3 项（": "Fields always shown in the small bubble next to the avatar, up to 3 (",
      "拖拽到中间自动贴边": "Snap to the nearest side",
      "未取到": "n/a",
      "未设": "not set",
      "未知": "unknown",
      "喂喂，余额 ": "hey, the balance is ",
      "我尾巴有点抖，要不要先充一点？": "my tail is trembling — top up a little?",
      "我先把账报给你，别让我哭着提醒第二遍。": "reporting the numbers before I have to cry twice.",
      "下方数字是上次成功的结果": "the numbers below are from the last successful fetch",
      "显示峰谷时段": "Show peak windows",
      "常显气泡顶上那条：当前是高峰还是空闲、按全价还是 5 折计费、离下次切换还有多久":
        "The strip on top of the always-on bubble: current window, price tier, and time to the next switch",
      "现在是 ": "we are at ",
      "小鲸鱼": "Whale",
      "小鲸鱼余额挂件": "Whale Balance Widget",
      "小鲸鱼设置": "Whale settings",
      "搜索结果": "Search results",
      "账本口径": "ledger basis",
      "形象大小": "Avatar scale",
      "用量记录": "Usage records",
      "余额": "Balance",
      "余额不足不可用": "Balance too low to use",
      "余额差": "balance drop",
      "余额差观测 ¥": "Observed balance drop ¥",
      "余额差口径": "balance-drop basis",
      "余额取数失败：": "Balance fetch failed: ",
      "余额提醒": "Balance alert",
      "余额预警线（元）": "Balance alert line (CNY)",
      "余额只剩 ": "only ",
      "余额自动刷新周期，也影响账单新鲜度": "Auto refresh period for the balance; also how fresh the ledger is",
      "预警线是 ¥": "the alert line is ¥",
      "预算": "Budget",
      "预算见底啦：今日 ¥": "budget is gone: today ¥",
      "再聊下去我要开始担心了。": "keep going and I will start worrying.",
      "暂无记录": "No records yet",
      "暂无可用余额": "no balance available yet",
      "赠金 ¥": "Grant ¥",
      "账号登录态": "account sign-in",
      "这轮 ": "this round: ",
      "这一轮 ": "this turn ",
      "这一轮一分没花，白聊一轮，赚到～": "Nothing spent this turn — free chat, lucky us.",
      "知道啦": "Got it",
      "知道啦~": "Got it~",
      "只清今日账本": "Clear today's ledger only",
      "重置基线": "Reset baseline",
      "语言": "Language",
      "界面语言": "Interface language",
      "跟随系统": "System",
      "跟随系统区域自动选择": "Auto-detect from your system",
      "中文": "中文",
      "立即刷新余额": "Refresh balance now",
      "查看余额详情": "Balance details",
      "今日天气": "Weather today",
      "打个招呼": "Hello",
      "今日预算": "Daily budget",
      "小鲸鱼提示": "Whale tip",
      "打开小鲸鱼设置": "Whale settings",
      "刷新中…": "Refreshing…",
      "已更新": "Updated",
      "刷新失败": "Refresh failed",
      "天气城市": "Weather city",
      "必填：例如 上海 / Tokyo。没填时点天气会先请你去填": "Required, e.g. Shanghai / Tokyo. Without it the weather asks you to fill it in first",
      "例如 上海": "e.g. Shanghai",
      "记好啦～再右键小鲸鱼点一次「今日天气」试试": "Saved — right-click the whale and hit “Weather today” again",
      "先告诉我在哪座城市嘛～": "Which city are you in?",
      "右键菜单 → 打开小鲸鱼设置 → 天气城市填一下，存好再点一次「今日天气」就好啦": "Right-click → Whale settings → Weather city → save, then tap “Weather today” once more",
      "去填城市": "Fill it in",
      "保存并看天气": "Save & check sky",
      "保存中…": "Saving…",
      "没写进配置：": "Could not write the setting: ",
      "（已存在本机，重启后可能丢）": " (kept on this machine; may be gone after a restart)",
      "城市没能写进去，再点一次「存一下」试试": "The city did not go through — hit save once more",
      "先写个城市名嘛～": "type a city first",
      "在这儿填一下就好，不用去设置页翻。存好我直接帮你看今天的天气。": "Type it right here — no need to open settings. I will check the sky for you.",
      "先填个城市嘛～": "need a city first",
      "请手动打开 设置 → 插件 → 小鲸鱼": "open Settings → Plugins → 小鲸鱼 by hand",
      "DeepSeek 小鲸鱼（打招呼）": "DeepSeek whale (waving hello)",
      "DeepSeek 小鲸鱼（托腮思考）": "DeepSeek whale (thinking)",
      "打开 DSH 时打招呼": "Greet when DSH opens",
      "按昵称问好，和每轮播报用同一套形象": "Say hi by nickname, same look as the per-turn voice",
      "点击刷新最小间隔（毫秒）": "Minimum click-refresh interval (ms)",
      "防止连点把余额接口刷爆，2000 ~ 120000": "Keeps repeated clicks from hammering the balance API (2000 ~ 120000)",
      "左键刷新余额 · 右键打开菜单": "Left click refreshes · right click opens the menu",
      "音效": "Sound",
      "总开关 + 音量；下面五行分别管打开 DSH 的问候、每轮消耗播报、点击、余额 / 预算预警、峰谷切换。支持 wav / mp3 / ogg / m4a / flac，单个不超过 1 MB":
        "Master switch + volume. The five rows below cover the DSH-open greeting, the per-turn cost announcer, clicks, balance / budget alerts, and peak switches. wav / mp3 / ogg / m4a / flac, max 1 MB each",
      "外观与位置": "Appearance & position",
      "额度与提醒": "Balance & alerts",
      "天气与位置": "Weather & position",
      "高级": "Advanced",
      "峰谷提醒": "Peak reminder",
      "新版提示": "Update available",
      "发现新版本 v": "New version v",
      "去设置页点一下就能看更新说明，数据不会丢。": "Open the settings page for the release notes — your data stays put.",
      "看新版": "See what's new",
      "峰谷切换提醒": "Peak-window switch reminder",
      "高峰开始 / 空闲时段开始时弹一次气泡并响一声；关掉只保留气泡上的倒计时":
        "Pop a bubble and play a sound when peak / off-peak starts; turn this off to keep only the countdown",
      "峰谷切换音效": "Peak-switch sound",
      "高峰开始 / 空闲时段开始时响一声": "Plays when peak hours start or end",
      "缓存口径": "Cache accounting",
      "输入 tokens 是否已含缓存命中；DeepSeek 不含，保持关闭":
        "Whether input tokens already include cache hits. DeepSeek does not, so keep this off",
      "缓存命中率": "Cache hit rate",
      "命中率": "Hit rate",
      "比平时贵 ": "pricier than usual by ",
      " 倍": "×",
      "花费趋势": "Spend trend",
      "近 14 天": "Last 14 days",
      "日均 ¥": "Daily avg ¥",
      "充值": "Top-up",
      "赠金": "Grant",
      "发现新版本 ": "New version ",
      "已是最新": "Up to date",
      "检查中…": "Checking…",
      "检查更新失败": "Update check failed",
      "数据只存在本机": "Data stays on this machine",
      "打招呼音效": "Greeting sound",
      "打开 DSH、小鲸鱼问好时响": "Plays when DSH opens and the whale says hi",
      "每轮播报音效": "Per-turn sound",
      "每轮对话结束、弹出消耗播报时响": "Plays when a turn ends and the cost bubble pops up",
      "点击音效": "Click sound",
      "点一下响一次；连着点会先停掉上一次再放新的，不会叠成一片": "One sound per click; a rapid click cuts the previous one off and starts over, so they never stack",
      "余额预警音效": "Balance alert sound",
      "余额跌破预警线、或今日预算超支时响": "Plays when the balance drops below the alert line or the daily budget is exceeded",
      "试听当前音效": "Preview the current sound",
      "试听": "Preview",
      "上传自定义音效（≤ 1 MB）": "Upload a custom sound (≤ 1 MB)",
      "上传": "Upload",
      "上传中…": "Uploading…",
      "恢复默认": "Reset to default",
      "删掉自定义文件，回到默认提示音": "Delete the custom file and go back to the default chime",
      "自定义：": "Custom: ",
      "默认提示音": "default chime",
      "这个文件 ": "This file is ",
      "，超过 1 MB 上限，换小一点的吧": " — over the 1 MB limit, please pick a smaller one",
      "正在上传 ": "Uploading ",
      "上传失败：": "Upload failed: ",
      "已换成 ": "Switched to ",
      "，马上试听一次": " — previewing now",
      "打不开文件选择器：": "Could not open the file picker: ",
      "已恢复默认提示音": "Back to the default chime",
      "恢复失败：": "Reset failed: ",
      "文件超过 1 MB，换小一点的吧": "The file is over 1 MB — please pick a smaller one",
      "这不是音频文件：只认 wav / mp3 / ogg / m4a / flac": "Not an audio file: only wav / mp3 / ogg / m4a / flac are accepted",
      "文件太大，上传请求被拒了": "The file is too large; the upload was rejected",
      "宿主写盘失败，看看目录权限": "The host could not write the file; check the directory permissions",
      "场景名不对，重开设置页试试": "Unknown sound scene; reopen the settings page",
      "概览": "Overview",
      "单价": "Rate",
      "元/百万": "CNY / 1M",
      "用量": "Usage",
      "官网用量": "Official usage",
      "余额差观测": "Observed drop",
      "起始余额": "Base balance",
      "偏差": "Drift",
      "今日账本": "Today's books",
      "最近一轮": "Last round",
      "观测消费": "Observed spend",
      "本机估算只作对照": "the local estimate is for reference only",
      "模型费用": "Model cost",
      "占比最高": "leads",
      "当前单价": "Current rate",
      "元 / 百万 tokens": "CNY / 1M tokens",
      "缓存": "Cache",
      "输入": "Input",
      "输出": "Output",
      "官网今日": "Official today",
      " 次请求": " requests",
      "缓存命中": "Cache hits",
      "总计": "Total",
      "今天": "Today",
      " 条 · ": " records · ",
      "文件是空的": "The file is empty",
      "待机立绘": "Idle portrait",
      "平时待机、面板与设置页里的主形象": "Used at rest and as the main art in the panel and settings header",
      "气鼓鼓": "Grumpy",
      "戳一下、余额告警时用": "Used when poked or on balance alerts",
      "脸红说话": "Blushing",
      "每轮播报、气泡说话时用": "Used for turn announcements and speech bubbles",
      "慌张": "Panicking",
      "余额跌破预警线时用": "Used when the balance drops below the alert line",
      "打招呼": "Greeting",
      "打开 DSH 按昵称问好时用": "Used when greeting you by nickname on startup",
      "托腮思考": "Thinking",
      "查天气、思考中时用": "Used while checking the weather or thinking",
      "形象立绘": "Avatar art",
      "自动去背景": "Auto-remove background",
      "默认开：从四边把浅色（白）背景抠掉，jpg 的白边也能处理；某张图被抠坏了就关掉，只做裁切缩放":
        "On by default: removes a light (white) background starting from the edges, so JPG white borders work too. Turn it off if one image gets cut badly — it will only crop and scale.",
      "形象留白": "Avatar padding",
      "裁成正方形时四周留的空隙，越小人物越大（0.05 = 5%）":
        "Empty margin kept around the character when cropping to a square; smaller means a bigger character (0.05 = 5%)",
      "当前：": "Current: ",
      "默认立绘": "default art",
      "上传图片（jpg / png / webp / bmp）": "Upload an image (jpg / png / webp / bmp)",
      "处理中…": "Processing…",
      "删掉自定义立绘，回到默认": "Delete the custom art and use the default",
      "，超过 24 MB 上限，换小一点的吧": " — over the 24 MB limit, pick a smaller one",
      "正在处理图片…": "Processing the image…",
      "正在保存…": "Saving…",
      "，自动去背景完成（清掉 ": " — background removed (cleared ",
      "% 的背景）": "% of it)",
      "，没检测到可抠的纯色背景，只做了裁切缩放": " — no solid background to remove; only cropped and scaled",
      "，自动去背景已关闭，只做了裁切缩放": " — auto background removal is off; only cropped and scaled",
      "默认开：白底、浅灰/米白，以及蓝 / 绿 / 粉 / 深灰这类纯色背景都会自动抠掉；复杂的照片背景会保留整张图（建议先用去底工具处理好再传）。某张图被抠坏了就关掉，只做裁切缩放":
        "On by default: removes white, off-white / light grey and solid-colour backgrounds (blue, green, pink, dark grey…). Complex photo backgrounds are kept as-is (remove the background beforehand if you need a cut-out). Turn it off if one image gets cut badly — it will only crop and scale.",
      "设置已生效，但这次没写进 profile（": "The setting is active, but it did not get written into the profile (",
      "）；重启后可能回退，正在自动重试…": "); it may revert after a restart — retrying automatically…",
      "这个 DSH 版本没有设置服务：设置只存在本机插件数据里，重启插件后仍然有效":
        "This DSH build has no settings service: the value lives in the plugin's local data and survives plugin restarts",
      "已恢复默认立绘": "Back to the default avatar art",
      "图片格式不支持：只认 jpg / png / webp / bmp": "Unsupported image: only jpg / png / webp / bmp",
      "图片没有读取成功，再选一次试试": "The image could not be read; pick it again",
      "生成的文件太大，换一张更简单的图试试": "The generated file is too large; try a simpler image",
      "生成的尺寸不对，重开设置页再试": "Unexpected output size; reopen settings and retry",
      "这张图打不开（可能已损坏），换一张试试": "This image cannot be opened (it may be corrupt); try another one",
      "图片是空的，换一张试试": "The image is empty; try another one",
      "数据目录": "Data directory",
      "保存": "Save",
      "保存数据目录": "Save data directory",
      "留空 = 默认目录": "Empty = default directory",
      "留空 = 默认目录；修改后重启 DSH 生效，首次切换会把旧数据复制过去。当前实际目录：":
        "Empty = default directory. Restart DSH after changing; the old data is copied on the first switch. Current directory: ",
      "请填绝对路径，例如 D:\\dsh-data 或 /Users/you/dsh-data": "Use an absolute path, e.g. D:\\dsh-data or /Users/you/dsh-data",
      "已保存；重启 DSH 后生效": "Saved; restart DSH to apply",
      "选择目录": "Choose folder",
      "打开系统目录选择框": "Open the system folder picker",
      "正在打开目录选择…": "Opening the folder picker…",
      "已选择目录，点「保存」并重启 DSH 生效": "Folder selected; press Save and restart DSH",
      "目录选择失败：": "Folder picker failed: ",
      "检查更新": "Check for updates",
      "立即更新": "Update now",
      "立即下载": "Download now",
      "下载中…": "Downloading…",
      "已下载并安装，重启 DSH 后生效": "Downloaded and installed; restart DSH to apply",
      "已下载；当前是开发链接，未自动覆盖：": "Downloaded; this is a linked/dev install, so it was not overwritten: ",
      "已下载，但自动安装失败：": "Downloaded, but auto-install failed: ",
      "下载失败：": "Download failed: ",
      "重新检查": "Retry",
      "填入模板": "Fill template",
      "填入一份可编辑的价表示例": "Fill in an editable price-table example",
      "模板仅供参考：单位=元/百万 tokens，数组=[空闲价, 高峰价]；请按官网定价核对后再保存":
        "Template only: unit = CNY per 1M tokens; arrays = [off-peak, peak]. Verify against the official pricing before saving",
      "已填入模板：仅供参考，请按官方定价核对后点「保存价表」；未保存不会生效。":
        "Template filled in — for reference only. Check the official pricing, then press “Save price table”; nothing changes until you save.",
      "隐藏到侧边": "Hide to the edge",
      "展开小鲸鱼": "Expand the whale",
      "拖动调整位置 · 点左侧按钮展开": "Drag to move · click the tab on the left to expand",
      "拖动贴边 · 点把手展开": "Drag to an edge · click the handle to expand",
      "拖动窄条贴边 · 右键打开菜单": "Drag the strip to any edge · right-click for the menu",
      "价表单位：元 / 百万 tokens，每项两档（空闲 / 高峰）；留空 = 内置 DeepSeek 价":
        "Prices are CNY per 1M tokens, two tiers per item (off-peak / peak); empty = built-in DeepSeek rates",
      "未命中输入": "Input (miss)",
      "模型映射": "Model map",
      "模型名=flash，另一个=pro": "model-name=flash, another=pro",
      "载入内置价表": "Load built-in rates",
      "恢复内置": "Reset to built-in",
      "单击刷新余额 · 拖动贴边 · 点把手展开": "Click to refresh · drag to an edge · click the handle to expand",
      "填入内置数值": "Fill built-in values",
      "清除自定义价表": "Clear custom rates",
      "把内置价表填进上面的输入框，保存后才生效":
        "Fill the built-in rates into the fields above; they apply only after you save",
      "清除自定义价表，立即回到内置价": "Clear the custom table and go back to built-in rates immediately",
      "单击刷新 · 拖动贴边 · 右键菜单": "Click to refresh · drag to an edge · right-click for the menu",
      "放到桌面": "Move to desktop",
      "正在放到桌面…": "Moving to desktop…",
      "缺少桌面运行时，无法放到桌面": "Desktop runtime not found on this machine",
      "放到桌面失败": "Couldn't move the whale to the desktop",
      "收回 Harness": "Back to Harness",
      "思考与对话": "Thinking & reply",
      "思考": "Thinking",
      "对话": "Reply",
      "正在读取…": "Loading…",
      "正在思考…": "Thinking…",
      "正在回答…": "Replying…",
      "等待回复…": "Waiting for reply…",
      "等待新消息…": "Waiting for a new message…",
      "本轮已完成": "Turn complete",
      "还没有新的思考或对话内容": "No thinking or reply yet",
      "收起": "Hide",
      "说点什么…": "Say something…",
      "给当前对话发消息": "Message the current conversation",
      "发送": "Send",
      "发送中…": "Sending…",
      "已发送": "Sent",
      "发送失败": "Send failed",
      "没有可发送的对话": "No active conversation",
      "发送功能暂时不可用": "Sending is unavailable right now",
      "先写点内容": "Write a message first",
      "消息太长了": "Message is too long"
    }

    /* ---------------- 账号币种 ----------------
       宿主 /state 透出 currency；非 CNY 账号只换符号与单位，金额本身不换算。 */
    let CUR_CODE = 'CNY'
    function currencySym(code) {
      const c = String(code || 'CNY').toUpperCase()
      if (c === 'USD') return '$'
      if (c === 'EUR') return '€'
      if (c === 'GBP') return '£'
      if (c === 'KRW') return '₩'
      if (c === 'INR') return '₹'
      return '¥'
    }
    function currencyUnit(code) {
      const c = String(code || 'CNY').toUpperCase()
      return c === 'CNY' ? '元' : c
    }
    function curSym() {
      return currencySym(CUR_CODE)
    }
    function curUnit() {
      return currencyUnit(CUR_CODE)
    }
    /** 拿到 /state 后同步一次；只影响之后的文案拼接，不触发重渲染 */
    function syncCurrency(source) {
      if (!source) return
      const code = String(source.currency || (source.price && source.price.currency) || 'CNY').toUpperCase()
      if (/^[A-Z]{3}$/.test(code)) CUR_CODE = code
    }

    function tt(zh) {
      const raw = LANG !== 'en' ? zh : Object.prototype.hasOwnProperty.call(EN, zh) ? EN[zh] : zh
      if (CUR_CODE === 'CNY' || typeof raw !== 'string') return raw
      /* 词条里写死的 ¥ / 元 跟着账号币种走；「元数据」「基元」这类词不动 */
      return raw
        .replace(/¥/g, curSym())
        .replace(/（元）/g, '（' + curUnit() + '）')
        .replace(/元 \/ 百万/g, curUnit() + ' / 百万')
        .replace(/元\/百万/g, curUnit() + '/百万')
    }

    function resolveLang(settings) {
      const pref = settings && settings.language
      if (pref === 'zh' || pref === 'en') return pref
      let nav = ''
      try {
        nav = (navigator.languages && navigator.languages[0]) || navigator.language || ''
      } catch {}
      return /^zh/i.test(nav) ? 'zh' : 'en'
    }

    // 模块加载时先按浏览器区域定一次，避免首帧闪中文
    LANG = resolveLang(null)

    /** 峰谷标签跟随语言（宿主的 label 是中文） */
    function peakLabel(peak) {
      if (!peak) return ''
      if (LANG === 'en') return peak.isPeak ? 'peak' : 'off-peak'
      return peak.label || ''
    }

    const MOOD_CSS =
      '.dsh-ds-whale-mood{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;' +
      'pointer-events:none;user-select:none;transition:opacity 320ms cubic-bezier(.4,0,.2,1),transform 420ms cubic-bezier(.34,1.4,.64,1);}' +
      '.dsh-ds-whale-bubble{animation:dsh-ds-whale-pop 300ms cubic-bezier(.34,1.56,.64,1);}' +
      '@keyframes dsh-ds-whale-pop{0%{opacity:0;transform:translateY(8px) scale(.9)}100%{opacity:1;transform:translateY(0) scale(1)}}' +
      '@keyframes dsh-ds-whale-talk{0%,100%{transform:translateY(0) scale(1)}50%{transform:translateY(-4px) scale(1.015)}}' +
      '.dsh-ds-whale-btn{appearance:none;cursor:pointer;border-radius:999px;padding:7px 16px;font-size:12.5px;font-weight:700;' +
      'letter-spacing:.2px;transition:transform 140ms ease,box-shadow 200ms ease,filter 160ms ease;border:1px solid transparent;}' +
      '.dsh-ds-whale-btn:hover{transform:translateY(-1px);filter:brightness(1.06);}' +
      '.dsh-ds-whale-btn:active{transform:translateY(0) scale(.97);}' +
      '.dsh-ds-whale-btn-primary{color:#fff;background:linear-gradient(135deg,#4d8dff,#2563eb 62%,#1d4ed8);' +
      'box-shadow:0 6px 16px rgba(37,99,235,.35);}' +
      '.dsh-ds-whale-btn-ghost{color:var(--dsw-alias-label-secondary,#64748b);background:transparent;' +
      'border-color:var(--dsw-alias-border-l1,rgba(100,116,139,.28));}'
    const HIT_CSS =
      '@keyframes dsh-ds-whale-hit-a{' +
      '0%{transform:translate3d(0,0,0) rotate(0) scale(1)}' +
      '16%{transform:translate3d(-5px,1px,0) rotate(-2.6deg) scale(1.07)}' +
      '34%{transform:translate3d(5px,-2px,0) rotate(2.6deg) scale(1.06)}' +
      '52%{transform:translate3d(-4px,1px,0) rotate(-1.8deg) scale(1.05)}' +
      '72%{transform:translate3d(3px,0,0) rotate(1.2deg) scale(1.03)}' +
      '100%{transform:translate3d(0,0,0) rotate(0) scale(1)}}' +
      '@keyframes dsh-ds-whale-hit-b{' +
      '0%{transform:translate3d(0,0,0) rotate(0) scale(1)}' +
      '16%{transform:translate3d(5px,1px,0) rotate(2.6deg) scale(1.07)}' +
      '34%{transform:translate3d(-5px,-2px,0) rotate(-2.6deg) scale(1.06)}' +
      '52%{transform:translate3d(4px,1px,0) rotate(1.8deg) scale(1.05)}' +
      '72%{transform:translate3d(-3px,0,0) rotate(-1.2deg) scale(1.03)}' +
      '100%{transform:translate3d(0,0,0) rotate(0) scale(1)}}'

    /* 刷新动效 + 右键菜单：刷新必须是「一眼看见」的，所以同时给光环、转圈和角标 */
    const REFRESH_CSS =
      '@keyframes dsh-ds-whale-spin{to{transform:rotate(360deg)}}' +
      '@keyframes dsh-ds-whale-glow{0%,100%{opacity:.28;transform:scale(.92)}50%{opacity:.92;transform:scale(1.06)}}' +
      '@keyframes dsh-ds-whale-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.05)}}' +
      '@keyframes dsh-ds-whale-dots{0%,80%,100%{opacity:.2;transform:translateY(0)}40%{opacity:1;transform:translateY(-2px)}}' +
      '@keyframes dsh-ds-whale-menu-in{0%{opacity:0;transform:translateY(6px) scale(.96)}100%{opacity:1;transform:translateY(0) scale(1)}}' +
      '@keyframes dsh-ds-whale-badge-in{0%{opacity:0;transform:translateY(-4px) scale(.9)}100%{opacity:1;transform:translateY(0) scale(1)}}' +
      '.dsh-ds-whale-spin{animation:dsh-ds-whale-spin .92s linear infinite;}' +
      '.dsh-ds-whale-glow{animation:dsh-ds-whale-glow 1.15s ease-in-out infinite;}' +
      '.dsh-ds-whale-pulse{animation:dsh-ds-whale-pulse .9s ease-in-out infinite;}' +
      '.dsh-ds-whale-badge{animation:dsh-ds-whale-badge-in 180ms cubic-bezier(.34,1.5,.64,1);}' +
      '.dsh-ds-whale-dots span{animation:dsh-ds-whale-dots 1.05s infinite;}' +
      '.dsh-ds-whale-dots span:nth-child(2){animation-delay:.16s;}' +
      '.dsh-ds-whale-dots span:nth-child(3){animation-delay:.32s;}' +
      '.dsh-ds-whale-menu{animation:dsh-ds-whale-menu-in 150ms cubic-bezier(.34,1.4,.64,1);}' +
      '.dsh-ds-whale-menu-item{appearance:none;border:none;background:transparent;cursor:pointer;width:100%;' +
      'text-align:left;display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:9px;' +
      'font-size:12.5px;font-weight:600;line-height:1.35;color:var(--dsw-alias-label-primary,#0f172a);' +
      'position:relative;transform:translateX(0);' +
      'transition:background 150ms ease,color 150ms ease,box-shadow 150ms ease,transform 150ms cubic-bezier(.34,1.4,.64,1);}' +
      '.dsh-ds-whale-menu-item::before{content:"";position:absolute;left:3px;top:50%;width:3px;height:0;' +
      'border-radius:2px;background:var(--dsw-alias-brand-primary,#2563eb);opacity:0;transform:translateY(-50%);' +
      'transition:height 150ms ease,opacity 150ms ease;}' +
      '.dsh-ds-whale-menu-icon{display:inline-flex;align-items:center;justify-content:center;font-size:13px;' +
      'line-height:1;transition:transform 150ms cubic-bezier(.34,1.6,.64,1);}' +
      '.dsh-ds-whale-menu-item:hover,.dsh-ds-whale-menu-item:focus-visible{' +
      'background:rgba(37,99,235,.14);color:var(--dsw-alias-brand-primary,#2563eb);' +
      'box-shadow:inset 0 0 0 1px rgba(37,99,235,.26);transform:translateX(2px);outline:none;}' +
      '.dsh-ds-whale-menu-item:hover::before,.dsh-ds-whale-menu-item:focus-visible::before{height:56%;opacity:1;}' +
      '.dsh-ds-whale-menu-item:hover .dsh-ds-whale-menu-icon,' +
      '.dsh-ds-whale-menu-item:focus-visible .dsh-ds-whale-menu-icon{transform:scale(1.16) rotate(-6deg);}' +
      '.dsh-ds-whale-menu-item:active{transform:translateX(1px) scale(.985);background:rgba(37,99,235,.24);}'

    /* 余额详情面板：页签 / 图标按钮 / 链接 / 滚动条统一走一层 CSS。
       内联样式只管布局，hover、active、focus 这些状态放类里，深色主题靠 token 自己切换 */
    const PANEL_CSS =
      '@keyframes dsh-ds-whale-panel-in{0%{opacity:0;transform:translateY(6px) scale(.985)}' +
      '100%{opacity:1;transform:none}}' +
      'html.dsh-ds-whale-no-motion [class*="dsh-ds-whale-"]{animation:none!important;transition:none!important;}' +
        '.dsh-ds-whale-panel{animation:dsh-ds-whale-panel-in 220ms cubic-bezier(.22,1,.36,1);}' +
      '.dsh-ds-whale-tab{appearance:none;border:none;background:transparent;cursor:pointer;font:inherit;' +
      'font-size:11.5px;font-weight:500;line-height:1.4;border-radius:8px;padding:5px 0;' +
      'transition:color 140ms ease,background 140ms ease,box-shadow 160ms ease,transform 120ms ease;}' +
      '.dsh-ds-whale-tab:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 5%,transparent);}' +
      '.dsh-ds-whale-tab:active{transform:scale(.98);}' +
      '.dsh-ds-whale-tab[data-active="1"]{background:var(--dsw-alias-bg-layer-2,#fff);font-weight:650;' +
      'box-shadow:0 1px 2px rgba(15,23,42,.14),0 1px 1px rgba(15,23,42,.06);}' +
      '.dsh-ds-whale-icon{appearance:none;cursor:pointer;width:26px;height:26px;border-radius:8px;' +
      'border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#64748b);' +
      'display:inline-flex;align-items:center;justify-content:center;' +
      'transition:background 140ms ease,color 140ms ease,transform 120ms ease;}' +
      '.dsh-ds-whale-icon:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 6%,transparent);' +
      'color:var(--dsw-alias-label-primary,#0f172a);}' +
      '.dsh-ds-whale-icon:active{transform:scale(.92);}' +
      '.dsh-ds-whale-link{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;' +
      'text-decoration:none;color:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);border-radius:5px;}' +
      '.dsh-ds-whale-link:hover{text-decoration:underline;text-underline-offset:2px;}' +
      '.dsh-ds-whale-ghost{transition:background 140ms ease,border-color 140ms ease;}' +
      '.dsh-ds-whale-ghost:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 6%,transparent);}' +
      '.dsh-ds-whale-scroll{scrollbar-width:thin;overscroll-behavior:contain;' +
      'scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary,#64748b) 34%,transparent) transparent;}' +
      '.dsh-ds-whale-scroll::-webkit-scrollbar{width:6px;height:6px;}' +
      '.dsh-ds-whale-scroll::-webkit-scrollbar-thumb{' +
      'background:color-mix(in srgb,var(--dsw-alias-label-secondary,#64748b) 32%,transparent);border-radius:999px;}' +
      '.dsh-ds-whale-scroll::-webkit-scrollbar-track{background:transparent;}' +
      '.dsh-ds-whale-pill{appearance:none;cursor:pointer;border-radius:999px;padding:2px 9px;font:inherit;' +
      'font-size:10.5px;line-height:1.6;border:1px solid var(--dsw-alias-border-l1,rgba(15,23,42,.12));' +
      'background:transparent;color:var(--dsw-alias-label-secondary,#64748b);' +
      'transition:color 140ms ease,background 140ms ease,border-color 140ms ease;}' +
      '.dsh-ds-whale-pill:hover{color:var(--dsw-alias-label-primary,#0f172a);' +
      'border-color:var(--dsw-alias-border-l1,rgba(15,23,42,.2));}' +
      '.dsh-ds-whale-tab:focus-visible,.dsh-ds-whale-icon:focus-visible,' +
      '.dsh-ds-whale-pill:focus-visible{outline:2px solid ' +
      'color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6) 55%,transparent);outline-offset:1px;}' +
      '.dsh-ds-whale-pill[data-active="1"]{font-weight:600;color:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);' +
      'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6) 34%,transparent);' +
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6) 11%,transparent);}'

    /* 设置页控件：分段页签 + 参数 chip。只用低透明度描边和浅底，避开默认按钮那种硬边框观感 */
    const SETTINGS_CSS =
      '.dsh-ds-whale-seg{display:flex;gap:2px;flex-wrap:wrap;padding:3px;border-radius:10px;' +
      'background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 9%,transparent);width:max-content;max-width:100%;}' +
      '.dsh-ds-whale-seg-btn{appearance:none;border:0;background:transparent;cursor:pointer;font:inherit;' +
      'font-size:12px;line-height:1.35;font-weight:500;color:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 76%,transparent);' +
      'padding:5px 14px;border-radius:8px;transition:background 140ms ease,color 140ms ease,box-shadow 140ms ease;}' +
      '.dsh-ds-whale-seg-btn:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 8%,transparent);' +
      'color:var(--dsw-alias-label-primary,#0f172a);}' +
      '.dsh-ds-whale-seg-btn[data-active="1"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 15%,transparent);' +
      'color:var(--dsw-alias-label-primary,#0f172a);font-weight:600;' +
      'box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 10%,transparent);}' +
      '.dsh-ds-whale-seg-btn:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,transparent);outline-offset:1px;}' +
      '.dsh-ds-whale-chip{appearance:none;cursor:pointer;font:inherit;font-size:11px;line-height:1.4;' +
      'padding:4px 11px;border-radius:999px;' +
      'border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 24%,transparent);' +
      'background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 7%,transparent);' +
      'color:var(--dsw-alias-label-secondary,#64748b);' +
      'transition:background 140ms ease,border-color 140ms ease,color 140ms ease,transform 120ms ease;}' +
      '.dsh-ds-whale-chip:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#0f172a) 12%,transparent);' +
      'color:var(--dsw-alias-label-primary,#0f172a);}' +
      '.dsh-ds-whale-chip:active{transform:scale(.97);}' +
      '.dsh-ds-whale-chip[data-active="1"]{font-weight:600;' +
      'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 58%,transparent);' +
      'background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,transparent);' +
      'color:var(--dsw-alias-brand-primary,#2563eb);}' +
      '.dsh-ds-whale-chip:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,transparent);outline-offset:1px;}'


    /* ---------------- 基础工具 ---------------- */

    function balanceOf(data) {
      const v = data && data.balance ? Number(data.balance.total) : NaN
      return Number.isFinite(v) ? v : null
    }

    /** 官网口径的今日数据（官网用量接口原样返回；没有就退回余额下降口径） */
    function officialOf(data) {
      const o = data && data.today ? data.today.official : null
      return o && !o.error ? o : null
    }

    function todayCostOf(data) {
      const o = officialOf(data)
      if (o) return Number(o.cost) || 0
      return data && data.today ? Number(data.today.spent) || 0 : 0
    }

    function todaySourceOf(data) {
      return officialOf(data) ? tt('官网') : tt('余额差')
    }

    function secondsLeftNow(data) {
      const p = data && data.peak
      if (!p || !p.nextChangeAt) return 0
      return Math.max(0, Math.round((p.nextChangeAt - Date.now()) / 1000))
    }

    function money(n) {
      const v = Number(n)
      if (!Number.isFinite(v)) return '0.00'
      const a = Math.abs(v)
      if (a === 0) return '0.00'
      if (a >= 1) return v.toFixed(2)
      if (a >= 0.01) return v.toFixed(3)
      return v.toFixed(5)
    }

    /** 价表可视化编辑：默认值 <-> JSON，用户不用自己写 JSON */
    const PRICE_DEFAULTS = {
      flash: { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
      pro: { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] }
    }

    function readPriceDraft(json) {
      let cfg = {}
      try {
        cfg = json ? JSON.parse(json) : {}
      } catch {}
      const pair = (v, fallback) =>
        Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(Number(x)))
          ? [Number(v[0]), Number(v[1])]
          : fallback
      const tier = (name) => {
        const src = cfg && cfg[name] && typeof cfg[name] === 'object' ? cfg[name] : {}
        return {
          hit: pair(src.hit, PRICE_DEFAULTS[name].hit),
          miss: pair(src.miss, PRICE_DEFAULTS[name].miss),
          out: pair(src.out, PRICE_DEFAULTS[name].out)
        }
      }
      const models = []
      if (cfg && cfg.models && typeof cfg.models === 'object') {
        for (const key of Object.keys(cfg.models)) {
          const v = String(cfg.models[key] || '').toLowerCase()
          if (v === 'flash' || v === 'pro') models.push(key + '=' + v)
        }
      }
      return { flash: tier('flash'), pro: tier('pro'), models: models.join(', ') }
    }

    function buildPriceJson(draft) {
      const models = {}
      for (const seg of String((draft && draft.models) || '').split(/[,\s，；;]+/)) {
        const m = /^(.+?)[=:：](flash|pro)$/i.exec(seg.trim())
        if (m) models[m[1].trim()] = m[2].toLowerCase()
      }
      const out = { flash: draft.flash, pro: draft.pro }
      if (Object.keys(models).length) out.models = models
      return JSON.stringify(out)
    }

    function tokenText(n) {
      const v = Number(n) || 0
      if (v >= 1000000) return (v / 1000000).toFixed(2) + 'M'
      if (v >= 1000) return (v / 1000).toFixed(1) + 'k'
      return String(Math.round(v))
    }

    /** 使用者昵称（留空则不喊名字） */
    function nickOf(settings) {
      const n = settings && typeof settings.nickname === 'string' ? settings.nickname.trim() : ''
      return n
    }

    /** 每轮消耗的说法：按金额分档，中英各一套，带昵称 */
    function turnVoice(turn, settings) {
      const nick = nickOf(settings)
      const c = Number(turn && turn.cost) || 0
      const amount = curSym() + money(c)
      const en = LANG === 'en'
      const head = nick ? nick + (en ? ', ' : '，') : ''
      let pool
      if (c <= 0) {
        pool = en
          ? ['Nothing spent this turn — free chat, lucky us.']
          : [tt('这一轮一分没花，白聊一轮，赚到～')]
      } else if (c < 0.005) {
        pool = en
          ? [
              head + 'just ' + amount + ' this turn — lighter than a bubble, I barely logged it.',
              head + amount + '… basically nothing. Chat away.',
              head + 'only ' + amount + '. Not even worth a frown.'
            ]
          : [
              head + tt('这一轮 ') + amount + tt('，比一粒气泡还轻，我都懒得记账。'),
              head + amount + tt('……嗯，基本等于没花。'),
              head + tt('就 ') + amount + tt(' 呀，安心聊。')
            ]
      } else if (c < 0.03) {
        pool = en
          ? [
              head + amount + ' this turn — half an ice pop. Filed away.',
              head + amount + ' spent. Wallet did not even flinch.',
              head + 'that round cost ' + amount + ', exactly one bubble of air.'
            ]
          : [
              head + tt('这一轮 ') + amount + tt('，半根冰棍的钱，我替你记住了。'),
              head + amount + tt(' 花出去啦，钱包还没皱眉。'),
              head + tt('刚这轮 ') + amount + tt('，不多不少，正好一口气泡。')
            ]
      } else if (c < 0.12) {
        pool = en
          ? [
              head + amount + ' this turn… a little sting, honestly.',
              head + amount + '. Not cheap, but worth it.',
              head + 'spent ' + amount + ' — I counted it three times in my head.'
            ]
          : [
              head + tt('这一轮 ') + amount + tt('，我有点心疼了哦。'),
              head + amount + tt(' 哦……这话不便宜，但是值得。'),
              head + tt('刚花了 ') + amount + tt('，我在心里数了三遍。')
            ]
      } else {
        pool = en
          ? [
              head + amount + ' this turn! My wallet is shaking — easy there?',
              head + amount + ' all in one round. Even my tail stood up.',
              head + 'that round: ' + amount + '. I will keep the books straight.'
            ]
          : [
              head + tt('这一轮 ') + amount + tt('！钱包在发抖，咱悠着点好不好。'),
              head + amount + tt(' 全花在这轮上了，我尾巴都竖起来了。'),
              head + tt('这轮 ') + amount + tt('，我先替你把账记明白。')
            ]
      }
      return pool[Math.floor(Math.random() * pool.length)]
    }

    /** 余额告警的拟人播报：慌张但不催命，先给数字再给出口 */
    function warnVoice(total, settings) {
      const nick = nickOf(settings)
      const en = LANG === 'en'
      const head = nick ? nick + (en ? ', ' : '，') : ''
      const amount = curSym() + money(total)
      const line = settings && settings.warnBelow > 0 ? (en ? 'the alert line is ' + curSym() + money(settings.warnBelow) + ', ' : tt('预警线是 ¥') + money(settings.warnBelow) + '，') : ''
      const pool = en
        ? [
            head + 'only ' + amount + ' left… ' + line + 'my tail is trembling, top up a little?',
            head + 'hey, balance is ' + amount + ', ' + line + 'keep going and I will start worrying.',
            head + 'we are at ' + amount + ' now, ' + line + 'reporting the numbers before I cry twice.'
          ]
        : [
            head + tt('余额只剩 ') + amount + tt(' 了……') + line + tt('我尾巴有点抖，要不要先充一点？'),
            head + tt('喂喂，余额 ') + amount + '，' + line + tt('再聊下去我要开始担心了。'),
            head + tt('现在是 ') + amount + tt(' 啦，') + line + tt('我先把账报给你，别让我哭着提醒第二遍。')
          ]
      return pool[Math.floor(Math.random() * pool.length)]
    }

    /** 今日超预算的拟人播报 */
    function budgetVoice(spent, settings) {
      const nick = nickOf(settings)
      const en = LANG === 'en'
      const head = nick ? nick + (en ? ', ' : '，') : ''
      const budget = settings && settings.dailyBudget
      const pool = en
        ? [
            head + 'we already spent ' + curSym() + money(spent) + ' today, over the ' + curSym() + money(budget) + ' budget — my paws hurt from bookkeeping.',
            head + 'budget is gone: today ' + curSym() + money(spent) + ' / budget ' + curSym() + money(budget) + '. Again tomorrow?'
          ]
        : [
            head + tt('今天已经花了 ¥') + money(spent) + tt('，超过预算 ¥') + money(budget) + tt(' 了，我记账记到手软。'),
            head + tt('预算见底啦：今日 ¥') + money(spent) + tt(' / 预算 ¥') + money(budget) + tt('，明天再战？')
          ]
      return pool[Math.floor(Math.random() * pool.length)]
    }

    /** 峰谷切换的播报：进高峰提醒「要变贵了」，进空闲提醒「可以省了」 */
    function peakVoice(peak, settings, goingPeak) {
      const nick = nickOf(settings)
      const en = LANG === 'en'
      const head = nick ? (en ? nick + ', ' : nick + '，') : ''
      const win = (peak && peak.nextWindow) || ''
      if (goingPeak) {
        return {
          title: en ? 'Peak hours — full price from now' : '进高峰啦，开始全价计费',
          sub: en
            ? head + (win ? win + ' ' : '') + 'is billed at full price. Long jobs are cheaper in an off-peak window.'
            : head + (win ? win + ' ' : '') + '按全价算，长任务能挪到空闲时段就挪一挪。'
        }
      }
      return {
        title: en ? 'Off-peak — 50% off from now' : '空闲时段到啦，现在 5 折',
        sub: en
          ? head + (win ? win + ' ' : '') + 'bills at half price. Good time for the long jobs.'
          : head + (win ? win + ' ' : '') + '按 5 折算，正适合跑长任务。'
      }
    }

    /* ---------------- 开机问候 / 天气文案 ---------------- */

    /** 每次打开 DSH 的问候：按时间段换说法，称呼用昵称，形象与每轮播报一致 */
    function greetVoice(settings) {
      const nick = nickOf(settings)
      const en = LANG === 'en'
      const head = nick ? (en ? nick + ', ' : nick + '，') : ''
      const hour = new Date().getHours()
      let pool
      if (hour < 5) {
        pool = en
          ? [
              head + 'still awake? I will watch the balance, you go get some sleep.',
              head + 'the night shift is on — nothing here needs your worry.'
            ]
          : [head + '还没睡呀？账我盯着，你去睡一会儿吧。', head + '这么晚还醒着，那我把夜班接过来啦。']
      } else if (hour < 11) {
        pool = en
          ? [
              head + 'good morning! Balance checked, I am ready when you are.',
              head + 'morning~ new day, new tokens. Let me keep the books.'
            ]
          : [head + '早上好呀！余额我盯好了，随时可以开工。', head + '早安～新的一天，token 我帮你记账。']
      } else if (hour < 14) {
        pool = en
          ? [head + 'lunch break? I will hold the fort.', head + 'noon already — eat something, then we continue.']
          : [head + '中午啦，先吃点东西，账我来守。', head + '午安～吃饱了再一起打怪。']
      } else if (hour < 18) {
        pool = en
          ? [head + 'good afternoon — where do we start?', head + 'afternoon check-in: balance is fine, ready to go.']
          : [head + '下午好呀，今天从哪件事开始？', head + '下午茶时间到，我陪你继续干。']
      } else if (hour < 23) {
        pool = en
          ? [head + 'good evening! One more push before bed?', head + 'evening~ I am here, tail and all.']
          : [head + '晚上好呀，还差一点点就收工啦。', head + '晚间报到～尾巴已经摇起来了。']
      } else {
        pool = en
          ? [head + 'late night session — I will keep the numbers tidy.', head + 'so late… let us finish this and rest.']
          : [head + '这么晚还在忙，我陪你把这轮收尾。', head + '夜深啦，干完这票就去睡觉哦。']
      }
      return pool[Math.floor(Math.random() * pool.length)]
    }

    /** 问候的副标题：日期 + 余额 + 峰谷，一眼看清今天的底 */
    function greetSub(settings, data) {
      const en = LANG === 'en'
      let date = ''
      try {
        date = new Date().toLocaleDateString(en ? 'en-US' : 'zh-CN', {
          month: en ? 'short' : 'long',
          day: 'numeric',
          weekday: en ? 'short' : 'long'
        })
      } catch {}
      const v = balanceOf(data)
      const bal = v == null ? '' : (en ? ' · balance ' : ' · 余额 ') + curSym() + money(v)
      const peak = data && data.peak ? ' · ' + peakLabel(data.peak) : ''
      return date + bal + peak
    }

    /* ---------------- 被戳一下的反应 ----------------
       点一下小鲸鱼就随口嘟囔一句：卖萌为主，偶尔切成高冷摆烂 / 调皮吐槽制造反差。
       三组按 6:2:2 抽，组内随机；同一句不会连着出现两次，气泡 4.2s 后自动收起。 */
    const POKE_LINES = {
      zh: {
        cute: [
          '唔！不要戳我呀🥺',
          '哎呀，吓我一跳！',
          '主人，轻点戳好不好',
          '呜哇，被抓到啦',
          '干嘛戳人家脑袋嘛',
          '啊…… 是主人呀',
          '不要一直点我啦',
          '唔，有点痒痒的',
          '呀，差点摔倒咯',
          '主人又来逗我了？',
          '呜，鲨鱼尾巴要晃晕啦',
          '不要戳我的鱼鳍！',
          '呼，吓我一小跳',
          '主人，有什么吩咐？',
          '唔，别戳别戳',
          '呀，被主人发现啦',
          '尾巴都抖起来咯',
          '呜，人家会害羞的',
          '轻点，鱼鳍会疼的',
          '唔，我在好好待命哦'
        ],
        cold: [
          '嗯？有事吗主人',
          '别戳，我在盯余额',
          '收到，待命中',
          '不要打扰我摸鱼',
          '知道啦，我看着呢',
          '又点我？',
          '一切正常，放心',
          '鲨鱼拒绝反复戳击'
        ],
        sassy: [
          '再戳我就偷偷扣余额！',
          '嘿嘿，抓到你点我啦',
          '要不要开工呀主人？',
          '提示：点击次数过多',
          '鲨鱼蓄力中，别点啦',
          '哇，又来戳我！',
          '让我看看余额情况',
          '休息一下再点我嘛'
        ]
      },
      en: {
        cute: [
          'Eek! Do not poke me 🥺',
          'Whoa, you scared me!',
          'Master, poke me gently, okay?',
          'Wah, caught me!',
          'Why are you poking my head?',
          'Ah… it is you, Master.',
          'Stop poking me again and again',
          'Mm, that tickles a little.',
          'Eep, almost fell over!',
          'Teasing me again, Master?',
          'Wu, my shark tail is dizzy from wagging.',
          'Do not poke my fin!',
          'Phew, that gave me a tiny scare.',
          'Master, what can I do for you?',
          'Mm, no more poking now.',
          'Ah, found out by Master.',
          'My tail is twitching now.',
          'Wu, I do get shy, you know.',
          'Gently, my fin will hurt.',
          'Mm, I am standing by, you know.'
        ],
        cold: [
          'Hm? Something you need, Master?',
          'No poking. I am watching the balance.',
          'Acknowledged. Standing by.',
          'Do not disturb my slacking off.',
          'Got it, I am keeping an eye on it.',
          'You clicked me again?',
          'All good, rest easy.',
          'Shark declines repeated poking.'
        ],
        sassy: [
          'Poke me again and I will quietly dock your balance!',
          'Hehe, caught you clicking me.',
          'Shall we start working, Master?',
          'Tip: too many clicks detected.',
          'Shark is charging up, stop poking.',
          'Wa, poking me again!',
          'Let me check the balance situation.',
          'Rest a bit before poking me again'
        ]
      }
    }
    let lastPokeLine = ''
    /** 抽一句戳击反应：返回台词 + 语气组（决定表情） */
    function pokeVoice() {
      const groups = LANG === 'en' ? POKE_LINES.en : POKE_LINES.zh
      const r = Math.random()
      const key = r < 0.6 ? 'cute' : r < 0.8 ? 'cold' : 'sassy'
      const pool = groups[key]
      let line = pool[Math.floor(Math.random() * pool.length)]
      if (pool.length > 1 && line === lastPokeLine) {
        line = pool[(pool.indexOf(line) + 1) % pool.length]
      }
      lastPokeLine = line
      /* 立绘固定成被戳时的气鼓鼓（就是点击刷新时那张），不切余额告警的慌张脸 */
      return { line, key, mood: 'angry' }
    }

    /** 气泡小标题：按 kind 分（不能用 tone 判断，告警和天气失败都是 warn） */
    function bubbleHeadline(bubble) {
      const kind = (bubble && bubble.kind) || (bubble && bubble.tone === 'warn' ? 'warn' : 'turn')
      if (kind === 'weather') return tt('今日天气')
      if (kind === 'live') return tt('思考与对话')
      if (kind === 'greet') return tt('打个招呼')
      if (kind === 'poke') return ''
      if (kind === 'budget') return tt('今日预算')
      if (kind === 'peak') return tt('峰谷提醒')
      if (kind === 'update') return tt('新版提示')
      if (kind === 'tip') return tt('小鲸鱼提示')
      if (kind === 'warn') return tt('余额提醒')
      return tt('本轮小结')
    }

    /** 天气标题：城市 + 实况温度 + 一句话 */
    function weatherTitle(w) {
      const en = LANG === 'en'
      const c = (w && w.current) || {}
      const city = (w && w.location && w.location.city) || ''
      const temp = Number.isFinite(Number(c.temp)) ? Math.round(Number(c.temp)) : '--'
      const text = en ? c.textEn || '' : c.text || ''
      return (city ? city + ' · ' : '') + temp + '°C ' + text
    }

    /** 天气副标题：今天区间 + 降雨概率 + 未来几小时 + 一句贴心话 */
    function weatherSub(w) {
      const en = LANG === 'en'
      const t = (w && w.today) || {}
      const c = (w && w.current) || {}
      const parts = []
      const deg = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)) : '--')
      parts.push(
        (en ? 'Today ' : '今天 ') +
          deg(t.min) +
          '~' +
          deg(t.max) +
          '°C · ' +
          (en ? t.textEn || '' : t.text || '')
      )
      if (Number.isFinite(Number(t.rain))) parts.push((en ? 'rain ' : '降雨 ') + Math.round(Number(t.rain)) + '%')
      const hours = Array.isArray(w && w.hours) ? w.hours.slice(0, 3) : []
      if (hours.length) {
        parts.push(
          (en ? 'next: ' : '接下来 ') +
            hours
              .map((x) => {
                const raw = String(x.hour || '')
                const h = en ? raw : raw.replace(':00', '点')
                const ww = en ? x.textEn : x.text
                const rain = Math.round(Number(x.rain) || 0)
                return (
                  h +
                  ' ' +
                  deg(x.temp) +
                  '°' +
                  (ww ? ' ' + ww : '') +
                  (rain > 0 ? ' ' + rain + '%' : '')
                )
              })
              .join(' · ')
        )
      }
      if (Number.isFinite(Number(c.feels)) && Math.abs(Number(c.feels) - Number(c.temp)) >= 2) {
        parts.push((en ? 'feels ' : '体感 ') + deg(c.feels) + '°C')
      }
      if (w && w.advice) parts.push(en ? w.advice.en : w.advice.zh)
      return parts.join(' · ')
    }

    function hms(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0))
      const hh = Math.floor(s / 3600)
      const mm = Math.floor((s % 3600) / 60)
      const ss = s % 60
      const p = (n) => (n < 10 ? '0' + n : String(n))
      if (hh > 0) return `${hh}:${p(mm)}:${p(ss)}`
      return `${p(mm)}:${p(ss)}`
    }

    /** 周末的空闲能连着 60 多个小时，hms 会写成 61:00:00，这里换成「2 天 13:12」 */
    function dhm(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0))
      if (s < 86400) return hms(s)
      const d = Math.floor(s / 86400)
      const rest = s % 86400
      const p = (n) => (n < 10 ? '0' + n : String(n))
      const tail = `${p(Math.floor(rest / 3600))}:${p(Math.floor((rest % 3600) / 60))}`
      return LANG === 'en' ? `${d}d ${tail}` : `${d} 天 ${tail}`
    }

    function clockText(ts) {
      if (!ts) return ''
      try {
        return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
      } catch {
        return ''
      }
    }

    async function api(path, body, timeoutMs) {
      /* 天气那条链路要串几个外部接口，给个上限：卡住时报错，别让「正在看天…」无限转 */
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null
      const timer = ctrl && timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null
      try {
        const res = await fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: ctrl ? ctrl.signal : undefined
        })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        return res.json()
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /* 所有 /settings 写入共用一条队列：DSH 写 profile 用 package.json.lock 做互斥，
       两个请求同时进来会互相等（甚至留下僵尸锁）。排队发，前一个回来再发下一个。 */
    let settingsSaveChain = Promise.resolve()
    function saveSettings(payload) {
      const run = settingsSaveChain.then(
        () => api('/settings', payload),
        () => api('/settings', payload)
      )
      settingsSaveChain = run.then(
        () => undefined,
        () => undefined
      )
      return run
    }

    /* ---------------- 音效 ----------------
       两种声音来源：
         ① 用户在设置里上传的文件（宿主存进 $DSH_HOME/dsh-ds-whale-sounds/，/sound 路由发过来）
         ② 没上传就用 WebAudio 合成默认提示音（每个场景音色不同，听得出是哪类事件）
       同一个场景只保留一路在响：新的一次播放会先把上一次淡出停掉（约 10ms，不爆音），
       所以连点不会叠成一片；不同场景之间互不打断。 */

    /** 音效场景：打招呼 / 每轮播报 / 点击 / 预警 / 峰谷切换 */
    const SOUND_SCENES = ['greet', 'turn', 'click', 'warn', 'peak']
    const SOUND_ENABLED_KEY = { greet: 'soundGreet', turn: 'soundTurn', click: 'soundClick', warn: 'soundWarn', peak: 'soundPeak' }
    /** 这些设置改了要立刻广播给挂件（音量、总开关、各场景开关） */
    const SOUND_SETTING_KEYS = ['soundOn', 'soundVolume', 'soundGreet', 'soundTurn', 'soundClick', 'soundWarn', 'soundPeak']
    /** 单个音效上限 1 MB（宿主侧同口径再校验一次） */
    const SOUND_MAX_BYTES = 1024 * 1024
    const SOUND_LABELS = {
      greet: { title: '打招呼音效', hint: '打开 DSH、小鲸鱼问好时响' },
      turn: { title: '每轮播报音效', hint: '每轮对话结束、弹出消耗播报时响' },
      click: { title: '点击音效', hint: '点一下响一次；连着点会先停掉上一次再放新的，不会叠成一片' },
      warn: { title: '余额预警音效', hint: '余额跌破预警线、或今日预算超支时响' },
      peak: { title: '峰谷切换音效', hint: '高峰开始 / 空闲时段开始时响一声' }
    }

    let audioCtx = null
    function audioContext() {
      if (audioCtx) return audioCtx
      try {
        const AC = window.AudioContext || window.webkitAudioContext
        if (AC) audioCtx = new AC()
      } catch {}
      return audioCtx
    }

    /** 最近一次渲染拿到的音效配置：effect / 回调里直接按场景播，不用层层传参 */
    const soundState = { settings: null, sounds: {} }
    function setSoundState(settings, sounds) {
      soundState.settings = settings || null
      soundState.sounds = sounds || {}
    }
    /** 场景开关 + 总开关 + 音量：全部从最新设置里读 */
    function soundSpec() {
      const s = soundState.settings || {}
      const raw = Number(s.soundVolume)
      return {
        settings: s,
        volume: Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.3
      }
    }
    /** 每个场景当前在响的那一路：scene -> { stop() } */
    const activeVoices = new Map()

    function stopVoice(scene) {
      const voice = activeVoices.get(scene)
      if (!voice) return
      activeVoices.delete(scene)
      try {
        voice.stop()
      } catch {}
    }

    /** 先把同场景的上一路停掉，再登记新的这一路 */
    function setVoice(scene, voice) {
      stopVoice(scene)
      activeVoices.set(scene, voice)
    }

    /** 默认提示音：不依赖任何文件，场景之间用音高/节奏区分 */
    function tone(ctx, freq, at, dur, peak, type) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type || 'sine'
      osc.frequency.setValueAtTime(freq, at)
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 1.45), at + dur * 0.55)
      gain.gain.setValueAtTime(Math.max(0.0001, peak), at)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(at)
      osc.stop(at + dur + 0.02)
      return { osc, gain }
    }

    function beep(volume, scene) {
      try {
        const ctx = audioContext()
        if (!ctx) return
        try {
          if (ctx.state === 'suspended' && ctx.resume) ctx.resume()
        } catch {}
        const peak = Math.max(0.0001, Number(volume) || 0.3) * 0.25
        const t0 = ctx.currentTime + 0.01
        const nodes = []
        const add = (freq, at, dur, level, type) => nodes.push(tone(ctx, freq, at, dur, level, type))
        if (scene === 'click') {
          add(900, t0, 0.1, peak, 'triangle')
        } else if (scene === 'warn') {
          add(520, t0, 0.18, peak)
          add(392, t0 + 0.14, 0.22, peak * 0.9)
        } else if (scene === 'greet') {
          add(659, t0, 0.2, peak)
          add(988, t0 + 0.09, 0.28, peak)
        } else if (scene === 'peak') {
          /* 峰谷切换：三连上行，和问候的二音区分开 */
          add(587, t0, 0.16, peak)
          add(784, t0 + 0.12, 0.2, peak * 0.9)
          add(880, t0 + 0.26, 0.3, peak * 0.8)
        } else {
          add(760, t0, 0.32, peak)
        }
        setVoice(scene, {
          stop() {
            const now = ctx.currentTime
            for (const { osc, gain } of nodes) {
              try {
                const level = gain.gain.value
                gain.gain.cancelScheduledValues(now)
                gain.gain.setValueAtTime(level, now)
                gain.gain.linearRampToValueAtTime(0.0001, now + 0.01)
              } catch {}
              try {
                osc.stop(now + 0.02)
              } catch {}
            }
          }
        })
      } catch {}
    }

    /* 解码后的音频缓存：scene -> { key, buffer }；key 用文件 rev，换文件自然失效 */
    const soundBuffers = new Map()
    const soundLoading = new Map()
    /* 每个场景最近一次播放请求的序号：首次解码期间连点只放最新那一次，避免叠成一片 */
    const soundPlaySeq = new Map()

    function soundUrl(scene, meta) {
      return API + '/sound?scene=' + encodeURIComponent(scene) + '&v=' + encodeURIComponent(String((meta && meta.rev) || '0'))
    }

    function loadSoundBuffer(scene, meta) {
      const ctx = audioContext()
      if (!ctx || !meta) return Promise.resolve(null)
      const key = String(meta.rev || '')
      const hit = soundBuffers.get(scene)
      if (hit && hit.key === key) return Promise.resolve(hit.buffer)
      const pending = soundLoading.get(scene)
      if (pending && pending.key === key) return pending.promise
      const promise = (async () => {
        const res = await fetch(soundUrl(scene, meta), { cache: 'no-cache' })
        if (!res.ok) return null
        const raw = await res.arrayBuffer()
        if (!raw || !raw.byteLength) return null
        try {
          return await ctx.decodeAudioData(raw.slice(0))
        } catch {
          return null
        }
      })()
        .then((buffer) => {
          soundLoading.delete(scene)
          if (buffer) soundBuffers.set(scene, { key, buffer })
          return buffer || null
        })
        .catch(() => {
          soundLoading.delete(scene)
          return null
        })
      soundLoading.set(scene, { key, promise })
      return promise
    }

    function playBuffer(scene, buffer, volume) {
      const ctx = audioContext()
      if (!ctx || !buffer) return false
      try {
        try {
          if (ctx.state === 'suspended' && ctx.resume) ctx.resume()
        } catch {}
        const src = ctx.createBufferSource()
        const gain = ctx.createGain()
        src.buffer = buffer
        gain.gain.value = Math.max(0, Math.min(1, Number(volume) || 0))
        src.connect(gain)
        gain.connect(ctx.destination)
        const voice = {
          stop() {
            const now = ctx.currentTime
            try {
              gain.gain.cancelScheduledValues(now)
              gain.gain.setValueAtTime(gain.gain.value, now)
              gain.gain.linearRampToValueAtTime(0.0001, now + 0.01)
            } catch {}
            try {
              src.stop(now + 0.02)
            } catch {}
          }
        }
        src.onended = () => {
          if (activeVoices.get(scene) === voice) activeVoices.delete(scene)
        }
        setVoice(scene, voice)
        src.start(0)
        return true
      } catch {
        return false
      }
    }

    /**
     * 按场景播放一次。
     * opts.force = 试听 / 刚上传完：跳过场景开关（总开关和音量仍然生效）。
     * opts.settings / opts.sounds = 用这份配置而不是最近一次渲染的（刚上传完立刻回放用）。
     */
    /** 夜间免打扰：quietFrom / quietTo 是本地时间 HH:MM，from > to 表示跨午夜 */
    function inQuietHours(settings, now) {
      if (!settings) return false
      const from = String(settings.quietFrom || '')
      const to = String(settings.quietTo || '')
      if (!/^\d{2}:\d{2}$/.test(from) || !/^\d{2}:\d{2}$/.test(to)) return false
      const d = new Date(now == null ? Date.now() : now)
      const cur = d.getHours() * 60 + d.getMinutes()
      const a = Number(from.slice(0, 2)) * 60 + Number(from.slice(3, 5))
      const b = Number(to.slice(0, 2)) * 60 + Number(to.slice(3, 5))
      if (a === b) return false
      return a < b ? cur >= a && cur < b : cur >= a || cur < b
    }

    /** 系统通知：优先用浏览器 Notification（Electron 里带应用身份），不可用再退回宿主推 Windows 通知 */
    function notifyDesktop(title, body, settings) {
      try {
        if (!settings || settings.notifyDesktop !== true) return
        if (inQuietHours(settings)) return
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try {
            new Notification(String(title || ''), { body: String(body || '') })
            return
          } catch {}
        }
        fetch(API + '/notify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: String(title || ''), body: String(body || '') })
        }).catch(() => {})
      } catch {}
    }

    function playScene(scene, opts) {
      const o = opts || {}
      const settings = o.settings || soundState.settings
      const sounds = o.sounds || soundState.sounds
      if (!o.force) {
        if (!settings || settings.soundOn === false) return
        /* 试听（force）不受免打扰限制，正常事件静默 */
        if (inQuietHours(settings)) return
        const key = SOUND_ENABLED_KEY[scene]
        if (key && settings[key] === false) return
      }
      const raw = Number(settings && settings.soundVolume)
      const volume = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : soundSpec().volume
      const meta = sounds && sounds[scene]
      if (!meta) {
        beep(volume, scene)
        return
      }
      /* 已解码好的直接同步起播：新的一次会先打断同场景的上一路 */
      const ready = soundBuffers.get(scene)
      if (ready && ready.key === String(meta.rev || '')) {
        if (!playBuffer(scene, ready.buffer, volume)) beep(volume, scene)
        return
      }
      const seq = (soundPlaySeq.get(scene) || 0) + 1
      soundPlaySeq.set(scene, seq)
      loadSoundBuffer(scene, meta).then((buffer) => {
        /* 首次解码期间又点了几次：只放最新那一次，别叠成一团 */
        if (soundPlaySeq.get(scene) !== seq) return
        if (buffer) {
          if (!playBuffer(scene, buffer, volume)) beep(volume, scene)
        } else {
          beep(volume, scene)
        }
      })
    }

    /* ---------------- 主题 ---------------- */

    const T = {
      bg: 'var(--dsw-alias-bg-layer-2, #ffffff)',
      bgSoft: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
      border: 'var(--dsw-alias-border-l1, rgba(15,23,42,0.10))',
      borderSoft: 'var(--dsw-alias-border-l2, rgba(15,23,42,0.06))',
      text: 'var(--dsw-alias-label-primary, #0f172a)',
      sub: 'var(--dsw-alias-label-secondary, #64748b)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
      brandSoft: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 14%, transparent)',
      ok: 'var(--dsw-alias-state-success-primary, #16a34a)',
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      err: 'var(--dsw-alias-state-error-primary, #dc2626)'
    }

    /* ---------------- 主题覆盖 ----------------
       auto：完全用 DSH 自己的 token；light / dark：在插件根节点上覆盖这几个
       alias 变量，挂件、面板、菜单和设置页一起变。 */
    const THEME_LIGHT = {
      '--dsw-alias-bg-layer-2': '#ffffff',
      '--dsw-alias-bg-layer-1': '#f5f6f8',
      '--dsw-alias-border-l1': 'rgba(15,23,42,0.16)',
      '--dsw-alias-border-l2': 'rgba(15,23,42,0.09)',
      '--dsw-alias-label-primary': '#0f172a',
      '--dsw-alias-label-secondary': '#5a6472',
      '--dsw-alias-brand-primary': '#2563eb'
    }
    const THEME_DARK = {
      '--dsw-alias-bg-layer-2': '#1c2027',
      '--dsw-alias-bg-layer-1': '#242932',
      '--dsw-alias-border-l1': 'rgba(255,255,255,0.20)',
      '--dsw-alias-border-l2': 'rgba(255,255,255,0.11)',
      '--dsw-alias-label-primary': '#e9edf4',
      '--dsw-alias-label-secondary': '#a4adbb',
      '--dsw-alias-brand-primary': '#6aa2ff'
    }
    const EMPTY_THEME = {}
    function themeVars(settings) {
      const mode = settings && settings.theme
      if (mode === 'light') return THEME_LIGHT
      if (mode === 'dark') return THEME_DARK
      /* auto：一个 token 都不覆盖，直接吃 DSH 自己的变量——
         在 DSH 通用设置里切浅色/深色时 CSS 变量当场生效，不用等挂件重渲染 */
      return EMPTY_THEME
    }


    const FIELD_OPTIONS = [
      { id: 'balance', label: tt('余额') },
      { id: 'today', label: tt('今日已用') },
      { id: 'estimate', label: tt('本机估算') },
      { id: 'turn', label: tt('本轮消耗') },
      { id: 'peak', label: tt('峰谷倒计时') }
    ]

    function linkStyle() {
      return {
        appearance: 'none',
        cursor: 'pointer',
        border: '1px solid ' + T.border,
        borderRadius: 8,
        padding: '4px 9px',
        fontSize: 11,
        color: T.brand,
        textDecoration: 'none'
      }
    }

    const cardStyle = {
      width: 328,
      maxHeight: 'min(70vh, 560px)',
      overflow: 'auto',
      padding: '12px 13px 13px',
      borderRadius: 16,
      background: T.bg,
      border: '1px solid ' + T.border,
      boxShadow: '0 18px 48px rgba(15,23,42,0.22), 0 2px 6px rgba(15,23,42,0.08)',
      color: T.text,
      fontSize: 12,
      lineHeight: 1.5,
      pointerEvents: 'auto',
      backdropFilter: 'blur(8px)'
    }

    function Row(props) {
      return h(
        'div',
        {
          style: Object.assign(
            { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
            props.style || null
          )
        },
        props.children
      )
    }

    function Label(props) {
      return h('span', { style: { color: T.sub, fontSize: 11 } }, props.children)
    }

    function Btn(props) {
      const [hover, setHover] = useState(false)
      return h(
        'button',
        {
          type: 'button',
          onClick: props.onClick,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          title: props.title || '',
          className: typeof props.active === 'boolean' ? 'dsh-ds-whale-chip' : 'dsh-ds-whale-softbtn',
          'data-active': props.active ? '1' : '0',
          style: Object.assign(
            typeof props.active === 'boolean'
              ? {
                  appearance: 'none',
                  cursor: 'pointer',
                  font: 'inherit',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  height: 26,
                  minWidth: 0,
                  padding: '0 10px',
                  borderRadius: 999,
                  border:
                    '1px solid color-mix(in srgb, ' +
                    (props.active ? 'rgba(59,130,246,0.62)' : T.text + ' 26%') +
                    ', transparent)',
                  background: props.active
                    ? 'rgba(59,130,246,0.20)'
                    : 'color-mix(in srgb, ' + T.text + ' 7%, transparent)',
                  color: T.text,
                  fontSize: 11,
                  fontWeight: props.active ? 600 : 500,
                  lineHeight: 1,
                  whiteSpace: 'nowrap',
                  transition: 'background 140ms ease, border-color 140ms ease, color 140ms ease'
                }
              : {
                  appearance: 'none',
                  cursor: 'pointer',
                  border: '1px solid color-mix(in srgb, ' + T.text + ' 26%, transparent)',
                  background: hover ? 'color-mix(in srgb, ' + T.text + ' 10%, transparent)' : 'transparent',
                  color: props.tone === 'err' ? T.err : props.tone === 'brand' ? T.brand : T.text,
                  borderRadius: 8,
                  padding: '4px 9px',
                  fontSize: 11,
                  lineHeight: 1.4,
                  transition: 'background 120ms ease, border-color 120ms ease'
                },
            props.style || null
          )
        },
        props.children
      )
    }

    function Toggle(props) {
      const on = !!props.value
      return h(
        'button',
        {
          type: 'button',
          onClick: () => props.onChange(!on),
          style: {
            appearance: 'none',
            cursor: 'pointer',
            width: 34,
            height: 19,
            borderRadius: 999,
            border: '1px solid ' + (on ? '#3b82f6' : 'rgba(148,163,184,0.68)'),
            background: on ? '#3b82f6' : 'rgba(148,163,184,0.32)',
            position: 'relative',
            transition: 'all 140ms ease',
            padding: 0
          }
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: on ? 17 : 2,
            width: 13,
            height: 13,
            borderRadius: 999,
            background: '#fff',
            boxShadow: '0 1px 2px rgba(15,23,42,0.30)',
            transition: 'left 140ms ease'
          }
        })
      )
    }

    function Slider(props) {
      return h('input', {
        type: 'range',
        min: props.min,
        max: props.max,
        step: props.step || 0.01,
        value: props.value,
        onChange: (e) => props.onChange(Number(e.target.value)),
        style: { width: 150, accentColor: T.brand, cursor: 'pointer' }
      })
    }

    /* ---------------- 尺寸预览总线 ----------------
       设置页里的「形象大小」是拖动时逐格变化的，但真正落盘要等松手。
       中间这段（外加 4s 轮询的空窗）如果只等 /state 回包，鲸鱼就会先跳回旧尺寸
       再跳到新尺寸。所以设置页拖动时往这条总线上广播一个预览值，
       WhaleDock 订着它先把自己画成目标尺寸，等服务端值追上就撤掉预览。 */
    const scalePreviewListeners = new Set()

    function emitScalePreview(v) {
      for (const fn of Array.from(scalePreviewListeners)) {
        try {
          fn(v)
        } catch {}
      }
    }

    function subscribeScalePreview(fn) {
      scalePreviewListeners.add(fn)
      return () => {
        scalePreviewListeners.delete(fn)
      }
    }

    /* ---------------- 收起条大小预览总线 ----------------
       设置页拖「收起条大小」时，挂件那边的 4s 轮询还没回来；
       先广播目标倍率，收起条当场变大变小，等服务端值追上或超时再撤。 */
    const railPreviewListeners = new Set()

    function emitRailPreview(v) {
      for (const fn of Array.from(railPreviewListeners)) {
        try {
          fn(v)
        } catch {}
      }
    }

    function subscribeRailPreview(fn) {
      railPreviewListeners.add(fn)
      return () => {
        railPreviewListeners.delete(fn)
      }
    }

    /* ---------------- 主题预览总线 ----------------
       点「浅色 / 深色」时先本地生效：不等 profile 写盘，也不等挂件下一轮 4s 轮询。 */
    const themePreviewListeners = new Set()

    function emitThemePreview(v) {
      for (const fn of Array.from(themePreviewListeners)) {
        try {
          fn(v)
        } catch {}
      }
    }

    function subscribeThemePreview(fn) {
      themePreviewListeners.add(fn)
      return () => {
        themePreviewListeners.delete(fn)
      }
    }
    /* ---------------- 音效设置预览总线 ----------------
       设置页里一改音效开关/音量，鲸鱼那边的 4s 轮询还没回来；
       不先广播一下的话，用户「关掉点击音效 → 立刻点一下」会发现还在响。
       广播的补丁只补音效相关字段，等服务端值追上就撤掉。 */
    const soundPreviewListeners = new Set()
    const soundPreviewPatch = {}

    function emitSoundPreview(patch) {
      if (!patch || typeof patch !== 'object') return
      Object.assign(soundPreviewPatch, patch)
      for (const fn of Array.from(soundPreviewListeners)) {
        try {
          fn(soundPreviewPatch)
        } catch {}
      }
    }

    function subscribeSoundPreview(fn) {
      soundPreviewListeners.add(fn)
      /* 补齐：订阅得比广播晚时，先把还挂着的补丁交付一次 */
      try {
        if (Object.keys(soundPreviewPatch).length) fn(soundPreviewPatch)
      } catch {}
      return () => {
        soundPreviewListeners.delete(fn)
      }
    }

    /** 服务端值追上后把补丁清掉，别在重挂载时盖住新设置 */
    function clearSoundPreview(keys) {
      const list = Array.isArray(keys) ? keys : Object.keys(soundPreviewPatch)
      for (const key of list) delete soundPreviewPatch[key]
    }

    /* 上传/恢复默认之后，设置页手里的 sounds 快照比鲸鱼下一次轮询更新：
       先把它广播过去，点击音效才能立刻换成新文件（而不是等 4s）。 */
    const soundFilesListeners = new Set()
    let soundFilesSnapshot = null

    function emitSoundFiles(snapshot) {
      soundFilesSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : {}
      for (const fn of Array.from(soundFilesListeners)) {
        try {
          fn(soundFilesSnapshot)
        } catch {}
      }
    }

    function subscribeSoundFiles(fn) {
      soundFilesListeners.add(fn)
      try {
        if (soundFilesSnapshot) fn(soundFilesSnapshot)
      } catch {}
      return () => {
        soundFilesListeners.delete(fn)
      }
    }

    function clearSoundFiles() {
      soundFilesSnapshot = null
    }

    /* 上传/恢复默认之后，设置页手里的 avatars 快照比鲸鱼下一次轮询更新：
       先广播过去，形象立刻换（不用等 4s 轮询）。 */
    const avatarFilesListeners = new Set()
    let avatarFilesSnapshot = null

    function emitAvatarFiles(snapshot) {
      avatarFilesSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : {}
      for (const fn of Array.from(avatarFilesListeners)) {
        try {
          fn(avatarFilesSnapshot)
        } catch {}
      }
    }

    function subscribeAvatarFiles(fn) {
      avatarFilesListeners.add(fn)
      try {
        if (avatarFilesSnapshot) fn(avatarFilesSnapshot)
      } catch {}
      return () => {
        avatarFilesListeners.delete(fn)
      }
    }

    function clearAvatarFiles() {
      avatarFilesSnapshot = null
    }

    /* ---------------- 自定义立绘 ----------------
       设置里直接上传：浏览器解码 -> 自动去白边 -> 按内容裁成正方形 -> 出 512 / 128（calm 还有 64）
       三张 PNG -> 宿主落盘。整条链不依赖任何图像库，也没有需要手动跑的脚本。
       纯像素部分（avatarMatte / avatarSquare）刻意不碰 DOM：tools/avatar-selftest 会把这段
       原样抽出来跑真图自测，改算法时记得同步跑一遍。 */

    /** 原图上限 24 MB（手机直出照片也够） */
    const AVATAR_MAX_SOURCE_BYTES = 24 * 1024 * 1024
    /** 六种状态的上传文案 */
    const AVATAR_LABELS = {
      calm: { title: '待机立绘', hint: '平时待机、面板与设置页里的主形象' },
      angry: { title: '气鼓鼓', hint: '戳一下、余额告警时用' },
      blush: { title: '脸红说话', hint: '每轮播报、气泡说话时用' },
      panic: { title: '慌张', hint: '余额跌破预警线时用' },
      greet: { title: '打招呼', hint: '打开 DSH 按昵称问好时用' },
      think: { title: '托腮思考', hint: '查天气、思考中时用' }
    }

    /* ===== avatar-pipeline:begin ===== */

    /** 解码后先降到这个边长以内：1024 的图不动，4000px 的图也不至于把主线程卡住 */
    const AVATAR_MAX_SIDE = 1400

    /** 数字夹取：非法值回落到 fallback */
    function avatarNum(v, lo, hi, fallback) {
      const n = Number(v)
      if (!Number.isFinite(n)) return fallback
      return n < lo ? lo : n > hi ? hi : n
    }

    function avatarByte(v) {
      return v < 0 ? 0 : v > 255 ? 255 : Math.round(v)
    }

    /**
     * 沿最外 2px 采样背景：中位色、噪声、近背景比例、边界透明比例。
     * 只采边框，不碰人物主体。
     */
    function avatarBorderStats(data, w, h) {
      const rs = []
      const gs = []
      const bs = []
      let alphaLow = 0
      let samples = 0
      const step = Math.max(1, Math.floor(Math.min(w, h) / 160))
      const ring = Math.min(2, Math.max(1, Math.floor(Math.min(w, h) / 8)))
      /* 四条边分开采样：纯色背景四条边的中位色几乎一样，渐变 / 照片背景会明显不同 */
      const sides = { top: [], bottom: [], left: [], right: [] }
      const push = (x, y, side) => {
        const p = (y * w + x) * 4
        samples++
        if (data[p + 3] < 24) {
          alphaLow++
          return
        }
        rs.push(data[p])
        gs.push(data[p + 1])
        bs.push(data[p + 2])
        if (side) sides[side].push([data[p], data[p + 1], data[p + 2]])
      }
      for (let y = 0; y < h; y += step) {
        for (let k = 0; k < ring; k++) {
          push(k, y, 'left')
          push(w - 1 - k, y, 'right')
        }
      }
      for (let x = 0; x < w; x += step) {
        for (let k = 0; k < ring; k++) {
          push(x, k, 'top')
          push(x, h - 1 - k, 'bottom')
        }
      }
      const median = (arr) => {
        if (!arr.length) return 255
        arr.sort((a, b) => a - b)
        return arr[Math.floor(arr.length / 2)]
      }
      const r = median(rs)
      const g = median(gs)
      const b = median(bs)
      const medianColor = (list) => {
        if (!list.length) return null
        const rr = []
        const gg = []
        const bb = []
        for (const item of list) {
          rr.push(item[0])
          gg.push(item[1])
          bb.push(item[2])
        }
        return [median(rr), median(gg), median(bb)]
      }
      const sideColors = ['top', 'bottom', 'left', 'right'].map((key) => medianColor(sides[key])).filter(Boolean)
      let sideSpread = 0
      for (let i = 0; i < sideColors.length; i++) {
        for (let j = i + 1; j < sideColors.length; j++) {
          const d = Math.max(
            Math.abs(sideColors[i][0] - sideColors[j][0]),
            Math.abs(sideColors[i][1] - sideColors[j][1]),
            Math.abs(sideColors[i][2] - sideColors[j][2])
          )
          if (d > sideSpread) sideSpread = d
        }
      }
      let near = 0
      let dev = 0
      const opaque = rs.length
      for (let i = 0; i < opaque; i++) {
        const d = Math.max(Math.abs(rs[i] - r), Math.abs(gs[i] - g), Math.abs(bs[i] - b))
        if (d <= 36) near++
        dev += d
      }
      return {
        r: r,
        g: g,
        b: b,
        luma: 0.299 * r + 0.587 * g + 0.114 * b,
        /* 背景是否中性（白 / 灰 / 米白）；带明显颜色的浅色渐变多半是照片，不抠 */
        chroma: Math.max(r, g, b) - Math.min(r, g, b),
        /* 四边中位色的最大差异：<= 28 视为纯色背景（什么颜色都行），大差异按渐变 / 照片处理 */
        sideSpread: sideSpread,
        alphaLowRatio: samples ? alphaLow / samples : 0,
        nearRatio: opaque ? near / opaque : 0,
        noise: opaque ? dev / opaque : 0
      }
    }

    /** 找 alpha 包围盒（阈值 16：抠图羽化留下的极淡边不算人） */
    function avatarBbox(data, w, h) {
      let minX = w
      let minY = h
      let maxX = -1
      let maxY = -1
      for (let y = 0; y < h; y++) {
        const row = y * w
        for (let x = 0; x < w; x++) {
          if (data[(row + x) * 4 + 3] > 16) {
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
      }
      if (maxX < 0) return { x0: 0, y0: 0, x1: w - 1, y1: h - 1, empty: true }
      return { x0: minX, y0: minY, x1: maxX, y1: maxY, empty: false }
    }

    /**
     * 去白边（原地改 data）：
     *   - 边界过半透明：只把半透明像素里的白色成分剥掉，然后按 alpha 裁；
     *   - 不透明浅色背景（白 / 米白 / 浅灰）或纯色背景（蓝 / 绿 / 粉 / 深灰等）：
     *     从四边泛洪抠掉与边界连通的背景，再按 B→F 投影重算边缘 alpha、去掉混进去的背景色；
     *   - 渐变 / 实景照片背景：一个像素都不动，只按内容裁（避免把人物一起吃掉）。
     * 泛洪只看「和边界连通」的背景，所以人物身上封闭的白围裙 / 白袜子不会被误伤。
     */
    function avatarMatte(data, w, h, options) {
      const opts = options || {}
      const allowMatte = opts.matte !== false
      const stats = avatarBorderStats(data, w, h)
      const total = w * h
      let removed = 0
      let matted = false

      if (stats.alphaLowRatio > 0.5) {
        /* 已经有 alpha：只收拾「紧挨透明区、且偏白」的那一圈半透明像素。
           图片内部的半透明（阴影、发光、发丝）一个像素都不碰，免得把原画颜色改掉。 */
        for (let y = 1; y < h - 1; y++) {
          const row = y * w
          for (let x = 1; x < w - 1; x++) {
            const p = (row + x) * 4
            const a = data[p + 3]
            if (!a || a === 255) continue
            if (Math.min(data[p], data[p + 1], data[p + 2]) < 180) continue
            const edge =
              data[p - 1] < 16 || data[p + 7] < 16 || data[p - w * 4 + 3] < 16 || data[p + w * 4 + 3] < 16
            if (!edge) continue
            const af = a / 255
            data[p] = avatarByte((data[p] - (1 - af) * 255) / af)
            data[p + 1] = avatarByte((data[p + 1] - (1 - af) * 255) / af)
            data[p + 2] = avatarByte((data[p + 2] - (1 - af) * 255) / af)
          }
        }
      } else if (
        allowMatte &&
        stats.nearRatio >= 0.5 &&
        ((stats.luma >= 188 && stats.chroma <= 22) || (stats.nearRatio >= 0.68 && stats.sideSpread <= 28))
      ) {
        const bgR = stats.r
        const bgG = stats.g
        const bgB = stats.b
        const lightBg = stats.luma >= 188 && stats.chroma <= 22
        const tol = avatarNum(14 + stats.noise * 2.5, 14, 48, 24)
        const isBg = (i) => {
          const p = i * 4
          if (data[p + 3] < 12) return true
          const r = data[p]
          const g = data[p + 1]
          const b = data[p + 2]
          /* 离采样到的背景色够近就算背景：白底 / 纯蓝 / 纯绿 / 深灰都走这一条 */
          const d = Math.max(Math.abs(r - bgR), Math.abs(g - bgG), Math.abs(b - bgB))
          if (d <= tol) return true
          /* 浅色背景额外放宽一点：JPEG 噪点会把白压成 245 左右 */
          if (lightBg) {
            const mn = r < g ? (r < b ? r : b) : g < b ? g : b
            const mx = r > g ? (r > b ? r : b) : g > b ? g : b
            const chroma = mx - mn
            if (mn >= 243 && chroma <= 16) return true
            if (mn >= 205 && chroma <= 20) return true
          }
          return false
        }
        const mask = new Uint8Array(total)
        const stack = new Int32Array(total)
        let sp = 0
        const seed = (i) => {
          if (mask[i] || !isBg(i)) return
          mask[i] = 1
          stack[sp++] = i
        }
        for (let x = 0; x < w; x++) {
          seed(x)
          seed((h - 1) * w + x)
        }
        for (let y = 0; y < h; y++) {
          seed(y * w)
          seed(y * w + w - 1)
        }
        let bgCount = sp
        while (sp > 0) {
          const i = stack[--sp]
          const x = i % w
          const y = (i - x) / w
          if (x > 0) {
            const n = i - 1
            if (!mask[n] && isBg(n)) {
              mask[n] = 1
              stack[sp++] = n
              bgCount++
            }
          }
          if (x < w - 1) {
            const n = i + 1
            if (!mask[n] && isBg(n)) {
              mask[n] = 1
              stack[sp++] = n
              bgCount++
            }
          }
          if (y > 0) {
            const n = i - w
            if (!mask[n] && isBg(n)) {
              mask[n] = 1
              stack[sp++] = n
              bgCount++
            }
          }
          if (y < h - 1) {
            const n = i + w
            if (!mask[n] && isBg(n)) {
              mask[n] = 1
              stack[sp++] = n
              bgCount++
            }
          }
        }
        removed = bgCount / total
        /* 全吃光或几乎没吃到 -> 判定失败，保持原图更安全 */
        if (bgCount > 0 && removed <= 0.995 && removed >= 0.005) {
          matted = true
          for (let i = 0; i < total; i++) {
            if (mask[i]) data[i * 4 + 3] = 0
          }
          /* 紧挨背景的两圈像素：按「离背景多近」重算 alpha，并把白色成分剥掉 */
          let band = new Uint8Array(total)
          for (let pass = 0; pass < 2; pass++) {
            const next = new Uint8Array(total)
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const i = y * w + x
                if (mask[i] || band[i] || next[i]) continue
                const nearBg =
                  (x > 0 && (mask[i - 1] || band[i - 1])) ||
                  (x < w - 1 && (mask[i + 1] || band[i + 1])) ||
                  (y > 0 && (mask[i - w] || band[i - w])) ||
                  (y < h - 1 && (mask[i + w] || band[i + w]))
                if (nearBg) next[i] = 1
              }
            }
            band = next
          }
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const i = y * w + x
              if (!band[i]) continue
              /* 在紧挨着的一圈里找「离背景最远」的前景色，按 B→F 这条线求混合比例：
                  P = a*F + (1-a)*B  =>  a = dot(B-P, B-F) / |B-F|²
                 白底、蓝底、绿幕、深灰底都用同一个公式，不再假设背景一定是白色。 */
              let fr = bgR
              let fg = bgG
              let fb = bgB
              let best = -1
              for (let dy = -3; dy <= 3; dy++) {
                const ny = y + dy
                if (ny < 0 || ny >= h) continue
                for (let dx = -3; dx <= 3; dx++) {
                  const nx = x + dx
                  if (nx < 0 || nx >= w) continue
                  const n = ny * w + nx
                  if (mask[n] || band[n]) continue
                  const np = n * 4
                  const d = Math.max(
                    Math.abs(data[np] - bgR),
                    Math.abs(data[np + 1] - bgG),
                    Math.abs(data[np + 2] - bgB)
                  )
                  if (d > best) {
                    best = d
                    fr = data[np]
                    fg = data[np + 1]
                    fb = data[np + 2]
                  }
                }
              }
              const p = i * 4
              const bf0 = bgR - fr
              const bf1 = bgG - fg
              const bf2 = bgB - fb
              const denom2 = bf0 * bf0 + bf1 * bf1 + bf2 * bf2
              const v0 = bgR - data[p]
              const v1 = bgG - data[p + 1]
              const v2 = bgB - data[p + 2]
              let a
              if (denom2 >= 900) {
                a = (v0 * bf0 + v1 * bf1 + v2 * bf2) / denom2
              } else {
                /* 前景和背景几乎同色（白甲贴白底之类）：退回「离背景多远」的比例 */
                a = Math.sqrt(v0 * v0 + v1 * v1 + v2 * v2) / Math.max(32, Math.sqrt(denom2))
              }
              if (!(a > 0)) a = 0
              if (a > 1) a = 1
              if (a <= 0.02) {
                data[p + 3] = 0
                continue
              }
              if (a >= 0.995) continue
              data[p + 3] = Math.round(a * 255)
              data[p] = avatarByte((data[p] - (1 - a) * bgR) / a)
              data[p + 1] = avatarByte((data[p + 1] - (1 - a) * bgG) / a)
              data[p + 2] = avatarByte((data[p + 2] - (1 - a) * bgB) / a)
            }
          }
        }
      }

      return { data: data, box: avatarBbox(data, w, h), matted: matted, removed: removed, stats: stats }
    }

    /**
     * bbox 居中裁正方形（四周留 pad），面积平均重采样到 size。
     * 越界部分按透明算；采样前预乘 alpha，缩小后不会浮出白边。
     */
    function avatarSquare(src, w, h, box, pad, size) {
      const bw = box.x1 - box.x0 + 1
      const bh = box.y1 - box.y0 + 1
      const side = Math.max(1, Math.ceil(Math.max(bw, bh) * (1 + pad * 2)))
      const cx = (box.x0 + box.x1 + 1) / 2
      const cy = (box.y0 + box.y1 + 1) / 2
      const sx = cx - side / 2
      const sy = cy - side / 2
      const scale = side / size
      const total = scale * scale
      const out = new Uint8ClampedArray(size * size * 4)
      for (let oy = 0; oy < size; oy++) {
        const y0 = sy + oy * scale
        const y1 = y0 + scale
        const yi0 = Math.floor(y0)
        const yi1 = Math.ceil(y1)
        for (let ox = 0; ox < size; ox++) {
          const x0 = sx + ox * scale
          const x1 = x0 + scale
          const xi0 = Math.floor(x0)
          const xi1 = Math.ceil(x1)
          let sr = 0
          let sg = 0
          let sb = 0
          let sa = 0
          let sw = 0
          for (let y = yi0; y < yi1; y++) {
            if (y < 0 || y >= h) continue
            const wy = Math.min(y1, y + 1) - Math.max(y0, y)
            if (wy <= 0) continue
            const row = y * w
            for (let x = xi0; x < xi1; x++) {
              if (x < 0 || x >= w) continue
              const wx = Math.min(x1, x + 1) - Math.max(x0, x)
              if (wx <= 0) continue
              const wgt = wx * wy
              const p = (row + x) * 4
              const a = src[p + 3] / 255
              sr += src[p] * a * wgt
              sg += src[p + 1] * a * wgt
              sb += src[p + 2] * a * wgt
              sa += a * wgt
              sw += wgt
            }
          }
          const o = (oy * size + ox) * 4
          if (!sw || !sa) {
            out[o + 3] = 0
            continue
          }
          out[o] = sr / sa
          out[o + 1] = sg / sa
          out[o + 2] = sb / sa
          out[o + 3] = Math.round((sa / total) * 255)
        }
      }
      return out
    }

    /** 浏览器解码：jpg / png / webp / bmp 都走 createImageBitmap，EXIF 方向也一起正过来 */
    async function decodeAvatarFile(file) {
      let source = null
      let cleanup = null
      try {
        if (typeof createImageBitmap === 'function') {
          try {
            source = await createImageBitmap(file, { imageOrientation: 'from-image' })
          } catch {}
          if (!source) {
            try {
              source = await createImageBitmap(file)
            } catch {}
          }
        }
        if (!source) {
          const url = URL.createObjectURL(file)
          cleanup = () => URL.revokeObjectURL(url)
          source = await new Promise((resolve, reject) => {
            const img = new Image()
            img.onload = () => resolve(img)
            img.onerror = () => reject(new Error('image-decode-failed'))
            img.src = url
          })
        }
        const w0 = source.width || source.naturalWidth || 0
        const h0 = source.height || source.naturalHeight || 0
        if (!w0 || !h0) throw new Error('image-empty')
        const scale = Math.min(1, AVATAR_MAX_SIDE / Math.max(w0, h0))
        const w = Math.max(1, Math.round(w0 * scale))
        const h = Math.max(1, Math.round(h0 * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(source, 0, 0, w, h)
        const pixels = ctx.getImageData(0, 0, w, h)
        return { data: pixels.data, w: w, h: h }
      } finally {
        if (cleanup) cleanup()
        if (source && typeof source.close === 'function') {
          try {
            source.close()
          } catch {}
        }
      }
    }

    /** RGBA -> PNG base64（浏览器编码，避免宿主装任何图像库） */
    function avatarPngBase64(rgba, size) {
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      const img = ctx.createImageData(size, size)
      img.data.set(rgba)
      ctx.putImageData(img, 0, 0)
      return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (!blob) {
            reject(new Error('encode-failed'))
            return
          }
          const reader = new FileReader()
          reader.onload = () => {
            const text = String(reader.result || '')
            const comma = text.indexOf('base64,')
            if (comma < 0) {
              reject(new Error('encode-failed'))
              return
            }
            resolve({ base64: text.slice(comma + 7), bytes: blob.size })
          }
          reader.onerror = () => reject(new Error('encode-failed'))
          reader.readAsDataURL(blob)
        }, 'image/png')
      })
    }

    /**
     * 上传链路：解码 -> 去白边 -> 裁切 -> 编码。
     * 返回 { big, small, tiny, matted, removed }，都是 base64 的 PNG。
     */
    async function buildAvatarFiles(file, options) {
      const opts = options || {}
      const pad = avatarNum(opts.pad, 0, 0.25, 0.05)
      const decoded = await decodeAvatarFile(file)
      const result = avatarMatte(decoded.data, decoded.w, decoded.h, { matte: opts.matte !== false })
      const sizes = opts.sizes || [512, 128]
      const files = {}
      for (const size of sizes) {
        const rgba = avatarSquare(result.data, decoded.w, decoded.h, result.box, pad, size)
        files[size] = await avatarPngBase64(rgba, size)
      }
      return {
        big: files[512] ? files[512].base64 : '',
        small: files[128] ? files[128].base64 : '',
        tiny: files[64] ? files[64].base64 : '',
        matted: !!result.matted,
        removed: result.removed
      }
    }

    /* ===== avatar-pipeline:end ===== */


    /**
     * 带本地草稿的 range。
     * 以前滑块把 value 直接绑在服务端回的 state 上：每挪一格就发一次
     * POST /settings，等宿主写完 profile、再回一份整页 state，滑块才前进一格 ——
     * 拇指被一次次拉回去，看着就是一帧一帧地蹦。
     * 现在拖动只改本地草稿（跟手），停手 200ms 或松手才真正落盘。
     */
    function RangeField(props) {
      const { value, min, max, step, onCommit, onPreview, width, suffix, decimals } = props
      const [draft, setDraft] = useState(value)
      const draftRef = useRef(value)
      const lastCommit = useRef(value)
      const timer = useRef(0)
      const dragging = useRef(false)

      const commit = (v) => {
        if (!Number.isFinite(v)) return
        if (v === lastCommit.current) return
        lastCommit.current = v
        if (typeof onCommit === 'function') onCommit(v)
      }

      /* 服务端值变了（别的入口/别的窗口改的）才回写草稿；
         拖动中、或者还有一笔待落盘的防抖，就完全不要动草稿 ——
         4s 轮询回来的是旧值，抢过来会让松手时提交成旧尺寸 */
      useEffect(() => {
        if (dragging.current || timer.current) return
        draftRef.current = value
        lastCommit.current = value
        setDraft(value)
      }, [value])

      useEffect(
        () => () => {
          if (timer.current) window.clearTimeout(timer.current)
        },
        []
      )

      const settle = () => {
        dragging.current = false
        if (timer.current) {
          window.clearTimeout(timer.current)
          timer.current = 0
        }
        commit(draftRef.current)
      }

      const shown = Number.isFinite(Number(draft)) ? Number(draft) : Number(value) || 0

      return h(
        React.Fragment,
        null,
        h('input', {
          type: 'range',
          min,
          max,
          step: step || 0.01,
          value: draft,
          onPointerDown: () => {
            dragging.current = true
          },
          onPointerUp: settle,
          onPointerCancel: settle,
          /* 键盘调：方向键会连发 keydown，松手（keyup）才落盘 */
          onKeyDown: () => {
            dragging.current = true
          },
          onKeyUp: settle,
          onBlur: settle,
          onChange: (e) => {
            const v = Number(e.target.value)
            draftRef.current = v
            setDraft(v)
            if (typeof onPreview === 'function') onPreview(v)
            /* 兜底：指针在滑块外面松开时 pointerup 收不到，停手 200ms 也落一次盘 */
            if (timer.current) window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => {
              timer.current = 0
              commit(draftRef.current)
            }, 200)
          },
          style: { width: width || 150, accentColor: T.brand, cursor: 'pointer' }
        }),
        suffix
          ? h(
              'span',
              { style: { fontSize: 12, color: T.sub, width: 38, textAlign: 'right' } },
              shown.toFixed(decimals == null ? 2 : decimals) + suffix
            )
          : null
      )
    }

    /* ---------------- 当前思考 / 对话：同一只气泡里的打字机 ---------------- */

    function LivePanel(props) {
      const snap = props.snap || null
      const reasoning = String((snap && snap.reasoning) || '')
      const reply = String((snap && snap.text) || '')
      const [shownR, setShownR] = useState(0)
      const [shownT, setShownT] = useState(0)
      const prevR = useRef('')
      const prevT = useRef('')
      const boxRef = useRef(null)

      /* 目标文本变了：追加就接着打；换了一轮 / 服务端截尾就从头开始 */
      useEffect(() => {
        if (!reasoning.startsWith(prevR.current)) setShownR(0)
        else setShownR((n) => Math.min(n, reasoning.length))
        prevR.current = reasoning
      }, [reasoning])
      useEffect(() => {
        if (!reply.startsWith(prevT.current)) setShownT(0)
        else setShownT((n) => Math.min(n, reply.length))
        prevT.current = reply
      }, [reply])

      /* 26ms 打一个字；积压多的时候稍微加速追上去，不要永远落后模型 */
      useEffect(() => {
        if (shownR >= reasoning.length && shownT >= reply.length) return undefined
        const timer = window.setTimeout(() => {
          setShownR((n) => {
            if (n >= reasoning.length) return n
            const left = reasoning.length - n
            return Math.min(reasoning.length, n + (left > 160 ? Math.ceil(left / 80) : 1))
          })
          setShownT((n) => {
            if (n >= reply.length) return n
            const left = reply.length - n
            return Math.min(reply.length, n + (left > 160 ? Math.ceil(left / 80) : 1))
          })
        }, 26)
        return () => window.clearTimeout(timer)
      }, [shownR, shownT, reasoning, reply])

      /* 打字机边打边跟着滚到最新一行 */
      useEffect(() => {
        const el = boxRef.current
        if (!el) return
        try {
          el.scrollTop = el.scrollHeight
        } catch {}
      }, [shownR, shownT, reasoning, reply])

      const labelStyle = {
        display: 'block',
        width: 'fit-content',
        position: 'sticky',
        top: 0,
        zIndex: 2,
        marginBottom: 1,
        padding: '0 5px',
        borderRadius: 4,
        background: T.bg,
        fontSize: 10,
        fontWeight: 700,
        lineHeight: 1.6,
        color: T.sub
      }
      const body = []
      if (reasoning) {
        body.push(
          h(
            'div',
            { key: 'reason', style: { marginBottom: reply ? 7 : 0 } },
            h('div', { key: 'label', style: labelStyle }, tt('思考')),
            h(
              'div',
              { key: 'text', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              reasoning.slice(0, shownR) + (shownR < reasoning.length ? '▍' : '')
            )
          )
        )
      }
      if (reply) {
        body.push(
          h(
            'div',
            { key: 'reply' },
            h('div', { key: 'label', style: labelStyle }, tt('对话')),
            h(
              'div',
              { key: 'text', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: T.text } },
              reply.slice(0, shownT) + (shownT < reply.length ? '▍' : '')
            )
          )
        )
      }
      if (!reasoning && !reply) {
        const waiting = !snap ? tt('正在读取…') : snap.empty ? tt('等待新消息…') : snap.active ? tt('正在思考…') : tt('还没有新的思考或对话内容')
        body.push(h('div', { key: 'empty', style: { opacity: 0.8 } }, waiting))
      }
      return h(
        'div',
        {
          ref: boxRef,
          'data-dsw-live': '1',
          style: {
            height: 55,
            overflowY: 'auto',
            overflowX: 'hidden',
            marginTop: 2,
            paddingRight: 2,
            fontSize: 11.5,
            lineHeight: 1.55,
            color: T.sub,
            scrollbarWidth: 'thin'
          }
        },
        body
      )
    }

    /* ---------------- 主组件 ---------------- */

    function WhaleDock() {
      const [data, setData] = useState(null)
      syncCurrency(data)
      const [error, setError] = useState(null)
      const [open, setOpen] = useState(false)
      const [tab, setTab] = useState('home')
      const [pos, setPos] = useState(readDockPos)
      const [bubble, setBubble] = useState(null)
      const [liveSnap, setLiveSnap] = useState(null)
      const [liveDraft, setLiveDraft] = useState('')
      const [liveSending, setLiveSending] = useState(false)
      const [liveSendError, setLiveSendError] = useState('')
      const [tick, setTick] = useState(0)
      const [busy, setBusy] = useState(false)
      const [view, setView] = useState('today')
      const [history, setHistory] = useState(null)
      const [query, setQuery] = useState('')
      const [size, setSize] = useState(() => {
        try {
          const raw = window.localStorage.getItem(SIZE_KEY)
          const n = Number(raw)
          if (Number.isFinite(n) && n >= 0.6 && n <= 2) return n
        } catch {}
        return 1
      })
      const dragRef = useRef(null)
      /* 触屏长按：500ms 没移动就弹右键菜单，松手不再当成点击刷新 */
      const longPressRef = useRef({ timer: 0, fired: false })
      const lastTurnRef = useRef(null)
      const warnedRef = useRef({})
      const bubbleTimer = useRef(null)
      /* 当前气泡的权威引用：告警类气泡要靠它判断「不能被普通播报顶掉」 */
      const bubbleRef = useRef(null)
      /* 已经自动弹过「思考与对话」的轮次（sessionId:turn）；同一轮手动收起后不再吵 */
      const lastAutoLiveRef = useRef('')
      /* 峰谷切换提醒：记住已提醒过的切换时刻，4s 轮询不会重复响 */
      const peakFiredRef = useRef(0)
      /* 上一次排程的切换时刻：标签页被系统挂起、定时器没跑到时，回来靠它补一次 */
      const peakScheduledRef = useRef(0)
      /* 挂载时刻：开机问候气泡期间先不抢位置 */
      const bootAt = useRef(Date.now())
      /* 气泡最新状态：effect 里读它，避免把 bubble 塞进计时器依赖 */
      const bubbleLiveRef = useRef(null)
      bubbleLiveRef.current = bubble
      const moodTimer = useRef(null)
      const [mood, setMood] = useState('calm')
      const [hitN, setHitN] = useState(0)
      /* 刷新中：光环 + 转圈 + 角标一起上，让「正在刷新」这件事一眼可见 */
      const [refreshing, setRefreshing] = useState(false)
      /* 角标短提示：{ text, tone }，tone = brand / ok / warn / err */
      const [flash, setFlash] = useState(null)
      /* 右键菜单：{ x, y }，坐标是视口坐标 */
      const [menu, setMenu] = useState(null)
      /* 侧边隐藏：收起后只在右边缘留一条精简信息条（展开时回到原来的位置） */
      const [collapsed, setCollapsed] = useState(readCollapsed)
      const collapsedRef = useRef(false)
      collapsedRef.current = collapsed
      const [rail, setRail] = useState(readRail)
      const [railFree, setRailFree] = useState(null)
      const [snapGuide, setSnapGuide] = useState(null)
      const [hoverWhale, setHoverWhale] = useState(false)
      const [fieldShown, setFieldShown] = useState(true)
      const fieldShownRef = useRef(true)
      const fieldIdleTimer = useRef(0)
      const railDrag = useRef(null)
      const hoverHideTimer = useRef(0)
      /* 记录「和挂件有互动」：鼠标在鲸鱼/气泡/面板上移动或按下、或者从外面移进来。
         重置 10 秒计时；气泡已经收起的话顺手再展开。 */
      const wakeFieldBubble = () => {
        if (fieldIdleTimer.current) window.clearTimeout(fieldIdleTimer.current)
        fieldIdleTimer.current = window.setTimeout(() => {
          fieldIdleTimer.current = 0
          fieldShownRef.current = false
          setFieldShown(false)
        }, FIELD_IDLE_MS)
        if (!fieldShownRef.current) {
          fieldShownRef.current = true
          setFieldShown(true)
        }
      }
      /* 等第一次拿到 /state 再开始计时：轮询数据变化不算互动，不会把气泡又唤醒 */
      const dataReady = !!data
      useEffect(() => {
        if (!dataReady) return undefined
        wakeFieldBubble()
        return () => {
          if (fieldIdleTimer.current) {
            window.clearTimeout(fieldIdleTimer.current)
            fieldIdleTimer.current = 0
          }
        }
      }, [dataReady])
      /* 悬停出「收边」按钮；给鼠标留 360ms 走到按钮上，别刚露出来就消失 */
      const showWhaleHover = () => {
        if (hoverHideTimer.current) {
          window.clearTimeout(hoverHideTimer.current)
          hoverHideTimer.current = 0
        }
        setHoverWhale(true)
      }
      const hideWhaleHoverSoon = () => {
        if (hoverHideTimer.current) window.clearTimeout(hoverHideTimer.current)
        hoverHideTimer.current = window.setTimeout(() => {
          hoverHideTimer.current = 0
          setHoverWhale(false)
        }, 360)
      }
      const [weatherBusy, setWeatherBusy] = useState(false)
      /* 气泡里的城市输入：第一次用天气时直接在这儿填，不用跳设置页 */
      const [cityDraft, setCityDraft] = useState('')
      const [cityBusy, setCityBusy] = useState(false)
      const refreshLock = useRef(false)
      const lastClickAt = useRef(0)
      const flashTimer = useRef(null)
      const desktopBusyRef = useRef(false)
      const greetRef = useRef(false)
      const greetTimer = useRef(null)
      /* 气泡实测高度：鲸鱼被拖到顶部时要靠它决定气泡往上还是往下弹 */
      const bubbleBoxRef = useRef(null)
      const [bubbleH, setBubbleH] = useState(0)
      /* 设置页正在拖「形象大小」时的预览倍数：拖动期间不等 /state 轮询，
         先按预览值画，等服务端值追上来再撤掉（见下面的订阅与清除 effect） */
      const [previewScale, setPreviewScale] = useState(null)
      /* 设置页拖动「收起条大小」时的实时倍率，不等 4s 轮询 */
      const [railPreview, setRailPreview] = useState(null)
      /* 设置页刚点的主题：先本地生效，等服务端值追上再撤 */
      const [themePreview, setThemePreview] = useState(null)
      const previewNext = useRef(null)
      const previewRaf = useRef(0)
      const previewTimer = useRef(0)
      const railPreviewTimer = useRef(0)
      const themePreviewTimer = useRef(0)
      /* 设置页刚改过、还没被 4s 轮询追上的音效补丁（见 emitSoundPreview） */
      const [soundDraft, setSoundDraft] = useState({})
      /* 刚上传/恢复默认的 sounds 快照，优先于轮询里的旧文件列表 */
      const [soundFilesDraft, setSoundFilesDraft] = useState(null)
      /* 刚上传/恢复默认的立绘快照（rev），优先于轮询 */
      const [avatarFilesDraft, setAvatarFilesDraft] = useState(null)

      useEffect(() => {
        const off = subscribeSoundPreview((patch) => setSoundDraft(Object.assign({}, patch)))
        const offFiles = subscribeSoundFiles((snapshot) => setSoundFilesDraft(Object.assign({}, snapshot)))
        const offAvatars = subscribeAvatarFiles((snapshot) => setAvatarFilesDraft(Object.assign({}, snapshot)))
        return () => {
          off()
          offFiles()
          offAvatars()
        }
      }, [])

      useEffect(() => {
        const off = subscribeScalePreview((v) => {
          previewNext.current = v
          /* 一帧只画一次：高刷鼠标一次拖动能来好几个 input */
          if (!previewRaf.current) {
            previewRaf.current = window.requestAnimationFrame(() => {
              previewRaf.current = 0
              setPreviewScale(previewNext.current)
            })
          }
          if (previewTimer.current) window.clearTimeout(previewTimer.current)
          /* 兜底：写盘失败/被宿主拒了，别让鲸鱼永远卡在预览尺寸上 */
          previewTimer.current = window.setTimeout(() => setPreviewScale(null), 8000)
        })
        return () => {
          off()
          if (previewRaf.current) window.cancelAnimationFrame(previewRaf.current)
          if (previewTimer.current) window.clearTimeout(previewTimer.current)
        }
      }, [])

      /* 收起条大小：设置页拖滑块时立刻套用，别等下一轮 4s 轮询 */
      useEffect(() => {
        const off = subscribeRailPreview((v) => {
          setRailPreview(v)
          if (railPreviewTimer.current) window.clearTimeout(railPreviewTimer.current)
          /* 兜底：写盘失败时别让收起条永远卡在预览倍率上 */
          railPreviewTimer.current = window.setTimeout(() => setRailPreview(null), 8000)
        })
        return () => {
          off()
          if (railPreviewTimer.current) window.clearTimeout(railPreviewTimer.current)
        }
      }, [])

      /* 主题：设置页点了立刻换，不等下一轮 4s 轮询 */
      useEffect(() => {
        const off = subscribeThemePreview((v) => {
          setThemePreview(v)
          if (themePreviewTimer.current) window.clearTimeout(themePreviewTimer.current)
          themePreviewTimer.current = window.setTimeout(() => setThemePreview(null), 8000)
        })
        return () => {
          off()
          if (themePreviewTimer.current) window.clearTimeout(themePreviewTimer.current)
        }
      }, [])

      /* 被戳一下：立刻换成气鼓鼓的形象 + 抖一下，过一会儿自己消气 */
      const poke = useCallback(() => {
        setHitN((n) => n + 1)
        setMood('angry')
        if (moodTimer.current) window.clearTimeout(moodTimer.current)
        moodTimer.current = window.setTimeout(() => setMood('calm'), HIT_MS)
      }, [])

      useEffect(() => {
        return () => {
          if (moodTimer.current) window.clearTimeout(moodTimer.current)
          if (flashTimer.current) window.clearTimeout(flashTimer.current)
          if (greetTimer.current) window.clearTimeout(greetTimer.current)
        }
      }, [])

      const settings = (data && data.settings) || null
      /* 主题预览优先：点浅色 / 深色立刻生效 */
      const themeSettings = themePreview != null ? { theme: themePreview } : settings

      /* 减少动效：开关挂到 <html>，CSS 只命中带 dsh-ds-whale-* 类的元素 */
      useEffect(() => {
        try {
          document.documentElement.classList.toggle('dsh-ds-whale-no-motion', !!(settings && settings.noMotion))
        } catch {}
      }, [settings && settings.noMotion])
      /* 音效引擎读的是「最近一帧的配置」：effect / 回调里按场景名直接播即可。
         设置页刚改的补丁、刚上传的音效文件优先，等服务端值追上来再撤
         （否则点完开关 / 传完文件要等 4s 才生效） */
      setSoundState(
        Object.assign({}, settings, soundDraft),
        soundFilesDraft || (data && data.sounds) || {}
      )
      /* 立绘 rev：上传/恢复默认后立刻换 URL；没写过就是默认 0（包内 assets） */
      const avatars = avatarFilesDraft || (data && data.avatars) || {}
      const moodSrc = (mood, size) => avatarUrl(size, mood, avatars[mood] && avatars[mood].rev)
      const savedScale = settings ? Number(settings.scale) : NaN
      /* 拖动预览优先：设置页松手才落盘，等回包/等 4s 轮询都会让鲸鱼先跳回旧值 */
      const scale = previewScale != null ? previewScale : settings ? settings.scale : size
      LANG = resolveLang(settings)

      /* 服务端值追上预览值就撤掉预览（差 0.001 以内视为同一个尺寸） */
      useEffect(() => {
        if (previewScale == null) return
        if (!Number.isFinite(savedScale)) return
        if (Math.abs(savedScale - previewScale) < 0.001) setPreviewScale(null)
      }, [previewScale, savedScale])

      /* 服务端值追上预览值就撤掉预览，收起条回到真实设置 */
      useEffect(() => {
        if (railPreview == null) return
        const savedRail = Number(settings && settings.railScale)
        if (Number.isFinite(savedRail) && Math.abs(savedRail - railPreview) < 0.001) setRailPreview(null)
      }, [railPreview, settings])

      /* 服务端主题追上预览就撤掉 */
      useEffect(() => {
        if (themePreview == null) return
        const savedTheme = (settings && settings.theme) || 'auto'
        if (savedTheme === themePreview) setThemePreview(null)
      }, [themePreview, settings])

      /* 音效补丁：服务端值追上了就撤，免得旧补丁盖掉别处改的新设置 */
      useEffect(() => {
        if (!settings) return
        const keys = Object.keys(soundDraft)
        if (!keys.length) return
        const caught = keys.every((k) => String(settings[k]) === String(soundDraft[k]))
        if (caught) {
          clearSoundPreview(keys)
          setSoundDraft({})
        }
      }, [settings, soundDraft])

      /* 上传后的 sounds 快照：轮询追到同样的文件列表后撤掉 */
      useEffect(() => {
        if (!soundFilesDraft) return
        const server = (data && data.sounds) || {}
        if (JSON.stringify(server) === JSON.stringify(soundFilesDraft)) {
          clearSoundFiles()
          setSoundFilesDraft(null)
        }
      }, [data, soundFilesDraft])

      /* 上传后的立绘快照：轮询追到同样的 rev 列表后撤掉 */
      useEffect(() => {
        if (!avatarFilesDraft) return
        const server = (data && data.avatars) || {}
        if (JSON.stringify(server) === JSON.stringify(avatarFilesDraft)) {
          clearAvatarFiles()
          setAvatarFilesDraft(null)
        }
      }, [data, avatarFilesDraft])

      /* ---------------- 位置（贴边模型） ----------------
         pos 是「存档里的理想位置」，docked 是「当前视口下的生效位置」：
         渲染永远只用 docked，所以无论窗口怎么变、存档有多旧，鲸鱼都留在窗口里；
         越界只在渲染层收拢、不往回写，免得开机时「窗口还没恢复尺寸」那一瞬间
         把用户摆好的位置改小。存档只由拖拽/贴边/v1 迁移来写。 */
      const px = Math.round(WHALE_PX * (scale || 1))
      /* 气泡跟「形象大小」联动：1.0× 时 90%，1.5× 时 100%，再往上只放大立绘；
         往下最多缩到 80%。用平缓的斜率而不是直接按比例，免得小尺寸下字缩成蚂蚁。 */
      const scaleNow = Number(scale) || 1
      const bubbleZoom = Math.min(1, Math.max(0.8, 0.9 + ((scaleNow - 1) / 0.5) * 0.1))
      const vp = useViewport()
      const vw = vp.vw
      const vh = vp.vh

      const clampDock = useCallback(
        (p, w, h, tb) => {
          const topSafe = (tb || 0) + Math.max(TOP_GAP, Math.ceil(px * 0.04))
          const maxDx = Math.max(4, w - px - 4)
          const maxRy = Math.max(4, h - px - topSafe)
          const rawSide = p && p.side === 'free' ? 'free' : p && p.side === 'left' ? 'left' : 'right'
          if (rawSide === 'free') {
            const x = Number(p && p.x)
            const y = Number(p && p.y)
            const cx = Math.min(Math.max(4, Number.isFinite(x) ? x : 22), maxDx)
            const cy = Math.min(
              Math.max(topSafe, Number.isFinite(y) ? y : Math.max(topSafe, h - px - 20)),
              Math.max(topSafe, h - px - 4)
            )
            /* 保留 dx/ry 两个派生量：气泡、面板、向下空间都按 ry 算 */
            return { side: 'free', x: cx, y: cy, dx: cx, ry: Math.max(4, h - cy - px) }
          }
          const side = rawSide
          const dx = Number(p && p.dx)
          const ry = Number(p && p.ry)
          return {
            side,
            dx: Math.min(Math.max(4, Number.isFinite(dx) ? dx : 22), maxDx),
            ry: Math.min(Math.max(4, Number.isFinite(ry) ? ry : 20), maxRy)
          }
        },
        [px]
      )

      /* 视口还没量出来（首帧 0×0、窗口最小化）时直接用存档值，别按 0 尺寸把位置挤到角落 */
      const vpReady = vw >= 320 && vh >= 240
      const docked = clampDock(pos, Math.max(vw, 320), Math.max(vh, 240), vp.tb)
      /* 生效左坐标：贴左边就是 dx，贴右边换算成左偏移（渲染用 left 更好算气泡/面板朝向） */
      const effLeft =
        docked.side === 'left'
          ? docked.dx
          : docked.side === 'free'
            ? docked.x
            : Math.max(0, vw - docked.dx - px)
      const dockedLeft = effLeft + px / 2 < vw / 2
      const dockedRef = useRef(docked)
      dockedRef.current = docked

      React.useLayoutEffect(() => {
        /* 存档自愈只做两件事：把 v1 旧档迁移成 v2（需要真实视口才能判断贴哪边）。
           视口变化导致的越界只影响渲染（docked 已经收进安全区），不往存档里写，
           免得开机时「窗口还没恢复大小」那一瞬间把用户摆好的位置改小。 */
        if (!vpReady || !pos.legacy) return
        const left0 = Math.max(0, vw - pos.dx - px)
        const side = left0 + px / 2 < vw / 2 ? 'left' : 'right'
        const next = clampDock({ side, dx: side === 'left' ? left0 : pos.dx, ry: pos.ry }, vw, vh, vp.tb)
        setPos(next)
        writeDockPos(next)
      }, [pos, vpReady, vw, vh, vp.tb, clampDock, px])

      /* 轮询 */
      useEffect(() => {
        let alive = true
        const pull = async () => {
          try {
            const next = await api('/state', {})
            if (!alive) return
            setData(next)
            setError(null)
          } catch (err) {
            if (alive) setError(String((err && err.message) || err))
          }
        }
        pull()
        const id = window.setInterval(pull, 4000)
        return () => {
          alive = false
          window.clearInterval(id)
        }
      }, [])

      /* 打开「思考与对话」泡泡后快速轮询宿主快照；DSH 在后台时宿主照样在收流 */
      useEffect(() => {
        if (!bubble || bubble.kind !== 'live') return undefined
        let alive = true
        let timer = 0
        const pullLive = async () => {
          try {
            const r = await api('/live', {}, 8000)
            if (!alive) return
            if (r && r.ok !== false) {
              const snap = r.live || null
              setLiveSnap((prev) => {
                if (!snap) return prev
                if (prev && prev.version === snap.version && prev.phase === snap.phase && prev.active === snap.active) {
                  return prev
                }
                return snap
              })
            }
          } catch {}
          if (alive) timer = window.setTimeout(pullLive, 260)
        }
        pullLive()
        return () => {
          alive = false
          if (timer) window.clearTimeout(timer)
        }
      }, [bubble && bubble.kind])

      /* 对话一开始运行就自动弹出思考气泡：后台轻量轮询，每一轮只自动弹一次。
         同一轮里用户手动点「收起」后就不再打扰；下一轮开始会再次自动弹出。 */
      useEffect(() => {
        let alive = true
        let timer = 0
        const peekRunning = async () => {
          try {
            const r = await api('/live', {}, 8000)
            if (!alive) return
            const snap = r && r.ok !== false ? r.live : null
            if (snap && !snap.empty) {
              const running =
                !!snap.active ||
                snap.phase === 'waiting' ||
                snap.phase === 'thinking' ||
                snap.phase === 'replying'
              const key = String(snap.sessionId || '') + ':' + String(snap.turn == null ? '' : snap.turn)
              if (running && lastAutoLiveRef.current !== key) {
                const cur = bubbleRef.current
                if (cur && cur.kind === 'live') {
                  lastAutoLiveRef.current = key
                } else if (!(cur && (cur.tone === 'warn' || cur.critical))) {
                  lastAutoLiveRef.current = key
                  setLiveSnap(snap)
                  clearBubble()
                  popBubble({ kind: 'live', tone: 'brand', sticky: true, title: '', action: tt('收起') })
                  if (collapsedRef.current) {
                    setCollapsed(false)
                    writeCollapsed(false)
                  }
                }
              }
            }
          } catch {}
          if (alive) timer = window.setTimeout(peekRunning, 900)
        }
        peekRunning()
        return () => {
          alive = false
          if (timer) window.clearTimeout(timer)
        }
      }, [])

      /* 秒针（倒计时） */
      useEffect(() => {
        const id = window.setInterval(() => setTick((n) => n + 1), 1000)
        return () => window.clearInterval(id)
      }, [])

      const clearBubble = useCallback(() => {
        bubbleRef.current = null
        setBubble(null)
      }, [])

      const popBubble = useCallback(
        (payload) => {
          const cur = bubbleRef.current
          /* 预警气泡优先级最高：余额告警 / 超预算 / 天气没存上这类必须由使用者点「知道啦」，
             每轮消耗、更新提示等普通播报不能把它顶掉，否则立绘会立刻从 panic 跳回 blush */
          if (cur && (cur.tone === 'warn' || cur.critical) && payload.tone !== 'warn' && !payload.critical) return
          /* 「思考与对话」打开期间别让本轮小结/问候把正在看的实时内容顶掉；手动点「收起」或告警才换 */
          if (cur && cur.kind === 'live' && payload.tone !== 'warn' && !payload.critical) return
          const next = Object.assign({ key: Date.now() }, payload)
          bubbleRef.current = next
          setBubble(next)
          if (bubbleTimer.current) window.clearTimeout(bubbleTimer.current)
          const closeMs = next.sticky ? 0 : next.closeMs || 6000
          if (closeMs > 0) {
            bubbleTimer.current = window.setTimeout(clearBubble, closeMs)
          }
        },
        [clearBubble]
      )

      useEffect(() => {
        return () => {
          if (bubbleTimer.current) window.clearTimeout(bubbleTimer.current)
          if (hoverHideTimer.current) window.clearTimeout(hoverHideTimer.current)
        }
      }, [])

      /* 量一次气泡真实高度：内容长短差很多（天气那行能到 200px+），
         固定估算值要么留白要么被裁，所以量完再决定往上弹还是往下弹 */
      useEffect(() => {
        const el = bubbleBoxRef.current
        setBubbleH(el ? Math.round(el.getBoundingClientRect().height) : 0)
      }, [bubble, docked.ry, scale])

      /* 每轮消耗泡泡 */
      useEffect(() => {
        if (!data || !settings) return
        const turn = data.lastTurn
        if (!turn || !turn.t) return
        if (lastTurnRef.current === null) {
          lastTurnRef.current = turn.t
          return
        }
        if (turn.t === lastTurnRef.current) return
        lastTurnRef.current = turn.t
        if (!settings.turnPop) return
        popBubble({
          kind: 'turn',
          tone: 'brand',
          title: turnVoice(turn, settings),
          sub:
            `${turn.model || 'deepseek'} · ${tt('入')} ${tokenText(turn.input)} / ${tt('出')} ${tokenText(turn.output)}` +
            (data && data.peak ? ' · ' + peakLabel(data.peak) + tt('价') : '') +
            (turn.anomaly ? ' · ⚠ ' + tt('比平时贵 ') + turn.anomaly.ratio + tt(' 倍') : ''),
          /* 播报必须由使用者亲手点掉，不自动消失 */
          sticky: true,
          action: tt('知道啦~')
        })
        playScene('turn')
      }, [data, settings, popBubble])

      /* 新版提示：同一个版本只弹一次；没抢到气泡（问候/告警开着）就等下一轮 */
      useEffect(() => {
        if (!data || !data.update || !data.update.hasUpdate) return
        /* 开机 8 秒内先让问候说完，别两条气泡互相盖 */
        if (Date.now() - bootAt.current < 8000) return
        const latest = String(data.update.latest || '')
        if (!latest) return
        if (bubbleLiveRef.current) return
        try {
          if (window.localStorage.getItem(UPDATE_SEEN_KEY) === latest) return
        } catch {}
        try {
          window.localStorage.setItem(UPDATE_SEEN_KEY, latest)
        } catch {}
        popBubble({
          kind: 'update',
          tone: 'brand',
          title: tt('发现新版本 v') + latest,
          sub: tt('去设置页点一下就能看更新说明，数据不会丢。'),
          closeMs: 14000,
          action: tt('知道啦'),
          link: data.update.url || undefined,
          linkLabel: tt('看新版')
        })
      }, [data, popBubble])

      /* 自检回报：浏览器实际跑的是哪个 build、当前表情是什么（排查「没换图」用） */
      useEffect(() => {
        if (!data) return
        const toneMood = bubble
          ? bubble.tone === 'warn'
            ? 'panic'
            : bubble.kind === 'poke'
              ? 'angry'
              : bubble.mood || 'blush'
          : 'calm'
        const moodNow = mood === 'angry' ? 'angry' : toneMood
        try {
          fetch(API + '/client-hello', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              build: BUILD,
              mood: moodNow,
              bubble: bubble ? String(bubble.tone || 'brand') : null,
              px: WHALE_PX,
              notify: typeof Notification === 'undefined' ? 'unsupported' : String(Notification.permission)
            })
          }).catch(() => {})
        } catch {}
      }, [data, mood, bubble && bubble.key])

      /* 余额预警 / 今日预算 */
      useEffect(() => {
        if (!data || !settings) return
        const total = data.balance ? Number(data.balance.total) : null
        if (settings.warnBelow > 0 && total != null && total < settings.warnBelow) {
          if (!warnedRef.current.balance) {
            warnedRef.current.balance = true
            popBubble({
              kind: 'warn',
              tone: 'warn',
              title: warnVoice(total, settings),
              sub:
                tt('当前余额 ¥') +
                money(total) +
                tt(' · 预警线 ¥') +
                money(settings.warnBelow),
              /* 告警也要使用者亲手关掉 */
              sticky: true,
              action: tt('知道啦'),
              link: (data.links && data.links.topUpUrl) || 'https://platform.deepseek.com/top_up',
              linkLabel: tt('去充值')
            })
            notifyDesktop(
              tt('余额预警'),
              tt('可用余额 ¥') + money(total) + tt('，低于预警线 ¥') + money(settings.warnBelow),
              settings
            )
            playScene('warn')
          }
        } else if (total != null && total >= settings.warnBelow) {
          warnedRef.current.balance = false
        }
        const spent = Number(data.today && data.today.spent) || 0
        if (settings.dailyBudget > 0 && spent >= settings.dailyBudget) {
          if (!warnedRef.current.budget) {
            warnedRef.current.budget = true
            popBubble({
              kind: 'budget',
              tone: 'warn',
              title: budgetVoice(spent, settings),
              sub: tt('今日 ¥') + money(spent) + tt(' · 预算 ¥') + money(settings.dailyBudget),
              sticky: true,
              action: tt('知道啦'),
              link: (data.links && data.links.usageUrl) || 'https://platform.deepseek.com/usage',
              linkLabel: tt('看用量')
            })
            notifyDesktop(
              tt('预算超支'),
              tt('今日 ¥') + money(spent) + ' / ' + money(settings.dailyBudget),
              settings
            )
            /* 预算超支和余额预警同一类事件：共用「预警」音效 */
            playScene('warn')
          }
        } else if (spent < settings.dailyBudget) {
          warnedRef.current.budget = false
        }
      }, [data, settings, popBubble])

      /* 峰谷切换提醒：到点弹一次（5s 自己收），并响一次「峰谷」音效。
         提醒开着告警气泡时不抢它，只响声音。 */
      useEffect(() => {
        if (!data || !settings || settings.peakNotify === false) return
        const peak = data.peak
        const at = Number(peak && peak.nextChangeAt)
        if (!Number.isFinite(at) || at <= 0) return
        const now = Date.now()
        const fire = (goingPeak, windowText) => {
          const voice = peakVoice({ nextWindow: windowText }, settings, goingPeak)
          const stickyOpen = !!(bubbleLiveRef.current && bubbleLiveRef.current.sticky)
          if (!stickyOpen) {
            popBubble({
              kind: 'peak',
              tone: 'brand',
              mood: goingPeak ? 'think' : 'greet',
              title: voice.title,
              sub: voice.sub,
              closeMs: 5200
            })
          }
          playScene('peak')
        }
        /* 补偿：标签页被挂起错过了切换，回来 1 分钟内补一次（用当前时段判断进的是哪一边） */
        const prevAt = peakScheduledRef.current
        if (prevAt && at > prevAt && peakFiredRef.current !== prevAt && now - prevAt <= 60000) {
          peakFiredRef.current = prevAt
          fire(!!peak.isPeak, peak.window)
        }
        peakScheduledRef.current = at
        const left = at - now
        /* 刚切过去的一瞬间也算；隔太久就跳过，别补一声迟到的 */
        if (left < -60000) return
        if (left <= 0) {
          if (peakFiredRef.current !== at) {
            peakFiredRef.current = at
            fire(!!peak.nextIsPeak, peak.nextWindow)
          }
          return
        }
        const timer = window.setTimeout(() => {
          if (peakFiredRef.current === at) return
          peakFiredRef.current = at
          fire(!!peak.nextIsPeak, peak.nextWindow)
        }, Math.min(left + 60, 2147483000))
        return () => window.clearTimeout(timer)
      }, [data, settings, popBubble])

      const patchSettings = useCallback(
        async (patch) => {
          setData((prev) => (prev ? Object.assign({}, prev, { settings: Object.assign({}, prev.settings, patch) }) : prev))
          try {
            const next = await saveSettings({ patch })
            setData(next)
          } catch (err) {
            setError(String((err && err.message) || err))
          }
        },
        []
      )

      /** 角标短提示：1.5 秒后自己消失，不抢正文气泡 */
      const flashBadge = useCallback((text, tone, ms) => {
        if (flashTimer.current) window.clearTimeout(flashTimer.current)
        /* ms 传 0 以外的正数可以延长停留（天气那条链路要串几个外部接口，别只亮 1.5 秒就没了） */
        if (!text) {
          setFlash(null)
          return
        }
        setFlash({ text, tone: tone || 'brand', key: Date.now() })
        const stay = Number(ms) > 0 ? Number(ms) : 1500
        flashTimer.current = window.setTimeout(() => setFlash(null), stay)
      }, [])

      /** 「思考与对话」输入框：把消息交给宿主，由宿主用 DSH 的会话接口送进当前对话 */
      const submitLivePrompt = async () => {
        if (liveSending) return
        const text = String(liveDraft || '').trim()
        if (!text) {
          setLiveSendError(tt('先写点内容'))
          return
        }
        setLiveSending(true)
        setLiveSendError('')
        try {
          const r = await api('/prompt', { text }, 15000)
          if (r && r.ok) {
            setLiveDraft('')
            flashBadge(tt('已发送'), 'ok', 1800)
          } else {
            const code = r && r.error
            const message =
              code === 'empty'
                ? tt('先写点内容')
                : code === 'too-long'
                  ? tt('消息太长了')
                  : code === 'no-session'
                    ? tt('没有可发送的对话')
                    : code === 'session-service-unavailable'
                      ? tt('发送功能暂时不可用')
                      : (r && r.message) || code || tt('发送失败')
            setLiveSendError(String(message))
            flashBadge(tt('发送失败') + ': ' + String(message), 'err', 3500)
          }
        } catch (err) {
          const message = String((err && err.message) || err || tt('发送失败'))
          setLiveSendError(message)
          flashBadge(tt('发送失败') + ': ' + message, 'err', 3500)
        } finally {
          setLiveSending(false)
        }
      }

      /** 真正去取余额：刷新中屏蔽重入；动效至少亮 REFRESH_MIN_MS，不让它一闪而过 */
      const refreshNow = useCallback(async () => {
        if (refreshLock.current) return false
        refreshLock.current = true
        const startedAt = Date.now()
        setBusy(true)
        setRefreshing(true)
        try {
          const next = await api('/refresh', {})
          setData(next)
          setError(null)
          flashBadge(tt('已更新'), 'ok')
          return true
        } catch (err) {
          setError(String((err && err.message) || err))
          flashBadge(tt('刷新失败'), 'err')
          return false
        } finally {
          const left = Math.max(0, REFRESH_MIN_MS - (Date.now() - startedAt))
          if (left > 0) await new Promise((resolve) => window.setTimeout(resolve, left))
          setRefreshing(false)
          setBusy(false)
          refreshLock.current = false
        }
      }, [flashBadge])

      const loadHistory = useCallback(async (q) => {
        try {
          const res = await api('/history', { query: q || '' })
          setHistory(Object.assign({}, res, { query: q || '' }))
        } catch (err) {
          setError(String((err && err.message) || err))
        }
      }, [])

      const ledger = useCallback(
        async (action) => {
          try {
            const next = await api('/ledger', { action })
            setData(next)
            setHistory(null)
          } catch (err) {
            setError(String((err && err.message) || err))
          }
        },
        []
      )

      /* ---------------- 点击刷新（限频） / 右键菜单 / 开机问候 ---------------- */

      const cooldownMs = Math.max(
        2000,
        Number(settings && settings.clickCooldownMs) || CLICK_COOLDOWN_MS
      )

      /** 点鲸鱼 = 刷一次余额。冷却期内只弹角标，绝不打接口，连点也刷不爆 */
      const clickRefresh = useCallback(() => {
        setMenu(null)
        const now = Date.now()
        const left = cooldownMs - (now - lastClickAt.current)
        if (left > 0) {
          flashBadge(
            (LANG === 'en' ? 'cooling ' : '冷却 ') + Math.ceil(left / 1000) + 's',
            'warn'
          )
          return
        }
        lastClickAt.current = now
        refreshNow()
      }, [cooldownMs, flashBadge, refreshNow])

      /* 放到桌面：把鲸鱼此刻在 Harness 窗口里的屏幕位置一起交给宿主，
         独立 Electron 窗口会出现在它原来的位置，随后 Harness 里这只暂时隐藏。 */
      const openDesktopMode = useCallback(async () => {
        setMenu(null)
        if (desktopBusyRef.current) return
        desktopBusyRef.current = true
        flashBadge(tt('正在放到桌面…'), 'brand', 15000)
        try {
          const anchorX = Math.round(Number(window.screenX || 0) + effLeft)
          const anchorY = Math.round(Number(window.screenY || 0) + (vh - docked.ry - px))
          const next = await api('/desktop', {
            action: 'open',
            anchorX,
            anchorY,
            scale: Number(scale) || 1
          })
          const info = next && next.desktop ? next.desktop : null
          if (next) setData(next)
          if (info && info.open) {
            flashBadge('', 'brand')
          } else {
            const why = String((info && info.error) || '')
            if (why) setError(why)
            flashBadge(
              why === 'no-electron-runtime' ? tt('缺少桌面运行时，无法放到桌面') : tt('放到桌面失败'),
              'err',
              4000
            )
          }
        } catch (err) {
          setError(String((err && err.message) || err))
          flashBadge(tt('放到桌面失败'), 'err', 4000)
        } finally {
          desktopBusyRef.current = false
        }
      }, [effLeft, docked.ry, px, vh, scale, flashBadge])

      /* 戳击反应：随机一句 + 气鼓鼓立绘，没有确认按钮，气泡和立绘一起收；
         连着戳就是在同一个位置换台词（key 变 → 弹跳动画重放）。
         注意：气泡必须显式带 mood，否则会走「说话中」的默认脸红立绘，
         就会出现气鼓鼓结束后突然脸红一下再接待机 —— 点击流程不允许这样。 */
      const pokeSeq = useRef(0)
      const showPoke = useCallback(() => {
        /* 点一下响一次：新的点击会先把上一次淡出停掉，连点不会叠成一片 */
        playScene('click')
        const v = pokeVoice()
        pokeSeq.current += 1
        popBubble({
          key: Date.now() + ':' + pokeSeq.current,
          kind: 'poke',
          tone: 'brand',
          mood: 'angry',
          title: v.line,
          closeMs: POKE_MOOD_MS
        })
        setMood(v.mood)
        if (moodTimer.current) window.clearTimeout(moodTimer.current)
        moodTimer.current = window.setTimeout(() => setMood('calm'), POKE_MOOD_MS)
      }, [popBubble])

      /** 第一次用天气（还没填城市）：不猜 IP，直接在气泡里填，省掉「打开设置页找那一栏」 */
      const askForCity = useCallback(() => {
        setMenu(null)
        setCityDraft('')
        setCityBusy(false)
        popBubble({
          kind: 'weather',
          tone: 'brand',
          mood: 'think',
          title: LANG === 'en' ? 'Which city are you in?' : '先告诉我在哪座城市嘛～',
          sub:
            LANG === 'en'
              ? 'Type it right here and hit save — no need to dig into settings. I will check the sky for you.'
              : '在这儿填一下就好，不用去设置页翻。存好我直接帮你看今天的天气。',
          cityPrompt: true,
          sticky: true
        })
      }, [popBubble])

      /** 拉天气。cityOverride 用于「刚存完城市就立刻看」，不必等轮询把 settings 刷新过来 */
      const fetchWeather = useCallback(
        async (cityOverride) => {
          if (weatherBusy) return
          const city = String(
            cityOverride != null ? cityOverride : (settings && settings.weatherCity) || ''
          ).trim()
          if (!city) {
            askForCity()
            return
          }
          setWeatherBusy(true)
          flashBadge(LANG === 'en' ? 'checking sky…' : '正在看天…', 'brand', 60000)
          try {
            const w = await api('/weather', {}, 25000)
            if (w && w.ok === false && (w.needCity || w.error === 'need-city')) {
              askForCity()
            } else if (!w || w.ok === false) {
              const offline = !!(w && w.error === 'geocode-offline')
              popBubble({
                kind: 'weather',
                tone: 'warn',
                mood: 'panic',
                title: offline
                  ? LANG === 'en'
                    ? 'Weather service unreachable…'
                    : '天气服务连不上…'
                  : LANG === 'en'
                    ? 'Weather unavailable…'
                    : '天气没取到…',
                sub: (w && w.message) || '',
                closeMs: 10000,
                action: tt('知道啦~')
              })
            } else {
              popBubble({
                kind: 'weather',
                tone: 'brand',
                mood: 'think',
                title: weatherTitle(w),
                sub: weatherSub(w),
                closeMs: 15000,
                action: tt('知道啦~')
              })
            }
          } catch (err) {
            setError(String((err && err.message) || err))
            popBubble({
              kind: 'weather',
              tone: 'warn',
              mood: 'panic',
              title: LANG === 'en' ? 'Weather service unreachable…' : '天气服务连不上…',
              sub: String((err && err.message) || err),
              closeMs: 10000,
              action: tt('知道啦~')
            })
          } finally {
            setWeatherBusy(false)
            /* 结果已经用气泡说了，角标上的「正在看天…」到这里就收，别一直挂着 */
            flashBadge(null)
          }
        },
        [popBubble, weatherBusy, settings, askForCity, flashBadge]
      )

      /** 右键菜单 → 今日天气。宿主直连公共天气接口，不经过模型，token 消耗为 0 */
      const openWeather = useCallback(async () => {
        setMenu(null)
        await fetchWeather()
      }, [fetchWeather])

      /** 右键菜单 → 思考与对话：复用天气气泡，把当前思考和回复按打字机吐出来 */
      const openLiveChat = () => {
        setMenu(null)
        setLiveSnap(null)
        setLiveSendError('')
        if (collapsed) expandFromRail()
        clearBubble()
        popBubble({
          kind: 'live',
          tone: 'brand',
          sticky: true,
          title: '',
          action: tt('收起')
        })
      }

      /** 气泡里填完城市 → 存进配置（宿主双写，立刻生效）→ 马上看天气 */
      const submitCity = useCallback(
        async (raw) => {
          const next = String(raw != null ? raw : cityDraft).trim()
          if (!next) {
            flashBadge(LANG === 'en' ? 'type a city first' : '先写个城市名嘛～', 'warn')
            return
          }
          if (cityBusy) return
          setCityBusy(true)
          try {
            const res = await saveSettings({ config: { weatherCity: next } })
            const saved = String((res && res.settings && res.settings.weatherCity) || '').trim()
            /* 存完再对一次账：宿主没写进去就别假装成功，否则用户会一直以为设好了 */
            if (saved !== next) {
              popBubble({
                kind: 'weather',
                tone: 'warn',
                mood: 'panic',
                title: LANG === 'en' ? 'City did not stick…' : '城市没存上…',
                sub:
                  (res && res.error && String(res.error)) ||
                  (LANG === 'en'
                    ? 'The settings write failed. Try the settings page once.'
                    : '设置写入失败，去设置页再填一次试试。'),
                cityPrompt: true,
                sticky: true
              })
              return
            }
            if (res) setData(res)
            clearBubble()
            await fetchWeather(next)
          } catch (err) {
            setError(String((err && err.message) || err))
            popBubble({
              kind: 'weather',
              tone: 'warn',
              mood: 'panic',
              title: LANG === 'en' ? 'Could not save the city…' : '城市没存上…',
              sub: String((err && err.message) || err),
              cityPrompt: true,
              sticky: true
            })
          } finally {
            setCityBusy(false)
          }
        },
        [cityDraft, cityBusy, fetchWeather, flashBadge, popBubble]
      )

      /** 右键菜单 → 打开 DSH 设置里的小鲸鱼分区 */
      const openWhaleSettings = useCallback(() => {
        setMenu(null)
        setOpen(false)
        const opened = openSettingsPanel(SETTINGS_NS) || clickSettingsEntry()
        if (!opened) {
          popBubble({
            kind: 'tip',
            tone: 'warn',
            mood: 'panic',
            title: LANG === 'en' ? 'Settings seat not found' : '没找到设置入口',
            sub:
              LANG === 'en'
                ? 'Open sidebar settings → Plugins → 小鲸鱼 by hand.'
                : '请手动打开：侧边栏设置 → 插件 → 小鲸鱼。',
            closeMs: 9000,
            action: tt('知道啦~')
          })
        }
      }, [popBubble])

      /** 充值：直接开官网充值页（DSH 账号服务给的 topUpUrl 优先，缺了用固定地址）。
          用临时 <a target="_blank"> 走和气泡「去充值」同一条路径，
          window.open 在部分 webview 里会被拦，<a> 点击不会。 */
      const openTopUp = useCallback(() => {
        const url = (data && data.links && data.links.topUpUrl) || TOPUP_FALLBACK
        const a = document.createElement('a')
        a.href = url
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setMenu(null)
      }, [data])

      /** 右键：只开菜单，不触发受击动画（左右键的交互彻底分开） */
      const openMenu = useCallback((e) => {
        if (e) {
          e.preventDefault()
          e.stopPropagation()
        }
        const vw = window.innerWidth
        const vh = window.innerHeight
        /* 菜单也不能钻到标题栏底下 */
        const topEdge = titlebarInset() + 8
        const x = e && Number.isFinite(e.clientX) ? e.clientX : vw - MENU_W - 16
        const y = e && Number.isFinite(e.clientY) ? e.clientY : vh - MENU_H
        setMenu({
          x: Math.max(8, Math.min(x, vw - MENU_W - 8)),
          y: Math.max(topEdge, Math.min(y, vh - MENU_H))
        })
      }, [])

      useEffect(() => {
        if (!menu) return
        const onDown = (e) => {
          if (e.target && e.target.closest && e.target.closest('[data-dsh-ds-whale-menu]')) return
          setMenu(null)
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setMenu(null)
        }
        const onMove = () => setMenu(null)
        window.addEventListener('pointerdown', onDown, true)
        window.addEventListener('keydown', onKey, true)
        window.addEventListener('resize', onMove)
        window.addEventListener('scroll', onMove, true)
        return () => {
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('keydown', onKey, true)
          window.removeEventListener('resize', onMove)
          window.removeEventListener('scroll', onMove, true)
        }
      }, [menu])

      /* 每次打开 DSH 的问候：等 /state 拿到昵称后再说，只做一次 */
      useEffect(() => {
        if (!data || !settings || greetRef.current) return
        greetRef.current = true
        if (settings.greetOnStart === false) return
        if (greetTimer.current) window.clearTimeout(greetTimer.current)
        greetTimer.current = window.setTimeout(() => {
          popBubble({
            kind: 'greet',
            tone: 'brand',
            mood: 'greet',
            title: greetVoice(settings),
            sub: greetSub(settings, data),
            closeMs: 12000,
            action: tt('知道啦~')
          })
          playScene('greet')
        }, GREET_DELAY_MS)
      }, [data, settings, popBubble])

      /* ---------------- 拖拽 ----------------
         拖的过程中按「绝对左坐标」算（视觉连续、不跳），落下时再折算成「离哪边近就贴哪边」，
         这样窗口变宽时贴左的鲸鱼还是贴左，而不是固定在离右边若干像素的位置漂到中间。 */

      /* 拖动过程中先按自由坐标走：松手再看离边够不够近才吸附 */
      const dockFromLeft = useCallback(
        (left, ry) => {
          const maxLeft = Math.max(4, vw - px - 4)
          const x = Math.min(Math.max(4, left), maxLeft)
          return clampDock({ side: 'free', x, y: vh - ry - px }, vw, vh, vp.tb)
        },
        [clampDock, vw, vh, vp.tb, px]
      )

      /** 吸附距离：松手时离窗口边 64px 内才吸附 */
      const snapPx = 64

      const onPointerDown = (e) => {
        if (e.button != null && e.button !== 0) return
        // 一按下去就有反应：不等 pointerup，也不管后面是拖还是点
        poke()
        dragRef.current = {
          x: e.clientX,
          y: e.clientY,
          left: effLeft,
          ry: docked.ry,
          moved: false,
          pointerId: e.pointerId
        }
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {}
        const lp = longPressRef.current
        lp.fired = false
        if (lp.timer) window.clearTimeout(lp.timer)
        lp.timer = window.setTimeout(() => {
          lp.timer = 0
          lp.fired = true
          dragRef.current = null
          try {
            if (e.currentTarget && e.currentTarget.releasePointerCapture) e.currentTarget.releasePointerCapture(e.pointerId)
          } catch {}
          openMenu({
            clientX: e.clientX,
            clientY: e.clientY,
            preventDefault() {},
            stopPropagation() {}
          })
        }, 520)
      }

      const onPointerMove = (e) => {
        const d = dragRef.current
        if (!d) return
        const dx = e.clientX - d.x
        const dy = e.clientY - d.y
        if (!d.moved && Math.abs(dx) + Math.abs(dy) > 4) d.moved = true
        const lp = longPressRef.current
        if (lp.timer && Math.abs(dx) + Math.abs(dy) > 6) {
          window.clearTimeout(lp.timer)
          lp.timer = 0
        }
        if (!d.moved) return
        const leftNow = d.left + dx
        setSnapGuide(
          settings && settings.snap
            ? leftNow <= snapPx
              ? 'left'
              : vw - leftNow - px <= snapPx
                ? 'right'
                : null
            : null
        )
        setPos(dockFromLeft(leftNow, d.ry - dy))
      }

      const onPointerUp = (e) => {
        const lp = longPressRef.current
        if (lp.timer) {
          window.clearTimeout(lp.timer)
          lp.timer = 0
        }
        if (lp.fired) {
          lp.fired = false
          return
        }
        const d = dragRef.current
        dragRef.current = null
        setSnapGuide(null)
        try {
          e.currentTarget.releasePointerCapture(e.pointerId)
        } catch {}
        if (!d) return
        if (!d.moved) {
          /* 单击 = 刷一次余额（带冷却）+ 蹦一句随机反应，详情面板改由右键菜单打开 */
          clickRefresh()
          showPoke()
          return
        }
        const cur = dockedRef.current
        const curLeft = cur.side === 'left' ? cur.dx : cur.side === 'free' ? cur.x : Math.max(0, vw - cur.dx - px)
        /* 只有「松手点离左/右边 snapPx 以内」才吸附；其余位置原样留在空白处（小屏也能自由摆） */
        const nearEdge = curLeft <= snapPx || vw - curLeft - px <= snapPx
        const next =
          settings && settings.snap && nearEdge
            ? clampDock(
                { side: curLeft + px / 2 < vw / 2 ? 'left' : 'right', dx: 22, ry: cur.ry },
                vw,
                vh,
                vp.tb
              )
            : clampDock({ side: 'free', x: curLeft, y: vh - cur.ry - px }, vw, vh, vp.tb)
        setPos(next)
        writeDockPos(next)
      }

      useEffect(() => {
        try {
          window.localStorage.setItem(SIZE_KEY, String(scale))
        } catch {}
      }, [scale])

      /* 详情面板同样会顶出窗口：优先找放得下的一侧（至少 PANEL_MIN_ROOM），
         两边都放不下就选宽敞的那边，并靠 maxHeight 兜住。
         room 是「鲸鱼到窗口某一边」的净空间：鲸鱼底边距底部正好是 docked.ry，
         所以向下只剩 docked.ry - 间隙（之前多减了一个 px，导致下方面板被低估）。 */
      const PANEL_MIN_ROOM = 340
      const PANEL_GAP = 10
      const panelTopSafe = (vp.tb || 0) + 8
      const panelDownRoom = Math.max(0, docked.ry - PANEL_GAP - 8)
      const panelUpRoom = Math.max(0, vh - docked.ry - px - panelTopSafe - PANEL_GAP - 8)
      const openUp =
        panelUpRoom >= PANEL_MIN_ROOM
          ? true
          : panelDownRoom >= PANEL_MIN_ROOM
            ? false
            : panelUpRoom > panelDownRoom
      const panelMaxH = Math.max(96, Math.min(560, openUp ? panelUpRoom : panelDownRoom))

      /* ---------------- 常驻说话气泡 ---------------- */

      const FIELD_ORDER = ['balance', 'today', 'estimate', 'turn', 'peak']
      const fieldList = (Array.isArray(settings && settings.miniFields) && settings.miniFields.length
        ? settings.miniFields
        : ['balance', 'today']
      )
        .filter((id) => FIELD_ORDER.indexOf(id) >= 0)
        .slice(0, 3)

      const fieldPair = (id) => {
        if (id === 'balance') {
          const v = balanceOf(data)
          return [tt('余额'), v == null ? '--' : curSym() + money(v)]
        }
        if (id === 'today') return [tt('今日已用'), curSym() + money(todayCostOf(data))]
        if (id === 'estimate') return [tt('本机估算'), curSym() + money(data && data.today ? data.today.estimate : 0)]
        if (id === 'turn') return [tt('本轮消耗'), curSym() + money(data && data.lastTurn ? data.lastTurn.cost : 0)]
        if (id === 'peak') return [tt('峰谷'), data && data.peak ? tt(data.peak.label) + ' ' + dhm(secondsLeftNow(data)) : '--']
        return ['', '--']
      }

      const bubbleBg = T.bg

      /* 峰谷时期要素：常显模块顶上一条状态带 —— 现在是什么时段、按什么价、离切换还有多久。
         只在用户没把「峰谷」当成数字字段时出现，避免同一个东西写两遍。 */
      const peakNow = data && data.peak
      const peakShown = !!(peakNow && (!settings || settings.showPeak !== false))

      /* ---------------- 侧边隐藏（收起态） ----------------
         收起后只留一条紧凑窄条：峰谷 + 常驻字段，label: value 一行一个。
         四条边都能贴：拖到哪条边附近就吸到哪条边；展开后回到原来的位置。 */
      /* 收起条有自己的一套大小（railScale），不跟形象大小联动：
         宽度、行高、字号、内边距都按它缩放，默认 1 = 112px。 */
      const railScaleRaw = railPreview != null ? railPreview : settings && settings.railScale
      const railScale = Math.max(0.6, Math.min(2, Number(railScaleRaw) || 1))
      const RAIL_W = Math.max(72, Math.min(240, Math.round(112 * railScale)))
      const RAIL_ROW_H = Math.max(12, Math.round(16 * railScale))
      const railRows = []
      if (peakShown && peakNow && fieldList.indexOf('peak') < 0) railRows.push({ kind: 'peak' })
      fieldList.forEach((id) => railRows.push({ kind: 'field', id }))
      const railH = Math.round(10 * railScale) + railRows.length * RAIL_ROW_H
      const clampRail = (edge, pos) => {
        const vertical = edge === 'left' || edge === 'right'
        const min = vertical ? (vp.tb || 0) + 8 : 8
        const max = vertical ? vh - railH - 8 : vw - RAIL_W - 8
        const fallback = vertical ? Math.round((vh - railH) * 0.42) : Math.round((vw - RAIL_W) * 0.45)
        const raw = Number.isFinite(pos) ? pos : fallback
        return Math.min(Math.max(min, raw), Math.max(min, max))
      }
      const railEdge = rail.edge
      const railPos = clampRail(railEdge, rail.pos)
      const collapseToRail = () => {
        /* 默认贴右侧；用户想换边，收起后拖到别的边即可 */
        const edge = 'right'
        const cy = vh - docked.ry - px / 2
        const pos = clampRail(edge, cy - railH / 2)
        const next = { edge, pos }
        setRail(next)
        writeRail(next)
        setCollapsed(true)
        writeCollapsed(true)
        setHoverWhale(false)
        setOpen(false)
        setMenu(null)
        clearBubble()
      }
      const expandFromRail = () => {
        setCollapsed(false)
        writeCollapsed(false)
      }
      const onRailDown = (e) => {
        if (e.button != null && e.button !== 0) return
        const rect = e.currentTarget.getBoundingClientRect()
        railDrag.current = {
          grabX: e.clientX - rect.left,
          grabY: e.clientY - rect.top,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
          free: { x: rect.left, y: rect.top }
        }
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {}
      }
      const onRailMove = (e) => {
        const d = railDrag.current
        if (!d) return
        if (!d.moved && Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) > 4) d.moved = true
        if (!d.moved) return
        const x = Math.min(Math.max(4, e.clientX - d.grabX), Math.max(4, vw - RAIL_W - 4))
        const y = Math.min(Math.max(4, e.clientY - d.grabY), Math.max(4, vh - railH - 4))
        d.free = { x, y }
        setRailFree(d.free)
        const gx = x + RAIL_W / 2
        const gy = y + railH / 2
        const gd = { left: gx, right: vw - gx, top: gy, bottom: vh - gy }
        let ge = 'right'
        let gb = gd.right
        for (const k of ['left', 'top', 'bottom']) {
          if (gd[k] < gb) {
            gb = gd[k]
            ge = k
          }
        }
        setSnapGuide(ge)
      }
      const onRailUp = (e) => {
        const d = railDrag.current
        railDrag.current = null
        setRailFree(null)
        setSnapGuide(null)
        try {
          if (e && e.currentTarget && e.currentTarget.releasePointerCapture && e.pointerId != null) {
            e.currentTarget.releasePointerCapture(e.pointerId)
          }
        } catch {}
        if (!d) return
        if (!d.moved) {
          clickRefresh()
          return
        }
        const f = d.free
        const cx = f.x + RAIL_W / 2
        const cy = f.y + railH / 2
        const dist = { left: cx, right: vw - cx, top: cy, bottom: vh - cy }
        let edge = 'right'
        let best = dist.right
        for (const k of ['left', 'top', 'bottom']) {
          if (dist[k] < best) {
            best = dist[k]
            edge = k
          }
        }
        const pos = clampRail(edge, edge === 'left' || edge === 'right' ? cy - railH / 2 : cx - RAIL_W / 2)
        const next = { edge, pos }
        setRail(next)
        writeRail(next)
      }

      const peakTip = tt('工作日 09:00–12:00、14:00–18:00 为高峰（全价），其余时段与周末为空闲（5 折）')
      const peakStrip = (compact) =>
        h(
          'div',
          {
            title: peakTip,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              margin: '0 0 4px',
              padding: compact ? '1px 6px' : '2px 7px',
              borderRadius: 7,
              background: peakNow.isPeak
                ? 'color-mix(in srgb, ' + T.warn + ' 14%, transparent)'
                : 'color-mix(in srgb, ' + T.ok + ' 14%, transparent)',
              color: peakNow.isPeak ? T.warn : T.ok,
              fontSize: compact ? 8.5 : 9,
              fontWeight: 650,
              letterSpacing: 0.15,
              whiteSpace: 'nowrap'
            }
          },
          h('span', {
            style: { width: 5, height: 5, borderRadius: 999, background: 'currentColor', flex: '0 0 auto' }
          }),
          h('span', null, tt(peakNow.label)),
          h('span', { style: { opacity: 0.5 } }, '·'),
          h('span', null, peakNow.rateLabel ? tt(peakNow.rateLabel) : ''),
          h(
            'span',
            {
              style: {
                marginLeft: 'auto',
                color: T.sub,
                fontWeight: 500,
                fontVariantNumeric: 'tabular-nums',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis'
              }
            },
            tt('距') + tt(peakNow.nextIsPeak ? '高峰' : '空闲') + ' ' + dhm(secondsLeftNow(data))
          )
        )

      const renderFieldBubble = (tailSide, compact) => {
        const failed = !!(data && data.balanceError)
        return h(
          'div',
          {
            onClick: () => {
              clickRefresh()
            },
            onContextMenu: openMenu,
            title: tt('左键刷新余额 · 右键打开菜单'),
            style: Object.assign(
              {
                pointerEvents: 'auto',
                cursor: 'pointer',
                position: 'relative',
                display: 'grid',
                gridAutoFlow: 'row',
                gap: compact ? 2 : 3,
                padding: compact ? '6px 9px' : '8px 11px',
                minWidth: compact ? 92 : 104,
                borderRadius: 14,
                border: '1px solid ' + (failed ? T.warn : T.border),
                background: bubbleBg,
                color: T.text,
                whiteSpace: 'nowrap'
              }
            )
          },
          peakShown && fieldList.indexOf('peak') < 0 ? peakStrip(compact) : null,
          fieldList.map((id) => {
            const pair = fieldPair(id)
            return h(
              'div',
              {
                key: id,
                style: {
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 10
                }
              },
              h('span', { style: { fontSize: compact ? 9 : 9.5, color: T.sub, letterSpacing: 0.2 } }, pair[0]),
              h(
                'span',
                {
                  style: {
                    fontSize: compact ? 11.5 : 12.5,
                    fontWeight: 700,
                    fontVariantNumeric: 'tabular-nums',
                    letterSpacing: 0.1
                  }
                },
                pair[1]
              )
            )
          }),
          h('div', {
            style: {
              position: 'absolute',
              [tailSide]: -4,
              bottom: compact ? 10 : 12,
              width: 9,
              height: 9,
              borderRadius: 1,
              background: bubbleBg,
              transform: 'rotate(45deg)'
            }
          })
        )
      }

      /* ---------------- 余额详情面板 ----------------
         详情面板把原来一屏平铺的十几行字拆成「概览 / 用量 / 记录」三页签：
         顶部只留两个主数字（可用余额 / 今日已用）+ 一条 24 小时价档带，
         其余信息按用途收进页签，重要度靠字号和留白表达，不再靠加行。 */
      const peak = data && data.peak
      const secondsLeft = peak && peak.nextChangeAt ? Math.max(0, Math.round((peak.nextChangeAt - Date.now()) / 1000)) : 0
      const balance = data && data.balance
      const today = (data && data.today) || { spent: 0, estimate: 0, topup: 0, pendingAdjust: 0, count: 0 }
      const official = officialOf(data)
      const todayKey = (data && data.today && data.today.date) || ''
      const links = (data && data.links) || null
      const budget = data && data.settings ? Number(data.settings.dailyBudget) || 0 : 0
      const spentToday = todayCostOf(data)
      const budgetRatio = budget > 0 ? Math.max(0, spentToday / budget) : 0
      const priceNow = data && data.price

      /* 亮色主题里 --dsw-alias-brand-primary 是近黑色（neutral-bluish-1000），
         直接拿它混出来的全是灰的 —— 面板要的是一眼认得出的品牌蓝，
         所以和气泡强调色一样，单独取这颗专用 token */
      const ACCENT = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6)'

      /* 收起态窄条：贴右边缘、可纵向拖动，只显示常驻气泡里那几项（峰谷 + 最多 3 个字段），
         展开按钮挂在左边，点一下原样回到收起前的位置。 */
      /* 拖动时预览松手会吸到哪条边：一条 2px 的品牌色提示线 */
      const snapGuideNode = snapGuide
        ? h('div', {
            key: 'snap-guide',
            style: Object.assign(
              {
                position: 'fixed',
                zIndex: 59,
                pointerEvents: 'none',
                background: 'color-mix(in srgb, ' + ACCENT + ' 34%, transparent)',
                borderRadius: 2
              },
              snapGuide === 'left'
                ? { left: 0, top: 0, bottom: 0, width: 2 }
                : snapGuide === 'right'
                  ? { right: 0, top: 0, bottom: 0, width: 2 }
                  : snapGuide === 'top'
                    ? { top: 0, left: 0, right: 0, height: 2 }
                    : { bottom: 0, left: 0, right: 0, height: 2 }
            )
          })
        : null

      const railNode = h(
        'div',
        {
          'data-dsh-ds-whale-rail': '1',
          className: 'dsh-ds-whale-rail',
          title: tt('单击刷新余额 · 拖动贴边 · 点把手展开'),
          onPointerDown: onRailDown,
          onPointerMove: onRailMove,
          onPointerUp: onRailUp,
          onPointerCancel: onRailUp,
          onContextMenu: openMenu,
          style: Object.assign(
            {
              position: 'fixed',
              width: RAIL_W,
              boxSizing: 'border-box',
              padding: Math.round(6 * railScale) + 'px ' + Math.round(8 * railScale) + 'px',
              borderRadius: Math.round(10 * railScale),
              border: '1px solid ' + T.border,
              background: T.bg,
              color: T.text,
              boxShadow: '0 6px 20px rgba(15,23,42,0.18)',
              zIndex: 61,
              pointerEvents: 'auto',
              cursor: 'grab',
              touchAction: 'none',
              userSelect: 'none',
              transition: settings && settings.noMotion ? 'none' : 'box-shadow 160ms ease'
            },
            railFree
              ? {
                  left: Math.round(railFree.x),
                  top: Math.round(railFree.y),
                  borderRadius: Math.round(10 * railScale),
                  zIndex: 72,
                  boxShadow: '0 14px 34px rgba(15,23,42,0.26)'
                }
              : railEdge === 'right'
                ? { right: 0, top: Math.round(railPos), borderTopRightRadius: 0, borderBottomRightRadius: 0 }
                : railEdge === 'left'
                  ? { left: 0, top: Math.round(railPos), borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }
                  : railEdge === 'top'
                    ? { top: vp.tb || 0, left: Math.round(railPos), borderTopLeftRadius: 0, borderTopRightRadius: 0 }
                    : { bottom: 0, left: Math.round(railPos), borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }
          )
        },
        h(
          'button',
          {
            key: 'expand',
            type: 'button',
            'aria-label': tt('展开小鲸鱼'),
            title: tt('展开小鲸鱼'),
            onPointerDown: (e) => {
              e.stopPropagation()
            },
            onClick: (e) => {
              e.stopPropagation()
              expandFromRail()
            },
            style: Object.assign(
              {
                position: 'absolute',
                width: Math.round(22 * railScale),
                height: Math.round(22 * railScale),
                padding: 0,
                border: '1px solid ' + T.border,
                background: T.bg,
                color: T.sub,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 2px 8px rgba(15,23,42,0.14)',
                pointerEvents: 'auto',
                borderRadius: 8
              },
              railEdge === 'right'
                ? { left: -Math.round(28 * railScale), top: '50%', marginTop: -Math.round(11 * railScale) }
                : railEdge === 'left'
                  ? { right: -Math.round(28 * railScale), top: '50%', marginTop: -Math.round(11 * railScale) }
                  : railEdge === 'top'
                    ? { bottom: -Math.round(28 * railScale), left: '50%', marginLeft: -Math.round(11 * railScale) }
                    : { top: -Math.round(28 * railScale), left: '50%', marginLeft: -Math.round(11 * railScale) }
            )
          },
          h(
            'svg',
            {
              width: Math.round(12 * railScale),
              height: Math.round(12 * railScale),
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 2.2,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              style: {
                transform:
                  railEdge === 'left'
                    ? 'rotate(180deg)'
                    : railEdge === 'top'
                      ? 'rotate(-90deg)'
                      : railEdge === 'bottom'
                        ? 'rotate(90deg)'
                        : 'none'
              }
            },
            h('path', { d: 'M15 18l-6-6 6-6' })
          )
        ),
        railRows.map((row) => {
          if (row.kind === 'peak') {
            const isPeak = !!peakNow.isPeak
            return h(
              'div',
              {
                key: 'peak',
                style: {
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 4,
                  height: RAIL_ROW_H,
                  whiteSpace: 'nowrap'
                }
              },
              h(
                'span',
                { key: 'label', style: { flex: '0 0 auto', fontSize: 8.5 * railScale, color: T.sub } },
                tt(peakNow.label) + ':'
              ),
              h(
                'span',
                {
                  key: 'left',
                  style: {
                    marginLeft: 'auto',
                    fontSize: 10 * railScale,
                    fontWeight: 700,
                    color: isPeak ? T.warn : T.ok,
                    fontVariantNumeric: 'tabular-nums'
                  }
                },
                dhm(secondsLeftNow(data))
              )
            )
          }
          const pair = fieldPair(row.id)
          return h(
            'div',
            {
              key: row.id,
              style: {
                display: 'flex',
                alignItems: 'baseline',
                gap: 4,
                height: RAIL_ROW_H,
                whiteSpace: 'nowrap'
              }
            },
            h('span', { style: { flex: '0 0 auto', fontSize: 8.5 * railScale, color: T.sub } }, pair[0] + ':'),
            h(
              'span',
              {
                style: {
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  fontSize: 10 * railScale,
                  fontWeight: 700,
                  fontVariantNumeric: 'tabular-nums'
                }
              },
              pair[1]
            )
          )
        }),
        refreshing || flash
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  inset: 0,
                  borderRadius: Math.round(10 * railScale),
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  background: 'color-mix(in srgb, ' + T.bg + ' 82%, transparent)',
                  color: refreshing ? T.brand : flash && flash.tone === 'warn' ? T.warn : T.brand,
                  fontSize: 10 * railScale,
                  fontWeight: 600,
                  pointerEvents: 'none',
                  zIndex: 2
                }
              },
              refreshing
                ? h('span', {
                    style: {
                      width: 11,
                      height: 11,
                      borderRadius: 999,
                      border: '1.5px solid currentColor',
                      borderTopColor: 'transparent',
                      animation: 'dsh-ds-whale-spin .9s linear infinite'
                    }
                  })
                : null,
              h('span', null, refreshing ? tt('刷新中…') : (flash && flash.text) || '')
            )
          : null
      )

      /* ---------- 视觉基元：只吃主题 token，深色主题不用另写一套 ---------- */
      const panelSurface = (extra) =>
        Object.assign(
          {
            borderRadius: 12,
            background: 'color-mix(in srgb, ' + ACCENT + ' 2%, ' + T.bg + ')',
            border: '1px solid color-mix(in srgb, ' + ACCENT + ' 13%, ' + T.borderSoft + ')',
            padding: '9px 11px'
          },
          extra || null
        )

      const groupTitle = (text, tail) =>
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginBottom: 6
            }
          },
          h(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 } },
            h('span', {
              style: {
                width: 3,
                height: 3,
                borderRadius: 999,
                flex: '0 0 auto',
                background: ACCENT,
                boxShadow: '0 0 0 2px color-mix(in srgb, ' + ACCENT + ' 16%, transparent)'
              }
            }),
            h(
              'span',
              { style: { fontSize: 9.5, fontWeight: 650, letterSpacing: 0.5, color: T.sub, whiteSpace: 'nowrap' } },
              text
            )
          ),
          tail || null
        )

      const kvRow = (label, value, opts) =>
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 10,
              padding: '2px 0'
            }
          },
          h('span', { style: { fontSize: 10.5, color: (opts && opts.labelTone) || T.sub, whiteSpace: 'nowrap' } }, label),
          h(
            'span',
            {
              style: {
                fontSize: 11.5,
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
                letterSpacing: 0.1,
                color: (opts && opts.tone) || T.text,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis'
              }
            },
            value
          )
        )

      const glassChip = (text, tone) =>
        h(
          'span',
          {
            style: {
              fontSize: 8.5,
              lineHeight: 1.55,
              padding: '0 5px',
              borderRadius: 999,
              whiteSpace: 'nowrap',
              background: tone === 'ok' ? 'rgba(126,240,189,0.22)' : 'rgba(255,212,121,0.22)',
              border: '1px solid ' + (tone === 'ok' ? 'rgba(126,240,189,0.5)' : 'rgba(255,212,121,0.5)'),
              color: tone === 'ok' ? '#c8fbe2' : '#ffe9bf'
            }
          },
          text
        )

      const svgIcon = (paths, size, className) =>
        h(
          'svg',
          {
            className: className || null,
            width: size || 14,
            height: size || 14,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            style: { display: 'block', flex: '0 0 auto' }
          },
          paths
        )

      const ICON_REFRESH = [
        h('path', { key: 'a', d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('path', { key: 'b', d: 'M21 3v5h-5' })
      ]
      const ICON_CLOSE = [
        h('path', { key: 'a', d: 'M6 6l12 12' }),
        h('path', { key: 'b', d: 'M18 6L6 18' })
      ]
      const ICON_SEARCH = [h('circle', { key: 'c', cx: 11, cy: 11, r: 7 }), h('path', { key: 'l', d: 'M20 20l-3.6-3.6' })]
      const ICON_SPINNER = [h('path', { key: 'a', d: 'M21 12a9 9 0 1 1-6.2-8.56' })]

      const iconBtn = (icon, onClick, title) =>
        h('button', { type: 'button', className: 'dsh-ds-whale-icon', onClick: onClick, title: title || '' }, icon)

      const ghostLink = (href, text, extra) =>
        h(
          'a',
          {
            href: href,
            target: '_blank',
            rel: 'noreferrer',
            className: 'dsh-ds-whale-ghost',
            style: Object.assign(
              {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                padding: '6px 8px',
                borderRadius: 9,
                border: '1px solid ' + T.border,
                color: T.text,
                fontSize: 11,
                textDecoration: 'none',
                whiteSpace: 'nowrap'
              },
              extra || null
            )
          },
          text
        )

      /* ---------- 页签 / 区间切换 ---------- */
      const tabBar = h(
        'div',
        {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 2,
            padding: 2,
            margin: '10px 0 9px',
            borderRadius: 10,
            background: 'color-mix(in srgb, ' + ACCENT + ' 4%, ' + T.bgSoft + ')',
            border: '1px solid color-mix(in srgb, ' + ACCENT + ' 12%, ' + T.borderSoft + ')',
            flex: '0 0 auto'
          }
        },
        [
          ['home', tt('概览')],
          ['usage', tt('用量')],
          ['history', tt('记录')]
        ].map(([id, label]) =>
          h(
            'button',
            {
              type: 'button',
              key: id,
              className: 'dsh-ds-whale-tab',
              'data-active': tab === id ? '1' : '0',
              onClick: () => {
                setTab(id)
                if (id === 'history') loadHistory('')
              },
              style:
                tab === id
                  ? {
                      color: '#ffffff',
                      background: ACCENT,
                      boxShadow: '0 6px 14px -8px color-mix(in srgb, ' + ACCENT + ' 85%, transparent)'
                    }
                  : { color: T.sub }
            },
            label
          )
        )
      )

      const rangeChips = (tail) =>
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4, marginBottom: 8, minWidth: 0 } },
          [
            ['today', tt('今日')],
            ['week', tt('近7天')],
            ['month', tt('本月')],
            ['all', tt('全部')]
          ].map(([id, label]) =>
            h(
              'button',
              {
                type: 'button',
                key: id,
                className: 'dsh-ds-whale-pill',
                'data-active': view === id ? '1' : '0',
                onClick: () => setView(id)
              },
              label
            )
          ),
          tail
            ? h(
                'span',
                {
                  style: {
                    marginLeft: 'auto',
                    fontSize: 8.5,
                    color: T.sub,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }
                },
                tail
              )
            : null
        )

      /* ---------- 面板本体 ---------- */
      const collapsedPanelMaxH =
        railEdge === 'top'
          ? Math.max(120, vh - (vp.tb || 0) - railH - 20)
          : railEdge === 'bottom'
            ? Math.max(120, vh - railH - 20)
            : Math.max(200, Math.min(600, Math.round(vh * 0.78), vh - 16))
      const panelPos = collapsed
        ? railEdge === 'right'
          ? { right: RAIL_W + 12, top: Math.max(8, Math.min(railPos, vh - collapsedPanelMaxH - 8)) }
          : railEdge === 'left'
            ? { left: RAIL_W + 12, top: Math.max(8, Math.min(railPos, vh - collapsedPanelMaxH - 8)) }
            : railEdge === 'top'
              ? {
                  top: (vp.tb || 0) + railH + 12,
                  left: Math.max(8, Math.min(railPos, Math.max(8, vw - 360)))
                }
              : { bottom: railH + 12, left: Math.max(8, Math.min(railPos, Math.max(8, vw - 360))) }
        : null
      const panel = open
        ? h(
            'div',
            {
              className: 'dsh-ds-whale-panel',
              style: Object.assign({}, cardStyle, {
                position: collapsed ? 'fixed' : 'absolute',
                ...(collapsed
                  ? panelPos
                  : { [dockedLeft ? 'left' : 'right']: 0, [openUp ? 'bottom' : 'top']: px + 10 }),
                maxHeight: collapsed ? collapsedPanelMaxH : panelMaxH,
                width: 344,
                maxWidth: collapsed ? 'calc(100vw - 24px)' : 'calc(100vw - 56px)',
                zIndex: collapsed ? 65 : undefined,
                padding: '12px 13px 11px',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                background:
                  'linear-gradient(180deg, color-mix(in srgb, ' + ACCENT + ' 7%, ' + T.bgSoft + ') 0%, color-mix(in srgb, ' + ACCENT + ' 12%, ' + T.bgSoft + ') 100%)',
                border: '1px solid color-mix(in srgb, ' + ACCENT + ' 14%, ' + T.border + ')',
                boxShadow:
                  '0 20px 48px -18px color-mix(in srgb, ' +
                  ACCENT +
                  ' 42%, rgba(15,23,42,0.35)), 0 2px 8px rgba(15,23,42,0.10)'
              })
            },
            /* 头部：一个品牌点 + 标题 + 两个图标按钮 */
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 7, flex: '0 0 auto' } },
              h('span', {
                style: {
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  flex: '0 0 auto',
                  background:
                    'linear-gradient(135deg, ' +
                    ACCENT +
                    ', color-mix(in srgb, ' +
                    ACCENT +
                    ' 35%, ' +
                    T.ok +
                    '))',
                  boxShadow: '0 0 0 3px color-mix(in srgb, ' + ACCENT + ' 16%, transparent)'
                }
              }),
              h('span', { style: { fontSize: 12.5, fontWeight: 700, letterSpacing: 0.2 } }, tt('DeepSeek 余额')),
              h('span', { style: { flex: '1 1 auto' } }),
              iconBtn(
                svgIcon(busy ? ICON_SPINNER : ICON_REFRESH, 14, busy ? 'dsh-ds-whale-spin' : null),
                refreshNow,
                tt('立即刷新余额')
              ),
              iconBtn(svgIcon(ICON_CLOSE, 14), () => setOpen(false), tt('收起面板'))
            ),

            /* 主数字卡：蓝色渐变主卡（两种主题都成立），白字压在主色上；
               左边余额、右边今日已用，下面接 24 小时价档带与当前单价 */
            h(
              'div',
              {
                style: {
                  position: 'relative',
                  flex: '0 0 auto',
                  marginTop: 10,
                  padding: '11px 13px 10px',
                  borderRadius: 16,
                  overflow: 'hidden',
                  color: '#fff',
                  border: '1px solid rgba(255,255,255,0.18)',
                  background:
                    'radial-gradient(140% 120% at 92% -14%, rgba(255,255,255,0.30) 0%, rgba(255,255,255,0) 54%), ' +
                    'linear-gradient(140deg, #4d7cff 0%, #3a5ce0 52%, #2f46bd 100%)',
                  boxShadow:
                    'inset 0 1px 0 rgba(255,255,255,0.28), 0 12px 26px -16px color-mix(in srgb, ' +
                    ACCENT +
                    ' 65%, transparent)'
                }
              },
              h(
                'div',
                {
                  style: {
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1.12fr) minmax(0, 1fr)',
                    gap: 11,
                    alignItems: 'flex-start'
                  }
                },
                /* 可用余额 */
                h(
                  'div',
                  { style: { minWidth: 0 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
                    h(
                      'span',
                      { style: { fontSize: 10, letterSpacing: 0.25, color: 'rgba(255,255,255,0.74)' } },
                      tt('可用余额')
                    ),
                    balance
                      ? h(
                          'span',
                          {
                            style: {
                              fontSize: 8.5,
                              color: 'rgba(255,255,255,0.55)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis'
                            }
                          },
                          (balance.source === 'account' ? tt('账号登录态') : 'API Key') + ' · ' + clockText(balance.at).slice(0, 5)
                        )
                      : null
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 27,
                        lineHeight: 1.14,
                        fontWeight: 700,
                        letterSpacing: -0.5,
                        fontVariantNumeric: 'tabular-nums',
                        marginTop: 2,
                        textShadow: '0 1px 2px rgba(18,28,80,0.16)'
                      }
                    },
                    balance ? curSym() + money(balance.total) : '—'
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 9.5,
                        marginTop: 2,
                        color: balance && balance.available === false ? '#ffd0cc' : 'rgba(255,255,255,0.66)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }
                    },
                    balance
                      ? balance.available === false
                        ? tt('余额不足不可用')
                        : tt('充值 ¥') + money(balance.topped) + ' · ' + tt('赠金 ¥') + money(balance.granted)
                      : data
                        ? tt('未取到')
                        : tt('加载中…')
                  ),
                  /* 余额构成：一条 3px 的细条，充值白一点、赠金淡一点，不占高度 */
                  balance && balance.total > 0 && balance.granted > 0 && balance.topped > 0
                    ? h(
                        'div',
                        {
                          title:
                            tt('充值') +
                            ' ' +
                            Math.round((balance.topped * 100) / balance.total) +
                            '% · ' +
                            tt('赠金') +
                            ' ' +
                            Math.round((balance.granted * 100) / balance.total) +
                            '%',
                          style: {
                            display: 'flex',
                            height: 3,
                            borderRadius: 999,
                            overflow: 'hidden',
                            marginTop: 5,
                            background: 'rgba(255,255,255,0.18)'
                          }
                        },
                        h('div', {
                          style: {
                            width: Math.round((balance.topped * 100) / balance.total) + '%',
                            background: 'rgba(255,255,255,0.88)'
                          }
                        }),
                        h('div', { style: { flex: '1 1 auto', background: 'rgba(255,255,255,0.4)' } })
                      )
                    : null
                ),
                /* 今日已用 */
                h(
                  'div',
                  {
                    style: {
                      minWidth: 0,
                      paddingLeft: 11,
                      borderLeft: '1px solid rgba(255,255,255,0.18)'
                    }
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                    h(
                      'span',
                      { style: { fontSize: 10, letterSpacing: 0.25, color: 'rgba(255,255,255,0.74)' } },
                      tt('今日已用')
                    ),
                    glassChip(official ? tt('官网口径') : tt('余额差口径'), official ? 'ok' : 'warn')
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 19,
                        lineHeight: 1.28,
                        fontWeight: 650,
                        letterSpacing: -0.3,
                        fontVariantNumeric: 'tabular-nums',
                        marginTop: 2,
                        textShadow: '0 1px 2px rgba(18,28,80,0.16)'
                      }
                    },
                    curSym() + money(spentToday)
                  ),
                  budget > 0
                    ? h(
                        'div',
                        { style: { marginTop: 3 } },
                        budgetRatio >= 0.05
                          ? h(
                              'div',
                              {
                                style: {
                                  height: 3,
                                  borderRadius: 999,
                                  background: 'rgba(255,255,255,0.22)',
                                  overflow: 'hidden',
                                  marginBottom: 3
                                }
                              },
                              h('div', {
                                style: {
                                  height: '100%',
                                  width: Math.min(100, Math.round(budgetRatio * 100)) + '%',
                                  borderRadius: 999,
                                  background: budgetRatio >= 1 ? '#ffb4a8' : '#ffffff'
                                }
                              })
                            )
                          : null,
                        h(
                          'div',
                          {
                            style: {
                              fontSize: 8.5,
                              color: budgetRatio >= 1 ? '#ffd0cc' : 'rgba(255,255,255,0.62)',
                              marginTop: 2,
                              whiteSpace: 'nowrap'
                            }
                          },
                          tt('预算') + ' ' + curSym() + money(budget) + ' · ' + Math.min(999, Math.round(budgetRatio * 100)) + '%'
                        )
                      )
                    : h(
                        'div',
                        { style: { fontSize: 9.5, color: 'rgba(255,255,255,0.58)', marginTop: 2 } },
                        tt('预算') + ' ' + tt('未设')
                      )
                )
              ),

              /* 时段：24 小时价档带 + 此刻游标 */
              peak
                ? (() => {
                    const bj = new Date(Date.now() + 8 * 3600 * 1000)
                    const mins = bj.getUTCHours() * 60 + bj.getUTCMinutes()
                    const segs = peak.weekend
                      ? [{ from: 0, to: 24, peak: false }]
                      : [
                          { from: 0, to: 9, peak: false },
                          { from: 9, to: 12, peak: true },
                          { from: 12, to: 14, peak: false },
                          { from: 14, to: 18, peak: true },
                          { from: 18, to: 24, peak: false }
                        ]
                    return h(
                      'div',
                      { style: { marginTop: 9, paddingTop: 8, borderTop: '1px solid rgba(255,255,255,0.16)' } },
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 5, marginBottom: 5 } },
                        h('span', {
                          style: {
                            width: 5,
                            height: 5,
                            borderRadius: 999,
                            flex: '0 0 auto',
                            background: peak.isPeak ? '#ffd479' : '#7ef0bd',
                            boxShadow: '0 0 0 3px rgba(255,255,255,0.10)'
                          }
                        }),
                        h(
                          'span',
                          { style: { fontSize: 10, fontWeight: 650, color: '#ffffff' } },
                          tt(peak.label)
                        ),
                        h(
                          'span',
                          { style: { fontSize: 9.5, color: 'rgba(255,255,255,0.72)' } },
                          peak.rateLabel ? tt(peak.rateLabel) : ''
                        ),
                        h('span', { style: { fontSize: 9.5, color: 'rgba(255,255,255,0.34)' } }, '·'),
                        h(
                          'span',
                          {
                            style: {
                              fontSize: 9.5,
                              color: 'rgba(255,255,255,0.7)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis'
                            }
                          },
                          tt(peak.weekend ? '周末' : '工作日') + ' ' + (peak.window || '')
                        ),
                        h(
                          'span',
                          {
                            style: {
                              marginLeft: 'auto',
                              fontSize: 9,
                              color: 'rgba(255,255,255,0.7)',
                              fontVariantNumeric: 'tabular-nums',
                              whiteSpace: 'nowrap'
                            }
                          },
                          tt('距') + tt(peak.nextIsPeak ? '高峰' : '空闲') + ' ' + dhm(secondsLeft)
                        )
                      ),
                      h(
                        'div',
                        {
                          title: peakTip,
                          style: {
                            position: 'relative',
                            height: 5,
                            borderRadius: 999,
                            background: 'rgba(255,255,255,0.14)',
                            overflow: 'hidden'
                          }
                        },
                        segs.map((s, i) =>
                          h('div', {
                            key: 'pkseg' + i,
                            style: {
                              position: 'absolute',
                              top: 0,
                              bottom: 0,
                              left: (s.from / 24) * 100 + '%',
                              width: ((s.to - s.from) / 24) * 100 + '%',
                              background: s.peak ? 'rgba(255,214,120,0.88)' : 'rgba(255,255,255,0.42)'
                            }
                          })
                        ),
                        h('div', {
                          style: {
                            position: 'absolute',
                            top: -1,
                            bottom: -1,
                            left: (mins / 1440) * 100 + '%',
                            width: 2,
                            marginLeft: -1,
                            borderRadius: 2,
                            background: '#ffffff',
                            opacity: 0.92,
                            boxShadow: '0 0 0 2px rgba(28,42,120,0.35)'
                          }
                        })
                      )
                    )
                  })()
                : null,

            ),

            /* 取数失败 / 请求失败：一行就够，别占掉正文 */
            error
              ? h(
                  'div',
                  {
                    style: {
                      flex: '0 0 auto',
                      marginTop: 8,
                      padding: '5px 8px',
                      borderRadius: 8,
                      background: 'color-mix(in srgb, ' + T.err + ' 9%, transparent)',
                      color: T.err,
                      fontSize: 10,
                      lineHeight: 1.45,
                      wordBreak: 'break-all'
                    }
                  },
                  tt('请求失败：') + error + tt('（每 4 秒自动重试）')
                )
              : null,
            data && data.balanceError
              ? h(
                  'div',
                  {
                    style: {
                      flex: '0 0 auto',
                      marginTop: 8,
                      padding: '5px 8px',
                      borderRadius: 8,
                      background: 'color-mix(in srgb, ' + T.warn + ' 10%, transparent)',
                      color: T.warn,
                      fontSize: 10,
                      lineHeight: 1.45,
                      wordBreak: 'break-all'
                    }
                  },
                  tt('余额取数失败：') +
                    data.balanceError.message +
                    tt('（自动重试中，') +
                    (data.balance ? tt('下方数字是上次成功的结果') : tt('暂无可用余额')) +
                    '）'
                )
              : null,

            tabBar,

            /* 内容区：只有这里滚动，头尾固定 */
            h(
              'div',
              {
                className: 'dsh-ds-whale-scroll',
                style: {
                  flex: '1 1 auto',
                  minHeight: 0,
                  overflowY: 'auto',
                  overflowX: 'hidden',
                  marginRight: -4,
                  paddingRight: 4
                }
              },
              tab === 'home' ? renderOverview() : tab === 'usage' ? renderUsage() : renderHistory()
            )
          )
        : null

      function renderOverview() {
        const ledgerRows = []
        const t = (official && official.tokens) || null
        const forecast = (data && data.forecast) || null
        const session = (data && data.session) || null
        const external = (data && data.external) || null
        const hitTokens = Number(t && t.hit) || 0
        const missTokens = Number(t && t.miss) || 0
        const hitRate = hitTokens + missTokens > 0 ? Math.round((hitTokens * 100) / (hitTokens + missTokens)) : null
        if (official) {
          ledgerRows.push(
            kvRow(
              tt('官网用量'),
              official.requests +
                tt(' 次请求 · ') +
                tokenText(official.tokens ? official.tokens.total : 0) +
                ' tokens'
            )
          )
          ledgerRows.push(
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 8.5,
                  color: T.sub,
                  marginTop: -1,
                  paddingBottom: 2,
                  fontVariantNumeric: 'tabular-nums',
                  minWidth: 0
                }
              },
              h(
                'span',
                { style: { minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                tt('缓存命中') + ' ' + tokenText(hitTokens) + ' · ' + tt('输入') + ' ' + tokenText(missTokens) + ' · ' + tt('输出') + ' ' + tokenText(t && t.response)
              ),
              hitRate == null
                ? null
                : h(
                    'span',
                    {
                      title: tt('缓存命中率'),
                      style: {
                        marginLeft: 'auto',
                        flex: '0 0 auto',
                        fontWeight: 700,
                        color: hitRate >= 80 ? T.ok : hitRate >= 50 ? T.sub : T.warn
                      }
                    },
                    tt('命中率') + ' ' + hitRate + '%'
                  )
            )
          )
        }
        ledgerRows.push(kvRow(tt('余额差观测'), curSym() + money(today.spent) + ' · ' + today.count + tt(' 轮记账')))
        if (today.base != null) ledgerRows.push(kvRow(tt('起始余额'), curSym() + money(today.base)))
        if (today.drift)
          ledgerRows.push(
            kvRow(tt('偏差'), (today.drift > 0 ? '+' : '-') + curSym() + money(Math.abs(today.drift)), {
              tone: Math.abs(today.drift) < 0.01 ? T.sub : T.warn
            })
          )

        const lastTurnRow =
          data && data.lastTurn
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    marginTop: 8,
                    paddingTop: 7,
                    borderTop: '1px dashed color-mix(in srgb, ' + ACCENT + ' 22%, ' + T.borderSoft + ')'
                  }
                },
                h('span', { style: { fontSize: 8.5, color: T.sub, whiteSpace: 'nowrap' } }, tt('最近一轮')),
                h(
                  'span',
                  {
                    style: {
                      fontSize: 10.5,
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis'
                    }
                  },
                  (data.lastTurn.model || 'deepseek') + (data.lastTurn.assumed ? ' · ' + tt('估算') : '')
                ),
                h(
                  'span',
                  { style: { fontSize: 8.5, color: T.sub, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
                  tt('入') + ' ' + tokenText(data.lastTurn.input) + ' · ' + tt('出') + ' ' + tokenText(data.lastTurn.output)
                ),
                h(
                  'span',
                  {
                    title: data.lastTurn.anomaly
                      ? tt('比平时贵 ') + data.lastTurn.anomaly.ratio + tt(' 倍')
                      : undefined,
                    style: {
                      marginLeft: 'auto',
                      fontSize: 11,
                      fontWeight: 700,
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                      color: data.lastTurn.anomaly ? T.warn : undefined
                    }
                  },
                  (data.lastTurn.anomaly ? '⚠ ' : '') + curSym() + money(data.lastTurn.cost)
                )
              )
            : null

        return h(
          'div',
          null,
          h(
            'div',
            { style: panelSurface() },
            groupTitle(
              tt('今日账本'),
              h(
                'span',
                {
                  style: {
                    fontSize: 8.5,
                    color: T.sub,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    maxWidth: 168
                  }
                },
                official ? tt('数字取自官网用量接口') : tt('官网接口未通，暂用余额下降口径')
              )
            ),
            ledgerRows,
            links && links.usageUrl
              ? h(
                  'a',
                  {
                    href: links.usageUrl,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'dsh-ds-whale-link',
                    style: { marginTop: 6 }
                  },
                  tt('对账：官网用量页 ↗')
                )
              : null,
            priceNow
              ? h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      marginTop: 5,
                      fontSize: 8.5,
                      color: T.sub,
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden'
                    }
                  },
                  h('span', { style: { opacity: 0.75 } }, tt('当前单价')),
                  h('span', { style: { opacity: 0.4 } }, '·'),
                  h(
                    'span',
                    { style: { overflow: 'hidden', textOverflow: 'ellipsis' } },
                    (priceNow.slot === 'peak' ? tt('高峰期') : tt('空闲期')) +
                      ' ' +
                      tt('缓存') +
                      ' ' +
                      priceNow.flash.hit +
                      ' / ' +
                      tt('输入') +
                      ' ' +
                      priceNow.flash.miss +
                      ' / ' +
                      tt('输出') +
                      ' ' +
                      priceNow.flash.out
                  )
                )
              : null,
            lastTurnRow
          ),

          forecast || session || external
            ? h(
                'div',
                { style: panelSurface({ marginTop: 7, padding: '8px 11px' }) },
                forecast && forecast.daysLeft != null
                  ? h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'baseline',
                          gap: 6,
                          fontSize: 10.5,
                          fontVariantNumeric: 'tabular-nums'
                        }
                      },
                      h('span', { style: { fontWeight: 700 } }, tt('预计')),
                      h('span', null, tt('余额还能用 ') + forecast.daysLeft + tt(' 天')),
                      forecast.monthProjection > 0
                        ? h(
                            'span',
                            { style: { marginLeft: 'auto', color: T.sub, fontSize: 9.5 } },
                            tt('本月预计 ¥') + money(forecast.monthProjection)
                          )
                        : null
                    )
                  : null,
                session && session.turns > 0
                  ? h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'baseline',
                          gap: 6,
                          marginTop: 5,
                          fontSize: 10.5,
                          fontVariantNumeric: 'tabular-nums'
                        }
                      },
                      h('span', { style: { fontWeight: 700 } }, tt('本对话')),
                      h('span', null, curSym() + money(session.cost) + ' · ' + session.turns + tt(' 轮')),
                      h('span', { style: { marginLeft: 'auto', color: T.sub, fontSize: 9.5 } }, session.model || '')
                    )
                  : null,
                external
                  ? h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          marginTop: 6,
                          fontSize: 9.5,
                          color: T.warn,
                          lineHeight: 1.45
                        }
                      },
                      h('span', { style: { width: 5, height: 5, borderRadius: 999, background: T.warn, flex: '0 0 auto' } }),
                      h('span', null, tt('余额口径多花 ¥') + money(external.amount) + tt('，可能是别的客户端在用同一个 key'))
                    )
                  : null
              )
            : null,

          today.topup > 0 && Number(today.pendingAdjust) > 0
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    marginTop: 7,
                    padding: '7px 10px',
                    borderRadius: 11,
                    background: 'color-mix(in srgb, ' + T.warn + ' 10%, transparent)',
                    border: '1px solid color-mix(in srgb, ' + T.warn + ' 26%, transparent)'
                  }
                },
                h('span', { style: { width: 5, height: 5, borderRadius: 999, background: T.warn, flex: '0 0 auto' } }),
                h(
                  'span',
                  { style: { fontSize: 10, color: T.warn, lineHeight: 1.45, minWidth: 0 } },
                  tt('今日有充值记录 ¥') + money(today.topup) + tt('（待核对余额调整）')
                ),
                h(
                  Btn,
                  { onClick: () => ledger('ack-adjust'), style: { marginLeft: 'auto', padding: '2px 7px', fontSize: 10 } },
                  tt('核对')
                )
              )
            : null,

          h(
            'div',
            { style: { display: 'flex', gap: 6, marginTop: 9 } },
            h(
              Btn,
              { onClick: refreshNow, tone: 'brand', style: { flex: '1 1 auto', padding: '6px 0', borderRadius: 9 } },
              busy ? tt('刷新中…') : tt('刷新余额')
            ),
            links && links.usageUrl ? ghostLink(links.usageUrl, tt('看用量'), { flex: '1 1 auto' }) : null,
            h(Btn, { onClick: openTopUp, style: { flex: '1 1 auto', padding: '6px 0', borderRadius: 9 } }, tt('去充值'))
          )
        )
      }

      function renderUsage() {
        const totals =
          (data && data.totals) || { spent: 0, topup: 0, estimate: 0, last7Spent: 0, last7Estimate: 0, turns: 0, days: 0 }
        const recent = (data && data.recent) || []
        const weekTurns = recent.slice(0, 7).reduce((s, d) => s + (Number(d && d.count) || 0), 0)
        const monthAgg = (data && data.month) || { spent: 0, estimate: 0, turns: 0, days: 0, key: '' }
        const monthlyBudget = Number(settings && settings.monthlyBudget) || 0
        const viewData =
          view === 'today'
            ? { spent: today.spent, estimate: today.estimate, turns: today.count, label: tt('今日') }
            : view === 'month'
              ? { spent: monthAgg.spent, estimate: monthAgg.estimate, turns: monthAgg.turns, label: tt('本月') }
              : view === 'week'
                ? { spent: totals.last7Spent, estimate: totals.last7Estimate, turns: weekTurns, label: tt('近 7 天') }
                : { spent: totals.spent, estimate: totals.estimate, turns: totals.turns, label: tt('全部') }
        const models = (data && data.models) || []
        const basis =
          view === 'today'
            ? official
              ? tt('官网口径')
              : tt('余额差口径')
            : view === 'month'
              ? tt('本月账本口径')
              : tt('账本口径')

        /* 近 14 天柱状：有观测用观测，没有观测的那天用本机估算兜底 */
        const series = ((data && data.recent) || []).slice(0, 14).reverse()
        const dayValue = (d) => (Number(d && d.spent) > 0 ? Number(d.spent) : Number(d && d.estimate) || 0)
        const seriesMax = series.reduce((m, d) => Math.max(m, dayValue(d)), 0)
        const seriesSum = series.reduce((s, d) => s + dayValue(d), 0)

        /* 四个数字并成一张卡：比四个小盒子少三层描边，也短一截 */
        const stat = (label, value, first) =>
          h(
            'div',
            {
              style: {
                minWidth: 0,
                paddingLeft: first ? 0 : 10,
                borderLeft: first ? 'none' : '1px solid ' + T.borderSoft
              }
            },
            h('div', { style: { fontSize: 8.5, color: T.sub, letterSpacing: 0.2, whiteSpace: 'nowrap' } }, label),
            h(
              'div',
              {
                style: {
                  fontSize: 14,
                  fontWeight: 650,
                  letterSpacing: -0.2,
                  fontVariantNumeric: 'tabular-nums',
                  marginTop: 2,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis'
                }
              },
              value
            )
          )

        return h(
          'div',
          null,
          rangeChips(viewData.label + ' · ' + basis),

          h(
            'div',
            { style: panelSurface({ padding: '8px 10px' }) },
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' } },
              stat(tt('观测消费'), curSym() + money(viewData.spent), true),
              stat(tt('本机估算'), curSym() + money(viewData.estimate)),
              stat(tt('轮次'), viewData.turns == null ? '—' : String(viewData.turns)),
              stat(tt('累计充值'), curSym() + money(totals.topup))
            )
          ),

          monthlyBudget > 0
            ? h(
                'div',
                {
                  style: {
                    marginTop: 6,
                    padding: '0 2px',
                    fontSize: 9.5,
                    color: T.sub,
                    fontVariantNumeric: 'tabular-nums'
                  }
                },
                tt('本月预算') +
                  ' ' +
                  curSym() +
                  money(monthlyBudget) +
                  ' · ' +
                  (LANG === 'en' ? 'used ' : '已用 ') +
                  curSym() +
                  money(monthAgg.spent) +
                  ' (' +
                  Math.min(999, Math.round((monthAgg.spent / monthlyBudget) * 100)) +
                  '%)'
              )
            : null,

          h(
            'div',
            { style: panelSurface({ marginTop: 7, padding: '8px 11px' }) },
            groupTitle(
              tt('花费趋势'),
              h(
                'span',
                { style: { fontSize: 8.5, color: T.sub, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } },
                tt('近 14 天') + ' · ' + tt('日均 ¥') + money(seriesSum / Math.max(1, series.length))
              )
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 44, marginTop: 2 } },
              series.map((d, i) => {
                const v = dayValue(d)
                const pct = seriesMax > 0 ? Math.max(v > 0 ? 6 : 2, Math.round((v / seriesMax) * 100)) : 2
                return h('div', {
                  key: (d && d.date) || i,
                  title: ((d && d.date) || '') + ' · ' + curSym() + money(v),
                  style: {
                    flex: '1 1 0',
                    minWidth: 0,
                    height: pct + '%',
                    borderRadius: 3,
                    background:
                      i === series.length - 1
                        ? 'linear-gradient(180deg, ' + ACCENT + ', color-mix(in srgb, ' + ACCENT + ' 55%, transparent))'
                        : 'color-mix(in srgb, ' + ACCENT + ' ' + (v > 0 ? 38 : 10) + '%, transparent)'
                  }
                })
              })
            ),
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 8,
                  color: T.sub,
                  marginTop: 3,
                  fontVariantNumeric: 'tabular-nums',
                  opacity: 0.9
                }
              },
              h('span', null, ((series[0] && series[0].date) || '').slice(5)),
              h('span', null, tt('今天'))
            )
          ),

          official && Array.isArray(official.hours) && official.hours.length
            ? (() => {
                const slots = new Array(24).fill(0)
                for (const h of official.hours) {
                  const raw = Number(h && h.time)
                  if (!Number.isFinite(raw) || raw <= 0) continue
                  const shifted = (((raw + 8 * 3600) % 86400) + 86400) % 86400
                  const idx = Math.floor(shifted / 3600)
                  slots[idx] += Number(h && h.cost) || 0
                }
                const hMax = slots.reduce((m, v) => Math.max(m, v), 0)
                const hSum = slots.reduce((s, v) => s + v, 0)
                return h(
                  'div',
                  { style: panelSurface({ marginTop: 7, padding: '8px 11px' }) },
                  groupTitle(
                    tt('今日小时花费'),
                    h('span', { style: { fontSize: 8.5, color: T.sub } }, tt('官网口径') + ' · ' + curSym() + money(hSum))
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'flex-end', gap: 1, height: 34, marginTop: 2 } },
                    slots.map((v, i) =>
                      h('div', {
                        key: i,
                        title: String(i).padStart(2, '0') + ':00 · ' + curSym() + money(v),
                        style: {
                          flex: '1 1 0',
                          minWidth: 0,
                          height: (hMax > 0 ? Math.max(v > 0 ? 6 : 2, Math.round((v / hMax) * 100)) : 2) + '%',
                          borderRadius: 2,
                          background: 'color-mix(in srgb, ' + ACCENT + ' ' + (v > 0 ? 55 : 10) + '%, transparent)'
                        }
                      })
                    )
                  )
                )
              })()
            : null,

          /* 模型费用：只看前三个，够判断钱花在哪 */
          h(
            'div',
            { style: panelSurface({ marginTop: 7, padding: '8px 11px' }) },
            groupTitle(
              tt('模型费用'),
              models[0]
                ? h('span', { style: { fontSize: 8.5, color: T.sub } }, models[0].model + ' ' + tt('占比最高'))
                : null
            ),
            models.length
              ? models.slice(0, 3).map((m, i) => {
                  const max = Number(models[0].cost) || 1
                  const pct = Math.max(3, Math.round(((Number(m.cost) || 0) / max) * 100))
                  return h(
                    'div',
                    { key: m.model || 'unknown', style: { marginTop: i === 0 ? 2 : 6 } },
                    h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'baseline',
                          justifyContent: 'space-between',
                          gap: 8,
                          marginBottom: 2
                        }
                      },
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 10.5,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }
                        },
                        (m.model || 'unknown') + (m.count != null ? ' · ' + m.count + tt(' 轮') : '')
                      ),
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 10.5,
                            color: T.sub,
                            fontVariantNumeric: 'tabular-nums',
                            whiteSpace: 'nowrap'
                          }
                        },
                        curSym() + money(m.cost)
                      )
                    ),
                    h(
                      'div',
                      {
                        style: {
                          height: 2,
                          borderRadius: 999,
                          background: 'color-mix(in srgb, ' + T.text + ' 7%, transparent)',
                          overflow: 'hidden'
                        }
                      },
                      h('div', {
                        style: {
                          height: '100%',
                          width: pct + '%',
                          borderRadius: 999,
                          background:
                            'linear-gradient(90deg, color-mix(in srgb, ' +
                            ACCENT +
                            ' 45%, transparent), ' +
                            ACCENT +
                            ')'
                        }
                      })
                    )
                  )
                })
              : h('div', { style: { fontSize: 10, color: T.sub, padding: '3px 0' } }, tt('暂无记录'))
          )
        )
      }

      function renderHistory() {
        const all = history && Array.isArray(history.entries) ? history.entries : data ? data.todayEntries || [] : []
        const weekAgo = (data && data.recent && data.recent[6] && data.recent[6].date) || ''
        /* 专门搜过之后就不再按区间裁剪：命中的记录全给出来。
           只看 history 上记下的「这次是按什么词搜的」，光在输入框里打字不算搜过 */
        const searching = !!(history && String(history.query || '').trim())
        const list = (all || []).filter((e) => {
          if (searching) return true
          const d = e.date || todayKey
          if (view === 'all') return true
          if (view === 'week') return weekAgo ? d >= weekAgo : true
          return d === todayKey
        })
        const sum = list.reduce((s, e) => s + (Number(e.cost) || 0), 0)
        const rows = []
        let lastDay = ''
        list.forEach((e, i) => {
          const d = e.date || todayKey
          if (d !== lastDay) {
            lastDay = d
            rows.push(
              h(
                'div',
                {
                  key: 'day:' + d + ':' + i,
                  style: { display: 'flex', alignItems: 'center', gap: 7, padding: '7px 0 3px' }
                },
                h(
                  'span',
                  { style: { fontSize: 9, fontWeight: 700, letterSpacing: 0.4, color: T.sub, whiteSpace: 'nowrap' } },
                  d === todayKey ? tt('今天') + ' · ' + d.slice(5) : d.slice(5)
                ),
                h('span', { style: { flex: '1 1 auto', height: 1, background: T.borderSoft } })
              )
            )
          }
          rows.push(
            h(
              'div',
              {
                key: (e.t || d) + ':' + i,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  padding: '5px 0',
                  borderBottom: '1px solid ' + T.borderSoft
                }
              },
              h(
                'div',
                { style: { flex: '1 1 auto', minWidth: 0 } },
                h(
                  'div',
                  {
                    style: {
                      fontSize: 11,
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis'
                    }
                  },
                  e.model || 'deepseek'
                ),
                h(
                  'div',
                  {
                    style: {
                      fontSize: 9.5,
                      color: T.sub,
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap'
                    }
                  },
                  clockText(e.t).slice(0, 5) +
                    ' · ' +
                    tt('入') +
                    ' ' +
                    tokenText(e.input) +
                    ' · ' +
                    tt('出') +
                    ' ' +
                    tokenText(e.output)
                )
              ),
              h(
                'div',
                {
                  style: {
                    fontSize: 11.5,
                    fontWeight: 650,
                    fontVariantNumeric: 'tabular-nums',
                    whiteSpace: 'nowrap'
                  }
                },
                curSym() + money(e.cost)
              )
            )
          )
        })

        return h(
          'div',
          null,
          rangeChips(),

          h(
            'div',
            { style: { display: 'flex', gap: 5, marginBottom: 7 } },
            h(
              'div',
              {
                style: {
                  position: 'relative',
                  flex: '1 1 auto',
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'center'
                }
              },
              h(
                'span',
                {
                  style: {
                    position: 'absolute',
                    left: 8,
                    display: 'inline-flex',
                    color: T.sub,
                    pointerEvents: 'none'
                  }
                },
                svgIcon(ICON_SEARCH, 12)
              ),
              h('input', {
                value: query,
                placeholder: tt('按模型名 / 日期搜索'),
                onChange: (e) => setQuery(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') loadHistory(query)
                },
                style: {
                  flex: '1 1 auto',
                  minWidth: 0,
                  width: '100%',
                  border: '1px solid color-mix(in srgb, ' + ACCENT + ' 13%, ' + T.borderSoft + ')',
                  background: 'color-mix(in srgb, ' + ACCENT + ' 2%, ' + T.bg + ')',
                  color: T.text,
                  borderRadius: 8,
                  padding: '5px 8px 5px 24px',
                  fontSize: 11,
                  outline: 'none'
                }
              })
            ),
            h(Btn, { onClick: () => loadHistory(query), style: { padding: '5px 8px' } }, tt('搜索')),
            history
              ? h(
                  Btn,
                  {
                    onClick: () => {
                      setHistory(null)
                      setQuery('')
                    },
                    style: { padding: '5px 8px' }
                  },
                  tt('还原')
                )
              : null
          ),

          h(
            'div',
            { style: panelSurface({ padding: '4px 10px 6px' }) },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '5px 0 2px'
                }
              },
              h(
                'span',
                { style: { fontSize: 9.5, fontWeight: 650, letterSpacing: 0.5, color: T.sub } },
                searching
                  ? tt('搜索结果')
                  : view === 'today'
                    ? tt('今日')
                    : view === 'month'
                      ? tt('本月')
                      : view === 'week'
                        ? tt('近 7 天')
                        : tt('全部')
              ),
              h(
                'span',
                { style: { fontSize: 9.5, color: T.sub, fontVariantNumeric: 'tabular-nums' } },
                list.length + tt(' 条 · ') + curSym() + money(sum)
              )
            ),
            rows.length
              ? h(
                  'div',
                  { className: 'dsh-ds-whale-scroll', style: { maxHeight: 214, overflowY: 'auto' } },
                  rows
                )
              : h(
                  'div',
                  { style: { fontSize: 10.5, color: T.sub, padding: '16px 0', textAlign: 'center' } },
                  tt('暂无记录')
                )
          ),

          h(
            'div',
            { style: { display: 'flex', gap: 5, marginTop: 8, flexWrap: 'wrap' } },
            h(
              Btn,
              { onClick: () => ledger('clear-today'), title: tt('只清今日账本'), style: { flex: '1 1 auto', fontSize: 10.5 } },
              tt('清空今日')
            ),
            h(
              Btn,
              { onClick: () => ledger('clear-all'), title: tt('清空全部历史'), style: { flex: '1 1 auto', fontSize: 10.5 } },
              tt('清空全部')
            ),
            h(
              Btn,
              {
                onClick: () => ledger('rebaseline'),
                title: tt('充值后重置基线，避免被算成消费'),
                style: { flex: '1 1 auto', fontSize: 10.5 }
              },
              tt('重置基线')
            )
          )
        )
      }

      /* ---------------- 鲸鱼本体 ---------------- */

      /* 形象表情：被戳 → 气鼓鼓；问候 → 挥手打招呼；看天气 → 托腮思考；其余播报 → 脸红说话；余额告警 → 慌张；平时 → 平静 */
      const bubbleMood = bubble
        ? bubble.tone === 'warn'
          ? 'panic'
          : bubble.kind === 'poke'
            /* 戳击气泡永远是气鼓鼓：不走 blush 兜底，click 流程只有 angry → 待机 */
            ? 'angry'
            : bubble.mood || 'blush'
        : 'calm'
      const showMood = mood === 'angry' ? 'angry' : bubbleMood
      /* 被戳 → 受击抖动；打招呼 → 慢慢晃；思考 → 更慢地浮；说话 → 轻微上下浮动；告警 → 更急的浮动；平时 → 静止 */
      const whaleAnim =
        mood === 'angry'
          ? 'dsh-ds-whale-hit-' + (hitN % 2 ? 'a' : 'b') + ' 560ms cubic-bezier(.36,.07,.19,.97)'
          : showMood === 'greet'
            ? 'dsh-ds-whale-talk 1.35s ease-in-out 2'
            : showMood === 'think'
              ? 'dsh-ds-whale-talk 2.3s ease-in-out infinite'
              : showMood === 'blush'
                ? 'dsh-ds-whale-talk 1.7s ease-in-out infinite'
                : showMood === 'panic'
                  ? 'dsh-ds-whale-talk 0.85s ease-in-out infinite'
                  : 'none'
      const moodImg = (src, key, alt) =>
        h('img', {
          key,
          src,
          alt,
          draggable: false,
          className: 'dsh-ds-whale-mood',
          style: {
            /* 行内也写一份定位，不依赖注入的 <style> 是否生效 */
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            pointerEvents: 'none',
            opacity: showMood === key ? 1 : 0,
            transform: showMood === key ? 'scale(1) translateY(0)' : 'scale(0.94) translateY(6px)'
          }
        })

      /* 刷新中的视觉层：光环 + conic-gradient 转圈环（和受击抖动完全分开） */
      const refreshLayers = refreshing
        ? [
            h('div', {
              key: 'refresh-glow',
              className: 'dsh-ds-whale-glow',
              style: {
                position: 'absolute',
                inset: -8,
                borderRadius: '50%',
                background:
                  'radial-gradient(circle, rgba(59,130,246,0.55) 0%, rgba(59,130,246,0.10) 58%, rgba(59,130,246,0) 72%)',
                pointerEvents: 'none'
              }
            }),
            h('div', {
              key: 'refresh-ring',
              className: 'dsh-ds-whale-spin',
              style: {
                position: 'absolute',
                inset: Math.round(px * 0.05),
                borderRadius: '50%',
                background:
                  'conic-gradient(from 0deg, rgba(56,189,248,0) 0deg, rgba(56,189,248,0.18) 130deg, #38bdf8 300deg, #818cf8 360deg)',
                WebkitMask:
                  'radial-gradient(farthest-side, transparent calc(100% - 5px), #000 calc(100% - 4px))',
                mask: 'radial-gradient(farthest-side, transparent calc(100% - 5px), #000 calc(100% - 4px))',
                pointerEvents: 'none'
              }
            })
          ]
        : []

      const badgeTone = refreshing
        ? T.brand
        : flash
          ? flash.tone === 'err'
            ? T.err
            : flash.tone === 'warn'
              ? T.warn
              : flash.tone === 'ok'
                ? T.ok
                : T.brand
          : T.brand
      const badgeText = refreshing ? tt('刷新中…') : flash ? flash.text : ''
      const badge = badgeText
        ? h(
            'div',
            {
              key: 'badge-' + (refreshing ? 'r' : String(flash && flash.key)),
              className: 'dsh-ds-whale-badge',
              style: {
                position: 'absolute',
                top: '-4%',
                right: '-8%',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 8px',
                borderRadius: 999,
                border: '1px solid ' + badgeTone,
                background: T.bg,
                color: badgeTone,
                fontSize: 10.5,
                fontWeight: 700,
                whiteSpace: 'nowrap',
                boxShadow: '0 8px 18px rgba(15,23,42,0.22)',
                pointerEvents: 'none'
              }
            },
            h('span', { key: 't' }, badgeText),
            refreshing
              ? h(
                  'span',
                  { key: 'd', className: 'dsh-ds-whale-dots', style: { display: 'inline-flex', gap: 2 } },
                  [0, 1, 2].map((i) =>
                    h('span', {
                      key: i,
                      style: {
                        display: 'block',
                        width: 3,
                        height: 3,
                        borderRadius: 2,
                        background: badgeTone
                      }
                    })
                  )
                )
              : null
          )
        : null

      const whale = h(
        'button',
        {
          type: 'button',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: onPointerUp,
          onPointerEnter: showWhaleHover,
          onPointerLeave: hideWhaleHoverSoon,
          onContextMenu: openMenu,
          'data-mood': showMood,
          'data-build': BUILD,
          'data-refreshing': refreshing ? '1' : '0',
          title: balance ? tt('DeepSeek 余额 ¥') + money(balance.total) + tt(' · 今日 ¥') + money(today.spent) : tt('DeepSeek 余额'),
          style: {
            position: 'absolute',
            width: px,
            height: px,
            right: 0,
            bottom: 0,
            borderRadius: Math.round(px * 0.24),
            border: 'none',
            cursor: refreshing ? 'progress' : 'grab',
            padding: 0,
            touchAction: 'none',
            pointerEvents: 'auto',
            background: 'transparent',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            userSelect: 'none',
            filter: 'none',
            animation: whaleAnim,
            transition: 'transform 160ms cubic-bezier(.34,1.56,.64,1)',
            transform: refreshing ? 'scale(1.04)' : 'scale(1)'
          }
        },
        moodImg(moodSrc('calm', 512), 'calm', tt('DeepSeek 小鲸鱼')),
        moodImg(moodSrc('angry', 512), 'angry', tt('DeepSeek 小鲸鱼（气鼓鼓）')),
        moodImg(moodSrc('blush', 512), 'blush', tt('DeepSeek 小鲸鱼（脸红说话）')),
        moodImg(moodSrc('panic', 512), 'panic', tt('DeepSeek 小鲸鱼（慌张）')),
        moodImg(moodSrc('greet', 512), 'greet', tt('DeepSeek 小鲸鱼（打招呼）')),
        moodImg(moodSrc('think', 512), 'think', tt('DeepSeek 小鲸鱼（托腮思考）')),
        ...refreshLayers,
        badge
      )

      /* 右键菜单：左键刷余额、右键出菜单，两套交互互不干扰 */
      const menuItem = (key, label, icon, onClick) =>
        h(
          'button',
          { key, type: 'button', className: 'dsh-ds-whale-menu-item', onClick },
          h('span', { className: 'dsh-ds-whale-menu-icon' }, icon),
          h('span', null, label)
        )
      const menuNode = menu
        ? h(
            'div',
            {
              key: 'dsh-ds-whale-menu',
              'data-dsh-ds-whale-menu': '1',
              className: 'dsh-ds-whale-menu',
              onContextMenu: (e) => e.preventDefault(),
              style: {
                position: 'fixed',
                left: Math.round(menu.x),
                top: Math.round(menu.y),
                zIndex: 71,
                width: MENU_W,
                padding: 6,
                borderRadius: 13,
                border: '1px solid ' + T.border,
                background: T.bg,
                color: T.text,
                boxShadow: '0 20px 48px rgba(15,23,42,0.28)',
                pointerEvents: 'auto',
                userSelect: 'none'
              }
            },
            menuItem('refresh', tt('立即刷新余额'), '🔄', () => {
              setMenu(null)
              clickRefresh()
            }),
            menuItem('detail', tt('查看余额详情'), '📊', () => {
              setMenu(null)
              setOpen(true)
              setTab('home')
            }),
            /* 充值入口：一键开官网充值页，省掉「去面板 / 点气泡链接」两步 */
            menuItem('topup', tt('去充值'), '💳', openTopUp),
            menuItem('weather', tt('今日天气'), '🌤', openWeather),
            menuItem('live', tt('思考与对话'), '💬', openLiveChat),
            menuItem('settings', tt('打开小鲸鱼设置'), '⚙️', openWhaleSettings),
            IS_DESKTOP_STANDALONE
              ? menuItem('recall', tt('收回 Harness'), '🏠', () => {
                  setMenu(null)
                  try {
                    if (window.dshWhaleDesktop && typeof window.dshWhaleDesktop.recall === 'function') {
                      window.dshWhaleDesktop.recall()
                    }
                  } catch {}
                })
              : menuItem('desktop', tt('放到桌面'), '🖥️', openDesktopMode),
            /* 触屏/无悬停设备没有「收边」小按钮，长按菜单里留一个入口 */
            menuItem(
              'hide',
              collapsed ? tt('展开小鲸鱼') : tt('隐藏到侧边'),
              collapsed ? '↔' : '➡',
              collapsed ? expandFromRail : collapseToRail
            ),
            h(
              'div',
              {
                key: 'hint',
                style: {
                  marginTop: 4,
                  padding: '5px 8px 2px',
                  borderTop: '1px solid ' + T.borderSoft,
                  fontSize: 10,
                  color: T.sub,
                  whiteSpace: 'nowrap'
                }
              },
              collapsed ? tt('单击刷新 · 拖动贴边 · 右键菜单') : tt('左键刷新余额 · 右键打开菜单')
            )
          )
        : null

      /* 气泡强调色：warn 用琥珀色，其余用真正的品牌蓝。
         不能直接拿 --dsw-alias-brand-primary —— 亮色主题里它是近黑色（neutral-bluish-1000），
         混出来的渐变会变成灰白卡片，所以这里用品牌蓝的专用 token。 */
      const bubbleAccent =
        bubble && bubble.tone === 'warn' ? T.warn : 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4176e6)'
      const bubbleTint = (pct) => 'color-mix(in srgb, ' + bubbleAccent + ' ' + pct + '%, ' + T.bg + ')'
      const bubbleSurface =
        'linear-gradient(180deg, ' + bubbleTint(5) + ' 0%, ' + bubbleTint(10) + ' 55%, ' + bubbleTint(15) + ' 100%)'
      const bubbleTailFill = bubbleTint(15)
      const bubbleChipColor = 'color-mix(in srgb, ' + T.text + ' 82%, ' + bubbleAccent + ')'
      const bubbleIsLive = !!(bubble && bubble.kind === 'live')
      let liveStatus = tt('正在读取…')
      if (bubbleIsLive && liveSnap) {
        if (liveSnap.empty) liveStatus = tt('等待新消息…')
        else if (liveSnap.phase === 'done') liveStatus = tt('本轮已完成')
        else if (liveSnap.phase === 'replying') liveStatus = tt('正在回答…')
        else if (liveSnap.phase === 'thinking') liveStatus = tt('正在思考…')
        else liveStatus = liveSnap.active ? tt('等待回复…') : tt('本轮已完成')
      }
      /* 气泡默认在鲸鱼上方；鲸鱼被拖到贴顶时上方装不下（播报会顶出窗口被裁），
         这时翻到下方。roomAbove = 鲸鱼顶边到窗口顶，roomBelow = 鲸鱼底边到窗口底。 */
      const roomAbove = vh - docked.ry - px
      const roomBelow = docked.ry - 8
      const needBubbleH = (bubbleH || 210) + 14
      /* 两边都不够时选宽敞的那边，再靠 maxHeight 兜住 */
      const bubbleBelow = !!bubble && roomAbove < needBubbleH && roomBelow > roomAbove
      /* 限高只看气泡实际所在那一侧的空间；两边都不够时才会滚起来 */
      const bubbleMaxH = Math.max(140, (bubbleBelow ? roomBelow : roomAbove) - 6)
      const huddle = h(
        'div',
        {
          style: Object.assign(
            {
              position: 'absolute',
              display: 'flex',
              pointerEvents: 'none',
              ...(bubbleBelow ? { top: px + 10 } : { bottom: px + 10 })
            },
            /* 贴左边时气泡要往右展开，否则 296px 的卡片会顶出视口左侧被裁掉 */
            dockedLeft
              ? { left: 0, justifyContent: 'flex-start' }
              : { right: 0, justifyContent: 'flex-end' }
          )
        },
        bubble
          ? h(
              /* 外层只负责定位：卡片本体是滚动容器（溢出要裁），尾巴必须挂在外层，
                 否则会被 overflow 裁掉，只剩两条边框，看起来就是个 "<" */
              'div',
              {
                key: bubble.key + ':wrap',
                style: {
                  position: 'relative',
                  /* zoom 会把卡片、尾巴、字号、阴影一起等比缩放（布局尺寸也跟着变小，
                     所以贴边、翻上翻下的判断都还准） */
                  zoom: bubbleZoom,
                  width: 'min(288px, calc(100vw - 32px))',
                  pointerEvents: 'none'
                }
              },
              h(
                'div',
                {
                  key: bubble.key,
                  ref: bubbleBoxRef,
                  className: 'dsh-ds-whale-bubble',
                  style: {
                    position: 'relative',
                    pointerEvents: 'auto',
                    /* 戳击台词很短，按内容收缩成小气泡；其余气泡占满 288 */
                    width: bubble.kind === 'poke' ? 'fit-content' : '100%',
                    maxWidth: '100%',
                    minWidth: bubble.kind === 'poke' ? 92 : undefined,
                    marginLeft: bubble.kind === 'poke' && !dockedLeft ? 'auto' : undefined,
                    /* 窗口很矮时上下都放不下，就限高 + 内部滚动，别被窗口裁掉 */
                    maxHeight: bubbleMaxH,
                    overflowY: 'auto',
                    padding: '14px 16px 13px',
                    borderRadius: 18,
                    background: bubbleSurface,
                    color: T.text,
                    fontSize: 12.8,
                    lineHeight: 1.55
                  }
                },
                h(
                  'div',
                  {
                    style: {
                      display: bubble.kind === 'poke' ? 'none' : 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '3px 9px',
                      marginBottom: 9,
                      borderRadius: 9,
                      fontSize: 11,
                      fontWeight: 700,
                      lineHeight: 1.35,
                      letterSpacing: 0,
                      color: bubbleChipColor,
                      background: 'color-mix(in srgb, ' + T.bg + ' 88%, transparent)',
                      boxShadow: '0 1px 2px rgba(15,23,42,0.05)'
                    }
                  },
                  bubbleHeadline(bubble)
                ),
                h(
                  'div',
                  {
                    style: {
                      fontSize: 14,
                      fontWeight: 700,
                      lineHeight: 1.5,
                      letterSpacing: '.2px',
                      color: T.text
                    }
                  },
                  bubbleIsLive ? liveStatus : bubble.title
                ),
                bubbleIsLive
                  ? h(LivePanel, { key: 'live-panel', snap: liveSnap })
                  : bubble.sub
                    ? h('div', { style: { color: T.sub, fontSize: 11.5, lineHeight: 1.6, marginTop: 2 } }, bubble.sub)
                    : null,
              /* 第一次用天气：输入框直接长在气泡里，填完按保存就走，不用去设置页翻 */
              bubble.cityPrompt
                ? h(
                    'div',
                    { style: { marginTop: 10, display: 'flex', gap: 6 } },
                    h('input', {
                      key: 'city-input',
                      type: 'text',
                      value: cityDraft,
                      autoFocus: true,
                      placeholder: LANG === 'en' ? 'e.g. Shanghai / Tokyo' : '例如 上海 / 东京',
                      onChange: (e) => setCityDraft(e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          submitCity()
                        }
                      },
                      style: {
                        flex: 1,
                        minWidth: 0,
                        padding: '7px 10px',
                        borderRadius: 9,
                        border: '1px solid ' + T.borderSoft,
                        background: T.bgSoft,
                        color: T.text,
                        fontSize: 12.5,
                        outline: 'none'
                      }
                    }),
                    h(
                      'button',
                      {
                        key: 'city-save',
                        type: 'button',
                        className: 'dsh-ds-whale-btn dsh-ds-whale-btn-primary',
                        disabled: cityBusy,
                        onClick: (e) => {
                          e.stopPropagation()
                          submitCity()
                        }
                      },
                      cityBusy ? tt('保存中…') : tt('保存并看天气')
                    )
                  )
                : null,
              h(
                'div',
                { style: { marginTop: 10, display: bubble.kind === 'poke' ? 'none' : 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center' } },
                bubbleIsLive
                  ? h(
                      'div',
                      {
                        key: 'live-compose',
                        style: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }
                      },
                      h('input', {
                        type: 'text',
                        value: liveDraft,
                        maxLength: 8000,
                        'aria-label': tt('给当前对话发消息'),
                        placeholder: liveSendError || tt('说点什么…'),
                        title: liveSendError || tt('给当前对话发消息'),
                        onChange: (e) => {
                          setLiveDraft(e.target.value)
                          if (liveSendError) setLiveSendError('')
                        },
                        onKeyDown: (e) => {
                          if (e.key === 'Enter') {
                            if (e.nativeEvent && e.nativeEvent.isComposing) return
                            e.preventDefault()
                            e.stopPropagation()
                            if (!liveSending) submitLivePrompt()
                          }
                        },
                        style: {
                          flex: 1,
                          minWidth: 0,
                          height: 30,
                          padding: '0 8px',
                          boxSizing: 'border-box',
                          borderRadius: 9,
                          border: '1px solid ' + (liveSendError ? T.err : T.borderSoft),
                          background: T.bgSoft,
                          color: T.text,
                          fontSize: 12,
                          outlineColor: T.brand
                        }
                      }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ds-whale-btn dsh-ds-whale-btn-primary',
                          disabled: liveSending,
                          title: tt('发送'),
                          'aria-label': tt('发送'),
                          onClick: (e) => {
                            e.stopPropagation()
                            submitLivePrompt()
                          },
                          style: {
                            height: 30,
                            padding: '0 10px',
                            fontSize: 12,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            boxSizing: 'border-box',
                            flexShrink: 0,
                            opacity: liveSending ? 0.65 : 1,
                            cursor: liveSending ? 'default' : 'pointer'
                          }
                        },
                        liveSending ? tt('发送中…') : tt('发送')
                      )
                    )
                  : null,
                bubble.link
                  ? h(
                      'a',
                      {
                        href: bubble.link,
                        target: '_blank',
                        rel: 'noreferrer',
                        className: 'dsh-ds-whale-btn dsh-ds-whale-btn-primary',
                        style: { textDecoration: 'none', display: 'inline-flex', alignItems: 'center' },
                        onClick: (e) => {
                          e.stopPropagation()
                        }
                      },
                      bubble.linkLabel || tt('去充值')
                    )
                  : null,
                /* 填城市时给一条退路：想用设置页的人也点得到 */
                bubble.cityPrompt
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-ds-whale-btn dsh-ds-whale-btn-ghost',
                        onClick: (e) => {
                          e.stopPropagation()
                          clearBubble()
                          openWhaleSettings()
                        }
                      },
                      LANG === 'en' ? 'Open settings' : '打开设置'
                    )
                  : h(
                      'button',
                      {
                        type: 'button',
                        className:
                          'dsh-ds-whale-btn ' +
                          (bubble.link ? 'dsh-ds-whale-btn-ghost' : 'dsh-ds-whale-btn-primary'),
                        style: bubbleIsLive
                          ? {
                              height: 30,
                              padding: '0 11px',
                              fontSize: 12.5,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              boxSizing: 'border-box',
                              flexShrink: 0
                            }
                          : { padding: '7px 16px', fontSize: 12.5 },
                        onClick: (e) => {
                          e.stopPropagation()
                          clearBubble()
                          if (typeof bubble.onAction === 'function') bubble.onAction()
                        }
                      },
                      bubble.action || tt('知道啦~')
                    )
                )
              ),
              /* 气泡尾巴：没有描边，和卡片同一个渐变底色，上沿压进卡片 4px，只靠填充贴着卡片下沿伸出去 */
              h(
                'svg',
                {
                  key: bubble.key + ':tail',
                  width: 24,
                  height: 16,
                  viewBox: '0 0 24 16',
                  style: Object.assign(
                    {
                      position: 'absolute',
                      display: 'block',
                      width: 24,
                      height: 16,
                      overflow: 'visible',
                      pointerEvents: 'none'
                    },
                    bubbleBelow ? { top: -12, transform: 'rotate(180deg)' } : { bottom: -12 },
                    dockedLeft ? { left: 33 } : { right: 33 }
                  )
                },
                h('path', {
                  d: 'M0.6 0 L23.4 0 L13.6 12.4 Q12 15.2 10.4 12.4 Z',
                  style: { fill: bubbleTailFill }
                })
              )
            )
          : null
      )

      const fieldBalloon =
        fieldShown && fieldList.length && !open && !bubble
          ? h(
              'div',
              {
                style: Object.assign(
                  {
                    /* 垂直居中在鲸鱼身上：原来固定贴底，鲸鱼拖到顶部时这块会顶出窗口 */
                    position: 'absolute',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    pointerEvents: 'none',
                    /* 加了峰谷状态带之后气泡变宽，得限一下，别从窗口另一边漏出去 */
                    maxWidth: Math.max(110, vw - px - 24)
                  },
                  dockedLeft ? { left: px + 10 } : { right: px + 10 }
                )
              },
              renderFieldBubble(dockedLeft ? 'left' : 'right', false)
            )
          : null

      /* 悬停时在靠近窗口中心的一侧露出「收边」小按钮；移开 220ms 自动消失 */
      const hideBtn =
        !collapsed && hoverWhale && !open && !menu && !bubble && !refreshing
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-ds-whale-hide',
                'aria-label': tt('隐藏到侧边'),
                title: tt('隐藏到侧边'),
                onPointerEnter: showWhaleHover,
                onPointerLeave: hideWhaleHoverSoon,
                onPointerDown: (e) => {
                  e.stopPropagation()
                },
                onClick: (e) => {
                  e.stopPropagation()
                  collapseToRail()
                },
                style: {
                  position: 'absolute',
                  top: -10,
                  [dockedLeft ? 'right' : 'left']: -24,
                  width: 20,
                  height: 20,
                  padding: 0,
                  borderRadius: 6,
                  border: '1px solid ' + T.border,
                  background: T.bg,
                  color: T.sub,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 2px 8px rgba(15,23,42,0.14)',
                  pointerEvents: 'auto',
                  zIndex: 5,
                  transition: settings && settings.noMotion ? 'none' : 'opacity 140ms ease'
                }
              },
              h(
                'svg',
                {
                  width: 11,
                  height: 11,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 2,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round'
                },
                h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
                h('path', { d: 'M15 4v16' })
              )
            )
          : null

      /* 收起态：窄条 + 右键菜单 + 一个贴边的小气泡（天气/预警/播报都能看） */
      const collapsedBubble = bubble
        ? h(
            'div',
            {
              style: Object.assign(
                {
                  position: 'fixed',
                  zIndex: 70,
                  width: 260,
                  maxWidth: 'calc(100vw - 24px)',
                  maxHeight: '60vh',
                  overflow: 'auto',
                  padding: '11px 12px',
                  borderRadius: 12,
                  border: '1px solid ' + (bubble.tone === 'warn' ? T.warn : T.border),
                  background: T.bg,
                  color: T.text,
                  pointerEvents: 'auto',
                  fontSize: 12,
                  lineHeight: 1.55
                },
                railEdge === 'right'
                  ? { right: RAIL_W + 12, top: Math.max(8, Math.min(railPos, vh - 160)) }
                  : railEdge === 'left'
                    ? { left: RAIL_W + 12, top: Math.max(8, Math.min(railPos, vh - 160)) }
                    : railEdge === 'top'
                      ? { top: (vp.tb || 0) + railH + 12, left: Math.max(8, Math.min(railPos, vw - 280)) }
                      : { bottom: railH + 12, left: Math.max(8, Math.min(railPos, vw - 280)) }
              )
            },
            h('div', { style: { fontWeight: 700, lineHeight: 1.45 } }, bubble.title || ''),
            bubble.sub
              ? h(
                  'div',
                  { style: { marginTop: 4, color: T.sub, whiteSpace: 'pre-wrap' } },
                  bubble.sub
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: clearBubble,
                style: {
                  marginTop: 8,
                  border: 'none',
                  background: T.brandSoft,
                  color: T.brand,
                  borderRadius: 8,
                  padding: '4px 10px',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer'
                }
              },
              bubble.action || tt('知道啦~')
            )
          )
        : null

      /* 桌面挂件开着的时候，Harness 里这只先收起来，避免屏幕上出现两只鲸鱼 */
      if (!IS_DESKTOP_STANDALONE && data && data.desktop && data.desktop.open) return null

      if (collapsed) {
        return h(
          'div',
          {
            onPointerEnter: wakeFieldBubble,
            onPointerMove: wakeFieldBubble,
            onPointerDown: wakeFieldBubble,
            style: Object.assign({ position: 'fixed', inset: 0, zIndex: 60, pointerEvents: 'none' }, themeVars(themeSettings))
          },
          h('style', { key: 'dsh-ds-whale-hit-css' }, HIT_CSS + MOOD_CSS + REFRESH_CSS + PANEL_CSS),
          railNode,
          snapGuideNode,
          collapsedBubble,
          panel,
          menuNode
        )
      }

      return h(
        'div',
        {
          onPointerEnter: () => {
            showWhaleHover()
            wakeFieldBubble()
          },
          onPointerLeave: hideWhaleHoverSoon,
          onPointerMove: wakeFieldBubble,
          onPointerDown: wakeFieldBubble,
          style: Object.assign({}, themeVars(themeSettings), {
            position: 'fixed',
            /* 用 left 而不是 right 定位：位置模型是「贴哪边 + 距那边多远」，
               贴左边时窗口变宽，鲸鱼跟着左边走，不会往中间漂 */
            left: Math.round(effLeft),
            bottom: Math.round(docked.ry),
            width: px,
            height: px,
            zIndex: 60,
            pointerEvents: 'none'
          })
        },
        h('style', { key: 'dsh-ds-whale-hit-css' }, HIT_CSS + MOOD_CSS + REFRESH_CSS + PANEL_CSS),
        snapGuideNode,
        huddle,
        fieldBalloon,
        whale,
        hideBtn,
        panel,
        menuNode
      )
    }

    /* ---------------- DSH 设置页里的「小鲸鱼」分区 ---------------- */

    const SETTINGS_NS = 'dsh-ds-whale'

    /* ---------------- 打开 DSH 设置面板（直达小鲸鱼分区） ----------------
       shell 没给「打开设置」的 service，能用的官方通路是 sidebar.settings 那个
       单例 store 句柄：settings-general 把 create() 覆写成永远返回同一个实例，
       所以我们先 slots.entries('sidebar.settings') 拿到句柄，再 create() 就等于
       拿到面板正在用的 store，直接 openSection(分区 id) 即可。 */
    let CLIENT_CTX = null

    function settingsShellStore() {
      const slots = softService(CLIENT_CTX, 'slots')
      if (!slots || typeof slots.entries !== 'function') return null
      let list = []
      try {
        list = slots.entries('sidebar.settings') || []
      } catch {
        return null
      }
      for (const entry of list) {
        const store = entry && (entry.store || entry.handle)
        if (store && typeof store.create === 'function') return store
      }
      return null
    }

    function openSettingsPanel(sectionId) {
      const store = settingsShellStore()
      if (!store) return false
      try {
        const instance = store.create()
        const actions = (instance && instance.actions) || {}
        const openSection =
          (typeof actions.openSection === 'function' && actions.openSection) ||
          (typeof instance.openSection === 'function' && instance.openSection)
        const open =
          (typeof actions.open === 'function' && actions.open) ||
          (typeof instance.open === 'function' && instance.open)
        if (sectionId && openSection) {
          openSection.call(actions && actions.openSection ? actions : instance, sectionId)
          return true
        }
        if (open) {
          open.call(actions && actions.open ? actions : instance)
          return true
        }
      } catch {}
      return false
    }

    /** 兜底：拿不到 store 时，去点侧栏那颗设置齿轮 */
    function clickSettingsEntry() {
      if (typeof document === 'undefined') return false
      const words = ['设置', '設定', 'settings', 'preferences']
      let pool = []
      try {
        pool = Array.prototype.slice.call(document.querySelectorAll('aside button, nav button, [role="button"]'))
      } catch {
        pool = []
      }
      for (const el of pool) {
        const raw =
          ((el.getAttribute && el.getAttribute('aria-label')) || '') + ' ' + (el.textContent || '')
        const text = raw.toLowerCase()
        if (words.some((w) => text.indexOf(w) >= 0)) {
          try {
            el.click()
            return true
          } catch {}
        }
      }
      return false
    }

    function SetRow(props) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 18,
            padding: '10px 2px',
            borderBottom: '1px solid ' + T.borderSoft
          }
        },
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: { fontSize: 13.5, fontWeight: 600, color: T.text } }, props.label),
          props.hint
            ? h('div', { style: { fontSize: 11.5, color: T.sub, marginTop: 3, lineHeight: 1.55 } }, props.hint)
            : null
        ),
        h(
          'div',
          { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8 } },
          props.children
        )
      )
    }

    function NumInput(props) {
      return h('input', {
        type: 'number',
        value: props.value,
        min: props.min,
        max: props.max,
        step: props.step,
        onChange: (e) => props.onChange(Number(e.target.value)),
        style: {
          width: 92,
          padding: '5px 8px',
          borderRadius: 8,
          border: '1px solid ' + T.border,
          background: T.bgSoft,
          color: T.text,
          fontSize: 12.5,
          textAlign: 'right'
        }
      })
    }

    function SettingsSection(props) {
      const [state, setState] = useState(null)
      syncCurrency(state)
      const [err, setErr] = useState(null)
      /* 写 profile 失败但设置已生效：琥珀色提示，不按「保存失败」处理 */
      const [warn, setWarn] = useState(null)
      const [nick, setNick] = useState('')
      const [city, setCity] = useState('')
      const [dataDirDraft, setDataDirDraft] = useState('')
      const [dataDirMsg, setDataDirMsg] = useState('')
      /* 城市存好之后给一句「再去点一次天气」的回执，存的是已保存的城市名 */
      const [cityTip, setCityTip] = useState('')
      const cityTipTimer = useRef(0)
      /* 城市输入防抖存盘：不能只靠 blur——设置页是 SPA，切分区/关窗口时 blur 不一定来 */
      const citySaveTimer = useRef(0)
      /* 设置写入的请求序号：只认最后一次发出的请求回包（见 set1） */
      const saveSeq = useRef(0)
      /* profile 写失败后的自动补写（只补一次） */
      const warnRetry = useRef(0)
      const pull = useCallback(async () => {
        try {
          const next = await api('/state', {})
          setState(next)
          setNick(((next && next.settings) || {}).nickname || '')
          setCity(((next && next.settings) || {}).weatherCity || '')
          setErr(null)
        } catch (e) {
          setErr(String((e && e.message) || e))
        }
      }, [])

      /* 账本导入 / 导出 / 恢复备份：设置页自己的 state 与文件选择框 */
      const [ioMsg, setIoMsg] = useState('')
      const importRef = useRef(null)
      const [priceDraft, setPriceDraft] = useState(null)
      const savedPriceJson = (state && state.settings && state.settings.priceJson) || ''
      useEffect(() => {
        setPriceDraft(readPriceDraft(savedPriceJson))
      }, [savedPriceJson])
      /* 设置页分页签：一页放太多会臃肿，按用途切成 5 个 tab */
      const [tabKey, setTabKey] = useState('look')

      /* 设置页控件的样式挂到 document.head：只放在 React 子节点里时，DSH 设置面板里会被吃掉，
         导致 button 退回浏览器默认样式（灰底黑框、尺寸不齐） */
      useEffect(() => {
        const id = 'dsh-ds-whale-settings-css'
        if (document.getElementById(id)) return
        try {
          const el = document.createElement('style')
          el.id = id
          el.textContent = SETTINGS_CSS
          document.head.appendChild(el)
        } catch {}
      }, [])

      const testNotify = useCallback(async () => {
        try {
          const perm = typeof Notification === 'undefined' ? 'unsupported' : String(Notification.permission)
          if (perm === 'granted') {
            try {
              new Notification(tt('通知测试'), { body: tt('看到这条说明系统通知已经打通') })
              setIoMsg(tt('已发送系统通知'))
              return
            } catch {}
          }
          const res = await api('/notify', {
            title: tt('通知测试'),
            body: tt('看到这条说明系统通知已经打通')
          })
          if (res && res.ok) setIoMsg(tt('已发送系统通知'))
          else if (res && res.error === 'windows-toast-disabled')
            setIoMsg(tt('Windows 通知被系统关闭了：打开「设置 → 系统 → 通知」把通知打开'))
          else setIoMsg(tt('发送失败：') + String((res && res.error) || 'unknown'))
        } catch (err) {
          setIoMsg(tt('发送失败：') + String((err && err.message) || err))
        }
      }, [])

      const exportLedger = useCallback((format) => {
        try {
          const a = document.createElement('a')
          a.href = API + '/export?format=' + (format === 'json' ? 'json' : 'csv')
          a.download = ''
          a.rel = 'noreferrer'
          document.body.appendChild(a)
          a.click()
          a.remove()
          setIoMsg(LANG === 'en' ? 'Exported' : '已导出')
        } catch (err) {
          setIoMsg(String((err && err.message) || err))
        }
      }, [])

      const importLedger = useCallback(async (file) => {
        if (!file) return
        setIoMsg(LANG === 'en' ? 'Importing…' : '导入中…')
        try {
          const payload = JSON.parse(await file.text())
          const next = await api('/import', { data: payload })
          setState(next)
          await pull()
          const added = (next && next.imported && next.imported.entries) || 0
          setIoMsg(
            (LANG === 'en' ? 'Imported ' : '已导入 ') + added + (LANG === 'en' ? ' turns' : ' 条')
          )
        } catch (err) {
          setIoMsg(
            (LANG === 'en' ? 'Import failed: ' : '导入失败：') + String((err && err.message) || err)
          )
        }
      }, [pull])

      const restoreBackup = useCallback(async (name) => {
        try {
          const next = await api('/ledger', { action: 'restore-backup', name: name || '' })
          setState(next)
          await pull()
          const r = next && next.restore
          setIoMsg(
            r && r.ok
              ? (LANG === 'en' ? 'Restored ' : '已恢复 ') + r.restored
              : LANG === 'en'
                ? 'No usable backup yet'
                : '还没有可用备份'
          )
        } catch (err) {
          setIoMsg(String((err && err.message) || err))
        }
      }, [pull])

      useEffect(() => {
        pull()
      }, [pull])

      useEffect(
        () => () => {
          if (cityTipTimer.current) window.clearTimeout(cityTipTimer.current)
          if (citySaveTimer.current) window.clearTimeout(citySaveTimer.current)
          if (warnRetry.current) window.clearTimeout(warnRetry.current)
        },
        []
      )

      const s = (state && state.settings) || {}
      const dataDirSaved = String((state && state.settings && state.settings.dataDir) || '')
      useEffect(() => {
        setDataDirDraft(dataDirSaved)
      }, [dataDirSaved])
      const links = (state && state.links) || null
      LANG = resolveLang(s)
      const lang = s.language === 'zh' || s.language === 'en' ? s.language : 'auto'
      const upd = (state && state.update) || null
      const hasUpdate = !!(upd && upd.hasUpdate)

      /* 分组小标题：按用途分五组，靠标题和留白分层，不再把所有项铺成一条长名单 */
      const groupLabel = (text) =>
        h(
          'div',
          {
            'data-group': text,
            style: {
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: 0.6,
              color: T.sub,
              margin: '18px 2px 2px',
              opacity: 0.95
            }
          },
          text
        )

      /** 写 profile 失败的提示：运行时值已经生效，只是重启后可能回退 */
      const warningText = (raw) => {
        const text = String(raw || '')
        if (text.indexOf('profile-write-failed:') === 0) {
          const detail = text.slice('profile-write-failed:'.length).trim().slice(0, 160)
          return tt('设置已生效，但这次没写进 profile（') + detail + tt('）；重启后可能回退，正在自动重试…')
        }
        if (text === 'no-settings-service') {
          return tt('这个 DSH 版本没有设置服务：设置只存在本机插件数据里，重启插件后仍然有效')
        }
        return text
      }

      const set1 = useCallback(
        async (key, value) => {
          const seq = ++saveSeq.current
          /* 主题切换先本地生效：设置页立刻变色，挂件也立刻收到广播 */
          if (key === 'theme') {
            setState((prev) =>
              prev ? Object.assign({}, prev, { settings: Object.assign({}, prev.settings, { theme: value }) }) : prev
            )
            emitThemePreview(value)
          }
          /* 音效类改动先广播出去：挂件立刻按新设置播，不用等下一次 /state 轮询 */
          if (SOUND_SETTING_KEYS.indexOf(key) >= 0) emitSoundPreview({ [key]: value })
          try {
            const next = await saveSettings({ config: { [key]: value } })
            /* 连着改同一项时，早发出、晚回来的响应会把刚拖好的值写回旧值（滑块回跳），丢掉 */
            if (seq !== saveSeq.current) return next
            setState(next)
            /* 宿主现在会把写失败的原因带回来（以前只有 HTTP 200 + 静默）；
               拿到 error 就别假装存好了，直接把原因摆在页面上 */
            if (next && next.error) {
              setErr(tt('没写进配置：') + String(next.error))
              setWarn(null)
            } else if (next && next.warning) {
              setErr(null)
              setWarn(warningText(next.warning))
              /* profile 的锁被别的写入占着：等它放锁自动补一次，成功就把提示收掉 */
              if (warnRetry.current) window.clearTimeout(warnRetry.current)
              warnRetry.current = window.setTimeout(() => {
                warnRetry.current = 0
                /* 这期间又改过别的项：以新的为准，别拿旧值把新值盖回去 */
                if (seq !== saveSeq.current) return
                saveSettings({ config: { [key]: value } })
                  .then((again) => {
                    if (seq !== saveSeq.current) return
                    if (again && again.ok !== false && !again.warning) {
                      setWarn(null)
                      setState(again)
                    }
                  })
                  .catch(() => {})
              }, 1500)
            } else {
              setErr(null)
              setWarn(null)
            }
            return next
          } catch (e) {
            setErr(String((e && e.message) || e))
            return null
          }
        },
        []
      )

      /** 城市存完先对一次账，再给回执：让用户知道下一步是「再点一次天气」 */
      const saveCity = useCallback(
        async (raw) => {
          const next = String(raw != null ? raw : city).trim()
          setCity(next)
          const res = await set1('weatherCity', next)
          const saved = String(((res && res.settings) || {}).weatherCity || '').trim()
          if (res && saved === next) {
            setCityTip(next)
            if (cityTipTimer.current) window.clearTimeout(cityTipTimer.current)
            cityTipTimer.current = window.setTimeout(() => setCityTip(''), 15000)
          } else {
            setCityTip('')
            if (res && !res.error) setErr(tt('城市没能写进去，再点一次「存一下」试试'))
          }
        },
        [city, set1]
      )

      const toggleField = (id) => {
        const now = Array.isArray(s.miniFields) ? s.miniFields.slice() : []
        const at = now.indexOf(id)
        if (at >= 0) now.splice(at, 1)
        else {
          if (now.length >= 3) now.splice(0, 1)
          now.push(id)
        }
        set1('miniFields', now)
      }

      const miniFields = Array.isArray(s.miniFields) ? s.miniFields : []
      const saveDataDir = useCallback(async () => {
        const text = String(dataDirDraft || '').trim()
        const looksAbs = /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/') || text.startsWith('~/') || text.startsWith('~\\')
        if (text && !looksAbs) {
          setDataDirMsg(tt('请填绝对路径，例如 D:\\dsh-data 或 /Users/you/dsh-data'))
          return
        }
        const next = await set1('dataDir', text)
        if (next && !next.error) setDataDirMsg(tt('已保存；重启 DSH 后生效'))
      }, [dataDirDraft, set1])

      const pickDataDir = useCallback(async () => {
        setDataDirMsg(tt('正在打开目录选择…'))
        try {
          const res = await api('/data/pick', {})
          if (res && res.ok && res.path) {
            setDataDirDraft(String(res.path))
            setDataDirMsg(tt('已选择目录，点「保存」并重启 DSH 生效'))
          } else if (res && res.error === 'cancelled') {
            setDataDirMsg('')
          } else {
            setDataDirMsg(tt('目录选择失败：') + String((res && (res.detail || res.error)) || 'unknown').slice(0, 120))
          }
        } catch (e) {
          setDataDirMsg(tt('目录选择失败：') + String((e && e.message) || e).slice(0, 120))
        }
      }, [])

      /* ---------------- 自定义音效 ----------------
         上传走宿主 /sound/upload（JSON + base64），文件落在 $DSH_HOME/dsh-ds-whale-sounds/；
         回包直接带回新的 sounds 元数据，所以文件名/大小立刻更新，并且当场试听一次。 */
      const [soundBusy, setSoundBusy] = useState('')
      const [soundMsg, setSoundMsg] = useState(null)
      const [updateBusy, setUpdateBusy] = useState(false)
      const [updateErr, setUpdateErr] = useState('')
      const [updateDownloadBusy, setUpdateDownloadBusy] = useState(false)
      const [updateDownloadMsg, setUpdateDownloadMsg] = useState('')

      /** 手动检查新版：走宿主 /update，回包就是整份 /state */
      const checkUpdateNow = useCallback(async () => {
        setUpdateBusy(true)
        setUpdateErr('')
        setUpdateDownloadMsg('')
        try {
          const next = await api('/update', {})
          setState(next)
        } catch (e) {
          setUpdateErr(String((e && e.message) || e))
        } finally {
          setUpdateBusy(false)
        }
      }, [])

      /** 由宿主下载 npm 更新包：普通安装会覆盖，重启后生效；开发链接只下载不覆盖 */
      const downloadUpdate = useCallback(async () => {
        setUpdateDownloadBusy(true)
        setUpdateDownloadMsg('')
        try {
          const r = await api('/update/download', {})
          if (r && r.ok) {
            setUpdateDownloadMsg(
              r.installed
                ? tt('已下载并安装，重启 DSH 后生效')
                : r.reason === 'linked-or-dev'
                  ? tt('已下载；当前是开发链接，未自动覆盖：') + String(r.file || '')
                  : tt('已下载，但自动安装失败：') + String(r.error || r.reason || '')
            )
          } else {
            setUpdateDownloadMsg(tt('下载失败：') + String((r && r.error) || 'unknown'))
          }
        } catch (e) {
          setUpdateDownloadMsg(tt('下载失败：') + String((e && e.message) || e))
        } finally {
          setUpdateDownloadBusy(false)
        }
      }, [])

      const priceView = priceDraft || readPriceDraft(savedPriceJson)
      const setPriceNum = (tier, field, slot, value) => {
        setPriceDraft((d) => {
          const base = d || readPriceDraft(savedPriceJson)
          const next = {
            flash: { hit: base.flash.hit.slice(), miss: base.flash.miss.slice(), out: base.flash.out.slice() },
            pro: { hit: base.pro.hit.slice(), miss: base.pro.miss.slice(), out: base.pro.out.slice() },
            models: base.models
          }
          next[tier][field][slot] = Math.max(0, Number(value) || 0)
          return next
        })
      }
      const priceInput = (tier, field, slot) =>
        h('input', {
          type: 'number',
          min: 0,
          step: 0.001,
          value: priceView[tier][field][slot],
          onChange: (e) => setPriceNum(tier, field, slot, e.target.value),
          style: {
            width: 62,
            padding: '3px 6px',
            borderRadius: 6,
            border: '1px solid ' + T.border,
            background: T.bg,
            color: T.text,
            fontSize: 10.5
          }
        })

      const sizeText = (n) => {
        const bytes = Number(n) || 0
        return bytes >= 1024 ? Math.round(bytes / 1024) + ' KB' : bytes + ' B'
      }

      const fileToBase64 = (buf) => {
        const bytes = new Uint8Array(buf)
        let bin = ''
        const CHUNK = 0x8000
        for (let i = 0; i < bytes.length; i += CHUNK) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
        }
        return btoa(bin)
      }

      /** 宿主返回的错误码 -> 人话 */
      const soundErrorText = (code) => {
        const map = {
          'too-large': '文件超过 1 MB，换小一点的吧',
          'unsupported-type': '这不是音频文件：只认 wav / mp3 / ogg / m4a / flac',
          'body-too-large-or-invalid': '文件太大，上传请求被拒了',
          'write-failed': '宿主写盘失败，看看目录权限',
          'bad-scene': '场景名不对，重开设置页试试',
          'empty-file': '文件是空的'
        }
        const zh = map[String(code || '')]
        return zh ? tt(zh) : String(code || 'unknown')
      }

      const previewSound = useCallback(
        (scene) => {
          playScene(scene, {
            force: true,
            settings: (state && state.settings) || {},
            sounds: (state && state.sounds) || {}
          })
        },
        [state]
      )

      const uploadSound = useCallback(async (scene, file) => {
        if (!file) return
        if (file.size > SOUND_MAX_BYTES) {
          setSoundMsg({ scene, text: tt('这个文件 ') + sizeText(file.size) + tt('，超过 1 MB 上限，换小一点的吧') })
          return
        }
        setSoundBusy(scene)
        setSoundMsg({ scene, text: tt('正在上传 ') + file.name + ' …' })
        try {
          const raw = await file.arrayBuffer()
          const next = await api('/sound/upload', {
            scene,
            name: file.name,
            mime: file.type,
            data: fileToBase64(raw)
          })
          if (!next || next.ok === false) {
            setSoundMsg({ scene, text: tt('上传失败：') + soundErrorText(next && next.error) })
            return
          }
          setState(next)
          setErr(null)
          emitSoundFiles(next.sounds || {})
          const saved = (next.sounds && next.sounds[scene]) || null
          setSoundMsg({
            scene,
            text:
              tt('已换成 ') +
              ((saved && saved.name) || file.name) +
              ' · ' +
              sizeText(saved && saved.size) +
              tt('，马上试听一次')
          })
          playScene(scene, { force: true, settings: next.settings || {}, sounds: next.sounds || {} })
        } catch (e) {
          setSoundMsg({ scene, text: tt('上传失败：') + String((e && e.message) || e) })
        } finally {
          setSoundBusy('')
        }
      }, [])

      const chooseSound = useCallback(
        (scene) => {
          try {
            const input = document.createElement('input')
            input.type = 'file'
            input.accept = 'audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm'
            input.onchange = () => uploadSound(scene, input.files && input.files[0])
            input.click()
          } catch (e) {
            setSoundMsg({ scene, text: tt('打不开文件选择器：') + String((e && e.message) || e) })
          }
        },
        [uploadSound]
      )

      const resetSound = useCallback(async (scene) => {
        setSoundBusy(scene)
        try {
          const next = await api('/sound/reset', { scene })
          if (next && next.ok !== false) {
            setState(next)
            emitSoundFiles(next.sounds || {})
            setSoundMsg({ scene, text: tt('已恢复默认提示音') })
            playScene(scene, { force: true, settings: next.settings || {}, sounds: next.sounds || {} })
          } else {
            setSoundMsg({ scene, text: tt('恢复失败：') + soundErrorText(next && next.error) })
          }
        } catch (e) {
          setSoundMsg({ scene, text: tt('恢复失败：') + String((e && e.message) || e) })
        } finally {
          setSoundBusy('')
        }
      }, [])

      /* ---------------- 自定义立绘 ----------------
         上传走宿主 /avatar/upload（JSON + base64 三张 PNG）：浏览器先解码、自动去白边、
         按内容裁成正方形、缩到 512 / 128（calm 还有 64），宿主只校验和落盘。
         jpg 白底不用再跑脚本，也不用手动把文件丢进 assets 目录。 */
      const [avatarBusy, setAvatarBusy] = useState('')
      const [avatarMsg, setAvatarMsg] = useState(null)

      /** 宿主 / 处理链的错误码 -> 人话 */
      const avatarErrorText = (code) => {
        const map = {
          'bad-mood': '状态名不对，重开设置页试试',
          'empty-file': '图片没有读取成功，再选一次试试',
          'too-large': '生成的文件太大，换一张更简单的图试试',
          'not-png': '图片格式不支持：只认 jpg / png / webp / bmp',
          'bad-size': '生成的尺寸不对，重开设置页再试',
          'body-too-large-or-invalid': '文件太大，上传请求被拒了',
          'write-failed': '宿主写盘失败，看看目录权限',
          'image-decode-failed': '这张图打不开（可能已损坏），换一张试试',
          'image-empty': '图片是空的，换一张试试'
        }
        const zh = map[String(code || '')]
        return zh ? tt(zh) : String(code || 'unknown')
      }

      const uploadAvatar = useCallback(async (mood, file) => {
        if (!file) return
        if (file.size > AVATAR_MAX_SOURCE_BYTES) {
          setAvatarMsg({ mood, text: tt('这个文件 ') + sizeText(file.size) + tt('，超过 24 MB 上限，换小一点的吧') })
          return
        }
        setAvatarBusy(mood)
        setAvatarMsg({ mood, text: tt('正在处理图片…') })
        try {
          const sizes = mood === 'calm' ? [512, 128, 64] : [512, 128]
          const built = await buildAvatarFiles(file, {
            matte: s.avatarAutoMatte !== false,
            pad: Number(s.avatarPad),
            sizes: sizes
          })
          setAvatarMsg({ mood, text: tt('正在保存…') })
          const next = await api('/avatar/upload', {
            mood: mood,
            name: file.name,
            big: built.big,
            small: built.small,
            tiny: built.tiny
          })
          if (!next || next.ok === false) {
            setAvatarMsg({ mood, text: tt('上传失败：') + avatarErrorText(next && next.error) })
            return
          }
          setState(next)
          setErr(null)
          emitAvatarFiles(next.avatars || {})
          const saved = (next.avatars && next.avatars[mood]) || null
          const removed = Math.round((Number(built.removed) || 0) * 100)
          setAvatarMsg({
            mood,
            text:
              tt('已换成 ') +
              ((saved && saved.name) || file.name) +
              (built.matted
                ? tt('，自动去背景完成（清掉 ') + removed + tt('% 的背景）')
                : s.avatarAutoMatte === false
                  ? tt('，自动去背景已关闭，只做了裁切缩放')
                  : tt('，没检测到可抠的纯色背景，只做了裁切缩放'))
          })
        } catch (e) {
          const code = String((e && e.message) || e)
          setAvatarMsg({ mood, text: tt('上传失败：') + avatarErrorText(code) })
        } finally {
          setAvatarBusy('')
        }
      }, [s.avatarAutoMatte, s.avatarPad])

      const chooseAvatar = useCallback(
        (mood) => {
          try {
            const input = document.createElement('input')
            input.type = 'file'
            input.accept = 'image/png,image/jpeg,image/webp,image/bmp,.png,.jpg,.jpeg,.webp,.bmp'
            input.onchange = () => uploadAvatar(mood, input.files && input.files[0])
            input.click()
          } catch (e) {
            setAvatarMsg({ mood, text: tt('打不开文件选择器：') + String((e && e.message) || e) })
          }
        },
        [uploadAvatar]
      )

      const resetAvatar = useCallback(async (mood) => {
        setAvatarBusy(mood)
        try {
          const next = await api('/avatar/reset', { mood: mood })
          if (next && next.ok !== false) {
            setState(next)
            emitAvatarFiles(next.avatars || {})
            setAvatarMsg({ mood, text: tt('已恢复默认立绘') })
          } else {
            setAvatarMsg({ mood, text: tt('恢复失败：') + avatarErrorText(next && next.error) })
          }
        } catch (e) {
          setAvatarMsg({ mood, text: tt('恢复失败：') + String((e && e.message) || e) })
        } finally {
          setAvatarBusy('')
        }
      }, [])

      const tabBar = h(
        'div',
        {
          key: '__tabs',
          className: 'dsh-ds-whale-seg',
          style: {
            display: 'inline-flex',
            gap: 2,
            padding: 3,
            margin: '14px 0 4px',
            borderRadius: 10,
            background: 'color-mix(in srgb, ' + T.text + ' 6%, transparent)'
          }
        },
        [
          ['look', '外观'],
          ['alerts', '提醒'],
          ['sound', '音效'],
          ['data', '数据'],
          ['advanced', '高级']
        ].map(([k, label]) =>
          h(
            'button',
            {
              key: k,
              type: 'button',
              className: 'dsh-ds-whale-seg-btn',
              'data-active': tabKey === k ? '1' : '0',
              onClick: () => setTabKey(k),
              style: {
                appearance: 'none',
                border: 0,
                cursor: 'pointer',
                font: 'inherit',
                fontSize: 12,
                lineHeight: 1.35,
                fontWeight: tabKey === k ? 600 : 500,
                padding: '5px 14px',
                borderRadius: 8,
                background: tabKey === k ? T.bg : 'transparent',
                color: tabKey === k ? T.text : T.sub,
                boxShadow: tabKey === k ? '0 1px 2px rgba(15,23,42,.10), 0 1px 1px rgba(15,23,42,.04)' : 'none',
                transition: 'background 140ms ease, color 140ms ease'
              }
            },
            tt(label)
          )
        )
      )

      /* 按 groupLabel 的 data-group 把扁平子节点切成页签；首个分组前的内容（标题/提示）始终显示 */
      const withTabs = (el) => {
        const kids = Array.isArray(el.props.children) ? el.props.children.slice() : [el.props.children]
        const TAB_OF = {
          形象立绘: 'look',
          外观与位置: 'look',
          额度与提醒: 'alerts',
          音效: 'sound',
          天气与位置: 'data',
          数据目录: 'data',
          账本与备份: 'data',
          自定义价表: 'advanced',
          高级: 'advanced'
        }
        const visible = []
        let current = 'look'
        let navAt = -1
        for (const k of kids) {
          const g = k && k.props && k.props['data-group']
          if (g) {
            if (navAt < 0) navAt = visible.length
            current = TAB_OF[g] || current
            if (current === tabKey) visible.push(k)
            continue
          }
          if (navAt < 0 || current === tabKey) visible.push(k)
        }
        if (navAt < 0) navAt = 0
        visible.splice(navAt, 0, tabBar)
        return Object.assign({}, el, { props: Object.assign({}, el.props, { children: visible }) })
      }

      /* 版本 / 检查更新：放在设置页最上方（页签之上），不用翻到底部找 */
      const updateChecked = !!(upd && (upd.at || upd.latest))
      const updateErrorText = (upd && upd.error) || updateErr || ''
      const versionText = 'v' + ((state && state.version) || BUILD.replace(/^v/, ''))
      /* 常驻「检查更新」按钮：永远在，只负责重新检查 */
      const checkAction = h(
        'button',
        {
          type: 'button',
          disabled: updateBusy,
          onClick: checkUpdateNow,
          title: updateErrorText || (updateChecked ? tt('重新检查') : tt('检查更新')),
          style: {
            appearance: 'none',
            border: 'none',
            background: 'transparent',
            padding: '2px 6px',
            borderRadius: 999,
            cursor: updateBusy ? 'progress' : 'pointer',
            font: 'inherit',
            fontSize: 10.5,
            fontWeight: 600,
            color: T.text,
            whiteSpace: 'nowrap'
          }
        },
        updateBusy ? tt('检查中…') : tt('检查更新')
      )
      /* 状态位：有新版就是「立即下载」，由宿主从 npm 下载，不跳页面 */
      const statusAction = hasUpdate
        ? h(
            'button',
            {
              type: 'button',
              disabled: updateDownloadBusy,
              onClick: downloadUpdate,
              title: upd && upd.latest ? 'v' + upd.latest : '',
              style: {
                appearance: 'none',
                border: 'none',
                fontSize: 10.5,
                fontWeight: 700,
                color: '#fff',
                cursor: updateDownloadBusy ? 'progress' : 'pointer',
                padding: '3px 10px',
                borderRadius: 999,
                background: T.brand,
                whiteSpace: 'nowrap'
              }
            },
            updateDownloadBusy ? tt('更新中…') : tt('立即更新')
          )
        : h(
            'span',
            {
              style: {
                fontSize: 10.5,
                fontWeight: 600,
                color: T.sub,
                background: T.bgSoft,
                borderRadius: 999,
                padding: '2px 9px',
                whiteSpace: 'nowrap'
              }
            },
            tt('已是最新')
          )
      const updateInline = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 2,
            padding: '2px 3px 2px 9px',
            borderRadius: 999,
            background: T.bg,
            border: '1px solid ' + T.borderSoft,
            whiteSpace: 'nowrap'
          }
        },
        h('span', { style: { fontSize: 10.5, color: T.sub } }, tt('版本 ') + versionText),
        h('span', { style: { width: 1, height: 11, background: T.borderSoft, margin: '0 2px' } }),
        checkAction,
        h('span', { style: { width: 1, height: 11, background: T.borderSoft, margin: '0 2px' } }),
        statusAction
      )

      const themeOverride = themeVars(s)

      return withTabs(h(
        'div',
        {
          style: Object.assign(
            { padding: '4px 0 10px', maxWidth: 760 },
            themeOverride,
            { background: T.bg, borderRadius: 14, padding: '12px 14px 12px' }
          )
        },
        h('style', { key: 'dsh-ds-whale-settings-css' }, SETTINGS_CSS),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, rowGap: 6, flexWrap: 'wrap', marginBottom: 10 } },
          h('img', {
            src: avatarUrl(128, 'calm', state && state.avatars && state.avatars.calm && state.avatars.calm.rev),
            alt: tt('小鲸鱼'),
            style: { width: 40, height: 40, objectFit: 'contain' }
          }),
          h(
            'div',
            null,
            h('div', { style: { fontSize: 14, fontWeight: 700, color: T.text } }, tt('小鲸鱼余额挂件')),
            h('div', { style: { fontSize: 11.5, color: T.sub } }, tt('数据只存在本机'))
          ),
          updateInline,
          h('div', { style: { flex: 1 } }),
          links && links.usageUrl
            ? h(
                'a',
                {
                  href: links.usageUrl,
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { fontSize: 12, color: T.brand, textDecoration: 'none' }
                },
                tt('官网用量页 ↗')
              )
            : null
        ),

        updateDownloadMsg
          ? h(
              'div',
              { style: { fontSize: 10.5, color: T.brand, lineHeight: 1.55, margin: '-4px 0 8px' } },
              updateDownloadMsg
            )
          : null,

        warn ? h('div', { style: { fontSize: 12, color: T.warn, marginBottom: 8, lineHeight: 1.5 } }, warn) : null,

        err ? h('div', { style: { fontSize: 12, color: T.err, marginBottom: 8 } }, tt('保存失败：') + err) : null,

        groupLabel(tt('形象立绘')),

        h(
          SetRow,
          {
            label: tt('自动去背景'),
            hint: tt(
              '默认开：白底、浅灰/米白，以及蓝 / 绿 / 粉 / 深灰这类纯色背景都会自动抠掉；复杂的照片背景会保留整张图（建议先用去底工具处理好再传）。某张图被抠坏了就关掉，只做裁切缩放'
            )
          },
          h(Toggle, { value: s.avatarAutoMatte !== false, onChange: (v) => set1('avatarAutoMatte', v) })
        ),

        h(
          SetRow,
          { label: tt('形象留白'), hint: tt('裁成正方形时四周留的空隙，越小人物越大（0.05 = 5%）') },
          h(RangeField, {
            value: Math.round((Number.isFinite(Number(s.avatarPad)) ? Number(s.avatarPad) : 0.05) * 100),
            min: 0,
            max: 25,
            step: 1,
            width: 130,
            suffix: '%',
            decimals: 0,
            onCommit: (v) => set1('avatarPad', Math.max(0, Math.min(25, Number(v) || 0)) / 100)
          })
        ),

        AVATAR_MOODS.map((mood) => {
          const info = AVATAR_LABELS[mood]
          const meta = (state && state.avatars && state.avatars[mood]) || null
          const msg = avatarMsg && avatarMsg.mood === mood ? avatarMsg.text : ''
          return h(
            SetRow,
            {
              key: 'avatar-' + mood,
              label: tt(info.title),
              hint: msg ? msg : meta ? tt('当前：') + meta.name + ' · ' + sizeText(meta.size) : tt(info.hint) + tt(' · 默认立绘')
            },
            h('img', {
              src: avatarUrl(128, mood, meta && meta.rev),
              alt: tt(info.title),
              draggable: false,
              style: {
                width: 30,
                height: 30,
                objectFit: 'contain',
                borderRadius: 8,
                background: T.bgSoft,
                border: '1px solid ' + T.borderSoft
              }
            }),
            h(
              Btn,
              { onClick: () => chooseAvatar(mood), active: avatarBusy === mood, title: tt('上传图片（jpg / png / webp / bmp）') },
              avatarBusy === mood ? tt('处理中…') : tt('上传')
            ),
            meta ? h(Btn, { onClick: () => resetAvatar(mood), title: tt('删掉自定义立绘，回到默认') }, tt('恢复默认')) : null
          )
        }),

        groupLabel(tt('外观与位置')),


        h(
          SetRow,
          { label: tt('界面语言'), hint: tt('跟随系统区域自动选择') },
          h(
            'select',
            {
              value: lang,
              onChange: (e) => set1('language', e.target.value),
              style: {
                padding: '5px 8px',
                borderRadius: 8,
                border: '1px solid ' + T.border,
                background: T.bgSoft,
                color: T.text,
                fontSize: 12.5
              }
            },
            h('option', { value: 'auto' }, tt('跟随系统')),
            h('option', { value: 'zh' }, tt('中文')),
            h('option', { value: 'en' }, 'English')
          )
        ),

        h(
          SetRow,
          { label: tt('界面主题'), hint: tt('自动 = 跟随 DSH 外观；浅色 / 深色强制覆盖挂件和设置页') },
          h(
            'div',
            { className: 'dsh-ds-whale-seg' },
            [['auto', '自动'], ['light', '浅色'], ['dark', '深色']].map(([id, label]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  className: 'dsh-ds-whale-seg-btn',
                  'data-active': (s.theme || 'auto') === id ? '1' : '0',
                  onClick: () => set1('theme', id)
                },
                tt(label)
              )
            )
          )
        ),

        h(
          SetRow,
          { label: tt('你的昵称'), hint: tt('播报里会这样喊你，留空就不喊名字（最多 16 字）') },
          h('input', {
            type: 'text',
            value: nick,
            maxLength: 16,
            placeholder: tt('比如：小蓝'),
            onChange: (e) => setNick(e.target.value),
            onBlur: () => set1('nickname', nick),
            onKeyDown: (e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            },
            style: {
              width: 180,
              padding: '5px 9px',
              borderRadius: 8,
              border: '1px solid ' + T.border,
              background: T.bgSoft,
              color: T.text,
              fontSize: 12.5
            }
          })
        ),

        h(
          SetRow,
          { label: tt('形象大小'), hint: tt('头像的基准尺寸倍数，拖拽时也会按它算边界；气泡会跟着缩，放大到 1.50× 封顶') },
          h(RangeField, {
            value: Number(s.scale) || 1,
            min: 0.6,
            max: 2,
            step: 0.01,
            width: 160,
            suffix: '×',
            decimals: 2,
            /* 拖动时先把鲸鱼变成目标尺寸，松手才落盘 */
            onPreview: emitScalePreview,
            onCommit: (v) => set1('scale', v)
          })
        ),

        h(
          SetRow,
          { label: tt('常驻气泡参数'), hint: tt('头像旁边始终显示的小气泡内容，最多 3 项（') + miniFields.length + '/3）' },
          h(
            'div',
            {
              style: {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))',
                gap: 6,
                width: '100%'
              }
            },
            FIELD_OPTIONS.map((opt) =>
              h(
                Btn,
                { key: opt.id, active: miniFields.indexOf(opt.id) >= 0, onClick: () => toggleField(opt.id) },
                opt.label
              )
            )
          )
        ),

        h(
          SetRow,
          { label: tt('打开 DSH 时打招呼'), hint: tt('按昵称问好，和每轮播报用同一套形象') },
          h(Toggle, { value: s.greetOnStart !== false, onChange: (v) => set1('greetOnStart', v) })
        ),

        h(
          SetRow,
          { label: tt('减少动效'), hint: tt('关掉挂件 / 气泡 / 面板的动画与过渡，晕动症友好') },
          h(Toggle, { value: s.noMotion === true, onChange: (v) => set1('noMotion', v) })
        ),

        h(
          SetRow,
          { label: tt('靠近边缘自动贴边'), hint: tt('离左/右边 64px 内松手才吸附；其他地方原样留在空白处，小屏也能自由摆') },
          h(Toggle, { value: s.snap !== false, onChange: (v) => set1('snap', v) })
        ),

        h(
          SetRow,
          { label: tt('收起条大小'), hint: tt('隐藏到侧边后那条窄条的大小，独立于「形象大小」；调大时宽度和字号一起变') },
          h(RangeField, {
            value: Number(s.railScale) || 1,
            min: 0.6,
            max: 2,
            step: 0.05,
            width: 140,
            decimals: 2,
            suffix: '×',
            /* 拖动时挂件立刻按目标倍率重画收起条，松手才落盘 */
            onPreview: emitRailPreview,
            onCommit: (v) => {
              emitRailPreview(v)
              set1('railScale', v)
            }
          })
        ),

        groupLabel(tt('额度与提醒')),

        h(
          SetRow,
          { label: tt('每轮消耗播报'), hint: tt('每轮对话结束后弹拟人播报，需要点「知道啦~」才关闭') },
          h(Toggle, { value: s.turnPop !== false, onChange: (v) => set1('turnPop', v) })
        ),

        h(
          SetRow,
          { label: tt('余额预警线（元）'), hint: tt('低于这个数会换成慌张表情并提醒充值；0 = 关闭') },
          h(NumInput, { value: Number(s.warnBelow) || 0, min: 0, step: 1, onChange: (v) => set1('warnBelow', v) })
        ),

        h(
          SetRow,
          { label: tt('今日预算（元）'), hint: tt('今日消费超过它时提醒一次；0 = 不限') },
          h(NumInput, { value: Number(s.dailyBudget) || 0, min: 0, step: 1, onChange: (v) => set1('dailyBudget', v) })
        ),

        h(
          SetRow,
          { label: tt('月度预算（元）'), hint: tt('本月累计超过它时提示一次；0 = 不限') },
          h(NumInput, { value: Number(s.monthlyBudget) || 0, min: 0, step: 10, onChange: (v) => set1('monthlyBudget', v) })
        ),

        h(
          SetRow,
          {
            label: tt('夜间免打扰'),
            hint: tt('这段时间不响提示音、不弹每轮播报；两格都留空 = 关闭。试听不受影响')
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'time',
              key: 'qf-' + String(s.quietFrom || ''),
              defaultValue: s.quietFrom || '',
              onBlur: (e) => set1('quietFrom', e.target.value),
              style: {
                padding: '4px 6px',
                borderRadius: 8,
                border: '1px solid ' + T.border,
                background: T.bgSoft,
                color: T.text,
                fontSize: 12
              }
            }),
            h('span', { style: { fontSize: 11, color: T.sub } }, '–'),
            h('input', {
              type: 'time',
              key: 'qt-' + String(s.quietTo || ''),
              defaultValue: s.quietTo || '',
              onBlur: (e) => set1('quietTo', e.target.value),
              style: {
                padding: '4px 6px',
                borderRadius: 8,
                border: '1px solid ' + T.border,
                background: T.bgSoft,
                color: T.text,
                fontSize: 12
              }
            })
          )
        ),

        h(
          SetRow,
          { label: tt('桌面通知'), hint: tt('余额跌破预警线 / 超预算时由宿主直接推 Windows 通知，不需要浏览器授权') },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(Btn, { onClick: testNotify, style: { padding: '3px 9px', fontSize: 10 } }, tt('测试')),
            h(
              Btn,
              {
                onClick: () => {
                  try {
                    api('/open-notify-settings', {})
                  } catch {}
                },
                style: { padding: '3px 9px', fontSize: 10 }
              },
              tt('通知设置')
            ),
            h(Toggle, { value: s.notifyDesktop === true, onChange: (v) => set1('notifyDesktop', v) })
          )
        ),

        h(
          SetRow,
          { label: tt('刷新间隔'), hint: tt('余额自动刷新周期，也影响账单新鲜度') },
          h(
            'select',
            {
              value: String(Number(s.refreshMs) || 60000),
              onChange: (e) => set1('refreshMs', Number(e.target.value)),
              style: {
                padding: '5px 8px',
                borderRadius: 8,
                border: '1px solid ' + T.border,
                background: T.bgSoft,
                color: T.text,
                fontSize: 12.5
              }
            },
            [15000, 30000, 60000, 120000, 300000].map((ms) =>
              h('option', { key: ms, value: String(ms) }, ms / 1000 + tt(' 秒'))
            )
          )
        ),

        h(
          SetRow,
          { label: tt('点击刷新最小间隔（毫秒）'), hint: tt('防止连点把余额接口刷爆，2000 ~ 120000') },
          h(NumInput, {
            value: Number(s.clickCooldownMs) || 6000,
            min: 2000,
            max: 120000,
            step: 1000,
            onChange: (v) => set1('clickCooldownMs', v)
          })
        ),

        h(
          SetRow,
          {
            label: tt('峰谷切换提醒'),
            hint: tt('高峰开始 / 空闲时段开始时弹一次气泡并响一声；关掉只保留气泡上的倒计时')
          },
          h(Toggle, { value: s.peakNotify !== false, onChange: (v) => set1('peakNotify', v) })
        ),

        groupLabel(tt('音效')),

        h(
          SetRow,
          {
            label: tt('音效'),
            hint: tt(
              '总开关 + 音量；下面五行分别管打开 DSH 的问候、每轮消耗播报、点击、余额 / 预算预警、峰谷切换。支持 wav / mp3 / ogg / m4a / flac，单个不超过 1 MB'
            )
          },
          h(Toggle, { value: s.soundOn !== false, onChange: (v) => set1('soundOn', v) }),
          h(RangeField, {
            value: Number(s.soundVolume) || 0,
            min: 0,
            max: 1,
            step: 0.05,
            width: 110,
            onCommit: (v) => set1('soundVolume', v)
          })
        ),

        SOUND_SCENES.map((scene) => {
          const info = SOUND_LABELS[scene]
          const key = SOUND_ENABLED_KEY[scene]
          const meta = (state && state.sounds && state.sounds[scene]) || null
          const msg = soundMsg && soundMsg.scene === scene ? soundMsg.text : ''
          return h(
            SetRow,
            {
              key: 'sound-' + scene,
              label: tt(info.title),
              hint: msg
                ? msg
                : meta
                  ? tt('自定义：') + meta.name + ' · ' + sizeText(meta.size)
                  : tt(info.hint) + tt(' · 默认提示音')
            },
            h(Toggle, { value: s[key] !== false, onChange: (v) => set1(key, v) }),
            h(Btn, { onClick: () => previewSound(scene), title: tt('试听当前音效') }, tt('试听')),
            h(
              Btn,
              { onClick: () => chooseSound(scene), active: soundBusy === scene, title: tt('上传自定义音效（≤ 1 MB）') },
              soundBusy === scene ? tt('上传中…') : tt('上传')
            ),
            meta
              ? h(Btn, { onClick: () => resetSound(scene), title: tt('删掉自定义文件，回到默认提示音') }, tt('恢复默认'))
              : null
          )
        }),

        groupLabel(tt('天气与位置')),

        h(
          SetRow,
          {
            label: tt('天气城市'),
            hint:
              cityTip && cityTip === city.trim()
                ? tt('记好啦～再右键小鲸鱼点一次「今日天气」试试')
                : tt('必填：例如 上海 / Tokyo。没填时点天气会先请你去填')
          },
          h('input', {
            type: 'text',
            value: city,
            maxLength: 40,
            placeholder: tt('例如 上海'),
            onChange: (e) => {
              const v = e.target.value
              setCity(v)
              if (cityTip) setCityTip('')
              /* 边打边存（防抖 800ms）：以前只在 blur 时存，输完直接切走就白填了 */
              if (citySaveTimer.current) window.clearTimeout(citySaveTimer.current)
              citySaveTimer.current = window.setTimeout(() => saveCity(v), 800)
            },
            onBlur: () => {
              if (citySaveTimer.current) window.clearTimeout(citySaveTimer.current)
              if (city.trim() !== cityTip) saveCity()
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            },
            style: {
              width: 180,
              padding: '5px 9px',
              borderRadius: 8,
              border: '1px solid ' + T.border,
              background: T.bgSoft,
              color: T.text,
              fontSize: 12.5
            }
          })
        ),

        h(
          SetRow,
          { label: tt('显示峰谷时段'), hint: tt('常显气泡顶上那条：当前是高峰还是空闲、按全价还是 5 折计费、离下次切换还有多久') },
          h(Toggle, { value: s.showPeak !== false, onChange: (v) => set1('showPeak', v) })
        ),

        groupLabel(tt('数据目录')),

        h(
          SetRow,
          {
            label: tt('数据目录'),
            hint:
              dataDirMsg ||
              tt('留空 = 默认目录；修改后重启 DSH 生效，首次切换会把旧数据复制过去。当前实际目录：') +
                ((state && (state.dataHome || state.dataFile)) || '—')
          },
          h('input', {
            type: 'text',
            value: dataDirDraft,
            maxLength: 260,
            placeholder: (state && state.dataHome) || tt('留空 = 默认目录'),
            onChange: (e) => {
              setDataDirDraft(e.target.value)
              if (dataDirMsg) setDataDirMsg('')
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter') saveDataDir()
            },
            style: {
              width: 210,
              padding: '5px 9px',
              borderRadius: 8,
              border: '1px solid ' + T.border,
              background: T.bgSoft,
              color: T.text,
              fontSize: 12.5
            }
          }),
          h(Btn, { onClick: pickDataDir, title: tt('打开系统目录选择框') }, tt('选择目录')),
          h(Btn, { onClick: saveDataDir, title: tt('保存数据目录') }, tt('保存'))
        ),

        groupLabel(tt('高级')),

        h(
          SetRow,
          { label: tt('缓存口径'), hint: tt('输入 tokens 是否已含缓存命中；DeepSeek 不含，保持关闭') },
          h(Toggle, { value: s.cacheInInput === true, onChange: (v) => set1('cacheInInput', v) })
        ),

        groupLabel(tt('自定义价表')),

        h(
          'div',
          { style: { fontSize: 10, color: T.sub, lineHeight: 1.55, margin: '0 2px 8px' } },
          tt('价表单位：元 / 百万 tokens，每项两档（空闲 / 高峰）；留空 = 内置 DeepSeek 价')
        ),
        [['flash', 'Flash'], ['pro', 'Pro']].map(([tier, label]) =>
          h(
            'div',
            {
              key: tier,
              style: {
                border: '1px solid ' + T.borderSoft,
                borderRadius: 9,
                padding: '7px 9px',
                marginBottom: 7
              }
            },
            h('div', { style: { fontSize: 11.5, fontWeight: 700, marginBottom: 4 } }, label),
            [['hit', '缓存命中'], ['miss', '未命中输入'], ['out', '输出']].map(([field, name]) =>
              h(
                'div',
                { key: field, style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 } },
                h('span', { style: { width: 68, fontSize: 10, color: T.sub } }, tt(name)),
                priceInput(tier, field, 0),
                h('span', { style: { fontSize: 11, color: T.sub } }, tt('空闲')),
                priceInput(tier, field, 1),
                h('span', { style: { fontSize: 11, color: T.sub } }, tt('高峰'))
              )
            )
          )
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, margin: '2px 0 6px' } },
          h('span', { style: { width: 68, fontSize: 10, color: T.sub } }, tt('模型映射')),
          h('input', {
            type: 'text',
            value: priceView.models,
            placeholder: tt('模型名=flash，另一个=pro'),
            onChange: (e) =>
              setPriceDraft((d) => Object.assign({}, d || priceView, { models: e.target.value })),
            style: {
              flex: 1,
              minWidth: 0,
              padding: '4px 8px',
              borderRadius: 7,
              border: '1px solid ' + T.border,
              background: T.bgSoft,
              color: T.text,
              fontSize: 10.5
            }
          })
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' } },
          h(Btn, { onClick: () => set1('priceJson', buildPriceJson(priceView)) }, tt('保存价表')),
          h(
            Btn,
            {
              onClick: () => setPriceDraft(readPriceDraft('')),
              title: tt('把内置价表填进上面的输入框，保存后才生效')
            },
            tt('填入内置数值')
          ),
          h(
            Btn,
            {
              onClick: () => {
                setPriceDraft(readPriceDraft(''))
                set1('priceJson', '')
              },
              title: tt('清除自定义价表，立即回到内置价')
            },
            tt('清除自定义价表')
          ),
          state && state.priceTable
            ? h(
                'span',
                { style: { marginLeft: 'auto', fontSize: 9.5, color: state.priceTable.ok ? T.sub : T.warn } },
                state.priceTable.ok
                  ? state.priceTable.custom
                    ? tt('自定义生效：') + (state.priceTable.models || []).join(' ')
                    : tt('内置价表')
                  : tt('JSON 无效，仍用内置价表')
              )
            : null
        ),

        groupLabel(tt('账本与备份')),

        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h(Btn, { onClick: () => exportLedger('csv'), title: 'CSV / Excel' }, tt('导出 CSV')),
          h(Btn, { onClick: () => exportLedger('json'), title: 'JSON' }, tt('导出 JSON')),
          h(
            Btn,
            { onClick: () => { if (importRef.current) importRef.current.click() }, title: 'JSON' },
            tt('导入 JSON')
          ),
          h(Btn, { onClick: () => restoreBackup(''), title: tt('用最近一份自动备份覆盖当前账本') }, tt('恢复上一份备份'))
        ),
        h('input', {
          type: 'file',
          accept: '.json,application/json',
          ref: importRef,
          style: { display: 'none' },
          onChange: (e) => {
            const f = e.target.files && e.target.files[0]
            e.target.value = ''
            importLedger(f)
          }
        }),
        state && state.dataHealth
          ? h(
              'div',
              { style: { fontSize: 10, color: T.sub, marginTop: 6, lineHeight: 1.55 } },
              (LANG === 'en' ? 'Auto backups: ' : '自动备份 ') +
                (((state.dataHealth.backups || []).length) || 0) +
                (LANG === 'en' ? ' file(s)' : ' 份') +
                (state.dataHealth.error
                  ? ' · ' + (LANG === 'en' ? 'last load error: ' : '上次读档异常：') + String(state.dataHealth.error).slice(0, 80)
                  : ' · ' + tt('账本正常'))
            )
          : null,
        ioMsg ? h('div', { style: { fontSize: 10.5, color: T.brand, marginTop: 4 } }, ioMsg) : null,

        /* 版本 / 新版 / 数据文件：收成两行，不再堆成一整段长文 */
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 16 } },
          h(
            'span',
            { style: { fontSize: 11.5, color: T.sub } },
            tt('版本 ') + (state && state.version ? 'v' + state.version : BUILD)
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                try {
                  navigator.clipboard.writeText('dsh plugin update dsh-ds-whale')
                } catch {}
              },
              title: 'dsh plugin update dsh-ds-whale',
              style: {
                appearance: 'none',
                cursor: 'pointer',
                fontSize: 11,
                color: T.sub,
                background: 'transparent',
                border: '1px solid ' + T.borderSoft,
                borderRadius: 999,
                padding: '2px 9px'
              }
            },
            tt('复制更新命令')
          ),
        ),
        h(
          'div',
          { style: { fontSize: 11, color: T.sub, marginTop: 8, lineHeight: 1.6 } },
          tt('数据文件：') +
            ((state && state.dataFile) || '—') +
            tt(' · 今日已用取官网用量接口（唯一权威口径），本机 token 估算只作对照')
        )
      ))
    }


    /* ---------------- 注册 ---------------- */

    /** 取客户端服务（没有就返回 undefined，别抛） */
    function softService(ctx, name) {
      try {
        if (ctx && typeof ctx.get === 'function') return ctx.get(name)
      } catch {}
      try {
        return ctx ? ctx[name] : undefined
      } catch {
        return undefined
      }
    }

    /**
     * 在 DSH 设置左侧导航挂一个「小鲸鱼」分区（和「喵记忆」并列）。
     * scope 优先用 settingsScope.bind({namespace})，退路是 configForms.get(ns)。
     */
    function mountSettingsSection(ctx) {
      let disposer = null
      let timer = null
      let attempts = 0

      const resolveScope = () => {
        const ss = softService(ctx, 'settingsScope')
        if (ss && typeof ss.bind === 'function') {
          try {
            return ss.bind({ namespace: SETTINGS_NS })
          } catch {}
        }
        const cf = softService(ctx, 'configForms')
        if (cf && typeof cf.get === 'function') {
          try {
            return cf.get(SETTINGS_NS)
          } catch {}
        }
        return null
      }

      const register = () => {
        if (disposer) return
        const scope = resolveScope()
        if (!scope) return
        try {
          disposer = ctx.slots.register(
            {
              name: 'settings.section',
              id: SETTINGS_NS,
              order: 36,
              label: () => tt('小鲸鱼'),
              inject: () => ({ scope })
            },
            SettingsSection
          )
        } catch (err) {
          console.warn(tt('[dsh-ds-whale] settings section 注册失败：'), err)
        }
      }

      let disposeInject = null
      try {
        disposeInject = ctx.slots.inject('settings.section', register)
      } catch {}
      register()
      if (!disposer) {
        timer = window.setInterval(() => {
          attempts += 1
          register()
          if (disposer || attempts > 40) {
            window.clearInterval(timer)
            timer = null
          }
        }, 500)
      }

      return () => {
        if (timer) window.clearInterval(timer)
        try {
          if (disposeInject) disposeInject()
        } catch {}
        try {
          if (disposer) disposer()
        } catch {}
      }
    }

    function apply(ctx) {
      CLIENT_CTX = ctx
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register({ name: 'shell.overlay', id: 'dsh-ds-whale', order: 90 }, WhaleDock)
      )
      ctx.effect(() => mountSettingsSection(ctx), 'dsh-ds-whale: settings section')
    }

    exports.name = 'dsh-ds-whale'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  }
})
