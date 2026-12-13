import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { estimateInputTokens, fingerprintRecords } from "../src/comparisons.ts"
import { apiAnswers, apiCore } from "../src/apiCore.ts"
import { loadRatingSet, type CheckedAnswer, type Comparison, type RatingSet } from "../src/files.ts"
import type { CliRater } from "../src/rater.ts"
import { checkRater, clearBackup, closePlan, closeCheckHolds, countedAnswers, samplePairs, summarizeCheck } from "../src/raterCheck.ts"
import { ratedPackets } from "../src/ratingSet.ts"
import { act, buildSet, cliIdentity, cliUsage, comparison, completeComparisons, record, tiedScale } from "./fixtures.ts"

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
  claudeCodeVersion: cliIdentity.claudeCodeVersion,
  configFolder: cliIdentity.configFolder,
})

const keyed = (set: RatingSet): RatingSet => ({
  ...set,
  key: {
    ...set.key,
    subjects: set.packets.map((packet) => ({ ...set.key.subjects[0], id: packet.id, name: `Member ${packet.id}`, aliases: [] })),
  },
})

const agreeingClaudeCodeRows = (set: RatingSet): Comparison[] =>
  closePlan(apiCore(set)!).map(({ first, second }) => ({ ...comparison(first, second, first < second ? first : second), via: "claude-code" as const }))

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

  it("stops when a call reports another Claude Code version, saving nothing from it", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    vi.mocked(rater.rate)
      .mockResolvedValueOnce({ verdict: { choice: "A", reason: "Record A did more." }, usage: { ...cliUsage, inputTokens: 15000 } })
      .mockResolvedValueOnce({ verdict: { choice: "A", reason: "Record A did more." }, usage: { ...cliUsage, claudeCodeVersion: "2.1.342", inputTokens: 15000 } })

    await expect(checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, rater, vi.fn())).rejects.toThrow(
      "Claude Code changed from 2.1.341 to 2.1.342 during this check",
    )

    const rows = (await readFile(path.join(root, "runs", CATEGORY_ID, "rater-check.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ claudeCodeVersion: "2.1.341", configFolder: "folder-1" })
  })

  it("samples only pairs the API answered in both orders, never a Claude Code answer", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    const viaAnswers = [comparison("anchor-high", "s01", "s01"), comparison("s01", "anchor-high", "s01")].map((saved) => ({ ...saved, via: "claude-code" as const }))
    const withVia = buildSet({
      comparisons: [...completeComparisons(RANKING).filter((saved) => ![saved.first, saved.second].every((id) => ["anchor-high", "s01"].includes(id))), ...viaAnswers],
    })
    vi.mocked(loadRatingSet).mockResolvedValue(withVia)

    const result = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 10 }, rater, vi.fn())

    const asked = (await readFile(result.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as CheckedAnswer)
    expect(asked).toHaveLength(4)
    expect(asked.some(({ first, second }) => [first, second].every((id) => ["anchor-high", "s01"].includes(id)))).toBe(false)
  })

  it("measures agreement against API answers only, in close mode too", async () => {
    const set = tiedScale(16)
    const rater = firstListedRater()
    vi.mocked(loadRatingSet).mockResolvedValue(keyed(set))
    const plain = await checkRater(await projectRoot(), CATEGORY_ID, "model-a", "close", rater, vi.fn())
    vi.mocked(loadRatingSet).mockResolvedValue(keyed({ ...set, comparisons: [...set.comparisons, ...agreeingClaudeCodeRows(set)] }))

    const withVia = await checkRater(await projectRoot(), CATEGORY_ID, "model-a", "close", rater, vi.fn())

    expect(plain).toMatchObject({ answers: 240, savedConsistency: 0, holds: true })
    expect({ ...withVia, file: "" }).toEqual({ ...plain, file: "" })
  })

  it("close mode asks both orders of every close pair of the API core, while the scale is unfinished", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    const set = tiedScale(16)
    vi.mocked(loadRatingSet).mockResolvedValue(keyed({ ...set, packets: [...set.packets, record("p99", [act("Voted on measure p99.")])] }))

    const result = await checkRater(root, CATEGORY_ID, "model-a", "close", rater, vi.fn())

    const asked = (await readFile(result.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as CheckedAnswer)
    expect(asked).toHaveLength(240)
    expect(asked.some(({ first, second }) => [first, second].includes("p99"))).toBe(false)
  })

  it("close mode refuses a scale with no API core", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    vi.mocked(loadRatingSet).mockResolvedValue(buildSet({ comparisons: [] }))

    await expect(checkRater(root, CATEGORY_ID, "model-a", "close", rater, vi.fn())).rejects.toThrow("has no API core")
    expect(rater.rate).not.toHaveBeenCalled()
  })

  it("close mode refuses a core with fewer than 100 close pairs", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    vi.mocked(loadRatingSet).mockResolvedValue(keyed(tiedSet()))

    await expect(checkRater(root, CATEGORY_ID, "model-a", "close", rater, vi.fn())).rejects.toThrow(
      "1 pair less than 10 points apart, fewer than the 100",
    )
    expect(rater.rate).not.toHaveBeenCalled()
  })

  it("asks again an answer from another Claude Code version or folder, or with no fingerprint", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()
    const first = await checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, rater, vi.fn())
    const rows = (await readFile(first.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as CheckedAnswer)
    const { claudeCodeVersion: _v, configFolder: _f, ...unmarked } = rows[3]
    await writeFile(
      first.file,
      [{ ...rows[0], claudeCodeVersion: "2.1.337" }, { ...rows[1], configFolder: "folder-2" }, rows[2], unmarked].map((row) => `${JSON.stringify(row)}\n`).join(""),
    )
    vi.mocked(rater.rate).mockClear()

    await checkRater(root, CATEGORY_ID, "model-a", { pairs: 2 }, rater, vi.fn())

    expect(rater.rate).toHaveBeenCalledTimes(3)
  })

  it("refuses before asking anything when the saved answers come from another model", async () => {
    const root = await projectRoot()
    const rater = firstListedRater()

    await expect(checkRater(root, CATEGORY_ID, "model-b", { pairs: 2 }, rater, vi.fn())).rejects.toThrow("holds ratings from model-a")
    expect(rater.rate).not.toHaveBeenCalled()
  })
})

