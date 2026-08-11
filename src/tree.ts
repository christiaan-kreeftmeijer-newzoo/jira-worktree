import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { JiraClient, PersonRef, TicketSummary } from './jira';
import { repoRoot, worktreePathFor, STATE_FILE } from './worktree';

export interface Filters {
  types: string[];
  labels: string[];
  people: PersonRef[];
}

export class TicketItem extends vscode.TreeItem {
  constructor(
    public readonly ticket: TicketSummary,
    active: boolean,
    idPrefix: string,
    opts: { worktreeOnly?: boolean; showAssignee?: boolean; hideStatus?: boolean } = {}
  ) {
    super(`${ticket.key}  ${ticket.summary}`, vscode.TreeItemCollapsibleState.None);
    this.id = `${idPrefix}:${ticket.key}`;
    this.description = opts.worktreeOnly
      ? 'worktree ✓'
      : [
          opts.showAssignee ? ticket.assigneeName ?? 'unassigned' : undefined,
          ticket.priority,
          // Redundant inside a status folder — the folder already says it.
          opts.hideStatus || ticket.status === 'To Do' ? undefined : ticket.status,
          active ? 'worktree ✓' : undefined,
        ]
          .filter(Boolean)
          .join(' · ');
    this.tooltip = [
      `${ticket.key} — ${ticket.summary}`,
      opts.worktreeOnly
        ? ''
        : `${ticket.type ?? '?'} · ${ticket.status} · ${ticket.priority ?? '?'} · ${
            ticket.assigneeName ?? 'unassigned'
          }`,
      ticket.labels?.length ? `Labels: ${ticket.labels.join(', ')}` : '',
      active ? 'Worktree exists — click to open its window' : 'Click to spin up a worktree',
    ]
      .filter(Boolean)
      .join('\n');
    this.contextValue = active ? 'ticket-active' : 'ticket';
    // Status folders mix bugs and tasks, so the icon has to carry the type.
    const icon = opts.worktreeOnly || /bug/i.test(ticket.type ?? '') ? 'bug' : 'tasklist';
    this.iconPath = active
      ? new vscode.ThemeIcon(icon, new vscode.ThemeColor('charts.green'))
      : new vscode.ThemeIcon(icon);
    this.command = { command: 'jiraWorktree.spinUp', title: 'Spin Up', arguments: [this] };
  }
}

export class GroupItem extends vscode.TreeItem {
  constructor(
    id: string,
    label: string,
    icon: string,
    public readonly items: TicketItem[],
    collapsed = false
  ) {
    super(
      label,
      collapsed
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded
    );
    this.id = id;
    this.description = String(items.length);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'group';
  }
}

