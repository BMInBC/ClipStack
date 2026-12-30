import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTeamInviteUrl,
  resolvePublicAppOrigin,
  sendTeamInviteEmail,
} from "../src/lib/email.js";
import {
  computeInviteExpiresAtIso,
  isTeamInviteExpired,
  TEAM_INVITE_TTL_MS,
} from "../src/lib/team-invites.js";

describe("Team Invite Email & Live URL Resolution", () => {
  it("never uses localhost in production and builds a live accept link", () => {
    const prevVercel = process.env.VERCEL;
    const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    try {
      process.env.VERCEL = "1";
      process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3010";
      const req = new Request("https://clip-stack-five.vercel.app/api/team/invites", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "clip-stack-five.vercel.app",
        },
      });
      assert.equal(resolvePublicAppOrigin(req), "https://clip-stack-five.vercel.app");
      assert.equal(
        buildTeamInviteUrl("abc123", req),
        "https://clip-stack-five.vercel.app/team?invite=abc123",
      );
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
    }
  });

  it("returns ok:false when RESEND_API_KEY or EMAIL_FROM is missing", async () => {
    const prevKey = process.env.RESEND_API_KEY;
    const prevFrom = process.env.EMAIL_FROM;
    try {
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      const res = await sendTeamInviteEmail({
        to: "teammate@example.com",
        teamName: "Acme Studio",
        inviterEmail: "owner@example.com",
        role: "editor",
        inviteUrl: "https://clip-stack-five.vercel.app/team?invite=tok123",
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.match(res.error, /RESEND_API_KEY/i);
      }
    } finally {
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
      if (prevFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = prevFrom;
    }
  });

  it("returns ok:true only when Resend accepts (200) and ok:false on 403 domain restriction", async () => {
    const prevKey = process.env.RESEND_API_KEY;
    const prevFrom = process.env.EMAIL_FROM;
    const origFetch = globalThis.fetch;
    try {
      process.env.RESEND_API_KEY = "re_test_dummy_key";
      process.env.EMAIL_FROM = "ClipStack <invites@clipstack.app>";

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ id: "email_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      const okRes = await sendTeamInviteEmail({
        to: "teammate@example.com",
        teamName: "Acme Studio",
        inviterEmail: "owner@example.com",
        role: "editor",
        inviteUrl: "https://clip-stack-five.vercel.app/team?invite=tok123",
      });
      assert.deepEqual(okRes, { ok: true, messageId: "email_123" });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            message:
              "You can only send testing emails to your own email address.",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;

      const failRes = await sendTeamInviteEmail({
        to: "external@example.com",
        teamName: "Acme Studio",
        inviterEmail: "owner@example.com",
        role: "editor",
        inviteUrl: "https://clip-stack-five.vercel.app/team?invite=tok123",
      });
      assert.equal(failRes.ok, false);
      if (!failRes.ok) {
        assert.match(failRes.error, /only send testing emails/i);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
      if (prevFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = prevFrom;
    }
  });

  it("excludes expired invites (by expires_at or legacy 7-day created_at) from active seats", () => {
    const now = Date.parse("2026-12-30T12:00:00.000Z");
    assert.equal(
      isTeamInviteExpired({ expires_at: computeInviteExpiresAtIso(now) }, now),
      false,
    );
    assert.equal(
      isTeamInviteExpired(
        { expires_at: new Date(now - 1000).toISOString() },
        now,
      ),
      true,
    );
    // Legacy invite without expires_at: older than 7 days is expired
    assert.equal(
      isTeamInviteExpired(
        { created_at: new Date(now - TEAM_INVITE_TTL_MS - 1000).toISOString() },
        now,
      ),
      true,
    );
    assert.equal(
      isTeamInviteExpired(
        { created_at: new Date(now - 60_000).toISOString() },
        now,
      ),
      false,
    );
  });
});
