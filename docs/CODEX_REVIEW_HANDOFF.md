# Review handoff: PR #13 (same-machine pairs, set freedom, auto clock, double progression)

**For:** an independent reviewer (Codex). Check every change on branch
`claude/repo-setup-8e0f32` and confirm it works.

**PR:** https://github.com/angelovdimitri920/fitness-tracker/pull/13. Base `main` @ `8e557f2`. Head `5d25033`.

**Status (Dec 6, 2026):** `npm test` gives 274 PASS, 0 failures, 0 browser errors. Rounds 1–13 are fixed (§9–§21). Line numbers in §3 are for `5d25033` and have shifted since, so search by name.

(Earlier handoffs for PR #4 and the rounds after it are in git history. This file is overwritten for each review.)

Please review in this order:
1. **Correctness.**
2. **Regressions** in existing features.
3. **Whether the training logic matches the evidence it cites.**

Before you judge the training logic, read:
- `CLAUDE.md` §2.
- `docs/TRAINING_AUDIT.md`, including the **December 6 addendum** and its later
  "double progression" subsection.

The app is a single file, `pf_workout_tracker.html`. Line numbers below are for `5d25033`.

---

## 1. How to run and verify

```sh
git diff --stat 8e557f2..5d25033     # 5 files, +434 / −67
npm ci
npm test                             # Playwright; uses msedge on Windows
CHROMIUM_PATH=/path/to/chromium npm test
node tools/serve.js 8753             # http://localhost:8753/pf_workout_tracker.html
```

- The test suite is `tools/verify.cjs`, viewed at 430 × 932.
- The app shows a load screen for about 2 s. Wait for it before reading `S`.
- Older tests pin `vDate` to a past date, so those sessions are not live. Tests that need live behaviour use `liveDay()` / `liveReset(split)`.

## 2. What the user asked for (acceptance criteria)

1. **Re-adjust recommended weights** from the athlete's backup (25 gym sessions, Oct 17 – Dec 5, mostly General focus). The athlete routinely logs 10 reps on 8-rep targets.
2. **Same-machine pairs always back to back, "no matter what":**
   - pec fly ↔ rear-delt fly (one machine);
   - hip adduction ↔ abduction.
   Whenever one is planned, the other must be too, right after it.
3. **Set counts:**
   - Any number of sets.
   - Warm-up sets can be removed.
   - Warm-up reps can be changed.
4. **Removing a set on one exercise must not change any other exercise.** The athlete saw this happening.
5. **Workout clock:** starting a set or cardio on *today's* workout starts it automatically.
6. **Completion %:** cardio counts toward it.
7. **Next session after completion:** does it add weight or reps, and does that still happen after a focus switch?
8. **Split switcher:** the option just picked is highlighted green, not yellow.
9. **Second message:**
   - Confirm that focus, reps and sets are correct when weight increases.
   - Check that 8–12 is right for General.
   - Show the range 8–12, not just the floor after an increase.
   - Research the best method for this.

## 3. Change inventory

### 3.1 Same-machine pairs (criterion 2)

| Piece | Line | What it does |
| --- | --- | --- |
| `SAME_MACHINE_PAIRS` | 6945 | Two pairs. Each has its `modes`, plus a `combined` single-entry machine name ("Rear Delt / Pec Fly Machine", "Hip Abductor / Adductor Machine"). The combined entry is expanded into both modes. |
| `machinePairOf`, `_libTarget`, `_pairModeExercise`, `_pairModeOk` | ~6950–6970 | Helpers. A partner gets a focus prescription (`prescriptionForFocus` + `_focusSetCount`) and `pair:true`. |
| `enforceMachinePairs(exs,k,intensity)` | 6971 | Runs on the fresh-plan path after `addedEx`, and on pinned templates too. Inserts any missing partner directly after its mate. |
| `ensurePairPartnersInSession(k,sess)` | 6994 | Runs on the stable (snapshot) path while the session is live, and after `doSwap` (9434). Appends the partner to `exList` / `exercises`, then splices it into `exOrder` right after its mate. |
| `computeAutoSupersets` | 7015 | `eligible()` excludes pair members, so a pair is never split into two supersets. |
| `buildGym` snapshot | — | Copies `pair`. |

### 3.2 Set freedom and no leaking edits (criteria 3–4)

| Piece | Line | What it does |
| --- | --- | --- |
| `USER_MIN_WORK_SETS=1`, `USER_MAX_WORK_SETS=10` | 6242 | Limits for edits. `MIN_WORK_SETS=3` is still the **prescription** floor. |
| `latestWorkSetAdjustment` | 6281 | Now returns 0. An edit no longer carries into later sessions; this was cause 1 of the leak. |
| Superset equalisation | in `computeAutoSupersets` / render | Pads only to *planned* counts (`_planned(i)`, using `workSetBase` when overridden). Skips any exercise that has `workSetOverride`. This was cause 2 of the leak: editing one half padded its partner. |
| `removeExtraSet` | 16540 | Floor is `USER_MIN_WORK_SETS`. Records `workSetBase` the first time a set is removed. |
| `addExtraSet` | 28395 | Cap is `USER_MAX_WORK_SETS`. Records `workSetBase`. |
| `updateSetType` | 16580 | Range is clamped to `[USER_MIN, USER_MAX]`. |
| Remove-set button | render, near 7470 | Shown only on `_lastOpenWork` (the last unlogged straight work set) and on non-work extras. |
| `exerciseWarmupPlan` | 16336 | Keeps rows that are `removed` or have `manualReps` through regeneration. |
| `activeWarmups` | 16365 | Used by `countExerciseWarmups`, the time estimate, `inheritedRamp` and the history save. |
| `updateWarmupReps`, `removeWarmup` | 8017, 8028 | New UI handlers. The reps input's aria-label is "Reps for warm-up N" (renamed so it doesn't clash with "Warm-up N weight"). |

