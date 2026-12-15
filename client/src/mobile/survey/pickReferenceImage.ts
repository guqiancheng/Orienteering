import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import {
  persistSurveyReferenceFile,
  type SurveyReferenceFile,
} from '../../shared/storage/surveyImages';

export type PickedSurveyReference = SurveyReferenceFile;

function isCameraCancel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /cancel/i.test(message);
}

/**
 * Lets the surveyor attach one reference picture from the device gallery.
 * The picture is copied into app storage and only ever displayed read-only.
 */
export async function pickSurveyReferenceImage(
  batchId: string,
): Promise<PickedSurveyReference | null> {
  let photo: Awaited<ReturnType<typeof Camera.getPhoto>>;
  try {
    photo = await Camera.getPhoto({
      source: CameraSource.Photos,
      resultType: CameraResultType.Uri,
      quality: 85,
      width: 2048,
      correctOrientation: true,
    });
  } catch (error) {
    if (isCameraCancel(error)) return null;
    throw error;
  }
  return persistSurveyReferenceFile(photo, batchId);
}
