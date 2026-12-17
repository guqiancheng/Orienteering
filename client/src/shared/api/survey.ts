import { OrienteeringApiClient } from './client';
import type { components } from './schema';

type SurveyCollectionUploadRequest =
  components['schemas']['SurveyCollectionUploadRequest'];
type SurveyCollectionUploadResponse =
  components['schemas']['SurveyCollectionUploadResponse'];

/**
 * IMG-3 uploads offline survey collections to the event-admin scope.
 *
 * IMG-1 published the DTOs but not the routes; IMG-2 owns the server endpoint.
 * The template lives here so the client has exactly one place to adjust when the
 * generated `schema.d.ts` starts carrying the path.
 */
const SURVEY_COLLECTION_UPLOAD_PATH = '/api/v1/events/{id}/survey-collections';

/** Resolve the same-origin web default to a concrete destination. */
export function resolveRequestBase(raw: string): string | null {
  try {
    const url = new URL(raw.trim() || globalThis.location?.origin);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || raw.includes('?') || raw.includes('#')
    ) return null;
    let href = url.href;
    while (href.endsWith('/')) {
      href = href.slice(0, -1);
    }
    return href;
  } catch {
    return null;
  }
}

/** The local store folds keys to lowercase. Encode case-sensitive base paths losslessly. */
export function surveyServerKey(baseUrl: string): string {
  const origin = new URL(baseUrl).origin;
  if (baseUrl === origin) return origin;
  const encoded = Array.from(baseUrl, (char) => char.charCodeAt(0).toString(16).padStart(2, '0'));
  return `survey-url:${encoded.join('')}`;
}

export function createFixedDestinationClient(baseUrl: string): OrienteeringApiClient {
  return new OrienteeringApiClient({
    baseUrl,
    fetchImpl: (url, init) => globalThis.fetch(url, { ...init, redirect: 'error' }),
  });
}

export interface SurveyUploadApi {
  upload(
    eventId: number,
    token: string,
    body: SurveyCollectionUploadRequest,
    baseUrl: string,
  ): Promise<SurveyCollectionUploadResponse>;
}

export const surveyUploadApi: SurveyUploadApi = {
  upload(eventId, token, body, baseUrl) {
    return createFixedDestinationClient(baseUrl).requestUnchecked<SurveyCollectionUploadResponse>(
      'post',
      SURVEY_COLLECTION_UPLOAD_PATH,
      { pathParams: { id: eventId }, token, body },
    );
  },
};
