import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { Volume1, Volume2, VolumeX } from 'lucide-react'

import { cn } from '@/lib/utils'

const VOLUME_STORAGE_KEY = 'omniclip_media_volume_v1'
const POPOVER_AUTO_HIDE_MS = 3600

export interface MediaVolumeSnapshot {
  /** Normalized linear volume in [0, 1]. */
  volume: number
  /** Explicit mute state. */
  muted: boolean
  /** Last non-zero volume in [0.05, 1] restored when unmuting from 0. */
  lastNonZeroVolume: number
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 1
  return Math.max(0, Math.min(1, Math.round(val * 100) / 100))
}

function loadInitialVolumeSnapshot(): MediaVolumeSnapshot {
  if (typeof window === 'undefined') {
    return { volume: 1, muted: false, lastNonZeroVolume: 1 }
  }
  try {
    const raw = window.localStorage.getItem(VOLUME_STORAGE_KEY)
    if (!raw) {
      return { volume: 1, muted: false, lastNonZeroVolume: 1 }
    }
    const parsed = JSON.parse(raw) as Partial<MediaVolumeSnapshot> | null
    if (!parsed || typeof parsed !== 'object') {
      return { volume: 1, muted: false, lastNonZeroVolume: 1 }
    }
    const volume =
      typeof parsed.volume === 'number' ? clamp01(parsed.volume) : 1
    const lastNonZeroVolume =
      typeof parsed.lastNonZeroVolume === 'number' &&
      parsed.lastNonZeroVolume >= 0.05
        ? clamp01(parsed.lastNonZeroVolume)
        : volume >= 0.05
          ? volume
          : 0.8
    const muted =
      typeof parsed.muted === 'boolean' ? parsed.muted : volume <= 0.005
    return { volume, muted, lastNonZeroVolume }
  } catch {
    return { volume: 1, muted: false, lastNonZeroVolume: 1 }
  }
}

let currentSnapshot: MediaVolumeSnapshot = loadInitialVolumeSnapshot()
let hadTrustedVolumeGesture = false
const subscribers = new Set<() => void>()

function persistAndEmit(next: MediaVolumeSnapshot) {
  if (
    next.volume === currentSnapshot.volume &&
    next.muted === currentSnapshot.muted &&
    next.lastNonZeroVolume === currentSnapshot.lastNonZeroVolume
  ) {
    return
  }
  currentSnapshot = next
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(VOLUME_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // ignore quota / private mode errors
    }
  }
  for (const listener of subscribers) {
    listener()
  }
}

function subscribeVolume(listener: () => void): () => void {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}

function getVolumeSnapshot(): MediaVolumeSnapshot {
  return currentSnapshot
}

export function setMediaVolume(
  rawVolume: number,
  fromUserGesture = true,
): void {
  if (fromUserGesture) {
    hadTrustedVolumeGesture = true
  }
  const volume = clamp01(rawVolume)
  const isZero = volume <= 0.005
  const lastNonZeroVolume = isZero
    ? currentSnapshot.lastNonZeroVolume
    : Math.max(0.05, volume)
  persistAndEmit({
    volume: isZero ? 0 : volume,
    muted: isZero,
    lastNonZeroVolume,
  })
}

export function setMediaMuted(
  nextMuted: boolean,
  fromUserGesture = true,
): void {
  if (fromUserGesture) {
    hadTrustedVolumeGesture = true
  }
  if (nextMuted) {
    persistAndEmit({
      ...currentSnapshot,
      muted: true,
    })
    return
  }
  const restoredVolume =
    currentSnapshot.volume > 0.005
      ? currentSnapshot.volume
      : currentSnapshot.lastNonZeroVolume || 0.8
  persistAndEmit({
    ...currentSnapshot,
    volume: restoredVolume,
    muted: false,
  })
}

export function toggleMediaMute(fromUserGesture = true): void {
  const effectivelyMuted =
    currentSnapshot.muted || currentSnapshot.volume <= 0.005
  setMediaMuted(!effectivelyMuted, fromUserGesture)
}

export function adjustMediaVolumeBy(
  delta: number,
  fromUserGesture = true,
): void {
  const base = currentSnapshot.muted ? 0 : currentSnapshot.volume
  setMediaVolume(base + delta, fromUserGesture)
}

