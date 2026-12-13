import { withSpanResult } from '@renderer/services/SpanManagerService'
import type { WebSearchState } from '@renderer/store/websearch'
import type { WebSearchProvider, WebSearchProviderResponse } from '@renderer/types'
import { filterResultWithBlacklist } from '@renderer/utils/blacklistMatchPattern'
import type { ManagedSearchRunner } from '@shared/managedSearch'

import type BaseWebSearchProvider from './BaseWebSearchProvider'
import WebSearchProviderFactory from './WebSearchProviderFactory'

export default class WebSearchEngineProvider {
  private sdk: BaseWebSearchProvider
  private providerName: string
  private topicId: string | undefined
  private parentSpanId: string | undefined
  private modelName: string | undefined

  constructor(provider: WebSearchProvider, parentSpanId?: string) {
    this.sdk = WebSearchProviderFactory.create(provider)
    this.providerName = provider.name
    this.topicId = provider.topicId
    this.parentSpanId = parentSpanId
    this.modelName = provider.modelName
  }

  public async search(
    query: string,
    websearch: WebSearchState,
    httpOptions?: RequestInit,
    managedSearch?: ManagedSearchRunner
  ): Promise<WebSearchProviderResponse> {
    const callSearch = async ({ query }: { query: string }) => {
      return await this.sdk.search(query, websearch, httpOptions, managedSearch)
    }

    const traceParams = {
      name: `${this.providerName}.search`,
      tag: 'Web',
      topicId: this.topicId || '',
      parentSpanId: this.parentSpanId,
      modelName: this.modelName
    }

    const result = await withSpanResult(callSearch, traceParams, { query })

    return await filterResultWithBlacklist(result, websearch)
  }
}
