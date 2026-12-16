"use client";

import ReactDOM from "react-dom";

/**
 * Opens the connection to Cloudinary while the HTML is still parsing, so the first
 * image (the hero proof, the first portfolio card) doesn't also pay DNS + TLS.
 * React hoists the <link rel="preconnect"> into <head>.
 */
export function PreconnectCloudinary() {
  ReactDOM.preconnect("https://res.cloudinary.com");
  return null;
}
