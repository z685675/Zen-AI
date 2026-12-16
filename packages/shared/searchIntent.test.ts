import { describe, expect, it } from 'vitest'

import {
  classifyRealtimeSearchIntent,
  containsSensitiveSearchContent,
  sanitizeWebSearchQuery,
  shouldSuppressAutoWebSearch
} from './searchIntent'

describe('classifyRealtimeSearchIntent', () => {
  it.each([
    '请搜索 OpenAI 最新发布',
    '明天南京天气怎么样',
    '现在美元兑人民币汇率是多少',
    '现在北京时间是几点',
    '这个 npm 包的最新版本是什么',
    '现在B站周榜前十是什么视频',
    '今日微博热点',
    '请总结今日金融财经新闻',
    '过去24小时 AI 行业有哪些动态',
    '最近 OpenAI 有什么新动向',
    '截至今天黄金价格走势怎么样',
    '总结 https://example.com/article'
  ])('requires search for current or explicit requests: %s', (input) => {
    expect(classifyRealtimeSearchIntent(input)).toBe('required')
  })

  it.each([
    '你好',
    '把下面这段话翻译成英文',
    '请润色这段产品介绍',
    '根据附件总结主要结论',
    '总结附件中的今日财经新闻',
    '把“今日微博热点”翻译成英文',
    '写一篇关于热点传播机制的文章',
    '我最近心情不好，陪我聊聊'
  ])('does not search for self-contained tasks: %s', (input) => {
    expect(classifyRealtimeSearchIntent(input)).toBe('not_needed')
  })

  it.each(['法国首都是什么', 'Docker 是什么'])('does not search stable questions: %s', (input) => {
    expect(classifyRealtimeSearchIntent(input)).toBe('not_needed')
  })

  it.each(['推荐一款适合写作的笔记软件', '对比两款主流手机'])(
    'leaves recommendations and changeable comparisons to the intent model: %s',
    (input) => {
      expect(classifyRealtimeSearchIntent(input)).toBe('uncertain')
    }
  )

  it('does not automatically search sensitive local or personal context', () => {
    expect(classifyRealtimeSearchIntent('总结工作区里的最新项目资料')).toBe('not_needed')
    expect(classifyRealtimeSearchIntent('查询账号 user@example.com 的当前状态')).toBe('not_needed')
  })

  it('allows explicit search requests but redacts sensitive query values', () => {
    const query =
      '请搜索账号 user@example.com，手机号 13812345678，API Key: sk-1234567890abcdef 和文件 C:\\Users\\me\\secret.txt'

    expect(classifyRealtimeSearchIntent(query)).toBe('required')
    expect(sanitizeWebSearchQuery(query)).toBe(
      '请搜索账号 [REDACTED_EMAIL]，手机号 [REDACTED_PHONE]，API Key: [REDACTED] 和文件 [LOCAL_PATH]'
    )
  })
})

describe('optional chat web search', () => {
  it('redacts auth schemes, spaced phone numbers, local paths and identifiers before truncation', () => {
    const text =
      'Authorization: Bearer opaque-test-value，138 1234 5678，/Users/guest/private dir，C:/work/file，11010519491231002X'
    expect(sanitizeWebSearchQuery(text)).toBe(
      'Authorization: [REDACTED]，[REDACTED_PHONE]，[LOCAL_PATH]，[LOCAL_PATH]，[REDACTED_ID]'
    )
  })
  it.each([
    '把“今日微博热点”翻译成英文',
    '不联网，直接回答',
    '谢谢！',
    '帮我查一下本地文件',
    '请校对以下内容',
    'I am feeling sad'
  ])('suppresses %s', (text) => expect(shouldSuppressAutoWebSearch(text)).toBe(true))
  it.each([
    '请搜索账号 user@example.com 的公开资料',
    'DeepSeek 新模型口碑怎么样',
    '某品牌新款参数对比',
    '联网核实附件里的政策'
  ])('allows %s', (text) => expect(shouldSuppressAutoWebSearch(text)).toBe(false))
})

it.each(['请不要使用联网搜索，解释股票行情', '别联网查天气', "Don't use the web for stock prices"])(
  'prioritizes refusal %s',
  (text) => {
    expect(shouldSuppressAutoWebSearch(text)).toBe(true)
    expect(classifyRealtimeSearchIntent(text)).toBe('not_needed')
  }
)
it.each(['企业邮箱最新价格', 'Email API 最新版本发布时间'])('allows public field names %s', (text) => {
  expect(shouldSuppressAutoWebSearch(text)).toBe(false)
  expect(classifyRealtimeSearchIntent(text)).toBe('required')
})
it.each(['token', 'sig', 'signature', 'expires', 'X-Amz-Signature'])(
  'redacts identifiers and signed queries %s',
  (key) => {
    expect(sanitizeWebSearchQuery('TEST-20261215-001 https://example.org/a?a=1&' + key + '=private&more=secret')).toBe(
      '[REDACTED_ID] https://example.org/a?[REDACTED]'
    )
  }
)

it.each([
  'auth_key',
  'AUTH-KEY',
  'Auth%5FKey',
  '%73ession',
  'secret',
  'access_token',
  'api_key',
  'sig',
  'signature',
  'token'
])('blocks signed URL parameter %s', (key) => {
  const text = '查 https://files.invalid/doc?a=1&' + key + '=FIXTURE&b=2'
  expect(containsSensitiveSearchContent(text)).toBe(true)
  expect(sanitizeWebSearchQuery(text)).not.toContain('FIXTURE')
})
it.each(['运单号：123456789012', '快递单号 SF123456789012'])('blocks tracking IDs %s', (text) => {
  expect(containsSensitiveSearchContent(text)).toBe(true)
  expect(sanitizeWebSearchQuery(text)).not.toContain('123456789012')
})
it.each(['企业邮箱最新价格', 'Email API 最新版本', 'https://docs.invalid/?sessionType=public'])(
  'keeps public queries %s',
  (text) => {
    expect(containsSensitiveSearchContent(text)).toBe(false)
    expect(sanitizeWebSearchQuery(text)).toBe(text)
  }
)

it.each([
  '请联网查询快递单号 123456789012',
  '请搜索 https://files.invalid/a?auth_key=EXAMPLE',
  '请搜索订单号 TEST-20261215-001'
])('keeps private identifiers out of explicit public fallback %s', (text) => {
  expect(shouldSuppressAutoWebSearch(text)).toBe(true)
})
