import type { Metadata } from "next";
import { Caveat, Geist, Inter, JetBrains_Mono, Urbanist } from "next/font/google";
import { AuthProvider } from "@/components/AuthProvider";
import { StudioSupportFooter } from "@/components/StudioSupportFooter";
import { ThemeProvider } from "@/components/ThemeProvider";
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

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-inter",
});

const geistSans = Geist({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-geist-sans",
});

export const metadata: Metadata = {
  title: "ClipStack — AI Video Clips from Real Context",
  description:
    "Turn uploads and YouTube links into clean-boundary single clips and stitched remixes with speaker tracking, draggable transcript handles, and watermark-free exports up to 4K.",
  icons: {
    icon: [
      { url: "/clipstack-icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('clipstack-theme');if(t==='dark'){document.documentElement.dataset.theme='dark';document.documentElement.classList.add('dark');}}catch(e){}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${urbanist.variable} ${caveat.variable} ${jetbrainsMono.variable} ${inter.variable} ${geistSans.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="antialiased selection:bg-[#f2503f] selection:text-white">
        <ThemeProvider>
          <AuthProvider>
            {children}
            <StudioSupportFooter />
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
