import type { WebSearchState } from '@renderer/store/websearch'
import { afterEach, describe, expect, it, vi } from 'vitest'

import AutoFreeProvider, { extractWeatherLocation, runSearchStage } from '../AutoFreeProvider'
import ExaMcpProvider from '../ExaMcpProvider'

const webSearchState = {
  maxResults: 5
} as WebSearchState

describe('AutoFreeProvider', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('uses the keyless structured exchange-rate source before general web search', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          date: '2026-07-30',
          base: 'USD',
          quote: 'CNY',
          rate: 6.7603
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const provider = new AutoFreeProvider({
      id: 'auto-free',
      name: 'Auto Search'
    })
    const result = await provider.search('100 美元兑人民币汇率', webSearchState)

    expect(result.results).toHaveLength(1)
    expect(result.results[0].url).toBe('https://api.frankfurter.dev/v2/rate/USD/CNY')
    expect(result.results[0].content).toContain('100 USD = 676.03 CNY')
  })

  it('uses the local clock for current-time questions without a network request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const provider = new AutoFreeProvider({
      id: 'auto-free',
      name: 'Auto Search'
    })
    const result = await provider.search('现在北京时间是几点', webSearchState)

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(result.results[0].url).toBe('https://www.iana.org/time-zones')
    expect(result.results[0].content).toContain('Asia/Shanghai')
  })

  it('uses Open-Meteo for weather queries without an API key', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: [
              {
                name: '南京',
                latitude: 32.06,
                longitude: 118.79,
                timezone: 'Asia/Shanghai',
                country: '中国',
                admin1: '江苏'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            timezone: 'Asia/Shanghai',
            current: {
              time: '2026-08-01T01:00',
              temperature_2m: 29,
              apparent_temperature: 33,
              precipitation: 0,
              wind_speed_10m: 8
            },
            daily: {
              time: ['2026-08-01'],
              temperature_2m_max: [35],
              temperature_2m_min: [27],
              precipitation_probability_max: [60]
            },
            hourly: {
              time: ['2026-08-01T01:00', '2026-08-01T02:00', '2026-08-01T03:00', '2026-08-01T04:00'],
              temperature_2m: [29, 29, 28, 28],
              precipitation_probability: [10, 20, 50, 60],
              precipitation: [0, 0, 0.2, 0.8]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )

    const provider = new AutoFreeProvider({ id: 'auto-free', name: 'Auto Search' })
    const result = await provider.search('请查询南京未来24小时天气', webSearchState)

    expect(result.results[0].url).toContain('api.open-meteo.com')
    expect(result.results[0].content).toContain('Forecast time zone: Asia/Shanghai')
    expect(result.results[0].content).toContain('2026-08-01T03:00')
  })

  it('extracts a city from the full rewritten weather request used by AI chat', () => {
    expect(
      extractWeatherLocation(
        '请查询南京未来24小时天气，重点告诉我降雨时间、最低和最高气温。优先使用权威气象来源，明确日期、小时降雨时段、最低/最高气温及降水概率。'
      )
    ).toBe('南京')
  })

  it('uses the realtime Sina Finance feed for recent finance-news requests', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            timestamp: 'Sat Aug 01 01:16:11 +0800 2026',
            data: [
              {
                title: '测试财经新闻',
                ctime: String(nowSeconds - 600),
                media_name: '测试财经媒体',
                url: 'https://finance.sina.com.cn/example.shtml',
                intro: '用于验证实时财经新闻链路。'
              }
            ]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const provider = new AutoFreeProvider({ id: 'auto-free', name: 'Auto Search' })
    const result = await provider.search(
      '请总结最近6小时内最值得关注的5条中国财经新闻，并说明每条新闻的发布时间和来源。',
      webSearchState
    )

    expect(result.results[0].title).toBe('测试财经新闻')
    expect(result.results[0].content).toContain('within the requested 6-hour window')
    expect(result.results[0].content).toContain('测试财经媒体')
  })

  it('uses a keyless structured source for the current Weibo hot list', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 200,
          message: '获取成功',
          data: [
            { title: '测试热搜一', hot_value: 900000, link: 'https://s.weibo.com/weibo?q=1' },
            { title: '测试热搜二', hot_value: 800000, link: 'https://s.weibo.com/weibo?q=2' }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const provider = new AutoFreeProvider({ id: 'auto-free', name: 'Auto Search' })
    const result = await provider.search('请查询今日微博热搜前10', webSearchState)

    expect(result.results).toHaveLength(2)
    expect(result.results[0].title).toBe('测试热搜一')
    expect(result.results[0].content).toContain('Rank: 1')
    expect(result.results[0].content).toContain('Asia/Shanghai')
  })

  it('parses Bing News RSS for non-finance current-news requests', async () => {
    const publishedAt = new Date(Date.now() - 30 * 60 * 1000).toUTCString()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        `<?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0"><channel><item>
          <title>AI 行业测试新闻</title>
          <link>https://example.com/ai-news</link>
          <pubDate>${publishedAt}</pubDate>
          <description><![CDATA[<p>一条带摘要的测试新闻。</p>]]></description>
        </item></channel></rss>`,
        { status: 200, headers: { 'content-type': 'application/xml' } }
      )
    )

    const provider = new AutoFreeProvider({ id: 'auto-free', name: 'Auto Search' })
    const result = await provider.search('请总结今天的 AI 行业新闻', webSearchState)

    expect(result.results[0].title).toBe('AI 行业测试新闻')
    expect(result.results[0].content).toContain('一条带摘要的测试新闻')
    expect(result.results[0].content).toContain('within the requested 24-hour window')
  })

  it('uses the official Node.js release index for latest LTS queries', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          { version: 'v26.0.0', date: '2026-07-28', lts: false },
          { version: 'v24.6.0', date: '2026-07-15', lts: 'Krypton' }
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const provider = new AutoFreeProvider({ id: 'auto-free', name: 'Auto Search' })
    const result = await provider.search('请查询 Node.js 最新 LTS 版本', webSearchState)

    expect(result.results[0].url).toBe('https://nodejs.org/dist/index.json')
    expect(result.results[0].content).toContain('Latest LTS: v24.6.0')
    expect(result.results[0].content).toContain('LTS codename: Krypton')
  })

  it('aborts a free-search stage that exceeds its budget', async () => {
    vi.useFakeTimers()
    const operation = vi.fn(
      (options: RequestInit) =>
        new Promise<string>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true
          })
        })
    )

    const resultPromise = runSearchStage('Slow source', 5000, undefined, operation)
    const rejection = expect(resultPromise).rejects.toThrow('Slow source timed out after 5000ms')

    await vi.advanceTimersByTimeAsync(5000)

    await rejection
    expect(operation).toHaveBeenCalledOnce()
  })
})

