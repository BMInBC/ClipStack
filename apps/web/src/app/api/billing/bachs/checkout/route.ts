import { NextResponse } from "next/server";
import {
  bachsCheckoutSchema,
  getBachsProductId,
  PLAN_CONFIG,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import { createBachsCheckoutSession } from "@/lib/bachs";

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    const body = (await request.json().catch(() => ({}))) as unknown;
    const parsed = bachsCheckoutSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid plan selection", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { planTier } = parsed.data;
    const productId = getBachsProductId(planTier);
    if (!productId) {
      const envVar =
        planTier === "starter" ? "BACHS_PRODUCT_STARTER" : "BACHS_PRODUCT_PRO";
      return NextResponse.json(
        {
          error: `Bachs product ID for ${PLAN_CONFIG[planTier].label} is not configured (${envVar}).`,
        },
        { status: 503 },
      );
    }

    const appUrl = (
      process.env.NEXT_PUBLIC_APP_URL?.trim() || new URL(request.url).origin
    ).replace(/\/+$/, "");

    const session = await createBachsCheckoutSession({
      productId,
      successUrl: `${appUrl}/billing/callback`,
      cancelUrl: `${appUrl}/billing?plan=${planTier}`,
      customerEmail: user.email,
      metadata: {
        userId: user.id,
        planTier,
        app: "clipstack",
      },
    });

    return NextResponse.json({
      checkoutUrl: session.checkoutUrl,
      checkoutId: session.id,
      planTier,
    });
  } catch (err) {
    console.error("[POST /api/billing/bachs/checkout]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to start Bachs checkout",
      },
      { status: 500 },
    );
  }
}
