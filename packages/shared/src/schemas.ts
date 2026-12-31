import { z } from "zod";
import { CLIP_HOOK_STYLES, CLIP_TITLE_MAX_CHARS } from "./clip-titles.js";
import { RIGHTS_CONFIRMATION_VERSION } from "./imports.js";
import { ALLOWED_VIDEO_MIME_TYPES } from "./types.js";

const hexColorRegex = /^#[0-9a-fA-F]{6}$/;

export const wordTokenSchema = z.object({
  w: z.string(),
  s: z.number().nonnegative(),
  e: z.number().nonnegative(),
  startMs: z.number().int().nonnegative().optional(),
  endMs: z.number().int().nonnegative().optional(),
  speakerId: z.string().trim().max(64).optional(),
  confidence: z.number().min(0).max(1).optional(),
  granularity: z.enum(["word", "segment"]).optional(),
  hidden: z.boolean().optional(),
});

export const transcriptEditOpSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("merge"),
    startIdx: z.number().int().nonnegative(),
    endIdx: z.number().int().nonnegative(),
    mergedStartSec: z.number().nonnegative(),
    mergedEndSec: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("split"),
    idx: z.number().int().nonnegative(),
    addedCount: z.number().int().positive(),
  }),
]);

export const transcriptUpdateSchema = z.object({
  words: z.array(wordTokenSchema).min(1).max(100000),
  expected_updated_at: z.string().trim().min(1).optional().nullable(),
  edit_op: transcriptEditOpSchema.optional(),
});

export const brandCaptionStyleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(64),
  fontName: z.string().trim().min(1).max(64).default("Inter"),
  fontSize: z.number().int().min(28).max(120).default(64),
  primaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#C8F542"),
  secondaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#FFFFFF"),
  outlineHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#000000"),
  borderStyle: z.union([z.literal(1), z.literal(3)]).default(1),
});

export const brandKitSchema = z.object({
  fontName: z.string().trim().min(1).max(64).default("Inter"),
  fontSize: z.number().int().min(28).max(120).default(64),
  primaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#C8F542"),
  secondaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#FFFFFF"),
  outlineHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").default("#000000"),
  marginV: z.number().int().min(80).max(900).default(340),
  wordsPerLine: z.number().int().min(1).max(10).default(4),
  voiceSamples: z.array(z.string().max(4000)).max(3).default([]),
  logoR2Key: z.string().max(500).nullable().optional(),
  logoPosition: z
    .enum(["top_left", "top_right", "bottom_left", "bottom_right"])
    .optional(),
  logoScale: z.number().min(0.05).max(0.35).optional(),
  logoOpacity: z.number().min(0.1).max(1).optional(),
  customStyles: z.array(brandCaptionStyleSchema).max(12).optional(),
});

/**
 * Partial update schema for PATCH /api/brand-kit.
 * Fields use `.optional()` WITHOUT `.default()` so omitted fields are never
 * filled with defaults or wiped out when merged into existing settings.
 */
export const brandKitPatchSchema = z.object({
  fontName: z.string().trim().min(1).max(64).optional(),
  fontSize: z.number().int().min(28).max(120).optional(),
  primaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").optional(),
  secondaryHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").optional(),
  outlineHex: z.string().regex(hexColorRegex, "Must be a 6-digit hex color").optional(),
  marginV: z.number().int().min(80).max(900).optional(),
  wordsPerLine: z.number().int().min(1).max(10).optional(),
  voiceSamples: z.array(z.string().max(4000)).max(3).optional(),
  logoR2Key: z.string().max(500).nullable().optional(),
  logoPosition: z
    .enum(["top_left", "top_right", "bottom_left", "bottom_right"])
    .optional(),
  logoScale: z.number().min(0.05).max(0.35).optional(),
  logoOpacity: z.number().min(0.1).max(1).optional(),
  customStyles: z.array(brandCaptionStyleSchema).max(12).optional(),
});

export type BrandKitPatch = z.infer<typeof brandKitPatchSchema>;

/**
 * Merges a partial Brand Kit update into the existing stored record without
 * overwriting omitted fields (such as voiceSamples or future/custom fields).
 */
