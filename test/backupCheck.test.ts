import { describe, expect, it } from "vitest"

import {
  afterRunCheck,
  backupCounts,
  backupReportLines,
  binOf,
  expectedAgreement,
  hasBackup,
  lineVerdict,
  publicationProblems,
} from "../src/backupCheck.ts"
import { fingerprintRecords } from "../src/comparisons.ts"
import type { Comparison, RatingSet } from "../src/files.ts"
import { act, buildSet, cliIdentity, cliUsage, comparison, completeComparisons, record, reworded } from "./fixtures.ts"

const CORE = ["anchor-high", "a1", "a2", "anchor-low"]
const WITH_CHANGED = [...CORE, "c1"]

const packetsFor = (ids: string[]) =>
  ids.filter((id) => !id.startsWith("anchor")).map((id) => record(id, [act(`Voted on measure ${id}.`)]))

const viaCode = (saved: Comparison): Comparison => ({
  ...saved,
  via: "claude-code",
  claudeCodeVersion: cliIdentity.claudeCodeVersion,
  configFolder: cliIdentity.configFolder,
  servedModels: cliUsage.servedModels,
})

const involving = (id: string, answers: Comparison[]): Comparison[] =>
  answers.filter((saved) => saved.first === id || saved.second === id)

const without = (id: string, answers: Comparison[]): Comparison[] =>
  answers.filter((saved) => saved.first !== id && saved.second !== id)

const firstListed = (answers: Comparison[]): Comparison[] =>
  answers.map((saved) => ({ ...saved, winner: saved.first }))

const scaleWith = (backup: (answers: Comparison[]) => Comparison[], apiCore = completeComparisons(WITH_CHANGED)): RatingSet =>
  buildSet({
    packets: packetsFor(WITH_CHANGED),
    comparisons: [...without("c1", apiCore), ...backup(involving("c1", apiCore)).map(viaCode)],
  })

describe("afterRunCheck", () => {
  it("is null when the scale has no Claude Code answers", () => {
    const set = buildSet({ packets: packetsFor(CORE), comparisons: completeComparisons(CORE) })

    expect(afterRunCheck(set)).toBeNull()
  })

  it("holds when the backup agrees across orders on changed pairs as often as the API does at the same distances, less 5 points", () => {
    const check = afterRunCheck(scaleWith((answers) => answers))

    expect(check).toMatchObject({ changedPairs: 4, agreement: 1, expected: 1, holds: true })
    expect(check?.needed).toBeCloseTo(0.95)
  })

  it("fails when the backup splits more changed pairs than that", () => {
    const check = afterRunCheck(scaleWith(firstListed))

    expect(check).toMatchObject({ changedPairs: 4, agreement: 0, holds: false })
  })

  it("takes the API's agreement from the nearest bin that has core pairs when a changed pair's bin has none", () => {
    const apiSplitsFarPair = completeComparisons(WITH_CHANGED).map((saved) =>
      [saved.first, saved.second].sort().join() === "anchor-high,anchor-low" ? { ...saved, winner: saved.first } : saved,
    )
    const check = afterRunCheck(scaleWith((answers) => answers, apiSplitsFarPair))

    expect(check?.expected).toBe(0)
    expect(check).toMatchObject({ changedPairs: 4, agreement: 1, holds: true })
  })

  it("reports the first-listed shares, agreement with the old API answers by distance, and each changed record's move", () => {
    const old = involving("c1", completeComparisons(WITH_CHANGED)).map((saved, index) => ({
      ...saved,
      winner: index === 0 ? (saved.winner === saved.first ? saved.second : saved.first) : saved.winner,
      firstHash: "old",
    }))
    const set = { ...scaleWith((answers) => answers), superseded: old }

    const check = afterRunCheck(set)

    expect(check?.firstListed).toEqual({ backup: 0.5, api: 0.5 })
    expect(check?.sameAsOldApi.reduce((sum, { answers }) => sum + answers, 0)).toBe(8)
    expect(check?.sameAsOldApi.reduce((sum, { same }) => sum + same, 0)).toBe(7)
    expect(check?.sameAsOldApi.map(({ band }) => band)).toEqual(["under 3", "3 to 5", "5 to 10", "10 or more"])
    expect(check?.moves).toEqual([])
  })

  it("gives each changed record's score before the change when an earlier answer exists", () => {
    const fingerprints = fingerprintRecords(scaleWith((answers) => answers))
    const earlier = involving("c1", completeComparisons([...CORE.slice(0, 2), "c1", ...CORE.slice(2)])).map((saved) => ({
      ...saved,
      firstHash: fingerprints[saved.first] ?? "old",
      secondHash: fingerprints[saved.second] ?? "old",
    }))
    const stale = earlier.map((saved) => ({ ...saved, [saved.first === "c1" ? "firstHash" : "secondHash"]: "old" }))

    const check = afterRunCheck({ ...scaleWith((answers) => answers), superseded: stale })

    expect(check?.moves.map(({ id }) => id)).toEqual(["c1"])
    expect(check?.moves[0].move).toBeLessThan(0)
  })

  it("gives each changed record's move when older answers predate a change to the anchors", () => {
    const fingerprints = fingerprintRecords(scaleWith((answers) => answers))
    const stale = involving("c1", completeComparisons([...CORE.slice(0, 2), "c1", ...CORE.slice(2)])).map((saved) => ({
      ...saved,
      firstHash: saved.first === "c1" ? "old" : fingerprints[saved.first],
      secondHash: saved.second === "c1" ? "old" : fingerprints[saved.second],
    }))
    const beforeAnchorsChanged = completeComparisons(CORE).map((saved) => ({
      ...saved,
      ratedAt: "2026-11-01T00:00:00.000Z",
      firstHash: "older anchors",
      secondHash: "older anchors",
    }))

    const check = afterRunCheck({ ...scaleWith((answers) => answers), superseded: [...beforeAnchorsChanged, ...stale] })

    expect(check?.moves.map(({ id }) => id)).toEqual(["c1"])
    expect(check?.moves[0].move).toBeLessThan(0)
  })
})

