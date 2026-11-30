# Jira Worktree

Click a Jira ticket in the VS Code sidebar → a git worktree for it opens in a new window, with Claude briefed on the ticket.

## Install

```
code --install-extension jira-worktree-0.25.0.vsix
```

## Setup (once)

1. Create an Atlassian API token: <https://id.atlassian.com/manage-profile/security/api-tokens>
2. In VS Code: open the **Jira Worktree** sidebar (bug icon) → **Set Credentials** → enter your Newzoo email + the token.

## Use

- The **search box** sits at the top of the list. Typing filters the rows already loaded, and ~250ms later the same query goes to Jira as JQL (`text ~` per word, AND-ed; `GPM-3901` or a bare `3901` matches by key) — those hits merge in and ignore every other filter, so a ticket in another status, another project or someone else's name still turns up. Folders open so nothing hides behind a fold, and the line under the box says when Jira had more than a page of matches. Esc or the ✕ clears it; ↓ walks into the list.
- The sidebar shows **Active worktrees**, then one folder per status for the tickets assigned to you (**To Do**, **In Progress**, **Code Review**, …), then **Unassigned bugs** — every not-Done status, sorted by ticket key within each folder. Collapse the statuses you don't care about; the folds stick across refreshes and restarts. Bugs carry the 🐞 icon, everything else 📋. The eye icon in the panel header narrows the whole list to To Do only. Scope with `jiraWorktree.projects` (e.g. `"GPM"`) and refine with `jiraWorktree.extraJql`.
- **Click a ticket**: asks which branch to fork from — your current branch is the first entry, so Enter alone keeps the old behaviour — then fetches that branch and creates `../<repo>.worktrees/<key>` off GitHub's latest version of it — your local copy of the branch is left as it is. If your local copy has commits that are not on GitHub yet, or GitHub can't be reached, it starts from the local copy instead and says so (quick-pick first if the workspace has several repos), writes `JIRA_TICKET.md` with the full ticket, moves it to In Progress + assigns it to you (both only if the ticket isn't someone else's), and opens a new window. The branch you pick is also what Create PR later offers as its base. A ticket whose branch already exists skips the question: it forked somewhere long ago, and Create PR works that out from the history. Clicking again just reopens the window.
- **Local branches** sits against the bottom edge of the sidebar — its own strip below a divider, so it never reads as one more status folder — folded shut until you open it. Opening it grows it upwards over at most 60% of the panel and it scrolls there; the ticket list keeps the rest. It lists your local branches, most recently committed first, leaving out the ones already checked out somewhere (git refuses those anyway) and capping at 25 — the search box reaches the rest. One click makes a worktree for that branch and opens its window: no ticket, so no `JIRA_TICKET.md`, no Jira, no Claude and no Create PR button — just the checkout, seeded the same way. It then shows up under **Active worktrees** with the 🗑 button, same as a ticket. Also available as *Jira Worktree: Open Local Branch as Worktree…* in the command palette. A folder that a removed worktree left behind is spotted, and you are offered to move it to the Bin first.
- **In the new window**: click **Start Claude** (notification, or the `$(bug) KEY` status-bar item) — Claude starts with the ticket as input.
- **Remove Worktree** (🗑 on the ticket, or *Jira Worktree: Remove Worktree* inside the worktree window): removes the worktree, keeps the branch, and closes that worktree's VS Code window if it is open. Purely local — the Jira ticket is never touched, its status stays wherever the board has it.
- **Create PR** (🔀 on the ticket, the status-bar button in the worktree window, or *Jira Worktree: Create PR from Worktree…*): pick a base branch (defaults to the branch the worktree was forked from) and GitHub labels (the ticket's Jira labels come preselected when names match), confirm, and it pushes the branch and opens the PR in your browser. Nothing is pushed before you confirm. The PR body comes from `PR_NOTES.md` in the worktree if present (ask Claude to write one), otherwise from the ticket. Set `jiraWorktree.prTransition` (e.g. `"Code Review"`) to also transition the Jira ticket once the PR exists. Uses VS Code's GitHub sign-in — no `gh` CLI needed.
- Spin-up only transitions tickets that are not already in the In Progress category, so re-spinning an In Progress ticket never touches its workflow state.
- **Someone else's ticket is never moved.** Spin up a ticket assigned to a colleague and the worktree is created as usual, but its Jira status is left exactly where it was — spin-up reports it afterwards. Unassigned tickets still count as yours (spin-up claims them). If your account can't be checked at that moment, the ticket is treated as not yours and left alone. Create PR is the exception: it still advances the ticket, because a PR in review is true no matter who the ticket is assigned to.

## Per-repo seeding (recommended)

Fresh worktrees have no `node_modules`. Set `jiraWorktree.seedCommand` in the repo's workspace settings, e.g. for analytics-platform (APFS clone = instant):

```json
"jiraWorktree.seedCommand": "cp -Rc \"$MAIN_REPO/node_modules\" node_modules && { cp \"$MAIN_REPO/scripts/qa/auth-state.json\" scripts/qa/ 2>/dev/null; true; }"
```

Env vars available: `$MAIN_REPO`, `$WORKTREE`, `$TICKET` (the branch name for a worktree started from **Local branches**).

## Develop

`npm install && npm run compile`, F5 to debug, `npm run package` for a VSIX.
