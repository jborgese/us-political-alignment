import { writeFile } from "node:fs/promises"
import path from "node:path"
import process from "node:process"

import { BILL_CACHE_DIR, createBillSources, type BillDetails, type ListedBill } from "./billSources.ts"
import { estimateInputTokens, remainingMatchups, supersededComparisons } from "./comparisons.ts"
import { CATEGORY_ID_PATTERN, loadRatingSet, loadVotesConfig, type Comparison, type LabelDraw, type RatingSet } from "./files.ts"
import { labelCategory, labelWithBackup, setAsideLabels, type LabelOutcome, type SetAsideOutcome } from "./label.ts"
import { checkLabeler, type LabelCheckProgress } from "./labelCheck.ts"
import { listenForVotes } from "./listener.ts"
import { checkPicks } from "./picks.ts"
import { buildRecords } from "./recordBuilder.ts"
import { PANEL_SIZE, remainingPlacementMatchups } from "./placement.ts"
import { admitPlacing, admitRating, admitStability, panelFor, placeRecords, rateCategory, rateStability, type RateOutcome } from "./rate.ts"
import { createCliLabeler, createCliRater, openCliSession } from "./rater.ts"
import { CLOSE_POINTS } from "./apiCore.ts"
import { checkRater, type CheckProgress } from "./raterCheck.ts"
import { findSetProblems, packetsWithoutEvidence, ratedPackets, subjectsWithoutPackets } from "./ratingSet.ts"
import { writeReports } from "./report.ts"
import { writeSite } from "./site.ts"
import { MOVE_THAT_NEEDS_BOTH_ORDERS, remainingStabilityMatchups } from "./stability.ts"
import { congressOn } from "./votes.ts"
import { inSequence } from "./voteSources.ts"

const USAGE = [
  "Usage: node src/cli.ts <check|rate|stability|place|report> <category-id> [limit]",
  "       node src/cli.ts site",
  "       node src/cli.ts votes <preview|write> [output-dir]",
  "       node src/cli.ts bills <category-id>",
  "       node src/cli.ts records <category-id> <preview|write> [all]",
  "       node src/cli.ts label <category-id> [limit]",
  "       node src/cli.ts picks <category-id>",
  "       node src/cli.ts rater-check <category-id> [pairs|close]",
  "       node src/cli.ts label-check <category-id>",
  "       node src/cli.ts label-backup <category-id> [limit]",
  "       node src/cli.ts label-set-aside <category-id> <preview|write>",
  "       node src/cli.ts rate-backup <category-id> [limit]",
  "       node src/cli.ts stability-backup <category-id> [limit]",
  "       node src/cli.ts place-backup <category-id> [limit]",
].join("\n")

const PREVIEWED_COSPONSORSHIPS = 5
const CHECKED_PAIRS = 100
const CLOSE_WORD = "close"

const placementLines = (set: RatingSet, categoryId: string): string[] => {
  if (set.placements.length === 0) return []
  const panel = panelFor(set)
  if (!panel) {
    return [
      `Records to place: ${set.placements.length}`,
      `Placement comparisons still to rate: ${2 * PANEL_SIZE} per record, once ${categoryId} is fully rated with its anchors in order`,
    ]
  }
  const unrated = remainingPlacementMatchups(set, panel)
  return [
    `Records to place: ${set.placements.length}`,
    `Placement comparisons still to rate: ${unrated.length}, about ${estimateInputTokens(set, unrated)} input tokens`,
  ]
}

