import { Plugin } from '@opencode/plugin'

// The isolated runtime loads this local server entry. Completion and tool hooks are added against the v2 contract.
export default Plugin.define({ id: 'zen.completion-guard', setup() {} })
