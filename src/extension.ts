import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { JiraClient, PersonRef, briefMarkdown } from './jira';
import { Filters, TicketRef, TicketStore, workspaceRepos } from './model';
import { TicketPanel } from './panel';
import * as wt from './worktree';
import { addLabels, createPullRequest, originRepo, repoLabels } from './github';

const BRIEF = wt.BRIEF_FILE;
const STATE = wt.STATE_FILE;
// v2: key renamed to orphan pre-0.8 stored values, when hiding In Progress was the default.
// Since 0.10 the "on" side means every not-Done status, not just In Progress.
const SHOW_IN_PROGRESS = 'showInProgress.v2';
const COLLAPSED_GROUPS = 'collapsedGroups';

let output: vscode.OutputChannel;

export function activate(context: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel('Jira Worktree');
  context.subscriptions.push(output);

  const jira = new JiraClient(context.secrets);

  const getFilters = (): Filters => ({
    types: context.globalState.get<string[]>('filterTypes', []),
    labels: context.globalState.get<string[]>('filterLabels', []),
    people: context.globalState.get<PersonRef[]>('filterPeople', []),
  });

  const collapsedGroups = () => context.globalState.get<string[]>(COLLAPSED_GROUPS, []);
  // The picker filters only decide what the summary line says; the panel reads
  // them straight from globalState.
  const filterSummary = (): string | undefined => {
    const f = getFilters();
    const bits: string[] = [];
    if (f.people.length) bits.push(`assignee: ${f.people.map((p) => p.name).join(', ')}`);
    if (f.types.length) bits.push(`type: ${f.types.join(', ')}`);
    // " + " rather than ", " because labels are AND-ed, unlike the other filters.
    if (f.labels.length) bits.push(`label: ${f.labels.join(' + ')}`);
    return bits.length ? `Filters — ${bits.join(' · ')}` : undefined;
  };

  // Annotated because the two reference each other: the store reads the panel's
  // search box, the panel renders the store.
  const store: TicketStore = new TicketStore(
    jira,
    () => context.globalState.get<boolean>(SHOW_IN_PROGRESS, true),
    getFilters,
    (): string => panel.currentQuery()
  );
  const panel: TicketPanel = new TicketPanel(
    store,
    context.extensionUri,
    collapsedGroups,
    // Folds are rebuilt on every render, so they have to be remembered here or
    // the list springs back open on the next poll.
    (id, collapsed) => {
      const ids = new Set(collapsedGroups());
      collapsed ? ids.add(id) : ids.delete(id);
      context.globalState.update(COLLAPSED_GROUPS, [...ids]);
    },
    filterSummary,
    () => updateFilterUI()
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(TicketPanel.viewId, panel, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  const updateFilterUI = () => {
    vscode.commands.executeCommand(
      'setContext',
      'jiraWorktree.hasFilters',
      !!filterSummary() || !!panel.currentQuery()
    );
  };
  updateFilterUI();

  const applyFilter = async (key: string, value: unknown) => {
    await context.globalState.update(key, value);
    updateFilterUI();
    panel.refresh();
  };

  const pickMany = async (kind: 'types' | 'labels') => {
    const available = kind === 'types' ? store.availableTypes() : store.availableLabels();
    const current = getFilters()[kind];
    const fallback = kind === 'types' ? ['Bug', 'Task', 'Story', 'Epic', 'Sub-task'] : [];
    const options = [...new Set([...(available.length ? available : fallback), ...current])].sort();
    if (!options.length) {
      vscode.window.showInformationMessage(`No ${kind} found in the current ticket list.`);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      options.map((o) => ({ label: o, picked: current.includes(o) })),
      {
        canPickMany: true,
        placeHolder:
          kind === 'types'
            ? 'Filter by issue type — select none to clear'
            : 'Filter by label — tickets must have every label you pick; select none to clear',
      }
    );
    if (!picked) return;
    await applyFilter(kind === 'types' ? 'filterTypes' : 'filterLabels', picked.map((p) => p.label));
  };

  const pickPeople = async () => {
    let users: PersonRef[];
    try {
      users = await jira.assignableUsers();
    } catch (e: any) {
      vscode.window.showErrorMessage(`Jira: ${e.message}`);
      return;
    }
    const current = getFilters().people;
    const picked = await vscode.window.showQuickPick(
      users.map((u) => ({ label: u.name, picked: current.some((c) => c.id === u.id), id: u.id })),
      { canPickMany: true, placeHolder: 'Show tickets assigned to… — select none for the default (yours)' }
    );
    if (!picked) return;
    await applyFilter('filterPeople', picked.map((p) => ({ id: p.id, name: p.label })));
  };

  const setShowInProgress = async (value: boolean) => {
    await context.globalState.update(SHOW_IN_PROGRESS, value);
    vscode.commands.executeCommand('setContext', 'jiraWorktree.showInProgress', value);
    panel.refresh();
  };
  vscode.commands.executeCommand(
    'setContext',
    'jiraWorktree.showInProgress',
    context.globalState.get<boolean>(SHOW_IN_PROGRESS, true)
  );

  // Jira can't push to us (webhooks need a public endpoint), so poll while the
  // view is visible and refresh at the moments a change is most likely noticed.
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const setupPolling = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    const secs = vscode.workspace.getConfiguration('jiraWorktree').get<number>('refreshInterval', 120);
    if (secs > 0) {
      pollTimer = setInterval(() => {
        if (panel.visible) panel.refresh();
      }, Math.max(30, secs) * 1000);
    }
  };
  setupPolling();
  const refreshIfStale = () => {
    if (Date.now() - store.lastFetched > 30_000) panel.refresh();
  };
  context.subscriptions.push(
    { dispose: () => pollTimer && clearInterval(pollTimer) },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jiraWorktree.refreshInterval')) setupPolling();
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) refreshIfStale();
    })
  );

  register(context, 'jiraWorktree.refresh', () => panel.refresh());
  register(context, 'jiraWorktree.filterType', () => pickMany('types'));
  register(context, 'jiraWorktree.filterLabel', () => pickMany('labels'));
  register(context, 'jiraWorktree.filterAssignee', () => pickPeople());
  register(context, 'jiraWorktree.clearFilters', async () => {
    await context.globalState.update('filterTypes', []);
    await context.globalState.update('filterLabels', []);
    await context.globalState.update('filterPeople', []);
    panel.clearQuery();
    updateFilterUI();
    panel.refresh();
  });
  register(context, 'jiraWorktree.search', () => panel.focusSearch());
  register(context, 'jiraWorktree.showInProgress', () => setShowInProgress(true));
  register(context, 'jiraWorktree.hideInProgress', () => setShowInProgress(false));
  register(context, 'jiraWorktree.setCredentials', async () => {
    if (await jira.promptCredentials()) panel.refresh();
  });
  register(context, 'jiraWorktree.spinUp', (item?: TicketRef) => spinUp(jira, panel, item));
  register(context, 'jiraWorktree.openBranch', (item?: TicketRef) => openBranch(panel, item));
  register(context, 'jiraWorktree.done', (item?: TicketRef) => done(panel, item));
  register(context, 'jiraWorktree.createPr', (item?: TicketRef) => createPr(jira, panel, item));
  register(context, 'jiraWorktree.startClaude', () => startClaude());
  register(context, 'jiraWorktree.openTicket', (item?: TicketRef) => openTicket(jira, item));

  // The branch folder is long and rarely the reason you opened the sidebar, so it
  // starts folded. Only once: after that it stays however you left it.
  if (!context.globalState.get('seededBranchFold')) {
    context.globalState.update('seededBranchFold', true);
    context.globalState.update(COLLAPSED_GROUPS, [
      ...new Set([...collapsedGroups(), 'group-local-branches']),
    ]);
  }

  greetWorktreeWindow(context);
}

