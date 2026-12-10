import * as z from 'zod'

import type { CdpBrowserController } from '../controller'
import { logger } from '../types'
import { errorResponse, successResponse, withBrowserToolTimeout } from './utils'

const SHOW_WINDOW_DESCRIPTION =
  'Request a user-visible page for an explicit open/show request or manual interaction such as login, CAPTCHA, 2FA, authorization, file selection, or final confirmation. Live sidebar sessions display pages automatically in the right pane and use this flag to mark visible work. Other sessions open a native window when this flag is true. Keep false for background search and extraction.'

export const OpenSchema = z.object({
  url: z.url().describe('URL to navigate to'),
  format: z
    .enum(['html', 'txt', 'markdown', 'json'])
    .optional()
    .describe('If set, return page content in this format. If not set, just open the page and return tabId.'),
  selector: z
    .string()
    .optional()
    .describe(
      'CSS selector to extract content from (e.g. "#search" for Google results). Only used when format is set.'
    ),
  maxChars: z
    .number()
    .optional()
    .describe(
      'Maximum characters to return. Content is truncated with notice if exceeded. Only used when format is set.'
    ),
  timeout: z.number().optional().describe('Navigation timeout in ms (default: 10000)'),
  privateMode: z.boolean().optional().describe('Use incognito mode, no data persisted (default: false)'),
  newTab: z.boolean().optional().describe('Open in new tab for a bounded parallel request (default: false)'),
  showWindow: z.boolean().optional().default(false).describe(SHOW_WINDOW_DESCRIPTION)
})

export const openToolDefinition = {
  name: 'open',
  description:
    'Navigate to a URL and optionally fetch content in the Zen AI internal browser. Returns { tabId, content } when format is set, or { currentUrl, title, tabId } otherwise. Use selector to extract a specific part of the page. Supported sessions automatically show pages in the right-side live pane. Set showWindow=true to request a visible page or manual handoff. This uses the live pane when available and opens a native window in other sessions. For simulated or high-impact workflows, prepare drafts or previews and stop for confirmation before irreversible actions. Browser work uses an independent bounded queue and isolates overlapping navigations. Do not resubmit pending calls. A userAction signals that the user needs to intervene. Skip a URL after a timeout.',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'URL to navigate to'
      },
      format: {
        type: 'string',
        enum: ['html', 'txt', 'markdown', 'json'],
        description: 'If set, return page content in this format. If not set, just open the page and return tabId.'
      },
      selector: {
        type: 'string',
        description:
          'CSS selector to extract content from (e.g. "#search" for Google results). Only used when format is set.'
      },
      maxChars: {
        type: 'number',
        description: 'Maximum characters to return. Truncated with notice if exceeded. Only used when format is set.'
      },
      timeout: {
        type: 'number',
        description: 'Navigation timeout in ms (default: 10000)'
      },
      privateMode: {
        type: 'boolean',
        description: 'Use incognito mode, no data persisted (default: false)'
      },
      newTab: {
        type: 'boolean',
        description: 'Open in new tab for a bounded parallel request (default: false)'
      },
      showWindow: {
        type: 'boolean',
        description: SHOW_WINDOW_DESCRIPTION
      }
    },
    required: ['url']
  }
}

export async function handleOpen(controller: CdpBrowserController, args: unknown) {
  try {
    const { url, format, selector, maxChars, timeout, privateMode, newTab, showWindow } = OpenSchema.parse(args)

    if (format) {
      const { tabId, content } = await withBrowserToolTimeout(
        controller.fetch(url, format, timeout ?? 10000, privateMode ?? false, newTab ?? false, showWindow, selector)
      )

      const userAction = controller.getUserAction(privateMode ?? false, tabId)

      const contentLimit = Math.min(Math.max(maxChars ?? 12000, 1000), 16000)
      let finalContent: string | object = content
      if (typeof finalContent === 'string' && finalContent.length > contentLimit) {
        finalContent = finalContent.slice(0, contentLimit) + '\n... [truncated at ' + contentLimit + ' chars]'
      } else if (typeof finalContent === 'object') {
        const serialized = JSON.stringify(finalContent) ?? ''
        if (serialized.length > contentLimit) {
          finalContent = {
            truncated: true,
            preview: serialized.slice(0, contentLimit),
            notice: `JSON content truncated at ${contentLimit} characters`
          }
        }
      }

      return successResponse(JSON.stringify({ tabId, content: finalContent, ...(userAction ? { userAction } : {}) }))
    } else {
      const res = await withBrowserToolTimeout(
        controller.open(url, timeout ?? 10000, privateMode ?? false, newTab ?? false, showWindow)
      )
      return successResponse(JSON.stringify(res))
    }
  } catch (error) {
    logger.error('Open failed', {
      error,
      url: args && typeof args === 'object' && 'url' in args ? args.url : undefined
    })
    return errorResponse(error instanceof Error ? error : String(error))
  }
}
