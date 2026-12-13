import { createHash } from "node:crypto"
import { appendFile } from "node:fs/promises"
import path from "node:path"

import { apiAnswers, apiCore, CLOSE_PAIRS_NEEDED, CLOSE_POINTS, type ApiCore } from "./apiCore.ts"
import {
  buildComparisonMessage,
  buildSystemPrompt,
  estimateInputTokens,
  fingerprintRecords,
  type Matchup,
} from "./comparisons.ts"
import {
  hasIdentity,
  loadCheckedAnswers,
  loadPlannedCategories,
  loadRatingSet,
  pathsFor,
  type CheckedAnswer,
  type Comparison,
  type RatingSet,
} from "./files.ts"
import type { CliIdentity, CliRater } from "./rater.ts"
import { findSetProblems, ratedPackets } from "./ratingSet.ts"
import { inSequence } from "./voteSources.ts"

export const LINE_MARGIN = 0.05

const CONTEXT_MARGIN = 1.25

export interface Order {
  first: string
  second: string
}

export type CheckSample = { pairs: number } | "close"

export interface CheckSummary {
  answers: number
  pairs: number
  agreement: number
  consistency: number
  savedConsistency: number
  needed: number
  meanInputTokens: number
  holds: boolean
}

export interface CheckProgress {
  answer: CheckedAnswer
  agrees: boolean
  done: number
  total: number
}

export interface CheckResult extends CheckSummary {
  estimatedInputTokens: number
  file: string
}

export interface BackupClearance {
  core: ApiCore
  contextLimit: number
}

const orderKey = ({ first, second }: Order): string => `${first}|${second}`

const sampleRank = (order: Order): string => createHash("sha256").update(`rater-check|${orderKey(order)}`).digest("hex")

export const samplePairs = (saved: Comparison[], count: number, isWanted: (pair: Order) => boolean = () => true): Order[] => {
  const orders = new Set(saved.map(orderKey))
  return saved
    .filter(({ first, second }) => first < second && orders.has(orderKey({ first: second, second: first })))
    .filter(isWanted)
    .map(({ first, second }) => ({ first, second, rank: sampleRank({ first, second }) }))
    .toSorted((a, b) => a.rank.localeCompare(b.rank))
    .slice(0, count)
    .flatMap(({ first, second }) => [
      { first, second },
      { first: second, second: first },
    ])
}

export const closePlan = (core: ApiCore): Order[] =>
  core.closePairs.flatMap(({ first, second }) => [
    { first, second },
    { first: second, second: first },
  ])

export const countedAnswers = (set: RatingSet, checked: CheckedAnswer[], plan: Order[], identity: CliIdentity): CheckedAnswer[] => {
  const planned = new Set(plan.map(orderKey))
  const hashes = fingerprintRecords(set)
  const latest = checked
    .filter(
      (answer) =>
        planned.has(orderKey(answer)) &&
        answer.firstHash === hashes[answer.first] &&
        answer.secondHash === hashes[answer.second] &&
        hasIdentity(answer, identity),
    )
    .reduce((byOrder, answer) => {
      const kept = byOrder.get(orderKey(answer))
      return kept !== undefined && kept.ratedAt > answer.ratedAt ? byOrder : new Map(byOrder).set(orderKey(answer), answer)
    }, new Map<string, CheckedAnswer>())
  return [...latest.values()]
}

const closeCoreOf = (set: RatingSet): ApiCore | null => {
  const core = apiCore(set)
  return core !== null && core.closePairs.length >= CLOSE_PAIRS_NEEDED ? core : null
}

const closeCore = (set: RatingSet, categoryId: string): ApiCore => {
  const core = apiCore(set)
  if (core === null) {
    throw new Error(
      `${categoryId} has no API core: no set of records the API rated in every pair, in both orders, that keeps the anchors in order. It waits for the API.`,
    )
  }
  if (core.closePairs.length < CLOSE_PAIRS_NEEDED) {
    const count = core.closePairs.length
    throw new Error(
      `${categoryId}'s API core has ${count} ${count === 1 ? "pair" : "pairs"} less than ${CLOSE_POINTS} points apart, fewer than the ${CLOSE_PAIRS_NEEDED} the backup needs. It waits for the API.`,
    )
  }
  return core
}

const planFor = (set: RatingSet, categoryId: string, sample: CheckSample): Order[] =>
  sample === "close" ? closePlan(closeCore(set, categoryId)) : samplePairs(apiAnswers(set), sample.pairs)

const matchupFor = (set: RatingSet): ((order: Order) => Matchup) => {
  const packets = Object.fromEntries(ratedPackets(set).map((packet) => [packet.id, packet]))
  return ({ first, second }) => ({ first: packets[first], second: packets[second] })
}

const share = (count: number, total: number): number => (total === 0 ? 0 : count / total)

const sameInBothOrders = (answers: Comparison[]): { pairs: number; same: number } => {
  const byOrder = new Map(answers.map((answer) => [orderKey(answer), answer.winner]))
  const forward = answers.filter(({ first, second }) => first < second && byOrder.has(orderKey({ first: second, second: first })))
  return {
    pairs: forward.length,
    same: forward.filter((answer) => byOrder.get(orderKey({ first: answer.second, second: answer.first })) === answer.winner).length,
  }
}

