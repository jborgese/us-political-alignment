# Backup rater: re-rating API-rated scales through Claude Code

**Status:** Approved
**Owner:** Jared Borgese
**Last updated:** 2026-12-12
**Related:** [Phase 6 placement spec](2026-11-phase-6-placement.md) (`place`); [record pipeline spec](2026-11-record-pipeline.md) §4.3.7 (backup labeler); README sections "Testing a backup rater" and "Placing records on a finished scale"

---

## 1. Overview / business context

### 1.1 Problem statement

Rating a category's scale (`rate`) and its stability test (`stability`) go only through the Anthropic batch API. When API credit runs out, a change to a published category cannot be re-rated, and because a published category cannot merge with superseded answers, the change waits.

The first case is the 8 welfare-health packets `picks` changed on 11 December 2026: 728 comparisons for `rate` and 1,408 for `stability`, with no API credit.

Claude Code on a Claude plan already stands in for the API in two places, each behind a check against the API's answers: `place-backup` (behind `rater-check close`) and `label-backup` (behind `label-check`). Adversarial reviews on 12 December 2026 found that extending this to `rate` and `stability` needs more than a new command:

- **The rater check would grade Claude Code against itself.** `checkRater` and `closeCheckHolds` take every current comparison as the reference (`src/raterCheck.ts`). Once Claude Code's answers are in `comparisons.jsonl`, a later check compares Claude Code with Claude Code and holds by construction, which would also unlock `place-backup`. The label check already filters to API answers (`isApiDraw`).
- **The close check cannot run on an unfinished scale.** It fits the scale to find close pairs, and on the changed branch it throws "Rating is not finished: 728 comparisons remain".
- **The 100-pair check cannot see the change.** It samples only pairs the API answered in both orders, so on the changed branch none of its 200 orders involve a changed record. In simulation it passed a rater that flips a coin on every pair within 5 points 92.5% of the time; the full close check passed it 0% of the time.
- **Checks are not tied to the rater.** Saved answers record no Claude Code version, config folder or served model. The close check ran on Claude Code 2.1.337 on 6 December 2026; 2.1.341 is installed now, and the old answers still count. `CLAUDE_CONFIG_DIR` is not required, and `.env` names a different folder from the README's. Only `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from the environment.
- **Nothing shows which route answered.** The report's "Rater model" line and the site footer read the model of the first comparison, and other pages average a category's scores with no note at all.
- **An unfinished stability test publishes silently.** A record whose reworded versions are not all rated is neither held back nor given a range (`wordingReasons`, `src/stability.ts`), and the site build does not check.

### 1.2 Business / customer outcome

- A small change to an API-rated, published category can be re-rated, stability included, on the Claude plan, and published, without API credit.
- Before the backup rates, it is checked against the API's own answers on the unchanged part of the same scale. After it rates, its answers on the changed records must be as consistent across orders as the API's at the same distances. Neither check compares its new answers with the API's on the changed records, because the API has not seen the new text.
- A reader can see wherever a score rests partly on the backup.

### 1.3 Dependencies & assumptions

- The four published categories (welfare-health, economics, immigration, environment) were rated entirely through the API, all by `claude-opus-5-5`.
- Since the method settled on 26 November 2026, scales have changed rarely and in small pieces: one record each in immigration and environment on 29 November, welfare-health's expansion on 2 December, and the 8 packets on 11 December. The vote listener has never changed a scale.
- The wording tests of economics, immigration and environment have been stale since their scales were re-rated on 26 November: 1,150 stability comparisons each, so their pages show no wording results. This design leaves them for the API (§4.3.4).
- **Assumption, confirmed in Ticket 1:** Claude Code's `--output-format json` result reports, per model, the tokens it used (`modelUsage`). It reports the model Claude Code asked for, not one the server confirms, so the backup cannot detect a model swapped behind the same name; neither can the API route, whose answers record only the requested name. If `modelUsage` is missing, Ticket 1 stops for Jared's decision.

