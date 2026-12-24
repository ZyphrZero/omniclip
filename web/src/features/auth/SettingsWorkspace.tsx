import { cn } from '@/lib/utils'

import { WebQRAuthPanel } from './WebQRAuthPanel'

export interface SettingsWorkspaceProps {
  className?: string
}

export function SettingsWorkspace({ className }: SettingsWorkspaceProps) {
  return (
    <div
      id="workspace-settings"
      data-workspace="settings"
      data-active-sub="sessions"
      className={cn('flex flex-col gap-5', className)}
    >
      <WebQRAuthPanel />
    </div>
  )
}
