type Destination = 'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg'
type PermissionChange = {
  addRules: RuleChange
  replaceRules: RuleChange
  removeRules: RuleChange
  setMode: { mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto' }
  addDirectories: { directories: string[] }
  removeDirectories: { directories: string[] }
}
type RuleChange = { rules: { toolName: string; ruleContent?: string }[]; behavior: 'allow' | 'deny' | 'ask' }
export type AgentPermissionUpdate = {
  [K in keyof PermissionChange]: { type: K; destination: Destination } & PermissionChange[K]
}[keyof PermissionChange]
export type AgentPermissionResult = (
  | {
      behavior: 'allow'
      updatedInput?: Record<string, unknown>
      updatedPermissions?: AgentPermissionUpdate[]
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean }
) & {
  toolUseID?: string
  decisionClassification?: 'user_temporary' | 'user_permanent' | 'user_reject'
}