export const summarizeCheck = (saved: Comparison[], checked: CheckedAnswer[]): CheckSummary => {
  const savedWinner = new Map(saved.map((answer) => [orderKey(answer), answer.winner]))
  const matched = checked.filter((answer) => savedWinner.has(orderKey(answer)))
  const agreement = share(matched.filter((answer) => savedWinner.get(orderKey(answer)) === answer.winner).length, matched.length)
  const own = sameInBothOrders(matched)
  const checkedOrders = new Set(matched.map(orderKey))
  const before = sameInBothOrders(saved.filter((answer) => checkedOrders.has(orderKey(answer))))
  const consistency = share(own.same, own.pairs)
  const savedConsistency = share(before.same, before.pairs)
  const needed = savedConsistency - LINE_MARGIN
  return {
    answers: matched.length,
    pairs: own.pairs,
    agreement,
    consistency,
    savedConsistency,
    needed,
    meanInputTokens: Math.round(share(matched.reduce((sum, answer) => sum + answer.inputTokens, 0), matched.length)),
    holds: matched.length > 0 && agreement >= needed && consistency >= needed,
  }
}

export const checkRater = async (
  root: string,
  categoryId: string,
  model: string,
  sample: CheckSample,
  rater: CliRater,
  onAnswer: (progress: CheckProgress) => void,
): Promise<CheckResult> => {
  const set = await loadRatingSet(root, categoryId)
  const problems = findSetProblems(set)
  if (problems.length > 0) throw new Error(`Fix these before rating:\n${problems.join("\n")}`)
  const identity = await rater.identity()
  const saved = apiAnswers(set)
  const otherModel = saved.find((answer) => answer.model !== model)?.model
  if (otherModel !== undefined) throw new Error(`runs/${categoryId} holds ratings from ${otherModel}. Set RATER_MODEL to it.`)
  const savedWinner = new Map(saved.map((answer) => [orderKey(answer), answer.winner]))
  const hashes = fingerprintRecords(set)
  const file = pathsFor(root, categoryId).raterCheck
  const plan = planFor(set, categoryId, sample)
  const earlier = countedAnswers(set, await loadCheckedAnswers(file), plan, identity)
  const answered = new Set(earlier.map(orderKey))
  const unanswered = plan.filter((order) => !answered.has(orderKey(order)))
  const system = buildSystemPrompt(set.category)
  const matchup = matchupFor(set)
  const fresh = await inSequence(unanswered.map((order, index) => ({ order, index })), async ({ order, index }) => {
    const { verdict, usage } = await rater.rate({ system, message: buildComparisonMessage(matchup(order), set.category.slots) })
    if (!hasIdentity(usage, identity)) {
      throw new Error(
        `Claude Code changed from ${identity.claudeCodeVersion} to ${usage.claudeCodeVersion} during this check, or its config folder changed. Nothing was saved for this call. Run the check again.`,
      )
    }
    const answer: CheckedAnswer = {
      first: order.first,
      second: order.second,
      winner: verdict.choice === "A" ? order.first : order.second,
      reason: verdict.reason,
      model,
      ratedAt: new Date().toISOString(),
      firstHash: hashes[order.first],
      secondHash: hashes[order.second],
      via: "claude-code",
      ...usage,
    }
    await appendFile(file, `${JSON.stringify(answer)}\n`)
    onAnswer({ answer, agrees: savedWinner.get(orderKey(order)) === answer.winner, done: earlier.length + index + 1, total: plan.length })
    return answer
  })
  return {
    ...summarizeCheck(saved, [...earlier, ...fresh]),
    estimatedInputTokens: Math.round(share(estimateInputTokens(set, plan.map(matchup)), plan.length)),
    file,
  }
}

export const closeCheckHolds = (set: RatingSet, checked: CheckedAnswer[], identity: CliIdentity): boolean => {
  const core = closeCoreOf(set)
  if (core === null) return false
  const plan = closePlan(core)
  const answered = countedAnswers(set, checked, plan, identity)
  return answered.length === plan.length && summarizeCheck(apiAnswers(set), answered).holds
}

const meanOverhead = (set: RatingSet, answers: CheckedAnswer[]): number => {
  const matchup = matchupFor(set)
  const overheads = answers.map((answer) => answer.inputTokens - estimateInputTokens(set, [matchup(answer)]))
  return share(overheads.reduce((sum, overhead) => sum + overhead, 0), overheads.length)
}

export const clearBackup = async (root: string, categoryId: string, set: RatingSet, identity: CliIdentity): Promise<BackupClearance> => {
  const planned = await loadPlannedCategories(path.join(root, "site", "categories.json"))
  if (!planned.some(({ id, published }) => id === categoryId && published)) {
    throw new Error(`${categoryId} is not published, so the backup cannot rate it. It waits for the API.`)
  }
  const core = closeCore(set, categoryId)
  const checked = await loadCheckedAnswers(pathsFor(root, categoryId).raterCheck)
  if (!closeCheckHolds(set, checked, identity)) {
    throw new Error(
      `Claude Code ${identity.claudeCodeVersion} has not passed the close-pair check on ${categoryId} in this config folder. Run rater-check ${categoryId} close first.`,
    )
  }
  return { core, contextLimit: Math.round(CONTEXT_MARGIN * meanOverhead(set, countedAnswers(set, checked, closePlan(core), identity))) }
}
