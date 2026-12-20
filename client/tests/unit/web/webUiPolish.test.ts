import { describe, expect, it } from 'vitest';
import { formatTrackPreviewOwner } from '../../../src/web/pages/CoachAnalysisPage';
import { formatEntryModeLabel } from '../../../src/web/pages/TelemetryBento';

describe('V2-WEB-UI-POLISH helpers', () => {
  it('formats track preview owner from race run mapping with fallback', () => {
    const owners = {
      101: { bib: '001', player_name: '林远' },
      102: { bib: null, player_name: '周岚' },
      103: { bib: '003', player_name: '' },
    };
    expect(formatTrackPreviewOwner({ owner_type: 'RACE', owner_id: 101 }, owners)).toBe(
      '#001 林远',
    );
    expect(formatTrackPreviewOwner({ owner_type: 'RACE', owner_id: 102 }, owners)).toBe('周岚');
    expect(formatTrackPreviewOwner({ owner_type: 'RACE', owner_id: 103 }, owners)).toBe('#003');
    expect(formatTrackPreviewOwner({ owner_type: 'RACE', owner_id: 999 }, owners)).toBe('#999');
    expect(formatTrackPreviewOwner({ owner_type: 'TRAINING', owner_id: 101 }, owners)).toBe(
      '#101',
    );
  });

  it('formats entry mode labels without mislabeling unknown values as guest', () => {
    expect(formatEntryModeLabel('MEMBER')).toBe('队员模式');
    expect(formatEntryModeLabel('LIGHTWEIGHT')).toBe('轻量模式');
    expect(formatEntryModeLabel(null)).toBe('—');
    expect(formatEntryModeLabel(undefined)).toBe('—');
  });
});
