import { CheckCircleOutlined, ReloadOutlined, StopOutlined, WarningOutlined } from '@ant-design/icons'
import { useTheme } from '@renderer/context/ThemeProvider'
import { formatDesktopShortcut, needsMacDesktopPermissions, useDesktopControl } from '@renderer/hooks/useDesktopControl'
import type { DesktopPermissionKind } from '@shared/desktopControl'
import { Alert, Button, Switch, Tag } from 'antd'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { SettingDescription, SettingDivider, SettingGroup, SettingRow, SettingRowTitle } from '.'

const DesktopControlSettingsSection: FC = () => {
  const { theme } = useTheme()
  const { t } = useTranslation()
  const {
    status,
    loaded,
    stopFailed,
    updating,
    checkingPermissions,
    stopping,
    setEnabled,
    refreshPermissions,
    openPermissionSettings,
    emergencyStop
  } = useDesktopControl()

  if (!loaded || !status) return null

  const { permissions } = status
  const isMacPlatform = permissions.platform === 'darwin'
  const macPermissionsMissing = needsMacDesktopPermissions(permissions)
  const showStopBanner = Boolean(status.activeLease) || stopFailed
  const registeredShortcutLabel = formatDesktopShortcut(status.emergencyShortcut, permissions.platform)

  const handleToggle = async (checked: boolean) => {
    try {
      await setEnabled(checked)
      window.toast.success(
        checked ? t('settings.desktopControl.enableSuccess') : t('settings.desktopControl.disableSuccess')
      )
    } catch (error: any) {
      window.toast.error(`${t('settings.desktopControl.toggleFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  const handleRefreshPermissions = async () => {
    try {
      await refreshPermissions()
      window.toast.success(t('settings.desktopControl.refreshSuccess'))
    } catch (error: any) {
      window.toast.error(`${t('settings.desktopControl.refreshFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  const handleOpenSettings = async (kind: DesktopPermissionKind) => {
    try {
      await openPermissionSettings(kind)
    } catch (error: any) {
      window.toast.error(`${t('settings.desktopControl.openSettingsFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  const handleEmergencyStop = async () => {
    try {
      await emergencyStop()
      window.toast.info(t('desktopControl.stoppedToast'))
    } catch (error: any) {
      window.toast.error(`${t('desktopControl.stopFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  return (
    <SettingGroup theme={theme}>
      <SettingRow>
        <TitleCluster>
          <SettingRowTitle>{t('settings.desktopControl.title')}</SettingRowTitle>
          <BetaTag color="blue">{t('settings.desktopControl.beta')}</BetaTag>
        </TitleCluster>
        <Switch
          checked={status.enabled}
          loading={updating}
          disabled={updating || (!permissions.binaryAvailable && !status.enabled)}
          onChange={handleToggle}
          aria-label={t('settings.desktopControl.title')}
        />
      </SettingRow>
      <SettingDescription>{t('settings.desktopControl.description')}</SettingDescription>

      <StatusRow>
        <StatusTag
          icon={permissions.binaryAvailable ? <CheckCircleOutlined /> : <WarningOutlined />}
          color={permissions.binaryAvailable ? 'success' : 'warning'}>
          {permissions.binaryAvailable
            ? t('settings.desktopControl.driverReady')
            : t('settings.desktopControl.driverMissing')}
        </StatusTag>
        <StatusTag color={status.daemonRunning ? 'processing' : 'default'}>
          {status.daemonRunning
            ? t('settings.desktopControl.daemonRunning')
            : t('settings.desktopControl.daemonStandby')}
        </StatusTag>
        {status.activeLease && <StatusTag color="error">{t('desktopControl.activeStatus')}</StatusTag>}
      </StatusRow>

      {!permissions.binaryAvailable && (
        <NoticeAlert type="warning" showIcon description={t('settings.desktopControl.driverMissingHint')} />
      )}

      {showStopBanner && (
        <NoticeAlert
          type="error"
          showIcon
          message={
            status.activeLease ? t('desktopControl.activeBannerTitle') : t('desktopControl.retryStopBannerTitle')
          }
          description={
            status.activeLease
              ? registeredShortcutLabel
                ? t('desktopControl.activeBannerDescription', { shortcut: registeredShortcutLabel })
                : t('desktopControl.activeBannerDescriptionNoShortcut')
              : t('desktopControl.retryStopBannerDescription')
          }
          action={
            <Button
              size="small"
              danger
              type="primary"
              icon={<StopOutlined />}
              loading={stopping}
              onClick={handleEmergencyStop}>
              {status.activeLease ? t('desktopControl.emergencyStop') : t('desktopControl.retryEmergencyStop')}
            </Button>
          }
        />
      )}

      <NoticeAlert type="info" showIcon description={t('settings.desktopControl.safetyNote')} />

      {isMacPlatform && (
        <>
          <SettingDivider />
          <PermissionHeader>
            <PermissionTitle>{t('settings.desktopControl.macPermissionsTitle')}</PermissionTitle>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={checkingPermissions}
              onClick={handleRefreshPermissions}>
              {t('settings.desktopControl.refreshPermissions')}
            </Button>
          </PermissionHeader>
          <SettingDescription>
            {macPermissionsMissing
              ? t('settings.desktopControl.macPermissionsHint')
              : t('settings.desktopControl.macPermissionsGrantedHint')}
          </SettingDescription>
          <PermissionList>
            <PermissionCard>
              <PermissionInfo>
                <PermissionName>
                  {permissions.accessibility === 'granted' ? <CheckCircleOutlined /> : <WarningOutlined />}
                  {t('settings.desktopControl.accessibilityTitle')}
                </PermissionName>
                <StatusTag color={permissions.accessibility === 'granted' ? 'success' : 'warning'}>
                  {permissions.accessibility === 'granted'
                    ? t('settings.desktopControl.permissionGranted')
                    : t('settings.desktopControl.permissionMissing')}
                </StatusTag>
              </PermissionInfo>
              <Button size="small" onClick={() => handleOpenSettings('accessibility')}>
                {t('settings.desktopControl.openAccessibility')}
              </Button>
            </PermissionCard>

            <PermissionCard>
              <PermissionInfo>
                <PermissionName>
                  {permissions.screenRecording === 'granted' ? <CheckCircleOutlined /> : <WarningOutlined />}
                  {t('settings.desktopControl.screenRecordingTitle')}
                </PermissionName>
                <StatusTag color={permissions.screenRecording === 'granted' ? 'success' : 'warning'}>
                  {permissions.screenRecording === 'granted'
                    ? t('settings.desktopControl.permissionGranted')
                    : t('settings.desktopControl.permissionMissing')}
                </StatusTag>
              </PermissionInfo>
              <Button size="small" onClick={() => handleOpenSettings('screenRecording')}>
                {t('settings.desktopControl.openScreenRecording')}
              </Button>
            </PermissionCard>
          </PermissionList>
        </>
      )}

      {permissions.platform === 'win32' && <PlatformHint>{t('settings.desktopControl.windowsNote')}</PlatformHint>}
    </SettingGroup>
  )
}

const TitleCluster = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
`

const BetaTag = styled(Tag)`
  margin-inline-end: 0;
  font-size: 11px;
  line-height: 18px;
`

const StatusRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
`

const StatusTag = styled(Tag)`
  margin-inline-end: 0;
`

const NoticeAlert = styled(Alert)`
  margin-top: 12px;
  border-radius: var(--list-item-border-radius);
`

const PermissionHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
`

const PermissionTitle = styled.div`
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-1);
`

const PermissionList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
`

const PermissionCard = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  border: 0.5px solid var(--color-border);
  border-radius: var(--list-item-border-radius);
  background: var(--color-background-soft);
`

const PermissionInfo = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`

const PermissionName = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-text-1);
  font-weight: 600;
`

const PlatformHint = styled.div`
  margin-top: 10px;
  color: var(--color-text-3);
  font-size: 12px;
`

export default DesktopControlSettingsSection
