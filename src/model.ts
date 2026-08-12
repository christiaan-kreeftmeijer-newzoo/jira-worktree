import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { JiraClient, PersonRef, TicketSummary } from './jira';
import { repoRoot, STATE_FILE } from './worktree';

export interface Filters {
  types: string[];
  labels: string[];
  people: PersonRef[];
}

// One rendered row. `section` doubles as the webview context section, so the
// right-click menu can tell a worktree-backed ticket from a plain one.
export interface Row {
  key: string;
  summary: string;
  description: string;
  tooltip: string;
  icon: string;
  active: boolean;
  section: 'ticket' | 'ticket-active';
}

export interface Group {
  id: string;
  label: string;
  icon: string;
  rows: Row[];
  // How many tickets Jira actually has for this folder, when that is more than
  // the page held. Only set where it means something — a narrowed folder's rows
  // can't be compared against an unnarrowed total.
  total?: number;
}

export interface Model {
  needsAuth: boolean;
  groups: Group[];
  total: number;
  searching: boolean;
  // Jira had more rows than one page holds — say so, rather than quietly
  // dropping tickets like the old single-query version did.
  truncated: boolean;
}

// Commands only ever need the key and the summary, so anything shaped like this
// works — a row posted up from the webview, or a context-menu payload.
export interface TicketRef {
  ticket: { key: string; summary: string };
}

export class TicketStore {
  private seenTypes = new Set<string>();
  private seenLabels = new Set<string>();
  private seenProjects = new Set<string>();
  private cache?: {
    signature: string;
    tickets: TicketSummary[];
    truncated: boolean;
    triageTotal?: number;
  };
  private hits?: { query: string; tickets: TicketSummary[]; truncated: boolean };
  private searching?: string;
  lastFetched = 0;

  constructor(
    private jira: JiraClient,
    private allOpen: () => boolean,
    private filters: () => Filters,
    private query: () => string
  ) {}

  availableTypes(): string[] {
    return [...this.seenTypes].sort();
  }

  availableLabels(): string[] {
    return [...this.seenLabels].sort();
  }

  // Asks Jira for the query itself, so a hit that never made it into the fetched
  // page still turns up. Returns true when the result set changed and the caller
  // should re-render; the panel debounces the calls.
  async searchBackend(query: string): Promise<boolean> {
    if (!query) {
      const had = !!this.hits;
      this.hits = undefined;
      this.searching = undefined;
      return had;
    }
    if (this.hits?.query === query || this.searching === query) return false;
    this.searching = query;
    try {
      const { tickets, truncated } = await this.jira.searchText(query, [...this.seenProjects]);
      // A newer keystroke won the race — its own call will land.
      if (this.searching !== query) return false;
      this.hits = { query, tickets, truncated };
      return true;
    } catch (e: any) {
      vscode.window.showErrorMessage(`Jira search: ${e.message}`);
      return false;
    } finally {
      if (this.searching === query) this.searching = undefined;
    }
  }

  searchPending(): boolean {
    return !!this.searching;
  }

