import type { Metadata, Viewport } from "next";

// Staff pages only: the public site never offers to install the staff app.
export const metadata: Metadata = {
  manifest: "/staff.webmanifest",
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
