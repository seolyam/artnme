import type { Metadata } from "next";
import Navbar from "@/components/layout/Navbar";
import Footer from "@/components/layout/Footer";
import { NotFoundView } from "@/components/landing/NotFoundView";
import { MarkNavigated } from "@/components/landing/MarkNavigated";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false },
};

/** Unmatched URLs anywhere on the site get the public 404, with the site's nav and footer. */
export default function NotFound() {
  return (
    <>
      <a href="#content" className="skip-link">
        Skip to content
      </a>
      <Navbar />
      <div id="content" tabIndex={-1} className="flex-grow outline-none">
        <NotFoundView />
      </div>
      <Footer />
      <MarkNavigated />
    </>
  );
}