export function deactivate() {}

function register(context: vscode.ExtensionContext, id: string, fn: (...args: any[]) => any) {
  context.subscriptions.push(vscode.commands.registerCommand(id, fn));
}

// Which branch to fork from. The main window's own branch comes first and is
// preselected, so Enter alone still does what spin-up always did.
async function pickBaseBranch(repo: string, placeHolder: string): Promise<string | undefined> {
  const current = await wt.currentBranch(repo).catch(() => undefined);
  const branches = await wt.localBranches(repo);
  const ordered = [...(current ? [current] : []), ...branches.filter((b) => b !== current)];
  // Say so rather than cancelling the spin-up without a word.
  if (!ordered.length) {
    vscode.window.showErrorMessage('This repo has no local branches to fork from.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    ordered.map((b) => ({ label: b, description: b === current ? 'current branch' : undefined })),
    { placeHolder }
  );
  return picked?.label;
}

// The repo a command works on: the only one, or the one you pick.
async function pickRepo(repos: string[], placeHolder: string): Promise<string | undefined> {
  if (repos.length === 1) return repos[0];
  const picked = await vscode.window.showQuickPick(
    repos.map((r) => ({ label: path.basename(r), detail: r })),
    { placeHolder }
  );
  return picked?.detail;
}

// Make a worktree for a branch that already exists. No ticket, so no brief, no
// Jira, no Claude — just the checkout in its own window.
async function openBranch(panel: TicketPanel, item?: TicketRef) {
  const repos = await workspaceRepos();
  if (!repos.length) {
    vscode.window.showErrorMessage('No git repository in the current workspace.');
    return;
  }
  const repo =
    item?.repo && repos.includes(item.repo)
      ? item.repo
      : await pickRepo(repos, 'Which repo should this worktree come from?');
  if (!repo) return;

  let branch = item?.ticket.key;
  if (!branch) {
    // Command palette route: git refuses a branch that is already checked out
    // somewhere, so those are left out rather than offered and then failing.
    let options: string[];
    try {
      const taken = new Set(await wt.checkedOutBranches(repo));
      options = (await wt.localBranches(repo)).filter((b) => !taken.has(b));
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not list branches: ${e.message}`);
      return;
    }
    if (!options.length) {
      vscode.window.showInformationMessage('Every local branch is already checked out somewhere.');
      return;
    }
    branch = (
      await vscode.window.showQuickPick(options, { placeHolder: 'Open which branch as a worktree?' })
    )?.trim();
    if (!branch) return;
  }

  const wtPath = (await wt.worktreeForBranch(repo, branch)) ?? wt.worktreePathFor(repo, branch);
  if (fs.existsSync(wtPath)) {
    const on = await wt.currentBranch(wtPath).catch(() => undefined);
    // The worktree is already there: show it.
    if (on === branch) {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wtPath), {
        forceNewWindow: true,
      });
      return;
    }
    // Two branch names can sanitise to the same folder name.
    if (on) {
      vscode.window.showErrorMessage(
        `${wtPath} already holds “${on}”. Remove that worktree first, or rename one of the branches.`
      );
      return;
    }
    // No git in it at all: a folder a removed worktree left behind, usually with
    // nothing but a build cache. Opening it would give you a broken window, so
    // offer to clear it instead of failing.
    const inside = fs.readdirSync(wtPath).length;
    const go = await vscode.window.showWarningMessage(
      `“${path.basename(wtPath)}” is a leftover folder, not a worktree.`,
      {
        modal: true,
        detail: `${wtPath}\n\nIt holds ${inside} item(s) and no git checkout — a removed worktree left it behind. Move it to the Bin and create the worktree for ${branch}?`,
      },
      'Move to Bin and Continue'
    );
    if (go !== 'Move to Bin and Continue') return;
    // The Bin, not rm: nothing here should have been worth keeping, but that is
    // a guess about a folder somebody else's tooling made.
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(wtPath), {
        recursive: true,
        useTrash: true,
      });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not move ${wtPath} to the Bin: ${e.message}`);
      return;
    }
  }

  const cfg = vscode.workspace.getConfiguration('jiraWorktree', vscode.Uri.file(repo));
  const warnings: string[] = [];
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Worktree for ${branch}` },
      async (progress) => {
        progress.report({ message: 'creating worktree…' });
        await wt.addWorktreeForBranch(repo, branch!);
        await wt.ensureExcludes(repo, [BRIEF, STATE, wt.PR_NOTES_FILE]);
        // No key: that absence is what marks this worktree as a plain branch, in
        // the sidebar and in its own window.
        fs.writeFileSync(
          path.join(wtPath, STATE),
          JSON.stringify({ branch, summary: '', mainRepo: repo }, null, 2)
        );

        const seed = cfg.get<string>('seedCommand', '');
        if (seed) {
          progress.report({ message: 'seeding…' });
          const res = await wt.runSeed(seed, wtPath, repo, branch!);
          output.appendLine(`[seed ${branch}] exit ${res.code}\n${res.output}`);
          if (res.code !== 0) {
            warnings.push(`seed command exited ${res.code} (see Output → Jira Worktree)`);
          }
        }

        progress.report({ message: 'opening window…' });
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wtPath), {
          forceNewWindow: true,
        });
      }
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(`Worktree for ${branch}: ${e.message}`);
    return;
  }

  if (warnings.length) vscode.window.showWarningMessage(`${branch}: ${warnings.join(' · ')}`);
  panel.refresh();
}

async function spinUp(jira: JiraClient, panel: TicketPanel, item?: TicketRef) {
  let key = item?.ticket.key;
  if (!key) {
    key = await vscode.window.showInputBox({ prompt: 'Jira ticket key (e.g. GPM-1234)' });
    if (!key) return;
    key = key.trim().toUpperCase();
  }

  const repos = await workspaceRepos();
  if (!repos.length) {
    vscode.window.showErrorMessage('No git repository in the current workspace.');
    return;
  }
  const repo = await pickRepo(repos, 'Which repo should this worktree come from?');
  if (!repo) return;

  // Re-click: worktree already exists → stamp a new start request and (re)open its window.
  // Git is asked first, so one made somewhere else is found too.
  const existing =
    (await wt.worktreeForBranch(repo, key.toLowerCase())) ?? wt.worktreePathFor(repo, key);
  if (fs.existsSync(existing)) {
    stampStartRequest(existing, { key, mainRepo: repo, url: `${jira.siteUrl}/browse/${key}` });
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(existing), {
      forceNewWindow: true,
    });
    return;
  }

  // Which branch this one forks from. Only a question for a branch that doesn't
  // exist yet — a reused branch already forked somewhere long ago.
  let base: string | undefined;
  if (!(await wt.branchExists(repo, key.toLowerCase()))) {
    base = await pickBaseBranch(repo, `Branch ${key} off which branch?`);
    if (!base) return;
  }

  const cfg = vscode.workspace.getConfiguration('jiraWorktree', vscode.Uri.file(repo));
  const warnings: string[] = [];

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Spinning up ${key}` },
    async (progress) => {
      progress.report({ message: 'fetching ticket…' });
      let detail;
      try {
        detail = await jira.getIssue(key!);
      } catch (e: any) {
        warnings.push(`ticket fetch failed: ${e.message}`);
      }

      progress.report({ message: 'creating worktree…' });
      const { path: wtPath, baseBranch, start } = await wt.createWorktree(repo, key!, base, (b) =>
        progress.report({ message: `getting the latest ${b} from GitHub…` })
      );
      if (start?.source === 'unpushed') {
        const commits = (n: number) => (n === 1 ? '1 commit' : `${n} commits`);
        const missing = start.behind
          ? `. It does not include the ${start.behind === 1 ? 'newer commit' : `${start.behind} newer commits`} on GitHub`
          : '';
        warnings.push(
          `started from your local ${baseBranch}, because it has ${commits(start.ahead)} that ${start.ahead === 1 ? 'is' : 'are'} not on GitHub yet${missing}`
        );
      } else if (start?.source === 'offline') {
        warnings.push(`could not reach GitHub, so it started from your local ${baseBranch}, which may be out of date`);
      }
      await wt.ensureExcludes(repo, [BRIEF, STATE, wt.PR_NOTES_FILE]);
      if (detail) fs.writeFileSync(path.join(wtPath, BRIEF), briefMarkdown(detail));
      fs.writeFileSync(
        path.join(wtPath, STATE),
        JSON.stringify(
          {
            key,
            summary: detail?.summary ?? '',
            mainRepo: repo,
            url: `${jira.siteUrl}/browse/${key}`,
            baseBranch,
            startRequest: Date.now(),
          },
          null,
          2
        )
      );

      const seed = cfg.get<string>('seedCommand', '');
      if (seed) {
        progress.report({ message: 'seeding…' });
        const res = await wt.runSeed(seed, wtPath, repo, key!);
        output.appendLine(`[seed ${key}] exit ${res.code}\n${res.output}`);
        if (res.code !== 0) warnings.push(`seed command exited ${res.code} (see Output → Jira Worktree)`);
      }

      if (detail) {
        // Asked before assignToMe below claims it, so an unassigned ticket counts
        // as ours rather than as a colleague's.
        const own = await ownershipOf(jira, detail.assigneeId, detail.assignee);
        // Skip tickets already in the In Progress category: "transition to In Progress"
        // has no valid target there, and the category fallback would silently promote
        // them to the next indeterminate status (Code Review).
        if (cfg.get('moveToInProgress', true) && detail.statusCategoryKey !== 'indeterminate') {
          if (!own.allowed) {
            warnings.push(`status left at “${detail.status}” — ${own.note}`);
          } else {
            progress.report({ message: 'Jira: → In Progress…' });
            try {
              const to = await jira.transitionToInProgress(key!);
              if (!to) warnings.push('no In Progress transition available');
            } catch (e: any) {
              warnings.push(`transition failed: ${e.message}`);
            }
          }
        }
        // Only claim tickets nobody owns — spinning up a colleague's ticket must not steal it.
        if (cfg.get('assignToMe', true) && !detail.assigned) {
          try {
            await jira.assignToMe(key!);
          } catch (e: any) {
            warnings.push(`assign failed: ${e.message}`);
          }
        }
      }

      progress.report({ message: 'opening window…' });
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wtPath), {
        forceNewWindow: true,
      });
    }
  );

  if (warnings.length) vscode.window.showWarningMessage(`${key}: ${warnings.join(' · ')}`);
  panel.refresh();
}

