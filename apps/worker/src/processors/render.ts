import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UnrecoverableError } from "bullmq";
import {
  type AspectRatio,
  type BrandKit,
  BUNDLED_CAPTION_FONTS,
  canUseAspectRatio,
  canUseExportResolution,
  CAPTION_PRESETS,
  type CaptionPresetId,
  type ClipEditData,
  type ClipSegment,
  computeClipExportSignature,
  computeSafeSegmentFadeIn,
  computeSafeSegmentFadeOut,
  type CropConfig,
  type CropKeyframe,
  DEFAULT_BRAND_KIT,
  type EditTimeline,
  type ExportResolution,
  formatUserFriendlyError,
  generateAssCaptions,
  generateSrtCaptions,
  getPlanConfig,
  getResolutionDimensions,
  getSegmentsTotalDuration,
  getTransitionSettingForJoin,
  hasPlanFeature,
  isInternalNetworkError,
  isSplitScreenPlanFresh,
  type LayoutMode,
  type LogoOverlayPosition,
  normalizeClipEditData,
  normalizeClipSegments,
  rectNormToPixelCrop,
  type ReframeKeyframe,
  renderCancelRedisKey,
  type RenderJobPayload,
  resolveUserSubscriptionEntitlement,
  type SplitScreenPlan,
  type SplitScreenShotPlan,
  type WordToken,
} from "@clipstack/shared";
import {
  COLLECTIONS,
  isTransientFirestoreError,
  withFirestoreRetry,
} from "@clipstack/shared/firestore";
import {
  deleteObjectsFromS3,
  downloadObjectToFile,
  getJsonFromS3,
  uploadFileToS3,
} from "@clipstack/shared/storage";
import {
  resolveAudioAwareSegments,
  resolveWordTimestampOverlapsWithAudio,
} from "../audio-boundaries.js";
import { db } from "../db.js";
import {
  buildDynamicCropAxisExpr,
  buildDynamicCropXExpr,
  computeSplitScreenPlanForClip,
  sampleKeyframesForExpr,
  trackMovingSubjectInVideo,
  trackSpeakerInVideo,
} from "../face-tracker.js";
import {
  escapeFilterPath,
  FfmpegCancelledError,
  runFfmpeg,
  runFfprobe,
} from "../ffmpeg.js";
import { publishProjectEventBestEffort, pubRedis } from "../redis.js";

export async function isClipRenderCancelled(
  clipId: string,
  exportEventId?: string | null,
): Promise<boolean> {
  try {
    const keys = [renderCancelRedisKey(clipId)];
    if (exportEventId) {
      keys.push(renderCancelRedisKey(clipId, exportEventId));
    }
    const vals = await pubRedis.mget(...keys);
    if (vals.some((v) => v === "1")) return true;
  } catch {
    // Fall back to Firestore check on transient Redis issue
  }
  try {
    const snap = await db.collection(COLLECTIONS.clips).doc(clipId).get();
    if (!snap.exists) return true;
    const d = snap.data() as Record<string, unknown>;
    const st = String(d.status ?? "");
    if (st !== "queued" && st !== "rendering") return true;
    if (
      exportEventId &&
      typeof d.active_render_id === "string" &&
      d.active_render_id !== exportEventId
    ) {
      return true;
    }
  } catch {
    // Do not falsely cancel on transient Firestore read error
  }
  return false;
}

function computeLogoOverlayCoords(
  position: LogoOverlayPosition,
  marginPx: number,
): { x: string; y: string } {
  switch (position) {
    case "top_left":
      return { x: `${marginPx}`, y: `${marginPx}` };
    case "bottom_left":
      return { x: `${marginPx}`, y: `H-h-${marginPx}` };
    case "bottom_right":
      return { x: `W-w-${marginPx}`, y: `H-h-${marginPx}` };
    case "top_right":
    default:
      return { x: `W-w-${marginPx}`, y: `${marginPx}` };
  }
}

export interface BuildRenderFfmpegArgsOptions {
  sourcePath: string;
  outputPath: string;
  assPath: string;
  fontsDir?: string;
  logoPath?: string | null;
  logoOverlay?: {
    position: LogoOverlayPosition;
    scale: number;
    opacity: number;
  } | null;
  segments: ClipSegment[];
  words: WordToken[];
  hasAudio: boolean;
  layoutMode: LayoutMode;
  aspectRatio: AspectRatio;
  resolution: ExportResolution;
  outW: number;
  outH: number;
  cropXExpr: string;
  cropYExpr: string;
  fadeOutMs?: number | null;
  transitions?: ClipEditData["transitions"];
  segmentSpeechStartSecs?: Array<number | null>;
  segmentSpeechEndSecs?: Array<number | null>;
  splitScreenPlan?: SplitScreenPlan | null;
  sourceWidth?: number;
  sourceHeight?: number;
}

function buildSplitScreenShotFilterParts(opts: {
  inputLabel: string;
  outputLabel: string;
  shot: SplitScreenShotPlan;
  outW: number;
  outH: number;
  sourceWidth: number;
  sourceHeight: number;
  prefix: string;
}): string[] {
  const {
    inputLabel,
    outputLabel,
    shot,
    outW,
    outH,
    sourceWidth,
    sourceHeight,
    prefix,
  } = opts;
  const halfH = Math.max(2, Math.floor(outH / 2) - (Math.floor(outH / 2) % 2));
  const bottomH = outH - halfH;

  if (shot.layout === "split" && shot.top && shot.bottom) {
    const topCrop = rectNormToPixelCrop(shot.top, sourceWidth, sourceHeight);
    const botCrop = rectNormToPixelCrop(shot.bottom, sourceWidth, sourceHeight);
    return [
      `[${inputLabel}]split=2[${prefix}ts][${prefix}bs]`,
      `[${prefix}ts]crop=w=${topCrop.w}:h=${topCrop.h}:x=${topCrop.x}:y=${topCrop.y},scale=${outW}:${halfH}:flags=lanczos,setsar=1[${prefix}th]`,
      `[${prefix}bs]crop=w=${botCrop.w}:h=${botCrop.h}:x=${botCrop.x}:y=${botCrop.y},scale=${outW}:${bottomH}:flags=lanczos,setsar=1[${prefix}bh]`,
      `[${prefix}th][${prefix}bh]vstack=inputs=2,format=yuv420p[${outputLabel}]`,
    ];
  }

  if (shot.layout === "single" && shot.single) {
    const crop = rectNormToPixelCrop(shot.single, sourceWidth, sourceHeight);
    return [
      `[${inputLabel}]crop=w=${crop.w}:h=${crop.h}:x=${crop.x}:y=${crop.y},scale=${outW}:${outH}:flags=lanczos,setsar=1,format=yuv420p[${outputLabel}]`,
    ];
  }

  return [
    `[${inputLabel}]split=2[${prefix}bg][${prefix}fg]`,
    `[${prefix}bg]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},boxblur=20:5[${prefix}bl]`,
    `[${prefix}fg]scale=${outW}:${outH}:force_original_aspect_ratio=decrease[${prefix}sh]`,
    `[${prefix}bl][${prefix}sh]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[${outputLabel}]`,
  ];
}

