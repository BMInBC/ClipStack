import Link from "next/link";

export interface LogoMarkProps {
  href?: string;
  /** Height-only Tailwind class so width stays proportional (auto). */
  heightClass?: string;
  /**
   * - `"auto"` swaps `clipstack-logo.svg` (light) / `clipstack-logo-dark.svg` (dark)
   *   via `html[data-theme="dark"]`.
   * - `"dark"` always renders `clipstack-logo-dark.svg` (for always-dark surfaces like the landing footer).
   * - `"light"` always renders `clipstack-logo.svg`.
   */
  variant?: "auto" | "light" | "dark";
  className?: string;
}

export function LogoMark({
  href = "/",
  heightClass = "h-[22px] sm:h-[26px]",
  variant = "auto",
  className = "",
}: LogoMarkProps) {
  const imgClass = `cs-logo w-auto shrink-0 ${heightClass}`;

  return (
    <Link
      href={href}
      aria-label="ClipStack"
      className={`inline-flex shrink-0 items-center focus:outline-none ${className}`.trim()}
    >
      {variant === "dark" ? (
        <img
          src="/clipstack-logo-dark.svg"
          alt="ClipStack"
          className={imgClass}
        />
      ) : variant === "light" ? (
        <img
          src="/clipstack-logo.svg"
          alt="ClipStack"
          className={imgClass}
        />
      ) : (
        <>
          <img
            src="/clipstack-logo.svg"
            alt="ClipStack"
            className={`${imgClass} cs-logo--light`}
          />
          <img
            src="/clipstack-logo-dark.svg"
            alt="ClipStack"
            className={`${imgClass} cs-logo--dark`}
          />
        </>
      )}
    </Link>
  );
}
