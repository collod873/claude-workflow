# AI Workflow Systems, What We've Tried

**Compiled:** 2026-08-21
**Scope:** Every system used to drive AI-assisted work across Collin's projects, March 2026 → present. Where each is documented, and how well.

This page exists because nothing connected the eras. Each system was documented in isolation (some very well), so every new attempt risked re-learning the same lesson. This is the missing index.

---

## Timeline at a glance

| # | System | Active | Origin | Docs |
|---|---|---|---|---|
| 1 | Plain plan mode → implement | Mar 2026 → | native Claude Code | ⚠️ Poor |
| 2 | Homegrown enforcement layer (checkbox hooks) | Mar–Apr 2026 | own | ✅ Good, scattered |
| 3 | obra/superpowers | Apr 13–14 2026 (evaluated only) | external | ✅ Excellent |
| 4 | Planning-System spine | Apr 14 – May 20 2026 | own (3-way merge) | ✅ Excellent + honest autopsy |
| 5 | Sandcastle | Jun 8 – Jul 2 2026 | Matt Pocock / AI Hero | ✅ Excellent, **no exit note** |
| 6 | agent-skills pipeline | Jul 6 2026 → **current** | Matt Pocock + own | ✅ Excellent, maintained |
| 7 | Side branches (Agent Teams, Crewops-local) | Apr–Jun 2026 | mixed | ✅ / ⚠️ mixed |

Every era is sequential, no two systems ran as the primary driver at the same time.

---

## 1. Plain plan mode → implement

**Mar 2026 onward.** Enter plan mode, agree a plan, exit, implement it step by step. No enforcement, no artifacts beyond the plan file itself.

**Evidence**
- `crewops` git history, `plan(phase-1): step 4`, `step 5`, `step 6`, `step 7` commits starting `2026-03-20` (`bf1ba63` is the initial commit)
- `Claude-Cockpit/.claude/plans/`, 44 plan files, several with plan-mode's auto-generated names (`okay-so-lets-plan-foamy-sifakis.md`, `lets-just-do-this-serialized-hearth.md`, `i-dont-think-contradictions-cozy-moth.md`)

**Documentation: ⚠️ Poor.** No write-up exists anywhere. The only record is commit messages and orphaned plan files. This era was never retrospected, and its lessons are only recoverable by reading git log.

---

## 2. Homegrown enforcement layer, checkbox hooks

**Mar–Apr 2026.** The first real system. Plans had to carry `- [ ]` acceptance items, and hooks enforced that they were authored correctly and ticked off.

**Components**
- `validate-plan.py`, fired on `ExitPlanMode`; rejected plans with placeholder text (9-pattern regex), missing `approved-by:` frontmatter, missing DoD sections, or untagged slices
- `checklist-reminder.py`, PostToolUse on `Read`; counts `- [ ]` entries in `.md`/`.txt`, nudges with `(N already done)` progress; skips docs with >30 unchecked to avoid noise on reference material. **Still live today.**
- `post-edit-validate.py`, PostToolUse syntax check routed by extension, injects failures as `additionalContext`
- Always-on rules: `plan-audit.md`, `tdd-iron-law.md`, `definition-of-done-verification.md`, `no-performative-agreement.md`, `agent-brief-durability.md`
- Skills: `/implement`, `/autopilot`, `/status`, `add-module`, `module-plan`
- Per-project `manifest.md` tracking module dependencies

**Where it lives now**
- `Planning-System/build/skills/{implement,autopilot,module-plan,add-module}/`, archived there 2026-05-20 (commit `dfce23d`, "Archive 4 homegrown standalones alongside the retired spine")
- `crewops/.claude/{manifest.md, stories/, sprints/}`, 21 story files, one sprint
- Hooks now consolidated in `~/.agents/skills/hooks/`, symlinked to `~/.claude/hooks/`

**Documentation: ✅ Good, but scattered.**
- `Knowledge-Base/wiki/topics/claude-code-hooks.md` (259 lines), the real record. Includes the known architectural gap: `validate-plan.py` only fired on `ExitPlanMode`, so `/slice`-authored files bypassed the gate entirely. A `PostToolUse` hook on `.claude/plans/*.md` was the parked fix; never shipped.
- `Knowledge-Base/wiki/topics/verify-ship-workflow-discipline.md` (98 lines), substantively useful, but the compile pipeline re-promoted the same facts 4–5× each, so it reads as heavily duplicated.

**The durable lesson, in the wiki's own words:** *"Enforcement at execution time is the only mechanism that survives 'brain off + memory wiped.' Skill files document, plan files revise, CLAUDE.md teaches, but all rely on being read. A validator that errors fails closed unconditionally."*