### 3.3 Auto clock and completion (criteria 5–6)

| Piece | Line | What it does |
| --- | --- | --- |
| `autoStartWorkoutTimer(k)` | 18461 | Starts the clock quietly (`startWorkoutTimer(true)`, 18472). Conditions: the viewed day is today, the clock is inactive, `cMode` is gym or home, and the workout is not already saved. Hooked into `toggleSet` (on done), `toggleWarmup` (on done), `startCardioTimer` and `toggleCardioBlock` (on done). |
| `workoutCompletionCounts(k)` | 9541 | Counts sets, warm-ups and cardio from `_cardioBySlot`. Each block is worth `max(1, round(mins/5))` units, using minutes from `_cardioPlan`. Skipped blocks are excluded. Both `updateStats` computations use it. |

### 3.4 Progression (criteria 1, 7, 9)

**Functions:** `summarizeWorkSets` (3884), `repRangeApplies` (4607), `getProgression` (4611), `_getProgressionRaw` (4712).

- **Rep surplus.** On a ceiling hit, reps ≥ top + 2 are converted to load with Epley: `lastW*(1+got/30)/(1+top/30)`. The result is snapped down, then the normal step is taken. The total is capped at `snap(lastW*1.10,'down')`.
- **Focus switch with targets met** (and not mixed roles):
  - `_eqF = snap(e1/(1+(tr+FOCUS_RIR)/30),'down')`, then `_upF = nextProgressionWeight(_eqF)`.
  - If `_upF > _eqF`, the result is `_upF` with the `prog` badge.
  - Otherwise the result is `_eqF` with aim `_tr+1`.
  - If targets were missed, the old conservative re-derive still applies, capped at last time's load.
