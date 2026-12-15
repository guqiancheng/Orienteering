import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';

export const PHOTO_STORAGE_DIR = 'photos';

export interface PersistedPhoto {
  photoFile: string;
  uri: string;
  webPath: string;
}

export function buildPhotoStoragePath(attemptId: string, ext: string = 'jpg'): string {
  const safeId = attemptId.trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) {
    throw new Error('attemptId must contain at least one alphanumeric character');
  }
  const safeExt = ext.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
  return `${PHOTO_STORAGE_DIR}/${safeId}.${safeExt}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string = 'image/jpeg'): Blob {
  const cleaned = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function ensurePhotosDir(): Promise<void> {
  try {
    await Filesystem.mkdir({
      path: PHOTO_STORAGE_DIR,
      directory: Directory.Data,
      recursive: true,
    });
  } catch {
    // Directory may already exist on Android; ignore EEXIST errors.
  }
}

/**
 * Copies a freshly captured camera file from temporary cache into Directory.Data
 * so Android cache eviction cannot lose un-uploaded checkpoint photos.
 */
export async function persistPhotoToDataDir(
  source: { path?: string; webPath?: string; format?: string },
  attemptId: string,
): Promise<PersistedPhoto> {
  const targetPath = buildPhotoStoragePath(attemptId, source.format || 'jpg');
  await ensurePhotosDir();

  if (source.path) {
    try {
      const copied = await Filesystem.copy({
        from: source.path,
        to: targetPath,
        toDirectory: Directory.Data,
      });
      return {
        photoFile: targetPath,
        uri: copied.uri,
        webPath: Capacitor.convertFileSrc(copied.uri),
      };
    } catch (copyErr) {
      if (!source.webPath) {
        throw copyErr;
      }
      // Fallback to webPath fetch + writeFile if absolute/content URI copy fails on a device.
    }
  }

  if (source.webPath) {
    const resp = await fetch(source.webPath);
    if (!resp.ok) {
      throw new Error(`Failed to read captured photo from webPath (HTTP ${resp.status})`);
    }
    const base64 = arrayBufferToBase64(await resp.arrayBuffer());
    const written = await Filesystem.writeFile({
      path: targetPath,
      directory: Directory.Data,
      data: base64,
      recursive: true,
    });
    return {
      photoFile: targetPath,
      uri: written.uri,
      webPath: Capacitor.convertFileSrc(written.uri),
    };
  }

  throw new Error('Captured photo has neither path nor webPath');
}

export async function readPhotoAsBase64(photoFile: string): Promise<string> {
  const res = await Filesystem.readFile({
    path: photoFile,
    directory: Directory.Data,
  });
  if (typeof res.data !== 'string') {
    return arrayBufferToBase64(await res.data.arrayBuffer());
  }
  return res.data;
}

export async function readPhotoAsBlob(
  photoFile: string,
  mimeType: string = 'image/jpeg',
): Promise<Blob> {
  const base64 = await readPhotoAsBase64(photoFile);
  return base64ToBlob(base64, mimeType);
}

export async function getPhotoWebPath(photoFile: string): Promise<string> {
  const { uri } = await Filesystem.getUri({
    path: photoFile,
    directory: Directory.Data,
  });
  return Capacitor.convertFileSrc(uri);
}

export async function deletePersistedPhoto(photoFile: string): Promise<void> {
  try {
    await Filesystem.deleteFile({
      path: photoFile,
      directory: Directory.Data,
    });
  } catch {
    // Ignore if already deleted.
  }
}

/**
 * Lists every checkpoint photo currently stored under `photos/` in
 * Directory.Data, including staged/camera-recovered files that the race store
 * no longer references. Missing directory means nothing to clean.
 */
export async function listPersistedPhotos(): Promise<string[]> {
  try {
    const result = await Filesystem.readdir({
      path: PHOTO_STORAGE_DIR,
      directory: Directory.Data,
    });
    return (result.files ?? [])
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
      .map((name) => (name.includes('/') ? name : `${PHOTO_STORAGE_DIR}/${name}`));
  } catch {
    return [];
  }
}

function isFileNotFoundError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /not exist|does not exist|enoent|no such file/i.test(text);
}

/**
 * Deletes one checkpoint photo and reports failures to the caller. A file that
 * is already gone counts as deleted (idempotent retry); any other storage error
 * throws so exit cleanup can stop and ask the player to retry.
 */
export async function deletePersistedPhotoStrict(photoFile: string): Promise<void> {
  try {
    await Filesystem.deleteFile({
      path: photoFile,
      directory: Directory.Data,
    });
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
  }
}
