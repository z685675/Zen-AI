import { McpLogo } from '@renderer/components/Icons'
import Scrollbar from '@renderer/components/Scrollbar'
import {
  Brain,
  CalendarClock,
  ChevronRight,
  Cloud,
  Command,
  FileCode,
  HardDrive,
  Info,
  MonitorCog,
  Package,
  PictureInPicture2,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  TextCursorInput,
  X,
  Zap
} from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import styled from 'styled-components'

const preferenceKey = 'zen.settings.advancedExpanded'

const common = [
  {
    path: 'provider',
    title: 'settings.provider.title',
    icon: Cloud,
    aliases: '配对码 配對碼 服务商 服務商 密钥 金鑰 密鑰 pairing-code api-key provider'
  },
  { path: 'model', title: 'settings.model', icon: Package, aliases: '默认模型 預設模型 default model' },
  {
    path: 'general',
    title: 'settings.general.label',
    icon: Settings2,
    aliases: '代理 网络 網路 语言 語言 开机 啟動 proxy language startup'
  },
  {
    path: 'display',
    title: 'settings.navigation.display',
    icon: MonitorCog,
    aliases: '显示 顯示 主题 主題 深色 字体 字型 display theme dark font'
  },
  {
    path: 'memory',
    title: 'settings.navigation.memory',
    icon: Brain,
    aliases: '个人记忆 個人記憶 偏好 personal memory preferences'
  },
  {
    path: 'about',
    title: 'settings.navigation.about',
    icon: Info,
    aliases: '版本 更新 升级 升級 反馈 回饋 version update upgrade feedback'
  }
]

const advanced = [
  {
    path: 'data',
    title: 'settings.data.title',
    icon: HardDrive,
    aliases: '备份 備份 恢复 還原 同步 导出 匯出 导入 匯入 backup restore sync export import webdav s3'
  },
  { path: 'mcp', title: 'settings.mcp.title', icon: McpLogo, aliases: '工具 插件 外掛 model-context-protocol tools' },
  { path: 'skills', title: 'settings.navigation.skills', icon: Sparkles, aliases: '技能 skill' },
  {
    path: 'assistant-environment',
    title: 'settings.navigation.environment',
    icon: ShieldCheck,
    aliases: '桌面控制 权限 權限 desktop-control permissions'
  },
  {
    path: 'websearch',
    title: 'settings.navigation.webSearch',
    icon: Search,
    aliases: '网络搜索 網路搜尋 搜索引擎 搜尋引擎 web search'
  },
  {
    path: 'assistant-automation',
    title: 'settings.navigation.automation',
    icon: CalendarClock,
    aliases: '微信 定时任务 定時任務 排程 wechat schedule tasks'
  },
  {
    path: 'api-server',
    title: 'apiServer.title',
    icon: Server,
    aliases: '端口 連接埠 密钥 金鑰 密鑰 api-key token port'
  },
  {
    path: 'docprocess',
    title: 'settings.tool.preprocess.title',
    icon: FileCode,
    aliases: '文档 文件 解析 pdf ocr document'
  },
  {
    path: 'quickphrase',
    title: 'settings.quickPhrase.title',
    icon: Zap,
    aliases: '常用语 常用語 quick phrase snippets'
  },
  {
    path: 'shortcut',
    title: 'settings.shortcuts.title',
    icon: Command,
    aliases: '热键 熱鍵 快速鍵 快捷键 快捷鍵 hotkey shortcut'
  },
  {
    path: 'quickAssistant',
    title: 'settings.quickAssistant.title',
    icon: PictureInPicture2,
    aliases: '小窗 悬浮 視窗 quick assistant'
  },
  {
    path: 'selectionAssistant',
    title: 'selection.name',
    icon: TextCursorInput,
    aliases: '划词 劃詞 選取 选中 selection'
  }
]

const items = [...common, ...advanced]

function readPreference() {
  try {
    return localStorage.getItem(preferenceKey) === 'true'
  } catch {
    return false
  }
}

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
}