### 1.4 Tenets / constraints

- **Blinding:** `src/comparisons.ts` stays the only place that builds what the rater is sent. The backup sends the same system prompt and messages as `rate`.
- **The API is the reference.** No check ever uses a Claude Code answer as the answer Claude Code is measured against.
- **One scale, one model:** `RATER_MODEL` must match the model that rated the category, and must account for every Claude Code answer's output.
- **Gated twice:** the commands refuse before rating, and `report` and `site` refuse to publish backup answers that did not pass.
- **Ask first:** every command that uses the plan asks Jared before it runs.
- **Privacy:** run files are committed to a public repo. They identify the config folder only by a random id, never by its path, which can contain an account name.
- **Published categories:** a branch that changes a published category is re-rated, stability included, before it merges.

---

## 2. Goals

- `rate-backup <id> [limit]` and `stability-backup <id> [limit]`: what `rate` and `stability` do, through Claude Code, one comparison at a time, each answer saved as it arrives and marked `"via": "claude-code"`, resuming after a stop.
- A gate before any backup rating (`rate-backup`, `stability-backup`, `place-backup`): a close check against the API's answers on the part of the scale the API rated, under the current Claude Code, plus limits on how much the backup may rate.
- A check after the run on the backup's answers about the changed records.
- A publication rule in `report` and `site` that refuses backup answers that did not pass.
- A fingerprint on every Claude Code answer, so a check counts only for the Claude Code and config folder that took it.
- A Claude Code caller that refuses to run without its own config folder, passes it only the environment it needs, and stops when its context grows.
- The route disclosed wherever a score rests partly on the backup.

## 3. Out of scope

- **Rating a new or unpublished category, a category with fewer than 100 close pairs to check on, or a change that leaves the backup rating more than a third of a scale.** These wait for the API. Today that includes every change to economics, immigration and environment, and a new House event, which changes every House record.
- **The stale wording tests of economics, immigration and environment.** They involve no changed record, so they wait for the API.
- **A second rater** (logged for later, Jared, 12 December 2026): Claude Code rating whole categories on its own, as an instrument with its own measured lines, a pinned version, and its route shown on the site. It would need no API check, but any Claude Code update or a return to the API would mean re-rating the whole category (about 2,450 comparisons plus about 4,800 for stability on welfare-health), and the left-right placement averages scores across categories that would then come from different instruments. See Appendix A.
- **Re-asking the backup's answers through the API** once it is available again. The saved route and fingerprint make this possible later.
- **A lock against two runs writing the same file at once.** Runs are started by hand, one at a time.

---

## 4. Proposed solution

### 4.1 Summary

Claude Code may fill in a scale the API rated, as long as it still agrees with the API where the API's answers are. The part of the scale the API rated in full, the **API core**, is the reference: a close check on the core's pairs, taken under the current Claude Code, must hold before any backup rating. The backup may rate at most a third of a scale, only once per record between API runs, and in the stability test only what the change touched. After it rates, its answers on the changed records must be as consistent across orders as the API's, or the category cannot publish.

### 4.2 Diagram

```mermaid
flowchart LR
  change[Published category changes] --> core[API core: records whose pairs all have current API answers]
  core --> limits{Backup share ≤ 1/3, and no record backup-rated twice?}
  limits -- no --> wait[Wait for the API]
  limits -- yes --> check[rater-check close on the core, current Claude Code]
  check -- fails --> wait
  check -- holds --> run[rate-backup, then stability-backup on what the change touched]
  run --> after{After-run check on the changed records' pairs}
  after -- fails --> wait
  after -- holds --> publish[report and site publish, with the backup's share shown]
```

### 4.3 Component designs

#### 4.3.1 Claude Code caller

**Responsibility:** every call to Claude Code, for rating and labeling (`src/rater.ts`).

