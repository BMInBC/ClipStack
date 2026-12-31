"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Icon } from "@iconify/react";
import {
  type AspectRatio,
  type BrandKit,
  buildClipReviewContext,
  canUseAspectRatio,
  canUseExportResolution,
  CAPTION_PRESETS,
  type CaptionPresetId,
  CLIP_TITLE_MAX_CHARS,
  type ClipEditData,
  type ClipSegment,
  type ClipStatus,
  type ClipTitleStyle,
  computeClipExportSignature,
  computeFittedCaptionFontSize,
  computeRestorePauseBounds,
  computeSentenceExpansionBounds,
  type CropKeyframe,
  type CutTransitionSetting,
  DEFAULT_AUDIO_CROSSFADE_MS,
  DEFAULT_BRAND_KIT,
  evaluateSegmentTransition,
  evaluateWholeClipContextReview,
  expandToCompleteSentenceBounds,
  type ExportResolution,
  findShotAtClipTime,
  cleanClipSilencesAndFillers,
  findTranscriptMatches,
  formatCaptionWordText,
  formatUploadMb,
  formatUserFriendlyError,
  getCreditsConfig,
  getClipTitleCandidates,
  getPlanConfig,
  getSegmentsTotalDuration,
  getTransitionSettingForJoin,
  hasModifiedClipBoundaries,
  hasPlanFeature,
  inspectTranscriptTiming,
  interpolateTrackX,
  isClipPatchRenderAffecting,
  isFillerWord,
  isSplitScreenPlanFresh,
  type LayoutMode,
  mergeWordRange,
  normalizeClipSegments,
  normalizeCutTransitions,
  PLATFORM_CONFIGS,
  type PlanDefinition,
  type PlanTier,
  type ProcessingTimeEstimate,
  type ProjectStatus,
  renameWordToken,
  resolveAudibleSegmentEndSec,
  RIGHTS_CONFIRMATION_TEXT,
  RIGHTS_CONFIRMATION_VERSION,
  setWordRangeHidden,
  snapManualBoundaryEdit,
  type SplitScreenCaptionPlacement,
  splitWordToken,
  TARGET_PLATFORMS,
  type TargetPlatform,
  type TeamRole,
  type TranscriptEditOp,
  type TranscriptTimingGranularity,
  type TransitionMode,
  type UploadEtaState,
  validateManualClipTitle,
  type WordToken,
} from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import {
  ClipGridShowcase,
  type ClipsViewMode,
} from "@/components/ClipShowcaseViews";
import { StudioNav } from "@/components/StudioNav";
import {
  CaptionStylePicker,
  type CaptionStyleUsageStat,
} from "@/components/CaptionStylePicker";
import { ClipDownloadFeedbackCard } from "@/components/ClipDownloadFeedbackCard";
import { FeedbackModal } from "@/components/FeedbackModal";
import { SplitScreenPreviewCanvas } from "@/components/SplitScreenPreviewCanvas";
import {
  beginActiveUpload,
  confirmCancelActiveUpload,
  DURING_UPLOAD_MOBILE_NOTICE,
  DURING_UPLOAD_NOTICE,
  UPLOAD_COMPLETE_QUEUED_NOTICE,
} from "@/lib/active-upload-guard";
import {
  computePreviewCaptionStyle,
  getNextVideoRetryDecision,
  isClipExportStale,
  resolveDefaultPlayerMode,
  shouldPreserveStableMediaUrl,
} from "@/lib/studio-player";
import { formatBytes, formatTimecode } from "@/lib/format";
import {
  clearPersistedUploadMeta,
  makeUploadFileKey,
  type PersistedUploadMeta,
  readPersistedUploadMetas,
  type ResumableUploadSession,
  runMultipartUpload,
  savePersistedUploadMeta,
  validateResumeFileMatch,
} from "@/lib/multipart-upload";

const CAPTION_PREVIEW_LEAD_SEC = 0.12;

const PLATFORM_UI_META: Record<
  TargetPlatform,
  {
    icon: string;
    pillClass: string;
    activeTabClass: string;
    scoreDotClass: string;
  }
> = {
  youtube_shorts: {
    icon: "solar:play-stream-bold",
    pillClass: "border-red-200 bg-red-50 text-red-700",
    activeTabClass: "bg-red-600 text-white border-red-600",
    scoreDotClass: "bg-red-500",
  },
  tiktok: {
    icon: "solar:music-note-bold",
    pillClass: "border-[#111111]/20 bg-[#111111] text-white",
    activeTabClass: "bg-[#111111] text-white border-[#111111]",
    scoreDotClass: "bg-[#111111]",
  },
  instagram_reels: {
    icon: "solar:camera-minimalistic-bold",
    pillClass: "border-pink-200 bg-pink-50 text-pink-700",
    activeTabClass: "bg-pink-600 text-white border-pink-600",
    scoreDotClass: "bg-pink-500",
  },
};

interface ProjectDetail {
  id: string;
  title: string;
  lens: string;
  custom_prompt: string | null;
  status: ProjectStatus;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  error_message: string | null;
  face_track?: CropKeyframe[];
  media_purged_at?: string | null;
  proxy_url: string | null;
  progress_percent?: number | null;
  progress_label?: string | null;
  upload_file_name?: string | null;
  upload_file_size?: number | null;
  upload_file_last_modified?: number | null;
  upload_part_size?: number | null;
  upload_uploaded_parts?: number | null;
  upload_total_parts?: number | null;
  upload_uploaded_bytes?: number | null;
  upload_session_expired?: boolean;
  has_rights_confirmation?: boolean;
  pipeline_run_id?: string | null;
  queue_state?: "active" | "waiting" | "delayed" | "none";
  eta?: ProcessingTimeEstimate | null;
  stage_started_at?: string | null;
  updated_at?: string | null;
}

interface ClipItem {
  id: string;
  project_id: string;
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
  packaging_locked?: boolean;
  status: ClipStatus;
  error_message?: string | null;
  export_signature?: string | null;
  edited_since_export?: boolean;
  field_versions?: Record<string, number>;
  output_url: string | null;
  preview_url: string | null;
  srt_url: string | null;
}

interface StudioAccessInfo {
  role: TeamRole;
  effectivePlanTier: PlanTier;
  planConfig: PlanDefinition;
}

interface ClipPatch {
  title?: string;
  title_option_style?: ClipTitleStyle;
  restore_ai_title?: boolean;
  regenerate_title_options?: boolean;
  start_sec?: number;
  end_sec?: number;
  start_ms?: number;
  end_ms?: number;
  segment_index?: number;
  segments?: ClipSegment[];
  layout_mode?: LayoutMode;
  aspect_ratio?: AspectRatio;
  resolution?: ExportResolution;
  moving_subject_track?: boolean;
  crop_by_aspect?: Partial<Record<AspectRatio, { x: number; y: number }>>;
  crop_config?: { xOffsetRatio: number; autoTrack?: boolean };
  caption_preset?: string;
  style_id?: string;
  reset_boundaries?: boolean;
  transitions?: CutTransitionSetting[];
}

function applyOptimisticClipPatch(clip: ClipItem, patch: ClipPatch): ClipItem {
  let startSec = clip.start_sec;
  let endSec = clip.end_sec;
  let segments = normalizeClipSegments(startSec, endSec, clip.segments).map(
    (s) => ({ ...s }),
  );

  if (patch.reset_boundaries && clip.edit_data?.original_segments?.length) {
    segments = clip.edit_data.original_segments.map((s) => ({
      start_sec: Number((s.start_ms / 1000).toFixed(3)),
      end_sec: Number((s.end_ms / 1000).toFixed(3)),
    }));
    startSec = Math.min(...segments.map((s) => s.start_sec));
    endSec = Math.max(...segments.map((s) => s.end_sec));
  } else if (patch.segments) {
    segments = patch.segments.map((s) => ({ ...s }));
    startSec = patch.start_sec ?? Math.min(...segments.map((s) => s.start_sec));
    endSec = patch.end_sec ?? Math.max(...segments.map((s) => s.end_sec));
  } else if (patch.start_sec !== undefined || patch.end_sec !== undefined) {
    startSec = patch.start_sec ?? startSec;
    endSec = patch.end_sec ?? endSec;
    if (endSec > startSec) {
      segments = [{ start_sec: startSec, end_sec: endSec }];
    }
  } else if (patch.start_ms !== undefined || patch.end_ms !== undefined) {
    const idx = Math.min(
      Math.max(0, patch.segment_index ?? 0),
      segments.length - 1,
    );
    const target = segments[idx];
    if (target) {
      const s = (patch.start_ms ?? Math.round(target.start_sec * 1000)) / 1000;
      const e = (patch.end_ms ?? Math.round(target.end_sec * 1000)) / 1000;
      if (e > s) {
        segments[idx] = {
          start_sec: Number(s.toFixed(3)),
          end_sec: Number(e.toFixed(3)),
        };
        startSec = Math.min(...segments.map((x) => x.start_sec));
        endSec = Math.max(...segments.map((x) => x.end_sec));
      }
    }
  }

  const layoutMode = patch.layout_mode ?? clip.layout_mode;
  const edit = clip.edit_data;
  const nextAspect: AspectRatio = patch.aspect_ratio ?? edit?.output.aspect ?? "9:16";
  const crops = edit ? { ...edit.reframe.crops } : null;
  if (crops) {
    if (patch.crop_by_aspect) {
      for (const ar of ["9:16", "1:1", "16:9"] as const) {
        const box = patch.crop_by_aspect[ar];
        if (box) {
          crops[ar] = { ...crops[ar], x: box.x, y: box.y };
        }
      }
    }
    if (patch.crop_config?.xOffsetRatio !== undefined) {
      crops[nextAspect] = {
        ...crops[nextAspect],
        x: patch.crop_config.xOffsetRatio,
      };
    }
  }

  const nextAutoTrack =
    patch.crop_config?.autoTrack ??
    edit?.reframe.auto_track ??
    clip.crop_config.autoTrack ??
    true;
  const nextMovingTrack =
    patch.moving_subject_track ?? edit?.reframe.moving_subject_track ?? false;
  const nextXOffset =
    crops && crops[nextAspect]
      ? crops[nextAspect].x
      : (patch.crop_config?.xOffsetRatio ??
        clip.crop_config.xOffsetRatio ??
        0.5);
  const nextCaptionPreset =
    patch.style_id ?? patch.caption_preset ?? clip.caption_preset;

  const nextEdit: ClipEditData | undefined = edit
    ? {
        ...edit,
        source_range: {
          start_ms: Math.round(startSec * 1000),
          end_ms: Math.round(endSec * 1000),
        },
        segments: segments.map((s) => ({
          start_ms: Math.round(s.start_sec * 1000),
          end_ms: Math.round(s.end_sec * 1000),
        })),
        output: {
          ...edit.output,
          aspect: nextAspect,
          ...(patch.resolution ? { resolution: patch.resolution } : {}),
          layout_mode: layoutMode,
        },
        reframe: {
          ...edit.reframe,
          crops: crops ?? edit.reframe.crops,
          auto_track: nextMovingTrack ? false : nextAutoTrack,
          moving_subject_track: nextMovingTrack,
        },
        captions: {
          ...edit.captions,
          style_id: nextCaptionPreset,
        },
        ...(patch.title !== undefined
          ? patch.title_option_style && edit.title_options
            ? {
                title_options: {
                  ...edit.title_options,
                  selected_style: patch.title_option_style,
                },
                title_edited: false,
              }
            : { title_edited: true }
          : {}),
        transitions: normalizeCutTransitions(
          patch.transitions ?? edit.transitions,
          segments.length,
        ),
      }
    : edit;

  const renderAffectingEdit = isClipPatchRenderAffecting(patch);
  const nextEditedSinceExport =
    clip.edited_since_export === true ||
    (Boolean(clip.output_url) && renderAffectingEdit);

  return {
    ...clip,
    title: patch.title ?? clip.title,
    start_sec: startSec,
    end_sec: endSec,
    segments,
    layout_mode: layoutMode,
    crop_config: {
      xOffsetRatio: nextXOffset,
      autoTrack: nextMovingTrack ? false : nextAutoTrack,
    },
    caption_preset: nextCaptionPreset,
    edit_data: nextEdit,
    ...(clip.output_url ? { edited_since_export: nextEditedSinceExport } : {}),
  };
}

const PIPELINE_STAGES: Array<{
  key: ProjectStatus;
  label: string;
  defaultHint: string;
  icon: string;
}> = [
  {
    key: "ingesting",
    label: "Ingesting",
    defaultHint: "Preparing proxy & audio...",
    icon: "solar:video-frame-linear",
  },
  {
    key: "transcribing",
    label: "Transcribing",
    defaultHint: "Running Whisper speech-to-text...",
    icon: "solar:soundwave-linear",
  },
  {
    key: "analyzing",
    label: "Finding Clips",
    defaultHint: "Detecting hooks & clean cuts...",
    icon: "solar:magic-stick-3-linear",
  },
  {
    key: "ready",
    label: "Ready",
    defaultHint: "Clips ready to edit",
    icon: "solar:check-circle-linear",
  },
];