// Resolve the worktree a command targets: a sidebar item in the main window, or
// the current window when it is itself a jira-worktree checkout.
async function resolveWorktree(
  item?: TicketRef
): Promise<
  { key: string; root: string; repo: string; state: any; insideWorktree: boolean } | undefined
> {
  if (item) {
    const repos = await workspaceRepos();
    const repo = repos.find((r) => fs.existsSync(wt.worktreePathFor(r, item.ticket.key)));
    if (!repo) {
      vscode.window.showInformationMessage(`No worktree found for ${item.ticket.key}.`);
      return undefined;
    }
    const root = wt.worktreePathFor(repo, item.ticket.key);
    const state = readState(root) ?? { key: item.ticket.key, summary: item.ticket.summary };
    return { key: item.ticket.key, root, repo, state, insideWorktree: false };
  }
  const info = currentWorktreeState();
  if (!info) {
    vscode.window.showInformationMessage('This is not a jira-worktree window.');
    return undefined;
  }
  return {
    key: info.state.key ?? info.state.branch,
    root: info.root,
    repo: info.state.mainRepo,
    state: info.state,
    insideWorktree: true,
  };
}

// Whether an automatic transition may touch this ticket, and — when it may not —
// the reason, phrased to drop into a sentence.
type Verdict = { allowed: boolean; note?: string };