export function mergeBrandKitUpdate(
  existingRaw: Record<string, unknown> | null | undefined,
  patch: BrandKitPatch,
): Record<string, unknown> {
  const existing: Record<string, unknown> =
    existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
      ? { ...existingRaw }
      : {};

  const definedPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      definedPatch[key] = value;
    }
  }

  const combined: Record<string, unknown> = {
    ...existing,
    ...definedPatch,
  };
  const validatedKnown = brandKitSchema.parse(combined);
  // Preserve any extra/unknown fields that already existed in the stored JSONB
  return {
    ...existing,
    ...validatedKnown,
  };
}

export const projectLensSchema = z.enum([
  "auto",
  "actionable_tip",
  "best_hook",
  "contrarian_take",
  "custom_prompt",
]);

export const uploadInitSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.enum(ALLOWED_VIDEO_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(10 * 1024 * 1024 * 1024), // 10 GiB max
  lastModified: z.number().int().nonnegative().optional(),
  durationSec: z.number().positive().max(24 * 3600).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  lens: projectLensSchema.default("auto"),
  customPrompt: z.string().trim().max(1000).optional().nullable(),
  teamId: z.string().uuid().optional().nullable(),
  rightsConfirmed: z.literal(true, {
    errorMap: () => ({
      message: "You must confirm that you own this video or have permission to use it.",
    }),
  }),
  rightsTextVersion: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(RIGHTS_CONFIRMATION_VERSION),
});

export const linkImportSchema = z.object({
  url: z.string().trim().url("Please enter a valid http or https URL").max(2048),
  title: z.string().trim().min(1).max(160).optional(),
  lens: projectLensSchema.default("auto"),
  customPrompt: z.string().trim().max(1000).optional().nullable(),
  teamId: z.string().uuid().optional().nullable(),
  rightsConfirmed: z.literal(true, {
    errorMap: () => ({
      message: "You must confirm that you own this video or have permission to use it.",
    }),
  }),
  rightsTextVersion: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(RIGHTS_CONFIRMATION_VERSION),
});

export const contentReportCreateSchema = z.object({
  reporterName: z.string().trim().min(2).max(120),
  reporterEmail: z.string().trim().email("Valid email required").max(254),
  contentReference: z.string().trim().min(2).max(500),
  rightsClaim: z.string().trim().min(10).max(4000),
});

export const adminProjectRemoveSchema = z
  .object({
    reportId: z.string().uuid().optional(),
    reason: z.string().trim().max(500).optional(),
    markValidInfringement: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (
      data.markValidInfringement &&
      (!data.reason || data.reason.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message:
          "A reason (at least 3 characters) is required when counting a strike.",
      });
    }
  });

export const adminReportUpdateSchema = z
  .object({
    status: z.enum(["dismissed", "valid_removed"]),
    adminNotes: z.string().trim().max(1000).optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.status === "valid_removed" &&
      (!data.adminNotes || data.adminNotes.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["adminNotes"],
        message:
          "A reason (at least 3 characters) is required when issuing a strike.",
      });
    }
  });

export const adminUserSuspendSchema = z.object({
  action: z.enum(["suspend", "unsuspend"]),
  reason: z.string().trim().max(500).optional(),
});

export const paystackCheckoutSchema = z.object({
  planTier: z.enum(["starter", "pro"]),
});

export const bachsCheckoutSchema = z.object({
  planTier: z.enum(["starter", "pro"]),
});

export const youtubeImportSchema = z.object({
  url: z
    .string()
    .trim()
    .url("Please enter a valid URL")
    .refine(
      (u) =>
        /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(u),
      {
        message:
          "Please enter a valid YouTube link (youtube.com or youtu.be)",
      },
    ),
  title: z.string().trim().min(1).max(160).optional(),
  lens: projectLensSchema.default("auto"),
  customPrompt: z.string().trim().max(1000).optional().nullable(),
  teamId: z.string().uuid().optional().nullable(),
});

export const uploadCompleteSchema = z.object({
  projectId: z.string().uuid(),
  uploadId: z.string().min(1),
  parts: z
    .array(
      z.object({
        PartNumber: z.number().int().positive(),
        ETag: z.string().min(1),
      }),
    )
    .min(1),
});

export const uploadSignPartSchema = z.object({
  projectId: z.string().uuid(),
  uploadId: z.string().min(1),
  partNumber: z.number().int().positive().max(10000),
});

export const cropConfigSchema = z.object({
  xOffsetRatio: z.number().min(0).max(1).default(0.5),
  autoTrack: z.boolean().optional(),
});