export default function ProjectStudioPage() {
  const params = useParams<{ id: string }>();
  const projectId = params.id;
  const primaryVideoRef = useRef<HTMLVideoElement | null>(null);
  const standbyVideoRef = useRef<HTMLVideoElement | null>(null);
  const renderedVideoRef = useRef<HTMLVideoElement | null>(null);
  const blurBackdropVideoRef = useRef<HTMLVideoElement | null>(null);
  const [isBuffering, setIsBuffering] = useState(false);
  const [videoRetryAttempt, setVideoRetryAttempt] = useState(0);
  const [videoReloadNonce, setVideoReloadNonce] = useState(0);
  const activeDeckRef = useRef<0 | 1>(0);
  const [activeDeck, setActiveDeck] = useState<0 | 1>(0);
  const [primaryReady, setPrimaryReady] = useState(false);
  const standbyTargetRef = useRef<number | null>(null);
  const pendingSeekRef = useRef<{ time: number; autoPlay: boolean } | null>(
    null,
  );
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [words, setWords] = useState<WordToken[]>([]);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [brandKit, setBrandKit] = useState<BrandKit>(DEFAULT_BRAND_KIT);
  const [studioAccess, setStudioAccess] = useState<StudioAccessInfo | null>(null);
  const [dragHandleMode, setDragHandleMode] = useState<"start" | "end" | null>(
    null,
  );
  const [packagingBusyClipId, setPackagingBusyClipId] = useState<string | null>(
    null,
  );
  const [packagingPlatformByClip, setPackagingPlatformByClip] = useState<
    Record<string, TargetPlatform>
  >({});
  const [copiedPackagingKey, setCopiedPackagingKey] = useState<string | null>(
    null,
  );
  const [platformFilter, setPlatformFilter] = useState<"all" | TargetPlatform>(
    "all",
  );
  const [clipActionError, setClipActionError] = useState<
    Record<string, string>
  >({});
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [stageProgress, setStageProgress] = useState<
    Record<string, { percent: number; label?: string; real?: number }>
  >({});
  const [lastProgressSignalAt, setLastProgressSignalAt] = useState(() =>
    Date.now(),
  );
  const [stuckClock, setStuckClock] = useState(() => Date.now());
  const lastProgressSignalKeyRef = useRef("");
  const activeRunIdRef = useRef<string | null>(null);
  const prevProjectStatusRef = useRef<ProjectStatus | null>(null);
  const fullLoadInFlightRef = useRef<boolean>(false);
  const statusPollInFlightRef = useRef<boolean>(false);
  const stageEnteredAtRef = useRef<number>(Date.now());
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const resumeFileInputRef = useRef<HTMLInputElement | null>(null);
  const resumeModeRef = useRef<"resume" | "restart">("resume");
  const [resumingUpload, setResumingUpload] = useState(false);
  const [resumeUploadPercent, setResumeUploadPercent] = useState(0);
  const [resumeUploadBytesSent, setResumeUploadBytesSent] = useState(0);
  const [resumeUploadTotalBytes, setResumeUploadTotalBytes] = useState(0);
  const [resumeUploadEtaLabel, setResumeUploadEtaLabel] = useState("");
  const [resumeUploadEtaState, setResumeUploadEtaState] =
    useState<UploadEtaState>("calculating");
  const [resumeUploadStatusText, setResumeUploadStatusText] = useState("");
  const [resumeUploadError, setResumeUploadError] = useState<string | null>(
    null,
  );
  const [resumeSessionExpired, setResumeSessionExpired] = useState(false);
  const [resumePickedFile, setResumePickedFile] = useState<File | null>(null);
  const [resumeUploadSession, setResumeUploadSession] =
    useState<ResumableUploadSession | null>(null);
  const [resumePausedForOffline, setResumePausedForOffline] = useState(false);
  const [resumeRightsConfirmed, setResumeRightsConfirmed] = useState(false);
  const [uploadQueuedConfirmed, setUploadQueuedConfirmed] = useState(false);
  const [persistedUploadMeta, setPersistedUploadMeta] =
    useState<PersistedUploadMeta | null>(null);
  const [reprocessBusy, setReprocessBusy] = useState<
    "ingest" | "transcribe" | "analyze" | null
  >(null);
  const [reprocessError, setReprocessError] = useState<string | null>(null);
  const [videoError, setVideoError] = useState(false);
  const videoRetryCountRef = useRef(0);
  const videoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (videoRetryTimerRef.current) {
        clearTimeout(videoRetryTimerRef.current);
      }
    };
  }, []);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [clipsViewMode, setClipsViewMode] = useState<ClipsViewMode>("list");
  const [playerMode, setPlayerMode] = useState<"proxy" | "rendered">("proxy");
  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  const [isMuted, setIsMuted] = useState(false);
  const [loopClip, setLoopClip] = useState(false);
  const [clipBoundedMode, setClipBoundedMode] = useState(true);
  const [renderedDuration, setRenderedDuration] = useState(0);
  const [rightTab, setRightTab] = useState<"single" | "remixed">("single");
  const [currentTime, setCurrentTime] = useState(0);
  const [trimMode, setTrimMode] = useState<
    "seek" | "set_start" | "set_end" | "add_cut" | "edit_words" | "new_clip"
  >("seek");
  const [transcriptSearchQuery, setTranscriptSearchQuery] = useState("");
  const [activeSearchMatchIdx, setActiveSearchMatchIdx] = useState(0);
  const [newClipRange, setNewClipRange] = useState<{
    startIdx: number;
    endIdx: number | null;
  } | null>(null);
  const [newClipTitle, setNewClipTitle] = useState("");
  const [newClipTitleEdited, setNewClipTitleEdited] = useState(false);
  const [isCreatingClip, setIsCreatingClip] = useState(false);
  const [newClipError, setNewClipError] = useState<string | null>(null);
  const [cleanUndoByClipId, setCleanUndoByClipId] = useState<
    Record<string, { prevSegments: ClipSegment[]; summary: string }>
  >({});
  const [isCleaningClip, setIsCleaningClip] = useState(false);
  const [editingWordIdx, setEditingWordIdx] = useState<number | null>(null);
  const [editingWordText, setEditingWordText] = useState("");
  const [wordEditRange, setWordEditRange] = useState<{
    startIdx: number;
    endIdx: number;
  } | null>(null);
  const [wordEditDraftText, setWordEditDraftText] = useState("");
  const [wordUndoStack, setWordUndoStack] = useState<
    Array<{
      words: WordToken[];
      label: string;
      inverseEditOp?: TranscriptEditOp;
    }>
  >([]);
  const [transcriptConflictNotice, setTranscriptConflictNotice] = useState<
    string | null
  >(null);
  const transcriptUpdatedAtRef = useRef<string | null>(null);
  const [transcriptSaveState, setTranscriptSaveState] = useState<
    "idle" | "saving" | "saved"
  >("idle");
  const [transcriptGranularity, setTranscriptGranularity] =
    useState<TranscriptTimingGranularity>("word");
  const [transcriptViewMode, setTranscriptViewMode] = useState<
    "context" | "full"
  >("context");
  const [showFineTune, setShowFineTune] = useState(false);
  const [boundarySaveState, setBoundarySaveState] = useState<
    "idle" | "saving" | "saved"
  >("idle");
  const wordEditCancelRef = useRef(false);

  const [editingTitleClipId, setEditingTitleClipId] = useState<string | null>(
    null,
  );
  const [editingTitleText, setEditingTitleText] = useState("");
  const [titleSavingClipId, setTitleSavingClipId] = useState<string | null>(
    null,
  );
  const [titleFeedback, setTitleFeedback] = useState<
    Record<string, { type: "saved" | "error"; message: string }>
  >({});
  const [confirmDeleteClipId, setConfirmDeleteClipId] = useState<string | null>(
    null,
  );
  const [deletingClipId, setDeletingClipId] = useState<string | null>(null);
  const [confirmCancelExportClipId, setConfirmCancelExportClipId] = useState<
    string | null
  >(null);
  const [cancellingExportClipId, setCancellingExportClipId] = useState<
    string | null
  >(null);
  const [cancelledExportNotice, setCancelledExportNotice] = useState<
    Record<string, string>
  >({});
  const [downloadFeedbackClip, setDownloadFeedbackClip] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [milestoneReviewOpen, setMilestoneReviewOpen] = useState(false);
  const [renderProgress, setRenderProgress] = useState<Record<string, number>>(
    {},
  );
  const [renderQueuedSince, setRenderQueuedSince] = useState<
    Record<string, number>
  >({});
  const [renderStuckClock, setRenderStuckClock] = useState(() => Date.now());
  const [savingClipId, setSavingClipId] = useState<string | null>(null);
  const [openClipMenuId, setOpenClipMenuId] = useState<string | null>(null);
  const [openStylePickerClipId, setOpenStylePickerClipId] = useState<string | null>(
    null,
  );
  const [captionStyleStats, setCaptionStyleStats] = useState<{
    mostUsedByUser: CaptionStyleUsageStat[];
    popularOnClipStack: CaptionStyleUsageStat[];
  }>({ mostUsedByUser: [], popularOnClipStack: [] });

  useEffect(() => {
    let active = true;
    fetch("/api/caption-styles/stats", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            mostUsedByUser?: CaptionStyleUsageStat[];
            popularOnClipStack?: CaptionStyleUsageStat[];
          } | null,
        ) => {
          if (!active || !data) return;
          setCaptionStyleStats({
            mostUsedByUser: Array.isArray(data.mostUsedByUser)
              ? data.mostUsedByUser
              : [],
            popularOnClipStack: Array.isArray(data.popularOnClipStack)
              ? data.popularOnClipStack
              : [],
          });
        },
      )
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [splitScreenPlanStatus, setSplitScreenPlanStatus] = useState<
    Record<string, "computing" | "ready" | "failed">
  >({});
  const splitPlanAutoRequestedRef = useRef<Set<string>>(new Set());

  const [remixPrompt, setRemixPrompt] = useState("");
  const [isRemixing, setIsRemixing] = useState(false);
  const [remixError, setRemixError] = useState<string | null>(null);
  const knownClipIdsRef = useRef<Set<string> | null>(null);
  const clipsRef = useRef<ClipItem[]>([]);
  const patchVersionsRef = useRef<Record<string, number>>({});
  const activeSegmentIndexRef = useRef<number>(0);
  const [trackedCutIndex, setTrackedCutIndex] = useState<number>(0);
  const setTrackedSegmentIndex = useCallback((idx: number) => {
    activeSegmentIndexRef.current = idx;
    setTrackedCutIndex(idx);
  }, []);
  const seekingTargetRef = useRef<{
    segIdx: number;
    targetTime: number;
    startedAt: number;
  } | null>(null);
  const lastSyncedClipIdRef = useRef<string | null>(null);

  const { profile, refreshSession, signOut } = useAuth();

  const handleClipDownloaded = useCallback(
    (clip: { id: string; title: string }) => {
      // Never block the download: record download count and show non-blocking feedback prompt.
      const userKey = profile?.id || "anon";
      const countKey = `clipstack.downloadCount.v1:${userKey}`;
      const askedKey = `clipstack.milestoneReviewAsked.v1:${userKey}`;
      let nextCount = 1;
      let alreadyAsked = false;
      try {
        const prev = Number.parseInt(
          window.localStorage.getItem(countKey) || "0",
          10,
        );
        nextCount = Number.isFinite(prev) && prev >= 0 ? prev + 1 : 1;
        window.localStorage.setItem(countKey, String(nextCount));
        alreadyAsked = window.localStorage.getItem(askedKey) === "1";
      } catch {
        // ignore storage errors
      }

      if (nextCount >= 3 && !alreadyAsked) {
        try {
          window.localStorage.setItem(askedKey, "1");
        } catch {
          // ignore storage errors
        }
        setDownloadFeedbackClip(null);
        setMilestoneReviewOpen(true);
        return;
      }

      setDownloadFeedbackClip({ id: clip.id, title: clip.title });
    },
    [profile?.id],
  );

  const applyProjectStatusSnapshot = useCallback(
    (incoming: {
      status: ProjectStatus;
      progress_percent?: number | null;
      progress_label?: string | null;
      error_message?: string | null;
      pipeline_run_id?: string | null;
      duration_sec?: number | null;
      queue_state?: "active" | "waiting" | "delayed" | "none";
      eta?: ProcessingTimeEstimate | null;
      stage_started_at?: string | null;
      updated_at?: string | null;
    }) => {
      const incomingRunId = incoming.pipeline_run_id ?? null;
      const runChanged = Boolean(
        incomingRunId &&
          activeRunIdRef.current &&
          incomingRunId !== activeRunIdRef.current,
      );
      if (incomingRunId) {
        activeRunIdRef.current = incomingRunId;
      }

      const prevStatus = prevProjectStatusRef.current;
      if (prevStatus !== incoming.status || runChanged) {
        prevProjectStatusRef.current = incoming.status;
        stageEnteredAtRef.current = Date.now();
      }

      const signalKey = `${incomingRunId ?? ""}:${incoming.status}:${incoming.progress_percent ?? ""}:${incoming.progress_label ?? ""}:${incoming.queue_state ?? ""}`;
      if (signalKey !== lastProgressSignalKeyRef.current) {
        const isFirstSignal = lastProgressSignalKeyRef.current === "";
        lastProgressSignalKeyRef.current = signalKey;
        const updatedMs = incoming.updated_at
          ? Date.parse(incoming.updated_at)
          : NaN;
        setLastProgressSignalAt(
          isFirstSignal && Number.isFinite(updatedMs)
            ? Math.min(Date.now(), updatedMs)
            : Date.now(),
        );
      }

      if (
        (incoming.status === "ingesting" ||
          incoming.status === "transcribing" ||
          incoming.status === "analyzing") &&
        typeof incoming.progress_percent === "number"
      ) {
        const incomingPct = Math.min(
          100,
          Math.max(0, Math.round(incoming.progress_percent)),
        );
        const incomingStatus = incoming.status;
        const isRetryingLabel = Boolean(
          incoming.progress_label?.toLowerCase().startsWith("retrying"),
        );
        setStageProgress((prev) => {
          const existing = runChanged ? undefined : prev[incomingStatus];
          const incomingLabel = incoming.progress_label ?? existing?.label;
          if (
            !runChanged &&
            !isRetryingLabel &&
            existing &&
            existing.real === incomingPct &&
            (!incoming.progress_label ||
              existing.label === incoming.progress_label)
          ) {
            return prev;
          }
          const shouldReset =
            runChanged ||
            isRetryingLabel ||
            (existing !== undefined &&
              typeof existing.real === "number" &&
              incomingPct < existing.real &&
              Boolean(incoming.progress_label) &&
              existing.label !== incoming.progress_label);
          return {
            ...(runChanged ? {} : prev),
            [incomingStatus]: {
              percent: shouldReset
                ? incomingPct
                : Math.max(existing?.percent ?? 0, incomingPct),
              label: incomingLabel,
              real: shouldReset
                ? incomingPct
                : Math.max(existing?.real ?? 0, incomingPct),
            },
          };
        });
      }

      return { prevStatus, runChanged };
    },
    [],
  );

  const loadProject = useCallback(async () => {
    if (fullLoadInFlightRef.current) return;
    fullLoadInFlightRef.current = true;
    try {
      let res = await fetch(`/api/projects/${projectId}`, {
        cache: "no-store",
      });
      if (res.status === 401) {
        // Session cookie may have expired while the tab was open; refresh Firebase token and retry once.
        const refreshed = await refreshSession();
        if (!refreshed) {
          return;
        }
        res = await fetch(`/api/projects/${projectId}`, {
          cache: "no-store",
        });
        if (res.status === 401) {
          const returnTo =
            typeof window !== "undefined"
              ? `${window.location.pathname}${window.location.search}`
              : `/projects/${projectId}`;
          await signOut({ redirectNext: returnTo });
          return;
        }
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || "Failed to load project");
      }
      const data = (await res.json()) as {
        project: ProjectDetail;
        transcript: {
          words: WordToken[];
          timing_granularity?: TranscriptTimingGranularity;
          updated_at?: string | null;
        } | null;
        clips: ClipItem[];
        brandKit?: BrandKit;
        access?: StudioAccessInfo;
      };

      applyProjectStatusSnapshot(data.project);
      setProject((prev) => ({
        ...data.project,
        proxy_url:
          prev &&
          prev.id === data.project.id &&
          !videoError &&
          shouldPreserveStableMediaUrl(prev.proxy_url, data.project.proxy_url)
            ? prev.proxy_url
            : data.project.proxy_url,
      }));
      if (data.brandKit) {
        setBrandKit({ ...DEFAULT_BRAND_KIT, ...data.brandKit });
      }
      if (data.access) {
        setStudioAccess(data.access);
      }
      setWords(data.transcript?.words ?? []);
      transcriptUpdatedAtRef.current = data.transcript?.updated_at ?? null;
      setTranscriptGranularity(
        data.transcript?.timing_granularity ??
          (data.transcript?.words?.length ? "word" : "none"),
      );
      const loadedClips = data.clips ?? [];
      setClips((prevClips) => {
        const prevById = new Map(prevClips.map((c) => [c.id, c]));
        return loadedClips.map((incoming) => {
          const prev = prevById.get(incoming.id);
          if (
            prev &&
            shouldPreserveStableMediaUrl(prev.preview_url, incoming.preview_url)
          ) {
            return { ...incoming, preview_url: prev.preview_url };
          }
          return incoming;
        });
      });

      if (knownClipIdsRef.current) {
        const addedClips = loadedClips.filter(
          (c) => !knownClipIdsRef.current!.has(c.id),
        );
        if (addedClips.length > 0) {
          knownClipIdsRef.current = null;
          setIsRemixing(false);
          const preferredRemix =
            addedClips.find(
              (c) =>
                normalizeClipSegments(c.start_sec, c.end_sec, c.segments)
                  .length > 1,
            ) ?? addedClips[0]!;
          const isRemix =
            normalizeClipSegments(
              preferredRemix.start_sec,
              preferredRemix.end_sec,
              preferredRemix.segments,
            ).length > 1;
          setRightTab(isRemix ? "remixed" : "single");
          setSelectedClipId(preferredRemix.id);
        }
      } else {
        setSelectedClipId((prev) => {
          if (prev && loadedClips.some((c) => c.id === prev)) return prev;
          const firstSingle = loadedClips.find(
            (c) =>
              normalizeClipSegments(c.start_sec, c.end_sec, c.segments)
                .length <= 1,
          );
          return (firstSingle ?? loadedClips[0])?.id ?? null;
        });
      }
      setFetchError(null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Failed to load project");
    } finally {
      fullLoadInFlightRef.current = false;
      setLoading(false);
    }
  }, [applyProjectStatusSnapshot, projectId, refreshSession, signOut]);

  // Lightweight status-only poll: never fetches transcript, words, timeline, or R2 blobs.
  const loadProjectStatus = useCallback(async () => {
    if (statusPollInFlightRef.current) return;
    statusPollInFlightRef.current = true;
    const fetchWithTimeout = async (url: string) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12_000);
      try {
        return await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }
    };
    try {
      const statusUrl = `/api/projects/${projectId}/status`;
      let res = await fetchWithTimeout(statusUrl);
      if (res.status === 401) {
        const refreshed = await refreshSession();
        if (!refreshed) return;
        res = await fetchWithTimeout(statusUrl);
        if (res.status === 401) {
          const returnTo =
            typeof window !== "undefined"
              ? `${window.location.pathname}${window.location.search}`
              : `/projects/${projectId}`;
          await signOut({ redirectNext: returnTo });
          return;
        }
      }
      if (!res.ok) return;
      const snap = (await res.json()) as {
        status: ProjectStatus;
        progress_percent: number | null;
        progress_label: string | null;
        error_message: string | null;
        pipeline_run_id: string | null;
        duration_sec: number | null;
        queue_state: "active" | "waiting" | "delayed" | "none";
        eta: ProcessingTimeEstimate | null;
        stage_started_at: string | null;
        updated_at: string | null;
        clips?: Array<{
          id: string;
          status: ClipStatus;
          error_message: string | null;
          has_output: boolean;
        }>;
      };

      const { prevStatus } = applyProjectStatusSnapshot(snap);
      setProject((prev) =>
        prev
          ? {
              ...prev,
              status: snap.status,
              progress_percent: snap.progress_percent,
              progress_label: snap.progress_label,
              error_message: snap.error_message,
              pipeline_run_id: snap.pipeline_run_id,
              duration_sec: snap.duration_sec ?? prev.duration_sec,
              queue_state: snap.queue_state,
              eta: snap.eta,
              stage_started_at: snap.stage_started_at,
              updated_at: snap.updated_at,
            }
          : prev,
      );

      let clipCompleted = false;
      if (Array.isArray(snap.clips) && snap.clips.length > 0) {
        const byId = new Map(snap.clips.map((c) => [c.id, c]));
        setClips((prev) => {
          let changed = false;
          const next = prev.map((c) => {
            const latest = byId.get(c.id);
            if (!latest) return c;
            if (
              c.status !== latest.status ||
              (c.error_message ?? null) !== (latest.error_message ?? null)
            ) {
              changed = true;
              if (
                latest.status === "completed" &&
                c.status !== "completed"
              ) {
                clipCompleted = true;
              }
              return {
                ...c,
                status: latest.status,
                error_message: latest.error_message,
              };
            }
            return c;
          });
          return changed ? next : prev;
        });
        for (const latest of snap.clips) {
          if (latest.status !== "queued") {
            setRenderQueuedSince((prev) => {
              if (!(latest.id in prev)) return prev;
              const next = { ...prev };
              delete next[latest.id];
              return next;
            });
          }
          if (latest.status === "failed" && latest.error_message) {
            setClipActionError((prev) => ({
              ...prev,
              [latest.id]: latest.error_message!,
            }));
          }
        }
      }

      // Reload the full project ONLY when something material finished/changed
      // (ready/failed, ingest -> transcribing, or a clip export just completed so signed URLs load).
      const statusChanged = prevStatus !== null && prevStatus !== snap.status;
      if (
        clipCompleted ||
        (statusChanged &&
          (snap.status === "ready" ||
            snap.status === "failed" ||
            (prevStatus === "ingesting" && snap.status === "transcribing")))
      ) {
        void loadProject();
      }
    } catch {
      // Transient poll failure or timeout; next scheduled status poll will retry.
    } finally {
      statusPollInFlightRef.current = false;
    }
  }, [applyProjectStatusSnapshot, loadProject, projectId, refreshSession, signOut]);

  useEffect(() => {
    void loadProject();
  }, [loadProject]);

  // SSE subscription for project & clip render updates
  useEffect(() => {
    const es = new EventSource(`/api/projects/${projectId}/events`);
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as {
          type: string;
          status?: string;
          clipId?: string;
          percent?: number;
          stageLabel?: string;
          errorMessage?: string | null;
          runId?: string;
          reset?: boolean;
        };

        if (msg.type === "project.status" && msg.status) {
          // Ignore late updates from an older pipeline run.
          if (
            msg.runId &&
            activeRunIdRef.current &&
            msg.runId !== activeRunIdRef.current
          ) {
            return;
          }
          if (msg.runId && !activeRunIdRef.current) {
            activeRunIdRef.current = msg.runId;
          }
          const nextStatus = msg.status as ProjectStatus;
          const isReset = Boolean(
            msg.reset ||
              msg.stageLabel?.toLowerCase().startsWith("retrying"),
          );
          if (typeof msg.percent === "number" || msg.stageLabel) {
            setStageProgress((prev) => {
              const existing = isReset ? undefined : prev[nextStatus];
              const incomingPct =
                typeof msg.percent === "number"
                  ? Math.min(100, Math.max(0, Math.round(msg.percent)))
                  : isReset
                    ? 0
                    : existing?.percent ?? 10;
              const nextPct = isReset
                ? incomingPct
                : Math.max(existing?.percent ?? 0, incomingPct);
              const nextLabel = msg.stageLabel ?? existing?.label;
              const changed =
                isReset ||
                !existing ||
                existing.percent !== nextPct ||
                existing.label !== nextLabel;
              if (changed) {
                setLastProgressSignalAt(Date.now());
              }
              return {
                ...prev,
                [nextStatus]: {
                  percent: nextPct,
                  label: nextLabel,
                  real:
                    typeof msg.percent === "number"
                      ? isReset
                        ? incomingPct
                        : Math.max(existing?.real ?? 0, incomingPct)
                      : existing?.real,
                },
              };
            });
          }
          const prevStatus = prevProjectStatusRef.current;
          prevProjectStatusRef.current = nextStatus;
          if (prevStatus !== nextStatus) {
            stageEnteredAtRef.current = Date.now();
          }
          setProject((prev) =>
            prev
              ? {
                  ...prev,
                  status: nextStatus,
                  error_message: msg.errorMessage ?? prev.error_message,
                }
              : prev,
          );
          // Only reload full project data when a stage transition produces new heavy data
          // (ingest -> transcribing gives proxy_url/duration; ready/failed gives clips/final state).
          if (
            prevStatus !== nextStatus &&
            (nextStatus === "ready" ||
              nextStatus === "failed" ||
              (prevStatus === "ingesting" && nextStatus === "transcribing"))
          ) {
            void loadProject();
          }
        }

        if (msg.type === "clip.progress" && msg.clipId) {
          const clipId = msg.clipId;
          const status = (msg.status || "rendering") as ClipStatus;
          if (typeof msg.percent === "number") {
            setRenderProgress((prev) => ({ ...prev, [clipId]: msg.percent! }));
          }
          if (status === "failed" && msg.errorMessage) {
            setClipActionError((prev) => ({
              ...prev,
              [clipId]: msg.errorMessage!,
            }));
          }
          if (status !== "queued") {
            setRenderQueuedSince((prev) => {
              if (!(clipId in prev)) return prev;
              const next = { ...prev };
              delete next[clipId];
              return next;
            });
          }
          setClips((prev) =>
            prev.map((c) =>
              c.id === clipId
                ? {
                    ...c,
                    status,
                    error_message:
                      status === "failed"
                        ? (msg.errorMessage ?? c.error_message ?? null)
                        : null,
                  }
                : c,
            ),
          );
          if (status === "completed" || status === "failed") {
            void loadProject();
          }
        }

        if (msg.type === "clip.split_screen_plan" && msg.clipId) {
          const clipId = msg.clipId;
          const planSt =
            msg.status === "computing" || msg.status === "failed"
              ? msg.status
              : "ready";
          setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: planSt }));
          if (planSt === "ready") {
            void loadProject();
          }
        }

        if (msg.type === "project.remixed") {
          setRemixError(null);
          void loadProject().finally(() => setIsRemixing(false));
        }

        if (msg.type === "project.remix_failed") {
          knownClipIdsRef.current = null;
          setIsRemixing(false);
          setRemixError(msg.errorMessage || "Remix failed");
        }
      } catch {
        // ignore keepalive / non-JSON frames
      }
    };

    return () => es.close();
  }, [projectId, loadProject]);

  // Initialize honest stage progress when entering a processing state
  useEffect(() => {
    const activeStatus = project?.status;
    if (
      activeStatus !== "ingesting" &&
      activeStatus !== "transcribing" &&
      activeStatus !== "analyzing"
    ) {
      return;
    }

    setStageProgress((prev) => {
      if (prev[activeStatus]) return prev;
      return {
        ...prev,
        [activeStatus]: { percent: 5 },
      };
    });
  }, [project?.status]);

  const isProcessingProject =
    project !== null &&
    (project.status === "ingesting" ||
      project.status === "transcribing" ||
      project.status === "analyzing");

  useEffect(() => {
    if (!isProcessingProject) return;
    setStuckClock(Date.now());
    const timer = setInterval(() => setStuckClock(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [isProcessingProject]);

  const hasActiveWork =
    project !== null &&
    (isRemixing ||
      ["uploading", "ingesting", "transcribing", "analyzing"].includes(
        project.status,
      ) ||
      clips.some((c) => c.status === "queued" || c.status === "rendering"));

  useEffect(() => {
    if (!hasActiveWork) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const getPollDelayMs = () => {
      if (isRemixing) return 6_000;
      if (isProcessingProject) {
        const elapsedInStageMs = Math.max(0, Date.now() - stageEnteredAtRef.current);
        if (elapsedInStageMs > 120_000) return 25_000;
        if (elapsedInStageMs > 30_000) return 15_000;
        return 8_000;
      }
      return 10_000;
    };

    const scheduleNext = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        if (cancelled || document.visibilityState === "hidden") return;
        void loadProjectStatus().finally(() => {
          scheduleNext();
        });
      }, getPollDelayMs());
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      if (!cancelled) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        void loadProjectStatus().finally(() => {
          scheduleNext();
        });
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [hasActiveWork, isProcessingProject, isRemixing, loadProjectStatus]);

  const singleClips = useMemo(
    () =>
      clips.filter(
        (c) =>
          normalizeClipSegments(c.start_sec, c.end_sec, c.segments).length <= 1,
      ),
    [clips],
  );

  const remixedClips = useMemo(
    () =>
      clips.filter(
        (c) =>
          normalizeClipSegments(c.start_sec, c.end_sec, c.segments).length > 1,
      ),
    [clips],
  );

  const activeClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) ?? clips[0] ?? null,
    [clips, selectedClipId],
  );

  const lastTranscriptWordEnd = useMemo(
    () => words.reduce((max, w) => (Number.isFinite(w.e) ? Math.max(max, w.e) : max), 0),
    [words],
  );

  const transcriptTruncated = useMemo(() => {
    if (!project || project.status !== "ready") return false;
    const durationSec = project.duration_sec ?? 0;
    if (durationSec <= 120) return false;
    return words.length === 0 || lastTranscriptWordEnd < durationSec * 0.6;
  }, [project, words.length, lastTranscriptWordEnd]);

  const handleReprocess = useCallback(
    async (restartFrom: "ingest" | "transcribe") => {
      setReprocessBusy(restartFrom);
      setReprocessError(null);
      try {
        const res = await fetch(`/api/projects/${projectId}/retry`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ restartFrom }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        if (!res.ok) throw new Error(data.error || "Couldn't reprocess project");
        setStageProgress({});
        setVideoError(false);
        await loadProject();
      } catch (err) {
        setReprocessError(
          err instanceof Error ? err.message : "Couldn't reprocess project",
        );
      } finally {
        setReprocessBusy(null);
      }
    },
    [projectId, loadProject],
  );

  const handleForceRestart = useCallback(async () => {
    if (!project) return;
    const restartFrom: "ingest" | "transcribe" | "analyze" =
      project.status === "ingesting"
        ? "ingest"
        : project.status === "transcribing"
          ? "transcribe"
          : "analyze";
    setReprocessBusy(restartFrom);
    setReprocessError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ restartFrom, force: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Couldn't restart processing");
      lastProgressSignalKeyRef.current = "";
      setLastProgressSignalAt(Date.now());
      setStuckClock(Date.now());
      setStageProgress({});
      await loadProject();
    } catch (err) {
      setReprocessError(
        err instanceof Error ? err.message : "Couldn't restart processing",
      );
    } finally {
      setReprocessBusy(null);
    }
  }, [project, projectId, loadProject]);

  useEffect(() => {
    const map = readPersistedUploadMetas();
    setPersistedUploadMeta(map[projectId] ?? null);
  }, [projectId]);

  useEffect(() => {
    if (project?.status === "uploading") {
      setResumeSessionExpired(Boolean(project.upload_session_expired));
    } else if (project) {
      setResumeSessionExpired(false);
    }
  }, [project]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("uploaded") === "1") {
      setUploadQueuedConfirmed(true);
    }
  }, [projectId]);

  useEffect(() => {
    if (!resumingUpload) return;
    const releaseGuard = beginActiveUpload();
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue =
        "Your video is still uploading. Leaving this tab will pause the upload.";
      return e.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      releaseGuard();
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [resumingUpload]);

  const inferVideoMimeType = (file: File): string => {
    const allowed = new Set([
      "video/mp4",
      "video/quicktime",
      "video/x-matroska",
      "video/webm",
    ]);
    if (allowed.has(file.type)) return file.type;
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (ext === "mov") return "video/quicktime";
    if (ext === "mkv") return "video/x-matroska";
    if (ext === "webm") return "video/webm";
    return "video/mp4";
  };

  const handleResumeProjectUpload = useCallback(
    async (file?: File, opts?: { restart?: boolean }) => {
      if (resumingUpload || !project) return;
      const isRestart = opts?.restart === true;
      const hasEarlierConsent = project.has_rights_confirmation !== false;

      if (!hasEarlierConsent && !resumeRightsConfirmed) {
        setResumeUploadError(
          `Please check "${RIGHTS_CONFIRMATION_TEXT}" before resuming this upload.`,
        );
        return;
      }

      // Fast path: if the file & session are still in memory and not restarting, continue immediately
      const reuseInMemorySession =
        !file &&
        !isRestart &&
        resumePickedFile &&
        resumeUploadSession &&
        resumeUploadSession.projectId === projectId;

      if (!file && isRestart && resumePickedFile) {
        file = resumePickedFile;
      } else if (reuseInMemorySession) {
        file = resumePickedFile!;
      }

      if (!file) {
        resumeModeRef.current = isRestart ? "restart" : "resume";
        resumeFileInputRef.current?.click();
        return;
      }

      if (!isRestart && !reuseInMemorySession) {
        const match = validateResumeFileMatch(file, {
          fileName:
            project.upload_file_name ?? persistedUploadMeta?.fileName ?? null,
          fileSize:
            project.upload_file_size ?? persistedUploadMeta?.fileSize ?? null,
          fileLastModified:
            project.upload_file_last_modified ??
            persistedUploadMeta?.fileLastModified ??
            null,
        });
        if (!match.ok) {
          setResumeUploadError(match.reason);
          return;
        }
      }

      setResumeUploadError(null);
      setResumePausedForOffline(false);
      setResumePickedFile(file);
      setResumingUpload(true);

      try {
        let activeSession: ResumableUploadSession;
        if (reuseInMemorySession && resumeUploadSession) {
          activeSession = {
            ...resumeUploadSession,
            parts: resumeUploadSession.parts.map((p) => ({ ...p })),
            completedParts: { ...resumeUploadSession.completedParts },
            failedPartNumbers: [],
          };
        } else {
          const mimeType = inferVideoMimeType(file);
          const resumeRes = await fetch("/api/uploads/resume", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              projectId,
              uploadId: persistedUploadMeta?.uploadId,
              filename: file.name,
              sizeBytes: file.size,
              lastModified: file.lastModified,
              mimeType,
              partSize:
                project.upload_part_size ??
                persistedUploadMeta?.partSize ??
                undefined,
              restart: isRestart,
              rightsConfirmed: resumeRightsConfirmed || hasEarlierConsent,
              rightsTextVersion: RIGHTS_CONFIRMATION_VERSION,
            }),
          });
          const resumeData = (await resumeRes.json()) as {
            error?: string;
            code?: string;
            projectId?: string;
            uploadId?: string;
            partSize?: number;
            completedParts?: Record<number, string>;
            parts?: Array<{ partNumber: number; url: string }>;
            percent?: number;
            expiresAt?: string;
          };

          if (
            resumeRes.status === 410 ||
            resumeData.code === "UPLOAD_SESSION_EXPIRED"
          ) {
            setResumeSessionExpired(true);
            setResumeUploadError(
              resumeData.error ||
                "The previous upload session has expired in storage. Start a fresh upload to continue.",
            );
            return;
          }

          if (
            !resumeRes.ok ||
            !resumeData.projectId ||
            !resumeData.uploadId ||
            !resumeData.partSize ||
            !resumeData.parts
          ) {
            throw new Error(
              resumeData.error || "Could not resume upload session",
            );
          }

          setResumeSessionExpired(false);
          const parsedExpiry = resumeData.expiresAt
            ? Date.parse(resumeData.expiresAt)
            : NaN;
          activeSession = {
            fileKey: makeUploadFileKey(file),
            projectId: resumeData.projectId,
            uploadId: resumeData.uploadId,
            partSize: resumeData.partSize,
            parts: resumeData.parts,
            urlExpiresAtMs: Number.isFinite(parsedExpiry)
              ? parsedExpiry
              : Date.now() + 6 * 3600 * 1000,
            completedParts: resumeData.completedParts ?? {},
            failedPartNumbers: [],
            highestPercent: isRestart
              ? 0
              : Math.max(
                  resumeData.percent ?? 0,
                  persistedUploadMeta?.percent ?? 0,
                ),
          };
        }

        setResumeUploadSession(activeSession);

        const persistSnapshot = (
          snap: ResumableUploadSession,
          percent: number,
          lastErrorReason: string | null,
        ) => {
          const meta: PersistedUploadMeta = {
            projectId: snap.projectId,
            uploadId: snap.uploadId,
            partSize: snap.partSize,
            fileKey: makeUploadFileKey(file!),
            fileName: file!.name,
            fileSize: file!.size,
            fileLastModified: file!.lastModified,
            uploadedParts: Object.keys(snap.completedParts).length,
            totalParts: snap.parts.length,
            percent: Math.min(99, Math.max(0, Math.round(percent))),
            lastErrorReason,
            updatedAt: Date.now(),
          };
          savePersistedUploadMeta(meta);
          setPersistedUploadMeta(meta);
        };

        const keptCount = Object.keys(activeSession.completedParts).length;
        const keptBytes = activeSession.parts.reduce((sum, p) => {
          if (!activeSession.completedParts[p.partNumber]) return sum;
          const start = (p.partNumber - 1) * activeSession.partSize;
          const end = Math.min(file!.size, start + activeSession.partSize);
          return sum + Math.max(0, end - start);
        }, 0);
        const initialPct = Math.min(
          99,
          Math.round((keptBytes / Math.max(1, file.size)) * 100),
        );
        setResumeUploadPercent(initialPct);
        setResumeUploadBytesSent(keptBytes);
        setResumeUploadTotalBytes(file.size);
        setResumeUploadEtaState("calculating");
        setResumeUploadEtaLabel("Calculating...");
        setResumeUploadStatusText(
          keptCount > 0
            ? `Resuming (${keptCount}/${activeSession.parts.length} parts kept)...`
            : "Uploading your video...",
        );
        persistSnapshot(activeSession, initialPct, null);

        const refreshPartUrl = async (partNumber: number) => {
          const res = await fetch("/api/uploads/sign-part", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              projectId: activeSession.projectId,
              uploadId: activeSession.uploadId,
              partNumber,
            }),
          });
          const data = (await res.json()) as {
            url?: string;
            expiresAt?: string;
            error?: string;
          };
          if (!res.ok || !data.url) {
            throw new Error(data.error || "Failed to refresh upload link");
          }
          return { url: data.url, expiresAt: data.expiresAt };
        };

        let latestPercent = initialPct;
        const runResult = await runMultipartUpload({
          file,
          session: activeSession,
          refreshPartUrl,
          maxConcurrency: 2,
          degradedConcurrency: 1,
          degradeAfterFailures: 2,
          maxRetriesPerPart: 4,
          baseRetryDelayMs: 1500,
          stallTimeoutMs: 30_000,
          onProgress: ({
            percent,
            bytesSent,
            totalBytes,
            etaState,
            etaLabel,
            statusText,
          }) => {
            latestPercent = percent;
            setResumeUploadPercent(percent);
            setResumeUploadBytesSent(bytesSent);
            setResumeUploadTotalBytes(totalBytes);
            setResumeUploadEtaState(etaState);
            setResumeUploadEtaLabel(etaLabel);
            setResumeUploadStatusText(statusText);
          },
          onSessionUpdate: (snapshot) => {
            setResumeUploadSession(snapshot);
            persistSnapshot(snapshot, latestPercent, null);
          },
        });

        setResumeUploadSession({
          ...runResult.session,
          completedParts: { ...runResult.session.completedParts },
          failedPartNumbers: [...runResult.failedPartNumbers],
        });

        if (!runResult.completedAll) {
          const reason =
            runResult.lastErrorMessage || "Network error during chunk upload";
          const friendlyReason = formatUserFriendlyError(reason, {
            context: "upload",
          });
          const failedSummary =
            runResult.failedPartNumbers.length > 0
              ? `Part${runResult.failedPartNumbers.length === 1 ? "" : "s"} ${runResult.failedPartNumbers.slice(0, 4).join(", ")}${runResult.failedPartNumbers.length > 4 ? "…" : ""} failed`
              : friendlyReason;
          const stopReason = runResult.pausedForOffline
            ? `Offline (${runResult.uploadedParts}/${runResult.totalParts} parts saved) — will resume automatically when internet returns`
            : `${failedSummary} (${runResult.uploadedParts}/${runResult.totalParts} parts saved) — ${friendlyReason}`;
          persistSnapshot(runResult.session, latestPercent, stopReason);
          if (
            runResult.pausedForOffline ||
            (typeof navigator !== "undefined" && !navigator.onLine)
          ) {
            setResumePausedForOffline(true);
          }
          setResumeUploadError(
            runResult.pausedForOffline
              ? `${runResult.uploadedParts} of ${runResult.totalParts} parts saved. Internet connection dropped — upload will continue automatically when back online, or click Resume.`
              : `${runResult.uploadedParts} of ${runResult.totalParts} parts saved — ${failedSummary} (${friendlyReason}). Click Resume to continue from saved parts.`,
          );
          await loadProject();
          return;
        }

        const completedParts = Object.entries(runResult.session.completedParts)
          .map(([pn, etag]) => ({
            PartNumber: Number(pn),
            ETag: etag,
          }))
          .sort((a, b) => a.PartNumber - b.PartNumber);

        setResumeUploadStatusText("Finishing upload...");
        const completeRes = await fetch("/api/uploads/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: runResult.session.projectId,
            uploadId: runResult.session.uploadId,
            parts: completedParts,
          }),
        });
        if (!completeRes.ok) {
          const errData = (await completeRes.json().catch(() => ({}))) as {
            error?: string;
          };
          const errReason =
            errData.error || "Failed to complete multipart upload";
          persistSnapshot(runResult.session, latestPercent, errReason);
          throw new Error(errReason);
        }

        const completeData = (await completeRes.json().catch(() => ({}))) as {
          status?: string;
          queueState?: string;
        };
        const isSafelyQueued =
          completeData.status === "ingesting" ||
          (typeof completeData.queueState === "string" &&
            completeData.queueState !== "none");

        clearPersistedUploadMeta(projectId);
        setPersistedUploadMeta(null);
        setResumePickedFile(null);
        setResumeUploadSession(null);
        setResumePausedForOffline(false);
        setResumeUploadPercent(100);
        setResumeUploadStatusText(
          isSafelyQueued
            ? UPLOAD_COMPLETE_QUEUED_NOTICE
            : "Upload complete — starting processing...",
        );
        if (isSafelyQueued) {
          setUploadQueuedConfirmed(true);
        }
        setResumingUpload(false);
        await loadProject();
      } catch (err) {
        setResumeUploadError(
          formatUserFriendlyError(
            err instanceof Error ? err.message : "Failed to resume upload",
            { context: "upload" },
          ),
        );
      } finally {
        setResumingUpload(false);
      }
    },
    [
      resumingUpload,
      project,
      projectId,
      persistedUploadMeta,
      resumePickedFile,
      resumeUploadSession,
      resumeRightsConfirmed,
      loadProject,
    ],
  );

  useEffect(() => {
    if (
      !resumePausedForOffline ||
      resumingUpload ||
      !resumePickedFile ||
      !resumeUploadSession
    ) {
      return;
    }
    const onOnline = () => {
      void handleResumeProjectUpload();
    };
    window.addEventListener("online", onOnline, { once: true });
    return () => window.removeEventListener("online", onOnline);
  }, [
    resumePausedForOffline,
    resumingUpload,
    resumePickedFile,
    resumeUploadSession,
    handleResumeProjectUpload,
  ]);

  const activeSegments = useMemo(
    () =>
      activeClip
        ? normalizeClipSegments(
            activeClip.start_sec,
            activeClip.end_sec,
            activeClip.segments,
          )
        : [],
    [activeClip],
  );

  const isActiveClipRemixed = activeSegments.length > 1;
  const activeList = isActiveClipRemixed ? remixedClips : singleClips;

  const activeClipIndex = useMemo(
    () =>
      activeClip ? activeList.findIndex((c) => c.id === activeClip.id) : -1,
    [activeList, activeClip],
  );

  const effectivePlayerMode: "proxy" | "rendered" =
    playerMode === "rendered" &&
    activeClip?.status === "completed" &&
    Boolean(activeClip.preview_url)
      ? "rendered"
      : "proxy";

  const resolvedMaxExportRes = getPlanConfig(
    studioAccess?.effectivePlanTier ?? "free",
  ).maxExportResolution;

  const activeClipExportStale = useMemo(
    () => isClipExportStale(activeClip, words, resolvedMaxExportRes),
    [activeClip, words, resolvedMaxExportRes],
  );

  const handleVideoLoadError = useCallback(
    (source: "proxy-0" | "proxy-1" | "rendered") => {
      // Only handle errors for the currently active video deck/mode
      if (source === "rendered" && effectivePlayerMode !== "rendered") return;
      if (
        (source === "proxy-0" || source === "proxy-1") &&
        (effectivePlayerMode !== "proxy" ||
          activeDeckRef.current !== (source === "proxy-0" ? 0 : 1))
      ) {
        return;
      }
      // If a backoff timer is already pending or we already gave up, ignore duplicate error events
      if (videoRetryTimerRef.current !== null || videoError) {
        return;
      }

      const decision = getNextVideoRetryDecision(videoRetryCountRef.current);
      if (decision.shouldRetry) {
        videoRetryCountRef.current = decision.nextAttempt;
        setVideoRetryAttempt(decision.nextAttempt);
        setIsBuffering(true);
        videoRetryTimerRef.current = setTimeout(() => {
          videoRetryTimerRef.current = null;
          setVideoReloadNonce((n) => n + 1);
          void loadProject();
        }, decision.delayMs);
        return;
      }

      // Retries exhausted — stop completely and show "Couldn't load video" + Retry
      isPlayingRef.current = false;
      setIsPlaying(false);
      setIsBuffering(false);
      setVideoRetryAttempt(0);
      setVideoError(true);
    },
    [effectivePlayerMode, videoError, loadProject],
  );

  const handleManualVideoRetry = useCallback(() => {
    if (videoRetryTimerRef.current) {
      clearTimeout(videoRetryTimerRef.current);
      videoRetryTimerRef.current = null;
    }
    videoRetryCountRef.current = 0;
    setVideoRetryAttempt(0);
    setVideoError(false);
    setPrimaryReady(false);
    setIsBuffering(true);
    setVideoReloadNonce((n) => n + 1);
    void loadProject();
  }, [loadProject]);

  // Keep Fit + Blur backdrop video synced safely without mutating currentTime in render ref
  useEffect(() => {
    if (
      videoError ||
      !primaryReady ||
      effectivePlayerMode !== "proxy" ||
      activeClip?.layout_mode !== "fit_blur"
    ) {
      return;
    }
    const bg = blurBackdropVideoRef.current;
    const main =
      activeDeckRef.current === 0
        ? primaryVideoRef.current
        : standbyVideoRef.current;
    if (!bg || !main || bg.readyState < 1) return;
    if (Math.abs(bg.currentTime - main.currentTime) > 0.35) {
      try {
        bg.currentTime = main.currentTime;
      } catch {
        // ignore seek before ready
      }
    }
  }, [
    videoError,
    primaryReady,
    effectivePlayerMode,
    activeClip?.layout_mode,
    currentTime,
  ]);

  const videoSrc =
    effectivePlayerMode === "rendered" && activeClip?.preview_url
      ? activeClip.preview_url
      : project?.proxy_url ?? null;

  const getActiveVideo = useCallback(() => {
    if (effectivePlayerMode === "rendered") return renderedVideoRef.current;
    return activeDeckRef.current === 0
      ? primaryVideoRef.current
      : standbyVideoRef.current;
  }, [effectivePlayerMode]);

  const getStandbyVideo = useCallback(() => {
    if (effectivePlayerMode !== "proxy") return null;
    return activeDeckRef.current === 0
      ? standbyVideoRef.current
      : primaryVideoRef.current;
  }, [effectivePlayerMode]);

  const getNextPreloadTime = useCallback(
    (segIdx: number): number | null => {
      if (effectivePlayerMode !== "proxy") return null;
      const nextSeg = activeSegments[segIdx + 1];
      if (nextSeg) return nextSeg.start_sec;
      if (loopClip && activeSegments.length > 0) {
        return activeSegments[0]!.start_sec;
      }
      const nextClip = activeList[activeClipIndex + 1];
      if (nextClip) {
        const nextClipSegs = normalizeClipSegments(
          nextClip.start_sec,
          nextClip.end_sec,
          nextClip.segments,
        );
        if (nextClipSegs[0]) return nextClipSegs[0].start_sec;
      }
      return null;
    },
    [effectivePlayerMode, activeSegments, loopClip, activeList, activeClipIndex],
  );

  const preloadStandbyAt = useCallback(
    (targetTime: number | null) => {
      if (targetTime === null || effectivePlayerMode !== "proxy") {
        standbyTargetRef.current = null;
        return;
      }
      standbyTargetRef.current = targetTime;
      const standby = getStandbyVideo();
      if (!standby || standby.readyState < 1) return;
      if (
        standby.paused &&
        !standby.seeking &&
        standby.currentTime >= targetTime - 0.05 &&
        Math.abs(standby.currentTime - targetTime) <= 0.08
      ) {
        return;
      }
      standby.pause();
      standby.muted = true;
      standby.currentTime = targetTime;
    },
    [effectivePlayerMode, getStandbyVideo],
  );

  const scrollTranscriptToTime = useCallback((targetSec: number) => {
    const container = transcriptContainerRef.current;
    if (!container) return;
    const buttons = container.querySelectorAll<HTMLButtonElement>("[data-word-start]");
    for (const btn of buttons) {
      const s = Number.parseFloat(btn.dataset.wordStart || "0");
      if (s >= targetSec - 0.15) {
        const containerRect = container.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        const offsetInside = btnRect.top - containerRect.top + container.scrollTop;
        container.scrollTo({
          top: Math.max(0, offsetInside - 44),
          behavior: "smooth",
        });
        break;
      }
    }
  }, []);

  const seekProxyToSegment = useCallback(
    (segIdx: number, targetTime: number, autoPlay = false) => {
      const standby = getStandbyVideo();
      const canInstantSwap =
        effectivePlayerMode === "proxy" &&
        Boolean(standby) &&
        standby!.readyState >= 3 &&
        !standby!.seeking &&
        standby!.currentTime >= targetTime - 0.05 &&
        Math.abs(standby!.currentTime - targetTime) <= 0.08;

      if (canInstantSwap && standby) {
        const outgoing = getActiveVideo();
        const prevDeck = activeDeckRef.current;
        const nextDeck: 0 | 1 = prevDeck === 0 ? 1 : 0;
        // Update activeDeckRef BEFORE pausing outgoing / playing standby so
        // outgoing's onPause is ignored and standby's onPlay is accepted.
        activeDeckRef.current = nextDeck;
        setTrackedSegmentIndex(segIdx);
        seekingTargetRef.current = null;
        setActiveDeck(nextDeck);

        standby.muted = isMuted;
        if (outgoing && outgoing !== standby) {
          outgoing.pause();
          outgoing.muted = true;
        }
        if (autoPlay) {
          isPlayingRef.current = true;
          setIsPlaying(true);
          void standby.play().catch(() => {
            // If browser blocks play() on the standby deck, fall back immediately
            // to the user-unlocked outgoing deck so playback never stops mid-clip.
            if (!outgoing || outgoing === standby) return;
            activeDeckRef.current = prevDeck;
            setActiveDeck(prevDeck);
            standby.pause();
            standby.muted = true;
            outgoing.muted = isMuted;
            seekingTargetRef.current = {
              segIdx,
              targetTime,
              startedAt: performance.now(),
            };
            outgoing.currentTime = targetTime;
            void outgoing.play().catch(() => {});
          });
        }
        setCurrentTime(standby.currentTime);

        const nextPreload = getNextPreloadTime(segIdx);
        if (outgoing && outgoing !== standby && nextPreload !== null) {
          standbyTargetRef.current = nextPreload;
          if (
            outgoing.readyState >= 1 &&
            (Math.abs(outgoing.currentTime - nextPreload) > 0.04 ||
              outgoing.currentTime < nextPreload - 0.02)
          ) {
            outgoing.currentTime = nextPreload;
          }
        }
        return;
      }

      const video = getActiveVideo();
      setTrackedSegmentIndex(segIdx);
      seekingTargetRef.current = {
        segIdx,
        targetTime,
        startedAt: performance.now(),
      };
      setCurrentTime(targetTime);
      if (!video) return;
      video.currentTime = targetTime;
      if (autoPlay) {
        isPlayingRef.current = true;
        setIsPlaying(true);
        const resumeAfterSeek = () => {
          if (isPlayingRef.current && video.paused && getActiveVideo() === video) {
            void video.play().catch(() => {});
          }
        };
        video.addEventListener("seeked", resumeAfterSeek, { once: true });
        void video.play().catch(() => {});
      }
      preloadStandbyAt(getNextPreloadTime(segIdx));
    },
    [
      effectivePlayerMode,
      getActiveVideo,
      getStandbyVideo,
      getNextPreloadTime,
      preloadStandbyAt,
      isMuted,
    ],
  );

  // Reset primaryReady only when the proxy URL itself changes (never on mode switch)
  useEffect(() => {
    setPrimaryReady(false);
    setVideoError(false);
  }, [project?.proxy_url]);

  // Pause inactive decks whenever switching between proxy and rendered modes
  useEffect(() => {
    if (effectivePlayerMode === "rendered") {
      primaryVideoRef.current?.pause();
      standbyVideoRef.current?.pause();
    } else {
      renderedVideoRef.current?.pause();
    }
    setIsBuffering(false);
  }, [effectivePlayerMode]);

  // Never leave the hidden standby deck active once a clip has <= 1 segment
  useEffect(() => {
    if (effectivePlayerMode !== "proxy" || activeSegments.length > 1) return;
    if (activeDeckRef.current === 0) return;
    const standby = standbyVideoRef.current;
    const primary = primaryVideoRef.current;
    const resumeAt = standby?.currentTime ?? 0;
    const wasPlaying = isPlayingRef.current;
    activeDeckRef.current = 0;
    setActiveDeck(0);
    if (standby) {
      standby.pause();
      standby.muted = true;
    }
    if (primary) {
      primary.muted = isMuted;
      if (Number.isFinite(resumeAt) && resumeAt > 0) {
        primary.currentTime = resumeAt;
      }
      if (wasPlaying) {
        void primary.play().catch(() => setIsPlaying(false));
      }
    }
  }, [effectivePlayerMode, activeSegments.length, isMuted]);

  // Reset to primary deck whenever switching to rendered playback
  useEffect(() => {
    if (effectivePlayerMode !== "rendered") return;
    standbyTargetRef.current = null;
    if (activeDeckRef.current !== 0) {
      activeDeckRef.current = 0;
      setActiveDeck(0);
    }
    if (standbyVideoRef.current) {
      standbyVideoRef.current.pause();
      standbyVideoRef.current.muted = true;
    }
  }, [effectivePlayerMode]);

  // Keep standby deck pre-cued on the upcoming cut or next clip for instant swaps
  useEffect(() => {
    if (effectivePlayerMode !== "proxy" || activeSegments.length === 0) return;
    const nextPreload = getNextPreloadTime(activeSegmentIndexRef.current);
    preloadStandbyAt(nextPreload);
  }, [
    effectivePlayerMode,
    activeClip?.id,
    activeSegments,
    loopClip,
    activeDeck,
    getNextPreloadTime,
    preloadStandbyAt,
  ]);

  // Keep proxy video positioned inside the newly selected clip (including initial load & post-remix)
  useEffect(() => {
    if (!activeClip || effectivePlayerMode !== "proxy" || activeSegments.length === 0) {
      return;
    }
    const isNewClip = lastSyncedClipIdRef.current !== activeClip.id;
    if (!isNewClip) return;

    lastSyncedClipIdRef.current = activeClip.id;
    setTrackedSegmentIndex(0);
    seekingTargetRef.current = null;
    const firstStart = activeSegments[0]!.start_sec;
    scrollTranscriptToTime(firstStart);

    const video = getActiveVideo();
    if (video && video.readyState >= 1) {
      seekProxyToSegment(0, firstStart, !video.paused);
    } else {
      pendingSeekRef.current = pendingSeekRef.current ?? {
        time: firstStart,
        autoPlay: false,
      };
      setCurrentTime(firstStart);
    }
  }, [
    activeClip,
    activeSegments,
    effectivePlayerMode,
    getActiveVideo,
    seekProxyToSegment,
    scrollTranscriptToTime,
  ]);

  const syncPlaybackBounds = useCallback(() => {
    const video = getActiveVideo();
    if (!video) return;

    const t = video.currentTime;

    if (seekingTargetRef.current) {
      const target = seekingTargetRef.current;
      const elapsedMs = performance.now() - target.startedAt;
      // Never clear while the browser is actively seeking (unless 5s timeout);
      // closely-spaced cuts (e.g. after Clean Pauses & Fillers) can start within
      // 0.3s of the previous cut's end and would otherwise clear prematurely.
      if (video.seeking && elapsedMs <= 5000) {
        return;
      }
      if (
        Math.abs(t - target.targetTime) <= 0.25 ||
        elapsedMs > 500
      ) {
        seekingTargetRef.current = null;
      } else {
        return;
      }
    }

    setCurrentTime(t);

    if (
      effectivePlayerMode !== "proxy" ||
      !clipBoundedMode ||
      activeSegments.length === 0
    ) {
      return;
    }

    const shouldKeepPlaying = isPlayingRef.current || !video.paused;
    const segIdx = Math.min(
      Math.max(0, activeSegmentIndexRef.current),
      activeSegments.length - 1,
    );
    const currentSeg = activeSegments[segIdx]!;
    const nextSeg = activeSegments[segIdx + 1];
    const audibleEndSec = resolveAudibleSegmentEndSec(words, currentSeg, {
      isLastSegment: !nextSeg,
      sourceDurationSec: project?.duration_sec,
      granularityHint: transcriptGranularity,
    });
    // Check end-of-cut BEFORE any early-drift check so overshooting a cut end
    // always advances to the next cut instead of replaying the current cut.
    // Wait until the audible tail of the final word finishes (plus 60ms audio
    // buffer flush margin on the final cut before pausing).
    const triggerAtSec = nextSeg ? audibleEndSec : audibleEndSec + 0.06;
    if (t >= triggerAtSec) {
      if (nextSeg) {
        seekProxyToSegment(segIdx + 1, nextSeg.start_sec, shouldKeepPlaying);
        return;
      }

      if (loopClip) {
        seekProxyToSegment(0, activeSegments[0]!.start_sec, true);
      } else {
        video.pause();
        isPlayingRef.current = false;
        setIsPlaying(false);
        seekingTargetRef.current = null;
        video.currentTime = audibleEndSec;
        setCurrentTime(audibleEndSec);
      }
      return;
    }

    // Only pull forward if playback is meaningfully before the tracked cut's start
    // (never rewind on overshoot).
    if (t < currentSeg.start_sec - 0.75) {
      seekProxyToSegment(segIdx, currentSeg.start_sec, shouldKeepPlaying);
      return;
    }
  }, [
    effectivePlayerMode,
    clipBoundedMode,
    activeSegments,
    words,
    project?.duration_sec,
    transcriptGranularity,
    loopClip,
    getActiveVideo,
    seekProxyToSegment,
  ]);

  // Sync video time updates & run 60fps boundary monitor in proxy clip-bounded mode
  useEffect(() => {
    const video = getActiveVideo();
    if (!video) return;

    video.addEventListener("timeupdate", syncPlaybackBounds);
    let rafId: number | null = null;

    if (isPlaying && effectivePlayerMode === "proxy") {
      const tick = () => {
        syncPlaybackBounds();
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      video.removeEventListener("timeupdate", syncPlaybackBounds);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [
    videoSrc,
    activeDeck,
    isPlaying,
    effectivePlayerMode,
    clipBoundedMode,
    activeSegments,
    getActiveVideo,
    syncPlaybackBounds,
  ]);

  const handlePreviewSegment = useCallback(
    (clip: ClipItem, segmentIndex = 0, modeOverride?: "proxy" | "rendered") => {
      lastSyncedClipIdRef.current = clip.id;
      setSelectedClipId(clip.id);
      const segs = normalizeClipSegments(
        clip.start_sec,
        clip.end_sec,
        clip.segments,
      );
      const clampedIdx = Math.min(Math.max(0, segmentIndex), segs.length - 1);
      const targetSeg = segs[clampedIdx]!;
      activeSegmentIndexRef.current = clampedIdx;
      setTrackedSegmentIndex(clampedIdx);
      seekingTargetRef.current = null;

      const targetMode =
        modeOverride ??
        resolveDefaultPlayerMode(clip, words, resolvedMaxExportRes);

      scrollTranscriptToTime(targetSeg.start_sec);

      if (targetMode === "rendered" && clip.preview_url) {
        primaryVideoRef.current?.pause();
        standbyVideoRef.current?.pause();
        const renderedVideo = renderedVideoRef.current;
        if (
          effectivePlayerMode === "rendered" &&
          renderedVideo &&
          activeClip?.id === clip.id
        ) {
          renderedVideo.currentTime = 0;
          setCurrentTime(0);
          if (renderedVideo.readyState < 3) setIsBuffering(true);
          void renderedVideo.play().catch(() => {
            if (renderedVideo.paused) setIsPlaying(false);
            setIsBuffering(false);
          });
        } else {
          pendingSeekRef.current = { time: 0, autoPlay: true };
          setPlayerMode("rendered");
          setCurrentTime(0);
          setIsBuffering(true);
        }
        return;
      }

      renderedVideoRef.current?.pause();
      setClipBoundedMode(true);
      setPlayerMode("proxy");
      const activeProxy =
        activeDeckRef.current === 0
          ? primaryVideoRef.current
          : standbyVideoRef.current;
      const standbyProxy =
        activeDeckRef.current === 0
          ? standbyVideoRef.current
          : primaryVideoRef.current;
      if (
        (activeProxy && activeProxy.readyState >= 1) ||
        (standbyProxy && standbyProxy.readyState >= 2)
      ) {
        if (activeProxy && activeProxy.readyState < 3) {
          setIsBuffering(true);
        }
        // Seek the persistent proxy deck immediately to the clip's start
        if (activeProxy && effectivePlayerMode !== "proxy") {
          activeProxy.muted = isMuted;
          activeProxy.currentTime = targetSeg.start_sec;
          setCurrentTime(targetSeg.start_sec);
          isPlayingRef.current = true;
          void activeProxy.play().catch(() => {
            if (activeProxy.paused) {
              isPlayingRef.current = false;
              setIsPlaying(false);
            }
            setIsBuffering(false);
          });
        } else {
          seekProxyToSegment(clampedIdx, targetSeg.start_sec, true);
        }
      } else {
        pendingSeekRef.current = { time: targetSeg.start_sec, autoPlay: true };
        setCurrentTime(targetSeg.start_sec);
        setIsBuffering(true);
      }
    },
    [
      effectivePlayerMode,
      activeClip?.id,
      words,
      resolvedMaxExportRes,
      isMuted,
      scrollTranscriptToTime,
      seekProxyToSegment,
    ],
  );

  const handlePreviewClip = useCallback(
    (clip: ClipItem, modeOverride?: "proxy" | "rendered") => {
      handlePreviewSegment(clip, 0, modeOverride);
    },
    [handlePreviewSegment],
  );

  const switchClipsView = useCallback((nextView: ClipsViewMode) => {
    if (nextView === "grid") {
      primaryVideoRef.current?.pause();
      standbyVideoRef.current?.pause();
      renderedVideoRef.current?.pause();
      isPlayingRef.current = false;
      setIsPlaying(false);
      setIsBuffering(false);
    }
    setClipsViewMode(nextView);
  }, []);

  const handleOpenClipInEditor = useCallback(
    (clipId: string) => {
      const target = clipsRef.current.find((c) => c.id === clipId);
      setSelectedClipId(clipId);
      if (target) {
        const isRemix =
          normalizeClipSegments(
            target.start_sec,
            target.end_sec,
            target.segments,
          ).length > 1;
        setRightTab(isRemix ? "remixed" : "single");
        setClipsViewMode("list");
        // Immediately load the clicked grid clip in the left player at its start
        handlePreviewClip(target);
        return;
      }
      setClipsViewMode("list");
    },
    [handlePreviewClip],
  );

  const handleTogglePlayClip = useCallback(() => {
    const video = getActiveVideo();
    if (!video || !activeClip) return;
    if (!video.paused) {
      primaryVideoRef.current?.pause();
      standbyVideoRef.current?.pause();
      renderedVideoRef.current?.pause();
      isPlayingRef.current = false;
      setIsPlaying(false);
      setIsBuffering(false);
      return;
    }
    // Unlock autoplay on the standby deck inside the user's click gesture
    const standby = getStandbyVideo();
    if (standby && standby !== video && standby.paused) {
      standby.muted = true;
      void standby
        .play()
        .then(() => {
          if (getActiveVideo() !== standby) {
            standby.pause();
          }
        })
        .catch(() => {});
    }
    if (effectivePlayerMode === "proxy" && activeSegments.length > 0) {
      setClipBoundedMode(true);
      const curIdx = Math.min(
        Math.max(0, activeSegmentIndexRef.current),
        activeSegments.length - 1,
      );
      const curSeg = activeSegments[curIdx]!;
      const lastSeg = activeSegments[activeSegments.length - 1]!;
      const atClipEnd =
        curIdx === activeSegments.length - 1 &&
        video.currentTime >= lastSeg.end_sec - 0.08;
      if (atClipEnd) {
        if (video.readyState < 3) setIsBuffering(true);
        seekProxyToSegment(0, activeSegments[0]!.start_sec, true);
        return;
      }
      if (
        video.currentTime < curSeg.start_sec - 0.15 ||
        video.currentTime >= curSeg.end_sec - 0.05
      ) {
        if (video.readyState < 3) setIsBuffering(true);
        seekProxyToSegment(curIdx, curSeg.start_sec, true);
        return;
      }
      preloadStandbyAt(getNextPreloadTime(curIdx));
    }
    if (video.readyState < 3) {
      setIsBuffering(true);
    }
    isPlayingRef.current = true;
    const playPromise = video.play();
    if (playPromise && typeof playPromise.then === "function") {
      void playPromise
        .then(() => {
          if (getActiveVideo() === video) {
            setIsPlaying(!video.paused);
            if (!video.paused && video.readyState >= 3) {
              setIsBuffering(false);
            }
          }
        })
        .catch((err: unknown) => {
          const name = (err as { name?: string })?.name;
          if (name !== "AbortError") {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsBuffering(false);
          }
        });
    } else {
      setIsPlaying(!video.paused);
    }
  }, [
    activeClip,
    activeSegments,
    effectivePlayerMode,
    getActiveVideo,
    getStandbyVideo,
    getNextPreloadTime,
    preloadStandbyAt,
    seekProxyToSegment,
  ]);

  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);

  useEffect(() => {
    if (!openClipMenuId) return;
    const onDocClick = () => setOpenClipMenuId(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenClipMenuId(null);
    };
    window.addEventListener("click", onDocClick);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", onDocClick);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openClipMenuId]);

  const patchClip = async (clipId: string, patch: ClipPatch): Promise<boolean> => {
    const snapshot = clipsRef.current.find((c) => c.id === clipId);
    const version = (patchVersionsRef.current[clipId] ?? 0) + 1;
    patchVersionsRef.current[clipId] = version;

    // Do not optimistically overwrite title before DB confirms manual edits / restores / regens
    const isTitleAction =
      patch.title !== undefined ||
      patch.title_option_style !== undefined ||
      patch.restore_ai_title === true ||
      patch.regenerate_title_options === true;

    if (snapshot && !isTitleAction) {
      const optimistic = applyOptimisticClipPatch(snapshot, patch);
      clipsRef.current = clipsRef.current.map((c) =>
        c.id === clipId ? optimistic : c,
      );
      setClips((prev) =>
        prev.map((c) => (c.id === clipId ? optimistic : c)),
      );
      // Immediately switch back to live proxy preview when editing an exported clip
      if (
        activeClip?.id === clipId &&
        effectivePlayerMode === "rendered" &&
        isClipPatchRenderAffecting(patch)
      ) {
        renderedVideoRef.current?.pause();
        setPlayerMode("proxy");
        setIsPlaying(false);
        const segs = normalizeClipSegments(
          optimistic.start_sec,
          optimistic.end_sec,
          optimistic.segments,
        );
        if (segs[0]) {
          activeSegmentIndexRef.current = 0;
          setTrackedSegmentIndex(0);
          const activeProxy =
            activeDeckRef.current === 0
              ? primaryVideoRef.current
              : standbyVideoRef.current;
          if (activeProxy && activeProxy.readyState >= 1) {
            activeProxy.currentTime = segs[0].start_sec;
            setCurrentTime(segs[0].start_sec);
          } else {
            pendingSeekRef.current = { time: segs[0].start_sec, autoPlay: false };
          }
        }
      }
    }

    const isBoundaryPatch =
      patch.segments !== undefined ||
      patch.start_sec !== undefined ||
      patch.end_sec !== undefined ||
      patch.start_ms !== undefined ||
      patch.end_ms !== undefined ||
      patch.reset_boundaries === true ||
      patch.transitions !== undefined;

    setSavingClipId(clipId);
    if (isBoundaryPatch) {
      setBoundarySaveState("saving");
    }
    setClipActionError((prev) => {
      const next = { ...prev };
      delete next[clipId];
      return next;
    });
    try {
      const res = await fetch(`/api/clips/${clipId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...patch,
          expected_field_versions: snapshot?.field_versions ?? {},
        }),
      });
      if (patchVersionsRef.current[clipId] !== version) return false;
      if (res.ok) {
        const data = (await res.json()) as {
          clip: ClipItem;
          split_screen_plan_queued?: boolean;
        };
        setClips((prev) =>
          prev.map((c) => (c.id === clipId ? { ...c, ...data.clip } : c)),
        );
        if (data.split_screen_plan_queued) {
          setSplitScreenPlanStatus((prev) => ({
            ...prev,
            [clipId]: "computing",
          }));
        }
        if (isBoundaryPatch) {
          setBoundarySaveState("saved");
        }
        return true;
      } else {
        const err = (await res.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
        };
        if (snapshot) {
          setClips((prev) =>
            prev.map((c) => (c.id === clipId ? snapshot : c)),
          );
        }
        if (isBoundaryPatch) {
          setBoundarySaveState("idle");
        }
        if (res.status === 409 || err.code === "CLIP_CONFLICT") {
          setClipActionError((prev) => ({
            ...prev,
            [clipId]: err.error || "This clip was changed by someone else",
          }));
          await loadProject();
        } else if (err.error) {
          setClipActionError((prev) => ({ ...prev, [clipId]: err.error! }));
        }
        return false;
      }
    } catch {
      if (patchVersionsRef.current[clipId] === version && snapshot) {
        setClips((prev) =>
          prev.map((c) => (c.id === clipId ? snapshot : c)),
        );
        if (isBoundaryPatch) {
          setBoundarySaveState("idle");
        }
        setClipActionError((prev) => ({
          ...prev,
          [clipId]: "Failed to save clip update. Please try again.",
        }));
      }
      return false;
    } finally {
      setSavingClipId((curr) => (curr === clipId ? null : curr));
    }
  };

  const commitTranscriptWords = useCallback(
    async (
      nextWords: WordToken[],
      opts?: {
        editOp?: TranscriptEditOp;
        pushUndo?: {
          prevWords: WordToken[];
          label: string;
          inverseEditOp?: TranscriptEditOp;
        };
      },
    ): Promise<boolean> => {
      const prevWords = words;
      setTranscriptConflictNotice(null);
      setWords(nextWords);
      setTranscriptSaveState("saving");
      try {
        const res = await fetch(`/api/projects/${projectId}/transcript`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            words: nextWords,
            expected_updated_at: transcriptUpdatedAtRef.current,
            ...(opts?.editOp ? { edit_op: opts.editOp } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
          words?: WordToken[];
          updated_at?: string;
          edited_clip_ids?: string[];
          updated_clips?: Array<{
            id: string;
            start_sec: number;
            end_sec: number;
            segments: ClipSegment[];
            edited_since_export?: boolean;
          }>;
        };

        if (res.status === 409 || data.code === "TRANSCRIPT_CONFLICT") {
          setWords(prevWords);
          setWordUndoStack([]);
          setWordEditRange(null);
          setEditingWordIdx(null);
          setTranscriptSaveState("idle");
          setTranscriptConflictNotice(
            data.error ||
              "The transcript was updated in another tab or by a teammate. Reloaded the latest version so newer edits weren't lost.",
          );
          await loadProject();
          return false;
        }

        if (!res.ok) {
          setWords(prevWords);
          setTranscriptSaveState("idle");
          setTranscriptConflictNotice(
            data.error || "Failed to save word edit. Please try again.",
          );
          return false;
        }

        if (typeof data.updated_at === "string") {
          transcriptUpdatedAtRef.current = data.updated_at;
        }
        if (Array.isArray(data.words)) {
          setWords(data.words);
        }
        if (opts?.pushUndo) {
          const entry = opts.pushUndo;
          setWordUndoStack((prev) => [
            ...prev.slice(-24),
            {
              words: entry.prevWords,
              label: entry.label,
              inverseEditOp: entry.inverseEditOp,
            },
          ]);
        }

        const updatedById = new Map(
          (data.updated_clips ?? []).map((u) => [u.id, u]),
        );
        const editedSet = new Set(data.edited_clip_ids ?? []);
        if (updatedById.size > 0 || editedSet.size > 0) {
          setClips((prev) =>
            prev.map((c) => {
              const u = updatedById.get(c.id);
              const markedEdited = editedSet.has(c.id);
              if (!u && !markedEdited) return c;
              return {
                ...c,
                ...(u
                  ? {
                      start_sec: u.start_sec,
                      end_sec: u.end_sec,
                      segments: u.segments,
                    }
                  : {}),
                ...(markedEdited || u?.edited_since_export
                  ? { edited_since_export: true }
                  : {}),
              };
            }),
          );
          if (
            activeClip &&
            (editedSet.has(activeClip.id) || updatedById.has(activeClip.id)) &&
            effectivePlayerMode === "rendered"
          ) {
            renderedVideoRef.current?.pause();
            setPlayerMode("proxy");
            setIsPlaying(false);
          }
        }
        setTranscriptSaveState("saved");
        return true;
      } catch {
        setWords(prevWords);
        setTranscriptSaveState("idle");
        setTranscriptConflictNotice(
          "Connection problem while saving word edit. Please try again.",
        );
        return false;
      }
    },
    [words, projectId, loadProject, activeClip, effectivePlayerMode],
  );

  const handleSaveWordEdit = async (idx: number, rawText: string) => {
    if (wordEditCancelRef.current) {
      wordEditCancelRef.current = false;
      return;
    }
    setEditingWordIdx(null);
    const res = renameWordToken(words, idx, rawText);
    if (!res.changed) return;
    const prevWord = words[idx]?.w ?? "";
    const ok = await commitTranscriptWords(res.words, {
      pushUndo: {
        prevWords: words,
        label: `Rename "${prevWord}"`,
      },
    });
    if (ok) {
      setWordEditDraftText(rawText.trim());
    }
  };

  const handleMergeSelectedWords = async (
    startIdx: number,
    endIdx: number,
    replacementText: string,
  ) => {
    const res = mergeWordRange(words, startIdx, endIdx, replacementText);
    if (!res.changed || !res.editOp) return;
    const prevSnippet = words
      .slice(Math.min(startIdx, endIdx), Math.max(startIdx, endIdx) + 1)
      .map((w) => w.w)
      .join(" ");
    const addedCount = Math.abs(endIdx - startIdx);
    const lo = Math.min(startIdx, endIdx);
    const ok = await commitTranscriptWords(res.words, {
      editOp: res.editOp,
      pushUndo: {
        prevWords: words,
        label: `Merge "${prevSnippet}"`,
        inverseEditOp: {
          kind: "split",
          idx: lo,
          addedCount,
        },
      },
    });
    if (ok) {
      setWordEditRange({ startIdx: lo, endIdx: lo });
      setWordEditDraftText(replacementText.trim());
    }
  };

  const handleSplitSelectedWord = async (idx: number, splitText: string) => {
    const res = splitWordToken(words, idx, splitText);
    if (!res.changed || !res.editOp || res.editOp.kind !== "split") return;
    const prevWord = words[idx];
    const endIdx = idx + res.editOp.addedCount;
    const ok = await commitTranscriptWords(res.words, {
      editOp: res.editOp,
      pushUndo: {
        prevWords: words,
        label: `Split "${prevWord?.w ?? ""}"`,
        inverseEditOp: prevWord
          ? {
              kind: "merge",
              startIdx: idx,
              endIdx,
              mergedStartSec: prevWord.s,
              mergedEndSec: prevWord.e,
            }
          : undefined,
      },
    });
    if (ok) {
      setWordEditRange({ startIdx: idx, endIdx });
      setWordEditDraftText(
        res.words
          .slice(idx, endIdx + 1)
          .map((w) => w.w)
          .join(" "),
      );
    }
  };

  const handleToggleHideSelectedWords = async (
    startIdx: number,
    endIdx: number,
    hidden?: boolean,
  ) => {
    const res = setWordRangeHidden(words, startIdx, endIdx, hidden);
    if (!res.changed) return;
    const lo = Math.min(startIdx, endIdx);
    const hi = Math.max(startIdx, endIdx);
    const isHiding = Boolean(res.words[lo]?.hidden);
    const count = hi - lo + 1;
    await commitTranscriptWords(res.words, {
      pushUndo: {
        prevWords: words,
        label: isHiding
          ? `Hide ${count === 1 ? `"${words[lo]?.w ?? ""}"` : `${count} words`}`
          : `Show ${count === 1 ? `"${words[lo]?.w ?? ""}"` : `${count} words`}`,
      },
    });
  };

  const handleUndoWordEdit = useCallback(async () => {
    if (wordUndoStack.length === 0 || transcriptSaveState === "saving") return;
    const last = wordUndoStack[wordUndoStack.length - 1]!;
    const ok = await commitTranscriptWords(last.words, {
      editOp: last.inverseEditOp,
    });
    if (ok) {
      setWordUndoStack((prev) => prev.slice(0, -1));
      setWordEditRange(null);
      setEditingWordIdx(null);
    }
  }, [wordUndoStack, transcriptSaveState, commitTranscriptWords]);

  useEffect(() => {
    if (trimMode !== "edit_words") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (wordUndoStack.length > 0) {
          e.preventDefault();
          void handleUndoWordEdit();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [trimMode, wordUndoStack.length, handleUndoWordEdit]);

  const handleAddCutAtTime = (rawStartSec: number) => {
    if (!activeClip) return;
    const maxMediaEnd =
      project?.duration_sec ??
      words[words.length - 1]?.e ??
      rawStartSec + 12;
    const startSec = Math.max(
      0,
      Number(Math.min(rawStartSec, Math.max(0, maxMediaEnd - 1)).toFixed(3)),
    );
    const desiredEnd = Math.min(maxMediaEnd, startSec + 10);
    const startIdx = Math.max(
      0,
      words.findIndex((w) => w.e > startSec),
    );
    let endIdx = words.findIndex((w) => w.e >= desiredEnd);
    if (endIdx === -1) endIdx = words.length - 1;
    if (endIdx < startIdx) endIdx = startIdx;

    // Expand to a complete sentence boundary so manual cuts never transition mid-sentence
    const expanded =
      words.length > 0 && timingInspection.isValid
        ? expandToCompleteSentenceBounds(words, startIdx, endIdx, {
            maxBackWords: 0,
            maxForwardWords: 40,
          })
        : { startIdx, endIdx };
    const rawEnd = words[expanded.endIdx]?.e ?? desiredEnd;
    const endSec = Number(
      Math.min(maxMediaEnd, Math.max(startSec + 2.0, rawEnd + 0.08)).toFixed(3),
    );

    const nextSegments = [
      ...activeSegments,
      { start_sec: startSec, end_sec: endSec },
    ];
    const newSegIdx = nextSegments.length - 1;
    setTrimMode("seek");
    if (nextSegments.length > 1) {
      setRightTab("remixed");
    }
    void patchClip(activeClip.id, { segments: nextSegments });
    seekProxyToSegment(newSegIdx, startSec, false);
  };

  const handleCancelExport = async (clipId: string) => {
    if (cancellingExportClipId === clipId) return;
    setCancellingExportClipId(clipId);
    setClipActionError((prev) => {
      const next = { ...prev };
      delete next[clipId];
      return next;
    });
    try {
      const res = await fetch(`/api/clips/${clipId}/render/cancel`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: "cancelled" | "already_completed" | "not_running";
        clipStatus?: ClipStatus;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || "Could not cancel export");
      }
      setConfirmCancelExportClipId(null);
      setRenderProgress((prev) => {
        const next = { ...prev };
        delete next[clipId];
        return next;
      });
      setRenderQueuedSince((prev) => {
        const next = { ...prev };
        delete next[clipId];
        return next;
      });

      if (data.status === "already_completed") {
        setCancelledExportNotice((prev) => ({
          ...prev,
          [clipId]: "Export finished just before cancellation.",
        }));
        await loadProject();
        return;
      }

      if (data.clipStatus) {
        setClips((prev) =>
          prev.map((c) =>
            c.id === clipId
              ? { ...c, status: data.clipStatus!, error_message: null }
              : c,
          ),
        );
      }
      setCancelledExportNotice((prev) => ({
        ...prev,
        [clipId]: "Export cancelled",
      }));
      setTimeout(() => {
        setCancelledExportNotice((prev) => {
          if (prev[clipId] !== "Export cancelled") return prev;
          const next = { ...prev };
          delete next[clipId];
          return next;
        });
      }, 5000);
      await loadProject();
    } catch (err) {
      setClipActionError((prev) => ({
        ...prev,
        [clipId]:
          err instanceof Error ? err.message : "Could not cancel export",
      }));
    } finally {
      setCancellingExportClipId(null);
    }
  };

  const handleDeleteClip = async (clipId: string) => {
    setDeletingClipId(clipId);
    try {
      const res = await fetch(`/api/clips/${clipId}`, { method: "DELETE" });
      if (!res.ok) return;
      setConfirmDeleteClipId(null);
      setClips((prev) => {
        const remaining = prev.filter((c) => c.id !== clipId);
        if (selectedClipId === clipId) {
          setSelectedClipId(remaining[0]?.id ?? null);
        }
        return remaining;
      });
    } finally {
      setDeletingClipId(null);
    }
  };

  const searchMatches = useMemo(
    () => findTranscriptMatches(words, transcriptSearchQuery),
    [words, transcriptSearchQuery],
  );

  const searchMatchWordSet = useMemo(() => {
    const set = new Set<number>();
    for (const m of searchMatches) {
      for (let i = m.startIndex; i <= m.endIndex; i += 1) {
        set.add(i);
      }
    }
    return set;
  }, [searchMatches]);

  const activeSearchWordSet = useMemo(() => {
    const set = new Set<number>();
    const match = searchMatches[activeSearchMatchIdx];
    if (!match) return set;
    for (let i = match.startIndex; i <= match.endIndex; i += 1) {
      set.add(i);
    }
    return set;
  }, [searchMatches, activeSearchMatchIdx]);

  useEffect(() => {
    setActiveSearchMatchIdx(0);
  }, [transcriptSearchQuery]);

  const jumpToSearchMatch = useCallback(
    (nextIdx: number) => {
      if (searchMatches.length === 0) return;
      const wrapped =
        ((nextIdx % searchMatches.length) + searchMatches.length) %
        searchMatches.length;
      setActiveSearchMatchIdx(wrapped);
      const match = searchMatches[wrapped]!;
      const targetWord = words[match.startIndex];
      if (!targetWord) return;

      const container = transcriptContainerRef.current;
      const el = container?.querySelector<HTMLElement>(
        `[data-word-idx="${match.startIndex}"]`,
      );
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }

      const matchSegIdx = activeSegments.findIndex(
        (s) =>
          targetWord.s >= s.start_sec - 0.05 &&
          targetWord.e <= s.end_sec + 0.05,
      );
      const withinActive = matchSegIdx !== -1;

      if (effectivePlayerMode === "rendered") {
        setClipBoundedMode(withinActive);
        pendingSeekRef.current = { time: targetWord.s, autoPlay: false };
        setPlayerMode("proxy");
        setCurrentTime(targetWord.s);
      } else if (getActiveVideo()) {
        const activeVideo = getActiveVideo()!;
        setClipBoundedMode(withinActive);
        if (withinActive) {
          seekProxyToSegment(matchSegIdx, targetWord.s, !activeVideo.paused);
        } else {
          seekingTargetRef.current = null;
          activeVideo.currentTime = targetWord.s;
          setCurrentTime(targetWord.s);
        }
      } else {
        setCurrentTime(targetWord.s);
      }
    },
    [
      searchMatches,
      words,
      activeSegments,
      effectivePlayerMode,
      getActiveVideo,
      seekProxyToSegment,
    ],
  );

  const activeClipCleanPreview = useMemo(
    () =>
      activeClip && words.length > 0
        ? cleanClipSilencesAndFillers(words, activeSegments)
        : null,
    [activeClip, words, activeSegments],
  );

  const handleCreateManualClip = async () => {
    if (!newClipRange || newClipRange.endIdx === null || isCreatingClip) return;
    const startWord = words[newClipRange.startIdx];
    const endWord = words[newClipRange.endIdx];
    if (!startWord || !endWord) return;

    const startSec = Number(startWord.s.toFixed(3));
    const endSec = Number(endWord.e.toFixed(3));
    if (endSec - startSec < 0.6) {
      setNewClipError("Select at least 0.6 seconds of speech for a new clip.");
      return;
    }

    const autoTitle = words
      .slice(newClipRange.startIdx, Math.min(newClipRange.endIdx + 1, newClipRange.startIdx + 7))
      .map((w) => w.w)
      .join(" ")
      .replace(/[,.;:!?]+$/g, "")
      .trim()
      .slice(0, 80);

    setIsCreatingClip(true);
    setNewClipError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: newClipTitle.trim() || autoTitle || "Manual Clip",
          start_sec: startSec,
          end_sec: endSec,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        clip?: ClipItem;
        error?: string;
      };
      if (!res.ok || !data.clip) {
        throw new Error(data.error || "Failed to create clip");
      }
      const created = data.clip;
      setClips((prev) =>
        [...prev, created].sort((a, b) => a.start_sec - b.start_sec),
      );
      lastSyncedClipIdRef.current = created.id;
      setSelectedClipId(created.id);
      setRightTab("single");
      setClipBoundedMode(true);
      setTrimMode("seek");
      setNewClipRange(null);
      setNewClipTitle("");
      setNewClipTitleEdited(false);
      if (effectivePlayerMode === "rendered") {
        pendingSeekRef.current = { time: startSec, autoPlay: false };
        setPlayerMode("proxy");
        setCurrentTime(startSec);
      } else {
        seekProxyToSegment(0, startSec, false);
      }
    } catch (err) {
      setNewClipError(
        err instanceof Error ? err.message : "Failed to create clip",
      );
    } finally {
      setIsCreatingClip(false);
    }
  };

  const handleCleanActiveClip = async () => {
    if (!activeClip || !activeClipCleanPreview?.changed || isCleaningClip) return;
    const clipId = activeClip.id;
    const prevSegments = activeSegments.map((s) => ({ ...s }));
    const parts: string[] = [];
    if (activeClipCleanPreview.removedFillers > 0) {
      parts.push(
        `${activeClipCleanPreview.removedFillers} filler${activeClipCleanPreview.removedFillers === 1 ? "" : "s"}`,
      );
    }
    if (activeClipCleanPreview.removedPauses > 0) {
      parts.push(
        `${activeClipCleanPreview.removedPauses} pause${activeClipCleanPreview.removedPauses === 1 ? "" : "s"}`,
      );
    }
    const summary = `Removed ${parts.join(" & ")} (-${activeClipCleanPreview.removedSec.toFixed(1)}s) · 0 credits`;

    setIsCleaningClip(true);
    try {
      setCleanUndoByClipId((prev) => ({
        ...prev,
        [clipId]: { prevSegments, summary },
      }));
      if (activeClipCleanPreview.segments.length > 1) {
        setRightTab("remixed");
      }
      await patchClip(clipId, { segments: activeClipCleanPreview.segments });
      const firstStart = activeClipCleanPreview.segments[0]?.start_sec;
      if (firstStart !== undefined) {
        seekProxyToSegment(0, firstStart, false);
      }
    } finally {
      setIsCleaningClip(false);
    }
  };

  const handleUndoCleanClip = async (clipId: string) => {
    const entry = cleanUndoByClipId[clipId];
    if (!entry || isCleaningClip) return;
    setIsCleaningClip(true);
    try {
      setRightTab(entry.prevSegments.length > 1 ? "remixed" : "single");
      await patchClip(clipId, { segments: entry.prevSegments });
      setCleanUndoByClipId((prev) => {
        const next = { ...prev };
        delete next[clipId];
        return next;
      });
      const firstStart = entry.prevSegments[0]?.start_sec;
      if (firstStart !== undefined) {
        seekProxyToSegment(0, firstStart, false);
      }
    } finally {
      setIsCleaningClip(false);
    }
  };

  const handleWordClick = (
    token: WordToken,
    idx: number,
    event?: { shiftKey?: boolean },
  ) => {
    if (trimMode === "new_clip") {
      if (newClipRange === null || newClipRange.endIdx !== null) {
        setNewClipRange({ startIdx: idx, endIdx: null });
        setNewClipError(null);
        setNewClipTitle("");
        setNewClipTitleEdited(false);
        return;
      }
      const lo = Math.min(newClipRange.startIdx, idx);
      const hi = Math.max(newClipRange.startIdx, idx);
      const startWord = words[lo];
      const endWord = words[hi];
      if (!startWord || !endWord) return;
      if (endWord.e - startWord.s < 0.6) {
        setNewClipError("Selection is too short. Pick an ending word at least 0.6s away.");
        return;
      }
      setNewClipError(null);
      setNewClipRange({ startIdx: lo, endIdx: hi });
      if (!newClipTitleEdited) {
        const suggested = words
          .slice(lo, Math.min(hi + 1, lo + 7))
          .map((w) => w.w)
          .join(" ")
          .replace(/[,.;:!?]+$/g, "")
          .trim()
          .slice(0, 80);
        setNewClipTitle(suggested);
      }
      if (effectivePlayerMode === "rendered") {
        setClipBoundedMode(false);
        pendingSeekRef.current = { time: startWord.s, autoPlay: false };
        setPlayerMode("proxy");
        setCurrentTime(startWord.s);
      } else if (getActiveVideo()) {
        setClipBoundedMode(false);
        seekingTargetRef.current = null;
        getActiveVideo()!.currentTime = startWord.s;
        setCurrentTime(startWord.s);
      } else {
        setCurrentTime(startWord.s);
      }
      return;
    }

    if (trimMode === "edit_words") {
      wordEditCancelRef.current = false;
      setEditingWordIdx(null);
      setTranscriptConflictNotice(null);
      if (event?.shiftKey && wordEditRange !== null) {
        const lo = Math.min(wordEditRange.startIdx, idx);
        const hi = Math.max(wordEditRange.endIdx, idx);
        setWordEditRange({ startIdx: lo, endIdx: hi });
        // Default merge text to the first word if user already renamed it (e.g. "Nvidia" + "video" -> "Nvidia")
        // or the joined phrase if distinct words
        setWordEditDraftText(words[lo]?.w ?? token.w);
      } else {
        setWordEditRange({ startIdx: idx, endIdx: idx });
        setWordEditDraftText(token.w);
      }
      return;
    }

    if (trimMode === "add_cut") {
      handleAddCutAtTime(token.s);
      return;
    }

    const matchIdx = activeSegments.findIndex(
      (s) => token.s >= s.start_sec - 0.05 && token.e <= s.end_sec + 0.05,
    );
    const withinActive = matchIdx !== -1;

    if (effectivePlayerMode === "rendered") {
      setClipBoundedMode(withinActive);
      pendingSeekRef.current = { time: token.s, autoPlay: true };
      setPlayerMode("proxy");
      setCurrentTime(token.s);
    } else if (getActiveVideo()) {
      const activeVideo = getActiveVideo()!;
      if (trimMode === "seek") {
        setClipBoundedMode(withinActive);
      }
      if (withinActive) {
        seekProxyToSegment(matchIdx, token.s, !activeVideo.paused);
      } else {
        seekingTargetRef.current = null;
        activeVideo.currentTime = token.s;
        setCurrentTime(token.s);
      }
    } else {
      setCurrentTime(token.s);
    }

    if (!activeClip || activeSegments.length === 0) return;

    const targetCutIdx = Math.min(
      Math.max(0, activeCutIndex),
      activeSegments.length - 1,
    );
    const targetSeg = activeSegments[targetCutIdx]!;

    if (trimMode === "set_start") {
      if (timingInspection.isValid && token.s < targetSeg.end_sec - 0.25) {
        const snapped = snapManualBoundaryEdit(words, token.s, targetSeg.end_sec, {
          sourceDurationSec: project?.duration_sec,
          granularityHint: transcriptGranularity,
          startIdx: idx,
        });
        if (snapped && targetSeg.end_sec > snapped.startSec + 0.25) {
          const nextSegs = activeSegments.map((s, sIdx) =>
            sIdx === targetCutIdx
              ? {
                  ...s,
                  start_sec: snapped.startSec,
                  end_sec: targetSeg.end_sec,
                  start_word_idx: idx,
                  manual_start: true,
                }
              : s,
          );
          void patchClip(activeClip.id, { segments: nextSegs });
          seekProxyToSegment(targetCutIdx, snapped.startSec, false);
        }
      }
      setTrimMode("seek");
    } else if (trimMode === "set_end") {
      if (timingInspection.isValid && token.e > targetSeg.start_sec + 0.25) {
        const snapped = snapManualBoundaryEdit(words, targetSeg.start_sec, token.e, {
          sourceDurationSec: project?.duration_sec,
          granularityHint: transcriptGranularity,
          endIdx: idx,
        });
        if (snapped && snapped.endSec > targetSeg.start_sec + 0.25) {
          const nextSegs = activeSegments.map((s, sIdx) =>
            sIdx === targetCutIdx
              ? {
                  ...s,
                  start_sec: targetSeg.start_sec,
                  end_sec: snapped.endSec,
                  end_word_idx: idx,
                }
              : s,
          );
          void patchClip(activeClip.id, { segments: nextSegs });
        }
      }
      setTrimMode("seek");
    }
  };

  const handleDropTranscriptHandle = (token: WordToken, idx: number) => {
    const mode = dragHandleMode;
    setDragHandleMode(null);
    if (!mode || !activeClip || activeSegments.length === 0 || !timingInspection.isValid) return;

    const targetCutIdx = Math.min(
      Math.max(0, activeCutIndex),
      activeSegments.length - 1,
    );
    const targetSeg = activeSegments[targetCutIdx]!;
    if (mode === "start" && token.s < targetSeg.end_sec - 0.25) {
      const snapped = snapManualBoundaryEdit(words, token.s, targetSeg.end_sec, {
        sourceDurationSec: project?.duration_sec,
        granularityHint: transcriptGranularity,
        startIdx: idx,
      });
      if (snapped && targetSeg.end_sec > snapped.startSec + 0.25) {
        const nextSegs = activeSegments.map((s, sIdx) =>
          sIdx === targetCutIdx
            ? {
                ...s,
                start_sec: snapped.startSec,
                end_sec: targetSeg.end_sec,
                start_word_idx: idx,
                manual_start: true,
              }
            : s,
        );
        void patchClip(activeClip.id, { segments: nextSegs });
        seekProxyToSegment(targetCutIdx, snapped.startSec, false);
      }
    } else if (mode === "end" && token.e > targetSeg.start_sec + 0.25) {
      const snapped = snapManualBoundaryEdit(words, targetSeg.start_sec, token.e, {
        sourceDurationSec: project?.duration_sec,
        granularityHint: transcriptGranularity,
        endIdx: idx,
      });
      if (snapped && snapped.endSec > targetSeg.start_sec + 0.25) {
        const nextSegs = activeSegments.map((s, sIdx) =>
          sIdx === targetCutIdx
            ? {
                ...s,
                start_sec: targetSeg.start_sec,
                end_sec: snapped.endSec,
                end_word_idx: idx,
              }
            : s,
        );
        void patchClip(activeClip.id, { segments: nextSegs });
      }
    }
  };

  const handleNudgeBoundary = (side: "start" | "end", deltaSec: number) => {
    if (!activeClip || activeSegments.length === 0) return;
    const targetCutIdx = Math.min(
      Math.max(0, activeCutIndex),
      activeSegments.length - 1,
    );
    const targetSeg = activeSegments[targetCutIdx]!;
    const maxMediaEnd =
      project?.duration_sec ??
      words[words.length - 1]?.e ??
      targetSeg.end_sec + 5;

    let nextStart = targetSeg.start_sec;
    let nextEnd = targetSeg.end_sec;
    if (side === "start") {
      nextStart = Number(
        Math.max(0, Math.min(targetSeg.end_sec - 0.25, targetSeg.start_sec + deltaSec)).toFixed(3),
      );
      if (Math.abs(nextStart - targetSeg.start_sec) < 0.001) return;
    } else {
      nextEnd = Number(
        Math.min(maxMediaEnd, Math.max(targetSeg.start_sec + 0.25, targetSeg.end_sec + deltaSec)).toFixed(3),
      );
      if (Math.abs(nextEnd - targetSeg.end_sec) < 0.001) return;
    }

    const nextSegs = activeSegments.map((s, sIdx) => {
      if (sIdx !== targetCutIdx) return s;
      if (side === "start") {
        // Explicit hand-nudged start: clear stale start_word_idx and lock manual_start
        // so automatic snapping or word-index pinning never overrides the exact time.
        const { start_word_idx: _omit, ...rest } = s;
        void _omit;
        return {
          ...rest,
          start_sec: nextStart,
          end_sec: nextEnd,
          manual_start: true,
        };
      }
      return { ...s, start_sec: nextStart, end_sec: nextEnd };
    });
    void patchClip(activeClip.id, { segments: nextSegs });
    if (side === "start") {
      seekProxyToSegment(targetCutIdx, nextStart, false);
    } else {
      seekProxyToSegment(
        targetCutIdx,
        Math.max(nextStart, Number((nextEnd - 1.5).toFixed(3))),
        false,
      );
    }
  };

  const handleResetBoundaries = () => {
    if (!activeClip) return;
    void patchClip(activeClip.id, { reset_boundaries: true });
    const origStartMs = activeClip.edit_data?.original_segments?.[0]?.start_ms;
    if (origStartMs !== undefined) {
      seekProxyToSegment(0, origStartMs / 1000, false);
    }
  };

  const handleSetTransitionMode = (cutIndex: number, mode: TransitionMode) => {
    if (!activeClip || activeSegments.length < 2) return;
    const existing = normalizeCutTransitions(
      activeClip.edit_data?.transitions,
      activeSegments.length,
    ).filter((t) => t.cut_index !== cutIndex);
    const updatedEntry: CutTransitionSetting =
      mode === "audio_crossfade"
        ? {
            cut_index: cutIndex,
            mode: "audio_crossfade",
            crossfade_ms: DEFAULT_AUDIO_CROSSFADE_MS,
          }
        : { cut_index: cutIndex, mode: "hard_cut" };
    const next: CutTransitionSetting[] = [...existing, updatedEntry].sort(
      (a, b) => a.cut_index - b.cut_index,
    );
    void patchClip(activeClip.id, { transitions: next });
  };

  const handleAuditionTransition = (cutIndex: number) => {
    if (!activeClip || cutIndex < 0 || cutIndex >= activeSegments.length - 1) {
      return;
    }
    const outSeg = activeSegments[cutIndex]!;
    const previewStart = Math.max(
      outSeg.start_sec,
      Number((outSeg.end_sec - 2.5).toFixed(3)),
    );
    setClipBoundedMode(true);
    if (effectivePlayerMode === "rendered") {
      pendingSeekRef.current = { time: previewStart, autoPlay: true };
      setPlayerMode("proxy");
      setCurrentTime(previewStart);
      return;
    }
    const video = getActiveVideo();
    if (video) {
      video.playbackRate = 1;
    }
    seekProxyToSegment(cutIndex, previewStart, true);
  };

  const handlePreviewClipEnding = () => {
    if (!activeClip || activeSegments.length === 0) return;
    const lastIdx = activeSegments.length - 1;
    const lastSeg = activeSegments[lastIdx]!;
    const previewStart = Math.max(
      lastSeg.start_sec,
      Number((lastSeg.end_sec - 3.5).toFixed(3)),
    );
    setClipBoundedMode(true);
    if (effectivePlayerMode === "rendered") {
      pendingSeekRef.current = { time: previewStart, autoPlay: true };
      setPlayerMode("proxy");
      setCurrentTime(previewStart);
      return;
    }
    const video = getActiveVideo();
    if (video) {
      video.playbackRate = 1;
    }
    seekProxyToSegment(lastIdx, previewStart, true);
  };

  const handleRestoreOutgoingPause = (cutIndex: number) => {
    if (!activeClip || !timingInspection.isValid) return;
    const targetSeg = activeSegments[cutIndex];
    if (!targetSeg) return;
    const restored = computeRestorePauseBounds(words, targetSeg, "end", {
      sourceDurationSec: project?.duration_sec,
      granularityHint: transcriptGranularity,
    });
    if (!restored) return;
    const nextSegs = activeSegments.map((s, idx) =>
      idx === cutIndex
        ? { start_sec: restored.startSec, end_sec: restored.endSec }
        : s,
    );
    void patchClip(activeClip.id, { segments: nextSegs });
  };

  const handleExpandSentenceForCut = (
    cutIndex: number,
    direction: "preceding" | "following",
  ) => {
    if (!activeClip || !timingInspection.isValid) return;
    const targetSeg = activeSegments[cutIndex];
    if (!targetSeg) return;
    const expanded = computeSentenceExpansionBounds(
      words,
      targetSeg.start_sec,
      targetSeg.end_sec,
      direction,
      {
        sourceDurationSec: project?.duration_sec,
        granularityHint: transcriptGranularity,
      },
    );
    if (!expanded) return;
    const nextSegs = activeSegments.map((s, idx) =>
      idx === cutIndex
        ? { start_sec: expanded.startSec, end_sec: expanded.endSec }
        : s,
    );
    void patchClip(activeClip.id, { segments: nextSegs });
    seekProxyToSegment(
      cutIndex,
      direction === "preceding"
        ? expanded.startSec
        : Math.max(expanded.startSec, expanded.endSec - 2.5),
      false,
    );
  };

  const handleGeneratePackaging = async (
    clipId: string,
    platform?: TargetPlatform,
  ) => {
    setPackagingBusyClipId(clipId);
    setClipActionError((prev) => {
      const next = { ...prev };
      delete next[clipId];
      return next;
    });
    try {
      const res = await fetch(`/api/clips/${clipId}/packaging`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(platform ? { platform } : {}),
      });
      const data = (await res.json()) as {
        platform?: TargetPlatform;
        packaging?: ClipEditData["packaging"];
        error?: string;
      };
      if (!res.ok || !data.packaging) {
        throw new Error(data.error || "Failed to generate packaging");
      }
      if (data.platform) {
        setPackagingPlatformByClip((prev) => ({
          ...prev,
          [clipId]: data.platform!,
        }));
      }
      setClips((prev) =>
        prev.map((c) =>
          c.id === clipId && c.edit_data
            ? {
                ...c,
                edit_data: {
                  ...c.edit_data,
                  packaging: data.packaging!,
                },
              }
            : c,
        ),
      );
    } catch (err) {
      setClipActionError((prev) => ({
        ...prev,
        [clipId]: err instanceof Error ? err.message : "Packaging failed",
      }));
    } finally {
      setPackagingBusyClipId(null);
    }
  };

  const handleCopyPackaging = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPackagingKey(key);
      window.setTimeout(() => {
        setCopiedPackagingKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      // ignore clipboard failures in restricted contexts
    }
  };

  useEffect(() => {
    const queuedIds = clips
      .filter((c) => c.status === "queued")
      .map((c) => c.id);
    if (queuedIds.length === 0) return;
    setRenderQueuedSince((prev) => {
      let changed = false;
      const next = { ...prev };
      const now = Date.now();
      for (const cid of queuedIds) {
        if (!next[cid]) {
          next[cid] = now;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    const timer = setInterval(() => setRenderStuckClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [clips]);

  const handleTriggerRender = async (
    clipId: string,
    options?: { resolution?: ExportResolution; aspectRatio?: AspectRatio },
  ) => {
    setClipActionError((prev) => {
      const next = { ...prev };
      delete next[clipId];
      return next;
    });
    setRenderProgress((prev) => ({ ...prev, [clipId]: 1 }));
    setRenderQueuedSince((prev) => ({ ...prev, [clipId]: Date.now() }));
    setClips((prev) =>
      prev.map((c) =>
        c.id === clipId ? { ...c, status: "queued", error_message: null } : c,
      ),
    );
    try {
      const res = await fetch(`/api/clips/${clipId}/render`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolution: options?.resolution,
          aspect_ratio: options?.aspectRatio,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as {
          error?: string;
          queueState?: string;
        };
        if (res.status === 409 && err.queueState) {
          // Already queued or rendering — keep queued state and show notice without duplicating.
          setClipActionError((prev) => ({
            ...prev,
            [clipId]:
              err.error || "This clip is already queued or rendering.",
          }));
          return;
        }
        setClips((prev) =>
          prev.map((c) =>
            c.id === clipId
              ? {
                  ...c,
                  status: "failed",
                  error_message: err.error || "Failed to queue export.",
                }
              : c,
          ),
        );
        setClipActionError((prev) => ({
          ...prev,
          [clipId]: err.error || "Failed to queue export.",
        }));
      }
    } catch (networkErr) {
      const msg =
        networkErr instanceof Error
          ? networkErr.message
          : "Network error while starting export. Please check your connection and try again.";
      setClips((prev) =>
        prev.map((c) =>
          c.id === clipId ? { ...c, status: "failed", error_message: msg } : c,
        ),
      );
      setClipActionError((prev) => ({ ...prev, [clipId]: msg }));
    }
  };

  const handleRemixSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = remixPrompt.trim();
    if (!prompt || isRemixing) return;

    setRemixError(null);
    knownClipIdsRef.current = new Set(clips.map((c) => c.id));
    setIsRemixing(true);

    try {
      const res = await fetch(`/api/projects/${projectId}/remix`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, mode: "mix" }),
      });
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        throw new Error(err.error || "Failed to start remix");
      }
    } catch (err) {
      knownClipIdsRef.current = null;
      setIsRemixing(false);
      setRemixError(err instanceof Error ? err.message : "Remix failed");
    }
  };

  const activeStageIndex = project
    ? PIPELINE_STAGES.findIndex((s) => s.key === project.status)
    : -1;
  const isQueuedInPipeline =
    project?.queue_state === "waiting" || project?.queue_state === "delayed";
  const processingStuck = Boolean(
    isProcessingProject &&
      !isQueuedInPipeline &&
      stuckClock - lastProgressSignalAt > 90_000,
  );

  const effectivePlanTier: PlanTier = studioAccess?.effectivePlanTier ?? "free";
  const effectivePlanConfig = getPlanConfig(effectivePlanTier);
  const activeAspect: AspectRatio =
    activeClip?.edit_data?.output?.aspect ?? "9:16";
  const activeAspectCrop =
    activeClip?.edit_data?.reframe?.crops?.[activeAspect];
  const xOffsetRatio =
    activeAspectCrop?.x ?? activeClip?.crop_config?.xOffsetRatio ?? 0.5;
  const isMovingTrack = activeClip?.edit_data?.reframe?.moving_subject_track === true;
  const isAutoTrack =
    isMovingTrack || activeClip?.crop_config?.autoTrack === true;
  const activeExportKeyframes = activeClip?.edit_data?.reframe?.keyframes;
  const activeClipMatchesExport = useMemo(() => {
    if (
      !activeClip?.export_signature ||
      !activeExportKeyframes?.length ||
      activeClip.edited_since_export === true
    ) {
      return false;
    }
    const sig = computeClipExportSignature({
      segments: activeSegments,
      layout_mode: activeClip.layout_mode,
      aspect: activeAspect,
      resolution:
        activeClip.edit_data?.output?.resolution ??
        effectivePlanConfig.maxExportResolution,
      crop: activeAspectCrop ?? { x: xOffsetRatio, y: 0.5 },
      auto_track:
        activeClip.edit_data?.reframe?.auto_track ??
        activeClip.crop_config?.autoTrack ??
        true,
      moving_subject_track: isMovingTrack,
      style_id:
        activeClip.edit_data?.captions?.style_id ?? activeClip.caption_preset,
      transitions: activeClip.edit_data?.transitions,
      words,
    });
    return sig === activeClip.export_signature;
  }, [
    activeClip,
    activeSegments,
    activeAspect,
    activeAspectCrop,
    effectivePlanConfig.maxExportResolution,
    xOffsetRatio,
    isMovingTrack,
    activeExportKeyframes,
    words,
  ]);
  const activeCutIndex = useMemo(() => {
    if (activeSegments.length === 0) return 0;
    if (clipBoundedMode) {
      return Math.min(Math.max(0, trackedCutIndex), activeSegments.length - 1);
    }
    const directIdx = activeSegments.findIndex(
      (s) => currentTime >= s.start_sec - 0.15 && currentTime <= s.end_sec + 0.15,
    );
    if (directIdx !== -1) return directIdx;

    let nearestPastIdx = -1;
    for (let i = 0; i < activeSegments.length; i++) {
      if (activeSegments[i]!.start_sec <= currentTime) {
        nearestPastIdx = i;
      }
    }
    return nearestPastIdx !== -1 ? nearestPastIdx : 0;
  }, [activeSegments, clipBoundedMode, trackedCutIndex, currentTime]);

  const activeClipElapsedSec = useMemo(() => {
    if (!activeSegments.length) return Math.max(0, currentTime);
    const safeIdx = Math.min(Math.max(0, activeCutIndex), activeSegments.length - 1);
    let elapsed = 0;
    for (let i = 0; i < safeIdx; i++) {
      elapsed += Math.max(0, activeSegments[i]!.end_sec - activeSegments[i]!.start_sec);
    }
    const seg = activeSegments[safeIdx]!;
    return (
      elapsed +
      Math.max(0, Math.min(seg.end_sec - seg.start_sec, currentTime - seg.start_sec))
    );
  }, [activeSegments, activeCutIndex, currentTime]);
  const effectiveXOffsetRatio =
    isAutoTrack &&
    activeClipMatchesExport &&
    activeExportKeyframes &&
    activeExportKeyframes.length > 0
      ? interpolateTrackX(
          activeExportKeyframes.map((k) => ({ t: k.t_ms / 1000, x: k.x })),
          activeClipElapsedSec,
          xOffsetRatio,
        )
      : isAutoTrack && project?.face_track && project.face_track.length > 0
        ? interpolateTrackX(project.face_track, currentTime, xOffsetRatio)
        : xOffsetRatio;
  const sourceAspect =
    project?.width && project?.height ? project.width / project.height : 16 / 9;
  const targetAspectNumeric =
    activeAspect === "1:1" ? 1 : activeAspect === "16:9" ? 16 / 9 : 9 / 16;
  const containerAspect = 16 / 9;
  const renderedVideoWidthPct =
    sourceAspect < containerAspect ? (sourceAspect / containerAspect) * 100 : 100;
  const renderedVideoLeftPct = (100 - renderedVideoWidthPct) / 2;
  const cropWidthInsideVideoPct = Math.min(
    100,
    Math.max(20, (targetAspectNumeric / sourceAspect) * 100),
  );
  const cropLeftInsideVideoPct =
    (100 - cropWidthInsideVideoPct) * effectiveXOffsetRatio;
  const cropOverlayLeftPct =
    renderedVideoLeftPct + (renderedVideoWidthPct * cropLeftInsideVideoPct) / 100;
  const cropOverlayWidthPct =
    (renderedVideoWidthPct * cropWidthInsideVideoPct) / 100;

  const timingInspection = useMemo(
    () => inspectTranscriptTiming(words, transcriptGranularity),
    [words, transcriptGranularity],
  );

  const activeCutSegment = activeSegments[activeCutIndex] ?? null;

  const activeReviewContext = useMemo(() => {
    if (!activeCutSegment || words.length === 0) return null;
    return buildClipReviewContext(
      words,
      activeCutSegment.start_sec,
      activeCutSegment.end_sec,
      {
        contextWindowSec: 10,
        sourceDurationSec: project?.duration_sec,
        granularityHint: transcriptGranularity,
      },
    );
  }, [activeCutSegment, words, project?.duration_sec, transcriptGranularity]);

  const activeContextReview = useMemo(() => {
    if (activeSegments.length === 0) return null;
    return evaluateWholeClipContextReview(words, activeSegments, {
      contextWindowSec: 10,
      sourceDurationSec: project?.duration_sec,
      granularityHint: transcriptGranularity,
    });
  }, [activeSegments, words, project?.duration_sec, transcriptGranularity]);

  const activeClipHasModifiedBounds = useMemo(
    () => hasModifiedClipBoundaries(activeClip?.edit_data),
    [activeClip?.edit_data],
  );

  const activeTransitions = useMemo(() => {
    if (!activeClip || activeSegments.length < 2) return [];
    const results = [];
    for (let i = 0; i < activeSegments.length - 1; i++) {
      results.push(
        evaluateSegmentTransition(
          words,
          activeSegments[i]!,
          activeSegments[i + 1]!,
          i,
          {
            sourceDurationSec: project?.duration_sec,
            granularityHint: transcriptGranularity,
          },
        ),
      );
    }
    return results;
  }, [
    activeClip,
    activeSegments,
    words,
    project?.duration_sec,
    transcriptGranularity,
  ]);

  const activeSegmentCaptionLines = useMemo(() => {
    if (!activeClip || activeSegments.length === 0 || words.length === 0) {
      return [];
    }
    const seg = activeSegments[activeCutIndex];
    if (!seg) return [];

    const segWords = words.filter((w, idx) => {
      if (w.hidden) {
        return false;
      }
      if (typeof seg.start_word_idx === "number" && idx < seg.start_word_idx) {
        return false;
      }
      if (typeof seg.end_word_idx === "number" && idx > seg.end_word_idx) {
        return false;
      }
      return w.e > seg.start_sec && w.s < seg.end_sec;
    });
    if (segWords.length === 0) return [];

    const activeStyleIdForLines =
      activeClip?.edit_data?.captions?.style_id ??
      activeClip?.caption_preset ??
      "karaoke_lime";
    const matchedCustomForLines = brandKit.customStyles?.find(
      (s) => s.id === activeStyleIdForLines,
    );
    const matchedPresetForLines =
      !matchedCustomForLines && activeStyleIdForLines in CAPTION_PRESETS
        ? CAPTION_PRESETS[activeStyleIdForLines as CaptionPresetId]
        : null;
    const wordsPerLine = Math.max(
      1,
      Math.min(
        10,
        matchedPresetForLines?.wordsPerLineOverride ||
          brandKit.wordsPerLine ||
          4,
      ),
    );
    const lines: WordToken[][] = [];
    for (let i = 0; i < segWords.length; i += wordsPerLine) {
      lines.push(segWords.slice(i, i + wordsPerLine));
    }
    return lines;
  }, [
    activeClip,
    activeSegments,
    activeCutIndex,
    words,
    brandKit.wordsPerLine,
    brandKit.customStyles,
  ]);

  const activeCaptionLine = useMemo(() => {
    if (activeSegmentCaptionLines.length === 0) return [];
    const captionTime = currentTime + CAPTION_PREVIEW_LEAD_SEC;

    for (let i = 0; i < activeSegmentCaptionLines.length; i++) {
      const line = activeSegmentCaptionLines[i]!;
      const first = line[0];
      const last = line[line.length - 1];
      if (!first || !last) continue;

      const nextFirst = activeSegmentCaptionLines[i + 1]?.[0];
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

    const upcoming = activeSegmentCaptionLines.find((line) => {
      const first = line[0];
      return first && first.s >= captionTime;
    });
    return (
      upcoming ??
      activeSegmentCaptionLines[activeSegmentCaptionLines.length - 1] ??
      activeSegmentCaptionLines[0] ??
      []
    );
  }, [activeSegmentCaptionLines, currentTime]);

  const activeStyleId =
    activeClip?.edit_data?.captions?.style_id ??
    activeClip?.caption_preset ??
    "karaoke_lime";

  const activePreset = useMemo(() => {
    const custom = brandKit.customStyles?.find((s) => s.id === activeStyleId);
    if (custom) {
      return {
        id: custom.id,
        label: custom.label,
        fontName: custom.fontName,
        fontSizeScale: 1,
        primaryHex: custom.primaryHex,
        secondaryHex: custom.secondaryHex,
        outlineHex: custom.outlineHex,
        borderStyle: custom.borderStyle,
        isCustom: true,
      };
    }
    const key = (
      activeStyleId in CAPTION_PRESETS ? activeStyleId : "karaoke_lime"
    ) as CaptionPresetId;
    return { ...CAPTION_PRESETS[key], isCustom: false };
  }, [activeStyleId, brandKit.customStyles]);

  const previewSpanSec = useMemo(() => {
    if (effectivePlayerMode === "rendered") {
      if (renderedDuration > 0) return renderedDuration;
      if (activeSegments.length > 0) {
        return Math.max(0.5, getSegmentsTotalDuration(activeSegments));
      }
      return 1;
    }
    if (activeSegments.length === 0) return 1;
    return Math.max(0.5, getSegmentsTotalDuration(activeSegments));
  }, [effectivePlayerMode, renderedDuration, activeSegments]);

  const previewElapsedSec = useMemo(() => {
    if (effectivePlayerMode === "rendered") {
      return Math.min(previewSpanSec, Math.max(0, currentTime));
    }
    if (activeSegments.length === 0) return 0;
    if (currentTime < activeSegments[0]!.start_sec - 0.15) return 0;

    let elapsed = 0;
    for (let i = 0; i < activeCutIndex; i++) {
      const seg = activeSegments[i]!;
      elapsed += Math.max(0, seg.end_sec - seg.start_sec);
    }
    const currentSeg = activeSegments[activeCutIndex];
    if (currentSeg) {
      const segDur = Math.max(0, currentSeg.end_sec - currentSeg.start_sec);
      elapsed += Math.min(segDur, Math.max(0, currentTime - currentSeg.start_sec));
    }
    return Math.min(previewSpanSec, Math.max(0, elapsed));
  }, [
    effectivePlayerMode,
    previewSpanSec,
    currentTime,
    activeSegments,
    activeCutIndex,
  ]);

  const cutBoundaryMarkersPct = useMemo(() => {
    if (effectivePlayerMode !== "proxy" || activeSegments.length <= 1) return [];
    const total = Math.max(0.1, previewSpanSec);
    const markers: number[] = [];
    let acc = 0;
    for (let i = 0; i < activeSegments.length - 1; i++) {
      const seg = activeSegments[i]!;
      acc += Math.max(0, seg.end_sec - seg.start_sec);
      markers.push(Math.min(99, Math.max(1, (acc / total) * 100)));
    }
    return markers;
  }, [effectivePlayerMode, activeSegments, previewSpanSec]);

  const previewProgressPct = Math.min(
    100,
    Math.max(0, (previewElapsedSec / Math.max(0.1, previewSpanSec)) * 100),
  );

  const requestSplitScreenPlan = useCallback(
    async (clipId: string, force = false) => {
      setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: "computing" }));
      try {
        const res = await fetch(`/api/clips/${clipId}/split-screen-plan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force }),
        });
        if (!res.ok) {
          setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: "failed" }));
          return;
        }
        const data = (await res.json()) as {
          queued?: boolean;
          plan?: unknown;
        };
        if (data.queued) {
          setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: "computing" }));
        } else if (data.plan) {
          setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: "ready" }));
          void loadProject();
        }
      } catch {
        setSplitScreenPlanStatus((prev) => ({ ...prev, [clipId]: "failed" }));
      }
    },
    [loadProject],
  );

  // Auto-request Split Screen face detection when viewing a Split Screen clip whose plan is missing or stale
  useEffect(() => {
    if (!activeClip || activeClip.layout_mode !== "split_screen") return;
    const plan = activeClip.edit_data?.reframe?.split_screen_plan ?? null;
    if (isSplitScreenPlanFresh(plan, activeAspect, activeSegments)) return;
    const status = splitScreenPlanStatus[activeClip.id];
    if (status === "computing" || status === "failed") return;
    const reqKey = `${activeClip.id}:${activeAspect}:${activeSegments.map((s) => `${s.start_sec.toFixed(2)}-${s.end_sec.toFixed(2)}`).join("|")}`;
    if (splitPlanAutoRequestedRef.current.has(reqKey)) return;
    splitPlanAutoRequestedRef.current.add(reqKey);
    void requestSplitScreenPlan(activeClip.id, false);
  }, [
    activeClip,
    activeAspect,
    activeSegments,
    splitScreenPlanStatus,
    requestSplitScreenPlan,
  ]);

  const activeSplitScreenShot = useMemo(() => {
    if (!activeClip || activeClip.layout_mode !== "split_screen") return null;
    const plan = activeClip.edit_data?.reframe?.split_screen_plan ?? null;
    if (!isSplitScreenPlanFresh(plan, activeAspect, activeSegments)) return null;
    const safeIdx = Math.min(Math.max(0, activeCutIndex), Math.max(0, activeSegments.length - 1));
    let elapsed = 0;
    for (let i = 0; i < safeIdx; i++) {
      elapsed += Math.max(0, activeSegments[i]!.end_sec - activeSegments[i]!.start_sec);
    }
    const seg = activeSegments[safeIdx];
    const within = seg ? Math.max(0, Math.min(seg.end_sec - seg.start_sec, currentTime - seg.start_sec)) : 0;
    return findShotAtClipTime(plan, elapsed + within);
  }, [activeClip, activeAspect, activeSegments, activeCutIndex, currentTime]);

  const renderCaptionPreview = (placement?: SplitScreenCaptionPlacement) => {
    if (activeCaptionLine.length === 0) return null;
    const captionTime = currentTime + CAPTION_PREVIEW_LEAD_SEC;
    const isCustomStyle = Boolean("isCustom" in activePreset && activePreset.isCustom);
    const isUppercase =
      "uppercase" in activePreset && Boolean(activePreset.uppercase);
    const isLowercase =
      "lowercase" in activePreset && Boolean(activePreset.lowercase);
    const hasPop =
      "popAnimation" in activePreset && Boolean(activePreset.popAnimation);
    const activeWordBoxHex =
      "activeWordBoxHex" in activePreset ? activePreset.activeWordBoxHex : undefined;
    const resolvedFontName =
      ("fontName" in activePreset && activePreset.fontName) ||
      brandKit.fontName ||
      "Inter";
    const fontSizeScale =
      "fontSizeScale" in activePreset && typeof activePreset.fontSizeScale === "number"
        ? activePreset.fontSizeScale
        : 1;
    const effectiveBrandKit: BrandKit = {
      ...brandKit,
      fontName: resolvedFontName,
      fontSize: Math.round((brandKit.fontSize || 64) * fontSizeScale),
    };
    const visual = computePreviewCaptionStyle({
      borderStyle: activeWordBoxHex ? 1 : activePreset.borderStyle,
      outlineHex: activePreset.outlineHex,
      brandKit: effectiveBrandKit,
      aspect: activeAspect,
    });

    // Apply the exact same horizontal fit ratio as the ASS exporter so long
    // words never overflow in 9:16, 1:1, or 16:9.
    const refPlayResX = activeAspect === "16:9" ? 1920 : 1080;
    const refPlayResY = activeAspect === "9:16" ? 1920 : 1080;
    const refScale =
      refPlayResY >= refPlayResX
        ? refPlayResY / 1920
        : Math.max(0.56, refPlayResY / 1920);
    const refScaledFont = Math.max(24, Math.round(effectiveBrandKit.fontSize * refScale));
    const formattedTexts = activeCaptionLine.map((w) =>
      formatCaptionWordText(
        w.w,
        { uppercase: isUppercase, lowercase: isLowercase },
        isCustomStyle,
      ),
    );
    const fittedRefFont = computeFittedCaptionFontSize({
      text: formattedTexts.join(" "),
      baseFontSize: refScaledFont,
      fontName: resolvedFontName,
      playResX: refPlayResX,
    });
    const fitRatio = refScaledFont > 0 ? fittedRefFont / refScaledFont : 1;
    const fittedPreviewFontPx = Math.max(10, Math.round(visual.fontSizePx * fitRatio));

    const positionStyle =
      placement === "seam"
        ? { top: "50%", transform: "translateY(-50%)" }
        : placement === "top"
          ? { top: "8%" }
          : { bottom: `${visual.bottomPct}%` };
    return (
      <div
        className="pointer-events-none absolute inset-x-2 z-[6] text-center leading-snug"
        style={positionStyle}
      >
        <span
          className="inline-block max-w-full rounded-lg px-2 py-0.5"
          style={{
            fontFamily: `"${resolvedFontName}", sans-serif`,
            fontWeight:
              "bold" in activePreset && activePreset.bold === false ? 400 : 800,
            fontSize: `${fittedPreviewFontPx}px`,
            backgroundColor: activeWordBoxHex ? "transparent" : visual.backgroundColor,
            textShadow: visual.textShadow,
          }}
        >
          {activeCaptionLine.map((word, wIdx) => {
            const isActiveWord =
              captionTime >= word.s && captionTime <= word.e + 0.08;
            const displayWord = formattedTexts[wIdx] ?? word.w;
            if (activeWordBoxHex) {
              return (
                <span
                  key={`${wIdx}-${word.s}`}
                  className="mx-0.5 inline-block rounded px-1.5 py-0.5 transition-colors duration-75"
                  style={{
                    backgroundColor: isActiveWord
                      ? activeWordBoxHex
                      : "transparent",
                    color: isActiveWord
                      ? activePreset.primaryHex
                      : activePreset.secondaryHex,
                    textShadow: isActiveWord ? "none" : visual.textShadow,
                  }}
                >
                  {displayWord}
                </span>
              );
            }
            return (
              <span
                key={`${wIdx}-${word.s}`}
                className={
                  hasPop && isActiveWord
                    ? "inline-block scale-110 transition-transform duration-75"
                    : "inline-block transition-transform duration-75"
                }
                style={{
                  color:
                    captionTime >= word.s
                      ? activePreset.primaryHex
                      : activePreset.secondaryHex,
                }}
              >
                {displayWord}&nbsp;
              </span>
            );
          })}
        </span>
      </div>
    );
  };

  return (
    <div className="relative min-h-screen bg-[#ececea] text-[#111111]">
      <div
        aria-hidden="true"
        className="studio-header-fade pointer-events-none absolute inset-x-0 top-0 h-72 bg-gradient-to-b from-[#e3e3e1]/80 to-transparent dark:hidden"
      />

      <div className="relative z-10 flex min-h-screen flex-col">
        <StudioNav />

        <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {/* Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Link
                href="/dashboard"
                onClick={(e) => {
                  if (!confirmCancelActiveUpload("Returning to Dashboard")) {
                    e.preventDefault();
                  }
                }}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-[#deded9] bg-white text-[#6f6f6d] shadow-sm hover:bg-[#ececea] hover:text-[#111111]"
              >
                <Icon icon="solar:arrow-left-linear" className="h-4 w-4" />
              </Link>
              <div>
                <h1 className="font-geist text-xl font-semibold tracking-tight text-[#111111] sm:text-2xl">
                  {project?.title || "Loading studio..."}
                </h1>
                <p className="text-xs text-[#6f6f6d]">
                  {project?.duration_sec
                    ? `Duration ${formatTimecode(project.duration_sec)}`
                    : "Preparing media metadata"}
                  {project?.width && project?.height
                    ? ` • ${project.width}×${project.height}`
                    : ""}
                </p>
              </div>
            </div>

            {activeClip && (
              <div className="flex items-center gap-2 rounded-full border border-[#deded9] bg-white px-4 py-1.5 text-xs shadow-sm">
                <span className="text-[#6f6f6d]">Active Clip:</span>
                <span className="font-geist font-semibold text-[#111111]">
                  {activeSegments.length > 1
                    ? `${activeSegments.length} Stitched Cuts`
                    : `${formatTimecode(activeClip.start_sec)} → ${formatTimecode(activeClip.end_sec)}`}
                </span>
                <span className="text-[#9a9a98]">
                  ({Math.round(getSegmentsTotalDuration(activeSegments))}s)
                </span>
              </div>
            )}
          </div>

          {project &&
            project.status === "ready" &&
            !project.media_purged_at &&
            (videoError || transcriptTruncated) && (
              <div className="mt-4 flex flex-wrap items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                <Icon
                  icon="solar:danger-triangle-bold"
                  className="h-5 w-5 shrink-0 text-amber-600"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-geist text-sm font-semibold text-amber-900">
                    {videoError && transcriptTruncated
                      ? "Preview video failed and transcript was cut off"
                      : videoError
                        ? "The preview video won't play"
                        : "The transcript looks incomplete"}
                  </p>
                  <p className="mt-0.5">
                    {videoError && transcriptTruncated
                      ? `The preview video couldn't load and only about ${Math.round(
                          ((lastTranscriptWordEnd /
                            Math.max(1, project.duration_sec ?? 1)) *
                            100),
                        )}% of the recording was transcribed. Rebuild this project from your uploaded video to regenerate both.`
                      : videoError
                        ? "The preview video looks broken, which usually happens when building the preview was interrupted. Rebuild it from your uploaded video."
                        : `Only about ${Math.round(
                            ((lastTranscriptWordEnd /
                              Math.max(1, project.duration_sec ?? 1)) *
                              100),
                          )}% of this ${formatTimecode(
                            project.duration_sec ?? 0,
                          )} recording was transcribed, so most of the video was never searched for clips. Reprocess it to transcribe and find clips across the full recording.`}
                  </p>
                  {reprocessError && (
                    <p className="mt-1 text-red-600">{reprocessError}</p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={reprocessBusy !== null}
                  onClick={() =>
                    void handleReprocess(
                      videoError ? "ingest" : "transcribe",
                    )
                  }
                  className="rounded-full bg-amber-800 px-4 py-2 text-xs font-semibold text-white transition hover:bg-amber-900 disabled:opacity-60"
                >
                  {reprocessBusy
                    ? "Restarting..."
                    : videoError
                      ? "Rebuild preview"
                      : "Reprocess video"}
                </button>
              </div>
            )}

          {/* Live Pipeline Stepper Banner */}
          {project && project.status !== "ready" && (
            <div className="glass-card mt-5 rounded-2xl p-5">
              <input
                ref={resumeFileInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/x-matroska,video/webm,.mp4,.mov,.mkv,.webm"
                className="hidden"
                onChange={(e) => {
                  const picked = e.target.files?.[0];
                  e.target.value = "";
                  if (picked) {
                    void handleResumeProjectUpload(picked, {
                      restart: resumeModeRef.current === "restart",
                    });
                  }
                }}
              />
              {project.status === "uploading" ? (
                (() => {
                  const isExpired =
                    resumeSessionExpired || Boolean(project.upload_session_expired);
                  const savedParts =
                    typeof project.upload_uploaded_parts === "number"
                      ? project.upload_uploaded_parts
                      : persistedUploadMeta?.uploadedParts ?? null;
                  const totalParts =
                    typeof project.upload_total_parts === "number"
                      ? project.upload_total_parts
                      : persistedUploadMeta?.totalParts ?? null;
                  const savedPercent = isExpired
                    ? 0
                    : Math.min(
                        99,
                        Math.max(
                          0,
                          typeof project.progress_percent === "number" &&
                            Number.isFinite(project.progress_percent)
                            ? Math.round(project.progress_percent)
                            : persistedUploadMeta?.percent ?? 0,
                        ),
                      );
                  const expectedFileName =
                    project.upload_file_name ??
                    persistedUploadMeta?.fileName ??
                    null;
                  const expectedFileSize =
                    project.upload_file_size ??
                    persistedUploadMeta?.fileSize ??
                    null;

                  if (resumingUpload) {
                    return (
                      <div>
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#f2503f]" />
                            <span className="font-geist font-semibold text-[#111111]">
                              Uploading
                            </span>
                            <span className="truncate text-[#6f6f6d]">
                              — {resumeUploadStatusText || "Uploading remaining chunks..."}
                            </span>
                          </div>
                          <span className="font-mono-tech text-sm font-bold text-[#f2503f]">
                            {resumeUploadPercent}%
                          </span>
                        </div>
                        <div className="h-2.5 w-full overflow-hidden rounded-full bg-black/10">
                          <div
                            className="h-full rounded-full bg-[#f2503f] transition-all duration-300"
                            style={{ width: `${Math.max(resumeUploadPercent, 2)}%` }}
                          />
                        </div>
                        {resumeUploadTotalBytes > 0 && (
                          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6f6f6d]">
                            <span className="font-mono-tech">
                              {formatUploadMb(resumeUploadBytesSent)} /{" "}
                              {formatUploadMb(resumeUploadTotalBytes)} sent
                            </span>
                            <span
                              className={
                                resumeUploadEtaState === "stalled" ||
                                resumeUploadEtaState === "retrying"
                                  ? "font-medium text-amber-600"
                                  : ""
                              }
                            >
                              {resumeUploadEtaLabel || "Calculating..."}
                            </span>
                          </div>
                        )}
                        <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
                          <Icon
                            icon="solar:info-circle-linear"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                          />
                          <div className="space-y-0.5">
                            <p>{DURING_UPLOAD_NOTICE}</p>
                            <p className="sm:hidden">{DURING_UPLOAD_MOBILE_NOTICE}</p>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div>
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-tech inline-flex items-center gap-1.5 rounded-full border border-amber-300/70 bg-amber-50 px-2.5 py-0.5 text-[10px] font-bold uppercase text-amber-800">
                              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                              {isExpired
                                ? "Upload session expired"
                                : "Upload stopped"}
                            </span>
                            {!isExpired && (
                              <span className="font-mono-tech text-xs font-bold text-[#111111]">
                                {savedPercent}% saved
                                {savedParts !== null && totalParts
                                  ? ` (${savedParts}/${totalParts} chunks)`
                                  : ""}
                              </span>
                            )}
                          </div>
                          <p className="mt-2 text-xs text-[#6f6f6d]">
                            {isExpired
                              ? "The previous upload session has expired in storage. Start a fresh upload to continue — no credits were charged."
                              : persistedUploadMeta?.lastErrorReason ||
                                project.error_message ||
                                "Upload was interrupted before finishing. Select the original video file to continue from the chunks already stored."}
                          </p>
                          {expectedFileName && (
                            <p className="mt-1 text-[11px] text-[#6f6f6d]">
                              Original file:{" "}
                              <span className="font-medium text-[#111111]">
                                {expectedFileName}
                              </span>
                              {expectedFileSize
                                ? ` (${formatBytes(expectedFileSize)})`
                                : ""}
                            </p>
                          )}
                          {project.has_rights_confirmation === false && (
                            <label className="mt-2.5 flex cursor-pointer items-start gap-2 rounded-lg border border-black/10 bg-white/70 px-3 py-2 text-[11px] text-[#111111]">
                              <input
                                type="checkbox"
                                checked={resumeRightsConfirmed}
                                onChange={(e) => {
                                  setResumeRightsConfirmed(e.target.checked);
                                  if (e.target.checked) {
                                    setResumeUploadError(null);
                                  }
                                }}
                                className="mt-0.5 h-3.5 w-3.5 accent-[#f2503f]"
                              />
                              <span>{RIGHTS_CONFIRMATION_TEXT}</span>
                            </label>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={
                              project.has_rights_confirmation === false &&
                              !resumeRightsConfirmed
                            }
                            onClick={() =>
                              void handleResumeProjectUpload(undefined, {
                                restart: isExpired,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-full bg-[#f2503f] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#d93a2a] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Icon
                              icon={
                                isExpired
                                  ? "solar:restart-linear"
                                  : "solar:play-linear"
                              }
                              className="h-3.5 w-3.5"
                            />
                            {isExpired ? "Restart upload" : "Resume"}
                          </button>
                          {!isExpired && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleResumeProjectUpload(undefined, {
                                  restart: true,
                                })
                              }
                              className="inline-flex items-center gap-1.5 rounded-full border border-black/15 px-3.5 py-2 text-xs font-medium text-[#111111] transition hover:border-[#f2503f]"
                            >
                              Restart from 0%
                            </button>
                          )}
                        </div>
                      </div>

                      {!isExpired && (
                        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-black/10">
                          <div
                            className="h-full rounded-full bg-amber-500 transition-all duration-300"
                            style={{ width: `${savedPercent}%` }}
                          />
                        </div>
                      )}

                      {resumeUploadError && (
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                          <span>{resumeUploadError}</span>
                          {isExpired && resumePickedFile && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleResumeProjectUpload(resumePickedFile, {
                                  restart: true,
                                })
                              }
                              className="shrink-0 rounded-full bg-[#111111] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#222222]"
                            >
                              Restart upload now
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()
              ) : project.status === "failed" ? (
                <div className="flex flex-wrap items-center gap-3 text-red-700">
                  <Icon
                    icon="solar:danger-triangle-bold"
                    className="h-6 w-6 shrink-0 text-red-600"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-geist text-sm font-semibold">
                      Something went wrong while processing
                    </p>
                    <p className="text-xs text-red-600">
                      {formatUserFriendlyError(project.error_message, {
                        context: "processing",
                      })}
                    </p>
                    {retryError && (
                      <p className="mt-1 text-xs text-red-600">{retryError}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={retrying}
                    onClick={async () => {
                      setRetrying(true);
                      setRetryError(null);
                      try {
                        const res = await fetch(`/api/projects/${projectId}/retry`, {
                          method: "POST",
                        });
                        const data = (await res.json().catch(() => ({}))) as {
                          error?: string;
                        };
                        if (!res.ok) throw new Error(data.error || "Couldn't restart");
                        setStageProgress({});
                        await loadProject();
                      } catch (err) {
                        setRetryError(
                          err instanceof Error ? err.message : "Couldn't restart",
                        );
                      } finally {
                        setRetrying(false);
                      }
                    }}
                    className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-red-700 disabled:opacity-60"
                  >
                    {retrying ? "Restarting..." : "Try again"}
                  </button>
                </div>
              ) : (
                <div>
                  {uploadQueuedConfirmed &&
                    (project.status === "ingesting" ||
                      project.status === "transcribing" ||
                      project.status === "analyzing") && (
                      <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900">
                        <Icon
                          icon="solar:check-circle-bold"
                          className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
                        />
                        <span className="font-medium">
                          {UPLOAD_COMPLETE_QUEUED_NOTICE}
                        </span>
                      </div>
                    )}
                  {processingStuck && (
                    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-amber-900">
                      <Icon
                        icon="solar:danger-triangle-bold"
                        className="h-5 w-5 shrink-0 text-amber-600"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="font-geist text-xs font-semibold">
                          This is taking longer than expected
                        </p>
                        <p className="text-[11px] text-amber-700">
                          No progress update has arrived for a while. Restart
                          processing to recover — your uploaded video is saved.
                        </p>
                        {reprocessError && (
                          <p className="mt-1 text-[11px] text-red-600">
                            {reprocessError}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={reprocessBusy !== null}
                        onClick={() => void handleForceRestart()}
                        className="rounded-full bg-amber-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-amber-800 disabled:opacity-60"
                      >
                        {reprocessBusy ? "Restarting..." : "Restart processing"}
                      </button>
                    </div>
                  )}
                  {(() => {
                    const isPreIngest = activeStageIndex < 0;
                    const activeStage = !isPreIngest
                      ? PIPELINE_STAGES[activeStageIndex]
                      : undefined;
                    const activePct = isPreIngest
                      ? 0
                      : activeStage && activeStage.key !== "ready"
                        ? stageProgress[activeStage.key]?.percent ?? 12
                        : 100;
                    const STAGE_WEIGHTS: Record<string, { start: number; span: number }> = {
                      ingesting: { start: 0, span: 25 },
                      transcribing: { start: 25, span: 40 },
                      analyzing: { start: 65, span: 34 },
                    };
                    const range = activeStage
                      ? STAGE_WEIGHTS[activeStage.key]
                      : undefined;
                    const overallPercent = isPreIngest
                      ? 0
                      : range
                        ? Math.min(
                            99,
                            Math.round(
                              range.start +
                                (Math.min(100, Math.max(0, activePct)) / 100) *
                                  range.span,
                            ),
                          )
                        : 100;
                    const stepNumber = !isPreIngest && activeStageIndex < 3
                      ? activeStageIndex + 1
                      : null;
                    const activeLabel = isPreIngest
                      ? "Uploading source video..."
                      : (activeStage && stageProgress[activeStage.key]?.label) ||
                        activeStage?.defaultHint ||
                        "Processing video...";
                    const processingEtaLabel =
                      !isPreIngest && project?.eta?.label
                        ? project.eta.label
                        : null;

                    return (
                      <div>
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#f2503f]" />
                            <span className="font-geist font-semibold text-[#111111]">
                              {activeStage?.label ?? "Preparing"}
                            </span>
                            <span className="truncate text-[#6f6f6d]">
                              — {activeLabel}
                            </span>
                            {processingEtaLabel && (
                              <span className="rounded-full border border-black/10 bg-[#ececea] px-2.5 py-0.5 text-[11px] font-medium text-[#525250]">
                                {processingEtaLabel}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2.5">
                            {stepNumber !== null && (
                              <span className="font-mono-tech text-[11px] text-[#6f6f6d]">
                                Step {stepNumber} of 3
                              </span>
                            )}
                            <span className="font-mono-tech text-sm font-bold text-[#f2503f]">
                              {overallPercent}%
                            </span>
                          </div>
                        </div>

                        <div className="h-2.5 w-full overflow-hidden rounded-full bg-black/10">
                          <div
                            className={`h-full rounded-full bg-[#f2503f] transition-all duration-500 ${
                              isPreIngest ? "animate-pulse opacity-65" : ""
                            }`}
                            style={{
                              width: `${isPreIngest ? 12 : Math.max(overallPercent, 3)}%`,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          )}

          {fetchError && (
            <div className="mt-6 rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-700">
              {fetchError}
            </div>
          )}

          {loading ? (
            <div className="mt-6 grid gap-6 lg:grid-cols-12">
              <div className="glass-card-subtle h-[520px] animate-pulse rounded-2xl lg:col-span-7" />
              <div className="glass-card-subtle h-[520px] animate-pulse rounded-2xl lg:col-span-5" />
            </div>
          ) : fetchError && !project ? (
            <div className="mt-6 rounded-2xl border border-black/10 bg-white/80 p-8 text-center">
              <p className="text-sm font-medium text-[#111111]">
                Unable to load this project right now.
              </p>
              <p className="mt-1 text-xs text-[#6f6f6d]">
                Check your connection or sign in again to continue.
              </p>
              <button
                type="button"
                onClick={() => void loadProject()}
                className="mt-4 rounded-full bg-[#111111] px-4 py-2 text-xs font-medium text-white"
              >
                Retry
              </button>
            </div>
          ) : clipsViewMode === "grid" && clips.length > 0 ? (
            <ClipGridShowcase
              clips={clips}
              selectedClipId={selectedClipId}
              initialFilter={rightTab}
              proxyUrl={project?.proxy_url ?? null}
              words={words}
              faceTrack={project?.face_track}
              brandKit={brandKit}
              effectivePlanTier={effectivePlanTier}
              renderProgress={renderProgress}
              onSwitchToList={() => switchClipsView("list")}
              onEditInStudio={handleOpenClipInEditor}
              onTriggerExport={(clip, aspectRatio) => {
                const res =
                  clip.edit_data?.output?.resolution ??
                  effectivePlanConfig.maxExportResolution;
                void handleTriggerRender(clip.id, {
                  resolution: res,
                  aspectRatio,
                });
              }}
            />
          ) : (
            <div className="mt-6 grid gap-6 lg:grid-cols-12">
              {/* Left 7 Columns: Video Player + 9:16 Framing Preview + Word Transcript */}
              <div className="space-y-6 lg:col-span-7">
                {/* Video Preview Player with Mode Switcher, 9:16 Overlay, Live Captions & Clip Bar */}
                <div className="glass-card rounded-[24px] p-4 sm:p-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {activeClip?.status === "completed" &&
                      activeClip.preview_url ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="flex items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                activeClip &&
                                handlePreviewClip(activeClip, "proxy")
                              }
                              className={`font-geist rounded-full px-3 py-1 text-xs font-semibold transition ${
                                effectivePlayerMode === "proxy"
                                  ? "bg-[#111111] text-white"
                                  : "text-[#6f6f6d] hover:text-[#111111]"
                              }`}
                            >
                              Live Preview
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                activeClip &&
                                handlePreviewClip(activeClip, "rendered")
                              }
                              className={`font-geist inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold transition ${
                                effectivePlayerMode === "rendered"
                                  ? "bg-[#111111] text-white"
                                  : "text-[#6f6f6d] hover:text-[#111111]"
                              }`}
                            >
                              {activeClipExportStale && (
                                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                              )}
                              {activeClipExportStale
                                ? "Previous export"
                                : `Exported ${activeAspect} Video`}
                            </button>
                          </div>
                          {activeClipExportStale && (
                            <button
                              type="button"
                              onClick={() =>
                                activeClip &&
                                void handleTriggerRender(activeClip.id, {
                                  resolution:
                                    activeClip.edit_data?.output?.resolution ??
                                    effectivePlanConfig.maxExportResolution,
                                  aspectRatio: activeAspect,
                                })
                              }
                              className="font-geist inline-flex items-center gap-1 rounded-full bg-[#f2503f] px-3 py-1 text-xs font-semibold text-white transition hover:bg-[#d93a2a]"
                            >
                              <Icon
                                icon="solar:export-linear"
                                className="h-3.5 w-3.5"
                              />
                              Re-export
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="font-geist rounded-full bg-[#ececea] px-3 py-1 text-xs font-semibold text-[#111111]">
                          Live Preview
                        </span>
                      )}

                      {activeClip && effectivePlayerMode === "proxy" && (
                        <span className="text-xs text-[#6f6f6d]">
                          Framing:{" "}
                          {activeClip.layout_mode === "fit_blur"
                            ? `${activeAspect} Fit + Blurred BG`
                            : activeClip.layout_mode === "split_screen"
                              ? `${activeAspect} 2-Speaker Split`
                            : isMovingTrack
                              ? `${activeAspect} Moving-Subject Track`
                              : isAutoTrack
                                ? `${activeAspect} Speaker Track (${Math.round(effectiveXOffsetRatio * 100)}%)`
                                : `${activeAspect} Crop (${Math.round(effectiveXOffsetRatio * 100)}%)`}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="relative overflow-hidden rounded-2xl bg-[#0a0a0a]">
                    {videoError ? (
                      <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 px-6 text-center text-white">
                        <div className="flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-white/10">
                          <Icon
                            icon="solar:danger-triangle-linear"
                            className="h-5 w-5 text-[#f2503f]"
                          />
                        </div>
                        <div>
                          <p className="font-geist text-sm font-semibold text-white">
                            Couldn&apos;t load video
                          </p>
                          <p className="mt-1 max-w-sm text-xs text-white/65">
                            Video storage is temporarily unreachable. Check your
                            connection and try again.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={handleManualVideoRetry}
                          className="font-geist inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-1.5 text-xs font-semibold text-[#111111] transition hover:bg-[#ececea]"
                        >
                          <Icon
                            icon="solar:restart-linear"
                            className="h-3.5 w-3.5"
                          />
                          Retry
                        </button>
                      </div>
                    ) : project?.proxy_url || (effectivePlayerMode === "rendered" && activeClip?.preview_url) ? (
                      <div className="relative flex aspect-video w-full items-center justify-center bg-[#0a0a0a]">
                        {/* WYSIWYG Target-Aspect Preview Frame (Proxy Mode) */}
                        <div
                          className={`relative overflow-hidden bg-black ${
                            effectivePlayerMode === "rendered"
                              ? "pointer-events-none absolute inset-0 opacity-0"
                              : activeClip && activeAspect === "9:16"
                                ? "h-full aspect-[9/16]"
                                : activeClip && activeAspect === "1:1"
                                  ? "h-full aspect-square"
                                  : "h-full w-full"
                          }`}
                        >
                          {/* Blurred full-bleed background for Fit + Blur parity with FFmpeg export */}
                          {effectivePlayerMode === "proxy" &&
                            primaryReady &&
                            activeClip?.layout_mode === "fit_blur" &&
                            project?.proxy_url && (
                              <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
                              >
                                <video
                                  ref={blurBackdropVideoRef}
                                  src={project.proxy_url}
                                  muted
                                  playsInline
                                  preload="metadata"
                                  onError={() => {
                                    // Backdrop is decorative; never trigger extra fetches
                                  }}
                                  className="h-full w-full scale-125 object-cover opacity-75 blur-xl brightness-75"
                                />
                              </div>
                            )}

                          {project?.proxy_url && (
                            <video
                              key={`proxy-a-${project.id}-${videoReloadNonce}`}
                              ref={primaryVideoRef}
                              src={project.proxy_url}
                              crossOrigin="anonymous"
                              preload="auto"
                              playsInline
                              muted={
                                effectivePlayerMode === "proxy" && activeDeck === 0
                                  ? isMuted
                                  : true
                              }
                              controls={
                                effectivePlayerMode === "proxy" &&
                                !clipBoundedMode &&
                                activeDeck === 0
                              }
                              onClick={
                                effectivePlayerMode === "proxy" &&
                                clipBoundedMode &&
                                activeDeck === 0
                                  ? handleTogglePlayClip
                                  : undefined
                              }
                              onLoadStart={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  setIsBuffering(true);
                                }
                              }}
                              onWaiting={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  setIsBuffering(true);
                                }
                              }}
                              onStalled={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  setIsBuffering(true);
                                }
                              }}
                              onSeeking={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  setIsBuffering(true);
                                }
                              }}
                              onSeeked={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  setIsBuffering(false);
                                }
                              }}
                              onCanPlay={() => {
                                setPrimaryReady(true);
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 0) {
                                  videoRetryCountRef.current = 0;
                                  setVideoRetryAttempt(0);
                                  setVideoError(false);
                                  setIsBuffering(false);
                                }
                              }}
                              onError={() => handleVideoLoadError("proxy-0")}
                              onLoadedMetadata={(e) => {
                                const v = e.currentTarget;
                                if (effectivePlayerMode !== "proxy" || activeDeckRef.current !== 0) {
                                  if (standbyTargetRef.current !== null) {
                                    v.muted = true;
                                    v.currentTime = standbyTargetRef.current;
                                  }
                                  return;
                                }
                                if (pendingSeekRef.current) {
                                  const pending = pendingSeekRef.current;
                                  pendingSeekRef.current = null;
                                  const segMatchIdx = Math.max(
                                    0,
                                    activeSegments.findIndex(
                                      (s) =>
                                        pending.time >= s.start_sec - 0.05 &&
                                        pending.time <= s.end_sec + 0.05,
                                    ),
                                  );
                                  seekProxyToSegment(
                                    segMatchIdx,
                                    pending.time,
                                    pending.autoPlay,
                                  );
                                } else if (activeSegments.length > 0) {
                                  seekProxyToSegment(
                                    0,
                                    activeSegments[0]!.start_sec,
                                    false,
                                  );
                                }
                              }}
                              onPlay={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = true;
                                setIsPlaying(true);
                              }}
                              onPlaying={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = true;
                                setIsPlaying(true);
                                setIsBuffering(false);
                              }}
                              onPause={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = false;
                                setIsPlaying(false);
                                setIsBuffering(false);
                              }}
                              onEnded={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = false;
                                setIsPlaying(false);
                                setIsBuffering(false);
                              }}
                              style={
                                activeClip?.layout_mode === "crop_9_16"
                                  ? {
                                      objectPosition: `${Math.round(effectiveXOffsetRatio * 1000) / 10}% 50%`,
                                    }
                                  : undefined
                              }
                              className={`h-full w-full ${
                                activeClip?.layout_mode === "crop_9_16"
                                  ? "object-cover"
                                  : "object-contain"
                              } ${
                                activeDeck === 0
                                  ? "relative z-[1] opacity-100"
                                  : "relative z-0 opacity-0 pointer-events-none"
                              } ${
                                clipBoundedMode ? "cursor-pointer" : ""
                              }`}
                            />
                          )}

                          {project?.proxy_url && primaryReady && (
                            <video
                              key={`proxy-b-${project.id}`}
                              ref={standbyVideoRef}
                              src={project.proxy_url}
                              crossOrigin="anonymous"
                              preload="auto"
                              playsInline
                              muted={
                                effectivePlayerMode === "proxy" && activeDeck === 1
                                  ? isMuted
                                  : true
                              }
                              controls={
                                effectivePlayerMode === "proxy" &&
                                !clipBoundedMode &&
                                activeDeck === 1
                              }
                              onClick={
                                effectivePlayerMode === "proxy" &&
                                clipBoundedMode &&
                                activeDeck === 1
                                  ? handleTogglePlayClip
                                  : undefined
                              }
                              onWaiting={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 1) {
                                  setIsBuffering(true);
                                }
                              }}
                              onStalled={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 1) {
                                  setIsBuffering(true);
                                }
                              }}
                              onSeeking={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 1) {
                                  setIsBuffering(true);
                                }
                              }}
                              onSeeked={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 1) {
                                  setIsBuffering(false);
                                }
                              }}
                              onLoadedMetadata={(e) => {
                                const v = e.currentTarget;
                                if (effectivePlayerMode !== "proxy" || activeDeckRef.current !== 1) {
                                  if (standbyTargetRef.current !== null) {
                                    v.muted = true;
                                    v.currentTime = standbyTargetRef.current;
                                  }
                                  return;
                                }
                                if (pendingSeekRef.current) {
                                  const pending = pendingSeekRef.current;
                                  pendingSeekRef.current = null;
                                  const segMatchIdx = Math.max(
                                    0,
                                    activeSegments.findIndex(
                                      (s) =>
                                        pending.time >= s.start_sec - 0.05 &&
                                        pending.time <= s.end_sec + 0.05,
                                    ),
                                  );
                                  seekProxyToSegment(
                                    segMatchIdx,
                                    pending.time,
                                    pending.autoPlay,
                                  );
                                }
                              }}
                              onPlay={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = true;
                                setIsPlaying(true);
                              }}
                              onPlaying={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = true;
                                setIsPlaying(true);
                                setIsBuffering(false);
                              }}
                              onPause={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = false;
                                setIsPlaying(false);
                                setIsBuffering(false);
                              }}
                              onEnded={(e) => {
                                if (effectivePlayerMode !== "proxy" || e.currentTarget !== getActiveVideo()) return;
                                isPlayingRef.current = false;
                                setIsPlaying(false);
                                setIsBuffering(false);
                              }}
                              onCanPlay={() => {
                                if (effectivePlayerMode === "proxy" && activeDeckRef.current === 1) {
                                  videoRetryCountRef.current = 0;
                                  setVideoRetryAttempt(0);
                                  setVideoError(false);
                                  setIsBuffering(false);
                                }
                              }}
                              onError={() => handleVideoLoadError("proxy-1")}
                              style={
                                activeClip?.layout_mode === "crop_9_16"
                                  ? {
                                      objectPosition: `${Math.round(effectiveXOffsetRatio * 1000) / 10}% 50%`,
                                    }
                                  : undefined
                              }
                              className={`absolute inset-0 h-full w-full ${
                                activeClip?.layout_mode === "crop_9_16"
                                  ? "object-cover"
                                  : "object-contain"
                              } ${
                                activeDeck === 1
                                  ? "z-[1] opacity-100"
                                  : "z-0 opacity-0 pointer-events-none"
                              } ${clipBoundedMode ? "cursor-pointer" : ""}`}
                            />
                          )}

                          {/* Framing Badge + Live Karaoke Captions (Crop & Fit + Blur) */}
                          {effectivePlayerMode === "proxy" &&
                            activeClip &&
                            activeClip.layout_mode !== "split_screen" && (
                              <div className="pointer-events-none absolute inset-0 z-[5]">
                                <span className="font-mono-tech absolute left-2 top-2 rounded bg-[#f2503f]/90 px-1.5 py-0.5 text-[10px] font-bold text-white shadow-sm">
                                  {activeClip.layout_mode === "fit_blur"
                                    ? `${activeAspect} FIT + BLUR`
                                    : isMovingTrack
                                      ? `${activeAspect} MOVING TRACK`
                                      : isAutoTrack
                                        ? `${activeAspect} SPEAKER TRACK`
                                        : `${activeAspect} CROP`}
                                </span>
                                {renderCaptionPreview()}
                              </div>
                            )}

                          {effectivePlayerMode === "proxy" &&
                            activeClip &&
                            activeClip.layout_mode === "split_screen" && (
                              <SplitScreenPreviewCanvas
                                getActiveVideo={getActiveVideo}
                                aspectRatio={activeAspect}
                                segments={activeSegments}
                                activeCutIndex={activeCutIndex}
                                splitScreenPlan={
                                  activeClip.edit_data?.reframe?.split_screen_plan ?? null
                                }
                                planStatus={splitScreenPlanStatus[activeClip.id] ?? null}
                                onRetryDetect={() =>
                                  void requestSplitScreenPlan(activeClip.id, true)
                                }
                                isPlaying={isPlaying}
                                activeDeck={activeDeck}
                                currentTime={currentTime}
                                onTogglePlay={
                                  clipBoundedMode ? handleTogglePlayClip : undefined
                                }
                              >
                                {renderCaptionPreview(
                                  activeSplitScreenShot?.caption_placement,
                                )}
                              </SplitScreenPreviewCanvas>
                            )}
                        </div>

                        {/* Dedicated Rendered Export Video (mounted only when viewing an export) */}
                        {effectivePlayerMode === "rendered" && activeClip?.preview_url && (
                          <video
                            key={`rendered-${activeClip.id}-${videoReloadNonce}`}
                            ref={renderedVideoRef}
                            src={activeClip.preview_url}
                            crossOrigin="anonymous"
                            preload="metadata"
                            playsInline
                            muted={isMuted}
                            controls
                            onLoadStart={() => setIsBuffering(true)}
                            onWaiting={() => setIsBuffering(true)}
                            onStalled={() => setIsBuffering(true)}
                            onSeeking={() => setIsBuffering(true)}
                            onSeeked={() => setIsBuffering(false)}
                            onCanPlay={() => {
                              videoRetryCountRef.current = 0;
                              setVideoRetryAttempt(0);
                              setVideoError(false);
                              setIsBuffering(false);
                            }}
                            onError={() => handleVideoLoadError("rendered")}
                            onLoadedMetadata={(e) => {
                              const v = e.currentTarget;
                              setRenderedDuration(v.duration || 0);
                              if (pendingSeekRef.current) {
                                const pending = pendingSeekRef.current;
                                pendingSeekRef.current = null;
                                v.currentTime = pending.time;
                                if (pending.autoPlay) {
                                  void v.play().catch(() => {
                                    if (v.paused) setIsPlaying(false);
                                    setIsBuffering(false);
                                  });
                                }
                              }
                            }}
                            onPlay={() => {
                              isPlayingRef.current = true;
                              setIsPlaying(true);
                            }}
                            onPlaying={() => {
                              isPlayingRef.current = true;
                              setIsPlaying(true);
                              setIsBuffering(false);
                            }}
                            onPause={() => {
                              isPlayingRef.current = false;
                              setIsPlaying(false);
                              setIsBuffering(false);
                            }}
                            onEnded={() => {
                              isPlayingRef.current = false;
                              setIsPlaying(false);
                              setIsBuffering(false);
                            }}
                            className="relative z-[2] h-full w-full object-contain"
                          />
                        )}

                        {/* Buffering Spinner Overlay */}
                        {isBuffering && (
                          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/35 backdrop-blur-[1px]">
                            <div className="flex items-center gap-2 rounded-full border border-white/20 bg-black/75 px-3.5 py-2 text-xs font-medium text-white shadow-lg">
                              <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-[#f2503f]" />
                              <span>
                                {videoRetryAttempt > 0
                                  ? `Retrying video (${videoRetryAttempt}/3)...`
                                  : "Loading video..."}
                              </span>
                            </div>
                          </div>
                        )}

                        {effectivePlayerMode === "proxy" &&
                          clipBoundedMode &&
                          !isPlaying &&
                          !isBuffering &&
                          activeClip && (
                            <button
                              type="button"
                              onClick={handleTogglePlayClip}
                              aria-label="Play active clip"
                              className="group absolute left-1/2 top-1/2 z-10 flex h-14 w-14 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-white/40 bg-[#111111]/65 text-white shadow-lg backdrop-blur-sm transition hover:scale-105 hover:bg-[#111111]/90"
                            >
                              <Icon
                                icon="solar:play-bold"
                                className="ml-0.5 h-6 w-6"
                              />
                            </button>
                          )}
                      </div>
                    ) : (
                      <div className="flex aspect-video items-center justify-center px-6 text-center text-sm text-[#e8e3df]">
                        {project?.media_purged_at
                          ? `Original and proxy videos were automatically deleted after ${getPlanConfig("free").mediaRetentionDays ?? 30} days on the Free plan. Transcripts and already-rendered clips remain available.`
                          : "480p proxy will appear here once ingest completes..."}
                      </div>
                    )}
                  </div>

                  {/* Active Clip Preview Bar */}
                  {activeClip && (
                    <div className="mt-3 rounded-2xl border border-[#deded9] bg-[#ececea] p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="font-mono-tech shrink-0 rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[10px] font-bold text-[#111111]">
                            {isActiveClipRemixed ? "Remix" : "Single"}{" "}
                            {activeClipIndex + 1} of {activeList.length}
                          </span>
                          {effectivePlayerMode === "proxy" &&
                            activeSegments.length > 1 &&
                            activeSegments[activeCutIndex] && (
                              <span className="font-geist shrink-0 rounded-full border border-[#e3d5d2] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#111111]">
                                Cut {activeCutIndex + 1}/{activeSegments.length} •{" "}
                                {formatTimecode(
                                  activeSegments[activeCutIndex]!.start_sec,
                                )}
                                –
                                {formatTimecode(
                                  activeSegments[activeCutIndex]!.end_sec,
                                )}
                              </span>
                            )}
                          <p className="font-geist truncate text-xs font-semibold text-[#111111]">
                            {activeClip.title}
                          </p>
                        </div>
                        <span className="font-geist shrink-0 text-[11px] font-medium text-[#6f6f6d]">
                          {formatTimecode(previewElapsedSec)} /{" "}
                          {formatTimecode(previewSpanSec)}
                        </span>
                      </div>

                      {/* Clickable Clip-Only Progress Scrubber */}
                      <div
                        role="slider"
                        tabIndex={0}
                        aria-label="Clip preview progress"
                        aria-valuemin={0}
                        aria-valuemax={Math.round(previewSpanSec)}
                        aria-valuenow={Math.round(previewElapsedSec)}
                        onClick={(e) => {
                          const activeVideo = getActiveVideo();
                          if (!activeVideo) return;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const ratio = Math.min(
                            1,
                            Math.max(0, (e.clientX - rect.left) / rect.width),
                          );
                          let targetSec = ratio * previewSpanSec;
                          let targetSegIdx = 0;
                          if (effectivePlayerMode === "proxy") {
                            setClipBoundedMode(true);
                            let remaining = ratio * previewSpanSec;
                            for (let i = 0; i < activeSegments.length; i++) {
                              const seg = activeSegments[i]!;
                              const segDur = Math.max(0.01, seg.end_sec - seg.start_sec);
                              if (remaining <= segDur || i === activeSegments.length - 1) {
                                targetSegIdx = i;
                                targetSec = Math.min(seg.end_sec, seg.start_sec + remaining);
                                break;
                              }
                              remaining -= segDur;
                            }
                            seekProxyToSegment(
                              targetSegIdx,
                              targetSec,
                              !activeVideo.paused,
                            );
                          } else {
                            activeVideo.currentTime = targetSec;
                            setCurrentTime(targetSec);
                          }
                        }}
                        className="relative mt-2.5 h-2.5 w-full cursor-pointer overflow-hidden rounded-full bg-[#deded9]"
                      >
                        <div
                          className="h-full rounded-full bg-[#f2503f] transition-all duration-75"
                          style={{ width: `${previewProgressPct}%` }}
                        />
                        {cutBoundaryMarkersPct.map((pct, idx) => (
                          <span
                            key={`marker-${idx}`}
                            aria-hidden="true"
                            style={{ left: `${pct}%` }}
                            className="pointer-events-none absolute inset-y-0 w-0.5 bg-white/90 shadow-sm"
                          />
                        ))}
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={handleTogglePlayClip}
                            className="font-geist inline-flex items-center gap-1 rounded-full bg-[#111111] px-3 py-1 text-[11px] font-semibold text-white"
                          >
                            <Icon
                              icon={
                                isPlaying
                                  ? "solar:pause-bold"
                                  : "solar:play-bold"
                              }
                              className="h-3 w-3"
                            />
                            {isPlaying ? "Pause" : "Play"}
                          </button>

                          <button
                            type="button"
                            onClick={() => setIsMuted((m) => !m)}
                            title={isMuted ? "Unmute" : "Mute"}
                            className="font-geist inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                          >
                            <Icon
                              icon={
                                isMuted
                                  ? "solar:volume-cross-linear"
                                  : "solar:volume-loud-linear"
                              }
                              className="h-3.5 w-3.5"
                            />
                          </button>

                          {effectivePlayerMode === "proxy" && (
                            <>
                              <button
                                type="button"
                                onClick={() => setLoopClip((v) => !v)}
                                className={`font-geist inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                  loopClip
                                    ? "border-[#f2503f] bg-[#ececea] text-[#111111]"
                                    : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
                                }`}
                              >
                                <Icon
                                  icon="solar:repeat-linear"
                                  className="h-3 w-3"
                                />
                                Loop
                              </button>
                              <button
                                type="button"
                                onClick={() => setClipBoundedMode((v) => !v)}
                                title={
                                  clipBoundedMode
                                    ? "Switch to full source timeline controls"
                                    : "Lock playback strictly to active clip cuts"
                                }
                                className={`font-geist inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                  clipBoundedMode
                                    ? "border-[#f2503f] bg-[#ececea] text-[#111111]"
                                    : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
                                }`}
                              >
                                {clipBoundedMode ? "Clip Only" : "Full Video"}
                              </button>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={activeClipIndex <= 0}
                            onClick={() => {
                              const prevClip = activeList[activeClipIndex - 1];
                              if (prevClip) handlePreviewClip(prevClip);
                            }}
                            className="font-geist inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:bg-[#ececea] hover:text-[#111111] disabled:opacity-35"
                          >
                            <Icon
                              icon="solar:alt-arrow-left-linear"
                              className="h-3 w-3"
                            />
                            Prev
                          </button>
                          <button
                            type="button"
                            disabled={
                              activeClipIndex < 0 ||
                              activeClipIndex >= activeList.length - 1
                            }
                            onClick={() => {
                              const nextClip = activeList[activeClipIndex + 1];
                              if (nextClip) handlePreviewClip(nextClip);
                            }}
                            className="font-geist inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:bg-[#ececea] hover:text-[#111111] disabled:opacity-35"
                          >
                            Next
                            <Icon
                              icon="solar:alt-arrow-right-linear"
                              className="h-3 w-3"
                            />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Word-Synced Transcript Trimmer */}
                <div className="glass-card rounded-[24px] p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-4 hairline-b">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="font-geist text-base font-semibold text-[#111111]">
                          Transcript Editor
                        </h2>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            timingInspection.isValid
                              ? "bg-[#ececea] text-[#6f6f6d]"
                              : "bg-amber-100 text-amber-900"
                          }`}
                        >
                          {timingInspection.granularity === "word"
                            ? "Word sync"
                            : timingInspection.granularity === "segment"
                              ? "Sentence sync"
                              : "Sync unavailable"}
                        </span>
                        {transcriptSaveState === "saving" && (
                          <span className="rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] font-medium text-[#111111]">
                            Saving text...
                          </span>
                        )}
                        {transcriptSaveState === "saved" && (
                          <span className="rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] font-medium text-[#111111]">
                            Text saved
                          </span>
                        )}
                        {boundarySaveState === "saving" && (
                          <span className="rounded-full bg-[#fdeae7] px-2 py-0.5 text-[10px] font-medium text-[#d93a2a]">
                            Saving...
                          </span>
                        )}
                        {boundarySaveState === "saved" && (
                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                            Saved
                          </span>
                        )}
                        {activeClip &&
                          activeSegments.length > 1 &&
                          (trimMode === "set_start" ||
                            trimMode === "set_end") && (
                            <span className="rounded-full border border-[#e3d5d2] bg-[#ececea] px-2 py-0.5 text-[10px] font-semibold text-[#111111]">
                              Trimming Cut {activeCutIndex + 1} of{" "}
                              {activeSegments.length}
                            </span>
                          )}
                      </div>
                      <p className="text-xs text-[#6f6f6d]">
                        Click any word to jump, drag{" "}
                        <span className="font-semibold text-[#111111]">
                          [ Start / End ]
                        </span>{" "}
                        to trim, add a cut, or fix typos
                      </p>
                    </div>

                    {activeClip && (
                      <div className="flex flex-wrap items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingWordIdx(null);
                            setTrimMode("seek");
                          }}
                          className={`font-geist rounded-full px-3 py-1 text-xs font-medium transition ${
                            trimMode === "seek"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          Seek
                        </button>
                        <button
                          type="button"
                          disabled={!timingInspection.isValid}
                          onClick={() => {
                            setEditingWordIdx(null);
                            setTrimMode("set_start");
                          }}
                          title={
                            activeSegments.length > 1
                              ? `Set start of Cut ${activeCutIndex + 1} of ${activeSegments.length}`
                              : "Set start of the clip"
                          }
                          className={`font-geist rounded-full px-3 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                            trimMode === "set_start"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          {activeSegments.length > 1
                            ? `Set Cut ${activeCutIndex + 1} Start`
                            : "Set Clip Start"}
                        </button>
                        <button
                          type="button"
                          disabled={!timingInspection.isValid}
                          onClick={() => {
                            setEditingWordIdx(null);
                            setTrimMode("set_end");
                          }}
                          title={
                            activeSegments.length > 1
                              ? `Set end of Cut ${activeCutIndex + 1} of ${activeSegments.length}`
                              : "Set end of the clip"
                          }
                          className={`font-geist rounded-full px-3 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                            trimMode === "set_end"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          {activeSegments.length > 1
                            ? `Set Cut ${activeCutIndex + 1} End`
                            : "Set Clip End"}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingWordIdx(null);
                            setTrimMode("add_cut");
                          }}
                          className={`font-geist rounded-full px-3 py-1 text-xs font-medium transition ${
                            trimMode === "add_cut"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          + Add Cut
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingWordIdx(null);
                            setWordEditRange(null);
                            setTranscriptConflictNotice(null);
                            setTrimMode("edit_words");
                          }}
                          className={`font-geist rounded-full px-3 py-1 text-xs font-medium transition ${
                            trimMode === "edit_words"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          Edit Words
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowFineTune((v) => !v)}
                          title="Show or hide fine timing nudge, ending preview, and transition controls"
                          className={`font-geist inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition ${
                            showFineTune
                              ? "bg-[#f2503f] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          Fine-tune
                          {!showFineTune &&
                            activeTransitions.some((t) => t.status === "review") && (
                              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                            )}
                        </button>
                      </div>
                    )}
                  </div>

                  {words.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pb-3 hairline-b">
                      <div className="flex min-w-[220px] flex-1 items-center gap-1.5 rounded-full border border-[#deded9] bg-white px-3 py-1.5 focus-within:border-[#111111]">
                        <Icon
                          icon="solar:magnifer-linear"
                          className="h-3.5 w-3.5 shrink-0 text-[#9a9a98]"
                        />
                        <input
                          type="text"
                          value={transcriptSearchQuery}
                          onChange={(e) =>
                            setTranscriptSearchQuery(e.target.value)
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && searchMatches.length > 0) {
                              e.preventDefault();
                              jumpToSearchMatch(
                                e.shiftKey
                                  ? activeSearchMatchIdx - 1
                                  : activeSearchMatchIdx + 1,
                              );
                            } else if (e.key === "Escape") {
                              setTranscriptSearchQuery("");
                            }
                          }}
                          placeholder="Search transcript or quote..."
                          aria-label="Search transcript or quote"
                          className="w-full bg-transparent text-xs text-[#111111] placeholder:text-[#9a9a98] focus:outline-none"
                        />
                        {transcriptSearchQuery.trim().length > 0 && (
                          <div className="flex shrink-0 items-center gap-1">
                            <span className="font-mono-tech text-[10px] text-[#6f6f6d]">
                              {searchMatches.length === 0
                                ? "0 / 0"
                                : `${Math.min(activeSearchMatchIdx + 1, searchMatches.length)} / ${searchMatches.length}`}
                            </span>
                            <button
                              type="button"
                              disabled={searchMatches.length === 0}
                              onClick={() =>
                                jumpToSearchMatch(activeSearchMatchIdx - 1)
                              }
                              title="Previous match (Shift+Enter)"
                              aria-label="Previous match"
                              className="rounded-full p-0.5 text-[#6f6f6d] hover:bg-[#ececea] hover:text-[#111111] disabled:opacity-35"
                            >
                              <Icon
                                icon="solar:alt-arrow-up-linear"
                                className="h-3 w-3"
                              />
                            </button>
                            <button
                              type="button"
                              disabled={searchMatches.length === 0}
                              onClick={() =>
                                jumpToSearchMatch(activeSearchMatchIdx + 1)
                              }
                              title="Next match (Enter)"
                              aria-label="Next match"
                              className="rounded-full p-0.5 text-[#6f6f6d] hover:bg-[#ececea] hover:text-[#111111] disabled:opacity-35"
                            >
                              <Icon
                                icon="solar:alt-arrow-down-linear"
                                className="h-3 w-3"
                              />
                            </button>
                            <button
                              type="button"
                              onClick={() => setTranscriptSearchQuery("")}
                              title="Clear search"
                              aria-label="Clear search"
                              className="rounded-full p-0.5 text-[#9a9a98] hover:bg-[#ececea] hover:text-[#111111]"
                            >
                              <Icon
                                icon="solar:close-circle-linear"
                                className="h-3.5 w-3.5"
                              />
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingWordIdx(null);
                            if (trimMode === "new_clip") {
                              setTrimMode("seek");
                              setNewClipRange(null);
                              setNewClipTitle("");
                              setNewClipTitleEdited(false);
                              setNewClipError(null);
                            } else {
                              setTrimMode("new_clip");
                              setNewClipRange(null);
                              setNewClipTitle("");
                              setNewClipTitleEdited(false);
                              setNewClipError(null);
                            }
                          }}
                          className={`font-geist inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                            trimMode === "new_clip"
                              ? "border-[#111111] bg-[#111111] text-white"
                              : "border-[#deded9] bg-white text-[#111111] hover:border-[#111111] hover:bg-[#ececea]"
                          }`}
                        >
                          <Icon
                            icon="solar:scissors-square-linear"
                            className="h-3.5 w-3.5"
                          />
                          + New Clip
                        </button>

                        {activeClip && (
                          <button
                            type="button"
                            disabled={
                              !activeClipCleanPreview?.changed || isCleaningClip
                            }
                            onClick={() => void handleCleanActiveClip()}
                            title={
                              activeClipCleanPreview?.changed
                                ? `Remove ${activeClipCleanPreview.removedFillers} filler${activeClipCleanPreview.removedFillers === 1 ? "" : "s"} & ${activeClipCleanPreview.removedPauses} pause${activeClipCleanPreview.removedPauses === 1 ? "" : "s"} (-${activeClipCleanPreview.removedSec.toFixed(1)}s) · 0 credits`
                                : "No filler words or long pauses (>0.7s) found in this clip"
                            }
                            className={`font-geist inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                              activeClipCleanPreview?.changed
                                ? "border-[#f2503f] bg-[#fdeae7] text-[#111111] hover:bg-[#f2503f] hover:text-white"
                                : "cursor-not-allowed border-[#deded9] bg-[#f7f7f5] text-[#9a9a98]"
                            }`}
                          >
                            <Icon
                              icon="solar:magic-stick-3-linear"
                              className="h-3.5 w-3.5"
                            />
                            {isCleaningClip
                              ? "Cleaning..."
                              : activeClipCleanPreview?.changed
                                ? "Clean Pauses & Fillers"
                                : "Clean (none found)"}
                            {activeClipCleanPreview?.changed && !isCleaningClip && (
                              <span className="font-mono-tech rounded-full bg-white/90 px-1.5 py-0.5 text-[10px] font-bold text-[#d93a2a]">
                                -{activeClipCleanPreview.removedSec.toFixed(1)}s
                              </span>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {trimMode === "edit_words" && words.length > 0 && (
                    <div className="mt-3 space-y-2.5 rounded-xl border border-[#deded9] bg-[#f8f8f6] px-3.5 py-3 text-xs text-[#111111]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[#111111]">
                            Edit Words
                          </span>
                          <span className="text-[11px] text-[#6f6f6d]">
                            Text edits, merges, splits, and hiding apply to{" "}
                            <strong className="text-[#111111]">
                              every clip using these words
                            </strong>
                            . Click a word, or Shift-click to select neighbors to merge.
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={
                              wordUndoStack.length === 0 ||
                              transcriptSaveState === "saving"
                            }
                            onClick={() => void handleUndoWordEdit()}
                            title={
                              wordUndoStack.length > 0
                                ? `Undo: ${wordUndoStack[wordUndoStack.length - 1]!.label} (Ctrl+Z)`
                                : "Nothing to undo"
                            }
                            className="inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#111111] transition hover:border-[#111111] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <Icon
                              icon="solar:undo-left-round-linear"
                              className="h-3.5 w-3.5"
                            />
                            Undo
                            {wordUndoStack.length > 0
                              ? ` (${wordUndoStack.length})`
                              : ""}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setWordEditRange(null);
                              setEditingWordIdx(null);
                              setTrimMode("seek");
                            }}
                            className="rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                          >
                            Done
                          </button>
                        </div>
                      </div>

                      {transcriptConflictNotice && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                          <span>{transcriptConflictNotice}</span>
                          <button
                            type="button"
                            onClick={() => setTranscriptConflictNotice(null)}
                            className="font-semibold underline"
                          >
                            Dismiss
                          </button>
                        </div>
                      )}

                      {wordEditRange !== null &&
                        words[wordEditRange.startIdx] &&
                        words[wordEditRange.endIdx] && (() => {
                          const lo = Math.min(
                            wordEditRange.startIdx,
                            wordEditRange.endIdx,
                          );
                          const hi = Math.max(
                            wordEditRange.startIdx,
                            wordEditRange.endIdx,
                          );
                          const isRange = hi > lo;
                          const selectedSlice = words.slice(lo, hi + 1);
                          const firstWord = selectedSlice[0]!;
                          const lastWord = selectedSlice[selectedSlice.length - 1]!;
                          const allHidden = selectedSlice.every((w) => w.hidden);
                          const splitParts = wordEditDraftText
                            .trim()
                            .split(/\s+/)
                            .filter(Boolean);
                          const canSplit = !isRange && splitParts.length >= 2;

                          return (
                            <div className="space-y-2 rounded-lg border border-[#f2503f]/30 bg-white p-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <span className="font-medium text-[#111111]">
                                  {isRange ? (
                                    <>
                                      Merging {selectedSlice.length} words:{" "}
                                      <span className="font-semibold text-[#f2503f]">
                                        {selectedSlice
                                          .map((w) => `"${w.w}"`)
                                          .join(" + ")}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      Selected word:{" "}
                                      <span className="font-semibold text-[#f2503f]">
                                        &ldquo;{firstWord.w}&rdquo;
                                      </span>
                                      {firstWord.hidden && (
                                        <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                          Hidden from captions
                                        </span>
                                      )}
                                    </>
                                  )}
                                  <span className="font-mono-tech ml-2 text-[10px] text-[#6f6f6d]">
                                    {formatTimecode(firstWord.s)}–
                                    {formatTimecode(lastWord.e)}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setWordEditRange(null)}
                                  className="text-[11px] text-[#6f6f6d] hover:text-[#111111]"
                                >
                                  Clear
                                </button>
                              </div>

                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="text"
                                  value={wordEditDraftText}
                                  onChange={(e) =>
                                    setWordEditDraftText(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      if (isRange) {
                                        void handleMergeSelectedWords(
                                          lo,
                                          hi,
                                          wordEditDraftText,
                                        );
                                      } else if (canSplit) {
                                        void handleSplitSelectedWord(
                                          lo,
                                          wordEditDraftText,
                                        );
                                      } else {
                                        void handleSaveWordEdit(
                                          lo,
                                          wordEditDraftText,
                                        );
                                      }
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      setWordEditRange(null);
                                    }
                                  }}
                                  placeholder={
                                    isRange
                                      ? "Replacement word (e.g. Nvidia)"
                                      : "Edit word or add a space to split"
                                  }
                                  className="min-w-[180px] flex-1 rounded-full border border-[#deded9] bg-white px-3 py-1.5 text-xs text-[#111111] focus:border-[#f2503f] focus:outline-none"
                                />

                                {isRange ? (
                                  <button
                                    type="button"
                                    disabled={
                                      !wordEditDraftText.trim() ||
                                      transcriptSaveState === "saving"
                                    }
                                    onClick={() =>
                                      void handleMergeSelectedWords(
                                        lo,
                                        hi,
                                        wordEditDraftText,
                                      )
                                    }
                                    className="font-geist rounded-full bg-[#f2503f] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#d93a2a] disabled:opacity-50"
                                  >
                                    Merge words
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      disabled={
                                        !wordEditDraftText.trim() ||
                                        wordEditDraftText.trim() ===
                                          firstWord.w ||
                                        transcriptSaveState === "saving"
                                      }
                                      onClick={() =>
                                        void handleSaveWordEdit(
                                          lo,
                                          wordEditDraftText,
                                        )
                                      }
                                      className="font-geist rounded-full bg-[#111111] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#222222] disabled:opacity-45"
                                    >
                                      Save text
                                    </button>
                                    <button
                                      type="button"
                                      disabled={
                                        !canSplit ||
                                        transcriptSaveState === "saving"
                                      }
                                      title="Type two or more words separated by a space in the box, then click Split word"
                                      onClick={() =>
                                        void handleSplitSelectedWord(
                                          lo,
                                          wordEditDraftText,
                                        )
                                      }
                                      className="font-geist rounded-full border border-[#deded9] bg-white px-3 py-1.5 text-[11px] font-semibold text-[#111111] hover:border-[#111111] disabled:cursor-not-allowed disabled:opacity-45"
                                    >
                                      Split word
                                    </button>
                                    {hi + 1 < words.length && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setWordEditRange({
                                            startIdx: lo,
                                            endIdx: hi + 1,
                                          });
                                          setWordEditDraftText(firstWord.w);
                                        }}
                                        title={`Select "${firstWord.w}" + "${words[hi + 1]!.w}" to merge`}
                                        className="font-geist rounded-full border border-[#f2503f]/50 bg-[#fdeae7]/60 px-3 py-1.5 text-[11px] font-semibold text-[#111111] hover:bg-[#f2503f] hover:text-white"
                                      >
                                        Merge with &ldquo;{words[hi + 1]!.w}
                                        &rdquo;
                                      </button>
                                    )}
                                  </>
                                )}

                                {isRange && hi + 1 < words.length && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setWordEditRange({
                                        startIdx: lo,
                                        endIdx: hi + 1,
                                      })
                                    }
                                    className="rounded-full border border-[#deded9] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                                  >
                                    + Include &ldquo;{words[hi + 1]!.w}&rdquo;
                                  </button>
                                )}

                                <button
                                  type="button"
                                  disabled={transcriptSaveState === "saving"}
                                  title="Removes from captions only (preview, export, SRT); audio and video stay"
                                  onClick={() =>
                                    void handleToggleHideSelectedWords(
                                      lo,
                                      hi,
                                      !allHidden,
                                    )
                                  }
                                  className="font-geist rounded-full border border-[#deded9] bg-white px-3 py-1.5 text-[11px] font-semibold text-[#111111] hover:border-[#111111] disabled:opacity-45"
                                >
                                  {allHidden
                                    ? "Show in captions"
                                    : "Hide from captions"}
                                </button>
                              </div>
                            </div>
                          );
                        })()}
                    </div>
                  )}

                  {trimMode === "new_clip" && words.length > 0 && (
                    <div className="mt-3 space-y-2 rounded-xl border border-[#f2503f]/40 bg-[#fdeae7]/70 px-3.5 py-2.5 text-xs text-[#111111]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">
                          {newClipRange === null
                            ? "Click the first word of the passage you want to clip."
                            : newClipRange.endIdx === null
                              ? `Start at ${formatTimecode(words[newClipRange.startIdx]!.s)} — now click the last word.`
                              : `Selected ${formatTimecode(words[newClipRange.startIdx]!.s)} – ${formatTimecode(words[newClipRange.endIdx]!.e)} (${Math.max(1, Math.round(words[newClipRange.endIdx]!.e - words[newClipRange.startIdx]!.s))}s)`}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {newClipRange !== null && (
                            <button
                              type="button"
                              onClick={() => {
                                setNewClipRange(null);
                                setNewClipTitle("");
                                setNewClipTitleEdited(false);
                                setNewClipError(null);
                              }}
                              className="rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                            >
                              Reset
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setTrimMode("seek");
                              setNewClipRange(null);
                              setNewClipTitle("");
                              setNewClipTitleEdited(false);
                              setNewClipError(null);
                            }}
                            className="rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d] hover:text-[#111111]"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>

                      {newClipRange?.endIdx !== null &&
                        newClipRange !== null && (
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              value={newClipTitle}
                              onChange={(e) => {
                                setNewClipTitle(e.target.value);
                                setNewClipTitleEdited(true);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleCreateManualClip();
                                }
                              }}
                              placeholder="Clip title (optional)"
                              className="min-w-[200px] flex-1 rounded-full border border-[#deded9] bg-white px-3 py-1.5 text-xs text-[#111111] focus:border-[#111111] focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={isCreatingClip}
                              onClick={() => void handleCreateManualClip()}
                              className="font-geist rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#f2503f] disabled:opacity-50"
                            >
                              {isCreatingClip
                                ? "Creating..."
                                : "Create Clip (0 cr)"}
                            </button>
                          </div>
                        )}

                      {newClipError && (
                        <p className="text-[11px] font-medium text-red-700">
                          {newClipError}
                        </p>
                      )}
                    </div>
                  )}

                  {activeClip && cleanUndoByClipId[activeClip.id] && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-950">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Icon
                          icon="solar:check-circle-bold"
                          className="h-4 w-4 text-emerald-600"
                        />
                        {cleanUndoByClipId[activeClip.id]!.summary}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isCleaningClip}
                          onClick={() =>
                            void handleUndoCleanClip(activeClip.id)
                          }
                          className="font-geist rounded-full border border-emerald-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
                        >
                          Undo Clean
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCleanUndoByClipId((prev) => {
                              const next = { ...prev };
                              delete next[activeClip.id];
                              return next;
                            })
                          }
                          title="Dismiss"
                          aria-label="Dismiss cleanup notice"
                          className="rounded-full p-0.5 text-emerald-700 hover:bg-emerald-100"
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  )}

                  {trimMode === "add_cut" && activeClip && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e3d5d2] bg-[#ececea] px-3.5 py-2 text-xs text-[#111111]">
                      <span>
                        Click any word below to append a new ~10s cut to{" "}
                        <strong>{activeClip.title}</strong>
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleAddCutAtTime(currentTime)}
                          className="font-geist rounded-full bg-[#111111] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[#d93a2a]"
                        >
                          Add at Playhead ({formatTimecode(currentTime)})
                        </button>
                        <button
                          type="button"
                          onClick={() => setTrimMode("seek")}
                          className="rounded-full border border-[#e3d5d2] bg-white px-2.5 py-1 text-[11px] font-medium text-[#6f6f6d]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {!timingInspection.isValid && words.length > 0 && (
                    <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
                      <span className="font-semibold">Trimming disabled:</span>{" "}
                      {timingInspection.reason ?? "Transcript timing is missing or unavailable."}
                    </div>
                  )}

                  {showFineTune &&
                    activeClip &&
                    words.length > 0 &&
                    timingInspection.isValid && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#deded9] bg-[#f8f8f6] px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2 py-0.5 text-[11px]">
                          <span className="font-medium text-[#6f6f6d]">
                            {activeSegments.length > 1
                              ? `Cut ${activeCutIndex + 1} Start`
                              : "Start"}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleNudgeBoundary("start", -0.1)}
                            title="Nudge start 0.1s earlier"
                            className="rounded-full px-1.5 py-0.5 font-semibold text-[#111111] hover:bg-[#ececea]"
                          >
                            −
                          </button>
                          <span className="font-mono-tech min-w-[44px] text-center text-[10px] font-semibold text-[#111111]">
                            {activeCutSegment
                              ? (() => {
                                  const tenths = Math.round(activeCutSegment.start_sec * 10);
                                  return `${formatTimecode(Math.floor(tenths / 10))}.${tenths % 10}`;
                                })()
                              : "--:--.-"}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleNudgeBoundary("start", 0.1)}
                            title="Nudge start 0.1s later"
                            className="rounded-full px-1.5 py-0.5 font-semibold text-[#111111] hover:bg-[#ececea]"
                          >
                            +
                          </button>
                        </div>
                        <div className="inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2 py-0.5 text-[11px]">
                          <span className="font-medium text-[#6f6f6d]">End</span>
                          <button
                            type="button"
                            onClick={() => handleNudgeBoundary("end", -0.05)}
                            title="Nudge end 0.05s earlier"
                            className="rounded-full px-1.5 py-0.5 font-semibold text-[#111111] hover:bg-[#ececea]"
                          >
                            −
                          </button>
                          <button
                            type="button"
                            onClick={() => handleNudgeBoundary("end", 0.05)}
                            title="Nudge end 0.05s later"
                            className="rounded-full px-1.5 py-0.5 font-semibold text-[#111111] hover:bg-[#ececea]"
                          >
                            +
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={handlePreviewClipEnding}
                          title="Play the last 3.5 seconds to check the ending"
                          className="font-geist inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#111111] transition hover:border-[#111111] hover:bg-[#ececea]"
                        >
                          <Icon icon="solar:play-bold" className="h-2.5 w-2.5" />
                          Preview ending
                        </button>
                        {activeClipHasModifiedBounds && (
                          <button
                            type="button"
                            onClick={handleResetBoundaries}
                            title="Restore the original clip start and end"
                            className="font-geist inline-flex items-center gap-1 rounded-full border border-[#e3d5d2] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#6f6f6d] transition hover:border-[#111111] hover:text-[#111111]"
                          >
                            Reset
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-0.5 text-[10px]">
                        <button
                          type="button"
                          onClick={() => setTranscriptViewMode("context")}
                          className={`rounded-full px-2.5 py-0.5 font-semibold transition ${
                            transcriptViewMode === "context"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          Around Clip (±10s)
                        </button>
                        <button
                          type="button"
                          onClick={() => setTranscriptViewMode("full")}
                          className={`rounded-full px-2.5 py-0.5 font-semibold transition ${
                            transcriptViewMode === "full"
                              ? "bg-[#111111] text-white"
                              : "text-[#6f6f6d] hover:text-[#111111]"
                          }`}
                        >
                          Full Transcript
                        </button>
                      </div>
                    </div>
                  )}

                  {activeClip && activeContextReview?.needsReview && (
                    <div className="mt-3 rounded-xl border border-amber-300/80 bg-amber-50/90 px-3.5 py-2.5 text-xs text-amber-950">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-semibold">
                          <Icon
                            icon="solar:danger-triangle-linear"
                            className="h-4 w-4 text-amber-700"
                          />
                          Check context before exporting
                        </span>
                        <span className="text-[10px] text-amber-800">
                          Optional — you can still export anytime
                        </span>
                      </div>
                      <ul className="mt-1.5 space-y-1 text-[11px] text-amber-900">
                        {activeContextReview.warnings.map((w) => (
                          <li key={w.code}>
                            <strong className="font-semibold">{w.label}:</strong>{" "}
                            {w.detail}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {activeClip && activeContextReview?.durationWarning && (
                    <div className="mt-2 rounded-xl border border-[#deded9] bg-[#f8f8f6] px-3.5 py-2 text-[11px] text-[#6f6f6d]">
                      <strong className="font-semibold text-[#111111]">
                        Length note:
                      </strong>{" "}
                      {activeContextReview.durationWarning}
                    </div>
                  )}

                  {words.length === 0 ? (
                    <div className="py-10 text-center text-sm text-[#9a9a98]">
                      Your transcript will appear here once transcription finishes.
                    </div>
                  ) : (
                    <div
                      ref={transcriptContainerRef}
                      className="studio-scroll mt-4 max-h-[320px] overflow-y-auto pr-2 leading-relaxed"
                    >
                      <div className="flex flex-wrap gap-x-1.5 gap-y-1.5">
                        {(() => {
                          const targetSeg = activeSegments[activeCutIndex];
                          let cutFirstIdx = -1;
                          let cutLastIdx = -1;
                          if (targetSeg) {
                            words.forEach((w, wIdx) => {
                              if (
                                typeof targetSeg.start_word_idx === "number" &&
                                wIdx < targetSeg.start_word_idx
                              ) {
                                return;
                              }
                              if (
                                typeof targetSeg.end_word_idx === "number" &&
                                wIdx > targetSeg.end_word_idx
                              ) {
                                return;
                              }
                              if (
                                w.e > targetSeg.start_sec + 0.02 &&
                                w.s < targetSeg.end_sec - 0.02
                              ) {
                                if (cutFirstIdx === -1) cutFirstIdx = wIdx;
                                cutLastIdx = wIdx;
                              }
                            });
                          }

                          const useContextWindow =
                            transcriptViewMode === "context" &&
                            Boolean(activeClip) &&
                            Boolean(activeReviewContext) &&
                            trimMode !== "new_clip" &&
                            transcriptSearchQuery.trim().length === 0 &&
                            activeReviewContext!.selected.startIdx !== -1;

                          const visibleIndices: number[] = [];
                          if (useContextWindow && activeReviewContext) {
                            const { beforeContext, selected, afterContext } =
                              activeReviewContext;
                            const minIdx =
                              beforeContext.startIdx !== -1
                                ? beforeContext.startIdx
                                : selected.startIdx;
                            const maxIdx =
                              afterContext.endIdx !== -1
                                ? afterContext.endIdx
                                : selected.endIdx;
                            for (let i = minIdx; i <= maxIdx; i++) {
                              visibleIndices.push(i);
                            }
                          } else {
                            for (let i = 0; i < words.length; i++) {
                              visibleIndices.push(i);
                            }
                          }

                          return visibleIndices.map((idx) => {
                            const token = words[idx]!;
                            const transcriptSyncTime = currentTime;
                            const isCurrent =
                              transcriptSyncTime >= token.s &&
                              transcriptSyncTime <= token.e + 0.04;
                            const inActiveClip = activeSegments.some((s) => {
                              if (
                                typeof s.start_word_idx === "number" &&
                                idx < s.start_word_idx
                              ) {
                                return false;
                              }
                              if (
                                typeof s.end_word_idx === "number" &&
                                idx > s.end_word_idx
                              ) {
                                return false;
                              }
                              return token.e > s.start_sec && token.s < s.end_sec;
                            });
                            const isFirstBeforeContext =
                              useContextWindow &&
                              activeReviewContext?.hasBeforeContext &&
                              idx === activeReviewContext.beforeContext.startIdx;
                            const isFirstAfterContext =
                              useContextWindow &&
                              activeReviewContext?.hasAfterContext &&
                              idx === activeReviewContext.afterContext.startIdx;
                            const isActiveSearchMatch =
                              activeSearchWordSet.has(idx);
                            const isSearchMatch = searchMatchWordSet.has(idx);
                            const inNewClipSelection =
                              trimMode === "new_clip" &&
                              newClipRange !== null &&
                              (newClipRange.endIdx === null
                                ? idx === newClipRange.startIdx
                                : idx >= newClipRange.startIdx &&
                                  idx <= newClipRange.endIdx);
                            const inWordEditSelection =
                              trimMode === "edit_words" &&
                              wordEditRange !== null &&
                              idx >= Math.min(wordEditRange.startIdx, wordEditRange.endIdx) &&
                              idx <= Math.max(wordEditRange.startIdx, wordEditRange.endIdx);
                            const isFiller = isFillerWord(token.w);

                            if (editingWordIdx === idx) {
                              return (
                                <input
                                  key={`edit-${idx}-${token.s}`}
                                  type="text"
                                  autoFocus
                                  value={editingWordText}
                                  onChange={(e) =>
                                    setEditingWordText(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void handleSaveWordEdit(
                                        idx,
                                        editingWordText,
                                      );
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      wordEditCancelRef.current = true;
                                      setEditingWordIdx(null);
                                    }
                                  }}
                                  onBlur={() =>
                                    void handleSaveWordEdit(idx, editingWordText)
                                  }
                                  style={{
                                    width: `${Math.max(4, editingWordText.length + 2)}ch`,
                                  }}
                                  className="rounded-md border border-[#f2503f] bg-white px-1.5 py-0.5 text-sm font-medium text-[#111111] shadow-sm focus:outline-none"
                                />
                              );
                            }

                            return (
                              <span
                                key={`${idx}-${token.s}`}
                                className="inline-flex items-center gap-1"
                              >
                                {isFirstBeforeContext && (
                                  <span className="font-mono-tech mr-1 rounded border border-dashed border-[#c9c9c4] bg-[#f3f3f0] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[#6f6f6d]">
                                    Before clip
                                  </span>
                                )}
                                {isFirstAfterContext && (
                                  <span className="font-mono-tech ml-1 mr-1 rounded border border-dashed border-[#c9c9c4] bg-[#f3f3f0] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[#6f6f6d]">
                                    After clip
                                  </span>
                                )}
                                {idx === cutFirstIdx &&
                                  activeClip &&
                                  timingInspection.isValid && (
                                  <span
                                    draggable
                                    onDragStart={(e) => {
                                      e.dataTransfer.setData("text/plain", "start");
                                      e.dataTransfer.effectAllowed = "move";
                                      setDragHandleMode("start");
                                    }}
                                    onDragEnd={() => setDragHandleMode(null)}
                                    title={
                                      activeSegments.length > 1
                                        ? `Drag onto any word to move Cut ${activeCutIndex + 1} start`
                                        : "Drag onto any word to move clip start"
                                    }
                                    className="font-mono-tech cursor-grab select-none rounded border border-[#d93a2a] bg-[#f2503f] px-1.5 py-0.5 text-[10px] font-bold text-white active:cursor-grabbing"
                                  >
                                    {activeSegments.length > 1
                                      ? `[ Cut ${activeCutIndex + 1} Start`
                                      : "[ Clip Start"}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  data-word-idx={idx}
                                  data-word-start={token.s}
                                  onClick={(e) =>
                                    handleWordClick(token, idx, {
                                      shiftKey: e.shiftKey,
                                    })
                                  }
                                  onDragOver={(e) => {
                                    if (dragHandleMode) e.preventDefault();
                                  }}
                                  onDrop={(e) => {
                                    e.preventDefault();
                                    handleDropTranscriptHandle(token, idx);
                                  }}
                                  title={
                                    token.hidden
                                      ? `"${token.w}" is hidden from captions (audio & video stay)`
                                      : token.uncertain
                                        ? token.suggestedCorrection
                                          ? `Possibly misheard — suggested: "${token.suggestedCorrection}" (click in Edit Words to fix)`
                                          : "Possibly misheard — review this word"
                                        : trimMode === "edit_words"
                                          ? `Click to edit "${token.w}" (Shift-click another word to merge)`
                                          : isFiller && inActiveClip
                                            ? `${token.s.toFixed(2)}s - ${token.e.toFixed(2)}s (filler word)`
                                            : `${token.s.toFixed(2)}s - ${token.e.toFixed(2)}s`
                                  }
                                  className={`rounded-md px-1.5 py-0.5 text-sm transition ${
                                    dragHandleMode
                                      ? "ring-1 ring-dashed ring-[#f2503f]"
                                      : ""
                                  } ${
                                    inWordEditSelection
                                      ? "bg-[#f2503f] font-semibold text-white ring-2 ring-[#f2503f]/40"
                                      : isCurrent
                                        ? "bg-[#111111] font-semibold text-white shadow-sm"
                                        : inNewClipSelection
                                          ? "bg-[#f2503f] font-medium text-white"
                                          : isActiveSearchMatch
                                            ? "bg-amber-300 font-semibold text-[#111111] ring-2 ring-amber-500"
                                            : isSearchMatch
                                              ? "bg-amber-100 text-[#111111] ring-1 ring-amber-300"
                                              : inActiveClip
                                                ? "bg-[#fdeae7] text-[#111111] hover:bg-[#e8e3df]"
                                                : "text-[#6f6f6d] hover:bg-[#ececea] hover:text-[#111111]"
                                  } ${
                                    token.hidden
                                      ? "line-through opacity-55"
                                      : trimMode === "edit_words"
                                        ? "underline decoration-[#f2503f]/40 decoration-dotted underline-offset-4"
                                        : trimMode === "seek" &&
                                            inActiveClip &&
                                            isFiller
                                          ? "underline decoration-amber-500/70 decoration-dashed underline-offset-4"
                                          : ""
                                  }`}
                                >
                                  {token.w}
                                </button>
                                {idx === cutLastIdx &&
                                  activeClip &&
                                  timingInspection.isValid && (
                                  <span
                                    draggable
                                    onDragStart={(e) => {
                                      e.dataTransfer.setData("text/plain", "end");
                                      e.dataTransfer.effectAllowed = "move";
                                      setDragHandleMode("end");
                                    }}
                                    onDragEnd={() => setDragHandleMode(null)}
                                    title={
                                      activeSegments.length > 1
                                        ? `Drag onto any word to move Cut ${activeCutIndex + 1} end`
                                        : "Drag onto any word to move clip end"
                                    }
                                    className="font-mono-tech cursor-grab select-none rounded border border-[#d93a2a] bg-[#f2503f] px-1.5 py-0.5 text-[10px] font-bold text-white active:cursor-grabbing"
                                  >
                                    {activeSegments.length > 1
                                      ? `Cut ${activeCutIndex + 1} End ]`
                                      : "Clip End ]"}
                                  </span>
                                )}
                              </span>
                            );
                          });
                        })()}
                      </div>
                    </div>
                  )}
                </div>

                {/* Cut-to-Cut Transition Review (Multi-Cut Remixes — inside Fine-tune) */}
                {showFineTune && activeClip && activeSegments.length > 1 && (
                  <div className="glass-card rounded-[24px] p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 hairline-b">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-geist text-base font-semibold text-[#111111]">
                            Transitions
                          </h2>
                          <span className="rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] font-medium text-[#6f6f6d]">
                            {activeTransitions.length} cut
                            {activeTransitions.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <p className="text-xs text-[#6f6f6d]">
                          Preview each cut, restore pauses, or soften audio between moments.
                        </p>
                      </div>
                      {activeClipHasModifiedBounds && (
                        <button
                          type="button"
                          onClick={handleResetBoundaries}
                          className="font-geist rounded-full border border-[#deded9] bg-white px-3 py-1 text-[11px] font-semibold text-[#6f6f6d] hover:border-[#111111] hover:text-[#111111]"
                        >
                          Reset cuts
                        </button>
                      )}
                    </div>

                    <div className="mt-3 space-y-3">
                      {activeTransitions.map((tr) => {
                        const outSeg = activeSegments[tr.cutIndex]!;
                        const inSeg = activeSegments[tr.cutIndex + 1]!;
                        const currentSetting = getTransitionSettingForJoin(
                          activeClip.edit_data?.transitions,
                          tr.cutIndex,
                        );
                        return (
                          <div
                            key={`tr-${tr.cutIndex}`}
                            className="rounded-2xl border border-[#deded9] bg-[#f8f8f6] p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-geist text-xs font-semibold text-[#111111]">
                                  Cut {tr.cutIndex + 1} → Cut {tr.cutIndex + 2}
                                </span>
                                <span className="font-mono-tech text-[10px] text-[#6f6f6d]">
                                  {formatTimecode(outSeg.end_sec)} →{" "}
                                  {formatTimecode(inSeg.start_sec)}
                                </span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                    tr.status === "unverified"
                                      ? "bg-amber-100 text-amber-900"
                                      : tr.status === "review"
                                        ? "bg-amber-50 text-amber-900 border border-amber-300"
                                        : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                                  }`}
                                >
                                  {tr.status === "unverified"
                                    ? "Check manually"
                                    : tr.status === "review"
                                      ? "Needs check"
                                      : "Smooth"}
                                </span>
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleAuditionTransition(tr.cutIndex)
                                  }
                                  title="Play 2.5s before and after this cut"
                                  className="font-geist inline-flex items-center gap-1 rounded-full bg-[#111111] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#f2503f]"
                                >
                                  <Icon
                                    icon="solar:play-bold"
                                    className="h-3 w-3"
                                  />
                                  Preview cut
                                </button>
                                <div className="flex items-center rounded-full border border-[#deded9] bg-white p-0.5 text-[10px]">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSetTransitionMode(
                                        tr.cutIndex,
                                        "hard_cut",
                                      )
                                    }
                                    className={`rounded-full px-2 py-0.5 font-semibold transition ${
                                      currentSetting.mode === "hard_cut"
                                        ? "bg-[#111111] text-white"
                                        : "text-[#6f6f6d] hover:text-[#111111]"
                                    }`}
                                  >
                                    Hard Cut
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSetTransitionMode(
                                        tr.cutIndex,
                                        "audio_crossfade",
                                      )
                                    }
                                    title="Soften audio across this cut without fading the video"
                                    className={`rounded-full px-2 py-0.5 font-semibold transition ${
                                      currentSetting.mode === "audio_crossfade"
                                        ? "bg-[#111111] text-white"
                                        : "text-[#6f6f6d] hover:text-[#111111]"
                                    }`}
                                  >
                                    Soft Audio Blend
                                  </button>
                                </div>
                              </div>
                            </div>

                            {/* Outgoing & Incoming Transcript Edges */}
                            {tr.timingValid && (
                              <div className="mt-2.5 grid gap-2 text-[11px] sm:grid-cols-2">
                                <div className="rounded-xl border border-[#e3e3e1] bg-white px-2.5 py-2">
                                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-[#6f6f6d]">
                                    <span>Cut {tr.cutIndex + 1} End</span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        seekProxyToSegment(
                                          tr.cutIndex,
                                          Math.max(
                                            outSeg.start_sec,
                                            outSeg.end_sec - 2,
                                          ),
                                          false,
                                        )
                                      }
                                      className="text-[#f2503f] hover:underline"
                                    >
                                      Trim
                                    </button>
                                  </div>
                                  <p className="mt-1 text-[#111111]">
                                    …{tr.outgoingTailText || "(no speech)"}
                                  </p>
                                  {tr.outgoingExcludedAfterText && (
                                    <p className="mt-1 text-[10px] italic text-[#9a9a98]">
                                      Cut out after: {tr.outgoingExcludedAfterText}…
                                    </p>
                                  )}
                                </div>

                                <div className="rounded-xl border border-[#e3e3e1] bg-white px-2.5 py-2">
                                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-[#6f6f6d]">
                                    <span>Cut {tr.cutIndex + 2} Start</span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        seekProxyToSegment(
                                          tr.cutIndex + 1,
                                          inSeg.start_sec,
                                          false,
                                        )
                                      }
                                      className="text-[#f2503f] hover:underline"
                                    >
                                      Trim
                                    </button>
                                  </div>
                                  {tr.incomingExcludedBeforeText && (
                                    <p className="mt-1 text-[10px] italic text-[#9a9a98]">
                                      Cut out before: …{tr.incomingExcludedBeforeText}
                                    </p>
                                  )}
                                  <p className="mt-1 text-[#111111]">
                                    {tr.incomingHeadText || "(no speech)"}…
                                  </p>
                                </div>
                              </div>
                            )}

                            {/* Classified Issues & Quick Repairs */}
                            {(tr.issues.length > 0 || tr.canRestoreOutgoingPause) && (
                              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                                <div className="space-y-1 text-[11px]">
                                  {tr.issues.map((issue) => (
                                    <p
                                      key={`${tr.cutIndex}-${issue.code}`}
                                      className={
                                        issue.severity === "review"
                                          ? "text-amber-900"
                                          : "text-[#6f6f6d]"
                                      }
                                    >
                                      <strong className="font-semibold">
                                        {issue.label}:
                                      </strong>{" "}
                                      {issue.detail}
                                    </p>
                                  ))}
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  {tr.canRestoreOutgoingPause && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleRestoreOutgoingPause(tr.cutIndex)
                                      }
                                      className="rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[10px] font-semibold text-[#111111] hover:border-[#111111]"
                                    >
                                      + Restore pause
                                    </button>
                                  )}
                                  {tr.issues.some(
                                    (i) =>
                                      i.suggestedAction ===
                                      "extend_outgoing_sentence",
                                  ) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleExpandSentenceForCut(
                                          tr.cutIndex,
                                          "following",
                                        )
                                      }
                                      className="rounded-full border border-amber-400 bg-white px-2.5 py-0.5 text-[10px] font-semibold text-amber-950 hover:bg-amber-50"
                                    >
                                      + Finish Cut {tr.cutIndex + 1} sentence
                                    </button>
                                  )}
                                  {tr.issues.some(
                                    (i) =>
                                      i.suggestedAction ===
                                      "extend_incoming_preceding_sentence",
                                  ) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleExpandSentenceForCut(
                                          tr.cutIndex + 1,
                                          "preceding",
                                        )
                                      }
                                      className="rounded-full border border-amber-400 bg-white px-2.5 py-0.5 text-[10px] font-semibold text-amber-950 hover:bg-amber-50"
                                    >
                                      + Add Cut {tr.cutIndex + 2} setup
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Right 5 Columns: Single Clips | Remixed Tabs */}
              <div className="lg:col-span-5">
                <div className="glass-card rounded-[24px] p-5">
                  <div className="flex items-center justify-between gap-2 pb-4 hairline-b">
                    <div className="flex flex-wrap items-center gap-1 rounded-full border border-[#deded9] bg-[#ececea] p-1">
                      <button
                        type="button"
                        onClick={() => {
                          setRightTab("single");
                          if (
                            singleClips.length > 0 &&
                            (!activeClip ||
                              !singleClips.some((c) => c.id === activeClip.id))
                          ) {
                            setSelectedClipId(singleClips[0]!.id);
                          }
                        }}
                        className={`font-geist inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                          rightTab === "single"
                            ? "bg-[#111111] text-white shadow-sm"
                            : "text-[#6f6f6d] hover:text-[#111111]"
                        }`}
                      >
                        <Icon icon="solar:scissors-linear" className="h-4 w-4" />
                        Single Clips ({singleClips.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRightTab("remixed");
                          if (
                            remixedClips.length > 0 &&
                            (!activeClip ||
                              !remixedClips.some((c) => c.id === activeClip.id))
                          ) {
                            setSelectedClipId(remixedClips[0]!.id);
                          }
                        }}
                        className={`font-geist inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                          rightTab === "remixed"
                            ? "bg-[#111111] text-white shadow-sm"
                            : "text-[#6f6f6d] hover:text-[#111111]"
                        }`}
                      >
                        <Icon
                          icon="solar:magic-stick-3-linear"
                          className="h-4 w-4"
                        />
                        Remixed ({remixedClips.length})
                      </button>
                    </div>

                    {clips.length > 0 && (
                      <div className="flex shrink-0 items-center gap-0.5 rounded-full border border-[#deded9] bg-[#ececea] p-1">
                        <button
                          type="button"
                          onClick={() => switchClipsView("list")}
                          title="List view"
                          aria-label="List view"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#111111] text-white shadow-sm"
                        >
                          <Icon icon="solar:list-linear" className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => switchClipsView("grid")}
                          title="Grid view"
                          aria-label="Grid view"
                          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[#6f6f6d] transition hover:text-[#111111]"
                        >
                          <Icon icon="solar:widget-2-linear" className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="studio-scroll mt-4 max-h-[760px] space-y-4 overflow-y-auto pr-1">
                      {rightTab === "remixed" && project?.status === "ready" && (
                        <form
                          onSubmit={handleRemixSubmit}
                          className="rounded-2xl border border-[#deded9] bg-[#ececea] p-3.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <p className="font-geist text-xs font-semibold text-[#111111]">
                                AI Stitched Remix
                              </p>
                              <p className="text-[11px] text-[#6f6f6d]">
                                Combine multiple moments across your video into new
                                multi-cut clips.
                              </p>
                            </div>
                          </div>

                          <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
                            <div className="relative flex-1">
                              <Icon
                                icon="solar:magic-stick-3-linear"
                                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#111111]"
                              />
                              <input
                                type="text"
                                value={remixPrompt}
                                onChange={(e) => setRemixPrompt(e.target.value)}
                                disabled={isRemixing}
                                placeholder="e.g. Combine the top mindset shifts into a 45s highlight"
                                className="w-full rounded-xl border border-[#deded9] bg-white py-2 pl-8 pr-3 text-xs text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:outline-none disabled:opacity-60"
                              />
                            </div>
                            <button
                              type="submit"
                              disabled={
                                isRemixing || remixPrompt.trim().length < 2
                              }
                              className="font-geist btn-sea inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold disabled:opacity-45"
                            >
                              <Icon
                                icon={
                                  isRemixing
                                    ? "solar:refresh-linear"
                                    : "solar:stars-minimalistic-linear"
                                }
                                className={`h-3.5 w-3.5 ${isRemixing ? "animate-spin" : ""}`}
                              />
                              {isRemixing ? "Remixing..." : "Generate Remix"}
                            </button>
                          </div>

                          {!remixPrompt.trim() && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {[
                                "Best highlights mix",
                                "Key takeaways recap",
                                "Opening hook + core payoff",
                              ].map((suggestion) => (
                                <button
                                  key={suggestion}
                                  type="button"
                                  disabled={isRemixing}
                                  onClick={() => setRemixPrompt(suggestion)}
                                  className="rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[11px] text-[#6f6f6d] hover:border-[#f2503f] hover:text-[#111111]"
                                >
                                  + {suggestion}
                                </button>
                              ))}
                            </div>
                          )}

                          {remixError && (
                            <p className="mt-2 text-xs text-red-600">
                              {remixError}
                            </p>
                          )}
                        </form>
                      )}

                      {(() => {
                        const tabClips =
                          rightTab === "remixed" ? remixedClips : singleClips;
                        const platformCounts: Record<TargetPlatform, number> = {
                          youtube_shorts: 0,
                          tiktok: 0,
                          instagram_reels: 0,
                        };
                        for (const c of tabClips) {
                          const bp = c.edit_data?.platform_fit?.best_platform;
                          if (bp) platformCounts[bp] += 1;
                        }
                        const filteredClips =
                          platformFilter === "all"
                            ? tabClips
                            : tabClips.filter(
                                (c) =>
                                  c.edit_data?.platform_fit?.best_platform ===
                                  platformFilter,
                              );

                        return (
                          <>
                            {tabClips.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 pb-1">
                                <button
                                  type="button"
                                  onClick={() => setPlatformFilter("all")}
                                  className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                    platformFilter === "all"
                                      ? "border-[#111111] bg-[#111111] text-white"
                                      : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
                                  }`}
                                >
                                  All Platforms ({tabClips.length})
                                </button>
                                {TARGET_PLATFORMS.map((p) => {
                                  const cfg = PLATFORM_CONFIGS[p];
                                  const meta = PLATFORM_UI_META[p];
                                  const isActive = platformFilter === p;
                                  return (
                                    <button
                                      key={p}
                                      type="button"
                                      onClick={() => setPlatformFilter(p)}
                                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                        isActive
                                          ? meta.activeTabClass
                                          : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
                                      }`}
                                    >
                                      <Icon icon={meta.icon} className="h-3 w-3" />
                                      {cfg.shortLabel} ({platformCounts[p]})
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {filteredClips.length === 0 ? (
                              <div className="py-12 text-center text-sm text-[#9a9a98]">
                                {tabClips.length > 0 && platformFilter !== "all"
                                  ? `No clips matched ${PLATFORM_CONFIGS[platformFilter].label} as best fit in this tab.`
                                  : rightTab === "remixed"
                                    ? "No stitched remixes yet. Describe a highlight mix above to combine multiple moments."
                                    : "Single clips will appear here once analysis finishes."}
                              </div>
                            ) : (
                              filteredClips.map((clip, clipIdx) => {
                          const isSelected = activeClip?.id === clip.id;
                          const progress = renderProgress[clip.id] ?? 0;
                          const clipAspect: AspectRatio =
                            clip.edit_data?.output?.aspect ?? "9:16";
                          const clipCropRatio =
                            clip.edit_data?.reframe?.crops?.[clipAspect]?.x ??
                            clip.crop_config?.xOffsetRatio ??
                            0.5;
                          const clipMovingTrack =
                            clip.edit_data?.reframe?.moving_subject_track === true;
                          const clipResolution: ExportResolution =
                            clip.edit_data?.output?.resolution ??
                            effectivePlanConfig.maxExportResolution;
                          const clipStyleId =
                            clip.edit_data?.captions?.style_id ??
                            clip.caption_preset;
                          const movingTrackAllowed = hasPlanFeature(
                            effectivePlanTier,
                            "moving_subject_tracking",
                          );
                          const clipSegs = normalizeClipSegments(
                            clip.start_sec,
                            clip.end_sec,
                            clip.segments,
                          );
                          const clipTotalSec = getSegmentsTotalDuration(clipSegs);
                          const clipReview =
                            words.length > 0 && clipSegs.length > 0
                              ? evaluateWholeClipContextReview(words, clipSegs, {
                                  contextWindowSec: 10,
                                  sourceDurationSec: project?.duration_sec,
                                  granularityHint: transcriptGranularity,
                                })
                              : null;

                          return (
                            <div
                              key={clip.id}
                              onClick={() => handlePreviewClip(clip)}
                              className={`cursor-pointer rounded-2xl border p-4 transition ${
                                isSelected
                                  ? "border-[#f2503f] bg-[#f5f5f3] shadow-sm"
                                  : "border-[#e3e3e1] bg-[#f8f8f6] hover:border-[#f2503f] hover:bg-white"
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex min-w-0 flex-1 items-start gap-2">
                                  <span
                                    className={`font-geist mt-0.5 inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-bold ${
                                      isSelected
                                        ? "bg-[#111111] text-white"
                                        : "bg-[#ececea] text-[#111111]"
                                    }`}
                                  >
                                    #{clipIdx + 1}
                                  </span>
                                  {editingTitleClipId === clip.id ? (
                                    (() => {
                                      const trimmedLen = editingTitleText
                                        .trim()
                                        .replace(/\s+/g, " ").length;
                                      const rawLen = editingTitleText.length;
                                      const overLimit =
                                        trimmedLen > CLIP_TITLE_MAX_CHARS;
                                      const isEmpty = trimmedLen === 0;
                                      const isSaving =
                                        titleSavingClipId === clip.id;
                                      const submitManualTitle = async () => {
                                        const check =
                                          validateManualClipTitle(
                                            editingTitleText,
                                          );
                                        if (!check.ok) {
                                          setTitleFeedback((prev) => ({
                                            ...prev,
                                            [clip.id]: {
                                              type: "error",
                                              message: check.error,
                                            },
                                          }));
                                          return;
                                        }
                                        if (check.title === clip.title) {
                                          setEditingTitleClipId(null);
                                          setTitleFeedback((prev) => {
                                            const next = { ...prev };
                                            delete next[clip.id];
                                            return next;
                                          });
                                          return;
                                        }
                                        setTitleSavingClipId(clip.id);
                                        setTitleFeedback((prev) => {
                                          const next = { ...prev };
                                          delete next[clip.id];
                                          return next;
                                        });
                                        const ok = await patchClip(clip.id, {
                                          title: check.title,
                                        });
                                        setTitleSavingClipId(null);
                                        if (ok) {
                                          setEditingTitleClipId(null);
                                          setTitleFeedback((prev) => ({
                                            ...prev,
                                            [clip.id]: {
                                              type: "saved",
                                              message: "Title saved",
                                            },
                                          }));
                                        } else {
                                          setTitleFeedback((prev) => ({
                                            ...prev,
                                            [clip.id]: {
                                              type: "error",
                                              message:
                                                "Couldn't save title. Your edit is still in the box.",
                                            },
                                          }));
                                        }
                                      };
                                      return (
                                        <div
                                          className="flex min-w-0 flex-1 flex-col gap-1.5"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <input
                                            type="text"
                                            autoFocus
                                            aria-label="Edit clip title"
                                            value={editingTitleText}
                                            disabled={isSaving}
                                            onChange={(e) => {
                                              setEditingTitleText(
                                                e.target.value,
                                              );
                                              if (titleFeedback[clip.id]) {
                                                setTitleFeedback((prev) => {
                                                  const next = { ...prev };
                                                  delete next[clip.id];
                                                  return next;
                                                });
                                              }
                                            }}
                                            onKeyDown={(e) => {
                                              if (e.key === "Enter") {
                                                e.preventDefault();
                                                void submitManualTitle();
                                              } else if (e.key === "Escape") {
                                                e.preventDefault();
                                                setEditingTitleClipId(null);
                                              }
                                            }}
                                            className={`min-w-0 w-full rounded-lg border bg-white px-2.5 py-1.5 text-xs font-semibold text-[#111111] focus:outline-none focus:ring-2 ${
                                              overLimit
                                                ? "border-red-500 focus:ring-red-500/30"
                                                : "border-[#f2503f] focus:ring-[#f2503f]/30"
                                            }`}
                                          />
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span
                                              className={`text-[10px] font-medium ${
                                                overLimit
                                                  ? "text-red-600 font-semibold"
                                                  : "text-[#6b6b68]"
                                              }`}
                                            >
                                              {trimmedLen || rawLen}/
                                              {CLIP_TITLE_MAX_CHARS} characters
                                              {overLimit
                                                ? ` (max ${CLIP_TITLE_MAX_CHARS})`
                                                : ""}
                                            </span>
                                            <div className="flex items-center gap-1.5">
                                              <button
                                                type="button"
                                                disabled={isSaving}
                                                onClick={() => {
                                                  setEditingTitleClipId(null);
                                                  setTitleFeedback((prev) => {
                                                    const next = { ...prev };
                                                    delete next[clip.id];
                                                    return next;
                                                  });
                                                }}
                                                className="rounded-lg border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#555553] hover:border-[#111111] hover:text-[#111111] disabled:opacity-50"
                                              >
                                                Cancel
                                              </button>
                                              <button
                                                type="button"
                                                disabled={
                                                  isSaving ||
                                                  isEmpty ||
                                                  overLimit
                                                }
                                                onClick={() =>
                                                  void submitManualTitle()
                                                }
                                                className="rounded-lg bg-[#111111] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#2a2a2a] disabled:cursor-not-allowed disabled:opacity-45"
                                              >
                                                {isSaving
                                                  ? "Saving…"
                                                  : "Save title"}
                                              </button>
                                            </div>
                                          </div>
                                          {titleFeedback[clip.id]?.type ===
                                            "error" && (
                                            <p className="text-[11px] font-medium text-red-600">
                                              {titleFeedback[clip.id]!.message}
                                            </p>
                                          )}
                                        </div>
                                      );
                                    })()
                                  ) : (
                                    (() => {
                                      const titleCandidates =
                                        getClipTitleCandidates(
                                          clip.edit_data?.title_options,
                                        );
                                      const isManualTitle =
                                        Boolean(clip.edit_data?.title_edited) ||
                                        clip.edit_data?.title_source ===
                                          "manual";
                                      const feedback = titleFeedback[clip.id];
                                      return (
                                        <div className="min-w-0 flex-1">
                                          <div
                                            className="flex flex-wrap items-center gap-1.5"
                                            onClick={(e) => e.stopPropagation()}
                                          >
                                            <h3 className="font-geist text-sm font-semibold text-[#111111]">
                                              {clip.title}
                                            </h3>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditingTitleClipId(clip.id);
                                                setEditingTitleText(clip.title);
                                                setTitleFeedback((prev) => {
                                                  const next = { ...prev };
                                                  delete next[clip.id];
                                                  return next;
                                                });
                                              }}
                                              className="rounded-full border border-[#deded9] bg-white px-2 py-0.5 text-[10px] font-medium text-[#555553] transition hover:border-[#111111] hover:text-[#111111]"
                                            >
                                              Edit
                                            </button>
                                            {isManualTitle &&
                                              titleCandidates.length > 0 && (
                                                <button
                                                  type="button"
                                                  disabled={
                                                    titleSavingClipId ===
                                                    clip.id
                                                  }
                                                  onClick={async () => {
                                                    setTitleSavingClipId(
                                                      clip.id,
                                                    );
                                                    const ok = await patchClip(
                                                      clip.id,
                                                      {
                                                        restore_ai_title: true,
                                                      },
                                                    );
                                                    setTitleSavingClipId(null);
                                                    setTitleFeedback(
                                                      (prev) => ({
                                                        ...prev,
                                                        [clip.id]: ok
                                                          ? {
                                                              type: "saved",
                                                              message:
                                                                "Restored AI title",
                                                            }
                                                          : {
                                                              type: "error",
                                                              message:
                                                                "Couldn't restore AI title",
                                                            },
                                                      }),
                                                    );
                                                  }}
                                                  className="rounded-full border border-[#deded9] bg-white px-2 py-0.5 text-[10px] font-medium text-[#555553] transition hover:border-[#111111] hover:text-[#111111] disabled:opacity-50"
                                                >
                                                  Restore AI title
                                                </button>
                                              )}
                                            {feedback && (
                                              <span
                                                className={`text-[10px] font-medium ${
                                                  feedback.type === "error"
                                                    ? "text-red-600"
                                                    : "text-emerald-700"
                                                }`}
                                              >
                                                {feedback.message}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()
                                  )}
                                </div>
                                <div
                                  className="flex shrink-0 items-center gap-1"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {clipSegs.length > 1 && (
                                    <span className="font-geist rounded-full border border-[#e3d5d2] bg-[#ececea] px-2 py-0.5 text-[10px] font-semibold text-[#111111]">
                                      {clipSegs.length} Cuts • Mix
                                    </span>
                                  )}
                                  <span className="font-geist rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[11px] font-semibold text-[#111111]">
                                    {Math.round(clipTotalSec)}s
                                  </span>
                                  {confirmDeleteClipId === clip.id ? (
                                    <div className="flex items-center gap-1">
                                      <button
                                        type="button"
                                        disabled={deletingClipId === clip.id}
                                        onClick={() =>
                                          void handleDeleteClip(clip.id)
                                        }
                                        className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                                      >
                                        {deletingClipId === clip.id
                                          ? "..."
                                          : "Delete"}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfirmDeleteClipId(null)
                                        }
                                        className="rounded-full border border-[#deded9] bg-white px-1.5 py-0.5 text-[10px] text-[#6f6f6d]"
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      title="Delete clip"
                                      onClick={() =>
                                        setConfirmDeleteClipId(clip.id)
                                      }
                                      className="rounded-full p-1 text-[#9a9a98] hover:bg-red-50 hover:text-red-600"
                                    >
                                      <Icon
                                        icon="solar:trash-bin-minimalistic-linear"
                                        className="h-3.5 w-3.5"
                                      />
                                    </button>
                                  )}
                                </div>
                              </div>

                              <p className="mt-1.5 text-xs leading-relaxed text-[#6f6f6d]">
                                {clip.hook_reason}
                              </p>

                              {(clip.status === "draft" ||
                                clipReview?.needsReview ||
                                (clip.edit_data?.platform_fit &&
                                  clip.edit_data?.score?.value !== null &&
                                  clip.edit_data?.score?.judge_source !==
                                    "default_fallback")) && (
                                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                  {clip.edit_data?.platform_fit &&
                                    clip.edit_data?.score?.value !== null &&
                                    clip.edit_data?.score?.judge_source !==
                                      "default_fallback" && (() => {
                                    const best =
                                      clip.edit_data.platform_fit.best_platform;
                                    const meta = PLATFORM_UI_META[best];
                                    return (
                                      <span
                                        title={clip.edit_data.platform_fit.reason}
                                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${meta.pillClass}`}
                                      >
                                        <Icon
                                          icon={meta.icon}
                                          className="h-3 w-3"
                                        />
                                        Best for {PLATFORM_CONFIGS[best].label}
                                      </span>
                                    );
                                  })()}
                                  {clip.status === "draft" && (
                                    <span className="rounded-full border border-[#deded9] bg-white px-2 py-0.5 text-[10px] font-medium text-[#6f6f6d]">
                                      Draft for review
                                    </span>
                                  )}
                                  {clipReview?.needsReview && (
                                    <span
                                      title={clipReview.warnings
                                        .map((w) => w.label)
                                        .join(" • ")}
                                      className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900"
                                    >
                                      <Icon
                                        icon="solar:danger-triangle-linear"
                                        className="h-3 w-3 text-amber-700"
                                      />
                                      Context review ({clipReview.warnings.length})
                                    </span>
                                  )}
                                </div>
                              )}

                              {clip.edit_data?.platform_fit &&
                                clip.edit_data?.score?.value !== null &&
                                clip.edit_data?.score?.judge_source !==
                                  "default_fallback" && (
                                <div
                                  className="mt-2 rounded-xl border border-[#deded9] bg-white/80 p-2.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-[10px] font-semibold uppercase tracking-wide text-[#6f6f6d]">
                                      Platform Fit
                                    </span>
                                    <div className="flex flex-wrap items-center gap-2 text-[10px]">
                                      {TARGET_PLATFORMS.map((p) => {
                                        const isBest =
                                          clip.edit_data?.platform_fit
                                            ?.best_platform === p;
                                        const scoreVal =
                                          clip.edit_data?.platform_fit?.scores[
                                            p
                                          ] ?? 0;
                                        return (
                                          <span
                                            key={p}
                                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${
                                              isBest
                                                ? "bg-[#ececea] font-semibold text-[#111111]"
                                                : "text-[#6f6f6d]"
                                            }`}
                                          >
                                            <span
                                              className={`h-1.5 w-1.5 rounded-full ${PLATFORM_UI_META[p].scoreDotClass}`}
                                            />
                                            {PLATFORM_CONFIGS[p].shortLabel}{" "}
                                            <span className="font-mono-tech">
                                              {Math.round(scoreVal)}
                                            </span>
                                          </span>
                                        );
                                      })}
                                    </div>
                                  </div>
                                  <p className="mt-1 text-[11px] text-[#6f6f6d]">
                                    {clip.edit_data.platform_fit.reason}
                                  </p>
                                </div>
                              )}

                              {/* Section E: Virality Score Estimate (Starter & Pro) */}
                              <div
                                className="mt-2.5 rounded-xl border border-[#deded9] bg-white/80 p-2.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {clip.score_locked ? (
                                  <div className="flex items-center justify-between gap-2 text-[11px] text-[#9a9a98]">
                                    <span className="inline-flex items-center gap-1.5 font-medium text-[#6f6f6d]">
                                      <Icon
                                        icon="solar:lock-keyhole-linear"
                                        className="h-3.5 w-3.5 text-[#111111]"
                                      />
                                      Virality Score Estimate (Hook, Completeness, Payoff)
                                    </span>
                                    <span className="rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] font-semibold text-[#111111]">
                                      Starter / Pro
                                    </span>
                                  </div>
                                ) : clip.edit_data?.score ? (
                                  (() => {
                                    const sc = clip.edit_data.score;
                                    const isUnscored =
                                      sc.value === null ||
                                      sc.judge_source === "default_fallback";
                                    const isPartial =
                                      !isUnscored &&
                                      (sc.judge_source === "judge_partial_default" ||
                                        Boolean(sc.score_is_default));
                                    if (isUnscored) {
                                      return (
                                        <div className="space-y-1.5">
                                          <div className="flex items-center justify-between gap-2">
                                            <div className="flex items-center gap-2">
                                              <span className="font-mono-tech rounded-full border border-[#d6d6d0] bg-[#ececea] px-2.5 py-0.5 text-[10px] font-bold text-[#555553]">
                                                Unscored
                                              </span>
                                              <span className="text-[10px] font-medium text-[#9a9a98]">
                                                Not scored by AI judge
                                              </span>
                                            </div>
                                          </div>
                                          {sc.reason && (
                                            <p className="text-[11px] text-[#6f6f6d]">
                                              {sc.reason}
                                            </p>
                                          )}
                                        </div>
                                      );
                                    }
                                    return (
                                      <div className="space-y-1.5">
                                        <div className="flex items-center justify-between gap-2">
                                          <div className="flex items-center gap-2">
                                            <span className="font-mono-tech rounded-full bg-[#f2503f] px-2.5 py-0.5 text-[10px] font-bold text-white">
                                              {Math.round(sc.value!)}/100
                                            </span>
                                            <span className="text-[10px] font-medium text-[#9a9a98]">
                                              {isPartial
                                                ? "Partial score (some criteria unscored)"
                                                : "Estimate (not a prediction)"}
                                            </span>
                                          </div>
                                          <div className="flex items-center gap-2 text-[10px] text-[#6f6f6d]">
                                            <span>
                                              Hook{" "}
                                              {typeof sc.hook === "number"
                                                ? sc.hook.toFixed(1)
                                                : "–"}
                                            </span>
                                            <span>
                                              Complete{" "}
                                              {typeof sc.completeness === "number"
                                                ? sc.completeness.toFixed(1)
                                                : "–"}
                                            </span>
                                            <span>
                                              Payoff{" "}
                                              {typeof sc.payoff === "number"
                                                ? sc.payoff.toFixed(1)
                                                : "–"}
                                            </span>
                                          </div>
                                        </div>
                                        <p className="text-[11px] text-[#6f6f6d]">
                                          {sc.reason}
                                        </p>
                                      </div>
                                    );
                                  })()
                                ) : (
                                  <span className="text-[11px] text-[#9a9a98]">
                                    Virality score estimate unavailable for this clip.
                                  </span>
                                )}
                              </div>

                              <div
                                className="mt-3 flex items-center justify-between text-[11px] text-[#9a9a98]"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span>
                                  {clipSegs.length > 1
                                    ? `Spans ${formatTimecode(clipSegs[0]!.start_sec)} – ${formatTimecode(clipSegs[clipSegs.length - 1]!.end_sec)}`
                                    : `${formatTimecode(clip.start_sec)} – ${formatTimecode(clip.end_sec)}`}
                                </span>
                                <div className="flex items-center gap-2">
                                  {savingClipId === clip.id && (
                                    <span className="font-medium text-[#111111]">
                                      Saving...
                                    </span>
                                  )}
                                  {clipSegs.length <= 1 && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        lastSyncedClipIdRef.current = clip.id;
                                        setSelectedClipId(clip.id);
                                        setTrimMode("add_cut");
                                      }}
                                      className="font-geist rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[10px] font-semibold text-[#111111] hover:border-[#f2503f] hover:bg-[#ececea]"
                                    >
                                      + Add Cut
                                    </button>
                                  )}
                                </div>
                              </div>

                              {clipSegs.length > 1 && (
                                <div
                                  className="mt-2.5 flex flex-wrap gap-1.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {clipSegs.map((seg, segIdx) => {
                                    const isActiveCut =
                                      isSelected &&
                                      effectivePlayerMode === "proxy" &&
                                      activeCutIndex === segIdx;
                                    return (
                                      <div
                                        key={`${clip.id}-seg-${segIdx}`}
                                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                                          isActiveCut
                                            ? "border-[#f2503f] bg-[#ececea] font-semibold text-[#111111] shadow-sm"
                                            : "border-[#deded9] bg-white text-[#3f3f3d]"
                                        }`}
                                      >
                                        {segIdx > 0 && (
                                          <button
                                            type="button"
                                            title="Move cut earlier"
                                            onClick={() => {
                                              const reordered = [...clipSegs];
                                              [
                                                reordered[segIdx - 1],
                                                reordered[segIdx],
                                              ] = [
                                                reordered[segIdx]!,
                                                reordered[segIdx - 1]!,
                                              ];
                                              void patchClip(clip.id, {
                                                segments: reordered,
                                              });
                                            }}
                                            className="text-[#9a9a98] hover:text-[#111111]"
                                          >
                                            ←
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() =>
                                            handlePreviewSegment(clip, segIdx, "proxy")
                                          }
                                          className="hover:text-[#111111]"
                                          title={`Jump to cut #${segIdx + 1}`}
                                        >
                                          Cut {segIdx + 1}: {formatTimecode(seg.start_sec)}–
                                          {formatTimecode(seg.end_sec)}
                                        </button>
                                        {segIdx < clipSegs.length - 1 && (
                                          <button
                                            type="button"
                                            title="Move cut later"
                                            onClick={() => {
                                              const reordered = [...clipSegs];
                                              [
                                                reordered[segIdx],
                                                reordered[segIdx + 1],
                                              ] = [
                                                reordered[segIdx + 1]!,
                                                reordered[segIdx]!,
                                              ];
                                              void patchClip(clip.id, {
                                                segments: reordered,
                                              });
                                            }}
                                            className="text-[#9a9a98] hover:text-[#111111]"
                                          >
                                            →
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => {
                                            const remaining = clipSegs.filter(
                                              (_, idx) => idx !== segIdx,
                                            );
                                            if (remaining.length >= 1) {
                                              void patchClip(clip.id, {
                                                segments: remaining,
                                              });
                                            }
                                          }}
                                          className="ml-0.5 text-[#9a9a98] hover:text-red-600"
                                          title="Remove cut"
                                        >
                                          ×
                                        </button>
                                      </div>
                                    );
                                  })}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      lastSyncedClipIdRef.current = clip.id;
                                      setSelectedClipId(clip.id);
                                      setTrimMode("add_cut");
                                    }}
                                    className="font-geist inline-flex items-center rounded-full border border-dashed border-[#f2503f] bg-white px-2.5 py-0.5 text-[11px] font-semibold text-[#111111] hover:border-[#f2503f] hover:bg-[#ececea]"
                                  >
                                    + Add Cut
                                  </button>
                                </div>
                              )}

                              {/* Layout & Caption Controls */}
                              <div
                                className="mt-4 space-y-3 border-t border-[#e3e3e1] pt-3"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-[#6f6f6d]">
                                    Framing
                                  </span>
                                  <div className="flex rounded-full border border-[#deded9] bg-white p-0.5 text-[11px]">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void patchClip(clip.id, {
                                          layout_mode: "crop_9_16",
                                        })
                                      }
                                      className={`rounded-full px-2.5 py-1 font-medium transition ${
                                        clip.layout_mode === "crop_9_16"
                                          ? "bg-[#111111] text-white"
                                          : "text-[#6f6f6d]"
                                      }`}
                                    >
                                      Crop 9:16
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void patchClip(clip.id, {
                                          layout_mode: "fit_blur",
                                        })
                                      }
                                      className={`rounded-full px-2.5 py-1 font-medium transition ${
                                        clip.layout_mode === "fit_blur"
                                          ? "bg-[#111111] text-white"
                                          : "text-[#6f6f6d]"
                                      }`}
                                    >
                                      Fit + Blur
                                    </button>
                                    <button
                                      type="button"
                                      title="Stack left & right speakers top/bottom for 2-person podcasts and interviews"
                                      onClick={() =>
                                        void patchClip(clip.id, {
                                          layout_mode: "split_screen",
                                        })
                                      }
                                      className={`rounded-full px-2.5 py-1 font-medium transition ${
                                        clip.layout_mode === "split_screen"
                                          ? "bg-[#111111] text-white"
                                          : "text-[#6f6f6d]"
                                      }`}
                                    >
                                      Split Screen
                                    </button>
                                  </div>
                                </div>

                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-medium text-[#6f6f6d]">
                                      Aspect Ratio
                                    </span>
                                    <div className="flex rounded-full border border-[#deded9] bg-white p-0.5 text-[11px]">
                                      {(["9:16", "1:1", "16:9"] as const).map((ar) => {
                                        const allowed = canUseAspectRatio(
                                          effectivePlanTier,
                                          ar,
                                        );
                                        return (
                                          <button
                                            key={ar}
                                            type="button"
                                            disabled={!allowed}
                                            title={
                                              allowed
                                                ? `Output aspect ${ar}`
                                                : `${ar} requires Starter or Pro plan`
                                            }
                                            onClick={() =>
                                              void patchClip(clip.id, {
                                                aspect_ratio: ar,
                                              })
                                            }
                                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                                              clipAspect === ar
                                                ? "bg-[#111111] text-white"
                                                : allowed
                                                  ? "text-[#6f6f6d] hover:text-[#111111]"
                                                  : "cursor-not-allowed text-[#b0b0ad]"
                                            }`}
                                          >
                                            {!allowed && (
                                              <Icon
                                                icon="solar:lock-keyhole-linear"
                                                className="h-2.5 w-2.5"
                                              />
                                            )}
                                            {ar}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>

                                  {clip.layout_mode === "crop_9_16" && (
                                  <div className="space-y-2.5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <span className="text-xs font-medium text-[#6f6f6d]">
                                        Tracking
                                      </span>
                                      <div className="flex flex-wrap rounded-full border border-[#deded9] bg-white p-0.5 text-[11px]">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void patchClip(clip.id, {
                                              moving_subject_track: false,
                                              crop_config: {
                                                xOffsetRatio: clipCropRatio,
                                                autoTrack: true,
                                              },
                                            })
                                          }
                                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                                            !clipMovingTrack &&
                                            clip.crop_config?.autoTrack === true
                                              ? "bg-[#111111] text-white"
                                              : "text-[#6f6f6d]"
                                          }`}
                                        >
                                          <Icon
                                            icon="solar:user-speak-linear"
                                            className="h-3 w-3"
                                          />
                                          Speaker Track
                                        </button>
                                        <button
                                          type="button"
                                          disabled={!movingTrackAllowed}
                                          title={
                                            movingTrackAllowed
                                              ? "Per-frame moving subject tracking (Pro)"
                                              : "Moving-subject tracking requires Pro plan"
                                          }
                                          onClick={() =>
                                            void patchClip(clip.id, {
                                              moving_subject_track: true,
                                            })
                                          }
                                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                                            clipMovingTrack
                                              ? "bg-[#111111] text-white"
                                              : movingTrackAllowed
                                                ? "text-[#6f6f6d] hover:text-[#111111]"
                                                : "cursor-not-allowed text-[#b0b0ad]"
                                          }`}
                                        >
                                          {!movingTrackAllowed && (
                                            <Icon
                                              icon="solar:lock-keyhole-linear"
                                              className="h-2.5 w-2.5"
                                            />
                                          )}
                                          Moving Subject (Pro)
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void patchClip(clip.id, {
                                              moving_subject_track: false,
                                              crop_config: {
                                                xOffsetRatio: clipCropRatio,
                                                autoTrack: false,
                                              },
                                            })
                                          }
                                          className={`rounded-full px-2.5 py-1 font-medium transition ${
                                            !clipMovingTrack &&
                                            clip.crop_config?.autoTrack !== true
                                              ? "bg-[#111111] text-white"
                                              : "text-[#6f6f6d]"
                                          }`}
                                        >
                                          Manual Pan
                                        </button>
                                      </div>
                                    </div>

                                    {(clipMovingTrack ||
                                      clip.crop_config?.autoTrack === true) && (
                                      <p className="rounded-lg border border-[#e3d5d2] bg-[#ececea]/70 px-2.5 py-1.5 text-[11px] text-[#111111]">
                                        {clipMovingTrack
                                          ? "Per-frame moving-subject tracking enabled (Pro, 0 extra credits)."
                                          : "Automatically centers on the active speaker during preview & export."}
                                      </p>
                                    )}

                                    <div>
                                      <div className="flex justify-between text-[11px] text-[#6f6f6d]">
                                        <span>
                                          Horizontal Crop ({clipAspect})
                                        </span>
                                        <span>{Math.round(clipCropRatio * 100)}%</span>
                                      </div>
                                      <input
                                        type="range"
                                        min={0}
                                        max={1}
                                        step={0.01}
                                        value={clipCropRatio}
                                        onChange={(e) => {
                                          const val = Number.parseFloat(
                                            e.target.value,
                                          );
                                          setClips((prev) =>
                                            prev.map((c) => {
                                              if (c.id !== clip.id) return c;
                                              const prevCrops =
                                                c.edit_data?.reframe?.crops;
                                              const nextCrops = {
                                                "9:16": prevCrops?.["9:16"] ?? { x: 0.5, y: 0.5 },
                                                "1:1": prevCrops?.["1:1"] ?? { x: 0.5, y: 0.5 },
                                                "16:9": prevCrops?.["16:9"] ?? { x: 0.5, y: 0.5 },
                                                [clipAspect]: { x: val, y: 0.5 },
                                              };
                                              return {
                                                ...c,
                                                crop_config: {
                                                  xOffsetRatio: val,
                                                  autoTrack: false,
                                                },
                                                edit_data: c.edit_data
                                                  ? {
                                                      ...c.edit_data,
                                                      reframe: {
                                                        ...c.edit_data.reframe,
                                                        crops: nextCrops,
                                                        auto_track: false,
                                                        moving_subject_track: false,
                                                      },
                                                    }
                                                  : undefined,
                                              };
                                            }),
                                          );
                                        }}
                                        onMouseUp={(e) => {
                                          const val = Number.parseFloat(
                                            (e.target as HTMLInputElement).value,
                                          );
                                          void patchClip(clip.id, {
                                            moving_subject_track: false,
                                            crop_by_aspect: {
                                              [clipAspect]: { x: val, y: 0.5 },
                                            },
                                            crop_config: {
                                              xOffsetRatio: val,
                                              autoTrack: false,
                                            },
                                          });
                                        }}
                                        onTouchEnd={(e) => {
                                          const val = Number.parseFloat(
                                            (e.target as HTMLInputElement).value,
                                          );
                                          void patchClip(clip.id, {
                                            moving_subject_track: false,
                                            crop_by_aspect: {
                                              [clipAspect]: { x: val, y: 0.5 },
                                            },
                                            crop_config: {
                                              xOffsetRatio: val,
                                              autoTrack: false,
                                            },
                                          });
                                        }}
                                        className="mt-1 h-1.5 w-full accent-[#111111]"
                                      />
                                    </div>
                                  </div>
                                )}

                                <div className="space-y-2">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs font-medium text-[#6f6f6d]">
                                      Caption Style
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setOpenStylePickerClipId((curr) =>
                                          curr === clip.id ? null : clip.id,
                                        )
                                      }
                                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#deded9] bg-white px-2.5 py-1 text-xs font-medium text-[#111111] transition hover:border-[#f2503f]"
                                    >
                                      <span>
                                        {brandKit.customStyles?.find(
                                          (s) => s.id === clipStyleId,
                                        )?.label ||
                                          (clipStyleId in CAPTION_PRESETS
                                            ? CAPTION_PRESETS[
                                                clipStyleId as CaptionPresetId
                                              ].label
                                            : "Karaoke Lime")}
                                      </span>
                                      <Icon
                                        icon={
                                          openStylePickerClipId === clip.id
                                            ? "solar:alt-arrow-up-linear"
                                            : "solar:alt-arrow-down-linear"
                                        }
                                        className="h-3.5 w-3.5 text-[#6f6f6d]"
                                      />
                                    </button>
                                  </div>
                                  {openStylePickerClipId === clip.id && (
                                    <div className="rounded-xl border border-[#deded9] bg-[#f8f8f6] p-2.5">
                                      <CaptionStylePicker
                                        value={clipStyleId}
                                        brandKit={brandKit}
                                        mostUsedByUser={
                                          captionStyleStats.mostUsedByUser
                                        }
                                        popularOnClipStack={
                                          captionStyleStats.popularOnClipStack
                                        }
                                        onChange={(nextStyleId) => {
                                          void patchClip(clip.id, {
                                            style_id: nextStyleId,
                                            caption_preset: nextStyleId,
                                          });
                                        }}
                                      />
                                    </div>
                                  )}
                                </div>

                                {/* Section F: Packaging Tool (Starter & Pro) */}
                                <div className="rounded-xl border border-[#deded9] bg-white/80 p-2.5">
                                  {clip.packaging_locked ? (
                                    <div className="flex items-center justify-between gap-2 text-[11px] text-[#9a9a98]">
                                      <span className="inline-flex items-center gap-1.5 font-medium text-[#6f6f6d]">
                                        <Icon
                                          icon="solar:lock-keyhole-linear"
                                          className="h-3.5 w-3.5 text-[#111111]"
                                        />
                                        Packaging Tool (Titles, Descriptions, Hashtags)
                                      </span>
                                      <span className="rounded-full bg-[#ececea] px-2 py-0.5 text-[10px] font-semibold text-[#111111]">
                                        Starter / Pro
                                      </span>
                                    </div>
                                  ) : (
                                    (() => {
                                      const bestPlatform: TargetPlatform =
                                        clip.edit_data?.platform_fit
                                          ?.best_platform ?? "youtube_shorts";
                                      const activePkgPlatform: TargetPlatform =
                                        packagingPlatformByClip[clip.id] ??
                                        clip.edit_data?.packaging?.platform ??
                                        bestPlatform;
                                      const activePkgCfg =
                                        PLATFORM_CONFIGS[activePkgPlatform];
                                      const variant =
                                        clip.edit_data?.packaging?.by_platform?.[
                                          activePkgPlatform
                                        ] ??
                                        (clip.edit_data?.packaging &&
                                        (!clip.edit_data.packaging.platform ||
                                          clip.edit_data.packaging.platform ===
                                            activePkgPlatform)
                                          ? {
                                              platform: activePkgPlatform,
                                              title:
                                                clip.edit_data.packaging.title,
                                              caption:
                                                clip.edit_data.packaging
                                                  .description,
                                              hashtags:
                                                clip.edit_data.packaging
                                                  .hashtags,
                                              updated_at:
                                                clip.edit_data.packaging
                                                  .updated_at,
                                            }
                                          : null);
                                      const copyKey = `${clip.id}:${activePkgPlatform}`;
                                      const copyText = variant
                                        ? [
                                            variant.title,
                                            variant.caption,
                                            variant.cta,
                                            variant.hashtags.join(" "),
                                          ]
                                            .filter(Boolean)
                                            .join("\n\n")
                                        : "";
                                      const maxRegens =
                                        getCreditsConfig()
                                          .packagingMaxRegenerationsPerClip;
                                      const usedRegens =
                                        clip.edit_data?.packaging
                                          ?.regenerations_used ?? 0;

                                      return (
                                        <div className="space-y-2.5">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <span className="text-[11px] font-semibold text-[#111111]">
                                              Social Packaging
                                            </span>
                                            <div className="flex items-center gap-1.5">
                                              {variant && (
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    void handleCopyPackaging(
                                                      copyKey,
                                                      copyText,
                                                    )
                                                  }
                                                  className="font-geist inline-flex items-center gap-1 rounded-full border border-[#deded9] bg-white px-2.5 py-0.5 text-[10px] font-semibold text-[#111111] hover:bg-[#ececea]"
                                                >
                                                  <Icon
                                                    icon={
                                                      copiedPackagingKey ===
                                                      copyKey
                                                        ? "solar:check-circle-bold"
                                                        : "solar:copy-linear"
                                                    }
                                                    className="h-3 w-3"
                                                  />
                                                  {copiedPackagingKey === copyKey
                                                    ? "Copied"
                                                    : "Copy All"}
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                disabled={
                                                  packagingBusyClipId ===
                                                    clip.id ||
                                                  usedRegens >= maxRegens
                                                }
                                                onClick={() =>
                                                  void handleGeneratePackaging(
                                                    clip.id,
                                                    activePkgPlatform,
                                                  )
                                                }
                                                className="font-geist rounded-full border border-[#e3d5d2] bg-[#ececea] px-2.5 py-0.5 text-[10px] font-semibold text-[#111111] hover:bg-[#e3e3e1] disabled:opacity-45"
                                              >
                                                {packagingBusyClipId === clip.id
                                                  ? "Generating..."
                                                  : variant
                                                    ? `Regenerate (${usedRegens}/${maxRegens})`
                                                    : `Generate for ${activePkgCfg.shortLabel}`}
                                              </button>
                                            </div>
                                          </div>

                                          <div className="flex flex-wrap items-center gap-1">
                                            {TARGET_PLATFORMS.map((p) => {
                                              const isSelectedTab =
                                                activePkgPlatform === p;
                                              const isBest = p === bestPlatform;
                                              const hasGenerated = Boolean(
                                                clip.edit_data?.packaging
                                                  ?.by_platform?.[p],
                                              );
                                              return (
                                                <button
                                                  key={p}
                                                  type="button"
                                                  onClick={() =>
                                                    setPackagingPlatformByClip(
                                                      (prev) => ({
                                                        ...prev,
                                                        [clip.id]: p,
                                                      }),
                                                    )
                                                  }
                                                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                                                    isSelectedTab
                                                      ? PLATFORM_UI_META[p]
                                                          .activeTabClass
                                                      : "border-[#deded9] bg-white text-[#6f6f6d] hover:text-[#111111]"
                                                  }`}
                                                >
                                                  <Icon
                                                    icon={
                                                      PLATFORM_UI_META[p].icon
                                                    }
                                                    className="h-2.5 w-2.5"
                                                  />
                                                  {PLATFORM_CONFIGS[p].shortLabel}
                                                  {isBest && (
                                                    <span
                                                      className={`rounded-full px-1 text-[9px] font-semibold ${
                                                        isSelectedTab
                                                          ? "bg-white/20 text-white"
                                                          : "bg-[#ececea] text-[#111111]"
                                                      }`}
                                                    >
                                                      Best
                                                    </span>
                                                  )}
                                                  {hasGenerated && !isBest && (
                                                    <span
                                                      className={`h-1.5 w-1.5 rounded-full ${
                                                        isSelectedTab
                                                          ? "bg-white"
                                                          : "bg-emerald-500"
                                                      }`}
                                                    />
                                                  )}
                                                </button>
                                              );
                                            })}
                                          </div>

                                          {variant ? (
                                            <div className="space-y-1.5 rounded-lg border border-[#deded9] bg-[#f8f8f6] p-2 text-[11px] text-[#6f6f6d]">
                                              <div>
                                                <span className="text-[9px] font-semibold uppercase tracking-wide text-[#9a9a98]">
                                                  {activePkgCfg.titleLabel}
                                                </span>
                                                <p className="font-semibold text-[#111111]">
                                                  {variant.title}
                                                </p>
                                              </div>
                                              <div>
                                                <span className="text-[9px] font-semibold uppercase tracking-wide text-[#9a9a98]">
                                                  {activePkgCfg.captionLabel}
                                                </span>
                                                <p>{variant.caption}</p>
                                              </div>
                                              {variant.cta && (
                                                <p className="text-[10px] font-medium text-[#111111]">
                                                  CTA: {variant.cta}
                                                </p>
                                              )}
                                              <p className="font-medium text-[#111111]">
                                                {variant.hashtags.join(" ")}
                                              </p>
                                            </div>
                                          ) : (
                                            <p className="text-[10px] text-[#9a9a98]">
                                              Generate {activePkgCfg.label}-ready{" "}
                                              {activePkgCfg.titleLabel.toLowerCase()}
                                              ,{" "}
                                              {activePkgCfg.captionLabel.toLowerCase()}
                                              , and hashtags.
                                            </p>
                                          )}
                                        </div>
                                      );
                                    })()
                                  )}
                                </div>

                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-[#6f6f6d]">
                                    Export Quality
                                  </span>
                                  <div className="flex rounded-full border border-[#deded9] bg-white p-0.5 text-[11px]">
                                    {(["720p", "1080p", "4k"] as const).map(
                                      (resOpt) => {
                                        const allowed = canUseExportResolution(
                                          effectivePlanTier,
                                          resOpt,
                                        );
                                        return (
                                          <button
                                            key={resOpt}
                                            type="button"
                                            disabled={!allowed}
                                            title={
                                              allowed
                                                ? `Export at ${resOpt.toUpperCase()} (0 credits)`
                                                : `${resOpt.toUpperCase()} locked on ${effectivePlanConfig.label} plan`
                                            }
                                            onClick={() =>
                                              void patchClip(clip.id, {
                                                resolution: resOpt,
                                              })
                                            }
                                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium transition ${
                                              clipResolution === resOpt
                                                ? "bg-[#111111] text-white"
                                                : allowed
                                                  ? "text-[#6f6f6d] hover:text-[#111111]"
                                                  : "cursor-not-allowed text-[#b0b0ad]"
                                            }`}
                                          >
                                            {!allowed && (
                                              <Icon
                                                icon="solar:lock-keyhole-linear"
                                                className="h-2.5 w-2.5"
                                              />
                                            )}
                                            {resOpt.toUpperCase()}
                                          </button>
                                        );
                                      },
                                    )}
                                  </div>
                                </div>

                                <div className="rounded-lg border border-[#deded9] bg-[#f5f5f3] px-2.5 py-1.5 text-[10px] text-[#6f6f6d]">
                                  <span className="font-semibold text-[#111111]">
                                    Watermark-free export
                                  </span>{" "}
                                  •{" "}
                                  {effectivePlanConfig.commercialUse ? (
                                    <span className="text-[#111111]">
                                      Commercial use rights included (client
                                      work &amp; monetized channels permitted).
                                    </span>
                                  ) : (
                                    <span>
                                      Personal / non-commercial use only under
                                      Free terms — upgrade to Starter or Pro for
                                      commercial rights.
                                    </span>
                                  )}
                                </div>

                                {(clipActionError[clip.id] ||
                                  clip.status === "failed") && (
                                  <div className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-2 text-[11px] text-red-700">
                                    <p className="font-semibold">
                                      {clip.status === "failed"
                                        ? "Export failed (0 credits charged)"
                                        : "Export notice"}
                                    </p>
                                    <p className="mt-0.5">
                                      {formatUserFriendlyError(
                                        clipActionError[clip.id] ||
                                          clip.error_message,
                                        { context: "export" },
                                      )}
                                    </p>
                                  </div>
                                )}

                                {cancelledExportNotice[clip.id] &&
                                  clip.status !== "queued" &&
                                  clip.status !== "rendering" && (
                                    <div className="rounded-xl border border-[#deded9] bg-white px-3 py-2 text-[11px] font-medium text-[#555553]">
                                      {cancelledExportNotice[clip.id]}
                                    </div>
                                  )}

                                {(clip.status === "queued" ||
                                  clip.status === "rendering") && (
                                  <div className="relative rounded-xl border border-[#e3d5d2] bg-[#ececea] p-2.5">
                                    <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[#111111]">
                                      <div className="flex min-w-0 items-center gap-1">
                                        <button
                                          type="button"
                                          aria-label="Cancel export"
                                          title="Cancel export"
                                          disabled={
                                            cancellingExportClipId === clip.id
                                          }
                                          onClick={() =>
                                            setConfirmCancelExportClipId(
                                              (curr) =>
                                                curr === clip.id
                                                  ? null
                                                  : clip.id,
                                            )
                                          }
                                          className="group -my-3 -ml-2.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg focus:outline-none disabled:opacity-40"
                                        >
                                          <span className="flex h-6 w-6 items-center justify-center rounded-md text-[#6f6f6d] transition-colors group-hover:bg-black/10 group-hover:text-[#111111] group-focus-visible:bg-black/10 group-focus-visible:ring-2 group-focus-visible:ring-[#f2503f]/40 group-active:bg-black/15 dark:group-hover:bg-white/10 dark:group-focus-visible:bg-white/10 dark:group-active:bg-white/15">
                                            <svg
                                              width="14"
                                              height="14"
                                              viewBox="0 0 14 14"
                                              fill="none"
                                              aria-hidden="true"
                                            >
                                              <path
                                                d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
                                                stroke="currentColor"
                                                strokeWidth="1.35"
                                                strokeLinecap="round"
                                              />
                                            </svg>
                                          </span>
                                        </button>
                                        <span className="truncate">
                                          {clip.status === "queued"
                                            ? "Queued for render..."
                                            : "Burning .ass captions..."}
                                        </span>
                                      </div>
                                      <span className="shrink-0">
                                        {progress}%
                                      </span>
                                    </div>
                                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white">
                                      <div
                                        className="h-full rounded-full bg-[#f2503f] transition-all"
                                        style={{ width: `${Math.max(4, progress)}%` }}
                                      />
                                    </div>
                                    {confirmCancelExportClipId === clip.id && (
                                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#deded9] bg-white px-2.5 py-2 text-[11px] text-[#111111]">
                                        <span className="font-semibold">
                                          Cancel this export?
                                        </span>
                                        <div className="flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            disabled={
                                              cancellingExportClipId === clip.id
                                            }
                                            onClick={() =>
                                              setConfirmCancelExportClipId(null)
                                            }
                                            className="rounded-lg border border-[#deded9] bg-white px-2.5 py-1 text-[11px] font-medium text-[#555553] transition hover:border-[#111111] hover:text-[#111111] disabled:opacity-50"
                                          >
                                            Keep exporting
                                          </button>
                                          <button
                                            type="button"
                                            disabled={
                                              cancellingExportClipId === clip.id
                                            }
                                            onClick={() =>
                                              void handleCancelExport(clip.id)
                                            }
                                            className="rounded-lg bg-[#f2503f] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-[#d93a2a] disabled:opacity-50"
                                          >
                                            {cancellingExportClipId === clip.id
                                              ? "Cancelling..."
                                              : "Cancel export"}
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                    {clip.status === "queued" &&
                                      renderQueuedSince[clip.id] &&
                                      renderStuckClock -
                                        renderQueuedSince[clip.id]! >
                                        90_000 && (
                                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[10px] text-amber-900">
                                          <span>
                                            Waiting longer than expected —
                                            check status below instead of
                                            queueing a duplicate export.
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => void loadProject()}
                                            className="rounded-full bg-amber-700 px-2.5 py-0.5 font-semibold text-white hover:bg-amber-800"
                                          >
                                            Refresh status
                                          </button>
                                        </div>
                                      )}
                                  </div>
                                )}

                                {clip.status !== "queued" &&
                                  clip.status !== "rendering" &&
                                  (() => {
                                    const hasExportedFile = Boolean(clip.output_url);
                                    const currentExportSig = computeClipExportSignature({
                                      segments: clipSegs,
                                      layout_mode: clip.layout_mode,
                                      aspect: clipAspect,
                                      resolution: clipResolution,
                                      crop:
                                        clip.edit_data?.reframe?.crops?.[clipAspect] ?? {
                                          x: clipCropRatio,
                                          y: 0.5,
                                        },
                                      auto_track:
                                        clip.edit_data?.reframe?.auto_track ??
                                        clip.crop_config?.autoTrack ??
                                        true,
                                      moving_subject_track: clipMovingTrack,
                                      style_id: clipStyleId,
                                      transitions: clip.edit_data?.transitions,
                                      words,
                                    });
                                    const editedSinceExport =
                                      hasExportedFile &&
                                      (clip.edited_since_export === true ||
                                        (Boolean(clip.export_signature) &&
                                          clip.export_signature !== currentExportSig));
                                    const isFailed = clip.status === "failed";
                                    const isExportedUnchanged =
                                      clip.status === "completed" &&
                                      hasExportedFile &&
                                      !editedSinceExport;
                                    const isExportedEdited =
                                      clip.status === "completed" &&
                                      hasExportedFile &&
                                      editedSinceExport;

                                    const hasMenuItems =
                                      Boolean(clip.preview_url) ||
                                      Boolean(clip.srt_url) ||
                                      ((isExportedEdited || isFailed) &&
                                        Boolean(clip.output_url));
                                    const menuOpen = openClipMenuId === clip.id;

                                    return (
                                      <div className="flex items-center gap-2 pt-1">
                                        {isExportedUnchanged && clip.output_url ? (
                                          <a
                                            href={clip.output_url}
                                            download
                                            onClick={() =>
                                              handleClipDownloaded(clip)
                                            }
                                            className="font-geist btn-sea inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold"
                                          >
                                            <Icon
                                              icon="solar:download-minimalistic-linear"
                                              className="h-3.5 w-3.5"
                                            />
                                            Download MP4
                                          </a>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void handleTriggerRender(clip.id, {
                                                resolution: clipResolution,
                                                aspectRatio: clipAspect,
                                              })
                                            }
                                            className="font-geist btn-sea inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold"
                                          >
                                            <Icon
                                              icon={
                                                isFailed
                                                  ? "solar:restart-linear"
                                                  : "solar:export-linear"
                                              }
                                              className="h-3.5 w-3.5"
                                            />
                                            {isFailed
                                              ? "Retry"
                                              : isExportedEdited
                                                ? "Re-export"
                                                : "Export Clip"}
                                          </button>
                                        )}

                                        {hasMenuItems && (
                                          <div className="relative">
                                            <button
                                              type="button"
                                              aria-label="More export options"
                                              aria-expanded={menuOpen}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setOpenClipMenuId((prev) =>
                                                  prev === clip.id ? null : clip.id,
                                                );
                                              }}
                                              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[#deded9] bg-white text-[#111111] transition hover:border-[#f2503f] hover:bg-[#ececea]"
                                            >
                                              <Icon
                                                icon="solar:menu-dots-bold"
                                                className="h-4 w-4"
                                              />
                                            </button>

                                            {menuOpen && (
                                              <div
                                                onClick={(e) => e.stopPropagation()}
                                                className="absolute bottom-full right-0 z-20 mb-1.5 min-w-[168px] overflow-hidden rounded-xl border border-[#deded9] bg-white py-1 shadow-lg"
                                              >
                                                {(isExportedEdited || isFailed) &&
                                                  clip.output_url && (
                                                    <a
                                                      href={clip.output_url}
                                                      download
                                                      onClick={() => {
                                                        setOpenClipMenuId(null);
                                                        handleClipDownloaded(clip);
                                                      }}
                                                      className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-[#111111] hover:bg-[#f5f5f3]"
                                                    >
                                                      <Icon
                                                        icon="solar:download-minimalistic-linear"
                                                        className="h-3.5 w-3.5 text-[#6f6f6d]"
                                                      />
                                                      Download previous MP4
                                                    </a>
                                                  )}
                                                {clip.preview_url && (
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      setOpenClipMenuId(null);
                                                      handlePreviewClip(clip, "rendered");
                                                    }}
                                                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-[#111111] hover:bg-[#f5f5f3]"
                                                  >
                                                    <Icon
                                                      icon="solar:videocamera-record-linear"
                                                      className="h-3.5 w-3.5 text-[#6f6f6d]"
                                                    />
                                                    Watch Export
                                                  </button>
                                                )}
                                                {clip.srt_url && (
                                                  <a
                                                    href={clip.srt_url}
                                                    download
                                                    onClick={() => setOpenClipMenuId(null)}
                                                    className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-[#111111] hover:bg-[#f5f5f3]"
                                                  >
                                                    <Icon
                                                      icon="solar:document-text-linear"
                                                      className="h-3.5 w-3.5 text-[#6f6f6d]"
                                                    />
                                                    Download SRT
                                                  </a>
                                                )}
                                              </div>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}
                              </div>
                            </div>
                          );
                        })
                      )}
                          </>
                        );
                      })()}
                  </div>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
      {downloadFeedbackClip && (
        <ClipDownloadFeedbackCard
          clipId={downloadFeedbackClip.id}
          projectId={projectId}
          clipTitle={downloadFeedbackClip.title}
          onDismiss={() => setDownloadFeedbackClip(null)}
        />
      )}
      <FeedbackModal
        open={milestoneReviewOpen}
        mode="milestone_review"
        sourcePage={`/projects/${projectId}`}
        onClose={() => setMilestoneReviewOpen(false)}
      />
    </div>
  );
}
