import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';

const run = promisify(execFile);

export const BRIEF_FILE = 'JIRA_TICKET.md';
export const STATE_FILE = '.jira-worktree.json';
export const PR_NOTES_FILE = 'PR_NOTES.md';

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

type GitWorktree = { path: string; branch?: string; bare: boolean };

// Every checkout git knows for this repo, the main one first.
async function listWorktrees(cwd: string): Promise<GitWorktree[]> {
  const out = await git(cwd, 'worktree', 'list', '--porcelain');
  return out
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim());
      const at = lines.find((l) => l.startsWith('worktree '));
      const ref = lines.find((l) => l.startsWith('branch refs/heads/'));
      return {
        path: at ? at.slice('worktree '.length) : '',
        branch: ref ? ref.slice('branch refs/heads/'.length) : undefined,
        bare: lines.includes('bare'),
      };
    })
    .filter((w) => w.path);
}

// The main checkout of the repo this folder belongs to, even when the folder is
// itself a worktree. Every worktree path is derived from it, so a window opened
// on a worktree finds the same worktrees as the main window and never nests new
// ones inside its own folder.
export async function repoRoot(folder: string): Promise<string | undefined> {
  try {
    const main = (await listWorktrees(folder))[0];
    if (main && !main.bare) return main.path;
    return await git(folder, 'rev-parse', '--show-toplevel');
  } catch {
    return undefined;
  }
}

// Where git already has `branch` checked out, asked of git rather than guessed
// from a folder name: a worktree made by hand, or by an older version from
// inside another worktree, sits where worktreePathFor would never look. The main
// checkout is left out — it is not a worktree to open in a window of its own.
export async function worktreeForBranch(repo: string, branch: string): Promise<string | undefined> {
  try {
    const found = (await listWorktrees(repo))
      .slice(1)
      .find((w) => w.branch === branch && fs.existsSync(w.path));
    return found?.path;
  } catch {
    return undefined;
  }
}

// One flat folder per worktree. Ticket keys are already safe; branch names carry
// slashes, which would nest the folder where scanWorktrees never looks.
export function worktreePathFor(repo: string, key: string): string {
  const folder = key.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return path.join(path.dirname(repo), `${path.basename(repo)}.worktrees`, folder);
}

export async function currentBranch(repo: string): Promise<string | undefined> {
  const name = await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  return name === 'HEAD' ? undefined : name; // detached HEAD has no branch name
}

// Most recently committed first: with hundreds of branches around, alphabetical
// buries the one you actually want.
export async function localBranches(cwd: string): Promise<string[]> {
  const out = await git(cwd, 'branch', '--sort=-committerdate', '--format', '%(refname:short)');
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

// Branches git will not check out a second time: the main repo's own branch and
// anything already sitting in another worktree.
export async function checkedOutBranches(cwd: string): Promise<string[]> {
  return (await listWorktrees(cwd)).flatMap((w) => (w.branch ? [w.branch] : []));
}

export async function remoteBranches(cwd: string): Promise<string[]> {
  const out = await git(cwd, 'branch', '-r', '--format', '%(refname:short)');
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('origin/') && s !== 'origin/HEAD' && !s.includes('->'))
    .map((s) => s.slice('origin/'.length));
}

export async function aheadCount(cwd: string, baseRef: string): Promise<number> {
  return parseInt(await git(cwd, 'rev-list', '--count', `${baseRef}..HEAD`), 10);
}

export async function isDirty(cwd: string): Promise<boolean> {
  return (await git(cwd, 'status', '--porcelain')).length > 0;
}

export async function defaultBranch(cwd: string): Promise<string | undefined> {
  try {
    const ref = await git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
    return ref.startsWith('origin/') ? ref.slice('origin/'.length) : undefined;
  } catch {
    return undefined; // origin/HEAD not set locally
  }
}

// Where did `branch` fork from? Walk back to its oldest commit origin doesn't
// already have elsewhere, then ask which remote branches contain that commit's
// parent. Three git calls no matter how many branches the remote carries.
export async function inferBaseBranch(
  cwd: string,
  branch: string,
  prefer: (string | undefined)[] = []
): Promise<string | undefined> {
  let candidates: string[];
  try {
    const others = (await remoteBranches(cwd))
      .filter((b) => b !== branch)
      .map((b) => `origin/${b}`);
    if (!others.length) return undefined;
    const unique = await git(cwd, 'rev-list', branch, '--not', ...others);
    // No unique commits means origin already carries this tip on another branch,
    // so the tip itself is the fork point.
    const oldest = unique.split('\n').pop()?.trim();
    const out = await git(
      cwd,
      'branch',
      '-r',
      '--contains',
      oldest ? `${oldest}^` : branch,
      '--format',
      '%(refname:short)'
    );
    candidates = out
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('origin/') && !s.includes('->'))
      .map((s) => s.slice('origin/'.length))
      .filter((b) => b !== branch && b !== 'HEAD');
  } catch {
    // Root commit, shallow clone, unfetched remote — no default beats a wrong one.
    return undefined;
  }
  if (!candidates.length) return undefined;
  for (const p of prefer) if (p && candidates.includes(p)) return p;
  // Sibling branches sitting on the same commit tie here; integration branches
  // have short names, feature branches carry ticket keys and descriptions.
  return candidates.sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, 'rev-parse', '--verify', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

