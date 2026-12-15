"use client";

import Image, { type ImageLoaderProps, type ImageProps } from "next/image";

const CLOUD = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME;

type CloudImageProps = Omit<ImageProps, "src" | "loader" | "width" | "height"> & {
  /** Cloudinary public ID, e.g. "showcase/DTF/BATCH_ab12cd". */
  src: string;
  width: number;
  height: number;
};

/**
 * A Cloudinary image through next/image, cropped to fill width x height.
 *
 * Replaces next-cloudinary's CldImage on the public pages. That component
 * ships Cloudinary's URL builder to the browser (about 45 KB gzipped); this one
 * only builds a URL string. next/image still writes the srcset from `sizes`,
 * and Cloudinary picks the format (f_auto) and quality (q_auto).
 */
export function CloudImage({ src, width, height, alt, ...props }: CloudImageProps) {
  const loader = ({ src: id, width: w, quality }: ImageLoaderProps) =>
    `https://res.cloudinary.com/${CLOUD}/image/upload/c_fill,g_auto,w_${w},h_${Math.round((w * height) / width)},f_auto,q_${quality ?? "auto"}/${id}`;
  return <Image loader={loader} src={src} width={width} height={height} alt={alt} {...props} />;
}
