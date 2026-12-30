import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies incoming Bachs webhook signatures using X-Bachs-Signature-V2
 * (`t={timestamp},v1={hex}`) or legacy X-Bachs-Signature + X-Bachs-Timestamp
 * against the raw request body with HMAC-SHA256 and 5-minute replay tolerance.
 */
export function verifyBachsWebhookSignature(params: {
  rawBody: string;
  signatureV2Header: string | null;
  legacySignatureHeader?: string | null;
  timestampHeader?: string | null;
  toleranceSec?: number;
  nowSec?: number;
}): boolean {
  const secret = process.env.BACHS_WEBHOOK_SECRET?.trim();
  if (!secret) return false;

  const tolerance = params.toleranceSec ?? 300;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

  let timestamp: string | null = null;
  const signatures: string[] = [];

  if (params.signatureV2Header?.trim()) {
    const parts = params.signatureV2Header
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    for (const part of parts) {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) continue;
      const k = part.slice(0, eqIdx).trim();
      const v = part.slice(eqIdx + 1).trim();
      if (k === "t" && v) {
        timestamp = v;
      } else if (k === "v1" && v) {
        signatures.push(v.toLowerCase());
      }
    }
  } else if (
    params.legacySignatureHeader?.trim() &&
    params.timestampHeader?.trim()
  ) {
    timestamp = params.timestampHeader.trim();
    signatures.push(params.legacySignatureHeader.trim().toLowerCase());
  }

  if (!timestamp || signatures.length === 0) return false;

  const eventTime = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(eventTime)) return false;
  if (Math.abs(nowSec - eventTime) > tolerance) return false;

  const signedPayload = `${timestamp}.${params.rawBody}`;
  const expected = createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex")
    .toLowerCase();
  const expectedBuf = Buffer.from(expected, "utf8");

  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(expectedBuf, sigBuf);
  });
}

export function verifyPaystackWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
): boolean {
  if (!signatureHeader) return false;
  const sig = signatureHeader.trim().toLowerCase();
  if (!sig) return false;

  const secrets = [
    process.env.PAYSTACK_WEBHOOK_SECRET?.trim(),
    process.env.PAYSTACK_SECRET_KEY?.trim(),
  ].filter((s): s is string => Boolean(s));

  if (secrets.length === 0) return false;

  return secrets.some((secret) => {
    const expected = createHmac("sha512", secret)
      .update(rawBody, "utf8")
      .digest("hex")
      .toLowerCase();
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(sig, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  });
}
