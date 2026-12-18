/**
 * dsh-ds-whale — DeepSeek 专用小鲸鱼挂件（Host 侧）
 *
 * 职责：
 *   1. 取余额：优先 DSH 凭据 DEEPSEEK_API_KEY → https://api.deepseek.com/user/balance；没有 key 时退回 DSH 账号登录态（deepseekAccount 服务）。
 *   2. 观测记账：两次余额观测的下降累积成「今日已用」，上升记为充值并标记「待核对余额调整」。
 *   3. usage 记账：监听 session/event 的 assistant/message，按峰谷单价把每轮 token 换算成金额。
 *   4. 官网用量：用 DSH 账号登录态调 Platform 的 /api/v0/usage/by_api_key/{amount,cost}，
 *      今日消费 / 请求次数 / tokens 三者与官网用量页完全同源（唯一权威口径）。
 *   5. 提供 /api/dsh-ds-whale/* 路由给浏览器侧挂件取数。
 *
 * 所有数据只落在 $DSH_HOME/.dsh-ds-whale.json（本机，不上传）。
 */
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDesktopManager } from './desktop-host.js'

const PKG = 'dsh-ds-whale'
const PKG_VERSION = '1.4.0'
const API_PREFIX = '/api/dsh-ds-whale'
const BALANCE_URL = 'https://api.deepseek.com/user/balance'
/** 检查新版：0.x 都按 Pre-release 发，/releases/latest 拿不到，所以直接列 releases 自己比版本 */
const RELEASES_URL = 'https://api.github.com/repos/Iceseas/dsh-ds-whale/releases?per_page=30'
const RELEASES_PAGE = 'https://github.com/Iceseas/dsh-ds-whale/releases'
/** 更新检查/下载优先走 npm 镜像：国内不挂代理也能连 */
const NPM_META_URLS = [
  'https://registry.npmmirror.com/dsh-ds-whale/latest',
  'https://registry.npmjs.org/dsh-ds-whale/latest'
]
const NPM_PAGE = 'https://www.npmjs.com/package/dsh-ds-whale/v/'
const UPDATE_MAX_BYTES = 24 * 1024 * 1024
const UPDATE_TTL_MS = 6 * 3600 * 1000
const UPDATE_RETRY_MS = 30 * 60 * 1000
const API_KEY_REF = 'DEEPSEEK_API_KEY'
const DATA_FILE_NAME = '.dsh-ds-whale.json'
const FETCH_TIMEOUT_MS = 9000
const MAX_BODY = 64 * 1024
const KEEP_DAYS = 180
/** 账本备份：每天一份，只留最近 7 份（<data file>.bak-YYYY-MM-DD），坏档时用它回退 */
const BACKUP_KEEP = 7
const BACKUP_MARK = '.bak-'
/** 自定义音效：五个播放场景（peak = 高峰 / 空闲切换提醒） */
const SOUND_SCENES = ['greet', 'turn', 'click', 'warn', 'peak']
/** 单个音效上限 1 MB（客户端先卡一次，宿主再兜一次） */
const SOUND_MAX_BYTES = 1024 * 1024
/** 上传请求体上限：1MB 音频的 base64 约 1.4MB，留足余量 */
const SOUND_BODY_LIMIT = 3 * 1024 * 1024
/** 音效存放目录（和立绘覆盖目录同一套口径，放在 $DSH_HOME 下） */
const SOUND_DIR_NAME = 'dsh-ds-whale-sounds'
/** 自定义立绘目录：上传的图写这里；包内 assets 只做兜底，更新插件不会冲掉 */
const AVATAR_DIR_NAME = 'dsh-ds-whale-assets'
/** 六种状态：calm 是待机主形象，其余五个是表情 */
const AVATAR_MOODS = ['calm', 'angry', 'blush', 'panic', 'greet', 'think']
/** 单张立绘上限 2.5 MB（客户端已经缩到 512 方图，正常远低于这个数） */
const AVATAR_MAX_BYTES = Math.round(2.5 * 1024 * 1024)
/** 上传请求体上限：512 + 128（calm 还有 64）三张 PNG 的 base64，留足余量 */
const AVATAR_BODY_LIMIT = 12 * 1024 * 1024
/** 收起态可常驻显示的参数白名单 */
const MINI_FIELDS = ['balance', 'today', 'estimate', 'peak', 'turn']
/** 形象的表情图：calm 用兜底图，其余各自一份（-128 版本由命名规则推导） */
const MOOD_FILES = {
  angry: 'whale-angry.png',
  blush: 'whale-blush.png',
  panic: 'whale-panic.png',
  greet: 'whale-greet.png',
  think: 'whale-think.png'
}
/** 官网用量接口（Platform，需 x-dsh-auth-token = DSH 账号登录态 token） */
const USAGE_AMOUNT_PATH = '/api/v0/usage/by_api_key/amount'
const USAGE_COST_PATH = '/api/v0/usage/by_api_key/cost'
/** 北京时间固定 UTC+8（无夏令时），官网用量页默认按它切天 */
const BJ_TZ_SEC = 8 * 3600

/* 天气：全程直连公共 API，不经过任何模型 —— 右键菜单里的天气开销 0 token */
/**
 * 城市名 → 经纬度用「三路兜底」，因为 geocoding 是整条链路里最容易挂的一环：
 *   ① 内置常用城市坐标表（零网络、零延迟，覆盖国内主要城市 + 常见外国城市）
 *   ② photon.komoot.io（实测国内直连可用，中文查询质量不错，不需要 key）
 *   ③ Open-Meteo 官方 geocoding（国内访问经常连接超时，只当备胎）
 * 天气本体只依赖 api.open-meteo.com，那条线一直可用。
 */
const PHOTON_URL = 'https://photon.komoot.io/api/'
const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
/** 出口 IP 定位已下线：实测多源都不稳，改成第一次用天气时必须填城市名 */
const WEATHER_TTL_MS = 10 * 60 * 1000
/** 进程内天气缓存：key = 城市名 */
const weatherCache = new Map()
/** geocoding 单源超时：宁可快点换下一个源，也不要让用户对着「正在看天…」干等 */
const GEOCODE_TIMEOUT_MS = 5000

/** photon 结果按 OSM 类型排优先级：城市 > 城镇 > 县 > 省 > 区，车站/门牌排最后 */
const OSM_RANK = {
  city: 0,
  town: 1,
  county: 2,
  state: 3,
  province: 4,
  region: 5,
  district: 6,
  municipality: 7,
  village: 8,
  hamlet: 9,
  suburb: 10,
  station: 40,
  house: 50
}

/**
 * 内置坐标表：key 是去掉「市」的全小写名字，value = [纬度, 经度, 显示名, 省/州]。
 * 覆盖国内省会与主要地级市 + 境外常见城市；不在表里的才走网络 geocoding。
 */
const CITY_COORDS = {
  北京: [39.9042, 116.4074, '北京', '北京'],
  上海: [31.2304, 121.4737, '上海', '上海'],
  天津: [39.0851, 117.1994, '天津', '天津'],
  重庆: [29.563, 106.5516, '重庆', '重庆'],
  广州: [23.1291, 113.2644, '广州', '广东'],
  深圳: [22.5431, 114.0579, '深圳', '广东'],
  珠海: [22.2707, 113.5767, '珠海', '广东'],
  东莞: [23.0207, 113.7518, '东莞', '广东'],
  佛山: [23.0219, 113.1214, '佛山', '广东'],
  中山: [22.5176, 113.3928, '中山', '广东'],
  惠州: [23.1115, 114.4152, '惠州', '广东'],
  汕头: [23.354, 116.682, '汕头', '广东'],
  江门: [22.5787, 113.0815, '江门', '广东'],
  湛江: [21.2707, 110.3594, '湛江', '广东'],
  杭州: [30.2741, 120.1551, '杭州', '浙江'],
  宁波: [29.8683, 121.544, '宁波', '浙江'],
  温州: [27.9938, 120.6994, '温州', '浙江'],
  嘉兴: [30.7522, 120.7555, '嘉兴', '浙江'],
  金华: [29.0785, 119.6473, '金华', '浙江'],
  绍兴: [30.0303, 120.5802, '绍兴', '浙江'],
  台州: [28.6561, 121.4208, '台州', '浙江'],
  南京: [32.0603, 118.7969, '南京', '江苏'],
  苏州: [31.2989, 120.5853, '苏州', '江苏'],
  无锡: [31.4912, 120.3119, '无锡', '江苏'],
  常州: [31.8107, 119.9741, '常州', '江苏'],
  南通: [31.9802, 120.8943, '南通', '江苏'],
  徐州: [34.2058, 117.2842, '徐州', '江苏'],
  扬州: [32.3943, 119.4129, '扬州', '江苏'],
  成都: [30.5728, 104.0668, '成都', '四川'],
  绵阳: [31.4675, 104.6796, '绵阳', '四川'],
  武汉: [30.5928, 114.3055, '武汉', '湖北'],
  宜昌: [30.6919, 111.2865, '宜昌', '湖北'],
  襄阳: [32.009, 112.122, '襄阳', '湖北'],
  长沙: [28.2282, 112.9388, '长沙', '湖南'],
  株洲: [27.8274, 113.1341, '株洲', '湖南'],
  湘潭: [27.8297, 112.9442, '湘潭', '湖南'],
  郑州: [34.7466, 113.6254, '郑州', '河南'],
  洛阳: [34.6197, 112.454, '洛阳', '河南'],
  开封: [34.7972, 114.3076, '开封', '河南'],
  西安: [34.3416, 108.9398, '西安', '陕西'],
  咸阳: [34.3335, 108.7093, '咸阳', '陕西'],
  银川: [38.4872, 106.2309, '银川', '宁夏'],
  兰州: [36.0611, 103.8343, '兰州', '甘肃'],
  西宁: [36.6171, 101.7782, '西宁', '青海'],
  乌鲁木齐: [43.8256, 87.6168, '乌鲁木齐', '新疆'],
  拉萨: [29.652, 91.1721, '拉萨', '西藏'],
  昆明: [25.0389, 102.7183, '昆明', '云南'],
  大理: [25.6065, 100.2676, '大理', '云南'],
  丽江: [26.8721, 100.2299, '丽江', '云南'],
  贵阳: [26.6477, 106.6302, '贵阳', '贵州'],
  南宁: [22.817, 108.3665, '南宁', '广西'],
  桂林: [25.2736, 110.2901, '桂林', '广西'],
  海口: [20.0444, 110.1999, '海口', '海南'],
  三亚: [18.2528, 109.5119, '三亚', '海南'],
  福州: [26.0745, 119.2965, '福州', '福建'],
  厦门: [24.4798, 118.0894, '厦门', '福建'],
  泉州: [24.8741, 118.6757, '泉州', '福建'],
  南昌: [28.682, 115.8579, '南昌', '江西'],
  合肥: [31.8206, 117.2272, '合肥', '安徽'],
  太原: [37.8706, 112.5489, '太原', '山西'],
  石家庄: [38.0428, 114.5149, '石家庄', '河北'],
  唐山: [39.6304, 118.1804, '唐山', '河北'],
  保定: [38.8739, 115.4646, '保定', '河北'],
  秦皇岛: [39.9354, 119.6005, '秦皇岛', '河北'],
  济南: [36.6512, 117.1201, '济南', '山东'],
  青岛: [36.0671, 120.3826, '青岛', '山东'],
  烟台: [37.4638, 121.4479, '烟台', '山东'],
  潍坊: [36.7069, 119.1618, '潍坊', '山东'],
  沈阳: [41.8057, 123.4315, '沈阳', '辽宁'],
  大连: [38.914, 121.6147, '大连', '辽宁'],
  鞍山: [41.1087, 122.9946, '鞍山', '辽宁'],
  长春: [43.8171, 125.3235, '长春', '吉林'],
  吉林: [43.8378, 126.5494, '吉林', '吉林'],
  哈尔滨: [45.8038, 126.5349, '哈尔滨', '黑龙江'],
  呼和浩特: [40.8414, 111.7519, '呼和浩特', '内蒙古'],
  包头: [40.6572, 109.8403, '包头', '内蒙古'],
  香港: [22.3193, 114.1694, '香港', '香港'],
  澳门: [22.1987, 113.5439, '澳门', '澳门'],
  台北: [25.033, 121.5654, '台北', '台湾'],
  高雄: [22.6273, 120.3014, '高雄', '台湾'],
  tokyo: [35.6762, 139.6503, '东京', '日本'],
  东京: [35.6762, 139.6503, '东京', '日本'],
  osaka: [34.6937, 135.5023, '大阪', '日本'],
  seoul: [37.5665, 126.978, '首尔', '韩国'],
  singapore: [1.3521, 103.8198, '新加坡', '新加坡'],
  london: [51.5074, -0.1278, '伦敦', '英国'],
  paris: [48.8566, 2.3522, '巴黎', '法国'],
  berlin: [52.52, 13.405, '柏林', '德国'],
  newyork: [40.7128, -74.006, '纽约', '美国'],
  'new york': [40.7128, -74.006, '纽约', '美国'],
  'san francisco': [37.7749, -122.4194, '旧金山', '美国'],
  losangeles: [34.0522, -118.2437, '洛杉矶', '美国'],
  sydney: [-33.8688, 151.2093, '悉尼', '澳大利亚'],
  moscow: [55.7558, 37.6173, '莫斯科', '俄罗斯']
}

/** 常见城市的英文名 → 中文（IP 定位常常只给英文，界面里显示中文更亲切） */
const CITY_ZH = {
  beijing: '北京',
  shanghai: '上海',
  guangzhou: '广州',
  shenzhen: '深圳',
  hangzhou: '杭州',
  nanjing: '南京',
  chengdu: '成都',
  chongqing: '重庆',
  wuhan: '武汉',
  xian: '西安',
  "xi'an": '西安',
  tianjin: '天津',
  suzhou: '苏州',
  qingdao: '青岛',
  changsha: '长沙',
  zhengzhou: '郑州',
  dalian: '大连',
  xiamen: '厦门',
  fuzhou: '福州',
  kunming: '昆明',
  hefei: '合肥',
  jinan: '济南',
  shenyang: '沈阳',
  harbin: '哈尔滨',
  shijiazhuang: '石家庄',
  taiyuan: '太原',
  nanchang: '南昌',
  guiyang: '贵阳',
  nanning: '南宁',
  haikou: '海口',
  lanzhou: '兰州',
  urumqi: '乌鲁木齐',
  hongkong: '香港',
  'hong kong': '香港',
  macau: '澳门',
  taipei: '台北',
  tokyo: '东京',
  osaka: '大阪',
  seoul: '首尔',
  singapore: '新加坡',
  london: '伦敦',
  paris: '巴黎',
  'new york': '纽约',
  'san francisco': '旧金山',
  'los angeles': '洛杉矶',
  seattle: '西雅图',
  sydney: '悉尼'
}

/** WMO weather code → 文案（中文 / 英文），够用即可 */
const WMO = {
  0: ['晴', 'Clear'],
  1: ['大致晴朗', 'Mostly clear'],
  2: ['多云', 'Partly cloudy'],
  3: ['阴', 'Overcast'],
  45: ['有雾', 'Fog'],
  48: ['雾凇', 'Rime fog'],
  51: ['小毛毛雨', 'Light drizzle'],
  53: ['毛毛雨', 'Drizzle'],
  55: ['浓毛毛雨', 'Dense drizzle'],
  56: ['冻毛毛雨', 'Freezing drizzle'],
  57: ['浓冻毛毛雨', 'Dense freezing drizzle'],
  61: ['小雨', 'Light rain'],
  63: ['中雨', 'Rain'],
  65: ['大雨', 'Heavy rain'],
  66: ['冻雨', 'Freezing rain'],
  67: ['强冻雨', 'Heavy freezing rain'],
  71: ['小雪', 'Light snow'],
  73: ['中雪', 'Snow'],
  75: ['大雪', 'Heavy snow'],
  77: ['雪粒', 'Snow grains'],
  80: ['阵雨', 'Rain showers'],
  81: ['较强阵雨', 'Moderate showers'],
  82: ['强阵雨', 'Violent showers'],
  85: ['阵雪', 'Snow showers'],
  86: ['强阵雪', 'Heavy snow showers'],
  95: ['雷阵雨', 'Thunderstorm'],
  96: ['雷阵雨伴冰雹', 'Thunderstorm with hail'],
  99: ['强雷阵雨伴冰雹', 'Severe thunderstorm with hail']
}

function wmoText(code) {
  const hit = WMO[Number(code)]
  return hit ? { text: hit[0], textEn: hit[1] } : { text: '未知', textEn: 'Unknown' }
}

/* ---------------- 外部接口的代理回退 ----------------
   天气 / 地理编码都在墙外，而宿主的 fetch 不会走 Windows 系统代理：
   代理软件开着、浏览器一切正常，插件却直连超时（"This operation was aborted"）。
   这里读系统代理（或 HTTPS_PROXY / HTTP_PROXY），先走代理，失败再直连。 */

let proxyCache = { at: 0, value: null }
/* 代理端口是否真的有人监听：决定这次走代理还是直连（不是按配置定死） */
let proxyHealth = { at: 0, url: '', alive: false }

function normalizeProxy(raw) {
  let s = String(raw || '').trim()
  if (!s) return null
  /* ProxyServer 可能是 "127.0.0.1:7897" 或 "http=127.0.0.1:7897;https=127.0.0.1:7897" */
  const perProto = /(?:^|;)\s*https=([^;]+)/i.exec(s) || /(?:^|;)\s*http=([^;]+)/i.exec(s)
  if (perProto) s = perProto[1].trim()
  if (!/^[a-z]+:\/\//i.test(s)) s = 'http://' + s
  try {
    const u = new URL(s)
    if (!u.hostname) return null
    const port = Number(u.port || 80)
    const auth = u.username
      ? Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password || '')).toString('base64')
      : null
    return { url: 'http://' + u.hostname + ':' + port, host: u.hostname, port, auth }
  } catch {
    return null
  }
}

function systemProxy() {
  const now = Date.now()
  if (now - proxyCache.at < 15000) return proxyCache.value
  let raw = ''
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const v = process.env[key]
    if (v && v.trim()) {
      raw = v.trim()
      break
    }
  }
  if (!raw && process.platform === 'win32') {
    try {
      const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      const en = execFileSync('reg', ['query', regKey, '/v', 'ProxyEnable'], { encoding: 'utf8' })
      if (/ProxyEnable\s+REG_DWORD\s+0x1(?:\s|$)/i.test(en)) {
        const srv = execFileSync('reg', ['query', regKey, '/v', 'ProxyServer'], { encoding: 'utf8' })
        const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(srv)
        if (m) raw = m[1].trim()
      }
    } catch {}
  }
  const value = raw ? normalizeProxy(raw) : null
  proxyCache = { at: now, value }
  return value
}

/** 快速探测代理端口（默认 600ms）：代理软件没开时直接走直连，别等超时 */
function proxyReachable(proxy, timeoutMs) {
  const now = Date.now()
  if (proxyHealth.url === proxy.url && now - proxyHealth.at < 20000) return Promise.resolve(proxyHealth.alive)
  const wait = Number(timeoutMs) > 0 ? Number(timeoutMs) : 600
  return new Promise((resolve) => {
    let sock
    try {
      sock = net.connect({ host: proxy.host, port: proxy.port })
    } catch {
      resolve(false)
      return
    }
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      proxyHealth = { at: Date.now(), url: proxy.url, alive: ok }
      sock.removeAllListeners()
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(wait)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

/** 用一次 CONNECT 隧道把 https.Agent 接到本地 HTTP 代理上 */
function proxyAgent(proxy) {
  const agent = new https.Agent({ keepAlive: false })
  agent.createConnection = function (options, cb) {
    const host = options.host || options.hostname
    const port = Number(options.port) || 443
    const headers = { host: host + ':' + port }
    if (proxy.auth) headers['proxy-authorization'] = 'Basic ' + proxy.auth
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: host + ':' + port,
      headers,
      timeout: 8000
    })
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        cb(new Error('proxy-' + res.statusCode))
        return
      }
      cb(null, tls.connect({ socket, servername: host }))
    })
    req.once('timeout', () => req.destroy(new Error('proxy-timeout')))
    req.once('error', (err) => cb(err))
    req.end()
  }
  return agent
}

function httpsJson(url, agent, timeoutMs, depth) {
  const hops = Number(depth) || 0
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (err) {
      reject(err)
      return
    }
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        port: Number(u.port) || 443,
        path: u.pathname + u.search,
        agent,
        timeout: timeoutMs,
        headers: {
          accept: 'application/json',
          'user-agent': 'dsh-ds-whale',
          'accept-encoding': 'identity'
        }
      },
      (res) => {
        const code = res.statusCode || 0
        if (code >= 300 && code < 400 && res.headers.location && hops < 3) {
          res.resume()
          resolve(httpsJson(new URL(res.headers.location, url).href, agent, timeoutMs, hops + 1))
          return
        }
        if (code !== 200) {
          res.resume()
          reject(new Error('http-' + code))
          return
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            reject(new Error('bad-json'))
          }
        })
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

