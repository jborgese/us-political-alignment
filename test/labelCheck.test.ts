import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createBillSources, type BillDetails, type BillSources } from "../src/billSources.ts"
import { buildLabelMessage, buildLabelSystemPrompt, labelPromptHash } from "../src/comparisons.ts"
import { labelOf, type ApiLabelDraw, type LabelCheckAnswer, type LabelDraw } from "../src/files.ts"
import {
  checkLabeler,
  currentCheckAnswers,
  labelCheckHolds,
  labelTextHash,
  sampleActs,
  summarizeLabelCheck,
  type LabelCheckProgress,
  type LabelSample,
} from "../src/labelCheck.ts"
import type { CliLabeler } from "../src/rater.ts"
import { categoryFile, cliIdentity, cliUsage, TEST_LABELS } from "./fixtures.ts"
import type { BillRef } from "../src/votes.ts"

vi.mock("../src/billSources.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/billSources.ts")>()),
  createBillSources: vi.fn(),
}))

const CATEGORY_ID = "welfare-health"
const MODEL = "test-model"
const SYSTEM = buildLabelSystemPrompt(CATEGORY_ID, { labels: TEST_LABELS })

const apiDraw = (key: string, reach: ApiLabelDraw["reach"], deliberated: boolean): ApiLabelDraw => ({
  key,
  reach,
  deliberated,
  reason: "An earlier reason.",
  model: MODEL,
  batchId: "batch-0",
  drawnAt: "2026-12-07T21:25:44.973667+00:00",
  promptHash: labelPromptHash(SYSTEM),
})

const keyOf = (number: number): string => `119-hr-${number}`
const numbers = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index)

const askedTwice = (from: number, to: number): ApiLabelDraw[] =>
  numbers(from, to).flatMap((number) => [apiDraw(keyOf(number), "a2", true), apiDraw(keyOf(number), "a2", true)])

const answeredOnce = (from: number, to: number): ApiLabelDraw[] => numbers(from, to).map((number) => apiDraw(keyOf(number), "c", false))

const requestFor = (number: number, summary = `Summary of bill ${number}.`) => ({ title: `Care Act ${number}`, text: summary })

const checkAnswer = (key: string, reach: LabelCheckAnswer["reach"], deliberated: boolean, changes: Partial<LabelCheckAnswer> = {}): LabelCheckAnswer => ({
  key,
  reach,
  deliberated,
  thinkingTokens: deliberated ? 300 : 0,
  reason: "A reason.",
  model: MODEL,
  checkedAt: "2026-12-09T08:00:00.000Z",
  promptHash: labelPromptHash(SYSTEM),
  textHash: labelTextHash(requestFor(Number(key.split("-")[2]))),
  via: "claude-code",
  inputTokens: 3300,
  claudeCodeVersion: cliIdentity.claudeCodeVersion,
  configFolder: cliIdentity.configFolder,
  ...changes,
})

const agreeingAnswers = (sample: LabelSample): LabelCheckAnswer[] => [
  ...sample.twice.map((key) => checkAnswer(key, "a2", true)),
  ...sample.once.map((key) => checkAnswer(key, "c", false)),
]

describe("sampleActs", () => {
  const draws = [
    ...askedTwice(1, 4),
    ...answeredOnce(5, 8),
    apiDraw(keyOf(9), "b", true),
    apiDraw(keyOf(10), "b", false),
    apiDraw(keyOf(10), "c", true),
  ]

  it("takes deliberated acts asked twice and undeliberated acts answered once", () => {
    const sample = sampleActs(draws, 100)

    expect([sample.twice.toSorted(), sample.once.toSorted()]).toEqual([numbers(1, 4).map(keyOf), numbers(5, 8).map(keyOf)])
  })

  it("orders each group by key alone, whatever order the acts were asked in", () => {
    const byKey = numbers(1, 10).map((number) => draws.filter((draw) => draw.key === keyOf(number)))
    const shuffled = [...byKey.slice(5), ...byKey.slice(0, 5).toReversed()].flat()

    expect(sampleActs(shuffled, 100)).toEqual(sampleActs(draws, 100))
  })

  it("takes at most count acts from each group", () => {
    const all = sampleActs(draws, 100)

    expect(sampleActs(draws, 3)).toEqual({ twice: all.twice.slice(0, 3), once: all.once.slice(0, 3) })
  })
})

