import { Button, Flex, Input, Popconfirm, Typography } from 'antd'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

const limit = 3072

export default function UserProfileCard() {
  const { t } = useTranslation()
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const bytes = new TextEncoder().encode(content).length
  useEffect(() => {
    let active = true
    setBusy(true)
    window.api.memory
      .getUserProfile()
      .then((value) => {
        if (active) {
          setSaved(value)
          setContent(value)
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
      if (clear) await window.api.memory.clearUserProfile(saved)
      else await window.api.memory.setUserProfile(content, saved)
      const next = clear ? '' : content
      setContent(next)
      setSaved(next)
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
        {failed && (
          <Button disabled={busy} onClick={() => setReload((value) => value + 1)}>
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
