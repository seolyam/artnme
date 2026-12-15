import type { Metadata } from "next";
import { Inter, Merriweather, Outfit } from "next/font/google";
import { StudioAiProvider } from "@/components/customizer/studio-ai";
import { aiPublicEnabled } from "@/lib/ai/flags";

// The 3D Studio's "Add text" fonts (Space Grotesk already comes from the root layout).
// Only this page downloads them. See lib/customizer/fonts.ts.
const inter = Inter({ subsets: ["latin"], variable: "--font-studio-inter" });
const outfit = Outfit({ subsets: ["latin"], variable: "--font-studio-outfit" });
// Variable font: one file covers every weight (300-900), so the build fetches 1 file, not 3.
const merriweather = Merriweather({ subsets: ["latin"], variable: "--font-studio-merriweather" });

export const metadata: Metadata = {
  title: "3D Studio",
  description:
    "Design your shirt in 3D: pick a blank, add your logo and text, spin it 360° and send the mockup straight to an Art 'n Me quote.",
  alternates: { canonical: "/customizer" },
};

export default function CustomizerLayout({ children }: { children: React.ReactNode }) {
  return (
    <div data-studio-fonts className={`contents ${inter.variable} ${outfit.variable} ${merriweather.variable}`}>
      {/* Icon font used only by the studio's panels; React hoists it into <head>.
          It used to load, render-blocking, on every page of the site. */}
      <link
        rel="stylesheet"
        href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@24,400,0,0"
        precedence="default"
      />
      <StudioAiProvider enabled={aiPublicEnabled()}>{children}</StudioAiProvider>
    </div>
  );
}
