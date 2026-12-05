import { createElement, memo, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import clsx from 'clsx'
import type {
  BlockContent,
  DefinitionContent,
  List as ListNode,
  PhrasingContent,
  Root,
  Table as TableNode,
} from 'mdast'
import { CitationLink } from '../search/CitationLink.js'
import { CodeBlock } from './CodeBlock.js'
import { ImageAsLink, Link } from './Link.js'
import { InlineMath, MathBlock } from './MathFormula.js'

const Html = memo(function Html({ value }: { value: string }) {
  if (/^<br\s*\/?>$/i.test(value)) {
    return <br />
  }
  return <span className="ds-markdown-html">{value}</span>
})

const List = memo(function List({ node, loading }: { node: ListNode; loading: boolean }) {
  const ListTag = node.ordered ? 'ol' : 'ul'
  return (
    <ListTag start={node.ordered ? node.start || undefined : undefined}>
      {node.children.map((child, index) => {
        // GFM: task item 的 checked 为 boolean；普通 listItem 为 null
        const checked = child.checked
        const isTaskItem = typeof checked === 'boolean'
        return (
          <li key={index} className={isTaskItem ? 'ds-markdown-task-list-item' : undefined}>
            {isTaskItem ? (
              // □ U+25A1 / ☑ U+2611
              <span className="ds-markdown-task-checkbox">{checked ? '☑  ' : '□  '}</span>
            ) : null}
            <MarkdownBlockContentOrDefinitionContent nodes={child.children} loading={loading} />
          </li>
        )
      })}
    </ListTag>
  )
})

const Table = memo(function Table({ node }: { node: TableNode }) {
  const columnCount = node.children[0]?.children.length
  return (
    <div className="markdown-table-wrapper">
      <table>
        {node.children[0] ? (
          <thead>
            <tr>
              {node.children[0].children.map((cell, cellIndex) => {
                return (
                  <th key={cellIndex}>
                    <MarkdownPhrasingContent nodes={cell.children} />
                  </th>
                )
              })}
            </tr>
          </thead>
        ) : null}
        {node.children[1] ? (
          <tbody>
            {node.children.slice(1).map((row, rowIndex) => {
              const curColumnCount = row.children.length || 0
              return (
                <tr key={rowIndex}>
                  {row.children.map((cell, cellIndex) => {
                    return (
                      <td key={cellIndex}>
                        <MarkdownPhrasingContent nodes={cell.children} />
                      </td>
                    )
                  })}
                  {/* 补齐到列数 */}
                  {Array.from({ length: columnCount - curColumnCount }).map((_, idx) => (
                    <td key={`ptd_${idx}`} />
                  ))}
                </tr>
              )
            })}
          </tbody>
        ) : null}
      </table>
    </div>
  )
})

// 逐字淡入：官方 StreamingTextFade 只让「新到的字符」做 alpha 0→1。
// 这里用绝对字符下标当 React key——老字符 key 不变，动画不会重播；
// 新字符是新 key，挂载即播一次，效果等同于官方。
const FADE_TAIL = 24
const FADE_STEP_MS = 12

function phrasingLength(nodes: PhrasingContent[]): number {
  let n = 0
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'html':
        n += node.value.length
        break
      case 'emphasis':
      case 'strong':
      case 'link':
        n += phrasingLength(node.children)
        break
      default:
        n += 1
    }
  }
  return n
}

const MarkdownPhrasingContent = memo(function MarkdownPhrasingContent({
  nodes,
  base = 0,
  fadeFrom,
}: {
  nodes: PhrasingContent[]
  /** 本列表第一个字符在整段中的绝对下标 */
  base?: number
  /** 从该绝对下标（含）起的字符做逐字淡入 */
  fadeFrom?: number
}) {
  let cursor = base
  return (
    <>
      {nodes.map((node, index) => {
        const start = cursor
        cursor += phrasingLength([node])
        return (
          <MarkdownPhrasingContentItem
            key={index}
            node={node}
            start={start}
            end={cursor}
            fadeFrom={fadeFrom}
          />
        )
      })}
    </>
  )
})

