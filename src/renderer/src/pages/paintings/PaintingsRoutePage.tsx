import { Navbar, NavbarCenter } from '@renderer/components/app/Navbar'
import { useSidebarShell } from '@renderer/context/SidebarSlotProvider'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import ImageCanvasPage from './ImageCanvasPage'

export default function PaintingsRoutePage() {
  const shell = useSidebarShell()
  const { t } = useTranslation()

  const returnPathname = shell?.lastNonPaintingsRoute.pathname ?? '/'
  const backLabel =
    returnPathname === '/'
      ? t('settings.navigation.backToChat')
      : returnPathname === '/new-assistant'
        ? t('settings.navigation.backToAssistant')
        : t('settings.navigation.back')

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }}>
      <Navbar>
        <NavbarCenter style={{ borderRight: 'none' }}>
          {shell && (
            <PaintingsTopBar>
              <BackButton type="button" onClick={shell.exitPaintings} aria-label={backLabel}>
                <ArrowLeft size={14} strokeWidth={2} />
                <span>{backLabel}</span>
              </BackButton>
              <TopBarDivider aria-hidden="true" />
              <PaintingsTitle>{t('app_shell.image_workbench')}</PaintingsTitle>
            </PaintingsTopBar>
          )}
        </NavbarCenter>
      </Navbar>
      <ImageCanvasPage />
    </div>
  )
}

const PaintingsTopBar = styled.div`
  display: inline-flex;
  align-items: center;
  min-width: 0;
  gap: 10px;
`

const BackButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px 0 9px;
  border-radius: var(--zen-radius-sm);
  border: 0.5px solid var(--zen-border);
  background: var(--zen-glass-active);
  box-shadow: var(--zen-shadow-active);
  color: var(--zen-text-1);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  -webkit-app-region: no-drag;
  transition:
    background 150ms ease,
    border-color 150ms ease,
    color 150ms ease,
    transform 130ms ease;

  &:hover {
    background: var(--zen-bg-hover);
    border-color: var(--zen-border-strong);
  }

  &:active {
    transform: scale(0.97);
  }
`

const TopBarDivider = styled.span`
  width: 1px;
  height: 13px;
  background: var(--zen-border-strong);
  opacity: 0.65;
  flex-shrink: 0;
`

const PaintingsTitle = styled.span`
  font-size: 13px;
  font-weight: 500;
  color: var(--zen-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`