// Only your own tickets get moved. A ticket assigned to a colleague is theirs:
// spin-up opens the worktree as always but leaves their board row exactly where
// it was. Unassigned tickets stay fair game — spin-up claims them. A question
// that can't be answered counts as "not mine"; quietly dragging someone else's
// ticket around is the worse failure.
async function ownershipOf(
  jira: JiraClient,
  assigneeId?: string,
  assigneeName?: string
): Promise<Verdict> {
  if (!assigneeId) return { allowed: true };
  try {
    return assigneeId === (await jira.myAccountId())
      ? { allowed: true }
      : { allowed: false, note: `it is assigned to ${assigneeName ?? 'someone else'}` };
  } catch (e: any) {
    return { allowed: false, note: `your Jira account could not be identified (${e.message})` };
  }
}

async function transitionOrWarn(jira: JiraClient, key: string, statusName: string) {
  try {
    const to = await jira.transitionToStatus(key, statusName);
    if (to) return;
    // A Jira/GitHub automation may have moved it already — that's success, not failure.
    const current = await jira.getStatusName(key);
    if (current.toLowerCase() === statusName.toLowerCase()) return;
    vscode.window.showWarningMessage(
      `${key}: no transition to “${statusName}” available — status stays “${current}”.`
    );
  } catch (e: any) {
    vscode.window.showWarningMessage(`${key}: transition failed: ${e.message}`);
  }
}

