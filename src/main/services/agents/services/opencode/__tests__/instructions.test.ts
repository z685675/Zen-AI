import type { GetAgentSessionResponse } from '@types'
import { describe, expect, it } from 'vitest'

import {
  getOpenCodeModeInstructions,
  getOpenCodeSharedInstructions,
  getOpenCodeTurnRouting,
  matchesPptxDelivery,
  OPENCODE_SYSTEM_INSTRUCTIONS
} from '../instructions'

describe('new assistant task contract', () => {
  it('previews the first action for Build only and defers to the native skill schema', () => {
    const session = { id: 'office', accessible_paths: ['/workspace'], configuration: {} } as GetAgentSessionResponse
    const build = getOpenCodeSharedInstructions(session, false, '', true)
    expect(build).not.toContain('zen-validate-data')
    expect(build).toContain('tools.mcp__assistant_.search_skills')
    expect(build).toContain('tools.mcp__assistant_.install_skill')
    expect(build).toContain('tools.mcp__assistant_.remember_preference')
    expect(build).toContain('tools.mcp__assistant_.forget_preference')
    expect(build).toContain('tools.mcp__assistant_.list_preferences')
    expect(build).toContain('first action in one sentence')
    expect(build).toContain('at most two automatic visual repair rounds')
    expect(build).toContain('visit numbered pages')
    expect(build).toContain('glob and read with read/read_document')
    expect(build).toContain('avoid Shell (Get-ChildItem/Get-Content)')
    expect(build).toContain('Never recursively list hidden folders like .agents or .claude')
    expect(build).toContain('until a tool confirms it exists in the workspace')
    expect(build).toContain('say it was not created')
    expect(build).toContain('execute to call tools.mcp__assistant_.generate_image or tools.mcp__assistant_.edit_image')
    expect(getOpenCodeSharedInstructions(session)).not.toMatch(/generate_image|edit_image/)
    expect(
      getOpenCodeSharedInstructions({ ...session, configuration: { permission_mode: 'plan' } }, false, '', true)
    ).not.toMatch(/generate_image|edit_image|list_preferences/)
    expect(build).toContain('register the final file with tools.mcp__assistant_.present_files')
    expect(build).toContain('execute with tools.mcp__assistant_.python_execute (request dependencies with packages)')
    expect(build).toContain('never via shell using python, python3 or fc-list')
    expect(build).toContain('formula-driven Excel summary or document without putting each file into context')
    expect(build).toContain('Ask for a login handoff only if the page actually blocks access')
    expect(build).toContain('which pages you checked')
    expect(build).not.toContain('skill requires name')
    expect(getOpenCodeSharedInstructions({ ...session, configuration: { permission_mode: 'plan' } })).not.toContain(
      'first action in one sentence'
    )
    expect(getOpenCodeSharedInstructions({ ...session, configuration: { permission_mode: 'plan' } })).not.toContain(
      'For requested batches of similar files'
    )
  })

  it('limits tool recovery and automatic conversion to the explicit user request', () => {
    expect(getOpenCodeTurnRouting('打开 example.com 看一下', false).browser).toBe(true)
    expect(getOpenCodeTurnRouting('用命令行打开 https://example.com', false).browser).toBe(false)
    expect(getOpenCodeTurnRouting('打开 report.xlsx 看一下', false).browser).toBe(false)
    expect(getOpenCodeTurnRouting('我的屏幕分辨率是多少？', false).screenSize).toBe(false)
    expect(getOpenCodeTurnRouting('我的屏幕分辨率是多少？', true).screenSize).toBe(true)
    expect(getOpenCodeTurnRouting('帮我用桌面操控看一眼，我的屏幕分辨率是多少？', true).screenSize).toBe(true)
    expect(getOpenCodeTurnRouting('我的屏幕分辨率是多少？顺便打开浏览器。', true).screenSize).toBe(false)
    const source = process.platform === 'win32' ? 'C:\\workspace\\deck.html' : '/workspace/deck.html'
    const attachment = '\n\n[Attached files saved to the Agent workspace]\n- ' + source
    const exportRequest = '把这两页做成能编辑的 PPT，文件就叫 store-report.pptx。'
    expect(getOpenCodeTurnRouting(exportRequest + attachment, false).htmlExport).toEqual({
      html_path: source,
      output_path: 'store-report.pptx'
    })
    expect(getOpenCodeTurnRouting(exportRequest + attachment, false).hint).toContain(
      JSON.stringify({ html_path: source.replaceAll('\\', '/'), output_path: 'store-report.pptx' })
    )
    expect(
      getOpenCodeTurnRouting(exportRequest + attachment + '\n- /workspace/data.xlsx', false).htmlExport
    ).toBeUndefined()
    expect(
      getOpenCodeTurnRouting('解释一下这两页讲了什么' + attachment + '\n' + exportRequest, false).htmlExport
    ).toBeUndefined()
  })
  it('accepts a matching PPTX delivery or its numbered version', () => {
    expect(matchesPptxDelivery('store-report.pptx', 'store-report.pptx')).toBe(true)
    expect(matchesPptxDelivery('store-report (1).pptx', 'store-report.pptx')).toBe(true)
    expect(matchesPptxDelivery('store-report (other).pptx', 'store-report.pptx')).toBe(false)
    expect(matchesPptxDelivery('store-report.json', 'store-report.pptx')).toBe(false)
  })
  it('keeps Plan read-only and makes the user select Build before execution', () => {
    const prompt = getOpenCodeModeInstructions('plan')
    expect(prompt.length).toBeLessThan(700)
    expect(prompt).toContain('Current mode: Plan')
    expect(prompt).toContain('Do not create deliverables, modify user files or execute the task')
    expect(prompt).toContain('never switch modes yourself')
    expect(prompt).not.toContain('todowrite')
  })
  it.each([undefined, 'default', 'acceptEdits', 'bypassPermissions'])(
    'uses the same bounded Build contract for legacy mode %s',
    (mode) => {
      const prompt = getOpenCodeModeInstructions(mode)
      expect(prompt.length).toBeLessThan(700)
      expect(prompt).toContain('Current mode: Build')
      expect(prompt).toContain('For three or more coordinated tool steps, use todowrite')
      expect(prompt).toContain('update their status')
      expect(prompt).toContain('Skip it for simple questions and single-step work')
      expect(prompt).toContain('without repeated approval requests')
      expect(prompt).toContain('offline/no-install')
      expect(prompt).toContain('confirmed overwrites still require a verified backup')
      expect(prompt).toContain('finish only missing steps')
    }
  )
  it('keeps a finite stable contract instead of copying the legacy orchestration prompt', () => {
    expect(OPENCODE_SYSTEM_INSTRUCTIONS.length).toBeLessThan(6_000)
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).not.toMatch(/\b(?:Exa|checkpoint|heartbeat|codex|claude-code|soul_enabled)\b/i)
  })
  it('does not make greetings run tools, skill discovery or environment checks', () => {
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('Answer greetings and simple questions directly, without tools')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('skill discovery or environment checks')
  })
  it('routes command-line, web and native work to the respective tools', () => {
    const session = { id: 'session', accessible_paths: ['workspace'] } as GetAgentSessionResponse
    const browserOnly = getOpenCodeSharedInstructions(session)
    expect(browserOnly).toContain('Prefer shell and file tools for command-line, file and SSH operations')
    expect(browserOnly).toContain('Use the built-in mcp__browser_* for ordinary web tasks')
    expect(browserOnly).toContain('sign-in to web admin or NAS panels')
    expect(browserOnly).not.toContain('mcp__desktop_*')

    const withDesktop = getOpenCodeSharedInstructions(session, true)
    expect(withDesktop).toContain('Use mcp__desktop_* for native apps')
    expect(withDesktop).toContain('already-open external browser window')
    expect(withDesktop).toContain('only when the user explicitly asks to control that window')
    expect(withDesktop).toContain('Never use mcp__desktop_* on Zen AI windows')
    expect(withDesktop).toContain('the built-in browser, even when it is popped out')
  })
  it('requires real deliverables and explains the limits of validation', () => {
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('actually do that work')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('A tool error or incomplete check is not success')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('existence-only is not content validation')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('do not register its unchanged output again')
  })
  it('covers inventory, provenance, batching and partial attachment evidence', () => {
    for (const rule of [
      'saved-path and failed-attachment lists',
      'sheet, page or section provenance',
      'manageable batches',
      'not all files at once or again every turn',
      'OCR fallback is partial evidence',
      'Never silently omit an attachment',
      'do not fabricate a complete result'
    ]) {
      expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain(rule)
    }
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('read_document')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('continuation cursor')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('ocr_file for scanned pages')
  })
  it('keeps safe recovery, actual sources and existing authorization boundaries', () => {
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('never replay completed writes')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('Cite real source pages')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('already explicitly authorized')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('WeChat/tasks require opt-in in Settings')
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('Native memory is this conversation only')
  })
  it('defaults document edits to working copies and keeps deletion and overwrite consent separate', () => {
    for (const rule of [
      'prepare_file_copy',
      'edit only its working_path',
      'Preserve originals and prior results across turns',
      'confirmation even in automatic mode',
      'Backup alone is not authorization',
      'Deletion needs separate exact-target consent',
      'create_file/OCR number name conflicts'
    ])
      expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain(rule)
  })
})

it('quotes preferences as reference, below security and current requests', () => {
  const session = { id: 'profile', accessible_paths: ['/workspace'], configuration: {} } as GetAgentSessionResponse
  const profile = '## style\n- concise'
  const prefix = getOpenCodeSharedInstructions(session, false, profile)
  expect(prefix).toContain(JSON.stringify(profile))
  expect(prefix).toContain('subordinate to security')
  expect(getOpenCodeSharedInstructions(session, false, profile)).toBe(prefix)
  expect(getOpenCodeSharedInstructions(session)).not.toContain('Long-term user preferences')
})