function httpsBuffer(url, agent, timeoutMs, depth) {
  const hops = Number(depth) || 0
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (err) {
      reject(err)
      return
    }
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        port: Number(u.port) || 443,
        path: u.pathname + u.search,
        agent,
        timeout: timeoutMs,
        headers: {
          accept: 'application/octet-stream',
          'user-agent': 'dsh-ds-whale',
          'accept-encoding': 'identity'
        }
      },
      (res) => {
        const code = res.statusCode || 0
        if (code >= 300 && code < 400 && res.headers.location && hops < 3) {
          res.resume()
          resolve(httpsBuffer(new URL(res.headers.location, url).href, agent, timeoutMs, hops + 1))
          return
        }
        if (code !== 200) {
          res.resume()
          fail(new Error('http-' + code))
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (c) => {
          total += c.length
          if (total > UPDATE_MAX_BYTES) {
            res.destroy()
            fail(new Error('too-large'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          resolve(Buffer.concat(chunks))
        })
        res.on('error', fail)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', fail)
    req.end()
  })
}

async function fetchJsonDirect(url, ms) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'dsh-ds-whale' },
      signal: ctrl ? ctrl.signal : undefined
    })
    if (!res.ok) throw new Error('http-' + res.status)
    return await res.json()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function fetchJsonShort(url, timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : FETCH_TIMEOUT_MS
  const proxy = systemProxy()
  /* 有代理配置但端口没人监听（忘了开代理 / 代理退出但系统设置还开着）：
     直接走直连，不浪费一次完整的超时 */
  const useProxy = proxy ? await proxyReachable(proxy, 600) : false
  let proxyError = null
  if (useProxy) {
    try {
      return await httpsJson(url, proxyAgent(proxy), ms, 0)
    } catch (err) {
      proxyError = err
    }
  }
  try {
    return await fetchJsonDirect(url, ms)
  } catch (err) {
    /* 代理和直连都失败时，把两边的失败原因都带上，方便排查 */
    if (proxyError) {
      throw new Error(String((err && err.message) || err) + '（代理也失败：' + String((proxyError && proxyError.message) || proxyError) + '）')
    }
    throw err
  }
}
/** 下载二进制更新包：有活代理先走代理，失败再直连 */
async function fetchBuffer(url, timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : FETCH_TIMEOUT_MS
  const proxy = systemProxy()
  const useProxy = proxy ? await proxyReachable(proxy, 600) : false
  let proxyError = null
  if (useProxy) {
    try {
      return await httpsBuffer(url, proxyAgent(proxy), ms, 0)
    } catch (err) {
      proxyError = err
    }
  }
  try {
    return await httpsBuffer(url, undefined, ms, 0)
  } catch (err) {
    if (proxyError) {
      throw new Error(String((err && err.message) || err) + '（代理也失败：' + String((proxyError && proxyError.message) || proxyError) + '）')
    }
    throw err
  }
}

/* ------------------------------------------------------------------ */
/* 定价表：CNY / 百万 tokens，[空闲价, 高峰价] */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Config Schema：让 DSH 设置页自动生成本插件的设置面板 */
/* ------------------------------------------------------------------ */

async function loadSchemaLib() {
  try {
    const mod = await import('@deepseek-ai/schemastery')
    if (mod && mod.default) return mod.default
  } catch {}

  const bases = []
  if (process.env.DSH_PROFILE_DIR) bases.push(process.env.DSH_PROFILE_DIR)
  const profilesRoot = path.join(dshHome(), 'profiles')
  try {
    for (const name of fs.readdirSync(profilesRoot)) bases.push(path.join(profilesRoot, name))
  } catch {}

  for (const base of bases) {
    const file = path.join(base, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')
    try {
      if (!fs.existsSync(file)) continue
      const mod = await import(pathToFileURL(file).href)
      if (mod && mod.default) return mod.default
    } catch {}
  }
  return undefined
}

const SCHEMA = await loadSchemaLib()

function buildConfig(z) {
  const live = (schema) => (typeof schema.volatile === 'function' ? schema.volatile() : schema)
  return z.object({
    nickname: live(
      z.string().default('').description('使用者昵称：播报会这样称呼你，留空不喊名字 / Nickname used in voice lines (empty = no name)')
    ),
    scale: live(z.number().min(0.6).max(2).step(0.01).default(1).description('挂件缩放 / Avatar scale')),
    miniFields: live(
      z
        .array(z.string())
        .default(['balance', 'today'])
        .description('常驻气泡参数，最多 3 个：balance / today / estimate / turn / peak · Bubble fields (max 3)')
    ),
    snap: live(
      z
        .boolean()
        .default(true)
        .description('靠近左/右边松手才吸附；其余位置自由摆放，可在空白处随手放 / Snap only when released near a side; otherwise stay where dropped')
    ),
    railScale: live(
      z
        .number()
        .min(0.6)
        .max(2)
        .step(0.05)
        .default(1)
        .description('收起后窄条的大小（1 = 默认；独立于形象大小）/ Collapsed strip scale (1 = default, independent of the avatar)')
    ),
    turnPop: live(z.boolean().default(true).description('每轮对话后弹消耗播报，需点「知道啦」关闭 / Turn cost announcer (dismiss manually)')),
    soundOn: live(z.boolean().default(true).description('音效总开关 / Sound master switch')),
    soundVolume: live(z.number().min(0).max(1).step(0.05).default(0.3).description('音效音量 / Sound volume')),
    soundGreet: live(z.boolean().default(true).description('打招呼音效（打开 DSH 时）/ Greeting sound')),
    soundTurn: live(z.boolean().default(true).description('每轮消耗播报音效 / Per-turn sound')),
    soundClick: live(z.boolean().default(true).description('点击音效 / Click sound')),
    soundWarn: live(z.boolean().default(true).description('余额预警音效 / Balance alert sound')),
    soundPeak: live(z.boolean().default(true).description('峰谷切换音效（高峰开始 / 空闲开始）/ Peak-window switch sound')),
    avatarAutoMatte: live(
      z.boolean().default(true).description('上传立绘时自动去掉白 / 浅色 / 纯色背景（复杂照片背景会保留）/ Auto-remove light or solid-colour backgrounds when uploading avatar art')
    ),
    avatarPad: live(
      z.number().min(0).max(0.25).step(0.01).default(0.05).description('立绘四周留白比例（0.05 = 5%） / Avatar padding around the character')
    ),
    dataDir: live(
      z
        .string()
        .default('')
        .description('数据目录：账本 / 立绘 / 音效放哪里。留空 = $DSH_HOME；修改后重启 DSH 生效，首次切换会从默认目录复制旧数据 / Data directory (empty = $DSH_HOME; restart DSH after changing)')
    ),
    warnBelow: live(z.number().min(0).default(5).description('余额预警线（跟随账号币种），0 = 关闭 / Balance alert line in your account currency (0 = off)')),
    dailyBudget: live(z.number().min(0).default(0).description('今日预算（跟随账号币种），0 = 关闭 / Daily budget in your account currency (0 = off)')),
    monthlyBudget: live(
      z.number().min(0).default(0).description('月度预算（跟随账号币种），0 = 关闭 / Monthly budget in your account currency (0 = off)')
    ),
    refreshMs: live(
      z.number().min(15000).max(3600000).step(1000).default(60000).description('余额自动刷新间隔（毫秒） / Balance refresh interval (ms)')
    ),
    showPeak: live(
      z
        .boolean()
        .default(true)
        .description('常显气泡里显示当前时段（高峰/空闲）、价格档与切换倒计时 / Show the current peak/off-peak window, price tier and switch countdown in the always-on bubble')
    ),
    peakNotify: live(
      z.boolean().default(true).description('高峰 / 空闲切换时弹一次气泡并响一声（关掉只保留倒计时）/ Notify when the peak/off-peak window switches')
    ),
    quietFrom: live(
      z.string().default('').description('夜间免打扰开始（HH:MM，本地时间；留空 = 关闭）/ Quiet hours start (HH:MM local, empty = off)')
    ),
    quietTo: live(
      z.string().default('').description('夜间免打扰结束（HH:MM，本地时间）/ Quiet hours end (HH:MM local)')
    ),
    notifyDesktop: live(
      z.boolean().default(false).description('余额 / 预算预警时发系统通知（需浏览器授权）/ Desktop notification for balance & budget alerts')
    ),
    noMotion: live(
      z.boolean().default(false).description('减少动效：关掉挂件/气泡的动画与过渡（晕动症友好）/ Reduce motion: turn off widget and bubble animations')
    ),
    priceJson: live(
      z
        .string()
        .default('')
        .description('自定义价表 JSON（两档 flash/pro + models 映射；留空 = 内置 DeepSeek 价）/ Custom price table JSON (flash/pro + models map; empty = built-in DeepSeek rates)')
    ),
    language: live(
      z
        .string()
        .default('auto')
        .description('界面语言：auto 跟随系统，zh 中文，en 英文 / UI language: auto | zh | en')
    ),
    theme: live(
      z
        .string()
        .default('auto')
        .description('界面主题：auto 跟随 DSH，light 浅色，dark 深色 / Theme: auto | light | dark')
    ),
    cacheInInput: live(
      z.boolean().default(false).description('inputTokens 是否含缓存命中（DeepSeek 不含，保持关闭） / inputTokens already includes cache hits')
    ),
    weatherCity: live(
      z.string().default('').description('天气城市（必填，例如 上海 / Tokyo；留空时天气会先提醒你填）/ Weather city (required, e.g. Shanghai)')
    ),
    greetOnStart: live(
      z.boolean().default(true).description('每次打开 DSH 按昵称打招呼 / Greet by nickname when DSH opens')
    ),
    clickCooldownMs: live(
      z
        .number()
        .min(2000)
        .max(120000)
        .step(1000)
        .default(6000)
        .description('点鲸鱼刷新的最小间隔（毫秒，防连点刷爆）/ Minimum interval between click refreshes (ms)')
    )
  })
}

export const Config = SCHEMA ? buildConfig(SCHEMA) : undefined

/** 诊断：设置页能不能投影本插件的表单，取决于 schema 里有没有 meta.volatile */
function schemaDiagnostics() {
  if (!SCHEMA) return { present: false }
  try {
    const probe = SCHEMA.string().default('x')
    const schema = buildConfig(SCHEMA)
    const dict = (schema && schema.dict) || {}
    const flags = {}
    for (const key of Object.keys(dict)) flags[key] = !!(dict[key] && dict[key].meta && dict[key].meta.volatile)
    return {
      present: true,
      volatileFn: typeof probe.volatile === 'function',
      fields: Object.keys(dict),
      flags
    }
  } catch (err) {
    return { present: true, error: String((err && err.message) || err) }
  }
}

/** 诊断：设置投影为什么没带上本插件（看 entry id / fiber 状态 / runtime.Config） */
function configEntryDiagnostics(ctx) {
  try {
    const settings = svc(ctx, 'settings')
    const editor = settings && settings.ownerContext && settings.ownerContext.configEditor
    if (!editor || typeof editor.configuration !== 'function') return { error: 'no-editor' }
    const rows = editor.configuration()
    const pick = (row) => {
      const entry = row && row.entry
      const o = (entry && entry.options) || {}
      return {
        id: o.id == null ? null : String(o.id),
        patchId: o.patchId == null ? null : String(o.patchId),
        name: o.name == null ? null : String(o.name),
        fiberState: entry && entry.fiber ? entry.fiber.state : null,
        hasRuntime: !!(entry && entry.fiber && entry.fiber.runtime),
        hasConfig: !!(entry && entry.fiber && entry.fiber.runtime && entry.fiber.runtime.Config),
        hasToJSON: !!(entry && entry.fiber && entry.fiber.runtime && entry.fiber.runtime.Config && 'toJSON' in entry.fiber.runtime.Config)
      }
    }
    const all = rows.map(pick)
    let names = null
    try {
      const list = settings.describe({ redactSecrets: false })
      names = list.map((d) => String(d.ns))
    } catch (err) {
      names = ['error:' + String((err && err.message) || err)]
    }
    return {
      total: all.length,
      describeCount: names ? names.length : null,
      describeHasWhale: names ? names.some((n) => n.includes('whale')) : null,
      mine: all.filter((r) => /whale/.test(String(r.id) + String(r.name)))
    }
  } catch (err) {
    return { error: String((err && err.message) || err) }
  }
}

/** 设置页里的字段名 -> 运行时 settings 的字段名 */
const CONFIG_KEYS = [
  'scale',
  'refreshMs',
  'warnBelow',
  'dailyBudget',
  'monthlyBudget',
  'turnPop',
  'soundOn',
  'soundVolume',
  'soundGreet',
  'soundTurn',
  'soundClick',
  'soundWarn',
  'soundPeak',
  'avatarAutoMatte',
  'avatarPad',
  'dataDir',
  'snap',
  'railScale',
  'showPeak',
  'peakNotify',
  'quietFrom',
  'quietTo',
  'notifyDesktop',
  'noMotion',
  'priceJson',
  'cacheInInput',
  'miniFields',
  'nickname',
  'language',
  'theme',
  'weatherCity',
  'greetOnStart',
  'clickCooldownMs'
]

/** 把 DSH 设置页写入的 Config 合并进运行时 settings（只认明确给出的字段） */
function pickConfig(config) {
  if (!config || typeof config !== 'object') return {}
  const patch = {}
  for (const key of CONFIG_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(config, key)) continue
    if (config[key] === undefined) continue
    patch[key] = config[key]
  }
  return cleanupSettings(patch)
}

/**
 * 读「使用者亲手写进设置页」的那一层配置。
 *
 * 不能用 apply(ctx, config) 里的 config：cordis 会把整份 schema 强制归一化后传进来
 * （没填的字段被压成 min / true / []），照它写会把用户设置冲掉。
 * settings.describe() 的 descriptor.user 才是用户真正填过的字段。
 */
function readAuthoredSettings(ctx) {
  try {
    const settings = svc(ctx, 'settings')
    if (!settings || typeof settings.describe !== 'function') return { names: ['no-service'] }
    const list = settings.describe({ redactSecrets: false })
    if (!Array.isArray(list)) return { names: ['describe-not-array'] }
    const names = list.map((d) => (d && d.ns != null ? String(d.ns) : '?'))
    let found = null
    for (const d of list) {
      const ns = d && d.ns != null ? String(d.ns) : ''
      if (ns === PKG || ns === `include:${PKG}` || ns.endsWith(`/${PKG}`) || ns.endsWith(`:${PKG}`)) found = d
    }
    if (!found) return { names }
    return {
      names,
      authored: pickConfig(found.user),
      effective: pickConfig(found.value),
      revision: found.revision
    }
  } catch (err) {
    return { names: ['error:' + String((err && err.message) || err)] }
  }
}

/** 把设置页里的值同步进运行时（节流，20s 一次；/state 也会触发） */
function syncAuthoredSettings(ctx, store, force) {
  const now = Date.now()
  if (!force && store.state.configSyncedAt && now - store.state.configSyncedAt < 15000) return false
  store.state.configSyncedAt = now
  const read = readAuthoredSettings(ctx)
  if (!read) return false
  store.state.configProbe = read.names || null
  const source = Object.keys(read.authored || {}).length ? read.authored : {}
  store.state.configUser = read.authored
  if (!Object.keys(source).length) return false
  const merged = Object.assign({}, store.state.settings, source)
  const changed = JSON.stringify(merged) !== JSON.stringify(store.state.settings)
  if (!changed) return false
  store.state.settings = merged
  applyPriceTable(merged.priceJson)
  store.schedule()
  return true
}

/**
 * 设置写进 profile（settings.update）走一条串行队列。
 *
 * DSH 的 atomic-write 用 `package.json.lock` 做互斥；两个请求同时进来会互等，
 * 极端情况下会在本进程里留下一个「没人再释放」的僵尸锁，之后所有设置写入都
 * 超时失败（错误里带着锁路径，内容是本机 PID）。这里做两件事：
 *   1. 所有 settings.update 串行，避免自己跟自己抢锁；
 *   2. 超时后发现是本进程留下、且已经放了 20 秒以上的锁，清掉再重试一次。
 */
let settingsWriteChain = Promise.resolve()

function enqueueSettingsWrite(task) {
  const run = settingsWriteChain.then(task, task)
  settingsWriteChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** 从 atomic-write 的报错里抠出锁文件路径 */
function writerLockFromError(err) {
  const text = String((err && err.message) || err)
  const m = /timed out waiting for the writer lock at (.+?\.lock)/i.exec(text)
  return m ? m[1].trim() : ''
}

/** 只清「本进程写下、并且放了 20 秒以上」的僵尸锁；别人的锁不动 */
function clearLeakedWriterLock(err) {
  const file = writerLockFromError(err)
  if (!file) return false
  try {
    const st = fs.statSync(file)
    if (Date.now() - st.mtimeMs < 20000) return false
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    if (pid !== process.pid) return false
    fs.unlinkSync(file)
    return true
  } catch {
    return false
  }
}

/** 写 profile：失败不抛，返回 { ok, error }；遇到僵尸锁清一次再试 */
async function writeProfileSettings(settings, authored) {
  const attempt = () => enqueueSettingsWrite(() => settings.update(PKG, authored))
  try {
    await attempt()
    return { ok: true }
  } catch (first) {
    const error = String((first && first.message) || first)
    if (clearLeakedWriterLock(first)) {
      try {
        await attempt()
        return { ok: true, healed: true }
      } catch (second) {
        return { ok: false, error: String((second && second.message) || second) }
      }
    }
    return { ok: false, error }
  }
}

const PRICING = {
  flash: { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
  pro: { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] }
}

/** 生效价表：默认 = PRICING；用户填了 priceJson 就整体替换 */
let PRICE = PRICING
/** 用户自定义「模型名子串 → 档位」，子串长的优先 */
let MODEL_TIERS = []
let priceTableState = { ok: true, error: null, custom: false, models: [] }

function pricePair(v, fallback) {
  if (!Array.isArray(v) || v.length !== 2) return fallback
  const a = Number(v[0])
  const b = Number(v[1])
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return fallback
  return [a, b]
}

/**
 * 解析自定义价表。形如：
 * {"flash":{"hit":[0.02,0.04],"miss":[1,2],"out":[4,8]},
 *  "pro":{"hit":[0.15,0.3],"miss":[4.5,9],"out":[13.5,27]},
 *  "models":{"qwen-max":"pro","gpt-5":"flash"}}
 * 坏了不生效：返回 ok:false，PRICE 保持默认。
 */
function parsePriceTable(input) {
  let cfg = input
  if (typeof input === 'string') {
    if (!input.trim()) return { ok: true, error: null, table: PRICING, models: [], custom: false }
    try {
      cfg = JSON.parse(input)
    } catch {
      return { ok: false, error: 'bad-json', table: PRICING, models: [], custom: false }
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, error: 'bad-shape', table: PRICING, models: [], custom: false }
  }
  const table = {}
  for (const tier of ['flash', 'pro']) {
    const src = cfg[tier] && typeof cfg[tier] === 'object' ? cfg[tier] : {}
    table[tier] = {
      hit: pricePair(src.hit, PRICING[tier].hit),
      miss: pricePair(src.miss, PRICING[tier].miss),
      out: pricePair(src.out, PRICING[tier].out)
    }
  }
  const models = []
  if (cfg.models && typeof cfg.models === 'object') {
    for (const key of Object.keys(cfg.models)) {
      const tier = String(cfg.models[key] || '').toLowerCase()
      if (tier !== 'flash' && tier !== 'pro') continue
      const k = String(key || '').trim().toLowerCase()
      if (k) models.push({ key: k, tier })
    }
    models.sort((a, b) => b.key.length - a.key.length)
  }
  return { ok: true, error: null, table, models, custom: !!(cfg.flash || cfg.pro || models.length) }
}

function applyPriceTable(input) {
  const parsed = parsePriceTable(input)
  PRICE = parsed.ok ? parsed.table : PRICING
  MODEL_TIERS = parsed.ok ? parsed.models : []
  priceTableState = {
    ok: parsed.ok,
    error: parsed.error || null,
    custom: !!parsed.custom,
    models: MODEL_TIERS.map((m) => m.key + '→' + m.tier)
  }
  return priceTableState
}

/** 只认 DeepSeek 模型名或用户自定义模型；其他厂商按 flash 估算并打 assumed */
function isKnownPricingModel(model) {
  const m = String(model || '').toLowerCase()
  if (!m) return false
  for (const row of MODEL_TIERS) if (m.indexOf(row.key) >= 0) return true
  return m.indexOf('deepseek') >= 0
}

function priceTier(model) {
  const m = String(model || '').toLowerCase()
  for (const row of MODEL_TIERS) if (m.indexOf(row.key) >= 0) return row.tier
  if (m.includes('pro') || m.includes('reasoner') || m.includes('r1')) return 'pro'
  return 'flash'
}

/* ------------------------------------------------------------------ */
/* 峰谷（北京时间 UTC+8，无夏令时，可以直接平移后取 UTC 分量） */
/* ------------------------------------------------------------------ */

const SHIFT = 8 * 3600 * 1000

function bjParts(ts) {
  const d = new Date((ts == null ? Date.now() : ts) + SHIFT)
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay() // 0=周日 … 6=周六
  }
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

/** 北京时间的日期键 YYYY-MM-DD */
function dayKey(ts) {
  const p = bjParts(ts)
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
}

/** 北京时间当天 00:00 对应的 epoch ms */
function dayStart(ts) {
  const p = bjParts(ts)
  return Date.UTC(p.year, p.month - 1, p.day) - SHIFT
}

function isWeekend(ts) {
  const w = bjParts(ts).weekday
  return w === 0 || w === 6
}

function isPeakAt(ts) {
  if (isWeekend(ts)) return false
  const h = bjParts(ts).hour
  return (h >= 9 && h < 12) || (h >= 14 && h < 18)
}

/** 下一次峰谷切换的时间戳（用于倒计时） */
function nextSwitch(ts) {
  const base = ts == null ? Date.now() : ts
  const p = bjParts(base)
  const startOfDay = dayStart(base)
  const HOUR = 3600 * 1000
  const at = (h) => startOfDay + h * HOUR
  if (isWeekend(base)) {
    // 谷价 → 下一个工作日 9:00
    let addDays = 1
    let probe = startOfDay + 24 * HOUR
    while (isWeekend(probe)) {
      addDays += 1
      probe = startOfDay + addDays * 24 * HOUR
    }
    return probe + 9 * HOUR
  }
  const h = p.hour
  if (h < 9) return at(9)
  if (h < 12) return at(12)
  if (h < 14) return at(14)
  if (h < 18) return at(18)
  // 18:00 之后 → 次日规则
  let addDays = 1
  let probe = startOfDay + addDays * 24 * HOUR
  while (isWeekend(probe)) {
    addDays += 1
    probe = startOfDay + addDays * 24 * HOUR
  }
  return probe + 9 * HOUR
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const num = (v) => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}
const round8 = (n) => Math.round(n * 1e8) / 1e8
const clampNum = (v, min, max, fallback) => {
  const n = num(v)
  if (!Number.isFinite(n)) return fallback
  if (n < min) return min
  if (n > max) return max
  return n
}

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/* 数据根目录：默认 $DSH_HOME，可在设置里改到别的盘；改完重启 DSH 生效。
   所有运行期数据（账本 / 立绘 / 音效 / pending）都从 dataHome() 取，不能再直接拼 dshHome()。 */
let dataRoot = ''

function dataHome() {
  return dataRoot || dshHome()
}

function setDataHome(dir) {
  dataRoot = dir ? path.resolve(dir) : ''
}

/** 打开系统目录选择框；用户取消返回空串。Windows 用 PowerShell，macOS 用 osascript，Linux 用 zenity。 */
function pickDirectory() {
  return new Promise((resolve) => {
    const finish = (value) => resolve(String(value || '').replace(/[\r\n]+$/g, '').trim())
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$d.Description = '选择小鲸鱼数据目录'",
        '$d.ShowNewFolderButton = $true',
        'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }'
      ].join('; ')
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', script],
        { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 64 },
        (err, stdout) => finish(err ? '' : stdout)
      )
      return
    }
    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择小鲸鱼数据目录")'],
        { timeout: 120000, maxBuffer: 1024 * 64 },
        (err, stdout) => finish(err ? '' : stdout)
      )
      return
    }
    execFile(
      'zenity',
      ['--file-selection', '--directory', '--title=选择小鲸鱼数据目录'],
      { timeout: 120000, maxBuffer: 1024 * 64 },
      (err, stdout) => finish(err ? '' : stdout)
    )
  })
}

