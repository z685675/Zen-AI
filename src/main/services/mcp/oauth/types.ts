import type {
  OAuthClientInformation,
  OAuthClientInformationMixed,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js'
import * as z from 'zod'

export interface OAuthStorageData {
  clientInfo?: OAuthClientInformation
  tokens?: OAuthTokens
  lastUpdated: number
}

export const OAuthStorageSchema = z.object({
  clientInfo: z.any().optional(),
  tokens: z.any().optional(),
  lastUpdated: z.number()
})

export interface IOAuthStorage {
  getClientInformation(): Promise<OAuthClientInformation | undefined>
  saveClientInformation(info: OAuthClientInformationMixed | undefined): Promise<void>
  getTokens(): Promise<OAuthTokens | undefined>
  saveTokens(tokens: OAuthTokens | undefined): Promise<void>
  bindIssuer(issuer: string): Promise<void>
  clear(): Promise<void>
}

export const LegacyOAuthSchema = OAuthStorageSchema.extend({
  codeVerifier: z.string().optional(),
  scope: z
    .object({ ownerKey: z.string(), connectionId: z.string(), resource: z.string(), issuer: z.string() })
    .optional()
})
export type OAuthScope = { ownerKey: string; connectionId: string; resource: string; issuer: string }