- **Double progression** (second message). This replaces "every increase resets to the floor, and the floor alone earns the next increase", which never used the range.
  - `getProgression` attaches `range:[floor,ceil]` from `exerciseProgressionRule`, for lifts where `repRangeApplies` is true. It is false for bodyweight, level gear, timed holds, assisted machines and strength-program lifts.
  - The card (7377 `repRange`) shows "W × 8–12 reps" and "Aim: N+ reps each set · 12 on all sets → add weight · 1–3 reps in reserve". The header shows `sets×8–12`.
  - Each open straight work set stores `repTop` (7474) beside `targetReps`, which is the aim. Both are copied into the history save (`setLogs`).
  - `summarizeWorkSets`: `topHit` means every completed work set has reps ≥ `repTop || targetReps || plannedReps || rule.ceil`. `ceilingHit` now requires `topHit`.
  - **Legacy rule:** sets without `repTop` (all history before this PR) keep their old single-target contract.
  - When `ceilingHit` is false and the session is complete at one weight: the weight is held and the aim is `clamp(minReps+1, floor, ceil)`. If any set has RPE ≥ 9.5, the aim is `clamp(minReps)`.
  - The overload toast, the saved summary (`ceilingHit`) and the next-session suggestion all use `summarizeWorkSets`, so they agree.

### 3.5 Switcher (criterion 8)

- **CSS:** `.split-opt.selected` is green (inset shadow). `.recommended` and `.split-rec-badge` are purple.
- **`markSplitOptSelected(opt)`** (30989) runs in the option's onclick, before `confirmSplitSwitch`.

### 3.6 Other

- `sw.js`: `CACHE_VERSION` raised from v29 to v30.
- `docs/TRAINING_AUDIT.md`: new December 6 addendum, plus its double-progression subsection with citations.
- `CLAUDE.md`: header and engine bullets updated.

## 4. Invariants that must still hold

- **Exercise list:** `sess.exList` / `getRenderedExList(k)` is the only source for index-keyed data.
  - Pair insertion appends to `exList` and `exercises` and reorders only `exOrder`. It must never shift existing indices; `S.swaps` and supersets are keyed by index.
- **Session access:** workout code reads the session through `GS(k)`, never `S.sessions[k].gym` directly.
- **De-duplication:** a movement appears only once a day, including when a pair partner is added.
  - Cardio is de-duplicated with `cardioTypeKey`.
- **Records and progression** use comparable completed straight work sets only. `spec:true` extras never count.
  - The automatic increase still needs ≥ 3 completed work sets, all on target.
- **Saved and past sessions keep their snapshot.** Pair enforcement and re-plans touch live sessions only.
- **Timers:** all are wall-clock based. The auto-start must not create a running clock on a saved, past or future day.
- **Suggested weights are loadable:** every one goes through `snapToLoadable`.

## 5. Please look hardest at

1. **Index safety of `ensurePairPartnersInSession`:**
   - after `doSwap`;
   - on a session with supersets, carried exercises, `addedEx` or skipped exercises;
   - after a live re-plan (`_replanSession`).
   Could a partner be added twice, or added to a saved session?
2. **Pair placement:**
   - **Template (pinned) plans:** when the template already contains the combined machine, does the plan show both modes or a duplicate?
   - **Home mode:** pairs should not appear there.
3. **Edits on supersets:**
   - **`workSetBase` / `workSetOverride`:** does any path still change a *different* exercise's set count? Check superset partners, re-plan, swap, the specialty-set toggle, and the Quick/Standard/Full switch.
   - **`USER_MIN_WORK_SETS = 1`:** does it interact with the "≥ 3 sets to progress" rule as intended? A 2-set session must not progress, and must not be treated as a miss that lowers anything.
4. **`autoStartWorkoutTimer`:**
   - Home tab, a backdated `vDate`, a saved workout re-opened, and midnight rollover.
   - `toggleCardioBlock` on undo must not start the clock.
5. **Completion %:**
   - Cardio units when `_cardioPlan` minutes are missing.
   - A Quick plan whose finisher was dropped (`finisherMin: 0`).
   - Skipped exercises.