/** 把用户填的目录解析成绝对路径；空 / 非法 / 不是绝对路径 → 回默认目录 */
function resolveDataHome(ctx, config) {
  let raw = ''
  try {
    const read = readAuthoredSettings(ctx)
    raw = (read && read.authored && read.authored.dataDir) || (read && read.effective && read.effective.dataDir) || ''
  } catch {}
  if (!raw && config && typeof config.dataDir === 'string') raw = config.dataDir
  let text = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!text) return dshHome()
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) text = path.join(os.homedir(), text.slice(1))
  try {
    if (!path.isAbsolute(text)) return dshHome()
    const dir = path.normalize(text)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return dshHome()
  }
}

/** 首次切到新目录时，把默认目录里的账本 / 立绘 / 音效复制过去；从不覆盖目标已有文件 */
function migrateDataHome(from, to) {
  try {
    const src = path.resolve(from)
    const dst = path.resolve(to)
    if (src === dst) return { copied: [] }
    fs.mkdirSync(dst, { recursive: true })
    const copied = []
    for (const name of [DATA_FILE_NAME, AVATAR_DIR_NAME, SOUND_DIR_NAME, PENDING_DIR_NAME]) {
      const s = path.join(src, name)
      const d = path.join(dst, name)
      try {
        if (!fs.existsSync(d) && fs.existsSync(s)) {
          fs.cpSync(s, d, { recursive: true, force: false, errorOnExist: false })
          copied.push(name)
        }
      } catch {}
    }
    return { copied }
  } catch {
    return { copied: [] }
  }
}

function svc(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const v = ctx.get(name)
      if (v) return v
    }
  } catch {}
  try {
    const v = ctx ? ctx[name] : undefined
    if (v) return v
  } catch {}
  return undefined
}

function assetsDir() {
  try {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets')
  } catch {
    return ''
  }
}

const assetCache = new Map()

/**
 * 读资源并带「文件签名」缓存：key 里含 mtime+size，换图后无需重载宿主即可生效。
 * 返回 { buf, etag } 或 null。
 */
function readAsset(name, options) {
  /* 用户覆盖目录优先：想换立绘就把同名图丢进 ~/.dsh/dsh-ds-whale-assets/，
     dsh plugin update 覆盖包内 assets 时也不会把你的图冲掉。
     packageOnly = 默认形象专用：只看包内 assets，绝不读用户覆盖图——
     否则「恢复默认」后同一个 URL 还可能在浏览器缓存里留着旧的自定义图。 */
  const packageOnly = !!(options && options.packageOnly)
  const cacheKey = (packageOnly ? 'pkg:' : 'user:') + name
  const candidates = packageOnly ? [path.join(assetsDir(), name)] : [path.join(avatarDir(), name), path.join(assetsDir(), name)]
  for (const file of candidates) {
    try {
      const st = fs.statSync(file)
      const sig = `${file}:${Math.round(st.mtimeMs)}:${st.size}`
      const hit = assetCache.get(cacheKey)
      if (hit && hit.sig === sig) return hit
      const buf = fs.readFileSync(file)
      const entry = { sig, buf, etag: '"' + Math.round(st.mtimeMs).toString(36) + '-' + st.size.toString(36) + '"' }
      assetCache.set(cacheKey, entry)
      return entry
    } catch {}
  }
  assetCache.set(cacheKey, null)
  return null
}

/**
 * 128 缩略图找不到时退回同名大图（浏览器自己缩）。
 * 换立绘只丢一套 512 图进来时，设置页那点头像也不会裂。
 */
function nextAsset(moodFile, size, options) {
  if (size !== 128) return null
  return readAsset(moodFile || 'whale.png', options)
}

/* ------------------------------------------------------------------ */
/* 自定义音效：上传 -> 存盘 -> /sound 路由发给浏览器                          */
/* ------------------------------------------------------------------ */

function soundDir() {
  return path.join(dataHome(), SOUND_DIR_NAME)
}

function soundFile(scene) {
  return path.join(soundDir(), scene)
}

/** 文件签名：mtime+size，换文件后 rev 一定变，浏览器缓存自然失效 */
function soundRevOf(st) {
  return Math.round(st.mtimeMs).toString(36) + '-' + st.size.toString(36)
}

/**
 * 按文件头认音频类型：只信字节，不信上传时自报的 mime。
 * 认不出来返回 null（上传入口据此拒掉「改了扩展名的文件」）。
 */
function detectSoundMime(buf) {
  try {
    const head = buf.slice(0, 12)
    const tag = (from, to) => head.slice(from, to).toString('latin1')
    if (head.length >= 12 && tag(0, 4) === 'RIFF' && tag(8, 12) === 'WAVE') return 'audio/wav'
    if (tag(0, 4) === 'OggS') return 'audio/ogg'
    if (tag(0, 4) === 'fLaC') return 'audio/flac'
    if (tag(0, 3) === 'ID3') return 'audio/mpeg'
    if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'audio/mpeg'
    if (tag(4, 8) === 'ftyp') return 'audio/mp4'
  } catch {}
  return null
}

function sniffSoundMime(buf, fallback) {
  const detected = detectSoundMime(buf)
  if (detected) return detected
  return typeof fallback === 'string' && /^audio\/[a-z0-9.+-]+$/i.test(fallback) ? fallback : 'audio/wav'
}

/** 对外暴露的音效元数据（客户端用它拼 URL、显示文件名和大小） */
function soundPayload(store) {
  const out = {}
  const meta = (store && store.state && store.state.sounds) || {}
  for (const scene of SOUND_SCENES) {
    const m = meta[scene]
    if (!m) continue
    out[scene] = {
      name: String(m.name || '').slice(0, 80),
      mime: String(m.mime || 'audio/wav').slice(0, 40),
      size: Math.max(0, Math.round(num(m.size))),
      at: num(m.at) || null,
      rev: String(m.rev || '').slice(0, 24)
    }
  }
  return out
}

/**
 * 磁盘与存档对账：文件才是真相。
 *   - 有文件没元数据（手放进去 / 存档丢了）：补一条；
 *   - 有元数据没文件：删掉这条，客户端回落到默认提示音。
 * 只在加载存档时跑，单文件上限 1MB，读起来很便宜。
 */
function syncSoundMeta(meta) {
  if (!meta || typeof meta !== 'object') return meta
  for (const scene of SOUND_SCENES) {
    const file = soundFile(scene)
    let st = null
    try {
      st = fs.statSync(file)
    } catch {}
    if (!st || !st.isFile() || !st.size) {
      delete meta[scene]
      continue
    }
    const rev = soundRevOf(st)
    const cur = meta[scene]
    if (cur && cur.rev === rev && Number(cur.size) === st.size) continue
    let mime = cur && cur.mime
    try {
      mime = sniffSoundMime(fs.readFileSync(file), mime)
    } catch {
      mime = 'audio/wav'
    }
    meta[scene] = {
      name: (cur && cur.name) || scene,
      mime,
      size: st.size,
      at: Math.round(st.mtimeMs),
      rev
    }
  }
  return meta
}

/** 落盘一个音效文件（先写临时文件再改名，避免半截文件被读到） */
function writeSoundFile(scene, buf) {
  fs.mkdirSync(soundDir(), { recursive: true })
  const file = soundFile(scene)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, file)
  const st = fs.statSync(file)
  return { mime: sniffSoundMime(buf), size: st.size, at: Math.round(st.mtimeMs), rev: soundRevOf(st) }
}

/** 删掉自定义音效，回到默认提示音 */
function removeSoundFile(scene) {
  try {
    fs.unlinkSync(soundFile(scene))
  } catch {}
}

/* ------------------------------------------------------------------ */
/* 自定义立绘：浏览器端已去白底 / 裁切 / 缩放，宿主只校验 PNG 再落盘      */
/* ------------------------------------------------------------------ */

function avatarDir() {
  return path.join(dataHome(), AVATAR_DIR_NAME)
}

/** 状态 -> 文件名前缀（calm 沿用 whale，其余 whale-<mood>） */
function avatarBase(mood) {
  if (mood === 'calm') return 'whale'
  const file = MOOD_FILES[mood]
  return file ? file.replace(/\.png$/, '') : ''
}

/** 某个状态要维护的文件：512 / 128（calm 另有 64） */
function avatarFileNames(mood) {
  const base = avatarBase(mood)
  if (!base) return []
  const names = [base + '.png', base + '-128.png']
  if (mood === 'calm') names.push(base + '-64.png')
  return names
}

/** 只认 PNG（文件签名 + IHDR 宽高）：客户端送来的是画布导出的 PNG，不用引解码库 */
function pngSizeOf(buf) {
  if (!buf || buf.length < 33) return null
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return null
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function decodePngBase64(value) {
  let data = typeof value === 'string' ? value : ''
  const comma = data.indexOf('base64,')
  if (comma >= 0) data = data.slice(comma + 7)
  if (!data) return null
  try {
    const buf = Buffer.from(data, 'base64')
    return buf.length ? buf : null
  } catch {
    return null
  }
}

/** 先写临时文件再改名：避免 /avatar.png 读到半张图 */
function writeAvatarFile(name, buf) {
  fs.mkdirSync(avatarDir(), { recursive: true })
  const file = path.join(avatarDir(), name)
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, file)
  return file
}

function removeAvatarFiles(mood) {
  for (const name of avatarFileNames(mood)) {
    try {
      fs.unlinkSync(path.join(avatarDir(), name))
    } catch {}
  }
}

/**
 * 对外暴露的立绘元数据：以磁盘为准（手动丢进目录的图也算数），
 * 名字 / 时间从存档补；rev 变了客户端就换 URL，绕开浏览器图片缓存。
 */
function avatarPayload(store) {
  const out = {}
  const meta = (store && store.state && store.state.avatars) || {}
  for (const mood of AVATAR_MOODS) {
    const names = avatarFileNames(mood)
    if (!names.length) continue
    const file = path.join(avatarDir(), names[0])
    let st = null
    try {
      st = fs.statSync(file)
    } catch {}
    if (!st || !st.isFile() || !st.size) continue
    const cur = meta[mood] || null
    out[mood] = {
      name: String((cur && cur.name) || names[0]).slice(0, 80),
      size: st.size,
      at: Math.round(st.mtimeMs),
      rev: Math.round(st.mtimeMs).toString(36) + '-' + st.size.toString(36)
    }
  }
  return out
}

/**
 * 按 /avatar.png 的老口径取一张立绘：v 是默认值（d1/0/5/6）时只看包内 assets；
 * 带 rev 时优先读用户上传目录，再回退包内。桌面挂件的小服务复用同一套资源。
 */
function avatarAssetFor(mood, size, v) {
  const packageOnly = v === '0' || v === 'd1' || v === '5' || v === '6'
  const moodFile = MOOD_FILES[mood] || null
  const name = moodFile
    ? size === 128
      ? moodFile.replace(/\.png$/, '-128.png')
      : moodFile
    : size === 128
      ? 'whale-128.png'
      : 'whale.png'
  return readAsset(name, { packageOnly }) || nextAsset(moodFile, size, { packageOnly })
}


function writeJson(res, status, body) {
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer'
    })
    res.end(JSON.stringify(body))
  } catch {}
}

async function readJsonBody(req, maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_BODY
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) return undefined
      chunks.push(chunk)
    }
  } catch {
    return undefined
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '::'
}

function isLoopbackSocket(req) {
  const ra = String((req.socket && req.socket.remoteAddress) || '')
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1'
}

/**
 * 请求栅栏：跨站请求直接拒；带 Origin 时必须同源；写操作必须是回环源（防止本机数据被改）
 */
function guard(req, res, opts) {
  const needWrite = !!(opts && opts.write)
  const hostHeader = String(req.headers.host || '')
  if (!hostHeader) {
    writeJson(res, 403, { ok: false, error: 'missing-host' })
    return false
  }
  let hostname = ''
  try {
    hostname = new URL('http://' + hostHeader).hostname
  } catch {
    writeJson(res, 403, { ok: false, error: 'bad-host' })
    return false
  }
  if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') {
    writeJson(res, 403, { ok: false, error: 'cross-site' })
    return false
  }
  const origin = req.headers.origin
  if (origin) {
    let originHost = ''
    try {
      originHost = new URL(String(origin)).host
    } catch {
      writeJson(res, 403, { ok: false, error: 'bad-origin' })
      return false
    }
    if (originHost !== hostHeader) {
      writeJson(res, 403, { ok: false, error: 'origin-mismatch' })
      return false
    }
  }
  if (isLoopbackHost(hostname)) {
    if (!isLoopbackSocket(req)) {
      writeJson(res, 403, { ok: false, error: 'not-loopback' })
      return false
    }
  } else if (needWrite) {
    writeJson(res, 403, { ok: false, error: 'write-requires-loopback' })
    return false
  }
  return true
}

/* ------------------------------------------------------------------ */
/* 状态存储 */
/* ------------------------------------------------------------------ */

function defaultSettings() {
  return {
    /** 挂件缩放 / Avatar scale 0.6 ~ 2 */
    scale: 1,
    /** 余额自动刷新间隔（秒） */
    refreshMs: 60000,
    /** 余额低于多少元时预警，0 = 关闭 */
    warnBelow: 5,
    /** 今日预算（元），0 = 关闭 / Daily budget in CNY (0 = off) */
    dailyBudget: 0,
    /** 月度预算（元），0 = 关闭 / Monthly budget in CNY (0 = off) */
    monthlyBudget: 0,
    /** 每轮对话结束后弹泡泡 */
    turnPop: true,
    /** 泡泡自动关闭秒数，0 = 不自动关 */
    /** 音效音量 */
    soundOn: true,
    soundVolume: 0.3,
    /** 五类事件的音效开关（总开关关掉时全部静音） */
    soundGreet: true,
    soundTurn: true,
    soundClick: true,
    soundWarn: true,
    soundPeak: true,
    /** 上传立绘时自动去掉浅色 / 纯色背景 */
    avatarAutoMatte: true,
    /** 立绘四周留白比例（0.05 = 5%） */
    avatarPad: 0.05,
    /** 数据目录（空 = $DSH_HOME；重启后生效） */
    dataDir: '',
    /** 拖拽后吸附到最近的窗口边 */
    snap: true,
    /** 收起后窄条大小（1 = 默认；独立于形象大小） */
    railScale: 1,
    /** 显示峰谷状态与倒计时 */
    showPeak: true,
    /** 高峰 / 空闲切换时提醒一次（气泡 + 音效） */
    peakNotify: true,
    /** 夜间免打扰区间（HH:MM，本地时间；任一为空 = 关闭） */
    quietFrom: '',
    quietTo: '',
    /** 余额 / 预算预警时发系统通知 */
    notifyDesktop: false,
    /** 减少动效 */
    noMotion: false,
    /** 自定义价表 JSON（空 = 内置） */
    priceJson: '',
    /** 上报的 inputTokens 是否已经包含 cacheReadTokens（DeepSeek 不含，默认 false） */
    cacheInInput: false,
    /** 头像旁边常驻气泡显示哪些参数（最多 3 个） */
    miniFields: ['balance', 'today'],
    /** 使用者昵称（留空则用「你」） */
    nickname: '',
    /** 界面语言：auto = 跟随系统区域，zh / en 为强制 */
    language: 'auto',
    /** 界面主题：auto 跟随 DSH，light / dark 强制覆盖 */
    theme: 'auto',
    /** 天气城市，留空 = 按出口 IP 自动定位 */
    weatherCity: '',
    /** 每次打开 DSH 是否按昵称打招呼 */
    greetOnStart: true,
    /** 桌面挂件模式：true 时鲸鱼在独立桌面窗口，Harness 里暂时隐藏 */
    desktopMode: false,
    /** 点鲸鱼刷新的最小间隔（毫秒），防连点 */
    clickCooldownMs: 6000
  }
}

function defaultDay() {
  return {
    /** 余额观测口径的消费（元） */
    spent: 0,
    /** 观测口径的充值（元） */
    topup: 0,
    /** 余额上跳的部分，记为「待核对余额调整」 */
    pendingAdjust: 0,
    /** 本机 usage 估算消费（元） */
    estimate: 0,
    /** 当日第一笔观测前的官网余额（对账基准） */
    base: null,
    /** estimate - spent 的偏差，用于自查价格表是否与官网一致 */
    drift: 0,
    entries: []
  }
}

/** 备份文件名：<file>.bak-YYYY-MM-DD */
function backupFileOf(file, key) {
  return file + BACKUP_MARK + key
}

/** 由新到旧列出现有备份 */
function listBackups(file) {
  const dir = path.dirname(file)
  const prefix = path.basename(file) + BACKUP_MARK
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.indexOf(prefix) === 0)
      .sort()
      .reverse()
      .map((name) => {
        const full = path.join(dir, name)
        let bytes = 0
        let mtime = 0
        try {
          const info = fs.statSync(full)
          bytes = info.size
          mtime = info.mtimeMs
        } catch {}
        return { name, path: full, bytes, mtime }
      })
  } catch {
    return []
  }
}

/** 每天留一份备份；坏档不备份；顺手裁到 BACKUP_KEEP 份 */
function rotateBackup(file) {
  try {
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file, 'utf8')
    if (!raw || !raw.trim()) return null
    try {
      JSON.parse(raw)
    } catch {
      return null
    }
    const target = backupFileOf(file, dayKey(Date.now()))
    if (!fs.existsSync(target)) fs.copyFileSync(file, target)
    const list = listBackups(file)
    for (const old of list.slice(BACKUP_KEEP)) {
      try {
        fs.unlinkSync(old.path)
      } catch {}
    }
    return target
  } catch {
    return null
  }
}

