import type { Metadata, Viewport } from "next";

// Staff pages only: the public site never offers to install the staff app.
export const metadata: Metadata = {
  manifest: "/staff.webmanifest",
  // iPhone reads these, not the manifest, for the home-screen title and look.
  // The home-screen icon is app/(admin)/apple-icon.png.
  appleWebApp: { capable: true, title: "Art 'n Me", statusBarStyle: "default" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0e0e0e" },
  ],
};

export default function AdminLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return <div className="min-h-screen bg-background text-foreground">{children}</div>;
}
