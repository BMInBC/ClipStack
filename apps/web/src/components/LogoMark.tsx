import Link from "next/link";

export function LogoMark({ href = "/" }: { href?: string }) {
  return (
    <Link
      href={href}
      className="group inline-flex items-center gap-2 focus:outline-none"
    >
      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#111111] text-white transition-transform duration-200 group-hover:scale-105">
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden="true"
        >
          <rect
            x="3"
            y="4"
            width="12"
            height="16"
            rx="3"
            stroke="#ffffff"
            strokeWidth="2.2"
          />
          <path
            d="M15 8.5L20.5 6.2C21.16 5.92 21.9 6.4 21.9 7.12V16.88C21.9 17.6 21.16 18.08 20.5 17.8L15 15.5V8.5Z"
            fill="#f2503f"
          />
        </svg>
      </span>
      <span className="text-[20px] font-semibold tracking-[-0.04em] text-[#f2503f]">
        ClipStack<span className="text-[#111111]">.</span>
      </span>
    </Link>
  );
}
