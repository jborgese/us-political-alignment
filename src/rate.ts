import { appendFile, mkdir, rm, writeFile } from "node:fs/promises"

import {
  buildComparisonMessage,
  buildSystemPrompt,
  currentComparisons,
  estimateInputTokens,
  fingerprintRecords,
  remainingMatchups,
  stabilityMatchups,
  stabilityRun,
  supersededComparisons,
  type Matchup,
} from "./comparisons.ts"
import {
  hasIdentity,
  loadPendingBatch,
  loadRatingSet,
  pathsFor,
  type CategoryPaths,
  type Comparison,
  type PendingBatch,
  type RatingSet,
} from "./files.ts"
import { choosePanel, placementMatchups, placementRun } from "./placement.ts"
import { createBatchRater, type CliIdentity, type CliRater, type RatedRequest } from "./rater.ts"
import { clearBackup } from "./raterCheck.ts"
import { findSetProblems } from "./ratingSet.ts"
import { heldBackReasons, summarizeRun, type RunSummary } from "./report.ts"
import { plannedStabilityMatchups } from "./stability.ts"
import { inSequence } from "./voteSources.ts"

export type RateOutcome =
  | { status: "complete" }
  | { status: "submitted"; batchId: string; count: number; remaining: number }
  | { status: "waiting"; batchId: string; total: number; submittedAt: string }
  | { status: "collected"; rated: number; failed: number; remaining: number }
  | { status: "rated"; rated: number; remaining: number; waiting: number }

export interface Admission {
  matchups: Matchup[]
  contextLimit: number
  waiting: number
  identity: CliIdentity
}

export interface Backup {
  rater: CliRater
  onRated: (rated: Comparison, done: number, total: number) => void
  admit: (category: RatingSet, unrated: Matchup[]) => Promise<Admission>
}

type RunFiles = Pick<CategoryPaths, "comparisons" | "superseded" | "pendingBatch">

const asLines = (comparisons: Comparison[]): string => comparisons.map((saved) => `${JSON.stringify(saved)}\n`).join("")

const setAsideSuperseded = async (set: RatingSet, files: RunFiles): Promise<RatingSet> => {
  const superseded = supersededComparisons(set)
  if (superseded.length === 0) return set
  const current = currentComparisons(set)
  await appendFile(files.superseded, asLines(superseded))
  await writeFile(files.comparisons, asLines(current))
  return { ...set, comparisons: current, superseded: [...set.superseded, ...superseded] }
}

const assertFullyRated = (set: RatingSet, categoryId: string, before: string): void => {
  const unrated = remainingMatchups(set).length
  if (unrated > 0) {
    throw new Error(`Rate ${categoryId} before ${before}: ${unrated} comparisons remain. Run rate first.`)
  }
}

const assertOneModel = (set: RatingSet, categoryId: string, model: string): void => {
  const other = set.comparisons.map((saved) => saved.model).find((used) => used !== model)
  if (other !== undefined) {
    throw new Error(`runs/${categoryId} already holds ratings from ${other}. Use that model, or move the old run aside.`)
  }
}

const toComparison = (pending: PendingBatch, { id, verdict }: RatedRequest): Comparison[] =>
  pending.requests
    .filter((request) => request.id === id)
    .map((request) => ({
      first: request.first,
      second: request.second,
      winner: verdict.choice === "A" ? request.first : request.second,
      reason: verdict.reason,
      model: pending.model,
      ratedAt: new Date().toISOString(),
      firstHash: request.firstHash,
      secondHash: request.secondHash,
    }))

type Plan = (comparisons: Comparison[]) => Matchup[]

