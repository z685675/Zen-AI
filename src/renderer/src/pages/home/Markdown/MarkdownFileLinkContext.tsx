import { createContext, useContext } from 'react'

export type MarkdownFileLinkContextValue = {
  workspaceRoots?: readonly string[]
  artifactPaths?: readonly string[]
}

export const MarkdownFileLinkContext = createContext<MarkdownFileLinkContextValue>({})

export function useMarkdownFileLinkContext(): MarkdownFileLinkContextValue {
  return useContext(MarkdownFileLinkContext)
}
