"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import {
  type AspectRatio,
  type BrandKit,
  canUseAspectRatio,
  CAPTION_PRESETS,
  type CaptionPresetId,
  type ClipEditData,
  type ClipSegment,
  type ClipStatus,
  type CropKeyframe,
  getSegmentsTotalDuration,
  interpolateTrackX,
  type LayoutMode,
  normalizeClipSegments,
  PLATFORM_CONFIGS,
  type PlanTier,
  type TargetPlatform,
  type WordToken,
} from "@clipstack/shared";
import { getNextVideoRetryDecision } from "@/lib/studio-player";

export type ClipsViewMode = "list" | "grid";

export interface ShowcaseClipItem {
  id: string;
  title: string;
  hook_reason: string;
  start_sec: number;
  end_sec: number;
  segments: ClipSegment[];
  layout_mode: LayoutMode;
  crop_config: { xOffsetRatio?: number; autoTrack?: boolean };
  caption_preset: string;
  edit_data?: ClipEditData;
  score_locked?: boolean;
  status: ClipStatus;
  output_url: string | null;
  preview_url: string | null;
  srt_url: string | null;
}

const CAPTION_PREVIEW_LEAD_SEC = 0.12;

const PLATFORM_BADGE_STYLES: Record<
  TargetPlatform,
  { badgeClass: string; icon: string }
> = {
  youtube_shorts: {
    badgeClass: "bg-red-600/90 text-white",
    icon: "solar:play-stream-bold",
  },
  tiktok: {
    badgeClass: "bg-[#111111]/85 text-white",
    icon: "solar:music-note-bold",
  },
  instagram_reels: {
    badgeClass: "bg-pink-600/90 text-white",
    icon: "solar:camera-minimalistic-bold",
  },
};

const ORIENTATION_OPTIONS: Array<{
  id: AspectRatio;
  label: string;
  shortLabel: string;
  icon: string;
}> = [
  {
    id: "9:16",
    label: "9:16 Portrait",
    shortLabel: "9:16",
    icon: "solar:smartphone-rotate-orientation-linear",
  },
  {
    id: "1:1",
    label: "1:1 Square",
    shortLabel: "1:1",
    icon: "solar:stop-linear",
  },
  {
    id: "16:9",
    label: "16:9 Landscape",
    shortLabel: "16:9",
    icon: "solar:monitor-linear",
  },
];

function resolveClipPreset(
  clip: ShowcaseClipItem,
  brandKit: BrandKit,
): {
  primaryHex: string;
  secondaryHex: string;
  outlineHex: string;
  borderStyle: 1 | 3;
} {
  const styleId =
    clip.edit_data?.captions?.style_id ?? clip.caption_preset ?? "karaoke_lime";
  const custom = brandKit.customStyles?.find((s) => s.id === styleId);
  if (custom) {
    return {
      primaryHex: custom.primaryHex,
      secondaryHex: custom.secondaryHex,
      outlineHex: custom.outlineHex,
      borderStyle: custom.borderStyle,
    };
  }
  const key = (
    styleId in CAPTION_PRESETS ? styleId : "karaoke_lime"
  ) as CaptionPresetId;
  const preset = CAPTION_PRESETS[key];
  return {
    primaryHex: preset.primaryHex,
    secondaryHex: preset.secondaryHex,
    outlineHex: preset.outlineHex,
    borderStyle: preset.borderStyle,
  };
}

function buildCaptionLinesForSegment(
  words: WordToken[],
  seg: ClipSegment | undefined,
  wordsPerLineRaw: number | undefined,
): WordToken[][] {
  if (!seg || words.length === 0) return [];
  const segWords = words.filter(
    (w) => w.e > seg.start_sec && w.s < seg.end_sec,
  );
  if (segWords.length === 0) return [];
  const wordsPerLine = Math.max(1, Math.min(10, wordsPerLineRaw || 4));
  const lines: WordToken[][] = [];
  for (let i = 0; i < segWords.length; i += wordsPerLine) {
    lines.push(segWords.slice(i, i + wordsPerLine));
  }
  return lines;
}

