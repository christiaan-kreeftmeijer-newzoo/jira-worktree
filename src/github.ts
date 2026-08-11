import * as vscode from 'vscode';
import { git } from './worktree';

export interface RepoRef {
  owner: string;
  repo: string;
}

export async function originRepo(cwd: string): Promise<RepoRef> {
  const url = await git(cwd, 'remote', 'get-url', 'origin');
  // The host may be an SSH alias (e.g. git@github.com-newzoo:owner/repo.git),
  // so only the last two path segments matter to the API.
  const m = url.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m || !/github/i.test(url)) throw new Error(`origin is not a GitHub remote: ${url}`);
  return { owner: m[1], repo: m[2] };
}

async function token(): Promise<string> {
  const session = await vscode.authentication.getSession('github', ['repo'], {
    createIfNone: true,
  });
  return session.accessToken;
}

async function gh(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await token()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

export async function repoLabels(r: RepoRef): Promise<string[]> {
  const labels = await gh('GET', `/repos/${r.owner}/${r.repo}/labels?per_page=100`);
  return (labels ?? []).map((l: any) => l.name);
}

export async function createPullRequest(
  r: RepoRef,
  opts: { title: string; body: string; head: string; base: string }
): Promise<{ number: number; url: string }> {
  const pr = await gh('POST', `/repos/${r.owner}/${r.repo}/pulls`, opts);
  return { number: pr.number, url: pr.html_url };
}

export async function addLabels(r: RepoRef, prNumber: number, labels: string[]): Promise<void> {
  if (!labels.length) return;
  await gh('POST', `/repos/${r.owner}/${r.repo}/issues/${prNumber}/labels`, { labels });
}
