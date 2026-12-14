import { NextResponse } from "next/server";
import {
  getPaystackPlanCode,
  paystackCheckoutSchema,
  PLAN_CONFIG,
  toPaystackSubunit,
} from "@clipstack/shared";
import { requireAuthenticatedUser } from "@/lib/auth";
import {
  initializePaystackSubscription,
  isPaystackConfigured,
} from "@/lib/paystack";

function resolveAppOrigin(request: Request): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const url = new URL(request.url);
  return url.origin;
}

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;
    const user = auth.user;

    if (!isPaystackConfigured()) {
      return NextResponse.json(
        {
          error:
            "Paystack is not configured yet. Add PAYSTACK_SECRET_KEY in your environment variables.",
          code: "PAYSTACK_NOT_CONFIGURED",
        },
        { status: 503 },
      );
    }

    const body = (await request.json()) as unknown;
    const parsed = paystackCheckoutSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid plan selection. Choose Starter or Pro." },
        { status: 400 },
      );
    }

    const { planTier } = parsed.data;
    const planCfg = PLAN_CONFIG[planTier];
    const planCode = getPaystackPlanCode(planTier);
    const amountKobo = toPaystackSubunit(planCfg.priceNgn);
    const origin = resolveAppOrigin(request);
    const callbackUrl = `${origin}/billing/callback`;

    const initialized = await initializePaystackSubscription({
      email: user.email,
      amountKobo,
      planCode,
      callbackUrl,
      metadata: {
        app: "clipstack",
        userId: user.id,
        planTier,
      },
    });

    return NextResponse.json({
      authorizationUrl: initialized.authorizationUrl,
      accessCode: initialized.accessCode,
      reference: initialized.reference,
      planTier,
    });
  } catch (err) {
    console.error("[POST /api/billing/paystack/checkout]", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to initialize Paystack checkout",
      },
      { status: 500 },
    );
  }
}
