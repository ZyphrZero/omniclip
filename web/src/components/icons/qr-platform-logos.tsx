import type { QRAuthPlatform } from '@/lib/types'
import { QR_AUTH_PLATFORMS } from '@/lib/platforms'
import { cn } from '@/lib/utils'

import { PlatformLogo, type PlatformLogoSize } from './platform-logos'

export type QRPlatformLogoSize = PlatformLogoSize

export interface QRPlatformLogoProps {
  platform: QRAuthPlatform
  size?: QRPlatformLogoSize
  variant?: 'tile' | 'glyph'
  title?: string
  className?: string
}

export function QRPlatformLogo({
  platform,
  size = 'md',
  variant = 'tile',
  title,
  className,
}: QRPlatformLogoProps) {
  return (
    <PlatformLogo
      platform={platform}
      size={size}
      variant={variant}
      title={title}
      className={className}
    />
  )
}

export interface QRPlatformLogoStackProps {
  activePlatforms?: Partial<Record<QRAuthPlatform, boolean>>
  className?: string
}

export function QRPlatformLogoStack({
  activePlatforms,
  className,
}: QRPlatformLogoStackProps) {
  const anyActive = QR_AUTH_PLATFORMS.some((p) => Boolean(activePlatforms?.[p]))

  return (
    <span
      aria-hidden="true"
      className={cn('inline-flex shrink-0 items-center gap-1', className)}
    >
      {QR_AUTH_PLATFORMS.map((plat) => {
        const isActive = Boolean(activePlatforms?.[plat])
        return (
          <QRPlatformLogo
            key={plat}
            platform={plat}
            size="xs"
            className={cn(
              'size-4 rounded-[4.5px] transition-opacity',
              anyActive && !isActive && 'opacity-55',
            )}
          />
        )
      })}
    </span>
  )
}
