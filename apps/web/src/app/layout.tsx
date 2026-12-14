import type { Metadata } from "next";
import { Caveat, JetBrains_Mono, Urbanist } from "next/font/google";
import { AuthProvider } from "@/components/AuthProvider";
import "./globals.css";

const urbanist = Urbanist({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-urbanist",
});

const caveat = Caveat({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-caveat",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "700"],
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "ClipStack — AI Video Clips from Real Context",
  description:
    "Turn uploads and YouTube links into clean-boundary single clips and stitched remixes with speaker tracking, draggable transcript handles, and watermark-free exports up to 4K.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${urbanist.variable} ${caveat.variable} ${jetbrainsMono.variable}`}
    >
      <body className="antialiased selection:bg-[#f2503f] selection:text-white">
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