---

## 3. obra/superpowers

**Evaluated Apr 13–14 2026. Never adopted as a running system.**

A 15-agent parallel research sweep (40+ queries across Reddit, GitHub, YouTube, web) fed a three-way audit: Superpowers × Matt Pocock's skills × Collin's own stack. Conclusion:

- Superpowers had the best **prompt-engineering artifacts**
- Matt Pocock had the best **planning primitives**
- Collin had the only **programmatic enforcement layer**

Rather than adopt any one, Superpowers' 14 skills became input #1 to the Planning-System fork-diff (era 4).

**Documentation: ✅ Excellent**, the best-documented evaluation on record.
- `Knowledge-Base/wiki/topics/ai-project-planning-tools.md` (365 lines)
- ~8 raw research captures dated 2026-04-13/14 under `Knowledge-Base/raw/research/`
- `Planning-System/matrix.md`, 442 lines, 77-row file-by-file comparison with citation, action (KEEP/ADAPT/DROP/NEW), and rationale per row

---

## 4. Planning-System, the spine

**Apr 14 – May 20 2026. 131 commits.** `github.com/collod873/Planning-System`, local at `~/Claude Projects/Planning-System/`.

A fork-diff (not a tracked fork) of `obra/superpowers` v5.0.7 @ `917e5f5`, merged with Matt Pocock's planning primitives and Collin's hooks.

**The spine:** `/spec-first → /plan → /slice → /build → /verify → /ship`

**Architecture**
- **Domain adapters**, per-project Python modules implementing a shared contract (`build/adapters/_contract.py`). Working: `code` (Cockpit-proven), `event` (MVP Arena), `cad`. Stub-only: `design`, `life-plan`, `business-ops`.
- **Complexity scoring**, `complexity(spec_md: str) -> int`, parsed from real spec markdown via shared `_signals.py`. Score over threshold forces `/slice`.
- **Definition of Done**, declarative slice-level gate with three check runners (`run_command`, `file_exists`, `baseline_delta`), enforced by `/ship`. Project-level `dod.skip` escape hatch with mandatory ≥20-char justifications.
- **HITL / AFK slice tagging**, AFK slices run autonomously, pausing only at `git push`
- **Two-stage verifier**, `spec-reviewer` → `quality-reviewer`, deliberately distinct from the implementer to avoid confirmation bias
- **Self-heal loop**, `/build` retries after verifier failure, bounded, then escalates to plan-spec adjustment

19 skills, 5 reviewer agents, 1 hook.

**Dogfooded end-to-end twice**
1. 2026-04-17, Knowledge-Base wiki-findability: 6 slices via `/autopilot`, 61 steps, 6 self-heals, 14 commits
2. 2026-04-18, Cockpit py2app rebuild: 2 slices, self-heal exhausted 3/3 on cert generation and correctly escalated

**Documentation: ✅ The most thorough thing in the estate**, including a genuinely honest failure autopsy.
- `CURRENT-STATE.md`, pinned as authoritative; "read this BEFORE spec.md, matrix.md, or any postmortem, those are history"
- `OPEN-PROBLEMS.md`, the autopsy (see below)
- `spec.md` (727 lines), `matrix.md` (442 lines), `review-decisions.md` (D1–D26)
- Four phase postmortems with numbered friction findings (F/E/G/H series)

**Why it was retired, from `OPEN-PROBLEMS.md`, not reconstructed:**
1. Deferred decisions left as live artifacts (5 demoted rules with no disposition, 3 stub adapters that look implemented)
2. Shipped skills drift silently, no self-audit loop; estimated 19–57 latent contradictions across 19 skills
3. No "done vs WIP" boundary for a skill's internal consistency
4. **Planning overhead exceeded fix size**, 7 plan steps for ~3 edits in 1 file; ~7:3 ceremony-to-substance
5. Load-bearing reference material (`external/`) was gitignored, so correctness claims depended on an uncommitted directory
6. Two audiences (Collin vs fresh Claude) needed two doc shapes

Its own summary: **"Shipped, not settled."**

---

## 5. Sandcastle, fork of Matt Pocock's AI Hero template

**Jun 8 – Jul 2 2026. 127 commits.** `github.com/collod873/sandcastle`, built on `@ai-hero/sandcastle ^0.10.0`.

The most ambitious era: fully AFK, GitHub-native, running on a self-hosted runner pool (hard constraint: no paid services, never metered GitHub-hosted Actions).