- **Config folder:** refuses to start unless `CLAUDE_CONFIG_DIR` is set and its real path, after expanding a leading `~` that `--env-file` leaves alone, is not that of `~/.claude`. One folder holds one login, so the folder stands in for the account, which Claude Code does not report reliably (README, "Testing a backup rater").
- **Folder id:** the first run writes a random id to a file named `rater-id` in the config folder, and every answer records that id. It tells folders apart without revealing their paths.
- **Environment:** passes only `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` and `CLAUDE_CONFIG_DIR`, with `DISABLE_AUTOUPDATER=1`. Anything else Claude Code turns out to need is added by name in Ticket 1.
- **Binary and version:**
  - The backup runs its own pinned copy of Claude Code when `RATER_CLAUDE` in `.env` names one (Jared, 12 December 2026). A check then stays valid through the Claude Code updates the rest of the machine takes, until Jared changes the copy on purpose. Without it, `claude` on the `PATH` is used and every update needs a fresh check.
  - The README says how to keep the copy outside Claude Code's own versions folder, which Claude Code prunes, and that a very old copy may stop working.
  - Either way, the binary is resolved to its real path once at the start of a run and called by that path for the whole run. Its `--version` is read before every call, since an install can be updated in place.
- **Served model:** reads `modelUsage` from each call's result.
  - `RATER_MODEL`, or a dated name that starts with it followed by `-` and digits, must have output tokens. Any other model with output tokens stops the run, unsaved. Models with no output tokens are recorded and allowed.
  - A result without `modelUsage` stops the run.
- **Context:** stops the run when a call's input tokens, less `estimateInputTokens` for its request, exceed the mean of the same figure in the counted check answers by more than 25%. A change in what the config folder adds to every call, such as a `CLAUDE.md`, a plugin or a new built-in context, shows up there.
- **Fingerprint**, recorded on every Claude Code answer in every run file (comparisons, stability, placements, rater check, label draws, label check):
  - `claudeCodeVersion`: the version read before the call
  - `configFolder`: the folder id
  - `servedModels`: the models `modelUsage` reported, with their output tokens
  - The version and folder id are what a check answer must match to count.
- **Also recorded** on every Claude Code answer: `inputTokens` and `thinkingTokens`. The caller computes both today, but the rating path returns only `inputTokens` and `askEach` drops it.
- Answers saved before this change have no fingerprint. They stay in their files and still count as answers, but no gate counts them.

#### 4.3.2 API core

**Responsibility:** the part of a scale the API rated in full, and the reference for every check (`src/raterCheck.ts`).

- A comparison is an **API answer** when it is current and has no `via`.
- **The core:** start with every rated record (anchors and packets). While any two records in the set lack a current API answer in either order, drop the packet missing the most such pairs, the lower id first on a tie. An anchor is never dropped: if an anchor lacks an API answer with another anchor, or would have to be dropped, there is no core.
- The core must contain every anchor, and the anchors must come out in order when the core is fitted on its API answers alone. Otherwise there is no core, and every backup refuses. A changed anchor or a changed question leaves no core.
- On a scale the API rated in full, the core is the whole scale. On the changed welfare-health branch it is 42 of 50 records.
- **Close pairs:** the core is fitted on its API answers alone and put on the anchored 0–100 scale. Its pairs less than 10 points apart are close.
- **At least 100 close pairs** (Jared, 12 December 2026): a core with fewer has too few to check Claude Code on, and every backup refuses on that category. Welfare-health's core on the changed branch has 157, and its full scale 229. The 26-record categories have 45 to 57 on their full scales, so economics, immigration and environment wait for the API, for re-rating and for `place-backup` alike, until their scales grow.
- Leaving changed records out moves the core's scores a little (by 4.0 points on average and 8.1 at most on welfare-health), so which pairs count as close is approximate. This does not affect the line, which follows the API's own answers on the same pairs.

#### 4.3.3 The check and the gate

**Responsibility:** whether Claude Code may rate for a category now.

