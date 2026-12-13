import { apiAnswers, apiCore } from "./apiCore.ts"
import { currentComparisons, remainingMatchups, stabilityRun } from "./comparisons.ts"
import type { Comparison, RatingSet } from "./files.ts"
import { LINE_MARGIN } from "./raterCheck.ts"
import { previousScores, summarizeRun } from "./report.ts"
import { ratedPackets } from "./ratingSet.ts"
import { remainingStabilityMatchups } from "./stability.ts"
import type { Scores } from "./scoring.ts"

const BIN_POINTS = 2

const DISTANCE_BANDS = [
  { band: "under 3", from: 0, to: 3 },
  { band: "3 to 5", from: 3, to: 5 },
  { band: "5 to 10", from: 5, to: 10 },
  { band: "10 or more", from: 10, to: Infinity },
]

export interface AfterRunCheck {
  changedPairs: number
  agreement: number
  expected: number
  needed: number
  holds: boolean
  firstListed: { backup: number; api: number }
  sameAsOldApi: { band: string; answers: number; same: number }[]
  moves: { id: string; move: number }[]
}

interface Pair {
  first: Comparison
  second: Comparison
}

const share = (count: number, total: number): number => (total === 0 ? 1 : count / total)

const percent = (value: number): string => `${Math.round(value * 100)}%`

const isBackup = (saved: Comparison): boolean => saved.via === "claude-code"

const pairsByOrders = (answers: Comparison[]): Pair[] =>
  answers
    .filter(({ first, second }) => first < second)
    .flatMap((saved) =>
      answers
        .filter((mirror) => mirror.first === saved.second && mirror.second === saved.first)
        .map((mirror) => ({ first: saved, second: mirror })),
    )

const agrees = ({ first, second }: Pair): boolean => first.winner === second.winner

const distanceOf = (scores: Scores, { first }: Pair): number => Math.abs(scores[first.first] - scores[first.second])

export interface Measured {
  distance: number
  agrees: boolean
}

export const binOf = (distance: number): number => Math.floor(distance / BIN_POINTS)

const nearestBin = (bins: number[], bin: number): number =>
  bins.toSorted((a, b) => Math.abs(a - bin) - Math.abs(b - bin) || a - b)[0]

const apiAgreementByBin = (core: Measured[]): Map<number, number> => {
  const binned = core.map(({ distance, agrees }) => ({ bin: binOf(distance), agrees }))
  return new Map(
    [...new Set(binned.map(({ bin }) => bin))].map((bin) => {
      const inBin = binned.filter((entry) => entry.bin === bin)
      return [bin, share(inBin.filter((entry) => entry.agrees).length, inBin.length)]
    }),
  )
}

export const expectedAgreement = (changedDistances: number[], core: Measured[]): number => {
  const byBin = apiAgreementByBin(core)
  const bins = [...byBin.keys()]
  if (changedDistances.length === 0 || bins.length === 0) return 1
  const expected = changedDistances.map((distance) => byBin.get(nearestBin(bins, binOf(distance))) ?? 1)
  return expected.reduce((sum, value) => sum + value, 0) / expected.length
}

export const lineVerdict = (agreement: number, expected: number, hasCore: boolean): { needed: number; holds: boolean } => {
  const needed = expected - LINE_MARGIN
  return { needed, holds: hasCore && agreement >= needed }
}

const measured = (scores: Scores, pairs: Pair[]): Measured[] =>
  pairs.map((pair) => ({ distance: distanceOf(scores, pair), agrees: agrees(pair) }))

const firstListedShare = (answers: Comparison[]): number =>
  share(answers.filter((saved) => saved.winner === saved.first).length, answers.length)

const sameAsOldApi = (set: RatingSet, changed: Pair[], scores: Scores): AfterRunCheck["sameAsOldApi"] => {
  const old = set.superseded.filter((saved) => !isBackup(saved))
  const compared = changed.flatMap((pair) =>
    [pair.first, pair.second].flatMap((backup) =>
      old
        .filter((saved) => saved.first === backup.first && saved.second === backup.second)
        .toSorted((a, b) => b.ratedAt.localeCompare(a.ratedAt))
        .slice(0, 1)
        .map((saved) => ({ distance: distanceOf(scores, pair), same: saved.winner === backup.winner })),
    ),
  )
  return DISTANCE_BANDS.map(({ band, from, to }) => {
    const inBand = compared.filter(({ distance }) => distance >= from && distance < to)
    return { band, answers: inBand.length, same: inBand.filter(({ same }) => same).length }
  })
}

const movesOf = (set: RatingSet, changedIds: string[], scores: Scores): AfterRunCheck["moves"] => {
  const earlier = previousScores(set)
  return earlier ? changedIds.map((id) => ({ id, move: scores[id] - earlier[id] })) : []
}

export const afterRunCheck = (set: RatingSet): AfterRunCheck | null => {
  const current = currentComparisons(set)
  if (!current.some(isBackup) || remainingMatchups(set).length > 0) return null
  const { scores } = summarizeRun(set)
  const core = apiCore(set)
  const coreIds = core?.ids ?? []
  const outsideCore = (id: string): boolean => !coreIds.includes(id)
  const pairs = pairsByOrders(current)
  const changed = pairs.filter(({ first }) => outsideCore(first.first) || outsideCore(first.second))
  const changedAnswers = changed.flatMap(({ first, second }) => [first, second])
  const corePairs = pairsByOrders(apiAnswers(set)).filter(
    ({ first }) => !outsideCore(first.first) && !outsideCore(first.second),
  )
  const agreement = share(changed.filter(agrees).length, changed.length)
  const expected = core
    ? expectedAgreement(
        changed.map((pair) => distanceOf(scores, pair)),
        measured(scores, corePairs),
      )
    : 1
  const { needed, holds } = lineVerdict(agreement, expected, core !== null)
  return {
    changedPairs: changed.length,
    agreement,
    expected,
    needed,
    holds,
    firstListed: {
      backup: firstListedShare(changedAnswers),
      api: firstListedShare(corePairs.flatMap(({ first, second }) => [first, second])),
    },
    sameAsOldApi: sameAsOldApi(set, changed, scores),
    moves: movesOf(
      set,
      ratedPackets(set)
        .map(({ id }) => id)
        .filter(outsideCore),
      scores,
    ),
  }
}

const unfingerprinted = (answers: Comparison[]): boolean =>
  answers.some((saved) => isBackup(saved) && (!saved.claudeCodeVersion || !saved.configFolder || !saved.servedModels))

export const publicationProblems = (set: RatingSet): string[] => {
  const scale = currentComparisons(set)
  const stability = currentComparisons(stabilityRun(set))
  const hasBackup = [...scale, ...stability].some(isBackup)
  const unrated = hasBackup ? remainingStabilityMatchups(set).length : 0
  const check = afterRunCheck(set)
  return [
    ...(unfingerprinted(scale) ? ["A Claude Code answer in comparisons.jsonl has no fingerprint."] : []),
    ...(unfingerprinted(stability) ? ["A Claude Code answer in stability.jsonl has no fingerprint."] : []),
    ...(unrated > 0
      ? [`${unrated} wording-test comparisons are unrated, and the scale has Claude Code answers.`]
      : []),
    ...(check && !check.holds
      ? [
          `The after-run check failed: Claude Code agreed across orders on ${percent(check.agreement)} of changed pairs, needing ${percent(check.needed)}.`,
        ]
      : []),
  ]
}
