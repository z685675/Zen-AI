export type DesktopPermissionKind = 'accessibility' | 'screenRecording'

export type DesktopControlPermissions = {
  platform: NodeJS.Platform
  binaryAvailable: boolean
  canRequestElevation: boolean
  daemonRunning: boolean
  accessibility: 'granted' | 'not-granted' | 'not-applicable'
  screenRecording: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown' | 'not-applicable'
}

export type DesktopControlLease = {
  sessionId: string
  acquiredAt: number
}

export type DesktopControlStatus = {
  enabled: boolean
  elevated: boolean
  daemonRunning: boolean
  activeLease: DesktopControlLease | null
  emergencyShortcut: string | null
  permissions: DesktopControlPermissions
}

export type DesktopControlStateEvent = {
  status: DesktopControlStatus
  reason: 'state-changed' | 'emergency-stop'
}