/**
 * Syncs store state from a native `<video controls>` `onVolumeChange` event without triggering loops.
 */
export function syncVolumeStoreFromElement(el: HTMLMediaElement): void {
  const elMuted = Boolean(el.muted)
  const elVol = clamp01(el.volume)
  const storeEffectiveVol = currentSnapshot.muted ? 0 : currentSnapshot.volume
  const elEffectiveVol = elMuted ? 0 : elVol
  if (
    elMuted === currentSnapshot.muted &&
    Math.abs(elEffectiveVol - storeEffectiveVol) <= 0.015
  ) {
    return
  }
  const lastNonZeroVolume =
    elVol >= 0.05 ? elVol : currentSnapshot.lastNonZeroVolume
  persistAndEmit({
    volume: elVol,
    muted: elMuted,
    lastNonZeroVolume,
  })
}

export function useMediaVolume() {
  const snapshot = useSyncExternalStore(
    subscribeVolume,
    getVolumeSnapshot,
    getVolumeSnapshot,
  )
  const effectiveVolume = snapshot.muted ? 0 : snapshot.volume
  const effectiveMuted = snapshot.muted || snapshot.volume <= 0.005
  const percent = Math.round(effectiveVolume * 100)

  return {
    volume: snapshot.volume,
    muted: effectiveMuted,
    effectiveVolume,
    percent,
    setVolume: setMediaVolume,
    setMuted: setMediaMuted,
    toggleMute: toggleMediaMute,
    adjustBy: adjustMediaVolumeBy,
  }
}

// ==================== Web Audio GainNode Fallback for Read-Only iOS `video.volume` ====================

let sharedAudioCtx: AudioContext | null = null
const elementGainMap = new WeakMap<HTMLMediaElement, GainNode>()

function getOrCreateGainNode(el: HTMLMediaElement): GainNode | null {
  const existing = elementGainMap.get(el)
  if (existing) {
    if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {
        // ignore
      })
    }
    return existing
  }
  if (!hadTrustedVolumeGesture || typeof window === 'undefined') {
    return null
  }
  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  if (!AudioCtxCtor) return null

  try {
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtxCtor()
    }
    if (sharedAudioCtx.state === 'suspended') {
      void sharedAudioCtx.resume().catch(() => {
        // ignore
      })
    }
    const source = sharedAudioCtx.createMediaElementSource(el)
    const gain = sharedAudioCtx.createGain()
    source.connect(gain)
    gain.connect(sharedAudioCtx.destination)
    elementGainMap.set(el, gain)
    return gain
  } catch {
    return null
  }
}

/**
 * Applies `volume` (`0..1`) and `muted` to an `HTMLMediaElement`.
 * On Desktop & Android Chromium, native `el.volume` works directly.
 * On iOS WebKit where `el.volume` is read-only `1`, lazily routes same-origin `/api/v1/proxy`
 * audio through a `GainNode` once unlocked by a user gesture so `0%–100%` volume works everywhere.
 */
export function applyVolumeToMediaElement(
  el: HTMLMediaElement | null | undefined,
  volume: number,
  muted: boolean,
): void {
  if (!el) return
  const clamped = clamp01(volume)
  const shouldMute = muted || clamped <= 0.005

  el.muted = shouldMute
  try {
    el.volume = clamped
  } catch {
    // ignore read-only volume property
  }

  const existingGain = elementGainMap.get(el)
  const nativeVolumeIgnored = !shouldMute && Math.abs(el.volume - clamped) > 0.02

  if (existingGain || nativeVolumeIgnored) {
    const gainNode = existingGain ?? getOrCreateGainNode(el)
    if (gainNode) {
      gainNode.gain.value = shouldMute ? 0 : clamped
    }
  }
}

function VolumeLevelIcon({
  muted,
  volume,
  className,
}: {
  muted: boolean
  volume: number
  className?: string
}) {
  if (muted || volume <= 0.005) {
    return <VolumeX className={cn('text-amber-300', className)} />
  }
  if (volume < 0.5) {
    return <Volume1 className={className} />
  }
  return <Volume2 className={className} />
}

// ==================== Floating Volume Popover Button (Immersive Feed & Lightbox) ====================

