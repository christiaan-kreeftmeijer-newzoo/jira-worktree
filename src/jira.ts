import * as vscode from 'vscode';

export interface TicketSummary {
  key: string;
  summary: string;
  status: string;
  // 'new' (To Do-like), 'indeterminate' (In Progress-like) or 'done'.
  statusCategoryKey?: string;
  assigned: boolean;
  type?: string;
  labels?: string[];
  assigneeName?: string;
}

export interface PersonRef {
  id: string;
  name: string;
}

export interface TicketDetail extends TicketSummary {
  description: string;
  reporter?: string;
  assignee?: string;
  assigneeId?: string;
  created?: string;
  updated?: string;
  labels: string[];
  comments: { author: string; created: string; body: string }[];
  url: string;
}

const SECRET_EMAIL = 'jiraWorktree.email';
const SECRET_TOKEN = 'jiraWorktree.token';

export class JiraClient {
  private me?: Promise<string>;

  constructor(private secrets: vscode.SecretStorage) {}

  get siteUrl(): string {
    return vscode.workspace
      .getConfiguration('jiraWorktree')
      .get<string>('siteUrl', '')
      .replace(/\/+$/, '');
  }

  async hasCredentials(): Promise<boolean> {
    return !!(await this.secrets.get(SECRET_EMAIL)) && !!(await this.secrets.get(SECRET_TOKEN));
  }

  async promptCredentials(): Promise<boolean> {
    const email = await vscode.window.showInputBox({
      prompt: 'Atlassian account email',
      value: (await this.secrets.get(SECRET_EMAIL)) ?? '',
      ignoreFocusOut: true,
    });
    if (!email) return false;
    const token = await vscode.window.showInputBox({
      prompt: 'Atlassian API token (create one at id.atlassian.com → Security → API tokens)',
      password: true,
      ignoreFocusOut: true,
    });
    if (!token) return false;
    await this.secrets.store(SECRET_EMAIL, email.trim());
    await this.secrets.store(SECRET_TOKEN, token.trim());
    this.me = undefined; // different credentials, different "me"
    return true;
  }

  // Who these credentials belong to — the account every "is this mine?" check is
  // measured against. Cached for the session; a failed lookup is not, so a blip
  // while offline doesn't poison it.
  async myAccountId(): Promise<string> {
    return (this.me ??= this.request('GET', '/rest/api/2/myself').then(
      (m: any) => m.accountId,
      (e: any) => {
        this.me = undefined;
        throw e;
      }
    ));
  }

  private async authHeader(): Promise<string> {
    const email = await this.secrets.get(SECRET_EMAIL);
    const token = await this.secrets.get(SECRET_TOKEN);
    if (!email || !token) {
      throw new Error('No Atlassian credentials — run "Jira Worktree: Set Atlassian Credentials".');
    }
    return 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
  }

