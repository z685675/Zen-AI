export type ManagedSearchRequest = {
  baseURL: string
  apiKey: string
  query: string
  count?: number
  freshness?: 'day' | 'week' | 'month' | 'year'
}
export type ManagedSearchResponse =
  | { status: 'ok'; sources: Array<{ title: string; url: string; published: string | null; excerpt: string }> }
  | { status: 'invalid' | 'not_configured' | 'rate_limited' | 'unavailable' }

// Only the caller bound to the selected model holds the credential.
export type ManagedSearchRunner = (query: string, count: number) => Promise<ManagedSearchResponse>
