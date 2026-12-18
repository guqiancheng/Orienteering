import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  AthletesPage,
  IMPORT_STATUS_META,
  ImportResultPanel,
  buildAthleteUpdatePayload,
  isValidMemberCode,
  normalizeMemberCode,
  summarizeAthletes,
  validateAthleteCreateDraft,
  validateAthleteEditDraft,
  validateAthletePin,
} from '../../../src/web/pages/AthletesPage';
import type { AdminAthlete, AthleteImportResult } from '../../../src/web/pages/adminApi';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location: { origin: 'http://192.0.2.10:15533', hostname: '192.0.2.10' },
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, String(value));
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    },
  }));
}

function makeAthlete(overrides: Partial<AdminAthlete> & Pick<AdminAthlete, 'id'>): AdminAthlete {
  return {
    member_code: `M${overrides.id}`,
    name: `队员${overrides.id}`,
    group_name: null,
    is_active: true,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    token_version: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('athlete form helpers', () => {
  it('normalizes member codes and enforces the shared character rules', () => {
    expect(normalizeMemberCode('  a001-_. ')).toBe('A001-_.');
    expect(isValidMemberCode(' a001 ')).toBe(true);
    expect(isValidMemberCode('A_01-x')).toBe(true);
    expect(isValidMemberCode('')).toBe(false);
    expect(isValidMemberCode('A 01')).toBe(false);
    expect(isValidMemberCode('中文编号')).toBe(false);
    expect(isValidMemberCode('A'.repeat(65))).toBe(false);
  });

  it('validates the create draft field by field', () => {
    expect(
      validateAthleteCreateDraft({ memberCode: 'a001', name: ' 张三 ', groupName: '', pin: '1234' }),
    ).toEqual({});

    const errors = validateAthleteCreateDraft({
      memberCode: 'a 1',
      name: '   ',
      groupName: 'g'.repeat(65),
      pin: '123',
    });
    expect(errors.memberCode).toContain('仅支持大写字母、数字、下划线与连字符');
    expect(errors.name).toBe('请输入姓名。');
    expect(errors.groupName).toBe('组别不能超过 64 个字符。');
    expect(errors.pin).toBe('初始口令需为 4 到 32 个字符。');
  });

  it('validates edit drafts and reset PIN length boundaries', () => {
    expect(validateAthleteEditDraft({ name: '张三', groupName: 'A组' })).toEqual({});
    expect(validateAthleteEditDraft({ name: '', groupName: '' }).name).toBe('请输入姓名。');
    expect(validateAthleteEditDraft({ name: '张'.repeat(101), groupName: '' }).name).toContain(
      '100 个字符',
    );
    expect(validateAthleteEditDraft({ name: '张三', groupName: 'g'.repeat(65) }).groupName).toContain(
      '64 个字符',
    );
    expect(validateAthletePin('123')).toContain('4 到 32');
    expect(validateAthletePin('1234')).toBeUndefined();
    expect(validateAthletePin('1'.repeat(32))).toBeUndefined();
    expect(validateAthletePin('1'.repeat(33))).toContain('4 到 32');
  });

  it('builds minimal patch payloads and sends null to clear a group', () => {
    const athlete = makeAthlete({ id: 7, name: '张三', group_name: 'A组' });
    expect(buildAthleteUpdatePayload(athlete, { name: ' 张三 ', groupName: 'A组' })).toBeNull();
    expect(buildAthleteUpdatePayload(athlete, { name: '李四', groupName: 'A组' })).toEqual({
      name: '李四',
    });
    expect(buildAthleteUpdatePayload(athlete, { name: '张三', groupName: '' })).toEqual({
      group_name: null,
    });
    expect(buildAthleteUpdatePayload(athlete, { name: '张三', groupName: 'B组' })).toEqual({
      group_name: 'B组',
    });
    const ungrouped = makeAthlete({ id: 8, name: '王五', group_name: null });
    expect(buildAthleteUpdatePayload(ungrouped, { name: '王五', groupName: '' })).toBeNull();
  });

  it('summarizes athlete counts and groups', () => {
    const athletes = [
      makeAthlete({ id: 1, group_name: 'A组', is_active: true }),
      makeAthlete({ id: 2, group_name: 'A组', is_active: false }),
      makeAthlete({ id: 3, group_name: 'B组', is_active: true }),
      makeAthlete({ id: 4, group_name: null, is_active: false }),
    ];
    expect(summarizeAthletes(athletes)).toEqual({ total: 4, active: 2, inactive: 2, groups: 2 });
  });

  it('maps every import row status to a visible label and tone', () => {
    expect(IMPORT_STATUS_META.CREATED).toEqual({ label: '已创建', tone: 'success' });
    expect(IMPORT_STATUS_META.SKIPPED).toEqual({ label: '已跳过', tone: 'warning' });
    expect(IMPORT_STATUS_META.ERROR).toEqual({ label: '错误', tone: 'danger' });
    expect(IMPORT_STATUS_META.UPDATED).toEqual({ label: '已更新', tone: 'neutral' });
  });
});

describe('athletes page rendering', () => {
  it('keeps creation and CSV import forms inside the tactical shell with stable field ids', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/athletes']}>
        <AthletesPage />
      </MemoryRouter>,
    );

    expect(html).toContain('web-tactical');
    expect(html).toContain('队员管理');
    expect(html).toContain('href="/athletes"');
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/athletes"/);
    expect(html).toContain('id="athlete-member-code"');
    expect(html).toContain('id="athlete-name"');
    expect(html).toContain('id="athlete-group"');
    expect(html).toContain('id="athlete-pin"');
    expect(html).toContain('id="athlete-csv-file"');
    expect(html).toContain('member_code,name,group_name,pin');
    expect(html).toContain('正在加载队员列表…');
  });

  it('renders per-row CSV import feedback with row numbers, status and reasons', () => {
    const result: AthleteImportResult = {
      total_rows: 4,
      created_count: 1,
      updated_count: 0,
      skipped_count: 1,
      error_count: 2,
      rows: [
        { row: 1, member_code: 'A001', name: '张三', group_name: 'A组', status: 'CREATED', message: null },
        {
          row: 2,
          member_code: 'A001',
          name: '重复',
          group_name: null,
          status: 'ERROR',
          message: 'duplicate member_code in CSV',
        },
        {
          row: 3,
          member_code: 'B002',
          name: '李四',
          group_name: null,
          status: 'SKIPPED',
          message: 'member_code already exists; skipped',
        },
        {
          row: 4,
          member_code: 'BAD!',
          name: '坏行',
          group_name: null,
          status: 'ERROR',
          message: 'member_code must match ^[A-Z0-9_-]+$',
        },
      ],
    };
    const html = renderToStaticMarkup(<ImportResultPanel result={result} />);

    expect(html).toContain('总行数');
    expect(html).toContain('已创建');
    expect(html).toContain('已跳过');
    expect(html).toContain('错误');
    expect(html).toContain('data-import-status="CREATED"');
    expect(html).toContain('data-import-status="SKIPPED"');
    expect(html.match(/data-import-status="ERROR"/g)).toHaveLength(2);
    expect(html).toContain('data-import-status="SKIPPED"');
    expect(html).toContain('duplicate member_code in CSV');
    expect(html).toContain('member_code already exists; skipped');
    expect(html).toContain('member_code must match ^[A-Z0-9_-]+$');
    expect(html).toContain('张三');
    expect(html).toContain('李四');
    expect(html).toContain('BAD!');
  });

  it('shows an empty CSV hint when the import has no data rows', () => {
    const html = renderToStaticMarkup(
      <ImportResultPanel
        result={{
          total_rows: 0,
          created_count: 0,
          updated_count: 0,
          skipped_count: 0,
          error_count: 0,
          rows: [],
        }}
      />,
    );
    expect(html).toContain('CSV 中没有数据行。');
  });
});