const check = async (root: string, categoryId: string): Promise<void> => {
  const set = await loadRatingSet(root, categoryId)
  const problems = findSetProblems(set)
  if (problems.length > 0) throw new Error(`${problems.length} problems found:\n${problems.join("\n")}`)
  const emptyIds = packetsWithoutEvidence(set).map((packet) => packet.id)
  console.log(`No problems found in ${categoryId}.`)
  console.log(`Records ready to rate, anchors included: ${ratedPackets(set).length}`)
  const unrated = remainingMatchups(set)
  console.log(`Comparisons still to rate: ${unrated.length}, about ${estimateInputTokens(set, unrated)} input tokens`)
  console.log(`Saved comparisons that a changed record has superseded: ${supersededComparisons(set).length}`)
  const unratedRewordings = remainingStabilityMatchups(set)
  console.log(`Reworded versions: ${set.rewordings.length}`)
  console.log(
    `Stability comparisons still to rate: ${unratedRewordings.length}, about ${estimateInputTokens(set, unratedRewordings)} input tokens, plus the other order for any version that moves more than ${MOVE_THAT_NEEDS_BOTH_ORDERS} points`,
  )
  placementLines(set, categoryId).forEach((line) => console.log(line))
  console.log(`Packets with no evidence: ${emptyIds.join(", ") || "none"}`)
  console.log(`Subjects with no packet: ${subjectsWithoutPackets(set).join(", ") || "none"}`)
}

const describeOutcome = (outcome: RateOutcome): string => {
  if (outcome.status === "complete") return "Every comparison is already rated."
  if (outcome.status === "submitted") {
    return `Submitted ${outcome.count} comparisons as batch ${outcome.batchId}. ${outcome.remaining} more are not yet submitted. Run the same command again later to collect the answers.`
  }
  if (outcome.status === "waiting") {
    const minutes = Math.round((Date.now() - Date.parse(outcome.submittedAt)) / 60_000)
    return `Batch ${outcome.batchId} is still running: ${outcome.total} comparisons, submitted ${minutes} ${minutes === 1 ? "minute" : "minutes"} ago. Their answers arrive together when the batch ends, usually within an hour. Run the same command again later.`
  }
  if (outcome.status === "rated") {
    const waiting = outcome.waiting > 0 ? ` ${outcome.waiting} more wait for the API.` : ""
    const remain = outcome.remaining > 0 ? ` ${outcome.remaining} remain; run the same command again to rate them.` : ""
    return `Claude Code rated ${outcome.rated} comparisons.${remain}${waiting}`
  }
  return `Collected ${outcome.rated} answers. ${outcome.failed} failed and ${outcome.remaining} comparisons remain; run the same command again to submit them.`
}

const describeLabels = (outcome: LabelOutcome): string => {
  if (outcome.status === "complete") return "Every act in the list is already labeled."
  if (outcome.status === "submitted") {
    return `Submitted ${outcome.count} acts to label as batch ${outcome.batchId}. ${outcome.remaining} more are not yet submitted. Run the same command again later to collect the labels.`
  }
  if (outcome.status === "waiting") return `Batch ${outcome.batchId} is still running: ${outcome.total} acts. Run the same command again later.`
  return `Collected ${outcome.labeled} labels, which changed the label of ${outcome.changed} acts. ${outcome.failed} failed and ${outcome.remaining} acts still need a label; run the same command again to submit them, then records.`
}

const modelAndLimit = (limit?: string): { model: string; limit: number | undefined } => {
  const model = process.env.RATER_MODEL
  if (!model) throw new Error("Set RATER_MODEL to the model that should rate. See .env.example.")
  if (limit !== undefined && !/^[1-9]\d*$/.test(limit)) throw new Error(USAGE)
  return { model, limit: limit === undefined ? undefined : Number(limit) }
}

const rateWith =
  (rater: typeof rateCategory) =>
  async (root: string, categoryId: string, limit?: string): Promise<void> => {
    const run = modelAndLimit(limit)
    console.log(describeOutcome(await rater(root, categoryId, run.model, run.limit)))
  }

const describeRated = ({ first, second }: Comparison, done: number, total: number): void => console.log(`${done}/${total} ${first} vs ${second}`)

const rateBackup = async (root: string, categoryId: string, limit?: string): Promise<void> => {
  const run = modelAndLimit(limit)
  const rater = createCliRater(await openCliSession(run.model))
  const outcome = await rateCategory(root, categoryId, run.model, run.limit, { rater, onRated: describeRated, admit: admitRating(root, categoryId, rater) })
  console.log(describeOutcome(outcome))
}

