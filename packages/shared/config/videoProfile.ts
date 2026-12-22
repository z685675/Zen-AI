import * as z from 'zod'

export const videoFormat = 'zen-video-v1'
export const videoModes = ['text_to_video', 'image_to_video'] as const
export type VideoMode = (typeof videoModes)[number]

const token = z.string().trim().min(1).max(64)
const seconds = z.number().int().positive()
const variant = z
  .object({
    resolution: token,
    ratios: z.array(token).max(64).optional(),
    default_ratio: token.optional(),
    duration: z.object({ enum: z.array(seconds).min(1).max(256), default: seconds })
  })
  .refine(
    ({ duration, ratios }) =>
      duration.enum.includes(duration.default) &&
      new Set(duration.enum).size === duration.enum.length &&
      (!ratios || new Set(ratios).size === ratios.length)
  )

const modeSchema = z.object({
  inputs: z
    .strictObject({
      first_frame: z.object({ required: z.literal(true), ratio_mode: z.enum(['source', 'select']) }).optional()
    })
    .optional(),
  default_resolution: token,
  variants: z.array(variant).min(1).max(64)
})
export type VideoModeSpec = z.infer<typeof modeSchema>

const envelope = z.object({
  schema_version: z.literal(1),
  submit_format: z.literal(videoFormat),
  spec_id: z.string().min(1).max(256),
  available: z.boolean(),
  reason: z.string().max(256).optional(),
  default_mode: z.string().optional(),
  modes: z.record(z.string(), z.unknown()).optional()
})
export type VideoProfile = Omit<z.infer<typeof envelope>, 'modes' | 'default_mode'> & {
  modes: Partial<Record<VideoMode, VideoModeSpec>>
  default_mode?: VideoMode
}

// Present but incompatible declarations must never disappear into the legacy path.
export type VideoDeclaration = VideoProfile | { available: false; reason: 'upgrade_required' }

export function parseVideoProfile(value: unknown): VideoDeclaration {
  const parsed = envelope.safeParse(value)
  if (!parsed.success) return { available: false, reason: 'upgrade_required' }
  const { modes: raw, default_mode, ...header } = parsed.data
  const modes: VideoProfile['modes'] = {}
  if (header.available) {
    for (const name of videoModes) {
      const result = modeSchema.safeParse(raw?.[name])
      if (!result.success) continue
      const { inputs, variants, default_resolution } = result.data
      const frame = inputs?.first_frame
      if ((name === 'image_to_video') !== !!frame) continue
      const resolutions = new Set(variants.map((item) => item.resolution))
      if (resolutions.size !== variants.length || !resolutions.has(default_resolution)) continue
      if (
        frame?.ratio_mode !== 'source' &&
        variants.some((item) => !item.default_ratio || !item.ratios?.includes(item.default_ratio))
      )
        continue
      modes[name] = result.data
    }
  }
  const selected =
    videoModes.find((name) => name === default_mode && modes[name]) ?? videoModes.find((name) => modes[name])
  if (header.available && !selected) return { available: false, reason: 'upgrade_required' }
  return { ...header, modes, default_mode: selected }
}
