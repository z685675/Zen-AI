import { formatDesktopShortcut, needsMacDesktopPermissions, useDesktopControl } from '@renderer/hooks/useDesktopControl'
import { Button, Popover, Switch, Tag } from 'antd'
import { Monitor, OctagonX, Settings2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'

export default function DesktopControlQuickButton() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const { status, loaded, stopFailed, updating, stopping, setEnabled, emergencyStop } = useDesktopControl()

  if (!loaded || !status) return null

  const { permissions } = status
  const isActive = Boolean(status.activeLease)
  const needsStopAction = isActive || stopFailed
  const macMissing = needsMacDesktopPermissions(permissions)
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

  const handleStop = async () => {
    try {
      await emergencyStop()
      window.toast.info(t('desktopControl.stoppedToast'))
      setOpen(false)
    } catch (error: any) {
      window.toast.error(`${t('desktopControl.stopFailed')}: ${error?.message ?? String(error)}`)
    }
  }

  const content = (
    <div className="flex w-[260px] flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-(--zen-text-1) text-[13px]">
          <Monitor size={14} />
          <span>{t('settings.desktopControl.title')}</span>
        </div>
        <Switch
          size="small"
          checked={status.enabled}
          loading={updating}
          disabled={updating || (!permissions.binaryAvailable && !status.enabled)}
          onChange={handleToggle}
          aria-label={t('settings.desktopControl.title')}
        />
      </div>

      <div className="text-(--zen-text-2) text-xs leading-relaxed">{t('desktopControl.quickDescription')}</div>

      <div className="flex flex-wrap items-center gap-1.5">
        {!permissions.binaryAvailable ? (
          <Tag color="warning" style={{ marginInlineEnd: 0 }}>
            {t('settings.desktopControl.driverMissing')}
          </Tag>
        ) : isActive ? (
          <Tag color="error" style={{ marginInlineEnd: 0 }}>
            {t('desktopControl.activeStatus')}
          </Tag>
        ) : macMissing && status.enabled ? (
          <Tag color="warning" style={{ marginInlineEnd: 0 }}>
            {t('desktopControl.macPermissionsNeeded')}
          </Tag>
        ) : (
          <Tag color={status.enabled ? 'success' : 'default'} style={{ marginInlineEnd: 0 }}>
            {status.enabled ? t('desktopControl.enabledBadge') : t('desktopControl.disabledBadge')}
          </Tag>
        )}
      </div>

      {needsStopAction && (
        <Button
          danger
          type="primary"
          size="small"
          block
          loading={stopping}
          icon={<OctagonX size={13} />}
          onClick={handleStop}>
          {isActive
            ? registeredShortcutLabel
              ? `${t('desktopControl.emergencyStop')} (${registeredShortcutLabel})`
              : t('desktopControl.emergencyStop')
            : t('desktopControl.retryEmergencyStop')}
        </Button>
      )}

      <button
        type="button"
        className="flex items-center justify-center gap-1.5 rounded-(--zen-radius-sm) border border-(--zen-border) bg-(--zen-bg-subtle) px-2.5 py-1 text-(--zen-text-2) text-xs hover:bg-(--zen-bg-hover) hover:text-(--zen-text-1)"
        onClick={() => {
          setOpen(false)
          navigate('/settings/assistant-environment')
        }}>
        <Settings2 size={12} />
        <span>{t('desktopControl.openSettings')}</span>
      </button>
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={['click']}
      placement="topLeft"
      arrow={false}
      styles={{ body: { padding: 12 } }}
      content={content}>
      <button
        type="button"
        aria-label={t('settings.desktopControl.title')}
        aria-expanded={open}
        title={t('settings.desktopControl.title')}
        className={`flex h-7 items-center gap-1.5 rounded-(--zen-radius-sm) border px-2 text-xs transition-colors ${
          needsStopAction
            ? 'border-red-500/50 bg-red-500/10 text-red-600 hover:bg-red-500/15 dark:text-red-400'
            : status.enabled
              ? 'border-(--color-primary)/40 bg-(--color-primary-mute) text-(--color-primary) hover:opacity-90'
              : 'border-(--zen-border) bg-(--zen-bg-subtle) text-(--zen-text-2) hover:bg-(--zen-bg-hover)'
        }`}>
        <Monitor size={13} />
        {needsStopAction && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" aria-hidden="true" />}
      </button>
    </Popover>
  )
}