const collect = async (
  set: RatingSet,
  files: RunFiles,
  plan: Plan | undefined,
  pending: PendingBatch,
): Promise<RateOutcome> => {
  const progress = await createBatchRater(pending.model).collect(pending.batchId)
  if (!progress.ended) {
    return { status: "waiting", batchId: pending.batchId, total: pending.requests.length, submittedAt: pending.submittedAt }
  }
  const rated = progress.rated.flatMap((result) => toComparison(pending, result))
  await appendFile(files.comparisons, asLines(rated))
  await rm(files.pendingBatch)
  const comparisons = [...set.comparisons, ...rated]
  return {
    status: "collected",
    rated: rated.length,
    failed: progress.failed.length,
    remaining: remainingMatchups({ ...set, comparisons }, plan?.(comparisons)).length,
  }
}

const submit = async (
  set: RatingSet,
  files: RunFiles,
  model: string,
  matchups: Matchup[],
  remaining: number,
): Promise<RateOutcome> => {
  const hashes = fingerprintRecords(set)
  const system = buildSystemPrompt(set.category)
  const requests = matchups.map(({ first, second }, index) => ({
    id: `pair-${index}`,
    first: first.id,
    second: second.id,
    firstHash: hashes[first.id],
    secondHash: hashes[second.id],
  }))
  const batchId = await createBatchRater(model).submit(
    matchups.map((matchup, index) => ({
      id: requests[index].id,
      system,
      message: buildComparisonMessage(matchup, set.category.slots),
    })),
  )
  const pending: PendingBatch = { batchId, model, submittedAt: new Date().toISOString(), requests }
  await writeFile(files.pendingBatch, `${JSON.stringify(pending)}\n`)
  return { status: "submitted", batchId, count: matchups.length, remaining: remaining - matchups.length }
}

const askEach = async (
  categoryId: string,
  set: RatingSet,
  files: RunFiles,
  model: string,
  { matchups: admitted, contextLimit, waiting, identity }: Admission,
  limit: number,
  remaining: number,
  backup: Backup,
): Promise<RateOutcome> => {
  const hashes = fingerprintRecords(set)
  const system = buildSystemPrompt(set.category)
  const matchups = admitted.slice(0, limit)
  const rated = await inSequence(
    matchups.map((matchup, index) => ({ matchup, index })),
    async ({ matchup: { first, second }, index }) => {
      const { verdict, usage } = await backup.rater.rate({ system, message: buildComparisonMessage({ first, second }, set.category.slots) })
      if (!hasIdentity(usage, identity)) {
        throw new Error(
          `Claude Code changed from ${identity.claudeCodeVersion} to ${usage.claudeCodeVersion} during this run, or its config folder changed. Nothing was saved for this call. Run rater-check ${categoryId} close again.`,
        )
      }
      const extra = usage.inputTokens - estimateInputTokens(set, [{ first, second }])
      if (extra > contextLimit) {
        throw new Error(
          `Claude Code used ${extra} input tokens beyond the request on this call, more than the ${contextLimit} its close check allows. Its config folder or built-in context changed. Nothing was saved for this call.`,
        )
      }
      const comparison: Comparison = {
        first: first.id,
        second: second.id,
        winner: verdict.choice === "A" ? first.id : second.id,
        reason: verdict.reason,
        model,
        ratedAt: new Date().toISOString(),
        firstHash: hashes[first.id],
        secondHash: hashes[second.id],
        via: "claude-code",
        ...usage,
      }
      await appendFile(files.comparisons, asLines([comparison]))
      backup.onRated(comparison, index + 1, matchups.length)
      return comparison
    },
  )
  return { status: "rated", rated: rated.length, remaining: remaining - rated.length, waiting }
}

interface Run {
  categoryId: string
  set: RatingSet
  category?: RatingSet
  files: RunFiles
  plan?: Plan
}

const rateRun = async (run: Run, model: string, limit: number, backup?: Backup): Promise<RateOutcome> => {
  const set = await setAsideSuperseded(run.set, run.files)
  assertOneModel(set, run.categoryId, model)

  const pending = await loadPendingBatch(run.files.pendingBatch)
  if (pending) return collect(set, run.files, run.plan, pending)
  const unrated = remainingMatchups(set, run.plan?.(set.comparisons))
  if (unrated.length === 0) return { status: "complete" }
  return backup
    ? askEach(run.categoryId, set, run.files, model, await backup.admit(run.category ?? set, unrated), limit, unrated.length, backup)
    : submit(set, run.files, model, unrated.slice(0, limit), unrated.length)
}

