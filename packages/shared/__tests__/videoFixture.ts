export function videoFixture(spec_id = 'opaque-spec') {
  const variant = (resolution: string, ratios: string[], durations: number[]) => ({
    resolution,
    ratios,
    default_ratio: ratios[0],
    duration: { enum: durations, default: durations[0] }
  })
  return {
    schema_version: 1,
    submit_format: 'zen-video-v1',
    spec_id,
    available: true,
    default_mode: 'text_to_video',
    modes: {
      text_to_video: {
        default_resolution: '540P',
        variants: [variant('540P', ['5:4', '4:5'], [7, 9]), variant('768P', ['2:1'], [11])]
      },
      image_to_video: {
        inputs: { first_frame: { required: true, ratio_mode: 'source' } },
        default_resolution: '720P',
        variants: [{ resolution: '720P', duration: { enum: [3, 5], default: 5 } }]
      }
    }
  }
}

export function authoritativeVideo(id: string, video: unknown) {
  return Response.json(
    { success: true, object: 'list', data: [{ id, model_capabilities: { video } }] },
    { headers: { 'X-Zen-Models-Authoritative': '1' } }
  )
}