const stabilityBackup = async (root: string, categoryId: string, limit?: string): Promise<void> => {
  const run = modelAndLimit(limit)
  const rater = createCliRater(await openCliSession(run.model))
  const outcome = await rateStability(root, categoryId, run.model, run.limit, { rater, onRated: describeRated, admit: admitStability(root, categoryId, rater) })
  console.log(describeOutcome(outcome))
}

const placeBackup = async (root: string, categoryId: string, limit?: string): Promise<void> => {
  const run = modelAndLimit(limit)
  const rater = createCliRater(await openCliSession(run.model))
  const outcome = await placeRecords(root, categoryId, run.model, run.limit, { rater, onRated: describeRated, admit: admitPlacing(root, categoryId, rater) })
  console.log(describeOutcome(outcome))
}

const label = async (root: string, categoryId: string, limit?: string): Promise<void> => {
  const run = modelAndLimit(limit)
  console.log(describeLabels(await labelCategory(root, categoryId, run.model, run.limit)))
}

const describeBackupLabel = (draw: LabelDraw, done: number): void =>
  console.log(`${done} ${draw.key}: ${draw.reach} (${draw.deliberated ? "deliberated" : "not deliberated"})`)

const labelBackup = async (root: string, categoryId: string, limit?: string): Promise<void> => {
  const run = modelAndLimit(limit)
  const outcome = await labelWithBackup(root, categoryId, run.model, createCliLabeler(await openCliSession(run.model)), { limit: run.limit, onLabeled: describeBackupLabel })
  const said = `Claude Code gave ${outcome.answered} answers, which changed the label of ${outcome.changed} acts.`
  console.log(outcome.status === "limited" ? `${said} ${outcome.remaining} acts still need an answer; run the same command again.` : said)
}

const describeSetAside = (categoryId: string, outcome: SetAsideOutcome, write: boolean): string[] => {
  if (outcome.setAside === 0 && outcome.dropped.length === 0 && outcome.changed.length === 0) {
    return [
      `Every answer in runs/${categoryId}/label-draws.jsonl was given under the current label instructions (${outcome.current}), and labels/${categoryId}.json matches them. Nothing to set aside.`,
    ]
  }
  return [
    `Label instructions in categories/${categoryId}.json now hash to ${outcome.current}.`,
    ...(outcome.setAside > 0
      ? [
          `${write ? "Moved" : "Would move"} ${outcome.setAside} answers given under other instructions (${outcome.otherHashes.join(", ")}) to runs/${categoryId}/label-draws-superseded.jsonl.`,
        ]
      : []),
    `labels/${categoryId}.json: ${outcome.dropped.length} labels ${write ? "dropped" : "to drop"}, ${outcome.changed.length} ${write ? "changed" : "to change"}.`,
    ...(write
      ? [
          `Wrote ${outcome.written.join(", ")}. To undo, restore them from git.`,
          "Next:",
          `1. records ${categoryId} preview, so the list to label holds the acts that lost their label.`,
          `2. label ${categoryId}, to label them through the API. label-backup waits until the API has answered under the new instructions and label-check holds again.`,
          `3. records ${categoryId} write before place or place-backup: placements/${categoryId}/ still holds records built from the old labels.`,
          `4. Check the classes given by hand in bills/${categoryId}.json and research/${categoryId}.json against the new instructions.`,
        ]
      : [`Nothing was written. If you changed the "labels" block on purpose, run label-set-aside ${categoryId} write. If not, undo that change instead.`]),
  ]
}

const labelSetAside = async (root: string, categoryId: string, mode?: string): Promise<void> => {
  if (mode !== "preview" && mode !== "write") throw new Error(USAGE)
  const write = mode === "write"
  console.log(describeSetAside(categoryId, await setAsideLabels(root, categoryId, { write }), write).join("\n"))
}

const report = async (root: string, categoryId: string): Promise<void> => {
  const paths = await writeReports(root, categoryId, Math.random)
  console.log(`Report with names: ${paths.report}`)
  console.log(`Blinded spot check: ${paths.spotCheck}`)
}