// Only speaks up when the safeguard genuinely could not move the ticket; a ticket
// already in review is the automation having won the race, which is fine.
async function advanceToReviewOrWarn(jira: JiraClient, key: string) {
  try {
    const r = await jira.advanceToReview(key);
    if (r.outcome === 'unavailable') {
      vscode.window.showWarningMessage(
        `${key}: no review transition available from “${r.current}” — status unchanged.`
      );
    }
  } catch (e: any) {
    vscode.window.showWarningMessage(`${key}: could not move to review: ${e.message}`);
  }
}

// Remove the worktree. Purely local: the branch is kept and the Jira ticket is
// never touched — its status stays wherever the board has it.
async function done(panel: TicketPanel, item?: TicketRef) {
  const t = await resolveWorktree(item);
  if (!t) return;
  const removed = await confirmRemove(t.key, t.root, t.repo, isBranchWorktree(t.state));
  if (!removed) return;
  if (t.insideWorktree) vscode.commands.executeCommand('workbench.action.closeWindow');
  else panel.refresh();
}

// Push the ticket branch and open a PR. Base branch and labels are picked
// interactively; nothing (push included) happens before the final confirm.
async function createPr(jira: JiraClient, panel: TicketPanel, item?: TicketRef) {
  const t = await resolveWorktree(item);
  if (!t) return;
  const branch = t.key.toLowerCase();
  const cleanUp = vscode.workspace
    .getConfiguration('jiraWorktree', vscode.Uri.file(t.root))
    .get('removeWorktreeAfterPr', true);
  try {
    const repoRef = await originRepo(t.root);

    const branches = await wt.remoteBranches(t.root);
    if (!branches.length) throw new Error('no branches found on origin');
    let defaultBase =
      t.state.baseBranch && branches.includes(t.state.baseBranch) ? t.state.baseBranch : undefined;
    let baseHint = 'worktree was branched from here';
    // Worktrees opened on a branch that already existed never recorded a base, so
    // fall back to working out the fork point now rather than making you guess.
    if (!defaultBase) {
      const mainBranch = await wt.currentBranch(t.repo).catch(() => undefined);
      const inferred = await wt.inferBaseBranch(t.root, branch, [
        mainBranch,
        await wt.defaultBranch(t.root),
      ]);
      if (inferred && branches.includes(inferred)) {
        defaultBase = inferred;
        baseHint = 'closest branch this one forked from';
      }
    }
    const sorted = [...branches].sort((a, b) =>
      a === defaultBase ? -1 : b === defaultBase ? 1 : a.localeCompare(b)
    );
    const base = await vscode.window.showQuickPick(
      sorted.map((b) => ({ label: b, description: b === defaultBase ? baseHint : undefined })),
      { placeHolder: `PR base branch for ${t.key}` }
    );
    if (!base) return;

    let ahead: number | undefined;
    try {
      ahead = await wt.aheadCount(t.root, `origin/${base.label}`);
    } catch {
      /* base not fetched locally — let GitHub be the judge */
    }
    if (ahead === 0) {
      // Distinguish "nothing done" from "done but not committed" — the second is
      // the common one and the old wording left you hunting for a phantom bug.
      const dirty = await wt.isDirty(t.root).catch(() => false);
      vscode.window.showWarningMessage(
        `${t.key}: nothing to PR — ${branch} has no commits beyond origin/${base.label}.${
          dirty ? ' Your changes are still uncommitted — commit them first.' : ''
        }`
      );
      return;
    }

    let ticketLabels: string[] = [];
    try {
      ticketLabels = (await jira.getIssue(t.key)).labels;
    } catch {
      /* no credentials or offline — nothing preselected */
    }
    const allLabels = await repoLabels(repoRef);
    let labels: string[] = [];
    if (allLabels.length) {
      const picked = await vscode.window.showQuickPick(
        allLabels.map((l) => ({
          label: l,
          picked: ticketLabels.some((tl) => tl.toLowerCase() === l.toLowerCase()),
        })),
        { canPickMany: true, placeHolder: 'PR labels' }
      );
      if (!picked) return;
      labels = picked.map((p) => p.label);
    }

    const title = `${t.key}: ${t.state.summary || branch}`;
    const notesPath = path.join(t.root, wt.PR_NOTES_FILE);
    const body = fs.existsSync(notesPath)
      ? fs.readFileSync(notesPath, 'utf8')
      : `**Jira:** [${t.key}](${t.state.url ?? `${jira.siteUrl}/browse/${t.key}`})\n\n${t.state.summary ?? ''}`;

    const go = await vscode.window.showInformationMessage(
      `Create PR for ${t.key}?`,
      {
        modal: true,
        detail: `${branch} → ${base.label}\nLabels: ${labels.join(', ') || '—'}\nTitle: ${title}\n\n${ahead ?? '?'} commit(s) will be pushed to origin/${branch}.${
          cleanUp ? '\n\nThe worktree is removed afterwards (the branch is kept).' : ''
        }`,
      },
      'Create PR'
    );
    if (go !== 'Create PR') return;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `PR for ${t.key}` },
      async (progress) => {
        progress.report({ message: 'pushing branch…' });
        await wt.git(t.root, 'push', '-u', 'origin', branch);
        progress.report({ message: 'creating PR…' });
        const pr = await createPullRequest(repoRef, { title, body, head: branch, base: base.label });
        progress.report({ message: 'adding labels…' });
        await addLabels(repoRef, pr.number, labels);

        const transition = vscode.workspace
          .getConfiguration('jiraWorktree', vscode.Uri.file(t.root))
          .get<string>('prTransition', '')
          .trim();
        // Always advance the ticket — the Jira/GitHub automation that normally does
        // this proved unreliable (it silently skipped GPM-4097), and running both is
        // harmless because advanceToReview no-ops when the ticket is already there.
        progress.report({ message: `Jira: → ${transition || 'review'}…` });
        if (transition) await transitionOrWarn(jira, t.key, transition);
        else await advanceToReviewOrWarn(jira, t.key);
        vscode.env.openExternal(vscode.Uri.parse(pr.url));
      }
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(`PR for ${t.key}: ${e.message}`);
    return;
  }

  if (!cleanUp) return;
  // Anything still uncommitted is by definition not in the PR, so never force it away.
  if (await wt.isDirty(t.root).catch(() => true)) {
    vscode.window.showWarningMessage(
      `${t.key}: PR created — worktree kept, it still has uncommitted changes.`
    );
    return;
  }
  requestClose(t.root);
  try {
    await wt.removeWorktree(t.repo, t.root);
  } catch (e: any) {
    vscode.window.showWarningMessage(`${t.key}: PR created — worktree not removed: ${e.message}`);
    return;
  }
  if (t.insideWorktree) vscode.commands.executeCommand('workbench.action.closeWindow');
  else panel.refresh();
}

