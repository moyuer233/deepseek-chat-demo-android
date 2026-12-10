import { Tokenizer } from '@huggingface/tokenizers'
import { create } from 'zustand'

/**
 * 官方 DeepSeek V4 tokenizer（tokenizer.json 随包发布）。
 * 加载完成后所有 token 数都按精确分词算；加载前/失败时退回字符估算。
 * 界面订阅 ready，由估算切到精确时重算一遍。
 */
export const useTokenizer = create(() => ({ ready: false, failed: false }))

/** 单条文本超过这个长度时先按估算走，避免 BPE 卡住首屏 */
const EXACT_LIMIT_CHARS = 200_000

let tokenizer: Tokenizer | null = null
let loading: Promise<void> | null = null

export const loadTokenizer = (): Promise<void> => {
  if (loading) {
    return loading
  }
  loading = (async () => {
    try {
      // 词表由 rspack 复制到 index.html 同级，按页面基准地址取
      const response = await fetch(new URL('tokenizer.json', document.baseURI).href)
      const json = (await response.json()) as object
      tokenizer = new Tokenizer(json, {})
      useTokenizer.setState({ ready: true })
    } catch {
      // 词表加载失败不阻塞聊天，继续用估算
      useTokenizer.setState({ failed: true })
    }
  })()
  return loading
}

export const isTokenizerReady = (): boolean => tokenizer !== null

/** 精确 token 数；tokenizer 没就绪或文本过长时返回 null，交给估算 */
export const exactTextTokens = (text: string): number | null => {
  if (!tokenizer) {
    return null
  }
  if (text.length === 0) {
    return 0
  }
  if (text.length > EXACT_LIMIT_CHARS) {
    return null
  }
  try {
    // 不加特殊 token：聊天协议里每条消息不单独包 BOS/EOS
    return tokenizer.encode(text, { add_special_tokens: false }).ids.length
  } catch {
    return null
  }
}
