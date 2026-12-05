import { estimateTextTokens, resolveBudgets, CONTEXT_WINDOW } from '../src/services/chat/tokens.js'

let failed = 0
const check = (ok: boolean, name: string, detail: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(18)} ${detail}`)
  if (!ok) failed += 1
}

// ---- 1. 字符 → token 估算 ----
const zh = estimateTextTokens('你好世界这是一个测试')
check(zh >= 6 && zh <= 10, '中文 12 字', `-> ${zh} tokens（1.7 字/token 约 7）`)

const en = estimateTextTokens('Hello world this is a test')
check(en >= 6 && en <= 10, '英文 27 字符', `-> ${en} tokens（3.6 字符/token 约 8）`)

// 关键回归：旧实现 length/2 会把 27 字符英文算成 14，低估约 2 倍
check(en < 12, '英文不再低估', `-> ${en} < 12（旧实现为 14）`)

const mixed = estimateTextTokens('用 TypeScript 写一个 function')
check(mixed >= 7 && mixed <= 14, '中英混合', `-> ${mixed} tokens`)

check(estimateTextTokens('') === 0, '空串', '-> 0 tokens')

const short = estimateTextTokens('测试')
const long = estimateTextTokens('测试测试测试')
check(long > short, '单调递增', `${short} -> ${long}`)

// ---- 2. 三层预算 ----
const budget = resolveBudgets(CONTEXT_WINDOW)
console.log('')
console.log(`窗口=${CONTEXT_WINDOW} 阈值=${budget.thresholdTokens} 保留=${budget.retainTokens} headroom=${budget.headroom}`)

check(budget.thresholdTokens < CONTEXT_WINDOW, '阈值 < 窗口', `${budget.thresholdTokens} < ${CONTEXT_WINDOW}`)
check(budget.retainTokens < budget.thresholdTokens, '保留 < 阈值', `${budget.retainTokens} < ${budget.thresholdTokens}`)
check(
  CONTEXT_WINDOW - budget.thresholdTokens >= 16384,
  '留够输出空间',
  `剩余 ${CONTEXT_WINDOW - budget.thresholdTokens} >= 16384`
)

// 小窗口：headroom 收缩到 10%，阈值不能归零
const small = resolveBudgets(32768)
check(small.thresholdTokens > 0, '小窗口可压缩', `32768 -> 阈值 ${small.thresholdTokens}, headroom ${small.headroom}`)

// 极小窗口：不能算出负数或 0
const tiny = resolveBudgets(8192)
check(tiny.thresholdTokens > 0 && tiny.retainTokens >= 0, '极小窗口不崩', `8192 -> 阈值 ${tiny.thresholdTokens}`)

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
