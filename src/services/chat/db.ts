import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 12

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

/**
 * 每条消息的 token 计数：算过一次就存下来，下次启动直接累加。
 * length 是当时的正文长度，正文变了才会重算；model 是词表口径，换 tokenizer 时旧值作废。
 */
export type StoredTokenCount = { id: string; length: number; tokens: number; model: string }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
  /** 按消息 id 存 token 计数，与会话正文分开，改一条不用重写整个会话 */
  tokenCounts: { key: string; value: StoredTokenCount }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'tokenCounts'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getDB()).get('sessions', id)

/** 读出全部消息的 token 计数；启动时在后台加载，加载前先用估算顶上。 */
export const loadTokenCounts = async (): Promise<StoredTokenCount[]> =>
  (await getDB()).getAll('tokenCounts')

/** 批量写入 token 计数：只写确实算过的消息，正文没变的消息不会重复计算。 */
export const saveTokenCounts = async (counts: StoredTokenCount[]): Promise<void> => {
  if (counts.length === 0) {
    return
  }
  const tx = (await getDB()).transaction('tokenCounts', 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const count of counts) {
          await tx.objectStore('tokenCounts').put(count)
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 覆盖式导入后整库换掉，旧计数一并清空（不清也不会算错，只会占空间）。 */
export const clearTokenCounts = async (): Promise<void> => {
  await (await getDB()).clear('tokenCounts')
}

export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const summary = storedSummary(session)
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        await tx.objectStore('sessions').put(session)
        await tx.objectStore('sessionSummaries').put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'tokenCounts'],
    'readwrite'
  )
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        // 一并删掉这条会话的 token 计数，不然删完还会留下孤儿行
        const session = await tx.objectStore('sessions').get(sessionId)
        for (const message of session?.messages ?? []) {
          await tx.objectStore('tokenCounts').delete(message.id)
        }
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 只探测原件是否存在，不读出 Blob（导出时判断图片能否写进归档）。 */
export const hasFile = async (id: string): Promise<boolean> =>
  (await (await getDB()).getKey('files', id)) !== undefined

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        await target.put(cursor.value)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/**
 * 导入后的合并提交（不删除本机会话）：
 * - add：只新增本机没有的会话；
 * - merge：同 id 会话合并消息（按消息 id 去重，保留本地分支），清除压缩摘要。
 * 只复制被导入会话引用到的附件，避免产生孤儿文件。
 */
export const mergeStaging = async (mode: 'merge' | 'add'): Promise<SessionSummary[]> => {
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  try {
    const sessionsStore = tx.objectStore('sessions')
    const summariesStore = tx.objectStore('sessionSummaries')
    const filesStore = tx.objectStore('files')
    const neededFiles = new Set<string>()
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const staged = cursor.value as Session
      const existing = (await sessionsStore.get(staged.id)) as Session | undefined
      let next: Session | null = staged
      if (existing) {
        if (mode === 'add') {
          next = null
        } else if (
          existing.rootMessageId &&
          staged.rootMessageId &&
          existing.rootMessageId !== staged.rootMessageId
        ) {
          // 两边消息树根不同：合并会产生不可达分支（界面永远看不到），保留本地版本
          next = existing
        } else {
          const byId = new Map(existing.messages.map((message) => [message.id, message]))
          const merged = [...existing.messages]
          for (const message of staged.messages) {
            if (!byId.has(message.id)) {
              merged.push(message)
            }
          }
          next = {
            ...existing,
            title: existing.title || staged.title,
            messages: merged,
            updatedAt: Math.max(existing.updatedAt, staged.updatedAt),
            compaction: undefined,
          }
        }
      }
      if (next) {
        for (const message of next.messages) {
          if (message.role === 'user') {
            message.files.forEach((file) => neededFiles.add(file.id))
          }
        }
        await sessionsStore.put(next)
        const summary = storedSummary(next)
        await summariesStore.put(summary)
      }
      await cursor.delete()
    }
    for (
      let cursor = await tx.objectStore('filesStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const stored = cursor.value as StoredFile
      if (neededFiles.has(stored.id)) {
        await filesStore.put(stored)
      }
      await cursor.delete()
    }
    const summaries = ((await summariesStore.getAll()) as StoredSessionSummary[]).map(toSessionSummary)
    await tx.done
    return summaries
  } catch (error) {
    abortTransaction(tx)
    throw error
  }
}

export type ImportDiff = {
  added: number
  updated: number
  identical: number
  localOnly: number
}

/** 对比暂存归档与本地会话：新增 / 有更新 / 完全一致 / 本地独有（不写入正式数据）。 */
export const diffStaging = async (): Promise<ImportDiff> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionsStaging'], 'readonly')
  const sessionsStore = tx.objectStore('sessions')
  const stagedIds = new Set<string>()
  let added = 0
  let updated = 0
  let identical = 0
  for (
    let cursor = await tx.objectStore('sessionsStaging').openCursor();
    cursor;
    cursor = await cursor.continue()
  ) {
    const staged = cursor.value as Session
    stagedIds.add(staged.id)
    const existing = (await sessionsStore.get(staged.id)) as Session | undefined
    if (!existing) {
      added += 1
      continue
    }
    const signature = (session: Session) =>
      session.messages
        .map((message) =>
          message.role === 'user'
            ? 'u:' + message.id + ':' + message.content + ':' + message.files.map((file) => file.id).join(',')
            : 'a:' + message.id + ':' + message.blocks.map((block) => ('text' in block ? block.text : block.type === 'thinking' ? block.thinking : '')).join('|')
        )
        .join('\n')
    const sameMessages =
      existing.messages.length === staged.messages.length && signature(existing) === signature(staged)
    if (sameMessages && existing.updatedAt === staged.updatedAt && existing.title === staged.title) {
      identical += 1
    } else {
      updated += 1
    }
  }
  let localOnly = 0
  for (let cursor = await sessionsStore.openCursor(); cursor; cursor = await cursor.continue()) {
    if (!stagedIds.has(cursor.value.id)) {
      localOnly += 1
    }
  }
  await tx.done
  return { added, updated, identical, localOnly }
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
