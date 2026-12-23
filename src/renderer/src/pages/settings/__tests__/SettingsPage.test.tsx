import en from '@renderer/i18n/locales/en-us.json'
import cn from '@renderer/i18n/locales/zh-cn.json'
import tw from '@renderer/i18n/locales/zh-tw.json'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { HashRouter, Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import SettingsPage from '../SettingsPage'

const shell = vi.hoisted(() => ({ lastNonSettingsRoute: { pathname: '/' }, exitSettings: vi.fn() }))
vi.mock('@renderer/context/SidebarSlotProvider', () => ({ useSidebarShell: () => shell }))
vi.mock('@renderer/components/app/Navbar', () => ({ Navbar: 'header', NavbarCenter: 'div' }))
vi.mock('@renderer/components/Icons', () => ({ McpLogo: 'svg' }))
vi.mock('../ProviderSettings', () => ({ ProviderList: () => 'provider' }))
vi.mock('../ModelSettings/ModelSettings', () => ({ default: () => 'model' }))
vi.mock('../GeneralSettings', () => ({ default: () => 'general' }))
vi.mock('../DisplaySettings/DisplaySettings', () => ({ default: () => 'display' }))
vi.mock('../MemorySettings', () => ({ default: () => 'memory' }))
vi.mock('../AboutSettings', () => ({ default: () => 'about' }))
vi.mock('../DataSettings/DataSettings', () => ({ default: () => 'data' }))
vi.mock('../SkillsSettings', () => ({ default: () => 'skills' }))
vi.mock('../AssistantEnvironmentSettings', () => ({ default: () => 'assistant-environment' }))
vi.mock('../AutomationSettings', () => ({ default: () => 'assistant-automation' }))
vi.mock('../ToolSettings/ApiServerSettings', () => ({ ApiServerSettings: () => 'api-server' }))
vi.mock('../DocProcessSettings', () => ({ default: () => 'docprocess' }))
vi.mock('../QuickPhraseSettings', () => ({ default: () => 'quickphrase' }))
vi.mock('../ShortcutSettings', () => ({ default: () => 'shortcut' }))
vi.mock('../QuickAssistantSettings', () => ({ default: () => 'quickAssistant' }))
vi.mock('../SelectionAssistantSettings/SelectionAssistantSettings', () => ({ default: () => 'selectionAssistant' }))
vi.mock('../ChannelsSettings', () => ({ default: () => 'channels' }))
vi.mock('../TasksSettings', () => ({ default: () => 'scheduled-tasks' }))

// Keep the real nested routers and redirects, replacing only their dependencies and leaf pages.
vi.mock('@renderer/components/DividerWithText', () => ({ default: () => null }))
vi.mock('@renderer/components/ListItem', () => ({ default: () => null }))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useMCPServers', () => ({ useMCPServers: () => ({ mcpServers: [] }) }))
vi.mock('../MCPSettings/providers/config', () => ({
  providers: [{ key: 'modelscope' }],
  getProviderDisplayName: () => 'ModelScope'
}))
vi.mock('../MCPSettings/BuiltinMCPServerList', () => ({ default: () => 'builtin' }))
vi.mock('../MCPSettings/InstallNpxUv', () => ({ default: () => 'mcp-install' }))
vi.mock('../MCPSettings/McpMarketList', () => ({ default: () => 'marketplaces' }))
vi.mock('../MCPSettings/McpProviderSettings', () => ({ default: () => 'mcp-provider' }))
vi.mock('../MCPSettings/McpServersList', () => ({ default: () => 'servers' }))
vi.mock('../MCPSettings/McpSettings', () => ({ default: () => 'server-detail' }))
vi.mock('../MCPSettings/NpxSearch', () => ({ default: () => 'npx-search' }))
vi.mock('@renderer/hooks/useWebSearchProviders', () => ({
  useWebSearchProviders: () => ({ providers: [] }),
  useDefaultWebSearchProvider: () => ({})
}))
vi.mock('@renderer/utils', () => ({ hasObjectKey: () => false }))
vi.mock('../WebSearchSettings/WebSearchGeneralSettings', () => ({ default: () => 'web-general' }))
vi.mock('../WebSearchSettings/WebSearchProviderSettings', () => ({ default: () => 'web-provider' }))

const common = ['provider', 'model', 'general', 'display', 'memory', 'about']
const advanced = [
  'data',
  'mcp',
  'skills',
  'assistant-environment',
  'assistant-automation',
  'api-server',
  'quickphrase',
  'shortcut',
  'quickAssistant',
  'selectionAssistant'
]

function settingsRoutes(lng = 'zh-CN') {
  const i18n = createInstance()
  void i18n.init({
    lng,
    resources: { 'zh-CN': { translation: cn }, 'zh-TW': { translation: tw }, 'en-US': { translation: en } }
  })
  return (
    <I18nextProvider i18n={i18n}>
      <Link to="/settings/api-server">external</Link>
      <Routes>
        <Route path="/settings/*" element={<SettingsPage />} />
      </Routes>
    </I18nextProvider>
  )
}

function mount(path = 'provider', lng = 'zh-CN') {
  return render(<MemoryRouter initialEntries={[`/settings/${path}`]}>{settingsRoutes(lng)}</MemoryRouter>)
}

const menu = () => within(screen.getByRole('navigation'))
const links = () =>
  menu()
    .getAllByRole('link')
    .map((link) => link.getAttribute('href')?.split('/').pop())
const toggle = () => menu().getByRole('button', { name: '高级设置' })
const search = (value: string) => fireEvent.change(menu().getByRole('searchbox'), { target: { value } })

describe('SettingsPage', () => {
  beforeEach(() => {
    localStorage.clear()
    shell.lastNonSettingsRoute.pathname = '/'
    shell.exitSettings.mockClear()
  })

  it('redirects the index to provider and shows only the six common links in order', () => {
    mount('')
    expect(screen.getByText('provider')).toBeInTheDocument()
    expect(menu().getByText('常用设置')).toBeInTheDocument()
    expect(links()).toEqual(common)
    expect(
      menu()
        .getAllByRole('link')
        .map((link) => link.textContent)
    ).toEqual(['模型服务', '默认模型', '常规设置', '界面与外观', '个人记忆', '关于'])
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
  })

  it('persists both explicit choices and retains all original links', () => {
    const first = mount()
    fireEvent.click(toggle())
    expect(links()).toEqual([...common, ...advanced])
    first.unmount()
    const second = mount()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle())
    expect(links()).toEqual(common)
    second.unmount()
    mount()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the menu and exit controls usable while the first data page is loading', async () => {
    mount('data')
    expect(screen.getByRole('status', { name: '加载中...' })).toBeInTheDocument()
    expect(menu().getByRole('link', { current: 'page' })).toHaveTextContent('数据设置')
    expect(screen.getByRole('button', { name: '返回对话' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '关闭设置' })).toBeEnabled()
    expect(await screen.findByText('data')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(menu().getByRole('link', { current: 'page' })).toHaveAttribute('href', '/settings/data')
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(localStorage.getItem('zen.settings.advancedExpanded')).toBeNull()
  })

  it('keeps manual toggling available when local storage is blocked', () => {
    const denied = () => {
      throw new Error('Storage unavailable')
    }
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(denied)
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation(denied)
    try {
      mount()
      expect(links()).toEqual(common)
      fireEvent.click(toggle())
      expect(links()).toEqual([...common, ...advanced])
    } finally {
      read.mockRestore()
      write.mockRestore()
    }
  })

  it.each([
    // Data is exercised above in a single cold-load test because React.lazy caches its module.
    ...[...common, ...advanced]
      .filter((path) => path !== 'data')
      .map((path) => [path, path, path === 'mcp' ? 'servers' : path]),
    ['channels', 'assistant-automation', 'channels'],
    ['scheduled-tasks', 'assistant-automation', 'scheduled-tasks'],
    ['general/network', 'general', 'general'],
    ['mcp/servers', 'mcp', 'servers'],
    ['mcp/builtin', 'mcp', 'builtin'],
    ['mcp/marketplaces', 'mcp', 'marketplaces'],
    ['mcp/npx-search', 'mcp', 'npx-search'],
    ['mcp/mcp-install', 'mcp', 'mcp-install'],
    ['mcp/modelscope', 'mcp', 'mcp-provider'],
    ['mcp/settings/a%2Fb?tab=tools', 'mcp', 'server-detail']
  ])('resolves %s and reveals its current link', async (path, section, content) => {
    mount(path)
    expect(await screen.findByText(content)).toBeInTheDocument()
    expect(menu().getByRole('link', { current: 'page' })).toHaveAttribute('href', '/settings/' + section)
    expect(toggle()).toHaveAttribute('aria-expanded', String(advanced.includes(section)))
    expect(localStorage.getItem('zen.settings.advancedExpanded')).toBeNull()
  })

  it('reveals new deep links despite a previous collapse or search, then restores the preference', () => {
    mount('skills')
    fireEvent.click(toggle())
    expect(links()).toEqual(common)
    search('代理')
    fireEvent.click(screen.getByText('external'))
    expect(menu().getByRole('searchbox')).toHaveValue('')
    expect(menu().getByRole('link', { current: 'page' })).toHaveAttribute('href', '/settings/api-server')
    fireEvent.click(menu().getByText('关于'))
    expect(links()).toEqual(common)
  })

  it('reopens on a direct hash change even when the browser reuses the default location key', async () => {
    const originalUrl = window.location.href
    const originalState = window.history.state
    window.history.replaceState(null, '', '#/settings/skills')
    const view = render(<HashRouter>{settingsRoutes()}</HashRouter>)
    try {
      fireEvent.click(toggle())
      expect(toggle()).toHaveAttribute('aria-expanded', 'false')
      window.location.hash = '/settings/selectionAssistant'
      await waitFor(() => expect(toggle()).toHaveAttribute('aria-expanded', 'true'))
      expect(menu().getByRole('link', { current: 'page' })).toHaveAttribute('href', '#/settings/selectionAssistant')
    } finally {
      view.unmount()
      window.history.replaceState(originalState, '', originalUrl)
    }
  })

  it('filters across groups, clears with focus, and restores the expanded group after an empty result', () => {
    mount()
    search('密钥')
    expect(links()).toEqual(['provider', 'api-server'])
    expect(menu().queryByText('高级设置')).not.toBeInTheDocument()
    fireEvent.click(menu().getByRole('button', { name: '清除' }))
    expect(menu().getByRole('searchbox')).toHaveFocus()
    expect(links()).toEqual(common)
    fireEvent.click(toggle())
    search('no-such-setting')
    expect(menu().getByRole('status')).toHaveTextContent('没有找到相关设置')
    expect(menu().queryByRole('link')).not.toBeInTheDocument()
    fireEvent.keyDown(menu().getByRole('searchbox'), { key: 'Escape' })
    expect(links()).toEqual([...common, ...advanced])
  })

  it.each([
    ['zh-CN', ' 配對碼 ', 'provider'],
    ['en-US', '配对码', 'provider'],
    ['zh-TW', 'pairing code', 'provider'],
    ['en-US', '備份', 'data'],
    ['zh-TW', '备份', 'data'],
    ['zh-CN', 'BACKUP', 'data'],
    ['zh-TW', '代理', 'general'],
    ['zh-CN', '快捷鍵', 'shortcut'],
    ['en-US', '快捷键', 'shortcut'],
    ['zh-CN', 'mCp', 'mcp'],
    ['en-US', '技能', 'skills'],
    ['zh-TW', '更新', 'about'],
    ['en-US', 'Personal memory', 'memory'],
    ['zh-TW', '介面與外觀', 'display'],
    ['zh-CN', '微信接入与定时任务', 'assistant-automation'],
    ['zh-CN', '自动化', 'assistant-automation']
  ])('searches %s using %s', (lng, term, expected) => {
    mount('provider', lng)
    search(term)
    expect(links()).toEqual([expected])
  })

  it('hides websearch and docprocess from the settings menu while keeping deep routes resolvable', async () => {
    mount('provider')
    fireEvent.click(toggle())
    expect(links()).not.toContain('websearch')
    expect(links()).not.toContain('docprocess')
    expect(menu().getByRole('link', { name: '微信接入与定时任务' })).toHaveAttribute(
      'href',
      '/settings/assistant-automation'
    )

    search('联网搜索')
    expect(menu().queryByRole('link')).not.toBeInTheDocument()
    search('文档处理')
    expect(menu().queryByRole('link')).not.toBeInTheDocument()

    mount('websearch/general')
    expect(await screen.findByText('web-general')).toBeInTheDocument()
    mount('docprocess')
    expect(await screen.findByText('docprocess')).toBeInTheDocument()
  })

  it('opens a filtered advanced result and highlights it in the restored menu', () => {
    mount()
    search('skill')
    fireEvent.click(menu().getByText('技能管理'))
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(menu().getByRole('link', { current: 'page' })).toHaveTextContent('技能管理')
  })

  it.each([
    ['/', '返回对话'],
    ['/new-assistant', '返回智能助手'],
    ['/paintings/edit', '返回创作'],
    ['/notes', '返回']
  ])('keeps the original back and close actions for %s', (path, label) => {
    shell.lastNonSettingsRoute.pathname = path
    mount()
    expect(screen.getByText('设置')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: label }))
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    expect(shell.exitSettings).toHaveBeenCalledTimes(2)
  })
})
