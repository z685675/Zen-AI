import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth'
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth'
import { APP_NAME, APP_REPO_URL } from '@shared/config/constant'
import open from 'open'

import { assertCurrent, type ScopeLease } from '../../accountScope'
import { CallBackServer } from './callback'
import { canonicalUrl } from './storage'
import type { IOAuthStorage } from './types'

export class McpOAuthClientProvider implements OAuthClientProvider {
  private flow?: CallBackServer
  private disposed = false
  constructor(
    private storage: IOAuthStorage,
    private lease: ScopeLease,
    private port = 12346
  ) {}
  get redirectUrl() {
    return 'http://127.0.0.1:' + this.port + '/oauth/callback'
  }
  get clientMetadata() {
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: APP_NAME,
      client_uri: APP_REPO_URL
    }
  }
  private check() {
    assertCurrent(this.lease)
    if (this.disposed) throw Error('OAuth client retired')
  }
  async saveDiscoveryState(info: OAuthDiscoveryState) {
    this.check()
    const issuer = canonicalUrl(info.authorizationServerUrl)
    if (info.authorizationServerMetadata?.issuer && canonicalUrl(info.authorizationServerMetadata.issuer) !== issuer)
      throw Error('OAuth issuer mismatch')
    await this.storage.bindIssuer(issuer)
  }
  clientInformation() {
    this.check()
    return this.storage.getClientInformation()
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.check()
    return this.storage.saveClientInformation(info)
  }
  tokens() {
    this.check()
    return this.storage.getTokens()
  }
  saveTokens(tokens: OAuthTokens) {
    this.check()
    return this.storage.saveTokens(tokens)
  }
  state() {
    this.check()
    this.flow?.close()
    this.flow = new CallBackServer(this.lease)
    return this.flow.state
  }
  private active() {
    this.check()
    if (!this.flow) throw Error('Missing OAuth flow')
    return this.flow
  }
  saveCodeVerifier(value: string) {
    this.active().saveVerifier(value)
  }
  codeVerifier() {
    return this.active().takeVerifier()
  }
  async redirectToAuthorization(url: URL) {
    const flow = this.active()
    if (
      url.searchParams.get('state') !== flow.state ||
      url.searchParams.get('redirect_uri') !== this.redirectUrl ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw Error('Invalid authorization redirect')
    await flow.listen(this.port)
    this.check()
    try {
      await open(url.href)
    } catch {
      flow.close()
      throw Error('Could not open authorization page')
    }
  }
  async complete(finish: (code: string) => Promise<void>) {
    const flow = this.active()
    await flow.exchange(flow.flowId, finish)
    this.check()
  }
  dispose() {
    this.disposed = true
    this.flow?.close()
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    this.check()
    if (scope === 'tokens') return this.storage.saveTokens(undefined)
    if (scope === 'client') return this.storage.saveClientInformation(undefined)
    this.flow?.close()
    if (scope === 'all') await this.storage.clear()
  }
}
