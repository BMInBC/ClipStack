"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Icon } from "@iconify/react";
import {
  classifyAndNormalizeImportUrl,
  formatUploadMb,
  formatUserFriendlyError,
  isInternalNetworkError,
  type ProjectLens,
  type ProjectStatus,
  RIGHTS_CONFIRMATION_TEXT,
  RIGHTS_CONFIRMATION_VERSION,
  type UploadEtaState,
} from "@clipstack/shared";
import { useAuth } from "@/components/AuthProvider";
import { StudioNav } from "@/components/StudioNav";
import { YoutubeFileHelpPanel } from "@/components/YoutubeFileHelpPanel";
import {
  beginActiveUpload,
  confirmCancelActiveUpload,
  DURING_UPLOAD_MOBILE_NOTICE,
  DURING_UPLOAD_NOTICE,
  UPLOAD_COMPLETE_QUEUED_NOTICE,
} from "@/lib/active-upload-guard";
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
import { consumePendingUploadFile } from "@/lib/pending-upload";

interface ProjectSummary {
  id: string;
  title: string;
  lens: ProjectLens;
  custom_prompt: string | null;
  status: ProjectStatus;
  duration_sec: number | null;
  width: number | null;
  height: number | null;
  error_message: string | null;
  progress_percent?: number | null;
  progress_label?: string | null;
  upload_file_name?: string | null;
  upload_file_size?: number | null;
  upload_file_last_modified?: number | null;
  upload_part_size?: number | null;
  upload_uploaded_parts?: number | null;
  upload_total_parts?: number | null;
  upload_session_expired?: boolean;
  has_rights_confirmation?: boolean;
  analysis_credits_charged?: number;
  team_id?: string | null;
  created_at: string;
  clip_count: number;
}

interface DashboardPlanSummary {
  planTier: string;
  planConfig: {
    label: string;
    maxExportResolution: string;
    maxImportFileSizeBytes?: number;
    features?: {
      link_import?: boolean;
    };
  };
  monthlyCreditsTotal: number;
  usedCreditsThisMonth: number;
  remainingCredits: number;
  team: { id: string; name: string; role: string } | null;
}

const ACTIVE_UPLOAD_PROGRESS_KEY = "clipstack.activeUploadProgress";

interface StoredUploadProgress {
  projectId: string;
  percent: number;
  label: string;
  updatedAt: number;
}

function readStoredUploadProgress(): Record<string, StoredUploadProgress> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_UPLOAD_PROGRESS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, StoredUploadProgress>;
  } catch {
    return {};
  }
}

function writeStoredUploadProgress(
  projectId: string,
  percent: number,
  label: string,
): void {
  if (typeof window === "undefined") return;
  try {
    const map = readStoredUploadProgress();
    map[projectId] = {
      projectId,
      percent: Math.min(100, Math.max(0, Math.round(percent))),
      label: label.slice(0, 120),
      updatedAt: Date.now(),
    };
    window.sessionStorage.setItem(
      ACTIVE_UPLOAD_PROGRESS_KEY,
      JSON.stringify(map),
    );
  } catch {
    // ignore storage errors
  }
}

function clearStoredUploadProgress(projectId: string): void {
  if (typeof window === "undefined") return;
  try {
    const map = readStoredUploadProgress();
    if (!(projectId in map)) return;
    delete map[projectId];
    window.sessionStorage.setItem(
      ACTIVE_UPLOAD_PROGRESS_KEY,
      JSON.stringify(map),
    );
  } catch {
    // ignore storage errors
  }
}

const LENS_OPTIONS: Array<{
  id: ProjectLens;
  label: string;
  hint: string;
  icon: string;
}> = [
  {
    id: "auto",
    label: "Auto",
    hint: "Finds the best hooks, advice, contrarian takes, stories, and answers",
    icon: "solar:magic-stick-3-linear",
  },
  {
    id: "actionable_tip",
    label: "Actionable Tip",
    hint: "Step-by-step frameworks and practical advice",
    icon: "solar:lightbulb-bolt-linear",
  },
  {
    id: "best_hook",
    label: "Best Hook",
    hint: "Sharp openers and high-retention story beats",
    icon: "solar:bolt-linear",
  },
  {
    id: "contrarian_take",
    label: "Contrarian Take",
    hint: "Bold viewpoints and myth-busting insights",
    icon: "solar:chat-square-code-linear",
  },
  {
    id: "custom_prompt",
    label: "Custom Prompt",
    hint: "Describe exactly what moments to extract",
    icon: "solar:pen-new-square-linear",
  },
];

const STATUS_BADGE: Record<
  ProjectStatus,
  { label: string; className: string; pulse?: boolean }
> = {
  uploading: {
    label: "Uploading",
    className: "border-black/15 bg-[#ececea] text-[#6f6f6d]",
    pulse: true,
  },
  ingesting: {
    label: "Ingesting",
    className: "border-[#f2503f]/30 bg-[#f2503f]/10 text-[#f2503f]",
    pulse: true,
  },
  transcribing: {
    label: "Transcribing",
    className: "border-[#f2503f]/30 bg-[#f2503f]/10 text-[#f2503f]",
    pulse: true,
  },
  analyzing: {
    label: "Finding Clips",
    className: "border-[#f2503f]/30 bg-[#f2503f]/10 text-[#f2503f]",
    pulse: true,
  },
  ready: {
    label: "Ready",
    className: "border-[#111111] bg-[#111111] text-white",
  },
  failed: {
    label: "Failed",
    className: "border-red-200 bg-red-50 text-red-700",
  },
};

const ACCEPTED_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/x-matroska",
  "video/webm",
]);

function inferMimeType(file: File): string {
  if (ACCEPTED_TYPES.has(file.type)) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  if (lower.endsWith(".webm")) return "video/webm";
  return "video/mp4";
}

