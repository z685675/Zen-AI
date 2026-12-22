import { isToolEntryVisible } from '@renderer/config/legacyTools'
import type { SidebarIcon } from '@renderer/types'

import { useSettings } from './useSettings'

export function useSidebarIconShow(icon: SidebarIcon) {
  const { sidebarIcons } = useSettings()
  return isToolEntryVisible(icon) && sidebarIcons.visible.includes(icon)
}