  private async request(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(this.siteUrl + path, {
      method,
      headers: {
        Authorization: await this.authHeader(),
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Jira ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    }
    return res.json();
  }

  // Mine (any type) + unassigned bugs; buckets are split client-side. `allOpen`
  // widens past To Do to every not-Done status, so the list can fold them into
  // per-status folders (Code Review, Blocked, …) instead of just two categories.
  // With a people filter, "mine" becomes "theirs" — unassigned bugs always stay in.
  //
  // The two buckets are fetched separately on purpose. As one OR-ed query they
  // shared a single 100-row page, and unassigned bugs — hundreds of them, across
  // every project when `projects` is unset — filled it before the tail of the
  // assigned list was reached, so those tickets silently vanished.
  async searchTickets(
    allOpen: boolean,
    people: PersonRef[] = []
  ): Promise<{ tickets: TicketSummary[]; truncated: boolean; triageTotal?: number }> {
    const who = people.length
      ? `assignee IN (${people.map((p) => `"${p.id}"`).join(', ')})`
      : 'assignee = currentUser()';
    const status = allOpen ? 'statusCategory != Done' : 'statusCategory = "To Do"';
    const triageClauses = ['assignee IS EMPTY', 'issuetype = Bug', status];
    const [mine, triage, triageTotal] = await Promise.all([
      this.searchPage([who, status]),
      this.searchPage(triageClauses),
      // Counting is a separate, cheap call — the page itself can't report how
      // many rows it left behind.
      this.countMatching(triageClauses),
    ]);
    // A key can only land in one bucket (assigned vs empty), so concatenating is
    // enough — but dedupe anyway, in case a ticket is reassigned mid-flight.
    const seen = new Set<string>();
    const tickets = [...mine.tickets, ...triage.tickets].filter((t) =>
      seen.has(t.key) ? false : seen.add(t.key)
    );
    return { tickets, truncated: mine.truncated || triage.truncated, triageTotal };
  }

  // Index-based count, no issues fetched. Approximate by design, so it can lag a
  // ticket that just moved — and best-effort: a failure leaves the badge bare
  // rather than breaking the list.
  private async countMatching(
    clauses: string[],
    opts: { scopeless?: boolean } = {}
  ): Promise<number | undefined> {
    const jql = this.buildJql(clauses, opts);
    try {
      const data = await this.request('POST', '/rest/api/3/search/approximate-count', { jql });
      if (typeof data?.count === 'number') return data.count;
    } catch {
      /* fall through to the legacy total */
    }
    try {
      // Legacy search still reports `total`, and maxResults=0 fetches no issues.
      const data = await this.request(
        'GET',
        `/rest/api/2/search?maxResults=0&jql=${encodeURIComponent(jql)}`
      );
      return typeof data?.total === 'number' ? data.total : undefined;
    } catch {
      return undefined;
    }
  }

  // Filtering the fetched page can only ever find what the page happened to
  // hold, so the search box asks Jira itself: no assignee, status or type clause
  // narrows this — every term has to hit, and a key-shaped query hits by key.
  // `prefixes` lets a bare "3901" resolve to GPM-3901.
  async searchText(
    query: string,
    prefixes: string[] = []
  ): Promise<{ tickets: TicketSummary[]; truncated: boolean }> {
    // Lucene reserves these inside `~` matches, and "[BSI]" is a normal thing to
    // type, so they are stripped rather than escaped.
    const clean = (s: string) => s.replace(/["\\+\-&|!(){}\[\]^~*?:]/g, ' ').trim();
    const terms = query.split(/\s+/).map(clean).filter(Boolean).slice(0, 6);
    const keyed = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/.exec(query.trim());
    const bare = /^\d+$/.test(query.trim()) ? query.trim() : undefined;
    const keys = keyed
      ? [`${keyed[1].toUpperCase()}-${keyed[2]}`]
      : bare
        ? prefixes.map((p) => `${p}-${bare}`)
        : [];
    const any = [
      ...(keys.length ? [`key IN (${keys.join(', ')})`] : []),
      // AND-ed so "bsi chart" narrows; `text` covers summary, description and
      // comments, which is why a match here skips the local text filter.
      ...(terms.length ? [`(${terms.map((t) => `text ~ "${t}"`).join(' AND ')})`] : []),
    ];
    if (!any.length) return { tickets: [], truncated: false };
    return this.searchPage([`(${any.join(' OR ')})`], { scopeless: true });
  }

  private buildJql(clauses: string[], opts: { scopeless?: boolean } = {}): string {
    const cfg = vscode.workspace.getConfiguration(
      'jiraWorktree',
      vscode.workspace.workspaceFolders?.[0]?.uri
    );
    const projects = cfg.get<string>('projects', '').trim();
    const extra = cfg.get<string>('extraJql', '').trim();
    const parts = [...clauses];
    if (projects) parts.unshift(`project IN (${projects})`);
    // A search keeps the project scope but drops extraJql: that clause exists to
    // shape the everyday list, not to hide tickets from someone looking for one.
    if (extra && !opts.scopeless) parts.push(`(${extra})`);
    return parts.join(' AND ');
  }

  private async searchPage(
    clauses: string[],
    opts: { scopeless?: boolean } = {}
  ): Promise<{ tickets: TicketSummary[]; truncated: boolean }> {
    // Newest first: if a page ever does get cut, losing the stalest rows hurts
    // least. Folders sort themselves by key afterwards.
    const jql = this.buildJql(clauses, opts) + ' ORDER BY updated DESC';

    const fields = ['summary', 'status', 'issuetype', 'assignee', 'labels'];
    let issues: any[];
    let truncated = false;
    try {
      const data = await this.request('POST', '/rest/api/3/search/jql', {
        jql,
        maxResults: 100,
        fields,
      });
      issues = data.issues ?? [];
      truncated = !!data.nextPageToken || data.isLast === false;
    } catch (e: any) {
      // Fall back to the legacy search endpoint on older/self-hosted sites only.
      if (!/→ (404|410)/.test(String(e.message))) throw e;
      const data = await this.request(
        'GET',
        `/rest/api/2/search?maxResults=100&fields=${fields.join(',')}&jql=${encodeURIComponent(jql)}`
      );
      issues = data.issues ?? [];
      truncated = typeof data.total === 'number' && data.total > issues.length;
    }
    return {
      truncated,
      tickets: issues.map((i: any) => ({
        key: i.key,
        summary: i.fields?.summary ?? '',
        status: i.fields?.status?.name ?? '?',
        statusCategoryKey: i.fields?.status?.statusCategory?.key,
        assigned: !!i.fields?.assignee,
        type: i.fields?.issuetype?.name,
        labels: i.fields?.labels ?? [],
        assigneeName: i.fields?.assignee?.displayName,
      })),
    };
  }

  async assignableUsers(): Promise<PersonRef[]> {
    const cfg = vscode.workspace.getConfiguration(
      'jiraWorktree',
      vscode.workspace.workspaceFolders?.[0]?.uri
    );
    const projects = cfg.get<string>('projects', '').trim().replace(/\s+/g, '');
    const users: any[] = projects
      ? await this.request(
          'GET',
          `/rest/api/2/user/assignable/multiProjectSearch?projectKeys=${encodeURIComponent(projects)}&maxResults=100`
        )
      : await this.request('GET', '/rest/api/2/users/search?maxResults=200');
    return (users ?? [])
      .filter((u) => u.active !== false && (u.accountType ?? 'atlassian') === 'atlassian')
      .map((u) => ({ id: u.accountId, name: u.displayName ?? u.accountId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // v2 returns descriptions/comments as plain text instead of ADF JSON.
  async getIssue(key: string): Promise<TicketDetail> {
    const i = await this.request(
      'GET',
      `/rest/api/2/issue/${key}?fields=summary,description,status,issuetype,reporter,assignee,created,updated,labels,comment`
    );
    const f = i.fields ?? {};
    const comments = (f.comment?.comments ?? []).slice(-5).map((c: any) => ({
      author: c.author?.displayName ?? 'unknown',
      created: c.created ?? '',
      body: typeof c.body === 'string' ? c.body : JSON.stringify(c.body),
    }));
    return {
      key: i.key,
      summary: f.summary ?? '',
      status: f.status?.name ?? '?',
      statusCategoryKey: f.status?.statusCategory?.key,
      assigned: !!f.assignee,
      type: f.issuetype?.name,
      description: typeof f.description === 'string' ? f.description : '',
      reporter: f.reporter?.displayName,
      assignee: f.assignee?.displayName,
      assigneeId: f.assignee?.accountId,
      created: f.created,
      updated: f.updated,
      labels: f.labels ?? [],
      comments,
      url: `${this.siteUrl}/browse/${i.key}`,
    };
  }

  async assignToMe(key: string): Promise<void> {
    await this.request('PUT', `/rest/api/2/issue/${key}/assignee`, {
      accountId: await this.myAccountId(),
    });
  }

  // Who owns the ticket right now — undefined when nobody does. Deliberately a
  // fresh read: Complete/Cancel act on a worktree that may have been sitting
  // around for days, and the sidebar's copy of the assignee can be that stale.
  async getAssignee(key: string): Promise<PersonRef | undefined> {
    const i = await this.request('GET', `/rest/api/2/issue/${key}?fields=assignee`);
    const a = i.fields?.assignee;
    return a ? { id: a.accountId, name: a.displayName ?? a.accountId } : undefined;
  }

  async getStatusName(key: string): Promise<string> {
    const i = await this.request('GET', `/rest/api/2/issue/${key}?fields=status`);
    return i.fields?.status?.name ?? '?';
  }

  // When the status last changed, in epoch ms — undefined when it never has.
  // `expand=changelog` hands back the newest entries first, but the newest is
  // picked rather than the first: the standalone /changelog endpoint documents
  // the opposite order, and this answer shouldn't rest on which one is right.
  // A log long enough to be truncated can then only read as older than it is,
  // which is the harmless direction — the caller leaves the status alone.
  async statusChangedAt(key: string): Promise<number | undefined> {
    const data = await this.request(
      'GET',
      `/rest/api/2/issue/${key}?expand=changelog&fields=status`
    );
    const times: number[] = (data?.changelog?.histories ?? [])
      .filter((h: any) => (h.items ?? []).some((i: any) => (i.field ?? i.fieldId) === 'status'))
      .map((h: any) => Date.parse(h.created ?? ''))
      .filter((t: number) => !Number.isNaN(t));
    return times.length ? Math.max(...times) : undefined;
  }

  // Exact status-name match; optional category fallback (e.g. 'new' for To Do-like).
  async transitionToStatus(
    key: string,
    statusName: string,
    fallbackCategoryKey?: string
  ): Promise<string | undefined> {
    const data = await this.request('GET', `/rest/api/2/issue/${key}/transitions`);
    const transitions: any[] = data.transitions ?? [];
    const target =
      transitions.find((t) => (t.to?.name ?? '').toLowerCase() === statusName.toLowerCase()) ??
      (fallbackCategoryKey
        ? transitions.find((t) => t.to?.statusCategory?.key === fallbackCategoryKey)
        : undefined);
    if (!target) return undefined;
    await this.request('POST', `/rest/api/2/issue/${key}/transitions`, {
      transition: { id: target.id },
    });
    return target.to?.name;
  }

  // Advance to the review column, whatever this project calls it — "Code Review",
  // "Peer Review", plain "Review". QA Review is excluded on purpose: it sits a
  // column further on, and skipping straight to it would jump the queue.
  // Idempotent, so it is safe to run even when a Jira automation got there first.
  async advanceToReview(
    key: string
  ): Promise<
    | { outcome: 'moved'; to: string }
    | { outcome: 'already'; current: string }
    | { outcome: 'unavailable'; current: string }
  > {
    const isReview = (n: string) => /review/i.test(n) && !/\bqa\b/i.test(n);
    const i = await this.request('GET', `/rest/api/2/issue/${key}?fields=status`);
    const current: string = i.fields?.status?.name ?? '?';
    // Already in review, or finished — nothing to advance either way.
    if (isReview(current) || i.fields?.status?.statusCategory?.key === 'done') {
      return { outcome: 'already', current };
    }
    const data = await this.request('GET', `/rest/api/2/issue/${key}/transitions`);
    const target = (data.transitions ?? []).find((t: any) => isReview(t.to?.name ?? ''));
    if (!target) return { outcome: 'unavailable', current };
    await this.request('POST', `/rest/api/2/issue/${key}/transitions`, {
      transition: { id: target.id },
    });
    return { outcome: 'moved', to: target.to?.name ?? '?' };
  }

  async transitionToInProgress(key: string): Promise<string | undefined> {
    const data = await this.request('GET', `/rest/api/2/issue/${key}/transitions`);
    const transitions: any[] = data.transitions ?? [];
    const target =
      transitions.find((t) => /in progress/i.test(t.to?.name ?? '')) ??
      transitions.find((t) => t.to?.statusCategory?.key === 'indeterminate');
    if (!target) return undefined;
    await this.request('POST', `/rest/api/2/issue/${key}/transitions`, {
      transition: { id: target.id },
    });
    return target.to?.name;
  }
}

export function briefMarkdown(t: TicketDetail): string {
  const comments =
    t.comments
      .map((c) => `### ${c.author} — ${c.created.slice(0, 10)}\n\n${c.body}`)
      .join('\n\n') || '_none_';
  return `# ${t.key}: ${t.summary}

- **Link:** ${t.url}
- **Type / Status:** ${t.type ?? '?'} / ${t.status}
- **Reporter:** ${t.reporter ?? '?'}
- **Labels:** ${t.labels.join(', ') || '—'}
- **Created / Updated:** ${(t.created ?? '').slice(0, 10)} / ${(t.updated ?? '').slice(0, 10)}

## Description

${t.description || '_empty_'}

## Recent comments

${comments}
`;
}
