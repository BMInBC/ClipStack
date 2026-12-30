const LOCALHOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i;

/**
 * Resolves the public origin for links sent in emails (never localhost in production).
 */
export function resolvePublicAppOrigin(request?: Request): string {
  const envUrl = (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");

  const isProd =
    process.env.VERCEL === "1" || process.env.NODE_ENV === "production";

  if (envUrl && (!isProd || !LOCALHOST_RE.test(envUrl))) {
    return envUrl;
  }

  if (request) {
    const forwardedHost = request.headers.get("x-forwarded-host")?.trim();
    const host = forwardedHost || request.headers.get("host")?.trim();
    if (host && (!isProd || !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host))) {
      const proto =
        request.headers.get("x-forwarded-proto")?.trim() ||
        (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) ? "http" : "https");
      return `${proto}://${host}`.replace(/\/+$/, "");
    }
  }

  const vercelProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelProdUrl) {
    return vercelProdUrl.startsWith("http")
      ? vercelProdUrl.replace(/\/+$/, "")
      : `https://${vercelProdUrl.replace(/\/+$/, "")}`;
  }

  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return vercelUrl.startsWith("http")
      ? vercelUrl.replace(/\/+$/, "")
      : `https://${vercelUrl.replace(/\/+$/, "")}`;
  }

  return envUrl || "http://localhost:3010";
}

export function buildTeamInviteUrl(token: string, request?: Request): string {
  const origin = resolvePublicAppOrigin(request);
  return `${origin}/team?invite=${encodeURIComponent(token)}`;
}

export interface SendTeamInviteEmailParams {
  to: string;
  teamName: string;
  inviterEmail: string;
  role: string;
  inviteUrl: string;
}

export type SendEmailResult =
  | { ok: true; messageId: string | null }
  | { ok: false; error: string };

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Sends a team invitation email via Resend's REST API.
 * Returns `{ ok: true }` ONLY when the provider accepts the request (2xx).
 */
export async function sendTeamInviteEmail(
  params: SendTeamInviteEmailParams,
): Promise<SendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const fromAddress = (
    process.env.EMAIL_FROM ||
    process.env.RESEND_FROM_EMAIL ||
    ""
  ).trim();

  if (!apiKey) {
    return {
      ok: false,
      error:
        "Email provider is not configured (RESEND_API_KEY is missing in Vercel). Use Copy invite link to share the invite manually.",
    };
  }
  if (!fromAddress) {
    return {
      ok: false,
      error:
        "Sender address is not configured (EMAIL_FROM is missing in Vercel). Use Copy invite link to share the invite manually.",
    };
  }

  const safeTeam = escapeHtml(params.teamName);
  const safeInviter = escapeHtml(params.inviterEmail);
  const safeRole = escapeHtml(params.role);
  const safeUrl = escapeHtml(params.inviteUrl);

  const subject = `You're invited to join ${params.teamName} on ClipStack`;
  const text = [
    `${params.inviterEmail} invited you to join the "${params.teamName}" team workspace on ClipStack as an ${params.role}.`,
    "",
    `Accept your invite here: ${params.inviteUrl}`,
    "",
    "Sign in with this email address to join the team.",
  ].join("\n");

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #111111;">
      <h2 style="margin: 0 0 12px; font-size: 20px;">Join ${safeTeam} on ClipStack</h2>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5; color: #444444;">
        <strong>${safeInviter}</strong> invited you to join <strong>${safeTeam}</strong> as a <strong>${safeRole}</strong>.
      </p>
      <p style="margin: 0 0 20px;">
        <a href="${safeUrl}" style="display: inline-block; background: #f2503f; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 11px 22px; border-radius: 999px;">
          Accept Invite
        </a>
      </p>
      <p style="margin: 0 0 8px; font-size: 12px; color: #666666;">
        Or paste this link into your browser:
      </p>
      <p style="margin: 0; font-size: 12px; word-break: break-all; color: #111111;">
        <a href="${safeUrl}" style="color: #f2503f;">${safeUrl}</a>
      </p>
    </div>
  `.trim();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [params.to],
        subject,
        html,
        text,
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      message?: string;
      name?: string;
    };

    if (!res.ok) {
      const providerMsg =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : `Email provider rejected the request (HTTP ${res.status}).`;
      console.error(
        `[email] Resend failed for team invite (status=${res.status}):`,
        providerMsg,
      );
      return { ok: false, error: providerMsg };
    }

    return { ok: true, messageId: typeof data.id === "string" ? data.id : null };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Failed to reach email provider";
    console.error("[email] Failed to send team invite email:", msg);
    return { ok: false, error: `Could not send invite email: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}