describe("backupReportLines", () => {
  it("prints the move of every changed record, largest first, under the names the report uses", () => {
    const changed = ["c1", "c2"]
    const ranking = [...CORE.slice(0, 2), "c1", ...CORE.slice(2, 3), "c2", ...CORE.slice(3)]
    const now = completeComparisons([...CORE, ...changed])
    const base = scaleWith((answers) => answers, now)
    const set: RatingSet = {
      ...base,
      packets: packetsFor([...CORE, ...changed]),
      comparisons: now.map((saved) => (changed.some((id) => saved.first === id || saved.second === id) ? viaCode(saved) : saved)),
      key: {
        ...base.key,
        subjects: [
          ...base.key.subjects,
          ...changed.map((id) => ({ ...base.key.subjects[0], id, name: `Member ${id}`, aliases: [] })),
        ],
      },
    }
    const fingerprints = fingerprintRecords(set)
    const stale = completeComparisons(ranking).map((saved) => ({
      ...saved,
      firstHash: changed.includes(saved.first) ? "old" : fingerprints[saved.first],
      secondHash: changed.includes(saved.second) ? "old" : fingerprints[saved.second],
    }))

    const moves = afterRunCheck({ ...set, superseded: stale })?.moves ?? []
    const ordered = moves.toSorted((a, b) => Math.abs(b.move) - Math.abs(a.move))
    const line = backupReportLines({ ...set, superseded: stale }, []).find((entry) => entry.startsWith("- Move of each changed record"))

    expect(moves).toHaveLength(2)
    expect(line).toBe(`- Move of each changed record's score, largest first: ${ordered.map(({ id, move }) => `Member ${id} ${move.toFixed(1)}`).join(", ")} points`)
  })
})

describe("binOf", () => {
  it("puts distances in 2-point bins", () => {
    expect([binOf(0), binOf(1.9), binOf(2), binOf(3.9), binOf(4)]).toEqual([0, 0, 1, 1, 2])
  })
})

describe("expectedAgreement", () => {
  const core = [
    { distance: 1, agrees: true },
    { distance: 1.5, agrees: false },
    { distance: 5, agrees: false },
  ]

  it("averages the API's agreement in each changed pair's own bin", () => {
    expect(expectedAgreement([0.5, 5.5], core)).toBeCloseTo((0.5 + 0) / 2)
  })

  it("takes the nearest bin that has core pairs when the changed pair's bin has none", () => {
    expect(expectedAgreement([9], core)).toBe(0)
  })

  it("takes the closer-distance bin on a tie", () => {
    expect(expectedAgreement([3], [{ distance: 1, agrees: true }, { distance: 5, agrees: false }])).toBe(1)
  })
})

describe("lineVerdict", () => {
  it("holds from the expected agreement less 5 points up, and fails below", () => {
    const { needed } = lineVerdict(0, 0.5, true)

    expect(needed).toBeCloseTo(0.45)
    expect([0.5, 0.46, needed].map((agreement) => lineVerdict(agreement, 0.5, true).holds)).toEqual([true, true, true])
    expect(lineVerdict(needed - 0.01, 0.5, true).holds).toBe(false)
  })

  it("fails without an API core", () => {
    expect(lineVerdict(1, 1, false).holds).toBe(false)
  })
})