async function confirmRemove(
  key: string,
  wtPath: string,
  repo: string,
  branchOnly = false
): Promise<boolean> {
  const ok = await vscode.window.showWarningMessage(
    `Remove worktree for ${key}?`,
    {
      modal: true,
      detail: `${wtPath}\n\nThe branch is kept — only the checkout is removed.${
        branchOnly ? '' : ' The Jira ticket is not touched.'
      }`,
    },
    'Remove'
  );
  if (ok !== 'Remove') return false;
  // Settle the force question before signalling the window to close, so declining
  // it never leaves an orphaned window whose worktree is still there.
  const dirty = await wt.isDirty(wtPath).catch(() => false);
  if (dirty) {
    const force = await vscode.window.showWarningMessage(
      `${key} has uncommitted or untracked changes. Force remove?`,
      { modal: true },
      'Force Remove'
    );
    if (force !== 'Force Remove') return false;
  }
  requestClose(wtPath);
  try {
    await wt.removeWorktree(repo, wtPath, dirty);
    return true;
  } catch (e: any) {
    vscode.window.showErrorMessage(`${key}: could not remove the worktree: ${e.message}`);
    return false;
  }
}

// Each click on a ticket bumps startRequest; the worktree window starts Claude
// once per stamp, so re-clicks always start it while window reloads never duplicate it.
function stampStartRequest(wtRoot: string, fallbackState: Record<string, unknown>) {
  const statePath = path.join(wtRoot, STATE);
  let state: Record<string, unknown> = fallbackState;
  try {
    state = { ...JSON.parse(fs.readFileSync(statePath, 'utf8')) };
  } catch {
    /* missing or corrupt — rebuild from fallback */
  }
  state.startRequest = Date.now();
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

// A worktree made from a plain branch: it has a branch and no ticket key.
function isBranchWorktree(state: any): boolean {
  return !!state?.branch && !state?.key;
}

// What to call this worktree on screen.
function worktreeLabel(state: any): string {
  return state?.key ?? state?.branch ?? 'worktree';
}

function readState(wtRoot: string): any | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(wtRoot, STATE), 'utf8'));
  } catch {
    /* missing or corrupt state file */
    return undefined;
  }
}

