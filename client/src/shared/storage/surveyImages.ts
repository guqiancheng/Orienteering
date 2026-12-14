import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';

/**
 * Read-only reference pictures attached to an offline survey collection.
 * Files live in Directory.Data next to the checkpoint photos so Android cache
 * eviction cannot remove them while the collection is still un-uploaded.
 */
export const SURVEY_REFERENCE_DIR = 'survey-reference';

export interface SurveyReferenceFile {
  file: string;
  mimeType: string;
  webPath: string;
}

function mimeTypeForFormat(format: string | undefined): string {
  return format === 'png' ? 'image/png' : 'image/jpeg';
}

function extensionForFormat(format: string | undefined): string {
  return format === 'png' ? 'png' : 'jpg';
}

export function buildSurveyReferencePath(
  batchId: string,
  format: string | undefined,
  now: number = Date.now(),
): string {
  const safeBatch = batchId.trim().replace(/[^a-z0-9_-]/gi, '');
  if (!safeBatch) {
    throw new Error('batchId must contain at least one alphanumeric character');
  }
  return `${SURVEY_REFERENCE_DIR}/${safeBatch}-${now}.${extensionForFormat(format)}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

async function ensureReferenceDir(): Promise<void> {
  try {
    await Filesystem.mkdir({
      path: SURVEY_REFERENCE_DIR,
      directory: Directory.Data,
      recursive: true,
    });
  } catch {
    // Already exists on Android; ignore EEXIST.
  }
}

export async function persistSurveyReferenceFile(
  source: { path?: string; webPath?: string; format?: string },
  batchId: string,
  now: number = Date.now(),
): Promise<SurveyReferenceFile> {
  const targetPath = buildSurveyReferencePath(batchId, source.format, now);
  await ensureReferenceDir();

  if (source.path) {
    try {
      const copied = await Filesystem.copy({
        from: source.path,
        to: targetPath,
        toDirectory: Directory.Data,
      });
      return {
        file: targetPath,
        mimeType: mimeTypeForFormat(source.format),
        webPath: Capacitor.convertFileSrc(copied.uri),
      };
    } catch (copyError) {
      if (!source.webPath) {
        throw copyError;
      }
      // Fall back to reading the webPath when a content:// copy fails on a device.
    }
  }

  if (source.webPath) {
    const response = await fetch(source.webPath);
    if (!response.ok) {
      throw new Error(`Failed to read the selected picture (HTTP ${response.status})`);
    }
    const base64 = arrayBufferToBase64(await response.arrayBuffer());
    const written = await Filesystem.writeFile({
      path: targetPath,
      directory: Directory.Data,
      data: base64,
      recursive: true,
    });
    return {
      file: targetPath,
      mimeType: mimeTypeForFormat(source.format),
      webPath: Capacitor.convertFileSrc(written.uri),
    };
  }

  throw new Error('Selected picture has neither path nor webPath');
}

/** Copies the picture to a new batch id so deleting either collection is safe. */
export async function copySurveyReferenceFile(
  file: string,
  batchId: string,
  now: number = Date.now(),
): Promise<string> {
  const extension = file.includes('.') ? file.slice(file.lastIndexOf('.') + 1) : 'jpg';
  const targetPath = buildSurveyReferencePath(batchId, extension === 'png' ? 'png' : 'jpg', now);
  await ensureReferenceDir();
  await Filesystem.copy({
    from: file,
    to: targetPath,
    toDirectory: Directory.Data,
  });
  return targetPath;
}

export async function getSurveyReferenceWebPath(file: string): Promise<string> {
  const { uri } = await Filesystem.getUri({
    path: file,
    directory: Directory.Data,
  });
  return Capacitor.convertFileSrc(uri);
}

export async function deleteSurveyReferenceFile(file: string): Promise<void> {
  try {
    await Filesystem.deleteFile({ path: file, directory: Directory.Data });
  } catch {
    // Deleting an already missing file is equivalent to removing the reference.
  }
}