function buildSplitScreenFilterGraph(opts: {
  sourceLabel: string;
  outW: number;
  outH: number;
  splitScreenPlan?: SplitScreenPlan | null;
  sourceWidth?: number;
  sourceHeight?: number;
}): string[] {
  const { sourceLabel, outW, outH, splitScreenPlan, sourceWidth, sourceHeight } = opts;
  const shots = splitScreenPlan?.shots;
  const srcW = sourceWidth && sourceWidth > 0 ? sourceWidth : splitScreenPlan?.source_width ?? 1920;
  const srcH = sourceHeight && sourceHeight > 0 ? sourceHeight : splitScreenPlan?.source_height ?? 1080;

  if (!shots || shots.length === 0) {
    const halfH = Math.max(2, Math.floor(outH / 2) - (Math.floor(outH / 2) % 2));
    const bottomH = outH - halfH;
    return [
      `[${sourceLabel}]split=2[leftsrc][rightsrc]`,
      `[leftsrc]crop=w='floor(iw/2)':h=ih:x=0:y=0,scale=${outW}:${halfH}:force_original_aspect_ratio=increase,crop=${outW}:${halfH}[tophalf]`,
      `[rightsrc]crop=w='floor(iw/2)':h=ih:x='floor(iw/2)':y=0,scale=${outW}:${bottomH}:force_original_aspect_ratio=increase,crop=${outW}:${bottomH}[bothalf]`,
      `[tophalf][bothalf]vstack=inputs=2[framed]`,
    ];
  }

  if (shots.length === 1) {
    return buildSplitScreenShotFilterParts({
      inputLabel: sourceLabel,
      outputLabel: "framed",
      shot: shots[0]!,
      outW,
      outH,
      sourceWidth: srcW,
      sourceHeight: srcH,
      prefix: "sh0_",
    });
  }

  const parts: string[] = [];
  const splitLabels = shots.map((_, idx) => `[shs${idx}]`).join("");
  parts.push(`[${sourceLabel}]split=${shots.length}${splitLabels}`);

  const concatInputs: string[] = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i]!;
    const isLast = i === shots.length - 1;
    const trimExpr = isLast
      ? `trim=start=${shot.start_sec.toFixed(3)},setpts=PTS-STARTPTS`
      : `trim=start=${shot.start_sec.toFixed(3)}:end=${shot.end_sec.toFixed(3)},setpts=PTS-STARTPTS`;
    parts.push(`[shs${i}]${trimExpr}[sht${i}]`);
    parts.push(
      ...buildSplitScreenShotFilterParts({
        inputLabel: `sht${i}`,
        outputLabel: `shf${i}`,
        shot,
        outW,
        outH,
        sourceWidth: srcW,
        sourceHeight: srcH,
        prefix: `sh${i}_`,
      }),
    );
    concatInputs.push(`[shf${i}]`);
  }

  parts.push(`${concatInputs.join("")}concat=n=${shots.length}:v=1:a=0[framed]`);
  return parts;
}

