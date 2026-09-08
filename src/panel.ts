import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { Model, TicketStore } from './model';

// Commands a row is allowed to fire, so a compromised webview can't reach the
// rest of the command palette.
const ROW_COMMANDS = new Set([
  'jiraWorktree.spinUp',
  'jiraWorktree.openBranch',
  'jiraWorktree.done',
  'jiraWorktree.createPr',
  'jiraWorktree.openTicket',
]);

// The whole sidebar is one webview: a TreeView can't host a text field, and a
// second view for the search box would read as a separate section. So the list
// is hand-rendered here, styled to match VS Code's own lists.
export class TicketPanel implements vscode.WebviewViewProvider {
  static readonly viewId = 'jiraWorktree.tickets';

  private view?: vscode.WebviewView;
  private query = '';
  private busy = false;
  private pending?: { reuseData?: boolean };
  private searchTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly store: TicketStore,
    private readonly extensionUri: vscode.Uri,
    private readonly collapsed: () => string[],
    private readonly setCollapsed: (id: string, collapsed: boolean) => void,
    private readonly filterSummary: () => string | undefined,
    private readonly onQueryChange: () => void
  ) {}

  get visible(): boolean {
    return !!this.view?.visible;
  }

  currentQuery(): string {
    return this.query;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.handle(m));
    view.onDidChangeVisibility(() => {
      if (view.visible) this.refresh();
    });
    this.refresh();
  }

  clearQuery(): void {
    this.view?.webview.postMessage({ type: 'setQuery', value: '' });
    if (!this.query) return;
    this.query = '';
    this.queueSearch('');
    this.refresh({ reuseData: true });
  }

  focusSearch(): void {
    this.view?.show?.(true);
    this.view?.webview.postMessage({ type: 'focus' });
  }

  // Renders are serialized: a poll landing mid-fetch would otherwise paint the
  // older result last.
  async refresh(opts: { reuseData?: boolean } = {}): Promise<void> {
    if (!this.view) return;
    if (this.busy) {
      this.pending = { reuseData: (this.pending?.reuseData ?? true) && opts.reuseData };
      return;
    }
    this.busy = true;
    let model: Model;
    try {
      model = await this.store.load(opts);
    } finally {
      this.busy = false;
    }
    vscode.commands.executeCommand('setContext', 'jiraWorktree.needsAuth', model.needsAuth);
    this.view.webview.postMessage({
      type: 'model',
      model,
      collapsed: this.collapsed(),
      filters: this.filterSummary(),
      query: this.query,
    });
    const next = this.pending;
    this.pending = undefined;
    if (next) await this.refresh(next);
  }

  // Debounced on top of the webview's own 120ms, so a typed word is one query.
  private queueSearch(query: string): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    if (!query) {
      this.store.searchBackend('');
      return;
    }
    this.searchTimer = setTimeout(async () => {
      if (query !== this.query) return;
      if (await this.store.searchBackend(query)) this.refresh({ reuseData: true });
    }, 250);
  }

  private handle(m: any): void {
    switch (m?.type) {
      case 'ready':
        this.refresh({ reuseData: true });
        return;
      case 'query': {
        const next = String(m.value ?? '').trim();
        if (next === this.query) return;
        this.query = next;
        this.onQueryChange();
        // Local rows paint now; Jira's answer for the same query lands a moment
        // later and merges in, so nothing stays hidden behind the fetched page.
        this.refresh({ reuseData: true });
        this.queueSearch(next);
        return;
      }
      case 'toggle':
        this.setCollapsed(String(m.id), !!m.collapsed);
        return;
      case 'command': {
        const command = String(m.command ?? '');
        if (!ROW_COMMANDS.has(command)) return;
        vscode.commands.executeCommand(command, {
          ticket: { key: String(m.key ?? ''), summary: String(m.summary ?? '') },
          repo: m.repo ? String(m.repo) : undefined,
        });
        return;
      }
      case 'setCredentials':
        vscode.commands.executeCommand('jiraWorktree.setCredentials');
        return;
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomUUID();
    const codicons = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css')
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';
      style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource};
      script-src 'nonce-${nonce}';">
<link href="${codicons}" rel="stylesheet">
<style>
  html, body { height: 100%; }
  body {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    color: var(--vscode-sideBar-foreground, var(--vscode-foreground));
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    user-select: none;
  }
  #top {
    flex: none;
    padding: 6px 8px 4px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  }
  #box { position: relative; display: flex; align-items: center; }
  #box > .codicon-search {
    position: absolute;
    left: 5px;
    font-size: 14px;
    opacity: 0.7;
    pointer-events: none;
  }
  #q {
    box-sizing: border-box;
    width: 100%;
    padding: 3px 22px 3px 24px;
    font-family: inherit;
    font-size: inherit;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 2px;
    outline: none;
  }
  #q:focus { border-color: var(--vscode-focusBorder); }
  #q::placeholder { color: var(--vscode-input-placeholderForeground); }
  #clear {
    position: absolute;
    right: 3px;
    display: none;
    padding: 2px;
    color: inherit;
    background: none;
    border: 0;
    border-radius: 3px;
    cursor: pointer;
  }
  #clear:hover { background: var(--vscode-toolbar-hoverBackground); }
  body.has-query #clear { display: block; }
  #filters {
    padding: 2px 2px 0;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The list takes the room that is left and scrolls inside it, so the branch
     folder can sit against the bottom edge instead of under the last status. */
  #list { flex: 1 1 auto; overflow-y: auto; padding-bottom: 6px; }
  #footer {
    flex: none;
    max-height: 60%;
    overflow-y: auto;
    border-top: 1px solid var(--vscode-sideBarSectionHeader-border,
                             var(--vscode-panel-border, rgba(128, 128, 128, 0.35)));
  }
  /* No branch folder, no divider hanging at the bottom of the panel. */
  #footer:empty { border-top: 0; }
  /* Its own header stays put while its rows scroll under it. */
  #footer .group {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  }
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px 0 4px;
    white-space: nowrap;
    cursor: pointer;
  }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row:focus-visible {
    outline: 1px solid var(--vscode-list-focusOutline, var(--vscode-focusBorder));
    outline-offset: -1px;
  }
  .row .codicon { font-size: 16px; flex: none; }
  .ticket { padding-left: 12px; }
  .ticket.active .codicon-bug,
  .ticket.active .codicon-tasklist,
  .ticket.active .codicon-git-branch { color: var(--vscode-charts-green); }
  /* The label gives way first; the description keeps its text up to half the row. */
  .label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .key { opacity: 0.9; }
  .group .label { font-weight: 600; }
  .desc {
    /* No shrink: flexbox would otherwise clip "High" to "H…" to save the label. */
    flex: 0 0 auto;
    max-width: 50%;
    margin-left: auto;
    padding-left: 8px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .count { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 0.9em; }
  .actions { margin-left: auto; display: flex; gap: 2px; opacity: 0; }
  .row:hover .actions, .row:focus-within .actions { opacity: 1; }
  /* Actions replace the description on hover instead of shoving it aside. */
  .row:hover .desc, .row:focus-within .desc { display: none; }
  .actions button {
    display: flex;
    padding: 1px;
    color: inherit;
    background: none;
    border: 0;
    border-radius: 3px;
    cursor: pointer;
  }
  .actions button:hover { background: var(--vscode-toolbar-hoverBackground); }
  .empty { padding: 8px; color: var(--vscode-descriptionForeground); }
  .empty a { color: var(--vscode-textLink-foreground); cursor: pointer; }
</style>
</head>
<body>
<div id="top">
  <div id="box">
    <span class="codicon codicon-search"></span>
    <input id="q" type="text" spellcheck="false" autocomplete="off"
           placeholder="Search tickets and branches…" aria-label="Search tickets and branches">
    <button id="clear" title="Clear search" aria-label="Clear search">
      <span class="codicon codicon-close"></span>
    </button>
  </div>
  <div id="filters"></div>
</div>
<div id="list"></div>
<div id="footer"></div>
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const input = document.getElementById('q');
const list = document.getElementById('list');
const footer = document.getElementById('footer');
const filters = document.getElementById('filters');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ACTIONS = {
  'ticket-active': [
    { command: 'jiraWorktree.done', icon: 'trash', title: 'Remove worktree (Jira untouched)' },
    { command: 'jiraWorktree.createPr', icon: 'git-pull-request', title: 'Create PR' },
    { command: 'jiraWorktree.openTicket', icon: 'link-external', title: 'Open ticket in browser' },
  ],
  ticket: [
    { command: 'jiraWorktree.openTicket', icon: 'link-external', title: 'Open ticket in browser' },
  ],
  'branch-active': [
    { command: 'jiraWorktree.done', icon: 'trash', title: 'Remove worktree (branch is kept)' },
  ],
  branch: [],
};

// What a plain click on the row does, as opposed to its hover buttons.
const OPEN = {
  branch: 'jiraWorktree.openBranch',
  'branch-active': 'jiraWorktree.openBranch',
  ticket: 'jiraWorktree.spinUp',
  'ticket-active': 'jiraWorktree.spinUp',
};

let collapsed = new Set();
let last;

const rowHtml = (r) => {
  const ctx = esc(JSON.stringify({
    webviewSection: r.section,
    ticket: { key: r.key, summary: r.summary },
    repo: r.repo,
    preventDefaultContextMenuItems: true,
  }));
  const actions = ACTIONS[r.section]
    .map((a) => \`<button data-command="\${a.command}" title="\${esc(a.title)}">\` +
      \`<span class="codicon codicon-\${a.icon}"></span></button>\`)
    .join('');
  return \`<div class="row ticket\${r.active ? ' active' : ''}" tabindex="0" role="button"
    data-key="\${esc(r.key)}" data-summary="\${esc(r.summary)}" title="\${esc(r.tooltip)}"
    data-open="\${OPEN[r.section]}" data-repo="\${esc(r.repo ?? '')}"
    data-vscode-context="\${ctx}">
    <span class="codicon codicon-\${r.icon}"></span>
    <span class="label"><span class="key">\${esc(r.key)}</span>&nbsp;&nbsp;\${esc(r.summary)}</span>
    <span class="desc">\${esc(r.description)}</span>
    <span class="actions">\${actions}</span>
  </div>\`;
};

const groupHtml = (g) => {
  // A search that leaves hits folded away is a search that failed. Ignore the
  // fold state while the box has text; it comes back when the box empties.
  const shut = collapsed.has(g.id) && !input.value;
  return \`<div class="row group" tabindex="0" role="button" aria-expanded="\${!shut}"
    data-group="\${esc(g.id)}">
    <span class="codicon codicon-chevron-\${shut ? 'right' : 'down'}"></span>
    <span class="codicon codicon-\${g.icon}"></span>
    <span class="label">\${esc(g.label)}</span>
    <span class="count">\${g.total && g.total > g.rows.length
      ? g.rows.length + ' of ' + g.total : g.rows.length}</span>
  </div>\` + (shut ? '' : g.rows.map(rowHtml).join(''));
};

const render = (msg) => {
  last = msg;
  const { model } = msg;
  const notes = [
    msg.filters,
    model.searching ? 'searching Jira…' : '',
    model.truncated
      ? input.value
        ? 'more than 100 matches — add a word'
        : 'more tickets than one page holds — narrow the filters'
      : '',
  ].filter(Boolean);
  filters.textContent = notes.join(' · ');
  filters.style.display = notes.length ? 'block' : 'none';
  // Never write to the box here: a poll landing between a keystroke and the
  // debounce carries the older query and would undo what was just typed. Only
  // an explicit setQuery (Clear All Filters) touches it.
  document.body.classList.toggle('has-query', !!input.value);
  // The branch folder lives in the footer, so it is always the bottom of the
  // panel — never wedged against the last status folder.
  const inFooter = (g) => g.id.indexOf('group-local-branches') === 0;
  const groups = model.groups.filter((g) => !inFooter(g));
  footer.innerHTML = model.groups.filter(inFooter).map(groupHtml).join('');
  const keep = list.scrollTop;
  if (model.needsAuth) {
    list.innerHTML = '<div class="empty">Connect your Atlassian account to list your tickets.<br>' +
      '<a id="auth">Set Credentials</a></div>';
    document.getElementById('auth').onclick = () => api.postMessage({ type: 'setCredentials' });
    return;
  }
  if (!groups.length) {
    list.innerHTML = '<div class="empty">' +
      (input.value ? 'No tickets match “' + esc(input.value) + '”.' : 'No open tickets.') + '</div>';
    return;
  }
  list.innerHTML = groups.map(groupHtml).join('');
  list.scrollTop = keep;
};

let timer;
const sendQuery = (immediate) => {
  clearTimeout(timer);
  document.body.classList.toggle('has-query', !!input.value);
  api.setState({ query: input.value });
  timer = setTimeout(() => api.postMessage({ type: 'query', value: input.value }), immediate ? 0 : 120);
};
input.addEventListener('input', () => sendQuery(false));
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendQuery(true);
  if (e.key === 'Escape') { input.value = ''; sendQuery(true); }
  if (e.key === 'ArrowDown') { e.preventDefault(); allRows()[0]?.focus(); }
});
document.getElementById('clear').addEventListener('click', () => {
  input.value = '';
  sendQuery(true);
  input.focus();
});

const activate = (target) => {
  const button = target.closest('button[data-command]');
  const row = target.closest('.row');
  if (!row) return;
  if (button) {
    api.postMessage({
      type: 'command',
      command: button.dataset.command,
      key: row.dataset.key,
      summary: row.dataset.summary,
      repo: row.dataset.repo,
    });
    return;
  }
  if (row.dataset.group) {
    // Fold locally and repaint from the last model; the message only persists it.
    const shut = !collapsed.has(row.dataset.group);
    shut ? collapsed.add(row.dataset.group) : collapsed.delete(row.dataset.group);
    api.postMessage({ type: 'toggle', id: row.dataset.group, collapsed: shut });
    if (last) render(last);
    return;
  }
  api.postMessage({ type: 'command', command: row.dataset.open, key: row.dataset.key,
    summary: row.dataset.summary, repo: row.dataset.repo });
};
// Arrow keys walk from the ticket list straight into the branch folder, so the
// two containers behave as one list.
const allRows = () => [...list.querySelectorAll('.row'), ...footer.querySelectorAll('.row')];
[list, footer].forEach((box) => {
  box.addEventListener('click', (e) => activate(e.target));
  box.addEventListener('keydown', onKeys);
});
function onKeys(e) {
  const rows = allRows();
  const i = rows.indexOf(document.activeElement);
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e.target); }
  if (e.key === 'ArrowDown') { e.preventDefault(); (rows[i + 1] ?? rows[i])?.focus(); }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    i <= 0 ? input.focus() : rows[i - 1].focus();
  }
}

window.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg?.type === 'model') { collapsed = new Set(msg.collapsed ?? []); render(msg); }
  if (msg?.type === 'setQuery') { input.value = msg.value; sendQuery(true); }
  if (msg?.type === 'focus') { input.focus(); input.select(); }
});

// Survive a sidebar reload, then ask for the current list.
input.value = api.getState()?.query ?? '';
if (input.value) sendQuery(true);
else api.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