const loadForRating = async (root: string, categoryId: string): Promise<{ set: RatingSet; paths: CategoryPaths }> => {
  const paths = pathsFor(root, categoryId)
  const set = await loadRatingSet(root, categoryId)
  const problems = findSetProblems(set)
  if (problems.length > 0) throw new Error(`Fix these before rating:\n${problems.join("\n")}`)
  await mkdir(paths.runDir, { recursive: true })
  return { set, paths }
}

export const rateCategory = async (
  root: string,
  categoryId: string,
  model: string,
  limit = Number.POSITIVE_INFINITY,
  backup?: Backup,
): Promise<RateOutcome> => {
  const { set, paths } = await loadForRating(root, categoryId)
  return rateRun({ categoryId, set, files: paths }, model, limit, backup)
}

export const rateStability = async (
  root: string,
  categoryId: string,
  model: string,
  limit = Number.POSITIVE_INFINITY,
  backup?: Backup,
): Promise<RateOutcome> => {
  const { set, paths } = await loadForRating(root, categoryId)
  assertFullyRated(set, categoryId, "its rewordings")
  assertOneModel(set, categoryId, model)
  const files = {
    comparisons: paths.stability,
    superseded: paths.stabilitySuperseded,
    pendingBatch: paths.stabilityBatch,
  }
  const plan = (stability: Comparison[]): Matchup[] => plannedStabilityMatchups({ ...set, stability })
  return rateRun({ categoryId, set: stabilityRun(set), category: set, files, plan }, model, limit, backup)
}

const panelCandidates = (set: RatingSet, run: RunSummary): string[] => [
  ...set.category.anchors.map((anchor) => anchor.id),
  ...set.packets
    .filter((packet) => packet.items.length > 0 && heldBackReasons(set, run, packet).length === 0)
    .map((packet) => packet.id),
]

export const panelFor = (set: RatingSet): string[] | null => {
  if (set.panel) return set.panel
  if (remainingMatchups(set).length > 0) return null
  const run = summarizeRun(set)
  return run.scaleIsValid ? choosePanel(run.scores, panelCandidates(set, run)) : null
}

export const placeRecords = async (
  root: string,
  categoryId: string,
  model: string,
  limit = Number.POSITIVE_INFINITY,
  backup?: Backup,
): Promise<RateOutcome> => {
  const { set, paths } = await loadForRating(root, categoryId)
  if (!set.placements.some((placed) => placed.items.length > 0)) {
    throw new Error(`placements/${categoryId} holds no records with evidence to place.`)
  }
  assertFullyRated(set, categoryId, "placing records on it")
  assertOneModel(set, categoryId, model)
  const panel = panelFor(set)
  if (!panel) throw new Error(`The anchors of ${categoryId} came out of order, so it has no scale to place records on.`)
  if (!set.panel) {
    await writeFile(paths.panel, `${JSON.stringify({ chosenAt: new Date().toISOString(), ids: panel }, null, 2)}\n`)
  }
  const files = { comparisons: paths.placed, superseded: paths.placedSuperseded, pendingBatch: paths.placedBatch }
  return rateRun({ categoryId, set: placementRun(set, panel), category: set, files, plan: () => placementMatchups(set, panel) }, model, limit, backup)
}

export const admitPlacing =
  (root: string, categoryId: string, rater: CliRater): Backup["admit"] =>
  async (category, unrated) => {
    const identity = await rater.identity()
    const { contextLimit } = await clearBackup(root, categoryId, category, identity)
    return { matchups: unrated, contextLimit, waiting: 0, identity }
  }

const percent = (share: number): string => `${Math.round(share * 100)}%`