- Every `rater-check` mode compares with API answers only, and samples only orders the API answered. The default 100-pair mode stays as a broad look and is not a gate.
- `rater-check <id> close` asks Claude Code both orders of every close pair of the core.
- **Lines, unchanged:** the backup holds when both how often its answers match the API's, and how often it chooses the same record in both orders itself, come within 5 points of how often the API chose the same record in both orders on the same pairs.
- An answer counts when its two records are unchanged, its Claude Code version and folder id equal the current ones, and it is the latest answer for its order. A check under another Claude Code or another config folder is asked again.
- **The rating gate**, shared by `rate-backup`, `stability-backup` and `place-backup`:
  1. The category is published in `site/categories.json`.
  2. A core exists, with at least 100 close pairs.
  3. The close check holds on the current core under the current Claude Code and folder.
- **Limits on `rate-backup`:**
  - After the whole remaining change is rated, whatever `[limit]` is, the backup's answers would make up at most one third of the scale's current comparisons, counting backup answers from earlier runs too. On the changed welfare-health branch that is 728 of 2,450 (29.7%); on welfare-health's 50 records it allows up to 9 changed records.
  - A record whose answers before this change came through the backup is not rated through it again: it waits for the API. Its superseded answers say which route first rated its last version.
- `place-backup`, on a scale the API rated in full, checks the same 229 close pairs as today. After a backup re-rate, it checks the core's.
- `label-backup` keeps its own gate, `label-check`, and counts only label-check answers under the current Claude Code and folder.
- **Simulation method**, for Ticket 2 to run on each published category's core and record in the README:
  - Each answer is a separate draw on its pair, as in the README's simulation of 5 December 2026.
  - **A rater as good as the API:** on each pair it chooses the API-preferred record with probability p, where p² + (1 − p)² equals the share of pairs on which the API chose the same record in both orders, among core pairs that far apart, in 2-point bins. Where that share is below 0.5, p is 0.5.
  - **A coin flip within 5 points:** p = 0.5 on every pair less than 5 points apart.
  - **Twice as many toss-ups:** p = 0.5 on the closest pairs until the share of pairs at 0.5 is twice the share the API split across orders.
  - **Mid-scale 10 points higher:** records scoring 40 to 70 get 10 points added, and each pair's p comes from the Bradley-Terry odds of the shifted scores.
  - 3,000 trials each. The script runs once and is not committed; its method and results go in the README, as the 5 December simulation's did.