  // `reuseData` re-renders from the last fetch instead of hitting Jira again —
  // for changes the server can't see, like typing in the search box.
  async load(opts: { reuseData?: boolean } = {}): Promise<Model> {
    const authed = await this.jira.hasCredentials();
    if (!authed) {
      return { needsAuth: true, groups: [], total: 0, truncated: false, searching: false };
    }

    const f = this.filters();
    const worktrees = scanWorktrees(await workspaceRepos());
    // Only the assignee filter and the status toggle change what Jira returns;
    // everything else is narrowed down here, so the cache keys on just those.
    const signature = JSON.stringify([this.allOpen(), f.people.map((p) => p.id).sort()]);
    let tickets = this.cache?.tickets ?? [];
    let truncated = this.cache?.truncated ?? false;
    let triageTotal = this.cache?.triageTotal;
    if (!(opts.reuseData && this.cache?.signature === signature)) {
      try {
        ({ tickets, truncated, triageTotal } = await this.jira.searchTickets(
          this.allOpen(),
          f.people
        ));
        this.cache = { signature, tickets, truncated, triageTotal };
      } catch (e: any) {
        vscode.window.showErrorMessage(`Jira: ${e.message}`);
        tickets = [];
        truncated = false;
        triageTotal = undefined;
      }
      this.lastFetched = Date.now();
    }

    // Remember what exists pre-filter so the filter pickers can offer it, and
    // which project keys are around so a bare "3901" can be resolved to a key.
    tickets.forEach((t) => {
      if (t.type) this.seenTypes.add(t.type);
      (t.labels ?? []).forEach((l) => this.seenLabels.add(l));
      const prefix = t.key.split('-')[0];
      if (prefix) this.seenProjects.add(prefix);
    });

    // The count only lines up with the rows while nothing narrows them.
    const unnarrowed = !f.types.length && !f.labels.length && !this.query();
    if (f.types.length) tickets = tickets.filter((t) => f.types.includes(t.type ?? ''));
    // Labels are AND-ed: picking two narrows to tickets carrying both.
    if (f.labels.length) {
      tickets = tickets.filter((t) => f.labels.every((l) => (t.labels ?? []).includes(l)));
    }

    // Every whitespace-separated term has to hit, so "bsi chart" narrows further
    // than either word alone.
    const query = this.query();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (haystack: (string | undefined)[]) => {
      if (!terms.length) return true;
      const hay = haystack.filter(Boolean).join(' ').toLowerCase();
      return terms.every((term) => hay.includes(term));
    };
    tickets = tickets.filter((t) =>
      matches([t.key, t.summary, t.status, t.type, t.assigneeName, ...(t.labels ?? [])])
    );

    // Jira's own hits for the same query join the list, and deliberately skip
    // every filter above — including the local text match, since `text ~` also
    // looks in descriptions and comments. Local rows win the dedupe: they carry
    // the same fields and are already in hand.
    if (this.hits?.query === query) {
      const local = new Set(tickets.map((t) => t.key));
      tickets = [...tickets, ...this.hits.tickets.filter((t) => !local.has(t.key))];
      truncated = truncated || this.hits.truncated;
    }

    const wtKeys = new Set(worktrees.map((w) => w.key));
    const isBug = (t: TicketSummary) => /bug/i.test(t.type ?? '');
    const showAssignee = f.people.length > 0;

    // Assigned work groups by status; unassigned bugs stay their own triage
    // bucket, where "who owns this" matters more than where it sits. A search
    // groups everything by status instead — the triage bucket only holds bugs,
    // and an unassigned Story that matched would have nowhere to go.
    const byStatus = new Map<string, TicketSummary[]>();
    for (const t of tickets.filter((t) => t.assigned || query)) {
      const name = t.status || 'No status';
      const list = byStatus.get(name);
      if (list) list.push(t);
      else byStatus.set(name, [t]);
    }

    const groups: Group[] = [
      {
        id: 'group-worktrees',
        label: 'Active worktrees',
        icon: 'git-branch',
        rows: worktrees
          .filter((w) => matches([w.key, w.summary]))
          .sort(byKey)
          .map((w) => row({ key: w.key, summary: w.summary, status: '', assigned: true }, true, {
            worktreeOnly: true,
          })),
      },
      ...[...byStatus.entries()]
        .sort(
          ([aName, a], [bName, b]) =>
            statusOrder(aName, a[0]) - statusOrder(bName, b[0]) || aName.localeCompare(bName)
        )
        .map(([name, list]) => ({
          id: `group-status-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          label: name,
          icon: statusIcon(name, list[0]),
          // Inside a status folder the status is redundant — the folder says it.
          rows: list
            .sort(byKey)
            .map((t) => row(t, wtKeys.has(t.key), { showAssignee, hideStatus: true })),
        })),
      {
        id: 'group-unassigned-bugs',
        label: 'Unassigned bugs',
        icon: 'inbox',
        total: unnarrowed ? triageTotal : undefined,
        rows: (query ? [] : tickets.filter((t) => !t.assigned && isBug(t)))
          .sort(byKey)
          .map((t) => row(t, wtKeys.has(t.key), { showAssignee })),
      },
    ].filter((g) => g.rows.length > 0);

    return {
      needsAuth: false,
      groups,
      total: groups.reduce((n, g) => n + g.rows.length, 0),
      truncated,
      searching: this.searchPending(),
    };
  }
}

function row(
  ticket: TicketSummary,
  active: boolean,
  opts: { worktreeOnly?: boolean; showAssignee?: boolean; hideStatus?: boolean } = {}
): Row {
  return {
    key: ticket.key,
    summary: ticket.summary,
    description: opts.worktreeOnly
      ? 'worktree ✓'
      : [
          opts.showAssignee ? ticket.assigneeName ?? 'unassigned' : undefined,
          opts.hideStatus || ticket.status === 'To Do' ? undefined : ticket.status,
          active ? 'worktree ✓' : undefined,
        ]
          .filter(Boolean)
          .join(' · '),
    tooltip: [
      `${ticket.key} — ${ticket.summary}`,
      opts.worktreeOnly
        ? ''
        : `${ticket.type ?? '?'} · ${ticket.status} · ${ticket.assigneeName ?? 'unassigned'}`,
      ticket.labels?.length ? `Labels: ${ticket.labels.join(', ')}` : '',
      active ? 'Worktree exists — click to open its window' : 'Click to spin up a worktree',
    ]
      .filter(Boolean)
      .join('\n'),
    // Status folders mix bugs and tasks, so the icon has to carry the type.
    icon: opts.worktreeOnly || /bug/i.test(ticket.type ?? '') ? 'bug' : 'tasklist',
    active,
    section: active ? 'ticket-active' : 'ticket',
  };
}

// Jira hands rows back newest-first, which inside a folder reads as random. Sort
// every folder the way its labels read — by key — with numeric collation so
// GPM-400 lands before GPM-3901 instead of after it.
function byKey(a: { key: string }, b: { key: string }): number {
  return a.key.localeCompare(b.key, undefined, { numeric: true, sensitivity: 'base' });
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