export default function SettingsMenu() {
  const { t } = useTranslation()
  const location = useLocation()
  const segment = location.pathname.split('/')[2]?.toLowerCase()
  // Legacy deep links still show their shutdown notice and have no separate menu item.
  const current = segment === 'channels' || segment === 'scheduled-tasks' ? 'assistant-automation' : segment
  const active = items.find((item) => item.path.toLowerCase() === current)
  const [preferredOpen, setPreferredOpen] = useState(readPreference)
  const [collapsedHere, setCollapsedHere] = useState(false)
  const isAdvanced = active !== undefined && advanced.includes(active)
  const expanded = preferredOpen || (isAdvanced && !collapsedHere)
  const [search, setSearch] = useState('')
  const query = normalize(search)
  const input = useRef<HTMLInputElement>(null)
  const activeLink = useRef<HTMLAnchorElement>(null)

  // A new navigation must reveal its target even after a manual collapse or a search.
  useLayoutEffect(() => {
    setSearch('')
    setCollapsedHere(false)
  }, [location])

  function revealActive() {
    activeLink.current?.scrollIntoView?.({ block: 'nearest' })
  }

  useLayoutEffect(() => {
    if (!query && (expanded || !isAdvanced)) revealActive()
  }, [location, expanded, isAdvanced, query])

  function toggleAdvanced() {
    setPreferredOpen(!expanded)
    setCollapsedHere(expanded)
    try {
      localStorage.setItem(preferenceKey, String(!expanded))
    } catch {
      // Keep the in-memory preference when storage is unavailable.
    }
  }

  function renderLink(item: (typeof items)[number]) {
    const Icon = item.icon
    return (
      <MenuLink
        key={item.path}
        to={`/settings/${item.path}`}
        ref={active === item ? activeLink : undefined}
        className={active === item ? 'active' : undefined}
        aria-current={active === item ? 'page' : undefined}>
        <Icon width={17} height={17} aria-hidden="true" />
        {t(item.title)}
      </MenuLink>
    )
  }

  const matches = query
    ? items.filter(({ title, aliases, path }) =>
        [t(title), path, ...aliases.split(' '), ...['zh-CN', 'zh-TW', 'en-US'].map((lng) => t(title, { lng }))].some(
          (term) => normalize(term).includes(query)
        )
      )
    : []

  return (
    <Menu aria-label={t('settings.title')}>
      <SearchBox>
        <Search size={15} aria-hidden="true" />
        <input
          ref={input}
          type="search"
          aria-label={t('settings.navigation.search')}
          placeholder={t('settings.navigation.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && search && !event.nativeEvent.isComposing) {
              event.stopPropagation()
              setSearch('')
            }
          }}
        />
        {search && (
          <button
            type="button"
            aria-label={t('common.clear')}
            onClick={() => {
              setSearch('')
              input.current?.focus()
            }}>
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </SearchBox>
      <MenuScroll>
        {query ? (
          matches.length ? (
            matches.map(renderLink)
          ) : (
            <Empty role="status">{t('settings.navigation.empty')}</Empty>
          )
        ) : (
          <>
            <GroupLabel>{t('settings.navigation.common')}</GroupLabel>
            {common.map(renderLink)}
            <Toggle type="button" aria-expanded={expanded} aria-controls="advanced-settings" onClick={toggleAdvanced}>
              {t('settings.navigation.advanced')}
              <ChevronRight size={15} aria-hidden="true" />
            </Toggle>
            <Advanced
              id="advanced-settings"
              aria-hidden={!expanded}
              inert={!expanded}
              onTransitionEnd={(event) => {
                if (expanded && isAdvanced && event.target === event.currentTarget) revealActive()
              }}>
              <div>{advanced.map(renderLink)}</div>
            </Advanced>
          </>
        )}
      </MenuScroll>
    </Menu>
  )
}

const Menu = styled.nav`
  display: flex;
  flex-direction: column;
  flex: 0 0 var(--settings-width);
  min-width: 0;
  border-right: 0.5px solid var(--zen-border);
  user-select: none;

  svg {
    flex-shrink: 0;
  }
  :is(a, button):focus-visible {
    outline: 1px solid var(--zen-accent);
    outline-offset: -1px;
  }
  @media (prefers-reduced-motion: reduce) {
    && * {
      transition: none;
    }
  }
`

const SearchBox = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 12px 8px;
  padding: 0 9px;
  min-height: 34px;
  color: var(--zen-text-3);
  border-radius: var(--zen-radius-sm);
  background: var(--zen-bg-subtle);
  border: 1px solid transparent;

  &:focus-within {
    background: var(--zen-bg-elevated);
    border-color: var(--zen-text-3);
  }
  input {
    flex: 1;
    min-width: 0;
    border: none;
    background: transparent;
    outline: none;
    font-size: 13px;
    color: var(--zen-text-1);
    &::placeholder {
      color: var(--zen-text-3);
    }
    &::-webkit-search-cancel-button {
      display: none;
    }
  }
  button {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    background: transparent;
    border: none;
    color: inherit;
    border-radius: var(--zen-radius-sm);
    cursor: pointer;
    &:hover {
      background: var(--zen-bg-hover);
      color: var(--zen-text-1);
    }
  }
`

const MenuScroll = styled(Scrollbar)`
  padding: 0 8px 14px 12px;
  scroll-padding-block: 6px;
`

const GroupLabel = styled.h2`
  margin: 0;
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 500;
  color: var(--zen-text-3);
`

const MenuLink = styled(Link)`
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  margin: 2px 0;
  border-radius: var(--zen-radius-sm);
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  text-decoration: none;
  color: var(--zen-text-2);
  transition: background 150ms ease, color 150ms ease;
  &:hover {
    color: var(--zen-text-1);
    background: var(--zen-bg-hover);
  }
  &[aria-current] {
    color: var(--zen-text-1);
    background: var(--zen-glass-active);
    box-shadow: var(--zen-shadow-active);
  }
`

const Toggle = styled.button`
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  margin-top: 10px;
  padding: 10px;
  color: var(--zen-text-2);
  font-size: 13px;
  font-weight: 500;
  background: transparent;
  border: none;
  border-top: 1px solid var(--zen-border);
  cursor: pointer;
  &:hover {
    color: var(--zen-text-1);
    background: var(--zen-bg-hover);
  }
  svg {
    transition: transform 160ms ease;
  }
  &[aria-expanded='true'] svg {
    transform: rotate(90deg);
  }
`

const Advanced = styled.div`
  display: grid;
  grid-template-rows: 1fr;
  transition: grid-template-rows 180ms ease;
  &[aria-hidden='true'] {
    grid-template-rows: 0fr;
  }
  > div {
    min-height: 0;
    overflow: clip;
  }
`

const Empty = styled.p`
  margin: 20px 10px;
  text-align: center;
  font-size: 13px;
  line-height: 1.6;
  color: var(--zen-text-3);
`