// What a new branch actually starts from when you pick `base`. Fetches it first,
// then takes GitHub's copy unless the local one has commits GitHub lacks: those
// would be lost, so the local copy wins and the caller says so. Never touches the
// local branch itself, which may be checked out where other work is going on.
export type StartPoint =
  | { ref: string; source: 'remote' | 'local' }
  | { ref: string; source: 'unpushed'; ahead: number; behind: number }
  | { ref: string; source: 'offline' };

export async function freshStartPoint(repo: string, base: string): Promise<StartPoint> {
  const remote = `origin/${base}`;
  try {
    await git(repo, 'fetch', 'origin', base);
  } catch {
    // Unreachable, or never pushed. Only the first is worth a word.
    try {
      await git(repo, 'rev-parse', '--verify', `refs/remotes/${remote}`);
      return { ref: base, source: 'offline' };
    } catch {
      return { ref: base, source: 'local' };
    }
  }
  const [ahead, behind] = (await git(repo, 'rev-list', '--left-right', '--count', `${base}...${remote}`))
    .split(/\s+/)
    .map((n) => parseInt(n, 10));
  if (ahead > 0) return { ref: base, source: 'unpushed', ahead, behind };
  return { ref: remote, source: 'remote' };
}

export async function createWorktree(
  repo: string,
  key: string,
  base?: string,
  onFetch?: (base: string) => void
): Promise<{ path: string; created: boolean; baseBranch?: string; start?: StartPoint }> {
  const wtPath = worktreePathFor(repo, key);
  if (fs.existsSync(wtPath)) return { path: wtPath, created: false };
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const branch = key.toLowerCase();
  if (await branchExists(repo, branch)) {
    await git(repo, 'worktree', 'add', wtPath, branch);
    // A reused branch can predate this workspace, so its base is not "whatever is
    // checked out right now" — work out where it actually forked.
    const baseBranch = await inferBaseBranch(wtPath, branch, [
      await currentBranch(repo),
      await defaultBranch(repo),
    ]);
    return { path: wtPath, created: true, baseBranch };
  }
  // New branches fork from the branch you picked, or from whatever the main
  // checkout has open when nothing was picked. Remember it either way, so Create
  // PR can default its base to it.
  const baseBranch = base ?? (await currentBranch(repo));
  if (!baseBranch) {
    await git(repo, 'worktree', 'add', '-b', branch, wtPath, 'HEAD');
    return { path: wtPath, created: true };
  }
  onFetch?.(baseBranch);
  const start = await freshStartPoint(repo, baseBranch);
  // --no-track: starting from origin/<base> would otherwise make the new branch
  // pull from, and offer to sync with, the base branch instead of its own.
  await git(repo, 'worktree', 'add', '--no-track', '-b', branch, wtPath, start.ref);
  return { path: wtPath, created: true, baseBranch, start };
}

// A worktree for a branch that already exists — no new branch, no ticket. The
// caller has already settled what to do when the folder is there.
export async function addWorktreeForBranch(repo: string, branch: string): Promise<string> {
  const wtPath = worktreePathFor(repo, branch);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  // Clears admin entries for worktrees whose folder is gone, which git would
  // otherwise refuse to add again. Touches nothing that still exists.
  await git(repo, 'worktree', 'prune');
  await git(repo, 'worktree', 'add', wtPath, branch);
  return wtPath;
}

// info/exclude is shared by all worktrees, so our marker files never show up in git status.
export async function ensureExcludes(repo: string, patterns: string[]): Promise<void> {
  let common = await git(repo, 'rev-parse', '--git-common-dir');
  if (!path.isAbsolute(common)) common = path.join(repo, common);
  const excludeFile = path.join(common, 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  const lines = current.split('\n');
  const missing = patterns.filter((p) => !lines.includes(p));
  if (missing.length) {
    const prefix = current && !current.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludeFile, prefix + missing.join('\n') + '\n');
  }
}

export async function removeWorktree(repo: string, wtPath: string, force = false): Promise<void> {
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(wtPath);
  await git(repo, ...args);
}

export function runSeed(
  cmd: string,
  worktree: string,
  mainRepo: string,
  key: string
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    exec(
      cmd,
      {
        cwd: worktree,
        shell: process.env.SHELL || '/bin/bash',
        env: { ...process.env, MAIN_REPO: mainRepo, WORKTREE: worktree, TICKET: key },
        maxBuffer: 50 * 1024 * 1024,
      },
      (err, stdout, stderr) =>
        resolve({ code: err ? (err.code as number) ?? 1 : 0, output: `${stdout}${stderr}` })
    );
  });
}