function getActiveCaptionLine(
  lines: WordToken[][],
  currentTime: number,
): WordToken[] {
  if (lines.length === 0) return [];
  const captionTime = currentTime + CAPTION_PREVIEW_LEAD_SEC;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const first = line[0];
    const last = line[line.length - 1];
    if (!first || !last) continue;
    const nextFirst = lines[i + 1]?.[0];
    const lineEnd = nextFirst
      ? Math.min(last.e + 0.25, nextFirst.s)
      : last.e + 0.25;
    if (
      captionTime >= first.s - 0.04 &&
      (nextFirst ? captionTime < lineEnd : captionTime <= lineEnd)
    ) {
      return line;
    }
  }
  const upcoming = lines.find((line) => {
    const first = line[0];
    return first && first.s >= captionTime;
  });
  return upcoming ?? lines[lines.length - 1] ?? lines[0] ?? [];
}

function getClipCropX(
  clip: ShowcaseClipItem,
  orientation: AspectRatio,
  faceTrack: CropKeyframe[] | undefined,
  currentTime: number,
): number {
  const baseCrop =
    clip.edit_data?.reframe?.crops?.[orientation]?.x ??
    clip.crop_config?.xOffsetRatio ??
    0.5;
  const autoTrack =
    clip.edit_data?.reframe?.auto_track ?? clip.crop_config?.autoTrack ?? true;
  if (autoTrack && faceTrack && faceTrack.length > 0) {
    return interpolateTrackX(faceTrack, currentTime, baseCrop);
  }
  return baseCrop;
}

function getAspectClass(orientation: AspectRatio): string {
  if (orientation === "1:1") return "aspect-square";
  if (orientation === "16:9") return "aspect-video";
  return "aspect-[9/16]";
}

/**
 * Sequentially captures one JPEG thumbnail per clip using a single reusable
 * offscreen <video> element so Chromium never opens 9+ concurrent connections
 * or deadlocks on the same presigned URL. Immediately releases the element as
 * soon as capture completes or when a user starts playing any clip.
 */
function useSequentialClipThumbnails(
  clips: ShowcaseClipItem[],
  proxyUrl: string | null,
  paused: boolean,
): Record<string, string> {
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const attemptedRef = useRef<Set<string>>(new Set());
  const failedProxyUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!proxyUrl || paused || clips.length === 0) return;
    if (failedProxyUrlRef.current === proxyUrl) return;

    const pending = clips.filter((c) => !attemptedRef.current.has(c.id));
    if (pending.length === 0) return;

    let cancelled = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = "anonymous";
    video.preload = "auto";

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");

    const waitEvent = (target: HTMLVideoElement, ev: string, timeoutMs = 4500) =>
      new Promise<void>((resolve, reject) => {
        const onOk = () => {
          cleanup();
          resolve();
        };
        const onErr = () => {
          cleanup();
          reject(new Error(`video ${ev} error`));
        };
        const timer = window.setTimeout(() => {
          cleanup();
          reject(new Error(`video ${ev} timeout`));
        }, timeoutMs);
        const cleanup = () => {
          window.clearTimeout(timer);
          target.removeEventListener(ev, onOk);
          target.removeEventListener("error", onErr);
        };
        target.addEventListener(ev, onOk, { once: true });
        target.addEventListener("error", onErr, { once: true });
      });

    const releaseVideo = () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };

    (async () => {
      try {
        video.src = proxyUrl;
        await waitEvent(video, "loadedmetadata", 8000);
        if (cancelled) return;
      } catch {
        // Storage unreachable — stop further thumbnail requests for this URL
        failedProxyUrlRef.current = proxyUrl;
        releaseVideo();
        return;
      }
      try {

        const w = Math.min(640, video.videoWidth || 640);
        const h = Math.round(
          (w * (video.videoHeight || 360)) / Math.max(1, video.videoWidth || 640),
        );
        canvas.width = w;
        canvas.height = h;

        for (const clip of pending) {
          if (cancelled) break;
          attemptedRef.current.add(clip.id);
          const segs = normalizeClipSegments(
            clip.start_sec,
            clip.end_sec,
            clip.segments,
          );
          const targetT = Math.max(
            0,
            Math.min(
              Math.max(0, (video.duration || 1) - 0.1),
              (segs[0]?.start_sec ?? 0) + 0.25,
            ),
          );

          try {
            const seekPromise = waitEvent(video, "seeked", 4000);
            video.currentTime = targetT;
            await seekPromise;
            if (cancelled) break;
            if (ctx) {
              ctx.drawImage(video, 0, 0, w, h);
              const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
              if (!cancelled && dataUrl.startsWith("data:image/")) {
                setThumbnails((prev) =>
                  prev[clip.id] ? prev : { ...prev, [clip.id]: dataUrl },
                );
              }
            }
          } catch (err) {
            // If bucket blocks CORS canvas readback, stop attempting canvas grabs cleanly
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.toLowerCase().includes("tainted") || msg.toLowerCase().includes("security")) {
              for (const rem of pending) attemptedRef.current.add(rem.id);
              break;
            }
          }
        }
      } catch {
        // Fallback silently: cards remain clickable and play cleanly on demand
        for (const rem of pending) attemptedRef.current.add(rem.id);
      } finally {
        releaseVideo();
      }
    })();

    return () => {
      cancelled = true;
      releaseVideo();
    };
  }, [clips, proxyUrl, paused]);

  return thumbnails;
}

