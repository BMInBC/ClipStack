"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@iconify/react";
import {
  formatUserFriendlyError,
  type ProjectLens,
  RIGHTS_CONFIRMATION_VERSION,
  type UploadEtaState,
} from "@clipstack/shared";
import {
  beginActiveUpload,
  UPLOAD_COMPLETE_QUEUED_NOTICE,
} from "@/lib/active-upload-guard";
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

const ACTIVE_UPLOAD_PROGRESS_KEY = "clipstack.activeUploadProgress";

function writeStoredUploadProgress(
  projectId: string,
  percent: number,
  label: string,
): void {
  if (typeof window === "undefined") return;
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_UPLOAD_PROGRESS_KEY);
    const map =
      raw && typeof JSON.parse(raw) === "object"
        ? (JSON.parse(raw) as Record<
            string,
            { projectId: string; percent: number; label: string; updatedAt: number }
          >)
        : {};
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
    const raw = window.sessionStorage.getItem(ACTIVE_UPLOAD_PROGRESS_KEY);
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, unknown>;
    if (map && typeof map === "object" && projectId in map) {
      delete map[projectId];
      window.sessionStorage.setItem(
        ACTIVE_UPLOAD_PROGRESS_KEY,
        JSON.stringify(map),
      );
    }
  } catch {
    // ignore storage errors
  }
}

function inferMimeType(file: File): string {
  if (file.type && file.type.startsWith("video/")) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "mov") return "video/quicktime";
  if (ext === "webm") return "video/webm";
  if (ext === "mkv") return "video/x-matroska";
  return "video/mp4";
}

export interface StartUploadParams {
  file: File;
  durationSec?: number;
  title?: string;
  lens: ProjectLens;
  customPrompt?: string;
  /** Locked to the workspace the upload started in (empty string = Personal). */
  teamId?: string;
}

export interface ResumeUploadParams {
  projectId: string;
  file?: File;
  restart?: boolean;
  expectedFileName?: string | null;
  expectedFileSize?: number | null;
  expectedFileLastModified?: number | null;
  expectedPartSize?: number | null;
  rightsConfirmed?: boolean;
}

export interface ActiveUploadProgressSnapshot {
  projectId: string;
  percent: number;
  label: string;
}

interface UploadManagerContextValue {
  uploading: boolean;
  paused: boolean;
  uploadPercent: number;
  uploadBytesSent: number;
  uploadTotalBytes: number;
  uploadEtaLabel: string;
  uploadEtaState: UploadEtaState;
  uploadStatusText: string;
  uploadSession: ResumableUploadSession | null;
  activeProjectId: string | null;
  activeProjectTitle: string | null;
  /** Workspace ID locked when the upload began (does not change on workspace switch). */
  activeWorkspaceTeamId: string | null;
  selectedFile: File | null;
  setSelectedFile: (file: File | null) => void;
  persistedUploads: Record<string, PersistedUploadMeta>;
  errorMsg: string | null;
  setErrorMsg: (msg: string | null) => void;
  expiredResumePrompt: { projectId: string; file: File } | null;
  autoResumeProjectId: string | null;
  uploadQueuedNotice: string | null;
  setUploadQueuedNotice: (msg: string | null) => void;
  lastCompletedProjectId: string | null;
  /** Incremented whenever an upload initializes, progresses, pauses, completes, or cancels. */
  uploadVersion: number;
  activeProgressSnapshot: ActiveUploadProgressSnapshot | null;
  startUpload: (params: StartUploadParams) => Promise<void>;
  resumeUpload: (params: ResumeUploadParams) => Promise<boolean>;
  pauseUpload: () => void;
  cancelUpload: () => void;
  clearUploadState: () => void;
  clearPersistedForProject: (projectId: string) => void;
}

const UploadManagerContext = createContext<UploadManagerContextValue | null>(
  null,
);

export function useUploadManager(): UploadManagerContextValue {
  const ctx = useContext(UploadManagerContext);
  if (!ctx) {
    throw new Error(
      "useUploadManager must be used inside UploadManagerProvider",
    );
  }
  return ctx;
}

