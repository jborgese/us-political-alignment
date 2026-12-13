import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { apiCore, type ApiCore } from "../src/apiCore.ts"
import { fingerprintRecords } from "../src/comparisons.ts"
import { loadRatingSet, type CheckedAnswer, type Comparison, type Packet, type RatingSet } from "../src/files.ts"
import { closePlan } from "../src/raterCheck.ts"
import { buildReport, buildSpotCheck, writeReports } from "../src/report.ts"
import {
  act,
  buildSet,
  cliUsage,
  comparison,
  comparisonsOf,
  completeComparisons,
  record,
  reworded,
  tiedScale,
} from "./fixtures.ts"

vi.mock("../src/files.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/files.ts")>()),
  loadRatingSet: vi.fn(),
}))

describe("buildReport", () => {
  it("names each subject and scores it against the anchors", () => {
    const report = buildReport(buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) }))

    expect(report).toContain("Anchors came out in their intended order: yes")
    expect(report).toContain("| anchor-high | anchor |  | 100 |")
    expect(report).toContain("| Jane Sample | member | Sample Caucus | 50 |")
    expect(report).toContain("| anchor-low | anchor |  | 0 |")
  })

  it("withholds every score when the anchors come out of order", () => {
    const report = buildReport(buildSet({ comparisons: completeComparisons(["anchor-low", "s01", "anchor-high"]) }))

    expect(report).toContain("Anchors came out in their intended order: no")
    expect(report).toContain("Scores are withheld.")
    expect(report).not.toContain("| Jane Sample |")
  })

  it("lists each record held back from the site with the reasons", () => {
    const report = buildReport(buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) }))

    expect(report).toContain("- Jane Sample: 1 official act, fewer than 3")
  })

  it("lists each reworded score beside the record's own", () => {
    const set = buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) })
    const rewording = reworded(set.packets[0], "a", ["Cast a vote for holding public coverage level."])

    const report = buildReport({
      ...set,
      rewordings: [rewording],
      stability: comparisonsOf("s01.a", ["anchor-high", "s01.a", "anchor-low"]),
    })

    expect(report).toContain("- Reworded versions scored: 1 of 1")
    expect(report).toContain("| Record | Score | Version a |")
    expect(report).toContain("| Jane Sample | 50 | 50 |")
  })

  it("leaves the reworded score blank until its comparisons are rated", () => {
    const set = buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) })
    const rewording = reworded(set.packets[0], "a", ["Cast a vote for holding public coverage level."])

    const report = buildReport({ ...set, rewordings: [rewording] })

    expect(report).toContain("- Reworded versions scored: 0 of 1")
    expect(report).toContain("| Jane Sample | 50 |  |")
  })

  it("says nothing about rewordings when the category has none", () => {
    const report = buildReport(buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) }))

    expect(report).not.toContain("Scores when reworded")
  })

  it("refuses to report on an unfinished run", () => {
    const set = buildSet({ comparisons: [comparison("anchor-high", "anchor-low", "anchor-high")] })

    expect(() => buildReport(set)).toThrow("Rating is not finished: 5 comparisons remain")
  })

  it("refuses to report when saved comparisons mention a record that is gone", () => {
    const set = buildSet({
      comparisons: [
        ...completeComparisons(["anchor-high", "s01", "anchor-low"]),
        comparison("anchor-high", "s02", "anchor-high"),
      ],
    })

    expect(() => buildReport(set)).toThrow("no longer rated: s02")
  })
})