export function buildRenderFfmpegArgs(
  opts: BuildRenderFfmpegArgsOptions,
): string[] {
  const {
    sourcePath,
    outputPath,
    assPath,
    fontsDir,
    logoPath,
    logoOverlay,
    segments,
    words,
    hasAudio,
    layoutMode,
    aspectRatio,
    resolution,
    outW,
    outH,
    cropXExpr,
    cropYExpr,
    fadeOutMs,
    transitions,
    segmentSpeechStartSecs,
    segmentSpeechEndSecs,
    splitScreenPlan,
    sourceWidth,
    sourceHeight,
  } = opts;

  const hasLogoOverlay = Boolean(logoPath && logoOverlay);
  const escapedAss = escapeFilterPath(assPath);
  const assFilter = fontsDir
    ? `ass='${escapedAss}':fontsdir='${escapeFilterPath(fontsDir)}'`
    : `ass='${escapedAss}'`;
  const aspectExpr =
    aspectRatio === "1:1" ? "1" : aspectRatio === "16:9" ? "16/9" : "9/16";

  const args: string[] = ["-y"];
  const filterParts: string[] = [];

  if (segments.length <= 1) {
    const seg = segments[0]!;
    const segDur = Math.max(0.5, Number((seg.end_sec - seg.start_sec).toFixed(3)));
    args.push(
      "-ss",
      seg.start_sec.toFixed(3),
      "-t",
      segDur.toFixed(3),
      "-i",
      sourcePath,
    );
    if (hasLogoOverlay && logoPath) {
      args.push("-i", logoPath);
    }
    args.push("-threads", "2");

    if (layoutMode === "fit_blur") {
      filterParts.push(
        `[0:v]setpts=PTS-STARTPTS,split=2[bg][fg]`,
        `[bg]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},boxblur=20:5[blurred]`,
        `[fg]scale=${outW}:${outH}:force_original_aspect_ratio=decrease[sharp]`,
        `[blurred][sharp]overlay=(W-w)/2:(H-h)/2[framed]`,
      );
    } else if (layoutMode === "split_screen") {
      filterParts.push(
        `[0:v]setpts=PTS-STARTPTS[vsrc]`,
        ...buildSplitScreenFilterGraph({
          sourceLabel: "vsrc",
          outW,
          outH,
          splitScreenPlan,
          sourceWidth,
          sourceHeight,
        }),
      );
    } else {
      filterParts.push(
        `[0:v]setpts=PTS-STARTPTS,crop=w='min(iw,ih*${aspectExpr})':h='min(ih,iw/(${aspectExpr}))':x='${cropXExpr}':y='${cropYExpr}',scale=${outW}:${outH}:flags=lanczos[framed]`,
      );
    }

    if (hasLogoOverlay && logoOverlay) {
      const logoWidthPx = Math.max(48, Math.round(outW * logoOverlay.scale));
      const marginPx = Math.max(24, Math.round(outW * 0.04));
      const coords = computeLogoOverlayCoords(logoOverlay.position, marginPx);
      filterParts.push(
        `[1:v]scale=${logoWidthPx}:-1,format=rgba,colorchannelmixer=aa=${logoOverlay.opacity.toFixed(2)}[logo]`,
        `[framed][logo]overlay=${coords.x}:${coords.y}[withlogo]`,
        `[withlogo]${assFilter}[vout]`,
      );
    } else {
      filterParts.push(`[framed]${assFilter}[vout]`);
    }

    if (hasAudio && segDur > 0.15) {
      // Very short fades placed strictly outside the first and last spoken words
      const safeFadeIn = computeSafeSegmentFadeIn(words, seg, {
        desiredFadeInSec: 0.01,
        actualSpeechStartSec: segmentSpeechStartSecs?.[0] ?? null,
      });
      const configuredFadeOutSec =
        fadeOutMs && fadeOutMs > 10
          ? Math.min(0.035, fadeOutMs / 1000)
          : 0.02;
      const safeFadeOut = computeSafeSegmentFadeOut(words, seg, {
        desiredFadeOutSec: configuredFadeOutSec,
        actualSpeechEndSec: segmentSpeechEndSecs?.[0] ?? null,
      });
      const fadeInFilter = safeFadeIn.applyFade
        ? `,afade=t=in:st=0:d=${safeFadeIn.fadeInDurSec.toFixed(3)}:curve=hsin`
        : "";
      const fadeOutFilter = safeFadeOut.applyFade
        ? `,afade=t=out:st=${safeFadeOut.fadeOutStartSec.toFixed(3)}:d=${safeFadeOut.fadeOutDurSec.toFixed(3)}:curve=qsin`
        : "";
      filterParts.push(
        `[0:a]asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000${fadeInFilter}${fadeOutFilter}[aout]`,
      );
      args.push(
        "-filter_complex",
        filterParts.join(";"),
        "-map",
        "[vout]",
        "-map",
        "[aout]",
      );
    } else if (hasAudio) {
      args.push(
        "-filter_complex",
        filterParts.join(";"),
        "-map",
        "[vout]",
        "-map",
        "0:a?",
      );
    } else {
      args.push(
        "-filter_complex",
        filterParts.join(";"),
        "-map",
        "[vout]",
      );
    }
  } else {
    // Each segment gets its own input-seeking -ss/-t pair so cuts near the end of
    // long sources never decode from t=0. Logo input index is segments.length.
    for (const seg of segments) {
      const segDur = Math.max(0.05, Number((seg.end_sec - seg.start_sec).toFixed(3)));
      args.push(
        "-ss",
        seg.start_sec.toFixed(3),
        "-t",
        segDur.toFixed(3),
        "-i",
        sourcePath,
      );
    }
    if (hasLogoOverlay && logoPath) {
      args.push("-i", logoPath);
    }
    args.push("-threads", "2");

    const concatInputs: string[] = [];

    segments.forEach((seg, idx) => {
      const segDur = seg.end_sec - seg.start_sec;
      const isFirst = idx === 0;
      const isLast = idx === segments.length - 1;
      filterParts.push(`[${idx}:v]setpts=PTS-STARTPTS[v${idx}]`);

      if (hasAudio) {
        if (segDur > 0.15) {
          // Distinguish hard cuts (crisp 8ms de-click) from short audio crossfades
          // (smooth equal-power qsin audio fade on outgoing tail & incoming head).
          // Video always stays a crisp cut — never video crossfade — so A/V and captions stay 100% synced.
          const prevTransition =
            !isFirst
              ? getTransitionSettingForJoin(transitions, idx - 1)
              : null;
          const nextTransition =
            !isLast
              ? getTransitionSettingForJoin(transitions, idx)
              : null;

          const maxHalfDur = Math.max(0.01, segDur / 3);
          const desiredFadeInSec = isFirst
            ? 0.01
            : prevTransition?.mode === "audio_crossfade"
              ? Math.min(0.02, maxHalfDur, ((prevTransition.crossfade_ms ?? 40) / 1000) / 2)
              : 0.01;

          const desiredFadeOutSec = isLast
            ? fadeOutMs && fadeOutMs > 10
              ? Math.min(0.035, fadeOutMs / 1000)
              : 0.02
            : nextTransition?.mode === "audio_crossfade"
              ? Math.min(0.025, maxHalfDur, ((nextTransition.crossfade_ms ?? 40) / 1000) / 2)
              : 0.0;

          // Guarantee fades are very short and strictly outside the first and last spoken words
          const safeFadeIn = computeSafeSegmentFadeIn(words, seg, {
            desiredFadeInSec,
            actualSpeechStartSec: segmentSpeechStartSecs?.[idx] ?? null,
          });
          const safeFadeOut = computeSafeSegmentFadeOut(words, seg, {
            desiredFadeOutSec,
            actualSpeechEndSec: segmentSpeechEndSecs?.[idx] ?? null,
          });

          const fadeInCurve =
            prevTransition?.mode === "audio_crossfade" ? "qsin" : "hsin";
          const fadeOutCurve =
            isLast || nextTransition?.mode === "audio_crossfade" ? "qsin" : "hsin";
          const fadeInFilter = safeFadeIn.applyFade
            ? `,afade=t=in:st=0:d=${safeFadeIn.fadeInDurSec.toFixed(3)}:curve=${fadeInCurve}`
            : "";
          const fadeOutFilter = safeFadeOut.applyFade
            ? `,afade=t=out:st=${Math.max(safeFadeIn.fadeInDurSec, safeFadeOut.fadeOutStartSec).toFixed(3)}:d=${safeFadeOut.fadeOutDurSec.toFixed(3)}:curve=${fadeOutCurve}`
            : "";
          filterParts.push(
            `[${idx}:a]asetpts=PTS-STARTPTS${fadeInFilter}${fadeOutFilter}[a${idx}]`,
          );
        } else {
          filterParts.push(`[${idx}:a]asetpts=PTS-STARTPTS[a${idx}]`);
        }
        concatInputs.push(`[v${idx}][a${idx}]`);
      } else {
        concatInputs.push(`[v${idx}]`);
      }
    });

    if (hasAudio) {
      filterParts.push(
        `${concatInputs.join("")}concat=n=${segments.length}:v=1:a=1[vcat][acat_raw]`,
        `[acat_raw]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[acat]`,
      );
    } else {
      filterParts.push(
        `${concatInputs.join("")}concat=n=${segments.length}:v=1:a=0[vcat]`,
      );
    }

    if (layoutMode === "fit_blur") {
      filterParts.push(
        `[vcat]split=2[bg][fg]`,
        `[bg]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},boxblur=20:5[blurred]`,
        `[fg]scale=${outW}:${outH}:force_original_aspect_ratio=decrease[sharp]`,
        `[blurred][sharp]overlay=(W-w)/2:(H-h)/2[framed]`,
      );
    } else if (layoutMode === "split_screen") {
      filterParts.push(
        ...buildSplitScreenFilterGraph({
          sourceLabel: "vcat",
          outW,
          outH,
          splitScreenPlan,
          sourceWidth,
          sourceHeight,
        }),
      );
    } else {
      filterParts.push(
        `[vcat]crop=w='min(iw,ih*${aspectExpr})':h='min(ih,iw/(${aspectExpr}))':x='${cropXExpr}':y='${cropYExpr}',scale=${outW}:${outH}:flags=lanczos[framed]`,
      );
    }

    if (hasLogoOverlay && logoOverlay) {
      const logoWidthPx = Math.max(48, Math.round(outW * logoOverlay.scale));
      const marginPx = Math.max(24, Math.round(outW * 0.04));
      const coords = computeLogoOverlayCoords(logoOverlay.position, marginPx);
      const logoInputIdx = segments.length;
      filterParts.push(
        `[${logoInputIdx}:v]scale=${logoWidthPx}:-1,format=rgba,colorchannelmixer=aa=${logoOverlay.opacity.toFixed(2)}[logo]`,
        `[framed][logo]overlay=${coords.x}:${coords.y}[withlogo]`,
        `[withlogo]${assFilter}[vout]`,
      );
    } else {
      filterParts.push(`[framed]${assFilter}[vout]`);
    }

    args.push(
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[vout]",
    );
    if (hasAudio) {
      args.push("-map", "[acat]");
    }
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    resolution === "4k" ? "20" : "21",
    "-pix_fmt",
    "yuv420p",
  );
  if (hasAudio) {
    args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2");
  }
  args.push(
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    outputPath,
  );

  return args;
}

