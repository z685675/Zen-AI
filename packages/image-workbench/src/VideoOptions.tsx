import { videoModes, type VideoProfile } from '@shared/config/videoProfile'
import { useTranslation } from 'react-i18next'

import type { VideoDraft } from './draft'

type Selection = NonNullable<VideoDraft['selection']>

// Resolve from the current snapshot on every render. Never reinterpret old pixel
// dimensions as a semantic resolution or rewrite a draft just by opening it.
export function resolveSelection(video: VideoProfile, draft: VideoDraft): Selection | undefined {
  const saved = draft.selection
  const preferred = saved?.mode ?? (draft.firstFrame ? 'image_to_video' : undefined)
  const mode = preferred && video.modes[preferred] ? preferred : video.default_mode
  const spec = mode && video.modes[mode]
  if (!mode || !spec) return
  const requested = saved?.resolution ?? (draft.resolution ? `${draft.resolution}p` : '')
  const variant =
    spec.variants.find((item) => item.resolution.toLowerCase() === requested.toLowerCase()) ??
    spec.variants.find((item) => item.resolution === spec.default_resolution)
  if (!variant) return
  const ratio = saved?.ratio ?? draft.ratio
  const duration = saved?.duration ?? Number(draft.seconds)
  return {
    mode,
    resolution: variant.resolution,
    ratio:
      spec.inputs?.first_frame?.ratio_mode === 'source'
        ? undefined
        : variant.ratios?.includes(ratio)
          ? ratio
          : variant.default_ratio,
    duration: variant.duration.enum.includes(duration) ? duration : variant.duration.default
  }
}

export function VideoOptions({
  video,
  value,
  onChange
}: {
  video: VideoProfile
  value: Selection
  onChange: (next: Selection) => void
}) {
  const { t } = useTranslation()
  const spec = video.modes[value.mode]!
  const variant = spec.variants.find((item) => item.resolution === value.resolution)!
  function group<T extends string | number>(
    label: string,
    choices: readonly T[],
    selected: T | undefined,
    select: (item: T) => void,
    display: (item: T) => string = String
  ) {
    return (
      <fieldset className="video-options">
        <legend>{label}</legend>
        <div className="video-segments">
          {choices.map((item) => (
            <button type="button" key={item} aria-pressed={selected === item} onClick={() => select(item)}>
              {display(item)}
            </button>
          ))}
        </div>
      </fieldset>
    )
  }
  const availableModes = videoModes.filter((mode) => video.modes[mode])
  return (
    <>
      {availableModes.length > 1 &&
        group(
          t('video.mode'),
          availableModes,
          value.mode,
          (mode) => onChange({ ...value, mode, resolution: '', ratio: undefined, duration: 0 }),
          (mode) => t('video.' + mode)
        )}
      {group(
        t('video.resolution'),
        spec.variants.map((item) => item.resolution),
        value.resolution,
        (resolution) => onChange({ ...value, resolution })
      )}
      {value.ratio === undefined ? (
        <span className="muted">{t('video.sourceRatio')}</span>
      ) : (
        group(t('video.aspectRatio'), variant.ratios ?? [], value.ratio, (ratio) => onChange({ ...value, ratio }))
      )}
      {group(
        t('video.seconds'),
        variant.duration.enum,
        value.duration,
        (duration) => onChange({ ...value, duration }),
        (count) => t('video.secondsShort', { count })
      )}
    </>
  )
}