describe("publicationProblems", () => {
  const stabilitySet = (set: RatingSet): RatingSet => ({
    ...set,
    rewordings: [reworded(set.packets[0], "a", ["Cast a vote on a reworded measure."])],
  })

  it("is empty for a category with no Claude Code answers, even with its wording test unfinished", () => {
    const set = stabilitySet(buildSet({ packets: packetsFor(CORE), comparisons: completeComparisons(CORE) }))

    expect(publicationProblems(set)).toEqual([])
  })

  it.each(["claudeCodeVersion", "configFolder", "servedModels"])(
    "refuses a current Claude Code answer with no %s",
    (field) => {
      const set = scaleWith((answers) => answers)
      const bare = set.comparisons.map((saved) => (saved.via ? { ...saved, [field]: undefined } : saved))

      expect(publicationProblems({ ...set, comparisons: bare })).toEqual([
        "A Claude Code answer in comparisons.jsonl has no fingerprint.",
      ])
    },
  )

  it("refuses a current stability answer with no fingerprint", () => {
    const set = scaleWith((answers) => answers)
    const rewording = reworded(set.packets[0], "a", ["Cast a vote on a reworded measure."])
    const bare = { ...comparison("a1.a", "anchor-high", "a1.a"), via: "claude-code" as const }

    expect(publicationProblems({ ...set, rewordings: [rewording], stability: [bare] })).toContain(
      "A Claude Code answer in stability.jsonl has no fingerprint.",
    )
  })

  it("refuses Claude Code answers while the wording test has unrated matchups", () => {
    const set = stabilitySet(scaleWith((answers) => answers))

    expect(publicationProblems(set)).toEqual([
      expect.stringMatching(/^\d+ wording-test comparisons are unrated, and the scale has Claude Code answers\.$/),
    ])
  })

  it("refuses Claude Code answers that exist only in the wording test while it has unrated matchups", () => {
    const set = stabilitySet(buildSet({ packets: packetsFor(CORE), comparisons: completeComparisons(CORE) }))
    const answered = viaCode(comparison("a1.a", "anchor-high", "a1.a"))

    expect(publicationProblems({ ...set, stability: [answered] })).toEqual([
      expect.stringMatching(/^\d+ wording-test comparisons are unrated, and the scale has Claude Code answers\.$/),
    ])
  })

  it("fails the after-run check when the API has no core, even if every changed pair agrees", () => {
    const reversedApi = completeComparisons(["anchor-low", "a1", "anchor-high"])
    const set = buildSet({
      packets: packetsFor(["a1", "c1"]),
      comparisons: [
        ...reversedApi,
        ...completeComparisons(["anchor-low", "a1", "anchor-high", "c1"])
          .filter((saved) => saved.first === "c1" || saved.second === "c1")
          .map(viaCode),
      ],
    })

    expect(afterRunCheck(set)).toMatchObject({ expected: 1, agreement: 1, holds: false })
    expect(publicationProblems(set)).toEqual([expect.stringContaining("The after-run check failed")])
  })

  it("refuses when the after-run check fails", () => {
    expect(publicationProblems(scaleWith(firstListed))).toEqual([
      "The after-run check failed: Claude Code agreed across orders on 0% of changed pairs, needing 95%.",
    ])
  })
})

describe("backupCounts", () => {
  const ZERO = { backup: 0, total: 0 }

  it("counts Claude Code answers in the scale, the wording test and the placements", () => {
    const set = scaleWith((answers) => answers)
    const rewording = reworded(set.packets[0], "a", ["Cast a vote on a reworded measure."])
    const placing = record("p1", [act("Voted on measure p1.")])
    const counted = {
      ...set,
      rewordings: [rewording],
      stability: [comparison("a1.a", "anchor-high", "a1.a"), viaCode(comparison("a1.a", "anchor-low", "a1.a"))],
      placements: [placing],
      panel: ["anchor-high", "anchor-low"],
      placed: [comparison("p1", "anchor-high", "p1"), viaCode(comparison("anchor-low", "p1", "p1"))],
    }

    expect(backupCounts(counted)).toEqual({
      scale: { backup: 8, total: 20 },
      stability: { backup: 1, total: 2 },
      placements: { backup: 1, total: 2 },
    })
  })

  it("counts placements only when a panel is saved, and counts current answers only", () => {
    const set = scaleWith((answers) => answers)
    const placing = record("p1", [act("Voted on measure p1.")])
    const stale = { ...viaCode(comparison("a1", "anchor-high", "a1")), firstHash: "old" }

    expect(
      backupCounts({ ...set, placements: [placing], placed: [viaCode(comparison("p1", "anchor-high", "p1"))] }).placements,
    ).toEqual(ZERO)
    expect(backupCounts({ ...set, comparisons: [...set.comparisons, stale] }).scale).toEqual({ backup: 8, total: 20 })
  })

  it("leaves a superseded wording-test answer out of the count", () => {
    const set = scaleWith((answers) => answers)
    const rewording = reworded(set.packets[0], "a", ["Cast a vote on a reworded measure."])
    const stale = { ...viaCode(comparison("a1.a", "anchor-low", "a1.a")), firstHash: "old" }

    expect(
      backupCounts({ ...set, rewordings: [rewording], stability: [comparison("a1.a", "anchor-high", "a1.a"), stale] }).stability,
    ).toEqual({ backup: 0, total: 1 })
  })

  it("is all zeros for a category with no Claude Code answers", () => {
    const set = buildSet({ packets: packetsFor(CORE), comparisons: completeComparisons(CORE) })

    expect(backupCounts(set)).toEqual({
      scale: { backup: 0, total: 12 },
      stability: ZERO,
      placements: ZERO,
    })
  })
})

describe("hasBackup", () => {
  it("is true when any count has a Claude Code answer", () => {
    const none = { backup: 0, total: 5 }

    expect(hasBackup({ scale: none, stability: none, placements: none })).toBe(false)
    expect(hasBackup({ scale: none, stability: { backup: 1, total: 5 }, placements: none })).toBe(true)
  })
})
