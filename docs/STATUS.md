# Status — PF Fitness Tracker

_Updated 2026-12-07. Read this first in a new chat; then `AGENTS.md` (review rules) and `CLAUDE.md` (architecture)._

## Current state
- **The app is done and in daily use.** `main` deploys to GitHub Pages on merge. The last feature PR was #13 (same-machine pairs, set freedom, auto clock, double progression), merged at `a6f6f03`.
- **Tests on `main` at `a6f6f03`:** `npm ci` + `npm test` → 274 PASS, `Browser errors: []`.
- **PR #14 (branch `setup/project-rules`)** sets up the new project rules. It has no app changes, only:
  - `.github/pull_request_template.md`;
  - `AGENTS.md` with the review guidelines;
  - this file.
- **Repo is clean:** the only branches are `main` and the PR #14 branch, and there are no extra worktrees. The leftovers from #12/#13 were deleted on 2026-12-07.

## In review (2026-12-24)
One pull request (branch `claude/project-thread-t380ln`) replaces #18 to #22:
- **Streaks and week scores** count home workouts and planned rest days (December 22 addendum in `docs/TRAINING_AUDIT.md`).
- **Weekly coach summary:** Settings and Goals open the last 4 weeks as short text to share or copy. It only reads data. Past weeks are judged by the schedule in force at the time (`plannedDayType`), and the target shown is `getCalTarget()`. The app has no step counter, so steps are a blank to fill in.
- **Custom calorie target**, **coach plan import** and **vitamin and mineral totals:** see `CLAUDE.md` and `docs/CONTROLS.md`.

## In progress (2026-12-07)
- **Branch `fix/specialty-leak-and-addons`** (one PR):
  - Specialty extras stay on their card. Removing one no longer moves it to the card above.
  - Core, arm and glute slots are built into the Upper / Lower / Push / Pull / Full Body templates.
  - First-time selectorized press variants get a realistic starting weight.
  - Every gym day plans at least one core exercise; days share each other's exercises for the muscles they train.
  - General Fitness rotates Upper → Lower → Full Body; Build Muscle / Build Strength run Push / Pull / Legs only.
- **Details:** `docs/TRAINING_AUDIT.md`, both December 7 addenda.
- **Tests:** 290 PASS, `Browser errors: []`.
- **Review tier:** high-risk (core training logic).

## Custom calorie target (2026-12-22)
- The athlete can set their own daily calorie target (Food page or Settings), and every screen reads it through `getCalTarget()`.
- **The automatic calculation is unchanged,** but the 7-day bar, alcohol card, Body page and budget explainer now show that target. They used to show maintenance.
- **Not changed:** the Body page's Macro Split tile still splits maintenance calories, and its protein goal is 0.85 g/lb rather than the diet preset's.

## Where it stopped (handoff)
- **Once PR #14 merges:** `main` holds the rules files, and no PR is open.
- **The next chat** starts in `W:\Claude\fitness-tracker` with the worktree option off. It runs the start-up checks, pulls `main`, and asks the owner which item from "Next" to take. Then: one branch, a draft PR early.
- **Model per chat (owner, 2026-12-07):** Sonnet 5.5 at Medium by default; Opus 5.5 at Medium only for a redesign or a training analysis. Set it when the chat starts, never mid-chat. Compact at 150k.
- **Don't start feature work unasked.** The owner said they'll say when updates are needed.

## PR #13 review history (summary of the untracked `docs/CODEX_REVIEW_FINDINGS.md`)
- Codex reviewed PR #13 in 13 rounds.
- **Rounds 1–12:** every finding was re-tested in the next round and passed.
- **Round 13** found two problems, both fixed before the merge (commit `07f8ef2`):
  - Repeat Last restored sets the athlete had removed that day.
  - A length change scheduled both hip-machine modes beside an older combined hip-machine log.
- **Both pass the test** "Codex round 13: …" on `main`. No open findings remain.
- **The file is local only and untracked.** Delete it once the owner OKs it. `docs/CODEX_REVIEW_HANDOFF.md` is PR #13's review brief: history now, not instructions.

## Next (owner picks; one per PR)
- **Decision for the owner:** the backup logs hip adduction and abduction alternately inside one combined exercise. That history stays unsplit until the owner says which weight belongs to which mode.
- **Real-iPhone checks**, never verified on the device: the auto-start workout clock, screen wake lock, timer notifications and background timing.
- **Owner:** confirm the empty weights of the bars and sleds actually used (the ⚖️ chip on the exercise card).
- **Doc cleanup.** `HANDOFF-CLAUDE.md` still says no path may edit below 3 work sets. Since December 6, athletes may edit 1–10 per exercise per day; only the *prescription* floor is 3. Fix or retire that file and point it here. `CLAUDE.md` also calls a live session "today or later"; the code (`isLiveSession`) also counts an unsaved past workout whose clock is still running (the precise rule is in `AGENTS.md`). No test covers that past-midnight case.
- **Backlog** (`HANDOFF-CLAUDE.md`):
  - Workout: warm-up-ramp auto-fill; edit a past session's sets in History.
  - Running: GPX import.
  - Body and nutrition: progress photos; a weight vs. calories overlay.
  - Plan and goals: drag-and-drop calendar; mesocycle templates; custom goals.
  - Progress: per-chart date ranges.
  - Settings: merge-style partial import.
  - Data safety: finish the NAS auto-backup wiring.

## Working commands
- `npm ci`, then `npm test` (Playwright, msedge on Windows). Expect every line `PASS` and `Browser errors: []`.
- `node tools/serve.js 8753`, then open `http://localhost:8753/pf_workout_tracker.html`. Test at 430 × 932.
- On every deploy that changes the app, bump `CACHE_VERSION` in `sw.js`.

## Review pilot (review-pipeline §7)
- PR #14: Standard tier, because new agent and policy docs steer future reviews. Reviewer: one blind-reviewer (Opus) with tests available, no Codex.
- Results (defects found, blockers left, rounds, time) go in the PR #14 description. Regressions found later: add here.