export const RENDER_CAPTION_TIMING_OFFSET_SEC = -0.08;

export interface BuildRenderCaptionsOptions {
  words: WordToken[];
  segments: ClipSegment[];
  brandKit: BrandKit;
  captionPreset: string;
  playResX: number;
  playResY: number;
  timingOffsetSec?: number;
  splitScreenShots?: SplitScreenShotPlan[];
}

/**
 * Generates ASS and SRT captions together in the worker AFTER audio-aware
 * segment boundaries are finalized, using the exact same segments, user-edited
 * transcript words, wordsPerLine, and timing offset so ASS, SRT, and audio agree.
 */
export function buildRenderCaptions(opts: BuildRenderCaptionsOptions): {
  ass: string;
  srt: string;
} {
  const startSec = opts.segments[0]!.start_sec;
  const endSec = opts.segments[opts.segments.length - 1]!.end_sec;
  const timingOffsetSec = opts.timingOffsetSec ?? RENDER_CAPTION_TIMING_OFFSET_SEC;

  const ass = generateAssCaptions({
    words: opts.words,
    clipStartSec: startSec,
    clipEndSec: endSec,
    segments: opts.segments,
    brandKit: opts.brandKit,
    captionPreset: opts.captionPreset,
    playResX: opts.playResX,
    playResY: opts.playResY,
    timingOffsetSec,
    splitScreenShots: opts.splitScreenShots,
  });

  const srt = generateSrtCaptions({
    words: opts.words,
    clipStartSec: startSec,
    clipEndSec: endSec,
    segments: opts.segments,
    wordsPerLine: opts.brandKit.wordsPerLine,
    timingOffsetSec,
  });

  return { ass, srt };
}

export interface ProcessRenderJobOptions {
  isFinalAttempt?: boolean;
  attemptNumber?: number;
  maxAttempts?: number;
}

