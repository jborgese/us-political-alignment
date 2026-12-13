import { currentComparisons } from "./comparisons.ts"
import type { Comparison, RatingSet } from "./files.ts"
import { ratedPackets } from "./ratingSet.ts"
import { anchorsInOrder, fitBradleyTerry, toAnchoredScale, toOutcomes, type Scores } from "./scoring.ts"

export const CLOSE_POINTS = 10
export const CLOSE_PAIRS_NEEDED = 100

export interface Pair {
  first: string
  second: string
}

export interface ApiCore {
  ids: string[]
  scores: Scores
  closePairs: Pair[]
}

export const apiAnswers = (set: RatingSet): Comparison[] => currentComparisons(set).filter((saved) => !saved.via)

const pairsOf = (ids: string[]): Pair[] =>
  ids.flatMap((first, index) => ids.slice(index + 1).map((second) => ({ first, second })))

const incompletePairs = (ids: string[], answers: Comparison[]): Pair[] => {
  const answered = new Set(answers.map(({ first, second }) => `${first}\n${second}`))
  return pairsOf(ids).filter(
    ({ first, second }) => !answered.has(`${first}\n${second}`) || !answered.has(`${second}\n${first}`),
  )
}

const mostMissing = (ids: string[], missing: Pair[]): string =>
  ids
    .map((id) => ({ id, count: missing.filter(({ first, second }) => first === id || second === id).length }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))[0].id

const complete = (ids: string[], anchorIds: string[], answers: Comparison[]): string[] | null => {
  const missing = incompletePairs(ids, answers)
  if (missing.length === 0) return ids
  if (missing.some(({ first, second }) => anchorIds.includes(first) && anchorIds.includes(second))) return null
  const dropped = mostMissing(
    ids.filter((id) => !anchorIds.includes(id)),
    missing,
  )
  return complete(
    ids.filter((id) => id !== dropped),
    anchorIds,
    answers,
  )
}

export const apiCore = (set: RatingSet): ApiCore | null => {
  const anchorIds = set.category.anchors.map(({ id }) => id)
  const answers = apiAnswers(set)
  const ids = complete(
    ratedPackets(set).map(({ id }) => id),
    anchorIds,
    answers,
  )
  if (ids === null) return null
  const fitted = fitBradleyTerry(
    ids,
    toOutcomes(answers.filter(({ first, second }) => ids.includes(first) && ids.includes(second))),
  )
  if (!anchorsInOrder(fitted, anchorIds)) return null
  const scores = toAnchoredScale(fitted, anchorIds[0], anchorIds[anchorIds.length - 1])
  const closePairs = pairsOf(ids)
    .map(({ first, second }) => (first < second ? { first, second } : { first: second, second: first }))
    .filter(({ first, second }) => Math.abs(scores[first] - scores[second]) < CLOSE_POINTS)
  return { ids, scores, closePairs }
}