6. **Double progression:**
   - **Mixed history:** some sets have `repTop`, some don't.
   - **Swaps:** a swap carrying logged work (`repRange` is null, so `repTop` is deleted on open sets).
   - **Equipment cap:** no heavier step, so +1 rep above the ceiling is held.
   - **Strength focus:** lead 3–5, supporting lifts 6–8.
   - **Focus switch:** after a switch, does the aim sit inside the new range?
   - **`editedReps`:** this used to drive the next target and no longer does in the new branch. Is that a regression for a deliberately lowered target?
   - **Cross-feature consistency:** are the progression notification and the history summary consistent with the card?
7. **Rep-surplus conversion:** can it ever suggest a load the athlete never earned? Check a single outlier set, `weightEdited`, and sets at different weights.

## 6. Judgement calls (flag if you disagree)

- **General stays 8–12.**
  - Schoenfeld 2021 and ACSM 2026 support moderate ranges for general training.
  - Plotkin 2022 found rep progression about as effective as load progression.
- **Double progression requires *every* set at the top.** This is the stricter variant; the looser one only needs the first set at the top.
- **Old history keeps its single-target contract.** As a result the athlete's next weights match what they were shown before (e.g. bench 160 × 8–12). Ranges take over from the next save.
- **Quick days with a machine pair may exceed 45 min** (the test cap is 52 when a pair is present). The user chose "no matter what".
- **The backup logs adduction and abduction alternately inside one exercise.** That history is *not* split, pending the user's answer on which weight belongs to which mode.

## 7. Known limitations / not covered by automated tests

- **Real device:** the auto-start clock, wake lock and notifications are verified only in a browser.
- **Real backup:** the athlete's backup was compared old vs new engine with a local script that is not in the repo. The tests use synthetic data.

## 8. Manual smoke test (about 10 min at 430 × 932)

1. **Pairs on Pull, Upper and Lower (General):**
   - Rear Delt is followed by Pec Deck.
   - Seated Hip Adduction is followed by Abduction.
   - Swap a lateral raise for the Pec Deck; the rear-delt mode follows it.
2. **Sets and warm-ups on bench:**
   - Remove a set; only bench changes.
   - Add sets up to 10.
   - Remove a warm-up, and edit a warm-up's reps.
3. **Clock and completion:**
   - Log the first set; the workout clock starts.
   - On a future day, it doesn't.
4. **Completion with cardio:** finish all lifting; completion stays below 100% until cardio is done.
5. **Double progression on bench:**
   - Seed one session of 150 × 10/10/10 with `repTop:12`.
   - The card shows "150 lbs × 8–12 reps · Aim 11+".
   - With 150 × 12/12/12, it shows 155 and Aim 8+.
6. **Switcher:** the picked option turns green.

## 9. Codex round 1 on `f197bfc`: fixed (don't re-report unless still broken)

