"use client";

import { usePathname } from "next/navigation";
import { FOUNDER_CONTACT_EMAIL } from "@clipstack/shared";

const STUDIO_PREFIXES = [
  "/dashboard",
  "/settings",
  "/team",
  "/billing",
  "/projects",
  "/admin",
];

export function StudioSupportFooter() {
  const pathname = usePathname();
  const isStudioRoute = STUDIO_PREFIXES.some((prefix) =>
    pathname.startsWith(prefix),
  );

  if (!isStudioRoute) return null;

  const mailtoHref = `mailto:${FOUNDER_CONTACT_EMAIL}?subject=${encodeURIComponent(
    "ClipStack Support",
  )}`;

  return (
    <footer className="hairline-t bg-[#ececea] px-4 py-5 text-center text-xs text-[#6f6f6d]">
      Have a complaint or suggestion? Send a message to{" "}
      <a
        href={mailtoHref}
        className="font-medium text-[#f2503f] underline underline-offset-2 hover:opacity-80"
      >
        contact support
      </a>
      .
    </footer>
  );
}