function KaraokeCaptionOverlay({
  lines,
  currentTime,
  preset,
}: {
  lines: WordToken[][];
  currentTime: number;
  preset: ReturnType<typeof resolveClipPreset>;
}) {
  const line = getActiveCaptionLine(lines, currentTime);
  if (line.length === 0) return null;
  const captionTime = currentTime + CAPTION_PREVIEW_LEAD_SEC;
  return (
    <div className="pointer-events-none absolute inset-x-2 bottom-7 text-center font-bold leading-snug">
      <span
        className={`inline-block rounded-lg px-2 py-0.5 text-[11px] ${
          preset.borderStyle === 3 ? "bg-[#0a0a0a]/90" : ""
        }`}
        style={{
          textShadow:
            preset.borderStyle === 1
              ? `0 2px 0 ${preset.outlineHex}, 0 -2px 0 ${preset.outlineHex}, 2px 0 0 ${preset.outlineHex}, -2px 0 0 ${preset.outlineHex}`
              : undefined,
        }}
      >
        {line.map((word, wIdx) => (
          <span
            key={`${wIdx}-${word.s}`}
            style={{
              color:
                captionTime >= word.s
                  ? preset.primaryHex
                  : preset.secondaryHex,
            }}
          >
            {word.w}{" "}
          </span>
        ))}
      </span>
    </div>
  );
}

interface GridClipCardProps {
  clip: ShowcaseClipItem;
  index: number;
  isSelected: boolean;
  isPlayingCard: boolean;
  thumbnailUrl?: string;
  gridOrientation: AspectRatio;
  showCaptions: boolean;
  proxyUrl: string | null;
  words: WordToken[];
  faceTrack?: CropKeyframe[];
  brandKit: BrandKit;
  effectivePlanTier: PlanTier;
  renderPct?: number;
  onRequestPlay: (clipId: string) => void;
  onStopPlay: (clipId: string) => void;
  onEditInStudio: (clipId: string) => void;
  onTriggerExport: (clip: ShowcaseClipItem, aspectRatio: AspectRatio) => void;
}

