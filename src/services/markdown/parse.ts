import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/**
 * 正文里的 **加粗** 先抽成占位符再解析。
 *
 * CommonMark 的定界符规则要求收尾的 `**` 后面不能紧跟字母，所以加粗内容一旦以全角
 * 标点结尾（`**注意：**这是重点`、`**重要。**`），那一对星号就不成立、会原样显示；
 * 相邻两处还会错配（`**甲：**然后**乙。**` 会把「然后」包成加粗、首尾星号裸露）。
 * 中文里这种写法极常见，官方 App 用自研解析器不做这个判定，这里同样绕开它：
 * 先把成对的 **…** 抽成私有区占位符，解析完成后在 text 节点里还原成加粗。
 */
const BOLD_PLACEHOLDER = /\uE000(\d+)\uE001/g

const extractBold = (input: string): { replaced: string; contents: string[] } => {
  const contents: string[] = []
  const replaced = input.replace(/(?<!\\)\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, (_whole, content: string) => {
    contents.push(content)
    return `\uE000${contents.length - 1}\uE001`
  })
  return { replaced, contents }
}

/** 文本节点里的占位符换回加粗节点 */
const restoreBold = (value: string, contents: string[]): Nodes[] => {
  const out: Nodes[] = []
  let last = 0
  for (const match of value.matchAll(BOLD_PLACEHOLDER)) {
    const index = match.index ?? 0
    if (index > last) {
      out.push(text(value.slice(last, index)))
    }
    out.push({ type: 'strong', children: [text(contents[Number(match[1])] ?? '')] })
    last = index + match[0].length
  }
  if (!out.length) {
    return [text(value)]
  }
  if (last < value.length) {
    out.push(text(value.slice(last)))
  }
  return out
}

/** 代码里的占位符还原成原文，代码中的星号不能被当成加粗 */
const unplaceBold = (value: string, contents: string[]): string =>
  value.replace(BOLD_PLACEHOLDER, (_whole, index: string) => `**${contents[Number(index)] ?? ''}**`)

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  { sources, disableLink }: { sources: Source[] | undefined; disableLink: boolean }
): Root {
  const bold = extractBold(input)
  const ast = fromMarkdown(bold.replaced, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  const raw = (node: Nodes) => input.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      // 定界符识别失败时解析器会把 \*\* 拆进多个相邻 text 节点，先拼回去再判断加粗
      const merged: RootContent[] = []
      for (const child of (node as Parent).children) {
        const prev = merged[merged.length - 1]
        if (prev?.type === 'text' && child.type === 'text') {
          merged[merged.length - 1] = text(prev.value + child.value)
        } else {
          merged.push(child as RootContent)
        }
      }
      ;(node as Parent).children = merged.flatMap(simplify) as RootContent[]
    }
    switch (node.type) {
      case 'text':
        return restoreBold(node.value, bold.contents)
      case 'code':
      case 'inlineCode':
        node.value = unplaceBold(node.value, bold.contents)
        return [node]
      case 'link':
        return disableLink ? node.children : [node]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...node.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}
