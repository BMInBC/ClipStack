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
  return `${origin}/invite/${encodeURIComponent(token)}`;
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
        "Email provider is not configured (RESEND_API_KEY is missing in Vercel). Use Copy invite to share the invite manually.",
    };
  }
  if (!fromAddress) {
    return {
      ok: false,
      error:
        "Sender address is not configured (EMAIL_FROM is missing in Vercel). Use Copy invite to share the invite manually.",
    };
  }

  const safeTeam = escapeHtml(params.teamName);
  const safeInviter = escapeHtml(params.inviterEmail);
  const roleLabel =
    params.role.toLowerCase() === "editor"
      ? "Editor"
      : params.role.toLowerCase() === "viewer"
        ? "Viewer"
        : params.role;
  const roleArticle = roleLabel === "Editor" ? "an" : "a";
  const safeRole = escapeHtml(roleLabel);
  const safeRecipient = escapeHtml(params.to);
  const safeUrl = escapeHtml(params.inviteUrl);
  let logoUrl = "https://clip-stack-five.vercel.app/icon-192.png";
  try {
    logoUrl = `${new URL(params.inviteUrl).origin}/icon-192.png`;
  } catch {
    // fallback to default logo URL
  }
  const safeLogoUrl = escapeHtml(logoUrl);

  const subject = `You're invited to join ${params.teamName} on ClipStack`;
  const text = [
    `You're invited to join ${params.teamName} on ClipStack.`,
    "",
    `${params.inviterEmail} invited you to collaborate in the "${params.teamName}" workspace as ${roleArticle} ${roleLabel}.`,
    "",
    `Accept invite: ${params.inviteUrl}`,
    "",
    `Sign in with ${params.to} to accept. This invite link expires in 7 days and can only be used once.`,
  ].join("\n");

  const html = `
    <div style="background: #f5f5f3; padding: 32px 16px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #111111;">
      <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #e3e3e1; border-radius: 20px; overflow: hidden;">
        <div style="height: 4px; background: #f2503f;"></div>
        <div style="padding: 28px 28px 24px;">
          <div style="display: flex; align-items: center; margin-bottom: 20px;">
            <img src="${safeLogoUrl}" alt="ClipStack" width="32" height="32" style="border-radius: 8px; vertical-align: middle; margin-right: 10px;" />
            <span style="font-size: 18px; font-weight: 700; letter-spacing: -0.02em; color: #111111; vertical-align: middle;">ClipStack.</span>
          </div>
          <p style="margin: 0 0 6px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: #f2503f;">
            Team Invitation
          </p>
          <h1 style="margin: 0 0 12px; font-size: 22px; line-height: 1.25; font-weight: 700; color: #111111;">
            You're invited to join ${safeTeam} on ClipStack
          </h1>
          <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #555553;">
            <strong>${safeInviter}</strong> invited you to join <strong>${safeTeam}</strong> as ${roleArticle} <strong>${safeRole}</strong> so you can collaborate on AI video clips, edits, and exports in one shared workspace.
          </p>
          <p style="margin: 0 0 22px;">
            <a href="${safeUrl}" style="display: inline-block; background: #f2503f; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 24px; border-radius: 999px;">
              Accept invite
            </a>
          </p>
          <div style="border-top: 1px solid #ececea; padding-top: 16px; font-size: 12px; line-height: 1.5; color: #6f6f6d;">
            <p style="margin: 0 0 8px;">
              Sign in with <strong style="color: #111111;">${safeRecipient}</strong> to accept this invite. This link expires in 7 days and can only be used once.
            </p>
            <p style="margin: 0; word-break: break-all;">
              Direct link: <a href="${safeUrl}" style="color: #f2503f; text-decoration: underline;">${safeUrl}</a>
            </p>
          </div>
        </div>
      </div>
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
