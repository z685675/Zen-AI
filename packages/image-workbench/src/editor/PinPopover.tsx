import type { CanvasEditAnnotation, CanvasPoint } from '@shared/config/imageCanvas'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { blobToDataUrl, extractClipboardImages } from '../browserImages'
import { clamp, type Size } from './canvasTransform'

export function PinPopover({
  pin,
  point,
  view,
  update,
  remove,
  close,
  error,
  upload,
  onPreviewImage
}: {
  pin: CanvasEditAnnotation
  point: CanvasPoint
  view: Size
  update: (a: CanvasEditAnnotation) => void
  remove: () => void
  close: () => void
  error: (issue: unknown) => void
  upload: (pending: boolean) => void
  onPreviewImage?: (src: string, alt: string) => void
}) {
  const { t } = useTranslation()
  const picker = useRef<HTMLInputElement>(null)
  const erase = pin.operation === 'erase'
  const setText = (value: string) => update({ ...pin, operation: 'markup', prompt: value })
  const attach = async (file?: File) => {
    if (!file) return
    upload(true)
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024)
        throw new Error('invalid_image')
      const referenceDataUrl = await blobToDataUrl(file)
      update({ ...pin, operation: 'markup', referenceDataUrl })
    } catch (e) {
      error(e)
    } finally {
      upload(false)
    }
  }
  return (
    <div
      className="pin-popover"
      role="group"
      aria-label={t('pinEdit')}
      style={{ left: clamp(point.x + 20, 8, view.width - 284), top: clamp(point.y + 12, 8, view.height - 274) }}
      onPointerDown={(e) => e.stopPropagation()}>
      <div>
        <strong style={{ color: pin.color }}>#{pin.number}</strong>{' '}
        <strong>{pin.label || t(erase ? 'erase' : 'pinEdit')}</strong>
        <button type="button" className="subtle" onClick={remove}>
          {t('deletePin')}
        </button>
      </div>
      {!erase && (
        <>
          <textarea
            aria-label={t('pinEdit')}
            placeholder={t('pinHint')}
            maxLength={2000}
            value={pin.prompt || ''}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const pasted = extractClipboardImages(e.clipboardData)
              if (pasted.length) {
                e.preventDefault()
                void attach(pasted[0])
              }
            }}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Escape') close()
            }}
          />
          <div>
            {['lighten', 'warm', 'texture'].map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setText([pin.prompt, t(key)].filter(Boolean).join(', ').slice(0, 2000))}>
                {t(key)}
              </button>
            ))}
          </div>
          <input
            hidden
            type="file"
            ref={picker}
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              void attach(e.target.files?.[0])
              e.target.value = ''
            }}
          />
          {pin.referenceDataUrl ? (
            <div className="pin-ref-row">
              {onPreviewImage ? (
                <button
                  type="button"
                  className="pin-ref-preview"
                  aria-label={`${t('preview')} · #${pin.number}`}
                  title={t('preview')}
                  onClick={() => onPreviewImage(pin.referenceDataUrl!, `${t('references')} #${pin.number}`)}>
                  <img src={pin.referenceDataUrl} alt="" />
                  <span>{t('preview')}</span>
                </button>
              ) : (
                <img src={pin.referenceDataUrl} alt="" />
              )}
              <button type="button" onClick={() => update({ ...pin, referenceDataUrl: undefined })}>
                {t('removeRef')} ×
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => picker.current?.click()}>
              ＋ {t('attachRef')}
            </button>
          )}
        </>
      )}
      <div>
        <button
          type="button"
          onClick={() =>
            update({ ...pin, operation: erase ? 'markup' : 'erase', prompt: undefined, referenceDataUrl: undefined })
          }>
          {t(erase ? 'markup' : 'erase')}
        </button>
        <button type="button" className="primary" onClick={close}>
          {t('done')}
        </button>
      </div>
    </div>
  )
}
