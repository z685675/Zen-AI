import { foreignKey, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
const rootFields = () => ({
  ownerKey: text('owner_key').notNull(),
  sessionId: text('session_id').notNull(),
  rootTaskId: text('root_task_id').notNull()
})
export const rootTaskBudgets = sqliteTable(
  'root_task_budgets',
  {
    ...rootFields(),
    status: text('status').notNull(),
    nativeAliases: text('native_aliases').notNull().default('[]'),
    deadlineAt: integer('deadline_at').notNull(),
    imageLimit: integer('image_limit').notNull().default(4),
    reservedCount: integer('reserved_count').notNull().default(0),
    revision: integer('revision').notNull().default(0)
  },
  (t) => [primaryKey({ columns: [t.ownerKey, t.sessionId, t.rootTaskId] })]
)
export const imageSubmissions = sqliteTable(
  'image_submissions',
  {
    ...rootFields(),
    submissionId: text('submission_id').notNull(),
    operationKey: text('operation_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    count: integer('count').notNull(),
    phase: text('phase').notNull(),
    claim: text('claim'),
    ownerNode: text('owner_node'),
    model: text('model').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.ownerKey, t.submissionId] }),
    uniqueIndex('image_operation').on(t.ownerKey, t.sessionId, t.rootTaskId, t.operationKey),
    foreignKey({
      columns: [t.ownerKey, t.sessionId, t.rootTaskId],
      foreignColumns: [rootTaskBudgets.ownerKey, rootTaskBudgets.sessionId, rootTaskBudgets.rootTaskId]
    })
  ]
)
export const imageGrants = sqliteTable(
  'image_grants',
  {
    ...rootFields(),
    approvalId: text('approval_id').primaryKey(),
    revision: integer('revision').notNull(),
    delta: integer('delta').notNull(),
    decision: text('decision').notNull(),
    consumedAt: integer('consumed_at').notNull()
  },
  (t) => [
    uniqueIndex('image_approval_revision').on(t.ownerKey, t.sessionId, t.rootTaskId, t.revision),
    foreignKey({
      columns: [t.ownerKey, t.sessionId, t.rootTaskId],
      foreignColumns: [rootTaskBudgets.ownerKey, rootTaskBudgets.sessionId, rootTaskBudgets.rootTaskId]
    })
  ]
)