| # | Fix | Test |
| --- | --- | --- |
| F1 | The focus-switch conversion uses `repeatableE1` (the weakest set at the working load). 25/12/12 now gives the same load as 12/12/12. | "Codex F1/F8" |
| F2 | `remapPlanMeta` carries supersets, order and notes by name when the fresh list changes. Links touching a pair are dropped. Set data on a combined card becomes a note on the first movement. `enforceMachinePairs` runs only for live plans. | "Codex F2–F5/F11" |
| F3 | `reconcilePairOrder` runs after partner insertion, on every live render and after a drag (the dragged card is the anchor). A swap to a combined listing becomes its first movement plus the partner. A combined card beside its own movements is dropped. A movement swapped out is not re-added. On undo, `dropSwapPartners` removes an unworked partner the swap added: it is popped if it is the last entry, otherwise marked skipped. | same |
| F4 | Mid-workout cardio is emitted at the start of the next card, and held while the previous and next cards form a pair. | same; DOM order checked over 4 splits × 3 focuses × 2 lengths |
| F5 | `doSwap` keeps an edited count as `workSetOverride`, with the slot's `workSetBase`. | same |
| F6 | `repRange` no longer excludes swaps. | "Codex F6/F7/F9/F10" |
| F7 | A session holding any `repTop` is judged against it on every set. | same |
| F8 | A session with fewer than three completed sets doesn't replace an earlier qualifying one (`getLastExSession(…, minSets)`), unless it shows a higher repeatable estimate. | "Codex F1/F8" |
| F9 | `getProgression` clamps a ranged aim to the floor, so the card and the prefilled reps agree. Lower typed reps are that day's log. The older "set edits stay…" test now expects 6, not 5, on Muscle 6–10. | "Codex F6/F7/F9/F10" |
| F10 | `earnedNextWeight` is shared by the suggestion, the toast and the saved summary. At the equipment cap the card says "heaviest setting · keep adding reps". | same |
| F11 | Completion uses a block's `duration` / `defaultDur` before the plan's minutes. | "Codex F2–F5/F11" |

The training-evidence wording now separates ACSM 2009's novice range from the app's choice; see `docs/TRAINING_AUDIT.md`.

**Judgement calls in this round** (flag if you disagree):
- **F9:** a lower typed rep count is treated as that day's log, not as a standing target.
- **F3:** a partner that can't be removed cleanly on undo is marked skipped rather than re-indexing the session.
- **F8:** a short session at a heavier repeatable estimate still wins over the older session.

## 10. Codex round 2 on `5dd4cfa`: fixed (don't re-report unless still broken)

All are covered by the test "Codex round 2: undo, combined swaps, short sessions, caps, summary, swap edits, drag".

| # | Fix |
| --- | --- |
| R2-1 | The `buildGym` snapshot copies `pairFor`, so `dropSwapPartners` still owns the partner after a render. The test undoes with logged work elsewhere and checks that a worked partner is kept. |
| R2-2 | `doSwap` refuses a combined listing when both of its movements are already in the workout. A swap that puts a pair movement into a linked slot clears that superset link. |
| R2-3 | A session with fewer than three sets no longer replaces the earlier qualifying session; the qualifying session's prescription, step included, is computed first (`_getProgressionRaw(…, _basis)`). The short session can only argue for holding a heavier load, never for a step or a lower load. |
| R2-4 | `earnedNextWeight` enforces the 10 % cap even when no loadable step fits inside it. |
| R2-5 | The save summary's `compPct` comes from `workoutCompletionCounts`, so cardio is included. |
| R2-6 | A swap gives the replacement the edited count itself (1–10), padded or trimmed, and keeps the slot's planned count as `workSetBase`. |
| R2-7 | `swapPrescription` clamps the generated reps and `targetReps` to the replacement's range. |
| R2-8 | The card says "heaviest setting" only when `hasHeavierSetting` finds no heavier loadable setting at all, not when the ordinary step has no room. |
| R2-9 | Drag reconciliation runs only for live sessions. |

**Product decision (athlete, Dec 6): swap both together.** On a live gym session:
- **Swap:** swapping one movement of a pair out also swaps its partner, via `pairPartnerReplacement`. It picks the same muscle, a different station and no pair member, ordered gym-first by tier.
- **Undo:** undoing either restores both (`swapLinked`).
- **Skip:** skipping or restoring one does the same to the other.
- **Partner already logged:** the swap is refused, and a logged partner is never skipped automatically.

Test: "a same-machine pair is swapped, undone and skipped together". `npm test` gives 263 PASS.

## 11. Codex round 3 on `b9b0c92`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 3: pair-swap state, linked undo, overlap, skipped partners, same movement, captions". The pair test now checks the replacement's movement, not its broad library group.