describe("currentCheckAnswers", () => {
  const sample: LabelSample = { twice: [keyOf(1)], once: [keyOf(2)] }

  it("keeps the latest answer for each sampled act", () => {
    const older = checkAnswer(keyOf(1), "a2", true)
    const newer = checkAnswer(keyOf(1), "c", true, { checkedAt: "2026-12-10T08:00:00.000Z" })

    expect(currentCheckAnswers([older, newer], sample, MODEL, cliIdentity, SYSTEM)).toEqual([newer])
  })

  it("drops answers for acts no longer sampled, and answers from another model, prompt, Claude Code version or folder", () => {
    const kept = checkAnswer(keyOf(2), "c", false)
    const { claudeCodeVersion: _v, configFolder: _f, ...unmarked } = checkAnswer(keyOf(1), "a2", true)
    const answers = [
      checkAnswer(keyOf(3), "c", false),
      checkAnswer(keyOf(1), "a2", true, { model: "other-model" }),
      checkAnswer(keyOf(1), "a2", true, { promptHash: "earlier-prompt" }),
      checkAnswer(keyOf(1), "a2", true, { claudeCodeVersion: "2.1.337" }),
      checkAnswer(keyOf(1), "a2", true, { configFolder: "folder-2" }),
      unmarked,
      kept,
    ]

    expect(currentCheckAnswers(answers, sample, MODEL, cliIdentity, SYSTEM)).toEqual([kept])
  })
})

describe("summarizeLabelCheck", () => {
  const draws = [...askedTwice(1, 10), ...answeredOnce(11, 20)]
  const sample = sampleActs(draws, 100)
  const withChanges = (keys: string[], change: (answer: LabelCheckAnswer) => LabelCheckAnswer): LabelCheckAnswer[] =>
    agreeingAnswers(sample).map((answer) => (keys.includes(answer.key) ? change(answer) : answer))

  it("holds when Claude Code is as steady as the API", () => {
    expect(summarizeLabelCheck(draws, sample, agreeingAnswers(sample))).toEqual({
      answers: 20,
      twice: { acts: 10, agreement: 1, apiAgreement: 1, needed: 0.95 },
      deliberation: { share: 1, apiShare: 1, needed: 0.95 },
      once: { acts: 10, undeliberated: 10, agreement: 1, needed: 0.95 },
      meanInputTokens: 3300,
      holds: true,
    })
  })

  it("fails when Claude Code matches the API less often than the API matched itself", () => {
    const answers = withChanges([sample.twice[0]], (answer) => ({ ...answer, reach: "b" }))

    expect(summarizeLabelCheck(draws, sample, answers)).toMatchObject({ twice: { agreement: 0.9 }, holds: false })
  })

  it("fails when Claude Code deliberates less than the API", () => {
    const answers = withChanges([sample.twice[0]], (answer) => ({ ...answer, deliberated: false, thinkingTokens: 0 }))

    expect(summarizeLabelCheck(draws, sample, answers)).toMatchObject({ deliberation: { share: 0.9 }, holds: false })
  })

  it("fails when undeliberated once answers match less than 95%", () => {
    const answers = withChanges([sample.once[0]], (answer) => ({ ...answer, reach: "b" }))

    expect(summarizeLabelCheck(draws, sample, answers)).toMatchObject({ once: { undeliberated: 10, agreement: 0.9 }, holds: false })
  })

  it("the once line passes when Claude Code deliberated on every once act", () => {
    const answers = withChanges(sample.once, (answer) => ({ ...answer, reach: "b", deliberated: true, thinkingTokens: 300 }))

    expect(summarizeLabelCheck(draws, sample, answers)).toMatchObject({ once: { acts: 10, undeliberated: 0 }, holds: true })
  })
})

