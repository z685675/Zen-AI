import { useTopicMessages } from '@renderer/hooks/useMessageOperations'
import { collectSessionArtifacts, localArtifactKey } from '@renderer/pages/home/Messages/artifactShortcuts'
import { useArtifactAvailability } from '@renderer/pages/home/Messages/useArtifactAvailability'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { useAppSelector } from '@renderer/store'
import { formatFileSize } from '@renderer/utils/file'
import { MAX_DELIVERABLE_IMAGE_BYTES } from '@shared/filePathStatus'
import { Button, Drawer, Empty, Input, List, Modal, Tag } from 'antd'
import {
  Box,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FileType2,
  FolderOpen,
  ImageIcon,
  PackageOpen,
  Presentation
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { shallowEqual } from 'react-redux'

const raster = /\.(?:png|jpe?g|webp|gif)$/i
function appearance(file: string) {
  if (raster.test(file) || /\.svg$/i.test(file)) return { Icon: ImageIcon, label: 'assistantDeliverables.image' }
  if (/\.html?$/i.test(file)) return { Icon: FileCode2, label: 'assistantDeliverables.html' }
  if (/\.(?:dxf|glb|ifc)$/i.test(file)) return { Icon: Box, label: 'assistantDeliverables.model' }
  if (/\.pptx?$/i.test(file)) return { Icon: Presentation }
  if (/\.(?:xlsx?|csv)$/i.test(file)) return { Icon: FileSpreadsheet }
  if (/\.pdf$/i.test(file)) return { Icon: FileType2 }
  return { Icon: FileText }
}

export default function SessionDeliverables({ topicId, sessionId }: { topicId: string; sessionId?: string }) {
  const { t, i18n } = useTranslation()
  const [preview, setPreview] = useState<{ name: string; src: string; session: string }>()
  const [loading, setLoading] = useState<string>()
  const previewRequest = useRef(0)
  const invalidatePreview = useCallback(() => {
    previewRequest.current++
  }, [])
  useEffect(() => {
    setPreview(undefined)
    setLoading(undefined)
    return invalidatePreview
  }, [sessionId, topicId, invalidatePreview])
  const closeDrawer = () => {
    previewRequest.current++
    setLoading(undefined)
    setPreview(undefined)
    setOpen(false)
  }
  const showPreview = async (file: string, name: string) => {
    if (!sessionId) return
    const id = ++previewRequest.current
    setLoading(file)
    try {
      const src = await window.api.agentLifecycle.previewImage(sessionId, file)
      if (id !== previewRequest.current) return
      if (!src?.startsWith('data:image/webp;base64,')) throw new Error('Preview unavailable')
      setPreview({ name, src, session: sessionId })
    } catch {
      if (id === previewRequest.current) window.toast.error(t('assistantDeliverables.preview_error'))
    } finally {
      if (id === previewRequest.current) setLoading(undefined)
    }
  }
  const messages = useTopicMessages(topicId)
  const blocks = useAppSelector(
    (state) => messages.flatMap((message) => message.blocks.map((id) => state.messageBlocks.entities[id])),
    shallowEqual
  )
  const registered = useMemo(
    () =>
      collectSessionArtifacts(
        messages,
        Object.fromEntries(blocks.filter((block) => !!block).map((block) => [block.id, block]))
      ),
    [messages, blocks]
  )
  const [saved, setSaved] = useState<{ session: string; paths: string[] }>()
  useEffect(() => {
    if (!sessionId) return
    let generation = 0
    const refresh = () => {
      const request = ++generation
      void window.api.agentLifecycle
        .recoveredOutputs(sessionId)
        .then((paths) => {
          if (request === generation) setSaved({ session: sessionId, paths })
        })
        .catch(() => undefined)
    }
    const off = window.api.agentLifecycle.onRecoveredUpdated((id) => {
      if (id === sessionId) refresh()
    })
    refresh()
    return () => {
      generation++
      off()
    }
  }, [sessionId])
  const recovered = useMemo(() => (saved && saved.session === sessionId ? saved.paths : []), [saved, sessionId])
  const artifacts = useMemo(() => {
    const known = new Set(registered.map((item) => localArtifactKey(item.path)))
    return [
      ...recovered
        .filter((path) => !known.has(localArtifactKey(path)))
        .map((path) => ({
          path,
          kind: undefined,
          format: path.split('.').at(-1),
          turn: 0,
          occurrences: 1,
          registrationId: 'recovered-' + path
        })),
      ...registered
    ]
  }, [registered, recovered])
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const availability = useArtifactAvailability(artifacts)
  const filtered = artifacts.filter((item) => item.path.toLowerCase().includes(query.trim().toLowerCase()))
  const count = artifacts.filter((item) => availability.status(item.path) !== 'missing').length
  return (
    <>
      <Button
        type="text"
        size="small"
        icon={<PackageOpen size={16} />}
        onClick={() => {
          setOpen(true)
          void availability.refresh()
        }}>
        {t(recovered.length ? 'assistantDeliverables.recovered_entry' : 'assistantDeliverables.entry', { count })}
      </Button>
      <Drawer
        title={t('assistantDeliverables.title')}
        open={open}
        onClose={closeDrawer}
        width="min(520px, 90vw)"
        destroyOnHidden>
        <p className="text-(--color-text-2) text-xs">{t('assistantDeliverables.notice')}</p>
        <Button size="small" onClick={() => void availability.refresh()}>
          {t('common.refresh')}
        </Button>
        <Input.Search
          aria-label={t('assistantDeliverables.search')}
          placeholder={t('assistantDeliverables.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          allowClear
        />
        <List
          dataSource={filtered}
          rowKey={(item) => localArtifactKey(item.path)}
          pagination={filtered.length > 15 ? { pageSize: 15, size: 'small', showSizeChanger: false } : false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={t(artifacts.length ? 'assistantDeliverables.no_match' : 'assistantDeliverables.empty')}
              />
            )
          }}
          renderItem={(item) => {
            const name = item.path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? item.path
            const status = availability.status(item.path)
            const meta = availability.metadata(item.path)
            const { Icon, label } = appearance(name)
            const directory = item.kind === 'directory'
            const html = !directory && /\.html?$/i.test(name)
            const large = (meta?.size ?? 0) > MAX_DELIVERABLE_IMAGE_BYTES
            const ext = name.includes('.') ? name.split('.').at(-1)?.toUpperCase() : item.format?.toUpperCase()
            const badge = label ? t(label) + (html ? '' : ' · ' + ext) : ext
            return (
              <List.Item className="items-stretch! flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  {item.kind === 'directory' ? <FolderOpen size={16} /> : <Icon size={16} />}
                  <span className="min-w-0 flex-1 truncate" title={name}>
                    {name}
                  </span>
                  <span className="text-(--color-text-2) text-xs">
                    {item.kind === 'directory' ? t('assistantDeliverables.folder') : badge}
                  </span>
                </div>
                {!directory && status === 'available' && meta && (meta.size != null || meta.modifiedAt != null) && (
                  <div className="flex flex-wrap gap-2 text-(--color-text-2) text-xs">
                    {meta.size != null && <span>{formatFileSize(meta.size)}</span>}
                    {meta.modifiedAt != null && (
                      <time dateTime={new Date(meta.modifiedAt).toISOString()}>
                        {t('assistantDeliverables.modified', {
                          time: new Date(meta.modifiedAt).toLocaleString(i18n.language, {
                            dateStyle: 'short',
                            timeStyle: 'short'
                          })
                        })}
                      </time>
                    )}
                  </div>
                )}
                <div className="break-all text-(--color-text-2) text-xs">{item.path}</div>
                {status !== 'available' && (
                  <Tag color={status === 'checking' ? 'default' : 'warning'}>
                    {status === 'checking'
                      ? t('assistantDeliverables.checking')
                      : status === 'missing'
                        ? t('assistantDeliverables.missing')
                        : t('assistantDeliverables.unavailable')}
                  </Tag>
                )}
                <div className="text-(--color-text-2) text-xs">
                  {recovered.includes(item.path)
                    ? t('assistantDeliverables.recovered')
                    : t('assistantDeliverables.source', { turn: item.turn, count: item.occurrences })}
                </div>
                <div className="flex flex-wrap gap-2">
                  {sessionId &&
                    !directory &&
                    raster.test(name) &&
                    (large ? (
                      <span className="text-(--color-text-2) text-xs">{t('assistantDeliverables.preview_large')}</span>
                    ) : (
                      <Button
                        size="small"
                        disabled={status !== 'available' || !!loading}
                        loading={loading === item.path}
                        onClick={() => void showPreview(item.path, name)}>
                        {t('assistantDeliverables.preview')}
                      </Button>
                    ))}
                  <Button
                    size="small"
                    disabled={status !== 'available'}
                    onClick={() => void availability.open(item.path)}>
                    {item.kind === 'directory'
                      ? t('assistantDeliverables.open_folder')
                      : t(html ? 'assistantDeliverables.open_preview' : 'assistantDeliverables.open')}
                  </Button>
                  {item.kind !== 'directory' && (
                    <Button
                      size="small"
                      disabled={status !== 'available'}
                      onClick={() => void availability.open(item.path, true)}>
                      {t('assistantDeliverables.reveal')}
                    </Button>
                  )}
                  {'messageId' in item && (
                    <Button
                      size="small"
                      onClick={() => {
                        closeDrawer()
                        void EventEmitter.emit(EVENT_NAMES.LOCATE_MESSAGE, { topicId, messageId: item.messageId })
                      }}>
                      {t('assistantDeliverables.locate')}
                    </Button>
                  )}
                </div>
              </List.Item>
            )
          }}
        />
      </Drawer>
      {preview && preview.session === sessionId && (
        <Modal open title={preview.name} footer={null} width="min(960px, 92vw)" onCancel={() => setPreview(undefined)}>
          <img src={preview.src} alt={preview.name} className="mx-auto max-h-[75vh] max-w-full object-contain" />
        </Modal>
      )}
    </>
  )
}
