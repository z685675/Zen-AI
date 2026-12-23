import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, SECOND_MIN_WINDOW_WIDTH } from '@shared/config/constant'
import { IpcChannel } from '@shared/IpcChannel'
import { fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SidebarBodySlot, SidebarSlotProvider, useSidebarCreateAction, useSidebarShell } from '../SidebarSlotProvider'

vi.mock('@renderer/config/constant', () => ({ isMac: false }))
vi.mock('@renderer/hooks/useShortcuts', () => ({ useShortcut: vi.fn() }))

const setMinimumSize = vi.fn().mockResolvedValue(undefined)
const createTask = vi.fn()
const createConversation = vi.fn()
const ipcOn = vi.fn(() => vi.fn())

function Harness() {
  const shell = useSidebarShell()
  if (!shell) return null
  return (
    <>
      <div data-testid="sidebar" ref={shell.setBodySlot} data-collapsed={shell.collapsed} />
      <button type="button" onClick={shell.toggleSidebar}>
        Toggle
      </button>
      <button type="button" onClick={shell.requestCreate}>
        Create
      </button>
      <button type="button" onClick={shell.exitSettings}>
        Exit Settings
      </button>
      <button type="button" onClick={shell.exitPaintings}>
        Exit Paintings
      </button>
      <span data-testid="return-route">
        {shell.lastNonSettingsRoute.pathname}
        {shell.lastNonSettingsRoute.search}
      </span>
      <span data-testid="paintings-return-route">
        {shell.lastNonPaintingsRoute.pathname}
        {shell.lastNonPaintingsRoute.search}
      </span>
      <Link to="/">Chat</Link>
      <Link to="/new-assistant?session=1">Assistant</Link>
      <Link to="/paintings">Paintings</Link>
      <Link to="/settings/provider">Settings</Link>
      <Link to="/settings/model">Settings Model</Link>
      <Routes>
        <Route path="/" element={<Page title="Conversation list" create={createConversation} />} />
        <Route path="/new-assistant" element={<Page title="Task list" create={createTask} />} />
        <Route path="/paintings" element={<p>Image Canvas</p>} />
        <Route path="/settings/*" element={<p>Settings View</p>} />
      </Routes>
    </>
  )
}

function Page({ title, create }: { title: string; create: () => void }) {
  useSidebarCreateAction(create)
  return <SidebarBodySlot>{title}</SidebarBodySlot>
}

function mount(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SidebarSlotProvider>
        <Harness />
      </SidebarSlotProvider>
    </MemoryRouter>
  )
}

describe('SidebarSlotProvider', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('api', { window: { setMinimumSize } })
    vi.stubGlobal('electron', { ipcRenderer: { on: ipcOn } })
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('portals the active list, auto-collapses sidebar on Paintings, and resets after leaving Paintings', () => {
    mount()
    const sidebar = screen.getByTestId('sidebar')
    expect(sidebar).toHaveTextContent('Conversation list')
    expect(setMinimumSize).toHaveBeenLastCalledWith(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)

    fireEvent.click(screen.getByRole('link', { name: 'Paintings' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    expect(sidebar).not.toHaveTextContent('Conversation list')
    expect(setMinimumSize).toHaveBeenLastCalledWith(SECOND_MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')
    expect(setMinimumSize).toHaveBeenLastCalledWith(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)

    fireEvent.click(screen.getByRole('link', { name: 'Chat' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')
    fireEvent.keyDown(window, { code: 'KeyB', ctrlKey: true })
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')

    fireEvent.keyDown(window, { code: 'KeyB', ctrlKey: true, repeat: true })
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    fireEvent.click(screen.getByRole('link', { name: 'Paintings' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')
    expect(ipcOn).toHaveBeenCalledWith(IpcChannel.Windows_ToggleSidebar, expect.any(Function))
  })

  it('uses the chat action in Chat and creates a task after switching from another page', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(createConversation).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('link', { name: 'Paintings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Task list')
    expect(createTask).toHaveBeenCalledTimes(1)
  })

  it('collapses the sidebar by default on Settings and resets after leaving Settings', () => {
    mount()
    const sidebar = screen.getByTestId('sidebar')
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    expect(setMinimumSize).toHaveBeenLastCalledWith(SECOND_MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')

    fireEvent.click(screen.getByRole('link', { name: 'Settings Model' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')

    fireEvent.click(screen.getByRole('link', { name: 'Chat' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }))
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
  })

  it('remembers the last non-settings route across sub-pages and exits in one step', () => {
    mount()
    fireEvent.click(screen.getByRole('link', { name: 'Assistant' }))
    expect(screen.getByTestId('return-route')).toHaveTextContent('/new-assistant?session=1')

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }))
    fireEvent.click(screen.getByRole('link', { name: 'Settings Model' }))
    expect(screen.getByTestId('return-route')).toHaveTextContent('/new-assistant?session=1')

    fireEvent.click(screen.getByRole('button', { name: 'Exit Settings' }))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Task list')
  })

  it('falls back to chat root when exiting settings entered directly', () => {
    mount('/settings/provider')
    expect(screen.getByTestId('return-route')).toHaveTextContent('/')
    fireEvent.click(screen.getByRole('button', { name: 'Exit Settings' }))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Conversation list')
  })

  it('remembers the last non-paintings route across settings detour and exits back to it', () => {
    mount()
    fireEvent.click(screen.getByRole('link', { name: 'Assistant' }))
    expect(screen.getByTestId('paintings-return-route')).toHaveTextContent('/new-assistant?session=1')

    fireEvent.click(screen.getByRole('link', { name: 'Paintings' }))
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true')
    expect(screen.getByTestId('paintings-return-route')).toHaveTextContent('/new-assistant?session=1')

    // Visiting Settings from Paintings and exiting returns to Paintings while preserving Assistant as Paintings' return target.
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Exit Settings' }))
    expect(screen.getByText('Image Canvas')).toBeInTheDocument()
    expect(screen.getByTestId('paintings-return-route')).toHaveTextContent('/new-assistant?session=1')

    fireEvent.click(screen.getByRole('button', { name: 'Exit Paintings' }))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Task list')
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'false')
  })

  it('falls back to chat root when exiting paintings entered directly', () => {
    mount('/paintings')
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true')
    expect(screen.getByTestId('paintings-return-route')).toHaveTextContent('/')
    fireEvent.click(screen.getByRole('button', { name: 'Exit Paintings' }))
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Conversation list')
  })
})
