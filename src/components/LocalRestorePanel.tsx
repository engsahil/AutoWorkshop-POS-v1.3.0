import { useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, FileArchive, FileText, ShieldCheck, Upload } from 'lucide-react';
import { Button, Field, Input, PasswordField, Select } from './ui';
import { useApp } from '../state/AppContext';
import { passwordIssues, passwordPolicyForRestore } from '../lib/auth';
import { importBackup, parseBackupFile, type ValidationResult } from '../lib/backup';
import {
  applyRestore, archiveSummary, parseDataArchive, planRestore, readCurrentIndex,
  type ParsedArchive, type RestorePlan
} from '../lib/dataArchive';
import type { User } from '../lib/types';

type Preview =
  | { kind: 'json'; result: ValidationResult }
  | { kind: 'zip'; archive: ParsedArchive; plan: RestorePlan };

function jsonAdminCandidates(result: ValidationResult): { id: string; name: string; username: string }[] {
  const rows: unknown = result.file?.data.users;
  const users = Array.isArray(rows)
    ? rows.filter((row): row is Partial<User> => !!row && typeof row === 'object' && !Array.isArray(row))
    : [];
  const administrators = users.filter((user) => user.role === 'Administrator' || user.isOwner);
  const candidates = administrators.length ? administrators : users;
  return candidates.flatMap((u) => {
    const id = String(u.id ?? '').trim();
    if (!id) return [];
    return [{ id, name: String(u.name ?? 'Administrator'), username: String(u.username ?? '') }];
  });
}

function totalCounts(counts: Record<string, number> | undefined): number {
  return Object.values(counts ?? {}).reduce((total, count) => total + (Number.isSafeInteger(count) && count >= 0 ? count : 0), 0);
}

function previewRecordCounts(preview: Preview): [string, number][] {
  if (preview.kind === 'zip') {
    return preview.plan.entities
      .filter((entity) => entity.inArchive > 0)
      .map((entity): [string, number] => [entity.label, entity.inArchive]);
  }
  return Object.entries(preview.result.file?.manifest?.counts ?? {})
    .filter(([, count]) => Number.isSafeInteger(count) && count > 0);
}

