import { apiAnswers, apiCore } from "./apiCore.ts"
import { currentComparisons, estimateInputTokens, fingerprintRecords, remainingMatchups, stabilityRun } from "./comparisons.ts"
import type { CheckedAnswer, Comparison, RatingSet } from "./files.ts"
import { closeCheckHolds, closePlan, countedAnswers, LINE_MARGIN, summarizeCheck } from "./raterCheck.ts"
import { nameOf, summarizeRun } from "./report.ts"
import { placementRun } from "./placement.ts"
import { ratedPackets } from "./ratingSet.ts"
import { remainingStabilityMatchups } from "./stability.ts"
import { fitBradleyTerry, toAnchoredScale, toOutcomes, type Scores } from "./scoring.ts"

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

export interface BackupCount {
  backup: number
  total: number
}

export interface BackupCounts {
  scale: BackupCount
  stability: BackupCount
  placements: BackupCount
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

const scoresBeforeChange = (set: RatingSet, changedIds: string[]): Scores | undefined => {
  const hashes = fingerprintRecords(set)
  const asBeforeChange = (id: string, hash: string | undefined): boolean =>
    hash !== undefined && (changedIds.includes(id) ? hash !== hashes[id] : hash === hashes[id])
  const earlier = set.superseded
    .filter((saved) => !isBackup(saved) && (changedIds.includes(saved.first) || changedIds.includes(saved.second)))
    .filter((saved) => asBeforeChange(saved.first, saved.firstHash) && asBeforeChange(saved.second, saved.secondHash))
    .toSorted((a, b) => b.ratedAt.localeCompare(a.ratedAt))
  if (earlier.length === 0) return undefined
  const answers = set.comparisons.map(
    (current) => earlier.find((saved) => saved.first === current.first && saved.second === current.second) ?? current,
  )
  const anchorIds = set.category.anchors.map(({ id }) => id)
  return toAnchoredScale(
    fitBradleyTerry(ratedPackets(set).map(({ id }) => id), toOutcomes(answers)),
    anchorIds[0],
    anchorIds[anchorIds.length - 1],
  )
}

const movesOf = (set: RatingSet, changedIds: string[], scores: Scores): AfterRunCheck["moves"] => {
  const earlier = scoresBeforeChange(set, changedIds)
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

const countOf = (answers: Comparison[]): BackupCount => ({ backup: answers.filter(isBackup).length, total: answers.length })

export const backupCounts = (set: RatingSet): BackupCounts => ({
  scale: countOf(currentComparisons(set)),
  stability: countOf(currentComparisons(stabilityRun(set))),
  placements: countOf(set.panel ? currentComparisons(placementRun(set, set.panel)) : []),
})

export const hasBackup = (counts: BackupCounts): boolean =>
  [counts.scale, counts.stability, counts.placements].some(({ backup }) => backup > 0)

const runsOf = (set: RatingSet): RatingSet[] => [
  set,
  stabilityRun(set),
  ...(set.panel ? [placementRun(set, set.panel)] : []),
]

const mean = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length)

const identityLabel = (version: string | undefined, folder: string | undefined): string =>
  `Claude Code ${version ?? "unknown"}, config folder ${folder ?? "unknown"}`

const countLines = (counts: BackupCounts): string[] =>
  [
    { label: "Comparisons", count: counts.scale },
    { label: "Wording-test comparisons", count: counts.stability },
    { label: "Placement comparisons", count: counts.placements },
  ]
    .filter(({ count }) => count.backup > 0)
    .map(({ label, count }) => `- ${label}: ${count.backup} of ${count.total} through Claude Code`)

const identitiesOf = (answers: Comparison[]): { version: string | undefined; folder: string | undefined }[] =>
  answers
    .map(({ claudeCodeVersion, configFolder }) => ({ version: claudeCodeVersion, folder: configFolder }))
    .filter((identity, index, all) => all.findIndex((other) => other.version === identity.version && other.folder === identity.folder) === index)

const versionLines = (answers: Comparison[]): string[] =>
  identitiesOf(answers).map(({ version, folder }) => {
    const count = answers.filter((saved) => saved.claudeCodeVersion === version && saved.configFolder === folder).length
    return `- ${identityLabel(version, folder)}: ${count} answers`
  })

const closeCheckLines = (set: RatingSet, checked: CheckedAnswer[], answers: Comparison[]): string[] => {
  const core = apiCore(set)
  return identitiesOf(answers).map(({ version, folder }) => {
    const label = `- Close check, ${identityLabel(version, folder)}:`
    if (core === null) return `${label} no API core, so no close pairs to check`
    if (version === undefined || folder === undefined) return `${label} no fingerprint to check against`
    const plan = closePlan(core)
    const identity = { claudeCodeVersion: version, configFolder: folder }
    const counted = countedAnswers(set, checked, plan, identity)
    if (counted.length === 0) return `${label} no answers saved`
    const summary = summarizeCheck(apiAnswers(set), counted)
    const incomplete = counted.length < plan.length ? ", incomplete" : ""
    return `${label} ${summary.answers} answers of ${plan.length} planned${incomplete}, agreement with the API ${percent(summary.agreement)}, consistency across orders ${percent(summary.consistency)}, each needing ${percent(summary.needed)}, holds: ${closeCheckHolds(set, checked, identity) ? "yes" : "no"}`
  })
}

const afterRunLines = (set: RatingSet, counts: BackupCounts): string[] => {
  const check = afterRunCheck(set)
  if (counts.scale.backup === 0) {
    return ["- After-run check: does not apply, because no scale comparison came through Claude Code"]
  }
  if (check === null) return ["- After-run check: not available until the scale is fully rated"]
  const old = check.sameAsOldApi.map(({ band, answers, same }) => `${band}: ${same} of ${answers}`).join(", ")
  const moves = check.moves.toSorted((a, b) => Math.abs(b.move) - Math.abs(a.move)).map(({ id, move }) => `${nameOf(set, id)} ${move.toFixed(1)}`)
  return [
    `- After-run check: ${check.changedPairs} changed pairs, agreement across orders ${percent(check.agreement)}, needed ${percent(check.needed)} (the API's ${percent(check.expected)} at the same distances, less ${percent(LINE_MARGIN)}), holds: ${check.holds ? "yes" : "no"}`,
    `- Won by the record listed first: Claude Code ${percent(check.firstListed.backup)}, API ${percent(check.firstListed.api)}`,
    `- Same winner as the old API answer, by distance apart: ${old}`,
    ...(moves.length > 0 ? [`- Move of each changed record's score, largest first: ${moves.join(", ")} points`] : []),
  ]
}

const tokenLines = (set: RatingSet): string[] => {
  const measured = runsOf(set).flatMap((run) => {
    const packets = Object.fromEntries(ratedPackets(run).map((packet) => [packet.id, packet]))
    return currentComparisons(run)
      .filter(isBackup)
      .flatMap(({ first, second, inputTokens }) =>
        inputTokens === undefined || !(first in packets) || !(second in packets)
          ? []
          : [{ inputTokens, extra: inputTokens - estimateInputTokens(run, [{ first: packets[first], second: packets[second] }]) }],
      )
  })
  return measured.length === 0
    ? []
    : [
        `- Input tokens per Claude Code answer: mean ${Math.round(mean(measured.map(({ inputTokens }) => inputTokens)))}, mean extra beyond the request ${Math.round(mean(measured.map(({ extra }) => extra)))}`,
      ]
}

export const backupReportLines = (set: RatingSet, checked: CheckedAnswer[]): string[] => {
  const counts = backupCounts(set)
  if (!hasBackup(counts)) return []
  const answers = runsOf(set).flatMap((run) => currentComparisons(run).filter(isBackup))
  return [
    "## Claude Code as a stand-in",
    "",
    ...countLines(counts),
    ...versionLines(answers),
    ...closeCheckLines(set, checked, answers),
    ...afterRunLines(set, counts),
    ...tokenLines(set),
    "",
  ]
}