**The pipeline**
1. **Grill**, `/grill-with-docs` until genuine mutual understanding
2. **PRD**, `/to-prd-project` turns that into a real spec with workflow, tests, acceptance criteria
3. **Issues**, `/to-issues-project` breaks the PRD into dependency-ordered sub-issues, then collapses linear runs of coupled slices into one fat self-contained sub-issue (one branch, one PR)
4. **Implement**, label `agent:implement` fans out every unblocked sub-issue at once; blocked ones auto-start as blockers close. An **acceptance audit** drives the running app against the PRD's `## Acceptance` criteria before the PRD closes
5. **Pull**, come back, `git pull`, everything cleaned up

**Notable mechanisms**
- Label state machine across 9 GitHub Actions workflows, 27 TypeScript ops
- Wave-based parallelism with physical disjointness enforced via registry codegen (slices add per-slice declarations; nothing hand-edits a shared registry)
- Auto-merge holds on the **human-owned doc surface**, `CONTEXT.md`, `CODING_STANDARDS`, `.claude/skills/`, `CLAUDE.md` park for review. Code lands on its own; vocabulary, standards and agent instructions stay Collin's.
- Review op forks on finding severity, trivial fixed in-session, serious kicked back
- `/graft` skill as the canonical install path (pre-flights the target, runs only missing deltas)

**Documentation: ✅ Excellent structure, but no exit note.**
- `README.md` with a "North Star" block stating the whole intended workflow in plain language
- `CONTEXT.md`, glossary router with `_Avoid_` lists per term
- **27 ADRs** in `docs/adr/`, the strongest decision-record discipline of any era
- `docs/context/` leaves for detail

**The gap:** nothing anywhere says why work stopped on 2026-07-02. No postmortem, no retirement commit, no wiki topic. This is the single biggest hole in the whole record, see "The capture blind spot" below for why.

---

## 6. agent-skills, current system

**Jul 6 2026 → present. 217 commits.** `github.com/collod873/agent-skills`, local at `~/.agents/skills/`. `~/.claude/skills/*` and `~/.claude/hooks/*` are nothing but symlinks into this tree.

A vendored copy of `mattpocock/skills` with Collin's own skills and deltas riding on top.

**The pipeline:** `/grilling → /to-spec → /to-tickets → /drain → /implement`, closed by a checker.

- `/grilling`, stress-test the idea; confirm step leads with three plain-language bullets (what changes for you, cost, risk)
- `/to-spec`, produces a `PRD: <name>` issue labeled `prd`, published via `~/bin/file-issue spec`
- `/to-tickets`, slices the spec. Runs a **seam sweep** first (one subagent per slice searches for an existing seam before proposing one), enforces physical disjointness between parallel slices, and grades granularity with an audit agent rather than a human quiz. Publishes via `~/bin/publish-issue-graph` (parallel create, native sub-issue/blocked-by edges, read-back verify).
- `/drain`, works the queue, spawning workers on `drain-worker-NNN` branches
- `/implement`, execution-order recipe: criteria-bound completion, checker dispatched by stub, one fix pass before `needs-human`
- `/wayfinder`, for exploring unknown territory; maps fog patches, graduates them into tickets against a budget

**Enforcement layer**
- `close-gate.py` (PreToolUse), refuses to close a ticket without a posted `## Closing record` with every acceptance criterion marked MET
- `stop-gate.py` (Stop), turn-end check with a 240s deadline
- Per-repo `.claude/contract.json`, declares `stop` / `test` / `test_one` / `typecheck` / `lint` commands, each with a `why` field citing where the command came from. Three different commands for three different jobs: `stop` (every turn-end), `test` (`/implement` + CI), `all` (one full-suite green gate at the end).
- Plus the surviving veterans: `checklist-reminder.py`, `credential-scan.py`, `validate-bash.py`, `post-edit-validate.py`, `circuit-breaker.py`, `auto-approve-permissions.py`

**Active consumers:** Lumaria, PWPP-Projects, 3D-Printing (each has `.claude/contract.json` + `worktrees/`).

**Documentation: ✅ Excellent and actively maintained.**
- `UPSTREAM.md`, the sync contract. Genuinely unusual: ~60 rows, one per local divergence from upstream, each naming the file, what the delta means (so it can be re-applied with judgment when upstream moves), and a **grep-able marker string** that `test_upstream_markers.py` asserts still hits after every sync. Deletions carry a "compensating addition", a sentence that states the rule and is itself the marker, because a positive marker can't prove a clause stayed deleted.
- `CONTEXT.md`, glossary with `_Avoid_` lists
- **30 ADRs** in `docs/adr/`
- `docs/agents/`, ticket format, triage labels, issue tracker conventions
- `CLAUDE.md`, thin router pointing at all of the above

