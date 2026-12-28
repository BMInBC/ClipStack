"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import {
  type AspectRatio,
  type ClipSegment,
  findShotAtClipTime,
  isSplitScreenPlanFresh,
  type SplitScreenPlan,
  type SplitScreenRectNorm,
} from "@clipstack/shared";

interface SplitScreenPreviewCanvasProps {
  getActiveVideo: () => HTMLVideoElement | null;
  aspectRatio: AspectRatio;
  segments: ClipSegment[];
  activeCutIndex: number;
  splitScreenPlan?: SplitScreenPlan | null;
  planStatus?: "computing" | "ready" | "failed" | null;
  onRetryDetect?: () => void;
  isPlaying: boolean;
  activeDeck: number;
  currentTime: number;
  onTogglePlay?: () => void;
  children?: React.ReactNode;
}

function getCanvasSize(aspectRatio: AspectRatio): { width: number; height: number } {
  if (aspectRatio === "1:1") return { width: 540, height: 540 };
  if (aspectRatio === "16:9") return { width: 640, height: 360 };
  return { width: 360, height: 640 };
}

function computeClipElapsedSec(
  segments: ClipSegment[],
  activeCutIndex: number,
  currentTime: number,
): number {
  if (segments.length === 0) return Math.max(0, currentTime);
  const safeIdx = Math.min(Math.max(0, activeCutIndex), segments.length - 1);
  let elapsed = 0;
  for (let i = 0; i < safeIdx; i++) {
    elapsed += Math.max(0, segments[i]!.end_sec - segments[i]!.start_sec);
  }
  const activeSeg = segments[safeIdx]!;
  const within = Math.max(
    0,
    Math.min(activeSeg.end_sec - activeSeg.start_sec, currentTime - activeSeg.start_sec),
  );
  return elapsed + within;
}

function drawNormalizedCropRect(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  rect: SplitScreenRectNorm,
  dstX: number,
  dstY: number,
  dstW: number,
  dstH: number,
): void {
  const iw = video.videoWidth;
  const ih = video.videoHeight;
  const sx = Math.max(0, Math.min(iw - 1, rect.x * iw));
  const sy = Math.max(0, Math.min(ih - 1, rect.y * ih));
  const sw = Math.max(1, Math.min(iw - sx, rect.w * iw));
  const sh = Math.max(1, Math.min(ih - sy, rect.h * ih));
  ctx.drawImage(video, sx, sy, sw, sh, dstX, dstY, dstW, dstH);
}

function drawFitBlurFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dstW: number,
  dstH: number,
): void {
  const iw = video.videoWidth;
  const ih = video.videoHeight;
  const srcAspect = iw / Math.max(1, ih);
  const dstAspect = dstW / Math.max(1, dstH);

  // Blurred cover background
  ctx.save();
  try {
    ctx.filter = "blur(18px)";
  } catch {
    // Older browsers without ctx.filter still show crisp letterbox foreground
  }
  let bgX = 0;
  let bgY = 0;
  let bgW = iw;
  let bgH = ih;
  if (srcAspect > dstAspect) {
    bgW = ih * dstAspect;
    bgX = (iw - bgW) / 2;
  } else {
    bgH = iw / dstAspect;
    bgY = (ih - bgH) / 2;
  }
  // Slightly expand destination to avoid dark blur edge halo
  ctx.drawImage(video, bgX, bgY, bgW, bgH, -24, -24, dstW + 48, dstH + 48);
  ctx.restore();

  // Sharp contain foreground centered
  let fgW = dstW;
  let fgH = dstH;
  if (srcAspect > dstAspect) {
    fgH = dstW / srcAspect;
  } else {
    fgW = dstH * srcAspect;
  }
  const fgX = (dstW - fgW) / 2;
  const fgY = (dstH - fgH) / 2;
  ctx.drawImage(video, 0, 0, iw, ih, fgX, fgY, fgW, fgH);
}

/**
 * Live Split Screen preview driven strictly by the worker-computed, face-tracked
 * `SplitScreenPlan` so the studio preview matches the rendered export across every
 * aspect ratio (`9:16`, `1:1`, `16:9`), multi-cut clip, and automatic layout switch
 * (`split` ↔ `single` ↔ `fit_blur`). Never falls back to the old blind left/right split.
 */
