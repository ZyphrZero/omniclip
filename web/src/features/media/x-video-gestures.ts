import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react'

export type HoldSpeedSide = 'left' | 'right' | null

export interface FlashActionState {
  kind: 'pause' | 'play'
  seq: number
}

export interface UseXVideoGesturesOptions {
  videoRef: RefObject<HTMLVideoElement | null>
  /** Optional single-tap callback (e.g. toggle HUD in full-screen viewer). */
  onSingleTap?: () => void
  /** Hold threshold in ms before activating 0.5x / 2.0x speed. Defaults to 240ms. */
  longPressMs?: number
  /** Slow playback rate when holding left side. Defaults to 0.5. */
  leftRate?: number
  /** Fast playback rate when holding right side. Defaults to 2.0. */
  rightRate?: number
}

export interface XVideoGestureBindings {
  holdSide: HoldSpeedSide
  activeHoldRate: number | null
  flashAction: FlashActionState | null
  cancelPendingGestures: () => void
  gestureProps: {
    onPointerDown: (e: PointerEvent<HTMLElement>) => void
    onPointerMove: (e: PointerEvent<HTMLElement>) => void
    onPointerUp: (e: PointerEvent<HTMLElement>) => void
    onPointerCancel: () => void
    onPointerLeave: () => void
    onContextMenu: (e: MouseEvent<HTMLElement>) => void
  }
}

const MOVE_CANCEL_PX = 12
const DOUBLE_TAP_WINDOW_MS = 280
const DOUBLE_TAP_MAX_DIST_PX = 42

/**
 * Implements X (Twitter) mobile video player gestures:
 * - Long-press Left Half  -> 0.5x slow-motion playback while held
 * - Long-press Right Half -> 2.0x fast-forward playback while held
 * - Double-tap            -> Pause / Resume playback
 * - Single-tap            -> Optional HUD toggle (without accidentally pausing)
 * - Swipe (delta > 12px)  -> Immediately cancels timers so native horizontal/vertical scroll-snap works unhindered
 */
