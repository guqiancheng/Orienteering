import type { OrienteeringApiClient } from './client';
import type { components } from './schema';

export type SurveyCollectionUploadRequest =
  components['schemas']['SurveyCollectionUploadRequest'];
export type SurveyCollectionUploadResponse =
  components['schemas']['SurveyCollectionUploadResponse'];

/**
 * IMG-3 uploads offline survey collections to the event-admin scope.
 *
 * IMG-1 published the DTOs but not the routes; IMG-2 owns the server endpoint.
 * The template lives here so the client has exactly one place to adjust when the
 * generated `schema.d.ts` starts carrying the path.
 */
export const SURVEY_COLLECTION_UPLOAD_PATH = '/api/v1/events/{id}/survey-collections';

export interface SurveyUploadApi {
  upload(
    eventId: number,
    token: string,
    body: SurveyCollectionUploadRequest,
  ): Promise<SurveyCollectionUploadResponse>;
}

export function createSurveyUploadApi(client: OrienteeringApiClient): SurveyUploadApi {
  return {
    upload(eventId, token, body) {
      return client.requestUnchecked<SurveyCollectionUploadResponse>(
        'post',
        SURVEY_COLLECTION_UPLOAD_PATH,
        { pathParams: { id: eventId }, token, body },
      );
    },
  };
}
