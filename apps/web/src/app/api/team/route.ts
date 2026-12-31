import { NextResponse } from "next/server";
import {
  computeMemberCapAvailability,
  DEFAULT_BRAND_KIT,
  hasPlanFeature,
  teamCreateSchema,
} from "@clipstack/shared";
import {
  creditCounterKey,
  getDocsByIds,
  newId,
  nowIso,
} from "@clipstack/shared/firestore";
import { requireAuthenticatedUser } from "@/lib/auth";
import { COLLECTIONS, db } from "@/lib/db";
import { isTeamInviteExpired } from "@/lib/team-invites";
import {
  getUserPlanAndCreditSummary,
  getUserRemovedTeamNotice,
} from "@/lib/workspace";

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const [summary, removedTeamNotice] = await Promise.all([
      getUserPlanAndCreditSummary(auth.user.id),
      getUserRemovedTeamNotice(auth.user.id).catch(() => null),
    ]);
    const periodKey = summary.periodKey;

    let members: Array<{
      id: string;
      user_id: string;
      email: string;
      role: string;
      monthly_credit_cap: number | null;
      used_credits_this_month: number;
      remaining_cap: number | null;
      available_credits: number;
      limited_by_pool: boolean;
      created_at: string;
    }> = [];
    let ownerPersonalUsedThisMonth = 0;
    let teamUsedThisMonth = 0;
    const poolUsedThisMonth = summary.usedCreditsThisMonth;

    let invites: Array<{
      id: string;
      email: string;
      role: string;
      token: string;
      status: string;
      created_at: string;
      expires_at: string | null;
    }> = [];

    if (summary.team) {
      const teamId = summary.team.id;
      const [mSnap, iSnap, lSnap, ownerPersonalLedgerSnap] = await Promise.all([
        db
          .collection(COLLECTIONS.teamMembers)
          .where("team_id", "==", teamId)
          .get(),
        db
          .collection(COLLECTIONS.teamInvites)
          .where("team_id", "==", teamId)
          .where("status", "==", "pending")
          .get(),
        db
          .collection(COLLECTIONS.creditLedger)
          .where("team_id", "==", teamId)
          .where("period_key", "==", periodKey)
          .get(),
        db
          .collection(COLLECTIONS.creditLedger)
          .where("user_id", "==", summary.team.owner_user_id)
          .where("team_id", "==", null)
          .where("period_key", "==", periodKey)
          .get(),
      ]);

      const userIds = mSnap.docs.map((d) => String(d.data().user_id ?? ""));
      const usersMap = await getDocsByIds<Record<string, unknown>>(
        db,
        COLLECTIONS.users,
        userIds,
      );

      const usedByUser = new Map<string, number>();
      for (const lDoc of lSnap.docs) {
        const d = lDoc.data() as Record<string, unknown>;
        const uid = String(d.user_id ?? "");
        const amount = Number(d.amount ?? 0);
        if (!Number.isFinite(amount)) continue;
        if (amount < 0 || d.reason === "analysis_refund") {
          usedByUser.set(uid, (usedByUser.get(uid) ?? 0) + -amount);
        }
      }

      // Prefer atomic counter docs when present
      const counterKeys = userIds.map((uid) =>
        creditCounterKey({ kind: "team_member", teamId, userId: uid, periodKey }),
      );
      const counters = await getDocsByIds<{ used?: number }>(
        db,
        COLLECTIONS.creditUsageCounters,
        counterKeys,
      );

      members = mSnap.docs
        .map((doc) => {
          const d = doc.data() as Record<string, unknown>;
          const uid = String(d.user_id ?? "");
          const user = usersMap.get(uid);
          const ck = creditCounterKey({
            kind: "team_member",
            teamId,
            userId: uid,
            periodKey,
          });
          const counterVal = counters.get(ck)?.used;
          const used =
            typeof counterVal === "number" && Number.isFinite(counterVal)
              ? Math.max(0, counterVal)
              : Math.max(0, usedByUser.get(uid) ?? 0);
          const cap =
            d.monthly_credit_cap !== null && d.monthly_credit_cap !== undefined
              ? Number(d.monthly_credit_cap)
              : null;
          const capInfo = computeMemberCapAvailability({
            poolRemaining: summary.remainingCredits,
            memberMonthlyCap: cap,
            memberUsed: used,
          });
          return {
            id: doc.id,
            user_id: uid,
            email: String(user?.email ?? ""),
            role: String(d.role ?? "viewer"),
            monthly_credit_cap: cap,
            used_credits_this_month: used,
            remaining_cap: capInfo.remainingCap,
            available_credits: capInfo.available,
            limited_by_pool: capInfo.limitedByPool,
            created_at: String(d.created_at ?? ""),
          };
        })
        .sort((a, b) => {
          const aOwner = a.role === "owner" ? 1 : 0;
          const bOwner = b.role === "owner" ? 1 : 0;
          if (aOwner !== bOwner) return bOwner - aOwner;
          return a.created_at.localeCompare(b.created_at);
        });

      teamUsedThisMonth = members.reduce(
        (sum, m) => sum + m.used_credits_this_month,
        0,
      );
      let personalFromLedger = 0;
      for (const pDoc of ownerPersonalLedgerSnap.docs) {
        const d = pDoc.data() as Record<string, unknown>;
        const amount = Number(d.amount ?? 0);
        if (!Number.isFinite(amount)) continue;
        if (amount < 0 || d.reason === "analysis_refund") {
          personalFromLedger += -amount;
        }
      }
      // Reconcile against the authoritative shared pool counter so owner personal + team = pool total.
      ownerPersonalUsedThisMonth = Math.max(
        0,
        poolUsedThisMonth >= teamUsedThisMonth
          ? poolUsedThisMonth - teamUsedThisMonth
          : personalFromLedger,
      );

      invites = iSnap.docs
        .filter((doc) => !isTeamInviteExpired(doc.data() as Record<string, unknown>))
        .map((doc) => {
          const d = doc.data() as Record<string, unknown>;
          return {
            id: doc.id,
            email: String(d.email ?? ""),
            role: String(d.role ?? "editor"),
            token: String(d.token ?? ""),
            status: String(d.status ?? "pending"),
            created_at: String(d.created_at ?? ""),
            expires_at:
              typeof d.expires_at === "string" ? d.expires_at : null,
          };
        })
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    }

    const incomingSnap = await db
      .collection(COLLECTIONS.teamInvites)
      .where("email", "==", auth.user.email.trim().toLowerCase())
      .where("status", "==", "pending")
      .get();

    const incomingTeamIds = incomingSnap.docs.map((d) =>
      String(d.data().team_id ?? ""),
    );
    const incomingTeams = await getDocsByIds<{ name?: string }>(
      db,
      COLLECTIONS.teams,
      incomingTeamIds,
    );

    const incomingInvites = incomingSnap.docs
      .filter((doc) => !isTeamInviteExpired(doc.data() as Record<string, unknown>))
      .map((doc) => {
        const d = doc.data() as Record<string, unknown>;
        const teamId = String(d.team_id ?? "");
        return {
          id: doc.id,
          team_id: teamId,
          team_name: String(incomingTeams.get(teamId)?.name ?? ""),
          role: String(d.role ?? "editor"),
          token: String(d.token ?? ""),
          created_at: String(d.created_at ?? ""),
        };
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));

    return NextResponse.json({
      planSummary: summary,
      teamWorkspaceAllowed: hasPlanFeature(summary.planTier, "team_workspace"),
      members,
      invites,
      incomingInvites,
      usageBreakdown: summary.team
        ? {
            periodKey,
            ownerPersonalUsedThisMonth,
            teamUsedThisMonth,
            poolUsedThisMonth,
            poolTotal: summary.monthlyCreditsTotal,
            poolRemaining: summary.remainingCredits,
          }
        : null,
      removedTeamNotice,
    });
  } catch (err) {
    console.error("[GET /api/team]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load team" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response) return auth.response;

    const summary = await getUserPlanAndCreditSummary(auth.user.id, null);

    if (!hasPlanFeature(summary.personalPlanTier, "team_workspace")) {
      return NextResponse.json(
        { error: "Team workspaces require Starter or Pro plan." },
        { status: 403 },
      );
    }

    const body = (await request.json()) as unknown;
    const parsed = teamCreateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid team name", details: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const result = await db.runTransaction(async (tx) => {
      const userRef = db.collection(COLLECTIONS.users).doc(auth.user.id);
      const [userSnap, existingMember, existingOwnedTeam] = await Promise.all([
        tx.get(userRef),
        tx.get(
          db
            .collection(COLLECTIONS.teamMembers)
            .where("user_id", "==", auth.user.id)
            .limit(1),
        ),
        tx.get(
          db
            .collection(COLLECTIONS.teams)
            .where("owner_user_id", "==", auth.user.id)
            .limit(1),
        ),
      ]);

      // Serialize strictly on the user doc (`owned_team_id`) so simultaneous
      // POST /api/team requests from the same owner can never create two teams.
      const existingOwnedId = userSnap.data()?.owned_team_id;
      if (
        (typeof existingOwnedId === "string" && existingOwnedId.trim().length > 0) ||
        !existingMember.empty ||
        !existingOwnedTeam.empty
      ) {
        return null;
      }

      const teamId = newId();
      const memberId = newId();
      const ts = nowIso();

      const team = {
        id: teamId,
        name: parsed.data.name,
        owner_user_id: auth.user.id,
        brand_kit: { ...DEFAULT_BRAND_KIT },
        created_at: ts,
      };
      tx.set(db.collection(COLLECTIONS.teams).doc(teamId), team);
      tx.set(db.collection(COLLECTIONS.teamMembers).doc(memberId), {
        id: memberId,
        team_id: teamId,
        user_id: auth.user.id,
        role: "owner",
        monthly_credit_cap: null,
        created_at: ts,
      });
      tx.update(userRef, {
        owned_team_id: teamId,
        updated_at: ts,
      });

      return { id: team.id, name: team.name, owner_user_id: team.owner_user_id };
    });

    if (!result) {
      return NextResponse.json(
        { error: "You already own or belong to a team workspace." },
        { status: 409 },
      );
    }

    return NextResponse.json({ team: result }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/team]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create team" },
      { status: 500 },
    );
  }
}