const site = async (root: string): Promise<void> => {
  const files = await writeSite(root)
  console.log(files.map((file) => `Site page: ${file}`).join("\n"))
}

const votes = async (root: string, mode?: string, outputDir?: string): Promise<void> => {
  if (mode !== "preview" && mode !== "write") throw new Error(USAGE)
  const outcome = await listenForVotes(root, mode === "write", new Date())
  outcome.changedFiles.forEach((file) => console.log(`${mode === "write" ? "Changed" : "Would change"}: ${path.relative(root, file)}`))
  if (outputDir === undefined) {
    console.log(`\n${outcome.pr ?? "No record or key changes."}\n\n${outcome.issue}`)
    return
  }
  await writeFile(path.join(outputDir, "issue.md"), outcome.issue)
  if (outcome.pr !== null) await writeFile(path.join(outputDir, "pr.md"), outcome.pr)
  console.log(`Wrote ${outcome.pr === null ? "issue.md" : "pr.md and issue.md"} to ${outputDir}`)
}

const billLabel = ({ bill, title }: ListedBill): string => `${bill.type.toUpperCase()} ${bill.number} ${title}`

const describeDetails = (details: BillDetails | null): string =>
  details === null
    ? "not found"
    : [
        details.summary ? "summary" : "no summary",
        `${details.costEstimates.length} cost ${details.costEstimates.length === 1 ? "estimate" : "estimates"}`,
        `${details.cosponsors} cosponsors`,
        details.progress,
        `latest action ${details.latestAction?.date ?? "none"} ${details.latestAction?.text ?? ""}`.trim(),
      ].join("; ")

const bills = async (root: string, categoryId: string): Promise<void> => {
  const [set, config] = await Promise.all([loadRatingSet(root, categoryId), loadVotesConfig(root)])
  const policyAreas = config.policyAreas[categoryId]
  if (!policyAreas) throw new Error(`votes.json lists no policy areas for ${categoryId}.`)
  const members = set.key.subjects.flatMap((subject) =>
    subject.kind === "member" && subject.legislature === "us-house" && subject.rollCallId
      ? [{ id: subject.id, name: subject.name, bioguideId: subject.rollCallId }]
      : [],
  )
  const sources = createBillSources(path.join(root, BILL_CACHE_DIR))
  const { congress } = congressOn(new Date())
  console.log(`House members' bills in the ${congress}th Congress, in ${policyAreas.join(", ")}:`)
  await inSequence(members, async (member) => {
    const listed = await sources.memberBills(member.bioguideId, congress, policyAreas)
    const sponsored = listed.filter((item) => item.relation === "sponsored")
    const cosponsored = listed.filter((item) => item.relation === "cosponsored")
    const details = await inSequence(sponsored, (item) => sources.billDetails(item.bill))
    console.log(
      [
        `\n${member.name} (${member.id}): ${sponsored.length} sponsored, ${cosponsored.length} cosponsored`,
        ...sponsored.map((item, index) => `  Sponsored ${billLabel(item)}: ${describeDetails(details[index])}`),
        ...cosponsored.slice(0, PREVIEWED_COSPONSORSHIPS).map((item) => `  Cosponsored ${billLabel(item)}`),
        ...(cosponsored.length > PREVIEWED_COSPONSORSHIPS ? [`  and ${cosponsored.length - PREVIEWED_COSPONSORSHIPS} more cosponsored`] : []),
      ].join("\n"),
    )
  })
}

