import { NextResponse } from "next/server";
import {
  FOUNDER_CONTACT_EMAIL,
  founderMessageCreateSchema,
  inAppFeedbackCreateSchema,
} from "@clipstack/shared";
import { newId, nowIso } from "@clipstack/shared/firestore";
import { getAuthenticatedUser, requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";

const FEEDBACK_MAX_PER_HOUR = 10;
const FEEDBACK_MAX_PER_DAY = 25;

async function checkFeedbackSpamLimits(params: {
  userId: string;
  feedbackKind: "clip_download" | "milestone_review" | "general_feedback";
  clipId?: string | null;
}): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> {
  const nowMs = Date.now();
  const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const oneDayAgoIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();

  const recentSnap = await db
    .collection(COLLECTIONS.founderMessages)
    .where("user_id", "==", params.userId)
    .limit(200)
    .get();

  let countLastHour = 0;
  let countLastDay = 0;

  for (const doc of recentSnap.docs) {
    const d = doc.data() as Record<string, unknown>;
    const createdAt = typeof d.created_at === "string" ? d.created_at : "";
    if (createdAt >= oneDayAgoIso) countLastDay += 1;
    if (createdAt >= oneHourAgoIso) countLastHour += 1;

    if (
      params.feedbackKind === "clip_download" &&
      params.clipId &&
      d.feedback_kind === "clip_download" &&
      d.clip_id === params.clipId
    ) {
      return {
        allowed: false,
        status: 409,
        error: "You already submitted feedback for this clip.",
      };
    }

    if (
      params.feedbackKind === "milestone_review" &&
      d.feedback_kind === "milestone_review"
    ) {
      return {
        allowed: false,
        status: 409,
        error: "You already submitted your ClipStack review. Thank you!",
      };
    }
  }

  if (countLastHour >= FEEDBACK_MAX_PER_HOUR || countLastDay >= FEEDBACK_MAX_PER_DAY) {
    return {
      allowed: false,
      status: 429,
      error: "You've sent several feedback notes recently. Please try again later.",
    };
  }

  return { allowed: true };
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as Record<string, unknown>;

    // Branch 1: Authenticated in-app feedback (reuses Founder Inbox collection)
    if (body && typeof body === "object" && "feedbackKind" in body) {
      const auth = await requireAuthenticatedUser(request);
      if (auth.response) return auth.response;

      const parsed = inAppFeedbackCreateSchema.safeParse(body);
      if (!parsed.success) {
        return NextResponse.json(
          {
            error:
              parsed.error.issues[0]?.message ||
              "Please complete your feedback before sending.",
            details: parsed.error.flatten(),
          },
          { status: 400 },
        );
      }

      const {
        feedbackKind,
        clipId,
        projectId,
        thumb,
        starRating,
        comment,
        publicConsent,
        sourcePage,
        website,
      } = parsed.data;

      if (website && website.trim().length > 0) {
        return NextResponse.json(
          { messageId: "ok", founderEmail: FOUNDER_CONTACT_EMAIL },
          { status: 201 },
        );
      }

      const spamCheck = await checkFeedbackSpamLimits({
        userId: auth.user.id,
        feedbackKind,
        clipId,
      });
      if (!spamCheck.allowed) {
        return NextResponse.json(
          { error: spamCheck.error },
          { status: spamCheck.status },
        );
      }

      const subject =
        feedbackKind === "clip_download"
          ? `Clip feedback (${thumb === "up" ? "Thumbs up" : thumb === "down" ? "Thumbs down" : "Comment"})`
          : feedbackKind === "milestone_review"
            ? `ClipStack review (${starRating}/5 stars)`
            : starRating
              ? `In-app feedback (${starRating}/5 stars)`
              : "In-app feedback";

      const fallbackMessage =
        comment.trim() ||
        (feedbackKind === "clip_download"
          ? thumb === "up"
            ? "Thumbs up on downloaded clip."
            : "Thumbs down on downloaded clip."
          : starRating
            ? `Rated ${starRating} out of 5 stars.`
            : "Feedback submitted.");

      const senderName =
        auth.user.email.split("@")[0]?.trim() || "ClipStack User";
      const messageId = newId();
      await db.collection(COLLECTIONS.founderMessages).doc(messageId).set({
        id: messageId,
        user_id: auth.user.id,
        sender_name: senderName,
        sender_email: auth.user.email.toLowerCase(),
        subject,
        message: fallbackMessage,
        source_page: sourcePage && sourcePage.length > 0 ? sourcePage : null,
        feedback_kind: feedbackKind,
        clip_id: clipId ?? null,
        project_id: projectId ?? null,
        thumb: thumb ?? null,
        star_rating: starRating ?? null,
        public_consent: Boolean(publicConsent),
        // Never publish without both user's explicit consent AND founder approval
        public_approved: false,
        status: "unread",
        admin_notes: null,
        created_at: nowIso(),
      });

      return NextResponse.json(
        {
          messageId,
          founderEmail: FOUNDER_CONTACT_EMAIL,
        },
        { status: 201 },
      );
    }

    // Branch 2: Standard Founder Inbox contact message
    const parsed = founderMessageCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            parsed.error.issues[0]?.message ||
            "Please complete all required fields.",
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const { senderName, senderEmail, subject, message, sourcePage, website } =
      parsed.data;

    if (website && website.trim().length > 0) {
      return NextResponse.json(
        { messageId: "ok", founderEmail: FOUNDER_CONTACT_EMAIL },
        { status: 201 },
      );
    }

    const user = await getAuthenticatedUser(request);
    if (user) {
      const spamCheck = await checkFeedbackSpamLimits({
        userId: user.id,
        feedbackKind: "general_feedback",
      });
      if (!spamCheck.allowed) {
        return NextResponse.json(
          { error: spamCheck.error },
          { status: spamCheck.status },
        );
      }
    }

    const messageId = newId();
    await db.collection(COLLECTIONS.founderMessages).doc(messageId).set({
      id: messageId,
      user_id: user?.id ?? null,
      sender_name: senderName,
      sender_email: senderEmail.toLowerCase(),
      subject: subject && subject.length > 0 ? subject : null,
      message,
      source_page: sourcePage && sourcePage.length > 0 ? sourcePage : null,
      feedback_kind: "contact",
      clip_id: null,
      project_id: null,
      thumb: null,
      star_rating: null,
      public_consent: false,
      public_approved: false,
      status: "unread",
      admin_notes: null,
      created_at: nowIso(),
    });

    return NextResponse.json(
      {
        messageId,
        founderEmail: FOUNDER_CONTACT_EMAIL,
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/messages]", err);
    return NextResponse.json(
      { error: "Failed to send message" },
      { status: 500 },
    );
  }
}
