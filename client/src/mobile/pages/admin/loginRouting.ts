import type { components } from '../../../shared/api/schema';

type EventStatus = components['schemas']['EventStatus'];

export type AdminLandingTarget = 'survey' | 'monitor';

/**
 * Draft events only have offline survey work; published/ended events open the
 * field monitor as before. Unknown status (e.g. an older stored session) keeps
 * the historical monitor landing.
 */
export function resolveAdminLanding(status: EventStatus | null | undefined): AdminLandingTarget {
  return status === 'DRAFT' ? 'survey' : 'monitor';
}