describe('auto-free gateway stage', () => {
  const auto = new AutoFreeProvider({ id: 'auto-free', name: 'Auto' })
  const query = 'DeepSeek model comparison'
  const gateway = vi.fn()
  afterEach(() => {
    vi.restoreAllMocks()
    gateway.mockReset()
  })
  it('allows four seconds for geocoding and the forecast together before gateway fallback', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ results: [{ name: '上海', latitude: 31, longitude: 121 }] }))
        .mockImplementationOnce(
          (_, init) =>
            new Promise((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('Timeout', 'AbortError')))
            })
        )
      gateway.mockResolvedValue({
        status: 'ok',
        sources: [{ title: 'weather', url: 'https://example.org/', excerpt: 'forecast' }]
      })
      const result = auto.search('上海下周天气', webSearchState, undefined, gateway)
      await vi.advanceTimersByTimeAsync(3999)
      expect(String(fetcher.mock.calls[1][0])).toContain('forecast_days=16')
      expect(gateway).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect((await result).results[0].title).toBe('weather')
      expect(gateway).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
  it('prefers structured answers, then the gateway with capped results and date', async () => {
    const exa = vi.spyOn(ExaMcpProvider.prototype, 'search').mockRejectedValue(new Error('unexpected public lookup'))
    await auto.search('现在北京时间是几点', webSearchState, undefined, gateway)
    expect(gateway).not.toHaveBeenCalled()
    gateway.mockResolvedValue({
      status: 'ok',
      sources: [{ title: 'release', url: 'https://news.example/', excerpt: 'summary', published: 'today' }]
    })
    expect(await auto.search(query, { ...webSearchState, maxResults: 12 }, undefined, gateway)).toEqual({
      query,
      results: [{ title: 'release', url: 'https://news.example/', content: 'summary\ntoday' }]
    })
    expect(gateway).toHaveBeenCalledWith(query, 8)
    expect(exa).not.toHaveBeenCalled()
  })
  it('falls back without forwarding credentials or swallowing cancellation', async () => {
    const response = { query, results: [{ title: 'public', url: 'https://example.org/', content: 'test' }] }
    const exa = vi.spyOn(ExaMcpProvider.prototype, 'search').mockResolvedValue(response)
    gateway
      .mockResolvedValueOnce({ status: 'ok', sources: [] })
      .mockResolvedValueOnce({ status: 'rate_limited' })
      .mockRejectedValueOnce(new Error('IPC'))
    for (const runner of [undefined, gateway, gateway, gateway])
      expect(await auto.search(query, webSearchState, undefined, runner)).toEqual(response)
    expect(exa).toHaveBeenCalledTimes(4)
    expect(gateway).toHaveBeenCalledTimes(3)
    const controller = new AbortController()
    gateway.mockImplementationOnce(() => {
      controller.abort()
      return { status: 'unavailable' }
    })
    await expect(auto.search(query, webSearchState, { signal: controller.signal }, gateway)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(exa).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['请问广东省深圳市南山区明天天气怎么样', '南山区'],
    ['明天北京天气', '北京'],
    ['上海未来两周的天气', '上海'],
    ['Weather in St. Louis tomorrow', 'St. Louis'],
    ['weather in São Paulo', 'São Paulo'],
    ['sales forecast for London', undefined],
    ['revenue forecast for London', undefined],
    ['market forecast for London', undefined],
    ['北京12月25日天气', '北京'],
    ['北京大后天天气', '北京']
  ])('parses %s', (q, city) => expect(extractWeatherLocation(q)).toBe(city))
  it.each([
    ['北京12月25日天气', '16'],
    ['北京大后天天气', '4']
  ])('skips empty forecast for %s', async (q, days) => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ results: [{ name: '北京', latitude: 40, longitude: 116 }] }))
      .mockResolvedValueOnce(Response.json({}))
    gateway.mockResolvedValue({
      status: 'ok',
      sources: [{ title: 'gateway', excerpt: 'sunny', url: 'https://example.org/' }]
    })
    expect((await auto.search(q, webSearchState, undefined, gateway)).results[0].title).toBe('gateway')
    expect(String(fetcher.mock.calls[1][0])).toContain('forecast_days=' + days)
  })
  it('falls through title-only gateway items', async () => {
    gateway.mockResolvedValue({
      status: 'ok',
      sources: [{ title: 'empty', excerpt: '  ', url: 'https://example.org/' }]
    })
    const result = { query, results: [{ title: 'public', url: 'https://example.org/', content: 'details' }] }
    vi.spyOn(ExaMcpProvider.prototype, 'search').mockResolvedValue(result)
    expect(await auto.search(query, webSearchState, undefined, gateway)).toEqual(result)
  })

  it('extracts clean city names from multi-day Chinese and English weather queries', () => {
    expect(extractWeatherLocation('上海下周天气')).toBe('上海')
    expect(extractWeatherLocation('请查询北京未来15天天气预报')).toBe('北京')
    expect(extractWeatherLocation('杭州周末会下雨吗')).toBe('杭州')
    expect(extractWeatherLocation('weather in Tokyo next week')).toBe('Tokyo')
    expect(extractWeatherLocation('今天天气怎么样')).toBeUndefined()
  })

  it('requests 16-day Open-Meteo forecast with weekday and condition for next-week weather', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: [{ name: '上海', latitude: 31.23, longitude: 121.47, timezone: 'Asia/Shanghai', country: '中国' }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            timezone: 'Asia/Shanghai',
            current: { time: '2026-12-15T11:00', temperature_2m: 10, weather_code: 2, wind_speed_10m: 12 },
            daily: {
              time: ['2026-12-15', '2026-12-21'],
              weather_code: [2, 61],
              temperature_2m_max: [12, 14],
              temperature_2m_min: [5, 7],
              precipitation_sum: [0, 3.2],
              precipitation_probability_max: [10, 75],
              wind_speed_10m_max: [15, 22]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )

    const result = await auto.search('上海下周天气', webSearchState, undefined, gateway)

    expect(gateway).not.toHaveBeenCalled()
    expect(String(fetchSpy.mock.calls[1]?.[0])).toContain('forecast_days=16')
    expect(result.results[0].content).toContain('2026-12-21 (Mon/周一)')
    expect(result.results[0].content).toContain('Light rain / 小雨')
    expect(result.results[0].content).toContain('precip 3.2 mm')
  })

  it('routes news, finance, weibo, and >16-day weather straight to managed gateway before free feeds', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    gateway.mockResolvedValue({
      status: 'ok',
      sources: [{ title: '上海未来30天气候趋势', url: 'https://weather.example/', excerpt: 'gateway summary' }]
    })

    const queries = [
      '请总结最近6小时内最值得关注的5条中国财经新闻',
      '请查询今日微博热搜前10',
      '上海未来30天天气趋势',
      '上海去年12月历史天气'
    ]
    for (const q of queries) {
      const res = await auto.search(q, webSearchState, undefined, gateway)
      expect(res.results[0].url).toBe('https://weather.example/')
    }
    expect(gateway).toHaveBeenCalledTimes(queries.length)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('trusts managed gateway weather results without false rejection when Open-Meteo fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network timeout'))
    const exa = vi.spyOn(ExaMcpProvider.prototype, 'search').mockRejectedValue(new Error('should not hit exa'))
    gateway.mockResolvedValue({
      status: 'ok',
      sources: [{ title: '上海未来15天天气预报查询', url: 'https://forecast.example/', excerpt: '多云转晴 8-15度' }]
    })

    const res = await auto.search('上海下周天气', webSearchState, undefined, gateway)

    expect(gateway).toHaveBeenCalledOnce()
    expect(exa).not.toHaveBeenCalled()
    expect(res.results[0].title).toBe('上海未来15天天气预报查询')
  })
})
