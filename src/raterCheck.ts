import { createHash } from "node:crypto"
import { appendFile } from "node:fs/promises"

import { CLOSE_POINTS } from "./apiCore.ts"
import {
  buildComparisonMessage,
  buildSystemPrompt,
  currentComparisons,
  estimateInputTokens,
  fingerprintRecords,
  type Matchup,
} from "./comparisons.ts"
import { loadCheckedAnswers, loadRatingSet, pathsFor, type CheckedAnswer, type Comparison, type RatingSet } from "./files.ts"
import type { CliRater } from "./rater.ts"
import { findSetProblems, ratedPackets } from "./ratingSet.ts"
import { summarizeRun } from "./report.ts"
import { inSequence } from "./voteSources.ts"

export const LINE_MARGIN = 0.05

export interface Order {
  first: string
  second: string
}

export interface CheckSample {
  pairs: number
  withinPoints?: number
}

export const CLOSE_SAMPLE: CheckSample = { pairs: Number.POSITIVE_INFINITY, withinPoints: CLOSE_POINTS }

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

const isWithin = (set: RatingSet, points: number): ((pair: Order) => boolean) => {
  const { scores } = summarizeRun(set)
  return ({ first, second }) => Math.abs(scores[first] - scores[second]) < points
}

const planFor = (set: RatingSet, saved: Comparison[], sample: CheckSample): Order[] =>
  samplePairs(saved, sample.pairs, sample.withinPoints === undefined ? undefined : isWithin(set, sample.withinPoints))

const isCurrentFor = (set: RatingSet, plan: Order[]): ((answer: CheckedAnswer) => boolean) => {
  const planned = new Set(plan.map(orderKey))
  const hashes = fingerprintRecords(set)
  return (answer) => planned.has(orderKey(answer)) && answer.firstHash === hashes[answer.first] && answer.secondHash === hashes[answer.second]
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
  const saved = currentComparisons(set)
  const otherModel = saved.find((answer) => answer.model !== model)?.model
  if (otherModel !== undefined) throw new Error(`runs/${categoryId} holds ratings from ${otherModel}. Set RATER_MODEL to it.`)
  const savedWinner = new Map(saved.map((answer) => [orderKey(answer), answer.winner]))
  const hashes = fingerprintRecords(set)
  const packets = Object.fromEntries(ratedPackets(set).map((packet) => [packet.id, packet]))
  const file = pathsFor(root, categoryId).raterCheck
  const plan = planFor(set, saved, sample)
  const earlier = (await loadCheckedAnswers(file)).filter(isCurrentFor(set, plan))
  const answered = new Set(earlier.map(orderKey))
  const unanswered = plan.filter((order) => !answered.has(orderKey(order)))
  const system = buildSystemPrompt(set.category)
  const matchup = ({ first, second }: Order): Matchup => ({ first: packets[first], second: packets[second] })
  const fresh = await inSequence(unanswered.map((order, index) => ({ order, index })), async ({ order, index }) => {
    const { verdict, usage } = await rater.rate({ system, message: buildComparisonMessage(matchup(order), set.category.slots) })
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

export const closeCheckHolds = (set: RatingSet, checked: CheckedAnswer[]): boolean => {
  const saved = currentComparisons(set)
  const plan = planFor(set, saved, CLOSE_SAMPLE)
  const answered = checked.filter(isCurrentFor(set, plan))
  return new Set(answered.map(orderKey)).size === plan.length && summarizeCheck(saved, answered).holds
}