export function UploadManagerProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const [uploading, setUploading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadBytesSent, setUploadBytesSent] = useState(0);
  const [uploadTotalBytes, setUploadTotalBytes] = useState(0);
  const [uploadEtaLabel, setUploadEtaLabel] = useState("");
  const [uploadEtaState, setUploadEtaState] =
    useState<UploadEtaState>("calculating");
  const [uploadStatusText, setUploadStatusText] = useState("");
  const [uploadSession, setUploadSession] =
    useState<ResumableUploadSession | null>(null);
  const [activeProjectTitle, setActiveProjectTitle] = useState<string | null>(
    null,
  );
  const [activeWorkspaceTeamId, setActiveWorkspaceTeamId] = useState<
    string | null
  >(null);
  const [selectedFile, setSelectedFileState] = useState<File | null>(null);
  const [persistedUploads, setPersistedUploads] = useState<
    Record<string, PersistedUploadMeta>
  >({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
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
  const [lastCompletedProjectId, setLastCompletedProjectId] = useState<
    string | null
  >(null);
  const [uploadVersion, setUploadVersion] = useState(0);
  const [activeProgressSnapshot, setActiveProgressSnapshot] =
    useState<ActiveUploadProgressSnapshot | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const abortReasonRef = useRef<"pause" | "cancel" | null>(null);
  const uploadingRef = useRef(false);
  const uploadSessionRef = useRef<ResumableUploadSession | null>(null);
  const selectedFileRef = useRef<File | null>(null);

  uploadSessionRef.current = uploadSession;
  selectedFileRef.current = selectedFile;

  const bumpVersion = useCallback(() => {
    setUploadVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    setPersistedUploads(readPersistedUploadMetas());
  }, []);

  // Warn before closing/refreshing the tab AND mark active upload for Sign Out guard.
  // In-app navigation does NOT trigger this warning and does NOT pause the upload.
  useEffect(() => {
    if (!uploading) return;
    const releaseGuard = beginActiveUpload();
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue =
        "Your video is still uploading. Closing or refreshing this tab will pause the upload.";
      return e.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      releaseGuard();
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [uploading]);

  const setSelectedFile = useCallback((file: File | null) => {
    if (uploadingRef.current) return;
    if (!file) {
      setSelectedFileState(null);
      return;
    }
    const nextKey = makeUploadFileKey(file);
    if (!uploadSessionRef.current || uploadSessionRef.current.fileKey !== nextKey) {
      setUploadSession(null);
      setPaused(false);
      setUploadPercent(0);
      setUploadStatusText("");
      setActiveProgressSnapshot(null);
    }
    setErrorMsg(null);
    setSelectedFileState(file);
  }, []);

  const clearPersistedForProject = useCallback((projectId: string) => {
    clearStoredUploadProgress(projectId);
    clearPersistedUploadMeta(projectId);
    setPersistedUploads((prev) => {
      if (!(projectId in prev)) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  }, []);

  const clearUploadState = useCallback(() => {
    if (uploadingRef.current) return;
    setSelectedFileState(null);
    setUploadSession(null);
    setPaused(false);
    setActiveProjectTitle(null);
    setActiveWorkspaceTeamId(null);
    setUploadPercent(0);
    setUploadBytesSent(0);
    setUploadTotalBytes(0);
    setUploadEtaLabel("");
    setUploadEtaState("calculating");
    setUploadStatusText("");
    setErrorMsg(null);
    setExpiredResumePrompt(null);
    setAutoResumeProjectId(null);
    setActiveProgressSnapshot(null);
  }, []);

  const executeMultipartUpload = useCallback(
    async (
      fileToUpload: File,
      activeSession: ResumableUploadSession,
      projectTitleLabel: string,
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

      setPaused(false);
      setActiveProjectTitle(projectTitleLabel);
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
      setActiveProgressSnapshot({
        projectId: activeSession.projectId,
        percent: initialPct,
        label: "Calculating...",
      });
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

      const controller = new AbortController();
      abortControllerRef.current = controller;
      abortReasonRef.current = null;

      let latestPercent = initialPct;
      setAutoResumeProjectId(null);
      setUploadQueuedNotice(null);
      setLastCompletedProjectId(null);

      const runResult = await runMultipartUpload({
        file: fileToUpload,
        session: activeSession,
        signal: controller.signal,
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
          setActiveProgressSnapshot({
            projectId: activeSession.projectId,
            percent: Math.min(100, Math.max(0, Math.round(percent))),
            label: rowLabel,
          });
        },
        onSessionUpdate: (snapshot) => {
          setUploadSession(snapshot);
          persistSnapshot(snapshot, latestPercent, null);
        },
      });

      abortControllerRef.current = null;
      const finalSession: ResumableUploadSession = {
        ...runResult.session,
        completedParts: { ...runResult.session.completedParts },
        failedPartNumbers: [...runResult.failedPartNumbers],
      };

      if (runResult.aborted) {
        if (abortReasonRef.current === "cancel") {
          clearPersistedForProject(finalSession.projectId);
          setUploadSession(null);
          setSelectedFileState(null);
          setPaused(false);
          setActiveProjectTitle(null);
          setActiveWorkspaceTeamId(null);
          setUploadPercent(0);
          setUploadBytesSent(0);
          setUploadTotalBytes(0);
          setUploadEtaLabel("");
          setUploadStatusText("");
          setErrorMsg(null);
          setActiveProgressSnapshot(null);
          bumpVersion();
          return;
        }

        // User paused the upload: keep all completed parts in memory + localStorage.
        const pauseLabel = `Paused (${runResult.uploadedParts}/${runResult.totalParts} parts saved)`;
        setUploadSession(finalSession);
        setPaused(true);
        setUploadStatusText(pauseLabel);
        setUploadEtaLabel("Paused");
        persistSnapshot(finalSession, latestPercent, pauseLabel);
        writeStoredUploadProgress(
          finalSession.projectId,
          latestPercent,
          pauseLabel,
        );
        setActiveProgressSnapshot({
          projectId: finalSession.projectId,
          percent: latestPercent,
          label: "Paused",
        });
        bumpVersion();
        return;
      }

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
        setPaused(true);
        setUploadStatusText(
          runResult.pausedForOffline
            ? `Paused offline (${runResult.uploadedParts}/${runResult.totalParts} parts saved) — waiting for internet...`
            : `Paused (${runResult.uploadedParts}/${runResult.totalParts} parts saved)`,
        );
        if (
          runResult.pausedForOffline ||
          (typeof navigator !== "undefined" && !navigator.onLine)
        ) {
          setAutoResumeProjectId(finalSession.projectId);
        }
        setErrorMsg(
          runResult.pausedForOffline
            ? `${runResult.uploadedParts} of ${runResult.totalParts} parts saved. Internet connection dropped — upload will continue automatically when back online, or click Resume.`
            : `${runResult.uploadedParts} of ${runResult.totalParts} parts saved — ${failedSummary} (${friendlyReason}). Click Resume to continue from saved parts.`,
        );
        bumpVersion();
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
      clearPersistedForProject(runResult.session.projectId);
      setUploadSession(null);
      setSelectedFileState(null);
      setPaused(false);
      setActiveWorkspaceTeamId(null);
      setActiveProgressSnapshot(null);
      setLastCompletedProjectId(runResult.session.projectId);
      if (isSafelyQueued) {
        setUploadQueuedNotice(UPLOAD_COMPLETE_QUEUED_NOTICE);
      }
      bumpVersion();

      // Only auto-navigate to the new project if the user is still on Dashboard;
      // if they moved to another page (e.g. another project, Billing, Team), let
      // them stay where they are and show a link in the global bar!
      if (pathnameRef.current === "/dashboard") {
        router.push(
          isSafelyQueued
            ? `/projects/${runResult.session.projectId}?uploaded=1`
            : `/projects/${runResult.session.projectId}`,
        );
      }
    },
    [bumpVersion, clearPersistedForProject, router],
  );

  const startUpload = useCallback(
    async (params: StartUploadParams) => {
      if (uploadingRef.current) return;
      const { file, durationSec, title, lens, customPrompt, teamId } = params;
      setErrorMsg(null);
      setExpiredResumePrompt(null);
      setAutoResumeProjectId(null);
      setPaused(false);
      uploadingRef.current = true;
      setUploading(true);
      setSelectedFileState(file);

      const displayTitle =
        title?.trim() ||
        file.name.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ");

      try {
        const fileKey = makeUploadFileKey(file);
        let activeSession: ResumableUploadSession;

        if (
          uploadSessionRef.current &&
          uploadSessionRef.current.fileKey === fileKey
        ) {
          activeSession = {
            ...uploadSessionRef.current,
            parts: uploadSessionRef.current.parts.map((p) => ({ ...p })),
            completedParts: { ...uploadSessionRef.current.completedParts },
            failedPartNumbers: [],
          };
        } else {
          // Lock the workspace this upload starts in so switching workspaces
          // elsewhere in the app cannot change it mid-upload.
          const lockedTeamId = teamId?.trim() || null;
          setActiveWorkspaceTeamId(lockedTeamId);
          setActiveProjectTitle(displayTitle);
          setUploadPercent(0);
          setUploadBytesSent(0);
          setUploadTotalBytes(file.size);
          setUploadEtaState("calculating");
          setUploadEtaLabel("Calculating...");
          setUploadStatusText("Preparing upload...");

          const mimeType = inferMimeType(file);
          const initRes = await fetch("/api/uploads/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              filename: file.name,
              mimeType,
              sizeBytes: file.size,
              lastModified: file.lastModified,
              durationSec:
                durationSec && durationSec > 0 ? durationSec : undefined,
              title: title?.trim() || undefined,
              lens,
              customPrompt:
                lens === "custom_prompt" ? customPrompt : undefined,
              teamId: lockedTeamId || undefined,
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
          bumpVersion();
        }

        await executeMultipartUpload(file, activeSession, displayTitle);
      } catch (err) {
        setErrorMsg(
          formatUserFriendlyError(
            err instanceof Error ? err.message : "Upload failed",
            { context: "upload" },
          ),
        );
      } finally {
        uploadingRef.current = false;
        setUploading(false);
      }
    },
    [bumpVersion, executeMultipartUpload],
  );

  const resumeUpload = useCallback(
    async (params: ResumeUploadParams): Promise<boolean> => {
      if (uploadingRef.current) return false;
      const { projectId, restart = false } = params;
      let file = params.file;

      // Fast path: the exact file & session are still in memory (e.g. after Pause or transient error)
      if (
        !file &&
        !restart &&
        selectedFileRef.current &&
        uploadSessionRef.current &&
        uploadSessionRef.current.projectId === projectId
      ) {
        setErrorMsg(null);
        setExpiredResumePrompt(null);
        setAutoResumeProjectId(null);
        setPaused(false);
        uploadingRef.current = true;
        setUploading(true);
        try {
          const displayTitle =
            activeProjectTitle ||
            selectedFileRef.current.name
              .replace(/\.[^/.]+$/, "")
              .replace(/[_-]+/g, " ");
          await executeMultipartUpload(
            selectedFileRef.current,
            {
              ...uploadSessionRef.current,
              parts: uploadSessionRef.current.parts.map((p) => ({ ...p })),
              completedParts: { ...uploadSessionRef.current.completedParts },
              failedPartNumbers: [],
            },
            displayTitle,
          );
          return true;
        } catch (err) {
          setErrorMsg(
            formatUserFriendlyError(
              err instanceof Error ? err.message : "Upload resume failed",
              { context: "upload" },
            ),
          );
          return false;
        } finally {
          uploadingRef.current = false;
          setUploading(false);
        }
      }

      if (
        !file &&
        restart &&
        expiredResumePrompt &&
        expiredResumePrompt.projectId === projectId
      ) {
        file = expiredResumePrompt.file;
      }

      if (!file) {
        // Caller should open the file picker to let the user re-select the original file.
        return false;
      }

      const persisted = readPersistedUploadMetas()[projectId];
      if (!restart) {
        const match = validateResumeFileMatch(file, {
          fileName: params.expectedFileName ?? persisted?.fileName ?? null,
          fileSize: params.expectedFileSize ?? persisted?.fileSize ?? null,
          fileLastModified:
            params.expectedFileLastModified ??
            persisted?.fileLastModified ??
            null,
        });
        if (!match.ok) {
          setErrorMsg(match.reason);
          return false;
        }
      }

      setErrorMsg(null);
      setExpiredResumePrompt(null);
      setAutoResumeProjectId(null);
      setPaused(false);
      uploadingRef.current = true;
      setUploading(true);
      setSelectedFileState(file);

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
            partSize: params.expectedPartSize ?? persisted?.partSize ?? undefined,
            restart,
            rightsConfirmed: params.rightsConfirmed ?? true,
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
          setExpiredResumePrompt({ projectId, file });
          setErrorMsg(
            resumeData.error ||
              "The previous upload session has expired in storage. Start a fresh upload to continue.",
          );
          return false;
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
          highestPercent: restart
            ? 0
            : Math.max(resumeData.percent ?? 0, persisted?.percent ?? 0),
        };
        const displayTitle =
          activeProjectTitle ||
          file.name.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ");
        await executeMultipartUpload(file, resumedSession, displayTitle);
        return true;
      } catch (err) {
        setErrorMsg(
          formatUserFriendlyError(
            err instanceof Error ? err.message : "Failed to resume upload",
            { context: "upload" },
          ),
        );
        return false;
      } finally {
        uploadingRef.current = false;
        setUploading(false);
      }
    },
    [activeProjectTitle, executeMultipartUpload, expiredResumePrompt],
  );

  // Auto-resume when browser comes back online after an offline pause.
  useEffect(() => {
    if (!autoResumeProjectId || uploading) return;
    const handleOnline = () => {
      if (
        !uploadingRef.current &&
        selectedFileRef.current &&
        uploadSessionRef.current?.projectId === autoResumeProjectId
      ) {
        void resumeUpload({ projectId: autoResumeProjectId });
      }
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [autoResumeProjectId, resumeUpload, uploading]);

  const pauseUpload = useCallback(() => {
    if (!uploadingRef.current || !abortControllerRef.current) return;
    abortReasonRef.current = "pause";
    abortControllerRef.current.abort();
  }, []);

  const cancelUpload = useCallback(() => {
    if (uploadingRef.current && abortControllerRef.current) {
      abortReasonRef.current = "cancel";
      abortControllerRef.current.abort();
      return;
    }
    const projId = uploadSessionRef.current?.projectId;
    if (projId) {
      clearPersistedForProject(projId);
    }
    clearUploadState();
    bumpVersion();
  }, [bumpVersion, clearPersistedForProject, clearUploadState]);

  const activeProjectId = uploadSession?.projectId ?? null;

  return (
    <UploadManagerContext.Provider
      value={{
        uploading,
        paused,
        uploadPercent,
        uploadBytesSent,
        uploadTotalBytes,
        uploadEtaLabel,
        uploadEtaState,
        uploadStatusText,
        uploadSession,
        activeProjectId,
        activeProjectTitle,
        activeWorkspaceTeamId,
        selectedFile,
        setSelectedFile,
        persistedUploads,
        errorMsg,
        setErrorMsg,
        expiredResumePrompt,
        autoResumeProjectId,
        uploadQueuedNotice,
        setUploadQueuedNotice,
        lastCompletedProjectId,
        uploadVersion,
        activeProgressSnapshot,
        startUpload,
        resumeUpload,
        pauseUpload,
        cancelUpload,
        clearUploadState,
        clearPersistedForProject,
      }}
    >
      {children}
      <GlobalUploadBar />
    </UploadManagerContext.Provider>
  );
}

function GlobalUploadBar() {
  const pathname = usePathname();
  const {
    uploading,
    paused,
    uploadPercent,
    uploadEtaLabel,
    uploadStatusText,
    uploadSession,
    activeProjectTitle,
    lastCompletedProjectId,
    uploadQueuedNotice,
    setUploadQueuedNotice,
    pauseUpload,
    resumeUpload,
    cancelUpload,
  } = useUploadManager();

  const hasActiveOrPaused = uploading || (paused && Boolean(uploadSession));
  const showCompletedBanner =
    !hasActiveOrPaused &&
    Boolean(lastCompletedProjectId) &&
    Boolean(uploadQueuedNotice) &&
    pathname !== `/projects/${lastCompletedProjectId}`;

  if (!hasActiveOrPaused && !showCompletedBanner) {
    return null;
  }

  if (showCompletedBanner && lastCompletedProjectId) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-4 right-4 z-50 w-[min(360px,calc(100vw-2rem))] rounded-2xl border border-emerald-300/60 bg-[#111111] p-3.5 text-white shadow-2xl"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
              <Icon icon="solar:check-circle-bold" className="h-4 w-4 shrink-0" />
              <span>Upload complete</span>
            </p>
            {activeProjectTitle && (
              <p className="mt-0.5 truncate text-xs text-white/80">
                {activeProjectTitle}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss upload notification"
            onClick={() => setUploadQueuedNotice(null)}
            className="rounded-full p-1 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <Icon icon="solar:close-circle-linear" className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-2.5 flex items-center justify-end gap-2">
          <Link
            href={`/projects/${lastCompletedProjectId}`}
            onClick={() => setUploadQueuedNotice(null)}
            className="inline-flex items-center gap-1 rounded-full bg-[#f2503f] px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-[#d94130]"
          >
            <span>Open project</span>
            <Icon icon="solar:arrow-right-linear" className="h-3.5 w-3.5" />
          </Link>
        </div>
      </div>
    );
  }

  const pct = Math.min(100, Math.max(0, Math.round(uploadPercent)));
  const etaText = paused
    ? "Paused"
    : uploadEtaLabel || uploadStatusText || "Uploading...";

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 w-[min(380px,calc(100vw-2rem))] rounded-2xl border border-white/15 bg-[#111111]/95 p-3.5 text-white shadow-2xl backdrop-blur-md"
    >
      <div className="flex items-center justify-between gap-2">
        <Link
          href="/dashboard"
          className="group flex min-w-0 flex-1 items-center gap-2 text-left"
          title="Return to upload on Dashboard"
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              paused ? "bg-amber-400" : "animate-pulse bg-[#f2503f]"
            }`}
          />
          <span className="truncate text-xs font-semibold text-white group-hover:underline">
            {activeProjectTitle || "Uploading video"}
          </span>
        </Link>
        <span className="font-mono-tech shrink-0 text-xs font-bold text-[#f2503f]">
          {pct}%
        </span>
      </div>

      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/15">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            paused ? "bg-amber-400" : "bg-[#f2503f]"
          }`}
          style={{ width: `${Math.max(2, pct)}%` }}
        />
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="truncate text-[11px] text-white/75">{etaText}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {uploading ? (
            <button
              type="button"
              onClick={pauseUpload}
              className="inline-flex items-center gap-1 rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-white/20"
            >
              <Icon icon="solar:pause-linear" className="h-3 w-3" />
              <span>Pause</span>
            </button>
          ) : uploadSession ? (
            <button
              type="button"
              onClick={() =>
                void resumeUpload({ projectId: uploadSession.projectId })
              }
              className="inline-flex items-center gap-1 rounded-full bg-[#f2503f] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-[#d94130]"
            >
              <Icon icon="solar:play-linear" className="h-3 w-3" />
              <span>Resume</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              const ok = window.confirm(
                "Cancel this upload? Any uncompleted upload progress in this tab will be cleared.",
              );
              if (ok) cancelUpload();
            }}
            className="inline-flex items-center gap-1 rounded-full border border-white/15 px-2.5 py-1 text-[11px] font-medium text-white/75 transition hover:border-red-400/50 hover:bg-red-500/20 hover:text-red-200"
          >
            <span>Cancel</span>
          </button>
        </div>
      </div>
    </div>
  );
}