function createStore(file) {
  const state = {
    v: 1,
    settings: defaultSettings(),
    /** 自定义音效元数据：scene -> { name, mime, size, at, rev }，文件本体在 $DSH_HOME/dsh-ds-whale-sounds/ */
    sounds: {},
    /** 自定义立绘的显示名：mood -> { name, at }，文件本体在 $DSH_HOME/dsh-ds-whale-assets/ */
    avatars: {},
    balance: null,
    balanceFetchedAt: 0,
    balanceError: null,
    obs: null,
    days: {},
    lastTurn: null,
    /** 会话级累计：sessionId -> { cost, turns, hit, input, out, model, firstAt, lastAt } */
    sessions: {},
    /** 进行中的轮次（未等到 turn/end 的半截账）：key -> 累计，节流落盘，启动时补记 */
    pendingTurns: {},
    /** 桌面挂件的窗口位置（屏幕坐标，Electron 的 DIP；关闭后下次放桌面仍回到这里） */
    desktopPos: null
  }

  let timer = null
  let writing = null
  /** 上次读档结果（坏档 / 从备份恢复），给面板显示 */
  let dataHealth = null
  /** 当天备份只做一次 */
  let lastBackupKey = ''

  function load() {
    let raw = ''
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch {
      raw = ''
    }
    let parsed = null
    let lastLoadError = null
    let restoredFrom = null
    if (raw && raw.trim()) {
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        /* 坏档不静默清零：先把原文件隔离，再回退最近一份能解析的备份 */
        lastLoadError = String((err && err.message) || err)
        try {
          fs.copyFileSync(file, file + '.corrupt-' + Date.now())
        } catch {}
        for (const bak of listBackups(file)) {
          try {
            const candidate = JSON.parse(fs.readFileSync(bak.path, 'utf8'))
            if (candidate && typeof candidate === 'object') {
              parsed = candidate
              restoredFrom = bak.name
              break
            }
          } catch {}
        }
      }
    }
    if (parsed && typeof parsed === 'object') {
        if (parsed.settings && typeof parsed.settings === 'object') {
          Object.assign(state.settings, cleanupSettings(parsed.settings))
        }
        if (parsed.balance && typeof parsed.balance === 'object') state.balance = parsed.balance
        state.balanceFetchedAt = num(parsed.balanceFetchedAt)
        state.balanceError = parsed.balanceError || null
        if (parsed.obs && typeof parsed.obs === 'object') state.obs = parsed.obs
        if (parsed.days && typeof parsed.days === 'object') state.days = parsed.days
        if (parsed.lastTurn && typeof parsed.lastTurn === 'object') state.lastTurn = parsed.lastTurn
        if (parsed.sessions && typeof parsed.sessions === 'object') state.sessions = parsed.sessions
        if (parsed.pendingTurns && typeof parsed.pendingTurns === 'object') state.pendingTurns = parsed.pendingTurns
        if (parsed.desktopPos && typeof parsed.desktopPos === 'object') state.desktopPos = parsed.desktopPos
        if (parsed.update && typeof parsed.update === 'object') state.update = parsed.update
        if (parsed.sounds && typeof parsed.sounds === 'object') state.sounds = parsed.sounds
        if (parsed.avatars && typeof parsed.avatars === 'object') state.avatars = parsed.avatars
      }
    applyPriceTable(state.settings.priceJson)
    dataHealth = {
      at: Date.now(),
      file,
      bytes: raw.length,
      error: lastLoadError,
      restoredFrom
    }
    rotateBackup(file)
    /* 音效以磁盘为准：手放进目录的文件能直接用，删掉文件也不会留着失效条目 */
    try {
      syncSoundMeta(state.sounds)
    } catch {}
    pruneDays()
  }

  function pruneDays() {
    const keys = Object.keys(state.days).sort()
    if (keys.length <= KEEP_DAYS) return
    for (const key of keys.slice(0, keys.length - KEEP_DAYS)) delete state.days[key]
  }

  function schedule() {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      flush()
    }, 400)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function flush() {
    /* 跨天第一笔写入前先留一份昨天的备份，再覆盖 */
    try {
      const rotKey = dayKey(Date.now())
      if (rotKey !== lastBackupKey) {
        lastBackupKey = rotKey
        rotateBackup(file)
      }
    } catch {}
    const payload = JSON.stringify(
      {
        v: state.v,
        settings: state.settings,
        sounds: state.sounds,
        avatars: state.avatars,
        balance: state.balance,
        balanceFetchedAt: state.balanceFetchedAt,
        balanceError: state.balanceError,
        obs: state.obs,
        days: state.days,
        lastTurn: state.lastTurn,
        sessions: state.sessions,
        desktopPos: state.desktopPos,
        update: state.update
      },
      null,
      0
    )
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, payload, 'utf8')
      fs.renameSync(tmp, file)
    } catch {}
  }

  function dispose() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    flush()
  }

  function restoreBackup(name) {
    const list = listBackups(file)
    const pick = name ? list.find((b) => b.name === name) : list[0]
    if (!pick) return { ok: false, error: 'no-backup' }
    let parsed = null
    try {
      parsed = JSON.parse(fs.readFileSync(pick.path, 'utf8'))
    } catch {
      return { ok: false, error: 'bad-backup' }
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.days || typeof parsed.days !== 'object') {
      return { ok: false, error: 'bad-backup' }
    }
    for (const key of Object.keys(state.days)) delete state.days[key]
    Object.assign(state.days, parsed.days)
    if (parsed.settings && typeof parsed.settings === 'object') {
      Object.assign(state.settings, cleanupSettings(parsed.settings))
    }
    state.obs = parsed.obs && typeof parsed.obs === 'object' ? parsed.obs : null
    state.balance = parsed.balance && typeof parsed.balance === 'object' ? parsed.balance : null
    state.balanceFetchedAt = num(parsed.balanceFetchedAt)
    state.lastTurn = parsed.lastTurn && typeof parsed.lastTurn === 'object' ? parsed.lastTurn : null
    flush()
    return { ok: true, restored: pick.name, days: Object.keys(state.days).length }
  }

  load()
  return {
    state,
    schedule,
    flush,
    dispose,
    pruneDays,
    backups: () => listBackups(file),
    dataHealth: () => dataHealth,
    restoreBackup
  }
}

function cleanupSettings(input) {
  const s = defaultSettings()
  const out = {}
  const take = (key, coerce) => {
    if (Object.prototype.hasOwnProperty.call(input, key)) out[key] = coerce(input[key])
  }
  take('scale', (v) => clampNum(v, 0.6, 2, s.scale))
  take('refreshMs', (v) => Math.round(clampNum(v, 15000, 3600000, s.refreshMs)))
  take('warnBelow', (v) => clampNum(v, 0, 100000, s.warnBelow))
  take('dailyBudget', (v) => clampNum(v, 0, 100000, s.dailyBudget))
  take('monthlyBudget', (v) => clampNum(v, 0, 1000000, s.monthlyBudget))
  take('turnPop', (v) => v !== false)
  take('soundOn', (v) => v !== false)
  take('soundVolume', (v) => clampNum(v, 0, 1, s.soundVolume))
  take('soundGreet', (v) => v !== false)
  take('soundTurn', (v) => v !== false)
  take('soundClick', (v) => v !== false)
  take('soundWarn', (v) => v !== false)
  take('soundPeak', (v) => v !== false)
  take('avatarAutoMatte', (v) => v !== false)
  take('avatarPad', (v) => clampNum(v, 0, 0.25, s.avatarPad))
  take('dataDir', (v) =>
    typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 260) : s.dataDir
  )
  take('snap', (v) => v !== false)
  take('railScale', (v) => clampNum(v, 0.6, 2, s.railScale))
  take('showPeak', (v) => v !== false)
  take('peakNotify', (v) => v !== false)
  take('quietFrom', (v) => (/^\d{2}:\d{2}$/.test(String(v || '')) ? String(v).slice(0, 5) : s.quietFrom))
  take('quietTo', (v) => (/^\d{2}:\d{2}$/.test(String(v || '')) ? String(v).slice(0, 5) : s.quietTo))
  take('notifyDesktop', (v) => v === true)
  take('noMotion', (v) => v === true)
  take('priceJson', (v) => (typeof v === 'string' ? v.slice(0, 4000) : s.priceJson))
  take('cacheInInput', (v) => v !== false)
  take('miniFields', (v) =>
    Array.isArray(v)
      ? v
          .filter((id) => typeof id === 'string' && MINI_FIELDS.includes(id))
          .filter((id, i, arr) => arr.indexOf(id) === i)
          .slice(0, 3)
      : []
  )
  take('nickname', (v) =>
    typeof v === 'string'
      ? v
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, 16)
      : s.nickname
  )
  take('language', (v) => (v === 'zh' || v === 'en' || v === 'auto' ? v : s.language))
  take('theme', (v) => (v === 'light' || v === 'dark' ? v : s.theme))
  take('weatherCity', (v) =>
    typeof v === 'string'
      ? v
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, 40)
      : s.weatherCity
  )
  take('greetOnStart', (v) => v !== false)
  take('desktopMode', (v) => v === true)
  take('clickCooldownMs', (v) => Math.round(clampNum(v, 2000, 120000, s.clickCooldownMs)))
  return out
}

/* ------------------------------------------------------------------ */
/* 余额 */
/* ------------------------------------------------------------------ */

function normalizeApiBalance(payload) {
  if (!payload || typeof payload !== 'object') return null
  const infos = Array.isArray(payload.balance_infos) ? payload.balance_infos : []
  if (!infos.length) return null
  const pick =
    infos.find((i) => String((i && i.currency) || '').toUpperCase() === 'CNY') || infos[0] || {}
  const topped = num(pick.topped_up_balance)
  const granted = num(pick.granted_balance)
  const total = num(pick.total_balance) || topped + granted
  return {
    currency: String(pick.currency || 'CNY').toUpperCase(),
    total: total,
    topped: topped,
    granted: granted,
    available: payload.is_available !== false,
    source: 'api-key'
  }
}

function normalizeAccountBalance(balance) {
  if (!balance || balance.status !== 'ready') return null
  const wallets = Array.isArray(balance.value) ? balance.value : []
  const bonus = Array.isArray(balance.bonusWallets) ? balance.bonusWallets : []
  const sum = (list) => list.reduce((acc, w) => acc + num(w && w.balance), 0)
  const topped = sum(wallets)
  const granted = sum(bonus)
  const currency = String((wallets[0] && wallets[0].currency) || (bonus[0] && bonus[0].currency) || 'CNY').toUpperCase()
  return {
    currency,
    total: topped + granted,
    topped,
    granted,
    available: true,
    source: 'account'
  }
}

async function fetchBalanceFromApiKey(ctx) {
  const credentials = svc(ctx, 'credentials')
  if (!credentials || typeof credentials.resolve !== 'function') return { skipped: 'no-credentials-service' }
  let resolved
  try {
    resolved = await credentials.resolve(API_KEY_REF)
  } catch (err) {
    return { error: 'credentials-resolve-failed: ' + ((err && err.message) || String(err)) }
  }
  const key = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
  if (!key) return { skipped: 'no-api-key' }
  let res
  try {
    res = await fetch(BALANCE_URL, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined
    })
  } catch (err) {
    return { error: 'network: ' + ((err && err.message) || String(err)) }
  }
  if (!res.ok) {
    let detail = ''
    try {
      detail = (await res.text()).slice(0, 200)
    } catch {}
    return { error: `http-${res.status}` + (detail ? ': ' + detail : '') }
  }
  let payload
  try {
    payload = await res.json()
  } catch (err) {
    return { error: 'bad-json: ' + ((err && err.message) || String(err)) }
  }
  const normalized = normalizeApiBalance(payload)
  if (!normalized) return { error: 'empty-balance-infos' }
  return { balance: normalized }
}

async function fetchBalanceFromAccount(ctx) {
  const account = svc(ctx, 'deepseekAccount')
  if (!account || typeof account.getBalance !== 'function') return { skipped: 'no-account-service' }
  const meta = {
    version: '1.4.0',
    locale: 'zh',
    timezoneOffsetSeconds: -(new Date().getTimezoneOffset() * 60)
  }
  try {
    const balance = await Promise.race([
      account.getBalance(meta),
      new Promise((resolve) => setTimeout(() => resolve(null), FETCH_TIMEOUT_MS))
    ])
    const normalized = normalizeAccountBalance(balance)
    if (!normalized) return { error: 'account-balance-unavailable' }
    return { balance: normalized }
  } catch (err) {
    return { error: 'account: ' + ((err && err.message) || String(err)) }
  }
}

function applyObservation(store, balance) {
  const st = store.state
  const prev = st.obs
  const at = Date.now()
  const next = { at, total: round8(balance.total) }
  if (prev && Number.isFinite(prev.total) && Number.isFinite(balance.total)) {
    const delta = round8(balance.total - prev.total)
    const key = dayKey(at)
    const day = ensureDay(store, key)
    // 当日基准余额 = 今日第一笔观测之前那一刻的官网余额，供对账
    if (day.base === null || day.base === undefined) day.base = round8(prev.total)
    if (delta < -0.00000001) {
      day.spent = round8(day.spent + -delta)
    } else if (delta > 0.00000001) {
      day.topup = round8(day.topup + delta)
      day.pendingAdjust = round8(day.pendingAdjust + delta)
    }
    day.drift = round8(num(day.estimate) - num(day.spent))
  }
  st.obs = next
  st.balance = Object.assign({}, balance, { at })
  st.balanceFetchedAt = at
  st.balanceError = null
  store.schedule()
}

function ensureDay(store, key) {
  const st = store.state
  let day = st.days[key]
  if (!day || typeof day !== 'object') {
    day = defaultDay()
    st.days[key] = day
  }
  day.spent = num(day.spent)
  day.topup = num(day.topup)
  day.pendingAdjust = num(day.pendingAdjust)
  day.estimate = num(day.estimate)
  if (!Array.isArray(day.entries)) day.entries = []
  return day
}

/* ------------------------------------------------------------------ */
/* usage 记账                                                          */
/* ------------------------------------------------------------------ */

let inflightBalance = null
let bootRetry = 0

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (t && typeof t.unref === 'function') t.unref()
  })
}

function kickBalance(ctx, store, force) {
  if (inflightBalance) return inflightBalance
  store.state.lastAttemptAt = Date.now()
  const run = (async () => {
    const primary = await fetchBalanceFromApiKey(ctx)
    let result = primary
    if (!result || !result.balance) {
      const fallback = await fetchBalanceFromAccount(ctx)
      if (fallback && fallback.balance) result = fallback
      else if (!result || (!result.skipped && !result.error)) result = fallback
    }
    const st = store.state
    if (result && result.balance) {
      bootRetry = 0
      applyObservation(store, result.balance)
      return st.balance
    }
    const message = (result && (result.error || result.skipped)) || 'unknown'
    st.balanceError = { at: Date.now(), message }
    store.schedule()
    // 启动早期 credentials / 账号服务可能还没挂上：退避重试，用户不必手点刷新
    if (/^no-(credentials|account)-service$/.test(message) && bootRetry < 8) {
      bootRetry += 1
      const wait = Math.min(60000, 4000 * bootRetry)
      setTimeout(() => {
        kickBalance(ctx, store, true)
      }, wait).unref?.()
    }
    return null
  })()
    .catch(() => null)
    .finally(() => {
      inflightBalance = null
    })
  inflightBalance = run
  return run
}

/** 数据太旧 / 上次取数失败 → 立刻补一次，最多等 2.5s 免得卡住首屏 */
async function ensureFresh(ctx, store, force) {
  const st = store.state
  const now = Date.now()
  const age = st.balanceFetchedAt ? now - st.balanceFetchedAt : Infinity
  const errAge = st.balanceError ? now - st.balanceError.at : Infinity
  const since = now - (num(st.lastAttemptAt) || 0)
  const interval = Math.max(15000, num(st.settings.refreshMs) || 60000)
  // 每次请求最多补一次，且两次上游请求之间至少间隔：无余额 5s / 报错 20s / 到期 interval
  const wants =
    force === true ||
    (!st.balance && since > 5000) ||
    (errAge > 10000 && since > 20000) ||
    (age > interval && since > Math.min(interval, 25000))
  if (!wants) return
  await Promise.race([kickBalance(ctx, store, force === true), sleep(2500)])
}

async function fetchAccountLinks(ctx, store) {
  const account = svc(ctx, 'deepseekAccount')
  if (!account || typeof account.getState !== 'function') return null
  try {
    const view = await Promise.race([account.getState(), sleep(1500).then(() => null)])
    const links = view && view.links
    if (!links) return null
    const out = { usageUrl: String(links.usageUrl || ''), topUpUrl: String(links.topUpUrl || '') }
    store.state.links = out
    store.schedule()
    return out
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 官网用量（Platform API，与官网用量页同源） */
/* ------------------------------------------------------------------ */

/** 今天 00:00（北京时间）对应的 epoch 秒 */
function bjDayStartSec(now) {
  const sec = Math.floor(now / 1000)
  return Math.floor((sec + BJ_TZ_SEC) / 86400) * 86400 - BJ_TZ_SEC
}

/** 下一个整点（北京时间）对应的 epoch 秒；官网接口要求 start/end 按整点对齐 */
function bjHourEndSec(now) {
  const sec = Math.floor(now / 1000)
  return Math.ceil((sec + BJ_TZ_SEC) / 3600) * 3600 - BJ_TZ_SEC
}

function emptyOfficial(now) {
  return {
    at: 0,
    dayStart: bjDayStartSec(now || Date.now()),
    end: 0,
    currency: 'CNY',
    cost: 0,
    requests: 0,
    tokens: { hit: 0, miss: 0, response: 0, total: 0 },
    models: [],
    hours: [],
    error: null
  }
}

/** 拿 DSH 账号登录态（origin + token + 部署头），用它签名 Platform 接口 */
async function fetchPlatformSession(ctx) {
  const account = svc(ctx, 'deepseekAccount')
  if (!account || typeof account.getPlatformSession !== 'function') {
    return { error: 'no-account-service' }
  }
  try {
    const session = await Promise.race([account.getPlatformSession(), sleep(2500).then(() => null)])
    if (!session || !session.token) return { error: 'no-platform-session' }
    const origin = String(session.origin || 'https://platform.deepseek.com').replace(/\/+$/, '')
    const headers = session.requestHeaders && typeof session.requestHeaders === 'object' ? session.requestHeaders : {}
    return { origin, token: String(session.token), headers }
  } catch (err) {
    return { error: 'session: ' + ((err && err.message) || String(err)) }
  }
}

async function platformUsageGet(session, apiPath, query) {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(query || {})) search.set(k, String(v))
  const url = `${session.origin}${apiPath}?${search.toString()}`
  const headers = Object.assign({}, session.headers, {
    'x-dsh-auth-token': session.token,
    accept: 'application/json'
  })
  let res
  try {
    res = await fetch(url, {
      method: 'GET',
      headers,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined
    })
  } catch (err) {
    throw new Error('network: ' + ((err && err.message) || String(err)))
  }
  if (!res.ok) throw new Error('http-' + res.status)
  let payload
  try {
    payload = await res.json()
  } catch (err) {
    throw new Error('bad-json: ' + ((err && err.message) || String(err)))
  }
  if (!payload || payload.code !== 0) {
    throw new Error('platform-code-' + ((payload && payload.code) || '?') + ': ' + ((payload && payload.msg) || ''))
  }
  const data = payload.data || {}
  if (data.biz_code !== 0) throw new Error('platform-biz-' + data.biz_code + ': ' + (data.biz_msg || ''))
  return data.biz_data || {}
}

let inflightOfficial = null
let officialRetry = 0

/** 拉今日官网用量：消费金额 / 请求次数 / tokens 全部来自官网 */
function fetchOfficialUsage(ctx, store, force) {
  if (inflightOfficial) return inflightOfficial
  const st = store.state
  store.state.lastOfficialAttemptAt = Date.now()
  const run = (async () => {
    const session = await fetchPlatformSession(ctx)
    if (session.error) {
      st.official = Object.assign(emptyOfficial(), { at: Date.now(), error: session.error })
      store.schedule()
      // 启动早期账号服务可能还没挂上：退避重试
      if (/^no-(account|platform)-|^session:/.test(session.error) && officialRetry < 6) {
        officialRetry += 1
        setTimeout(() => {
          fetchOfficialUsage(ctx, store, true)
        }, Math.min(60000, 5000 * officialRetry)).unref?.()
      }
      return null
    }
    const now = Date.now()
    const start = bjDayStartSec(now)
    const end = Math.max(start + 3600, bjHourEndSec(now))
    const query = { start, end, tz: BJ_TZ_SEC }
    let amount
    let cost
    try {
      ;[amount, cost] = await Promise.all([
        platformUsageGet(session, USAGE_AMOUNT_PATH, query),
        platformUsageGet(session, USAGE_COST_PATH, query)
      ])
    } catch (err) {
      st.official = Object.assign(emptyOfficial(now), { at: now, error: (err && err.message) || String(err) })
      store.schedule()
      return null
    }

    const perModel = new Map()
    const perHour = new Map()
    const bump = (model, hour, field, delta) => {
      if (!delta) return
      if (model) {
        const acc = perModel.get(model) || { model, cost: 0, requests: 0, hit: 0, miss: 0, response: 0 }
        acc[field] += delta
        perModel.set(model, acc)
      }
      if (hour != null) {
        const acc = perHour.get(hour) || { time: hour, cost: 0, requests: 0, hit: 0, miss: 0, response: 0 }
        acc[field] += delta
        perHour.set(hour, acc)
      }
    }

    let requests = 0
    let hit = 0
    let miss = 0
    let response = 0
    for (const series of Array.isArray(amount.series) ? amount.series : []) {
      const model = String(series.model || '')
      for (const bucket of Array.isArray(series.buckets) ? series.buckets : []) {
        const u = (bucket && bucket.usage) || {}
        const r = num(u.REQUEST)
        const h = num(u.PROMPT_CACHE_HIT_TOKEN)
        const m = num(u.PROMPT_CACHE_MISS_TOKEN)
        const o = num(u.RESPONSE_TOKEN)
        requests += r
        hit += h
        miss += m
        response += o
        bump(model, bucket.time, 'requests', r)
        bump(model, bucket.time, 'hit', h)
        bump(model, bucket.time, 'miss', m)
        bump(model, bucket.time, 'response', o)
      }
    }

    let currency = 'CNY'
    let costSum = 0
    const costByCurrency = new Map()
    for (const cur of Array.isArray(cost.data) ? cost.data : []) {
      const code = String(cur.currency || 'CNY')
      for (const series of Array.isArray(cur.series) ? cur.series : []) {
        const model = String(series.model || '')
        for (const bucket of Array.isArray(series.buckets) ? series.buckets : []) {
          const c = num(bucket && bucket.cost)
          if (!c) continue
          costByCurrency.set(code, round8(num(costByCurrency.get(code)) + c))
          bump(model, bucket.time, 'cost', c)
        }
      }
    }
    if (costByCurrency.has('CNY')) currency = 'CNY'
    else if (costByCurrency.size) currency = Array.from(costByCurrency.keys())[0]
    costSum = round8(num(costByCurrency.get(currency)))

    const models = Array.from(perModel.values())
      .map((m) => ({
        model: m.model,
        cost: round8(m.cost),
        requests: m.requests,
        tokens: m.hit + m.miss + m.response,
        hit: m.hit,
        miss: m.miss,
        response: m.response
      }))
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
      .slice(0, 12)

    const hours = Array.from(perHour.values())
      .sort((a, b) => a.time - b.time)
      .map((h) => ({
        time: h.time,
        cost: round8(h.cost),
        requests: h.requests,
        tokens: h.hit + h.miss + h.response
      }))

    officialRetry = 0
    st.official = {
      at: now,
      dayStart: start,
      end,
      currency,
      cost: costSum,
      requests,
      tokens: { hit, miss, response, total: hit + miss + response },
      models,
      hours,
      error: null
    }
    store.schedule()
    return st.official
  })()
    .catch(() => null)
    .finally(() => {
      inflightOfficial = null
    })
  inflightOfficial = run
  return run
}

/** 官网用量节流自愈：默认 45s 内不重复打接口，force 时立刻拉 */
async function ensureOfficialFresh(ctx, store, force) {
  const st = store.state
  const now = Date.now()
  const art = st.official
  if (force !== true && art && art.at) {
    const sameDay = art.dayStart === bjDayStartSec(now)
    const age = now - art.at
    if (sameDay && !art.error && age < 45000) return art
    if (sameDay && now - (num(st.lastOfficialAttemptAt) || 0) < 15000) return art
  }
  await Promise.race([fetchOfficialUsage(ctx, store, force === true), sleep(3000)])
  return store.state.official
}

function usageNumbers(usage, cacheInInput) {
  const hit = Math.max(num(usage && usage.cacheReadTokens), 0)
  const input = Math.max(num(usage && usage.inputTokens), 0)
  const cachedWrite = Math.max(num(usage && usage.cacheWriteTokens), 0)
  const out = Math.max(num(usage && usage.outputTokens) || num(usage && usage.reasoningTokens), 0)
  const miss = cacheInInput ? Math.max(input - hit, 0) : input
  return { hit, miss, input, out, cachedWrite }
}

function costOf(model, usage, peak, cacheInInput) {
  const tier = priceTier(model)
  const table = PRICE[tier]
  const slot = peak ? 1 : 0
  const u = usageNumbers(usage, cacheInInput)
  const cost = (u.hit * table.hit[slot] + u.miss * table.miss[slot] + u.out * table.out[slot]) / 1e6
  return { cost: round8(cost), tier, u, assumed: !isKnownPricingModel(model) }
}

/** 最近 N 轮的单轮花费（新 → 旧）；跨天取，样本够才有参考意义 */
function recentTurnCosts(st, limit) {
  const out = []
  const keys = Object.keys(st.days || {}).sort().reverse()
  for (const key of keys) {
    const day = st.days[key]
    const entries = day && Array.isArray(day.entries) ? day.entries : null
    if (!entries) continue
    for (let i = entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const c = num(entries[i] && entries[i].cost)
      if (c > 0) out.push(c)
    }
    if (out.length >= limit) break
  }
  return out
}

/**
 * 异常轮次：这一轮比最近 20 轮的中位数贵 5 倍以上、且至少多花 1 分钱才标。
 * 样本不足 5 轮不判断（新用户 / 刚开始用不该被吓到）。
 */
function anomalyOfTurn(cost, samples) {
  if (!(samples.length >= 5)) return null
  const sorted = samples.slice().sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  if (!(median > 0)) return null
  const ratio = cost / median
  if (ratio < 5) return null
  if (cost - median < 0.01) return null
  return { ratio: Math.round(ratio * 10) / 10, median: round8(median), samples: samples.length }
}

/**
 * 启动时把上次没等到 turn/end 的半截账补记进当天。
 * 之前这些累计只存在内存里，一轮跨了重启/重载，前面花的钱就凭空消失
 * （2026-11-10 实测：实际 105 条消息 ¥1.14，只记到 37 条 ¥0.43）。
 * 落账时间用这一轮最后一条消息的时间，跨午夜也能落到正确的那天。
 */
const PENDING_STALE_MS = 6 * 3600 * 1000

/** 进程还在不在：signal 0 只探测不发送；EPERM 说明进程存在但没权限，也算活着 */
function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return !!(err && err.code === 'EPERM')
  }
}