function GridClipCard({
  clip,
  index,
  isSelected,
  isPlayingCard,
  thumbnailUrl,
  gridOrientation,
  showCaptions,
  proxyUrl,
  words,
  faceTrack,
  brandKit,
  effectivePlanTier,
  renderPct,
  onRequestPlay,
  onStopPlay,
  onEditInStudio,
  onTriggerExport,
}: GridClipCardProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const segIdxRef = useRef(0);
  const seekingRef = useRef(false);

  const segments = useMemo(
    () => normalizeClipSegments(clip.start_sec, clip.end_sec, clip.segments),
    [clip.start_sec, clip.end_sec, clip.segments],
  );
  const totalDur = useMemo(() => getSegmentsTotalDuration(segments), [segments]);
  const [localTime, setLocalTime] = useState(segments[0]?.start_sec ?? 0);
  const [activeCutIdx, setActiveCutIdx] = useState(0);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  const clipAspect = clip.edit_data?.output?.aspect ?? "9:16";
  const useRendered =
    clip.status === "completed" &&
    Boolean(clip.preview_url) &&
    clipAspect === gridOrientation;

  // Use a media fragment (#t=...) on proxy URLs so the browser jumps directly
  // to the clip's start without altering the presigned S3/R2 query signature.
  const playableSrc = useMemo(() => {
    if (useRendered) return clip.preview_url;
    if (!proxyUrl) return null;
    const startSec = segments[0]?.start_sec ?? 0;
    const base = proxyUrl.split("#")[0]!;
    return startSec > 0 ? `${base}#t=${startSec.toFixed(2)}` : base;
  }, [useRendered, clip.preview_url, proxyUrl, segments]);

  const captionLines = useMemo(
    () =>
      buildCaptionLinesForSegment(
        words,
        segments[activeCutIdx] ?? segments[0],
        brandKit.wordsPerLine,
      ),
    [words, segments, activeCutIdx, brandKit.wordsPerLine],
  );
  const preset = useMemo(
    () => resolveClipPreset(clip, brandKit),
    [clip, brandKit],
  );
  const trackedX = getClipCropX(clip, gridOrientation, faceTrack, localTime);

  const [videoFailed, setVideoFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCardRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  // Reset state whenever playback stops on this card
  useEffect(() => {
    clearCardRetryTimer();
    if (!isPlayingCard) {
      segIdxRef.current = 0;
      seekingRef.current = false;
      retryCountRef.current = 0;
      setActiveCutIdx(0);
      setIsBuffering(false);
      setVideoFailed(false);
      setLocalTime(segments[0]?.start_sec ?? 0);
    } else {
      retryCountRef.current = 0;
      setVideoFailed(false);
      setIsBuffering(true);
    }
    return clearCardRetryTimer;
  }, [isPlayingCard, segments, clearCardRetryTimer]);

  const handleCardVideoError = useCallback(() => {
    if (retryTimerRef.current !== null || videoFailed) return;
    const decision = getNextVideoRetryDecision(retryCountRef.current);
    if (decision.shouldRetry) {
      retryCountRef.current = decision.nextAttempt;
      setIsBuffering(true);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        setRetryNonce((n) => n + 1);
      }, decision.delayMs);
      return;
    }
    setIsBuffering(false);
    setVideoFailed(true);
  }, [videoFailed]);

  const handleCardRetryClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      clearCardRetryTimer();
      retryCountRef.current = 0;
      setVideoFailed(false);
      setIsBuffering(true);
      setRetryNonce((n) => n + 1);
    },
    [clearCardRetryTimer],
  );

  // Bounded playback monitor — ONLY runs while this card's single <video> is mounted
  useEffect(() => {
    if (!isPlayingCard) return;

    let rafId = 0;
    const tick = () => {
      const v = videoRef.current;
      if (!v) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      if (v.seeking || seekingRef.current || v.readyState < 2) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      if (useRendered) {
        setLocalTime(v.currentTime);
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const t = v.currentTime;
      setLocalTime(t);
      const curIdx = segIdxRef.current;
      const curSeg = segments[curIdx];
      if (curSeg && t >= curSeg.end_sec - 0.025) {
        const nextSeg = segments[curIdx + 1];
        if (nextSeg) {
          segIdxRef.current = curIdx + 1;
          seekingRef.current = true;
          setActiveCutIdx(curIdx + 1);
          setIsBuffering(true);
          v.currentTime = nextSeg.start_sec;
        } else {
          v.pause();
          onStopPlay(clip.id);
          return;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlayingCard, useRendered, segments, clip.id, onStopPlay]);

  const handleTogglePlay = () => {
    if (!playableSrc) return;
    if (isPlayingCard) {
      videoRef.current?.pause();
      onStopPlay(clip.id);
      return;
    }
    onRequestPlay(clip.id);
  };

  const exportAspect: AspectRatio = canUseAspectRatio(
    effectivePlanTier,
    gridOrientation,
  )
    ? gridOrientation
    : "9:16";
  const isFitBlur = clip.layout_mode === "fit_blur" && gridOrientation !== "16:9";
  const isRendering = clip.status === "rendering" || clip.status === "queued";

  return (
    <div
      className={`glass-card flex flex-col overflow-hidden rounded-[22px] border transition ${
        isSelected
          ? "border-[#f2503f] shadow-md"
          : "border-black/10 hover:border-[#f2503f]/50"
      }`}
    >
      {/* Orientation-Aware Preview Frame */}
      <div
        onClick={handleTogglePlay}
        className={`group relative w-full cursor-pointer overflow-hidden bg-[#0a0a0a] ${getAspectClass(
          gridOrientation,
        )}`}
      >
        {isFitBlur && !useRendered && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#1f1f24] via-[#121216] to-[#0a0a0c]"
          />
        )}

        {/* Lightweight thumbnail image when paused (0 idle <video> tags) */}
        {thumbnailUrl && (
          <img
            src={thumbnailUrl}
            alt={clip.title}
            style={
              !useRendered && !isFitBlur
                ? { objectPosition: `${Math.round(trackedX * 100)}% 50%` }
                : undefined
            }
            className={`absolute inset-0 h-full w-full ${
              useRendered || isFitBlur ? "object-contain" : "object-cover"
            }`}
          />
        )}

        {!thumbnailUrl && !isPlayingCard && (
          <div className="absolute inset-0 bg-gradient-to-b from-[#1c1c20] via-[#111115] to-[#0a0a0c]" />
        )}

        {/* Mount a dedicated <video> ONLY for the single card currently playing */}
        {isPlayingCard && playableSrc && !videoFailed && (
          <video
            ref={videoRef}
            key={`${clip.id}-${useRendered ? "ren" : "prx"}-${gridOrientation}-${retryNonce}`}
            src={playableSrc}
            autoPlay
            playsInline
            muted={isMuted}
            preload="auto"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (!useRendered && segments[0]) {
                const startT = segments[0].start_sec;
                if (Math.abs(v.currentTime - startT) > 0.35) {
                  seekingRef.current = true;
                  v.currentTime = startT;
                }
                setLocalTime(startT);
              }
              void v.play().catch(() => {
                setIsBuffering(false);
              });
            }}
            onSeeked={() => {
              seekingRef.current = false;
            }}
            onWaiting={() => setIsBuffering(true)}
            onCanPlay={(e) => {
              retryCountRef.current = 0;
              setIsBuffering(false);
              if (e.currentTarget.paused) {
                void e.currentTarget.play().catch(() => {});
              }
            }}
            onPlaying={() => {
              retryCountRef.current = 0;
              seekingRef.current = false;
              setIsBuffering(false);
            }}
            onEnded={() => {
              onStopPlay(clip.id);
            }}
            onError={handleCardVideoError}
            style={
              !useRendered && !isFitBlur
                ? { objectPosition: `${Math.round(trackedX * 100)}% 50%` }
                : undefined
            }
            className={`relative z-[1] h-full w-full ${
              useRendered || isFitBlur ? "object-contain" : "object-cover"
            }`}
          />
        )}

        {isPlayingCard && videoFailed && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-0 z-[4] flex flex-col items-center justify-center gap-2 bg-black/80 px-4 text-center text-white"
          >
            <Icon
              icon="solar:danger-triangle-linear"
              className="h-5 w-5 text-[#f2503f]"
            />
            <p className="text-xs font-semibold">Couldn&apos;t load video</p>
            <button
              type="button"
              onClick={handleCardRetryClick}
              className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-[11px] font-semibold text-[#111111] transition hover:bg-[#ececea]"
            >
              <Icon icon="solar:restart-linear" className="h-3 w-3" />
              Retry
            </button>
          </div>
        )}

        {/* Top Badges */}
        <div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-[3] flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1">
            <span className="font-mono-tech rounded-full bg-[#111111]/80 px-2 py-0.5 text-[10px] font-bold text-white backdrop-blur-sm">
              #{index + 1}
            </span>
            {segments.length > 1 && (
              <span className="rounded-full bg-[#111111]/80 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm">
                {segments.length} Cuts
              </span>
            )}
            {clip.edit_data?.platform_fit && (() => {
              const best = clip.edit_data.platform_fit.best_platform;
              const style = PLATFORM_BADGE_STYLES[best];
              return (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold shadow-sm backdrop-blur-sm ${style.badgeClass}`}
                >
                  <Icon icon={style.icon} className="h-2.5 w-2.5" />
                  {PLATFORM_CONFIGS[best].shortLabel}
                </span>
              );
            })()}
          </div>
          <div className="flex items-center gap-1">
            {!clip.score_locked &&
              clip.edit_data?.score &&
              (clip.edit_data.score.value === null ||
              clip.edit_data.score.judge_source === "default_fallback" ? (
                <span className="font-mono-tech rounded-full bg-[#ececea]/95 px-2 py-0.5 text-[10px] font-bold text-[#555553] shadow-sm">
                  Unscored
                </span>
              ) : (
                <span className="font-mono-tech rounded-full bg-[#f2503f] px-2 py-0.5 text-[10px] font-bold text-white shadow-sm">
                  {Math.round(clip.edit_data.score.value)}
                </span>
              ))}
            <span className="font-mono-tech rounded-full bg-[#111111]/80 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-sm">
              {Math.round(totalDur)}s
            </span>
          </div>
        </div>

        {/* Center Play / Loading / Hover Pause Overlay */}
        {playableSrc && !isPlayingCard && (
          <div className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center bg-black/15 transition group-hover:bg-black/25">
            <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/40 bg-[#111111]/70 text-white shadow-lg backdrop-blur-sm transition group-hover:scale-105">
              <Icon icon="solar:play-bold" className="ml-0.5 h-5 w-5" />
            </span>
          </div>
        )}

        {isPlayingCard && isBuffering && (
          <div className="pointer-events-none absolute inset-0 z-[3] flex items-center justify-center bg-black/20">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#111111]/85 px-3 py-1.5 text-[11px] font-semibold text-white backdrop-blur-sm">
              <Icon icon="solar:refresh-linear" className="h-3.5 w-3.5 animate-spin" />
              Loading...
            </span>
          </div>
        )}

        {isPlayingCard && !isBuffering && (
          <div className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center opacity-0 transition group-hover:opacity-100">
            <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/40 bg-[#111111]/70 text-white shadow-lg backdrop-blur-sm">
              <Icon icon="solar:pause-bold" className="h-5 w-5" />
            </span>
          </div>
        )}

        {/* Live Karaoke Caption Overlay */}
        {showCaptions && !useRendered && (
          <div className="pointer-events-none absolute inset-0 z-[2]">
            <KaraokeCaptionOverlay
              lines={captionLines}
              currentTime={localTime}
              preset={preset}
            />
          </div>
        )}

        {/* Bottom Controls / Orientation Tag */}
        <div className="absolute inset-x-2.5 bottom-2 z-[3] flex items-center justify-between gap-2">
          <span className="font-mono-tech pointer-events-none rounded bg-black/65 px-1.5 py-0.5 text-[9px] font-semibold text-white/90">
            {gridOrientation}
            {isFitBlur ? " • Blur" : ""}
            {useRendered ? " • Rendered" : ""}
          </span>

          {isPlayingCard && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setIsMuted((m) => !m);
              }}
              aria-label={isMuted ? "Unmute clip" : "Mute clip"}
              className="flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
            >
              <Icon
                icon={isMuted ? "solar:muted-linear" : "solar:volume-loud-linear"}
                className="h-3.5 w-3.5"
              />
            </button>
          )}
        </div>
      </div>

      {/* Card Footer */}
      <div className="flex flex-1 flex-col justify-between p-3.5">
        <div>
          <h3 className="font-geist line-clamp-2 text-sm font-semibold leading-snug text-[#111111]">
            {clip.title}
          </h3>
          <p className="mt-1 line-clamp-1 text-[11px] text-[#6f6f6d]">
            {clip.hook_reason}
          </p>
        </div>

        <div className="mt-3 flex items-center gap-2 border-t border-black/10 pt-2.5">
          <button
            type="button"
            onClick={() => onEditInStudio(clip.id)}
            className="font-geist inline-flex flex-1 items-center justify-center gap-1.5 rounded-full border border-[#deded9] bg-[#ececea] px-3 py-1.5 text-[11px] font-semibold text-[#111111] transition hover:bg-white"
          >
            <Icon icon="solar:sliders-minimalistic-linear" className="h-3.5 w-3.5" />
            Edit Clip
          </button>
          {clip.status === "completed" && clip.output_url ? (
            <a
              href={clip.output_url}
              download
              title="Download MP4"
              className="btn-dark font-geist inline-flex items-center justify-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold text-white"
            >
              <Icon icon="solar:download-minimalistic-linear" className="h-3.5 w-3.5" />
              MP4
            </a>
          ) : isRendering ? (
            <span className="font-mono-tech rounded-full bg-[#111111] px-2.5 py-1.5 text-[10px] font-bold text-white">
              {renderPct ?? 0}%
            </span>
          ) : (
            <button
              type="button"
              onClick={() => onTriggerExport(clip, exportAspect)}
              title={`Export ${exportAspect}`}
              className="btn-dark font-geist inline-flex items-center justify-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold text-white"
            >
              <Icon icon="solar:export-linear" className="h-3.5 w-3.5" />
              Export
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ClipGridShowcaseProps {
  clips: ShowcaseClipItem[];
  selectedClipId: string | null;
  initialFilter?: "all" | "single" | "remixed";
  proxyUrl: string | null;
  words: WordToken[];
  faceTrack?: CropKeyframe[];
  brandKit: BrandKit;
  effectivePlanTier: PlanTier;
  renderProgress: Record<string, number>;
  onSwitchToList: () => void;
  onEditInStudio: (clipId: string) => void;
  onTriggerExport: (clip: ShowcaseClipItem, aspectRatio: AspectRatio) => void;
}

export function ClipGridShowcase({
  clips,
  selectedClipId,
  initialFilter = "all",
  proxyUrl,
  words,
  faceTrack,
  brandKit,
  effectivePlanTier,
  renderProgress,
  onSwitchToList,
  onEditInStudio,
  onTriggerExport,
}: ClipGridShowcaseProps) {
  const [filter, setFilter] = useState<"all" | "single" | "remixed">(initialFilter);
  const [gridOrientation, setGridOrientation] = useState<AspectRatio>("9:16");
  const [showCaptions, setShowCaptions] = useState(true);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);

  const singleCount = useMemo(
    () =>
      clips.filter(
        (c) => normalizeClipSegments(c.start_sec, c.end_sec, c.segments).length <= 1,
      ).length,
    [clips],
  );
  const remixedCount = clips.length - singleCount;

  const visibleClips = useMemo(() => {
    if (filter === "all") return clips;
    return clips.filter((c) => {
      const isRemix =
        normalizeClipSegments(c.start_sec, c.end_sec, c.segments).length > 1;
      return filter === "remixed" ? isRemix : !isRemix;
    });
  }, [clips, filter]);

  // Extract thumbnails sequentially on ONE offscreen video, pausing immediately when user plays a card
  const thumbnails = useSequentialClipThumbnails(
    visibleClips,
    proxyUrl,
    playingClipId !== null,
  );

  const gridColsClass =
    gridOrientation === "9:16"
      ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
      : gridOrientation === "1:1"
        ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
        : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3";

  const handleStopPlay = useCallback((clipId: string) => {
    setPlayingClipId((prev) => (prev === clipId ? null : prev));
  }, []);

  return (
    <div className="mt-6 space-y-5">
      {/* Grid Toolbar */}
      <div className="glass-card flex flex-wrap items-center justify-between gap-3 rounded-[24px] p-4">
        <div className="flex flex-wrap items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-1">
          {[
            { id: "all" as const, label: `All (${clips.length})` },
            { id: "single" as const, label: `Single (${singleCount})` },
            { id: "remixed" as const, label: `Remixed (${remixedCount})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setPlayingClipId(null);
                setFilter(tab.id);
              }}
              className={`font-geist rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                filter === tab.id
                  ? "bg-[#111111] text-white shadow-sm"
                  : "text-[#6f6f6d] hover:text-[#111111]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Orientation Switcher */}
          <div className="flex items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-1">
            {ORIENTATION_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setGridOrientation(opt.id)}
                className={`font-geist inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                  gridOrientation === opt.id
                    ? "bg-[#f2503f] text-white shadow-sm"
                    : "text-[#6f6f6d] hover:text-[#111111]"
                }`}
              >
                <Icon icon={opt.icon} className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{opt.label}</span>
                <span className="sm:hidden">{opt.shortLabel}</span>
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowCaptions((prev) => !prev)}
            className={`font-geist inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
              showCaptions
                ? "border-[#111111] bg-[#111111] text-white"
                : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
            }`}
          >
            <Icon icon="solar:subtitles-linear" className="h-3.5 w-3.5" />
            Captions {showCaptions ? "On" : "Off"}
          </button>

          {/* List / Grid Toggle */}
          <div className="flex items-center gap-0.5 rounded-full border border-[#deded9] bg-[#ececea] p-1">
            <button
              type="button"
              onClick={() => {
                setPlayingClipId(null);
                onSwitchToList();
              }}
              title="List view"
              aria-label="List view"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[#6f6f6d] transition hover:text-[#111111]"
            >
              <Icon icon="solar:list-linear" className="h-4 w-4" />
            </button>
            <button
              type="button"
              title="Grid view"
              aria-label="Grid view"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#111111] text-white shadow-sm"
            >
              <Icon icon="solar:widget-2-linear" className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Cards Grid */}
      {visibleClips.length === 0 ? (
        <div className="glass-card rounded-[24px] p-12 text-center text-sm text-[#6f6f6d]">
          No clips match this filter yet.
        </div>
      ) : (
        <div className={`grid gap-5 ${gridColsClass}`}>
          {visibleClips.map((clip) => {
            const globalIndex = clips.findIndex((c) => c.id === clip.id);
            return (
              <GridClipCard
                key={clip.id}
                clip={clip}
                index={globalIndex >= 0 ? globalIndex : 0}
                isSelected={clip.id === selectedClipId}
                isPlayingCard={playingClipId === clip.id}
                thumbnailUrl={thumbnails[clip.id]}
                gridOrientation={gridOrientation}
                showCaptions={showCaptions}
                proxyUrl={proxyUrl}
                words={words}
                faceTrack={faceTrack}
                brandKit={brandKit}
                effectivePlanTier={effectivePlanTier}
                renderPct={renderProgress[clip.id]}
                onRequestPlay={(id) => setPlayingClipId(id)}
                onStopPlay={handleStopPlay}
                onEditInStudio={onEditInStudio}
                onTriggerExport={onTriggerExport}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
