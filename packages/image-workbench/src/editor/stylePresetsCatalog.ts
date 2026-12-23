export type StylePresetGroup = 'lighting' | 'design' | 'illustration' | 'utility'

export type CuratedStylePreset = {
  id: string
  group: StylePresetGroup
  nameZh: string
  nameEn: string
  swatch: string
  prompt: string
}

export const CURATED_STYLE_PRESETS: readonly CuratedStylePreset[] = [
  // Lighting & Atmosphere
  {
    id: 'cinematic-film',
    group: 'lighting',
    nameZh: '电影感胶片',
    nameEn: 'Cinematic Film',
    swatch: 'linear-gradient(135deg, #1b2838 0%, #3e5c76 48%, #d99b52 100%)',
    prompt:
      'Cinematic 35mm Kodak Vision3 film look, rich teal-and-amber color grading, subtle organic film grain, soft halation on highlights, atmospheric depth of field'
  },
  {
    id: 'golden-hour',
    group: 'lighting',
    nameZh: '日落暖金',
    nameEn: 'Golden Hour',
    swatch: 'linear-gradient(135deg, #ff7e5f 0%, #feb47b 55%, #ffd27d 100%)',
    prompt:
      'Warm golden hour sunset lighting, low-angle amber sunbeams, soft rim glow along edges, warm honey highlights and gentle violet shadows'
  },
  {
    id: 'cyber-neon',
    group: 'lighting',
    nameZh: '赛博霓虹',
    nameEn: 'Cyber Neon',
    swatch: 'linear-gradient(135deg, #0f172a 0%, #7c3aed 48%, #06b6d4 100%)',
    prompt:
      'Cyberpunk night neon atmosphere, crisp electric cyan and magenta rim lighting, reflective wet sheen, moody high-contrast shadows'
  },
  {
    id: 'soft-studio',
    group: 'lighting',
    nameZh: '柔光棚拍',
    nameEn: 'Soft Studio',
    swatch: 'linear-gradient(135deg, #f1f5f9 0%, #cbd5e1 52%, #94a3b8 100%)',
    prompt:
      'Clean commercial softbox studio photography, diffused even key light, crisp natural material textures, refined neutral color balance'
  },
  // Design & 3D Rendering
  {
    id: 'clay-3d',
    group: 'design',
    nameZh: '3D 粘土手办',
    nameEn: '3D Clay Toy',
    swatch: 'linear-gradient(135deg, #f9a8d4 0%, #fcd34d 52%, #93c5fd 100%)',
    prompt:
      'Playful 3D matte clay figurine render, rounded tactile forms, soft global illumination, subtle handmade clay texture, pastel studio lighting'
  },
  {
    id: 'arch-render',
    group: 'design',
    nameZh: '建筑效果图',
    nameEn: 'Arch Render',
    swatch: 'linear-gradient(135deg, #e2e8f0 0%, #94a3b8 48%, #334155 100%)',
    prompt:
      'Photorealistic architectural visualization render, physical daylight bounce, refined concrete, wood and glass materials, clean editorial atmosphere'
  },
  {
    id: 'minimal-product',
    group: 'design',
    nameZh: '极简产品渲染',
    nameEn: 'Minimal Product',
    swatch: 'linear-gradient(135deg, #f8fafc 0%, #e2e8f0 50%, #475569 100%)',
    prompt:
      'Minimalist industrial design product render, anodized matte surfaces, precision specular highlights, serene studio gradient backdrop'
  },
  {
    id: 'isometric-mini',
    group: 'design',
    nameZh: '等距微缩',
    nameEn: 'Isometric Mini',
    swatch: 'linear-gradient(135deg, #34d399 0%, #38bdf8 52%, #818cf8 100%)',
    prompt:
      'Charming miniature diorama render, tilt-shift depth cues, crisp toy-like micro-materials, warm balanced tabletop lighting'
  },
  // Art & Illustration
  {
    id: 'ghibli-watercolor',
    group: 'illustration',
    nameZh: '吉卜力水彩',
    nameEn: 'Ghibli Watercolor',
    swatch: 'linear-gradient(135deg, #60a5fa 0%, #86efac 52%, #fef08a 100%)',
    prompt:
      'Hand-painted Studio Ghibli inspired watercolor and gouache illustration, luminous pastoral greens and sky blues, delicate ink linework, warm nostalgic charm'
  },
  {
    id: 'shinkai-anime',
    group: 'illustration',
    nameZh: '新海诚动漫',
    nameEn: 'Shinkai Anime',
    swatch: 'linear-gradient(135deg, #1d4ed8 0%, #60a5fa 48%, #f9a8d4 100%)',
    prompt:
      'Detailed modern Japanese anime film background art, luminous volumetric clouds, crisp cel highlights, vivid twilight sky reflections and lens bloom'
  },
  {
    id: 'ukiyo-e',
    group: 'illustration',
    nameZh: '浮世绘版画',
    nameEn: 'Ukiyo-e Woodblock',
    swatch: 'linear-gradient(135deg, #1e3a5f 0%, #c85a32 52%, #e8d5b5 100%)',
    prompt:
      'Traditional Japanese Ukiyo-e woodblock print, bold calligraphic ink outlines, flat mineral indigo and vermilion pigments, textured washi paper grain'
  },
  {
    id: 'impasto-oil',
    group: 'illustration',
    nameZh: '油画厚涂',
    nameEn: 'Impasto Oil',
    swatch: 'linear-gradient(135deg, #92400e 0%, #d97706 48%, #1d4ed8 100%)',
    prompt:
      'Expressive impasto oil painting on woven canvas, rich layered palette-knife brushstrokes, luminous painterly color harmony, museum fine-art finish'
  },
  // Utility & Graphic Conversion
  {
    id: 'line-sketch',
    group: 'utility',
    nameZh: '线条草图',
    nameEn: 'Line Sketch',
    swatch: 'linear-gradient(135deg, #fafaf9 0%, #d6d3d1 55%, #44403c 100%)',
    prompt:
      'Clean architectural ink and graphite line-art sketch on warm cream drawing paper, confident contour lines, subtle cross-hatching shading'
  },
  {
    id: 'bw-documentary',
    group: 'utility',
    nameZh: '黑白纪实',
    nameEn: 'B&W Documentary',
    swatch: 'linear-gradient(135deg, #09090b 0%, #52525b 52%, #f4f4f5 100%)',
    prompt:
      'Timeless Leica monochrome documentary photography, deep silver-gelatin blacks, crisp micro-contrast, fine classic film grain'
  },
  {
    id: 'retro-pixel',
    group: 'utility',
    nameZh: '复古像素风',
    nameEn: 'Retro Pixel Art',
    swatch: 'linear-gradient(135deg, #312e81 0%, #ec4899 50%, #facc15 100%)',
    prompt:
      'Crisp 16-bit retro pixel art illustration, curated limited color palette, clean pixel clusters and classic dithering shading'
  }
]
