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
    expect(build).toContain('search_skills')
    expect(build).toContain('python_execute')
    expect(build).toContain('tools.mcp__assistant_.generate_image')
    expect(build).toContain('tools.mcp__assistant_.edit_image')
    expect(build).toContain('task_id')
    expect(build).toContain('present_files')
    expect(build).toContain('tools.mcp__assistant_.remember_preference')
    expect(build).toContain('tools.mcp__assistant_.forget_preference')
    expect(build).toContain('tools.mcp__assistant_.list_preferences')
    expect(getOpenCodeSharedInstructions(session)).not.toMatch(/generate_image|edit_image/)
    expect(
      getOpenCodeSharedInstructions({ ...session, configuration: { permission_mode: 'plan' } }, false, '', true)
    ).not.toMatch(/generate_image|edit_image/)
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
    expect(OPENCODE_SYSTEM_INSTRUCTIONS.length).toBeLessThanOrEqual(500)
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).not.toMatch(/\b(?:Exa|checkpoint|heartbeat|codex|claude-code|soul_enabled)\b/i)
  })
  it('does not make greetings run tools, skill discovery or environment checks', () => {
    expect(OPENCODE_SYSTEM_INSTRUCTIONS).toContain('简单问题直接作答')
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
  it('retains product identity, safety, evidence and delivery constraints', () => {
    for (const rule of [
      'Zen AI 是用户当前使用的桌面产品',
      'Plan 只读',
      '授权路径',
      '不授予权限',
      '付费',
      '拒绝后不得绕过',
      '不得绕过或重放',
      'read_document',
      '游标',
      'ocr_file',
      '注明来源',
      '核对原件',
      'prepare_file_copy',
      'working_path',
      '单独确认并验证备份',
      '删除另需指定目标授权',
      'validate_file',
      '文件存在不代表内容',
      'present_files',
      '本会话记忆'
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