function currentWorktreeState(): { root: string; state: any } | undefined {
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const state = readState(f.uri.fsPath);
    if (state) return { root: f.uri.fsPath, state };
  }
  return undefined;
}

async function greetWorktreeWindow(context: vscode.ExtensionContext) {
  const info = currentWorktreeState();
  if (!info) return;

  const branchOnly = isBranchWorktree(info.state);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.text = branchOnly ? `$(git-branch) ${info.state.branch}` : `$(bug) ${info.state.key}`;
  status.tooltip = branchOnly
    ? `Worktree for branch ${info.state.branch}`
    : `${info.state.summary}\nClick to start Claude on this ticket`;
  if (!branchOnly) status.command = 'jiraWorktree.startClaude';
  status.show();
  context.subscriptions.push(status);

  // Create PR builds its title and its Jira step out of the ticket, so a branch
  // worktree doesn't get the button.
  if (!branchOnly) {
    const prButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    prButton.text = '$(git-pull-request) Create PR';
    prButton.tooltip = `Push ${info.state.key} and open a pull request (pick base branch + labels)`;
    prButton.command = 'jiraWorktree.createPr';
    prButton.show();
    context.subscriptions.push(prButton);
  }

  // Zero-click flow: start Claude for every new start request (initial open and
  // re-clicks from the sidebar), but not on plain window reloads.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(info.root, STATE)
  );
  const onStateChanged = async () => {
    if (await maybeClose(context)) return;
    await maybeAutoStart(context);
  };
  watcher.onDidChange(onStateChanged);
  watcher.onDidCreate(onStateChanged);
  // Backstop for a removal we were not told about (a terminal `git worktree
  // remove`, or a close stamp we missed because the file vanished first).
  watcher.onDidDelete(() => {
    if (!fs.existsSync(info.root)) vscode.commands.executeCommand('workbench.action.closeWindow');
  });
  context.subscriptions.push(watcher);
  if (!branchOnly) await maybeAutoStart(context);
}

