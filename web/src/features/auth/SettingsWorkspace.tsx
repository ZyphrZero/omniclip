import { useApp } from '@/lib/app-context'
import type { SettingsSubView } from '@/lib/types'
import { cn } from '@/lib/utils'

import { CredentialsPanel } from './CredentialsPanel'
import { WebQRAuthPanel } from './WebQRAuthPanel'

export interface SettingsWorkspaceProps {
  className?: string
}

export function SettingsWorkspace({ className }: SettingsWorkspaceProps) {
  const { route } = useApp()
  const activeSub: SettingsSubView =
    route.view === 'settings' ? route.sub : 'sessions'

  return (
    <div
      id="workspace-settings"
      data-workspace="settings"
      data-active-sub={activeSub}
      className={cn('flex flex-col gap-5', className)}
    >
      <div
        data-settings-subpanel="sessions"
        hidden={activeSub !== 'sessions'}
        className={cn(activeSub !== 'sessions' && 'hidden')}
      >
        <WebQRAuthPanel />
      </div>

      <div
        data-settings-subpanel="credentials"
        hidden={activeSub !== 'credentials'}
        className={cn(activeSub !== 'credentials' && 'hidden')}
      >
        <CredentialsPanel />
      </div>
    </div>
  )
}