| # | Fix |
| --- | --- |
| R3-1 | **Swap state is cleared whenever the plan is replaced.** `clearSwapState` clears `swapOriginals`, `swapOriginalData`, `swapLinked` and `swapPairAdded`. It runs on a re-plan, an intensity change, a template being applied, and a return to the auto workout. |
| R3-2 | **A blocked undo changes neither card.** A linked undo checks both replacements for logged work first. If either has any, both cards stay as they are and a toast explains why. |
| R3-3 | **Overlapping pair swaps are refused.** A slot inside an undoable pair swap (`_inPairSwap`) only accepts plain swaps. Any swap that would add or remove a pair movement there is refused with "Reset the earlier machine swap first". The same refusal applies when the partner's slot is in a pending pair swap. |
| R3-4 | **A skipped partner still counts.** Logged work on the partner blocks the swap even when that card is skipped. A skipped partner with no logged work is swapped along with its pair. |
| R3-5 | **Replacements train the same movement.** `pairPartnerReplacement` matches each movement's own job through `PAIR_MOVEMENT_MATCH`: chest fly (not rear or reverse), rear-delt, hip adductor, hip abductor. Equipment preference only orders the matches. When nothing matches, the swap is refused ("No other … exercise is available. Skip both instead."). Every pair movement's automatic pick is checked against its own pattern. |
| R3-6 | **The weight caption matches the equipment and the progression rule.** `hasHeavierSetting` finds the equipment's real next setting by rounding up. `loadProgressCaption` gives one of four captions: "12 on all sets → add weight" when a normal step exists; "14 on all sets → add weight (bigger step)" when only a rep surplus can earn the next setting within +10 %; "next setting (X) is over a 10% jump · keep adding reps"; or "heaviest setting · keep adding reps" at the true cap. |

`npm test`: 264 PASS, 0 failures, 0 browser errors.

## 12. Codex round 4 on `f36a8ec`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 4: reserved swap originals, appended partners, movement names, earned-load caption".

| # | Fix |
| --- | --- |
| R4-1 | **A pending swap's originals are reserved.** `reservedSwapNames` lists the exercises an undo would bring back. The library add, a swap into another slot, and "repeat last session" all refuse those names, and the pair partner of one. As a last guard, `undoSwap` refuses when restoring would duplicate a card that already exists. |
| R4-2 | **A logged appended partner keeps the swap.** The undo preflight also checks every partner the swap appended (`swapPairAdded`). If any has logged work, nothing changes and a toast explains why. |
| R4-3 | **Substitutes are matched by name only.** `isPairSubstitute(mode, name)` tests the exercise name, never its muscle text. Each movement has an exclude list (row, press, squat, lunge, deadlift; reverse or rear for chest fly; the opposite hip movement). Seal rows, push presses and sumo or box squats are rejected. |
| R4-4 | **The caption asks the progression rule.** `repsToEarnLoad` runs `earnedNextWeight` on every set at the top of the range and above. The caption names the first count that earns more load. On a 10-lb stack at 100 lb, that is 17, not 14. With RPE tracking on, it also names the easier count earned when every set is RPE 7 or below. |

`npm test`: 265 PASS, 0 failures, 0 browser errors.

## 13. Codex round 5 on `b62d19c`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 5: reserved partner picks, combined listings, chest-fly names, short-set caption".

| # | Fix |
| --- | --- |
| R5-1 | **The automatic partner pick skips reserved names.** `doSwap` passes `reservedSwapNames` to `pairPartnerReplacement` as used names. If nothing else qualifies, the swap is refused and both machine cards stay. |
| R5-2 | **A combined listing reserves both modes.** `_reservedFor` treats a combined listing as both of its modes, so the library add, swaps and Repeat Last Session refuse it while either mode is pending. The undo clash check also treats a combined card already in the session as holding both modes. |
| R5-3 | **W, T, Y and I flies are not chest flies.** The chest-fly exclude list now rejects `TRX W-Fly`, `TRX T-Fly` and the like (upper-back work). |
| R5-4 | **Bench Press Angle is accepted.** The press and row exclusion (`notBase`) is tested on the name with its parentheses removed, so `Cable Pec Fly (Bench Press Angle)` qualifies and presses are still rejected. |
| R5-5 | **No load promise below three work sets.** `loadProgressCaption` takes the card's work-set count. Below `MIN_WORK_SETS` it says "weight goes up only with 3+ work sets" and the rep aim stays. |

