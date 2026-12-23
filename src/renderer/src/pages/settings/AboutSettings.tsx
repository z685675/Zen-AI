import { HStack } from '@renderer/components/Layout'
import { APP_NAME, AppLogo } from '@renderer/config/env'
import { useTheme } from '@renderer/context/ThemeProvider'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { refreshRemoteModelPolicy } from '@renderer/services/RemoteModelPolicyService'
import { runAsyncFunction } from '@renderer/utils'
import {
  showAppUpdateAvailableModal,
  showAppUpdateDownloadedModal,
  showAppUpdateDownloadingModal
} from '@renderer/utils/appUpdate'
import { APP_SUPPORT_EMAIL, APP_WEBSITE_URL } from '@shared/config/constant'
import { Avatar, Button, Row, Tag } from 'antd'
import { ClipboardList, Download, Globe, Mail, RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { SettingContainer, SettingDivider, SettingGroup, SettingRow, SettingTitle } from '.'
import ReleaseHistoryModal from './ReleaseHistoryModal'

const AboutSettings: FC = () => {
  const [version, setVersion] = useState('')
  const [isPortable, setIsPortable] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [refreshingModelPolicy, setRefreshingModelPolicy] = useState(false)
  const [releaseHistoryOpen, setReleaseHistoryOpen] = useState(false)
  const { t } = useTranslation()
  const { theme } = useTheme()
  const { updateState } = useAppUpdateState()

  const onOpenWebsite = (url: string) => {
    void window.api.openWebsite(url)
  }

  useEffect(() => {
    void runAsyncFunction(async () => {
      const appInfo = await window.api.getAppInfo()
      setVersion(appInfo.version)
      setIsPortable(appInfo.isPortable)
    })
  }, [])

  const onCheckForUpdate = async () => {
    if (updateState.status === 'downloaded' && updateState.updateInfo) {
      showAppUpdateDownloadedModal(t, updateState.updateInfo)
      return
    }

    if (updateState.status === 'available' && updateState.updateInfo) {
      showAppUpdateAvailableModal(t, updateState.updateInfo)
      return
    }

    if (updateState.status === 'downloading' && updateState.updateInfo) {
      showAppUpdateDownloadingModal(t, updateState.updateInfo)
      return
    }

    setCheckingUpdate(true)

    try {
      const result = await window.api.checkForUpdate()

      if (result.status === 'available') {
        showAppUpdateAvailableModal(t, result.updateInfo)
        return
      }

      if (result.status === 'downloading') {
        if (result.updateInfo) showAppUpdateDownloadingModal(t, result.updateInfo)
        else window.toast.info(t('settings.about.checkingUpdate'))
        return
      }

      if (result.status === 'downloaded') {
        showAppUpdateDownloadedModal(t, result.updateInfo)
        return
      }

      if (result.status === 'up-to-date') {
        window.toast.success(t('settings.about.updateNotAvailable'))
        return
      }

      window.toast.error(result.message || t('settings.about.updateError'))
    } catch (error) {
      window.toast.error(error instanceof Error ? error.message : t('settings.about.updateError'))
    } finally {
      setCheckingUpdate(false)
    }
  }

  const getUpdateButtonLabel = () => {
    if (checkingUpdate || updateState.status === 'checking') {
      return t('settings.about.checkingUpdate')
    }

    if (updateState.status === 'downloaded') {
      return t('settings.about.checkUpdate.available')
    }

    if (updateState.status === 'downloading') {
      const percent = updateState.progress?.percent
      return percent && percent > 0
        ? t('settings.about.checkUpdate.downloadingProgress', { percent: Math.round(percent) })
        : t('settings.about.checkUpdate.downloading')
    }

    if (updateState.status === 'available') {
      return t('settings.about.checkUpdate.download')
    }

    return t('settings.about.checkUpdate.label')
  }

  const onRefreshModelPolicy = async () => {
    setRefreshingModelPolicy(true)
    try {
      const snapshot = await refreshRemoteModelPolicy()
      window.toast.success(`Model policy v${snapshot.version} refreshed`)
    } catch (error) {
      window.toast.error(error instanceof Error ? error.message : 'Failed to refresh model policy')
    } finally {
      setRefreshingModelPolicy(false)
    }
  }

  const onCopyUpdateDiagnostics = async () => {
    const progress = updateState.progress
      ? `${Math.round(updateState.progress.percent || 0)}% (${updateState.progress.transferred}/${updateState.progress.total} bytes, ${updateState.progress.bytesPerSecond} B/s)`
      : 'none'
    const diagnostics = [
      `App: ${APP_NAME}`,
      `Current version: ${updateState.currentVersion || version || 'unknown'}`,
      `Portable: ${isPortable ? 'yes' : 'no'}`,
      `Update status: ${updateState.status}`,
      `Update source: ${updateState.source}`,
      `Auto update enabled: ${updateState.autoUpdateEnabled ? 'yes' : 'no'}`,
      `Target version: ${updateState.updateInfo?.version || 'none'}`,
      `Latest version: ${updateState.latestVersion || 'none'}`,
      `Release date: ${updateState.updateInfo?.releaseDate || 'none'}`,
      `Progress: ${progress}`,
      `Message: ${updateState.message || 'none'}`,
      `Copied at: ${new Date().toISOString()}`
    ].join('\n')

    try {
      await navigator.clipboard.writeText(diagnostics)
      window.toast.success(t('settings.about.updateDiagnostics.copied'))
    } catch (error) {
      window.toast.error(
        `${t('settings.about.updateDiagnostics.copyFailed')}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  return (
    <SettingContainer theme={theme}>
      <SettingGroup theme={theme}>
        <SettingTitle>{t('settings.about.title')}</SettingTitle>
        <SettingDivider />
        <AboutHeader>
          <Row align="middle">
            <AvatarWrapper onClick={() => onOpenWebsite(APP_WEBSITE_URL)}>
              <Avatar src={AppLogo} size={80} style={{ minHeight: 80 }} />
            </AvatarWrapper>
            <VersionWrapper>
              <Title>{APP_NAME}</Title>
              <Description>{t('settings.about.description')}</Description>
              <HStack alignItems="center" gap={8}>
                <Tag
                  onClick={() => setReleaseHistoryOpen(true)}
                  color="cyan"
                  style={{ marginTop: 8, cursor: 'pointer' }}>
                  v{version}
                </Tag>
                {isPortable && (
                  <Tag color="gold" style={{ marginTop: 8 }}>
                    Portable
                  </Tag>
                )}
              </HStack>
            </VersionWrapper>
          </Row>
        </AboutHeader>
      </SettingGroup>

      <SettingGroup theme={theme}>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <Download size={18} />
            {t('settings.about.checkUpdate.label')}
          </SettingRowTitle>
          <Button loading={checkingUpdate} onClick={() => void onCheckForUpdate()}>
            {getUpdateButtonLabel()}
          </Button>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <RefreshCw size={18} />
            Remote model policy
          </SettingRowTitle>
          <Button loading={refreshingModelPolicy} onClick={() => void onRefreshModelPolicy()}>
            Refresh policy
          </Button>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <ClipboardList size={18} />
            {t('settings.about.updateDiagnostics.title')}
          </SettingRowTitle>
          <Button onClick={() => void onCopyUpdateDiagnostics()}>{t('settings.about.updateDiagnostics.copy')}</Button>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <Download size={18} />
            {t('settings.about.releases.title')}
          </SettingRowTitle>
          <Button onClick={() => setReleaseHistoryOpen(true)}>{t('settings.about.releases.button')}</Button>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <Globe size={18} />
            {t('settings.about.website.title')}
          </SettingRowTitle>
          <HStack alignItems="center" gap={12}>
            <WebsiteLink type="button" onClick={() => onOpenWebsite(APP_WEBSITE_URL)}>
              {APP_WEBSITE_URL}
            </WebsiteLink>
            <Button onClick={() => onOpenWebsite(APP_WEBSITE_URL)}>{t('settings.about.website.button')}</Button>
          </HStack>
        </SettingRow>
        <SettingDivider />
        <SettingRow>
          <SettingRowTitle>
            <Mail size={18} />
            {t('settings.about.contact.title')}
          </SettingRowTitle>
          <ContactEmail>{APP_SUPPORT_EMAIL}</ContactEmail>
        </SettingRow>
      </SettingGroup>
      <ReleaseHistoryModal open={releaseHistoryOpen} onClose={() => setReleaseHistoryOpen(false)} />
    </SettingContainer>
  )
}

const AboutHeader = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 5px 0;
`

const VersionWrapper = styled.div`
  display: flex;
  flex-direction: column;
  min-height: 80px;
  justify-content: center;
  align-items: flex-start;
`

const Title = styled.div`
  font-size: 20px;
  font-weight: bold;
  color: var(--color-text-1);
  margin-bottom: 5px;
`

const Description = styled.div`
  font-size: 14px;
  color: var(--color-text-2);
  text-align: center;
`

const AvatarWrapper = styled.div`
  position: relative;
  cursor: pointer;
  margin-right: 15px;
`

export const SettingRowTitle = styled.div`
  font-size: 14px;
  line-height: 18px;
  color: var(--color-text-1);
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 10px;
`

const ContactEmail = styled.div`
  font-size: 14px;
  color: var(--color-text-2);
  user-select: text;
`

const WebsiteLink = styled.button`
  border: 0;
  padding: 0;
  background: transparent;
  font-size: 14px;
  color: var(--color-text-2);
  cursor: pointer;

  &:hover {
    color: var(--color-primary);
    text-decoration: underline;
  }
`

export default AboutSettings