const PENDING_DIR_NAME = 'dsh-ds-whale-pending'

function pendingDir() {
  return path.join(dataHome(), PENDING_DIR_NAME)
}

/** 每个插件实例独占一个 pending 文件：别的实例写主账本时不会把它覆盖掉 */
function pendingFilePath(pid, run) {
  return path.join(pendingDir(), 'pending-' + pid + '-' + run + '.json')
}

function writePendingFile(pid, run, buckets) {
  const turns = {}
  let n = 0
  for (const b of buckets) {
    if (!b || !(num(b.cost) > 0)) continue
    turns[b.key || b.sessionId + ':' + b.turn] = {
      sessionId: b.sessionId,
      turn: b.turn,
      model: b.model || '',
      cost: round8(num(b.cost)),
      hit: num(b.hit),
      input: num(b.input),
      out: num(b.out),
      steps: num(b.steps),
      peak: !!b.peak,
      startedAt: num(b.startedAt),
      lastAt: num(b.lastAt) || num(b.startedAt)
    }
    n += 1
  }
  const file = pendingFilePath(pid, run)
  try {
    if (!n) {
      try {
        fs.unlinkSync(file)
      } catch {}
      return
    }
    fs.mkdirSync(pendingDir(), { recursive: true })
    const tmp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, pid, run, at: Date.now(), turns }), 'utf8')
    fs.renameSync(tmp, file)
  } catch {}
}

function readPendingFiles() {
  const out = []
  let names = []
  try {
    names = fs.readdirSync(pendingDir())
  } catch {
    return out
  }
  for (const name of names) {
    const file = path.join(pendingDir(), name)
    /* 崩溃在「认领→结算→删除」中间留下的 .claim 文件：超过一天就清掉（不参与记账，不会重复） */
    if (/\.claim-\d+$/.test(name)) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(file)
      } catch {}
      continue
    }
    if (!/^pending-\d+-[A-Za-z0-9._-]+\.json$/.test(name)) continue
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!doc || !doc.turns || typeof doc.turns !== 'object') continue
      out.push({ file, pid: num(doc.pid), run: String(doc.run || ''), at: num(doc.at), turns: doc.turns })
    } catch {}
  }
  return out
}

function recoverPendingTurns(store) {
  const st = store.state
  const now = Date.now()
  let recovered = 0
  const settleTurns = (all) => {
    if (!all || typeof all !== 'object') return
    for (const key of Object.keys(all)) {
      const b = all[key]
      if (!b || typeof b !== 'object') continue
      const cost = num(b.cost)
      if (!(cost > 0)) continue
      /* 时间戳缺了 / 明显不对（小于 2001 年）就按现在落账，别造出一个 1970 年的账本 */
      const rawWhen = num(b.lastAt) || num(b.startedAt)
      const when = rawWhen > 1e12 ? rawWhen : now
      const day = ensureDay(store, dayKey(when))
      day.estimate = round8(day.estimate + cost)
      const entry = {
        t: when,
        model: b.model || 'deepseek',
        tier: priceTier(b.model),
        cost: round8(cost),
        input: num(b.input),
        output: num(b.out),
        hit: num(b.hit),
        steps: num(b.steps),
        peak: !!b.peak,
        anomaly: null,
        recovered: true
      }
      day.entries.push(entry)
      if (day.entries.length > 4000) day.entries.splice(0, day.entries.length - 4000)
      recovered += 1
    }
  }

  /* 旧版本把半截账塞在主账本里（开发期，未发布）：迁过来一并结算 */
  if (st.pendingTurns && typeof st.pendingTurns === 'object' && Object.keys(st.pendingTurns).length) {
    settleTurns(st.pendingTurns)
  }
  st.pendingTurns = {}

  for (const item of readPendingFiles()) {
    const ownerPid = num(item.pid)
    const stale = now - (item.at || 0) > PENDING_STALE_MS
    /* 桌面端和 dsh web 共用同一个 $DSH_HOME：别的进程还活着，就让它自己结算；
       同 pid 的旧 run 是插件重载，要接过来。超过 6 小时的当僵死记录收回。 */
    if (!stale && ownerPid && ownerPid !== process.pid && pidAlive(ownerPid)) continue
    /* 认领：改名后别的实例读不到；万一崩在中间，这一笔最多丢一次，不会重复记 */
    const claimed = item.file + '.claim-' + process.pid
    try {
      fs.renameSync(item.file, claimed)
    } catch {
      continue
    }
    const before = recovered
    settleTurns(item.turns)
    if (recovered > before) {
      store.schedule()
      if (typeof store.flush === 'function') {
        try {
          store.flush()
        } catch {}
      }
    }
    try {
      fs.unlinkSync(claimed)
    } catch {}
  }
  if (recovered) store.schedule()
  return recovered
}

function wireUsageTracking(ctx, store) {
  const turns = new Map()
  const seen = new Map()
  /* 本次插件实例的标记：重启后同一 pid 也能分辨「新的这次」 */
  const RUN_ID = 'r' + process.pid.toString(36) + '-' + Date.now().toString(36)

  /* 上次重启留下的半截账先补记，再开始记新的 */
  try {
    recoverPendingTurns(store)
  } catch {}

  const dropOld = () => {
    if (turns.size > 400) {
      const keys = Array.from(turns.keys()).slice(0, turns.size - 300)
      for (const k of keys) turns.delete(k)
    }
    if (seen.size > 400) {
      const keys = Array.from(seen.keys()).slice(0, seen.size - 300)
      for (const k of keys) seen.delete(k)
    }
  }

  /* ---------- 进行中的轮次：每 1.5 秒写自己那份 pending 文件 ----------
     以前只存在内存里，一轮跨了重启/重载，前面花的钱就凭空消失。
     按实例分文件写，不碰主账本，也不会和桌面端 / dsh web 的另一份互相覆盖。 */
  let pendingTimer = null
  const savePending = () => {
    pendingTimer = null
    try {
      writePendingFile(process.pid, RUN_ID, Array.from(turns.values()))
    } catch {}
  }
  const savePendingSoon = () => {
    if (pendingTimer) return
    pendingTimer = setTimeout(savePending, 1500)
    if (pendingTimer && typeof pendingTimer.unref === 'function') pendingTimer.unref()
  }
  const savePendingNow = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
    savePending()
  }

  const onEvent = (session, event) => {
    if (!event || typeof event !== 'object') return
    const type = event.type
    if (type !== 'assistant/message' && type !== 'turn/end') return
    const sessionId = (session && (session.id || session.sessionId)) || 'unknown'
    const data = event.data || {}

    if (type === 'assistant/message') {
      const turn = num(data.turn)
      const key = `${sessionId}:${turn}`
      const seq = num(event.seq)
      // seq 去重：同一条事件重复投递时跳过
      const prevSeq = seen.get(key)
      if (Number.isFinite(seq) && seq > 0 && prevSeq != null && seq <= prevSeq) return
      if (Number.isFinite(seq) && seq > 0) seen.set(key, seq)

      const usage = data.usage
      if (!usage || typeof usage !== 'object') return
      const model = (data.message && data.message.source && data.message.source.model) || ''
      /* 用事件自己的时间判峰谷：重启 / 会话恢复时事件可能延迟几小时才投递，
         按 Date.now() 判会把 5 折算成全价（或反过来）。 */
      const atRaw = num(event.time)
      const at = atRaw > 1e12 ? atRaw : Date.now()
      const peak = isPeakAt(at)
      const calc = costOf(model, usage, peak, store.state.settings.cacheInInput)
      const bucket = turns.get(key) || {
        key,
        sessionId,
        turn,
        model: '',
        cost: 0,
        hit: 0,
        input: 0,
        out: 0,
        steps: 0,
        startedAt: at,
        lastAt: at,
        peak
      }
      bucket.model = bucket.model || model
      bucket.cost = round8(bucket.cost + calc.cost)
      bucket.hit += calc.u.hit
      bucket.input += calc.u.input
      bucket.out += calc.u.out
      bucket.steps += 1
      bucket.peak = bucket.peak || peak
      bucket.assumed = bucket.assumed || !!calc.assumed
      bucket.lastAt = at
      turns.set(key, bucket)
      dropOld()
      savePendingSoon()
      return
    }

    // turn/end：把整轮结算进 lastTurn + 写入当日 entries
    const turn = num(data.turn)
    const key = `${sessionId}:${turn}`
    const bucket = turns.get(key)
    turns.delete(key)
    if (!bucket || !bucket.cost) return
    const atRaw = num(event.time)
    const at = atRaw > 1e12 ? atRaw : Date.now()
    const day = ensureDay(store, dayKey(at))
    /* 异常轮次：和最近 20 轮的中位数比，贵 5 倍以上就标一下（上下文爆了 / 换了贵模型） */
    const anomaly = anomalyOfTurn(bucket.cost, recentTurnCosts(store.state, 20))
    day.estimate = round8(day.estimate + bucket.cost)
    const entry = {
      t: at,
      model: bucket.model || 'deepseek',
      tier: priceTier(bucket.model),
      cost: bucket.cost,
      input: bucket.input,
      output: bucket.out,
      hit: bucket.hit,
      steps: bucket.steps,
      peak: !!bucket.peak,
      anomaly,
      assumed: !!bucket.assumed,
      sessionId: bucket.sessionId || ''
    }
    day.entries.push(entry)
    if (day.entries.length > 4000) day.entries.splice(0, day.entries.length - 4000)
    /* 会话级累计：只保留最近 40 个会话，够面板显示「本对话」和前几个会话 */
    const sid = bucket.sessionId || 'unknown'
    const sess = store.state.sessions[sid] || {
      cost: 0,
      turns: 0,
      hit: 0,
      input: 0,
      out: 0,
      model: '',
      firstAt: at,
      lastAt: at
    }
    sess.cost = round8(num(sess.cost) + bucket.cost)
    sess.turns = num(sess.turns) + 1
    sess.hit = num(sess.hit) + bucket.hit
    sess.input = num(sess.input) + bucket.input
    sess.out = num(sess.out) + bucket.out
    sess.model = sess.model || entry.model
    sess.lastAt = at
    store.state.sessions[sid] = sess
    const sidKeys = Object.keys(store.state.sessions)
    if (sidKeys.length > 40) {
      sidKeys.sort((x, y) => num(store.state.sessions[x].lastAt) - num(store.state.sessions[y].lastAt))
      for (const old of sidKeys.slice(0, sidKeys.length - 40)) delete store.state.sessions[old]
    }
    const reason = (data.reason && data.reason.kind) || 'completed'
    store.state.lastTurn = Object.assign({}, entry, {
      t: at,
      turn: bucket.turn,
      sessionId: bucket.sessionId,
      reason
    })
    store.schedule()
    /* 立刻把这一轮从 pending 文件里拿掉：晚了进程崩掉会被重复补记 */
    savePendingNow()
  }

  const disposer = ctx.on('session/event', onEvent)
  return () => {
    try {
      savePendingNow()
    } catch {}
    try {
      if (typeof disposer === 'function') disposer()
      else if (typeof ctx.off === 'function') ctx.off('session/event', onEvent)
    } catch {}
  }
}

/* ------------------------------------------------------------------ */
/* 当前思考 / 对话：宿主进程里的实时流快照                               */
/*                                                                     */
/* 直接听 agent/assistant-stream（与 Web 界面是否可见无关）：DSH 窗口最小化 */
/* 或躲在后台时，只要模型还在跑，token 照样进这里；小鲸鱼用 /live 快速轮询。 */
/* ------------------------------------------------------------------ */

const LIVE_TEXT_MAX = 20000

function liveClip(s) {
  const text = String(s == null ? '' : s)
  return text.length > LIVE_TEXT_MAX ? text.slice(text.length - LIVE_TEXT_MAX) : text
}

function liveBlockText(content, kind) {
  if (typeof content === 'string') return kind === 'text' ? content : ''
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && block.type === kind && typeof block.text === 'string') out += block.text
  }
  return out
}

function livePublic(live) {
  const base = {
    empty: true,
    version: live ? live.version || 0 : 0,
    sessionId: '',
    turn: 0,
    step: 0,
    userText: '',
    reasoning: '',
    text: '',
    active: false,
    phase: 'idle',
    startedAt: 0,
    updatedAt: 0,
    endedAt: 0
  }
  if (!live || !live.currentId) return base
  const rec = live.sessions.get(live.currentId)
  if (!rec) return base
  return Object.assign(base, {
    empty: false,
    version: live.version || 0,
    sessionId: rec.sessionId || '',
    turn: rec.turn || 0,
    step: rec.step || 0,
    userText: rec.userText || '',
    reasoning: rec.reasoning || '',
    text: rec.text || '',
    active: !!rec.active,
    phase: rec.phase || 'idle',
    startedAt: rec.startedAt || 0,
    updatedAt: rec.updatedAt || 0,
    endedAt: rec.endedAt || 0
  })
}

function wireLiveTracking(ctx, store) {
  const live = { sessions: new Map(), currentId: null, version: 0 }
  try {
    store.live = live
  } catch {}

  const getRec = (sid) => {
    let rec = live.sessions.get(sid)
    if (!rec) {
      rec = {
        sessionId: sid,
        turn: 0,
        step: 0,
        userText: '',
        reasoning: '',
        text: '',
        active: false,
        phase: 'idle',
        startedAt: 0,
        updatedAt: 0,
        endedAt: 0
      }
      live.sessions.set(sid, rec)
      /* 只留最近的一些会话，避免长时间开着积累 */
      if (live.sessions.size > 24) {
        const oldest = Array.from(live.sessions.values()).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
        for (const old of oldest.slice(0, live.sessions.size - 16)) {
          if (old.sessionId !== live.currentId) live.sessions.delete(old.sessionId)
        }
      }
    }
    return rec
  }

  /* 子代理的思考不抢主会话的位置；最外层会话才更新「当前」 */
  const isTopSession = (session) => {
    try {
      const depth = session && session.header && session.header.delegationDepth
      return !(typeof depth === 'number' && depth > 0)
    } catch {
      return true
    }
  }
  const sidOf = (session) => {
    try {
      return String((session && (session.id || (session.header && session.header.id))) || '')
    } catch {
      return ''
    }
  }
  const bump = (rec) => {
    rec.updatedAt = Date.now()
    live.version = (live.version || 0) + 1
  }

  const onEvent = (session, event) => {
    if (!event || typeof event !== 'object') return
    if (!isTopSession(session)) return
    const sid = sidOf(session)
    if (!sid) return
    const type = event.type
    const data = event.data || {}

    if (type === 'user/message') {
      /* 只把真正的主人输入当成新一轮；time-context、团队消息等注入不算 */
      if (!data.source || data.source.kind !== 'user') return
      const userText = liveBlockText(data.content, 'text').trim()
      if (!userText) return
      const rec = getRec(sid)
      rec.userText = liveClip(userText)
      rec.reasoning = ''
      rec.text = ''
      rec.active = true
      rec.phase = 'waiting'
      rec.startedAt = Date.now()
      rec.endedAt = 0
      live.currentId = sid
      bump(rec)
      return
    }

    if (type === 'turn/start') {
      const rec = getRec(sid)
      live.currentId = sid
      rec.turn = num(data.turn) || rec.turn
      rec.step = 0
      rec.reasoning = ''
      rec.text = ''
      rec.active = true
      rec.phase = 'waiting'
      rec.startedAt = Date.now()
      rec.endedAt = 0
      bump(rec)
      return
    }

    if (type === 'assistant/message') {
      const rec = getRec(sid)
      const msg = data.message || {}
      rec.turn = num(data.turn) || rec.turn
      rec.step = num(data.step) || rec.step
      /* 落盘的 message 是这一步最完整的版本；流式阶段已收到同样内容，这里对账 */
      rec.reasoning = liveClip(liveBlockText(msg.content, 'reasoning'))
      rec.text = liveClip(liveBlockText(msg.content, 'text'))
      rec.active = false
      rec.phase = rec.text ? 'done' : rec.reasoning ? 'thinking' : 'done'
      if (!live.currentId || live.currentId === sid) live.currentId = sid
      bump(rec)
      return
    }

    if (type === 'turn/end') {
      const rec = getRec(sid)
      rec.active = false
      rec.phase = 'done'
      rec.endedAt = Date.now()
      bump(rec)
    }
  }

  const onFrame = (payload) => {
    try {
      const agent = payload && payload.agent
      const frame = payload && payload.frame
      const session = agent && agent.session
      if (!frame || !session) return
      if (!isTopSession(session)) return
      const sid = sidOf(session)
      if (!sid) return
      const rec = getRec(sid)
      if (frame.type === 'start') {
        rec.turn = num(frame.turn) || rec.turn
        rec.step = num(frame.step) || rec.step
        rec.reasoning = ''
        rec.text = ''
        rec.active = true
        rec.phase = 'thinking'
        rec.startedAt = Date.now()
        rec.endedAt = 0
        live.currentId = sid
        bump(rec)
        return
      }
      if (frame.type === 'chunk') {
        const c = frame.chunk || {}
        if (c.type === 'reasoning-delta' && typeof c.text === 'string' && c.text) {
          rec.reasoning = liveClip(rec.reasoning + c.text)
          rec.active = true
          if (!rec.text) rec.phase = 'thinking'
          live.currentId = sid
          bump(rec)
        } else if (c.type === 'text-delta' && typeof c.text === 'string' && c.text) {
          rec.text = liveClip(rec.text + c.text)
          rec.active = true
          rec.phase = 'replying'
          live.currentId = sid
          bump(rec)
        } else if (c.type === 'finish') {
          rec.active = false
          if (rec.text) rec.phase = 'replying'
          else if (rec.reasoning) rec.phase = 'thinking'
          bump(rec)
        }
        return
      }
      if (frame.type === 'end') {
        rec.active = false
        if (rec.text) rec.phase = 'replying'
        else if (rec.reasoning) rec.phase = 'thinking'
        bump(rec)
      }
    } catch {}
  }

  const disposers = []
  try {
    const off = ctx.on('session/event', onEvent)
    if (typeof off === 'function') disposers.push(off)
  } catch {}
  try {
    const off = ctx.on('agent/assistant-stream', onFrame)
    if (typeof off === 'function') disposers.push(off)
  } catch {}

  return () => {
    for (const off of disposers) {
      try {
        off()
      } catch {}
    }
    try {
      live.sessions.clear()
    } catch {}
  }
}

/* ------------------------------------------------------------------ */
/* 汇总给前端的 payload */
/* ------------------------------------------------------------------ */

/** 把账本摊平成一行一轮，供 CSV 导出用 */
function ledgerRows(days) {
  const rows = []
  for (const date of Object.keys(days || {}).sort()) {
    const day = days[date]
    const entries = day && Array.isArray(day.entries) ? day.entries : []
    for (const e of entries) {
      if (e && typeof e === 'object') rows.push(Object.assign({ date }, e))
    }
  }
  return rows
}

