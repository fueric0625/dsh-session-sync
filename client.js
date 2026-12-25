window.__ModuleLoader__.load({
  id: '@local/dsh-session-sync',
  factory(require) {
    const React = require('react');
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { /* optional portal host */ }
    const h = React.createElement;
    const NS = 'sessionSync';

    let view = { open: false, status: null, loading: false, statusError: '' };
    const listeners = new Set();
    const emit = () => { for (const listener of listeners) listener(); };
    const update = (patch) => { view = { ...view, ...patch }; emit(); };
    const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
    const getView = () => view;
    let chooseDirectory = async () => null;
    const formatBytes = (bytes) => {
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
      return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
    };

    async function api(action, payload) {
      const url = `/session-sync/api/${action}`;
      let response;
      try {
        response = await fetch(url, {
          method: payload === undefined ? 'GET' : 'POST',
          credentials: 'include',
          ...(payload === undefined ? {} : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        });
      } catch (reason) {
        throw new Error(`${reason.message} (${url})`);
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
      return data.result === undefined ? data : data.result;
    }

    async function refreshStatus() {
      update({ loading: true, statusError: '' });
      try {
        const status = await api('status');
        update({ status, loading: false, statusError: '' });
        return status;
      } catch (reason) {
        update({ loading: false, statusError: reason.message });
        throw reason;
      }
    }

    function openSync() {
      update({ open: true });
      refreshStatus().catch(() => {});
    }
    function closeSync() { update({ open: false }); }

    function SyncIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M4 7.2A6.6 6.6 0 0 1 15.7 5L17 7' }),
      h('path', { d: 'M17 3v4h-4' }),
      h('path', { d: 'M16 12.8A6.6 6.6 0 0 1 4.3 15L3 13' }),
      h('path', { d: 'M3 17v-4h4' }));
    }

    function FooterAction({ wide, t }) {
      const snapshot = React.useSyncExternalStore(subscribe, getView, getView);
      React.useEffect(() => {
        if (!snapshot.status && !snapshot.loading) refreshStatus().catch(() => {});
      }, []);
      const active = snapshot.status?.destinations?.find(item => item.id === snapshot.status.activeDestinationId);
      const count = active?.pending ? active.pendingPacks : 0;
      const label = t('footerLabel');
      return h('button', {
        type: 'button', className: 'session-sync-footer-button', title: label, 'aria-label': label,
        onClick: openSync, 'data-session-sync-trigger': '',
      }, h(SyncIcon), wide && h('span', { className: 'session-sync-footer-label' }, label),
      active?.pending && h('span', {
        className: 'session-sync-pending-dot', title: count ? t('pendingPacks', { count }) : t('pendingChanges'),
        'aria-label': count ? t('pendingPacks', { count }) : t('pendingChanges'),
      }, count || '●'));
    }

    function Badge({ children }) { return h('span', { className: 'session-sync-badge' }, children); }
    function Button({ children, kind, ...props }) {
      return h('button', { type: 'button', className: `session-sync-button${kind ? ` session-sync-button-${kind}` : ''}`, ...props }, children);
    }
    function Field({ label, children }) {
      return h('label', { className: 'session-sync-field' }, h('span', { className: 'session-sync-field-label' }, label), children);
    }

    function ConnectForm({ t, busy, run, onDone }) {
      const [form, setForm] = React.useState({ label: '', remoteUrl: '', username: '', token: '' });
      const change = key => event => setForm({ ...form, [key]: event.target.value });
      const submit = async (event) => {
        event.preventDefault();
        await run('connection', async () => {
          await api('add-connection', {
            label: form.label, remoteUrl: form.remoteUrl, username: form.username || 'x-access-token', token: form.token,
          });
          onDone();
          setForm({ label: '', remoteUrl: '', username: '', token: '' });
          return t('connectionSaved');
        });
      };
      return h('form', { className: 'session-sync-form', onSubmit: submit },
        h(Field, { label: t('connectionName') }, h('input', { value: form.label, onChange: change('label'), required: true, maxLength: 80, autoComplete: 'off' })),
        h(Field, { label: t('repoUrl') }, h('input', { value: form.remoteUrl, onChange: change('remoteUrl'), required: true, placeholder: 'https://github.com/you/private-sync.git', spellCheck: false })),
        h('div', { className: 'session-sync-form-row' },
          h(Field, { label: t('username') }, h('input', { value: form.username, onChange: change('username'), placeholder: 'x-access-token', autoComplete: 'username' })),
          h(Field, { label: t('token') }, h('input', { value: form.token, onChange: change('token'), required: true, type: 'password', autoComplete: 'off' }))),
        h('p', { className: 'session-sync-hint' }, t('connectionHint')),
        h('div', { className: 'session-sync-actions' },
          h(Button, { kind: 'primary', disabled: !!busy, type: 'submit' }, busy === 'connection' ? t('saving') : t('saveConnection')),
          h(Button, { disabled: !!busy, onClick: onDone }, t('cancel'))));
    }

    function DestinationForm({ t, connections, busy, run, onDone }) {
      const first = connections[0]?.id || '';
      const [form, setForm] = React.useState({ name: '', connectionId: first, passphrase: '', confirm: '' });
      const change = key => event => setForm({ ...form, [key]: event.target.value });
      React.useEffect(() => { if (!form.connectionId && first) setForm({ ...form, connectionId: first }); }, [first]);
      const submit = async (event) => {
        event.preventDefault();
        if (form.passphrase !== form.confirm) {
          await run('destination', async () => { throw new Error(t('passphraseMismatch')); });
          return;
        }
        await run('destination', async () => {
          await api('add-destination', { connectionId: form.connectionId, name: form.name, passphrase: form.passphrase });
          onDone();
          setForm({ name: '', connectionId: first, passphrase: '', confirm: '' });
          return t('destinationCreated');
        });
      };
      return h('form', { className: 'session-sync-form', onSubmit: submit },
        h(Field, { label: t('destinationName') }, h('input', { value: form.name, onChange: change('name'), required: true, maxLength: 100 })),
        h(Field, { label: t('chooseConnection') }, h('select', { value: form.connectionId, onChange: change('connectionId'), required: true },
          connections.map(connection => h('option', { value: connection.id, key: connection.id }, `${connection.label} · ${connection.remoteUrl}`)))),
        h('div', { className: 'session-sync-form-row' },
          h(Field, { label: t('passphrase') }, h('input', { value: form.passphrase, onChange: change('passphrase'), required: true, minLength: 8, type: 'password', autoComplete: 'new-password' })),
          h(Field, { label: t('confirmPassphrase') }, h('input', { value: form.confirm, onChange: change('confirm'), required: true, minLength: 8, type: 'password', autoComplete: 'new-password' }))),
        h('p', { className: 'session-sync-hint' }, t('passphraseHint')),
        h('div', { className: 'session-sync-actions' },
          h(Button, { kind: 'primary', disabled: !!busy, type: 'submit' }, busy === 'destination' ? t('saving') : t('createDestination')),
          h(Button, { disabled: !!busy, onClick: onDone }, t('cancel'))));
    }

    function ReplaceTokenForm({ t, connection, busy, run, onDone }) {
      const [token, setToken] = React.useState('');
      const submit = async (event) => {
        event.preventDefault();
        await run('token', async () => {
          await api('replace-token', { connectionId: connection.id, token });
          setToken('');
          onDone();
          return t('tokenUpdated');
        });
      };
      return h('form', { className: 'session-sync-inline-form', onSubmit: submit },
        h('input', { value: token, onChange: event => setToken(event.target.value), type: 'password', autoComplete: 'off', required: true, placeholder: t('token') }),
        h(Button, { kind: 'primary', type: 'submit', disabled: !!busy }, busy === 'token' ? t('saving') : t('saveToken')),
        h(Button, { disabled: !!busy, onClick: onDone }, t('cancel')));
    }

    function BranchPreview({ t, destinationId, sessionId, conflict, preview, busy, run, onPreview, onResolved }) {
      return h('div', { className: 'session-sync-fork' },
        h('strong', null, t('forkTitle')),
        h('p', { className: 'session-sync-hint' }, t('forkHint')),
        conflict && h('div', { className: 'session-sync-actions' },
          h(Button, { onClick: () => onPreview(sessionId, conflict.candidates) }, preview ? t('refreshBranches') : t('reviewFork'))),
        preview && h('div', { className: 'session-sync-branches' }, preview.branches.map((branch, index) =>
          h('div', { className: 'session-sync-branch', key: branch.head },
            h('div', { className: 'session-sync-branch-head' },
              h('strong', null, `${t('branch')} ${index + 1}`),
              branch.main && h(Badge, null, t('currentMain'))),
            branch.error ? h('div', { className: 'session-sync-error-inline' }, branch.error) : h('div', null,
              h('div', { className: 'session-sync-prompt' }, branch.latestPrompt || t('noPrompt')),
              h('div', { className: 'session-sync-meta' }, `${t('prompts', { count: branch.promptCount })} · ${t('events', { count: branch.eventCount })}`)),
            h(Button, {
              kind: 'primary', disabled: !!busy || branch.main,
              onClick: () => run('resolve', async () => {
                const result = await api('resolve', { destinationId, sessionId, head: branch.head });
                onResolved(sessionId);
                return noticeForLocal(t, t('resolveDone'), result.local);
              }),
            }, branch.main ? t('currentMain') : t('chooseMain'))))));
    }

    function noticeForLocal(t, prefix, local) {
      const parts = [prefix];
      if (local?.created?.length) parts.push(t('localCopies', { count: local.created.length }));
      if (local?.warnings?.length) parts.push(t('warnings', { text: local.warnings.join(' ') }));
      return parts.join(' ');
    }

    function LegacySyncManager({ t }) {
      const snapshot = React.useSyncExternalStore(subscribe, getView, getView);
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [error, setError] = React.useState('');
      const [showConnect, setShowConnect] = React.useState(false);
      const [showDestination, setShowDestination] = React.useState(false);
      const [tokenEdit, setTokenEdit] = React.useState(null);
      const [selected, setSelected] = React.useState({});
      const [paths, setPaths] = React.useState({});
      const [previews, setPreviews] = React.useState({});
      const [rebindEdit, setRebindEdit] = React.useState(null);
      const [rebindPreviews, setRebindPreviews] = React.useState({});
      const [moveTargets, setMoveTargets] = React.useState({});
      const status = snapshot.status;
      const active = status?.destinations?.find(item => item.id === status.activeDestinationId);
      const activeConnection = active ? status.connections.find(item => item.id === active.connectionId) : null;

      React.useEffect(() => {
        if (!snapshot.status && !snapshot.loading) refreshStatus().catch(() => {});
      }, []);
      React.useEffect(() => {
        setSelected({}); setPreviews({}); setPaths({}); setRebindEdit(null); setRebindPreviews({});
        setMoveTargets({});
        setNotice(''); setError('');
      }, [active?.id]);

      const run = async (label, work) => {
        setBusy(label); setError(''); setNotice('');
        try {
          const message = await work();
          await refreshStatus();
          if (message) setNotice(message);
        } catch (reason) {
          setError(reason.message || String(reason));
          await refreshStatus().catch(() => {});
        } finally { setBusy(''); }
      };

      const upload = (workspaceIds) => run('upload', async () => {
        const result = await api('upload', { destinationId: active.id, ...(workspaceIds?.length ? { workspaceIds } : {}) });
        setSelected({});
        const warnings = result.captured?.warnings || [];
        if (result.unchanged) return t('uploadUnchanged');
        const attachmentNote = result.newAttachmentBytes > 0 ? ` ${t('attachmentsUploaded', { size: formatBytes(result.newAttachmentBytes) })}` : '';
        return `${t(result.createdRemote ? 'uploadCreated' : 'uploadDone', { count: result.uploadedPacks || 0 })}${attachmentNote}${warnings.length ? ` ${t('warnings', { text: warnings.join(' ') })}` : ''}`;
      });

      const download = () => run('download', async () => {
        const result = await api('download', { destinationId: active.id });
        if (result.unchanged) return t('downloadUnchanged');
        const parts = [t('downloadDone', { count: result.downloadedPacks || 0 })];
        if (result.verifiedBlobs > 0) parts.push(t('attachmentsVerified', { count: result.verifiedBlobs }));
        if (result.conflicts?.length) parts.push(t('downloadConflicts', { count: result.conflicts.length }));
        parts.push(noticeForLocal(t, '', result.local));
        setPreviews({});
        return parts.filter(Boolean).join(' ');
      });

      const activate = (id) => run('activate', async () => { await api('activate', { destinationId: id }); return ''; });
      const bind = (workspace) => run(`bind:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const result = await api('bind-workspace', { destinationId: active.id, workspaceId: workspace.id, path });
        return noticeForLocal(t, t('bindDone'), result.local);
      });
      const checkRebind = (workspace) => run(`rebind-preview:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const preview = await api('rebind-preview', { destinationId: active.id, workspaceId: workspace.id, path });
        setRebindPreviews({ ...rebindPreviews, [workspace.id]: preview });
        return preview.canApply ? t('rebindPreviewReady') : t('rebindPreviewBlocked');
      });
      const confirmRebind = (workspace) => run(`rebind:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const result = await api('rebind-workspace', { destinationId: active.id, workspaceId: workspace.id, path });
        const next = { ...rebindPreviews }; delete next[workspace.id]
        setRebindPreviews(next); setRebindEdit(null)
        return noticeForLocal(t, t('rebindDone'), result.local)
      });
      const pick = async (workspaceId) => {
        try {
          const picked = await chooseDirectory();
          if (picked) setPaths({ ...paths, [workspaceId]: picked });
        } catch (reason) { setError(reason.message || String(reason)); }
      };
      const preview = async (sessionId, heads) => {
        try {
          const result = await api('branch-preview', { destinationId: active.id, sessionId, heads });
          setPreviews({ ...previews, [sessionId]: result });
        } catch (reason) { setError(reason.message || String(reason)); }
      };

      if (!status) {
        return h('div', { className: 'session-sync-empty' }, snapshot.loading ? t('loading') : (snapshot.statusError || t('loading')));
      }
      const connections = status.connections || [];
      const destinations = status.destinations || [];
      const boundIds = new Set(Object.values(active?.bindings || {}).map(binding => binding.localWorkspaceId));
      const localChoices = (status.localWorkspaces || []).filter(workspace => !boundIds.has(workspace.id));
      const selectedIds = Object.keys(selected).filter(id => selected[id]);
      const activeConflicts = active?.conflicts || [];
      const activeTitleConflicts = active?.titleConflicts || [];
      const latestUndo = active?.undo?.length ? active.undo[active.undo.length - 1] : null;

      return h('div', { className: 'session-sync-manager' },
        error && h('div', { className: 'session-sync-alert session-sync-alert-error', role: 'alert' }, error),
        notice && h('div', { className: 'session-sync-alert session-sync-alert-ok', role: 'status' }, notice),
        snapshot.statusError && h('div', { className: 'session-sync-alert session-sync-alert-error', role: 'alert' }, snapshot.statusError),

        h('section', { className: 'session-sync-card' },
          h('div', { className: 'session-sync-card-head' },
            h('div', null, h('h3', null, t('syncNow')), active && h('div', { className: 'session-sync-meta' }, `${active.name} · ${activeConnection?.label || t('unknownConnection')}`)),
            h(Button, { onClick: openSync, disabled: snapshot.loading }, t('refresh'))),
          !active && h('p', { className: 'session-sync-hint' }, t('noDestination')),
          active && h('div', null,
            h('div', { className: 'session-sync-repo' }, activeConnection?.remoteUrl || t('unknownConnection')),
            active.pending && h('div', { className: 'session-sync-pending' }, active.pendingPacks ? t('pendingPacks', { count: active.pendingPacks }) : t('pendingChanges')),
            active.conflicts.length > 0 && h('div', { className: 'session-sync-pending session-sync-warning' }, t('conflictsPending', { count: active.conflicts.length })),
            activeTitleConflicts.length > 0 && h('div', { className: 'session-sync-pending session-sync-warning' }, t('titleConflictWarning', { count: activeTitleConflicts.length })),
            h('div', { className: 'session-sync-actions session-sync-main-actions' },
              h(Button, { kind: 'primary', disabled: !!busy || activeTitleConflicts.length > 0 || !active.bindings || Object.keys(active.bindings || {}).length === 0, onClick: () => upload() }, busy === 'upload' ? t('uploading') : t('upload')),
              h(Button, { disabled: !!busy, onClick: download }, busy === 'download' ? t('downloading') : t('download'))),
            latestUndo && h('div', { className: 'session-sync-undo' },
              h('span', { className: 'session-sync-hint' }, t('undoAvailable', { title: latestUndo.summary.title, from: latestUndo.summary.toPath, to: latestUndo.summary.fromPath })),
              h(Button, {
                disabled: !!busy,
                onClick: () => run('undo', async () => {
                  const result = await api('undo-local', { destinationId: active.id });
                  return t('undoDone', { title: result.summary.title, path: result.summary.fromPath });
                }),
              }, busy === 'undo' ? t('undoing') : t('undoAction'))),
            h('p', { className: 'session-sync-hint' }, Object.keys(active.bindings || {}).length === 0 ? t('noBindingsHint') : t('manualHint'))),
          destinations.length > 0 && h('div', { className: 'session-sync-switch' },
            h('label', null, t('activeDestination')),
            h('select', { value: active?.id || '', disabled: !!busy, onChange: event => activate(event.target.value) },
              destinations.map(item => h('option', { key: item.id, value: item.id }, item.name))))),

        active && h('section', { className: 'session-sync-card' },
          h('h3', null, t('localWorkspaces')),
          h('p', { className: 'session-sync-hint' }, t('localWorkspacesHint')),
          localChoices.length === 0
            ? h('p', { className: 'session-sync-empty-line' }, t('noLocalChoices'))
            : h('div', { className: 'session-sync-checks' }, localChoices.map(workspace => h('label', { className: 'session-sync-check', key: workspace.id },
              h('input', {
                type: 'checkbox', checked: !!selected[workspace.id],
                onChange: event => setSelected({ ...selected, [workspace.id]: event.target.checked }),
              }),
              h('span', null, h('strong', null, workspace.title), h('span', { className: 'session-sync-path' }, workspace.path), h('span', { className: 'session-sync-meta' }, t('sessionsAvailable', { count: workspace.sessionCount })))))),
          selectedIds.length > 0 && h('div', { className: 'session-sync-actions' },
            h(Button, { kind: 'primary', disabled: !!busy, onClick: () => upload(selectedIds) }, busy === 'upload' ? t('uploading') : t('uploadSelected', { count: selectedIds.length })))),

        active && h('section', { className: 'session-sync-card' },
          h('h3', null, t('syncedWorkspaces')),
          active.workspaces.length === 0 && h('p', { className: 'session-sync-empty-line' }, t('noSyncedWorkspaces')),
          active.workspaces.map(workspace => {
            const sessions = active.sessions.filter(session => session.workspaceId === workspace.id);
            const conflict = activeConflicts.find(item => sessions.some(session => session.id === item.sessionId));
            return h('div', { className: 'session-sync-workspace', key: workspace.id },
              h('div', { className: 'session-sync-workspace-head' },
                h('div', null, h('strong', null, workspace.title), workspace.localWorkspaceId && h('div', { className: 'session-sync-path' }, workspace.localPath)),
                !workspace.localWorkspaceId
                  ? h(Badge, null, t('notBound'))
                  : h(Button, {
                    disabled: !!busy,
                    onClick: () => {
                      if (rebindEdit === workspace.id) { setRebindEdit(null); return }
                      setPaths({ ...paths, [workspace.id]: workspace.localPath || '' })
                      setRebindEdit(workspace.id)
                      const next = { ...rebindPreviews }; delete next[workspace.id]; setRebindPreviews(next)
                    },
                  }, rebindEdit === workspace.id ? t('cancel') : t('rebind'))),
              !workspace.localWorkspaceId && h('div', { className: 'session-sync-bind' },
                h('input', {
                  value: paths[workspace.id] || '', placeholder: t('bindPath'),
                  onChange: event => setPaths({ ...paths, [workspace.id]: event.target.value }),
                }),
                h(Button, { disabled: !!busy, onClick: () => pick(workspace.id) }, t('chooseDirectory')),
                h(Button, { kind: 'primary', disabled: !!busy || !(paths[workspace.id] || '').trim(), onClick: () => bind(workspace) }, busy === `bind:${workspace.id}` ? t('binding') : t('bind'))),
              workspace.localWorkspaceId && rebindEdit === workspace.id && h('div', { className: 'session-sync-rebind' },
                h('div', { className: 'session-sync-bind' },
                  h('input', {
                    value: paths[workspace.id] || '', placeholder: t('rebindPath'),
                    onChange: event => setPaths({ ...paths, [workspace.id]: event.target.value }),
                  }),
                  h(Button, { disabled: !!busy, onClick: () => pick(workspace.id) }, t('chooseDirectory')),
                  h(Button, { disabled: !!busy || !(paths[workspace.id] || '').trim(), onClick: () => checkRebind(workspace) }, busy === `rebind-preview:${workspace.id}` ? t('checking') : t('checkRebind'))),
                rebindPreviews[workspace.id] && h('div', { className: 'session-sync-rebind-preview' },
                  h('div', null, `${t('rebindFromTo', { from: rebindPreviews[workspace.id].fromPath, to: rebindPreviews[workspace.id].toPath })}`),
                  rebindPreviews[workspace.id].existingSessionCount > 0 && h('div', { className: 'session-sync-hint' }, t('rebindExisting', { count: rebindPreviews[workspace.id].existingSessionCount })),
                  rebindPreviews[workspace.id].blocked?.some(item => item.reason === 'unsynced') && h('div', { className: 'session-sync-warning' }, t('rebindBlockedUnsynced')),
                  rebindPreviews[workspace.id].blocked?.some(item => item.reason === 'running') && h('div', { className: 'session-sync-warning' }, t('rebindBlockedRunning')),
                  rebindPreviews[workspace.id].canApply && h('div', { className: 'session-sync-actions' },
                    h(Button, { kind: 'primary', disabled: !!busy, onClick: () => confirmRebind(workspace) }, busy === `rebind:${workspace.id}` ? t('rebinding') : t('confirmRebind'))))),
              sessions.map(session => {
                const fork = activeConflicts.find(item => item.sessionId === session.id);
                const titleConflict = activeTitleConflicts.find(item => item.sessionId === session.id);
                return h('div', { className: 'session-sync-session', key: session.id },
                  h('div', { className: 'session-sync-session-head' },
                    h('strong', null, session.title || t('untitled')),
                    h('div', { className: 'session-sync-badges' },
                      session.branchCount > 1 && h(Badge, null, t('branches', { count: session.branchCount })),
                      session.pinned && h(Badge, null, t('pinned')),
                      session.archived && h(Badge, null, t('archived')),
                      session.activeLocalId && h(Badge, null, t('localReady')))),
                  titleConflict && h('div', { className: 'session-sync-fork' },
                    h('strong', null, t('titleConflictTitle')),
                    h('p', { className: 'session-sync-hint' }, t('titleConflictHint')),
                    h('div', { className: 'session-sync-branches' },
                      h('div', { className: 'session-sync-branch' },
                        h('div', { className: 'session-sync-prompt' }, t('localTitleOption', { title: titleConflict.localTitle })),
                        h(Button, {
                          disabled: !!busy,
                          onClick: () => run(`title:${session.id}:local`, async () => {
                            await api('resolve-title', { destinationId: active.id, sessionId: session.id, choice: 'local' })
                            return t('titleChoiceDone')
                          }),
                        }, t('keepLocalTitle'))),
                      h('div', { className: 'session-sync-branch' },
                        h('div', { className: 'session-sync-prompt' }, t('remoteTitleOption', { title: titleConflict.remoteTitle })),
                        h(Button, {
                          disabled: !!busy,
                          onClick: () => run(`title:${session.id}:remote`, async () => {
                            await api('resolve-title', { destinationId: active.id, sessionId: session.id, choice: 'remote' })
                            return t('titleChoiceDone')
                          }),
                        }, t('useRemoteTitle'))))),
                  active.workspaces.length > 1 && h('div', { className: 'session-sync-move' },
                    h('select', {
                      value: moveTargets[session.id] || active.workspaces.find(item => item.id !== workspace.id)?.id || '',
                      disabled: !!busy,
                      onChange: event => setMoveTargets({ ...moveTargets, [session.id]: event.target.value }),
                    }, active.workspaces.filter(item => item.id !== workspace.id).map(item =>
                      h('option', { key: item.id, value: item.id }, item.title))),
                    h(Button, {
                      disabled: !!busy,
                      onClick: () => {
                        const targetId = moveTargets[session.id] || active.workspaces.find(item => item.id !== workspace.id)?.id
                        const targetTitle = active.workspaces.find(item => item.id === targetId)?.title || ''
                        return run(`move:${session.id}`, async () => {
                          const result = await api('move-session', { destinationId: active.id, sessionId: session.id, workspaceId: targetId })
                          return noticeForLocal(t, t('moveDone', { title: session.title || t('untitled'), workspace: targetTitle }), result.local)
                        })
                      },
                    }, busy === `move:${session.id}` ? t('moving') : t('moveAction'))),
                  fork && h(BranchPreview, {
                    t, destinationId: active.id, sessionId: session.id, conflict: fork, preview: previews[session.id],
                    busy, run, onPreview: preview, onResolved: id => { const next = { ...previews }; delete next[id]; setPreviews(next); },
                  }),
                  !fork && session.activeLocalId && h('div', { className: 'session-sync-meta' }, t('inNativeSidebar')))
              }));
          })),

        h('section', { className: 'session-sync-card' },
          h('div', { className: 'session-sync-card-head' },
            h('div', null, h('h3', null, t('connections')), h('p', { className: 'session-sync-hint' }, t('connectionsHint'))),
            h(Button, { disabled: !!busy, onClick: () => { setShowConnect(!showConnect); setShowDestination(false); } }, showConnect ? t('cancel') : t('addConnection'))),
          showConnect && h(ConnectForm, { t, busy, run, onDone: () => setShowConnect(false) }),
          connections.map(connection => h('div', { className: 'session-sync-connection', key: connection.id },
            h('div', null, h('strong', null, connection.label), h('div', { className: 'session-sync-path' }, connection.remoteUrl), h('div', { className: 'session-sync-meta' }, connection.hasToken ? t('tokenSaved') : t('tokenMissing'))),
            h(Button, { disabled: !!busy, onClick: () => setTokenEdit(tokenEdit === connection.id ? null : connection.id) }, t('replaceToken')),
            tokenEdit === connection.id && h(ReplaceTokenForm, { t, connection, busy, run, onDone: () => setTokenEdit(null) })))),

        h('section', { className: 'session-sync-card' },
          h('div', { className: 'session-sync-card-head' },
            h('div', null, h('h3', null, t('destinations')), h('p', { className: 'session-sync-hint' }, t('destinationsHint'))),
            h(Button, { disabled: !!busy || connections.length === 0, onClick: () => { setShowDestination(!showDestination); setShowConnect(false); } }, showDestination ? t('cancel') : t('addDestination'))),
          showDestination && h(DestinationForm, { t, connections, busy, run, onDone: () => setShowDestination(false) }),
          h('p', { className: 'session-sync-hint session-sync-privacy' }, t('privacyNote'))));
    }

    function InfoTip({ t, children }) {
      const [open, setOpen] = React.useState(false);
      const [placement, setPlacement] = React.useState(null);
      const buttonRef = React.useRef(null);
      const hideTimer = React.useRef(null);
      const place = React.useCallback(() => {
        const button = buttonRef.current;
        if (!button) return;
        const rect = button.getBoundingClientRect();
        const width = Math.min(360, window.innerWidth - 24);
        const left = Math.min(Math.max(12, rect.left), window.innerWidth - width - 12);
        let top = rect.bottom + 8;
        let maxHeight = window.innerHeight - top - 12;
        if (maxHeight < 170) {
          top = Math.max(12, rect.top - 268);
          maxHeight = Math.max(100, rect.top - top - 8);
        }
        setPlacement({ top, left, width, maxHeight: Math.max(100, maxHeight) });
      }, []);
      const show = () => {
        if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null; }
        place();
        setOpen(true);
      };
      const hide = () => {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        hideTimer.current = setTimeout(() => { setOpen(false); hideTimer.current = null; }, 140);
      };
      React.useEffect(() => () => { if (hideTimer.current) clearTimeout(hideTimer.current); }, []);
      React.useEffect(() => {
        if (!open) return undefined;
        const update = () => place();
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); };
      }, [open, place]);
      const tooltip = open && placement && h('span', {
        role: 'tooltip', className: 'session-sync-info-pop',
        style: { top: placement.top, left: placement.left, width: placement.width, maxHeight: placement.maxHeight },
        onMouseEnter: () => { if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null; } },
        onMouseLeave: hide,
      }, children);
      return h('span', {
        className: 'session-sync-info', onMouseEnter: show, onMouseLeave: hide,
        onFocus: show, onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) hide(); },
      },
      h('button', {
        ref: buttonRef, type: 'button', className: 'session-sync-info-button',
        'aria-label': t('moreInfo'), 'aria-expanded': open, 'aria-haspopup': 'true', onKeyDown: event => { if (event.key === 'Escape') { setOpen(false); event.stopPropagation(); } },
        onClick: () => { if (open) setOpen(false); else show(); },
      }, 'i'),
      tooltip && (ReactDOM?.createPortal ? ReactDOM.createPortal(tooltip, document.body) : tooltip));
    }

    function WorkspacePlanner({ t }) {
      const [data, setData] = React.useState(null);
      const [drafts, setDrafts] = React.useState({});
      const [importPath, setImportPath] = React.useState('E:\\WORKSPACE-INDEX.md');
      const [busy, setBusy] = React.useState('');
      const [error, setError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const resetDrafts = next => setDrafts(Object.fromEntries(next.projects.map(project => [project.directory, { ...project }])));
      const load = async () => {
        setBusy('load'); setError('');
        try {
          const next = await api('workspace-index');
          setData(next); resetDrafts(next);
          if (!next.filePath) setImportPath('E:\\WORKSPACE-INDEX.md');
        } catch (reason) { setError(reason.message || String(reason)); }
        finally { setBusy(''); }
      };
      React.useEffect(() => { load(); }, []);
      const importIndex = async () => {
        setBusy('import'); setError(''); setNotice('');
        try {
          const next = await api('workspace-index/import', { path: importPath.trim() });
          setData(next); resetDrafts(next); setNotice(t('indexImported', { count: next.projects.length }));
        } catch (reason) { setError(reason.message || String(reason)); }
        finally { setBusy(''); }
      };
      const discover = async () => {
        setBusy('discover'); setError(''); setNotice('');
        try {
          const next = await api('workspace-index/discover', {});
          setData(next); resetDrafts(next); setNotice(t('indexDiscovered', { count: next.added || 0 }));
        } catch (reason) { setError(reason.message || String(reason)); }
        finally { setBusy(''); }
      };
      const save = async (directory) => {
        setBusy(directory); setError(''); setNotice('');
        const draft = drafts[directory];
        const patch = {};
        for (const key of ['type', 'status', 'purpose', 'continueStatus', 'progress', 'stack', 'entry', 'docs', 'git', 'dshWorkspace', 'sync', 'notes', 'cleanupRange']) patch[key] = draft[key] || '';
        try {
          const next = await api('workspace-index/update', { directory, patch });
          setData(next); resetDrafts(next);
          setNotice(next.lastExportError ? t('workspaceSavedExportFailed', { error: next.lastExportError }) : t('workspaceSaved'));
        } catch (reason) { setError(reason.message || String(reason)); }
        finally { setBusy(''); }
      };
      const setDraft = (directory, key, value) => setDrafts({ ...drafts, [directory]: { ...drafts[directory], [key]: value } });

      if (!data) return h('div', { className: 'session-sync-empty' }, error || (busy ? t('loading') : ''));
      const alerts = [
        error && h('div', { key: 'error', className: 'session-sync-alert session-sync-alert-error', role: 'alert' }, error),
        notice && h('div', { key: 'notice', className: 'session-sync-alert session-sync-alert-ok', role: 'status' }, notice),
        data.lastExportError && h('div', { key: 'export', className: 'session-sync-alert session-sync-alert-error' }, t('indexExportPersistentError', { error: data.lastExportError })),
      ].filter(Boolean);
      if (!data.filePath) {
        return h('div', { className: 'session-sync-pane' }, alerts,
          h('section', { className: 'session-sync-empty-state' },
            h('div', { className: 'session-sync-empty-mark' }, h(SyncIcon)),
            h('h3', null, t('indexEmptyTitle')),
            h('p', null, t('indexEmptyBody')),
            h('div', { className: 'session-sync-index-import' },
              h('input', { value: importPath, onChange: event => setImportPath(event.target.value), placeholder: 'E:\\WORKSPACE-INDEX.md', 'aria-label': t('indexFilePath') }),
              h(Button, { kind: 'primary', disabled: !!busy, onClick: importIndex }, busy === 'import' ? t('importingIndex') : t('importIndex')))));
      }
      const statuses = ['active', 'paused', 'archived', 'scratch', 'unknown'];
      const filtered = data.projects.filter(project => filter === 'all' || project.status === filter);
      const countFor = status => data.projects.filter(project => project.status === status).length;
      return h('div', { className: 'session-sync-pane' }, alerts,
        h('section', { className: 'session-sync-card session-sync-index-head' },
          h('div', { className: 'session-sync-card-head' },
            h('div', null, h('h3', null, t('workspacePlannerTitle')), h('div', { className: 'session-sync-path' }, data.filePath)),
            h('div', { className: 'session-sync-actions' },
              h(Button, { disabled: !!busy, onClick: load }, busy === 'load' ? t('loading') : t('refresh')),
              h(Button, { disabled: !!busy, onClick: discover }, busy === 'discover' ? t('discovering') : t('discoverWorkspaces'))))),
        h('div', { className: 'session-sync-index-toolbar' },
          h('div', { className: 'session-sync-filter-pills', role: 'group', 'aria-label': t('filterStatus') },
            h('button', { type: 'button', className: `session-sync-filter-pill${filter === 'all' ? ' is-active' : ''}`, onClick: () => setFilter('all') }, `${t('allStatuses')} ${data.projects.length}`),
            statuses.map(status => h('button', { key: status, type: 'button', className: `session-sync-filter-pill${filter === status ? ' is-active' : ''}`, disabled: countFor(status) === 0, onClick: () => setFilter(status) }, `${t(`status_${status}`)} ${countFor(status)}`))),
          h('span', { className: 'session-sync-meta' }, t('lastReviewed', { date: data.lastReviewed || t('notReviewed') }))),
        data.projects.length === 0 && h('p', { className: 'session-sync-empty-line' }, t('indexNoProjects')),
        filtered.map(project => {
          const draft = drafts[project.directory] || project;
          const isBusy = busy === project.directory;
          const isRecord = draft.type === 'records' || draft.type === 'scratch';
          return h('details', { className: 'session-sync-project', key: project.directory },
            h('summary', { className: 'session-sync-project-summary' },
              h('span', { className: 'session-sync-project-name' }, project.directory),
              h('span', { className: 'session-sync-project-purpose' }, draft.purpose || t('purposeMissing')),
              h('span', { className: 'session-sync-project-badges' }, h(Badge, null, t(`type_${draft.type}`)), h(Badge, null, t(`status_${draft.status}`)))),
            h('div', { className: 'session-sync-project-body' },
              h('div', { className: 'session-sync-project-meta' }, h('span', { className: 'session-sync-path' }, project.path), h('span', { className: 'session-sync-meta' }, t('lastConfirmed', { date: project.lastConfirmed || '—' }))),
              h('div', { className: 'session-sync-project-grid' },
                h(Field, { label: t('fieldType') }, h('select', { value: draft.type, onChange: event => setDraft(project.directory, 'type', event.target.value) }, data.types.map(type => h('option', { key: type, value: type }, t(`type_${type}`))))),
                h(Field, { label: t('fieldStatus') }, h('select', { value: draft.status, onChange: event => setDraft(project.directory, 'status', event.target.value) }, data.statuses.map(status => h('option', { key: status, value: status }, t(`status_${status}`)))))),
              h(Field, { label: t('fieldPurpose') }, h('textarea', { rows: 2, value: draft.purpose || '', onChange: event => setDraft(project.directory, 'purpose', event.target.value), placeholder: t('purposePlaceholder') })),
              h('div', { className: 'session-sync-project-grid' },
                h(Field, { label: isRecord ? t('fieldRetention') : t('fieldContinue') }, h('input', { value: draft.continueStatus || '', onChange: event => setDraft(project.directory, 'continueStatus', event.target.value) }))),
              h(Field, { label: t('fieldNotes') }, h('textarea', { rows: 2, value: draft.notes || '', onChange: event => setDraft(project.directory, 'notes', event.target.value) })),
              h('details', { className: 'session-sync-more-fields' }, h('summary', null, t('moreFields')),
                isRecord
                  ? h(Field, { label: t('fieldCleanup') }, h('textarea', { rows: 2, value: draft.cleanupRange || '', onChange: event => setDraft(project.directory, 'cleanupRange', event.target.value) }))
                  : h('div', null,
                    h(Field, { label: t('fieldProgress') }, h('textarea', { rows: 2, value: draft.progress || '', onChange: event => setDraft(project.directory, 'progress', event.target.value) })),
                    h(Field, { label: t('fieldStack') }, h('input', { value: draft.stack || '', onChange: event => setDraft(project.directory, 'stack', event.target.value) })),
                    h(Field, { label: t('fieldEntry') }, h('textarea', { rows: 2, value: draft.entry || '', onChange: event => setDraft(project.directory, 'entry', event.target.value) }))),
                h(Field, { label: t('fieldDocs') }, h('input', { value: draft.docs || '', onChange: event => setDraft(project.directory, 'docs', event.target.value) })),
                h(Field, { label: t('fieldGit') }, h('input', { value: draft.git || '', onChange: event => setDraft(project.directory, 'git', event.target.value) })),
                !isRecord && h('div', { className: 'session-sync-project-grid' },
                  h(Field, { label: t('fieldDsh') }, h('input', { value: draft.dshWorkspace || '', onChange: event => setDraft(project.directory, 'dshWorkspace', event.target.value) })),
                  h(Field, { label: t('fieldSync') }, h('input', { value: draft.sync || '', onChange: event => setDraft(project.directory, 'sync', event.target.value) })))),
              h('div', { className: 'session-sync-project-actions' },
                h(Button, { kind: 'primary', disabled: !!busy, onClick: () => save(project.directory) }, isBusy ? t('saving') : t('saveWorkspace')))));
        }),
        h('p', { className: 'session-sync-privacy-line' }, t('indexStorageNote'), h(InfoTip, { t }, t('indexStorageInfo'))));
    }

    function SyncManager({ t, initialTab = 'sync' }) {
      const snapshot = React.useSyncExternalStore(subscribe, getView, getView);
      const [tab, setTab] = React.useState(initialTab);
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [error, setError] = React.useState('');
      const [showConnect, setShowConnect] = React.useState(false);
      const [showDestination, setShowDestination] = React.useState(false);
      const [tokenEdit, setTokenEdit] = React.useState(null);
      const [selected, setSelected] = React.useState({});
      const [paths, setPaths] = React.useState({});
      const [previews, setPreviews] = React.useState({});
      const [rebindEdit, setRebindEdit] = React.useState(null);
      const [rebindPreviews, setRebindPreviews] = React.useState({});
      const [moveTargets, setMoveTargets] = React.useState({});
      const [showLocal, setShowLocal] = React.useState(false);
      const [showWorkspaces, setShowWorkspaces] = React.useState(false);
      const status = snapshot.status;
      const active = status?.destinations?.find(item => item.id === status.activeDestinationId);
      const activeConnection = active ? status.connections.find(item => item.id === active.connectionId) : null;

      React.useEffect(() => {
        if (!snapshot.status && !snapshot.loading) refreshStatus().catch(() => {});
      }, []);
      React.useEffect(() => {
        setSelected({}); setPreviews({}); setPaths({}); setRebindEdit(null); setRebindPreviews({});
        setMoveTargets({}); setNotice(''); setError(''); setShowLocal(false); setShowWorkspaces(false);
      }, [active?.id]);

      const run = async (label, work) => {
        setBusy(label); setError(''); setNotice('');
        try {
          const message = await work();
          await refreshStatus();
          if (message) setNotice(message);
        } catch (reason) {
          setError(reason.message || String(reason));
          await refreshStatus().catch(() => {});
        } finally { setBusy(''); }
      };

      const goConfig = (which) => {
        setTab('config');
        setShowConnect(which === 'connection');
        setShowDestination(which === 'destination');
      };

      const upload = (workspaceIds) => run('upload', async () => {
        const result = await api('upload', { destinationId: active.id, ...(workspaceIds?.length ? { workspaceIds } : {}) });
        setSelected({});
        const warnings = result.captured?.warnings || [];
        if (result.unchanged) return t('uploadUnchanged');
        const attachmentNote = result.newAttachmentBytes > 0 ? ` ${t('attachmentsUploaded', { size: formatBytes(result.newAttachmentBytes) })}` : '';
        return `${t(result.createdRemote ? 'uploadCreated' : 'uploadDone', { count: result.uploadedPacks || 0 })}${attachmentNote}${warnings.length ? ` ${t('warnings', { text: warnings.join(' ') })}` : ''}`;
      });

      const download = () => run('download', async () => {
        const result = await api('download', { destinationId: active.id });
        if (result.unchanged) return t('downloadUnchanged');
        const parts = [t('downloadDone', { count: result.downloadedPacks || 0 })];
        if (result.verifiedBlobs > 0) parts.push(t('attachmentsVerified', { count: result.verifiedBlobs }));
        if (result.conflicts?.length) parts.push(t('downloadConflicts', { count: result.conflicts.length }));
        parts.push(noticeForLocal(t, '', result.local));
        setPreviews({});
        return parts.filter(Boolean).join(' ');
      });

      const activate = (id) => run('activate', async () => { await api('activate', { destinationId: id }); return ''; });
      const bind = (workspace) => run(`bind:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const result = await api('bind-workspace', { destinationId: active.id, workspaceId: workspace.id, path });
        return noticeForLocal(t, t('bindDone'), result.local);
      });
      const pick = async (workspaceId) => {
        try {
          const picked = await chooseDirectory();
          if (picked) setPaths({ ...paths, [workspaceId]: picked });
        } catch (reason) { setError(reason.message || String(reason)); }
      };
      const preview = async (sessionId, heads) => {
        try {
          const result = await api('branch-preview', { destinationId: active.id, sessionId, heads });
          setPreviews({ ...previews, [sessionId]: result });
        } catch (reason) { setError(reason.message || String(reason)); }
      };
      const checkRebind = (workspace) => run(`rebind-preview:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const previewResult = await api('rebind-preview', { destinationId: active.id, workspaceId: workspace.id, path });
        setRebindPreviews({ ...rebindPreviews, [workspace.id]: previewResult });
        return previewResult.canApply ? t('rebindPreviewReady') : t('rebindPreviewBlocked');
      });
      const confirmRebind = (workspace) => run(`rebind:${workspace.id}`, async () => {
        const path = (paths[workspace.id] || '').trim();
        const result = await api('rebind-workspace', { destinationId: active.id, workspaceId: workspace.id, path });
        const next = { ...rebindPreviews }; delete next[workspace.id]
        setRebindPreviews(next); setRebindEdit(null)
        return noticeForLocal(t, t('rebindDone'), result.local)
      });

      if (!status) {
        return h('div', { className: 'session-sync-empty' }, snapshot.loading ? t('loading') : (snapshot.statusError || t('loading')));
      }
      const connections = status.connections || [];
      const destinations = status.destinations || [];
      const boundIds = new Set(Object.values(active?.bindings || {}).map(binding => binding.localWorkspaceId));
      const localChoices = (status.localWorkspaces || []).filter(workspace => !boundIds.has(workspace.id));
      const selectedIds = Object.keys(selected).filter(id => selected[id]);
      const activeConflicts = active?.conflicts || [];
      const activeTitleConflicts = active?.titleConflicts || [];
      const latestUndo = active?.undo?.length ? active.undo[active.undo.length - 1] : null;
      const unboundWorkspaces = (active?.workspaces || []).some(workspace => !workspace.localWorkspaceId);
      const needsAttention = unboundWorkspaces || activeConflicts.length > 0 || activeTitleConflicts.length > 0;
      const workspacesVisible = showWorkspaces || needsAttention;
      const bindingsCount = Object.keys(active?.bindings || {}).length;
      const tabs = h('div', { className: 'session-sync-tabs', role: 'tablist' },
        h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'sync', className: `session-sync-tab${tab === 'sync' ? ' is-active' : ''}`, onClick: () => setTab('sync') }, t('tabSync')),
        h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'config', className: `session-sync-tab${tab === 'config' ? ' is-active' : ''}`, onClick: () => setTab('config') }, t('tabConfig')),
        h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'workspace', className: `session-sync-tab${tab === 'workspace' ? ' is-active' : ''}`, onClick: () => setTab('workspace') }, t('tabWorkspace')));

      let panel
      if (tab === 'config') {
        panel = h('div', { className: 'session-sync-pane' },
          h('section', { className: 'session-sync-card' },
            h('div', { className: 'session-sync-card-head' },
              h('div', { className: 'session-sync-heading-with-info' }, h('h3', null, t('connections')), h(InfoTip, { t }, t('connectionsHint'))),
              h(Button, { disabled: !!busy, onClick: () => { setShowConnect(!showConnect); setShowDestination(false); } }, showConnect ? t('cancel') : t('addConnection'))),
            showConnect && h(ConnectForm, { t, busy, run, onDone: () => setShowConnect(false) }),
            connections.length === 0 && h('p', { className: 'session-sync-empty-line' }, t('noConnections')),
            connections.map(connection => h('div', { className: 'session-sync-connection', key: connection.id },
              h('div', null, h('strong', null, connection.label), h('div', { className: 'session-sync-path' }, connection.remoteUrl), h('div', { className: 'session-sync-meta' }, connection.hasToken ? t('tokenSaved') : t('tokenMissing'))),
              h(Button, { disabled: !!busy, onClick: () => setTokenEdit(tokenEdit === connection.id ? null : connection.id) }, t('replaceToken')),
              tokenEdit === connection.id && h(ReplaceTokenForm, { t, connection, busy, run, onDone: () => setTokenEdit(null) })))),
          h('section', { className: 'session-sync-card' },
            h('div', { className: 'session-sync-card-head' },
              h('div', { className: 'session-sync-heading-with-info' }, h('h3', null, t('destinations')), h(InfoTip, { t }, t('destinationsHint'))),
              h(Button, { disabled: !!busy || connections.length === 0, onClick: () => { setShowDestination(!showDestination); setShowConnect(false); } }, showDestination ? t('cancel') : t('addDestination'))),
            showDestination && h(DestinationForm, { t, connections, busy, run, onDone: () => setShowDestination(false) }),
            destinations.length === 0 && h('p', { className: 'session-sync-empty-line' }, t('noDestinations')),
            destinations.map(destination => h('div', { className: 'session-sync-connection', key: destination.id },
              h('div', null, h('strong', null, destination.name), h('div', { className: 'session-sync-meta' }, connections.find(item => item.id === destination.connectionId)?.label || t('unknownConnection'))),
              destination.id === active?.id ? h(Badge, null, t('currentDestination')) : h(Button, { disabled: !!busy, onClick: () => activate(destination.id) }, t('makeCurrent'))))),
          h('p', { className: 'session-sync-privacy-line' }, t('privacyShort'), h(InfoTip, { t }, t('privacyNote'))));
      } else if (tab === 'workspace') {
        panel = h('div', { className: 'session-sync-pane' }, h(WorkspacePlanner, { t }));
      } else if (!active) {
        const hasConnection = connections.length > 0;
        panel = h('div', { className: 'session-sync-empty-state' },
          h('div', { className: 'session-sync-empty-mark' }, h(SyncIcon)),
          h('h3', null, hasConnection ? t('emptyNoDestTitle') : t('emptyNoConnTitle')),
          h('p', null, hasConnection ? t('emptyNoDestBody') : t('emptyNoConnBody')),
          h('div', { className: 'session-sync-actions session-sync-empty-actions' },
            h(Button, { kind: 'primary', disabled: !!busy, onClick: () => goConfig(hasConnection ? 'destination' : 'connection') }, hasConnection ? t('addDestination') : t('addConnection'))),
          h('button', { type: 'button', className: 'session-sync-link', onClick: () => goConfig() }, t('manageConnections')));
      } else {
        const statusPills = [];
        if (active.pending) statusPills.push(h('span', { className: 'session-sync-pill session-sync-pill-pending', key: 'pending' }, active.pendingPacks ? t('pendingPacks', { count: active.pendingPacks }) : t('pendingChanges')));
        else if (activeConflicts.length === 0 && activeTitleConflicts.length === 0) statusPills.push(h('span', { className: 'session-sync-pill session-sync-pill-ok', key: 'ok' }, t('upToDate')));
        if (activeConflicts.length > 0) statusPills.push(h('span', { className: 'session-sync-pill session-sync-pill-warn', key: 'fork' }, t('conflictsPending', { count: activeConflicts.length })));
        if (activeTitleConflicts.length > 0) statusPills.push(h('span', { className: 'session-sync-pill session-sync-pill-warn', key: 'title' }, t('titleConflictWarning', { count: activeTitleConflicts.length })));
        panel = h('div', { className: 'session-sync-pane' },
          h('section', { className: 'session-sync-hero' },
            h('div', { className: 'session-sync-hero-top' },
              h('div', null,
                h('div', { className: 'session-sync-eyebrow' }, t('activeDestination')),
                h('h3', null, active.name),
                h('div', { className: 'session-sync-meta' }, activeConnection?.label || t('unknownConnection'))),
              destinations.length > 1 && h('select', { className: 'session-sync-destination-select', value: active.id, disabled: !!busy, 'aria-label': t('activeDestination'), onChange: event => activate(event.target.value) },
                destinations.map(item => h('option', { key: item.id, value: item.id }, item.name)))),
            h('div', { className: 'session-sync-pills' }, statusPills),
            h('div', { className: 'session-sync-actions session-sync-main-actions' },
              h(Button, { kind: 'primary', disabled: !!busy || activeTitleConflicts.length > 0 || bindingsCount === 0, onClick: () => upload() }, busy === 'upload' ? t('uploading') : t('upload')),
              h(Button, { disabled: !!busy, onClick: download }, busy === 'download' ? t('downloading') : t('download'))),
            latestUndo && h('div', { className: 'session-sync-undo' },
              h('span', { className: 'session-sync-hint' }, t('undoAvailable', { title: latestUndo.summary.title, from: latestUndo.summary.toPath, to: latestUndo.summary.fromPath })),
              h(Button, {
                disabled: !!busy,
                onClick: () => run('undo', async () => {
                  const result = await api('undo-local', { destinationId: active.id });
                  return t('undoDone', { title: result.summary.title, path: result.summary.fromPath });
                }),
              }, busy === 'undo' ? t('undoing') : t('undoAction'))),
            latestUndo && h('p', { className: 'session-sync-hint session-sync-undo-warning' }, t('uploadIrreversible')),
            h('div', { className: 'session-sync-hero-foot' }, h('button', { type: 'button', className: 'session-sync-link', onClick: () => goConfig() }, t('manageConnections')))),

          localChoices.length > 0 && (bindingsCount === 0 || showLocal) && h('section', { className: 'session-sync-card session-sync-soft-card' },
            h('div', { className: 'session-sync-card-head' },
              h('h3', null, t('localWorkspaces')),
              bindingsCount > 0 && h(Button, { disabled: !!busy, onClick: () => setShowLocal(false) }, t('cancel'))),
            h('div', { className: 'session-sync-checks' }, localChoices.map(workspace => h('label', { className: 'session-sync-check', key: workspace.id },
              h('input', {
                type: 'checkbox', checked: !!selected[workspace.id],
                onChange: event => setSelected({ ...selected, [workspace.id]: event.target.checked }),
              }),
              h('span', null, h('strong', null, workspace.title), h('span', { className: 'session-sync-path' }, workspace.path), h('span', { className: 'session-sync-meta' }, t('sessionsAvailable', { count: workspace.sessionCount })))))),
            selectedIds.length > 0 && h('div', { className: 'session-sync-actions' },
              h(Button, { kind: 'primary', disabled: !!busy, onClick: () => upload(selectedIds) }, busy === 'upload' ? t('uploading') : t('uploadSelected', { count: selectedIds.length })))),

          h('section', { className: 'session-sync-card' },
            h('div', { className: 'session-sync-card-head' },
              h('div', null, h('h3', null, t('syncedWorkspaces')), h('div', { className: 'session-sync-meta' }, t('workspaceSummary', { workspaces: active.workspaces.length, sessions: active.sessions.length }))),
              h('div', { className: 'session-sync-actions' },
                bindingsCount > 0 && localChoices.length > 0 && h(Button, { disabled: !!busy, onClick: () => setShowLocal(!showLocal) }, t('addLocalWorkspaces')),
                h(Button, { disabled: !!busy, onClick: () => setShowWorkspaces(!showWorkspaces) }, workspacesVisible ? t('hideWorkspaces') : t('showWorkspaces')))),
            workspacesVisible && active.workspaces.length === 0 && h('p', { className: 'session-sync-empty-line' }, t('noSyncedWorkspaces')),
            workspacesVisible && active.workspaces.map(workspace => {
              const sessions = active.sessions.filter(session => session.workspaceId === workspace.id);
              const conflict = activeConflicts.find(item => sessions.some(session => session.id === item.sessionId));
              return h('div', { className: 'session-sync-workspace', key: workspace.id },
                h('div', { className: 'session-sync-workspace-head' },
                  h('div', null, h('strong', null, workspace.title), workspace.localWorkspaceId && h('div', { className: 'session-sync-path' }, workspace.localPath)),
                  !workspace.localWorkspaceId
                    ? h(Badge, null, t('notBound'))
                    : h(Button, {
                      disabled: !!busy,
                      onClick: () => {
                        if (rebindEdit === workspace.id) { setRebindEdit(null); return }
                        setPaths({ ...paths, [workspace.id]: workspace.localPath || '' })
                        setRebindEdit(workspace.id)
                        const next = { ...rebindPreviews }; delete next[workspace.id]; setRebindPreviews(next)
                      },
                    }, rebindEdit === workspace.id ? t('cancel') : t('rebind'))),
                !workspace.localWorkspaceId && h('div', { className: 'session-sync-bind' },
                  h('input', { value: paths[workspace.id] || '', placeholder: t('bindPath'), onChange: event => setPaths({ ...paths, [workspace.id]: event.target.value }) }),
                  h(Button, { disabled: !!busy, onClick: () => pick(workspace.id) }, t('chooseDirectory')),
                  h(Button, { kind: 'primary', disabled: !!busy || !(paths[workspace.id] || '').trim(), onClick: () => bind(workspace) }, busy === `bind:${workspace.id}` ? t('binding') : t('bind'))),
                workspace.localWorkspaceId && rebindEdit === workspace.id && h('div', { className: 'session-sync-rebind' },
                  h('div', { className: 'session-sync-bind' },
                    h('input', { value: paths[workspace.id] || '', placeholder: t('rebindPath'), onChange: event => setPaths({ ...paths, [workspace.id]: event.target.value }) }),
                    h(Button, { disabled: !!busy, onClick: () => pick(workspace.id) }, t('chooseDirectory')),
                    h(Button, { disabled: !!busy || !(paths[workspace.id] || '').trim(), onClick: () => checkRebind(workspace) }, busy === `rebind-preview:${workspace.id}` ? t('checking') : t('checkRebind'))),
                  rebindPreviews[workspace.id] && h('div', { className: 'session-sync-rebind-preview' },
                    h('div', null, `${t('rebindFromTo', { from: rebindPreviews[workspace.id].fromPath, to: rebindPreviews[workspace.id].toPath })}`),
                    rebindPreviews[workspace.id].existingSessionCount > 0 && h('div', { className: 'session-sync-hint' }, t('rebindExisting', { count: rebindPreviews[workspace.id].existingSessionCount })),
                    rebindPreviews[workspace.id].blocked?.some(item => item.reason === 'unsynced') && h('div', { className: 'session-sync-warning' }, t('rebindBlockedUnsynced')),
                    rebindPreviews[workspace.id].blocked?.some(item => item.reason === 'running') && h('div', { className: 'session-sync-warning' }, t('rebindBlockedRunning')),
                    rebindPreviews[workspace.id].canApply && h('div', { className: 'session-sync-actions' },
                      h(Button, { kind: 'primary', disabled: !!busy, onClick: () => confirmRebind(workspace) }, busy === `rebind:${workspace.id}` ? t('rebinding') : t('confirmRebind'))))),
                sessions.map(session => {
                  const fork = activeConflicts.find(item => item.sessionId === session.id);
                  const titleConflict = activeTitleConflicts.find(item => item.sessionId === session.id);
                  return h('div', { className: 'session-sync-session', key: session.id },
                    h('div', { className: 'session-sync-session-head' },
                      h('strong', null, session.title || t('untitled')),
                      h('div', { className: 'session-sync-badges' },
                        session.branchCount > 1 && h(Badge, null, t('branches', { count: session.branchCount })),
                        session.pinned && h(Badge, null, t('pinned')),
                        session.archived && h(Badge, null, t('archived')),
                        session.activeLocalId && h(Badge, null, t('localReady')))),
                    titleConflict && h('div', { className: 'session-sync-fork' },
                      h('strong', null, t('titleConflictTitle')),
                      h('p', { className: 'session-sync-hint' }, t('titleConflictHint')),
                      h('div', { className: 'session-sync-branches' },
                        h('div', { className: 'session-sync-branch' },
                          h('div', { className: 'session-sync-prompt' }, t('localTitleOption', { title: titleConflict.localTitle })),
                          h(Button, { disabled: !!busy, onClick: () => run(`title:${session.id}:local`, async () => { await api('resolve-title', { destinationId: active.id, sessionId: session.id, choice: 'local' }); return t('titleChoiceDone') }) }, t('keepLocalTitle'))),
                        h('div', { className: 'session-sync-branch' },
                          h('div', { className: 'session-sync-prompt' }, t('remoteTitleOption', { title: titleConflict.remoteTitle })),
                          h(Button, { disabled: !!busy, onClick: () => run(`title:${session.id}:remote`, async () => { await api('resolve-title', { destinationId: active.id, sessionId: session.id, choice: 'remote' }); return t('titleChoiceDone') }) }, t('useRemoteTitle'))))),
                    active.workspaces.length > 1 && h('div', { className: 'session-sync-move' },
                      h('select', {
                        value: moveTargets[session.id] || active.workspaces.find(item => item.id !== workspace.id)?.id || '', disabled: !!busy,
                        onChange: event => setMoveTargets({ ...moveTargets, [session.id]: event.target.value }),
                      }, active.workspaces.filter(item => item.id !== workspace.id).map(item => h('option', { key: item.id, value: item.id }, item.title))),
                      h(Button, {
                        disabled: !!busy,
                        onClick: () => {
                          const targetId = moveTargets[session.id] || active.workspaces.find(item => item.id !== workspace.id)?.id
                          const targetTitle = active.workspaces.find(item => item.id === targetId)?.title || ''
                          return run(`move:${session.id}`, async () => {
                            const result = await api('move-session', { destinationId: active.id, sessionId: session.id, workspaceId: targetId })
                            return noticeForLocal(t, t('moveDone', { title: session.title || t('untitled'), workspace: targetTitle }), result.local)
                          })
                        },
                      }, busy === `move:${session.id}` ? t('moving') : t('moveAction'))),
                    fork && h(BranchPreview, {
                      t, destinationId: active.id, sessionId: session.id, conflict: fork, preview: previews[session.id],
                      busy, run, onPreview: preview, onResolved: id => { const next = { ...previews }; delete next[id]; setPreviews(next); },
                    }),
                    !fork && session.activeLocalId && h('div', { className: 'session-sync-meta' }, t('inNativeSidebar')))
                }));
            })),
          h('p', { className: 'session-sync-privacy-line' }, t('privacyShort'), h(InfoTip, { t }, t('privacyNote'))));
      }

      return h('div', { className: 'session-sync-manager' },
        error && h('div', { className: 'session-sync-alert session-sync-alert-error', role: 'alert' }, error),
        notice && h('div', { className: 'session-sync-alert session-sync-alert-ok', role: 'status' }, notice),
        snapshot.statusError && h('div', { className: 'session-sync-alert session-sync-alert-error', role: 'alert' }, snapshot.statusError),
        tabs, panel);
    }

    function SyncOverlay({ t }) {
      const snapshot = React.useSyncExternalStore(subscribe, getView, getView);
      React.useEffect(() => {
        if (!snapshot.open) return undefined;
        const onKey = (event) => { if (event.key === 'Escape') closeSync(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [snapshot.open]);
      if (!snapshot.open) return null;
      return h('div', {
        className: 'session-sync-overlay',
        onMouseDown: event => { if (event.target === event.currentTarget) closeSync(); },
      }, h('section', { className: 'session-sync-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': t('title') },
        h('div', { className: 'session-sync-dialog-head' },
          h('h2', null, t('title')),
          h(Button, { onClick: closeSync }, t('close'))),
        h(SyncManager, { t, initialTab: 'sync' })));
    }

    function SettingsPage({ t }) {
      return h('div', { className: 'session-sync-settings-page' },
        h('h2', { className: 'session-sync-settings-title' }, t('title')),
        h(SyncManager, { t, initialTab: 'config' }));
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace'],
      apply(ctx) {
        chooseDirectory = () => ctx.uiWorkspace?.pickDirectory?.() ?? Promise.resolve(null);
        ctx.effect(() => ctx.locale.register(NS, {
          en: {
            title: 'Session sync', footerLabel: 'Session sync', close: 'Close', refresh: 'Refresh', loading: 'Loading session sync…',
            settingsHint: 'Manual, encrypted Git handoff. Nothing is uploaded or downloaded until you press a button.',
            dialogHint: 'Manual handoff for one computer at a time. A pull can extend the same conversation; two independent continuations stay as branches.',
            syncNow: 'Sync now', activeDestination: 'Active destination', noDestination: 'Create a Git connection and a sync destination below.',
            upload: 'Upload local progress', downloading: 'Downloading…', uploading: 'Uploading…', download: 'Download remote progress',
            uploadDone: 'Uploaded {count} new record pack(s).', uploadCreated: 'Initialized the remote and uploaded {count} record pack(s).',
            uploadUnchanged: 'There is no new local progress to upload.', downloadDone: 'Downloaded {count} new record pack(s).',
            attachmentsUploaded: 'Added {size} of new encrypted attachment data.', attachmentsVerified: 'Verified {count} encrypted attachment object(s).',
            downloadUnchanged: 'This destination is already up to date.', downloadConflicts: '{count} conversation(s) have two independent continuations.',
            pendingPacks: '{count} record pack(s) waiting to upload', pendingChanges: 'Unuploaded changes', conflictsPending: '{count} fork(s) need a main branch',
            titleConflictWarning: '{count} conversation title conflict(s) need a choice',
            manualHint: 'Only this computer changes local progress. Upload before you leave; download before you continue on another computer.',
            noBindingsHint: 'Choose one or more local workspaces below for the first upload, or download an existing sync space and bind its workspaces.',
            localWorkspaces: 'Local workspaces', localWorkspacesHint: 'Only workspaces you select or already bound are included. New conversations in a bound workspace are picked up by a later upload.',
            noLocalChoices: 'Every local workspace is already bound.', sessionsAvailable: '{count} conversation(s)', uploadSelected: 'Upload {count} selected workspace(s)',
            syncedWorkspaces: 'Synced workspaces', noSyncedWorkspaces: 'No synced workspaces yet.', notBound: 'No local directory',
            bindPath: 'Path to an existing local folder', chooseDirectory: 'Choose folder…', bind: 'Bind folder', binding: 'Binding…',
            untitled: 'Untitled conversation', pinned: 'Pinned', archived: 'Archived', branches: '{count} branches', localReady: 'Local copy ready',
            inNativeSidebar: 'Available in the native DSH sidebar.', bindDone: 'Bound the workspace to this computer.',
            rebind: 'Rebind folder', rebindPath: 'Path to another existing local folder', checkRebind: 'Check change', checking: 'Checking…',
            rebindPreviewReady: 'Review the change, then confirm.', rebindPreviewBlocked: 'This change is blocked for now.',
            rebindFromTo: 'Local folder: {from} → {to}', rebindExisting: '{count} existing local conversation(s) in the target folder will remain private unless you later choose to sync them.',
            rebindBlockedUnsynced: 'The current folder has completed local turns that have not been uploaded. Upload them before rebinding.',
            rebindBlockedRunning: 'A conversation in this workspace is still running. Wait for it to finish before rebinding.',
            confirmRebind: 'Confirm rebind', rebinding: 'Rebinding…', rebindDone: 'Rebound this workspace. Existing private conversations in the target were not included.',
            undoAvailable: 'Last local change: rebind “{title}” from {from} back to {to}.', undoAction: 'Undo last local change', undoing: 'Undoing…',
            undoDone: 'Restored “{title}” to {path}. New plugin-created copies were archived, not deleted.',
            forkTitle: 'This conversation has two independent continuations', forkHint: 'Neither side is merged or renumbered. Choose one as the main branch; the other remains preserved.',
            titleConflictTitle: 'This conversation was renamed differently on the two computers', titleConflictHint: 'Choose which title to use. Messages, branches and attachments are not affected.',
            localTitleOption: 'Local title: “{title}”', remoteTitleOption: 'Remote title: “{title}”', keepLocalTitle: 'Keep local title', useRemoteTitle: 'Use remote title',
            titleChoiceDone: 'Saved the chosen title and updated the local conversation.',
            moveAction: 'Move to this workspace', moving: 'Moving…', moveDone: 'Moved “{title}” to “{workspace}”. The old native copy on this computer was archived.',
            reviewFork: 'Review branches', refreshBranches: 'Refresh branches', branch: 'Branch', currentMain: 'Current main', noPrompt: 'No user prompt in this branch.',
            prompts: '{count} prompt(s)', events: '{count} event(s)', chooseMain: 'Make main and continue', resolveDone: 'The selected branch is now the main continuation.',
            localCopies: 'Created {count} native local conversation(s).', warnings: 'Note: {text}',
            connections: 'Git connections', connectionsHint: 'HTTPS and a repository-scoped access token. Tokens stay on this computer in DSH credentials; they are never written to the sync repository or configuration.',
            addConnection: 'Add Git connection', connectionName: 'Connection name', repoUrl: 'Private repository HTTPS address', username: 'Username', token: 'Access token',
            saveConnection: 'Save connection', saving: 'Saving…', cancel: 'Cancel', connectionSaved: 'Saved the Git connection on this computer.',
            connectionHint: 'For GitHub, a fine-grained token with read/write access to this one repository is enough. The username can stay x-access-token. The repository should be private; sync data is encrypted before upload.',
            tokenSaved: 'Token saved on this computer', tokenMissing: 'Token missing', replaceToken: 'Replace token', saveToken: 'Save token', tokenUpdated: 'Replaced the saved token. No sync relation changed.',
            destinations: 'Sync destinations', destinationsHint: 'A destination names one sync space and its encryption passphrase. Add another to switch Git account or repository; local data is never uploaded to a new destination automatically.',
            addDestination: 'New destination', destinationName: 'Destination name', chooseConnection: 'Git connection', passphrase: 'Sync passphrase', confirmPassphrase: 'Repeat passphrase',
            passphraseMismatch: 'The two passphrases do not match.', passphraseHint: 'At least 8 characters. Enter the same passphrase on every computer for this destination. It is stored only on this computer and is not the Git token.',
            createDestination: 'Create destination', destinationCreated: 'Created the sync destination. It is not connected to a repository until upload or download.',
            unknownConnection: 'Missing Git connection', privacyNote: 'Encrypted session packs, titles, workspace metadata and the images/files explicitly attached to conversations are uploaded as separate chunks. Project folders, arbitrary files merely mentioned in chat, API keys, model settings and permission policies are never included.',
            moreInfo: 'More information', tabSync: 'Sync', tabConfig: 'Connections & destinations', tabWorkspace: 'Workspaces',
            workspacePlannerTitle: 'Workspace inventory', discovering: 'Scanning…', discoverWorkspaces: 'Scan for new folders',
            filterStatus: 'Filter by status', allStatuses: 'All', lastReviewed: 'Reviewed {date}', notReviewed: 'not reviewed',
            status_active: 'Active', status_paused: 'Paused', status_archived: 'Archived', status_scratch: 'Scratch', status_unknown: 'Unknown',
            type_unknown: 'Unknown', type_project: 'Project', type_container: 'Container', type_backup: 'Backup', type_records: 'Records', type_scratch: 'Scratch',
            indexNoProjects: 'No entries match this filter.', purposeMissing: 'No purpose recorded', purposePlaceholder: 'What is this folder for?',
            fieldType: 'Type', fieldStatus: 'Status', fieldPurpose: 'Purpose', fieldRetention: 'Still need to retain?', fieldContinue: 'Continue working on it?',
            fieldNotes: 'Notes', moreFields: 'More fields', fieldCleanup: 'What can be cleaned up / retention conditions',
            fieldProgress: 'Current progress / next steps', fieldStack: 'Contents or stack', fieldEntry: 'Entry point / common commands',
            fieldDocs: 'Important files / read first', fieldGit: 'Git or backup', fieldDsh: 'Separate DSH workspace?', fieldSync: 'Cross-computer sync',
            saveWorkspace: 'Save entry', lastConfirmed: 'Confirmed {date}', workspaceSaved: 'Saved. WORKSPACE-INDEX.md was regenerated.',
            workspaceSavedExportFailed: 'Saved to JSON, but the Markdown export failed: {error}', indexExportPersistentError: 'The last Markdown export failed: {error}',
            indexEmptyTitle: 'No workspace index yet', indexEmptyBody: 'Choose an existing WORKSPACE-INDEX.md to import. The plugin will keep structured data and regenerate the Markdown file.',
            indexFilePath: 'Markdown index path', importIndex: 'Import Markdown index', importingIndex: 'Importing…', indexImported: 'Imported {count} workspace entries.',
            indexDiscovered: 'Scan finished. Added {count} new folder(s).', indexStorageNote: 'The structured inventory is stored locally. Markdown is generated from it.',
            indexStorageInfo: 'Editing an entry writes structured JSON in this plugin’s local data directory and regenerates the Markdown at the shown path. Editing Markdown outside the plugin does not update the JSON. The inventory is not uploaded by session sync.',
            noConnections: 'No Git connections yet.', noDestinations: 'No sync destinations yet.', currentDestination: 'Current', makeCurrent: 'Use this destination',
            privacyShort: 'End-to-end encrypted · project files and API keys are not synced',
            emptyNoConnTitle: 'Connect a private Git repository first', emptyNoConnBody: 'Add a repository and access token, then create a sync destination.',
            emptyNoDestTitle: 'Create a sync destination', emptyNoDestBody: 'Your Git connection is ready. A destination holds one encrypted sync space.',
            manageConnections: 'Manage connections & destinations',
            upToDate: 'Up to date', workspaceSummary: '{workspaces} workspace(s) · {sessions} conversation(s)',
            addLocalWorkspaces: 'Add local workspaces', hideWorkspaces: 'Hide', showWorkspaces: 'Show workspaces',
            uploadIrreversible: 'Uploads are published to Git and cannot be undone. Only a local rebind can be undone before syncing.',
          },
          zh: {
            title: '会话同步', footerLabel: '会话同步', close: '关闭', refresh: '刷新', loading: '正在读取会话同步状态…',
            settingsHint: '手动、加密的 Git 接力。不点按钮就不会上传或下载。',
            dialogHint: '一次只在一台电脑继续。下载可以把新轮次接到同一会话后面；两台电脑各自继续时会保留为两个分支。',
            syncNow: '现在同步', activeDestination: '当前同步目的地', noDestination: '先在下方添加 Git 连接和同步目的地。',
            upload: '上传本机进度', uploading: '正在上传…', download: '下载远端进度', downloading: '正在下载…',
            uploadDone: '已上传 {count} 个新记录包。', uploadCreated: '已创建远端同步空间并上传 {count} 个记录包。',
            uploadUnchanged: '本机没有新的进度需要上传。', downloadDone: '已下载 {count} 个新记录包。',
            attachmentsUploaded: '新增 {size} 加密附件数据。', attachmentsVerified: '已校验 {count} 个加密附件对象。',
            downloadUnchanged: '这个目的地已经是最新状态。', downloadConflicts: '有 {count} 个会话各自产生了不同的后续轮次。',
            pendingPacks: '{count} 个记录包等待上传', pendingChanges: '有尚未上传的修改', conflictsPending: '{count} 个分叉等待选择主线',
            titleConflictWarning: '{count} 个会话的标题在两台电脑改得不一样，需要选择',
            manualHint: '本机只改变本机进度。离开前上传；到另一台电脑继续前先下载。',
            noBindingsHint: '首次上传请在下方选择一个或多个本机工作区；如果远端已有同步空间，先下载再把它绑定到本机目录。',
            localWorkspaces: '本机工作区', localWorkspacesHint: '只有你选择或已经绑定的工作区会被同步。已绑定工作区里新开的会话，会在下一次上传时自动纳入。',
            noLocalChoices: '本机工作区都已绑定。', sessionsAvailable: '{count} 个会话', uploadSelected: '上传选中的 {count} 个工作区',
            syncedWorkspaces: '已同步的工作区', noSyncedWorkspaces: '还没有已同步的工作区。', notBound: '未绑定本机目录',
            bindPath: '填写一个已存在的本机目录', chooseDirectory: '选择目录…', bind: '绑定目录', binding: '正在绑定…',
            untitled: '未命名会话', pinned: '置顶', archived: '已归档', branches: '{count} 个分支', localReady: '本机副本可用',
            inNativeSidebar: '已在 DSH 原生侧栏中提供本机会话。', bindDone: '已把工作区绑定到本机。',
            rebind: '重新绑定', rebindPath: '填写另一个已存在的本机目录', checkRebind: '检查更换', checking: '正在检查…',
            rebindPreviewReady: '确认下面会发生的改变后，再点确认。', rebindPreviewBlocked: '现在还不能这样更换。',
            rebindFromTo: '本机目录：{from} → {to}', rebindExisting: '目标目录里已有的 {count} 条本机会话默认保持私有，不会被自动纳入同步。',
            rebindBlockedUnsynced: '当前目录还有已结束但尚未上传的本机轮次，请先上传再重新绑定。',
            rebindBlockedRunning: '这个工作区里有会话正在运行，等它结束后再重新绑定。',
            confirmRebind: '确认重新绑定', rebinding: '正在重新绑定…', rebindDone: '已更换本机绑定。目标目录里原有的私人会话没有被纳入。',
            undoAvailable: '上次本地更改：把“{title}”从 {from} 改回 {to}。', undoAction: '撤销上次本地更改', undoing: '正在撤销…',
            undoDone: '已把“{title}”恢复到 {path}。新生成的插件副本已归档，没有删除。',
            forkTitle: '这个会话有两条各自继续的历史', forkHint: '两边不会自动拼接，也不会改动序号。请选择一条作为续聊主线；另一条仍保留为分支。',
            titleConflictTitle: '这个会话在两台电脑被改成了不同的标题', titleConflictHint: '请选择用哪个标题。消息、分支和附件都不受影响。',
            localTitleOption: '本机标题：“{title}”', remoteTitleOption: '远端标题：“{title}”', keepLocalTitle: '保留本机标题', useRemoteTitle: '采用远端标题',
            titleChoiceDone: '已保存所选标题，并更新了本机会话。',
            moveAction: '移动到所选工作区', moving: '正在移动…', moveDone: '已把“{title}”移到“{workspace}”。这台电脑上的旧原生副本已归档。',
            reviewFork: '查看两边', refreshBranches: '刷新分支', branch: '分支', currentMain: '当前主线', noPrompt: '这个分支没有用户提问。',
            prompts: '{count} 条提问', events: '{count} 个事件', chooseMain: '设为主线并继续', resolveDone: '已把所选分支设为续聊主线。',
            localCopies: '已在本机生成 {count} 个原生会话。', warnings: '提示：{text}',
            connections: 'Git 连接', connectionsHint: '使用 HTTPS 仓库和仅限该仓库的访问令牌。令牌只保存在本机 DSH 凭据中，不写进同步仓库或插件配置。',
            addConnection: '添加 Git 连接', connectionName: '连接名称', repoUrl: '私有仓库 HTTPS 地址', username: '用户名', token: '访问令牌',
            saveConnection: '保存连接', saving: '保存中…', cancel: '取消', connectionSaved: '已在本机保存 Git 连接。',
            connectionHint: 'GitHub 可使用只对这一个仓库有读写的细粒度令牌，用户名可保留 x-access-token。仓库应为私有；同步数据在上传前还会单独加密。',
            tokenSaved: '令牌已保存在本机', tokenMissing: '缺少令牌', replaceToken: '更换令牌', saveToken: '保存令牌', tokenUpdated: '已更换令牌，不改变任何同步关系。',
            destinations: '同步目的地', destinationsHint: '一个目的地对应一个同步空间及其加密口令。切换 Git 账号或仓库时新建一个目的地；插件不会自动把本机数据上传到新目的地。',
            addDestination: '新建目的地', destinationName: '目的地名称', chooseConnection: 'Git 连接', passphrase: '同步口令', confirmPassphrase: '再次输入口令',
            passphraseMismatch: '两次输入的同步口令不一致。', passphraseHint: '至少 8 个字符。这个目的地的每台电脑都要输入相同口令。口令只保存在本机，与 Git 令牌不同。',
            createDestination: '创建目的地', destinationCreated: '已创建同步目的地。上传或下载之后才会与仓库建立同步关系。',
            unknownConnection: 'Git 连接已丢失', privacyNote: '上传的是加密后的会话包、标题、工作区资料，以及明确加入对话的图片和文件（独立分块加密）。项目文件夹、聊天里仅提到路径的任意文件、API 密钥、模型设置和权限策略不会包含在内。',
            moreInfo: '更多信息', tabSync: '同步', tabConfig: '连接与目的地', tabWorkspace: '工作区',
            workspacePlannerTitle: '工作区清单', discovering: '正在扫描…', discoverWorkspaces: '扫描新增目录',
            filterStatus: '按状态筛选', allStatuses: '全部', lastReviewed: '最近整理 {date}', notReviewed: '尚未整理',
            status_active: '活跃', status_paused: '暂停', status_archived: '归档', status_scratch: '临时', status_unknown: '待确认',
            type_unknown: '待确认', type_project: '项目', type_container: '容器', type_backup: '备份', type_records: '资料', type_scratch: '临时',
            indexNoProjects: '该筛选条件下没有条目。', purposeMissing: '尚未填写用途', purposePlaceholder: '这个文件夹用来做什么？',
            fieldType: '类型', fieldStatus: '状态', fieldPurpose: '用途', fieldRetention: '是否仍需保留', fieldContinue: '当前是否继续',
            fieldNotes: '备注', moreFields: '更多字段', fieldCleanup: '可清理范围 / 保留条件',
            fieldProgress: '当前进展 / 待办', fieldStack: '项目内容或技术栈', fieldEntry: '入口或常用命令',
            fieldDocs: '重要文件 / 先读文档', fieldGit: 'Git 或备份', fieldDsh: '是否作为独立 DSH 工作区', fieldSync: '跨电脑同步',
            saveWorkspace: '保存条目', lastConfirmed: '确认于 {date}', workspaceSaved: '已保存，WORKSPACE-INDEX.md 已重新生成。',
            workspaceSavedExportFailed: '已保存到 JSON，但 Markdown 导出失败：{error}', indexExportPersistentError: '上次 Markdown 导出失败：{error}',
            indexEmptyTitle: '还没有工作区索引', indexEmptyBody: '选择一个已有的 WORKSPACE-INDEX.md 导入。插件将保存结构化数据，并自动重新生成 Markdown 文件。',
            indexFilePath: 'Markdown 索引路径', importIndex: '导入 Markdown 索引', importingIndex: '正在导入…', indexImported: '已导入 {count} 个工作区条目。',
            indexDiscovered: '扫描完成，新增 {count} 个目录。', indexStorageNote: '结构化清单保存在本机，Markdown 由它自动生成。',
            indexStorageInfo: '保存条目会写入插件本机数据目录中的结构化 JSON，并按显示的路径重新生成 Markdown。在插件外直接修改 Markdown 不会回写 JSON。工作区清单本身不会随会话同步上传。',
            noConnections: '还没有 Git 连接。', noDestinations: '还没有同步目的地。', currentDestination: '当前使用', makeCurrent: '设为当前目的地',
            privacyShort: '端到端加密 · 项目文件与 API 密钥不同步',
            emptyNoConnTitle: '先连接一个私有 Git 仓库', emptyNoConnBody: '添加仓库和访问令牌，然后创建同步目的地。',
            emptyNoDestTitle: '创建同步目的地', emptyNoDestBody: 'Git 连接已就绪。一个目的地对应一个加密的同步空间。',
            manageConnections: '管理连接与目的地',
            upToDate: '已是最新', workspaceSummary: '{workspaces} 个工作区 · {sessions} 条会话',
            addLocalWorkspaces: '添加本机工作区', hideWorkspaces: '收起', showWorkspaces: '展开工作区与会话',
            uploadIrreversible: '上传会发布到 Git，不能撤销；只有本机重新绑定能在同步前撤销。',
          },
        }), 'session-sync: locale');

        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.sessionSync = 'session-sync-style';
          style.textContent = [
            '.session-sync-footer-button{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:32px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer;position:relative}',
            '.session-sync-footer-button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
            '.session-sync-pending-dot{min-width:16px;height:16px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;padding:0 4px;border-radius:8px;background:var(--dsw-alias-state-warning-primary,#d97706);color:var(--dsw-alias-bg-overlay);font-size:10px}',
            '.session-sync-overlay{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.5)}',
            '.session-sync-dialog{box-sizing:border-box;width:min(880px,100%);max-height:min(88vh,900px);overflow:auto;padding:22px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 16px 48px rgba(0,0,0,.35)}',
            '.session-sync-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:14px}.session-sync-dialog-head h2{margin:0;font-size:18px;font-weight:600}',
            '.session-sync-settings-page{box-sizing:border-box;width:100%;max-width:900px;padding:4px 0 28px;color:var(--dsw-alias-label-primary)}.session-sync-settings-title{margin:0 0 6px;font-size:18px;font-weight:600}',
            '.session-sync-manager{display:flex;flex-direction:column;gap:12px}.session-sync-card{padding:14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}.session-sync-card h3{margin:0;font-size:14px;font-weight:600}.session-sync-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:10px}',
            '.session-sync-hint{margin:5px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55}.session-sync-meta{color:var(--dsw-alias-label-secondary);font-size:12px}.session-sync-repo{padding:8px 10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-size:12px;word-break:break-all}.session-sync-pending{margin:8px 0 0;color:var(--dsw-alias-state-warning-primary,#d97706);font-size:12px}.session-sync-warning{color:var(--dsw-alias-state-error-primary)}',
            '.session-sync-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.session-sync-main-actions{margin-top:12px}.session-sync-button{display:inline-flex;align-items:center;justify-content:center;min-height:30px;box-sizing:border-box;padding:5px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}.session-sync-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.session-sync-button:disabled{opacity:.5;cursor:default}.session-sync-button-primary{border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-overlay)}.session-sync-button-primary:hover:not(:disabled){opacity:.86;background:var(--dsw-alias-label-primary)}',
            '.session-sync-switch{display:flex;align-items:center;gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1);font-size:12px;color:var(--dsw-alias-label-secondary)}',
            '.session-sync-switch select,.session-sync-field input,.session-sync-field select,.session-sync-bind input,.session-sync-inline-form input{box-sizing:border-box;min-height:32px;padding:5px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
            '.session-sync-form{display:flex;flex-direction:column;gap:10px;margin:10px 0 14px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}.session-sync-form-row{display:flex;gap:10px;flex-wrap:wrap}.session-sync-form-row .session-sync-field{flex:1 1 180px}.session-sync-field{display:flex;flex-direction:column;gap:5px}.session-sync-field-label{font-size:12px;color:var(--dsw-alias-label-secondary)}.session-sync-field input,.session-sync-field select{width:100%}',
            '.session-sync-alert{padding:9px 11px;border-radius:7px;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word}.session-sync-alert-error{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-2)}.session-sync-alert-ok{border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}',
            '.session-sync-checks{display:flex;flex-direction:column;gap:6px;margin-top:10px}.session-sync-check{display:flex;align-items:flex-start;gap:9px;padding:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;cursor:pointer}.session-sync-check>span{display:flex;flex-direction:column;gap:2px;min-width:0}.session-sync-check input{margin-top:3px}.session-sync-path{color:var(--dsw-alias-label-secondary);font-size:12px;word-break:break-all}',
            '.session-sync-workspace{margin-top:10px;padding:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px}.session-sync-workspace-head,.session-sync-session-head,.session-sync-connection{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.session-sync-bind,.session-sync-inline-form{display:flex;flex-wrap:wrap;gap:7px;margin-top:9px}.session-sync-bind input{flex:1 1 240px;min-width:120px}.session-sync-inline-form input{flex:1 1 220px}',
            '.session-sync-session{margin-top:8px;padding:9px;border-radius:7px;background:var(--dsw-alias-bg-layer-2)}.session-sync-badges{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px}.session-sync-badge{display:inline-block;padding:1px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:10px;white-space:nowrap}',
            '.session-sync-fork{margin-top:8px;padding:9px;border:1px solid var(--dsw-alias-state-warning-primary,#d97706);border-radius:7px}.session-sync-branches{display:flex;flex-direction:column;gap:8px;margin-top:9px}.session-sync-branch{padding:9px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1)}.session-sync-branch-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}.session-sync-prompt{font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word}.session-sync-branch .session-sync-button{margin-top:8px}.session-sync-error-inline{color:var(--dsw-alias-state-error-primary);font-size:12px}',
            '.session-sync-connection{padding:9px 0;border-top:1px solid var(--dsw-alias-border-l1)}.session-sync-connection:first-of-type{border-top:0}.session-sync-empty-line,.session-sync-empty{color:var(--dsw-alias-label-secondary);font-size:13px}.session-sync-privacy{margin-top:10px}',
            '.session-sync-rebind{margin-top:9px;padding:9px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-2)}.session-sync-rebind .session-sync-bind{margin-top:0}.session-sync-rebind-preview{margin-top:9px;font-size:12px;line-height:1.55}.session-sync-rebind-preview .session-sync-actions{margin-top:8px}.session-sync-undo{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-top:10px;padding:8px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-2)}.session-sync-undo .session-sync-hint{margin:0}',
            '.session-sync-move{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin-top:8px}.session-sync-move select{box-sizing:border-box;min-height:30px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
            '.session-sync-dialog{width:min(760px,100%);padding:20px;border-radius:14px}.session-sync-settings-page{max-width:820px;padding-top:0}',
            '.session-sync-tabs{display:inline-flex;align-self:flex-start;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1)}.session-sync-tab{min-height:28px;padding:4px 12px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}.session-sync-tab:hover{color:var(--dsw-alias-label-primary)}.session-sync-tab.is-active{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16)}',
            '.session-sync-tab:focus-visible,.session-sync-link:focus-visible,.session-sync-button:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}',
            '.session-sync-pane{display:flex;flex-direction:column;gap:12px}.session-sync-hero{display:flex;flex-direction:column;gap:12px;padding:18px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}.session-sync-hero-top{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.session-sync-hero h3{margin:4px 0 2px;font-size:20px;font-weight:650;line-height:1.3}.session-sync-eyebrow{color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase}.session-sync-destination-select{box-sizing:border-box;max-width:220px;min-height:30px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
            '.session-sync-pills{display:flex;align-items:center;flex-wrap:wrap;gap:6px}.session-sync-pill{display:inline-flex;align-items:center;min-height:22px;box-sizing:border-box;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;font-size:11px;line-height:1.4}.session-sync-pill-ok{color:var(--dsw-alias-label-secondary)}.session-sync-pill-pending{color:var(--dsw-alias-state-warning-primary,#d97706);border-color:currentColor}.session-sync-pill-warn{color:var(--dsw-alias-state-error-primary);border-color:currentColor}',
            '.session-sync-main-actions{margin-top:2px;gap:9px}.session-sync-main-actions .session-sync-button{min-height:34px;padding:6px 14px}.session-sync-hero-foot{margin-top:1px}.session-sync-link{align-self:flex-start;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;text-decoration:underline;text-decoration-color:var(--dsw-alias-border-l2);text-underline-offset:3px}.session-sync-link:hover{color:var(--dsw-alias-label-primary)}',
            '.session-sync-empty-state{display:flex;flex-direction:column;align-items:center;padding:38px 24px 30px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);text-align:center}.session-sync-empty-mark{display:flex;align-items:center;justify-content:center;width:44px;height:44px;margin-bottom:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;color:var(--dsw-alias-label-secondary)}.session-sync-empty-mark svg{width:22px;height:22px}.session-sync-empty-state h3{margin:0;font-size:17px;font-weight:600}.session-sync-empty-state p{max-width:360px;margin:7px 0 16px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.6}.session-sync-empty-actions{margin-bottom:12px}',
            '.session-sync-heading-with-info{display:flex;align-items:center;gap:6px}.session-sync-info{display:inline-flex}.session-sync-info-button{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;box-sizing:border-box;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);font:600 10px/1 Georgia,serif;font-style:italic;cursor:help}.session-sync-info-button:hover,.session-sync-info-button[aria-expanded="true"]{border-color:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary)}.session-sync-info-button:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}.session-sync-info-pop{position:fixed;z-index:2200;box-sizing:border-box;overflow:auto;padding:10px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 8px 24px rgba(0,0,0,.32);font-size:12px;line-height:1.6;text-align:left;white-space:normal;pointer-events:auto}.session-sync-privacy-line{display:flex;align-items:center;gap:6px;margin:2px 2px 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}',
            '.session-sync-soft-card{background:var(--dsw-alias-bg-layer-1)}.session-sync-undo-warning{margin:0}.session-sync-card-head h3+.session-sync-meta{margin-top:3px}.session-sync-actions .session-sync-button+.session-sync-button{margin-left:0}.session-sync-card{padding:15px}',
            '.session-sync-empty-state .session-sync-link{align-self:center}',
            '.session-sync-field textarea,.session-sync-field input,.session-sync-index-import input{box-sizing:border-box;width:100%;min-height:32px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5}.session-sync-field textarea{resize:vertical;min-height:54px}',
            '.session-sync-index-import{display:flex;align-items:center;flex-wrap:wrap;gap:8px;width:min(520px,100%);margin:0 auto}.session-sync-index-import input{flex:1 1 260px}.session-sync-index-toolbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}.session-sync-filter-pills{display:flex;align-items:center;flex-wrap:wrap;gap:5px}.session-sync-filter-pill{min-height:26px;padding:3px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}.session-sync-filter-pill:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}.session-sync-filter-pill:disabled{opacity:.4;cursor:default}.session-sync-filter-pill.is-active{border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-overlay)}',
            '.session-sync-project{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}.session-sync-project[open]{border-color:var(--dsw-alias-border-l2)}.session-sync-project-summary{display:flex;align-items:center;gap:10px;min-height:44px;box-sizing:border-box;padding:8px 12px;cursor:pointer;list-style:none}.session-sync-project-summary::-webkit-details-marker{display:none}.session-sync-project-summary:hover{background:var(--dsw-alias-interactive-bg-hover)}.session-sync-project-summary::before{content:"›";color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;transition:transform .12s ease}.session-sync-project[open]>.session-sync-project-summary::before{transform:rotate(90deg)}.session-sync-project-name{font:600 13px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--dsw-alias-label-primary);flex:0 0 auto}.session-sync-project-purpose{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px}.session-sync-project-badges{display:flex;gap:4px;flex:0 0 auto}',
            '.session-sync-project-body{display:flex;flex-direction:column;gap:10px;padding:12px 14px 14px;border-top:1px solid var(--dsw-alias-border-l1)}.session-sync-project-meta{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}.session-sync-project-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.session-sync-project-body .session-sync-field{gap:4px}.session-sync-project-actions{display:flex;justify-content:flex-end}.session-sync-more-fields{display:flex;flex-direction:column;gap:9px;padding-top:2px}.session-sync-more-fields>summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px;width:max-content}.session-sync-more-fields[open]>summary{margin-bottom:9px}.session-sync-more-fields .session-sync-field+.session-sync-field{margin-top:8px}',
          ].join('\n');
          document.head.appendChild(style);
          return () => { style.remove(); };
        }, 'session-sync: styles');

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'session-sync.launcher', order: -10, locale: NS,
        }, FooterAction));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-sync.overlay', order: 100, locale: NS,
        }, SyncOverlay));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'session-sync', order: 100, locale: NS,
        }, SettingsPage));
      },
    };
  },
});
