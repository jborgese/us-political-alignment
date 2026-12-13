import { describe, expect, it } from "vitest"

import { apiCore } from "../src/apiCore.ts"
import { fingerprintRecords } from "../src/comparisons.ts"
import type { Comparison } from "../src/files.ts"
import { act, buildSet, completeComparisons, record, tiedScale } from "./fixtures.ts"

const ids = (...packets: string[]) => packets.map((id) => record(id, [act(`Voted on ${id}.`)]))
const without = (comparisons: Comparison[], ...pair: string[]) =>
  comparisons.filter((saved) => !(pair.includes(saved.first) && pair.includes(saved.second)))
const viaClaudeCode = (saved: Comparison): Comparison => ({ ...saved, via: "claude-code" })

const rated = (ranking: string[], packets: string[]) => {
  const set = buildSet({ packets: ids(...packets) })
  const hashes = fingerprintRecords(set)
  return completeComparisons(ranking).map((saved) => ({
    ...saved,
    firstHash: hashes[saved.first],
    secondHash: hashes[saved.second],
  }))
}

describe("apiCore", () => {
  it("is the whole scale when the API answered every pair in both orders", () => {
    const set = buildSet({
      packets: ids("s01", "s02"),
      comparisons: completeComparisons(["anchor-high", "s01", "s02", "anchor-low"]),
    })

    expect(apiCore(set)?.ids).toEqual(["anchor-high", "anchor-low", "s01", "s02"])
  })

  it("drops the packet missing the most API pairs, then the lower id on a tie", () => {
    const all = completeComparisons(["anchor-high", "s01", "s02", "s03", "anchor-low"])
    const unanswered = buildSet({ packets: ids("s01", "s02", "s03"), comparisons: all.filter((saved) => saved.first !== "s03" && saved.second !== "s03") })
    const tied = buildSet({ packets: ids("s03", "s02", "s01"), comparisons: without(all, "s02", "s03") })

    expect(apiCore(unanswered)?.ids).toEqual(["anchor-high", "anchor-low", "s01", "s02"])
    expect(apiCore(tied)?.ids).toEqual(["anchor-high", "anchor-low", "s03", "s01"])
  })

  it("counts a pair answered by the API in one order and Claude Code in the other as missing", () => {
    const comparisons = completeComparisons(["anchor-high", "s01", "s02", "anchor-low"]).map((saved) =>
      saved.first === "s02" && saved.second === "s01" ? viaClaudeCode(saved) : saved,
    )

    expect(apiCore(buildSet({ packets: ids("s01", "s02"), comparisons }))?.ids).toEqual(["anchor-high", "anchor-low", "s02"])
  })

  it("never drops an anchor: an anchor pair without an API answer leaves no core", () => {
    const comparisons = without(completeComparisons(["anchor-high", "s01", "anchor-low"]), "anchor-high", "anchor-low")

    expect(apiCore(buildSet({ comparisons }))).toBeNull()
  })

  it("leaves no core when the question changed", () => {
    const rated = buildSet({ comparisons: [] })
    const hashes = fingerprintRecords(rated)
    const comparisons = completeComparisons(["anchor-high", "s01", "anchor-low"]).map((saved) => ({
      ...saved,
      firstHash: hashes[saved.first],
      secondHash: hashes[saved.second],
    }))
    const asked = buildSet({ comparisons, category: { ...rated.category, question: "Which record shows less support for public coverage?" } })

    expect(apiCore(buildSet({ comparisons }))).not.toBeNull()
    expect(apiCore(asked)).toBeNull()
  })

  it("leaves no core when the anchors come out of order on its API answers", () => {
    expect(apiCore(buildSet({ comparisons: completeComparisons(["anchor-low", "s01", "anchor-high"]) }))).toBeNull()
  })

  it("works on a scale with unrated pairs", () => {
    const set = buildSet({
      packets: ids("s01", "s02"),
      comparisons: completeComparisons(["anchor-high", "s01", "anchor-low"]),
    })

    expect(apiCore(set)?.ids).toEqual(["anchor-high", "anchor-low", "s01"])
  })

  it("lists the core's pairs less than 10 points apart on its own fit", () => {
    const comparisons = completeComparisons(["anchor-high", "s01", "s02", "anchor-low"]).map((saved) =>
      saved.first === "s02" && saved.second === "s01" ? { ...saved, winner: "s02" } : saved,
    )
    const set = buildSet({ packets: ids("s01", "s02"), comparisons })

    expect(apiCore(set)?.closePairs).toEqual([{ first: "s01", second: "s02" }])
    expect(apiCore(tiedScale(16))?.closePairs).toHaveLength(120)
  })

  it("leaves a packet changed after rating out of the core and keeps the others", () => {
    const comparisons = rated(["anchor-high", "s01", "s02", "anchor-low"], ["s01", "s02"])
    const changed = buildSet({
      packets: [record("s01", [act("Voted on s01.")]), record("s02", [act("Voted on something else.")])],
      comparisons,
    })

    expect(apiCore(changed)?.ids).toEqual(["anchor-high", "anchor-low", "s01"])
  })

  it("leaves no core when an anchor changed after rating", () => {
    const comparisons = rated(["anchor-high", "s01", "anchor-low"], ["s01"])
    const base = buildSet({ comparisons })
    const changed = buildSet({
      comparisons,
      category: {
        ...base.category,
        anchors: [record("anchor-high", [act("Voted to expand coverage somewhat.")]), base.category.anchors[1]],
      },
    })

    expect(apiCore(base)).not.toBeNull()
    expect(apiCore(changed)).toBeNull()
  })
})