export interface VolumePopoverControlProps {
  /** Popover expansion direction relative to trigger button. */
  placement?: 'bottom' | 'top'
  /** Button size variant: 'md' (32px top chrome) or 'sm' (24px inline video scrubber bar). */
  size?: 'md' | 'sm'
  /** Automatically hides open popover when parent HUD hides. */
  hudHidden?: boolean
  className?: string
}

export function VolumePopoverControl({
  placement = 'bottom',
  size = 'md',
  hudHidden = false,
  className,
}: VolumePopoverControlProps) {
  const { volume, muted, percent, setVolume, toggleMute, adjustBy } =
    useMediaVolume()
  const [open, setOpen] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const lastPointerTypeRef = useRef<string>('')
  const isDraggingRef = useRef(false)
  const autoHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimers = useCallback(() => {
    if (autoHideTimerRef.current !== null) {
      clearTimeout(autoHideTimerRef.current)
      autoHideTimerRef.current = null
    }
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  const scheduleAutoHide = useCallback(
    (delayMs = POPOVER_AUTO_HIDE_MS) => {
      if (autoHideTimerRef.current !== null) {
        clearTimeout(autoHideTimerRef.current)
      }
      autoHideTimerRef.current = setTimeout(() => {
        autoHideTimerRef.current = null
        if (!isDraggingRef.current) {
          setOpen(false)
        }
      }, delayMs)
    },
    [],
  )

  useEffect(() => {
    return () => {
      clearTimers()
    }
  }, [clearTimers])

  useEffect(() => {
    if (!open) return
    const handleOutsidePointerDown = (e: globalThis.PointerEvent) => {
      const root = rootRef.current
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', handleOutsidePointerDown)
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown)
    }
  }, [open])

  const handleMouseEnter = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== 'mouse') return
      if (hoverCloseTimerRef.current !== null) {
        clearTimeout(hoverCloseTimerRef.current)
        hoverCloseTimerRef.current = null
      }
      setOpen(true)
    },
    [],
  )

  const handleMouseLeave = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== 'mouse' || isDraggingRef.current) return
      if (hoverCloseTimerRef.current !== null) {
        clearTimeout(hoverCloseTimerRef.current)
      }
      hoverCloseTimerRef.current = setTimeout(() => {
        hoverCloseTimerRef.current = null
        setOpen(false)
      }, 360)
    },
    [],
  )

  const handleWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.stopPropagation()
      const step = e.deltaY < 0 ? 0.05 : -0.05
      adjustBy(step, true)
      setOpen(true)
      scheduleAutoHide()
    },
    [adjustBy, scheduleAutoHide],
  )

  const handleTriggerClick = useCallback(() => {
    const pType = lastPointerTypeRef.current
    if (pType === 'mouse') {
      toggleMute(true)
      setOpen(true)
      scheduleAutoHide()
      return
    }

    // Touch / Pen / Mobile emulation:
    // - If currently muted: unmute immediately AND open slider so user can fine-tune volume
    // - If unmuted and slider closed: open slider so user can drag 0%–100% or tap mute
    // - If unmuted and slider already open: mute immediately
    if (muted) {
      toggleMute(true)
      setOpen(true)
      scheduleAutoHide()
    } else if (!open) {
      setOpen(true)
      scheduleAutoHide()
    } else {
      toggleMute(true)
      scheduleAutoHide()
    }
  }, [muted, open, scheduleAutoHide, toggleMute])

  const popoverVisible = open && !hudHidden

  return (
    <div
      ref={rootRef}
      onPointerEnter={handleMouseEnter}
      onPointerLeave={handleMouseLeave}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onWheel={handleWheel}
      className={cn('relative inline-flex items-center', className)}
    >
      <button
        type="button"
        aria-label={muted ? '开启声音并调节音量' : `调节音量（当前 ${percent}%）`}
        aria-expanded={popoverVisible}
        title={
          muted
            ? '点击开启声音，拖动滑块调节音量'
            : `音量 ${percent}%（点击调节/静音，滚轮微调）`
        }
        onPointerDown={(e) => {
          lastPointerTypeRef.current = e.pointerType
        }}
        onClick={handleTriggerClick}
        className={cn(
          'relative inline-flex cursor-pointer items-center justify-center rounded-full transition-colors after:absolute after:-inset-1.5 touch-manipulation',
          size === 'md'
            ? 'size-8 border border-white/14 bg-black/48 text-white/90 backdrop-blur-md hover:bg-white/18'
            : 'size-6 text-white/90 hover:text-white',
        )}
      >
        <VolumeLevelIcon
          muted={muted}
          volume={volume}
          className={size === 'md' ? 'size-3.75' : 'size-3.5'}
        />
      </button>

      {popoverVisible && (
        <div
          role="group"
          aria-label="音量控制面板"
          className={cn(
            'absolute right-0 z-50 flex h-9 w-48 items-center gap-2 rounded-full border border-white/18 bg-black/86 px-2.5 text-white shadow-[0_8px_28px_rgba(0,0,0,0.65)] backdrop-blur-xl',
            placement === 'bottom' ? 'top-10' : 'bottom-8.5',
          )}
        >
          <button
            type="button"
            aria-label={muted ? '取消静音' : '静音'}
            title={muted ? '取消静音' : '静音'}
            onClick={() => {
              toggleMute(true)
              scheduleAutoHide()
            }}
            className="relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-white/90 transition-colors after:absolute after:-inset-1 hover:bg-white/15 hover:text-white touch-manipulation"
          >
            <VolumeLevelIcon
              muted={muted}
              volume={volume}
              className="size-3.75"
            />
          </button>

          <input
            type="range"
            aria-label="调节音量"
            min={0}
            max={100}
            step={1}
            value={percent}
            onPointerDown={() => {
              isDraggingRef.current = true
              clearTimers()
            }}
            onChange={(e) => {
              setVolume(Number(e.target.value) / 100, true)
            }}
            onPointerUp={() => {
              isDraggingRef.current = false
              scheduleAutoHide()
            }}
            onPointerCancel={() => {
              isDraggingRef.current = false
              scheduleAutoHide()
            }}
            className="h-1.5 min-w-0 flex-1 cursor-pointer accent-white touch-none"
          />

          <span className="w-8 shrink-0 text-right text-[11px] font-semibold text-white/90 tabular-nums">
            {percent}%
          </span>
        </div>
      )}
    </div>
  )
}

