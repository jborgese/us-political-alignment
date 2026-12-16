# us-political-alignment

Places US House members, foreign parties, and House caucuses on one scale per issue category. A language model compares two anonymous evidence records at a time and says which one fits the category's question better. The tool turns those answers into scores, with written anchor records fixing the ends of the scale.

The rater never sees a name, a party, a record id, or a source.

## Setup

Node.js 22.18 or newer and npm 10.

```bash
npm ci
cp .env.example .env   # then set ANTHROPIC_API_KEY and RATER_MODEL, and CONGRESS_API_KEY for votes and bills
```

Only `rate`, `stability`, `place`, `votes`, and the backup commands (`rate-backup`, `stability-backup`, `place-backup`, `rater-check`, and `label-backup`) need the `.env` file; the backup commands read `RATER_MODEL` and `CLAUDE_CONFIG_DIR` from it.

## Commands

| Command | What it does | Network |
|---|---|---|
| `npm run check -- welfare-health` | Validates the category, its packets, and the key. Lists what is missing and how much is left to rate. | No |
| `npm run rate -- welfare-health` | Submits the unrated pairs as one batch, or collects the answers of the batch it submitted earlier. | Yes, paid |
| `npm run stability -- welfare-health` | Does the same for the reworded versions of the category's records. See [Testing the wording](#testing-the-wording). | Yes, paid |
| `npm run place -- welfare-health` | Does the same for records placed on the finished scale. See [Placing records on a finished scale](#placing-records-on-a-finished-scale). | Yes, paid |
| `npm run place-backup -- welfare-health` | Places records through Claude Code on your Claude plan once it has passed the close-pair check. See [Placing records on a finished scale](#placing-records-on-a-finished-scale). | Yes, Claude plan |
| `npm run rate-backup -- welfare-health` | Rates the pairs a small change left unrated through Claude Code on your Claude plan. See [Re-rating a change through Claude Code](#re-rating-a-change-through-claude-code). | Yes, Claude plan |
| `npm run stability-backup -- welfare-health` | Rates the reworded versions the change touched through Claude Code on your Claude plan. See [Re-rating a change through Claude Code](#re-rating-a-change-through-claude-code). | Yes, Claude plan |
| `npm run report -- welfare-health` | Writes `report.md` and `spot-check.md` under `runs/welfare-health/`. | No |
| `npm run site` | Writes the public pages to `dist/` from the saved runs: an overview and one page per published category. | No |
| `npm run votes -- preview` | Reads the House and Senate roll calls that events name, and recent passage votes, and prints what it would change. `write [dir]` changes the records and writes `pr.md` and `issue.md` to `dir`. See [Listening for roll calls](#listening-for-roll-calls). | Yes, free key |
| `npm run bills -- welfare-health` | Lists the bills each House member in `key.json` sponsored and cosponsored in the category's policy areas. See [Listing members' bills](#listing-members-bills). | Yes, free key |
| `npm run records -- welfare-health preview` | Builds a record for each member with a researched one, from their votes on events and their bills; `write` saves them, and `all` builds every House member. See [Building members' records](#building-members-records). | Yes, free key |
| `npm run label -- welfare-health` | Submits the acts `records` listed as needing a label to the Anthropic API as a batch, or collects an earlier batch into `labels/welfare-health.json`. See [Building members' records](#building-members-records). | Yes, paid |
| `npm run picks -- welfare-health` | Checks the official acts in each researched member's record against the builder's rule, using classes given by hand. See [Checking researched records](#checking-researched-records). | Yes, free key |
| `npm run rater-check -- welfare-health` | Asks Claude Code on your Claude plan to rate a fixed sample of pairs again, and measures how often it agrees with the API rater. See [Testing a backup rater](#testing-a-backup-rater). | Yes, Claude plan |
| `npm run label-check -- welfare-health` | Asks Claude Code on your Claude plan to label a fixed sample of acts the API labeler has answered, and measures how often it agrees. See [Testing a backup labeler](#testing-a-backup-labeler). | Yes, Claude plan and free key |
| `npm run label-backup -- welfare-health` | Labels the acts `records` listed through Claude Code on your Claude plan once it has passed the label check. See [Testing a backup labeler](#testing-a-backup-labeler). | Yes, Claude plan and free key |
| `npm run label-set-aside -- welfare-health preview` | After a change to the category's `labels` block, shows which saved label answers were given under other instructions; `write` moves them to `label-draws-superseded.jsonl` and rebuilds `labels/welfare-health.json` from the answers left. See [Changing things after a run has started](#changing-things-after-a-run-has-started). | No |
| `npm test` | Runs the tests. | No |
| `npm run typecheck` | Type-checks the source. | No |

`rate` uses the batch interface, which costs half as much as live calls and answers later, usually within the hour. Run it once to submit and again to collect; it tells you which of the two it did. A comparison that failed is submitted again on the next run. The pilot has 24 records, which is 552 comparisons.

To spend less before a full run:

- `check` prints how many comparisons are left and roughly how many input tokens they hold, for the category and for its reworded versions.
- `npm run rate -- welfare-health 30` submits only the first 30. They include the anchors, so the report's checks on a sample show early whether the scale is sound. `stability` takes the same limit.

## Files

| Path | Holds |
|---|---|
| `categories/<category-id>.json` | The question, the two ends of the scale, the slots every record fills, the anchor records listed from the high end to the low end, and optionally a `weighing` rule that replaces the default in the rater's instructions, and a `labels` block: the sentence, four reach classes and rule the labeler sorts the issue's acts by |
| `amendments.json` | Amendments filed to the floor bills that carry a category's program changes, keyed like `119-hr-7567-a272` from the Rules Committee pages, with the floor bill, any events it carries, the sponsor's and cosponsors' Bioguide IDs, whether the House adopted it, its summary and its sources |
| `bills/<category-id>.json` | Optional. Each bill, amendment or petition (`119-petition-10`) a built record may cite, worded once and blinded, with its slot, its progress (`introduced`, `reported`, `passed-chamber` or `law`) and its sources, or marked `{ "skip": "<reason>" }` when it is not about the issue. A petition adds its `reach` and `signers`; an act on an event's bill adds the `event` and its `way`; an amendment that repeats a bill adds `sameAs`. `check` refuses a revealing term or an unknown slot in a wording |
| `events/<category-id>.json` | For each legislature, the program changes of the period, each worded once |
| `key.json` | The name and legislature behind each blinded id, each member's roll call ID and party, and the terms no record may contain |
| `labels/<category-id>.json` | The reach class, `a1`, `a2`, `b` or `c`, of each act a built record may cite, written by `label` or `label-backup`, or rebuilt by `label-set-aside`, from the answers in `runs/<category-id>/label-draws.jsonl` |
| `packets/<category-id>/<subject-id>.json` | The evidence for one subject in one category |
| `placements/<category-id>/<subject-id>.json` | The evidence for one subject placed on the finished scale rather than rated into it |
| `research/<category-id>.json` | The reach class given by hand to each act that can change a researched record's acts, and each member's official acts the builder cannot see, read by `picks` |
| `rewordings/<category-id>/<version>.json` | One more wording of each record under test, with the same facts |
| `votes.json` | The Congress.gov policy areas that file a passage vote under each category in the listener's issue, and that `bills` filters members' bills by; and `textAreas`, further areas whose bills `records` takes when their text matches a pattern |
| `systems/<category-id>.json` | Optional. The policy figures that place each country's own system on a separate scale on the site; never sent to the rater. See [The site](#the-site) |
| `runs/<category-id>/comparisons.jsonl` | One saved answer per line |
| `runs/<category-id>/stability.jsonl` | One saved answer per line for the reworded versions |
| `runs/<category-id>/panel.json` | The records every placed record is compared with, chosen on the first `place` run |
| `runs/<category-id>/placements.jsonl` | One saved answer per line for the placed records |
| `runs/<category-id>/rater-check.jsonl` | One answer per line from Claude Code, for the backup rater test |
| `runs/<category-id>/label-draws-superseded.jsonl` | The labeler's answers set aside, because the act's text changed or the category's label instructions did; kept as a record; nothing reads them |
| `runs/<category-id>/label-check.jsonl` | One answer per line from Claude Code, for the backup labeler test |
| `runs/<category-id>/report.md` | Scores with names |
| `runs/<category-id>/spot-check.md` | Ten random pairs with no names or ids, for a human to judge |

## Writing evidence

Four rules keep a record's place on the scale from depending on how its evidence was written. `check` enforces the first three.

1. **Same slots for every record.** The category file lists the slots. A record fills each slot or names it in `emptySlots`, and the rater then reads "No recorded act" there. `check` refuses a record that does neither, or both.
2. **Same events for every record from one legislature.** The events file lists the program changes of the period for each legislature. Choose them by the size in the official cost estimate, before looking at how anyone voted. Every record from that legislature takes a stance on each one or names it in `noPosition` when it had neither a vote nor a stated position, and the rater then reads nothing for that event. `check` refuses a record that does neither, or both.
3. **One wording per event.** The wording lives in the events file. A record supplies only its stance, and the tool joins the two. Records can then differ in what they did, never in how a measure is described.
4. **Size and reach as shares.** Say what a measure changes as a share of the program's funding, of residents, or of recipients. Take the figure from the official estimate, and say so in the text when it comes from anywhere else. Use no adjective for size: "by about 14 percent", not "deeply". This rule is checked by reading, not by the tool.

### Events

```json
{
  "legislatures": [
    {
      "id": "sample-house",
      "events": [
        {
          "id": "budget-law-health",
          "slot": "changes-health",
          "text": "a budget law that reduced national funding for public health coverage for low-income residents by about 14 percent over ten years",
          "sources": ["https://example.org/roll-call/123", "https://example.org/cost-estimate"]
        }
      ]
    }
  ]
}
```

- The rater reads `<stance> <text>.`, so begin the text with "a" or "the" and leave off the final period.
- One vote that changes two programs is two events with the same stance, one in each slot.
- A subject's `legislature` in `key.json` picks its events.
- An event of `us-house` or `us-senate` names its vote in `rollCall`, as `{ "congress": 119, "session": 1, "number": 190 }`. Use the vote where Yea means for the text: passage, concurring, or the conference report, never a motion to recommit. Members' stances on it then come from the roll call (see [Listening for roll calls](#listening-for-roll-calls)).

### Packets

Name the file after the subject's id in `key.json`, for example `packets/welfare-health/s05.json`.

```json
{
  "items": [
    {
      "slot": "changes-health",
      "tier": "official_act",
      "text": "Voted for an amendment to restore public health coverage for low-income residents.",
      "sources": ["https://example.org/roll-call/123"]
    },
    { "event": "budget-law-health", "stance": "Voted against" },
    {
      "slot": "seeks",
      "tier": "statement",
      "text": "Announced the intention to introduce a bill extending public health coverage to all residents.",
      "sources": ["https://example.org/press/456"]
    }
  ],
  "emptySlots": ["changes-income"]
}
```

An item is either a stance on an event or a free item with its own slot, tier, text, and sources. A stance takes the event's slot and counts as an official act, unless it gives a `tier` of its own for a position the record stated or pressed for without a vote. Give a stance its own `sources` when the event's sources do not show how this subject acted.

**Tiers**

- `official_act`: a recorded use of official power, such as a vote, a sponsored bill, or a policy enacted in government.
- `influence`: an endorsement, or public pressure on other officials.
- `statement`: a statement about an act taken or intended. Talk that is tied to no act stays out.

The rater uses tiers only inside one record, where its own items point in opposite directions. Between two records it compares the positions their evidence shows, so a record of statements is not placed below a record of votes for that reason alone.

**Rules for the text**

- Every free item needs at least one link in `sources`: the record of the act, and a second link when the first does not say what the act does. Sources are for you and for audits; they are never sent to the rater.
- Describe what an act does, not what it is called. Write "public health coverage for people over 65", not the program's name.
- Leave out every name of a person, party, country, region, institution, office, program, and currency. `check` refuses a record that contains a term from `key.json`, but the list is a starting point, so read each record for tells the list does not have.
- Use "they" for the subject. Gendered pronouns give the person away.
- Use words that fit any system: "regional governments" and "national", not "states" and "federal"; "legislator", "head of government", "legislative term".
- Use US spelling and plain international wording everywhere: "retirees", "recipients", "supplement". Spelling and idiom give the country away.
- For a party, start each official act with "In government," when it enacted the policy while governing.
- For a caucus, file votes its members cast as a bloc under `official_act`, and positions it published to press its party under `influence`.
- In the slots for what a record keeps in place, describe the guarantee in the same words for every record from one country, and say who it covers.
- Use at most 12 items, chosen for consequence, not for recency or volume. A long record must not win by length.
- Use the same window for every subject: acts from 3 January 2025 onward. One exception: a national party's platform adopted before the window may serve as its baseline, but only alongside acts in the window that affirm or adjust it, and the record says which.
- When a subject has no usable evidence in a category, save `{ "items": [] }`. The subject is left out of the rating and listed in the report.
- Collect a record's own pushes for change, not only its stances on the events: bills it introduced or cosponsored, amendments it moved or voted for, motions it carried. A party out of government gets to vote only on what the government brings, so without these the rater sees its opponents' agenda instead of its own.

### Members-elect

A member-elect has no record in the legislature yet. Give their subject `"provisional": true` in `key.json`, and put their packets in `placements/<category-id>/`: `check` refuses a provisional subject in `packets/`, so the scale is built only from records of people in office. Every rule above applies, with these additions:

- Acts from a prior office, such as a regional legislature or a city council, are official acts. Say the level they were taken at: "As a regional legislator, sponsored a bill …".
- Campaign positions count only as statements of an intended act: "Pledged to vote against …", "Said they would introduce …". Talk tied to no act stays out, as for every record.
- On each event of their legislature, give a `statement`-tier stance where they said how they would have voted, and list the event under `noPosition` otherwise.
- A provisional record is held back when it has fewer than 3 items that are official acts or statements, instead of fewer than 3 official acts. It is not held back for an empty required slot: those slots hold what a record keeps in place, and a member-elect has not yet voted on that. The other reasons to hold a record back apply unchanged.
- The provisional label ends with their first session in the legislature. Give the subject `"firstCongress"`, the Congress they were elected to, and the vote listener removes the label once that Congress's second session holds a roll call. The record is then rebuilt from their acts there and placed again.

## Reading the report

`report.md` opens with three checks.

- **Anchors in order.** The anchors must come out in the order they were written. When they do not, the scale is not valid and the report withholds every score.
- **Agreement across orders.** Each pair is rated twice, once in each order. A low share means the rater's answers depend on presentation.
- **First-listed wins.** A share far from 50% means position bias.

Then compare the foreign parties' order with the Chapel Hill expert survey on the matching variable, such as `immigrate_policy` for immigration or `lrecon` for economics. The survey measures stated positions and the scale measures acts in the period, so single disagreements can be real. A run of reversals, especially between parties in and out of government, means the rater is scoring power to act rather than position: check the weighing and the opposition records before publishing.

When some of a category's answers came from Claude Code instead of the API, `report.md` adds a section, "Claude Code as a stand-in": how many comparisons in the scale, the wording test and the placements it answered, the Claude Code version and config folder id behind them, the close-pair check under each, the after-run check on the changed pairs with the figures it reports, and the mean input tokens per answer and how far they run beyond the request. A category with no Claude Code answers has no such section.

Scores run from 0 at the low anchor to 100 at the high anchor. A subject can score outside that range.

Give `spot-check.md` to someone who has not opened `report.md` or `key.json`. They judge each pair, then open the rater's answer under it.

## Testing the wording

A record's score should come from its facts, not from how they were phrased. The stability test rates other wordings of the same record and measures how far the score moves.

- Each file in `rewordings/<category-id>/` is one version. Under `records` it gives, for each record it rewords, one text for each item of that record's packet, in the packet's order: the new text of an item, or the new stance where the item is a stance on an event. Under `events` it gives, by legislature, the new wording of each event those stances refer to, so a version still words each event once.
- A rewording keeps the slot, tier, and sources of the item it replaces. `check` refuses a rewording that contains a revealing term, changes the digits of a number, or repeats the original wording. It cannot check a number written as a word, so read those yourself.
- `npm run stability -- <category-id>` rates each reworded version once against every other record's original, with the model that rated the category. A version that then moves more than 6 points is rated in the other order too, in a later batch, so the same command runs until it reports nothing left. Tested on the four published categories, this changed no verdict and needs about half the comparisons of rating both orders. Its answers go to `stability.jsonl`, so the category's own run is not touched. It refuses to start until the category itself is fully rated.
- A reworded version's score is the one its record would have had with that wording in its place: the record's own comparisons are swapped for the version's and the scale is fitted again.
- A record fails when any version scores more than 10 points from the record's own score. The largest move between two runs of the pilot was 5 points, so the line sits at twice the noise seen so far.
- `report.md` lists each version's score. Nothing is shown or held back for a record until every one of its versions is fully rated.

The pilot rewords each of the 18 records on the page twice, which is 1,656 comparisons.

## Placing records on a finished scale

Rating every pair costs more with each record added, so records beyond a category's own set are placed on its finished scale instead.

- A file in `placements/<category-id>/` follows the packet format and the same rules: `check` refuses a revealing term, an unanswered slot, or a missing stance, and refuses a subject that also has a file in `packets/`.
- A file named `<subject-id>.<label>.json`, such as `s01.votes.json`, is a calibration copy of a subject already on the scale: other evidence for the same subject, scored beside its own record to test how that evidence is built.
- The first `npm run place -- <category-id>` saves a panel to `panel.json`: 10 of the scale's records, evenly spaced by score from the high anchor to the low one, leaving out records held back from the site. The panel stays fixed after that, so later placements stay comparable.
- Each placed record is rated against each panel member in both orders, which is 20 comparisons per placed record, with the model that rated the category. Placed records are never compared with each other, and the category's own run is not touched. It refuses to start until the category is fully rated with its anchors in order.
- A panel member with more items than the placed record is cut to as many: official acts first, then influence, then statements, with its own items before its stances on shared events, in file order. The placed record is still scored against the member's full score. A record with few items drifts toward the middle when it faces fuller ones, so it faces records as thin as itself. In `placements.jsonl` a cut member's id ends in `~` and its item count, such as `s03~3`.
- `npm run place-backup -- <category-id> [limit]` does the same through Claude Code on your Claude plan instead of the batch API. Run it with the same `CLAUDE_CONFIG_DIR` as [the backup rater check](#testing-a-backup-rater).
  - It refuses until the backup gate holds (see [Testing a backup rater](#testing-a-backup-rater)), and it collects any batch `place` submitted before rating anything.
  - It asks one comparison at a time and saves each answer as it arrives, marked `"via": "claude-code"` in `placements.jsonl`. A run stopped by a usage limit or by hand picks up where it left off.
- The report shows each placed record's score, and each calibration copy's gap from its subject's score.

## Testing a backup rater

The API rater costs money. Claude Code, signed in to a Claude plan, can rate without API credit, but it adds context of its own to every call, so its answers have to be checked against the API rater's before any of them count.

1. Install Claude Code. Sign in to the plan you want the check to use in a config folder of its own, so no other login on the machine is used by mistake: `CLAUDE_CONFIG_DIR=~/.claude-rater claude auth login`, with the browser signed in to that account. The config folder is required, and it may not be `~/.claude`, your own login: the commands refuse to run without `CLAUDE_CONFIG_DIR` (set it in `.env`, as `.env.example` shows) or with it pointing at `~/.claude`. The first run writes a random id to a file named `rater-id` in that folder. Run files record that id, never the folder's path.
2. Start `CLAUDE_CONFIG_DIR=~/.claude-rater claude` and type `/usage`. Its meters should match that account's usage in the Claude app. `claude auth status` is not enough: on the first run it printed one account's email while `/usage` showed another account's meters.
3. Run `CLAUDE_CONFIG_DIR=~/.claude-rater npm run rater-check -- <category-id>`. It takes 100 pairs that the API rated in both orders, chosen by a fixed hash so every run takes the same ones, and asks Claude Code for both orders of each: 200 answers. A number after the category id, such as `25`, takes that many pairs instead.
4. Each line it prints says whether that answer matches the API rater's and how many input tokens Claude Code used. Stop it if the first lines look wrong. Answers took about 5 seconds each on the first run.

How it asks:

- It sends the same instructions and records as `rate`, one call at a time, at `medium` effort (the API's default for Claude Opus 5.5), with no tools and no plugins, hooks or MCP servers.
- It passes Claude Code only `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR` and `CLAUDE_CONFIG_DIR`, plus `DISABLE_AUTOUPDATER=1`. Nothing else reaches it, so an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in your shell or `.env` never does.
- Each call runs in a new empty folder. Claude Code tells the model its working folder, and the repo's folder name would tell the rater the records are about US politics.
- Every answer carries a fingerprint: the Claude Code version, the config folder's id, the models that wrote it with their output tokens, and its token counts. The run stops, saving nothing, when a model other than `RATER_MODEL` writes part of an answer. The fingerprint is how the gate tells whether the current Claude Code and config folder took an answer. Answers saved before it existed still load and still count as answers, but no gate counts them.
- To keep the version steady, set `RATER_CLAUDE` to a pinned copy of Claude Code. Claude Code prunes `~/.local/share/claude/versions/`, so copy the binary out of it to a folder of its own and point `RATER_CLAUDE` at the copy. A very old copy may stop working. With `RATER_CLAUDE` empty, the run uses `claude` on the `PATH`.
- Answers go to `rater-check.jsonl` as they arrive, so a run stopped by a usage limit or by hand resumes where it left off. A record that has changed since its answer is asked again. It refuses a `RATER_MODEL` other than the one that rated the category.
- Every `rater-check` mode compares with the API's answers only, never with a backup answer, and asks only for orders the API answered.
- The gate for `place-backup`, and for `rate-backup` and `stability-backup`, has three parts: the category is published in `site/categories.json`, its API core has at least 100 close pairs, and `rater-check <category-id> close` holds on that core under the current Claude Code version and config folder. The 100-pair minimum refuses economics, immigration and environment today, whose cores have 45, 57 and 52 close pairs.
- The context limit stops a run when a call's input tokens, less what the same request would take through the API, come to more than 1.25 times the mean of the same figure over the check's counted answers. A new `CLAUDE.md`, plugin or built-in context in the config folder shows up there.
- Each call adds Claude Code's own context to the request: its instructions, a description of the machine, and the date. From a fresh config folder it was about 1,400 tokens per call (3,405 against 1,966 in an API request). In the cloud session where the check was built, with plugins and other tools installed, it was about 14,000.

The backup holds when both of these come within 5 points of how often the API rater chose the same record in both orders on the same pairs:

- how often its answers match the API rater's, and
- how often it chooses the same record in both orders itself.

The line follows the API rater because a rater exactly as steady as the API rater should match it about as often as the API rater matches itself across orders: both compare two separate answers about the same pair. How often the API rater agrees with itself depends on how close the pair is. Across welfare-health's pairs it chose the same record in both orders for 98.6% (1,208 of 1,225). For pairs less than 10 points apart the figure was 92.6% (212 of 229), and for pairs less than 3 points apart 72.7% (40 of 55). A fixed line of 95% would fail even a perfect copy on close pairs.

`npm run rater-check -- <category-id> close` asks both orders of every close pair of the category's API core. The core is the part of the scale the API rated in full: every pair of its records has an API answer in both orders, and its anchors come out in order when it is fitted on those answers alone. A close pair is two core records less than 10 points apart on the core's own 0 to 100 scale. On a scale the API rated in full, the core is the whole scale: for welfare-health that is 229 pairs and 458 answers. On the changed welfare-health branch the core is 42 of 50 records with 157 close pairs, and the check needs about 314 answers (about 1.1 million input tokens). Only answers under the current Claude Code version and config folder count, so the answers of the 5 and 6 December runs, which carry no fingerprint, no longer count and the first backup run needs a fresh close check. Close pairs matter most for placement, because a placed record's score rests mostly on the panel records nearest to it.

How often the check gets it wrong was simulated on 12 December 2026, treating each answer as a separate draw on its pair, 3,000 trials per rater. It ignores any lean toward the first-listed record. Each simulated rater answers the core's close pairs in both orders, and the trial passes when the check's line holds. On each pair, the rater picks the record the core scores higher with probability p.

- **A rater as good as the API rater:** p² + (1 − p)² equals how often the API chose the same record in both orders among core pairs that far apart, in 2-point bins. Where that share is below 0.5, p is 0.5.
- **A coin flip within 5 points:** p is 0.5 on pairs less than 5 points apart, and as good as the API rater elsewhere.
- **Twice the toss-ups:** p is 0.5 on the closest pairs until pairs at 0.5 are twice the share on which the API split across orders, and as good as the API rater elsewhere.
- **Mid-scale 10 points higher:** a rater as steady as the API rater, except that records scoring 40 to 70 count as 10 points higher: p is taken from the API's bins as for the first rater, but the preferred record is the one with the higher shifted score. The spec's literal version, with p from the Bradley-Terry odds of the shifted scores, fails every trial even with no shift, so it measures noise and not the shift.

| Core | Pairs checked | As good as the API rater | Coin flip within 5 points | Twice the toss-ups | Mid-scale 10 points higher, as steady as the API rater |
|---|---|---|---|---|---|
| Welfare-health, changed branch (42 records) | 157 | 100% | 0% | 97.6% | 59.6% |
| Welfare-health, full scale (50 records) | 229 | 100% | 0% | 99.8% | 31.5% |
| Economics | 100 | 99.1% | 31.7% | 85.4% | 51.8% |
| Immigration | 100 | 98.9% | 45.0% | 91.0% | 77.1% |
| Environment | 100 | 99.6% | 18.8% | 92.7% | 83.0% |

- On welfare-health the check catches a gross failure on close pairs, such as a coin flip within 5 points, but not a modestly noisier one: a rater with twice the toss-ups still passes nearly every time. By this definition that rater adds few toss-ups on welfare-health (about 1.45 times the API's expected splits on the changed branch), so it is only modestly noisier. The check also often misses a 10-point mid-scale bias on these cores: it passes it 59.6% and 31.5% on welfare-health, 51.8% on economics, and 77.1% and 83.0% on immigration and environment.
- Economics, immigration and environment have only 45, 57 and 52 close pairs, so the simulation used each core's closest 100 pairs, which reach about 17 to 18 points apart. Their figures show why the gate refuses them: a coin flip within 5 points still passes 19% to 45% of the time.
- The 5 December simulation put twice the toss-ups at about a 5% pass on welfare-health because it counted 4 times the split pairs as toss-ups at 0.5. Its other figures stand: a rater as good as the API rater failed by bad luck under 0.1% of the time on 100 random pairs and about 2% on 25, and a rater that reverses 1 pair in 10 failed about 93% of the time.

The first run, on welfare-health on 5 December 2026, held. It was judged by the earlier fixed line of 95%; by the line above it would have needed 94%.

- 198 of 200 answers matched the API rater's (99%), and 99 of 100 pairs got the same record in both orders. The API rater also managed 99 of 100 on these pairs.
- Both answers that differed were on pairs less than 3 points apart. On one of them, the API rater had itself chosen differently in the two orders.
- 14 of the sampled pairs were less than 10 points apart, and 26 of their 28 answers matched. That is too few close pairs to measure close-pair agreement on its own.

The close-pair run, on welfare-health on 5 and 6 December 2026, held too:

- 434 of 458 answers matched the API rater's (94.8%). It chose the same record in both orders for 214 of 229 pairs (93.4%). The API rater did so for 92.6% of these pairs, so the line was 87.6%.
- Agreement fell as pairs got closer: 93 of 110 answers matched on pairs under 3 points apart, 89 of 94 on pairs 3 to 5 points apart, and 252 of 254 on pairs 5 to 10 points apart.
- It showed no lean:
  - It chose the first-listed record 52.0% of the time, against the API rater's 51.1% on the same orders.
  - The scale was refitted with its answers in place of the API rater's on every close pair. Records moved 0.8 points on average and 3.0 at most, and the average signed move was −0.05 points.

## Re-rating a change through Claude Code

Use this when you have changed a few records in a scale that is published and was rated by the API, and the API is not available to re-rate them. For a large change, or a category that was never rated by the API, wait for the API.

1. Run `npm run rater-check -- <category-id> close`, and continue only if it holds. See [Testing a backup rater](#testing-a-backup-rater).
2. Run `npm run rate-backup -- <category-id>`. It rates the pairs the change left unrated, one at a time, and saves each answer as it arrives, marked `"via": "claude-code"` in `comparisons.jsonl`.
3. Run `npm run stability-backup -- <category-id>`. It needs the scale fully rated first.

The limits:

- Both commands run with the same `CLAUDE_CONFIG_DIR` as [the close check](#testing-a-backup-rater), and refuse until the backup gate holds: the category is published, its API core has at least 100 close pairs, and `rater-check <category-id> close` holds under the current Claude Code version and config folder.
- `rate-backup` refuses a change that would leave more than a third of the scale's comparisons from Claude Code, counting earlier backup answers.
- `rate-backup` rates a record through Claude Code once. If a backup run first rated a record's previous version, `rate-backup` refuses the run: that record waits for the API.

`stability-backup` rates the reworded versions of the changed records, and the comparisons of any other reworded version with a changed record. It also rates the other order of a version that has a Claude Code answer and moves more than 6 points. Everything else waits for the API: the output says how many comparisons wait, and `stability` rates them later. Until it does, `report` and `site` refuse the category (see below).

After a backup run, `report` runs a second check on the pairs with a changed record: the backup's agreement across orders must be at least the API's expected agreement at the same distances (2-point bins) less 5 points. `report` and `site` refuse a published category whose backup answers fail that check, and also while its stability test has unrated matchups, so the matchups left for the API must be rated before the category can be published.

Each command uses your Claude plan's limits, so ask before running one. Neither uses API credit.

## Testing a backup labeler

The labeler costs money too. Claude Code can label on a Claude plan, but only once a check shows it labels like the API labeler. Whether the labeler deliberated decides whether an act is asked again, so the check measures that as well as the class.

1. Sign in and confirm the account as in steps 1 and 2 of [Testing a backup rater](#testing-a-backup-rater).
2. Run `CLAUDE_CONFIG_DIR=~/.claude-rater npm run label-check -- <category-id>`. It takes 200 acts the API labeler has answered, chosen by a fixed hash: 100 it deliberated over and asked twice, then 100 it answered once without deliberating. At about 3,300 input tokens an answer, that is about 660,000 in all.
3. Each line it prints says whether the answer has the API labeler's class, and whether Claude Code deliberated, with its thinking tokens. Stop it if none of the first lines shows any thinking tokens: the deliberation line could not then pass.

How it asks:

- It sends the same instructions and act text as `label`, with the backup rater's settings: one call at a time, `medium` effort, no tools, a new empty folder, and no API key in its environment.
- Claude Code deliberated when it reports thinking tokens. An answer that reports no count stops the run, rather than counting as one it did not deliberate over.
- Each act's text is built the way `records` builds it today, from the same Congress.gov cache, so it needs `CONGRESS_API_KEY`. Answers go to `label-check.jsonl` as they arrive, with a hash of the instructions and of the text, so a stopped run resumes where it left off and an act whose text has changed is asked again.
- Only the latest answer for each sampled act counts. It refuses a `RATER_MODEL` other than the one behind the category's labels. The sample comes from the API labeler's answers, so run the check again after `label` adds some.
- It compares Claude Code's answers on today's text with the API labeler's answers on the text it was sent then. If the way act text is built has changed since, as it did on 9 December 2026 when the lines naming a bill's sponsors were dropped, take the API answers on the acts whose text changed out of `label-draws.jsonl`, into `label-draws-superseded.jsonl`, then run `label-set-aside <category-id> write`, which rebuilds the labels from the answers left, before running the check, or it fails on the change of text rather than on Claude Code.

The backup holds when all three of these pass:

- **Class on acts asked twice:** how often Claude Code gives the API labeler's first class comes within 5 points of how often the API labeler's second answer gave it.
- **Deliberation on acts asked twice:** how often Claude Code deliberates comes within 5 points of how often the API labeler deliberated on its second answers.
- **Class on acts answered once:** at least 95% of the answers Claude Code gave without deliberating have the API labeler's class. An act it deliberated over would be asked again, so its first answer does not count here.

Once the check holds, `CLAUDE_CONFIG_DIR=~/.claude-rater npm run label-backup -- <category-id> [limit]` labels the acts `records` listed through Claude Code instead of the batch API:

- It refuses until the check holds with the current instructions and model, under the current Claude Code version and config folder, and while a `label` batch is still pending.
- It builds each act's text as `label-check` does, rather than taking the text in the list, so a list written before a change to how text is built cannot send the old text.
- It asks each act in turn, and asks a deliberated act again until one class has two answers, counting the API labeler's answers and its own alike. An act whose saved answers already settle it gets its label without a call.
- Each answer goes to `label-draws.jsonl` as it arrives, marked `"via": "claude-code"`, and the labels file is rewritten after each one, so a stopped run resumes where it left off.
- Its limit counts answers, where `label`'s counts acts.
- Do not run it while `label` is running: both rewrite the labels file.

## Listening for roll calls

`npm run votes` reads roll calls: the House's from the Congress.gov API, and the Senate's from Senate.gov. `preview` prints the record changes and the votes to consider. `write` makes the changes and saves the two summaries as `pr.md` and `issue.md`. A daily workflow, `.github/workflows/votes.yml`, runs it with `write`. Record and key changes go into one rolling draft pull request on a `chore/votes-*` branch, and the votes to consider go into one issue. Design and tradeoffs: [the spec](docs/specs/2026-11-vote-listener.md).

- **Stances.** For each event with a `rollCall`, a member whose subject has a `rollCallId` gets "Voted for" for Yea or Aye and "Voted against" for Nay or No. A member who was present, did not vote, or was not in the chamber gets the event under `noPosition`. A stance already written is never changed. A plain "Voted for" or "Voted against" that the roll call contradicts is listed in the issue.
- **IDs.** `rollCallId` is the member's Bioguide ID in the House and LIS member ID in the Senate. A member without one is matched by exact first and last name in the latest roll call of the current Congress. The pull request shows each match for review.
- **Provisional status.** See [Members-elect](#members-elect).
- **Votes to consider.** Passage votes from the last 14 days that no event names, listed under the category whose policy areas in `votes.json` include the bill's. A bill whose policy area belongs to several categories, such as a budget law, is listed once under "Several issues", with the categories named. A bill keeps the policy area of its original text, so a vote used as a vehicle for something else is listed under "Other passage votes".
- **What it never does.** It doesn't word events, write caucus or party stances, edit calibration copies, add an item past the 12-item limit, or rate. A new stance changes the record's text, so its saved comparisons go stale and the site build refuses them. Before merging the listener's changes, run `rate` or `place` for each category it lists and commit the runs. For the workflow's pull request, do that on its branch: the workflow adds later commits on top and never force-pushes.

## Listing members' bills

`npm run bills -- welfare-health` lists, for each House member in `key.json` with a `rollCallId`, the bills they sponsored and cosponsored in the current Congress whose policy area is one of the category's areas in `votes.json`. For each sponsored bill it shows whether it has a summary, how many cost estimates it has, its cosponsors, how far it got (`introduced`, `reported` or voted out by a committee, `passed-chamber`, or `law`), and its latest action. It only prints; no record is built from it yet.

It reads the Congress.gov API with `CONGRESS_API_KEY` and saves every response in `.cache/congress/`, which git ignores. A second run reads the saved responses and fetches nothing, so delete the folder to fetch fresh lists. Senators aren't listed: their `rollCallId` is an LIS member ID, and the member endpoints take a Bioguide ID.

## Building members' records

`npm run records -- welfare-health preview` builds a record from a member's votes on the category's House events that name a `rollCall`, the bills they sponsored and cosponsored, the amendments they filed or co-sponsored, and the petitions they signed. By default it builds only members with a researched record, as `<id>.built.json` calibration copies in `placements/welfare-health/`, which is all the calibration gate needs. `all` builds every House member: members missing from `key.json` are read from the Congress.gov roster and given new ids, in the "House members" group, with no aliases, since a surname alias such as "Case" or "Price" would flag ordinary words in every record.

- **Votes.** Each event's roll call gives "Voted for" or "Voted against". A member who did not vote gets the event under `noPosition`.
- **Where acts come from.** Bills come from Congress.gov when their policy area is one of the category's areas in `votes.json`, or one of its `textAreas` and their text matches that area's pattern: welfare takes Taxation bills whose text names section 36B, the premium tax credit; section 24 or 32, the child tax credit and the earned income credit; or the tax code's subpart of refundable credits, where new credits paid to people who owe no tax go. Their wording then passes over credits that are not income support, such as credits for businesses or for buying equipment. Amendments come from `amendments.json`, and petitions from the bill file's entries with `signers`. Simple resolutions and spending bills, whose titles name appropriations, are left out.
- **Acts, in order.** The member's own bills and filed amendments come first, then at most three bills and amendments they cosponsored, then the petitions they signed. Within each group, acts that became law, passed a chamber, were voted out of committee or, for an amendment, were adopted come first; then by reach, `a1`, `a2`, `b`, `c`; then by number of cosponsors. A record stops at 12 items, votes included.
- **Acts left out.** An act whose wording names an `event` and a `way` (`for` or `against` the event's change) is left out for a member whose vote on that event points the same way, since the vote already carries it. An amendment whose wording names a bill it repeats (`sameAs`) is left out for a member who cites that bill.
- **Reach.** Each act needs a class in `labels/welfare-health.json`, or in its own wording for a petition: `a1` creates a new permanent program, repeals one outright, or replaces one with another; `a2` changes who is eligible for an existing program or its financing across the board, including making it universal; `b` changes what a whole program covers or what all its enrollees pay; `c` is for a subgroup or a single item. Each issue's classes are in the `labels` block of its category file, and `label` refuses an issue whose file has none. Every run lists the acts without one in `.cache/to-label/welfare-health.json`, with the bill's summary or, when it has none, the start of its text from the long title on, which leaves out the lines naming who introduced it. `npm run label -- welfare-health` sends them to the rater model as a batch and, on its next run, saves the classes. The request holds the classes and the act, nothing about any member.
- **Asking again.** The labeler can give the same act a different class from one request to the next, and it does so on acts it deliberates over before answering. Every answer is saved in `runs/welfare-health/label-draws.jsonl`, with its reason and whether the labeler deliberated. An act answered without deliberating is settled. An act it deliberated over is listed to label again, and asked again, until one class has two answers; that class is its label. Until then its label is the first answer, and `write` leaves out a record that cites it or could.
- **Wording.** An act is cited only once `bills/welfare-health.json` words it, as "Sponsored", "Filed" for an amendment, "Cosponsored" or "Signed" plus its text. An act the file marks `{ "skip": "<reason>" }` is passed over for the next one; the sources pull in some acts that are not about the issue. Every run lists the acts still to word, with their titles, summaries and cost estimates, in `.cache/to-word/welfare-health.json`.
- **Writing.** `write` saves each record whose acts are all labeled and worded, and in `all` mode adds the new members to `key.json`. It never touches `packets/`.

The first run fetches the details of every bill a member touched, three requests a bill, so a whole-House run can pass Congress.gov's limit of 5,000 requests an hour.

What is saved in `.cache/congress/`:

- **Bill data and the House roster:** fetched again once saved answers are more than 7 days old, so new cosponsorships, a bill's progress and roster changes show up. Rebuilding can then change a researched member's built copy, which then needs placing again.
- **Roll calls:** each one is saved for good once it arrives whole, since a finished roll call does not change. A House roll call lists every sitting member, voting or not, so one with fewer than 400 members came back short. It is never saved and counts as not arrived.
- **How files are written:** each is written to a temporary file and then renamed, so stopping a run cannot leave a half-written file. A file that cannot be read is fetched again.

An event that names a roll call Congress.gov does not have stops the run, naming the roll call.

A request to Congress.gov or govinfo is sent up to 3 times when its whole answer does not arrive within 60 seconds, when the connection drops, or when the server answers that it is too busy (502, 503 or 504). After a dropped connection or a busy answer the run waits 10 seconds before trying again. After the third failure the run logs that it is skipping the request, carries on, and lists what is still missing at the end and in `.cache/to-fetch/welfare-health.json`:

- **A member's bills:** that member's record is left out, and so are the acts it would have added to the lists to label and word.
- **An act's text:** the act is left out of the list to label.
- **A roll call:** no record is built and nothing is written, because a roll call sets every member's stance on an event. Members' bills are still fetched and saved.

Run the same command again to fetch only what is missing, and keep going until nothing is missing before running `label`, since the lists leave out what is missing. If it stops on any other error, running it again also resumes from `.cache/congress/`.

## Checking researched records

`npm run picks -- welfare-health` applies the builder's rule to each House member in `key.json` and lists where a researched packet's official acts differ from what the rule picks. For a member with no packet yet, it lists only the acts that still need a hand class, so research can start from that list. It gathers acts as `records` does, from the same cache, but ranks them with the classes in `research/welfare-health.json` instead of the labeler's.

- **Hand classes.** `classes` gives the reach of each act that can change the picks or their order: an act the rule picks, or one it would pick if the act had the top class. They are given from the bill's title, summary or text, without knowing which member cites it. The command lists every such act that has no class.
- **Acts the builder cannot see.** `acts` lists, for each member, the official acts in their packet that the sources do not hold, such as a committee vote or a spending bill: the source that identifies the item, its group (`sponsored` for the member's own), its progress and its class.
- **What it checks.** Each picked act appears in the packet, every official act in the packet is one the rule picks, acts keep the rule's order up to ties, influence and statements come after them in that order, and an exact copy matches its packet. Votes come from the packet's own stances. An item that cites an amendment counts as the bill the amendment repeats.

## The site

`npm run site` builds an overview, `dist/index.html`, and one self-contained page per published category, `dist/<category-id>/index.html`: every record placed by strength of support, and the evidence behind whichever record the reader selects.

- Support runs from bottom to top, and every party and caucus sits on that one scale. House members stay off the chart: they are in the table below it, and in a chamber's half circle once that chamber is published. Side-to-side position means nothing: marks move sideways only where two would overlap, and each label sits to the right, joined to its mark by a line. Buttons above the chart light up one caucus, one country, or the US parties; on a page with a country strip, the strip replaces the country buttons and opens the chart for one country. A left-right position will become the horizontal axis once the project has its own measure of it.
- In the overview, each issue's column is one scale in the same way.
- A member or caucus shows its party's symbol when `key.json` gives it a `party` the page knows (Democratic or Republican). A party abroad shows its country's flag. A party whose `legislature` starts with `us-` is a US party: it shows its own symbol, filled and ringed, in a lane of its own.

- `site/categories.json` lists the issues the site plans to cover, in the order shown, and says which are published. Saving a run publishes nothing: a category reaches the site when its `published` is set to `true`. The others are dimmed in the overview and in each page's list of issues.
- `site/chambers.json` lists the chamber diagrams, each with its `seats` and a `published` switch. When a chamber is published, each category page gets tabs above its chart: the issue scale, then one per chamber. A chamber's tab draws its members as seats in a half circle, filled by angle in left-right order (the page's own left-right axis), coloured by party, with ticks on the outer arc where 75, 50 and 25 fall. Seats show order, not distance. An independent's seat is the same size in a neutral colour, with a core in the colour of the party it caucuses with, from `caucusesWith` in `key.json`. A party leader, named by `leadership` in `key.json`, has a ring around the seat in its party's colour. A member with no position (no record on the issue, held back, a member-elect, or shown on fewer than 3 issues) gets a slashed seat in a row below, with the reason. Tapping a seat shows its record; a member search does the same and is the way in on a phone, where seats are small. The code is `src/chambers.ts`.
- Wherever a score rests partly on Claude Code's answers, the page says so with a half-filled circle. A category page's footer adds how many of its comparisons, wording-test comparisons and placement comparisons came from Claude Code. The left-right axis and a chamber's half circle, which average other issues' scores, carry the circle with the names of the issues that are partly Claude Code rated, and the overview marks that issue's column head. A category with no Claude Code answers adds nothing to its own footer or column head.
- The overview has one column per issue and marks each record's score in it. It leaves out House members and the reference records.
- A page is built from the current packets and the saved run, so build it only when the two match.
- The build fails when the rating of a published category is unfinished or its anchors came out of order, for the same reason the report withholds scores.
- A record is held back from the page when its evidence is thin: a section marked `required` in the category file is empty, it has fewer than three official acts, or more than 15% of its pairs changed winner with the order shown. The page and the report both name each record held back and say why.
- A record is also held back when it fails the [wording test](#testing-the-wording). A record that passes shows a bar on its marker from its lowest to its highest score across wordings.
- When `superseded.jsonl` holds earlier answers and the anchors have not changed since, the page also shows each record's score before the latest change to the evidence.
- When a category has `systems/<category-id>.json`, its page adds a strip above the chart that places each country's own system on a separate 0 to 100 scale; the strip runs from 100 on the left to 0 on the right, matching the chart's left-right axis. On a page with a strip the chart and the evidence stay closed until a country is selected, then show only that country's parties and caucuses with the reference records. Each figure lists its value for each OECD country it covers, with the year. A country's level scales each figure from 0 at the lowest value listed to 100 at the highest, averages the figures within each half, and averages the halves, so a half with more figures does not count for more. A country's `overrides` replace a listed value with its own sourced figure. The bar on each row runs from the lowest to the highest level across other reasonable choices: goalposts at the 5th and 95th percentiles or without the countries in `exclusion`, a geometric mean of the halves, the listed value in place of each override, and leaving out each figure in turn. The code is `src/systems.ts`.
- The stylesheet and the browser scripts are in `site/`; `dodge.js` is shared by both pages. `src/site.ts` inlines them.
- `wrangler.jsonc` serves `dist/` on uspolitics.frootsnoops.com. Cloudflare builds it with `npm run site -- welfare-health` and deploys with `npx wrangler deploy` on each push to `main`. The category in that build command is left from the one-page site and is ignored.
- A push to any other branch builds a preview of the page with `npx wrangler preview`, which needs the `previews` block in `wrangler.jsonc` even when it is empty. `preview_urls` gives each preview a public address on `workers.dev`, named after the branch; it takes effect at the next deploy from `main`.

## Changing things after a run has started

- Each saved answer records which version of its two records it was given. After you change a packet, an event, an anchor, or the question, `rate` moves the answers that no longer match into `superseded.jsonl` and submits only those pairs again. A change to the question or the prompt supersedes every answer.
- `stability` does the same with `stability-superseded.jsonl` when a rewording, or a record it was compared with, has changed.
- When you change what a packet says, change its rewordings to match. `check` catches a different number of items or a changed number, but not a changed fact.
- `report` refuses to run until every pair has a current answer.
- A run uses one model. `rate` refuses to add answers from a second model to an existing run.
- Each saved label answer records a hash of the label instructions it was given under. After you change a category's `labels` block, `label`, `label-backup`, `label-check` and `records` refuse until `npm run label-set-aside -- <category-id> write` moves the old answers to `label-draws-superseded.jsonl` and rebuilds the labels from the answers left; it then lists the steps to label again. Every act it drops is labeled again through the API, since `label-check` compares Claude Code with the API's answers under the same instructions. They also refuse when `labels/<category-id>.json` disagrees with the saved answers, which the same command repairs. The hash covers the instructions only, not an act's text or the model, and editing the closing lines every issue shares changes every issue's hash at once.

## Limits

- The method comes from a preprint and has not been validated for this use.
- Blinding hides names. A rater that knows recent politics may still recognize a well-known act.
- A record's wording can show whether it describes a legislator or a governing party.
- The anchor records are drafts.
- The question is asked in one direction only.
