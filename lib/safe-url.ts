/** The URL when it is a well-formed https:// link, else null. For links we
 *  open from staff pages that came from stored or customer-supplied text. */
export function httpsUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