const MarkdownPhrasingContentItem = memo(function MarkdownPhrasingContentItem({
  node,
  start,
  end,
  fadeFrom,
}: {
  node: PhrasingContent
  start: number
  end: number
  fadeFrom?: number
}) {
  switch (node.type) {
    case 'inlineMath':
      return <InlineMath value={node.value} />
    case 'break':
      return <br />
    case 'emphasis':
      return (
        <em>
          <MarkdownPhrasingContent nodes={node.children} base={start} fadeFrom={fadeFrom} />
        </em>
      )
    case 'image':
      return <ImageAsLink node={node} />
    case 'html':
      return <Html value={node.value} />
    case 'inlineCode':
      return <code>{node.value}</code>
    case 'link':
      return (
        <Link node={node}>
          <MarkdownPhrasingContent nodes={node.children} base={start} fadeFrom={fadeFrom} />
        </Link>
      )
    case 'strong':
      return (
        <strong>
          <MarkdownPhrasingContent nodes={node.children} base={start} fadeFrom={fadeFrom} />
        </strong>
      )
    case 'text':
      return <TextContent value={node.value} start={start} end={end} fadeFrom={fadeFrom} />
    case 'citation':
      return <CitationLink source={node.source} />
    default:
      // 删除线、脚注、引用式链接已在解析时换成文本
      return null
  }
})

// Markdown 的软换行（源文里单个 \n）按一个空格渲染，和官方一致；
// 硬换行由解析器产出的 break 节点处理，这里不再自己插 <br>。
const TextContent = memo(function TextContent({
  value,
  start,
  end,
  fadeFrom,
}: {
  value: string
  start: number
  end: number
  fadeFrom?: number
}) {
  const text = value.replace(/[ \t]*\r?\n[ \t]*/g, ' ')
  // 软换行被替换成空格后长度可能变化，偏移对不上时放弃淡入（纯文本渲染，不出错）
  if (fadeFrom === undefined || end <= fadeFrom || text.length !== value.length) {
    return <>{text}</>
  }
  const cut = Math.max(0, fadeFrom - start)
  if (cut >= text.length) {
    return <>{text}</>
  }
  const head = text.slice(0, cut)
  const spans: ReactNode[] = []
  let offset = 0
  for (const ch of text.slice(cut)) {
    spans.push(
      <span
        key={start + cut + offset}
        className="sf-char"
        style={{ animationDuration: '220ms', animationDelay: offset * FADE_STEP_MS + 'ms' }}
      >
        {ch}
      </span>
    )
    offset += ch.length
  }
  return (
    <>
      {head}
      {spans}
    </>
  )
})

const MarkdownBlockContentOrDefinitionContent = memo(
  function MarkdownBlockContentOrDefinitionContent({
    nodes,
    loading,
    fadeTail = false,
  }: {
    nodes: Array<BlockContent | DefinitionContent>
    loading: boolean
    /** 流式输出时，最后一个段落的新字符做逐字淡入 */
    fadeTail?: boolean
  }) {
    return nodes.map((node, index) => {
      switch (node.type) {
        case 'math':
          return <MathBlock key={index} value={node.value} />
        case 'thematicBreak':
          return <hr key={index} />
        case 'blockquote':
          return (
            <blockquote key={index}>
              <MarkdownBlockContentOrDefinitionContent nodes={node.children} loading={loading} />
            </blockquote>
          )
        case 'html':
          return <Html key={index} value={node.value} />
        case 'heading':
          return node.children.length === 0
            ? null
            : createElement(
                `h${node.depth}`,
                { key: index },
                <MarkdownPhrasingContent nodes={node.children} />
              )
        case 'paragraph': {
          const fadeFrom =
            fadeTail && index === nodes.length - 1
              ? Math.max(0, phrasingLength(node.children) - FADE_TAIL)
              : undefined
          return (
            <p key={index} className="ds-markdown-paragraph">
              <MarkdownPhrasingContent nodes={node.children} fadeFrom={fadeFrom} />
            </p>
          )
        }
        case 'code':
          return (
            <CodeBlock
              key={index}
              code={node.value}
              infostring={node.lang || 'text'}
              loading={loading}
            />
          )
        case 'table':
          return <Table node={node} key={index} />
        case 'list':
          return <List key={index} node={node} loading={loading} />
        default:
          // 脚注与定义已在解析时换成段落
          return null
      }
    })
  }
)

export const MarkdownAstRenderer = memo(function MarkdownAstRenderer({
  ast,
  onUpdate,
  className,
  loading = false,
}: {
  ast: Root
  className?: string
  loading?: boolean
  /**
   * layoutEffect 之后触发 -> 进行页面滚动
   */
  onUpdate: () => void
}) {
  const onUpdateRef = useRef<() => void>(() => 0)
  onUpdateRef.current = onUpdate
  useLayoutEffect(() => {
    onUpdateRef.current()
  }, [ast.children])

  return useMemo(
    () => (
      <div className={clsx('ds-markdown', className)}>
        {/* 解析器在根节点下产出块级内容。 */}
        <MarkdownBlockContentOrDefinitionContent
          nodes={ast.children as Array<BlockContent | DefinitionContent>}
          loading={loading}
          fadeTail={loading}
        />
      </div>
    ),
    [className, ast.children, loading]
  )
})