// ==================== Compact Inline Volume Strip (Single Parse & Work Detail Player) ====================

export interface InlineVolumeControlProps {
  onApplyToElements?: (volume: number, muted: boolean) => void
  className?: string
}

export function InlineVolumeControl({
  onApplyToElements,
  className,
}: InlineVolumeControlProps) {
  const { volume, muted, percent, setVolume, toggleMute, adjustBy } =
    useMediaVolume()

  const handleToggle = useCallback(() => {
    toggleMute(true)
    const snap = getVolumeSnapshot()
    onApplyToElements?.(snap.volume, snap.muted)
  }, [onApplyToElements, toggleMute])

  const handleSliderChange = useCallback(
    (nextPercent: number) => {
      const nextVol = clamp01(nextPercent / 100)
      setVolume(nextVol, true)
      const snap = getVolumeSnapshot()
      onApplyToElements?.(snap.volume, snap.muted)
    },
    [onApplyToElements, setVolume],
  )

  return (
    <div
      role="group"
      aria-label="视频音量调节"
      onWheel={(e) => {
        e.preventDefault()
        adjustBy(e.deltaY < 0 ? 0.05 : -0.05, true)
        const snap = getVolumeSnapshot()
        onApplyToElements?.(snap.volume, snap.muted)
      }}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.25 text-xs text-[var(--text-secondary)]',
        className,
      )}
    >
      <button
        type="button"
        aria-label={muted ? '取消静音' : '静音'}
        title={muted ? '取消静音' : '静音'}
        onClick={handleToggle}
        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-primary)] transition-colors hover:text-[var(--accent-text)] touch-manipulation"
      >
        <VolumeLevelIcon
          muted={muted}
          volume={volume}
          className={cn('size-3.5', muted && 'text-amber-500')}
        />
      </button>

      <input
        type="range"
        aria-label="调节音量"
        min={0}
        max={100}
        step={1}
        value={percent}
        onChange={(e) => handleSliderChange(Number(e.target.value))}
        className="h-1.25 w-20 cursor-pointer accent-[var(--accent-primary)] sm:w-24 touch-none"
      />

      <span className="w-8 shrink-0 text-right text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
        {percent}%
      </span>
    </div>
  )
}
