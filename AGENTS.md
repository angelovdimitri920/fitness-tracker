# Agent notes — PF Fitness Tracker

The app is one file, `pf_workout_tracker.html` (inline CSS + vanilla JS, no build step), plus
`sw.js` (service worker) and `tools/` (dev server, test suite). Deeper context: `CLAUDE.md`
(architecture, invariants) and `docs/TRAINING_AUDIT.md` (training rules — its dated addenda
supersede earlier text). Project status and the "Next" list: `docs/STATUS.md`.

Work flow: one branch and one PR at a time; merging to `main` deploys the live app (GitHub Pages).

## Review guidelines
- Mode: review only. Don't edit tracked files, commit, push or switch branches; probes go in scratch or the disposable review worktree.
- Pin first: `git rev-parse HEAD` must equal the head SHA in the request and `git status --porcelain` must be empty. On a mismatch, stop, run nothing, and report it. State the executed SHA.
- Read the code, not the author's claims; treat "fixed/verified" text as claims to test.
- Invariants and rulings:
  - `sess.exList` (read via `getRenderedExList(k)`) is the only source for index-keyed data. Adding an exercise appends and reorders only `exOrder`; existing indices never shift (`S.swaps`, supersets are keyed by index).
  - Today-workout code reads the session through `GS(k)`, the split through `wkTpl(k)`, swaps through `swapKeyOf(k,i)`; never `S.sessions[k].gym` directly (one engine serves Gym and Home).
  - A movement appears at most once a day (auto selection, swap, substitution, add, re-plan); a cardio machine at most once across warm-up / mid / finisher (`cardioTypeKey`).
  - Same-machine pairs — pec fly ↔ rear-delt fly, hip adduction ↔ abduction — are always planned together, back to back, "no matter what" (user ruling), at the gym only. A logged legacy combined-machine card stands in for both modes; never schedule the modes beside it.
  - No exercise is ever *prescribed* fewer than 3 work sets (`MIN_WORK_SETS`). The athlete may *edit* one exercise to 1–10 work sets for that day only; an edit never changes another exercise's set count.
  - Records and progression use comparable completed straight work sets only; specialty extras (`spec:true`) never count. Load rises only with ≥ 3 completed work sets all reaching the aim (double progression: every set at `repTop`); older sets without `repTop` keep the single-target rule. Fewer sets must not progress and must not count as a miss.
  - Saved and past sessions keep their snapshot. Only a live session (today or later, unsaved) re-plans on split / focus / intensity / gym change, carrying logged sets by exercise identity.
  - All timers are wall-clock and persisted (`Date.now()` deadlines); never a tick-counting timer. The auto-start clock never starts on a saved, past or future day. Stale guards: 12 h running clock, 2 h cardio credit window.
  - A set's stored weight is the true total in lb (bar/sled included); `S.weightEntry` only changes display. Every suggested weight goes through `snapToLoadable`.
  - Date keys come from `dKey()`; parse them with `+'T12:00:00'`.
  - Restores (file, paste, NAS) validate first and write once via `_commitRestore`; a failed restore changes nothing.
  - User rulings: General focus stays 8–12 reps; Tone rest stays ≥ 60 s; Gym Quick days with a machine pair may run past 45 min; the personal-pace factor scales the displayed estimate only, never the plan.
- Supported states/platforms: legacy saved state upgraded by `migrateState()` (old focuses such as `hybrid`, combined hip/pec machine logs, sets without `repTop` or `lead`); target device iPhone 14 Pro Max (430 × 932) as an installed home-screen PWA, offline; tests run in Playwright (msedge on Windows).
- Canonical checks:
  - `npm ci`, then `npm test` (`node tools/verify.cjs`): every line `PASS`, `Browser errors: []`, exit code 0 (274 checks at `a6f6f03`). In a container: `CHROMIUM_PATH=/opt/pw-browsers/chromium npm test`.
  - Parse every inline `<script>` of `pf_workout_tracker.html` with `new vm.Script(...)` — a parse error blanks the whole app.
  - `git diff --check` on the PR diff.
  - Engine changes: drive all split × focus × intensity combinations through `buildTodayWorkout`. UI changes: sweep the 10 pages and the `.mo` modals at 430 × 932 for horizontal overflow and console errors. `node tools/serve.js <port>` serves the folder; wait ~2 s for the load screen before reading `S`.
  - Consequential claims need a probe through the real entry point (the button or function the athlete uses) and a negative control.
- Safe fixtures only: synthetic state in a fresh browser profile on `localhost`, as `tools/verify.cjs` builds it. Never touch the athlete's real backup files or real browser/phone storage, the NAS backup endpoint (`pf_nasCfg`), any Anthropic API key or AI call (`pf_anthropicKey`, `ANTHROPIC_KEY_LOCAL*.txt`), Open Food Facts or other network APIs, or the live GitHub Pages site. Never push, merge or deploy.
- Report P0/P1 (GitHub: P0/P1 only) with file:line, failing scenario, evidence, and skipped checks; mark merge blockers. List sibling occurrences of a bug pattern together.
- End with a 2–3 line plain-language summary for the owner: what breaks for them, and what to do.
- No style nits; no judgments of visuals or feel.
