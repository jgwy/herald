// Team-mode user, role, and space-membership management page matching the warm-paper design system.
import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Shield, Trash2 } from 'lucide-react';
import { request } from '../api';
import { useApp } from '../context';
import { Badge, Button, Card, Dialog, Empty, ErrorNote, Field, Loading, Select } from '../components/ui';
import { PageHeader } from './PageHeader';
import { TeamInvitation, invitationExpiry, type Invitation, type InviteProvider } from './TeamInvitation';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

type UserRole = 'owner' | 'admin' | 'member' | 'guest';
type SpaceRole = 'admin' | 'member' | 'viewer' | 'guest';

interface SpaceMembership {
  spaceId: string;
  role: SpaceRole;
}

interface UserRow {
  id: string;
  username: string | null;
  displayName: string;
  role: UserRole;
  status: 'active' | 'disabled';
  hasPassword: boolean;
  hasTotp: boolean;
  spaces: SpaceMembership[];
  created: string;
  updated: string;
}

interface SpaceSummary {
  id: string;
  name: string;
  kind?: string;
}

function effectiveRole(user: UserRow, role: SpaceRole): SpaceRole {
  return user.role === 'guest' ? 'guest' : role;
}

function PasswordField({ optional = false }: { optional?: boolean }) {
  return (
    <Field label={optional ? tr('optionalPassword') : tr('newPassword')} hint={optional ? tr('passwordHint') : tr('passwordLength')}>
      <input name="password" type="password" required={!optional} autoFocus={!optional}
        minLength={14} maxLength={256} autoComplete="new-password" />
    </Field>
  );
}

