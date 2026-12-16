# Record pipeline: members' records from roll calls and bills

**Status:** In Progress
**Owner:** Jared Borgese
**Last updated:** 2026-12-09
**Related:** [Phase 6 placement spec](2026-11-phase-6-placement.md) (Ticket 4 calibration, Ticket 7 count-matched panel); [vote listener spec](2026-11-vote-listener.md); research doc ([US Political Alignment in International Context](https://claude.ai/artifact/FweXcgFWFgWdpf6JHGvvc1)), sections "Chamber diagrams for phase 6" and "Count-matched placement: results"; PR #31

---

## 1. Overview / business context

### 1.1 Problem statement

1. The chamber diagrams need a record for every member of both chambers on each published issue: about 425 more House members and 100 senators, roughly 2,100 records across the four live issues. Each of today's researched records took hours, so this cannot be done by hand.
2. Records built from House votes and a short list of flagship bills failed calibration on welfare and health. Their mean gap from the same members' researched records was 9.8 points and the largest 26 (Roy +26, Aguilar +16, Schneider +13, Harris +13). Exact copies placed the same way held at 3.2, so the gap comes from what the records leave out, not from the placement method.
3. No issue has Senate events yet, so a senator's record has no shared votes to take a stance on.
4. Bill titles and official summaries name programs, agencies and places. The rater must never see them, so bill text cannot go into a record as written.

**Spec category:** Feature. It adds a way to build records from official data. It feeds the existing placement and chamber work without changing how scales are rated.

### 1.2 Business / customer outcome

Readers can find every member of Congress on each issue's chamber diagram, placed from evidence the project can show and source. Success is measured by:

- **Coverage:** every current member has a record on each published issue, or a stated reason for none.
- **Agreement with research:** records built this way for the researched pilot members land within the calibration line of the researched records: a mean gap of 5 points or less and none over 10.
- **Cost:** placing a full issue costs about $50 or less.

### 1.3 Dependencies & assumptions

- **Depends on:** the Congress.gov API, which allows 5,000 requests an hour and returns up to 250 results a page; Senate.gov roll-call files; `CONGRESS_API_KEY`; Jared's approval of each paid run.
- **Budget:** the next Max billing cycle's $100 of API credit covers the stability re-run (about $27) and about half of phase 6's placement runs. The rest waits for the following cycle.
- **Assumes:** the rater stays `claude-opus-5-5`, and the four live scales stay as they are while members are placed against them.
- **Risks if wrong:** if built records keep missing the calibration line, most seats stay slashed, and the chambers stay unpublished.

### 1.4 Tenets / constraints

- **Blinding holds.** A built record goes through the same checks and message builder as any other. No name, program, agency or place reaches the rater.
- **Same evidence rules.** Tiers, the 12-item limit, items chosen for consequence rather than volume, and the window from 3 January 2025 apply as they do to researched records.
- **Reproducible.** The same official data and the same rules give the same record, so a record can be rebuilt and audited.
- **Published work does not move.** Building and placing records reads the existing scales and never refits them.
- **Every paid step asks first,** as `rate`, `stability` and `place` do.

---

## 2. Goals

**Goal 1 — A record for every member**
As the project owner, I want each current member's record built from official data so that the chambers can be filled without hand research.
**Success signal:** `check` passes on each live issue with a built record, or a stated reason for none, for every current member.

**Goal 2 — Built records score like researched ones**
As the project owner, I want built versions of the pilot members to land where their researched records do so that a built record can be trusted on the site.
**Success signal:** the built copies of the pilot members hold the calibration line on each issue, with 93% order agreement.

**Goal 3 — The Senate is covered**
As a reader, I want senators placed the same way as House members so that the Senate diagram means the same thing as the House one.
**Success signal:** each live issue has Senate events with roll calls, and the vote listener fills every senator's stances.

**Goal 4 — Cost stays bounded**
As the project owner, I want placing a full issue to cost about $50 so that the work fits two billing cycles.
**Success signal:** each full placement run is within 10% of its estimate from `check`.

---

## 3. Out of scope

- **Statements and influence from press releases or social media.** They are what researched records add beyond votes and bills, but gathering and blinding them at scale is its own project.
- **The chamber diagrams themselves:** built separately (branch `chore/chamber-diagrams`), and published by `site/chambers.json`.
- **Non-voting delegates and the resident commissioner:** they have no floor votes on most events.
- **Wording tests for built records:** deferred, as for every placed record.
- **Social and cultural issues and democratic norms:** not until those issues are rated and published.

---

## 4. Proposed solution

### 4.1 Summary

A new `build` command assembles each member's record for one issue from three sources:

1. their stances on the issue's events in their chamber, which the vote listener already fills;
2. the bills they sponsored in the issue's policy areas;
3. the bills they cosponsored in those areas.

Each bill is worded once, blinded, in a shared bill file, the way events are. A fixed consequence rule picks at most 12 items. Records go to `placements/<issue>/` and are placed against the count-matched panel. A calibration gate on the pilot members decides, issue by issue, whether built records can be shown.

This beats votes alone because the vote-built copies show that a few shared votes cannot tell members of one party apart, while the bills each member chooses to sponsor and cosponsor can.

### 4.2 Diagram

```mermaid
flowchart LR
  CG[("Congress.gov API")] --> F["billSources: fetch and cache"]
  SG[("Senate.gov roll calls")] --> L["vote listener: stances"]
  F --> B["bills/issue.json: each bill worded once, blinded"]
  B --> R["build: records by the consequence rule"]
  L --> R
  R --> P["placements/issue/"]
  P --> C{check}
  C --> G["place: pilot copies first, the calibration gate"]
  G -->|holds| A["place: every member"]
  A --> S["site: chamber diagrams"]
```

### 4.3 Component designs

#### 4.3.1 Senate events

**Responsibility:** give each live issue a list of Senate votes, so every senator takes a stance on the same changes.

**Interfaces:** a `us-senate` legislature in `events/<issue>.json`. Each event names its vote in `rollCall`, and the vote listener fills senators' stances, as it already does for the House.

**Access and data:** none.

**Callouts:**
- Events are chosen by the size of the change in the official cost estimate, before looking at how anyone voted, as for the House.
- Where the Senate voted on the same law as the House (a budget law, say), the Senate event uses the House event's wording, so both chambers' records describe it alike.
- Votes on nominations and procedural motions are left out; only votes where yes means the text, such as passage, conference reports or concurring, count.

**Open questions:**
- How many Senate events each issue needs before a senator's record clears 3 official acts.

#### 4.3.2 Bill sources

**Responsibility:** fetch each member's sponsored and cosponsored bills, and the summary and cost estimate of each bill chosen.

**Interfaces:** `src/billSources.ts`, the only file that fetches bills, alongside `src/voteSources.ts`. It reads `/member/{id}/sponsored-legislation`, `/member/{id}/cosponsored-legislation` and `/bill/{congress}/{type}/{number}` (with its `summaries` and `cboCostEstimates`). Responses are cached on disk.

**Access and data:** `CONGRESS_API_KEY` from the environment, never logged.

**Callouts:**
- Each listed bill carries its policy area, so filtering by the issue's areas in `votes.json` needs no extra call.
- About 535 members × 2 lists × a few pages comes to roughly 3,000 requests, under one hour of the 5,000-request limit. Bill details are fetched only for bills a record may use.
- Every request has the listener's 60-second timeout and a progress line.
- **Cache (decided):** responses are saved in the git-ignored `.cache/congress/`, and the bill file is the record of what a build used. Shipped in #38.
- **Live check (29 November 2026):** cosponsored lists come newest first, so a scan stops at the first earlier Congress; six of ten sponsored lists did not, so those are read to the end.

**Open questions:**
- None.

#### 4.3.3 Bill file

**Responsibility:** word each bill once, blinded, so every record that uses it reads the same.

**Interfaces:** `bills/<issue>.json`, keyed by congress, type and number, with the slot, the blinded text, the size where an official estimate gives one, and sources (Congress.gov and the cost estimate). `check` applies the revealing-term check to it, as to events.

**Access and data:** none.

```json
{
  "119-hr-1234": {
    "slot": "changes-health",
    "text": "a bill to extend public health coverage to every resident under 26, at about $40 billion over ten years",
    "sources": ["https://www.congress.gov/bill/119th-congress/house-bill/1234"],
    "progress": "introduced"
  }
}
```

**Callouts:**
- A record item reads "Sponsored " or "Cosponsored " plus the bill's text. Sponsoring and cosponsoring are both official acts, as in the researched records.
- Official summaries name programs and places, so the text is redrafted under the README's evidence rules.
- **Wording (decided):** a language model drafts each bill's text from its official summary, and Jared reviews a random sample of each issue's bills before any paid run. Writing every text by hand was rejected for time.
- Built records share the model's drafting style and researched records don't. The calibration gate compares the two kinds of record for the same members, so a pull from the style shows up there.
- **Skipped bills (decided):** an issue's policy areas pull in bills that are not about it, such as farm conservation under welfare's Agriculture and Food. Such a bill gets `{ "skip": "<reason>" }` in place of a wording, and the builder takes the next bill. Bills about abortion, contraception or gender care are skipped from welfare and health unless their main effect is on what public programs pay for, since social and cultural covers them. The skips and their reasons are kept as data, to weight this issue or to seed another one later.

**Open questions:**
- None.

#### 4.3.4 Record builder

**Responsibility:** turn a member's stances and bills into a record by a fixed rule.

**Interfaces:** `npm run records -- <issue> <preview|write> [all]` (named `records`, not `build`, because the repo has no build step). It writes `placements/<issue>/<id>.json` for members without a researched packet, and `<id>.built.json` calibration copies for the pilot members.

**Access and data:** none beyond the fetched public data.

**Callouts:**
- **Consequence rule, in order:** every event stance; then the member's own bills, those that passed a chamber or were voted out of committee first (a vote to report counts before the written report is filed); then at most 3 cosponsored bills, those that moved first. Within each group, bills go by progress, then whether a cost estimate exists, then the number of cosponsors. It stops at 12 items, may stop short of 12 once the cosponsorships are used, and passes over bills the bill file marks skipped.
  - **Changed 1 December 2026** after the second welfare gate (Jared chose to align the builder with the research protocol). The rule had put cosponsored bills that moved ahead of the member's other own bills and had no cap, so broadly bipartisan cosponsorships filled most records.
- **Seen in the live check:** an issue's policy areas can pull in general spending bills (welfare's include public finance), and simple resolutions, such as awareness-month designations, appear among cosponsored bills. The rule leaves out simple resolutions and spending bills that are not about the issue.
- A member with no bill and no stance on an issue gets `{ "items": [] }`, which the report lists as having no evidence.
- The builder never overwrites a researched packet. A member with one keeps it.
- New roll calls change stances, so the listener's daily PR lists the built records to re-place.
- **Bill choice (decided):** the most consequential bills come first, as the rule above sets out. Bills that split the member's party get no preference: they would tell members apart better, but choosing them would pick evidence for being different rather than for mattering.
- **Own bills (decided, after the first live preview):** the spec first ranked bills that had not advanced by cost estimate and cosponsors alone. On the ten pilot members that put one of their own bills in 80 bill slots, and filled the rest with widely cosponsored bills that most of them shared. Ranking a member's own bills ahead of their other cosponsorships put 35 of their own bills in, and roughly halved the bills shared across parties. A bill a member wrote is their own choice of what to change, so it ranks with consequence, not against it.

**Open questions:**
- None.

#### 4.3.5 Calibration gate

**Responsibility:** decide, per issue, whether built records can go on the site.

**Interfaces:** the `<id>.built.json` copies of the pilot members, placed with `place`; the report's existing calibration section.

**Access and data:** none.

**Callouts:**
- The gate is the existing calibration line, a mean gap of 5 points or less and none over 10, plus 93% order agreement.
- It costs about 200 comparisons, roughly $1 per issue.
- Only 10 pilot members exist per issue, so the gate is coarse. A pass says the method is sound for members like them, not for every member.

**Open questions:**
- None.

#### 4.3.6 Full placement

**Responsibility:** place every built record on its issue's scale.

**Interfaces:** `npm run place -- <issue>`, with the count-matched panel from PR #31.

**Access and data:** paid; asks first.

**Callouts:**
- About 525 records × 20 comparisons = 10,500 comparisons per issue. At the rate of the last placement run ($3.25 for 660) that is about $52.
- `site/chambers.json` turns a chamber on only once its members are placed on every published issue.

**Open questions:**
- None.

#### 4.3.7 Backup labeler

**Responsibility:** label acts through Claude Code on a Claude plan, without API credit, once a check shows its answers can stand in for the API labeler's.

**Interfaces:**
- `npm run label-check -- <issue>`: asks Claude Code to label a fixed sample of acts the API labeler has already answered, and says whether the backup holds. Answers go to `runs/<issue>/label-check.jsonl` as they arrive.
- `npm run label-backup -- <issue> [limit]`: does what `label` does, one act at a time, through Claude Code. Each answer goes to `label-draws.jsonl` as it arrives, marked `"via": "claude-code"` with no batch id, and `labels/<issue>.json` is rewritten after each one. A run stopped by a usage limit or by hand picks up where it left off.
- `label-backup` refuses until `label-check` holds on the issue, and while a `label` batch is pending.

**Access and data:** Claude plan usage, no API credit; asks first. Both run with `CLAUDE_CONFIG_DIR` set to the backup rater's config folder, signed in to the plan that pays.

**How it asks:**
- The same instructions and act text as `label` (`buildLabelSystemPrompt` from the issue's `labels` block, `buildLabelMessage`), with the label schema passed as `--json-schema`.
- `RATER_MODEL` at `medium` effort, with the backup rater's other settings: no tools, plugins, hooks or MCP servers, a new empty folder for each call, and no API key in the environment.
- **Deliberation:** an answer counts as deliberated when Claude Code reports thinking tokens for it (`usage.output_tokens_details.thinking_tokens` above 0). The API labeler reads deliberation from a thinking block in the response. In Claude Code's streamed output a thinking block came back exactly when that count was above 0.
  - The count is read from the result `--output-format json` prints, the format the Claude Code caller already uses. In the probe the stream's final result line carried it, as 0 when nothing was thought. A missing count is an error, never read as 0. The first 5 answers of Ticket 7's run confirm the field before the run goes on.
- **Act text:** `label-check` and `label-backup` build each act's title and text the way `records` does, from the Congress.gov cache and `amendments.json`, rather than taking the text in `records`' list, which can predate a change to how text is built. Fetching an expired response needs `CONGRESS_API_KEY`, which is free.
  - The text the API saw was not saved, and the API's answers date from 2 to 9 December 2026. A summary Congress.gov added since then changes what Claude Code sees.
  - Such drift works against the backup: it makes even a perfect copy disagree more. It can make the check stricter, not looser.
  - Since 9 December 2026 a bill's text starts at its long title, leaving out the lines naming its sponsors (PR #76). The API's answers on the 1,322 welfare-health acts labeled from bill text, 1,320 of them naming a member, were drawn on the older text. On 9 December 2026 those 1,579 answers were moved to `runs/welfare-health/label-draws-superseded.jsonl` and the acts' labels removed, so the check compares like with like and the acts are labeled again on the new text.

**Probe (8 December 2026, 3 acts, answers not saved):**

| Act | API answers (* deliberated) | Claude Code | Thinking tokens |
|---|---|---|---|
| H.J.Res. 197 | b\*, b\* | b | 316 |
| H.R. 10415 | a2\*, c\*, c | c | 241 |
| H.J.Res. 187 | c | c | 0 |

Each call used 2,415 to 3,978 input tokens and 143 to 492 output tokens.

**The check:**
- **Sample:** fixed by a hash of each act's key, so every run takes the same acts. 100 acts the API asked twice because its first answer was deliberated (group T), and 100 it answered once without deliberating (group O). That is 200 answers, about 660,000 input tokens.
- **Same class, group T:** Claude Code's answer matches the API's first answer within 5 points of how often the API's second answer did on the same acts. Across all 635 such acts, the API's second answer matched its first on 577 (90.9%).
- **Deliberation, group T:** Claude Code deliberates within 5 points of how often the API deliberated on its second answer to the same acts. Across all 635 that was 609 (95.9%). Missing deliberation is the costly error, because an unsteady act would settle on one answer.
- **Same class, group O:** of the acts Claude Code answers without deliberating, at least 95% match the API's answer. The API never asked these twice, so no measured line exists; Jared set 95% on 8 December 2026, above group T's line because these are the acts the API found easy.
- It holds when all three pass. A labeler as steady as the API should match it about as often as the API matches itself, as with the backup rater.
- An answer stays valid while the instructions, the schema, the act's text and the model are unchanged. Each line saves a hash of them, and `label-check` asks a changed act again. It refuses a `RATER_MODEL` other than the one behind the issue's labels.
- Only the latest answer for each sampled act counts, in the check and in `label-backup`'s gate, so a rerun that fails also closes the gate. Answers for acts that new API labels pushed out of the sample do not count.
- `label-backup`'s gate checks that the saved check answers came from the current instructions and model. It does not rebuild the 200 sampled texts on every run, since a changed act text says nothing about whether Claude Code labels like the API.

**Callouts:**
- Jared chose the full backup over a tie-break-only one on 8 December 2026 (Appendix A).
- Once the check holds, answers from both routes count alike under the asking-again rule, and one act's answers may mix them. Every saved answer keeps its route.
- After the check, labeling costs about 4,000 input tokens an act: the API run averaged 1.26 answers an act (3,333 for 2,637).
- H.R. 2763 is settled this way: one more answer, after the check holds.
- Each issue's label instructions come from the `labels` block of its category file, so each issue needs API labels under its own instructions before its own check can run.
- Each saved label answer carries a hash of the instructions it was given under. After a change to an issue's `labels` block, the label commands and `records` refuse until `label-set-aside` moves the old answers aside and rebuilds the labels. Jared chose this over ignoring old answers automatically on 15 December 2026.

**Open questions:**
- None.

---

## 5. Implementation plan

### Ticket 1 — Senate events for the four live issues

**User Story:**
As the project owner, I need Senate events on each live issue so that senators can be placed.

**Acceptance Criteria (checkbox-ready):**
- [ ] A `us-senate` legislature in each live issue's events file, with roll calls, chosen by the size rule.
- [ ] `npm run votes -- preview` fills stances for the ten senators in a test key.

**Callouts:**
- **External / prerequisites:** Jared approves each issue's list before the PR.

**Rollout:**
**Test plan:** `check` on each issue; the listener's preview.
**Legacy / migration handling:** none; no senator has a record yet.

**Definition of done:** four event lists merged.
**Rollback / feature flag:** remove the legislature.

### Ticket 2 — Bill sources and cache

**User Story:**
As the project owner, I need each member's bills fetched once and cached so that records can be rebuilt without refetching.

**Acceptance Criteria (checkbox-ready):**
- [ ] `src/billSources.ts` lists a member's sponsored and cosponsored bills in one Congress, filtered by policy area.
- [ ] Bill details include the summary and any cost estimate.
- [ ] Requests time out after 60 seconds and print progress.

**Callouts:**
- **Backend logic** (`src/billSources.ts`): mocked `fetch` in tests, as `test/voteSources.test.ts` does.

**Rollout:**
**Test plan:** unit tests; one preview run against the live API.
**Legacy / migration handling:** none.

**Definition of done:** tests pass; a preview lists the pilot members' bills.
**Rollback / feature flag:** revert.

### Ticket 3 — Bill file and wording

**User Story:**
As the project owner, I need each bill worded once, blinded, so that records use the same text for the same bill.

**Acceptance Criteria (checkbox-ready):**
- [ ] `bills/<issue>.json` schema in `src/files.ts`; `check` refuses a revealing term in it.
- [ ] Each bill's progress (`introduced`, `reported`, `passed-chamber`, `law`) from the bill source, for the consequence rule.
- [ ] A language model drafts each welfare and health bill's text from its official summary.
- [ ] Jared reviews a random sample of the drafts; any that breaks the evidence rules is redrafted.

**Callouts:**
- **Shared types** (`src/files.ts`): the bill file schema.
- **Order:** the code ships first. Wording is drafted only for the bills the builder picks (Ticket 4), not for every bill a member touched.
- **Who drafts:** Claude, in a working session, at no API cost. That was Jared's choice on 29 November 2026.
- **Progress:** "reported" comes from the committee reports listed on the bill itself, or from a committee's vote to report it (action code H19000, "Ordered to be Reported"), since the written report can lag by months; "passed-chamber" comes from the bill's actions (Library of Congress codes 8000 and 17000, or a "Passed/agreed to in" action).

**Rollout:**
**Test plan:** `check`; Jared reviews a sample before any paid run.
**Legacy / migration handling:** none.

**Definition of done:** welfare and health's bill file passes `check` and Jared's review.
**Rollback / feature flag:** delete the file.

### Ticket 4 — Record builder

**User Story:**
As the project owner, I need records built by a fixed rule so that every member's record is reproducible.

**Acceptance Criteria (checkbox-ready):**
- [ ] `npm run records -- <issue> preview` prints each record; `write` saves them. By default it builds only members with a researched record, for the calibration gate; `all` builds the whole House.
- [ ] Never touches a researched packet.
- [ ] Built copies of the pilot members as `<id>.built.json`.

**Callouts:**
- **Backend logic** (`src/build.ts`): the consequence rule as a pure function, tested without I/O.
- **Roster (decided 29 November 2026):** the builder reads the House roster from Congress.gov. In `write` mode it adds each missing member to `key.json` with a new blinded id, name, party and Bioguide ID, and Jared reviews the key diff in the pull request.

**Rollout:**
**Test plan:** unit tests; `check` on welfare and health.
**Legacy / migration handling:** none.

**Definition of done:** welfare and health has a record for every current House member.
**Rollback / feature flag:** delete the built records.

### Ticket 5 — Calibration on welfare and health

**User Story:**
As the project owner, I need the built pilot copies placed so that I know whether built records can be shown.

**Acceptance Criteria (checkbox-ready):**
- [ ] After Jared approves, one `place` run of the built copies (about $1).
- [ ] The result and a go or no-go recorded in the research doc.

**Rollout:**
**Test plan:** the run itself, read against the line.
**Legacy / migration handling:** none.

**Definition of done:** a decision on the method.

**Result (1 December 2026): no-go.**
- **The numbers:** the 10 built copies landed a mean of 8.6 points from the researched scores, 20 at most.
- **Largest gaps:** Golden 20, Aguilar 16, Gluesenkamp Perez 13 and Harris 13. Roy, Cline, Schneider and Jayapal came within 4 points.
- **The placement itself is sound:** the `exact` copies were off by 3.3 points on average, 8 at most.
- **Two causes:**
  - Built records place each party's members together, because the 4 shared votes split along party lines and the chosen bills are mostly ones many members of the same party cosponsored.
  - The researched records hold 4 to 9 items, and within a party their scores follow how much was found beyond the shared votes.
- **Plan, approved by Jared:**
  - Research the pilot records to equal depth under a written protocol.
  - Look for further House votes, chosen by size.
  - Research 6 held-out members, drawn by a seeded rule and used only for the final test.
  - Re-run the gate on all 16.
- **Further House votes** (size re-run, Jared, 1 December 2026):
  - **Method:** every House roll call of the 119th Congress that was not procedural was sized before members' votes were read. Size is the change in the program's funding as a share of that funding, from the official estimate (for a funding bill, the Appropriations Committee's comparison with the prior year). Where a change has no cost estimate, the agency's own data stand in.
  - **Bar:** 1 percent of the program. Every other change with an estimate is under 0.05 percent, so any bar from 0.1 to 1.4 percent picks the same set.
  - **Added:**
    - The fiscal 2027 agriculture funding bill (roll call 2026-205): the food program for pregnant women, new mothers and young children 2.4 percent below the prior year, and its fruit and vegetable benefit cut 10 percent.
    - The amendment to bar soft drinks from food assistance (roll call 2026-151). It has no cost estimate; by the Agriculture Department's purchase data, soft drinks are 5.9 percent of grocery spending by households receiving food assistance.
  - **Left out, H.R. 2102** (combat-disabled military retirees paid both retired pay and disability compensation, about 1.5 percent of military retired pay). Jared's test was where the measure is most often classed. Its Congress.gov policy area is Armed Forces and National Security, its committees are Armed Services and Veterans' Affairs, and CRS covers it in its defense series. `votes.json` keeps that policy area out of this category. Discharge petition No. 22, on the same bill, comes out of the research too.
  - **Correction:** this note used to say H.R. 7148's health division was the only other welfare change with a House roll call. That was wrong: the first pass dropped every suspension vote and missed the WIC rider.
  - **Known before sizing:** member splits on roll calls 2025-70, 2026-151 and 2026-154 (from the scorecards), 2025-285 (used for the held-out draw), and the signers of the H.R. 2102 petition.
- **Held-out members** (seed 20261201, pilots excluded): Rosa DeLauro, Angie Craig, Don Davis, Andrew Clyde, Jen Kiggans and Jeff Hurd. They were drawn as each party's wing, centrist and rank-breaker. The Democratic rank-breaker comes from the 12 November 2025 vote that ended the shutdown without the premium subsidies, since no Democrat broke ranks on a welfare event.

**Equal-depth research protocol** (approved by Jared, 1 December 2026), for welfare and health House records:

- **Scope:** 3 January 2025 to the research date. An item counts only if it passes the bill file's test: it changes who gets coverage, cash, food or housing aid, what that covers, what enrollees pay, or funding for any of it. An item also has to fall in one of the category's policy areas in `votes.json`, by the area its change is usually classed in (Jared's test for H.R. 2102, worded 1 December 2026). A bill's Congress.gov policy area is the first evidence. A vehicle bill, or a change whose bills CRS codes differently, goes by the area the change usually gets:
  - Discharge petitions No. 3 and No. 13 ride on H.R. 185 (coded Government Operations) and No. 10 on H.R. 1834 (Congress); what they carry is Medicaid, food assistance and premium subsidies.
  - Premium subsidy extensions count as Health, as CRS coded H.R. 6501, although H.R. 6016, which amends the tax code, is coded Taxation.

  The House events are the six in the events file.
- **Search, the same for every member and logged in the pull request:**
  1. the member's own bills and amendments in the category's policy areas;
  2. bills they cosponsored that became law, passed a chamber or were voted out of committee;
  3. discharge petitions they signed;
  4. letters they led;
  5. public pressure on leaders tied to a vote or a bill;
  6. statements about their own acts.

  The search terms are fixed: the member's name with each of Medicaid, Medicare, premium subsidies, food assistance, Social Security and housing assistance, reading the same number of result pages each time.

  Filed amendments are also read from the Rules Committee's amendment lists for the floor bills that carry a welfare or health change: H.R. 1 (May and July 2025), H.R. 1968, H.R. 5371, H.R. 6703 and H.R. 498, H.R. 7148, H.R. 7567, H.R. 8646, H.R. 8872, H.R. 7726, H.R. 9770 and S. 2. This step was added on 1 December 2026, after the web searches had missed filed amendments, and it was run for all 16 members. The Rules page for the housing law, H.R. 6644, could not be found.
- **Filling to 12 items:**
  - Official acts come first: own bills and amendments, then cosponsored bills that moved, then other cosponsorships, then petitions. Influence follows, then statements.
  - Cosponsorships are capped at 3 per record, bills that moved first, then the largest by size (Jared, 1 December 2026).
    - **First cap:** it applied only to bills that never moved, since every pilot has more of those than the free slots.
    - **Extended:** Schneider's 6 moved cosponsorships would then have filled his record. They are the same broadly bipartisan bills the builder picks, and they pushed out his two influence items. Without the cap the reference would hold the same evidence as the built records, and the gate would pass by construction.
  - "Size" for a cosponsorship with no official estimate is reach, applied the same way to everyone:
    1. a bill that changes who is eligible for a program, creates or repeals one, or changes its financing across the board. Split on 2 December 2026 (Jared), after the rebuild of the 22: **a1**, a bill that creates a new permanent program, repeals one outright, or replaces one with another, such as one public health plan for everyone, ranks ahead of **a2**, a bill that changes an existing program's eligibility or financing, including making it universal. Tightened the same night (Jared): a1 is a new program open to the general population or covering a whole kind of aid, a full repeal, or a replacement; a national program with a narrower purpose, such as buying local food for food banks, and any state option or waiver are a2. The first labels put a $200 million purchasing program ahead of repealing $186 billion in food assistance cuts, and three state waivers in a1 against the prompt. The change moves the reference and the built copies together, so it cannot help a copy pass; it changes which evidence stands for a member. Ties within a class go to more cosponsors, which on its own favored bills the whole party shares over a member's distinctive ones;
    2. a bill that changes what a whole program covers or what all its enrollees pay;
    3. a bill for a subgroup, such as a condition, a place or a type of provider.

    Ties within a class go to the bill with more cosponsors.
  - **Settled by Jared, 2 December 2026,** after the labeler check: a subgroup includes people defined by one condition, by immigration status or by occupation; one place or community; one type of provider; one service, procedure or drug; and a pilot. A rule on how insurers act that changes no coverage or cost is c. A state option to change eligibility for a whole program is a. So H.R. 2202, H.R. 3205 and H.R. 7, which bar paying for one kind of procedure, are all c, and H.R. 191, a repeal that includes subsidy eligibility, is a. Roy's record takes H.R. 191 in place of H.R. 2202, and Perry's reorders its three cosponsorships; no other researched record changes.
  - From the fourth held-out set on, reach comes before official size for every bill, as in the builder (Jared, 1 December 2026). Moved acts are not ordered by how far they got (Jared, 2 December 2026).
  - The member's own committee votes and filed amendments count with their own bills.
  - An amendment the member co-sponsored counts as a cosponsorship. One the House adopted counts as one that moved.
  - A bill and an amendment carrying the same proposal make one item, as Roy's bill and budget-bill amendment already did.
  - An act on an event's own bill before it passed, such as a committee vote or an amendment to strike, delay or change its provisions, is left out when it points the same way as the member's vote on the event, since the event already carries it. A discharge petition to force a vote on an event's own bill is such an act: No. 10, on H.R. 1834, is left out for members who voted for the three-year extension (Jared, 1 December 2026). It had been counted in 8 researched records; 210 Democrats signed it, so it mostly marked which records had room. It counts when it points the other way, as Roy's and Clyde's committee votes against advancing a budget law they later voted for. An amendment that adds a different change counts either way.
  - In-kind aid other than coverage, cash, food or housing, such as diapers, also passes the test. It ranks after every other official act, petitions included, and its wording gives its size (Jared, 1 December 2026). It changed no record when it was adopted, and the bill file's test for the builder is unchanged.
  - Within a tier, items go by official size, otherwise by reach; ties go to the latest.
  - A bill already in the bill file keeps its wording, and the file's skips apply.
  - A record may stay shorter than 12, but only after the full search, and the pull request shows what was searched.
- **Outside check** (Jared, 1 December 2026): the gate also compares the built placements with two outside scorecards, one from each side. Only their welfare votes count, recomputed from the Clerk's roll calls.

  | Scorecard | Welfare roll calls (year-number) | Side it favors |
  |---|---|---|
  | National Committee to Preserve Social Security and Medicare, 119th Congress | 2025-50, 2025-70, 2025-100, 2025-145, 2025-190, 2025-349, 2026-11, 2026-154 | for the program |
  | Heritage Action, 119th Congress | 2025-190, 2026-4, 2026-11, 2026-151 | against it |

  - **Left out:** the scorecards' other votes (voter registration, a balanced-budget amendment, earmarks and the like).
  - **Rule:** within each party, where two members' scores on a scorecard differ by 10 points or more, the built placement may not put the member that scorecard rates less favorable to the program more than 5 points above the other.
  - **Only votes independent of the events count** (Jared, 1 December 2026). Built records would agree with a scorecard by construction on a vote that is an event, or on the same change as one. Left out on that ground:
    - the event votes 2025-190, 2025-349, 2026-11 and 2026-151;
    - 2025-50 and 2025-100, the budget resolution behind the budget law, and 2025-145, the budget law's first passage;
    - 2026-4, the motion to discharge the subsidy extension.

    NCPSSM keeps 2025-70 (the March 2025 funding law) and 2026-154 (the farm bill). Heritage keeps none.
  - **Scores for the 16 on those votes,** recomputed 1 December 2026 from Voteview's copy of the Clerk's roll calls:

    | Scorecard | Party | Score | Members |
    |---|---|---|---|
    | NCPSSM | Democrats | 100 | Jayapal, Ocasio-Cortez, Schneider, Aguilar, DeLauro, Craig |
    | NCPSSM | Democrats | 50 | Golden (yea on 2025-70), Gluesenkamp Perez and Davis (yea on 2026-154) |
    | NCPSSM | Republicans | 0 | all six |

  - **Pairs the rule tests:** Golden, Gluesenkamp Perez and Davis may not be placed more than 5 points above any of the other six Democrats. No Republican pair differs.
  - **Against the first gate's results:** the built copies break the rule (Golden placed 10 above Schneider) and the researched records keep it.
  - **Earlier scores, on all of each scorecard's welfare votes:** NCPSSM gave Democrats 100, or 87.5 for Golden, Gluesenkamp Perez and Davis, and Republicans 0, or 12.5 for Hurd. Heritage gave Republicans 100, or 75 for Hurd, and Democrats 0, or 25 for Golden and Gluesenkamp Perez.
- **Independence:**
  - A member's built copy is not looked at while that member is researched.
  - The pilots' bill picks were already seen during the triage, so the held-out members are the clean test. They are researched before their built copies are generated.
- **Review:** Jared reviews a sample of the new items before the paid re-run.

**Result of the re-run (1 December 2026): no-go.**
- **The numbers:** the 16 built copies landed a mean of 6.5 points from the researched scores, 19 at most. Four gaps exceed 10: Ocasio-Cortez −19, Craig −18, Aguilar −15 and Harris +12.
  - Pilots: mean 7.6, against 8.6 at the first gate.
  - Held-out members: mean 4.7, but Craig's gap is 18.
- **The placement itself is sound:** the `exact` copies were off by 3.6 points on average, 7 at most.
- **Outside check:** the built placements keep the scorecard rule. Golden and Davis are placed at 56 and Gluesenkamp Perez at 48, none above the lowest of the other six Democrats (56).
- **Cause, unchanged from the first gate:** the builder fills records with the bills that moved and the most-cosponsored ones. These are mostly broadly bipartisan Medicare bills, so built copies within a party look alike:
  - Five Democrats' built copies, Craig's, Aguilar's and Schneider's among them, all place at 56.
  - Ocasio-Cortez's built copy holds mild, widely backed bills instead of her own agenda.
  - Harris's built copy holds patient-protection cosponsorships and none of his influence items.

  The protocol's cap and its own-bills-first order fixed this for the researched records, and the builder follows neither.
- **The held-out members have now been seen.** A builder changed in response to this result needs a new held-out draw for a clean test.

**Third gate (Jared, 1 December 2026):** the builder now follows the protocol's order (see the consequence rule), and 6 new held-out members are drawn and researched before their built copies exist.
- **Draw rule, fixed before drawing:**
  - **Six pools.** For each party: rank-breaker, wing and centrist.
    - The rank-breakers are Democrats who voted for the 12 November 2025 funding law (roll call 2025-285), and Republicans who voted for the three-year subsidy extension (2026-11).
    - The wing is the Congressional Progressive Caucus for Democrats and the House Freedom Caucus for Republicans.
    - The centrist pool is the Problem Solvers Caucus.
    - A member who belongs to both a wing caucus and the Problem Solvers Caucus is in neither of those pools.
  - **Sources:**
    - Votes from Voteview.
    - Progressive Caucus and Problem Solvers rosters from their own sites (1 December 2026).
    - Freedom Caucus from Wikipedia's current-member table (secondhand).
  - **Excluded:** the 10 pilots, the first 6 held-out members, non-voting delegates and members-elect.
  - **Order and seed:** Python's `random.Random(20261202)` picks one member from each pool, sorted by Bioguide ID, in the order Democratic rank-breaker, wing, centrist, then Republican rank-breaker, wing, centrist. A member already drawn leaves the later pools.
- **Drawn (1 December 2026):**

  | Pool | Member | Pool size |
  |---|---|---|
  | Democratic rank-breaker | Henry Cuellar | 3 |
  | Democratic wing | Mark Takano | 89 |
  | Democratic centrist | Josh Harder | 13 |
  | Republican rank-breaker | Rob Bresnahan | 16 |
  | Republican wing | Scott Perry | 27 |
  | Republican centrist | Andrew Garbarino | 16 |

  They are s36 to s41 in the key.
- The second held-out set (DeLauro, Craig, Davis, Clyde, Kiggans, Hurd) stays rated and placed, reported apart as seen.
- **The line** applies to all 22 built copies together: a mean gap of 5 points or less and none over 10.
- **Outside check on all 22** (fixed 1 December 2026, before the built copies were placed): the same two NCPSSM votes, 2025-70 and 2026-154, from Voteview.

  | Party | Score | New members |
  |---|---|---|
  | Democrats | 100 | Takano, Harder |
  | Democrats | 50 | Cuellar (yea on 2026-154) |
  | Republicans | 0 | Bresnahan, Perry |
  | Republicans | 50 | Garbarino (nay on 2026-154) |

  - **Pairs the rule tests:**
    - Golden, Gluesenkamp Perez, Davis and Cuellar may not be placed more than 5 points above any of the other eight Democrats.
    - No other Republican may be placed more than 5 points above Garbarino.
  - **The researched records keep it:** Golden (63) is 3 above Harder (60), and Bresnahan (41) is 3 above Garbarino (38).

**Result of the third gate (1 December 2026): no-go.**
- **The numbers:** the 22 built copies landed a mean of 7.4 points from the researched scores, 34 at most. Four gaps exceed 10: Ocasio-Cortez −34, Takano −20, Aguilar −15 and Harris +14.
  - Pilots: mean 10.1.
  - Seen held-out members: mean 3.5, none over 10.
  - Clean held-out members: mean 6.7, but Takano's gap is 20.
- **The placement itself is sound:** the `exact` copies were off by 3.0 points on average, 6 at most.
- **Outside check: holds.**
  - Golden, the highest of the four lower-scoring Democrats, is placed at 53, level with Harder, the lowest of the other eight.
  - Garbarino is placed at 40, and no other Republican is placed above 40.
- **Cause:** the builder still leaves out official acts the protocol counts. Item by item, against the researched records:
  - **Reach.** The protocol takes the cosponsorships that moved, then the broadest. The builder has no measure of reach and goes by cost estimate and cosponsors. So it takes narrow bills (the disability wait for one cancer, telehealth, birth defects) over broad ones (a single public health plan, repeal of the budget law's food assistance changes, free school meals). The three largest Democratic gaps are the three records that lose broad bills this way: Ocasio-Cortez, Takano and Aguilar.
  - **Discharge petitions.** The 10 members whose researched records hold one all have built copies placed below their researched scores, by 11.3 points on average. Petitions alone move less: Gluesenkamp Perez's built copy is her researched record minus its three petitions, and it lands 3 below.
  - **Premium subsidy bills coded Taxation.** Schneider's and Kiggans's own extension bills are outside the builder's policy areas.
  - **Filed amendments and committee votes**, in six records.
  - The five members whose researched records hold only events and bills (Jayapal, DeLauro, Craig, Kiggans, Garbarino) are off by 2.0 on average, 5 at most.
  - Influence and statements, which no builder can see, carry part of Harris's record. Its built copy also misses a cosponsored cut to the national funding share for the coverage expansion, by reach.
- **The clean held-out set is now seen.**

**Test of the two fixes (Jared, 1 December 2026):** before building either fix, place test copies of the 10 members whose built copies are off by 7 or more. The test copies are built from items already worded, with their final periods dropped to match the builder.
- **`petitions` copies:** the built copy plus the researched record's petitions, for the 8 of them whose records hold one.
- **`reach` copies:** the built copy with its cosponsorships replaced by the researched record's, for all 10.
- **Rule, fixed before placement:**
  1. If the `petitions` copies hold the line (a mean gap of 5 or less, none over 10), the builder gets petitions only.
  2. Otherwise, if the `reach` copies hold it, the builder gets reach. It also gets petitions if the `petitions` copies cut their members' mean gap by 3 points or more.
  3. If neither holds the line alone, the builder gets both.
- **A fourth held-out set** then tests the changed builder, drawn by the third gate's rule with a new seed.

**Result of the test (1 December 2026): rule 3, both.**

| Copies | Members | Mean gap | Largest | Built copies of the same members |
|---|---|---|---|---|
| `petitions` | 8 | 10.9 | Ocasio-Cortez −34 | 13.6 |
| `reach` | 10 | 5.7 | Aguilar −11, Harder −11 | 13.0 |

- Reach does most of the work: Ocasio-Cortez −34 to −3, Takano −20 to −7, Harris +14 to −1.
- Petitions help where cosponsorships don't change: Davis −7 to +1, Cuellar −9 to −1.
- Neither fix moves Schneider (−7 in every copy), whose own subsidy bill is coded Taxation. Aguilar's `reach` copy still lacks his filed amendment.
- Placed against a 10-record panel, every copy so far has landed on one of 15 scores, none above 88, so no copy of Takano (95) has come closer than 7. The nearest of those scores is 2.1 points from the 22 researched scores on average, close to the exact copies' 3.0.

**Builder changes for the fourth gate (Jared, 1 December 2026, revised after an adversarial review the same evening):** petitions and reach, as the rule requires. Jared also added two protocol items neither test copy covered, subsidy bills coded Taxation and filed amendments. A reach label comes from a labeling command, so the gate tests the labeler the full House will use.
- **Ranking.** Each group goes by moved first, then reach (a1, a2, b, c, unlabeled last), then cosponsors. Changed 2 December 2026 after the rebuild of the 22: the builder had also ordered moved acts by how far they got and by whether they had a cost estimate, which the research never did.
  - The groups are, in order: the member's own bills and filed amendments; cosponsored bills and amendments, at most 3; petitions.
  - The builder has no official size, so reach comes first for every bill. The research protocol takes the same order from the fourth set on (see the protocol's filling rules).
  - Committee votes stay out: no official list of them covers every member.
- **Reach labels** live in `labels/<category-id>.json`, one class per bill key.
  - `records` lists the candidates that have no label in `.cache/to-label/<category-id>.json`, with each bill's title and latest summary, or the start of its text (about 6,000 characters) when it has no summary. On 1 December 2026, 433 of the 828 cached bills in the welfare areas had no summary.
  - `npm run label -- <category-id>` submits them to the rater model as a batch, then collects the answers on its next run, like `rate`. Each request holds the protocol's three classes and the bill, and nothing about any member. `src/comparisons.ts` builds these requests too.
  - `records` writes a built copy only when every candidate it ranks has a label.
  - **Checks:** agreement with the classes given by hand during the research, reported apart for summary and text labels. The hand classes were not blind to the member, so Jared settles each disagreement. A random sample of 20 for Jared.
  - **First run (2 December 2026):** 765 acts labeled, 103 a, 65 b and 597 c. They matched the hand classes on 47 of 62 (76%). Of the 15 disagreements, the rule's text supported the labeler on 7 (the hand classes gave b to coverage for one condition) and the hand classes on 6: the labeler put all five immigrant-eligibility acts in a, whichever way they point. Two were judgment calls. Jared settled them by the rule (above), the prompt was revised to spell out the settlement, and every act is labeled again.
  - Amendments are labeled from the Rules Committee's summary, which can be a single vague line; Craig's #318 was put in c for that reason. It changes no record, since #318 repeats her own bill.
  - **Second run (2 December 2026), with the revised prompt:** 88 a, 24 b and 653 c. They match the settled classes on 54 of 62 (87%). Six of the eight left are bills the research classed b and the settled rule puts in c (two screening tests, a prior-approval rule, one drug, one food item, overpayment recovery from children). Against the rule itself, the labeler misses two: H.R. 7213, on noncitizens' eligibility, is still a, and H.R. 4457, ten years of funding for homelessness and housing grants, is c where the rule reads a.
  - **Random sample of 20** (seed 20261202), for Jared: every label reads as the settled rule would have it, by my reading.
  - **Fourth run (2 December 2026), with a1 tightened and the rule frozen:** 705 acts, 8 a1, 61 a2, 21 b and 615 c, 15 of them moved from the third run. Read against the rule:
    - Five of the eight a1 are full repeals, single public plans or public options. Two are debatable: H.R. 10498, a one-time payment to every taxpayer, and H.R. 6390, new housing credits.
    - **H.R. 6900 is a2 by the rule (Jared, 2 December 2026),** not a1. Its monthly child payment makes an existing credit universal, and its renter credit is a national program with a narrower purpose. The labeler had no summary and saw only the start of a 578,000-character text.
    - **Other misses.** H.R. 7213, citizens-only benefits, is a2 where the rule reads c, as in the second run. H.R. 4479, mortgage insurance for backyard units, and H.R. 608, a local demonstration, are a2 where the rule reads c. Aguilar's S. 2 amendment restoring the expanded premium subsidies is b where the rule reads a2. The misses fall on bills from both parties.
    - **Labels stand:** the labels file holds only what the labeler said, so the gate measures its misses; the researched records follow the rule as settled. DeLauro's built copy therefore cites H.R. 6900 as well as H.R. 6088, while her reference keeps H.R. 6088 only. Aguilar's miss only reorders her items.
  - Withdrawn amendments (9 of the 649) are dropped from `amendments.json`: a member who withdrew one no longer stands behind it.
- **Petitions** are bill file entries with their signers' Bioguide IDs and a reach class given when they are worded. A member who signed one gets it after their cosponsorships.
  - Of the 30 petitions of the 119th Congress, No. 3, 10, 12 and 13 pass the area test. No. 10's entry names the subsidy-extension event, so it is dropped for members who voted for the extension, as the protocol now says. No. 14 and No. 24 ride on vehicles whose substitutes come from the minority's leads on House Administration and Judiciary; their text was not found, and they are taken as outside the area.
- **Filed amendments** to the welfare floor bills are listed in `amendments.json` from the Rules Committee pages, with their sponsors, cosponsors and whether the House adopted them. Like bills, one is worded or skipped in the bill file only when the builder picks it.
  - Collected 1 December 2026: 649 of the 2,015 amendments on the 13 pages, those whose Rules summary names a coverage, cash, food or housing program or aid. The pages for H.R. 1968, passed under a closed rule, and H.R. 6644 were not found. The soft-drink amendment is the event itself and is left out.
  - Sponsors were matched to Bioguide IDs from Voteview's member list. The one adoption that matters was checked against the Clerk's roll calls (rotisserie chicken, 2026-145).
  - An adopted amendment counts as having moved.
  - A worded amendment to an event's own bill names that event and which way it pushes. It is dropped for a member whose vote on the event points the same way.
  - A worded amendment that carries the same proposal as a bill names that bill, and is dropped for a member who cites the bill.
- **Subsidy bills coded Taxation.** A bill coded Taxation is a candidate when its text amends section 36B of the tax code, the premium tax credit, whichever way. `records` reads the text through the bill source. A title search missed Schneider's H.R. 6016, and Congress.gov's full-text search answers automated requests with a bot check. The rule takes H.R. 6016 and leaves out the child tax credit bill H.R. 2763, as the area test does.
  - **Changed after the fourth gate (Jared, 7 December 2026): refundable credits for individuals and families count as income support.** A refundable credit pays people who owe no tax, the budget office scores that part as spending, and the earned income credit and the child tax credit are among the largest income-support programs. Leaving them out judged support by how it is paid, and the country pays more of its family support through the tax code than the countries it is compared with. A Taxation bill is now a candidate when its text also names section 24 or 32 or the subpart of refundable credits. Its wording passes over credits that are not income support (for businesses, developers, energy equipment, home improvements or savings), and floor amendments are judged the same way. In the saved cache this brings in 47 more bills, among them H.R. 2763 (207 members) and H.R. 2036, a caregiver credit with sponsors from both parties (143). The researched records follow the same rule: `picks` lists where it changes them, and a changed packet is rated again.
- **Rebuild of the 22 researched members first** (about $3): their built copies are rebuilt and placed before any new draw. If they miss the line, the mechanics are fixed before a fresh set is spent. Holding it is not a pass.
- **Frozen before the fourth draw (Jared, 2 December 2026):** the reach classes, the label prompt and the builder's ranking do not change once the 12 are drawn. If the fourth gate fails, a change to them needs a fifth held-out set. The rule was changed three times on 2 December after results on the same 22 members (the settled reach classes, the split of a, the tightening of a1), each for a stated reason; the fresh 12 are the test that this did not fit the rule to those 22.
- **Fourth held-out set: 12 members,** two from each of the third gate's six pools. Python's `random.Random(20261203)` runs the six pools in the third gate's order twice. All 22 members already researched are excluded, and a member already drawn leaves later pools. Drawn and researched before any of its built copies exist.
- **Drawn (2 December 2026),** after the rule was frozen. They are s42 to s53 in the key, and the pool size counts the members still eligible at that pick.

  | Round | Pool | Member | Pool size |
  |---|---|---|---|
  | 1 | Democratic rank-breaker | Adam Gray | 2 |
  | 1 | Democratic wing | Nanette Barragán | 88 |
  | 1 | Democratic centrist | Salud Carbajal | 12 |
  | 1 | Republican rank-breaker | Tom Kean Jr. | 14 |
  | 1 | Republican wing | Byron Donalds | 26 |
  | 1 | Republican centrist | David Joyce | 14 |
  | 2 | Democratic rank-breaker | Tom Suozzi | 1 |
  | 2 | Democratic wing | Adam Smith | 87 |
  | 2 | Democratic centrist | Scott Peters | 10 |
  | 2 | Republican rank-breaker | Brian Fitzpatrick | 12 |
  | 2 | Republican wing | Eric Burlison | 25 |
  | 2 | Republican centrist | Bryan Steil | 12 |

  Each member's group in the key is the caucus pool they were drawn from. For the two rank-breakers in no caucus pool, it comes from their own offices: Gray leads Blue Dog statements, and Kean announced he joined the Problem Solvers Caucus.
- **Checked before built copies:** the acts that can decide each new record are classed blind and added to the research file, and `npm run picks` reports no difference and no unclassed act before `records` builds any copy of the 12.
- **The line, fixed now:** a mean gap of 5 or less and none over 10, on all 34 members and on the 12 new members alone. Also, each party's mean signed gap over all 34 is between −3 and +3, since a mean of absolute gaps hides a lean toward one side. At the third gate it was −8.8 for Democrats and +2.2 for Republicans.
- **Outside check:** the NCPSSM rule, extended to the new members before placement. Their votes on 2025-70 (H.R. 1968) and 2026-154 (H.R. 7567) were read on 2 December 2026 from the Clerk's roll call files, the source Voteview copies. NCPSSM's side is no on both.
  - **New scores:** Barragán, Carbajal, Suozzi, Smith and Peters 100; Gray 50 (yes on 2026-154); Fitzpatrick 50 (no on 2026-154); Donalds, Joyce and Steil 0. Kean and Burlison missed 2026-154 and voted yes on 2025-70, so they score 0 whether a missed vote counts against them or is left out.
  - **Pairs the rule tests, all 34:** within each party, no member scored 50 may be placed more than 5 points above a member of the same party scored 100. Democrats at 50: Golden, Gluesenkamp Perez, Davis, Cuellar and Gray, against the other 13. Republicans scored 0 may not be placed more than 5 points above Garbarino or Fitzpatrick, both at 50.

**Rebuild of the 22 (2 December 2026), not a pass:** mean gap 3.0, against 7.4 at the third gate; one over 10, Ocasio-Cortez at −13. Pilots 3.7, the second set 2.7, the third set 2.3. Signed means: Democrats −0.9, Republicans +1.6. Exact copies 3.0. Outside check holds: Golden at 61, 4 above Harder at 57.
- **Ocasio-Cortez:** the builder takes the two bills that make the expanded premium subsidies permanent (H.R. 247, 165 cosponsors; H.R. 4849, 143), coded Taxation, where the research took the single public health plan (H.R. 3069, 118) and free school meals (H.R. 8798, 103). All four are class a, and the protocol breaks ties by cosponsors, so the builder follows the protocol; the research did not rank the Taxation-coded bills for her. Takano's copy takes H.R. 4849 in place of H.R. 8798 the same way.
- **Moved bills:** the builder orders moved bills by how far they got and then by whether they have a cost estimate, before cosponsors; the research ranked moved bills by reach and cosponsors only. So nine copies take bills such as pharmacist services (H.R. 3164, with an estimate) or a bill that passed the House (H.R. 965) over the three most-cosponsored moved Medicare bills.
- **DeLauro:** her stopgap funding bill that also changed the subsidies (H.R. 5450) is a spending bill by its title, which the builder leaves out.

**Researched records re-picked under the fourth labels (2 December 2026).** I simulated the builder on the cached lists for all 22 researched members and compared each result with the researched record.
- **Ocasio-Cortez:**
  - H.R. 247 replaces H.R. 8798 by cosponsors within a2.
  - Her own H.R. 10692 enters the record. It is coded Taxation and was introduced on 1 October 2026; the research had not applied the Taxation rule to her own bills.
  - Official acts come before influence, so her letter leaves the record. Her reference now holds the same acts as her built copy, so she no longer tests the builder.
- **Takano:** H.R. 4849 replaces H.R. 8798 the same way.
- **Golden, Davis and Bresnahan:** petition No. 13 (42 signers) replaces No. 12 (25). All three signed both. When No. 10 was left out, the research broke the tie the other way, against the rule that ties go to more cosponsors.
- **Order only:** H.R. 3069 and H.R. 114, both a1, now come before the a2 cosponsorships in the records of Ocasio-Cortez, Takano and Roy.
- **Unchanged by the labels:** the other 15. The differences left between researched and built records are those already described:
  - committee votes, influence and statements the builder cannot see (Roy, Clyde);
  - DeLauro's stopgap funding bill;
  - the rotisserie chicken proposal, cited as a bill in the research and as the adopted amendment in the builder (Harris, Hurd);
  - the order of tied items.
- **Withdrawn cosponsorships:** the builder does not check for them. Of the 20 bills that the 22 built copies cite as cosponsorships, only H.R. 3321 has a withdrawn cosponsor (19 cosponsors counting it, 18 without). Harris, Clyde and Perry cite it in both copies; Harris and Perry were original cosponsors, and Clyde joined four days later. Congress.gov's cosponsor page answers automated requests with a bot check, so Jared read it: Harris, Clyde and Perry are all current cosponsors, and Clyde joined on 13 May 2025. The withdrawn cosponsor is Biggs of Arizona, an original cosponsor who withdrew on 14 May 2025, so none of the 22 is affected. Whether Congress.gov's list of a member's cosponsorships includes withdrawn ones is still unchecked, and it matters for the full House.
- **Bill file:**
  - H.R. 6900 is worded for DeLauro's built copy.
  - H.R. 10692's wording now includes its state option for basic health plans, which is what makes it a2.

**Rebuild of the 22 under the fourth labels (2 December 2026), not a pass:** mean gap 2.8 (was 3.0), largest 7 (Harris −7, Pfluger +7), none over 10. Signed means: Democrats −0.3, Republicans +0.4. Ocasio-Cortez −3, was −13. Exact copies 3.2. Outside check holds: Golden at 61, Harder at 57.

**Reference picker and blind hand classes (Jared, 2 December 2026):**
- **Why.** The researched records were edited by hand at every rule change, and that week the edits twice missed part of a rule: the tie between petitions No. 12 and No. 13, and the Taxation rule for a member's own bills. The research had also classed only the bills that looked broad, so a shift in any class could reshuffle the picks.
- **`npm run picks`** applies the builder's ranking to each researched member's acts, using hand classes in `research/<category-id>.json` instead of the labeler's, and reports where a packet differs. It does not edit packets. Acts the builder cannot see (two committee votes, a spending bill, an amendment to a spending bill) are listed in the same file with their group, progress and class.
- **Hand classes:** 272 acts, every one that can change a researched record's acts or their order. Each was classed from its title, summary or text, without the member, and the classes were saved before they were compared with the labels. The blinding is partial: I had already seen the labels of a few acts, among them H.R. 6900, H.R. 7213 and H.R. 4457. My first list counted petitions as own acts and missed three acts in Aguilar's pool; `picks` found them, and they were classed the same way.
- **Agreement with the fourth labels:** 243 of 254 labeled acts (96%). The labeler is broader on 8 (H.R. 2512, 3762, 3787, 4206, 479, 6900, 7213, 9544) and narrower on 3 (H.R. 4457, 9877, Aguilar's S. 2 amendment).
- **Result:** all 22 researched records match the rule with the hand classes, and no act that can decide a pick lacks one. On the records as they stood before that day's fixes, `picks` flags each error found by hand: Ocasio-Cortez, Takano, Golden and Roy's order.

**Fourth held-out set researched (2 to 3 December 2026):**
- **Hand classes:** 110 acts, classed blind before any comparison. 38 of them already had labels, and 36 agree. The labeler is broader on H.R. 10415 (free meals for low-income college students: a2, hand c) and H.R. 1827 (an employer child care credit, which the area test drops anyway). On a second reading, H.R. 10415 is a national program with a narrower purpose, so a2 by the rule; Jared chose to follow the rule, as with H.R. 6900, which puts it first among Barragán's acts. The agreement figure is from the blind classes.
- **`picks` change:** an act without a class now counts as deciding only when the rule picks it, or would pick it with the top class. Before, every unmoved cosponsorship counted once fewer than three had moved: 46 of Smith's, none of which could outrank H.R. 3069. The 22 records and their classes are unchanged by this.
- **Bill file:** 75 skips and 31 wordings, following earlier entries:
  - homebuyer tax credits (H.R. 7216, 8677) fail the area test, as H.R. 2725 and 3308 did;
  - fraud enforcement (H.R. 10348, 2309, 10626) and provider payment rates (H.R. 2120, 8081, 5269, 2232) fail the test;
  - letting nurse practitioners sign off on services already covered (H.R. 1317) fails, while paying clinical social workers for services not covered before (H.R. 3808) passes, as Kiggans's H.R. 4185 did;
  - Steil's third cosponsorship slot stays empty: all 16 candidates fail.
- **Event rule:** Barragán's amendment to write the children's coverage protections into the budget bill (which the May version had put on hold), Carbajal's amendment to strike the state cost share, and Peters' two amendments to strike the work requirements point the same way as their votes and drop. Donalds' two amendments easing the cuts for states that had not expanded coverage point the other way and count. Carbajal's other amendment adds a doubling of food bank purchases and counts.
- **One item for a bill and the amendment that repeats it:** Gray (H.R. 4849), Barragán (H.R. 1901) and Fitzpatrick (H.R. 6501).
- **Influence and statements** come from the fixed searches of 2 December, plus letters found in any member's search for every member they name (the rule from the third set): Roy's letter (Donalds, Burlison), the CommonGround letter and the 21 October 2025 letter to the Speaker (Kean), and the March 2025 letter of 210 Democrats and the WISeR letter (Smith). Left out: a letter to Senate leaders found only by a later targeted search, Smith's 2022 delegation letter, Joyce's 118th Congress bill, Burlison's 2023 package and Peters' 2024 amendments. Joyce and Steil have statements only, and their records hold 11 items.
- **Correction to four earlier records:** the same cross-member rule gives Hurd the 21 October letter, and Cuellar, Takano and Harder the 210-member letter. Each replaces a statement, since influence ranks first. They were missed when the petition No. 10 ruling freed those slots. Their 284 saved comparisons are superseded and get rated again with the new packets.
- **Result:** `picks` finds all 34 researched records as the rule picks, and no deciding act without a class. Rating the 12 new packets and the 4 changed ones is 1,328 comparisons, about 2.7 million input tokens.

**Fourth gate (2 December 2026): no-go on the outside check; the line and the signed means hold.**
- **Runs (Jared):** rating 1,328 comparisons for the 12 new packets and the 4 corrected ones; labels for 214 acts; built copies of the 12, after one more act was worded (H.R. 7152) and one skipped (Barragán's amendment for food bank equipment); placement of the 12 copies.
- **The line holds:** mean gap 2.9 and largest 9.9 on all 34; 3.3 and 9.9 on the 12 alone. The 22 earlier members: 2.7 and 6.7.
- **Signed means hold:** Democrats −0.3, Republicans +1.2.
- **The 12, researched → built:** Gray 68 → 67, Barragán 71 → 77, Carbajal 61 → 58, Kean 40 → 40, Donalds 22 → 21, Joyce 37 → 40, Suozzi 62 → 58, Smith 81 → 77, Peters 56 → 58, Fitzpatrick 48 → 58, Burlison 7 → 10, Steil 31 → 31.
  - Fitzpatrick's +9.9 comes from his two budget law stances. The research says he voted for the first passage and against the final version; the builder sees only the final vote. The rest of his copy matches the research.
  - Barragán's +6.9: the labels put her own bills in another order, and her copy holds the same acts.
- **The outside check fails on 4 pairs, all Gray's:** Gray (NCPSSM 50) is placed 67, 9.5 points above Harder, Carbajal, Suozzi and Peters (100, all placed 58); the rule allows 5.
  - **The builder is not the cause:** Gray's copy is within 1 point of his researched record, and the two differ only in naming the amendment that repeats his bill. The researched scores break the same rule on 5 pairs (Gray over the same four, Golden over Peters).
  - **The disagreement:** NCPSSM marks Gray down for voting for the farm bill (2026-154). Its vote description says the bill makes the changes the Agriculture Department needs to carry out the budget law's food assistance cuts. The size rule weighs that bill at about zero (CBO: no net change in nutrition spending), so no record carries it. Gray ranks above the four because he sponsors the bill to make the expanded premium subsidies permanent and repeal the budget law's health changes, a change far larger than their own bills.
- **Investigation (Jared chose to look before deciding):**
  - **What the farm bill does to food assistance.** CRS's comparison with current law (R48918, 27 April 2026) finds no further change to its financing, benefit rules, or work and citizenship eligibility. The bill's food assistance changes are small and mostly widen access: a permanent ban on fees for routing benefits, a path to permanent online purchasing, more foods eligible for incentives, and a state option to contract out eligibility work when backlogged or error-prone. CBO's estimate shows no net change in direct spending. Democrats who voted no, such as McCollum, said it continued the budget law's cuts instead of restoring them, along with objections outside welfare. CRS does not bear out NCPSSM's description of changes needed to carry out the cuts.
  - **Both votes the check keeps were sized at about zero.** The 1 December sizing put H.R. 1968 (extenders offset by a Medicare sequester) and the farm bill at about 0 percent of their programs. The check therefore compares placements with exactly the votes the size rule leaves out. A member who parts from the party on those votes but backs a large change will break it whether the builder is right or not. Gray is that case, and Golden falls just inside the margin in his built copy (4.7) and breaks it in his researched record (7.2).
  - **Evidence:** CRS and CBO are primary and strong on what the bill does, though I read CRS's Title IV for the version as reported, and the House-passed changes were not itemized there. NCPSSM's vote description is an advocacy group's own account, strong on its position and weak on the bill's effect. McCollum's release is a member's own statement of her reasons.
  - **Across the full House** (Clerk files, 2 December 2026), the two votes score 202 Democrats 100 and 15 at 50, and 218 Republicans 0 and 4 at 50: Fitzpatrick, Garbarino, Massie and Hageman. Massie's 50 comes from voting against the March 2025 funding law, Hageman's from voting against the farm bill. On bills this small a no vote does not show which way a member leans on welfare, so a full-House check would bar every Republican scored 0 from sitting more than 5 points above Massie, right or wrong.
- **Decision (Jared, 2 December 2026, made after seeing the result):** the no-go stands on record, and the scorecard check stops being a gate. It is replaced by an audit after full placement: every member a scorecard ranks against their placement is listed, with what in their record explains it or the error that caused it. The builder's own tests, built against researched, held on the 12 fresh members, so full House placement goes ahead after the stability run and the merge.
- **Stability run (Jared, 2 December 2026):** all 94 reworded versions scored (4,802 comparisons). The mean move is 2.0 points and the largest 6 (Pfluger's version a), so none passes the 10-point limit. Rewording pulls records toward the middle: records scored 60 or more move −1.8 on average, those under 40 move +2.5, and the middle 0.
- **Full-House labels (Jared, 7 December 2026):** 1,670 acts in two batches (400, then 1,270), $7.27 in all, about $0.004 an act: 12 a1, 236 a2, 53 b and 1,369 c. No earlier label changed. The a2 share (14%, against 9% before) comes from the floor amendments: 151 of the 528 are a2 (29%), against 85 of the 1,142 bills (7%).
  - **The same text can get different classes.** Grouping acts whose wording overlaps by 80% or more gives 53 groups of near-identical acts; 7 of them (17 acts) are split. Making the enhanced premium credits permanent is b as the House amendment and a2 as the Senate-round amendment, and the earned income credit's prior-year income rule splits the same way; the rule reads both as a2 (as with Aguilar's S. 2 amendment). The other splits: the SNAP cut repeal (b, a2), prenatal coverage (a2, c), the Medicaid provider-tax limits by kind of provider (one a2, three c) and two premium-credit extensions (b, a2). All 17 are Democratic floor amendments.
  - **What it changes:** setting each split group to its higher class, or to its lower class, changes the cited acts of two members either way (Landsman with Sykes, or Landsman with Tlaib) and the order of acts in three or four others. No other record changes.
  - **Cause:** each label is one draw, and an act can fit two clauses of the rule. The batch results give each answer's reason. Amendments #5 and #54 to the budget bill sent identical text and got b and a2 in one batch. The b answers cite what all enrollees pay, the a2 answers the eligibility cap the text leaves out; the provider-tax answers split on one type of provider against financing for the whole program. The labeler deliberated before 455 of the 1,670 answers: 212 of 236 a2, 49 of 53 b, 10 of 12 a1 and 184 of 1,369 c. Of the 53 groups, the 27 with a deliberated answer split 7 times and the 26 without split none.
  - **Decision (Jared, 7 December 2026):** an act answered after deliberating is asked again until one class has two answers, and that class is its label. The prompt, the classes and the ranking stay frozen. The answers behind every label are saved in `runs/welfare-health/label-draws.jsonl`; 617 of the 2,589 were deliberated, and 611 of those are still candidates.
  - **Asked again (Jared, 7 December 2026):** 672 more answers, an estimated $3.60: 611 second answers, 57 third and 4 fourth. The second answer matched the first on 554 of 611 (91%), with no lean between draws (a2 to c 18, c to a2 13; b to a2 6, a2 to b 4; c to b 8, b to c 6). 33 labels changed; every act a record can cite is now settled, and 6 that none can cite keep one answer. Classes: 2,174 c, 79 b, 315 a2, 21 a1.
    - **The split groups:** the four provider-tax amendments and the two prenatal amendments are now all c, and the amendments making the expanded premium credits permanent, the earned income credit amendments and the food assistance repeals are all a2. Two premium-credit pairs stay split by their wording: a summary that says "enhanced" or "permanently" is a2, one that says only "extends the premium tax credits" is b.
    - **Against the hand classes:** agreement fell from 309 to 306 of 325, with none gained. H.R. 10415 (free meals for low-income college students) and H.R. 5705 (paying regional governments back for keeping the infant food program open in a shutdown) went from a2 to c, and H.R. 3480 (fertility treatment as a required benefit) from c to b. Each is a case the rule's clauses split; majority voting makes identical texts agree but did not bring the labels closer to the hand classes on this sample.
    - **Records:** 26 of the 432 members' builds change, 11 in the acts they cite (9 Democrats, 2 Republicans) and 15 in order only (11 Democrats, 4 Republicans). Most are Democrats because the unsteady labels sat mostly on Democratic floor amendments; both parties' acts went through the same procedure.


**Rollback / feature flag:** delete the copies and their answers.

### Ticket 6 — Full placement, one issue at a time

**User Story:**
As a reader, I need every member placed so that the chamber diagrams are full.

**Acceptance Criteria (checkbox-ready):**
- [ ] After Jared approves, one `place` run per issue (about $52 each).
- [ ] After each placement, an audit of every member whom the issue's outside scorecards rank against their placement, with the record evidence that explains it or the error found.
- [ ] `site/chambers.json` turns a chamber on only with Jared's approval, once it is placed on every published issue.

**Rollout:**
**Test plan:** each issue's report; the chamber preview.
**Legacy / migration handling:** members-elect stay held back until they have voted.

**Definition of done:** House and Senate published.
**Rollback / feature flag:** turn the chamber off in `site/chambers.json`.

### Ticket 7 — Label check

**User Story:**
As the owner of the labels, I need to know that Claude Code labels like the API labeler before its answers count, so that labeling can go on without API credit.

**Acceptance Criteria (checkbox-ready):**
- [ ] One Claude Code caller in `src/rater.ts` serves both the rating schema and the label schema, and reports deliberation from thinking tokens.
- [ ] The record builder can build one act's label text by its key, so `label` and `label-check` send text built the same way.
- [ ] `label-check` samples, asks, saves and resumes as in §4.3.7. It prints the three measures with their lines, the input tokens per answer, and whether the backup holds.
- [ ] Tests: the sample is fixed; the lines and the verdict on made-up answers; a changed act is asked again; a wrong model is refused; a missing thinking count is an error.
- [ ] README: the command, and how the check asks and decides, beside "Testing a backup rater". AGENTS.md: the command, and that it asks first.
- [ ] After Jared approves, one run on welfare-health: about 200 answers on the plan.

**Rollout:**
**Test plan:** unit tests with the Claude Code caller mocked; the first 5 answers of the real run read before it goes on.
**Legacy / migration handling:** none; nothing that exists changes.

**Definition of done:** the run's result is recorded under §4.3.7.
**Rollback / feature flag:** delete `label-check.jsonl`.

### Ticket 8 — Backup labeler

**User Story:**
As the owner of the labels, I need to label acts through Claude Code, so that records are not held back for lack of API credit.

**Acceptance Criteria (checkbox-ready):**
- [ ] `label-draws.jsonl` accepts an answer marked `"via": "claude-code"` with no batch id. Existing lines read as before.
- [ ] `label-backup` refuses until `label-check` holds and while a `label` batch is pending. It asks one act at a time, saves each answer and rewrites the labels as it goes, and resumes after a stop.
- [ ] Tests: both refusals; the asking-again rule over answers from both routes; resuming after a stop.
- [ ] README and AGENTS.md: the command, and that it asks first.
- [ ] After Jared approves, one run on welfare-health settles H.R. 2763.

**Rollout:**
**Test plan:** unit tests; after the run, `records -- welfare-health preview all` lists no act to label.
**Legacy / migration handling:** the API's answers stay as they are.

**Definition of done:** H.R. 2763 is settled, and the 207 records it held back can be written.
**Rollback / feature flag:** revert the commit that added the answers; the labels come back with it.

---

## 6. Rollout plan

### 6.1 Release strategy

Tickets 1 to 4 merge with no paid run and no change to the site. Ticket 5 is one small paid run on welfare and health. Ticket 6 runs issue by issue across two billing cycles: welfare and health and economics first, then immigration and environment.

### 6.2 Operational readiness

Each run's report shows its calibration and its order agreement before anything is published. The chamber preview is checked before a chamber is turned on.

### 6.3 Rollback triggers

- The pilot copies miss the calibration line: stop before Ticket 6 and revisit what built records include.
- A full run's order agreement falls below 93%: hold that issue's chamber off.
- A blinding failure is found in a bill's text: fix it, re-place the records that used it, and hold the chamber off until then.
- The label check fails: stop `label-backup` and label through the API.

---

## 7. Appendix

### A. Alternatives considered

| Option | Pros | Cons | Why not chosen |
|--------|------|------|----------------|
| Votes on events only | No bill work | Missed calibration on welfare: mean gap 9.8, largest 26 | Fails the gate |
| Votes plus a short flagship-bill list | Little wording work | The same vote-built copies; few members touch any one flagship bill | Fails the gate |
| Interest-group scorecards as events | Ready-made vote lists | The groups pick votes by side, which smuggles in their labels | Conflicts with evidence over labels |
| Roll-call ideal points (DW-NOMINATE) as input | Free, covers everyone | An outside measure, one general dimension, not per issue | Cross-check only |
| Research every member by hand | Matches the pilot records | Hours per record × about 2,100 records | Cost in time |
| A language model researching each member on the web | Covers statements and influence | Hard to source, audit and blind at scale; costly | Revisit after this pipeline |
| Jared writes every bill's text by hand | No shared drafting style | Up to 12 items for each of about 525 members per issue, many of them different bills | Cost in time; the model drafts and Jared reviews a sample |
| Prefer bills that split the member's party | Tells members apart better | Picks evidence for difference, not consequence | Most consequential first |
| A tie-break-only backup labeler: at most one Claude Code answer an act, never its first | No check needed, since every settled class keeps an API answer; small | Every new act's first answer still needs API credit | Jared chose the full backup with a check |

### B. Reference tables / mappings

| Item | Count or rate | Source |
|---|---|---|
| Congress.gov API limit | 5,000 requests an hour; 250 results a page | [api.congress.gov](https://github.com/LibraryOfCongress/api.congress.gov) |
| Placement cost | $3.25 for 660 comparisons | Welfare placement run, 26 November 2026 |
| Comparisons per full issue | about 10,500 | 525 records × 20 |

### C. Operational runbook notes

Build, check, calibrate, then place, one issue at a time, with each paid step approved first.

### D. References

- [Member endpoints](https://github.com/LibraryOfCongress/api.congress.gov/blob/main/Documentation/MemberEndpoint.md) and [bill endpoints](https://github.com/LibraryOfCongress/api.congress.gov/blob/main/Documentation/BillEndpoint.md), Congress.gov API documentation
- Research doc, "Count-matched placement: results"
