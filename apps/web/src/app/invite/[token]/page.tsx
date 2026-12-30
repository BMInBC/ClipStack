import type { Metadata } from "next";
import { resolvePublicAppOrigin } from "@/lib/email";
import { InviteAcceptClient } from "./InviteAcceptClient";

const INVITE_OG_TITLE = "You're invited to join a team on ClipStack";
const INVITE_OG_DESCRIPTION =
  "Collaborate on AI video clips, edits, and exports in one shared workspace.";

export function generateMetadata(): Metadata {
  const origin = resolvePublicAppOrigin();
  const ogImageUrl = `${origin}/og-invite.png`;

  return {
    title: INVITE_OG_TITLE,
    description: INVITE_OG_DESCRIPTION,
    robots: {
      index: false,
      follow: false,
    },
    openGraph: {
      title: INVITE_OG_TITLE,
      description: INVITE_OG_DESCRIPTION,
      type: "website",
      siteName: "ClipStack",
      images: [
        {
          url: ogImageUrl,
          width: 1200,
          height: 630,
          alt: INVITE_OG_TITLE,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: INVITE_OG_TITLE,
      description: INVITE_OG_DESCRIPTION,
      images: [ogImageUrl],
    },
  };
}

export default async function InvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return <InviteAcceptClient token={token} />;
}