const records = async (root: string, categoryId?: string, mode?: string, scope?: string): Promise<void> => {
  if (!categoryId || !CATEGORY_ID_PATTERN.test(categoryId) || (mode !== "preview" && mode !== "write") || (scope !== undefined && scope !== "all")) {
    throw new Error(USAGE)
  }
  const write = mode === "write"
  const outcome = await buildRecords(root, categoryId, { write, all: scope === "all", now: new Date() })
  const relative = (file: string): string => path.relative(root, file)
  console.log(`Records for ${categoryId}, ${scope === "all" ? "every House member" : "members with a researched record"}:`)
  const keyWritten = outcome.written.some((file) => path.basename(file) === "key.json")
  if (outcome.added.length > 0) console.log(`${keyWritten ? "Added" : "Would add"} ${outcome.added.length} members to key.json`)
  const { rollCalls, members, texts } = outcome.missing
  if (rollCalls.length > 0) {
    console.log("No record is built or written, because these roll calls did not arrive whole and each one sets every member's stance on an event:")
    rollCalls.forEach((line) => console.log(`  ${line}`))
  } else {
    outcome.builds.forEach(({ id, name, file, record }) => {
      const stances = record.content.items.filter((item) => item.event !== undefined).length
      console.log(
        `  ${name} (${id}) -> ${relative(file)}: ${stances} stances, ${record.chosen.length} acts (${record.unworded.length} to word, ${record.unlabeled.length} to label), ${(record.content.noPosition ?? []).length} with no position`,
      )
    })
    console.log(`Acts to label: ${outcome.toLabel.length}, listed in ${relative(outcome.toLabelFile)}`)
    console.log(`Acts to word: ${outcome.toWord.length}, listed in ${relative(outcome.toWordFile)}`)
    outcome.written.forEach((file) => console.log(`Wrote ${relative(file)}`))
  }
  if (members.length > 0) {
    console.log(`Congress.gov gave no answer for ${members.length} members' bills, so their records and their acts are left out:`)
    members.forEach((line) => console.log(`  ${line}`))
  }
  if (texts.length > 0) {
    console.log(`Congress.gov gave no answer for the text of ${texts.length} acts, so they are left out of the list to label:`)
    texts.forEach((line) => console.log(`  ${line}`))
  }
  if (rollCalls.length > 0 || members.length > 0 || texts.length > 0) {
    console.log(`What is missing is listed in ${relative(outcome.toFetchFile)}. Everything that did arrive is saved in .cache/congress, so running the same command again fetches only what is missing.`)
    console.log("The lists to label and word leave out what is missing: run this until nothing is missing before running label.")
    process.exitCode = 1
  }
}