describe("checkLabeler", () => {
  const draws = [...askedTwice(1, 2), ...answeredOnce(3, 4)]
  const summaries: Record<string, string> = {}
  const details = (bill: BillRef): BillDetails => ({
    bill,
    title: `Care Act ${bill.number}`,
    policyArea: "Health",
    latestAction: null,
    cosponsors: 0,
    progress: "introduced",
    summary: summaries[bill.number] ?? `Summary of bill ${bill.number}.`,
    costEstimates: [],
  })
  const billDetails = vi.fn<BillSources["billDetails"]>()
  const label = vi.fn<CliLabeler["label"]>()
  const labeler: CliLabeler = { label, identity: vi.fn(async () => cliIdentity) }
  const progress: LabelCheckProgress[] = []
  const onAnswer = (step: LabelCheckProgress): void => {
    progress.push(step)
  }

  const answerAs =
    (reachOf: (number: number) => ApiLabelDraw["reach"]): CliLabeler["label"] =>
    async ({ message }) => {
      const number = Number(/Care Act (\d+)/.exec(message)?.[1])
      const deliberated = number <= 2
      return { label: { reach: reachOf(number), reason: "A reason." }, deliberated, usage: { ...cliUsage, thinkingTokens: deliberated ? 300 : 0 } }
    }
  const agreeing = answerAs((number) => (number <= 2 ? "a2" : "c"))

  const writeProject = async (lines: unknown[] = draws): Promise<string> => {
    const root = await mkdtemp(path.join(tmpdir(), "label-check-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
    await writeFile(path.join(root, "runs", CATEGORY_ID, "label-draws.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
    await mkdir(path.join(root, "categories"), { recursive: true })
    await writeFile(path.join(root, "categories", `${CATEGORY_ID}.json`), JSON.stringify(categoryFile(TEST_LABELS)))
    const drawn = lines as LabelDraw[]
    const settled = Object.fromEntries([...new Set(drawn.map(({ key }) => key))].map((key) => [key, labelOf(drawn.filter((line) => line.key === key))]))
    await mkdir(path.join(root, "labels"), { recursive: true })
    await writeFile(path.join(root, "labels", `${CATEGORY_ID}.json`), JSON.stringify(settled))
    return root
  }

  const checkFile = (root: string): string => path.join(root, "runs", CATEGORY_ID, "label-check.jsonl")
  const readAnswers = async (root: string): Promise<LabelCheckAnswer[]> =>
    (await readFile(checkFile(root), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))

  beforeEach(() => {
    Object.keys(summaries).forEach((number) => delete summaries[number])
    progress.length = 0
    billDetails.mockReset().mockImplementation(async (bill) => details(bill))
    label.mockReset().mockImplementation(agreeing)
    vi.mocked(createBillSources).mockReset().mockReturnValue({
      memberBills: vi.fn(),
      billDetails,
      billText: vi.fn(),
      houseRoster: vi.fn(),
    })
  })

  it("asks twice acts first, then once acts, saving each answer as it arrives", async () => {
    const root = await writeProject()
    const sample = sampleActs(draws, 100)
    const keys = [...sample.twice, ...sample.once]
    const linesWhenAnswered: number[] = []

    const result = await checkLabeler(root, CATEGORY_ID, MODEL, labeler, (step) => {
      linesWhenAnswered.push(readFileSync(checkFile(root), "utf8").trim().split("\n").length)
      onAnswer(step)
    })

    expect(label.mock.calls.map(([request]) => request)).toEqual(
      keys.map((key) => ({ system: SYSTEM, message: buildLabelMessage(requestFor(Number(key.split("-")[2]))) })),
    )
    expect(linesWhenAnswered).toEqual([1, 2, 3, 4])
    expect(await readAnswers(root)).toEqual(
      keys.map((key) => {
        const number = Number(key.split("-")[2])
        return {
          key,
          reach: number <= 2 ? "a2" : "c",
          deliberated: number <= 2,
          reason: "A reason.",
          model: MODEL,
          checkedAt: expect.any(String),
          promptHash: labelPromptHash(SYSTEM),
          textHash: labelTextHash(requestFor(number)),
          via: "claude-code",
          ...cliUsage,
          thinkingTokens: number <= 2 ? 300 : 0,
        }
      }),
    )
    expect(progress.map(({ agrees, done, total }) => [agrees, done, total])).toEqual([
      [true, 1, 4],
      [true, 2, 4],
      [true, 3, 4],
      [true, 4, 4],
    ])
    expect(result).toMatchObject({ answers: 4, holds: true, file: checkFile(root) })
  })

  it("saves the fingerprint with each label-check answer", async () => {
    const root = await writeProject()

    await checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)

    const rows = await readAnswers(root)
    expect(rows).toHaveLength(4)
    rows.forEach((row) => expect(row).toMatchObject({ claudeCodeVersion: cliUsage.claudeCodeVersion, configFolder: cliUsage.configFolder, servedModels: cliUsage.servedModels, inputTokens: cliUsage.inputTokens }))
  })

  it("leaves Claude Code answers in label-draws.jsonl out of the sample, the comparison and the model check", async () => {
    const claudeCode = (key: string, reach: string, deliberated: boolean) => ({
      key,
      reach,
      deliberated,
      reason: "A reason.",
      model: "other-model",
      via: "claude-code",
      drawnAt: "2026-12-09T08:00:00.000Z",
      promptHash: labelPromptHash(SYSTEM),
      inputTokens: 3300,
    })
    const root = await writeProject([claudeCode(keyOf(1), "c", true), ...draws, claudeCode(keyOf(5), "c", false)])

    const result = await checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)

    expect(label).toHaveBeenCalledTimes(4)
    expect(label.mock.calls.map(([request]) => request.message).join("\n")).not.toContain("Care Act 5")
    expect(result).toMatchObject({ twice: { acts: 2, agreement: 1 }, holds: true })
  })

  it("resumes after a stop", async () => {
    const root = await writeProject()
    label.mockImplementationOnce(agreeing).mockImplementationOnce(agreeing).mockRejectedValueOnce(new Error("Usage limit reached"))

    await expect(checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)).rejects.toThrow("Usage limit reached")
    expect(await readAnswers(root)).toHaveLength(2)

    label.mockClear()
    const result = await checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)

    expect(label).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ answers: 4, holds: true })
  })

  it("asks an act again when its text has changed, and judges by the new answer", async () => {
    const root = await writeProject()
    await checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)
    summaries["1"] = "A new summary of bill 1."
    label.mockReset().mockImplementation(answerAs((number) => (number === 1 ? "c" : number <= 2 ? "a2" : "c")))

    const result = await checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)

    expect(label).toHaveBeenCalledTimes(1)
    expect(label.mock.calls[0][0].message).toBe(buildLabelMessage(requestFor(1, "A new summary of bill 1.")))
    expect(result).toMatchObject({ answers: 4, twice: { agreement: 0.5 }, holds: false })
  })

  it("refuses on other wording before asking", async () => {
    const root = await writeProject(draws.map((line) => ({ ...line, promptHash: "earlier-hash" })))

    await expect(checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)).rejects.toThrow("label-set-aside welfare-health preview")
    expect(label).not.toHaveBeenCalled()
  })

  it("says to label through the API first when no API answer can be sampled", async () => {
    const root = await writeProject([apiDraw(keyOf(1), "a2", true)])

    await expect(checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)).rejects.toThrow("Label acts through the API first with label welfare-health.")
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses a model other than the labels' model", async () => {
    const root = await writeProject()

    await expect(checkLabeler(root, CATEGORY_ID, "other-model", labeler, onAnswer)).rejects.toThrow(
      `runs/${CATEGORY_ID} holds labels from ${MODEL}. Set RATER_MODEL to it.`,
    )
    expect(label).not.toHaveBeenCalled()
  })

  it("stops before asking when an act's text cannot be built", async () => {
    const root = await writeProject()
    billDetails.mockImplementation(async (bill) => (bill.number === "3" ? null : details(bill)))

    await expect(checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)).rejects.toThrow("Could not build the text of: 119-hr-3")
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses an issue with no label classes before asking", async () => {
    const root = await writeProject()
    await writeFile(path.join(root, "categories", `${CATEGORY_ID}.json`), JSON.stringify(categoryFile()))

    await expect(checkLabeler(root, CATEGORY_ID, MODEL, labeler, onAnswer)).rejects.toThrow(`categories/${CATEGORY_ID}.json has no "labels" block`)
    expect(label).not.toHaveBeenCalled()
    await expect(readFile(checkFile(root))).rejects.toThrow("ENOENT")
  })
})