export default function DashboardPage() {
  const router = useRouter();
  const { profile } = useAuth();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeSseRef = useRef<Map<string, EventSource>>(new Map());

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const fetchProjectsInFlightRef = useRef<boolean>(false);

  const [sourceMode, setSourceMode] = useState<"upload" | "link">("upload");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [linkUrl, setLinkUrl] = useState("");
  const [importingLink, setImportingLink] = useState(false);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [showYoutubeHelp, setShowYoutubeHelp] = useState(false);
  const [title, setTitle] = useState("");
  const [lens, setLens] = useState<ProjectLens>("auto");
  const [customPrompt, setCustomPrompt] = useState("");
  const [dragging, setDragging] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadBytesSent, setUploadBytesSent] = useState(0);
  const [uploadTotalBytes, setUploadTotalBytes] = useState(0);
  const [uploadEtaLabel, setUploadEtaLabel] = useState("");
  const [uploadEtaState, setUploadEtaState] =
    useState<UploadEtaState>("calculating");
  const [uploadStatusText, setUploadStatusText] = useState("");
  const [uploadSession, setUploadSession] =
    useState<ResumableUploadSession | null>(null);
  const [persistedUploads, setPersistedUploads] = useState<
    Record<string, PersistedUploadMeta>
  >({});
  const [resumeTargetProjectId, setResumeTargetProjectId] = useState<
    string | null
  >(null);
  const resumeTargetRef = useRef<{
    projectId: string;
    restart: boolean;
  } | null>(null);
  const [expiredResumePrompt, setExpiredResumePrompt] = useState<{
    projectId: string;
    file: File;
  } | null>(null);
  const [autoResumeProjectId, setAutoResumeProjectId] = useState<string | null>(
    null,
  );
  const [uploadQueuedNotice, setUploadQueuedNotice] = useState<string | null>(
    null,
  );
  const resumeFileInputRef = useRef<HTMLInputElement | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [planSummary, setPlanSummary] = useState<DashboardPlanSummary | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState<string>("");

  const linkImportAllowed = Boolean(planSummary?.planConfig?.features?.link_import);
  const isAccountSuspended = Boolean(profile?.suspended_at);

  const fetchProjects = useCallback(async () => {
    if (fetchProjectsInFlightRef.current) return;
    fetchProjectsInFlightRef.current = true;
    try {
      const res = await fetch("/api/projects", { cache: "no-store" });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        setProjectsError(
          errData.error || "Unable to load your projects right now. Please try again.",
        );
        return;
      }
      const data = (await res.json()) as {
        projects: ProjectSummary[];
        planSummary?: DashboardPlanSummary;
      };
      const storedUploads = readStoredUploadProgress();
      const persistedMap = readPersistedUploadMetas();
      setPersistedUploads(persistedMap);
      const mergedProjects = (data.projects || []).map((proj) => {
        if (proj.status === "uploading") {
          const saved = storedUploads[proj.id];
          const persisted = persistedMap[proj.id];
          const bestPct = Math.max(
            proj.progress_percent ?? 0,
            saved && Date.now() - saved.updatedAt < 6 * 3600 * 1000
              ? saved.percent
              : 0,
            persisted ? persisted.percent : 0,
          );
          if (bestPct > 0 || saved || persisted) {
            return {
              ...proj,
              progress_percent: bestPct > 0 ? bestPct : proj.progress_percent,
              progress_label:
                persisted?.lastErrorReason ||
                saved?.label ||
                proj.progress_label ||
                null,
            };
          }
        } else {
          if (storedUploads[proj.id]) clearStoredUploadProgress(proj.id);
          if (persistedMap[proj.id]) clearPersistedUploadMeta(proj.id);
        }
        return proj;
      });
      setProjectsError(null);
      setProjects(mergedProjects);
      if (data.planSummary) {
        setPlanSummary(data.planSummary);
        setSelectedTeamId((prev) =>
          prev === "" && data.planSummary?.team?.id
            ? data.planSummary.team.id
            : prev,
        );
      }
    } catch {
      setProjectsError(
        "Unable to load your projects right now. Check your connection and try again.",
      );
    } finally {
      fetchProjectsInFlightRef.current = false;
      setLoadingProjects(false);
    }
  }, []);

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const linkParam = sp.get("link") || sp.get("youtube");
    const t = sp.get("title");
    if (linkParam) {
      setSourceMode("link");
      setLinkUrl(linkParam);
      const classified = classifyAndNormalizeImportUrl(linkParam);
      if (!classified.ok && (classified.code === "BLOCKED_SOURCE" || classified.isYouTube)) {
        setErrorMsg(classified.reason);
        setShowYoutubeHelp(true);
      }
    }
    if (t) {
      setTitle(t);
    }
    const pending = consumePendingUploadFile();
    if (pending) {
      setSourceMode("upload");
      setErrorMsg(null);
      setSelectedFile(pending);
      if (!t) {
        setTitle(pending.name.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " "));
      }
    }
  }, []);

  // Subscribe to SSE updates only for active server-side pipeline jobs
  // (abandoned `uploading` rows do not have an active backend job to stream).
  useEffect(() => {
    const inFlight = projects.filter(
      (p) =>
        p.status === "ingesting" ||
        p.status === "transcribing" ||
        p.status === "analyzing",
    );

    const activeIds = new Set(inFlight.map((p) => p.id));

    // Close completed SSE listeners
    for (const [id, es] of activeSseRef.current.entries()) {
      if (!activeIds.has(id)) {
        es.close();
        activeSseRef.current.delete(id);
      }
    }

    // Open SSE listeners for newly active projects
    for (const proj of inFlight) {
      if (activeSseRef.current.has(proj.id)) continue;
      const es = new EventSource(`/api/projects/${proj.id}/events`);
      es.onmessage = (ev) => {
        try {
          const payload = JSON.parse(ev.data) as {
            type: string;
            projectId: string;
            status?: ProjectStatus;
            percent?: number | null;
            stageLabel?: string | null;
            errorMessage?: string | null;
          };
          if (payload.type === "project.status" && payload.status) {
            setProjects((prev) =>
              prev.map((item) =>
                item.id === payload.projectId
                  ? {
                      ...item,
                      status: payload.status!,
                      progress_percent:
                        payload.status === "ready"
                          ? 100
                          : payload.status === "failed"
                            ? null
                            : typeof payload.percent === "number" &&
                                Number.isFinite(payload.percent)
                              ? Math.min(100, Math.max(0, Math.round(payload.percent)))
                              : item.progress_percent ?? null,
                      progress_label:
                        payload.status === "ready" || payload.status === "failed"
                          ? null
                          : typeof payload.stageLabel === "string" &&
                              payload.stageLabel.trim()
                            ? payload.stageLabel
                            : item.progress_label ?? null,
                      error_message:
                        payload.errorMessage ?? item.error_message,
                    }
                  : item,
              ),
            );
            if (payload.status !== "uploading") {
              clearStoredUploadProgress(payload.projectId);
            }
            if (payload.status === "ready" || payload.status === "failed") {
              void fetchProjects();
            }
          }
        } catch {
          // ignore malformed SSE heartbeat/frame
        }
      };
      activeSseRef.current.set(proj.id, es);
    }
  }, [projects, fetchProjects]);

  useEffect(() => {
    const map = activeSseRef.current;
    return () => {
      for (const es of map.values()) {
        es.close();
      }
      map.clear();
    };
  }, []);

  const hasInFlightProjects = projects.some(
    (p) =>
      p.status === "ingesting" ||
      p.status === "transcribing" ||
      p.status === "analyzing" ||
      (p.status === "uploading" &&
        uploading &&
        uploadSession?.projectId === p.id),
  );

  useEffect(() => {
    if (!hasInFlightProjects) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        if (cancelled || document.visibilityState === "hidden") return;
        void fetchProjects().finally(() => {
          scheduleNext();
        });
      }, 12_000);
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
        void fetchProjects().finally(() => {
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
  }, [hasInFlightProjects, fetchProjects]);

  const handleDeleteProject = async (proj: ProjectSummary) => {
    if (deletingProjectId) return;
    const confirmed = window.confirm(
      `Delete "${proj.title}"? This will remove the project, its transcript, and all clips.`,
    );
    if (!confirmed) return;

    setDeletingProjectId(proj.id);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/projects/${proj.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Failed to delete project (${res.status})`);
      }

      const sse = activeSseRef.current.get(proj.id);
      if (sse) {
        sse.close();
        activeSseRef.current.delete(proj.id);
      }

      clearStoredUploadProgress(proj.id);
      setProjects((prev) => prev.filter((item) => item.id !== proj.id));
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to delete project",
      );
    } finally {
      setDeletingProjectId(null);
    }
  };

  const handleFilePick = (file: File | undefined) => {
    if (!file) return;
    const nextKey = makeUploadFileKey(file);
    if (!uploadSession || uploadSession.fileKey !== nextKey) {
      setUploadSession(null);
      setUploadPercent(0);
      setUploadStatusText("");
    }
    setErrorMsg(null);
    setSelectedFile(file);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " "));
    }
  };

  const handleLinkUrlChange = (value: string) => {
    setLinkUrl(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setErrorMsg(null);
      return;
    }
    try {
      const check = classifyAndNormalizeImportUrl(trimmed);
      if (!check.ok && (check.code === "BLOCKED_SOURCE" || check.isYouTube)) {
        setErrorMsg(check.reason);
        setShowYoutubeHelp(true);
      } else {
        setErrorMsg(null);
      }
    } catch {
      // Wait for user to finish typing URL
    }
  };

  // Warn before closing/refreshing the tab or using in-app nav/sign-out while an upload is running,
  // and remove the guard immediately once the upload finishes or pauses.
  useEffect(() => {
    if (!uploading) return;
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
  }, [uploading]);

  const executeMultipartUpload = async (
    fileToUpload: File,
    activeSession: ResumableUploadSession,
  ) => {
    const fileKey = makeUploadFileKey(fileToUpload);
    const persistSnapshot = (
      snap: ResumableUploadSession,
      percent: number,
      lastErrorReason: string | null,
    ) => {
      const meta: PersistedUploadMeta = {
        projectId: snap.projectId,
        uploadId: snap.uploadId,
        partSize: snap.partSize,
        fileKey,
        fileName: fileToUpload.name,
        fileSize: fileToUpload.size,
        fileLastModified: fileToUpload.lastModified,
        uploadedParts: Object.keys(snap.completedParts).length,
        totalParts: snap.parts.length,
        percent: Math.min(99, Math.max(0, Math.round(percent))),
        lastErrorReason,
        updatedAt: Date.now(),
      };
      savePersistedUploadMeta(meta);
      setPersistedUploads((prev) => ({ ...prev, [snap.projectId]: meta }));
    };

    const keptCount = Object.keys(activeSession.completedParts).length;
    const keptBytes = activeSession.parts.reduce((sum, p) => {
      if (!activeSession.completedParts[p.partNumber]) return sum;
      const start = (p.partNumber - 1) * activeSession.partSize;
      const end = Math.min(fileToUpload.size, start + activeSession.partSize);
      return sum + Math.max(0, end - start);
    }, 0);
    const initialPct = Math.min(
      99,
      Math.round((keptBytes / Math.max(1, fileToUpload.size)) * 100),
    );
    activeSession.highestPercent = Math.max(
      activeSession.highestPercent ?? 0,
      initialPct,
    );
    setUploadPercent(initialPct);
    setUploadBytesSent(keptBytes);
    setUploadTotalBytes(fileToUpload.size);
    setUploadEtaState("calculating");
    setUploadEtaLabel("Calculating...");
    setUploadStatusText(
      keptCount > 0
        ? `Resuming (${keptCount}/${activeSession.parts.length} parts kept)...`
        : "Uploading your video...",
    );
    setUploadSession(activeSession);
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
    setAutoResumeProjectId(null);
    setUploadQueuedNotice(null);
    const runResult = await runMultipartUpload({
      file: fileToUpload,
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
        setUploadPercent(percent);
        setUploadBytesSent(bytesSent);
        setUploadTotalBytes(totalBytes);
        setUploadEtaState(etaState);
        setUploadEtaLabel(etaLabel);
        setUploadStatusText(statusText);
        const rowLabel = etaLabel || statusText;
        writeStoredUploadProgress(activeSession.projectId, percent, rowLabel);
        setProjects((prev) =>
          prev.map((item) =>
            item.id === activeSession.projectId
              ? {
                  ...item,
                  status: "uploading",
                  progress_percent: Math.min(
                    100,
                    Math.max(0, Math.round(percent)),
                  ),
                  progress_label: rowLabel,
                }
              : item,
          ),
        );
      },
      onSessionUpdate: (snapshot) => {
        setUploadSession(snapshot);
        persistSnapshot(snapshot, latestPercent, null);
      },
    });

    const finalSession: ResumableUploadSession = {
      ...runResult.session,
      completedParts: { ...runResult.session.completedParts },
      failedPartNumbers: [...runResult.failedPartNumbers],
    };
    setUploadSession(finalSession);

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
      persistSnapshot(finalSession, latestPercent, stopReason);
      writeStoredUploadProgress(
        finalSession.projectId,
        latestPercent,
        stopReason,
      );
      setUploadStatusText(
        runResult.pausedForOffline
          ? `Paused offline (${runResult.uploadedParts}/${runResult.totalParts} parts saved) — waiting for internet...`
          : `Paused (${runResult.uploadedParts}/${runResult.totalParts} parts saved)`,
      );
      if (runResult.pausedForOffline || (typeof navigator !== "undefined" && !navigator.onLine)) {
        setAutoResumeProjectId(finalSession.projectId);
      }
      setErrorMsg(
        runResult.pausedForOffline
          ? `${runResult.uploadedParts} of ${runResult.totalParts} parts saved. Internet connection dropped — upload will continue automatically when back online, or click Resume.`
          : `${runResult.uploadedParts} of ${runResult.totalParts} parts saved — ${failedSummary} (${friendlyReason}). Click Resume to continue from saved parts.`,
      );
      return;
    }

    const completedParts = Object.entries(runResult.session.completedParts)
      .map(([pn, etag]) => ({
        PartNumber: Number(pn),
        ETag: etag,
      }))
      .sort((a, b) => a.PartNumber - b.PartNumber);

    setUploadStatusText("Finishing upload...");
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
      const errData = (await completeRes.json()) as { error?: string };
      const errReason =
        errData.error || "Failed to complete multipart upload";
      persistSnapshot(finalSession, latestPercent, errReason);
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

    setUploadPercent(100);
    setUploadBytesSent(fileToUpload.size);
    setUploadTotalBytes(fileToUpload.size);
    setUploadEtaState("finishing");
    setUploadEtaLabel("Upload complete");
    clearStoredUploadProgress(runResult.session.projectId);
    clearPersistedUploadMeta(runResult.session.projectId);
    setPersistedUploads((prev) => {
      const next = { ...prev };
      delete next[runResult.session.projectId];
      return next;
    });
    setUploadSession(null);
    setSelectedFile(null);
    setTitle("");
    setRightsConfirmed(false);
    setUploading(false);
    if (isSafelyQueued) {
      setUploadQueuedNotice(UPLOAD_COMPLETE_QUEUED_NOTICE);
    }
    await fetchProjects();
    router.push(
      isSafelyQueued
        ? `/projects/${runResult.session.projectId}?uploaded=1`
        : `/projects/${runResult.session.projectId}`,
    );
  };

  const handleResumeStoppedProject = async (
    projectId: string,
    file?: File,
    opts?: { restart?: boolean },
  ) => {
    if (uploading) return;
    const isRestart = opts?.restart === true;
    const proj = projects.find((p) => p.id === projectId);
    const hasEarlierConsent = proj?.has_rights_confirmation !== false;

    if (!hasEarlierConsent && !rightsConfirmed) {
      setErrorMsg(
        `Please check "${RIGHTS_CONFIRMATION_TEXT}" before resuming this upload.`,
      );
      return;
    }
    if (hasEarlierConsent && !rightsConfirmed) {
      setRightsConfirmed(true);
    }

    // Fast path: the exact file & session are still in memory (not restarting)
    if (
      !file &&
      !isRestart &&
      selectedFile &&
      uploadSession &&
      uploadSession.projectId === projectId
    ) {
      setErrorMsg(null);
      setExpiredResumePrompt(null);
      setAutoResumeProjectId(null);
      setUploading(true);
      try {
        await executeMultipartUpload(selectedFile, {
          ...uploadSession,
          parts: uploadSession.parts.map((p) => ({ ...p })),
          completedParts: { ...uploadSession.completedParts },
          failedPartNumbers: [],
        });
      } catch (err) {
        setErrorMsg(
          formatUserFriendlyError(
            err instanceof Error ? err.message : "Upload resume failed",
            { context: "upload" },
          ),
        );
      } finally {
        setUploading(false);
      }
      return;
    }

    // If user is restarting an expired session with a file they just picked, reuse it
    if (
      !file &&
      isRestart &&
      expiredResumePrompt &&
      expiredResumePrompt.projectId === projectId
    ) {
      file = expiredResumePrompt.file;
    }

    // Open file picker so the user can select the original video file
    if (!file) {
      resumeTargetRef.current = { projectId, restart: isRestart };
      setResumeTargetProjectId(projectId);
      resumeFileInputRef.current?.click();
      return;
    }

    const persisted = persistedUploads[projectId];

    // Verify it is the same file (name, size, lastModified) before resuming
    if (!isRestart) {
      const match = validateResumeFileMatch(file, {
        fileName: proj?.upload_file_name ?? persisted?.fileName ?? null,
        fileSize: proj?.upload_file_size ?? persisted?.fileSize ?? null,
        fileLastModified:
          proj?.upload_file_last_modified ?? persisted?.fileLastModified ?? null,
      });
      if (!match.ok) {
        setErrorMsg(match.reason);
        setResumeTargetProjectId(null);
        resumeTargetRef.current = null;
        return;
      }
    }

    setErrorMsg(null);
    setExpiredResumePrompt(null);
    setAutoResumeProjectId(null);
    setUploading(true);
    setSelectedFile(file);
    try {
      const mimeType = inferMimeType(file);
      const resumeRes = await fetch("/api/uploads/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          uploadId: persisted?.uploadId,
          filename: file.name,
          sizeBytes: file.size,
          lastModified: file.lastModified,
          mimeType,
          partSize: proj?.upload_part_size ?? persisted?.partSize ?? undefined,
          restart: isRestart,
          rightsConfirmed: rightsConfirmed || hasEarlierConsent,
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

      if (resumeRes.status === 410 || resumeData.code === "UPLOAD_SESSION_EXPIRED") {
        setExpiredResumePrompt({ projectId, file });
        setProjects((prev) =>
          prev.map((item) =>
            item.id === projectId
              ? { ...item, upload_session_expired: true }
              : item,
          ),
        );
        setErrorMsg(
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
        throw new Error(resumeData.error || "Could not resume upload session");
      }

      const parsedExpiry = resumeData.expiresAt
        ? Date.parse(resumeData.expiresAt)
        : NaN;
      const resumedSession: ResumableUploadSession = {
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
          : Math.max(resumeData.percent ?? 0, persisted?.percent ?? 0),
      };
      await executeMultipartUpload(file, resumedSession);
    } catch (err) {
      setErrorMsg(
        formatUserFriendlyError(
          err instanceof Error ? err.message : "Failed to resume upload",
          { context: "upload" },
        ),
      );
    } finally {
      setUploading(false);
      setResumeTargetProjectId(null);
      resumeTargetRef.current = null;
    }
  };

  const handleStartUpload = async () => {
    if (!selectedFile || uploading) return;
    if (!rightsConfirmed) {
      setErrorMsg(
        `Please check "${RIGHTS_CONFIRMATION_TEXT}" before uploading.`,
      );
      return;
    }
    if (isAccountSuspended) {
      setErrorMsg(
        "Your account is suspended due to repeated rights policy violations.",
      );
      return;
    }
    setErrorMsg(null);
    setUploading(true);

    try {
      const fileKey = makeUploadFileKey(selectedFile);
      let activeSession: ResumableUploadSession;

      if (uploadSession && uploadSession.fileKey === fileKey) {
        activeSession = {
          ...uploadSession,
          parts: uploadSession.parts.map((p) => ({ ...p })),
          completedParts: { ...uploadSession.completedParts },
          failedPartNumbers: [],
        };
      } else {
        setUploadPercent(0);
        setUploadBytesSent(0);
        setUploadTotalBytes(selectedFile.size);
        setUploadEtaState("calculating");
        setUploadEtaLabel("Calculating...");
        setUploadStatusText("Preparing upload...");
        const mimeType = inferMimeType(selectedFile);
        const initRes = await fetch("/api/uploads/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            filename: selectedFile.name,
            mimeType,
            sizeBytes: selectedFile.size,
            lastModified: selectedFile.lastModified,
            title: title.trim() || undefined,
            lens,
            customPrompt: lens === "custom_prompt" ? customPrompt : undefined,
            teamId: selectedTeamId || undefined,
            rightsConfirmed: true,
            rightsTextVersion: RIGHTS_CONFIRMATION_VERSION,
          }),
        });

        const initData = (await initRes.json()) as {
          error?: string;
          projectId?: string;
          uploadId?: string;
          partSize?: number;
          parts?: Array<{ partNumber: number; url: string }>;
          expiresAt?: string;
        };

        if (
          !initRes.ok ||
          !initData.projectId ||
          !initData.uploadId ||
          !initData.partSize ||
          !initData.parts
        ) {
          throw new Error(initData.error || "Failed to initialize upload");
        }

        const parsedExpiry = initData.expiresAt
          ? Date.parse(initData.expiresAt)
          : NaN;
        activeSession = {
          fileKey,
          projectId: initData.projectId,
          uploadId: initData.uploadId,
          partSize: initData.partSize,
          parts: initData.parts,
          urlExpiresAtMs: Number.isFinite(parsedExpiry)
            ? parsedExpiry
            : Date.now() + 6 * 3600 * 1000,
          completedParts: {},
          failedPartNumbers: [],
          highestPercent: 0,
        };
        setUploadSession(activeSession);
        void fetchProjects();
      }

      await executeMultipartUpload(selectedFile, activeSession);
    } catch (err) {
      setErrorMsg(
        formatUserFriendlyError(
          err instanceof Error ? err.message : "Upload failed",
          { context: "upload" },
        ),
      );
    } finally {
      setUploading(false);
    }
  };

  const handleStartLinkImport = async () => {
    const cleanUrl = linkUrl.trim();
    if (!cleanUrl || importingLink) return;

    // Client-side blocked source guard: never fetch blocked/YouTube URLs
    const classified = classifyAndNormalizeImportUrl(cleanUrl);
    if (!classified.ok) {
      setErrorMsg(classified.reason);
      if (classified.code === "BLOCKED_SOURCE" || classified.isYouTube) {
        setShowYoutubeHelp(true);
      }
      return;
    }

    if (!linkImportAllowed) {
      setErrorMsg(
        "Paste-link import requires a Starter or Pro plan. Upload a file directly or upgrade to unlock link imports.",
      );
      return;
    }

    if (!rightsConfirmed) {
      setErrorMsg(
        `Please check "${RIGHTS_CONFIRMATION_TEXT}" before importing.`,
      );
      return;
    }

    if (isAccountSuspended) {
      setErrorMsg(
        "Your account is suspended due to repeated rights policy violations.",
      );
      return;
    }

    setErrorMsg(null);
    setImportingLink(true);

    try {
      const res = await fetch("/api/imports/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: cleanUrl,
          title: title.trim() || undefined,
          lens,
          customPrompt: lens === "custom_prompt" ? customPrompt : undefined,
          teamId: selectedTeamId || undefined,
          rightsConfirmed: true,
          rightsTextVersion: RIGHTS_CONFIRMATION_VERSION,
        }),
      });

      const data = (await res.json()) as {
        projectId?: string;
        error?: string;
        showYoutubeHelp?: boolean;
      };
      if (!res.ok || !data.projectId) {
        if (data.showYoutubeHelp) {
          setShowYoutubeHelp(true);
        }
        throw new Error(data.error || "Failed to start link import");
      }

      setLinkUrl("");
      setTitle("");
      setRightsConfirmed(false);
      await fetchProjects();
      router.push(`/projects/${data.projectId}`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Link import failed",
      );
    } finally {
      setImportingLink(false);
    }
  };

  const isSubmitting = uploading || importingLink;
  const hasResumableSession = Boolean(
    selectedFile &&
      uploadSession &&
      uploadSession.fileKey === makeUploadFileKey(selectedFile),
  );

  // Automatically continue uploading when internet connectivity returns
  useEffect(() => {
    if (!autoResumeProjectId || uploading || !hasResumableSession) return;
    const onOnline = () => {
      void handleResumeStoppedProject(autoResumeProjectId);
    };
    window.addEventListener("online", onOnline, { once: true });
    return () => window.removeEventListener("online", onOnline);
  }, [autoResumeProjectId, uploading, hasResumableSession]);

  return (
    <div className="relative min-h-screen bg-[#ececea] text-[#111111]">
      <div className="relative z-10 flex min-h-screen flex-col">
        <input
        ref={resumeFileInputRef}
        type="file"
        accept="video/mp4,video/quicktime,video/x-matroska,video/webm,.mp4,.mov,.mkv,.webm"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          const target = resumeTargetRef.current;
          const targetId = target?.projectId ?? resumeTargetProjectId;
          if (picked && targetId) {
            void handleResumeStoppedProject(targetId, picked, {
              restart: target?.restart === true,
            });
          } else {
            setResumeTargetProjectId(null);
            resumeTargetRef.current = null;
          }
        }}
      />
      <StudioNav />

        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-8 sm:px-6 lg:px-8">
          {isAccountSuspended && (
            <div className="mb-6 rounded-2xl border border-red-300 bg-red-50 px-5 py-4 text-sm text-red-900">
              <strong>Account Suspended:</strong>{" "}
              {profile?.suspension_reason ||
                "Uploads and imports are disabled due to repeated rights policy violations."}
            </div>
          )}

          {/* Uploader + Lens Section */}
          <div className="grid gap-6 lg:grid-cols-12">
            <section className="glass-card rounded-[28px] p-6 sm:p-8 lg:col-span-7">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <span className="font-script text-[18px]">
                    ( new project )
                  </span>
                  <h1 className="mt-0.5 text-2xl font-medium tracking-[-0.03em] text-[#111111] sm:text-3xl">
                    {sourceMode === "link"
                      ? "Paste Video File Link"
                      : "Upload Long-Form Video"}
                  </h1>
                </div>
                <div className="flex items-center gap-1 rounded-full border border-black/10 bg-[#ececea]/70 p-1">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setErrorMsg(null);
                      setSourceMode("upload");
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                      sourceMode === "upload"
                        ? "bg-[#111111] text-white shadow-sm"
                        : "text-[#6f6f6d] hover:text-[#111111]"
                    }`}
                  >
                    <Icon icon="solar:cloud-upload-linear" className="h-3.5 w-3.5" />
                    Upload File
                  </button>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setErrorMsg(null);
                      setSourceMode("link");
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                      sourceMode === "link"
                        ? "bg-[#111111] text-white shadow-sm"
                        : "text-[#6f6f6d] hover:text-[#111111]"
                    }`}
                  >
                    <Icon
                      icon={
                        linkImportAllowed
                          ? "solar:link-circle-linear"
                          : "solar:lock-linear"
                      }
                      className="h-3.5 w-3.5"
                    />
                    Paste Link
                    {!linkImportAllowed && (
                      <span className="rounded-full bg-[#f2503f]/15 px-1.5 py-0.5 text-[9px] font-bold uppercase text-[#f2503f]">
                        Starter+
                      </span>
                    )}
                  </button>
                </div>
              </div>

              {sourceMode === "upload" ? (
                <>
                  {/* Dropzone */}
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragging(false);
                      handleFilePick(e.dataTransfer.files?.[0]);
                    }}
                    onClick={() => !isSubmitting && fileInputRef.current?.click()}
                    className={`mt-6 flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-10 text-center transition ${
                      dragging
                        ? "border-[#f2503f] bg-[#f2503f]/10"
                        : "border-black/15 bg-[#ececea]/50 hover:border-[#f2503f] hover:bg-white"
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="video/mp4,video/quicktime,video/x-matroska,video/webm,.mp4,.mov,.mkv,.webm"
                      className="hidden"
                      onChange={(e) => handleFilePick(e.target.files?.[0])}
                    />

                    <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#111111] text-white">
                      <Icon icon="solar:cloud-upload-linear" className="h-7 w-7" />
                    </span>

                    {selectedFile ? (
                      <div className="mt-4">
                        <p className="text-base font-semibold text-[#111111]">
                          {selectedFile.name}
                        </p>
                        <p className="mt-1 text-xs font-medium text-[#f2503f]">
                          {formatBytes(selectedFile.size)} • Ready to upload
                        </p>
                      </div>
                    ) : (
                      <div className="mt-4">
                        <p className="text-base font-medium text-[#111111]">
                          Drag &amp; drop your video here, or{" "}
                          <span className="text-[#f2503f] underline underline-offset-4">
                            browse files
                          </span>
                        </p>
                        <p className="mt-1.5 text-xs text-[#6f6f6d]">
                          Supports MP4, MOV, MKV, and WebM • 10 MiB S3 parallel
                          chunked upload
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-2 text-xs text-[#6f6f6d]">
                    <span>
                      Using a video from your YouTube channel?
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowYoutubeHelp((prev) => !prev)}
                      className="font-medium text-[#f2503f] underline underline-offset-4 hover:text-[#111111]"
                    >
                      {showYoutubeHelp
                        ? "Hide YouTube file guide"
                        : "Get your YouTube video file"}
                    </button>
                  </div>
                </>
              ) : !linkImportAllowed ? (
                <div className="mt-6 rounded-2xl border border-[#f2503f]/25 bg-[#ececea]/65 p-6">
                  <div className="flex items-start gap-3.5">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#111111] text-white">
                      <Icon icon="solar:lock-linear" className="h-5 w-5" />
                    </span>
                    <div>
                      <p className="text-sm font-semibold text-[#111111]">
                        Paste Link requires Starter or Pro
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-[#6f6f6d]">
                        Upgrade to Starter or Pro to import from direct HTTP/HTTPS
                        video file URLs or public single-file Google Drive and
                        Dropbox links. On Free, download your file and use{" "}
                        <strong>Upload File</strong> instead.
                      </p>
                      <div className="mt-4 flex flex-wrap items-center gap-2.5">
                        <Link
                          href="/#pricing"
                          className="rounded-full bg-[#f2503f] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#d93a2a]"
                        >
                          Upgrade to Starter / Pro →
                        </Link>
                        <button
                          type="button"
                          onClick={() => setSourceMode("upload")}
                          className="rounded-full border border-black/15 bg-white px-4 py-1.5 text-xs font-medium text-[#111111]"
                        >
                          Switch to Upload File
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowYoutubeHelp((prev) => !prev)}
                          className="text-xs font-medium text-[#6f6f6d] underline underline-offset-4 hover:text-[#111111]"
                        >
                          Get your YouTube video file
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="mt-6 rounded-2xl border border-black/10 bg-[#ececea]/55 p-6">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#111111] text-white">
                        <Icon icon="solar:link-circle-linear" className="h-5 w-5" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-[#111111]">
                          Paste a direct video URL, Google Drive, or Dropbox file
                          link
                        </p>
                        <p className="text-xs text-[#6f6f6d]">
                          Supports direct MP4/MOV/MKV/WebM URLs and public
                          single-file shares. YouTube links are not supported.
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4">
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Video File or Public Share URL
                    </label>
                    <input
                      type="url"
                      value={linkUrl}
                      onChange={(e) => handleLinkUrlChange(e.target.value)}
                      placeholder="https://drive.google.com/file/d/... or https://.../video.mp4"
                      disabled={isSubmitting}
                      className="mt-2 w-full rounded-xl border border-black/10 bg-white px-4 py-3 text-sm text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:outline-none disabled:opacity-60"
                    />
                  </div>
                </div>
              )}

              {showYoutubeHelp && (
                <YoutubeFileHelpPanel
                  onClose={() => setShowYoutubeHelp(false)}
                  onSwitchToUpload={() => {
                    setErrorMsg(null);
                    setSourceMode("upload");
                  }}
                />
              )}

              {/* Project Title & Workspace */}
              <div className="mt-5 grid gap-4 sm:grid-cols-2">
                <div className={planSummary?.team ? "" : "sm:col-span-2"}>
                  <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                    {sourceMode === "link"
                      ? "Project Title (Optional)"
                      : "Project Title"}
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={
                      sourceMode === "link"
                        ? "Leave blank to infer from the video filename"
                        : "e.g., Why Solo Creators Should Edit From Transcripts"
                    }
                    disabled={isSubmitting}
                    className="mt-2 w-full rounded-xl border border-black/10 bg-[#ececea]/50 px-4 py-2.5 text-sm text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:bg-white focus:outline-none"
                  />
                </div>
                {planSummary?.team && (
                  <div>
                    <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                      Workspace Pool
                    </label>
                    <select
                      value={selectedTeamId}
                      disabled={isSubmitting}
                      onChange={(e) => setSelectedTeamId(e.target.value)}
                      className="mt-2 w-full rounded-xl border border-black/10 bg-[#ececea]/50 px-3.5 py-2.5 text-sm text-[#111111] focus:border-[#f2503f] focus:bg-white focus:outline-none"
                    >
                      <option value={planSummary.team.id}>
                        Team: {planSummary.team.name} (Shared pool)
                      </option>
                      <option value="">Personal Workspace</option>
                    </select>
                  </div>
                )}
              </div>

              {/* Required Rights Confirmation */}
              {(sourceMode === "upload" || linkImportAllowed) && (
                <div className="mt-4 rounded-xl border border-black/10 bg-white/80 p-3.5">
                  <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[#111111]">
                    <input
                      type="checkbox"
                      checked={rightsConfirmed}
                      disabled={isSubmitting}
                      onChange={(e) => setRightsConfirmed(e.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[#f2503f]"
                    />
                    <span>
                      <strong className="font-semibold">
                        {RIGHTS_CONFIRMATION_TEXT}
                      </strong>{" "}
                      <span className="text-[#6f6f6d]">
                        I confirm I am responsible for having full rights to this
                        content and complying with source platform terms.{" "}
                        <Link
                          href="/terms"
                          className="font-medium text-[#f2503f] underline underline-offset-2"
                        >
                          Terms of Use
                        </Link>
                      </span>
                    </span>
                  </label>
                </div>
              )}

              {/* Progress / Error */}
              {(uploading || hasResumableSession) && (
                <div className="dark-surface-stay mt-5 rounded-xl border border-black/10 bg-[#111111] p-4 text-white">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium">
                    <span className="text-white/85">{uploadStatusText}</span>
                    <span className="font-mono-tech font-bold text-[#f2503f]">
                      {uploadPercent}%
                    </span>
                  </div>
                  <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-[#f2503f] transition-all duration-200"
                      style={{ width: `${uploadPercent}%` }}
                    />
                  </div>
                  {uploadTotalBytes > 0 && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/70">
                      <span className="font-mono-tech">
                        {formatUploadMb(uploadBytesSent)} /{" "}
                        {formatUploadMb(uploadTotalBytes)} sent
                      </span>
                      <span
                        className={
                          uploadEtaState === "stalled" ||
                          uploadEtaState === "retrying"
                            ? "font-medium text-amber-300"
                            : "text-white/80"
                        }
                      >
                        {uploadEtaLabel || "Calculating..."}
                      </span>
                    </div>
                  )}
                  {uploading && (
                    <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200">
                      <Icon
                        icon="solar:info-circle-linear"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                      />
                      <div className="space-y-0.5">
                        <p>{DURING_UPLOAD_NOTICE}</p>
                        <p className="sm:hidden">{DURING_UPLOAD_MOBILE_NOTICE}</p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {uploadQueuedNotice && !uploading && (
                <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
                  <Icon
                    icon="solar:check-circle-bold"
                    className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600"
                  />
                  <span>{uploadQueuedNotice}</span>
                </div>
              )}

              {errorMsg && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Icon
                      icon="solar:danger-triangle-linear"
                      className="h-5 w-5 shrink-0"
                    />
                    <span>{errorMsg}</span>
                  </div>
                  {expiredResumePrompt && !uploading ? (
                    <button
                      type="button"
                      onClick={() =>
                        void handleResumeStoppedProject(
                          expiredResumePrompt.projectId,
                          expiredResumePrompt.file,
                          { restart: true },
                        )
                      }
                      className="shrink-0 rounded-full bg-[#111111] px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-[#222222]"
                    >
                      Restart upload
                    </button>
                  ) : hasResumableSession && !uploading ? (
                    <button
                      type="button"
                      onClick={() =>
                        uploadSession
                          ? void handleResumeStoppedProject(uploadSession.projectId)
                          : void handleStartUpload()
                      }
                      className="shrink-0 rounded-full border border-red-300 bg-white px-4 py-1.5 text-xs font-semibold text-red-700 transition hover:bg-red-100"
                    >
                      Resume
                    </button>
                  ) : null}
                </div>
              )}

              <div className="mt-6 flex items-center justify-end gap-3">
                {sourceMode === "upload" ? (
                  <>
                    {selectedFile && !isSubmitting && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFile(null);
                          setUploadSession(null);
                          setUploadPercent(0);
                          setUploadBytesSent(0);
                          setUploadTotalBytes(0);
                          setUploadEtaLabel("");
                          setUploadEtaState("calculating");
                          setUploadStatusText("");
                          setErrorMsg(null);
                          setTitle("");
                        }}
                        className="rounded-full border border-black/10 bg-white px-5 py-2.5 text-sm font-medium text-[#6f6f6d] hover:text-[#111111]"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={
                        !selectedFile ||
                        !rightsConfirmed ||
                        isSubmitting ||
                        isAccountSuspended
                      }
                      onClick={handleStartUpload}
                      className="btn-dark inline-flex items-center gap-2 rounded-full px-6 py-3 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Icon
                        icon={
                          uploading
                            ? "solar:refresh-linear"
                            : hasResumableSession
                              ? "solar:refresh-linear"
                              : "solar:clapperboard-play-linear"
                        }
                        className={`h-4 w-4 ${uploading ? "animate-spin" : ""}`}
                      />
                      <span>
                        {uploading
                          ? "Uploading..."
                          : hasResumableSession
                            ? "Retry Upload"
                            : "Upload & Start Pipeline"}
                      </span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={
                      !linkImportAllowed ||
                      !linkUrl.trim() ||
                      !rightsConfirmed ||
                      isSubmitting ||
                      isAccountSuspended
                    }
                    onClick={handleStartLinkImport}
                    className="btn-dark inline-flex items-center gap-2 rounded-full px-6 py-3 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Icon
                      icon={
                        importingLink
                          ? "solar:refresh-linear"
                          : "solar:link-circle-linear"
                      }
                      className={`h-4 w-4 ${importingLink ? "animate-spin" : ""}`}
                    />
                    <span>
                      {importingLink
                        ? "Queuing Import..."
                        : "Import Link & Start Pipeline"}
                    </span>
                  </button>
                )}
              </div>
            </section>

            {/* Clip Lens Selector */}
            <section className="glass-card rounded-[28px] p-6 sm:p-8 lg:col-span-5">
              <span className="font-script text-[18px]">( discovery lens )</span>
              <h2 className="mt-0.5 text-2xl font-medium tracking-[-0.03em] text-[#111111]">
                How should ClipStack cut your video?
              </h2>
              <p className="mt-1.5 text-xs text-[#6f6f6d]">
                Choose an editorial lens to guide highlight detection &amp;
                remixes.
              </p>

              <div className="mt-5 grid gap-3">
                {LENS_OPTIONS.map((opt) => {
                  const active = lens === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={uploading}
                      onClick={() => setLens(opt.id)}
                      className={`flex items-start gap-3.5 rounded-2xl border p-4 text-left transition ${
                        active
                          ? "border-[#111111] bg-[#ececea]/75 shadow-sm"
                          : "border-black/10 bg-[#ececea]/35 hover:border-black/25 hover:bg-white"
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                          active
                            ? "bg-[#f2503f] text-white"
                            : "bg-[#111111]/10 text-[#111111]"
                        }`}
                      >
                        <Icon icon={opt.icon} className="h-5 w-5" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-[#111111]">
                          {opt.label}
                        </p>
                        <p className="mt-0.5 text-xs text-[#6f6f6d]">
                          {opt.hint}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>

              {lens === "custom_prompt" && (
                <div className="mt-4">
                  <label className="font-mono-tech block text-[10px] font-medium uppercase tracking-wider text-[#6f6f6d]">
                    Custom Editorial Prompt
                  </label>
                  <textarea
                    rows={3}
                    value={customPrompt}
                    onChange={(e) => setCustomPrompt(e.target.value)}
                    placeholder="e.g., Extract segments where I explain PostgreSQL indexing or concrete benchmarks..."
                    disabled={uploading}
                    className="mt-2 w-full rounded-xl border border-black/10 bg-[#ececea]/50 px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#9a9a98] focus:border-[#f2503f] focus:bg-white focus:outline-none"
                  />
                </div>
              )}
            </section>
          </div>

          {/* Recent Projects List */}
          <section className="mt-10">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-2xl font-medium tracking-[-0.03em] text-[#111111]">
                  Recent Projects
                </h2>
                <p className="text-xs text-[#6f6f6d]">
                  Live pipeline status synced over Server-Sent Events
                </p>
              </div>
              <button
                type="button"
                onClick={() => void fetchProjects()}
                className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white px-4 py-1.5 text-xs font-medium text-[#111111] shadow-sm hover:border-[#f2503f]"
              >
                <Icon icon="solar:refresh-linear" className="h-3.5 w-3.5" />
                Refresh
              </button>
            </div>

            {loadingProjects ? (
              <div className="mt-5 space-y-2.5">
                {Array.from({ length: 3 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="glass-card-subtle h-16 animate-pulse rounded-2xl px-5"
                  />
                ))}
              </div>
            ) : projectsError && projects.length === 0 ? (
              <div className="glass-card mt-5 flex flex-col items-center justify-center rounded-[28px] border border-red-200/80 p-12 text-center">
                <Icon
                  icon="solar:danger-triangle-linear"
                  className="h-10 w-10 text-red-500"
                />
                <p className="mt-3 text-base font-medium text-[#111111]">
                  Could not load your projects
                </p>
                <p className="mt-1 max-w-md text-xs text-[#6f6f6d]">
                  {projectsError} Your projects have not been deleted.
                </p>
                <button
                  type="button"
                  onClick={() => void fetchProjects()}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#111111] px-4 py-2 text-xs font-medium text-white hover:bg-[#222222]"
                >
                  <Icon icon="solar:refresh-linear" className="h-3.5 w-3.5" />
                  Try again
                </button>
              </div>
            ) : projects.length === 0 ? (
              <div className="glass-card mt-5 flex flex-col items-center justify-center rounded-[28px] p-12 text-center">
                <Icon
                  icon="solar:videocamera-linear"
                  className="h-10 w-10 text-[#9a9a98]"
                />
                <p className="mt-3 text-base font-medium text-[#111111]">
                  No videos processed yet
                </p>
                <p className="mt-1 text-xs text-[#6f6f6d]">
                  Upload a video or paste a YouTube URL above to generate your
                  first clean-cut clips and stitched remixes.
                </p>
              </div>
            ) : (
              <div className="glass-card mt-5 overflow-hidden rounded-[24px]">
                {/* Column Headers (Desktop) */}
                <div className="hairline-b hidden grid-cols-[minmax(0,2fr)_184px_88px_84px_108px_96px] items-center gap-4 bg-[#ececea]/45 px-5 py-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#6f6f6d] lg:grid xl:grid-cols-[minmax(0,2.2fr)_184px_92px_88px_76px_108px_100px]">
                  <span>Project</span>
                  <span>Status</span>
                  <span>Duration</span>
                  <span>Clips</span>
                  <span className="hidden xl:inline">Credits</span>
                  <span>Date</span>
                  <span className="text-right">Action</span>
                </div>

                {/* Horizontal Rows */}
                <div className="divide-y divide-black/10">
                  {projects.map((proj) => {
                    const badge =
                      STATUS_BADGE[proj.status] || STATUS_BADGE.uploading;
                    const isDeleting = deletingProjectId === proj.id;
                    const lensLabel =
                      LENS_OPTIONS.find((l) => l.id === proj.lens)?.label ??
                      "Auto";
                    const resolutionLabel =
                      proj.height && proj.height >= 2160
                        ? "4K"
                        : proj.height && proj.height >= 1080
                          ? "1080p"
                          : proj.height && proj.height >= 720
                            ? "720p"
                            : proj.height
                              ? `${proj.height}p`
                              : null;
                    const creditsUsed = proj.analysis_credits_charged ?? 0;

                    return (
                      <div
                        key={proj.id}
                        className={`group relative grid grid-cols-1 items-center gap-3 px-5 py-4 transition hover:bg-white/75 lg:grid-cols-[minmax(0,2fr)_184px_88px_84px_108px_96px] lg:gap-4 xl:grid-cols-[minmax(0,2.2fr)_184px_92px_88px_76px_108px_100px] ${
                          isDeleting ? "opacity-60" : ""
                        }`}
                      >
                        {/* Project Name + Lens / Resolution / Error */}
                        <div className="min-w-0">
                          <h3 className="truncate text-sm font-medium tracking-tight text-[#111111] group-hover:text-[#f2503f] lg:text-[15px]">
                            <Link
                              href={`/projects/${proj.id}`}
                              onClick={(e) => {
                                if (
                                  !confirmCancelActiveUpload(
                                    "Opening another project",
                                  )
                                ) {
                                  e.preventDefault();
                                }
                              }}
                              className="after:absolute after:inset-0 focus:outline-none"
                            >
                              {proj.title}
                            </Link>
                          </h3>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[#6f6f6d]">
                            <span className="inline-flex items-center gap-1">
                              <Icon
                                icon="solar:magic-stick-3-linear"
                                className="h-3 w-3 text-[#f2503f]"
                              />
                              {lensLabel}
                            </span>
                            {resolutionLabel && (
                              <>
                                <span className="text-black/20">·</span>
                                <span className="font-mono-tech text-[10px]">
                                  {resolutionLabel}
                                </span>
                              </>
                            )}
                          </div>
                          {proj.error_message && (
                            <p className="mt-1 line-clamp-1 text-xs text-red-600">
                              {formatUserFriendlyError(proj.error_message, {
                                context: "processing",
                              })}
                            </p>
                          )}
                        </div>

                        {/* Status */}
                        <div className="flex flex-wrap items-center justify-between gap-3 lg:contents">
                          {(() => {
                            const isActivelyUploading =
                              proj.status === "uploading" &&
                              uploading &&
                              uploadSession?.projectId === proj.id;
                            const isUploadStopped =
                              proj.status === "uploading" && !isActivelyUploading;
                            const isInProgress =
                              isActivelyUploading ||
                              proj.status === "ingesting" ||
                              proj.status === "transcribing" ||
                              proj.status === "analyzing";
                            const pct =
                              typeof proj.progress_percent === "number" &&
                              Number.isFinite(proj.progress_percent)
                                ? Math.min(
                                    100,
                                    Math.max(0, Math.round(proj.progress_percent)),
                                  )
                                : null;
                            const stageLabel =
                              proj.progress_label?.trim() || null;

                            if (isUploadStopped) {
                              const persisted = persistedUploads[proj.id];
                              const isExpired =
                                Boolean(proj.upload_session_expired) ||
                                expiredResumePrompt?.projectId === proj.id;
                              const savedParts =
                                typeof proj.upload_uploaded_parts === "number"
                                  ? proj.upload_uploaded_parts
                                  : persisted?.uploadedParts ?? null;
                              const totalParts =
                                typeof proj.upload_total_parts === "number"
                                  ? proj.upload_total_parts
                                  : persisted?.totalParts ?? null;
                              const expectedFileName =
                                proj.upload_file_name ?? persisted?.fileName ?? null;
                              const stopReason = isExpired
                                ? "Upload session expired in storage — restart to upload from the beginning"
                                : persisted?.lastErrorReason ||
                                  proj.error_message ||
                                  (pct !== null && pct > 0
                                    ? savedParts !== null && totalParts
                                      ? `Stopped at ${pct}% (${savedParts}/${totalParts} chunks saved)`
                                      : `Stopped at ${pct}% — connection interrupted`
                                    : "Connection interrupted before upload finished");
                              const hasInMemoryFile = Boolean(
                                !isExpired &&
                                  selectedFile &&
                                  uploadSession?.projectId === proj.id,
                              );
                              return (
                                <div className="min-w-[160px] lg:min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono-tech inline-flex items-center gap-1.5 rounded-full border border-amber-300/70 bg-amber-50 px-2.5 py-0.5 text-[10px] font-bold uppercase text-amber-800">
                                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                                      {isExpired
                                        ? "Session expired"
                                        : pct !== null && pct > 0
                                          ? `Stopped ${pct}%`
                                          : "Upload stopped"}
                                    </span>
                                    <button
                                      type="button"
                                      disabled={uploading}
                                      title={
                                        isExpired
                                          ? "Previous upload session expired — click to restart upload from the beginning"
                                          : hasInMemoryFile
                                            ? "Resume uploading remaining chunks"
                                            : expectedFileName
                                              ? `Select "${expectedFileName}" to resume from saved chunks`
                                              : "Select the original video file to resume from the last completed chunk"
                                      }
                                      onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        void handleResumeStoppedProject(
                                          proj.id,
                                          undefined,
                                          { restart: isExpired },
                                        );
                                      }}
                                      className="relative z-10 inline-flex items-center gap-1 rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-semibold text-white transition hover:bg-[#222222] disabled:opacity-50"
                                    >
                                      <Icon
                                        icon={
                                          isExpired
                                            ? "solar:restart-linear"
                                            : "solar:play-linear"
                                        }
                                        className="h-3 w-3"
                                      />
                                      {isExpired ? "Restart upload" : "Resume"}
                                    </button>
                                  </div>
                                  <p
                                    className="mt-1 line-clamp-2 text-[10px] text-[#6f6f6d]"
                                    title={stopReason}
                                  >
                                    {stopReason}
                                  </p>
                                </div>
                              );
                            }

                            return (
                              <div className="min-w-[140px] lg:min-w-0">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`font-mono-tech inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase ${badge.className}`}
                                  >
                                    {badge.pulse && (
                                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                                    )}
                                    {badge.label}
                                  </span>
                                  {isInProgress && pct !== null && (
                                    <span className="font-mono-tech text-[10px] font-semibold text-[#111111]">
                                      {pct}%
                                    </span>
                                  )}
                                </div>
                                {isInProgress && (
                                  <div className="mt-1.5">
                                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/10">
                                      <div
                                        className={`h-full rounded-full bg-[#f2503f] transition-all duration-300 ${
                                          pct === null ? "animate-pulse opacity-65" : ""
                                        }`}
                                        style={{
                                          width: `${pct !== null ? Math.max(pct, 4) : 35}%`,
                                        }}
                                      />
                                    </div>
                                    {stageLabel && (
                                      <p className="mt-1 truncate text-[10px] text-[#6f6f6d]">
                                        {stageLabel}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          {/* Duration */}
                          <span className="inline-flex items-center gap-1.5 text-xs text-[#6f6f6d] lg:text-[#111111]">
                            <Icon
                              icon="solar:clock-circle-linear"
                              className="h-3.5 w-3.5 shrink-0 text-[#f2503f]"
                            />
                            <span className="font-mono-tech">
                              {proj.duration_sec
                                ? formatTimecode(proj.duration_sec)
                                : "--:--"}
                            </span>
                          </span>

                          {/* Clips Generated */}
                          <span className="inline-flex items-center gap-1.5 text-xs text-[#6f6f6d] lg:text-[#111111]">
                            <Icon
                              icon="solar:scissors-linear"
                              className="h-3.5 w-3.5 shrink-0 text-[#111111]"
                            />
                            <span>
                              {proj.clip_count}{" "}
                              {proj.clip_count === 1 ? "clip" : "clips"}
                            </span>
                          </span>

                          {/* Credits Used */}
                          <span className="font-mono-tech hidden text-xs text-[#6f6f6d] xl:inline">
                            {creditsUsed > 0 ? `${creditsUsed} cr` : "—"}
                          </span>

                          {/* Date */}
                          <span className="text-xs text-[#9a9a98] lg:text-[#6f6f6d]">
                            {new Date(proj.created_at).toLocaleDateString(
                              undefined,
                              {
                                month: "short",
                                day: "numeric",
                                year: "numeric",
                              },
                            )}
                          </span>

                          {/* Actions */}
                          <div className="flex items-center justify-end gap-2">
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#111111] group-hover:text-[#f2503f]">
                              Open
                              <Icon
                                icon="solar:arrow-right-linear"
                                className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                              />
                            </span>
                            <button
                              type="button"
                              disabled={Boolean(deletingProjectId)}
                              aria-label={`Delete ${proj.title}`}
                              title="Delete project"
                              onClick={() => void handleDeleteProject(proj)}
                              className="relative z-10 inline-flex h-7 w-7 items-center justify-center rounded-full text-[#9a9a98] transition hover:bg-red-50 hover:text-red-600 focus:outline-none disabled:pointer-events-none disabled:opacity-40"
                            >
                              <Icon
                                icon={
                                  isDeleting
                                    ? "solar:refresh-linear"
                                    : "solar:close-circle-linear"
                                }
                                className={`h-4 w-4 ${isDeleting ? "animate-spin" : ""}`}
                              />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
