/**
 * v1.3 账本自测：备份 / 坏档恢复 / CSV 导出 / 导入合并 / 月度汇总。
 * 只在临时目录跑纯函数，不碰真实数据文件。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __internals } from '../lib/index.js'

const { createStore, aggregate, ledgerRows, ledgerCsv, mergeImportedDays, listBackups, rotateBackup, cleanupSettings, dayKey, parsePriceTable, applyPriceTable, effectivePricing, costOf, priceTier, sanitizeNotifyText } = __internals

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-v13-'))
const file = path.join(tmp, '.dsh-ds-whale.json')
let passed = 0
const ok = (name) => {
  passed += 1
  console.log('  ok  ' + name)
}

/* 1. 首次启动：没有数据文件也能起 */
const store = createStore(file)
assert.ok(store.state && store.state.days)
assert.equal(store.dataHealth().error, null)
ok('empty store boots')

/* 2. 写一天数据 → flush → 备份可列出 */
const today = dayKey(Date.now())
store.state.days[today] = {
  spent: 1.5,
  topup: 0,
  pendingAdjust: 0,
  estimate: 1.2,
  base: null,
  drift: -0.3,
  entries: [{ t: Date.now(), model: 'deepseek-flash', tier: 'flash', cost: 1.2, input: 100, output: 50, hit: 10, steps: 2, peak: true }]
}
store.flush()
rotateBackup(file)
const backups = listBackups(file)
assert.ok(backups.length >= 1, 'backup created')
assert.ok(fs.existsSync(backups[0].path))
ok('backup rotated')

/* 3. 坏档：隔离原文件 + 自动回退备份 */
fs.writeFileSync(file, '{ this is not json', 'utf8')
const store2 = createStore(file)
const health = store2.dataHealth()
assert.ok(health.error, 'load error recorded')
assert.ok(health.restoredFrom, 'restored from backup')
const corrupts = fs.readdirSync(tmp).filter((n) => n.indexOf('.corrupt-') >= 0)
assert.ok(corrupts.length >= 1, 'corrupt file quarantined')
assert.equal(store2.state.days[today].entries.length, 1)
ok('corrupt quarantine + restore')

/* 4. CSV：BOM + 表头 + 数据行 */
const csv = ledgerCsv(ledgerRows(store2.state.days))
assert.ok(csv.charCodeAt(0) === 0xfeff, 'csv has BOM')
assert.ok(csv.indexOf('cost_cny') >= 0, 'csv header')
assert.equal(csv.split(String.fromCharCode(10)).length, 2, 'csv rows')
ok('csv export')

/* 5. 导入合并：重复条目不重复计，新条目追加，金额取大 */
const before = store2.state.days[today].entries.length
const dup = JSON.parse(JSON.stringify(store2.state.days))
dup[today].entries.push({ t: Date.now() + 1000, model: 'deepseek-pro', tier: 'pro', cost: 2, input: 10, output: 10, hit: 0, steps: 1, peak: false })
dup[today].estimate = 9
const merged = mergeImportedDays(store2, dup)
assert.equal(merged.entries, 1, 'only the new entry is added')
assert.equal(store2.state.days[today].entries.length, before + 1)
assert.equal(store2.state.days[today].estimate, 9, 'estimate takes max')
ok('import merge')

/* 5.5 手动恢复备份：返回 ok 且账本条数对得上 */
store2.flush()
const restored = store2.restoreBackup('')
assert.equal(restored.ok, true, 'restoreBackup ok')
assert.ok(restored.days >= 1, 'restored day count')
assert.ok(store2.backups().length >= 1, 'backups listed')
/* restore 会把内存换回备份（estimate 1.2）；再导一次，让后面的汇总断言稳定 */
mergeImportedDays(store2, dup)
ok('restore backup api')

/* 6. 月度汇总 = 本月各天之和 */
const agg = aggregate(store2)
assert.ok(agg.month && agg.month.key === today.slice(0, 7))
assert.equal(agg.month.days, 1)
assert.equal(agg.month.spent, 1.5)
assert.equal(agg.month.estimate, 9)
ok('month aggregate')