- **Strength, by that method** (one reviewer's run, 12 December 2026, to be repeated in Ticket 2). The 26-record rows used the closest 100 pairs, reaching about 17 to 18 points apart; they show why those categories are refused.

  | Core | Pairs checked | Passes a rater as good as the API | Passes a coin flip within 5 points | Passes twice the toss-ups |
  |---|---|---|---|---|
  | Welfare-health (changed branch) | 157 | 100% | 0% | 97.9% |
  | Economics | 100 | 99.4% | 31.8% | 90.9% |
  | Immigration | 100 | 99.4% | 46.1% | 92.1% |
  | Environment | 100 | 99.6% | 18.0% | 93.0% |

  - On welfare-health the check catches a gross failure on close pairs, but not a modestly noisier rater. Jared weighs that when he approves each run.
  - An earlier reviewer's method gave 68% for twice the toss-ups on welfare-health; the method above is the one to use.

#### 4.3.4 `rate-backup` and `stability-backup`

**Responsibility:** fill a category's unrated pairs, or its stability test, through Claude Code.

- They run the same loop as `rate` and `stability` (`rateRun`), with the Claude Code rater passed in, as `place-backup` does.
- They refuse until the gate holds, and say which part failed: not published, no core, the check, the share, or a record rated through the backup before.
- A pending API batch is collected first, as `place-backup` does, and the gate is evaluated after that.
- **`stability-backup` rates only what the change touched:**
  - stability matchups that involve a record outside the core, either as the reworded record or as the record it is compared with
  - the second orders of any reworded version that has a backup answer
  - On the changed welfare-health branch, all 1,408 first orders qualify: 784 for the 16 versions of the 8 changed records, and 624 for other records' versions against them. Second orders add an unknown number.
  - Every other unrated stability matchup waits for the API, and the command lists how many.
- `stability-backup` refuses until the scale is fully rated, as `stability` does.
- Each answer goes to `comparisons.jsonl` or `stability.jsonl` as it arrives. A run stopped by a usage limit or by hand picks up where it left off.

#### 4.3.5 After-run check

**Responsibility:** the backup's own answers on the changed records, which the close check never sees.

- **Changed pairs:** pairs with a record outside the core, once both orders have current answers.
- **Line:** the backup's agreement across orders on the changed pairs must be at least the API's expected agreement less 5 points. The expected figure is the mean, over the changed pairs, of the API's agreement across orders on core pairs in the same 2-point distance bin on the full refit.
- **Reported, not gating:**
  - the backup's first-listed share on the changed pairs, against the API's
  - how often the backup's answers on the changed pairs choose the same record as the superseded API answers on the old versions of the same records, by distance
  - each changed record's move from its score before the change: the scale refitted with each changed pair answered as the API last answered it on the record's old version, with the other record as it is now. Answers from before an earlier change, such as an older set of anchors, are left out.
- `report` shows the line, its result, and the reported figures.

#### 4.3.6 Publication rule

**Responsibility:** making sure only backup answers that passed reach the site.

- `report` and `site` refuse a published category when:
  - a current backup answer in its scale or stability test has no fingerprint
  - it has backup answers and its stability test has unrated matchups
  - the after-run check fails
- Refusing fails the site build, as an unfinished published category already does, so nothing changes on the public site until it is fixed.

#### 4.3.7 Disclosure

**Responsibility:** showing wherever a score rests partly on the backup.

- **Site data:** each category carries its backup counts: scale comparisons, stability comparisons and placement comparisons through Claude Code, out of their totals.
- **Category page:** when any count is above zero, the footer that names the rater adds them, such as "rated by claude-opus-5-5 · 728 of 2,450 comparisons through Claude Code".
- **Elsewhere:** a small mark with a hover note wherever a partly backup-rated category's scores are used. That covers the left-right figure on other categories' pages, the category's column on the overview, and the chamber diagrams once they are published. The mark follows the site's existing icon style.
- **`report.md`:** the counts, the Claude Code versions behind them, the check and after-run results, and the backup's mean input tokens per answer with the context overhead the caller measured.
- Nothing changes on a category with no backup answers.

**Callouts:**
- Jared chose a stand-in over a second rater on 12 December 2026 (Appendix A).
- The 6 December close check under Claude Code 2.1.337 stops counting: the first backup run needs a fresh close check, about 314 answers on welfare-health's core (about 1.1 million input tokens), and the next `label-backup` needs a fresh `label-check` (about 660,000).
- On the old versions of the 8 changed welfare-health records, Claude Code matched the API on 161 of 166 check answers. Refitting the scale with its answers in place of the API's on every close pair moved records 0.8 points on average and 3.0 at most.
- `chore/welfare-picks` also has 220 stale placement comparisons, including the exact copies of s05, s13 and s19. They wait for the placement run that follows.

**Open questions:**
- None.

---

## 5. Implementation plan

### Ticket 1 — Harden the Claude Code caller and fingerprint its answers

**User Story:**
As the owner of the scales, I need every Claude Code answer to say which Claude Code, config folder and model gave it, so that a check counts only for the rater that took it.

**Acceptance Criteria (checkbox-ready):**
- [ ] The caller refuses without `CLAUDE_CONFIG_DIR`, or when its real path is that of `~/.claude`, and writes and reads the folder id.
- [ ] The caller passes only the listed environment, with `DISABLE_AUTOUPDATER=1`, calls `RATER_CLAUDE` when set and `claude` otherwise, resolved at the start of the run, and reads its version before every call.
- [ ] The served-model rule as in §4.3.1.
- [ ] Every run file accepts the fingerprint and the token counts; existing lines read as before.
- [ ] Every Claude Code answer from rating, placing, checking and labeling saves the fingerprint and token counts.
- [ ] Tests: each refusal, including a symlink to `~/.claude`; the environment passed; the fingerprint on each kind of answer; the folder id, never the path, saved; another model with output tokens stops the run; a helper model with none is allowed; a dated `RATER_MODEL` name is accepted; a result without `modelUsage` stops the run.
- [ ] README: the required config folder, the folder id, what the fingerprint records, and how to keep a pinned copy for `RATER_CLAUDE`. `.env.example` gains `CLAUDE_CONFIG_DIR` with the README's example folder, `~/.claude-rater`, and an empty `RATER_CLAUDE`; what `.env` names is Jared's to set.

**Rollout:**
**Test plan:** unit tests with Claude Code mocked; with Jared's OK, one real call that confirms `modelUsage` and the environment before the ticket closes.
**Legacy / migration handling:** old answers keep loading; they carry no fingerprint and no gate counts them.

**Definition of done:** a real call saves a fingerprint with the served models.
**Rollback / feature flag:** revert the commit.

### Ticket 2 — API core, the check and the rating gate

**User Story:**
As the owner of the scales, I need Claude Code checked only against the API's answers, on the part of the scale the API rated, so that its own answers can never vouch for it.

**Acceptance Criteria (checkbox-ready):**
- [ ] The API core and its close pairs as in §4.3.2, computable while the scale is unfinished.
- [ ] Every `rater-check` mode compares with API answers only; `close` asks the core's close pairs; answers count only under the current Claude Code and folder, latest per order.
- [ ] The rating gate as in §4.3.3, used by `place-backup`; `label-backup` counts only current label-check answers.
- [ ] The caller's context limit as in §4.3.1, from the counted check answers.
- [ ] Tests: a scale with backup answers is checked against API answers only, in every mode; the core on a scale with changed records; an anchor never dropped; a changed anchor or question gives no core; a core with fewer than 100 close pairs is refused; an answer under another version or folder is asked again; a pair answered by the API in one order and the backup in the other is not in the core; an unpublished category is refused.
- [ ] The simulation of §4.3.3 on each published category's core, recorded in the README.

**Rollout:**
**Test plan:** unit tests; on the changed welfare-health branch the core is 42 records with 157 close pairs.
**Legacy / migration handling:** the 6 December check answers stop counting; `place-backup` needs a fresh close check.

**Definition of done:** `place-backup` and `rater-check` pass their tests against API answers only.
**Rollback / feature flag:** revert the commit.

### Ticket 3 — `rate-backup` and `stability-backup`

**User Story:**
As the owner of the scales, I need to re-rate a small change to a published category without API credit, so that it can be published.

**Acceptance Criteria (checkbox-ready):**
- [ ] Both commands as in §4.3.4, behind the gate, with `rate-backup`'s limits and `stability-backup`'s scope.
- [ ] Tests: each refusal and its message; the share counts earlier backup answers and the whole remaining change under `[limit]`; the share at exactly one third; a record rated through the backup before is refused; a pending batch is collected before the gate; the stability scope, including second orders and a rewording edit that touches unchanged records; resuming after a stop.
- [ ] README: the commands beside "Testing a backup rater". AGENTS.md: the commands, and that they ask first.

**Rollout:**
**Test plan:** unit tests with Claude Code mocked.
**Legacy / migration handling:** none.

**Definition of done:** the commands refuse and run as described.
**Rollback / feature flag:** revert the commit.

### Ticket 4 — After-run check, publication rule and disclosure

**User Story:**
As a reader of the site, I need only backup answers that passed to reach the site, and to see where a score rests partly on the backup, so that I can weigh it.

**Acceptance Criteria (checkbox-ready):**
- [ ] The after-run check as in §4.3.5, in `report`.
- [ ] The publication rule as in §4.3.6, in `report` and `site`.
- [ ] The disclosure as in §4.3.7, in the site data, the category footer, the left-right figure, the overview and the chamber diagrams, and in `report.md`.
- [ ] Tests: a run with no backup answers reads and renders as today; each refusal; the after-run line on made-up answers; a mixed category's counts and marks on its own page, on another category's left-right figure and on the overview.

**Rollout:**
**Test plan:** unit tests on made-up runs.
**Legacy / migration handling:** none; the four published categories have no backup answers.

**Definition of done:** `npm run site` on the main branch builds as before.
**Rollback / feature flag:** revert the commit.

### Ticket 5 — Re-rate welfare-health's 8 changed packets

**User Story:**
As the owner of welfare-health, I need the 8 packets `picks` changed re-rated, so that the branch can merge and placement can follow.

**Acceptance Criteria (checkbox-ready):**
- [ ] After Jared approves: `rater-check welfare-health close` on the core (about 314 answers), then `rate-backup` (728) and `stability-backup` (1,408 and any second orders), on `chore/welfare-picks`.
- [ ] The after-run check holds, the anchors come out in order, and no record the change did not touch fails the stability line.
- [ ] `check`, the tests, `report` and `site` pass; the after-run figures and how far the 8 records and the rest of the scale moved are recorded under §4.3.5.

**Rollout:**
**Test plan:** the first answers of each run read before it goes on.
**Legacy / migration handling:** the 220 stale placement comparisons wait for the placement run.

**Definition of done:** `chore/welfare-picks` holds a fully rated scale and stability test that the publication rule accepts, ready for its PR.
**Rollback / feature flag:** revert the commit that added the answers.

---

## 6. Rollout plan

### 6.1 Release strategy

Tickets 1 and 2 merge as one PR: they change no data, and they fix `place-backup`'s check today. Tickets 3 and 4 merge as a second PR. Ticket 5 lands on `chore/welfare-picks` in its own PR.

### 6.2 Operational readiness

- Before the first run, the backup's config folder is signed in to the plan that pays, and `/usage` in that folder shows that plan's meters (README, "Testing a backup rater").
- About 8.4 million input tokens of plan usage for Ticket 5, plus second orders, over about 3 hours at 5 seconds an answer. A usage limit pauses it, and running the command again resumes.

### 6.3 Rollback triggers

- The close check fails on the core: the change waits for the API.
- The after-run check fails, or Ticket 5's other acceptance checks fail: the publication rule keeps the category off the site, and the change waits for the API.

---

## 7. Appendix

### A. Alternatives considered

- **A second rater** that rates whole categories on its own. Neither review found a way for it to vouch for itself: anchors in order, order agreement and first-listed share are properties of one rater's output, and in simulation two biased raters passed all of them on every run while records moved up to 10.5 points from the API's scale. Trust from welfare-health's check does not carry over to categories with their own question, weighing and anchors. Logged as future work (§3).
- **Provisional publishing:** the stand-in, plus publishing bigger changes labeled as checked by the backup only. Rejected for now: it shows scores nothing has verified, including in other categories' left-right averages.
- **A re-rate tool gated by the 100-pair check.** Rejected: the check cannot sample the changed records and has almost no power against a rater that is worse on close pairs (§1.1).
- **Moving the changed records to `placements/`** and placing them with `place-backup` (160 comparisons instead of 728). Rejected: removing 8 records refits and moves the other published scores, placed records have no stability test, and placement is less precise than the scale.
- **Buying API credit.** Ticket 5 through the API is about 4.5 million input tokens, roughly $15 to $30 at batch rates. It solves a shortage of credit, not the API being unavailable, which is what this design is for.

### B. Findings deferred from the reviews

- No lock on run files; two runs at once could lose or duplicate answers.
- A model swapped behind the same name, server-side changes to Claude Code, and the account behind a config folder cannot be detected.
- The context limit catches a change in what Claude Code adds to every call only once it exceeds 25%.
- The blinded spot check does not yet oversample the backup's answers on changed records.