export const clipSegmentSchema = z
  .object({
    start_sec: z.number().nonnegative(),
    end_sec: z.number().positive(),
    start_word_idx: z.number().int().nonnegative().optional(),
    end_word_idx: z.number().int().nonnegative().optional(),
    manual_start: z.boolean().optional(),
    manual_end: z.boolean().optional(),
    start_phrase: z.string().trim().max(200).optional(),
    end_phrase: z.string().trim().max(200).optional(),
  })
  .refine((s) => s.end_sec > s.start_sec, {
    message: "segment end_sec must be greater than start_sec",
  });

export const normalizedCropBoxSchema = z.object({
  x: z.number().min(0).max(1).default(0.5),
  y: z.number().min(0).max(1).default(0.5),
  scale: z.number().min(0.2).max(3).optional(),
});

export const clipUpdateSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Title cannot be empty.")
      .max(
        CLIP_TITLE_MAX_CHARS,
        `Title must be ${CLIP_TITLE_MAX_CHARS} characters or fewer.`,
      )
      .optional(),
    title_option_style: z.enum(CLIP_HOOK_STYLES).optional(),
    restore_ai_title: z.boolean().optional(),
    regenerate_title_options: z.boolean().optional(),
    start_sec: z.number().nonnegative().optional(),
    end_sec: z.number().positive().optional(),
    start_ms: z.number().int().nonnegative().optional(),
    end_ms: z.number().int().positive().optional(),
    segment_index: z.number().int().nonnegative().max(19).optional(),
    segments: z.array(clipSegmentSchema).min(1).max(20).optional(),
    layout_mode: z.enum(["crop_9_16", "fit_blur", "split_screen"]).optional(),
    aspect_ratio: z.enum(["9:16", "1:1", "16:9"]).optional(),
    resolution: z.enum(["720p", "1080p", "4k"]).optional(),
    moving_subject_track: z.boolean().optional(),
    crop_by_aspect: z
      .object({
        "9:16": normalizedCropBoxSchema.optional(),
        "1:1": normalizedCropBoxSchema.optional(),
        "16:9": normalizedCropBoxSchema.optional(),
      })
      .optional(),
    crop_config: cropConfigSchema.optional(),
    caption_preset: z.string().trim().min(1).max(64).optional(),
    style_id: z.string().trim().min(1).max(64).optional(),
    reset_boundaries: z.boolean().optional(),
    expected_field_versions: z
      .record(z.string(), z.number().int().nonnegative())
      .optional(),
    transitions: z
      .array(
        z.object({
          cut_index: z.number().int().nonnegative().max(18),
          mode: z.enum(["hard_cut", "audio_crossfade"]),
          crossfade_ms: z.number().int().min(30).max(200).optional(),
        }),
      )
      .max(19)
      .optional(),
  })
  .refine(
    (data) => {
      if (data.start_sec !== undefined && data.end_sec !== undefined) {
        return data.end_sec > data.start_sec;
      }
      if (data.start_ms !== undefined && data.end_ms !== undefined) {
        return data.end_ms > data.start_ms;
      }
      return true;
    },
    { message: "end_sec / end_ms must be greater than start_sec / start_ms" },
  );

export const manualClipCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(180).optional(),
    hook_reason: z.string().trim().max(500).optional(),
    start_sec: z.number().nonnegative(),
    end_sec: z.number().positive(),
    segments: z.array(clipSegmentSchema).min(1).max(20).optional(),
  })
  .refine((d) => d.end_sec > d.start_sec + 0.5, {
    message: "Clip must be at least 0.5 seconds long",
  });

export const renderRequestSchema = z
  .object({
    resolution: z.enum(["720p", "1080p", "4k"]).optional(),
    aspect_ratio: z.enum(["9:16", "1:1", "16:9"]).optional(),
  })
  .optional();

export const targetPlatformSchema = z.enum([
  "youtube_shorts",
  "tiktok",
  "instagram_reels",
]);

export const clipPlatformFitSchema = z.object({
  best_platform: targetPlatformSchema,
  scores: z.object({
    youtube_shorts: z.number().min(0).max(100),
    tiktok: z.number().min(0).max(100),
    instagram_reels: z.number().min(0).max(100),
  }),
  reason: z.string().trim().min(1).max(240),
});

export const packagingRequestSchema = z
  .object({
    platform: targetPlatformSchema.optional(),
  })
  .optional();