/** CSV 带 BOM，Excel 双击直接打开；字段一律加引号，避免逗号/引号折行 */
function ledgerCsv(rows) {
  const head = ['date', 'time', 'model', 'tier', 'cost_cny', 'input_tokens', 'output_tokens', 'cache_hit_tokens', 'steps', 'peak']
  const esc = (v) => {
    const s = v == null ? '' : String(v)
    return '"' + (s.indexOf('"') >= 0 ? s.split('"').join('""') : s) + '"'
  }
  const LF = String.fromCharCode(10)
  const lines = [head.join(',')]
  for (const r of rows) {
    const at = Number(r.t) > 0 ? new Date(Number(r.t)).toISOString() : ''
    lines.push(
      [r.date, at, r.model || '', r.tier || '', num(r.cost), num(r.input), num(r.output), num(r.hit), num(r.steps), r.peak ? 1 : 0]
        .map(esc)
        .join(',')
    )
  }
  return String.fromCharCode(0xfeff) + lines.join(LF)
}

/** 合并导入的 days：逐条去重，金额字段取较大值（余额口径 / 本机估算口径不能相加） */
function mergeImportedDays(store, days) {
  let added = 0
  let touched = 0
  for (const key of Object.keys(days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue
    const src = days[key]
    if (!src || typeof src !== 'object') continue
    const target = ensureDay(store, key)
    const seen = new Set()
    for (const e of Array.isArray(target.entries) ? target.entries : []) {
      seen.add([e && e.t, e && e.model, e && e.cost, e && e.input, e && e.output].join('|'))
    }
    for (const e of Array.isArray(src.entries) ? src.entries : []) {
      if (!e || typeof e !== 'object') continue
      const sig = [e.t, e.model, e.cost, e.input, e.output].join('|')
      if (seen.has(sig)) continue
      seen.add(sig)
      target.entries.push(e)
      added += 1
    }
    target.entries.sort((a, b) => num(a && a.t) - num(b && b.t))
    if (target.entries.length > 4000) target.entries.splice(0, target.entries.length - 4000)
    target.estimate = round8(Math.max(num(target.estimate), num(src.estimate)))
    target.spent = round8(Math.max(num(target.spent), num(src.spent)))
    target.topup = round8(Math.max(num(target.topup), num(src.topup)))
    target.pendingAdjust = round8(num(target.pendingAdjust) + num(src.pendingAdjust))
    if (target.base == null && src.base != null) target.base = src.base
    touched += 1
  }
  return { days: touched, entries: added }
}

function officialToday(st, now) {
  const o = st && st.official
  if (!o) return null
  const stamp = now == null ? Date.now() : now
  if (o.dayStart !== bjDayStartSec(stamp)) return null
  return o
}

function aggregate(store) {
  const st = store.state
  const now = Date.now()
  const today = dayKey(now)
  const todayDay = st.days[today] || null
  const recent = []
  for (let i = 0; i < 14; i += 1) {
    const ts = now - i * 86400000
    const key = dayKey(ts)
    const day = st.days[key]
    recent.push({
      date: key,
      spent: day ? round8(day.spent) : 0,
      topup: day ? round8(day.topup) : 0,
      estimate: day ? round8(day.estimate) : 0,
      pendingAdjust: day ? round8(day.pendingAdjust) : 0,
      count: day && Array.isArray(day.entries) ? day.entries.length : 0
    })
  }

  let totalSpent = 0
  let totalTopup = 0
  let totalEstimate = 0
  let last7Spent = 0
  let last7Estimate = 0
  let entryCount = 0
  const sevenAgo = dayStart(now) - 6 * 86400000
  const modelMap = new Map()

  for (const key of Object.keys(st.days)) {
    const day = st.days[key]
    if (!day || typeof day !== 'object') continue
    const spent = num(day.spent)
    const topup = num(day.topup)
    const estimate = num(day.estimate)
    totalSpent += spent
    totalTopup += topup
    totalEstimate += estimate
    if (dayStart(new Date(key + 'T00:00:00Z').getTime() + SHIFT) >= sevenAgo) {
      last7Spent += spent
      last7Estimate += estimate
    }
    if (Array.isArray(day.entries)) {
      entryCount += day.entries.length
      for (const e of day.entries) {
        const name = (e && e.model) || 'unknown'
        const acc = modelMap.get(name) || { model: name, cost: 0, count: 0 }
        acc.cost = round8(acc.cost + num(e && e.cost))
        acc.count += 1
        modelMap.set(name, acc)
      }
    }
  }

  const models = Array.from(modelMap.values()).sort((a, b) => b.cost - a.cost).slice(0, 8)

  /* 本月（北京时间自然月）：只给汇总，逐日明细前端自己按 days 过滤 */
  const monthKey = today.slice(0, 7)
  let monthSpent = 0
  let monthTopup = 0
  let monthEstimate = 0
  let monthTurns = 0
  let monthDays = 0
  let monthBusiest = null
  for (const key of Object.keys(st.days)) {
    if (key.indexOf(monthKey) !== 0) continue
    const day = st.days[key]
    if (!day || typeof day !== 'object') continue
    const spent = num(day.spent)
    monthDays += 1
    monthSpent += spent
    monthTopup += num(day.topup)
    monthEstimate += num(day.estimate)
    if (Array.isArray(day.entries)) monthTurns += day.entries.length
    if (!monthBusiest || spent > monthBusiest.spent) {
      monthBusiest = { date: key, spent: round8(spent), estimate: round8(num(day.estimate)) }
    }
  }
  const month = {
    key: monthKey,
    spent: round8(monthSpent),
    topup: round8(monthTopup),
    estimate: round8(monthEstimate),
    turns: monthTurns,
    days: monthDays,
    avgPerDay: monthDays ? round8(monthSpent / monthDays) : 0,
    busiest: monthBusiest
  }

  /* 最近 7 天有数据的天做日均：余额还能用几天、本月还会花多少 */
  const recentSpend = recent.filter((d) => num(d.spent) > 0 || num(d.estimate) > 0).slice(0, 7)
  const recentSum = recentSpend.reduce((acc, d) => acc + (num(d.spent) > 0 ? num(d.spent) : num(d.estimate)), 0)
  const burnPerDay = recentSpend.length ? round8(recentSum / recentSpend.length) : 0
  const balanceTotal =
    st.balance && Number.isFinite(Number(st.balance.total)) ? round8(Number(st.balance.total)) : null
  const daysLeft = balanceTotal != null && burnPerDay > 0 ? round8(balanceTotal / burnPerDay) : null
  const [fy, fm] = today.split('-').map((x) => Number(x))
  const daysInMonth = new Date(Date.UTC(fy, fm, 0)).getUTCDate()
  const monthLeftDays = Math.max(0, daysInMonth - Number(today.slice(8, 10)))
  const forecast = {
    burnPerDay,
    daysLeft,
    balance: balanceTotal,
    monthProjection: round8(monthSpent + burnPerDay * monthLeftDays),
    monthLeftDays
  }
  /* 余额口径比本机估算多花的部分：可能是别的客户端 / 别的 key 在用 → 提示「这笔不是我花的」 */
  const todaySpent = todayDay ? num(todayDay.spent) : 0
  const todayEstimate = todayDay ? num(todayDay.estimate) : 0
  const extraSpend = round8(todaySpent - todayEstimate)
  const external =
    extraSpend > 1 && todayEstimate > 0.3
      ? { amount: extraSpend, ratio: round8(extraSpend / Math.max(0.01, todayEstimate)) }
      : null
  /* 最近活跃的会话（面板「本对话」直接用） */
  let latestSession = null
  for (const sid of Object.keys(st.sessions || {})) {
    const s = st.sessions[sid]
    if (!s || typeof s !== 'object') continue
    if (!latestSession || num(s.lastAt) > num(latestSession.lastAt)) {
      latestSession = {
        id: sid,
        cost: round8(num(s.cost)),
        turns: num(s.turns),
        model: String(s.model || ''),
        lastAt: num(s.lastAt)
      }
    }
  }

  return {
    today: {
      date: today,
      spent: todayDay ? round8(num(todayDay.spent)) : 0,
      topup: todayDay ? round8(num(todayDay.topup)) : 0,
      estimate: todayDay ? round8(num(todayDay.estimate)) : 0,
      pendingAdjust: todayDay ? round8(num(todayDay.pendingAdjust)) : 0,
      base: todayDay && Number.isFinite(Number(todayDay.base)) ? round8(todayDay.base) : null,
      drift: todayDay ? round8(num(todayDay.estimate) - num(todayDay.spent)) : 0,
      count: todayDay && Array.isArray(todayDay.entries) ? todayDay.entries.length : 0,
      official: officialToday(st, now)
    },
    recent,
    totals: {
      spent: round8(totalSpent),
      topup: round8(totalTopup),
      estimate: round8(totalEstimate),
      last7Spent: round8(last7Spent),
      last7Estimate: round8(last7Estimate),
      turns: entryCount,
      days: Object.keys(st.days).length
    },
    models,
    month,
    session: latestSession,
    forecast,
    external,
    todayEntries: todayDay && Array.isArray(todayDay.entries) ? todayDay.entries.slice(-40).reverse() : []
  }
}

/** 当前所处的时段窗口（工作日 9–12、14–18 高峰，其余与周末空闲） */
function peakWindowAt(ts) {
  if (isWeekend(ts)) return { peak: false, text: '周末全天', short: '周末' }
  const h = bjParts(ts).hour
  if (h >= 9 && h < 12) return { peak: true, text: '09:00–12:00', short: '上午' }
  if (h >= 12 && h < 14) return { peak: false, text: '12:00–14:00', short: '午间' }
  if (h >= 14 && h < 18) return { peak: true, text: '14:00–18:00', short: '下午' }
  if (h >= 18) return { peak: false, text: '18:00–次日 09:00', short: '夜间' }
  return { peak: false, text: '00:00–09:00', short: '凌晨' }
}

function peakInfo(now) {
  const peak = isPeakAt(now)
  const next = nextSwitch(now)
  const cur = peakWindowAt(now)
  /* 切换后 1ms 落在下一段里，直接拿来标「下一段是什么」 */
  const after = peakWindowAt(next + 1000)
  const weekend = isWeekend(now)
  return {
    isPeak: peak,
    label: peak ? '高峰' : '空闲',
    short: cur.short,
    window: cur.text,
    rateLabel: peak ? '全价' : '5 折',
    discount: peak ? 1 : 0.5,
    nextChangeAt: next,
    secondsLeft: Math.max(0, Math.round((next - now) / 1000)),
    nextIsPeak: after.peak,
    nextLabel: after.peak ? '高峰' : '空闲',
    nextWindow: after.text,
    weekend,
    weekLabel: weekend ? '周末' : '工作日',
    serverNow: now
  }
}

/* ------------------------------------------------------------------ */
/* 天气（直连 Open-Meteo，零 token）                                    */
/* ------------------------------------------------------------------ */

/** 内置表里第 4 位是省/州，境外城市那里直接放国家名，靠这张表换成正式国名 */
const COUNTRY_BY_REGION = {
  香港: '中国香港',
  澳门: '中国澳门',
  台湾: '中国台湾',
  日本: '日本',
  韩国: '韩国',
  新加坡: '新加坡',
  英国: '英国',
  法国: '法国',
  德国: '德国',
  美国: '美国',
  澳大利亚: '澳大利亚',
  俄罗斯: '俄罗斯'
}

/** 「乌鲁木齐市 ئۈرۈمچى」这种双语名，取第一个中文片段当展示名 */
function cleanCityName(raw, fallback) {
  const s = String(raw || '').trim()
  if (!s) return String(fallback || '')
  const first = s.split(/\s+/)[0]
  if (/^[\u4e00-\u9fa5]{2,}$/.test(first)) return first
  return s
}

/** 内置城市表命中（含拼音/英文键）；命中就完全不用联网 */
function localCityLookup(name) {
  const raw = String(name || '').trim()
  if (!raw) return null
  const key = raw.toLowerCase().replace(/\s+/g, ' ').replace(/市$/, '').trim()
  const hit = CITY_COORDS[key] || CITY_COORDS[raw.replace(/市$/, '').trim()]
  if (!hit) return null
  const region = hit[3] || ''
  return {
    city: hit[2],
    region,
    country: COUNTRY_BY_REGION[region] || '中国',
    lat: hit[0],
    lon: hit[1],
    source: 'local'
  }
}

/** 源②：photon（komoot）。中文查询可用，返回 GeoJSON，按 OSM 类型挑最像城市的那条 */
async function photonGeocode(name) {
  const url = PHOTON_URL + '?q=' + encodeURIComponent(name) + '&limit=8'
  const j = await fetchJsonShort(url, GEOCODE_TIMEOUT_MS)
  const feats = Array.isArray(j && j.features) ? j.features : []
  const scored = []
  for (const f of feats) {
    const p = (f && f.properties) || {}
    const coords = (f && f.geometry && f.geometry.coordinates) || []
    const lat = num(coords[1])
    const lon = num(coords[0])
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue
    const kind = String(p.osm_value || p.type || '').toLowerCase()
    scored.push({
      rank: Object.prototype.hasOwnProperty.call(OSM_RANK, kind) ? OSM_RANK[kind] : 20,
      lat,
      lon,
      city: cleanCityName(p.name || p.city, name),
      region: String(p.state || p.county || ''),
      country: String(p.country || '')
    })
  }
  if (!scored.length) return null
  scored.sort((a, b) => a.rank - b.rank)
  const best = scored[0]
  return { city: best.city, region: best.region, country: best.country, lat: best.lat, lon: best.lon, source: 'photon' }
}

/** 源③：Open-Meteo 官方 geocoding（国内常连不上，只在 photon 也失败时试一次） */
async function openMeteoGeocode(name) {
  const url = GEOCODE_URL + '?name=' + encodeURIComponent(name) + '&count=1&language=zh&format=json'
  const j = await fetchJsonShort(url, GEOCODE_TIMEOUT_MS)
  const hit = j && Array.isArray(j.results) ? j.results[0] : null
  if (!hit) return null
  const lat = num(hit.latitude)
  const lon = num(hit.longitude)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  return {
    city: String(hit.name || name),
    region: String(hit.admin1 || ''),
    country: String(hit.country || ''),
    lat,
    lon,
    source: 'open-meteo'
  }
}

/**
 * 城市名 → 经纬度。返回 { loc } 或 { error: 'offline' | 'notfound' }：
 * offline = 所有网络源都连不上（网络问题，不是城市名问题），界面要分开提示。
 */
async function resolveCity(name) {
  const local = localCityLookup(name)
  if (local) return { loc: local }
  let networkTried = false
  let networkAnswered = false
  for (const fn of [photonGeocode, openMeteoGeocode]) {
    networkTried = true
    try {
      const loc = await fn(name)
      networkAnswered = true
      if (loc) return { loc }
    } catch {
      /* 这一源挂了就换下一个，两个都挂才算 offline */
    }
  }
  return { error: networkTried && !networkAnswered ? 'offline' : 'notfound' }
}

/** 兼容旧调用：只要坐标，失败返回 null */
async function geocodeCity(name) {
  const r = await resolveCity(name)
  return r && r.loc ? r.loc : null
}

function weatherAdvice(rain, max, min) {
  if (Number.isFinite(rain) && rain >= 55) return { zh: '降雨概率不低，出门把伞带上～', en: 'Rain is likely — take an umbrella.' }
  if (Number.isFinite(max) && max >= 33) return { zh: '有点热，记得多补水～', en: 'Pretty hot — keep hydrated.' }
  if (Number.isFinite(min) && min <= 2) return { zh: '有点冷，多穿一件再出门～', en: 'Chilly — add a layer.' }
  return null
}

/* ---------------- 备用天气源：wttr.in ----------------
   Open-Meteo 的预报域名在部分网络（比如手机热点、没开代理时）不可达；
   wttr.in 是免 key 的 JSON 源，直连通常能通。两个源并发请求，谁先成功用谁。 */

const WW_TO_WMO = {
  113: 0,
  116: 2,
  119: 3,
  122: 3,
  143: 45,
  248: 45,
  260: 45,
  176: 80,
  263: 51,
  266: 51,
  293: 61,
  296: 61,
  299: 63,
  302: 63,
  305: 65,
  308: 65,
  353: 80,
  356: 81,
  359: 82,
  179: 71,
  182: 73,
  185: 75,
  227: 71,
  230: 75,
  320: 71,
  323: 73,
  326: 75,
  329: 75,
  332: 75,
  335: 75,
  338: 75,
  200: 95,
  386: 95,
  389: 95,
  392: 95,
  395: 95
}

function wwCode(code) {
  const c = Number(code)
  return Object.prototype.hasOwnProperty.call(WW_TO_WMO, c) ? WW_TO_WMO[c] : null
}

/** 天气代号对不上时的兜底文案（wmoText(null) 会当成晴，这里不能用它） */
function wmoTextSafe(code) {
  return code == null ? { text: '天气未知', textEn: 'Unknown' } : wmoText(code)
}

function buildWeatherFromOpenMeteo(j, loc, now) {
  const cur = (j && j.current) || {}
  const daily = (j && j.daily) || {}
  const hourly = (j && j.hourly) || {}
  const pick0 = (arr) => (Array.isArray(arr) && arr.length ? num(arr[0]) : NaN)
  const curText = wmoTextSafe(cur.weather_code == null ? null : num(cur.weather_code))
  const dayCode = pick0(daily.weather_code)
  const dayText = wmoTextSafe(Number.isFinite(dayCode) ? dayCode : null)

  const times = Array.isArray(hourly.time) ? hourly.time : []
  const curTime = String(cur.time || '')
  let startAt = times.findIndex((t) => String(t) >= curTime)
  if (startAt < 0) startAt = 0
  const hours = []
  for (let i = startAt; i < times.length && hours.length < 6; i += 1) {
    const code = Array.isArray(hourly.weather_code) ? hourly.weather_code[i] : undefined
    hours.push({
      time: String(times[i]),
      hour: String(times[i]).slice(11, 16),
      temp: num(Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m[i] : NaN),
      rain: num(Array.isArray(hourly.precipitation_probability) ? hourly.precipitation_probability[i] : NaN),
      code: code == null ? null : num(code),
      text: wmoTextSafe(code == null ? null : num(code)).text,
      textEn: wmoTextSafe(code == null ? null : num(code)).textEn
    })
  }

  const rainToday = pick0(daily.precipitation_probability_max)
  const maxToday = pick0(daily.temperature_2m_max)
  const minToday = pick0(daily.temperature_2m_min)
  return {
    ok: true,
    at: now,
    location: loc,
    current: {
      temp: num(cur.temperature_2m),
      feels: num(cur.apparent_temperature),
      humidity: num(cur.relative_humidity_2m),
      wind: num(cur.wind_speed_10m),
      code: cur.weather_code == null ? null : num(cur.weather_code),
      text: curText.text,
      textEn: curText.textEn
    },
    today: {
      date: String((Array.isArray(daily.time) && daily.time[0]) || ''),
      max: maxToday,
      min: minToday,
      rain: rainToday,
      code: Number.isFinite(dayCode) ? dayCode : null,
      text: dayText.text,
      textEn: dayText.textEn
    },
    hours,
    advice: weatherAdvice(rainToday, maxToday, minToday),
    source: 'open-meteo',
    cached: false
  }
}

function buildWeatherFromWttr(j, loc, now) {
  const toNum = (v) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : NaN
  }
  const cur = (j && Array.isArray(j.current_condition) && j.current_condition[0]) || {}
  const days = (j && Array.isArray(j.weather)) ? j.weather : []
  const day0 = days[0] || {}
  const hourOf = (t) => Number(String(t == null ? '0' : t).padStart(4, '0').slice(0, 2))

  /* wttr 的 observation_time 是 UTC，不能直接用；按经纬度估算当地时间挑「接下来的几小时」 */
  const lon = Number(loc && loc.lon)
  const tzGuess = Number.isFinite(lon) ? Math.round(lon / 15) : 8
  const hourNow = (((new Date().getUTCHours() + tzGuess) % 24) + 24) % 24

  const entries = []
  for (const day of days) {
    const date = String((day && day.date) || '')
    const list = Array.isArray(day && day.hourly) ? day.hourly : []
    for (const h of list) entries.push({ date, at: hourOf(h.time), raw: h })
  }
  const upcoming = entries.filter((e) => e.at >= hourNow)
  const picked = (upcoming.length ? upcoming : entries).slice(0, 6)
  const hours = picked.map((e) => {
    const raw = e.raw || {}
    const code = wwCode(raw.weatherCode)
    const t = wmoTextSafe(code)
    return {
      time: e.date + ' ' + String(e.at).padStart(2, '0') + ':00',
      hour: String(e.at).padStart(2, '0') + ':00',
      temp: toNum(raw.tempC),
      rain: toNum(raw.chanceofrain),
      code,
      text: t.text,
      textEn: t.textEn
    }
  })

  const todayTheDay = String(day0.date || '')
  const todayHours = entries.filter((e) => e.date === todayTheDay)
  const rains = todayHours.map((e) => toNum((e.raw || {}).chanceofrain)).filter((n) => Number.isFinite(n))
  const rainToday = rains.length ? Math.max(...rains) : NaN
  const noon = todayHours.find((e) => e.at === 12) || todayHours[Math.floor(todayHours.length / 2)]
  const todayCode = noon ? wwCode((noon.raw || {}).weatherCode) : wwCode(cur.weatherCode)
  const curCode = wwCode(cur.weatherCode)
  const maxToday = toNum(day0.maxtempC)
  const minToday = toNum(day0.mintempC)
  const curText = wmoTextSafe(curCode)
  const dayText = wmoTextSafe(todayCode)

  return {
    ok: true,
    at: now,
    location: loc,
    current: {
      temp: toNum(cur.temp_C),
      feels: toNum(cur.FeelsLikeC),
      humidity: toNum(cur.humidity),
      wind: toNum(cur.windspeedKmph),
      code: curCode,
      text: curText.text,
      textEn: curText.textEn
    },
    today: {
      date: todayTheDay,
      max: maxToday,
      min: minToday,
      rain: rainToday,
      code: todayCode,
      text: dayText.text,
      textEn: dayText.textEn
    },
    hours,
    advice: weatherAdvice(rainToday, maxToday, minToday),
    source: 'wttr',
    cached: false
  }
}