`npm test`: 266 PASS, 0 failures, 0 browser errors.

## 14. Codex round 6 on `9caf8c6`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 6: combined listing add, manual supersets on pairs, coarse-stack aim".

| # | Fix |
| --- | --- |
| R6-1 | **The combined listing is added as its movements.** In a gym workout, `addExerciseToToday` turns "Rear Delt / Pec Fly Machine" into whichever mode is missing, and `ensurePairPartnersInSession` adds its partner beside it. If both modes are already there, it says the machine is already in the workout and changes nothing. |
| R6-2 | **Manual supersets leave pairs alone.** As with automatic supersets, pair members are not offered in the manual link sheet, and `linkSuperset` refuses them. A pair card's own sheet explains that the pair runs back to back. |
| R6-3 | **The aim climbs on a coarse stack.** Once the top of the range is reached and no ordinary step fits, `getProgression` keeps adding one rep at the same load until it reaches `repsToEarnLoad`. On a 10-lb stack at 100 lb: 3×12 → aim 13, 3×16 → aim 17, 3×17 → 110 lb. |

`npm test`: 267 PASS, 0 failures, 0 browser errors.

## 15. Codex round 7 on `83e4b81`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 7: template links on pairs, combined Repeat Last, add beside a swap, above-range aims".

| # | Fix |
| --- | --- |
| R7-1 | **Pair links are dropped on every live render.** `dropPairSupersets` removes any superset link that touches a same-machine movement, from a template or older data. Other links and set data are kept, and `reconcilePairOrder` then rejoins the pair. It runs in `buildGym` and in `ensurePairPartnersInSession`. |
| R7-2 | **Repeat Last reuses the pair for a combined entry.** An old combined-machine log only adds a movement that is missing, whose partner then joins it. It never adds a combined card, and it prefills neither movement, because the log doesn't say which one used the load. |
| R7-3 | **An add always shows.** If the rebuilt workout still lacks the added exercise (its list was kept as-is, for example by a pending swap), `addExerciseToToday` appends it directly. The pair partner follows, and the unrelated swap stays. |
| R7-4 | **Above-range aims use the weakest set.** The coarse-stack rep step is the weakest completed set plus one. A hard (RPE 9.5+) or missed session above the range is capped at `repsToEarnLoad`, not the range top: 13/12/15 gives 13, 14s at RPE 9.5 hold at 14, and 13/13/14 against a 14 aim gives 14. |

`npm test`: 268 PASS, 0 failures, 0 browser errors.

## 16. Codex round 8 on `d1268aa`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 8: legacy combined card on Repeat Last, hard session at the heaviest setting".

| # | Fix |
| --- | --- |
| R8-1 | **A legacy combined card keeps its place.** When today's started workout already holds the combined card, Repeat Last treats it like any other exercise: its logged sets stay, open rows get the old entry, and no mode cards are added. Mode cards are only added when no combined card is present. |
| R8-2 | **Hard sessions at the heaviest setting hold their reps.** In the in-range branch, the aim cap includes the completed reps when no heavier setting exists. At 180 lb max, 3×14 with RPE 9.5 holds 180 × 14, the same as without RPE. |

`npm test`: 269 PASS, 0 failures, 0 browser errors.

## 17. Codex round 9 on `75f6c79`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 9: library beside a legacy combined card, early finish at the heaviest setting".

