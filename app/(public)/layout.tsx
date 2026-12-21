import Navbar from "@/components/layout/Navbar";
import Footer from "@/components/layout/Footer";
import { SiteTour } from "@/components/tour/site-tour";
import { PreconnectCloudinary } from "@/components/landing/PreconnectCloudinary";
import { SiteAnalytics } from "@/components/analytics/SiteAnalytics";

export default function PublicLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <>
      <PreconnectCloudinary />
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      <Navbar />
      <div id="content" tabIndex={-1} className="flex-grow outline-none">
        {children}
      </div>
      <Footer />
      <SiteTour />
      <SiteAnalytics />
    </>
  );
}
