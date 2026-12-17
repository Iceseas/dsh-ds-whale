'use strict'

const { contextBridge, ipcRenderer } = require('electron')

/* 桌面覆盖层桥：页面（同一份 WhaleDock）只能通过这里做极少的窗口级操作 */
const initialState = ipcRenderer.sendSync('whale-kv-all') || {}

contextBridge.exposeInMainWorld('dshWhaleDesktop', Object.freeze({
  mode: 'desktop',
  initialState,
  /** 持久化 localStorage 里 dsh-ds-whale* 的键（位置 / 大小 / 折叠状态等），重启后照样记得 */
  kvSet(key, value) {
    ipcRenderer.send('whale-kv-set', { key: String(key), value: String(value) })
  },
  kvDelete(key) {
    ipcRenderer.send('whale-kv-delete', String(key))
  },
  kvClear() {
    ipcRenderer.send('whale-kv-clear')
  },
  /** 告诉主进程：光标现在是否落在鲸鱼/气泡/面板上（透明区域穿透到桌面） */
  setInteractive(interactive) {
    ipcRenderer.send('whale-mouse', !!interactive)
  },
  /** 设置面板（或其它弹层）打开时，整个窗口临时接管鼠标 */
  setModal(open) {
    ipcRenderer.send('whale-modal', !!open)
  },
  /** 桌面窗口右键菜单里的「收回 Harness」 */
  recall() {
    ipcRenderer.send('whale-recall')
  }
}))
