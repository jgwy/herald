import { useState } from 'react';
import { request } from '../api';
import { Button, Dialog, ErrorNote, Field, Select } from '../components/ui';
import { brand } from '../brand';
import { createTranslator, getLocale } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

export type InviteProvider = { id: string; label: string };
export type Invitation = {
  id: string;
  provider: string;
  displayName: string;
  role: 'member' | 'guest';
  expires: number;
  spaces: { spaceId: string; role: 'member' | 'viewer' }[];
};

export function invitationExpiry(expires: number) {
  const time = new Date(expires).toLocaleString(getLocale(), {
    timeZone: brand.timeZone, timeZoneName: 'short', year: 'numeric', month: 'short',
    day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return tr('expires', { time });
}

export function TeamInvitation({ providers, spaces, onClose, reload }: {
  providers: InviteProvider[];
  spaces: { id: string; name: string }[];
  onClose: () => void;
  reload: () => Promise<void>;
}) {
  const [issued, setIssued] = useState<{ token: string; label: string; expires: number }>();
  const [guest, setGuest] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const available = spaces.filter(s => s.id !== 'private');

  async function create(form: HTMLFormElement) {
    const data = new FormData(form);
    const provider = providers.find(p => p.id === data.get('provider'));
    if (!provider) return setError(tr('chooseProvider'));
    const grants = available.flatMap(({ id }) => {
      const role = data.get('space-' + id);
      return role ? [{ spaceId: id, role }] : [];
    });
    if (!grants.length) return setError(tr('chooseSpace'));
    setBusy(true);
    setError('');
    try {
      const result = await request<{ token: string; expires: number }>('/users/invitations', 'POST', {
        provider: provider.id, displayName: data.get('displayName'),
        tenant: data.get('tenant'), subject: String(data.get('subject')).trim() || undefined,
        role: guest ? 'guest' : 'member', spaces: grants,
      });
      setIssued({ ...result, label: provider.label });
      await reload();
    } catch (e: any) {
      setError(e.message || tr('inviteFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (issued) return (
    <Dialog key="issued" title={tr('singleUseCode')} onClose={onClose}>
      <div className="form">
        <p>{tr('deliverCode', { provider: issued.label })}</p>
        <Field label={tr('codeOnce')} hint={invitationExpiry(issued.expires)}>
          <input readOnly autoFocus value={issued.token} onFocus={e => e.target.select()} />
        </Field>
        <div className="button-row end"><Button onClick={onClose}>{tr('done')}</Button></div>
      </div>
    </Dialog>
  );

  return (
    <Dialog key="create" title={tr('inviteAccount')} onClose={() => !busy && onClose()}>
      <form className="form" onSubmit={e => { e.preventDefault(); void create(e.currentTarget); }}>
        <div className="form-grid">
          <Field label={tr('displayName')}><input name="displayName" required autoFocus maxLength={80} /></Field>
          <Field label={tr('signInMethod')}>
            <Select name="provider">{providers.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</Select>
          </Field>
          <Field label={tr('tenantId')} hint={tr('tenantHint')}>
            <input name="tenant" maxLength={256} autoComplete="off" />
          </Field>
          <Field label={tr('subjectId')} hint={tr('subjectHint')}>
            <input name="subject" maxLength={512} autoComplete="off" />
          </Field>
        </div>
        <Field label={tr('role')}>
          <Select value={guest ? 'guest' : 'member'} onChange={e => setGuest(e.target.value === 'guest')}>
            <option value="member">{tr('member')}</option>
            <option value="guest">{tr('guestReadOnly')}</option>
          </Select>
        </Field>
        {available.map(s => (
          <Field key={s.id} label={s.name}>
            <Select name={'space-' + s.id} defaultValue="">
              <option value="">{tr('noAccess')}</option>
              <option value="viewer">{tr('readOnly')}</option>
              {!guest && <option value="member">{tr('readWrite')}</option>}
            </Select>
          </Field>
        ))}
        <p className="muted small">{tr('inviteHint')}</p>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="button-row end">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{tr('cancel')}</Button>
          <Button type="submit" busy={busy}>{tr('createCode')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
