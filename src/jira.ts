import * as vscode from 'vscode';

export interface TicketSummary {
  key: string;
  summary: string;
  status: string;
  // 'new' (To Do-like), 'indeterminate' (In Progress-like) or 'done'.
  statusCategoryKey?: string;
  assigned: boolean;
  priority?: string;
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
  created?: string;
  updated?: string;
  labels: string[];
  comments: { author: string; created: string; body: string }[];
  url: string;
}

const SECRET_EMAIL = 'jiraWorktree.email';
const SECRET_TOKEN = 'jiraWorktree.token';

export class JiraClient {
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
    return true;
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
  // widens past To Do to every not-Done status, so the tree can fold them into
  // per-status folders (Code Review, Blocked, …) instead of just two categories.
  // With a people filter, "mine" becomes "theirs" — unassigned bugs always stay in.
  async searchTickets(allOpen: boolean, people: PersonRef[] = []): Promise<TicketSummary[]> {
    const cfg = vscode.workspace.getConfiguration(
      'jiraWorktree',
      vscode.workspace.workspaceFolders?.[0]?.uri
    );
    const projects = cfg.get<string>('projects', '').trim();
    const extra = cfg.get<string>('extraJql', '').trim();
    const who = people.length
      ? `assignee IN (${people.map((p) => `"${p.id}"`).join(', ')})`
      : 'assignee = currentUser()';
    const parts = [
      `(${who} OR (assignee IS EMPTY AND issuetype = Bug))`,
      allOpen ? 'statusCategory != Done' : 'statusCategory = "To Do"',
    ];
    if (projects) parts.unshift(`project IN (${projects})`);
    if (extra) parts.push(`(${extra})`);
    const jql = parts.join(' AND ') + ' ORDER BY priority DESC, updated DESC';

    const fields = ['summary', 'status', 'priority', 'issuetype', 'assignee', 'labels'];
    let issues: any[];
    try {
      const data = await this.request('POST', '/rest/api/3/search/jql', {
        jql,
        maxResults: 100,
        fields,
      });
      issues = data.issues ?? [];
    } catch (e: any) {
      // Fall back to the legacy search endpoint on older/self-hosted sites only.
      if (!/→ (404|410)/.test(String(e.message))) throw e;
      const data = await this.request(
        'GET',
        `/rest/api/2/search?maxResults=100&fields=${fields.join(',')}&jql=${encodeURIComponent(jql)}`
      );
      issues = data.issues ?? [];
    }
    return issues.map((i: any) => ({
      key: i.key,
      summary: i.fields?.summary ?? '',
      status: i.fields?.status?.name ?? '?',
      statusCategoryKey: i.fields?.status?.statusCategory?.key,
      assigned: !!i.fields?.assignee,
      priority: i.fields?.priority?.name,
      type: i.fields?.issuetype?.name,
      labels: i.fields?.labels ?? [],
      assigneeName: i.fields?.assignee?.displayName,
    }));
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
      `/rest/api/2/issue/${key}?fields=summary,description,status,priority,issuetype,reporter,assignee,created,updated,labels,comment`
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
      priority: f.priority?.name,
      type: f.issuetype?.name,
      description: typeof f.description === 'string' ? f.description : '',
      reporter: f.reporter?.displayName,
      assignee: f.assignee?.displayName,
      created: f.created,
      updated: f.updated,
      labels: f.labels ?? [],
      comments,
      url: `${this.siteUrl}/browse/${i.key}`,
    };
  }

  async assignToMe(key: string): Promise<void> {
    const me = await this.request('GET', '/rest/api/2/myself');
    await this.request('PUT', `/rest/api/2/issue/${key}/assignee`, { accountId: me.accountId });
  }

  async getStatusName(key: string): Promise<string> {
    const i = await this.request('GET', `/rest/api/2/issue/${key}?fields=status`);
    return i.fields?.status?.name ?? '?';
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
- **Type / Status / Priority:** ${t.type ?? '?'} / ${t.status} / ${t.priority ?? '?'}
- **Reporter:** ${t.reporter ?? '?'}
- **Labels:** ${t.labels.join(', ') || '—'}
- **Created / Updated:** ${(t.created ?? '').slice(0, 10)} / ${(t.updated ?? '').slice(0, 10)}

## Description

${t.description || '_empty_'}

## Recent comments

${comments}
`;
}
