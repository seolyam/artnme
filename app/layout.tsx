import type { Metadata } from "next";
import { Space_Grotesk, Manrope, JetBrains_Mono } from "next/font/google";
import { ThemeProvider } from "@/components/theme-provider";
import { MotionProvider } from "@/components/motion/motion-provider";
import { AuthHashRedirect } from "@/components/auth-hash-redirect";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  variable: "--font-space-grotesk",
  subsets: ["latin"],
});

const manrope = Manrope({
  variable: "--font-manrope",
  subsets: ["latin"],
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://artnme.vercel.app"),
  title: {
    default: "Art 'n Me · Digital printing in Silay City",
    template: "%s · Art 'n Me",
  },
  description:
    "Art 'n Me prints DTF shirts, sublimation jerseys, mugs and tarpaulins in Silay City, Negros Occidental. Get a quote online or design your shirt in 3D.",
  openGraph: {
    images: ["/images/og-image.jpg"],
  },
  twitter: {
    images: ["/images/og-image.jpg"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${spaceGrotesk.variable} ${manrope.variable} ${jetbrainsMono.variable}`}
    >
      <body className="antialiased bg-background text-foreground min-h-screen flex flex-col">
        <ThemeProvider
          attribute="class"
          defaultTheme="dark"
          enableSystem={false}
          disableTransitionOnChange
        >
          <MotionProvider>{children}</MotionProvider>
          <AuthHashRedirect />
        </ThemeProvider>
      </body>
    </html>
  );
}