/** Local-only recovery path shared by first-run setup and the login screen. */
export function LocalRestorePanel() {
  const { settings } = useApp();
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [fileName, setFileName] = useState('');
  const [adminId, setAdminId] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const candidates = useMemo(() => {
    if (!preview) return [];
    return preview.kind === 'json' ? jsonAdminCandidates(preview.result) : preview.plan.adminCandidates;
  }, [preview]);
  const archiveErrors = preview?.kind === 'zip' ? preview.plan.errors : [];
  const archiveWarnings = preview?.kind === 'zip' ? preview.plan.warnings : [];
  const jsonIssues = preview?.kind === 'json' ? preview.result.issues : [];
  const errors = preview?.kind === 'zip'
    ? archiveErrors
    : jsonIssues.filter((issue) => issue.level === 'error').map((issue) => issue.message);
  const warnings = preview?.kind === 'zip'
    ? archiveWarnings
    : jsonIssues.filter((issue) => issue.level === 'warning').map((issue) => issue.message);
  const isValid = preview?.kind === 'json' ? preview.result.ok : preview?.kind === 'zip' ? errors.length === 0 : false;

  const sourceSettings = preview?.kind === 'json'
    ? preview.result.file?.data.settings
    : preview?.kind === 'zip' ? preview.archive.settings : undefined;
  const passwordPolicy = passwordPolicyForRestore(sourceSettings?.security, settings.security);
  const passwordProblems = password ? passwordIssues(password, passwordPolicy) : [];
  const canRestore = !!preview && isValid && !!adminId && !passwordProblems.length && password.length > 0
    && password === confirmPassword && confirmation === 'RESTORE' && !busy;

  const resetForm = () => {
    setPreview(null);
    setFileName('');
    setAdminId('');
    setPassword('');
    setConfirmPassword('');
    setConfirmation('');
    setError(null);
    setSuccess(null);
  };

  const onFile = async (file?: File) => {
    resetForm();
    if (!file) return;
    setFileName(file.name);
    setBusy(true);
    try {
      if (/\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed') {
        const archive = await parseDataArchive(file);
        const plan = planRestore(archive, 'clean', await readCurrentIndex());
        setPreview({ kind: 'zip', archive, plan });
        setAdminId(plan.adminCandidates[0]?.id ?? '');
      } else {
        const result = await parseBackupFile(file);
        setPreview({ kind: 'json', result });
        setAdminId(jsonAdminCandidates(result)[0]?.id ?? '');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The local backup could not be read.');
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    if (!canRestore || !preview) return;
    setBusy(true);
    setError(null);
    try {
      let recordCount = 0;
      let snapshotNote = '';
      if (preview.kind === 'json') {
        const result = await importBackup(preview.result, { adminUserId: adminId, newPassword: password });
        if (!result.verified) throw new Error('The restored backup could not be verified.');
        recordCount = Object.values(result.counts).reduce((a, b) => a + b, 0);
        snapshotNote = `${totalCounts(result.safetySnapshot.counts)} records in the verified safety copy`;
      } else {
        const plan = planRestore(preview.archive, 'clean', await readCurrentIndex());
        if (plan.errors.length) throw new Error(plan.errors[0]);
        const result = await applyRestore(preview.archive, plan, {
          mode: 'clean', adminUserId: adminId, newPassword: password
        });
        if (!result.verified) throw new Error('The restored archive could not be verified.');
        recordCount = result.total;
        snapshotNote = `${totalCounts(result.safetySnapshot.counts)} records in the verified safety copy`;
      }
      setPassword('');
      setConfirmPassword('');
      setConfirmation('');
      setSuccess(`Restore verified for ${recordCount} records. A pre-import safety copy was preserved (${snapshotNote}). Redirecting to sign in…`);
      window.setTimeout(() => window.location.replace('/login'), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The restore was rolled back.');
    } finally {
      setBusy(false);
    }
  };

  const previewSummary = preview?.kind === 'json'
    ? `${preview.result.file?.manifest?.businessName || 'Servixa workshop'} · ${totalCounts(preview.result.file?.manifest?.counts)} records · format v${preview.result.file?.version ?? '—'}`
    : preview?.kind === 'zip'
      ? `${preview.archive.manifest.businessName || 'Servixa workshop'} · ${archiveSummary(preview.archive.manifest)} · archive v${preview.archive.manifest.version}`
      : null;

  return (
    <section className="local-restore" style={{ marginTop: 16, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        icon={<Upload size={13} />}
        aria-expanded={open}
        onClick={() => { setOpen((value) => !value); setError(null); setSuccess(null); }}
      >
        {open ? 'Hide local restore' : 'Restore from a local backup'}
      </Button>

      {open && (
        <div className="flex-col gap-10" style={{ marginTop: 10 }}>
          <div className="tiny muted">
            Choose a Servixa full JSON backup or ZIP data archive. The file is read in this browser only; it is not uploaded.
            Password hashes are not included in either format. Set a new password for the restored administrator; old passwords cannot be checked.
          </div>
          <div className="flex gap-8 items-center wrap">
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json,application/zip,application/x-zip-compressed,.zip"
              hidden
              onChange={(event) => { void onFile(event.target.files?.[0]); event.target.value = ''; }}
            />
            <Button type="button" size="sm" variant="secondary" icon={<Upload size={13} />} onClick={() => fileRef.current?.click()} loading={busy}>
              Choose backup file
            </Button>
            {fileName && <span className="tiny muted" style={{ overflowWrap: 'anywhere' }}>{fileName}</span>}
          </div>

          {error && (
            <div className="alert alert-danger" role="alert"><AlertCircle size={14} /><span>{error}</span></div>
          )}
          {busy && !preview && <div className="tiny muted">Validating the local file…</div>}
          {preview && (
            <div className="flex-col gap-8">
              <div className="alert alert-info">
                {preview.kind === 'json' ? <FileText size={14} /> : <FileArchive size={14} />}
                <span>{previewSummary}</span>
              </div>
              {previewRecordCounts(preview).length > 0 && (
                <details className="tiny">
                  <summary>{preview.kind === 'zip' ? `${preview.plan.totals.add} archived records in the restore plan` : 'Show backup record counts'}</summary>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 4, marginTop: 8 }}>
                    {previewRecordCounts(preview).map(([label, count]) => (
                      <span key={label}>{label} · {count}</span>
                    ))}
                  </div>
                </details>
              )}
              {warnings.map((warning, index) => (
                <div className="alert alert-warning" key={`warning-${index}`}><AlertCircle size={14} /><span>{warning}</span></div>
              ))}
              {errors.map((message, index) => (
                <div className="alert alert-danger" key={`error-${index}`}><AlertCircle size={14} /><span>{message}</span></div>
              ))}
              {errors.length === 0 && candidates.length > 0 && (
                <>
                  <Field label="Administrator account to restore" required htmlFor="local-restore-admin">
                    <Select id="local-restore-admin" value={adminId} onChange={(event) => setAdminId(event.target.value)}>
                      {candidates.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.name} · @{candidate.username || 'user'}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field
                    label="New password for this account"
                    required
                    htmlFor="local-restore-password"
                    hint={passwordProblems.join(' · ') || 'Choose a new password meeting this device’s and the backup’s rules.'}
                    error={!password ? null : passwordProblems.length ? passwordProblems.join(' · ') : null}
                  >
                    <PasswordField
                      id="local-restore-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      autoComplete="new-password"
                      aria-label="New administrator password"
                    />
                  </Field>
                  <Field label="Confirm new password" required htmlFor="local-restore-confirm-password">
                    <PasswordField
                      id="local-restore-confirm-password"
                      value={confirmPassword}
                      onChange={(event) => setConfirmPassword(event.target.value)}
                      autoComplete="new-password"
                      aria-label="Confirm new administrator password"
                    />
                  </Field>
                  {password && confirmPassword && password !== confirmPassword && (
                    <div className="tiny" style={{ color: 'var(--danger)' }}>Passwords do not match.</div>
                  )}
                  <div className="alert alert-warning">
                    <ShieldCheck size={14} />
                    <span>A complete checksummed safety copy must fit in this browser before replacement. Type RESTORE to confirm deleting the current local workspace. Other restored staff accounts remain disabled until their passwords are reset.</span>
                  </div>
                  <Field label="Type RESTORE to confirm" required htmlFor="local-restore-confirmation">
                    <Input id="local-restore-confirmation" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} placeholder="RESTORE" autoComplete="off" />
                  </Field>
                  <Button type="button" variant="danger" size="sm" icon={<ShieldCheck size={13} />} loading={busy} disabled={!canRestore} onClick={() => { void restore(); }}>
                    Replace local workspace and restore
                  </Button>
                </>
              )}
              {errors.length === 0 && candidates.length === 0 && (
                <div className="alert alert-danger"><AlertCircle size={14} /><span>This backup contains no account that can be restored.</span></div>
              )}
            </div>
          )}
          {success && (
            <div className="alert alert-success" role="status"><CheckCircle2 size={14} /><span>{success}</span></div>
          )}
          {!preview && !error && !busy && (
            <div className="tiny muted">Supported formats: Servixa full backup (.json) and Servixa data archive (.zip). This is a full replacement, not a merge.</div>
          )}
          {preview && (
            <Button type="button" size="xs" variant="ghost" onClick={resetForm} disabled={busy}>Choose a different file</Button>
          )}
        </div>
      )}
    </section>
  );
}