export function useXVideoGestures({
  videoRef,
  onSingleTap,
  longPressMs = 240,
  leftRate = 0.5,
  rightRate = 2.0,
}: UseXVideoGesturesOptions): XVideoGestureBindings {
  const [holdSide, setHoldSide] = useState<HoldSpeedSide>(null)
  const [flashAction, setFlashAction] = useState<FlashActionState | null>(null)

  const pointerStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    rectLeft: number
    rectWidth: number
    moved: boolean
    holdActivated: boolean
    wasPausedBeforeHold: boolean
    baseRate: number
  } | null>(null)

  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null)

  const restoreNormalPlaybackRate = useCallback(() => {
    const pState = pointerStateRef.current
    const vidEl = videoRef.current
    if (pState?.holdActivated && vidEl) {
      vidEl.playbackRate = pState.baseRate || 1
      if (pState.wasPausedBeforeHold) {
        vidEl.pause()
      }
    }
    setHoldSide(null)
  }, [videoRef])

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }, [])

  const cancelPendingGestures = useCallback(() => {
    clearHoldTimer()
    if (singleTapTimerRef.current !== null) {
      clearTimeout(singleTapTimerRef.current)
      singleTapTimerRef.current = null
    }
    restoreNormalPlaybackRate()
    pointerStateRef.current = null
  }, [clearHoldTimer, restoreNormalPlaybackRate])

  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
      if (singleTapTimerRef.current !== null) clearTimeout(singleTapTimerRef.current)
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current)
    }
  }, [])

  const triggerFlash = useCallback((kind: 'pause' | 'play') => {
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current)
    }
    setFlashAction((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }))
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null
      setFlashAction(null)
    }, 520)
  }, [])

  const applyHoldSide = useCallback(
    (side: 'left' | 'right') => {
      const vidEl = videoRef.current
      if (!vidEl) return
      const targetRate = side === 'left' ? leftRate : rightRate
      vidEl.playbackRate = targetRate
      if (vidEl.paused) {
        void vidEl.play().catch(() => {
          // ignore autoplay block
        })
      }
      setHoldSide(side)
    },
    [leftRate, rightRate, videoRef],
  )

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      clearHoldTimer()

      const vidEl = videoRef.current
      const rect = (vidEl ?? e.currentTarget).getBoundingClientRect()
      const baseRate =
        vidEl && vidEl.playbackRate && vidEl.playbackRate !== leftRate && vidEl.playbackRate !== rightRate
          ? vidEl.playbackRate
          : 1

      const state = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        rectLeft: rect.left,
        rectWidth: Math.max(1, rect.width),
        moved: false,
        holdActivated: false,
        wasPausedBeforeHold: Boolean(vidEl?.paused),
        baseRate,
      }
      pointerStateRef.current = state

      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null
        const cur = pointerStateRef.current
        if (!cur || cur.pointerId !== state.pointerId || cur.moved) return
        cur.holdActivated = true
        const relX = (cur.startX - cur.rectLeft) / cur.rectWidth
        applyHoldSide(relX < 0.5 ? 'left' : 'right')
      }, longPressMs)
    },
    [applyHoldSide, clearHoldTimer, leftRate, longPressMs, rightRate, videoRef],
  )

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const cur = pointerStateRef.current
      if (!cur || cur.pointerId !== e.pointerId) return

      const dist = Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY)
      if (!cur.holdActivated) {
        if (dist > MOVE_CANCEL_PX) {
          cur.moved = true
          clearHoldTimer()
        }
        return
      }

      // While already holding speed mode, sliding finger across left/right half dynamically switches 0.5x <-> 2.0x
      const relX = (e.clientX - cur.rectLeft) / cur.rectWidth
      applyHoldSide(relX < 0.5 ? 'left' : 'right')
    },
    [applyHoldSide, clearHoldTimer],
  )

  const onPointerUp = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const cur = pointerStateRef.current
      clearHoldTimer()
      if (!cur || cur.pointerId !== e.pointerId) {
        restoreNormalPlaybackRate()
        pointerStateRef.current = null
        return
      }

      const wasHolding = cur.holdActivated
      const hadMoved =
        cur.moved ||
        Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) >
          MOVE_CANCEL_PX

      restoreNormalPlaybackRate()
      pointerStateRef.current = null

      if (wasHolding || hadMoved) {
        return
      }

      // Clean tap: detect X-style double-tap (pause/play) vs single-tap (HUD toggle)
      const now = performance.now()
      const prevTap = lastTapRef.current
      if (
        prevTap &&
        now - prevTap.time <= DOUBLE_TAP_WINDOW_MS &&
        Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) <=
          DOUBLE_TAP_MAX_DIST_PX
      ) {
        lastTapRef.current = null
        if (singleTapTimerRef.current !== null) {
          clearTimeout(singleTapTimerRef.current)
          singleTapTimerRef.current = null
        }
        const vidEl = videoRef.current
        if (vidEl) {
          if (vidEl.paused) {
            void vidEl.play().catch(() => {
              // ignore
            })
            triggerFlash('play')
          } else {
            vidEl.pause()
            triggerFlash('pause')
          }
        }
        return
      }

      lastTapRef.current = { time: now, x: e.clientX, y: e.clientY }
      if (onSingleTap) {
        if (singleTapTimerRef.current !== null) {
          clearTimeout(singleTapTimerRef.current)
        }
        singleTapTimerRef.current = setTimeout(() => {
          singleTapTimerRef.current = null
          onSingleTap()
        }, DOUBLE_TAP_WINDOW_MS)
      }
    },
    [
      clearHoldTimer,
      onSingleTap,
      restoreNormalPlaybackRate,
      triggerFlash,
      videoRef,
    ],
  )

  const onPointerCancel = useCallback(() => {
    clearHoldTimer()
    restoreNormalPlaybackRate()
    pointerStateRef.current = null
  }, [clearHoldTimer, restoreNormalPlaybackRate])

  const onPointerLeave = useCallback(() => {
    if (pointerStateRef.current?.holdActivated) {
      clearHoldTimer()
      restoreNormalPlaybackRate()
      pointerStateRef.current = null
    }
  }, [clearHoldTimer, restoreNormalPlaybackRate])

  const onContextMenu = useCallback((e: MouseEvent<HTMLElement>) => {
    e.preventDefault()
  }, [])

  return {
    holdSide,
    activeHoldRate:
      holdSide === 'left' ? leftRate : holdSide === 'right' ? rightRate : null,
    flashAction,
    cancelPendingGestures,
    gestureProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onPointerLeave,
      onContextMenu,
    },
  }
}