function isRetryableRenderError(err: unknown): boolean {
  if (err instanceof UnrecoverableError) return false;
  if (isTransientFirestoreError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return isInternalNetworkError(msg);
}

export async function processRenderJob(
  payload: RenderJobPayload,
  options?: ProcessRenderJobOptions,
): Promise<void> {
  const { projectId, clipId } = payload;
  const isFinalAttempt = options?.isFinalAttempt ?? true;
  const workDir = path.join(os.tmpdir(), "jobs", `render-${clipId}`);

  try {
    const [clipSnap, projectSnap] = await withFirestoreRetry(
      () =>
        Promise.all([
          db.collection(COLLECTIONS.clips).doc(clipId).get(),
          db.collection(COLLECTIONS.projects).doc(projectId).get(),
        ]),
      { label: `render:load:${clipId}` },
    );
    if (!clipSnap.exists || !projectSnap.exists) {
      throw new UnrecoverableError(
        `Clip ${clipId} not found for project ${projectId}`,
      );
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const pData = projectSnap.data() as Record<string, unknown>;
    if (String(cData.project_id ?? "") !== projectId) {
      throw new UnrecoverableError(
        `Clip ${clipId} does not belong to project ${projectId}`,
      );
    }

    const userId = String(pData.user_id ?? "");
    const teamId = typeof pData.team_id === "string" && pData.team_id ? pData.team_id : null;

    const [userSnap, teamSnap, transcriptSnap, timelineBlob] = await Promise.all([
      withFirestoreRetry(() => db.collection(COLLECTIONS.users).doc(userId).get(), {
        label: `render:user:${clipId}`,
      }),
      teamId
        ? withFirestoreRetry(
            () => db.collection(COLLECTIONS.teams).doc(teamId).get(),
            { label: `render:team:${clipId}` },
          )
        : Promise.resolve(null),
      withFirestoreRetry(
        () => db.collection(COLLECTIONS.transcripts).doc(projectId).get(),
        { label: `render:transcript:${clipId}` },
      ),
      payload.timelineClip
        ? Promise.resolve(null)
        : getJsonFromS3<EditTimeline>(pData.edit_timeline_r2_key as string | undefined),
    ]);

    const uData = (userSnap.data() ?? {}) as Record<string, unknown>;
    const tData = (teamSnap?.data() ?? {}) as Record<string, unknown>;
    const teamOwnerSnap =
      teamId && typeof tData.owner_user_id === "string" && tData.owner_user_id
        ? await withFirestoreRetry(
            () =>
              db
                .collection(COLLECTIONS.users)
                .doc(tData.owner_user_id as string)
                .get(),
            { label: `render:teamOwner:${clipId}` },
          )
        : null;
    const billingOwner = (teamOwnerSnap?.data() ?? uData) as Record<string, unknown>;
    const billingOwnerId = teamOwnerSnap?.id ?? userSnap.id;

    const wordsKey = transcriptSnap.data()?.words_r2_key as string | undefined;
    const transcriptBlob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey);

    const row = {
      clip_id: clipSnap.id,
      start_sec: String(cData.start_sec ?? "0"),
      end_sec: String(cData.end_sec ?? "0"),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layout_mode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (cData.crop_config as CropConfig | null) ?? null,
      caption_preset: String(cData.caption_preset ?? "karaoke_lime"),
      edit_data: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      source_r2_key: typeof pData.source_r2_key === "string" ? pData.source_r2_key : null,
      width: pData.width !== null && pData.width !== undefined ? Number(pData.width) : null,
      height: pData.height !== null && pData.height !== undefined ? Number(pData.height) : null,
      team_id: teamId,
      timeline_clip:
        timelineBlob?.clips?.find((c) => c.id === clipId) ?? null,
      timeline_duration_ms:
        typeof timelineBlob?.source?.duration_ms === "number"
          ? timelineBlob.source.duration_ms
          : null,
      user_brand_kit: (uData.brand_kit as Partial<BrandKit> | null) ?? null,
      team_brand_kit: (tData.brand_kit as Partial<BrandKit> | null) ?? null,
      billing_plan_tier: String(billingOwner.plan_tier ?? "free"),
      billing_owner_email: String(billingOwner.email ?? ""),
      words: Array.isArray(transcriptBlob?.words) ? transcriptBlob.words : null,
    };

    if (!row.source_r2_key) {
      throw new Error(
        "Original source video expired and was deleted after the free-tier retention period.",
      );
    }

    const billingEntitlement = resolveUserSubscriptionEntitlement(billingOwner);
    if (billingEntitlement.needsDowngrade && billingOwnerId) {
      await withFirestoreRetry(
        () =>
          db.runTransaction(async (tx) => {
            const ownerRef = db.collection(COLLECTIONS.users).doc(billingOwnerId);
            const freshSnap = await tx.get(ownerRef);
            if (!freshSnap.exists) return;
            const fresh = (freshSnap.data() ?? {}) as Record<string, unknown>;
            const recheck = resolveUserSubscriptionEntitlement(fresh);
            if (!recheck.needsDowngrade) return;
            const nextStatus =
              recheck.downgradeReason === "cancelled"
                ? "cancelled"
                : recheck.downgradeReason === "past_due_expired"
                  ? "past_due"
                  : "expired";
            const patch: Record<string, unknown> = {
              plan_tier: "free",
              subscription_status: nextStatus,
              had_paid_plan: true,
            };
            if (!fresh.downgraded_from_paid_at) {
              patch.downgraded_from_paid_at = new Date().toISOString();
            }
            tx.update(ownerRef, patch);
          }),
        { label: `render:downgrade:${clipId}` },
      ).catch(() => {});
    }
    const effectivePlan = billingEntitlement.effectivePlanTier;
    const planCfg = getPlanConfig(effectivePlan);

    // Prefer unified EditTimeline instruction clip when present, then clips.edit_data, then legacy columns
    const timelineClip = payload.timelineClip ?? row.timeline_clip ?? undefined;

    const editData = normalizeClipEditData({
      raw: (timelineClip ?? row.edit_data ?? {}) as Partial<ClipEditData>,
      startSec: Number.parseFloat(row.start_sec),
      endSec: Number.parseFloat(row.end_sec),
      segments: row.segments,
      layoutMode: row.layout_mode,
      xOffsetRatio: row.crop_config?.xOffsetRatio,
      autoTrack: row.crop_config?.autoTrack,
      captionPreset: row.caption_preset,
    });

    const aspectRatio: AspectRatio = payload.aspectRatio ?? editData.output.aspect ?? "9:16";
    if (!canUseAspectRatio(effectivePlan, aspectRatio)) {
      throw new Error(
        `Aspect ratio ${aspectRatio} requires Starter or Pro plan.`,
      );
    }

    const resolution: ExportResolution =
      payload.resolution ??
      editData.output.resolution ??
      planCfg.maxExportResolution;
    if (!canUseExportResolution(effectivePlan, resolution)) {
      throw new Error(
        `${resolution.toUpperCase()} export is not allowed on ${planCfg.label} plan (max ${planCfg.maxExportResolution.toUpperCase()}).`,
      );
    }

    const { width: outW, height: outH } = getResolutionDimensions(
      aspectRatio,
      resolution,
    );

    const rawSegments: ClipSegment[] =
      editData.segments.length > 0
        ? editData.segments.map((s) => ({
            start_sec: Number((s.start_ms / 1000).toFixed(3)),
            end_sec: Number((s.end_ms / 1000).toFixed(3)),
            ...(typeof s.start_word_idx === "number"
              ? { start_word_idx: s.start_word_idx }
              : {}),
            ...(typeof s.end_word_idx === "number"
              ? { end_word_idx: s.end_word_idx }
              : {}),
            ...(s.manual_start === true ? { manual_start: true } : {}),
            ...(s.manual_end === true ? { manual_end: true } : {}),
          }))
        : normalizeClipSegments(
            Number.parseFloat(row.start_sec),
            Number.parseFloat(row.end_sec),
            row.segments,
          );

    const words = Array.isArray(row.words) ? row.words : [];
    const timelineDurationSec = row.timeline_duration_ms
      ? Number(row.timeline_duration_ms) / 1000
      : null;

    const brandKitsAllowed = hasPlanFeature(effectivePlan, "brand_kits");
    const rawKit = row.team_id ? row.team_brand_kit : row.user_brand_kit;
    const brandKit: BrandKit = brandKitsAllowed
      ? { ...DEFAULT_BRAND_KIT, ...(rawKit ?? {}) }
      : { ...DEFAULT_BRAND_KIT };

    const cropBox = editData.reframe.crops[aspectRatio] ?? { x: 0.5, y: 0.5 };
    const xOffsetRatio = Math.min(1, Math.max(0, cropBox.x));
    const yOffsetRatio = Math.min(1, Math.max(0, cropBox.y));

    const exportSignature = computeClipExportSignature({
      segments: rawSegments,
      layout_mode: editData.output.layout_mode,
      aspect: aspectRatio,
      resolution,
      crop: cropBox,
      auto_track: editData.reframe.auto_track,
      moving_subject_track: editData.reframe.moving_subject_track,
      style_id: editData.captions.style_id || row.caption_preset,
      transitions: editData.transitions,
      words,
    });

    // Guard against re-rendering already-finished work on retry: if this exact
    // export signature is already completed and stored in R2, skip FFmpeg.
    if (
      cData.status === "completed" &&
      typeof cData.output_r2_key === "string" &&
      cData.output_r2_key.trim().length > 0 &&
      cData.export_signature === exportSignature
    ) {
      console.log(
        `[worker:render] clip=${clipId} already completed with matching export_signature — skipping re-render`,
      );
      await publishProjectEventBestEffort({
        type: "clip.progress",
        projectId,
        clipId,
        status: "completed",
        percent: 100,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const exportEventId = payload.exportEventId ?? null;
    const uploadedStagedKeys: string[] = [];

    if (await isClipRenderCancelled(clipId, exportEventId)) {
      console.log(
        `[worker:render] clip=${clipId} was cancelled before rendering started — skipping`,
      );
      return;
    }

    await withFirestoreRetry(
      () =>
        db.collection(COLLECTIONS.clips).doc(clipId).update({
          status: "rendering",
          error_message: null,
        }),
      { label: `render:markRendering:${clipId}` },
    );
    await publishProjectEventBestEffort({
      type: "clip.progress",
      projectId,
      clipId,
      status: "rendering",
      percent: 1,
      timestamp: new Date().toISOString(),
    });

    await mkdir(workDir, { recursive: true });
    const sourcePath = path.join(workDir, "source.mp4");
    const assPath = path.join(workDir, "captions.ass");
    const srtPath = path.join(workDir, "captions.srt");
    const outputPath = path.join(workDir, "output.mp4");
    const logoPath = path.join(workDir, "logo.png");

    await downloadObjectToFile(row.source_r2_key, sourcePath);
    const sourceProbe = await runFfprobe(sourcePath);
    const hasAudio = Boolean(sourceProbe.audioCodec);
    const sourceDurationSec =
      sourceProbe.durationSec > 0 ? sourceProbe.durationSec : timelineDurationSec;

    // Resolve any overlapping word timestamps near this clip's segments using
    // the quietest point in source audio (midpoint fallback if no audio).
    const clipWordIndices = new Set<number>();
    for (const seg of rawSegments) {
      for (let i = 1; i < words.length; i += 1) {
        const w = words[i]!;
        if (w.e >= seg.start_sec - 0.5 && w.s <= seg.end_sec + 0.5) {
          clipWordIndices.add(i);
        }
      }
    }
    const resolvedWordsRes = await resolveWordTimestampOverlapsWithAudio(
      words,
      hasAudio ? sourcePath : null,
      { hasAudio, onlyIndices: clipWordIndices },
    );
    const cleanWords = resolvedWordsRes.words;
    if (resolvedWordsRes.overlapCount > 0) {
      console.log(
        `[worker:render] clip=${clipId} resolved ${resolvedWordsRes.overlapCount} word overlap(s) (${resolvedWordsRes.audioResolvedCount} via audio quietest point)`,
      );
    }

    // Resolve every segment's end against real source audio (silencedetect) so early
    // Whisper timestamps never cut off the final spoken word, while pinning end_word_idx
    // so video, audio, captions, and crop tracking share the exact same finalized timings.
    const {
      segments,
      speechStartSecs,
      speechEndSecs,
      diagnostics,
    } = await resolveAudioAwareSegments({
      sourcePath,
      hasAudio,
      words: cleanWords,
      rawSegments,
      sourceDurationSec,
    });

    const configuredFadeOutMs = editData.audio?.fade_out_ms ?? null;
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx]!;
      const d = diagnostics[idx];
      const isLast = idx === segments.length - 1;
      const segDur = Math.max(0, seg.end_sec - seg.start_sec);
      const nextTrans = !isLast
        ? getTransitionSettingForJoin(editData.transitions, idx)
        : null;
      const desiredFadeOutSec = isLast
        ? configuredFadeOutMs && configuredFadeOutMs > 20
          ? Math.min(0.12, configuredFadeOutMs / 1000)
          : 0.06
        : nextTrans?.mode === "audio_crossfade"
          ? Math.min(Math.max(0.01, segDur / 3), ((nextTrans.crossfade_ms ?? 80) / 1000) / 2)
          : 0.0;
      const fade = computeSafeSegmentFadeOut(cleanWords, seg, {
        desiredFadeOutSec,
        actualSpeechEndSec: speechEndSecs[idx] ?? null,
      });
      if (d) {
        console.log(
          `[worker:render] clip=${clipId} cut=${idx + 1}/${segments.length} strategy=${d.strategy} ` +
            `savedEnd=${d.savedEndSec.toFixed(3)} finalEnd=${d.finalRenderEndSec.toFixed(3)} ` +
            `lastWord=${d.lastWord ?? "-"}@${d.lastWordEndSec?.toFixed(3) ?? "-"} ` +
            `audioEnd=${d.audioSpeechEndSec?.toFixed(3) ?? "-"} ` +
            `nextWord=${d.nextWord ?? "-"}@${d.nextWordStartSec?.toFixed(3) ?? "-"} ` +
            `fadeOut=${fade.applyFade ? `${fade.fadeOutStartSec.toFixed(3)}s/${fade.fadeOutDurSec.toFixed(3)}s` : "none"}`,
        );
      }
    }

    const startSec = segments[0]!.start_sec;
    const endSec = segments[segments.length - 1]!.end_sec;
    const totalDurationSec = Math.max(
      0.5,
      Number(getSegmentsTotalDuration(segments).toFixed(3)),
    );

    let hasLogoOverlay = false;
    const activeOverlay =
      brandKitsAllowed && editData.overlays[0]?.r2_key
        ? editData.overlays[0]
        : brandKitsAllowed && brandKit.logoR2Key
          ? {
              type: "logo" as const,
              r2_key: brandKit.logoR2Key,
              position: brandKit.logoPosition ?? "top_right",
              scale: brandKit.logoScale ?? 0.14,
              opacity: brandKit.logoOpacity ?? 0.9,
            }
          : null;

    if (activeOverlay) {
      try {
        await downloadObjectToFile(activeOverlay.r2_key, logoPath);
        hasLogoOverlay = true;
      } catch (logoErr) {
        console.warn(
          `[worker:render] Failed to download brand kit logo, continuing without overlay:`,
          logoErr instanceof Error ? logoErr.message : String(logoErr),
        );
      }
    }

    const sourceWidth =
      sourceProbe.width > 0 ? sourceProbe.width : row.width ?? 1920;
    const sourceHeight =
      sourceProbe.height > 0 ? sourceProbe.height : row.height ?? 1080;

    let activeSplitScreenPlan: SplitScreenPlan | null = null;
    if (
      editData.output.layout_mode === "split_screen" &&
      process.env.DISABLE_SMART_SPLIT_SCREEN !== "true"
    ) {
      if (
        isSplitScreenPlanFresh(
          editData.reframe.split_screen_plan,
          aspectRatio,
          segments,
        )
      ) {
        activeSplitScreenPlan = editData.reframe.split_screen_plan;
      } else {
        try {
          const splitStartedAt = Date.now();
          activeSplitScreenPlan = await computeSplitScreenPlanForClip({
            videoPath: sourcePath,
            sourceWidth,
            sourceHeight,
            aspectRatio,
            segments,
            fps: 2,
            holdSec: 1.5,
          });
          console.log(
            `[worker:render] clip=${clipId} computed split_screen_plan shots=${activeSplitScreenPlan.shots.length} in ${Date.now() - splitStartedAt}ms`,
          );
          const clipRef = db.collection(COLLECTIONS.clips).doc(clipId);
          await withFirestoreRetry(
            () =>
              db.runTransaction(async (tx) => {
                const latest = await tx.get(clipRef);
                if (!latest.exists) return;
                const latestData = latest.data() as Record<string, unknown>;
                const latestEdit =
                  (latestData.edit_data as Partial<ClipEditData> | null) ?? {};
                const latestReframe = latestEdit.reframe ?? editData.reframe;
                tx.update(clipRef, {
                  edit_data: {
                    ...latestEdit,
                    reframe: {
                      ...latestReframe,
                      split_screen_plan: activeSplitScreenPlan,
                    },
                  },
                });
              }),
            { label: `render:saveSplitScreen:${clipId}` },
          );
        } catch (splitErr) {
          console.warn(
            `[worker:render] Smart Split Screen detection failed for clip ${clipId}, falling back to Fit + Blur:`,
            splitErr instanceof Error ? splitErr.message : String(splitErr),
          );
          activeSplitScreenPlan = {
            version: 1,
            aspect_ratio: aspectRatio,
            source_width: sourceWidth,
            source_height: sourceHeight,
            duration_sec: totalDurationSec,
            segments_key: "",
            shots: [
              {
                start_sec: 0,
                end_sec: totalDurationSec,
                layout: "fit_blur",
                caption_placement: "bottom",
                reason: "detection_failed",
              },
            ],
            computed_at: new Date().toISOString(),
          };
        }
      }
    }

    const { ass: finalAss, srt: finalSrt } = buildRenderCaptions({
      words: cleanWords,
      segments,
      brandKit,
      captionPreset: editData.captions.style_id || row.caption_preset,
      playResX: outW,
      playResY: outH,
      splitScreenShots: activeSplitScreenPlan?.shots,
    });

    await Promise.all([
      writeFile(assPath, finalAss, "utf8"),
      writeFile(srtPath, finalSrt, "utf8"),
    ]);

    const resolvedFontsDir = [
      process.env.FONTS_DIR?.trim(),
      path.resolve(process.cwd(), "fonts"),
      path.resolve(process.cwd(), "apps/worker/fonts"),
      "/app/fonts",
    ].find((dir): dir is string => Boolean(dir && existsSync(dir)));
    if (!resolvedFontsDir) {
      throw new Error(
        "Bundled caption fonts directory not found. Set FONTS_DIR or bundle apps/worker/fonts before rendering.",
      );
    }
    const activeStyleId = editData.captions.style_id || row.caption_preset;
    const matchedCustom = brandKit.customStyles?.find(
      (s) => s.id === activeStyleId,
    );
    const matchedPreset =
      activeStyleId in CAPTION_PRESETS
        ? CAPTION_PRESETS[activeStyleId as CaptionPresetId]
        : CAPTION_PRESETS.karaoke_lime;
    const requiredFontFamily =
      matchedCustom?.fontName || matchedPreset.fontName || brandKit.fontName;
    const bundledSpec = BUNDLED_CAPTION_FONTS.find(
      (f) => f.family.toLowerCase() === requiredFontFamily.trim().toLowerCase(),
    );
    if (bundledSpec) {
      const expectedFontFile = path.join(resolvedFontsDir, bundledSpec.fileName);
      if (!existsSync(expectedFontFile)) {
        throw new Error(
          `Required caption font "${bundledSpec.family}" (${bundledSpec.fileName}) is missing from ${resolvedFontsDir}. Refusing to render with a fallback font.`,
        );
      }
    }
    const fontsDir = resolvedFontsDir;

    const targetAspectNumeric =
      aspectRatio === "1:1" ? 1 : aspectRatio === "16:9" ? 16 / 9 : 9 / 16;

    let cropXExpr = `(iw-ow)*${xOffsetRatio.toFixed(4)}`;
    let cropYExpr = `(ih-oh)*${yOffsetRatio.toFixed(4)}`;
    let renderedReframeKeyframes: ReframeKeyframe[] = [];

    if (editData.output.layout_mode === "crop_9_16") {
      if (editData.reframe.moving_subject_track) {
        if (!hasPlanFeature(effectivePlan, "moving_subject_tracking")) {
          throw new Error(
            "Moving-subject tracking requires the Pro plan.",
          );
        }
        try {
          const movingFrames = await trackMovingSubjectInVideo({
            videoPath: sourcePath,
            sourceWidth,
            sourceHeight,
            aspectRatio,
            segments,
            fps: 6,
            rebaseToZero: true,
          });
          if (movingFrames.length > 0) {
            const sampledX = sampleKeyframesForExpr(
              movingFrames.map((f) => ({ t: f.t_ms / 1000, v: f.x, y: f.y })),
              (k) => k.v,
              120,
            );
            renderedReframeKeyframes = sampledX.map((k) => ({
              t_ms: Math.round(k.t * 1000),
              x: k.v,
              y: k.y,
            }));
            cropXExpr = buildDynamicCropAxisExpr(
              movingFrames.map((f) => ({ t: f.t_ms / 1000, v: f.x })),
              "x",
              xOffsetRatio,
            );
            cropYExpr = buildDynamicCropAxisExpr(
              movingFrames.map((f) => ({ t: f.t_ms / 1000, v: f.y })),
              "y",
              yOffsetRatio,
            );
          }
        } catch (trackErr) {
          console.warn(
            `[worker:render] Moving-subject tracking fallback for clip ${clipId}:`,
            trackErr instanceof Error ? trackErr.message : String(trackErr),
          );
        }
      } else if (editData.reframe.auto_track) {
        if (sourceWidth / Math.max(1, sourceHeight) > targetAspectNumeric + 0.05) {
          try {
            const keyframes: CropKeyframe[] = await trackSpeakerInVideo({
              videoPath: sourcePath,
              sourceWidth,
              sourceHeight,
              aspectRatio,
              segments,
              fps: 4,
              rebaseToZero: true,
            });
            renderedReframeKeyframes = sampleKeyframesForExpr(
              keyframes,
              (k) => k.x,
              120,
            ).map((k) => ({
              t_ms: Math.round(k.t * 1000),
              x: k.x,
              y: yOffsetRatio,
            }));
            cropXExpr = buildDynamicCropXExpr(keyframes, xOffsetRatio);
          } catch (trackErr) {
            console.warn(
              `[worker:render] Dynamic speaker tracking fallback to static crop for clip ${clipId}:`,
              trackErr instanceof Error ? trackErr.message : String(trackErr),
            );
          }
        }
      }
    }

    const args = buildRenderFfmpegArgs({
      sourcePath,
      outputPath,
      assPath,
      fontsDir,
      logoPath: hasLogoOverlay ? logoPath : null,
      logoOverlay: hasLogoOverlay && activeOverlay ? activeOverlay : null,
      segments,
      words,
      hasAudio,
      layoutMode: editData.output.layout_mode,
      aspectRatio,
      resolution,
      outW,
      outH,
      cropXExpr,
      cropYExpr,
      fadeOutMs: editData.audio?.fade_out_ms ?? null,
      transitions: editData.transitions,
      segmentSpeechStartSecs: speechStartSecs,
      segmentSpeechEndSecs: speechEndSecs,
      splitScreenPlan: activeSplitScreenPlan,
      sourceWidth,
      sourceHeight,
    });

    const totalUs = totalDurationSec * 1_000_000;
    let lastEmitAt = 0;

    if (await isClipRenderCancelled(clipId, exportEventId)) {
      throw new FfmpegCancelledError("Export cancelled before FFmpeg started");
    }

    const ffmpegAbort = new AbortController();
    const cancelPoll = setInterval(() => {
      void isClipRenderCancelled(clipId, exportEventId).then((cancelled) => {
        if (cancelled && !ffmpegAbort.signal.aborted) {
          ffmpegAbort.abort();
        }
      });
    }, 750);

    try {
      await runFfmpeg({
        args,
        timeoutMs: resolution === "4k" ? 12 * 60 * 1000 : 6 * 60 * 1000,
        signal: ffmpegAbort.signal,
        onProgressUs: (outTimeUs) => {
          const now = Date.now();
          if (now - lastEmitAt < 500) return;
          lastEmitAt = now;
          const percent = Math.min(
            98,
            Math.max(1, Math.round((outTimeUs / totalUs) * 100)),
          );
          void publishProjectEventBestEffort({
            type: "clip.progress",
            projectId,
            clipId,
            status: "rendering",
            percent,
            timestamp: new Date().toISOString(),
          });
        },
      });
    } finally {
      clearInterval(cancelPoll);
    }

    if (await isClipRenderCancelled(clipId, exportEventId)) {
      throw new FfmpegCancelledError("Export cancelled before upload");
    }

    // Stage uploads under a unique suffix so cancelling during/after upload
    // never overwrites an existing completed export file in R2.
    const renderSuffix = exportEventId
      ? exportEventId.slice(0, 12)
      : String(Date.now());
    const outputKey = `outputs/${projectId}/${clipId}-${renderSuffix}.mp4`;
    const srtKey = `outputs/${projectId}/${clipId}-${renderSuffix}.srt`;
    uploadedStagedKeys.push(outputKey, srtKey);

    await Promise.all([
      uploadFileToS3(outputKey, outputPath, "video/mp4"),
      uploadFileToS3(srtKey, srtPath, "application/x-subrip"),
    ]);

    if (await isClipRenderCancelled(clipId, exportEventId)) {
      await deleteObjectsFromS3([outputKey, srtKey]).catch(() => {});
      console.log(
        `[worker:render] clip=${clipId} cancelled during upload — deleted staged R2 files`,
      );
      return;
    }

    const clipRef = db.collection(COLLECTIONS.clips).doc(clipId);
    const committed = await withFirestoreRetry(
      () =>
        db.runTransaction(async (tx) => {
          const latest = await tx.get(clipRef);
          if (!latest.exists) return false;
          const latestData = latest.data() as Record<string, unknown>;
          const latestStatus = String(latestData.status ?? "");
          const latestActiveId =
            typeof latestData.active_render_id === "string"
              ? latestData.active_render_id
              : null;
          if (
            (latestStatus !== "rendering" && latestStatus !== "queued") ||
            (exportEventId && latestActiveId && latestActiveId !== exportEventId)
          ) {
            return false;
          }
          const latestEdit =
            (latestData.edit_data as Partial<ClipEditData> | null) ?? {};
          const latestReframe = latestEdit.reframe ?? editData.reframe;
          tx.update(clipRef, {
            status: "completed",
            active_render_id: null,
            render_cancelled_at: null,
            error_message: null,
            output_r2_key: outputKey,
            srt_r2_key: srtKey,
            export_signature: exportSignature,
            edited_since_export: false,
            edit_data: {
              ...latestEdit,
              reframe: {
                ...latestReframe,
                keyframes: renderedReframeKeyframes,
              },
            },
          });
          return true;
        }),
      { label: `render:complete:${clipId}` },
    );

    if (!committed) {
      await deleteObjectsFromS3([outputKey, srtKey]).catch(() => {});
      console.log(
        `[worker:render] clip=${clipId} cancelled right before commit — deleted staged R2 files and preserved prior export`,
      );
      return;
    }

    await publishProjectEventBestEffort({
      type: "clip.progress",
      projectId,
      clipId,
      status: "completed",
      percent: 100,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof FfmpegCancelledError) {
      console.log(
        `[worker:render] clip=${clipId} cancelled cleanly — freeing worker`,
      );
      return;
    }
    const rawMessage = err instanceof Error ? err.message : String(err);
    const retryable = isRetryableRenderError(err);
    const willRetry = retryable && !isFinalAttempt;
    console.error(
      `[worker:render] clip=${clipId} failed (attempt=${options?.attemptNumber ?? 1}/${options?.maxAttempts ?? 1}, retryable=${retryable}, willRetry=${willRetry}):`,
      err instanceof Error ? err.stack || err.message : String(err),
    );

    if (!willRetry) {
      const userMessage = formatUserFriendlyError(rawMessage, {
        context: "export",
      }).slice(0, 500);
      await withFirestoreRetry(
        () =>
          db
            .collection(COLLECTIONS.clips)
            .doc(clipId)
            .update({ status: "failed", error_message: userMessage }),
        { label: `render:markFailed:${clipId}`, maxAttempts: 3 },
      ).catch(() => {});
      await publishProjectEventBestEffort({
        type: "clip.progress",
        projectId,
        clipId,
        status: "failed",
        percent: 0,
        errorMessage: userMessage,
        timestamp: new Date().toISOString(),
      });
    }

    if (!retryable && !(err instanceof UnrecoverableError)) {
      throw new UnrecoverableError(rawMessage);
    }
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