describe("countedAnswers", () => {
  it("counts only the latest answer for each order", () => {
    const set = buildSet({ comparisons: completeComparisons(RANKING) })
    const hashes = fingerprintRecords(set)
    const answer = (winner: string, ratedAt: string): CheckedAnswer => ({
      ...checked("s01", "anchor-high", winner),
      firstHash: hashes["s01"],
      secondHash: hashes["anchor-high"],
      ratedAt,
    })
    const plan = [{ first: "s01", second: "anchor-high" }]

    const counted = countedAnswers(set, [answer("s01", "2026-12-02T00:00:00.000Z"), answer("anchor-high", "2026-12-01T00:00:00.000Z")], plan, cliIdentity)

    expect(counted).toEqual([answer("s01", "2026-12-02T00:00:00.000Z")])
  })
})

const tiedSet = () => {
  const comparisons = completeComparisons(["anchor-high", "s01", "s02", "anchor-low"]).map((saved) =>
    saved.first === "s02" && saved.second === "s01" ? { ...saved, winner: "s02" } : saved,
  )
  return buildSet({
    packets: [record("s01", [act("Voted to hold public coverage at current levels.")]), record("s02", [act("Voted to keep public coverage level.")])],
    comparisons,
  })
}

const sameAsApi = (set: RatingSet): CheckedAnswer[] => {
  const hashes = fingerprintRecords(set)
  const core = apiCore(set)
  return closePlan(core!).map(({ first, second }) => {
    const saved = apiAnswers(set).find((answer) => answer.first === first && answer.second === second)!
    return { ...checked(first, second, saved.winner), firstHash: hashes[first], secondHash: hashes[second] }
  })
}