describe("buildReport with Claude Code answers", () => {
  const fingerprint = {
    claudeCodeVersion: cliUsage.claudeCodeVersion,
    configFolder: cliUsage.configFolder,
    servedModels: cliUsage.servedModels,
    inputTokens: 3000,
  }
  const ids = Array.from({ length: 17 }, (_, index) => `p${String(index + 1).padStart(2, "0")}`)
  const rankOf = (id: string): number => Number(id.slice(1))
  const lowerId = (first: string, second: string): string => (rankOf(first) < rankOf(second) ? first : second)
  const backedUp = (): RatingSet => {
    const ranked = completeComparisons(["anchor-high", ...ids, "anchor-low"]).map((saved) =>
      ids.includes(saved.first) && ids.includes(saved.second) && (rankOf(saved.first) + rankOf(saved.second)) % 4 === 0
        ? { ...saved, winner: lowerId(saved.first, saved.second) }
        : ids.includes(saved.first) && ids.includes(saved.second)
          ? { ...saved, winner: saved.first }
          : saved,
    )
    return buildSet({
      packets: ids.map((id) => record(id, [act(`Voted on measure ${id}.`)])),
      comparisons: ranked.map((saved) =>
        saved.first === "p17" || saved.second === "p17" ? { ...saved, via: "claude-code" as const, ...fingerprint } : saved,
      ),
    })
  }
  const checkedFor = (set: RatingSet, winnerOf: (first: string, second: string) => string): CheckedAnswer[] => {
    const hashes = fingerprintRecords(set)
    return closePlan(apiCore(set) as ApiCore).map(({ first, second }) => ({
      ...comparison(first, second, winnerOf(first, second)),
      via: "claude-code" as const,
      ...fingerprint,
      firstHash: hashes[first],
      secondHash: hashes[second],
    }))
  }
  const closeLine = (report: string): string => report.split("\n").find((line) => line.startsWith("- Close check")) ?? ""
  const PREFIX = "- Close check, Claude Code 2.1.341, config folder folder-1:"

  it("adds nothing for a category with no Claude Code answers", () => {
    expect(buildReport(tiedScale(4))).not.toContain("Claude Code")
  })

  it("adds a section with counts, versions, the after-run check and the token overhead", () => {
    const report = buildReport(backedUp())

    expect(report).toContain("## Claude Code as a stand-in")
    expect(report).toContain("- Comparisons: 36 of 342 through Claude Code")
    expect(report).toContain("- Claude Code 2.1.341, config folder folder-1: 36 answers")
    expect(report).toContain("- After-run check: 18 changed pairs, agreement across orders")
    expect(report).toContain("- Input tokens per Claude Code answer: mean 3000, mean extra beyond the request 2594")
  })

  it("prints the close check's figures and a passing verdict when every planned answer is saved and agrees", () => {
    const set = backedUp()

    expect(closeLine(buildReport(set, checkedFor(set, lowerId)))).toBe(
      `${PREFIX} 214 answers of 214 planned, agreement with the API 61%, consistency across orders 100%, each needing 16%, holds: yes`,
    )
  })

  it("fails the close check when Claude Code answers by position", () => {
    const set = backedUp()

    expect(closeLine(buildReport(set, checkedFor(set, (first) => first)))).toContain("holds: no")
  })

  it("does not call a close check that is missing planned answers a pass", () => {
    const set = backedUp()
    const partial = checkedFor(set, lowerId).slice(0, 20)

    const line = closeLine(buildReport(set, partial))

    expect(line).toContain("20 answers of")
    expect(line).toContain("incomplete")
    expect(line).toContain("holds: no")
  })

  it("says the close check has not been run when no answers are saved", () => {
    expect(closeLine(buildReport(backedUp()))).toBe(`${PREFIX} no answers saved`)
  })

  it("says the after-run check does not apply when only placements came through Claude Code", () => {
    const set = tiedScale(4)
    const placing = record("p5", [act("Voted on measure p5.")])
    const report = buildReport({
      ...set,
      placements: [placing],
      panel: ["anchor-high", "anchor-low"],
      placed: [
        { ...comparison("p5", "anchor-high", "p5"), via: "claude-code" as const, ...fingerprint },
        comparison("anchor-low", "p5", "p5"),
      ],
    })

    expect(report).toContain("- Placement comparisons: 1 of 2 through Claude Code")
    expect(report).toContain("- After-run check: does not apply, because no scale comparison came through Claude Code")
    expect(report).not.toContain("not available until the scale is fully rated")
  })
})