| # | Fix |
| --- | --- |
| R9-1 | **A legacy combined card occupies its station.** The library marks both modes as already in the workout while a combined card is present, and the combined listing while both modes are present. `addExerciseToToday` refuses a mode beside a combined card and leaves the card and its log alone. |
| R9-2 | **An early finish keeps above-range reps.** The fallback for an incomplete session caps the aim at the earning count on a coarse stack, or at the completed reps at the heaviest setting, instead of the range top. At 180 lb max, three of four sets at 14 hold 180 × 14, with or without RPE 9.5. |

`npm test`: 270 PASS, 0 failures, 0 browser errors.

## 18. Codex round 10 on `e9942c9`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 10: swaps beside a legacy combined card, early finish below an over-10% step".

| # | Fix |
| --- | --- |
| R10-1 | **A legacy combined card holds its station for swaps too.** `openSwap` leaves out both modes while a combined card sits on another slot. `doSwap` refuses a mode, or the combined listing, there. The legacy card's log and the original card are untouched. |
| R10-2 | **"Can't earn the next setting" is treated like the heaviest setting.** `_coarseCap` (`repsToEarnLoad`) is 0 both at the top of the stack and when the next setting is over the +10 % cap. In either case the in-range and early-finish branches hold the completed reps instead of the range top. At 50 lb on a 10-lb stack, three of four sets at 14, or a hard full session at 14, both hold 50 × 14. |

`npm test`: 271 PASS, 0 failures, 0 browser errors.

## 19. Codex round 11 on `5d59c3a`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 11: combined original pending reset, reps climb when no weight step fits".

| # | Fix |
| --- | --- |
| R11-1 | **A combined card waiting for reset holds both modes.** `_reservedFor` blocks either mode while a combined original is pending, so Add Exercise, swaps and Repeat Last can't add one. The undo clash check now treats a combined card and its modes as the same machine in both directions: when older data already holds a mode, reset is refused and the cards stay as they are. |
| R11-2 | **Reps keep climbing when no weight step fits.** After a complete session that met the aim without high effort, the aim rises one rep past the weakest set, at the same load, whenever no heavier setting can be earned. That covers the top of the stack and a next setting over the +10 % cap. The ceiling is 8 past the range top (20 for General). Hard and unfinished sessions still hold (R8-2, R9-2, R10-2). This changes the old "equipment cap holds earned reps" test from 12 to 13, and it still never promises a phantom load step. |

`npm test`: 272 PASS, 0 failures, 0 browser errors.

## 20. Codex round 12 on `1e4dac4`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 12: Repeat Last beside a live combined card, caption at the rep ceiling".

| # | Fix |
| --- | --- |
| R12-1 | **Repeat Last respects a live combined card.** Separate-mode history entries are skipped while a combined card of that machine is in the workout. This matches Add Exercise and Swap, and the combined card keeps its log. |
| R12-2 | **The caption knows the rep ceiling.** `REP_AIM_OVER_TOP` (8) is shared by `getProgression` and `loadProgressCaption`, which now receives the card's aim. At the ceiling, the "heaviest setting" and "over a 10% jump" captions say "automatic progression holds at N reps" instead of "keep adding reps". |

`npm test`: 273 PASS, 0 failures, 0 browser errors.

## 21. Codex round 13 on `523a43c`: fixed (don't re-report unless still broken)

All fixes below are covered by the test "Codex round 13: Repeat Last keeps edited set counts, re-plan keeps a logged combined card".

| # | Fix |
| --- | --- |
| R13-1 | **Repeat Last keeps an edited set count.** With `workSetOverride` set, only that many work rows are filled from history and none are added. Completed rows stay untouched. |
| R13-2 | **A re-plan keeps a logged legacy combined card.** On a live re-plan (length, focus, split or gym change), a combined card with logged work stays in the new plan as a normal (not carried) card, in place of its two modes. A mode is only kept if it was already worked. The card's logged sets are preserved, and its open rows follow the new prescription. |

`npm test`: 274 PASS, 0 failures, 0 browser errors.
