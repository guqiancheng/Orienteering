import { describe, expect, it } from 'vitest';
import { resolveAdminLanding } from './loginRouting';

describe('resolveAdminLanding', () => {
  it('routes draft events straight to the offline survey page', () => {
    expect(resolveAdminLanding('DRAFT')).toBe('survey');
  });

  it('keeps published/ended/unknown events on the field monitor', () => {
    expect(resolveAdminLanding('PUBLISHED')).toBe('monitor');
    expect(resolveAdminLanding('ENDED')).toBe('monitor');
    expect(resolveAdminLanding(null)).toBe('monitor');
    expect(resolveAdminLanding(undefined)).toBe('monitor');
  });
});