export function Users({ spaces = [] }: { spaces?: SpaceSummary[] }) {
  const { state: { actor } } = useApp();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [providers, setProviders] = useState<InviteProvider[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviting, setInviting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [createRole, setCreateRole] = useState<UserRole>('member');
  const [passwordUser, setPasswordUser] = useState<UserRow | null>(null);
  const [dialogError, setDialogError] = useState('');
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [spaceDraft, setSpaceDraft] = useState<Record<string, SpaceRole | ''>>({});

  function openCreate() {
    setCreateRole('member');
    setDialogError('');
    setShowCreate(true);
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await request<{ users: UserRow[]; providers: InviteProvider[]; invitations: Invitation[] }>('/users');
      setUsers(res.users || []);
      setProviders(res.providers || []);
      setInvitations(res.invitations || []);
    } catch (e: any) {
      setError(e.message || tr('loadMembersFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revokeInvitation(invitation: Invitation) {
    if (!confirm(tr('confirmRevoke', { name: invitation.displayName }))) return;
    setBusy(true);
    try {
      await request(`/users/invitations/${encodeURIComponent(invitation.id)}`, 'DELETE');
      await load();
    } catch (e: any) {
      setError(e.message || tr('revokeFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate(form: HTMLFormElement) {
    const fd = new FormData(form);
    const username = String(fd.get('username') || '').trim();
    const displayName = String(fd.get('displayName') || '').trim() || username;
    const role = String(fd.get('role') || 'member') as UserRole;
    const password = String(fd.get('password') || '');
    const selectedSpaces = fd.getAll('spaceIds').map(x => String(x)).filter(Boolean);
    if (!username) return setDialogError(tr('usernameRequired'));
    setBusy(true);
    setDialogError('');
    try {
      await request('/users', 'POST', {
        username,
        displayName,
        role,
        ...(password ? { password } : {}),
        spaces: selectedSpaces.map(spaceId => ({ spaceId, role: role === 'guest' ? 'guest' : 'member' })),
      });
      form.reset();
      setShowCreate(false);
      await load();
    } catch (e: any) {
      setDialogError(e.message || tr('createMemberFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function savePassword(form: HTMLFormElement) {
    if (!passwordUser) return;
    const data = new FormData(form);
    if (data.get('password') !== data.get('confirmPassword')) return setDialogError(tr('mismatchedPasswords'));
    setDialogError('');
    setBusy(true);
    try {
      await request(`/users/${encodeURIComponent(passwordUser.id)}`, 'PATCH', { password: data.get('password') });
      form.reset();
      setPasswordUser(null);
      await load();
    } catch (e: any) {
      setDialogError(e.message || tr('savePasswordFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function toggleStatus(u: UserRow) {
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'PATCH', {
        status: u.status === 'active' ? 'disabled' : 'active',
      });
      await load();
    } catch (e: any) {
      setError(e.message || tr('statusFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function updateRole(u: UserRow, role: UserRole) {
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'PATCH', { role });
      await load();
    } catch (e: any) {
      setError(e.message || tr('roleFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteUser(u: UserRow) {
    if (!confirm(tr('confirmDelete', { name: u.displayName || u.username || u.id }))) return;
    setBusy(true);
    setError('');
    try {
      await request(`/users/${encodeURIComponent(u.id)}`, 'DELETE');
      await load();
    } catch (e: any) {
      setError(e.message || tr('deleteFailed'));
    } finally {
      setBusy(false);
    }
  }

  function openSpacesEditor(u: UserRow) {
    setDialogError('');
    setSpaceDraft(Object.fromEntries(u.spaces.map(s => [s.spaceId, effectiveRole(u, s.role)])));
    setEditing(u);
  }

  async function saveSpaces() {
    if (!editing) return;
    setBusy(true);
    setDialogError('');
    try {
      const payload = Object.entries(spaceDraft)
        .filter(([, role]) => Boolean(role))
        .map(([spaceId, role]) => ({ spaceId, role }));
      await request(`/users/${encodeURIComponent(editing.id)}/spaces`, 'PUT', { spaces: payload });
      setEditing(null);
      await load();
    } catch (e: any) {
      setDialogError(e.message || tr('accessFailed'));
    } finally {
      setBusy(false);
    }
  }

  const ROLE_LABELS: Record<UserRole, string> = {
    owner: tr('owner'),
    admin: tr('admin'),
    member: tr('member'),
    guest: tr('guest'),
  };

  const SPACE_LABELS: Record<SpaceRole, string> = {
    admin: tr('spaceAdmin'),
    member: tr('readWrite'),
    viewer: tr('readOnly'),
    guest: tr('guestReadOnly'),
  };

  const spaceName = (id: string) => spaces.find(s => s.id === id)?.name || id;

  return (
    <>
      <PageHeader
        title={tr('membersAccess')}
        subtitle={tr('membersIntro')}
        actions={
          <>
            <Button variant="secondary" small onClick={() => void load()} disabled={loading}>
              <RefreshCw size={14} />{tr('refresh')}
            </Button>
            {providers.length > 0 && (
              <Button variant="secondary" small onClick={() => setInviting(true)} disabled={busy}>{tr('inviteAccount')}</Button>
            )}
            <Button small onClick={openCreate} disabled={busy}>
              <Plus size={14} />{tr('addMember')}
            </Button>
          </>
        }
      />

      {error && <ErrorNote>{error}</ErrorNote>}

      {inviting && <TeamInvitation providers={providers} spaces={spaces} onClose={() => setInviting(false)} reload={load} />}
      {invitations.length > 0 && (
        <Card>
          <h3>{tr('pendingInvitations')}</h3>
          {invitations.map(invitation => (
            <div className="button-row" key={invitation.id}>
              <div style={{ flex: 1 }}>
                {invitation.displayName} · {ROLE_LABELS[invitation.role]} · {invitation.provider}
                <div className="muted small">
                  {invitation.spaces.map(s => tr('spaceRole', { name: spaceName(s.spaceId), role: SPACE_LABELS[s.role] })).join(tr('listSeparator'))}
                  {' · '}{invitationExpiry(invitation.expires)}
                </div>
              </div>
              <Button variant="danger" small disabled={busy} onClick={() => void revokeInvitation(invitation)}>{tr('revoke')}</Button>
            </div>
          ))}
        </Card>
      )}

      <Card>
        {loading ? (
          <Loading text={tr('loadingMembers')} />
        ) : users.length === 0 ? (
          <Empty title={tr('noMembers')} action={<Button small onClick={openCreate}><Plus size={14} />{tr('addMember')}</Button>} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{tr('member')}</th>
                  <th>{tr('role')}</th>
                  <th>{tr('status')}</th>
                  <th>{tr('permissions')}</th>
                  <th style={{ textAlign: 'right' }}>{tr('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => {
                  const name = u.displayName || u.username || u.id;
                  const initial = Array.from(name.trim())[0]?.toUpperCase() || 'U';
                  const canEdit = actor?.role === 'owner' || actor?.userId === u.id || (u.role !== 'owner' && u.role !== 'admin');
                  const canDelete = u.id !== 'owner' && (actor?.role === 'owner' || (u.role !== 'admin' && u.role !== 'owner'));
                  return (
                    <tr key={u.id} className={u.status === 'disabled' ? 'dim' : undefined}>
                      <td>
                        <div className="user-cell">
                          <span className="user-monogram" aria-hidden="true">{initial}</span>
                          <div>
                            <div style={{ fontWeight: 560 }}>{name}</div>
                            <div className="muted small">
                              {u.username || u.id}{!u.username ? tr('externalLogin') : !u.hasPassword ? tr('noPassword') : ''}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        {u.role === 'owner' ? (
                          <Badge tone="info"><Shield size={12} />{ROLE_LABELS.owner}</Badge>
                        ) : (
                          <Select
                            value={u.role}
                            disabled={busy || !canEdit}
                            aria-label={tr('roleFor', { name })}
                            style={{ width: 'auto', minHeight: 30, padding: '2px 8px' }}
                            onChange={e => void updateRole(u, e.target.value as UserRole)}
                          >
                            <option value="admin">{tr('admin')}</option>
                            <option value="member">{tr('member')}</option>
                            <option value="guest">{tr('guest')}</option>
                          </Select>
                        )}
                      </td>
                      <td>
                        <Badge tone={u.status === 'active' ? 'ok' : 'muted'} dot>
                          {u.status === 'active' ? tr('active') : tr('disabled')}
                        </Badge>
                      </td>
                      <td>
                        {u.role === 'owner' || u.role === 'admin' ? (
                          <span className="muted small">{tr('allSpaces')}</span>
                        ) : u.spaces.length === 0 ? (
                          <span className="muted small">{tr('noSpaces')}</span>
                        ) : (
                          <div className="badge-row">
                            {u.spaces.map(s => (
                              <Badge key={s.spaceId}>{spaceName(s.spaceId)} · {SPACE_LABELS[effectiveRole(u, s.role)]}</Badge>
                            ))}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div className="button-row end">
                          {u.role !== 'owner' && u.role !== 'admin' && (
                            <Button variant="secondary" small disabled={busy} onClick={() => openSpacesEditor(u)}>{tr('spaces')}</Button>
                          )}
                          {canEdit && u.username && (u.id !== 'owner' || u.hasTotp) && (
                            <Button variant="secondary" small disabled={busy} onClick={() => { setDialogError(''); setPasswordUser(u); }}>
                              {u.hasPassword ? tr('resetPassword') : tr('setPassword')}
                            </Button>
                          )}
                          {canEdit && u.id !== 'owner' && (
                            <Button variant="secondary" small disabled={busy} onClick={() => void toggleStatus(u)}>
                              {u.status === 'active' ? tr('disable') : tr('enable')}
                            </Button>
                          )}
                          {canDelete && (
                            <Button variant="danger" small disabled={busy} onClick={() => void deleteUser(u)}
                              title={tr('deleteNamedMember', { name })}>
                              <Trash2 size={13} />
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

      {showCreate && (
        <Dialog title={tr('newTeamMember')} onClose={() => !busy && setShowCreate(false)}>
          <form className="form" onSubmit={e => { e.preventDefault(); void handleCreate(e.currentTarget); }}>
            <div className="form-grid">
              <Field label={tr('username')}>
                <input name="username" required maxLength={64} placeholder="alice" autoFocus />
              </Field>
              <Field label={tr('displayName')}>
                <input name="displayName" maxLength={80} placeholder="Alice" />
              </Field>
              <Field label={tr('role')}>
                <Select name="role" value={createRole} onChange={e => setCreateRole(e.target.value as UserRole)}>
                  <option value="admin">{tr('admin')}</option>
                  <option value="member">{tr('member')}</option>
                  <option value="guest">{tr('guestReadOnly')}</option>
                </Select>
              </Field>
              <PasswordField optional />
            </div>
            {createRole === 'admin' ? <p className="muted small">{tr('adminAccess')}</p> : spaces.length > 0 && (
              <div className="field">
                <span className="field-label">{tr('defaultSpaces')}</span>
                <div className="chips">
                  {spaces.map(s => (
                    <label key={s.id} className="checkbox" style={{ padding: '4px 8px' }}>
                      <input type="checkbox" name="spaceIds" value={s.id} />
                      <span>{s.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setShowCreate(false)}>{tr('cancel')}</Button>
              <Button type="submit" busy={busy}>{tr('createMember')}</Button>
            </div>
          </form>
        </Dialog>
      )}

      {passwordUser && (
        <Dialog title={tr(passwordUser.hasPassword ? 'resetFor' : 'setFor', { name: passwordUser.displayName || passwordUser.username || passwordUser.id })}
          onClose={() => !busy && setPasswordUser(null)}>
          <form className="form" onSubmit={e => { e.preventDefault(); void savePassword(e.currentTarget); }}>
            <p className="muted small">{tr('signInAgain')}</p>
            <input name="username" readOnly hidden value={passwordUser.username || ''} autoComplete="username" />
            <PasswordField />
            <Field label={tr('confirmPassword')}>
              <input name="confirmPassword" type="password" required minLength={14} maxLength={256} autoComplete="new-password" />
            </Field>
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setPasswordUser(null)}>{tr('cancel')}</Button>
              <Button type="submit" busy={busy}>{tr('savePassword')}</Button>
            </div>
          </form>
        </Dialog>
      )}

      {editing && (
        <Dialog title={tr('editAccess', { name: editing.displayName || editing.username || editing.id })} onClose={() => !busy && setEditing(null)}>
          <div className="form">
            {editing.role === 'guest' && <p className="muted small">{tr('guestAccess')}</p>}
            {spaces.length === 0 ? (
              <p className="muted small">{tr('noEditableSpaces')}</p>
            ) : (
              spaces.map(s => (
                <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <span>{s.name} <small className="muted">({s.id})</small></span>
                  <Select
                    value={spaceDraft[s.id] || ''}
                    aria-label={tr('accessFor', { name: s.name })}
                    style={{ width: 'auto', minWidth: 160 }}
                    onChange={e => {
                      const role = e.target.value as SpaceRole | '';
                      setSpaceDraft(prev => ({ ...prev, [s.id]: role }));
                    }}
                  >
                    <option value="">{tr('noAccess')}</option>
                    {editing.role === 'guest' ? (
                      <option value="guest">{SPACE_LABELS.guest}</option>
                    ) : (
                      Object.entries(SPACE_LABELS).map(([role, label]) => <option key={role} value={role}>{label}</option>)
                    )}
                  </Select>
                </div>
              ))
            )}
            {dialogError && <div role="alert"><ErrorNote>{dialogError}</ErrorNote></div>}
            <div className="button-row end">
              <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{tr('cancel')}</Button>
              <Button busy={busy} onClick={() => void saveSpaces()}>{tr('saveAccess')}</Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

export default Users;
