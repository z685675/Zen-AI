import * as z from 'zod'

import { curatedArchiveUrl, parseSkillSource } from './skillSource'

export const skillCatalogFields = z
  .object({
    name: z.string().trim().min(1).max(120),
    display_name: z.string().max(128).optional(),
    category: z.string().max(64).optional(),
    version: z.string().max(32).optional(),
    description: z.string().max(500).default(''),
    install_source: z.string().max(512),
    tags: z.array(z.string().max(64)).max(16).default([]),
    archive_url: z.string().max(2048).optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
  .strict()

export const skillCatalogRows = z.array(skillCatalogFields).max(4000)

export function curatedCatalogSchema(catalog: URL) {
  return z
    .union([
      skillCatalogRows,
      z
        .object({ skills: skillCatalogRows, version: z.literal(1).optional() })
        .strict()
        .transform((value) => value.skills)
    ])
    .superRefine((items, context) => {
      const seen = new Set<string>()
      for (const [index, item] of items.entries()) {
        try {
          const source = parseSkillSource(item.install_source)
          if (source.tier !== 'curated' || seen.has(source.id)) throw new Error('Invalid curated entry')
          if (source.kind === 'curated-archive') {
            if (!item.archive_url || item.sha256 !== source.digest || item.name !== source.slug)
              throw new Error('Curated ZIP requires matching name and digest')
            curatedArchiveUrl(item.archive_url, catalog)
          } else if (item.archive_url !== undefined || item.sha256 !== undefined) {
            throw new Error('Unexpected ZIP metadata for GitHub skill')
          }
          seen.add(source.id)
        } catch {
          context.addIssue({ code: 'custom', path: [index], message: 'Invalid curated skill listing' })
        }
      }
    })
}