export const clipViralityScoreSchema = z.object({
  value: z.number().min(0).max(100),
  hook: z.number().min(0).max(10),
  completeness: z.number().min(0).max(10),
  payoff: z.number().min(0).max(10),
  reason: z.string().trim().min(1).max(280),
});

export const teamCreateSchema = z.object({
  name: z.string().trim().min(2).max(80),
});

export const teamInviteSchema = z.object({
  email: z.string().trim().email().max(254),
  role: z.enum(["editor", "viewer"]).default("editor"),
});

export const teamMemberUpdateSchema = z.object({
  role: z.enum(["editor", "viewer"]).optional(),
  monthly_credit_cap: z.number().int().nonnegative().max(100000).nullable().optional(),
});

export const assetUpdateSchema = z.object({
  content_md: z.string().max(50000),
});

export const llmAnalysisResultSchema = z.object({
  clips: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(180),
        hook_reason: z.string().trim().min(1).max(500),
        start_sec: z.number().nonnegative(),
        end_sec: z.number().positive(),
        start_phrase: z.string().trim().max(200).optional(),
        end_phrase: z.string().trim().max(200).optional(),
        segments: z.array(clipSegmentSchema).min(1).max(20).optional(),
        score: clipViralityScoreSchema.optional(),
        platform_fit: clipPlatformFitSchema.optional(),
      }),
    )
    .min(1)
    .max(15),
  publish_pack: z
    .object({
      x_thread: z.string().min(1),
      linkedin: z.string().min(1),
      yt_shorts_desc: z.string().min(1),
      newsletter: z.string().min(1),
    })
    .optional(),
});

export type LlmAnalysisResult = z.infer<typeof llmAnalysisResultSchema>;

export const remixRequestSchema = z.object({
  prompt: z.string().trim().min(2).max(1000),
  mode: z.enum(["mix", "single", "both"]).default("mix"),
  replaceExisting: z.boolean().default(false),
});

export const llmRemixResultSchema = z.object({
  clips: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(180),
        hook_reason: z.string().trim().min(1).max(500),
        start_sec: z.number().nonnegative().optional(),
        end_sec: z.number().positive().optional(),
        segments: z.array(clipSegmentSchema).min(1).max(20).optional(),
        score: clipViralityScoreSchema.optional(),
        platform_fit: clipPlatformFitSchema.optional(),
      }),
    )
    .min(1)
    .max(12),
});

export type LlmRemixResult = z.infer<typeof llmRemixResultSchema>;

export const FOUNDER_CONTACT_EMAIL = "fawazadekanmbi19@gmail.com";

export const founderMessageCreateSchema = z.object({
  senderName: z.string().trim().min(2, "Please enter your name").max(120),
  senderEmail: z.string().trim().email("Please enter a valid email").max(254),
  subject: z.string().trim().max(160).optional().or(z.literal("")),
  message: z
    .string()
    .trim()
    .min(5, "Please enter a message (at least 5 characters)")
    .max(4000),
  sourcePage: z.string().trim().max(120).optional(),
  website: z.string().max(200).optional(),
});

export const inAppFeedbackCreateSchema = z
  .object({
    feedbackKind: z.enum([
      "clip_download",
      "milestone_review",
      "general_feedback",
    ]),
    clipId: z.string().trim().max(120).optional().nullable(),
    projectId: z.string().trim().max(120).optional().nullable(),
    thumb: z.enum(["up", "down"]).optional().nullable(),
    starRating: z.number().int().min(1).max(5).optional().nullable(),
    comment: z.string().trim().max(4000).optional().default(""),
    publicConsent: z.boolean().optional().default(false),
    sourcePage: z.string().trim().max(120).optional(),
    website: z.string().max(200).optional(),
  })
  .superRefine((data, ctx) => {
    const hasRating =
      data.thumb === "up" ||
      data.thumb === "down" ||
      (typeof data.starRating === "number" &&
        data.starRating >= 1 &&
        data.starRating <= 5);
    const hasComment = data.comment.trim().length > 0;
    if (!hasRating && !hasComment) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["comment"],
        message: "Please select a rating or write a short comment.",
      });
    }
    if (data.feedbackKind === "milestone_review" && !data.starRating) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["starRating"],
        message: "Please choose a 1 to 5 star rating.",
      });
    }
  });

export const adminFounderMessageUpdateSchema = z.object({
  status: z.enum(["unread", "read", "replied", "archived"]).optional(),
  adminNotes: z.string().trim().max(1000).optional(),
  publicApproved: z.boolean().optional(),
});