describe("buildReport with placed records", () => {
  const placedSubject = {
    id: "s02",
    name: "Sam Second",
    kind: "member" as const,
    group: "Sample Caucus",
    legislature: "sample-house",
    aliases: [],
  }
  const placedSet = (placements: Packet[], placed: Comparison[]) => {
    const set = buildSet({
      comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]),
      panel: ["anchor-high", "s01", "anchor-low"],
      placements,
      placed,
    })
    return { ...set, key: { ...set.key, subjects: [...set.key.subjects, placedSubject] } }
  }
  const placedLike = (id: string, twin: string): Comparison[] => [
    ...comparisonsOf(id, ["anchor-high", id, "anchor-low"]),
    comparison(id, twin, id),
    comparison(twin, id, twin),
  ]
  const flat = [act("Voted to hold coverage flat.")]

  it("scores a placed record against the fixed scale and gives any reason to hold it back", () => {
    const report = buildReport(placedSet([record("s02", flat)], placedLike("s02", "s01")))

    expect(report).toContain("- Panel: anchor-high, Jane Sample, anchor-low")
    expect(report).toContain(
      "| Sam Second | 50 | 1 official act, fewer than 3; 33% of its pairs changed winner with the order shown |",
    )
    expect(report).toContain("| Jane Sample | member | Sample Caucus | 50 |")
  })

  it("lists a placed record still being rated with how many of its comparisons are done", () => {
    const report = buildReport(placedSet([record("s02", flat)], placedLike("s02", "s01").slice(0, 2)))

    expect(report).toContain("- Still to rate: Sam Second (2 of 6)")
    expect(report).not.toContain("| Sam Second |")
  })

  it("shows a calibration copy beside its subject's own score and says the line holds", () => {
    const report = buildReport(placedSet([record("s01.votes", flat)], placedLike("s01.votes", "s01")))

    expect(report).toContain("- Mean gap: 0.0 points. Largest: 0 points.")
    expect(report).toContain("(mean gap of 5 points or less, none more than 10) holds: yes")
    expect(report).toContain("| Jane Sample | votes | 50 | 50 | 0 |")
  })

  it("says the calibration line fails when a copy lands more than 10 points from its subject", () => {
    const winsEverything = comparisonsOf("s01.votes", ["s01.votes", "anchor-high", "s01", "anchor-low"])

    const report = buildReport(placedSet([record("s01.votes", flat)], winsEverything))

    expect(report).toContain("holds: no")
  })

  it("says no panel has been chosen before the first place run", () => {
    const report = buildReport({ ...placedSet([record("s02", flat)], []), panel: null })

    expect(report).toContain("- No panel yet. Run place first.")
  })

  it("says nothing about placements when the category has none", () => {
    const report = buildReport(buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) }))

    expect(report).not.toContain("Placed on the scale")
    expect(report).not.toContain("Calibration")
  })
})

describe("buildSpotCheck", () => {
  const spotCheck = buildSpotCheck(
    buildSet({ comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]) }),
    Math.random,
  )

  it("shows the evidence without ids or names", () => {
    expect(spotCheck).toContain("Voted to hold public coverage at current levels.")
    expect(spotCheck).not.toContain("s01")
    expect(spotCheck).not.toContain("anchor-high")
    expect(spotCheck).not.toContain("Jane Sample")
  })

  it("keeps the rater's answer folded away", () => {
    expect(spotCheck).toContain("<details><summary>Rater's answer</summary>")
  })
})

describe("writeReports", () => {
  it("writes the report, then refuses a category that cannot publish", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "alignment-report-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(path.join(root, "runs", "test-category"), { recursive: true })
    const unfingerprinted = completeComparisons(["anchor-high", "s01", "anchor-low"]).map((saved) =>
      saved.first === "s01" ? { ...saved, via: "claude-code" as const } : saved,
    )
    vi.mocked(loadRatingSet).mockResolvedValue(buildSet({ comparisons: unfingerprinted }))

    await expect(writeReports(root, "test-category", () => 0.5)).rejects.toThrow(
      "test-category cannot be published:\n- A Claude Code answer in comparisons.jsonl has no fingerprint.",
    )

    expect(await readFile(path.join(root, "runs", "test-category", "report.md"), "utf8")).toContain("| Jane Sample |")
    expect(await readFile(path.join(root, "runs", "test-category", "spot-check.md"), "utf8")).toContain("## Pair 1")
  })
})
