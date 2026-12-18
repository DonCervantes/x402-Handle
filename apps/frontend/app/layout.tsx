import type { Metadata, Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import { Geist, Geist_Mono, Space_Grotesk } from "next/font/google";
import { ProvidersContextProvider } from "./providers";
import { DemoModeBanner } from "@/components/setup/DemoModeBanner";
import { getBffDataMode } from "@/lib/api/client";
import "./globals.css";

const geist = Geist({
  variable: "--font-geist",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
});

const spaceGrotesk = Space_Grotesk({
  variable: "--font-space-grotesk",
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  display: "swap",
});

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://demo.flovia402.com";
const siteName = "HANDLE";
const siteTitle = "HANDLE — Turn x402 / MPP payments into decisions";
const siteDescription =
  "Co-usage discovery for agent-driven API economies. HANDLE turns on-chain x402 / MPP payments into product decisions.";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: siteTitle,
    template: "%s — HANDLE",
  },
  description: siteDescription,
  applicationName: siteName,
  openGraph: {
    type: "website",
    siteName,
    title: siteTitle,
    description: siteDescription,
    url: "/",
    locale: "en_US",
    images: [
      {
        url: "/opengraph-image",
        width: 1200,
        height: 630,
        alt: siteTitle,
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: siteTitle,
    description: siteDescription,
    images: ["/twitter-image"],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const bffDataMode = await getBffDataMode();

  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${spaceGrotesk.variable}`}>
      <body>
        <ProvidersContextProvider>
          <DemoModeBanner fixtureMode={bffDataMode === "fixture"} />
          {children}
        </ProvidersContextProvider>
        <Analytics />
      </body>
    </html>
  );
}