describe("closeCheckHolds", () => {
  it("holds once both orders of every close pair have a current answer and the answers pass", () => {
    const set = tiedScale(16)

    expect(closeCheckHolds(set, sameAsApi(set), cliIdentity)).toBe(true)
  })

  it("does not hold while an order is unanswered or answered about an older version of a record", () => {
    const set = tiedScale(16)
    const answers = sameAsApi(set)

    expect(closeCheckHolds(set, answers.slice(1), cliIdentity)).toBe(false)
    expect(closeCheckHolds(set, [{ ...answers[0], firstHash: "older" }, ...answers.slice(1)], cliIdentity)).toBe(false)
  })

  it("judges the answers against the API's, not against Claude Code's own saved answers", () => {
    const set = tiedScale(16)
    const answers = sameAsApi(set)
    const withOwn = { ...set, comparisons: [...set.comparisons, ...agreeingClaudeCodeRows(set)] }

    expect(closeCheckHolds(withOwn, answers, cliIdentity)).toBe(true)
  })

  it("does not hold on answers from another Claude Code version or folder", () => {
    const set = tiedScale(16)
    const answers = sameAsApi(set)

    expect(closeCheckHolds(set, answers, { ...cliIdentity, claudeCodeVersion: "2.1.342" })).toBe(false)
    expect(closeCheckHolds(set, answers, { ...cliIdentity, configFolder: "folder-2" })).toBe(false)
  })

  it("does not hold, and does not throw, on a scale with no API core", () => {
    expect(closeCheckHolds(buildSet({ comparisons: [] }), [], cliIdentity)).toBe(false)
  })
})

describe("clearBackup", () => {
  const gateRoot = async (published: boolean, answers: CheckedAnswer[] = []): Promise<string> => {
    const root = await projectRoot()
    await mkdir(path.join(root, "site"))
    await writeFile(path.join(root, "site", "categories.json"), JSON.stringify([{ id: CATEGORY_ID, label: "Test category", published }]))
    await writeFile(path.join(root, "runs", CATEGORY_ID, "rater-check.jsonl"), answers.map((answer) => `${JSON.stringify(answer)}\n`).join(""))
    return root
  }

  const withOverhead = (set: RatingSet, answers: CheckedAnswer[], overhead: (index: number) => number): CheckedAnswer[] => {
    const packets = Object.fromEntries(ratedPackets(set).map((packet) => [packet.id, packet]))
    return answers.map((answer, index) => ({
      ...answer,
      inputTokens: estimateInputTokens(set, [{ first: packets[answer.first], second: packets[answer.second] }]) + overhead(index),
    }))
  }

  it("refuses an unpublished category", async () => {
    const set = tiedScale(16)

    await expect(clearBackup(await gateRoot(false, sameAsApi(set)), CATEGORY_ID, set, cliIdentity)).rejects.toThrow(
      "test-category is not published, so the backup cannot rate it. It waits for the API.",
    )
  })

  it("refuses a scale with no API core", async () => {
    await expect(clearBackup(await gateRoot(true), CATEGORY_ID, buildSet({ comparisons: [] }), cliIdentity)).rejects.toThrow("has no API core")
  })

  it("refuses a core with fewer than 100 close pairs", async () => {
    await expect(clearBackup(await gateRoot(true), CATEGORY_ID, tiedSet(), cliIdentity)).rejects.toThrow("fewer than the 100")
  })

  it("refuses until the close check holds under the current Claude Code and folder", async () => {
    const set = tiedScale(16)
    const root = await gateRoot(true, sameAsApi(set).map((answer) => ({ ...answer, claudeCodeVersion: "2.1.337" })))

    await expect(clearBackup(root, CATEGORY_ID, set, cliIdentity)).rejects.toThrow(
      "Claude Code 2.1.341 has not passed the close-pair check on test-category in this config folder. Run rater-check test-category close first.",
    )
  })

  it("clears once it holds, with a context limit 25% above the check's mean overhead", async () => {
    const set = tiedScale(16)
    const counted = withOverhead(set, sameAsApi(set), (index) => (index % 2 === 0 ? 900 : 1100))
    const otherVersion = withOverhead(set, sameAsApi(set), () => 50000).map((answer) => ({ ...answer, claudeCodeVersion: "2.1.337" }))
    const root = await gateRoot(true, [...otherVersion, ...counted])

    expect(await clearBackup(root, CATEGORY_ID, set, cliIdentity)).toEqual({ core: apiCore(set), contextLimit: 1250 })
  })
})
