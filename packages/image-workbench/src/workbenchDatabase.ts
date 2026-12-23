const stores = ['drafts', 'styles', 'editDrafts'] as const
type Store = (typeof stores)[number]

function storageError(error: unknown) {
  return new Error(
    (error as { name?: string } | null)?.name === 'QuotaExceededError'
      ? 'workbench_quota_exceeded'
      : 'draft_storage_failed'
  )
}

export function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('zen-image-workbench', 2)
    let blocked = false
    request.onblocked = () => {
      blocked = true
      reject(new Error('workbench_upgrade_blocked'))
    }
    request.onupgradeneeded = () => {
      const db = request.result
      for (const name of stores) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name)
    }
    request.onerror = () => reject(storageError(request.error))
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      if (blocked) db.close()
      else resolve(db)
    }
  })
}

// Issue requests synchronously, read their results only once the whole transaction has committed.
async function transaction<T>(
  name: Store,
  mode: IDBTransactionMode,
  issue: (store: IDBObjectStore) => () => T
): Promise<T> {
  const db = await openDatabase()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(name, mode)
      let cause: unknown
      tx.onerror = (event) => {
        cause ??= (event.target as IDBRequest).error
      }
      tx.onabort = () => reject(storageError(cause ?? tx.error))
      try {
        const read = issue(tx.objectStore(name))
        tx.oncomplete = () => {
          try {
            resolve(read())
          } catch (error) {
            reject(storageError(error))
          }
        }
      } catch (error) {
        cause = error
        tx.abort()
      }
    })
  } finally {
    db.close()
  }
}

let writes = Promise.resolve()
export async function flushWorkbenchWrites() {
  let pending
  do {
    pending = writes
    await pending
  } while (pending !== writes)
}

export function writeWorkbench(name: Store, issue: (store: IDBObjectStore) => void): Promise<void> {
  const next = writes.then(() =>
    transaction(name, 'readwrite', (store) => {
      issue(store)
      return () => undefined
    })
  )
  // Report failure to this caller without poisoning subsequent writes.
  writes = next.catch(() => undefined)
  return next
}

export async function readWorkbench<T>(name: Store, issue: (store: IDBObjectStore) => () => T) {
  await writes
  return transaction(name, 'readonly', issue)
}