// There is no API to close another VS Code window, but the extension runs in the
// worktree's window too and watches this file — so a stamp here is how the main
// window asks that window to shut itself down.
function requestClose(wtRoot: string) {
  const statePath = path.join(wtRoot, STATE);
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.closeRequest = Date.now();
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch {
    /* no state file — that window either isn't open or can't be signalled */
  }
}

async function maybeClose(context: vscode.ExtensionContext): Promise<boolean> {
  const req = currentWorktreeState()?.state.closeRequest;
  if (!req || context.workspaceState.get('lastCloseRequest') === req) return false;
  await context.workspaceState.update('lastCloseRequest', req);
  await vscode.commands.executeCommand('workbench.action.closeWindow');
  return true;
}

async function maybeAutoStart(context: vscode.ExtensionContext) {
  const info = currentWorktreeState();
  if (!info || isBranchWorktree(info.state)) return;
  const cfg = vscode.workspace.getConfiguration('jiraWorktree', vscode.Uri.file(info.root));

  const req = info.state.startRequest;
  if (req) {
    if (context.workspaceState.get('lastStartRequest') === req) return;
    await context.workspaceState.update('lastStartRequest', req);
  } else {
    // Worktree created before start requests existed — start once.
    if (context.workspaceState.get('claudeStarted')) return;
  }
  await context.workspaceState.update('claudeStarted', true);

  if (cfg.get('autoStartClaude', true)) {
    vscode.commands.executeCommand('jiraWorktree.startClaude');
  } else {
    const pick = await vscode.window.showInformationMessage(
      `${info.state.key}: ${info.state.summary}`,
      'Start Claude',
      'Open Ticket'
    );
    if (pick === 'Start Claude') vscode.commands.executeCommand('jiraWorktree.startClaude');
    if (pick === 'Open Ticket') vscode.env.openExternal(vscode.Uri.parse(info.state.url));
  }
}

async function startClaude() {
  const info = currentWorktreeState();
  if (!info) {
    vscode.window.showInformationMessage('This is not a jira-worktree window.');
    return;
  }
  const cfg = vscode.workspace.getConfiguration('jiraWorktree', vscode.Uri.file(info.root));
  const rawPrompt = cfg.get<string>('claudePrompt', '');

  // Prefer the Claude Code extension's native panel; its editor.open command
  // takes (sessionId, initialPrompt, viewColumn).
  if (cfg.get('useNativeUI', true)) {
    try {
      await vscode.commands.executeCommand(
        'claude-vscode.editor.open',
        undefined,
        rawPrompt,
        vscode.ViewColumn.Active
      );
      output.appendLine(`[start ${worktreeLabel(info.state)}] opened native Claude panel`);
      return;
    } catch (e: any) {
      output.appendLine(
        `[start ${worktreeLabel(info.state)}] native panel failed (${e.message}) — using terminal`
      );
    }
  }

  const prompt = rawPrompt.replace(/([$"\\`])/g, '\\$1');
  const extraArgs = cfg.get<string>('claudeArgs', '').trim();
  const term = vscode.window.createTerminal({
    name: `Claude · ${worktreeLabel(info.state)}`,
    cwd: info.root,
  });
  term.show();
  term.sendText(`claude ${extraArgs ? extraArgs + ' ' : ''}"${prompt}"`, true);
}

function openTicket(jira: JiraClient, item?: TicketRef) {
  const key = item?.ticket.key ?? currentWorktreeState()?.state.key;
  if (!key) return;
  vscode.env.openExternal(vscode.Uri.parse(`${jira.siteUrl}/browse/${key}`));
}