Baseline currently `0ab1b63`, synced 2026-08-20.

---

## 7. Side branches

**Agent Teams** (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`), actually tried on Cockpit overnight; 15 PRs landed. **Abandoned 2026-04-14** because teammate permission requests bypass the `PermissionRequest` hook layer entirely (GitHub #23983, open on Linux + macOS), so `auto-approve-permissions.py` never fires and everything falls back to terminal prompts. Task-tool subagents *do* route through the parent's hooks, verified empirically, so the Task-subagent pattern replaced it, and `/agent-team` was deleted (Planning-System D9).
→ `Knowledge-Base/wiki/topics/claude-code-agent-teams.md`. **Docs: ✅ Good.**

**Crewops-local `/build-component` → `/close-component`**, a project-scoped three-phase component workflow that ran alongside the global system.
→ `Knowledge-Base/wiki/topics/crewops-build-workflow.md`. **Docs: ✅ Adequate.**

**Claude Cockpit**, not a workflow system, but the adjacent surface built to manage them. Its `.claude/workflow-discovery-2026-04-19.md` is worth keeping: an interview-driven capture concluding *"the bottleneck is attention, not compute"*, and listing friction #4 as **"spine ceremony vs plan-mode ambiguity: spec → plan → slice → build → verify → ship is overkill for small tasks and unclear for medium ones."** That was written a month before the spine was retired for exactly that reason.

**Researched, never adopted:** vibe-kanban, claude-mem, Agentic OS, externalized-memory CLIs. All have wiki topics, all marked medium confidence.

---

## The capture blind spot

The Knowledge-Base wiki was fed by session-capture hooks (`session-capture.py`, `research-capture.py`, `session-inject.py`, `topic-match.py`). **Those stopped on 2026-05-21.**

| Month | Session captures | Research captures |
|---|---|---|
| Apr 2026 | 540 | 1,315 |
| May 2026 | 293 | 624 |
| Jun 2026 | **0** | **0** |
| Jul 2026 | 8 (recovered stragglers) | 18 |

`~/.claude/settings.json` currently has `SessionEnd: []`, an empty array, so it was deliberately emptied, not lost in the move. `log.md`'s last entry is `2026-05-21 20:50`. The July files arrived in one commit: *"Recover 26 raw captures stranded on the iMac while the repo was missing (Jul 18-20 sessions + research)"*, the iMac → WSL migration. The hooks were never re-wired on this machine.

**Consequence:** the wiki documents eras 1–4 and nothing after. There is no `sandcastle.md`, no `agent-skills.md`, no `drain.md` topic.

This is not really a documentation failure, it's a **shift in strategy**. Eras 5 and 6 are documented entirely inside the repos that own them (27 and 30 ADRs respectively), which is arguably better. Decisions live next to the code they govern instead of in a separately-compiled wiki.

But it does explain the missing sandcastle postmortem cleanly: the passive layer that would have caught the reasoning was already dead a month before sandcastle started. Nothing failed to record it, nothing was listening.

---

## The through-line

Every system that stuck kept a **hook or gate**. Every system that was dropped put its discipline in prose.

- Era 2's `checklist-reminder.py` is still running today, five systems later.
- Era 4 died of ceremony, not of enforcement, its DoD gate worked; the seven-step plan around a three-line fix didn't.
- Era 6's `close-gate.py` is era 2's insight applied to tickets instead of plans: a validator that errors, at the moment of the action, with nothing depending on someone having read a doc.

The wiki wrote the conclusion in Apr 2026 and it has held through every era since:

> *Enforcement at execution time is the only mechanism that survives 'brain off + memory wiped.' Docs require a reader; a gate requires nothing but a trigger.*

The second, quieter through-line: **each era moved documentation closer to the thing it describes.** Loose plan files → a central wiki → in-repo ADRs + a sync contract with executable markers. Era 6's `UPSTREAM.md` is the endpoint of that trend, documentation that a test suite can fail on.

---

## Open items

1. **Write the sandcastle postmortem.** Only era with no passive record and no self-authored exit note. Two months of memory decay already. Urgent, not nice-to-have.
2. **Decide on capture.** Re-wire session capture on WSL, or formally retire the wiki as a live system and commit to in-repo ADRs. Right now it's neither, it's a detailed archive that silently stops in May and reads as if it were current.
3. **Era 1 stays undocumented** unless someone mines the crewops/Cockpit git history. Probably not worth it, its lesson (no enforcement = no adherence) was already learned and recorded in era 2.
