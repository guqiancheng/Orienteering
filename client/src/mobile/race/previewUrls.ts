/**
 * Registry of in-memory photo preview Object URLs. Result/upload pages track
 * their previews here so that exiting a run can release every URL immediately,
 * even before the page unmounts.
 */
const activeUrls = new Set<string>();

export function trackPreviewObjectUrl(url: string): string {
  activeUrls.add(url);
  return url;
}

export function releasePreviewObjectUrl(url: string | null | undefined): void {
  if (!url) {
    return;
  }
  activeUrls.delete(url);
  URL.revokeObjectURL(url);
}

export function releaseAllPreviewObjectUrls(): void {
  for (const url of activeUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Already revoked or unsupported in this environment.
    }
  }
  activeUrls.clear();
}

export function activePreviewObjectUrlCount(): number {
  return activeUrls.size;
}