export function SplitScreenPreviewCanvas({
  getActiveVideo,
  aspectRatio,
  segments,
  activeCutIndex,
  splitScreenPlan,
  planStatus,
  onRetryDetect,
  isPlaying,
  activeDeck,
  currentTime,
  onTogglePlay,
  children,
}: SplitScreenPreviewCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [taintedFallback, setTaintedFallback] = useState(false);

  const dims = getCanvasSize(aspectRatio);
  const halfH = Math.max(2, Math.floor(dims.height / 2) - (Math.floor(dims.height / 2) % 2));
  const bottomH = dims.height - halfH;

  const isFresh = isSplitScreenPlanFresh(splitScreenPlan, aspectRatio, segments);
  const clipElapsedSec = computeClipElapsedSec(segments, activeCutIndex, currentTime);
  const activeShot = isFresh ? findShotAtClipTime(splitScreenPlan, clipElapsedSec) : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = dims.width;
    canvas.height = dims.height;
  }, [dims.width, dims.height]);

  useEffect(() => {
    if (!isFresh || !activeShot || planStatus === "computing") {
      return;
    }

    let rafId: number | null = null;
    let cancelled = false;

    const drawFrame = () => {
      if (cancelled) return;
      const canvas = canvasRef.current;
      const video = getActiveVideo();
      if (!canvas || !video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const curElapsed = computeClipElapsedSec(
        segments,
        activeCutIndex,
        video.currentTime || currentTime,
      );
      const shot = findShotAtClipTime(splitScreenPlan, curElapsed);
      if (!shot) return;

      try {
        ctx.clearRect(0, 0, dims.width, dims.height);
        if (shot.layout === "split" && shot.top && shot.bottom) {
          drawNormalizedCropRect(ctx, video, shot.top, 0, 0, dims.width, halfH);
          drawNormalizedCropRect(ctx, video, shot.bottom, 0, halfH, dims.width, bottomH);
        } else if (shot.layout === "single" && shot.single) {
          drawNormalizedCropRect(ctx, video, shot.single, 0, 0, dims.width, dims.height);
        } else {
          drawFitBlurFrame(ctx, video, dims.width, dims.height);
        }
        setTaintedFallback((prev) => (prev ? false : prev));
      } catch {
        setTaintedFallback((prev) => (prev ? prev : true));
      }
    };

    drawFrame();

    const video = getActiveVideo();
    const onVideoEvent = () => drawFrame();
    if (video) {
      video.addEventListener("seeked", onVideoEvent);
      video.addEventListener("loadeddata", onVideoEvent);
      video.addEventListener("canplay", onVideoEvent);
    }

    if (isPlaying) {
      const loop = () => {
        if (cancelled) return;
        drawFrame();
        rafId = window.requestAnimationFrame(loop);
      };
      rafId = window.requestAnimationFrame(loop);
    }

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (video) {
        video.removeEventListener("seeked", onVideoEvent);
        video.removeEventListener("loadeddata", onVideoEvent);
        video.removeEventListener("canplay", onVideoEvent);
      }
    };
  }, [
    isFresh,
    activeShot,
    planStatus,
    splitScreenPlan,
    segments,
    activeCutIndex,
    getActiveVideo,
    isPlaying,
    activeDeck,
    currentTime,
    dims.width,
    dims.height,
    halfH,
    bottomH,
  ]);

  const aspectClass =
    aspectRatio === "1:1"
      ? "aspect-square"
      : aspectRatio === "16:9"
        ? "aspect-video"
        : "aspect-[9/16]";

  const modeBadge =
    !isFresh || !activeShot
      ? null
      : activeShot.layout === "split"
        ? "SPLIT · FACE-TRACKED"
        : activeShot.layout === "single"
          ? `SINGLE CROP · ${aspectRatio}`
          : activeShot.reason === "faces_too_close"
            ? "FIT + BLUR · FACES CLOSE"
            : "FIT + BLUR";

  const showPendingState = !isFresh || planStatus === "computing";

  return (
    <div
      className={`absolute inset-0 z-[5] flex items-center justify-center ${
        taintedFallback && !showPendingState
          ? "pointer-events-none bg-transparent"
          : "bg-[#0a0a0a]/90"
      }`}
    >
      <div
        onClick={showPendingState ? undefined : onTogglePlay}
        className={`relative flex h-full max-w-full flex-col justify-between overflow-hidden border border-white/20 ${aspectClass} ${
          !showPendingState && onTogglePlay && !taintedFallback
            ? "cursor-pointer"
            : showPendingState
              ? ""
              : "pointer-events-none"
        }`}
      >
        {showPendingState ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 bg-black/70 px-4 text-center">
            {planStatus === "failed" ? (
              <>
                <Icon
                  icon="solar:danger-triangle-bold"
                  className="h-5 w-5 text-amber-400"
                />
                <p className="text-[11px] font-medium text-white/90">
                  Couldn&apos;t detect faces for Split Screen
                </p>
                {onRetryDetect && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRetryDetect();
                    }}
                    className="rounded-full bg-[#f2503f] px-3 py-1 text-[10px] font-semibold text-white hover:bg-[#dc3f2f]"
                  >
                    Detect faces
                  </button>
                )}
              </>
            ) : (
              <>
                <Icon
                  icon="svg-spinners:ring-resize"
                  className="h-5 w-5 text-[#f2503f]"
                />
                <p className="text-[11px] font-medium text-white/90">
                  Detecting faces for Split Screen...
                </p>
                <p className="text-[10px] text-white/60">
                  Framing panels to match export
                </p>
              </>
            )}
          </div>
        ) : !taintedFallback ? (
          <canvas
            ref={canvasRef}
            className="h-full w-full object-contain"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center bg-black/35 px-3 text-center">
            <span className="font-mono-tech rounded bg-black/75 px-2 py-1 text-[9px] font-semibold text-white">
              {modeBadge || "SPLIT SCREEN"}
            </span>
          </div>
        )}

        {!showPendingState && !taintedFallback && activeShot?.layout === "split" && (
          <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-white/30" />
        )}

        {!showPendingState && !taintedFallback && modeBadge && (
          <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/65 px-1.5 py-0.5 font-mono-tech text-[9px] font-semibold text-white/95">
            {modeBadge}
          </div>
        )}

        {!showPendingState && !taintedFallback && onRetryDetect && (
          <button
            type="button"
            title="Re-detect faces for Split Screen"
            onClick={(e) => {
              e.stopPropagation();
              onRetryDetect();
            }}
            className="absolute right-2 top-2 rounded bg-black/65 px-1.5 py-0.5 font-mono-tech text-[9px] font-medium text-white/85 hover:bg-black/90 hover:text-white"
          >
            Re-detect
          </button>
        )}

        {!showPendingState && children}
      </div>
    </div>
  );
}