const picks = async (root: string, categoryId: string): Promise<void> => {
  const results = await checkPicks(root, categoryId, new Date())
  console.log(`Researched records of ${categoryId} against the rule, with the hand classes in research/${categoryId}.json:`)
  results.forEach(({ id, name, hasPacket, problems }) => {
    console.log(`  ${name} (${id}): ${!hasPacket ? "no packet yet" : problems.length === 0 ? "as the rule picks" : `${problems.length} to fix`}`)
    problems.forEach((problem) => console.log(`    ${problem}`))
  })
  const unclassed = [...new Set(results.flatMap((result) => result.unclassed))].toSorted()
  console.log(`Acts that can decide a pick but have no hand class: ${unclassed.length}`)
  unclassed.forEach((key) =>
    console.log(`  ${key} (${results.flatMap((result) => (result.unclassed.includes(key) ? [result.id] : [])).join(", ")})`),
  )
  if (unclassed.length > 0 || results.some((result) => result.problems.length > 0)) process.exitCode = 1
}

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`

const describeCheckedAnswer = ({ answer, agrees, done, total }: CheckProgress): void =>
  console.log(
    `${done}/${total} ${answer.first} vs ${answer.second}: ${agrees ? "same as" : "differs from"} the API rater, ${answer.inputTokens} input tokens`,
  )

const raterCheck = async (root: string, categoryId: string, sample?: string): Promise<void> => {
  const close = sample === CLOSE_WORD
  const run = modelAndLimit(close ? undefined : sample)
  const rater = createCliRater(await openCliSession(run.model))
  const checkSample = close ? "close" as const : { pairs: run.limit ?? CHECKED_PAIRS }
  const result = await checkRater(root, categoryId, run.model, checkSample, rater, describeCheckedAnswer)
  console.log(
    [
      `Claude Code as the rater of ${categoryId}: ${result.answers} answers over ${result.pairs} ${close ? `pairs less than ${CLOSE_POINTS} points apart` : "pairs"}, saved in ${path.relative(root, result.file)}`,
      `  The API rater chose the same record in both orders for ${percent(result.savedConsistency)} of these pairs, so each line is ${percent(result.needed)}`,
      `  Same answer as the API rater: ${percent(result.agreement)}, needs ${percent(result.needed)}`,
      `  Same record chosen in both orders: ${percent(result.consistency)}, needs ${percent(result.needed)}`,
      `  Input tokens per answer: ${result.meanInputTokens}, against about ${result.estimatedInputTokens} in each API request`,
      result.holds ? "The backup holds." : "The backup does not hold.",
    ].join("\n"),
  )
  if (!result.holds) process.exitCode = 1
}

const describeLabelCheckAnswer = ({ answer, agrees, done, total }: LabelCheckProgress): void =>
  console.log(
    `${done}/${total} ${answer.key}: ${agrees ? "same as" : "differs from"} the API labeler, ${answer.deliberated ? `deliberated (${answer.thinkingTokens} thinking tokens)` : "not deliberated"}, ${answer.inputTokens} input tokens`,
  )

const labelCheck = async (root: string, categoryId: string, extra?: string): Promise<void> => {
  if (extra !== undefined) throw new Error(USAGE)
  const run = modelAndLimit()
  const result = await checkLabeler(root, categoryId, run.model, createCliLabeler(await openCliSession(run.model)), describeLabelCheckAnswer)
  console.log(
    [
      `Claude Code as the labeler of ${categoryId}: ${result.answers} answers, saved in ${path.relative(root, result.file)}`,
      `  ${result.twice.acts} acts the API labeler deliberated over and asked twice. Its second answer matched its first on ${percent(result.twice.apiAgreement)} of them and was deliberated on ${percent(result.deliberation.apiShare)}.`,
      `    Same class as the API labeler's first answer: ${percent(result.twice.agreement)}, needs ${percent(result.twice.needed)}`,
      `    Deliberated: ${percent(result.deliberation.share)}, needs ${percent(result.deliberation.needed)}`,
      `  ${result.once.acts} acts the API labeler answered once without deliberating. Claude Code answered ${result.once.undeliberated} of them without deliberating.`,
      `    Same class as the API labeler on those: ${percent(result.once.agreement)}, needs ${percent(result.once.needed)}`,
      `  Input tokens per answer: ${result.meanInputTokens}`,
      result.holds ? "The backup holds." : "The backup does not hold.",
    ].join("\n"),
  )
  if (!result.holds) process.exitCode = 1
}

const COMMANDS = [
  { name: "check", run: check },
  { name: "rate", run: rateWith(rateCategory) },
  { name: "stability", run: rateWith(rateStability) },
  { name: "place", run: rateWith(placeRecords) },
  { name: "rate-backup", run: rateBackup },
  { name: "stability-backup", run: stabilityBackup },
  { name: "place-backup", run: placeBackup },
  { name: "report", run: report },
  { name: "bills", run: bills },
  { name: "label", run: label },
  { name: "picks", run: picks },
  { name: "rater-check", run: raterCheck },
  { name: "label-check", run: labelCheck },
  { name: "label-backup", run: labelBackup },
  { name: "label-set-aside", run: labelSetAside },
]

const main = async (args: string[]): Promise<void> => {
  const [commandName, categoryId, limit] = args
  if (commandName === "site") {
    if (categoryId !== undefined) console.log(`The site holds every rated category, so "${categoryId}" is ignored.`)
    return site(process.cwd())
  }
  if (commandName === "votes") return votes(process.cwd(), categoryId, limit)
  if (commandName === "records") return records(process.cwd(), categoryId, limit, args[3])
  const command = COMMANDS.find((candidate) => candidate.name === commandName)
  if (!command || !categoryId || !CATEGORY_ID_PATTERN.test(categoryId)) throw new Error(USAGE)
  await command.run(process.cwd(), categoryId, limit)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