describe("labelCheckHolds", () => {
  const draws = [...askedTwice(1, 10), ...answeredOnce(11, 20)]
  const sample = sampleActs(draws, 100)
  const passing = agreeingAnswers(sample)

  it("fails until every sampled act has an answer", () => {
    expect([labelCheckHolds(draws, passing.slice(1), MODEL, cliIdentity, SYSTEM), labelCheckHolds(draws, passing, MODEL, cliIdentity, SYSTEM)]).toEqual([false, true])
  })

  it("follows the latest answer, so a failed rerun fails the gate", () => {
    const rerun = sample.twice.slice(0, 2).map((key) => checkAnswer(key, "b", true, { checkedAt: "2026-12-10T08:00:00.000Z" }))

    expect(labelCheckHolds(draws, [...passing, ...rerun], MODEL, cliIdentity, SYSTEM)).toBe(false)
  })

  it("ignores changed act texts but not a changed prompt or model", () => {
    const withChange = (changes: Partial<LabelCheckAnswer>): LabelCheckAnswer[] => passing.map((answer) => ({ ...answer, ...changes }))

    expect([
      labelCheckHolds(draws, withChange({ textHash: "an-older-text" }), MODEL, cliIdentity, SYSTEM),
      labelCheckHolds(draws, withChange({ promptHash: "an-older-prompt" }), MODEL, cliIdentity, SYSTEM),
      labelCheckHolds(draws, passing, "other-model", cliIdentity, SYSTEM),
    ]).toEqual([true, false, false])
  })

  it("does not count a check taken under other classes", () => {
    const otherClasses = buildLabelSystemPrompt(CATEGORY_ID, { labels: { ...TEST_LABELS, rule: "Another rule." } })

    expect([labelCheckHolds(draws, passing, MODEL, cliIdentity, otherClasses), labelCheckHolds(draws, passing, MODEL, cliIdentity, SYSTEM)]).toEqual([false, true])
  })

  it("does not hold on label-check answers from another Claude Code version or folder", () => {
    const unmarked = passing.map(({ claudeCodeVersion: _v, configFolder: _f, ...answer }) => answer)

    expect([
      labelCheckHolds(draws, passing, MODEL, { ...cliIdentity, claudeCodeVersion: "2.1.342" }, SYSTEM),
      labelCheckHolds(draws, passing, MODEL, { ...cliIdentity, configFolder: "folder-2" }, SYSTEM),
      labelCheckHolds(draws, unmarked, MODEL, cliIdentity, SYSTEM),
    ]).toEqual([false, false, false])
  })
})
