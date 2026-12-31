import { NextResponse } from "next/server";
import {
  bumpClipFieldVersions,
  canUseAspectRatio,
  canUseExportResolution,
  CAPTION_PRESETS,
  checkClipFieldVersionConflict,
  CLIP_CONFLICT_MESSAGE,
  type ClipEditData,
  type ClipSegment,
  clipUpdateSchema,
  computeClipExportSignature,
  extractClipOwnText,
  getClipPatchDomains,
  getClipTitleCandidates,
  getPlanConfig,
  getTitleForStyle,
  hasPlanFeature,
  isClipTitleProtectedFromAutoOverwrite,
  isSplitScreenPlanFresh,
  type LayoutMode,
  normalizeClipEditData,
  normalizeClipSegments,
  normalizeCutTransitions,
  updateClipRangeMs,
  validateManualClipTitle,
  type WordToken,
} from "@clipstack/shared";
import { getJsonFromS3 } from "@clipstack/shared/storage";
import { requireAuthenticatedUser } from "@/lib/auth";
import {
  didClipBoundariesChange,
  regenerateClipTitlesFromText,
  shouldRegenerateClipTitle,
} from "@/lib/clip-titles";
import { COLLECTIONS, db } from "@/lib/db";
import { addMediaFastJob } from "@/lib/redis";
import { syncWebProjectEditTimeline } from "@/lib/timeline-sync";
import {
  buildRemovedTeamResponseIfNeeded,
  requireProjectRole,
  resolveProjectAccess,
} from "@/lib/workspace";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const body = (await request.json()) as unknown;
    const parsed = clipUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid clip update payload", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const clipSnap = await db.collection(COLLECTIONS.clips).doc(id).get();
    if (!clipSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const cData = clipSnap.data() as Record<string, unknown>;
    const projectId = String(cData.project_id ?? "");
    const projSnap = await db.collection(COLLECTIONS.projects).doc(projectId).get();
    if (!projSnap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const current = {
      id: clipSnap.id,
      project_id: projectId,
      title: String(cData.title ?? ""),
      start_sec: String(cData.start_sec ?? "0"),
      end_sec: String(cData.end_sec ?? "0"),
      segments: (Array.isArray(cData.segments) ? cData.segments : null) as ClipSegment[] | null,
      layout_mode: (cData.layout_mode as LayoutMode) || "crop_9_16",
      crop_config: (cData.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ?? null,
      caption_preset: String(cData.caption_preset ?? "karaoke_lime"),
      edit_data: (cData.edit_data as Partial<ClipEditData> | null) ?? null,
      project_duration_sec:
        projSnap.data()?.duration_sec !== null &&
        projSnap.data()?.duration_sec !== undefined
          ? String(projSnap.data()!.duration_sec)
          : null,
    };

    const access = await resolveProjectAccess(auth.user.id, current.project_id);
    if (!access) {
      const removedRes = await buildRemovedTeamResponseIfNeeded(
        auth.user.id,
        current.project_id,
      );
      if (removedRes) return removedRes;
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    const updates = parsed.data;
    const plan = access.effectivePlanTier;
    const planLabel = getPlanConfig(plan).label;

    if (
      updates.aspect_ratio !== undefined &&
      !canUseAspectRatio(plan, updates.aspect_ratio)
    ) {
      return NextResponse.json(
        {
          error: `Aspect ratio ${updates.aspect_ratio} requires Starter or Pro plan (current: ${planLabel}).`,
        },
        { status: 403 },
      );
    }

    if (
      updates.resolution !== undefined &&
      !canUseExportResolution(plan, updates.resolution)
    ) {
      return NextResponse.json(
        {
          error: `Resolution ${updates.resolution.toUpperCase()} is not available on the ${planLabel} plan.`,
        },
        { status: 403 },
      );
    }

    if (
      updates.moving_subject_track === true &&
      !hasPlanFeature(plan, "moving_subject_tracking")
    ) {
      return NextResponse.json(
        {
          error: "Moving-subject tracking is available on the Pro plan only.",
        },
        { status: 403 },
      );
    }

    const nextStyleId = updates.style_id ?? updates.caption_preset;
    if (
      nextStyleId !== undefined &&
      !(nextStyleId in CAPTION_PRESETS) &&
      !hasPlanFeature(plan, "brand_kits")
    ) {
      return NextResponse.json(
        {
          error: "Custom Brand Kit caption styles require Starter or Pro plan.",
        },
        { status: 403 },
      );
    }

    const currentStartSec = Number.parseFloat(current.start_sec);
    const currentEndSec = Number.parseFloat(current.end_sec);
    const currentSegments = normalizeClipSegments(
      currentStartSec,
      currentEndSec,
      current.segments,
    );

    let nextEditData = normalizeClipEditData({
      raw: current.edit_data,
      startSec: currentStartSec,
      endSec: currentEndSec,
      segments: currentSegments,
      layoutMode: current.layout_mode,
      xOffsetRatio: current.crop_config?.xOffsetRatio,
      autoTrack: current.crop_config?.autoTrack,
      captionPreset: current.caption_preset,
    });

    let nextSegments = [...currentSegments];
    let nextStartSec = currentStartSec;
    let nextEndSec = currentEndSec;
    const maxDurationSec =
      current.project_duration_sec !== null
        ? Number.parseFloat(current.project_duration_sec)
        : null;
    const hasMaxDuration =
      maxDurationSec !== null && Number.isFinite(maxDurationSec) && maxDurationSec > 0;

    if (updates.reset_boundaries) {
      const origSegs =
        nextEditData.original_segments && nextEditData.original_segments.length > 0
          ? nextEditData.original_segments
          : nextEditData.segments;
      nextSegments = origSegs.map((s) => ({
        start_sec: Number((s.start_ms / 1000).toFixed(3)),
        end_sec: Number((s.end_ms / 1000).toFixed(3)),
      }));
      nextStartSec = Math.min(...nextSegments.map((s) => s.start_sec));
      nextEndSec = Math.max(...nextSegments.map((s) => s.end_sec));
      nextEditData = {
        ...nextEditData,
        source_range: {
          start_ms: Math.round(nextStartSec * 1000),
          end_ms: Math.round(nextEndSec * 1000),
        },
        segments: origSegs.map((s) => ({ ...s })),
      };
    } else if (updates.segments !== undefined) {
      nextSegments = updates.segments.map((s, idx) => {
        const prev = currentSegments[idx];
        const startChanged =
          !prev || Math.abs(s.start_sec - prev.start_sec) > 0.002;
        const endChanged = !prev || Math.abs(s.end_sec - prev.end_sec) > 0.002;
        const manualStart =
          s.manual_start === true || prev?.manual_start === true || startChanged;
        const manualEnd =
          s.manual_end === true || prev?.manual_end === true || endChanged;
        return {
          ...s,
          ...(manualStart ? { manual_start: true } : {}),
          ...(manualEnd ? { manual_end: true } : {}),
        };
      });
      nextStartSec =
        updates.start_sec ?? Math.min(...nextSegments.map((s) => s.start_sec));
      nextEndSec =
        updates.end_sec ?? Math.max(...nextSegments.map((s) => s.end_sec));
      nextEditData = {
        ...nextEditData,
        source_range: {
          start_ms: Math.round(nextStartSec * 1000),
          end_ms: Math.round(nextEndSec * 1000),
        },
        segments: nextSegments.map((s) => ({
          start_ms: Math.round(s.start_sec * 1000),
          end_ms: Math.round(s.end_sec * 1000),
          ...(typeof s.start_word_idx === "number"
            ? { start_word_idx: s.start_word_idx }
            : {}),
          ...(typeof s.end_word_idx === "number"
            ? { end_word_idx: s.end_word_idx }
            : {}),
          ...(s.manual_start === true ? { manual_start: true } : {}),
          ...(s.manual_end === true ? { manual_end: true } : {}),
        })),
      };
    } else if (
      updates.start_ms !== undefined ||
      updates.end_ms !== undefined
    ) {
      const targetIdx = Math.min(
        Math.max(0, updates.segment_index ?? 0),
        nextEditData.segments.length - 1,
      );
      const targetSegMs = nextEditData.segments[targetIdx] ?? {
        start_ms: Math.round(currentStartSec * 1000),
        end_ms: Math.round(currentEndSec * 1000),
      };
      const startMs = updates.start_ms ?? targetSegMs.start_ms;
      const endMs = updates.end_ms ?? targetSegMs.end_ms;
      if (endMs <= startMs) {
        return NextResponse.json(
          { error: "end_ms must be greater than start_ms" },
          { status: 400 },
        );
      }
      nextEditData = updateClipRangeMs(nextEditData, startMs, endMs, targetIdx, {
        manual_start:
          targetSegMs.manual_start === true || updates.start_ms !== undefined,
        manual_end:
          targetSegMs.manual_end === true || updates.end_ms !== undefined,
      });
      nextSegments = nextEditData.segments.map((s) => ({
        start_sec: Number((s.start_ms / 1000).toFixed(3)),
        end_sec: Number((s.end_ms / 1000).toFixed(3)),
        ...(s.manual_start === true ? { manual_start: true } : {}),
        ...(s.manual_end === true ? { manual_end: true } : {}),
      }));
      nextStartSec = Number((nextEditData.source_range.start_ms / 1000).toFixed(3));
      nextEndSec = Number((nextEditData.source_range.end_ms / 1000).toFixed(3));
    } else if (
      updates.start_sec !== undefined ||
      updates.end_sec !== undefined
    ) {
      const s = updates.start_sec ?? currentStartSec;
      const e = updates.end_sec ?? currentEndSec;
      if (e <= s) {
        return NextResponse.json(
          { error: "end_sec must be greater than start_sec" },
          { status: 400 },
        );
      }
      const prevSeg0 = currentSegments[0];
      const manualStart =
        prevSeg0?.manual_start === true || updates.start_sec !== undefined;
      const manualEnd =
        prevSeg0?.manual_end === true || updates.end_sec !== undefined;
      nextStartSec = s;
      nextEndSec = e;
      nextSegments = [
        {
          start_sec: s,
          end_sec: e,
          ...(manualStart ? { manual_start: true } : {}),
          ...(manualEnd ? { manual_end: true } : {}),
        },
      ];
      nextEditData = updateClipRangeMs(
        nextEditData,
        Math.round(s * 1000),
        Math.round(e * 1000),
        0,
        { manual_start: manualStart, manual_end: manualEnd },
      );
    }

    // Validate all segments are within [0, sourceDurationSec] and start < end
    for (const seg of nextSegments) {
      if (
        !Number.isFinite(seg.start_sec) ||
        !Number.isFinite(seg.end_sec) ||
        seg.start_sec < 0 ||
        seg.end_sec <= seg.start_sec
      ) {
        return NextResponse.json(
          { error: "Clip boundaries must have start < end and start >= 0." },
          { status: 400 },
        );
      }
      if (hasMaxDuration && seg.end_sec > maxDurationSec! + 0.25) {
        return NextResponse.json(
          {
            error: `Clip end (${seg.end_sec.toFixed(2)}s) exceeds source video duration (${maxDurationSec!.toFixed(2)}s).`,
          },
          { status: 400 },
        );
      }
    }

    const nextLayoutMode = updates.layout_mode ?? current.layout_mode;
    const nextAspect = updates.aspect_ratio ?? nextEditData.output.aspect;
    const nextResolution = updates.resolution ?? nextEditData.output.resolution;

    const mergedCrops = { ...nextEditData.reframe.crops };
    if (updates.crop_by_aspect) {
      for (const ar of ["9:16", "1:1", "16:9"] as const) {
        const box = updates.crop_by_aspect[ar];
        if (box) {
          mergedCrops[ar] = {
            x: box.x,
            y: box.y,
            ...(box.scale !== undefined ? { scale: box.scale } : {}),
          };
        }
      }
    }
    if (updates.crop_config?.xOffsetRatio !== undefined) {
      mergedCrops[nextAspect] = {
        ...mergedCrops[nextAspect],
        x: updates.crop_config.xOffsetRatio,
      };
    }

    const nextAutoTrack =
      updates.crop_config?.autoTrack ?? nextEditData.reframe.auto_track;
    const nextMovingTrack =
      updates.moving_subject_track ?? nextEditData.reframe.moving_subject_track;

    const nextCropConfig = {
      xOffsetRatio: mergedCrops[nextAspect].x,
      autoTrack: nextMovingTrack ? false : nextAutoTrack,
    };

    const nextCaptionPreset = nextStyleId ?? current.caption_preset;

    nextEditData = {
      ...nextEditData,
      output: {
        aspect: nextAspect,
        ...(nextResolution ? { resolution: nextResolution } : {}),
        layout_mode: nextLayoutMode,
      },
      reframe: {
        ...nextEditData.reframe,
        crops: mergedCrops,
        auto_track: nextMovingTrack ? false : nextAutoTrack,
        moving_subject_track: nextMovingTrack,
      },
      captions: {
        style_id: nextCaptionPreset,
      },
      transitions: normalizeCutTransitions(
        updates.transitions ?? nextEditData.transitions,
        nextSegments.length,
      ),
    };

    let nextTitle = current.title;
    let autoRegeneratedTitle = false;

    if (updates.restore_ai_title === true) {
      const candidates = getClipTitleCandidates(nextEditData.title_options);
      if (candidates.length === 0 || !nextEditData.title_options) {
        return NextResponse.json(
          {
            error:
              "No AI title suggestions are available yet. Regenerate suggestions first.",
          },
          { status: 400 },
        );
      }
      const targetStyle =
        updates.title_option_style ?? nextEditData.title_options.selected_style;
      const restored = getTitleForStyle(nextEditData.title_options, targetStyle);
      if (!restored) {
        return NextResponse.json(
          { error: "Selected AI title option is unavailable." },
          { status: 400 },
        );
      }
      nextTitle = restored;
      nextEditData = {
        ...nextEditData,
        title_options: {
          ...nextEditData.title_options,
          selected_style: targetStyle,
        },
        title_edited: false,
        title_source: "ai_default",
      };
    } else if (updates.regenerate_title_options === true) {
      const transcriptSnap = await db
        .collection(COLLECTIONS.transcripts)
        .doc(current.project_id)
        .get();
      const wordsKey = transcriptSnap.exists
        ? (transcriptSnap.data()?.words_r2_key as string | undefined)
        : undefined;
      const blob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey).catch(
        () => null,
      );
      const words = Array.isArray(blob?.words) ? blob.words : [];
      const clipOwnText = extractClipOwnText(words, nextSegments);
      if (!clipOwnText) {
        return NextResponse.json(
          {
            error:
              "Transcript text for this clip is unavailable for title generation.",
          },
          { status: 400 },
        );
      }
      const regen = await regenerateClipTitlesFromText(clipOwnText);
      if (!regen) {
        return NextResponse.json(
          {
            error:
              "Could not generate new AI title suggestions right now. Please try again.",
          },
          { status: 503 },
        );
      }
      const isManual =
        Boolean(nextEditData.title_edited) ||
        nextEditData.title_source === "manual";
      if (isManual) {
        // Refresh alternatives ONLY; preserve the user's saved manual title.
        nextEditData = {
          ...nextEditData,
          title_options: regen.options,
          title_edited: true,
          title_source: "manual",
        };
      } else {
        nextTitle = regen.title;
        nextEditData = {
          ...nextEditData,
          title_options: regen.options,
          title_edited: false,
          title_source: "ai_default",
        };
      }
    } else if (updates.title_option_style && nextEditData.title_options) {
      const optionTitle =
        getTitleForStyle(nextEditData.title_options, updates.title_option_style) ??
        updates.title;
      if (!optionTitle) {
        return NextResponse.json(
          { error: "Selected AI title option is unavailable." },
          { status: 400 },
        );
      }
      // Deliberate user selection of an AI alternative: protect from background overwrites
      // without marking it as a manually typed title.
      nextTitle = optionTitle;
      nextEditData = {
        ...nextEditData,
        title_options: {
          ...nextEditData.title_options,
          selected_style: updates.title_option_style,
        },
        title_edited: false,
        title_source: "ai_selected",
      };
    } else if (updates.title !== undefined) {
      const validated = validateManualClipTitle(updates.title);
      if (!validated.ok) {
        return NextResponse.json({ error: validated.error }, { status: 400 });
      }
      // User manually typed a custom title; lock it so automatic operations never overwrite it.
      nextTitle = validated.title;
      nextEditData = {
        ...nextEditData,
        title_edited: true,
        title_source: "manual",
      };
    } else {
      const boundariesChanged = didClipBoundariesChange({
        prevStartSec: currentStartSec,
        prevEndSec: currentEndSec,
        prevSegments: currentSegments,
        nextStartSec,
        nextEndSec,
        nextSegments,
      });
      if (
        shouldRegenerateClipTitle({
          boundariesChanged,
          titleEdited: Boolean(nextEditData.title_edited),
          titleSource: nextEditData.title_source,
          explicitTitleProvided: false,
        })
      ) {
        const transcriptSnap = await db
          .collection(COLLECTIONS.transcripts)
          .doc(current.project_id)
          .get();
        const wordsKey = transcriptSnap.exists
          ? (transcriptSnap.data()?.words_r2_key as string | undefined)
          : undefined;
        const blob = await getJsonFromS3<{ words?: WordToken[] }>(wordsKey).catch(
          () => null,
        );
        const words = Array.isArray(blob?.words) ? blob.words : [];
        const clipOwnText = extractClipOwnText(words, nextSegments);
        if (clipOwnText) {
          const regen = await regenerateClipTitlesFromText(clipOwnText);
          if (regen) {
            nextTitle = regen.title;
            nextEditData = {
              ...nextEditData,
              title_options: regen.options,
              title_edited: false,
              title_source: "ai_default",
            };
            autoRegeneratedTitle = true;
          }
        }
      }
    }

    const hasExportedFile = Boolean(cData.output_r2_key);
    const prevEditData = normalizeClipEditData({
      raw: current.edit_data,
      startSec: currentStartSec,
      endSec: currentEndSec,
      segments: currentSegments,
      layoutMode: current.layout_mode,
      xOffsetRatio: current.crop_config?.xOffsetRatio,
      autoTrack: current.crop_config?.autoTrack,
      captionPreset: current.caption_preset,
    });
    const prevAspect = prevEditData.output.aspect;
    const prevExportSig = computeClipExportSignature({
      segments: currentSegments,
      layout_mode: current.layout_mode,
      aspect: prevAspect,
      resolution: prevEditData.output.resolution,
      crop: prevEditData.reframe.crops[prevAspect] ?? {
        x: current.crop_config?.xOffsetRatio ?? 0.5,
        y: 0.5,
      },
      auto_track: prevEditData.reframe.auto_track,
      moving_subject_track: prevEditData.reframe.moving_subject_track,
      style_id: prevEditData.captions.style_id || current.caption_preset,
      transitions: prevEditData.transitions,
    });
    const nextExportSig = computeClipExportSignature({
      segments: nextSegments,
      layout_mode: nextLayoutMode,
      aspect: nextAspect,
      resolution: nextResolution,
      crop: mergedCrops[nextAspect] ?? { x: nextCropConfig.xOffsetRatio, y: 0.5 },
      auto_track: nextCropConfig.autoTrack,
      moving_subject_track: nextMovingTrack,
      style_id: nextCaptionPreset,
      transitions: nextEditData.transitions,
    });
    const nextEditedSinceExport =
      hasExportedFile &&
      (cData.edited_since_export === true || prevExportSig !== nextExportSig);

    const touchedDomains = getClipPatchDomains(updates);
    const touchedSet = new Set(touchedDomains);

    const clipRef = db.collection(COLLECTIONS.clips).doc(id);
    const txOutcome = await db.runTransaction(async (tx) => {
      const latestSnap = await tx.get(clipRef);
      if (!latestSnap.exists) {
        return { kind: "not_found" as const };
      }
      const latestData = latestSnap.data() as Record<string, unknown>;
      const serverVersions =
        latestData.field_versions && typeof latestData.field_versions === "object"
          ? (latestData.field_versions as Record<string, number>)
          : {};

      const conflictCheck = checkClipFieldVersionConflict(
        serverVersions,
        updates.expected_field_versions,
        touchedDomains,
      );
      if (conflictCheck.conflict) {
        return {
          kind: "conflict" as const,
          conflictingFields: conflictCheck.conflictingFields,
          latestClip: { id: latestSnap.id, ...latestData },
        };
      }

      // Merge ONLY the touched domains onto the latest server state inside the transaction
      // so concurrent edits to different fields never overwrite each other.
      const latestStartSec = Number(latestData.start_sec ?? currentStartSec);
      const latestEndSec = Number(latestData.end_sec ?? currentEndSec);
      const latestSegments = normalizeClipSegments(
        latestStartSec,
        latestEndSec,
        Array.isArray(latestData.segments)
          ? (latestData.segments as ClipSegment[])
          : null,
      );
      const latestLayoutMode =
        (latestData.layout_mode as LayoutMode) || "crop_9_16";
      const latestCropConfig =
        (latestData.crop_config as { xOffsetRatio?: number; autoTrack?: boolean } | null) ??
        { xOffsetRatio: 0.5, autoTrack: true };
      const latestCaptionPreset = String(
        latestData.caption_preset ?? "karaoke_lime",
      );
      const latestEditData = normalizeClipEditData({
        raw: (latestData.edit_data as Partial<ClipEditData> | null) ?? null,
        startSec: latestStartSec,
        endSec: latestEndSec,
        segments: latestSegments,
        layoutMode: latestLayoutMode,
        xOffsetRatio: latestCropConfig.xOffsetRatio,
        autoTrack: latestCropConfig.autoTrack,
        captionPreset: latestCaptionPreset,
      });

      const latestTitleVersion =
        typeof serverVersions.title === "number" ? serverVersions.title : 0;
      const initialTitleVersion =
        cData.field_versions &&
        typeof (cData.field_versions as Record<string, unknown>).title === "number"
          ? Number((cData.field_versions as Record<string, unknown>).title)
          : 0;
      const canApplyAutoRegenTitle =
        autoRegeneratedTitle &&
        !touchedSet.has("title") &&
        latestTitleVersion === initialTitleVersion &&
        !isClipTitleProtectedFromAutoOverwrite({
          titleEdited: latestEditData.title_edited,
          titleSource: latestEditData.title_source,
        });

      const applyTitleChange = touchedSet.has("title") || canApplyAutoRegenTitle;

      // If regenerate_title_options ran on a clip whose title was edited concurrently,
      // preserve the latest manual title while still saving the refreshed options.
      const latestIsManual =
        Boolean(latestEditData.title_edited) ||
        latestEditData.title_source === "manual";
      const preserveLatestTitleOnRegen =
        updates.regenerate_title_options === true && latestIsManual;

      const mergedTitle =
        applyTitleChange && !preserveLatestTitleOnRegen
          ? nextTitle
          : String(latestData.title ?? nextTitle);
      const mergedStartSec = touchedSet.has("segments")
        ? nextStartSec
        : latestStartSec;
      const mergedEndSec = touchedSet.has("segments")
        ? nextEndSec
        : latestEndSec;
      const mergedSegments = touchedSet.has("segments")
        ? nextSegments
        : latestSegments;
      const mergedLayoutMode = touchedSet.has("layout")
        ? nextLayoutMode
        : latestLayoutMode;
      const mergedCropConfigFinal = touchedSet.has("layout")
        ? nextCropConfig
        : latestCropConfig;
      const mergedCaptionPreset = touchedSet.has("captions")
        ? nextCaptionPreset
        : latestCaptionPreset;

      const mergedEditData: ClipEditData = {
        ...latestEditData,
        ...(applyTitleChange
          ? {
              title_options: nextEditData.title_options,
              title_edited: preserveLatestTitleOnRegen
                ? true
                : nextEditData.title_edited,
              title_source: preserveLatestTitleOnRegen
                ? "manual"
                : nextEditData.title_source,
            }
          : {}),
        ...(touchedSet.has("segments")
          ? {
              source_range: nextEditData.source_range,
              segments: nextEditData.segments,
              transitions: nextEditData.transitions,
            }
          : {}),
        output: {
          ...latestEditData.output,
          ...(touchedSet.has("layout")
            ? {
                layout_mode: nextEditData.output.layout_mode,
                aspect: nextEditData.output.aspect,
                resolution: nextEditData.output.resolution,
              }
            : {}),
        },
        reframe: {
          ...latestEditData.reframe,
          ...(touchedSet.has("layout")
            ? {
                crops: nextEditData.reframe.crops,
                auto_track: nextEditData.reframe.auto_track,
                moving_subject_track: nextEditData.reframe.moving_subject_track,
              }
            : {}),
        },
        captions: {
          ...latestEditData.captions,
          ...(touchedSet.has("captions")
            ? { style_id: nextEditData.captions.style_id }
            : {}),
        },
      };

      const nextFieldVersions = bumpClipFieldVersions(
        serverVersions,
        touchedDomains,
      );

      const txPatch: Record<string, unknown> = {
        field_versions: nextFieldVersions,
        edit_data: mergedEditData,
        ...(hasExportedFile
          ? {
              edited_since_export:
                latestData.edited_since_export === true || nextEditedSinceExport,
            }
          : {}),
      };
      if (applyTitleChange && !preserveLatestTitleOnRegen) {
        txPatch.title = mergedTitle;
      }
      if (touchedSet.has("segments")) {
        txPatch.start_sec = mergedStartSec;
        txPatch.end_sec = mergedEndSec;
        txPatch.segments = mergedSegments;
      }
      if (touchedSet.has("layout")) {
        txPatch.layout_mode = mergedLayoutMode;
        txPatch.crop_config = mergedCropConfigFinal;
      }
      if (touchedSet.has("captions")) {
        txPatch.caption_preset = mergedCaptionPreset;
      }

      tx.update(clipRef, txPatch);
      return {
        kind: "ok" as const,
        clip: {
          id: latestSnap.id,
          ...latestData,
          ...txPatch,
        },
      };
    });

    if (txOutcome.kind === "not_found") {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    if (txOutcome.kind === "conflict") {
      return NextResponse.json(
        {
          code: "CLIP_CONFLICT",
          error: CLIP_CONFLICT_MESSAGE,
          conflicting_fields: txOutcome.conflictingFields,
          clip: txOutcome.latestClip,
        },
        { status: 409 },
      );
    }

    const clip: Record<string, unknown> = txOutcome.clip;

    await syncWebProjectEditTimeline(current.project_id);

    let splitScreenPlanQueued = false;
    if (
      nextLayoutMode === "split_screen" &&
      process.env.DISABLE_SMART_SPLIT_SCREEN !== "true" &&
      !isSplitScreenPlanFresh(
        nextEditData.reframe.split_screen_plan,
        nextAspect,
        nextSegments,
      )
    ) {
      try {
        await addMediaFastJob(
          "compute_split_screen",
          {
            projectId: current.project_id,
            clipId: id,
            aspectRatio: nextAspect,
          },
          { attempts: 1 },
        );
        splitScreenPlanQueued = true;
      } catch (queueErr) {
        console.warn(
          `[PATCH /api/clips/${id}] Could not enqueue compute_split_screen:`,
          queueErr instanceof Error ? queueErr.message : String(queueErr),
        );
      }
    }

    const startSec = Number(clip.start_sec);
    const endSec = Number(clip.end_sec);
    return NextResponse.json({
      clip: {
        ...clip,
        start_sec: startSec,
        end_sec: endSec,
        segments: normalizeClipSegments(
          startSec,
          endSec,
          clip.segments as ClipSegment[] | null,
        ),
      },
      ...(splitScreenPlanQueued ? { split_screen_plan_queued: true } : {}),
    });
  } catch (err) {
    console.error("[PATCH /api/clips/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update clip" },
      { status: 500 },
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const { id } = await context.params;
    const clipRef = db.collection(COLLECTIONS.clips).doc(id);
    const snap = await clipRef.get();
    if (!snap.exists) {
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const projectId = String(snap.data()?.project_id ?? "");

    const access = await resolveProjectAccess(auth.user.id, projectId);
    if (!access) {
      const removedRes = await buildRemovedTeamResponseIfNeeded(
        auth.user.id,
        projectId,
      );
      if (removedRes) return removedRes;
      return NextResponse.json({ error: "Clip not found" }, { status: 404 });
    }
    const roleErr = requireProjectRole(access.role, ["owner", "editor"]);
    if (roleErr) return roleErr;

    await clipRef.delete();
    await syncWebProjectEditTimeline(projectId);

    return NextResponse.json({ deletedId: id });
  } catch (err) {
    console.error("[DELETE /api/clips/[id]]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to delete clip" },
      { status: 500 },
    );
  }
}