export class TicketTree implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined | null | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private seenTypes = new Set<string>();
  private seenLabels = new Set<string>();
  lastFetched = 0;

  constructor(
    private jira: JiraClient,
    private allOpen: () => boolean,
    private filters: () => Filters,
    private isCollapsed: (groupId: string) => boolean = () => false
  ) {}

  // Folders are rebuilt on every poll, so their collapsed state has to be
  // restored from the caller's memory or the tree springs back open.
  private group(id: string, label: string, icon: string, items: TicketItem[]): GroupItem {
    const fullId = `group-${id}`;
    return new GroupItem(fullId, label, icon, items, this.isCollapsed(fullId));
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  availableTypes(): string[] {
    return [...this.seenTypes].sort();
  }

  availableLabels(): string[] {
    return [...this.seenLabels].sort();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
    if (element) return element instanceof GroupItem ? element.items : [];

    const authed = await this.jira.hasCredentials();
    vscode.commands.executeCommand('setContext', 'jiraWorktree.needsAuth', !authed);
    if (!authed) return [];

    const f = this.filters();
    const repos = await workspaceRepos();
    const worktrees = scanWorktrees(repos);
    let tickets: TicketSummary[] = [];
    try {
      tickets = await this.jira.searchTickets(this.allOpen(), f.people);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Jira: ${e.message}`);
    }
    this.lastFetched = Date.now();

    // Remember what exists pre-filter so the filter pickers can offer it.
    tickets.forEach((t) => {
      if (t.type) this.seenTypes.add(t.type);
      (t.labels ?? []).forEach((l) => this.seenLabels.add(l));
    });

    if (f.types.length) tickets = tickets.filter((t) => f.types.includes(t.type ?? ''));
    // Labels are AND-ed: picking two narrows to tickets carrying both.
    if (f.labels.length) {
      tickets = tickets.filter((t) => f.labels.every((l) => (t.labels ?? []).includes(l)));
    }

    const wtKeys = new Set(worktrees.map((w) => w.key));
    const isBug = (t: TicketSummary) => /bug/i.test(t.type ?? '');
    const showAssignee = f.people.length > 0;
    const mk = (t: TicketSummary, prefix: string, hideStatus = false) =>
      new TicketItem(t, wtKeys.has(t.key), prefix, { showAssignee, hideStatus });

    // Assigned work groups by status; unassigned bugs stay their own triage
    // bucket, where "who owns this" matters more than where it sits.
    const byStatus = new Map<string, TicketSummary[]>();
    for (const t of tickets.filter((t) => t.assigned)) {
      const name = t.status || 'No status';
      const list = byStatus.get(name);
      if (list) list.push(t);
      else byStatus.set(name, [t]);
    }

    const groups = [
      this.group(
        'worktrees',
        'Active worktrees',
        'git-branch',
        worktrees.map(
          (w) =>
            new TicketItem({ key: w.key, summary: w.summary, status: '', assigned: true }, true, 'wt', {
              worktreeOnly: true,
            })
        )
      ),
      ...[...byStatus.entries()]
        .sort(([aName, a], [bName, b]) => statusOrder(aName, a[0]) - statusOrder(bName, b[0]) || aName.localeCompare(bName))
        .map(([name, list]) =>
          this.group(
            `status-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
            name,
            statusIcon(name, list[0]),
            list.map((t) => mk(t, 'mine', true))
          )
        ),
      this.group(
        'unassigned-bugs',
        'Unassigned bugs',
        'inbox',
        tickets.filter((t) => !t.assigned && isBug(t)).map((t) => mk(t, 'un'))
      ),
    ];
    return groups.filter((g) => g.items.length > 0);
  }
}

// To Do first, then In Progress, then the rest of the in-flight statuses
// (Code Review, Blocked, …); ties fall back to alphabetical at the call site.
function statusOrder(name: string, sample: TicketSummary): number {
  if (sample.statusCategoryKey === 'new') return 0;
  if (/in progress/i.test(name)) return 1;
  if (sample.statusCategoryKey === 'indeterminate') return 2;
  return 3;
}

function statusIcon(name: string, sample: TicketSummary): string {
  if (/review/i.test(name)) return 'git-pull-request';
  if (/block/i.test(name)) return 'error';
  if (sample.statusCategoryKey === 'new') return 'circle-outline';
  if (sample.statusCategoryKey === 'indeterminate') return 'play-circle';
  return 'circle-large-outline';
}

function scanWorktrees(repos: string[]): { key: string; summary: string; path: string }[] {
  const found: { key: string; summary: string; path: string }[] = [];
  for (const repo of repos) {
    const dir = path.join(path.dirname(repo), `${path.basename(repo)}.worktrees`);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const stateFile = path.join(dir, name, STATE_FILE);
      if (!fs.existsSync(stateFile)) continue;
      try {
        const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        found.push({ key: s.key, summary: s.summary ?? '', path: path.join(dir, name) });
      } catch {
        /* corrupt state file — skip */
      }
    }
  }
  return found;
}

export async function workspaceRepos(): Promise<string[]> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const roots: string[] = [];
  for (const f of folders) {
    const root = await repoRoot(f.uri.fsPath);
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}
