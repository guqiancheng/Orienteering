import {
  Camera,
  CameraResultType,
  CameraSource,
  type ImageOptions,
  type Photo,
  type PermissionStatus,
} from '@capacitor/camera';
import { Capacitor } from '@capacitor/core';
import { persistPhotoToDataDir, type PersistedPhoto } from './files';

/**
 * Matches docs/TECH_PLAN.md §4.5:
 * quality: 70, width: 1280, correctOrientation: true, URI result copied to Directory.Data.
 */
export const CAMERA_CAPTURE_OPTIONS: ImageOptions = {
  quality: 70,
  width: 1280,
  correctOrientation: true,
  resultType: CameraResultType.Uri,
  source: CameraSource.Camera,
  allowEditing: false,
  saveToGallery: false,
};

export interface CapturedCheckpointPhoto extends PersistedPhoto {
  mimeType: string;
}

export async function ensureCameraPermission(): Promise<{
  granted: boolean;
  state: PermissionStatus['camera'] | 'unavailable';
}> {
  if (!Capacitor.isNativePlatform()) {
    return { granted: true, state: 'granted' };
  }
  try {
    const current = await Camera.checkPermissions();
    if (current.camera === 'granted') {
      return { granted: true, state: 'granted' };
    }
    const requested = await Camera.requestPermissions({ permissions: ['camera'] });
    return {
      granted: requested.camera === 'granted',
      state: requested.camera,
    };
  } catch {
    return { granted: false, state: 'denied' };
  }
}

export async function captureCheckpointPhoto(
  attemptId: string,
): Promise<CapturedCheckpointPhoto> {
  const perm = await ensureCameraPermission();
  if (!perm.granted) {
    throw new Error('CAMERA_PERMISSION_DENIED');
  }

  const photo = await Camera.getPhoto(CAMERA_CAPTURE_OPTIONS);
  return persistCheckpointPhoto(photo, attemptId);
}

export async function persistCheckpointPhoto(
  photo: Pick<Photo, 'path' | 'webPath'> & { format?: string },
  attemptId: string,
): Promise<CapturedCheckpointPhoto> {
  const persisted = await persistPhotoToDataDir(
    {
      path: photo.path,
      webPath: photo.webPath,
      format: photo.format || 'jpg',
    },
    attemptId,
  );

  const format = (photo.format || 'jpeg').toLowerCase();
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';

  return {
    ...persisted,
    mimeType,
  };
}