const hashFor = (answer: Comparison, id: string): string | undefined =>
  answer.first === id ? answer.firstHash : answer.second === id ? answer.secondHash : undefined

const byRatedAt = (earlier: Comparison, later: Comparison): number => earlier.ratedAt.localeCompare(later.ratedAt)

const previousVersionRatedByBackup = (category: RatingSet, today: Record<string, string>, id: string): boolean => {
  const older = category.superseded.filter((answer) => {
    const saved = hashFor(answer, id)
    return saved !== undefined && saved !== today[id]
  })
  const previous = older.toSorted(byRatedAt).at(-1)
  if (previous === undefined) return false
  const previousHash = hashFor(previous, id)
  const first = older.filter((answer) => hashFor(answer, id) === previousHash).toSorted(byRatedAt)[0]
  return first.via !== undefined
}

const hasCurrentApiAnswer = (category: RatingSet, id: string): boolean =>
  category.comparisons.some((answer) => answer.via === undefined && (answer.first === id || answer.second === id))

const assertWithinThird = (categoryId: string, category: RatingSet, unrated: Matchup[]): void => {
  const backup = category.comparisons.filter((answer) => answer.via !== undefined).length + unrated.length
  const total = category.comparisons.length + unrated.length
  if (3 * backup > total) {
    throw new Error(
      `Rating the rest of ${categoryId} through Claude Code would leave ${backup} of ${total} comparisons (${percent(backup / total)}) from the backup, more than a third. It waits for the API.`,
    )
  }
}

const assertNotRatedByBackupBefore = (category: RatingSet, unrated: Matchup[]): void => {
  const today = fingerprintRecords(category)
  const ids = [...new Set(unrated.flatMap(({ first, second }) => [first.id, second.id]))]
    .filter((id) => !hasCurrentApiAnswer(category, id))
    .filter((id) => previousVersionRatedByBackup(category, today, id))
  if (ids.length > 0) {
    throw new Error(
      `${ids.join(", ")} ${ids.length === 1 ? "was" : "were"} rated through Claude Code last time, so ${ids.length === 1 ? "it waits" : "they wait"} for the API.`,
    )
  }
}

export const admitRating =
  (root: string, categoryId: string, rater: CliRater): Backup["admit"] =>
  async (category, unrated) => {
    const identity = await rater.identity()
    const { contextLimit } = await clearBackup(root, categoryId, category, identity)
    assertWithinThird(categoryId, category, unrated)
    assertNotRatedByBackupBefore(category, unrated)
    return { matchups: unrated, contextLimit, waiting: 0, identity }
  }

const sameOrder = (matchup: Matchup) => (other: Matchup): boolean => other.first.id === matchup.first.id && other.second.id === matchup.second.id

export const admitStability =
  (root: string, categoryId: string, rater: CliRater): Backup["admit"] =>
  async (category, unrated) => {
    const identity = await rater.identity()
    const { core, contextLimit } = await clearBackup(root, categoryId, category, identity)
    const inCore = new Set(core.ids)
    const baseOf = (id: string): string => category.rewordings.find((rewording) => rewording.id === id)?.baseId ?? id
    const firstOrders = stabilityMatchups(category)
    const backupAnswered = currentComparisons(stabilityRun(category)).filter((answer) => answer.via !== undefined)
    const touchesChange = ({ first, second }: Matchup): boolean => !inCore.has(baseOf(first.id)) || !inCore.has(baseOf(second.id))
    const secondOrderOfBackupVersion = (matchup: Matchup): boolean =>
      !firstOrders.some(sameOrder(matchup)) &&
      [matchup.first.id, matchup.second.id]
        .filter((id) => baseOf(id) !== id)
        .some((id) => backupAnswered.some((answer) => answer.first === id || answer.second === id))
    const admitted = unrated.filter((matchup) => touchesChange(matchup) || secondOrderOfBackupVersion(matchup))
    return { matchups: admitted, contextLimit, waiting: unrated.length - admitted.length, identity }
  }
