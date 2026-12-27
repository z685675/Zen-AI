import { selectChatProfileEnabled, setChatProfileEnabled } from '@renderer/store/memory'
import { Button, Flex, Input, Popconfirm, Switch, Typography } from 'antd'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDispatch, useSelector } from 'react-redux'

const limit = 3072

export default function UserProfileCard() {
  const { t } = useTranslation()
  const dispatch = useDispatch()
  const enabled = useSelector(selectChatProfileEnabled)
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState<string>()
  const [ticket, setTicket] = useState('')
  const [hasLegacy, setLegacy] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const bytes = new TextEncoder().encode(content).length
  useEffect(() => {
    let active = true
    setBusy(true)
    window.api.memory
      .editUserProfile(reload < 0)
      .then((value) => {
        if (active) {
          setTicket(value.ticket)
          setLegacy(value.hasLegacy)
          setSaved(value.saved)
          setContent(value.content)
          setFailed(false)
        }
      })
      .catch(() => {
        if (active) setFailed(true)
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [reload])
  const save = async (clear: boolean) => {
    setBusy(true)
    try {
      const next = clear
        ? await window.api.memory.clearUserProfile(ticket)
        : await window.api.memory.setUserProfile(content, ticket)
      setTicket(next.ticket)
      setContent(next.content)
      setSaved(next.saved)
      setFailed(false)
      window.toast.success(t('memory.profile.saved'))
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Flex vertical gap={10}>
      <label htmlFor="user-profile">
        <strong>{t('memory.profile.title')}</strong>
      </label>
      <Typography.Text type="secondary">{t('memory.profile.help')}</Typography.Text>
      <Flex align="center" justify="space-between" gap={8}>
        <label htmlFor="use-chat-profile">{t('memory.profile.useInChat')}</label>
        <Switch id="use-chat-profile" checked={enabled} onChange={(value) => dispatch(setChatProfileEnabled(value))} />
      </Flex>
      <Input.TextArea
        id="user-profile"
        rows={4}
        disabled={busy || saved === undefined}
        value={content}
        onChange={(event) => setContent(event.target.value)}
        status={bytes > limit ? 'error' : undefined}
        placeholder={t('memory.profile.placeholder')}
      />
      {failed && (
        <Typography.Text role="alert" type="danger">
          {t('memory.profile.failed')}
        </Typography.Text>
      )}
      <Flex gap={8} align="center" wrap>
        <Typography.Text
          type={bytes > limit ? 'danger' : 'secondary'}
          style={{ marginRight: 'auto' }}
          aria-live="polite">
          {t('memory.profile.bytes', { bytes })}
        </Typography.Text>
        {hasLegacy && (
          <Button disabled={busy} onClick={() => setReload((v) => -Math.abs(v) - 1)}>
            {t('common.import')} USER_PROFILE.md
          </Button>
        )}
        {failed && (
          <Button disabled={busy} onClick={() => setReload((value) => Math.abs(value) + 1)}>
            {t('memory.profile.reload')}
          </Button>
        )}
        <Popconfirm
          title={t('memory.profile.confirm')}
          onConfirm={() => save(true)}
          okText={t('memory.profile.clear')}
          cancelText={t('memory.profile.cancel')}>
          <Button danger disabled={busy || (!saved && !failed)}>
            {t('memory.profile.clear')}
          </Button>
        </Popconfirm>
        <Button
          type="primary"
          disabled={busy || saved === undefined || content === saved || bytes > limit}
          onClick={() => save(false)}>
          {t('memory.profile.save')}
        </Button>
      </Flex>
    </Flex>
  )
}
