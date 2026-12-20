import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  Ban,
  CheckCircle2,
  Download,
  KeyRound,
  Pencil,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { Badge, Button, Card, Dialog, Field, Input } from '../../shared/ui';
import { MetricTile, MotionGrid, MotionGridItem, SpotlightCard } from '../ui';
import { athleteHistoryPath } from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  createAdminAthlete,
  importAdminAthletes,
  listAdminAthletes,
  updateAdminAthlete,
  type AdminAthlete,
  type AthleteImportResult,
  type AthleteImportRowStatus,
  type UpdateAthleteBody,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { formatTimestamp } from './view';

export const MEMBER_CODE_PATTERN = /^[A-Z0-9_-]{1,64}$/;

export function normalizeMemberCode(value: string): string {
  return value.trim().toUpperCase();
}

export function isValidMemberCode(value: string): boolean {
  return MEMBER_CODE_PATTERN.test(normalizeMemberCode(value));
}

export interface AthleteCreateDraft {
  memberCode: string;
  name: string;
  groupName: string;
  pin: string;
}

export interface AthleteEditDraft {
  name: string;
  groupName: string;
}

export interface AthleteFormErrors {
  memberCode?: string;
  name?: string;
  groupName?: string;
  pin?: string;
}

export function validateAthleteCreateDraft(draft: AthleteCreateDraft): AthleteFormErrors {
  const errors: AthleteFormErrors = {};
  const code = normalizeMemberCode(draft.memberCode);
  if (!code) errors.memberCode = '请输入队员编号。';
  else if (!isValidMemberCode(code)) {
    errors.memberCode = '队员编号仅支持大写字母、数字、下划线与连字符，长度 1–64 位。';
  }
  const name = draft.name.trim();
  if (!name) errors.name = '请输入姓名。';
  else if (name.length > 100) errors.name = '姓名不能超过 100 个字符。';
  if (draft.groupName.trim().length > 64) errors.groupName = '组别不能超过 64 个字符。';
  if (draft.pin.length < 4 || draft.pin.length > 32) {
    errors.pin = '初始口令需为 4 到 32 个字符。';
  }
  return errors;
}

export function validateAthleteEditDraft(draft: AthleteEditDraft): AthleteFormErrors {
  const errors: AthleteFormErrors = {};
  const name = draft.name.trim();
  if (!name) errors.name = '请输入姓名。';
  else if (name.length > 100) errors.name = '姓名不能超过 100 个字符。';
  if (draft.groupName.trim().length > 64) errors.groupName = '组别不能超过 64 个字符。';
  return errors;
}

export function validateAthletePin(pin: string): string | undefined {
  if (pin.length < 4 || pin.length > 32) return '新口令需为 4 到 32 个字符。';
  return undefined;
}

/** Only sends fields that actually changed; clearing the group sends an explicit null. */
export function buildAthleteUpdatePayload(
  athlete: Pick<AdminAthlete, 'name' | 'group_name'>,
  draft: AthleteEditDraft,
): UpdateAthleteBody | null {
  const payload: UpdateAthleteBody = {};
  const name = draft.name.trim();
  const group = draft.groupName.trim();
  if (name !== athlete.name) payload.name = name;
  if ((group || null) !== (athlete.group_name ?? null)) payload.group_name = group || null;
  return Object.keys(payload).length > 0 ? payload : null;
}

export const IMPORT_STATUS_META: Record<
  AthleteImportRowStatus,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }
> = {
  CREATED: { label: '已创建', tone: 'success' },
  UPDATED: { label: '已更新', tone: 'neutral' },
  SKIPPED: { label: '已跳过', tone: 'warning' },
  ERROR: { label: '错误', tone: 'danger' },
};

export interface AthleteSummary {
  total: number;
  active: number;
  inactive: number;
  groups: number;
}

export function summarizeAthletes(athletes: AdminAthlete[]): AthleteSummary {
  const groups = new Set<string>();
  let active = 0;
  for (const athlete of athletes) {
    if (athlete.is_active) active += 1;
    if (athlete.group_name) groups.add(athlete.group_name);
  }
  return { total: athletes.length, active, inactive: athletes.length - active, groups: groups.size };
}

