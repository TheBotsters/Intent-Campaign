/**
 * A short content digest for change detection (not security): two FNV-1a
 * 32-bit hashes over the UTF-16 code units, with different offsets, as 16
 * hex characters. The Swift host computes the same digest
 * (ContentDigest in CoreWorker.swift) to check that resolutions.json did not change
 * between a read and a write.
 */
export function contentDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x01000193);
    b = Math.imul(b ^ unit, 0x01000193);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** The digest of an optional document; a missing document has its own value. */
export function documentDigest(text: string | null): string {
  return text === null ? "none" : contentDigest(text);
}