async function fetchWeatherFromWttr(loc, now) {
  const url = 'https://wttr.in/' + encodeURIComponent(String(loc.lat) + ',' + String(loc.lon)) + '?format=j1'
  const j = await fetchJsonShort(url, 12000)
  const data = buildWeatherFromWttr(j, loc, now)
  const temp = Number(data && data.current && data.current.temp)
  if (!Number.isFinite(temp)) throw new Error('bad-wttr')
  return data
}

/**
 * 今日天气：只认设置里的 weatherCity（第一次用必须填，不再猜 IP）。
 * 结果在进程内缓存 10 分钟，force 可强制回源（同一城市重复点菜单不会重复打到公共 API）。
 */
async function getWeather(store, opts) {
  const force = !!(opts && opts.force)
  const asked = String((opts && opts.city) || (store.state.settings && store.state.settings.weatherCity) || '').trim()
  const now = Date.now()
  if (!asked) {
    return {
      ok: false,
      error: 'need-city',
      needCity: true,
      at: now,
      message: '还没告诉我你在哪座城市，填一下就能看天气啦～'
    }
  }
  const key = asked
  const cached = weatherCache.get(key)
  if (!force && cached && now - cached.at < WEATHER_TTL_MS) {
    return Object.assign({}, cached.data, { cached: true, ageMs: now - cached.at })
  }

  const resolved = await resolveCity(asked)
  const loc = resolved && resolved.loc
  if (!loc) {
    const offline = resolved && resolved.error === 'offline'
    return {
      ok: false,
      error: offline ? 'geocode-offline' : 'geocode-failed',
      needCity: false,
      message: offline
        ? '联网查「' + asked + '」的坐标没成功，检查一下网络再点一次？'
        : '没找到「' + asked + '」这个城市，换个写法试试？（例如 银川 或 Yinchuan）',
      at: now
    }
  }

  // geocoding 有时只给英文城市名（Tokyo / Yinchuan），能对上就换成中文
  const zhCity = CITY_ZH[String(loc.city || '').trim().toLowerCase()]
  if (zhCity && zhCity !== loc.city) loc = Object.assign({}, loc, { city: zhCity })

  const url =
    FORECAST_URL +
    '?latitude=' +
    loc.lat +
    '&longitude=' +
    loc.lon +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m' +
    '&hourly=temperature_2m,precipitation_probability,weather_code' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=2'

  /* 两个源并发：Open-Meteo 优先（数据更细），wttr.in 兜底（不依赖代理）。
     哪边先给出可用数据就用哪边，慢的那边自行超时，不会拖住这次请求。 */
  const openTask = fetchJsonShort(url).then((j) => buildWeatherFromOpenMeteo(j, loc, now))
  const wttrTask = fetchWeatherFromWttr(loc, now)
  let data
  try {
    data = await Promise.any([openTask, wttrTask])
  } catch (err) {
    const list = err && Array.isArray(err.errors) ? err.errors : [err]
    const reasons = list.map((e) => String((e && e.message) || e)).filter(Boolean)
    return {
      ok: false,
      error: 'forecast-failed',
      message: '天气服务没回应：' + (reasons.join('；') || String((err && err.message) || err)),
      at: now
    }
  }
  weatherCache.set(key, { at: now, data })
  return data
}


/* ------------------------------------------------------------------ */
/* 新版检查（GitHub Releases）                                          */
/* ------------------------------------------------------------------ */

/** 只认 x.y.z（可带 -pre），用来跟当前版本比大小 */
function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw || '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' }
}

/** > 0 表示 a 比 b 新 */
function compareSemver(a, b) {
  const x = parseSemver(a)
  const y = parseSemver(b)
  if (!x || !y) return 0
  if (x.major !== y.major) return x.major - y.major
  if (x.minor !== y.minor) return x.minor - y.minor
  if (x.patch !== y.patch) return x.patch - y.patch
  /* 同版本号时正式版比 pre-release 新 */
  if (!x.pre && y.pre) return 1
  if (x.pre && !y.pre) return -1
  if (x.pre === y.pre) return 0
  return x.pre < y.pre ? -1 : 1
}

/**
 * 查一次新版：成功缓存 6 小时，失败 30 分钟后重试。网络/限流失败都只是写进状态，
 * 不影响挂件本身；结果落盘，重启不会立刻再打一次 GitHub。
 */
/** 从 Release 附件里挑 zip 的直链；没有就返回空，客户端回退到 Releases 页面 */
function releaseAssetUrl(rel) {
  const assets = rel && Array.isArray(rel.assets) ? rel.assets : []
  const zip = assets.find((a) => a && /\.zip$/i.test(String(a.name || '')))
  return zip && zip.browser_download_url ? String(zip.browser_download_url) : ''
}

/** 从 npm（优先国内镜像）拿最新版本和 tarball；不依赖 GitHub */
async function fetchNpmUpdate() {
  const results = await Promise.all(
    NPM_META_URLS.map(async (url) => {
      try {
        const meta = await fetchJsonShort(url, 8000)
        const version = String((meta && meta.version) || '').trim()
        const tarball = String((meta && meta.dist && meta.dist.tarball) || '').trim()
        if (!/^\d+\.\d+\.\d+/.test(version) || !/^https?:\/\//i.test(tarball)) return null
        return {
          version,
          tarball,
          publishedAt: (meta && meta.time && meta.time.modified) || null
        }
      } catch {
        return null
      }
    })
  )
  let best = null
  for (const item of results) {
    if (!item) continue
    if (!best || compareSemver(item.version, best.version) > 0) best = item
  }
  if (best) return best
  throw new Error('npm-unavailable')
}

/** 正常安装的包才自动覆盖；link/开发目录只下载，绝不动源码 */
function installUpdatePackage(file) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  try {
    if (path.basename(path.dirname(root)) !== 'node_modules') {
      return { installed: false, reason: 'linked-or-dev' }
    }
    if (fs.lstatSync(root).isSymbolicLink()) return { installed: false, reason: 'linked-or-dev' }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ds-whale-up-'))
    try {
      execFileSync('tar', ['-xzf', file, '-C', tmp], { stdio: 'ignore', timeout: 60000 })
      const pkg = path.join(tmp, 'package')
      if (!fs.existsSync(pkg)) return { installed: false, reason: 'bad-package' }
      fs.cpSync(pkg, root, { recursive: true, force: true })
      return { installed: true, restartRequired: true }
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {}
    }
  } catch (err) {
    return { installed: false, reason: 'install-failed', error: String((err && err.message) || err) }
  }
}

async function checkUpdate(store, force) {
  const st = store.state
  const prev = st.update || null
  const now = Date.now()
  const ttl = prev && prev.error ? UPDATE_RETRY_MS : UPDATE_TTL_MS
  if (!force && prev && prev.at && now - prev.at < ttl) return prev
  if (st.updateBusy) return prev
  st.updateBusy = true
  try {
    /* 先用 npm：国内镜像不挂代理也能用，顺便拿到 tarball 直链 */
    let npm = null
    try {
      npm = await fetchNpmUpdate()
    } catch {}
    if (npm) {
      st.update = {
        at: now,
        latest: npm.version,
        tag: 'v' + npm.version,
        url: NPM_PAGE + npm.version,
        assetUrl: npm.tarball,
        tarballUrl: npm.tarball,
        publishedAt: npm.publishedAt || null,
        hasUpdate: compareSemver(npm.version, PKG_VERSION) > 0,
        current: PKG_VERSION,
        error: null,
        source: 'npm'
      }
      store.schedule()
      return st.update
    }

    /* npm 全挂再退回 GitHub（只用来报版本，不保证能下载） */
    const list = await fetchJsonShort(RELEASES_URL, 8000)
    if (!Array.isArray(list)) throw new Error('bad-payload')
    let best = null
    for (const rel of list) {
      if (!rel || rel.draft) continue
      const tag = String(rel.tag_name || rel.name || '').trim()
      if (!parseSemver(tag)) continue
      if (!best || compareSemver(tag, best.tag) > 0) {
        best = {
          tag,
          url: String(rel.html_url || RELEASES_PAGE),
          assetUrl: releaseAssetUrl(rel),
          publishedAt: rel.published_at || null
        }
      }
    }
    const latest = best ? best.tag.replace(/^v/, '') : ''
    st.update = {
      at: now,
      latest,
      tag: best ? best.tag : '',
      url: best ? best.url : RELEASES_PAGE,
      assetUrl: best ? best.assetUrl : '',
      tarballUrl: '',
      publishedAt: best ? best.publishedAt : null,
      hasUpdate: !!latest && compareSemver(latest, PKG_VERSION) > 0,
      current: PKG_VERSION,
      error: null,
      source: 'github'
    }
    store.schedule()
    return st.update
  } catch (err) {
    st.update = {
      at: now,
      latest: (prev && prev.latest) || '',
      tag: (prev && prev.tag) || '',
      url: (prev && prev.url) || RELEASES_PAGE,
      assetUrl: (prev && prev.assetUrl) || '',
      tarballUrl: (prev && prev.tarballUrl) || '',
      publishedAt: (prev && prev.publishedAt) || null,
      hasUpdate: !!(prev && prev.hasUpdate),
      current: PKG_VERSION,
      source: (prev && prev.source) || '',
      error: String((err && err.message) || err)
    }
    store.schedule()
    return st.update
  } finally {
    st.updateBusy = false
  }
}

function statePayload(ctx, store, extra) {
  const st = store.state
  const now = Date.now()
  const agg = aggregate(store)
  /* 账号币种：官网余额 / 用量返回什么就展示什么，金额不换算 */
  const currency = String(
    (st.balance && st.balance.currency) || (st.official && st.official.currency) || 'CNY'
  ).toUpperCase()
  const currencyUnit = currency === 'CNY' ? '元' : currency
  const tierModel = 'deepseek-flash'
  const peak = peakInfo(now)
  const table = PRICE[priceTier(tierModel)]
  const slot = peak.isPeak ? 1 : 0
  return Object.assign(
    {
      ok: true,
      version: PKG_VERSION,
      update: st.update || null,
      settings: Object.assign({}, st.settings),
      desktop: st.desktop || null,
      live: livePublic(store.live),
      sounds: soundPayload(store),
      avatars: avatarPayload(store),
      balance: st.balance,
      currency: currency,
      balanceAge: st.balanceFetchedAt ? now - st.balanceFetchedAt : null,
      balanceError: st.balanceError,
      peak: peak,
      price: {
        currency: currency,
        unit: currencyUnit + ' / 百万 tokens',
        slot: peak.isPeak ? 'peak' : 'idle',
        flash: {
          hit: table.hit[slot],
          miss: table.miss[slot],
          out: table.out[slot]
        },
        pro: {
          hit: PRICE.pro.hit[slot],
          miss: PRICE.pro.miss[slot],
          out: PRICE.pro.out[slot]
        }
      },
      today: agg.today,
      month: agg.month,
      session: agg.session,
      forecast: agg.forecast,
      external: agg.external,
      recent: agg.recent,
      totals: agg.totals,
      models: agg.models,
      todayEntries: agg.todayEntries,
      lastTurn: st.lastTurn,
      links: st.links || null,
      official: officialToday(st, now),
      officialRaw: st.official || null,
      configUser: st.configUser || null,
      configProbe: st.configProbe || null,
      settingsPage: st.settingsPage || null,
      schema: schemaDiagnostics(),
      configEntries: configEntryDiagnostics(ctx),
      clientInfo: st.clientInfo || null,
      dataFile: path.join(dataHome(), DATA_FILE_NAME),
      dataHome: dataHome(),
      dataDirConfigured: String((st.settings && st.settings.dataDir) || ''),
      priceTable: priceTableState,
      dataHealth: Object.assign({}, store.dataHealth ? store.dataHealth() : null, {
        backups: store.backups
          ? store.backups().map((b) => ({ name: b.name, bytes: b.bytes, mtime: b.mtime }))
          : []
      })
    },
    extra || {}
  )
}

/* ------------------------------------------------------------------ */
/* 路由 */
/* ------------------------------------------------------------------ */

/** 通知文本清洗：单行、去引号、限长（PowerShell 单引号转义，别让用户文案跑进代码） */
function sanitizeNotifyText(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/['"]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/**
 * 宿主侧 Windows 通知：PowerShell 托盘气泡（NotifyIcon）。
 * 不依赖浏览器 Notification 权限、也不需要 AppUserModelID；失败只回错误，不影响挂件。
 */
/** 系统的 Toast 总开关：0 表示 Windows 通知被关掉，任何 App（包括 DSH）都弹不出来 */
function windowsToastEnabled() {
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications', '/v', 'ToastEnabled'],
      { windowsHide: true, encoding: 'utf8' }
    )
    const m = /ToastEnabled\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(String(out || ''))
    return m ? Number.parseInt(m[1], 16) !== 0 : null
  } catch {
    return null
  }
}

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function runPowershell(script) {
  return new Promise((resolve) => {
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      resolve(r)
    }
    try {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 20000 },
        (err) => {
          if (err) finish({ ok: false, error: String((err && err.message) || err).slice(0, 200) })
          else finish({ ok: true })
        }
      )
      if (child && typeof child.unref === 'function') child.unref()
      const t = setTimeout(() => finish({ ok: true, pending: true }), 1500)
      if (t && typeof t.unref === 'function') t.unref()
    } catch (err) {
      finish({ ok: false, error: String((err && err.message) || err).slice(0, 200) })
    }
  })
}

function sendWindowsToast(title, body) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'unsupported-platform' })
  /* 总开关关着就别发：宿主要能把原因回给设置页，而不是假装成功 */
  if (windowsToastEnabled() === false) return Promise.resolve({ ok: false, error: 'windows-toast-disabled' })
  const aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  const xml = '<toast><visual><binding template="ToastText02"><text id="1">' + xmlEscape(title) + '</text><text id="2">' + xmlEscape(body) + '</text></binding></visual></toast>'
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    "$xml.LoadXml('" + xml.replace(/'/g, "''") + "')",
    '$t = [Windows.UI.Notifications.ToastNotification]::new($xml)',
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + aumid + "').Show($t)"
  ].join('; ')
  return runPowershell(script)
}

function sendWindowsBalloon(title, body) {
  const q = (s) => String(s).replace(/'/g, "''")
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    "$n.ShowBalloonTip(6000, '" + q(title) + "', '" + q(body) + "', [System.Windows.Forms.ToolTipIcon]::Info)",
    'Start-Sleep -Seconds 7',
    '$n.Visible = $false',
    '$n.Dispose()'
  ].join('; ')
  return runPowershell(script)
}

function sendWindowsToastCompat(title, body) {
  return sendWindowsToast(title, body).then((r) => (r && r.ok ? r : sendWindowsBalloon(title, body)))
}