export function AthleteStatusBadge({ athlete }: { athlete: Pick<AdminAthlete, 'is_active'> }) {
  return athlete.is_active ? (
    <Badge tone="success">启用中</Badge>
  ) : (
    <Badge tone="neutral">已停用</Badge>
  );
}

export function ImportResultPanel({ result }: { result: AthleteImportResult }) {
  const rows = result.rows ?? [];
  return (
    <div className="grid gap-3" aria-live="polite">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile label="总行数" value={result.total_rows} unit="行" tone="default" />
        <MetricTile label="已创建" value={result.created_count} unit="人" tone="green" />
        <MetricTile label="已跳过" value={result.skipped_count} unit="行" tone="amber" />
        <MetricTile label="错误" value={result.error_count} unit="行" tone="danger" />
      </div>
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
          CSV 中没有数据行。
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-tactical-border text-tactical-muted">
                <th scope="col" className="py-2 pr-4">
                  行号
                </th>
                <th scope="col" className="py-2 pr-4">
                  队员编号
                </th>
                <th scope="col" className="py-2 pr-4">
                  姓名
                </th>
                <th scope="col" className="py-2 pr-4">
                  组别
                </th>
                <th scope="col" className="py-2 pr-4">
                  结果
                </th>
                <th scope="col" className="py-2 pr-4">
                  原因
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const meta = IMPORT_STATUS_META[row.status];
                return (
                  <tr
                    key={row.row}
                    data-import-status={row.status}
                    className="border-b border-tactical-divider last:border-b-0"
                  >
                    <td className="py-3 pr-4 align-top tabular-nums">{row.row}</td>
                    <td className="py-3 pr-4 align-top">{row.member_code ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">{row.name ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">{row.group_name ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                    </td>
                    <td className="py-3 pr-4 align-top">{row.message ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const EMPTY_CREATE_DRAFT: AthleteCreateDraft = {
  memberCode: '',
  name: '',
  groupName: '',
  pin: '',
};

const EMPTY_EDIT_DRAFT: AthleteEditDraft = { name: '', groupName: '' };

export function AthletesPage() {
  const reportFailure = useAdminFailure();
  const [athletes, setAthletes] = useState<AdminAthlete[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [createDraft, setCreateDraft] = useState<AthleteCreateDraft>(EMPTY_CREATE_DRAFT);
  const [createErrors, setCreateErrors] = useState<AthleteFormErrors>({});
  const [creating, setCreating] = useState(false);

  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<AthleteImportResult | null>(null);

  const [editTarget, setEditTarget] = useState<AdminAthlete | null>(null);
  const [editDraft, setEditDraft] = useState<AthleteEditDraft>(EMPTY_EDIT_DRAFT);
  const [editErrors, setEditErrors] = useState<AthleteFormErrors>({});
  const [savingEdit, setSavingEdit] = useState(false);

  const [resetTarget, setResetTarget] = useState<AdminAthlete | null>(null);
  const [resetPin, setResetPin] = useState('');
  const [resetError, setResetError] = useState<string | undefined>(undefined);
  const [savingReset, setSavingReset] = useState(false);

  const [deactivateTarget, setDeactivateTarget] = useState<AdminAthlete | null>(null);
  const [rowBusyId, setRowBusyId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('ALL');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setAthletes(await listAdminAthletes());
    } catch (err) {
      setAthletes([]);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const summary = useMemo(() => summarizeAthletes(athletes), [athletes]);
  const availableGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const athlete of athletes) {
      if (athlete.group_name) groups.add(athlete.group_name);
    }
    return Array.from(groups).sort();
  }, [athletes]);
  const filteredAthletes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return athletes.filter((athlete) => {
      if (groupFilter !== 'ALL') {
        const g = athlete.group_name ?? '';
        if (groupFilter === '__NONE__' ? g !== '' : g !== groupFilter) return false;
      }
      if (!q) return true;
      return (
        athlete.member_code.toLowerCase().includes(q) ||
        athlete.name.toLowerCase().includes(q)
      );
    });
  }, [athletes, groupFilter, searchQuery]);
  const handleDownloadCsvTemplate = useCallback(() => {
    const csv = 'member_code,name,group_name,pin\nA001,示例队员,男子组,1234\n';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'athletes-template.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, []);
  const dialogBusy = savingEdit || savingReset || rowBusyId !== null;

  const onCreateSubmit = useCallback(
    async (submitEvent: FormEvent) => {
      submitEvent.preventDefault();
      const errors = validateAthleteCreateDraft(createDraft);
      setCreateErrors(errors);
      setError('');
      setNotice('');
      if (Object.keys(errors).length > 0) return;
      setCreating(true);
      try {
        const created = await createAdminAthlete({
          member_code: normalizeMemberCode(createDraft.memberCode),
          name: createDraft.name.trim(),
          group_name: createDraft.groupName.trim() || null,
          pin: createDraft.pin,
        });
        setCreateDraft(EMPTY_CREATE_DRAFT);
        setCreateErrors({});
        setNotice(`已创建队员「${created.name}」（${created.member_code}）。`);
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setCreating(false);
      }
    },
    [createDraft, load, reportFailure],
  );

  const onImportSubmit = useCallback(
    async (submitEvent: FormEvent) => {
      submitEvent.preventDefault();
      setError('');
      setNotice('');
      if (!importFile) {
        setError('请先选择要导入的 CSV 文件。');
        return;
      }
      setImporting(true);
      setImportResult(null);
      try {
        const result = await importAdminAthletes(importFile);
        setImportResult(result);
        setNotice(
          `CSV 导入完成：共 ${result.total_rows} 行，创建 ${result.created_count} 人，跳过 ${result.skipped_count} 行，错误 ${result.error_count} 行。`,
        );
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setImporting(false);
      }
    },
    [importFile, load, reportFailure],
  );

  const openEditDialog = useCallback((athlete: AdminAthlete) => {
    setEditTarget(athlete);
    setEditDraft({ name: athlete.name, groupName: athlete.group_name ?? '' });
    setEditErrors({});
  }, []);

  const onEditSubmit = useCallback(async () => {
    if (!editTarget) return;
    const errors = validateAthleteEditDraft(editDraft);
    setEditErrors(errors);
    setError('');
    setNotice('');
    if (Object.keys(errors).length > 0) return;
    const payload = buildAthleteUpdatePayload(editTarget, editDraft);
    if (!payload) {
      setEditTarget(null);
      return;
    }
    setSavingEdit(true);
    try {
      const updated = await updateAdminAthlete(editTarget.id, payload);
      setEditTarget(null);
      setNotice(`已保存队员「${updated.name}」的资料。`);
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSavingEdit(false);
    }
  }, [editDraft, editTarget, load, reportFailure]);

  const onResetSubmit = useCallback(async () => {
    if (!resetTarget) return;
    const pinError = validateAthletePin(resetPin);
    setResetError(pinError);
    setError('');
    setNotice('');
    if (pinError) return;
    setSavingReset(true);
    try {
      const updated = await updateAdminAthlete(resetTarget.id, { pin: resetPin });
      setResetTarget(null);
      setResetPin('');
      setNotice(`已重置「${updated.name}」的登录口令，旧登录会话已失效。`);
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSavingReset(false);
    }
  }, [load, reportFailure, resetPin, resetTarget]);

  const onToggleActive = useCallback(
    async (athlete: AdminAthlete, nextActive: boolean) => {
      setError('');
      setNotice('');
      setRowBusyId(athlete.id);
      try {
        const updated = await updateAdminAthlete(athlete.id, { is_active: nextActive });
        setDeactivateTarget(null);
        setNotice(
          nextActive
            ? `已重新启用队员「${updated.name}」。`
            : `已停用队员「${updated.name}」，其登录会话已失效。`,
        );
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setRowBusyId(null);
      }
    },
    [load, reportFailure],
  );

  return (
    <AdminLayout
      title="队员管理"
      description="维护队员模式账号：建档、编辑组别、停用/启用、重置口令与 CSV 批量导入，并可进入单人历次战绩趋势页。"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => {
              setCreateOpen((open) => !open);
              setImportOpen(false);
            }}
          >
            <UserPlus size={16} aria-hidden="true" />
            新建队员
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => {
              setImportOpen((open) => !open);
              setCreateOpen(false);
            }}
          >
            <Upload size={16} aria-hidden="true" />
            CSV 批量导入
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </Button>
        </div>
      }
    >
      <MotionGrid className="grid gap-4">
        <MotionGridItem>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <MetricTile label="队员总数" value={summary.total} unit="人" tone="default" />
            <MetricTile label="启用中" value={summary.active} unit="人" tone="green" />
            <MetricTile label="已停用" value={summary.inactive} unit="人" tone="amber" />
            <MetricTile label="组别数" value={summary.groups} unit="个" tone="magenta" />
          </div>
        </MotionGridItem>

        {error ? (
          <MotionGridItem>
            <p
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-tactical-danger bg-tactical-surface-2 p-3 text-sm font-bold text-tactical-danger"
            >
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              {error}
            </p>
          </MotionGridItem>
        ) : null}
        {notice ? (
          <MotionGridItem>
            <p
              role="status"
              className="rounded-xl border border-tactical-border-strong bg-tactical-surface-2 px-4 py-3 text-sm font-bold text-tactical-accent"
            >
              {notice}
            </p>
          </MotionGridItem>
        ) : null}

        {createOpen ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <UserPlus size={20} className="text-tactical-accent" aria-hidden="true" />
                  <h2 className="text-lg font-bold">新建队员</h2>
                </div>
                <Button variant="secondary" className="min-h-9 px-2.5 py-1 text-xs" onClick={() => setCreateOpen(false)}>
                  收起
                </Button>
              </div>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                队员使用「队员编号 + 口令」在 App 登录队员模式；编号会统一转为大写保存。
              </p>
              <form className="mt-4 grid items-start gap-4 md:grid-cols-2" onSubmit={onCreateSubmit}>
                <Field
                  id="athlete-member-code"
                  label="队员编号（登录账号） *"
                  required
                  containerClassName="content-start self-start"
                  value={createDraft.memberCode}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, memberCode: inputEvent.target.value }))
                  }
                  error={createErrors.memberCode}
                  hint="仅支持字母、数字、下划线与连字符，1–64 位。"
                />
                <Field
                  id="athlete-name"
                  label="姓名 *"
                  required
                  containerClassName="content-start self-start"
                  value={createDraft.name}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, name: inputEvent.target.value }))
                  }
                  error={createErrors.name}
                />
                <Field
                  id="athlete-group"
                  label="组别（可选）"
                  containerClassName="content-start self-start"
                  value={createDraft.groupName}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, groupName: inputEvent.target.value }))
                  }
                  error={createErrors.groupName}
                  hint="不超过 64 个字符。"
                />
                <Field
                  id="athlete-pin"
                  label="初始口令 *"
                  required
                  containerClassName="content-start self-start"
                  type="password"
                  autoComplete="new-password"
                  value={createDraft.pin}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, pin: inputEvent.target.value }))
                  }
                  error={createErrors.pin}
                  hint="4–32 个字符，请线下告知队员。"
                />
                <div className="md:col-span-2">
                  <Button type="submit" disabled={creating}>
                    <UserPlus size={16} aria-hidden="true" />
                    {creating ? '正在创建…' : '创建队员'}
                  </Button>
                </div>
              </form>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        {importOpen ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Upload size={20} className="text-tactical-accent" aria-hidden="true" />
                  <h2 className="text-lg font-bold">CSV 批量导入</h2>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    className="min-h-9 px-2.5 py-1 text-xs"
                    onClick={handleDownloadCsvTemplate}
                  >
                    <Download size={14} aria-hidden="true" />
                    下载 CSV 模板
                  </Button>
                  <Button variant="secondary" className="min-h-9 px-2.5 py-1 text-xs" onClick={() => setImportOpen(false)}>
                    收起
                  </Button>
                </div>
              </div>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                表头需包含 <code className="text-tactical-ink">member_code,name,group_name,pin</code>
                （顺序不限，UTF-8 或 GB18030）。逐行独立校验：新编号创建、已存在编号跳过、非法或重复行报错，合法行仍会导入。
              </p>
              <form className="mt-4 grid items-start gap-4" onSubmit={onImportSubmit}>
                <div className="grid gap-2">
                  <label htmlFor="athlete-csv-file" className="text-sm font-bold text-tactical-ink">
                    CSV 文件 *
                  </label>
                  <Input
                    id="athlete-csv-file"
                    type="file"
                    required
                    accept=".csv,text/csv"
                    onChange={(inputEvent) => {
                      setImportFile(inputEvent.target.files?.[0] ?? null);
                      setImportResult(null);
                    }}
                  />
                  {importFile ? (
                    <span className="text-xs leading-5 text-tactical-muted">
                      已选择：{importFile.name}
                    </span>
                  ) : null}
                </div>
                <div>
                  <Button type="submit" disabled={importing || !importFile}>
                    <Upload size={16} aria-hidden="true" />
                    {importing ? '正在导入…' : '开始导入'}
                  </Button>
                </div>
              </form>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        {importResult ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <h2 className="text-lg font-bold">最近一次导入结果</h2>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                行号为 CSV 数据行序号（不含表头），与上传文件中的记录顺序一致。
              </p>
              <div className="mt-4">
                <ImportResultPanel result={importResult} />
              </div>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        <MotionGridItem>
          <Card className="grid gap-4" aria-labelledby="athlete-list-title">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users size={20} className="text-tactical-accent" aria-hidden="true" />
                <h2 id="athlete-list-title" className="text-lg font-bold">
                  队员列表
                </h2>
              </div>
              <span className="text-xs text-tactical-muted">
                显示 {filteredAthletes.length} / {athletes.length} 名队员
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Input
                id="athlete-search"
                type="search"
                aria-label="搜索队员编号或姓名"
                placeholder="搜索编号或姓名…"
                value={searchQuery}
                onChange={(inputEvent) => setSearchQuery(inputEvent.target.value)}
                className="max-w-xs"
              />
              <select
                aria-label="按组别筛选"
                value={groupFilter}
                onChange={(inputEvent) => setGroupFilter(inputEvent.target.value)}
                className="min-h-10 rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 text-sm text-tactical-ink"
              >
                <option value="ALL">全部组别</option>
                {availableGroups.map((group) => (
                  <option key={group} value={group}>
                    {group}
                  </option>
                ))}
                <option value="__NONE__">未分组</option>
              </select>
            </div>

            {loading ? (
              <p className="text-sm leading-6 text-tactical-muted">正在加载队员列表…</p>
            ) : filteredAthletes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                {athletes.length === 0
                  ? '暂无队员账号，请点击右上角「新建队员」或「CSV 批量导入」。'
                  : '没有匹配当前筛选条件的队员。'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-tactical-border text-tactical-muted">
                      <th scope="col" className="py-2 pr-4">
                        队员编号
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        姓名
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        组别
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        状态
                      </th>
                      <th
                        scope="col"
                        className="py-2 pr-4"
                        title="每次重置口令或停用账号时自动递增，用于使旧设备登录会话失效"
                      >
                        会话版本
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        更新时间
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        操作
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAthletes.map((athlete) => {
                      const busy = rowBusyId === athlete.id;
                      return (
                        <tr
                          key={athlete.id}
                          data-athlete-id={athlete.id}
                          className="border-b border-tactical-divider last:border-b-0"
                        >
                          <th scope="row" className="py-3 pr-4 text-left align-top font-bold tracking-wide">
                            {athlete.member_code}
                          </th>
                          <td className="py-3 pr-4 align-top">{athlete.name}</td>
                          <td className="py-3 pr-4 align-top">{athlete.group_name ?? '—'}</td>
                          <td className="py-3 pr-4 align-top">
                            <AthleteStatusBadge athlete={athlete} />
                          </td>
                          <td className="py-3 pr-4 align-top tabular-nums">v{athlete.token_version}</td>
                          <td className="py-3 pr-4 align-top">{formatTimestamp(athlete.updated_at)}</td>
                          <td className="py-3 pr-4 align-top">
                            <div className="flex flex-wrap items-center gap-2">
                              <Link
                                to={athleteHistoryPath(athlete.id)}
                                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-tactical-border px-2.5 py-1 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                              >
                                <TrendingUp size={14} aria-hidden="true" />
                                查看战绩
                              </Link>
                              <Button
                                variant="secondary"
                                className="min-h-9 px-2.5 py-1 text-xs"
                                disabled={dialogBusy || busy}
                                onClick={() => openEditDialog(athlete)}
                              >
                                <Pencil size={14} aria-hidden="true" />
                                编辑
                              </Button>
                              <Button
                                variant="secondary"
                                className="min-h-9 px-2.5 py-1 text-xs"
                                disabled={dialogBusy || busy}
                                onClick={() => {
                                  setResetTarget(athlete);
                                  setResetPin('');
                                  setResetError(undefined);
                                }}
                              >
                                <KeyRound size={14} aria-hidden="true" />
                                重置口令
                              </Button>
                              {athlete.is_active ? (
                                <Button
                                  variant="danger"
                                  className="min-h-9 px-2.5 py-1 text-xs"
                                  disabled={dialogBusy || busy}
                                  onClick={() => setDeactivateTarget(athlete)}
                                >
                                  <Ban size={14} aria-hidden="true" />
                                  停用
                                </Button>
                              ) : (
                                <Button
                                  variant="secondary"
                                  className="min-h-9 px-2.5 py-1 text-xs"
                                  disabled={dialogBusy || busy}
                                  onClick={() => void onToggleActive(athlete, true)}
                                >
                                  <CheckCircle2 size={14} aria-hidden="true" />
                                  {busy ? '正在启用…' : '启用'}
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </MotionGridItem>
      </MotionGrid>

      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!savingEdit && !open) setEditTarget(null);
        }}
        title={editTarget ? `编辑队员「${editTarget.member_code}」` : '编辑队员'}
        description="修改队员姓名与组别；编号不可修改。清空组别会移除该队员当前组别。"
        actions={
          <Button disabled={savingEdit} onClick={() => void onEditSubmit()}>
            {savingEdit ? '正在保存…' : '保存修改'}
          </Button>
        }
      >
        <div className="grid gap-4 rounded-xl bg-tactical-surface p-1 text-tactical-ink">
          <Field
            id="edit-athlete-name"
            label="姓名 *"
            required
            value={editDraft.name}
            onChange={(inputEvent) =>
              setEditDraft((current) => ({ ...current, name: inputEvent.target.value }))
            }
            error={editErrors.name}
          />
          <Field
            id="edit-athlete-group"
            label="组别"
            value={editDraft.groupName}
            onChange={(inputEvent) =>
              setEditDraft((current) => ({ ...current, groupName: inputEvent.target.value }))
            }
            error={editErrors.groupName}
            hint="留空表示不分组，不超过 64 个字符。"
          />
        </div>
      </Dialog>

      <Dialog
        open={resetTarget !== null}
        onOpenChange={(open) => {
          if (!savingReset && !open) setResetTarget(null);
        }}
        title={resetTarget ? `重置「${resetTarget.name}」的登录口令` : '重置登录口令'}
        description="重置后旧口令立即失效，已签发到旧手机的队员登录会话也将失效，需要使用新口令重新登录。"
        initialFocusCancel
        actions={
          <Button variant="danger" disabled={savingReset} onClick={() => void onResetSubmit()}>
            <KeyRound size={16} aria-hidden="true" />
            {savingReset ? '正在重置…' : '确认重置口令'}
          </Button>
        }
      >
        <div className="rounded-xl bg-tactical-surface p-1 text-tactical-ink">
          <Field
            id="reset-athlete-pin"
            label="新口令（4–32 个字符） *"
            required
            type="password"
            autoComplete="new-password"
            value={resetPin}
            onChange={(inputEvent) => setResetPin(inputEvent.target.value)}
            error={resetError}
          />
        </div>
      </Dialog>

      <Dialog
        open={deactivateTarget !== null}
        onOpenChange={(open) => {
          if (!rowBusyId && !open) setDeactivateTarget(null);
        }}
        title={deactivateTarget ? `确认停用队员「${deactivateTarget.name}」？` : '确认停用队员？'}
        description="停用后该队员无法登录 App 队员模式，已签发的登录会话立即失效；历史成绩、训练记录与原片保留，可随时重新启用。"
        initialFocusCancel
        actions={
          <Button
            variant="danger"
            disabled={rowBusyId !== null}
            onClick={() => {
              if (deactivateTarget) void onToggleActive(deactivateTarget, false);
            }}
          >
            <Ban size={16} aria-hidden="true" />
            {rowBusyId !== null ? '正在停用…' : '确认停用'}
          </Button>
        }
      >
        <p className="text-sm leading-6 text-tactical-muted">
          停用会递增会话版本（token_version），不影响既有成绩与统计口径。
        </p>
      </Dialog>
    </AdminLayout>
  );
}