/* 7. 会话成本 / 可用天数预测 / 外部消耗（v1.4） */
store2.state.balance = { total: 10 }
store2.state.days[today].spent = 3
store2.state.days[today].estimate = 1
store2.state.sessions = { s1: { cost: 1, turns: 2, model: 'deepseek-flash', lastAt: 100 } }
const agg2 = aggregate(store2)
assert.equal(agg2.session.id, 's1')
assert.equal(agg2.session.cost, 1)
assert.ok(agg2.forecast.burnPerDay > 0)
assert.ok(Math.abs(agg2.forecast.daysLeft - 3.33333333) < 0.01)
assert.ok(agg2.forecast.monthProjection >= 3)
assert.equal(agg2.external.amount, 2)
assert.equal(agg2.external.ratio, 2)
ok('session/forecast/external')

/* 8. 新设置项 monthlyBudget 能被 clamp */
assert.equal(cleanupSettings({ monthlyBudget: -5 }).monthlyBudget, 0)
assert.equal(cleanupSettings({ monthlyBudget: 300 }).monthlyBudget, 300)
assert.equal(cleanupSettings({ quietFrom: '23:00', quietTo: '08:00' }).quietFrom, '23:00')
assert.equal(cleanupSettings({ quietFrom: '9:00' }).quietFrom, '')
assert.equal(cleanupSettings({ notifyDesktop: true }).notifyDesktop, true)
ok('monthlyBudget clamp')

/* 7.5 自定义价表：解析 / 坏 JSON / 模型映射 / 未知模型仍打 assumed */
assert.equal(parsePriceTable('').ok, true)
assert.equal(parsePriceTable('{oops').ok, false)
assert.equal(parsePriceTable('[]').ok, false)
const pt = applyPriceTable(JSON.stringify({ pro: { miss: [9, 18] }, models: { 'qwen-max': 'pro' } }))
assert.equal(pt.ok, true)
assert.equal(priceTier('qwen-max-2025'), 'pro')
assert.equal(effectivePricing().pro.miss[1], 18)
const qwenCalc = costOf('qwen-max-2025', { inputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0 }, false, false)
assert.equal(qwenCalc.tier, 'pro')
assert.equal(qwenCalc.assumed, false)
assert.equal(qwenCalc.cost, 9)
applyPriceTable('')
assert.equal(effectivePricing().pro.miss[0], 4.5)
assert.equal(costOf('qwen-max', { inputTokens: 1000000 }, false, false).assumed, true)
/* 设置页「填入模板」的 JSON 形状：_note 会被忽略，模板可以直接保存 */
const tpl = parsePriceTable(
  JSON.stringify({
    _note: '模板仅供参考',
    flash: { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] },
    pro: { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] },
    models: { 'your-model-name': 'flash' }
  })
)
assert.equal(tpl.ok, true)
assert.equal(tpl.custom, true)
assert.equal(tpl.table.flash.miss[0], 1)
assert.deepEqual(tpl.models.map((m) => m.key), ['your-model-name'])
ok('price template shape')
ok('custom price table')

/* 7.6 通知文案清洗：单行、去引号（防 PowerShell 注入）、限长 */
assert.equal(sanitizeNotifyText("a'b\nc", 10), 'ab c')
assert.equal(sanitizeNotifyText(null, 5), '')
assert.equal(sanitizeNotifyText('x'.repeat(300), 20).length, 20)
assert.equal(sanitizeNotifyText('  hi  ', 10), 'hi')
ok('notify text sanitize')

/* 8. 没有备份又坏档：不崩、账本为空、错误可见（不能静默） */
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-v13-b-'))
const file2 = path.join(tmp2, '.dsh-ds-whale.json')
fs.writeFileSync(file2, 'garbage{{{', 'utf8')
const store3 = createStore(file2)
assert.ok(store3.dataHealth().error, 'error surfaced')
assert.equal(store3.dataHealth().restoredFrom, null)
assert.equal(Object.keys(store3.state.days).length, 0)
assert.equal(store3.restoreBackup('').ok, false)
assert.ok(fs.readdirSync(tmp2).some((n) => n.indexOf('.corrupt-') >= 0), 'quarantined')
store3.dispose()
fs.rmSync(tmp2, { recursive: true, force: true })
ok('corrupt without backup')

store.dispose()
store2.dispose()
fs.rmSync(tmp, { recursive: true, force: true })
console.log('v1.3 ledger selftest: ' + passed + ' passed')
