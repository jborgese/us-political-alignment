import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { fingerprintRecords } from "../src/comparisons.ts"
import { loadRatingSet, type CheckedAnswer } from "../src/files.ts"
import type { CliRater } from "../src/rater.ts"
import { checkRater, closeCheckHolds, samplePairs, summarizeCheck } from "../src/raterCheck.ts"
import { act, buildSet, cliIdentity, cliUsage, comparison, completeComparisons, record } from "./fixtures.ts"

vi.mock("../src/files.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/files.ts")>()),
  loadRatingSet: vi.fn(),
}))

const CATEGORY_ID = "test-category"
const RANKING = ["anchor-high", "s01", "anchor-low"]

const checked = (first: string, second: string, winner: string, inputTokens = 100): CheckedAnswer => ({
  ...comparison(first, second, winner),
  via: "claude-code",
  inputTokens,
})

const projectRoot = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "alignment-rater-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
  return root
}

const firstListedRater = (): CliRater => ({
  rate: vi.fn(async () => ({ verdict: { choice: "A" as const, reason: "Record A did more." }, usage: { ...cliUsage, inputTokens: 15000 } })),
  identity: vi.fn(async () => cliIdentity),
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadRatingSet).mockResolvedValue(buildSet({ comparisons: completeComparisons(RANKING) }))
})

describe("samplePairs", () => {
  it("takes pairs saved in both orders, in an order that does not depend on the saved file, and returns each in both orders", () => {
    const saved = [...completeComparisons(RANKING), comparison("s01", "s02", "s01")]

    const sample = samplePairs(saved, 2)

    expect(sample).toHaveLength(4)
    expect(sample.filter(({ first, second }) => [first, second].includes("s02"))).toEqual([])
    expect(sample[1]).toEqual({ first: sample[0].second, second: sample[0].first })
    expect(samplePairs(saved.toReversed(), 2)).toEqual(sample)
  })

  it("draws only from the pairs the filter keeps", () => {
    const sample = samplePairs(completeComparisons(RANKING), 10, ({ first, second }) => [first, second].includes("s01"))

    expect(sample).toHaveLength(4)
    expect(sample.every(({ first, second }) => [first, second].includes("s01"))).toBe(true)
  })
})

describe("summarizeCheck", () => {
  it("measures agreement with the saved answers and how often each rater picks the same record in both orders", () => {
    const saved = [comparison("a", "b", "a"), comparison("b", "a", "a"), comparison("a", "c", "a"), comparison("c", "a", "c")]
    const answers = [checked("a", "b", "a", 100), checked("b", "a", "b", 300), checked("a", "c", "a", 200), checked("c", "a", "a", 200)]

    expect(summarizeCheck(saved, answers)).toEqual({
      answers: 4,
      pairs: 2,
      agreement: 0.5,
      consistency: 0.5,
      savedConsistency: 0.5,
      needed: expect.closeTo(0.45),
      meanInputTokens: 200,
      holds: true,
    })
  })

  it("holds only when both rates come within 5 points of the API rater's own agreement across orders on the same pairs", () => {
    const saved = completeComparisons(RANKING)
    const same = saved.map(({ first, second, winner }) => checked(first, second, winner))
    const flipped = same.map((answer, index) => (index === 0 ? { ...answer, winner: answer.second } : answer))

    expect(summarizeCheck(saved, same)).toMatchObject({ agreement: 1, consistency: 1, needed: expect.closeTo(0.95), holds: true })
    expect(summarizeCheck(saved, flipped)).toMatchObject({ agreement: 5 / 6, consistency: 2 / 3, holds: false })
  })
})

describe("checkRater", () => {
  it("saves each answer as it arrives and asks again only for orders not yet answered", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    const onAnswer = vi.fn()

    const result = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, rater, onAnswer)
    const again = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, rater, onAnswer)

    const lines = (await readFile(result.file, "utf8")).trim().split("\n")
    expect(rater.rate).toHaveBeenCalledTimes(4)
    expect(lines).toHaveLength(4)
    expect(onAnswer.mock.calls.map(([{ done, total }]) => `${done}/${total}`)).toEqual(["1/4", "2/4", "3/4", "4/4"])
    expect(result).toMatchObject({ answers: 4, pairs: 2, agreement: 0.5, consistency: 0, savedConsistency: 1, holds: false })
    expect(again).toEqual(result)
  })

  it("saves the fingerprint with each check answer", async () => {
    const root = await projectRoot()

    const result = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, firstListedRater(), vi.fn())

    const rows = (await readFile(result.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(rows).toHaveLength(4)
    rows.forEach((row) => expect(row).toMatchObject({ ...cliUsage, inputTokens: 15000 }))
  })

  it("asks only about pairs closer on the scale than the points given", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()

    const result = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 10, withinPoints: 60 }, rater, vi.fn())

    const asked = (await readFile(result.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as CheckedAnswer)
    expect(asked).toHaveLength(4)
    expect(asked.every(({ first, second }) => [first, second].includes("s01"))).toBe(true)
  })

  it("refuses before asking anything when the saved answers come from another model", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()

    await expect(checkRater(root, CATEGORY_ID, "model-b", { pairs: 2 }, rater, vi.fn())).rejects.toThrow("holds ratings from model-a")
    expect(rater.rate).not.toHaveBeenCalled()
  })
})

describe("closeCheckHolds", () => {
  const tiedSet = () => {
    const comparisons = completeComparisons(["anchor-high", "s01", "s02", "anchor-low"]).map((saved) =>
      saved.first === "s02" && saved.second === "s01" ? { ...saved, winner: "s02" } : saved,
    )
    return buildSet({
      packets: [record("s01", [act("Voted to hold public coverage at current levels.")]), record("s02", [act("Voted to keep public coverage level.")])],
      comparisons,
    })
  }

  const currentAnswer = (set: ReturnType<typeof tiedSet>, first: string, second: string, winner: string): CheckedAnswer => {
    const hashes = fingerprintRecords(set)
    return { ...checked(first, second, winner), firstHash: hashes[first], secondHash: hashes[second] }
  }

  it("holds once both orders of every close pair have a current answer and the answers pass", () => {
    const set = tiedSet()

    expect(closeCheckHolds(set, [currentAnswer(set, "s01", "s02", "s01"), currentAnswer(set, "s02", "s01", "s02")])).toBe(true)
  })

  it("does not hold while an order is unanswered or answered about an older version of a record", () => {
    const set = tiedSet()
    const stale = { ...currentAnswer(set, "s02", "s01", "s02"), firstHash: "older" }

    expect(closeCheckHolds(set, [currentAnswer(set, "s01", "s02", "s01")])).toBe(false)
    expect(closeCheckHolds(set, [currentAnswer(set, "s01", "s02", "s01"), stale])).toBe(false)
  })
})