function makeRoutes(ctx, store) {
  const routes = []
  let desktop = null

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/client-hello`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      store.state.clientInfo = {
        at: Date.now(),
        build: typeof body.build === 'string' ? body.build.slice(0, 40) : null,
        mood: typeof body.mood === 'string' ? body.mood.slice(0, 20) : null,
        bubble: typeof body.bubble === 'string' ? body.bubble.slice(0, 20) : null,
        px: num(body.px) || null,
        notify: typeof body.notify === 'string' ? body.notify.slice(0, 20) : null
      }
      store.schedule()
      writeJson(res, 200, { ok: true })
    }
  })

  /* 桌面通知：浏览器 Notification 在 Electron 里经常静默不弹，改由宿主直接推 Windows 通知 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/notify`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const title = sanitizeNotifyText(body.title, 80) || 'dsh-ds-whale'
      const text = sanitizeNotifyText(body.body, 220)
      const result = await sendWindowsToastCompat(title, text)
      writeJson(res, 200, result)
    }
  })

  /* 打开 Windows 通知设置（ToastEnabled 被关时让用户一键跳过去） */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/open-notify-settings`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      try {
        execFile('cmd.exe', ['/c', 'start', '', 'ms-settings:notifications'], { windowsHide: true }, () => {})
        writeJson(res, 200, { ok: true })
      } catch (err) {
        writeJson(res, 200, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/avatar.png`,
    handler: (req, res) => {
      const url = String(req.url || '')
      const size = /[?&]size=128\b/.test(url) ? 128 : 512
      /* 默认形象的 URL 统一带 v=d1（老版本是 0/5/6）：这些值只发包内 assets。
         用户上传的图永远带 rev，不会被缓存到默认 URL 上；恢复默认后立刻回内置图。 */
      const vMatch = /[?&]v=([^&]*)/.exec(url)
      const v = vMatch ? decodeURIComponent(vMatch[1]) : ''
      const packageOnly = v === '0' || v === 'd1' || v === '5' || v === '6'
      const moodMatch = /[?&]mood=([a-z]+)\b/.exec(url)
      const mood = moodMatch ? moodMatch[1] : 'calm'
      const moodFile = MOOD_FILES[mood] || null
      const name = moodFile
        ? size === 128
          ? moodFile.replace(/\.png$/, '-128.png')
          : moodFile
        : size === 128
          ? 'whale-128.png'
          : 'whale.png'
      const asset = readAsset(name, { packageOnly }) || nextAsset(moodFile, size, { packageOnly })
      if (!asset) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('avatar missing')
        return
      }
      // 允许浏览器缓存，但每次回源校验 ETag —— 换图后 F5 立刻看到新形象
      const inm = req.headers['if-none-match']
      if (inm && String(inm) === asset.etag) {
        res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': asset.buf.length,
        etag: asset.etag,
        'cache-control': 'no-cache',
        'referrer-policy': 'no-referrer'
      })
      res.end(asset.buf)
    }
  })

  /* 自定义音效：按场景取文件。rev 变了就是换了文件，客户端用它当缓存键 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/sound`,
    handler: (req, res) => {
      if (!guard(req, res, { write: false })) return
      const url = String(req.url || '')
      const hit = /[?&]scene=([a-z]+)\b/.exec(url)
      const scene = hit ? hit[1] : ''
      const meta = scene && store.state.sounds ? store.state.sounds[scene] : null
      let buf = null
      let st = null
      if (meta) {
        try {
          st = fs.statSync(soundFile(scene))
          buf = fs.readFileSync(soundFile(scene))
        } catch {}
      }
      if (!meta || !buf || !buf.length) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' })
        res.end('sound missing')
        return
      }
      const etag = '"' + String(meta.rev || soundRevOf(st)) + '"'
      const inm = req.headers['if-none-match']
      if (inm && String(inm) === etag) {
        res.writeHead(304, { etag, 'cache-control': 'no-cache' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': String(meta.mime || 'audio/wav'),
        'content-length': buf.length,
        etag,
        'cache-control': 'no-cache',
        'referrer-policy': 'no-referrer'
      })
      res.end(buf)
    }
  })

  /* 上传音效：JSON + base64（1MB 的音频 base64 后约 1.4MB，单独给 3MB 上限） */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/sound/upload`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const fail = (error, extra) =>
        writeJson(res, 200, Object.assign({ ok: false, error, sounds: soundPayload(store) }, extra || {}))
      const body = await readJsonBody(req, SOUND_BODY_LIMIT)
      if (!body || typeof body !== 'object') {
        fail('body-too-large-or-invalid', { limit: SOUND_MAX_BYTES })
        return
      }
      const scene = String(body.scene || '')
      if (!SOUND_SCENES.includes(scene)) {
        fail('bad-scene')
        return
      }
      let data = typeof body.data === 'string' ? body.data : ''
      const comma = data.indexOf('base64,')
      if (comma >= 0) data = data.slice(comma + 7)
      let buf = null
      try {
        buf = Buffer.from(data, 'base64')
      } catch {}
      if (!buf || !buf.length) {
        fail('empty-file')
        return
      }
      if (buf.length > SOUND_MAX_BYTES) {
        fail('too-large', { size: buf.length, limit: SOUND_MAX_BYTES })
        return
      }
      /* 文件头认不出音频、且自报的 mime 也不是 audio/* → 直接拒，别存一个放不出来的文件 */
      const declared = String(body.mime || '')
      if (!detectSoundMime(buf) && !/^audio\/[a-z0-9.+-]+$/i.test(declared)) {
        fail('unsupported-type', { mime: declared.slice(0, 40) })
        return
      }
      let meta = null
      try {
        meta = writeSoundFile(scene, buf)
      } catch (err) {
        fail('write-failed', { detail: String((err && err.message) || err).slice(0, 120) })
        return
      }
      /* 认得出文件头就用文件头的类型；认不出但用户/浏览器说是 audio/*，就按它报的存 */
      const detected = detectSoundMime(buf)
      if (detected) meta.mime = detected
      else if (/^audio\/[a-z0-9.+-]+$/i.test(declared)) meta.mime = declared.toLowerCase().slice(0, 40)
      const name = String(body.name || scene)
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 80)
      store.state.sounds[scene] = {
        name: name || scene,
        mime: meta.mime,
        size: meta.size,
        at: meta.at,
        rev: meta.rev
      }
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { patched: ['sound:' + scene] }))
    }
  })

  /* 上传立绘：浏览器负责去白底 / 裁切 / 缩放，宿主只校验 PNG 再落盘。
     一次带上 512 / 128（calm 还有 64），三张必须是同一次处理的产物。 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/avatar/upload`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const fail = (error, extra) =>
        writeJson(res, 200, Object.assign({ ok: false, error, avatars: avatarPayload(store) }, extra || {}))
      const body = await readJsonBody(req, AVATAR_BODY_LIMIT)
      if (!body || typeof body !== 'object') {
        fail('body-too-large-or-invalid', { limit: AVATAR_BODY_LIMIT })
        return
      }
      const mood = String(body.mood || '')
      if (!AVATAR_MOODS.includes(mood)) {
        fail('bad-mood')
        return
      }
      const base = avatarBase(mood)
      if (!base) {
        fail('bad-mood')
        return
      }
      const plan = [
        { field: 'big', size: 512, name: base + '.png' },
        { field: 'small', size: 128, name: base + '-128.png' }
      ]
      if (mood === 'calm') plan.push({ field: 'tiny', size: 64, name: base + '-64.png' })
      const files = []
      for (const item of plan) {
        const buf = decodePngBase64(body[item.field])
        if (!buf) {
          fail('empty-file', { field: item.field })
          return
        }
        if (buf.length > AVATAR_MAX_BYTES) {
          fail('too-large', { field: item.field, size: buf.length, limit: AVATAR_MAX_BYTES })
          return
        }
        const info = pngSizeOf(buf)
        if (!info) {
          fail('not-png', { field: item.field })
          return
        }
        if (info.width !== item.size || info.height !== item.size) {
          fail('bad-size', { field: item.field, width: info.width, height: info.height, expect: item.size })
          return
        }
        files.push({ name: item.name, buf })
      }
      try {
        for (const file of files) writeAvatarFile(file.name, file.buf)
      } catch (err) {
        fail('write-failed', { detail: String((err && err.message) || err).slice(0, 120) })
        return
      }
      const big = files[0]
      let st = null
      try {
        st = fs.statSync(path.join(avatarDir(), big.name))
      } catch {}
      const name = String(body.name || 'avatar-' + mood + '.png')
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 80)
      store.state.avatars[mood] = {
        name: name || big.name,
        size: st ? st.size : big.buf.length,
        at: st ? Math.round(st.mtimeMs) : Date.now(),
        rev: st ? Math.round(st.mtimeMs).toString(36) + '-' + st.size.toString(36) : ''
      }
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { patched: ['avatar:' + mood] }))
    }
  })

  /* 恢复默认立绘：删掉用户目录里的覆盖图，回落到包内 assets */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/avatar/reset`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const mood = String(body.mood || '')
      if (!AVATAR_MOODS.includes(mood)) {
        writeJson(res, 200, { ok: false, error: 'bad-mood', avatars: avatarPayload(store) })
        return
      }
      removeAvatarFiles(mood)
      delete store.state.avatars[mood]
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { patched: ['avatar:' + mood] }))
    }
  })

  /* 恢复默认提示音：删文件 + 删元数据 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/sound/reset`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const scene = String(body.scene || '')
      if (!SOUND_SCENES.includes(scene)) {
        writeJson(res, 200, { ok: false, error: 'bad-scene', sounds: soundPayload(store) })
        return
      }
      removeSoundFile(scene)
      delete store.state.sounds[scene]
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { patched: ['sound:' + scene] }))
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/state`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      const body = (await readJsonBody(req)) || {}
      try {
        syncAuthoredSettings(ctx, store, body.refresh === true)
      } catch {}
      await Promise.all([ensureFresh(ctx, store, body.refresh === true), ensureOfficialFresh(ctx, store, body.refresh === true)])
      if (!store.state.links) await fetchAccountLinks(ctx, store)
      writeJson(res, 200, statePayload(ctx, store))
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/refresh`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      await Promise.all([kickBalance(ctx, store, true), fetchOfficialUsage(ctx, store, true)])
      writeJson(res, 200, statePayload(ctx, store))
    }
  })

  /* 当前思考 / 对话：小气泡打开时用这个轻量接口高速轮询（不进主 /state 的慢请求） */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/live`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      try {
        await readJsonBody(req)
      } catch {}
      writeJson(res, 200, { ok: true, live: livePublic(store.live) })
    }
  })

  /* 「思考与对话」气泡里的输入框：把消息送进当前 DSH 会话，功能和 Harness 的输入框一致 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/prompt`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      let body = {}
      try {
        body = (await readJsonBody(req)) || {}
      } catch {}
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) {
        writeJson(res, 200, { ok: false, error: 'empty' })
        return
      }
      if (text.length > 8000) {
        writeJson(res, 200, { ok: false, error: 'too-long' })
        return
      }
      const live = store.live
      const sessionId = live && live.currentId
      if (!sessionId) {
        writeJson(res, 200, { ok: false, error: 'no-session' })
        return
      }
      try {
        let sessionController = null
        try {
          sessionController = ctx.sessionController
        } catch {}
        if (!sessionController && typeof ctx.get === 'function') {
          try {
            sessionController = ctx.get('sessionController')
          } catch {}
        }
        if (!sessionController || typeof sessionController.prompt !== 'function') {
          writeJson(res, 200, { ok: false, error: 'session-service-unavailable' })
          return
        }
        const requestId =
          typeof globalThis.crypto === 'object' && typeof globalThis.crypto.randomUUID === 'function'
            ? globalThis.crypto.randomUUID()
            : 'whale-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
        const controller = new AbortController()
        const result = await sessionController.prompt(
          {
            requestId,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }]
          },
          controller.signal
        )
        if (result && result.accepted) {
          writeJson(res, 200, { ok: true, accepted: true, sessionId })
        } else {
          writeJson(res, 200, { ok: false, error: 'not-accepted', sessionId })
        }
      } catch (err) {
        const message = String((err && (err.message || err.code)) || err || 'send-failed')
        writeJson(res, 200, {
          ok: false,
          error: (err && err.code) || 'send-failed',
          message: message.slice(0, 300),
          sessionId
        })
      }
    }
  })

  /* 桌面挂件开关：主窗口菜单里的「放到桌面」和桌面窗口里的「收回 Harness」走这里 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/desktop`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const action = String(body.action || 'status')
      try {
        if (action === 'open') {
          await desktop.open({ anchorX: num(body.anchorX), anchorY: num(body.anchorY) })
        } else if (action === 'close') {
          desktop.close('user')
        }
      } catch (err) {
        try {
          store.state.desktop = Object.assign({}, store.state.desktop || {}, {
            supported: !!desktop.electronPath,
            open: false,
            busy: false,
            error: 'desktop-action-failed:' + String((err && err.message) || err).slice(0, 120)
          })
        } catch {}
      }
      writeJson(res, 200, statePayload(ctx, store))
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/weather`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      const body = (await readJsonBody(req)) || {}
      const payload = await getWeather(store, {
        force: body.force === true,
        city: typeof body.city === 'string' ? body.city : ''
      })
      writeJson(res, 200, payload)
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/data/pick`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      try {
        const picked = await pickDirectory()
        if (!picked) {
          writeJson(res, 200, { ok: false, error: 'cancelled' })
          return
        }
        writeJson(res, 200, { ok: true, path: picked })
      } catch (err) {
        writeJson(res, 200, { ok: false, error: 'dialog-failed', detail: String((err && err.message) || err).slice(0, 160) })
      }
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/settings`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      // config：优先写进 profile patch（DSH 设置页看到的那一层，重启也在），
      // 但不管 settings 服务在不在、写没写成功，都再写一遍运行时 settings，
      // 保证「设置」按钮点了就生效——否则某些 DSH 版本上会静默失败（点完像没存）。
      if (body.config && typeof body.config === 'object') {
        const authored = pickConfig(body.config)
        const settings = svc(ctx, 'settings')
        let viaConfig = false
        /* 写 profile 失败不算「保存失败」：运行时值下面照写，用户这次拖动是生效的；
           只是重启后可能回退。用 warning 单独回给前端，别混进 error（error 是硬失败）。 */
        let warning = null
        if (!Object.keys(authored).length) {
          writeJson(res, 200, statePayload(ctx, store, { patched: [], viaConfig: false, error: 'nothing-to-write' }))
          return
        }
        if (settings && typeof settings.update === 'function') {
          const written = await writeProfileSettings(settings, authored)
          viaConfig = written.ok
          if (!written.ok) warning = 'profile-write-failed: ' + String(written.error || '').slice(0, 300)
        } else {
          warning = 'no-settings-service'
        }
        /* 顺序很关键：先让 profile 层合进来，再盖上这次真正要写的值。
           反过来的话，describe 若返回的还是旧值，会把用户刚填的城市盖回空。 */
        syncAuthoredSettings(ctx, store, true)
        Object.assign(store.state.settings, authored)
        applyPriceTable(store.state.settings.priceJson)
        store.schedule()
        writeJson(res, 200, statePayload(ctx, store, { patched: Object.keys(authored), viaConfig, warning }))
        return
      }
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : body
      const cleaned = cleanupSettings(patch || {})
      Object.assign(store.state.settings, cleaned)
      applyPriceTable(store.state.settings.priceJson)
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { patched: Object.keys(cleaned) }))
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/ledger`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const action = String(body.action || '')
      if (action === 'clear-today') {
        const key = dayKey(Date.now())
        const day = ensureDay(store, key)
        day.spent = 0
        day.topup = 0
        day.pendingAdjust = 0
        day.estimate = 0
        day.entries = []
      } else if (action === 'clear-all') {
        store.state.days = {}
      } else if (action === 'ack-adjust') {
        const key = dayKey(Date.now())
        ensureDay(store, key).pendingAdjust = 0
      } else if (action === 'rebaseline') {
        store.state.obs = null
      } else if (action === 'restore-backup') {
        const restored = store.restoreBackup(String(body.name || ''))
        writeJson(res, 200, statePayload(ctx, store, { action, restore: restored }))
        return
      }
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { action }))
    }
  })

  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/history`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      const body = (await readJsonBody(req)) || {}
      const query = String(body.query || '').trim().toLowerCase()
      const date = String(body.date || '').trim()
      const out = []
      const keys = Object.keys(store.state.days).sort().reverse()
      for (const key of keys) {
        if (date && key !== date) continue
        const day = store.state.days[key]
        if (!day || !Array.isArray(day.entries)) continue
        for (let i = day.entries.length - 1; i >= 0; i -= 1) {
          const e = day.entries[i]
          if (!e) continue
          if (query) {
            const hay = `${e.model || ''} ${key} ${e.tier || ''}`.toLowerCase()
            if (!hay.includes(query)) continue
          }
          out.push(Object.assign({ date: key }, e))
          if (out.length >= 300) break
        }
        if (out.length >= 300) break
      }
      let sum = 0
      const models = new Map()
      for (const e of out) {
        sum += num(e.cost)
        const name = e.model || 'unknown'
        const acc = models.get(name) || { model: name, cost: 0, count: 0 }
        acc.cost = round8(acc.cost + num(e.cost))
        acc.count += 1
        models.set(name, acc)
      }
      writeJson(res, 200, {
        ok: true,
        entries: out,
        sum: round8(sum),
        count: out.length,
        models: Array.from(models.values()).sort((a, b) => b.cost - a.cost)
      })
    }
  })

  /* 手动检查新版：设置页里那颗「检查更新」按钮走这里 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/update`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      await checkUpdate(store, true)
      writeJson(res, 200, statePayload(ctx, store))
    }
  })

  /* 由插件自己下载并尝试安装更新包：npm tarball 优先（国内镜像），不跳页面 */
  routes.push({
    kind: 'exact',
    path: `${API_PREFIX}/update/download`,
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      try {
        const info = await checkUpdate(store, false)
        if (!info || !info.hasUpdate) {
          writeJson(res, 200, { ok: false, error: 'no-update' })
          return
        }
        let tarball = String(info.tarballUrl || '')
        if (!/\.tgz($|\?)/i.test(tarball)) {
          const npm = await fetchNpmUpdate()
          tarball = npm.tarball
        }
        const buf = await fetchBuffer(tarball, 60000)
        const dir = path.join(dataHome(), 'dsh-ds-whale-update')
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, 'dsh-ds-whale-' + info.latest + '.tgz')
        fs.writeFileSync(file, buf)
        const install = installUpdatePackage(file)
        writeJson(res, 200, Object.assign({ ok: true, version: info.latest, file, bytes: buf.length }, install))
      } catch (err) {
        writeJson(res, 200, { ok: false, error: String((err && err.message) || err) })
      }
    }
  })

  /* 导出：csv（Excel 直接开）/ json（完整账本，可再导入） */
  routes.push({
    kind: 'exact',
    path: API_PREFIX + '/export',
    handler: async (req, res) => {
      if (!guard(req, res, { write: false })) return
      const hit = /[?&]format=([a-z]+)/.exec(String(req.url || ''))
      const format = hit && hit[1] === 'json' ? 'json' : 'csv'
      const stamp = dayKey(Date.now())
      if (format === 'json') {
        const payload = {
          format: 'dsh-ds-whale-ledger',
          v: 1,
          version: PKG_VERSION,
          exportedAt: new Date().toISOString(),
          days: store.state.days,
          settings: store.state.settings
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="dsh-ds-whale-' + stamp + '.json"',
          'cache-control': 'no-store'
        })
        res.end(JSON.stringify(payload, null, 2))
        return
      }
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="dsh-ds-whale-' + stamp + '.csv"',
        'cache-control': 'no-store'
      })
      res.end(ledgerCsv(ledgerRows(store.state.days)))
    }
  })

  /* 导入：合并去重；金额字段取两边较大值（口径不同，直接相加会重复计费） */
  routes.push({
    kind: 'exact',
    path: API_PREFIX + '/import',
    handler: async (req, res) => {
      if (!guard(req, res, { write: true })) return
      const body = (await readJsonBody(req)) || {}
      const incoming = body.data && typeof body.data === 'object' ? body.data : body
      const days = incoming.days
      if (!days || typeof days !== 'object') {
        writeJson(res, 200, { ok: false, error: 'no-days' })
        return
      }
      const merged = mergeImportedDays(store, days)
      store.schedule()
      writeJson(res, 200, statePayload(ctx, store, { imported: merged }))
    }
  })

  /* 桌面挂件：独立 Electron 全屏透明覆盖层 + 只监听回环地址的小服务。
     桌面窗口直接挂载同一份 WhaleDock，所有接口都复用上面这组路由，功能和 Harness 里完全一致。
     生命周期挂在路由的 effect 上：插件卸载 / 热重载时把窗口收掉；desktopMode 留着，重启会自己回来。 */
  desktop = createDesktopManager({
    store,
    getState: () => statePayload(ctx, store),
    refreshNow: async () => {
      await Promise.all([kickBalance(ctx, store, true), fetchOfficialUsage(ctx, store, true)])
      return statePayload(ctx, store)
    },
    getAvatar: (mood, size, rev) => avatarAssetFor(mood, size, rev),
    routes,
    dataHome: () => dataHome(),
    dshHome: dshHome(),
    logger: (line) => {
      try {
        console.log(line)
      } catch {}
    }
  })
  routes.desktop = desktop

  return routes
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

export const __internals = {
  PRICING,
  createStore,
  aggregate,
  ledgerRows,
  ledgerCsv,
  mergeImportedDays,
  listBackups,
  rotateBackup,
  backupFileOf,
  priceTier,
  sanitizeNotifyText,
  windowsToastEnabled,
  parsePriceTable,
  applyPriceTable,
  effectivePricing: () => PRICE,
  dayKey,
  dayStart,
  isWeekend,
  isPeakAt,
  nextSwitch,
  peakWindowAt,
  peakInfo,
  costOf,
  usageNumbers,
  bjDayStartSec,
  bjHourEndSec,
  officialToday,
  fetchOfficialUsage,
  ensureOfficialFresh,
  fetchPlatformSession,
  normalizeApiBalance,
  normalizeAccountBalance,
  cleanupSettings,
  enqueueSettingsWrite,
  writerLockFromError,
  clearLeakedWriterLock,
  writeProfileSettings,
  getWeather,
  geocodeCity,
  resolveCity,
  localCityLookup,
  photonGeocode,
  openMeteoGeocode,
  weatherAdvice,
  dshHome,
  /* 外部接口/代理（导出给测试用） */
  systemProxy,
  proxyReachable,
  proxyAgent,
  httpsJson,
  fetchJsonShort,
  fetchJsonDirect,
  /* 自定义立绘（导出给测试/诊断用，不在插件运行时依赖） */
  AVATAR_MOODS,
  AVATAR_MAX_BYTES,
  AVATAR_DIR_NAME,
  avatarDir,
  avatarPayload,
  avatarFileNames,
  pngSizeOf,
  /* 自定义音效（导出给测试/诊断用，不在插件运行时依赖） */
  SOUND_SCENES,
  SOUND_MAX_BYTES,
  soundDir,
  sniffSoundMime,
  detectSoundMime,
  soundPayload,
  readJsonBody,
  createStore,
  makeRoutes,
  dataHome,
  setDataHome,
  resolveDataHome,
  migrateDataHome,
  /* 异常轮次 / 新版检查（导出给测试用） */
  recentTurnCosts,
  anomalyOfTurn,
  wireUsageTracking,
  wireLiveTracking,
  recoverPendingTurns,
  parseSemver,
  compareSemver,
  checkUpdate,
  fetchNpmUpdate,
  fetchBuffer,
  httpsBuffer,
  installUpdatePackage,
  PKG_VERSION
}

export function apply(ctx, config) {
  /* 先定数据根，再加载账本：设置里的 dataDir 要在 createStore 之前生效 */
  const dataDir = resolveDataHome(ctx, config)
  setDataHome(dataDir)
  try {
    migrateDataHome(dshHome(), dataDir)
  } catch {}
  const store = createStore(path.join(dataHome(), DATA_FILE_NAME))

  // 设置页（DSH Settings 里的自动表单）里的值，以用户真正填过的那层为准
  try {
    syncAuthoredSettings(ctx, store, true)
  } catch {}

  // usage 记账（整进程生命周期）
  try {
    ctx.effect(() => wireUsageTracking(ctx, store), `${PKG}: usage tracking`)
  } catch {
    wireUsageTracking(ctx, store)
  }

  // 当前思考 / 对话的实时采集（宿主进程里做，DSH 窗口在后台也照常收到）
  try {
    ctx.effect(() => wireLiveTracking(ctx, store), `${PKG}: live thinking tracking`)
  } catch {
    try {
      wireLiveTracking(ctx, store)
    } catch {}
  }

  // 首次启动预热一次余额（服务可能还没挂上，kickBalance 内部会退避重试）
  try {
    kickBalance(ctx, store, false)
  } catch {}

  // 首次启动预热一次官网用量
  try {
    fetchOfficialUsage(ctx, store, false)
  } catch {}

  // 后台保活：即使浏览器没开，也持续用官网余额口径记账
  try {
    ctx.effect(() => {
      const tick = () => {
        const st = store.state
        const age = st.balanceFetchedAt ? Date.now() - st.balanceFetchedAt : Infinity
        const interval = Math.max(15000, num(st.settings.refreshMs) || 60000)
        if (!st.balance || age > interval) kickBalance(ctx, store, false)
        // 官网用量：白天每 60s 对齐刷新一次（后台限流下也不会更慢）
        const offAge = st.official && st.official.at ? Date.now() - st.official.at : Infinity
        if (offAge > 60000) fetchOfficialUsage(ctx, store, false)
        // 设置页（DSH Settings）里改过的值，节流同步进来
        try {
          syncAuthoredSettings(ctx, store, false)
        } catch {}
        // 新版检查：带 TTL，这里只是顺带触发
        try {
          checkUpdate(store, false).catch(() => {})
        } catch {}
      }
      const timer = setInterval(tick, 20000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, `${PKG}: balance keepalive`)
  } catch {}

  // 官网用量 / 充值入口链接
  try {
    fetchAccountLinks(ctx, store)
  } catch {}

  // 检查新版（离线 / 限流都只写进状态，不打扰）
  try {
    checkUpdate(store, false).catch(() => {})
  } catch {}

  // 设置页：在 DSH 设置里生成本插件的表单（auto: true → 宿主按 Config schema 自动渲染）
  try {
    ctx.inject(['settings'], (sctx) => {
      sctx.effect(() => {
        const settings = sctx.settings
        const diag = { injected: true, service: !!settings, configure: typeof (settings && settings.configure) }
        store.state.settingsPage = diag
        if (!settings || typeof settings.configure !== 'function') return () => {}
        const owner = ctx.fiber || sctx.fiber
        try {
          const dispose = settings.configure({ auto: true }, owner)
          diag.ok = true
          store.state.settingsPage = diag
          return typeof dispose === 'function' ? dispose : () => {}
        } catch (err) {
          diag.ok = false
          diag.error = String((err && err.message) || err)
          store.state.settingsPage = diag
          return () => {}
        }
      }, `${PKG}: settings page`)

      // 设置页改完立刻同步（事件在 emit 栈里，延后再读，别和写入路径抢）
      sctx.effect(() => {
        const onUpdated = () => {
          const timer = setTimeout(() => {
            try {
              syncAuthoredSettings(ctx, store, true)
            } catch {}
          }, 150)
          if (timer && typeof timer.unref === 'function') timer.unref()
        }
        let dispose = null
        try {
          dispose = sctx.on('settings/document-updated', onUpdated)
        } catch {}
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      }, `${PKG}: settings sync`)
    })
  } catch (err) {
    store.state.settingsPage = { injected: false, error: String((err && err.message) || err) }
  }

  // HTTP 路由
  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const routes = makeRoutes(sctx, store)
      const desktop = routes.desktop
      const disposers = []
      for (const route of routes) {
        try {
          const dispose = sctx.webServer.register(route)
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (err) {
          try {
            console.warn(`[${PKG}] route ${route.path} failed: ${(err && err.message) || err}`)
          } catch {}
        }
      }
      /* 上次退出时还开着桌面挂件：注册完路由稍等一拍再自动拉起 */
      try {
        if (desktop) desktop.autoStart()
      } catch {}
      return () => {
        try {
          if (desktop) desktop.dispose()
        } catch {}
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {}
        }
      }
    }, `${PKG}: routes`)
  })

  try {
    ctx.effect(
      () => () => {
        try {
          store.dispose()
        } catch {}
      },
      `${PKG}: store flush`
    )
  } catch {}
}
