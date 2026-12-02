import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { loadRatingSet, type CheckedAnswer } from "../src/files.ts"
import type { CliRater } from "../src/rater.ts"
import { checkRater, samplePairs, summarizeCheck } from "../src/raterCheck.ts"
import { buildSet, comparison, completeComparisons } from "./fixtures.ts"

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
  rate: vi.fn(async () => ({ verdict: { choice: "A" as const, reason: "Record A did more." }, inputTokens: 15000 })),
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
      meanInputTokens: 200,
      holds: false,
    })
  })

  it("holds when both rates reach the lines set before the run", () => {
    const saved = completeComparisons(RANKING)
    const answers = saved.map(({ first, second, winner }) => checked(first, second, winner))

    expect(summarizeCheck(saved, answers)).toMatchObject({ answers: 6, pairs: 3, agreement: 1, consistency: 1, holds: true })
  })
})

describe("checkRater", () => {
  it("saves each answer as it arrives and asks again only for orders not yet answered", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    const onAnswer = vi.fn()

    const result = await checkRater(root, CATEGORY_ID, "model-a", 2, rater, onAnswer)
    const again = await checkRater(root, CATEGORY_ID, "model-a", 2, rater, onAnswer)

    const lines = (await readFile(result.file, "utf8")).trim().split("\n")
    expect(rater.rate).toHaveBeenCalledTimes(4)
    expect(lines).toHaveLength(4)
    expect(onAnswer.mock.calls.map(([{ done, total }]) => `${done}/${total}`)).toEqual(["1/4", "2/4", "3/4", "4/4"])
    expect(result).toMatchObject({ answers: 4, pairs: 2, agreement: 0.5, consistency: 0, savedConsistency: 1, holds: false })
    expect(again).toEqual(result)
  })

  it("refuses before asking anything when the saved answers come from another model", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()

    await expect(checkRater(root, CATEGORY_ID, "model-b", 2, rater, vi.fn())).rejects.toThrow("holds ratings from model-a")
    expect(rater.rate).not.toHaveBeenCalled()
  })
})
