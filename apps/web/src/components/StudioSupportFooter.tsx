"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { FounderMessageModal } from "@/components/FounderMessageModal";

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
  const [modalOpen, setModalOpen] = useState(false);
  const isStudioRoute = STUDIO_PREFIXES.some((prefix) =>
    pathname.startsWith(prefix),
  );

  if (!isStudioRoute) return null;

  return (
    <>
      <footer className="hairline-t bg-[#ececea] px-4 py-5 text-center text-xs text-[#6f6f6d]">
        Have a complaint or suggestion? Send a message to{" "}
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          className="cursor-pointer font-medium text-[#f2503f] underline underline-offset-2 hover:opacity-80"
        >
          contact support
        </button>
        .
      </footer>
      <FounderMessageModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        sourcePage={pathname.slice(0, 120)}
      />
    </>
  );
}
