import { describe, expect, it } from "vitest"

import { afterRunCheck, publicationProblems } from "../src/backupCheck.ts"
import { fingerprintRecords } from "../src/comparisons.ts"
import type { Comparison, RatingSet } from "../src/files.ts"
import { act, buildSet, cliIdentity, comparison, completeComparisons, record, reworded } from "./fixtures.ts"

const CORE = ["anchor-high", "a1", "a2", "anchor-low"]
const WITH_CHANGED = [...CORE, "c1"]

const packetsFor = (ids: string[]) =>
  ids.filter((id) => !id.startsWith("anchor")).map((id) => record(id, [act(`Voted on measure ${id}.`)]))

const viaCode = (saved: Comparison): Comparison => ({
  ...saved,
  via: "claude-code",
  claudeCodeVersion: cliIdentity.claudeCodeVersion,
  configFolder: cliIdentity.configFolder,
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

  it("refuses a current Claude Code answer with no fingerprint", () => {
    const set = scaleWith((answers) => answers)
    const bare = set.comparisons.map((saved) =>
      saved.via ? { ...saved, claudeCodeVersion: undefined } : saved,
    )

    expect(publicationProblems({ ...set, comparisons: bare })).toEqual([
      "A Claude Code answer in comparisons.jsonl has no fingerprint.",
    ])
  })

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

  it("refuses when the after-run check fails", () => {
    expect(publicationProblems(scaleWith(firstListed))).toEqual([
      "The after-run check failed: Claude Code agreed across orders on 0% of changed pairs, needing 95%.",
    ])
  })
})
