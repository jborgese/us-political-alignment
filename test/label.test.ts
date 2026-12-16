import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createBillSources, type BillDetails, type BillSources } from "../src/billSources.ts"
import { buildLabelMessage, buildLabelSystemPrompt, labelPromptHash } from "../src/comparisons.ts"
import { loadLabelDraws } from "../src/files.ts"
import { describeSetAside, labelCategory, labelWithBackup, setAsideLabels } from "../src/label.ts"
import { labelCheckHolds } from "../src/labelCheck.ts"
import { createBatchLabeler, type CliLabeler } from "../src/rater.ts"
import { categoryFile, cliIdentity, cliUsage, TEST_LABELS } from "./fixtures.ts"

vi.mock("../src/rater.ts", () => ({ createBatchLabeler: vi.fn() }))
vi.mock("../src/labelCheck.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/labelCheck.ts")>()),
  labelCheckHolds: vi.fn(),
}))
vi.mock("../src/billSources.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/billSources.ts")>()),
  createBillSources: vi.fn(),
}))

const CATEGORY_ID = "welfare-health"
const MODEL = "test-model"
const SYSTEM = buildLabelSystemPrompt(CATEGORY_ID, { labels: TEST_LABELS })

const toLabel = [
  { key: "119-hr-1", title: "Care Act 1", text: "Summary of bill 1." },
  { key: "119-hr-2", title: "Care Act 2", text: null },
  { key: "119-hr-7-a3", title: "Restores food aid.", text: "Restores food aid." },
]

const draw = (key: string, reach: string, deliberated: boolean) => ({
  key,
  reach,
  deliberated,
  reason: "An earlier reason.",
  model: MODEL,
  batchId: "batch-0",
  drawnAt: "2026-12-07T21:25:44.973667+00:00",
  promptHash: labelPromptHash(SYSTEM),
})

const answersFor = (labels: Record<string, string>) => Object.entries(labels).map(([key, reach]) => draw(key, reach, false))

const writeDraws = async (root: string, draws: object[]): Promise<void> => {
  await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
  await writeFile(path.join(root, "runs", CATEGORY_ID, "label-draws.jsonl"), draws.map((line) => `${JSON.stringify(line)}\n`).join(""))
}

const readDraws = async (root: string): Promise<unknown[]> =>
  (await readFile(path.join(root, "runs", CATEGORY_ID, "label-draws.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

const writeProject = async (labels?: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "label-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, "categories"), { recursive: true })
  await writeFile(path.join(root, "categories", `${CATEGORY_ID}.json`), JSON.stringify(categoryFile(TEST_LABELS)))
  await mkdir(path.join(root, ".cache", "to-label"), { recursive: true })
  await writeFile(path.join(root, ".cache", "to-label", `${CATEGORY_ID}.json`), JSON.stringify(toLabel))
  if (labels) {
    await mkdir(path.join(root, "labels"), { recursive: true })
    await writeFile(path.join(root, "labels", `${CATEGORY_ID}.json`), JSON.stringify(labels))
    await writeDraws(root, answersFor(labels))
  }
  return root
}

const dropClasses = (root: string): Promise<void> =>
  writeFile(path.join(root, "categories", `${CATEGORY_ID}.json`), JSON.stringify(categoryFile()))

const readJsonAt = async (root: string, file: string): Promise<unknown> => JSON.parse(await readFile(path.join(root, file), "utf8"))

describe("labelCategory", () => {
  const submit = vi.fn<(requests: { id: string; system: string; message: string }[]) => Promise<string>>()
  const collect = vi.fn()

  beforeEach(() => {
    submit.mockReset().mockResolvedValue("batch-1")
    collect.mockReset()
    vi.mocked(createBatchLabeler).mockReset().mockReturnValue({ submit, collect })
  })

  it("submits the acts that have no label, up to the limit, and saves the pending batch", async () => {
    const root = await writeProject({ "119-hr-1": "b" })

    const outcome = await labelCategory(root, CATEGORY_ID, MODEL, 1)

    expect(outcome).toEqual({ status: "submitted", batchId: "batch-1", count: 1, remaining: 1 })
    expect(submit).toHaveBeenCalledWith([
      {
        id: "label-0",
        system: SYSTEM,
        message: "<title>\nCare Act 2\n</title>\n\n<text>\nNo summary or text is available.\n</text>",
      },
    ])
    expect(await readJsonAt(root, `runs/${CATEGORY_ID}/labels-batch.json`)).toMatchObject({
      batchId: "batch-1",
      model: MODEL,
      promptHash: labelPromptHash(SYSTEM),
      requests: [{ id: "label-0", key: "119-hr-2" }],
    })
  })

  it("collects the labels into the labels file in key order, saves each draw, and says how many remain", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await labelCategory(root, CATEGORY_ID, MODEL)
    collect.mockResolvedValue({
      ended: true,
      labeled: [{ id: "label-1", label: { reach: "a2", reason: "Restores benefits for all recipients." }, deliberated: true }],
      failed: ["label-0"],
    })

    const outcome = await labelCategory(root, CATEGORY_ID, MODEL)

    expect(outcome).toEqual({ status: "collected", labeled: 1, changed: 0, failed: 1, remaining: 2 })
    expect(await readFile(path.join(root, "labels", `${CATEGORY_ID}.json`), "utf8")).toBe(
      `${JSON.stringify({ "119-hr-1": "b", "119-hr-7-a3": "a2" }, null, 2)}\n`,
    )
    expect(await readDraws(root)).toEqual([
      ...answersFor({ "119-hr-1": "b" }),
      {
        key: "119-hr-7-a3",
        reach: "a2",
        deliberated: true,
        reason: "Restores benefits for all recipients.",
        model: MODEL,
        batchId: "batch-1",
        drawnAt: expect.any(String),
        promptHash: labelPromptHash(SYSTEM),
      },
    ])
    await expect(readFile(path.join(root, `runs/${CATEGORY_ID}/labels-batch.json`))).rejects.toThrow()
  })

  it("tags collected answers with the batch's hash, not today's", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
    await writeFile(
      path.join(root, "runs", CATEGORY_ID, "labels-batch.json"),
      `${JSON.stringify({ batchId: "batch-1", model: MODEL, submittedAt: "2026-12-07T21:25:44.973Z", promptHash: "earlier-hash", requests: [{ id: "label-0", key: "119-hr-2" }] })}\n`,
    )
    collect.mockResolvedValue({ ended: true, labeled: [{ id: "label-0", label: { reach: "c", reason: "A reason." }, deliberated: false }], failed: [] })

    await labelCategory(root, CATEGORY_ID, MODEL)

    expect(await readDraws(root)).toEqual([...answersFor({ "119-hr-1": "b" }), expect.objectContaining({ key: "119-hr-2", promptHash: "earlier-hash" })])
  })

  it("asks again about an act the labeler deliberated on, and not about one it answered without deliberating", async () => {
    const root = await writeProject({ "119-hr-1": "b", "119-hr-2": "c", "119-hr-7-a3": "a2" })
    await writeDraws(root, [draw("119-hr-1", "b", true), draw("119-hr-2", "c", false), draw("119-hr-7-a3", "a2", true), draw("119-hr-7-a3", "a2", false)])

    const outcome = await labelCategory(root, CATEGORY_ID, MODEL)

    expect(outcome).toEqual({ status: "submitted", batchId: "batch-1", count: 1, remaining: 0 })
    expect(await readJsonAt(root, `runs/${CATEGORY_ID}/labels-batch.json`)).toMatchObject({ requests: [{ id: "label-0", key: "119-hr-1" }] })
  })

  it("gives an act the class two draws agree on and counts it as changed", async () => {
    const root = await writeProject({ "119-hr-1": "b", "119-hr-2": "c", "119-hr-7-a3": "c" })
    await writeDraws(root, [draw("119-hr-1", "b", true), draw("119-hr-1", "a2", true), draw("119-hr-2", "c", false), draw("119-hr-7-a3", "c", false)])
    await labelCategory(root, CATEGORY_ID, MODEL)
    collect.mockResolvedValue({
      ended: true,
      labeled: [{ id: "label-0", label: { reach: "a2", reason: "Changes eligibility." }, deliberated: false }],
      failed: [],
    })

    const outcome = await labelCategory(root, CATEGORY_ID, MODEL)

    expect(outcome).toEqual({ status: "collected", labeled: 1, changed: 1, failed: 0, remaining: 0 })
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-1": "a2", "119-hr-2": "c", "119-hr-7-a3": "c" })
    expect(await readDraws(root)).toHaveLength(5)
  })

  it("refuses to submit after the instructions change, naming label-set-aside", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await writeDraws(root, [{ ...draw("119-hr-1", "b", false), promptHash: "earlier-hash" }])

    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow("label-set-aside welfare-health preview")
    expect(submit).not.toHaveBeenCalled()
  })

  it("collects a pending batch before refusing", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await writeDraws(root, [draw("119-hr-1", "b", false)])
    await writeFile(
      path.join(root, "runs", CATEGORY_ID, "labels-batch.json"),
      `${JSON.stringify({ batchId: "batch-1", model: MODEL, submittedAt: "2026-12-07T21:25:44.973Z", promptHash: "earlier-hash", requests: [{ id: "label-0", key: "119-hr-2" }] })}\n`,
    )
    collect.mockResolvedValue({ ended: true, labeled: [{ id: "label-0", label: { reach: "c", reason: "A reason." }, deliberated: false }], failed: [] })

    expect(await labelCategory(root, CATEGORY_ID, MODEL)).toMatchObject({ status: "collected", labeled: 1 })
    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow("label-set-aside welfare-health preview")
  })

  it("asks for records to run first when there is no list of acts to label", async () => {
    const root = await writeProject()
    await rm(path.join(root, ".cache"), { recursive: true })

    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow("Run records first.")
  })

  it("refuses an issue with no label classes before submitting anything", async () => {
    const root = await writeProject()
    await dropClasses(root)

    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow(`categories/${CATEGORY_ID}.json has no "labels" block`)
    expect(createBatchLabeler).not.toHaveBeenCalled()
    await expect(readFile(path.join(root, "runs", CATEGORY_ID, "labels-batch.json"))).rejects.toThrow("ENOENT")
  })
})

describe("labelWithBackup", () => {
  const label = vi.fn<CliLabeler["label"]>()
  const billDetails = vi.fn<BillSources["billDetails"]>()
  const details = (bill: { congress: number; type: string; number: string }): BillDetails => ({
    bill,
    title: `Care Act ${bill.number}`,
    policyArea: "Health",
    latestAction: null,
    cosponsors: 0,
    progress: "introduced",
    summary: `Summary of bill ${bill.number}.`,
    costEstimates: [],
  })
  const labeler: CliLabeler = { label, identity: vi.fn(async () => cliIdentity) }
  const answer = (reach: "a1" | "a2" | "b" | "c", deliberated: boolean) => ({
    label: { reach, reason: "A reason." },
    deliberated,
    usage: { ...cliUsage, thinkingTokens: deliberated ? 300 : 0 },
  })
  const claudeCodeDraw = (key: string, reach: string, deliberated: boolean) => ({
    key,
    reach,
    deliberated,
    reason: "A reason.",
    model: MODEL,
    via: "claude-code",
    drawnAt: expect.any(String),
    promptHash: labelPromptHash(SYSTEM),
    ...cliUsage,
    thinkingTokens: deliberated ? 300 : 0,
  })
  const checkAnswer = {
    key: "119-hr-9",
    reach: "c",
    deliberated: false,
    thinkingTokens: 0,
    reason: "A reason.",
    model: MODEL,
    checkedAt: "2026-12-09T08:00:00.000Z",
    promptHash: "prompt",
    textHash: "text",
    via: "claude-code",
    inputTokens: 3300,
  }

  beforeEach(() => {
    label.mockReset()
    vi.mocked(labelCheckHolds).mockReset().mockReturnValue(true)
    billDetails.mockReset().mockImplementation(async (bill) => details(bill))
    vi.mocked(createBillSources).mockReset().mockReturnValue({ memberBills: vi.fn(), billDetails, billText: vi.fn(), houseRoster: vi.fn() })
  })

  it("sends each act's text as records builds it today, not the text in the list", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    const stale = [{ ...toLabel[0], text: "Ms. Sitting (for herself) introduced the following bill" }, ...toLabel.slice(1)]
    await writeFile(path.join(root, ".cache", "to-label", `${CATEGORY_ID}.json`), JSON.stringify(stale))
    label.mockResolvedValue(answer("a2", false))

    await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect(label).toHaveBeenCalledWith({
      system: SYSTEM,
      message: buildLabelMessage({ title: "Care Act 1", text: "Summary of bill 1." }),
    })
  })

  it("stops before asking when an act's text cannot be built", async () => {
    const root = await writeProject({ "119-hr-7-a3": "c" })
    billDetails.mockImplementation(async (bill) => (bill.number === "2" ? null : details(bill)))

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow("Could not build the text of: 119-hr-2")
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses while a label batch is pending", async () => {
    const root = await writeProject({})
    await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
    await writeFile(
      path.join(root, "runs", CATEGORY_ID, "labels-batch.json"),
      JSON.stringify({ batchId: "batch-1", model: MODEL, submittedAt: "2026-12-09T08:00:00.000Z", promptHash: labelPromptHash(SYSTEM), requests: [{ id: "label-0", key: "119-hr-1" }] }),
    )

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow(
      `A label batch is still pending for ${CATEGORY_ID}. Run label ${CATEGORY_ID} to collect it first.`,
    )
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses on other wording before checking the gate", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await writeDraws(root, [{ ...draw("119-hr-1", "b", false), promptHash: "earlier-hash" }])

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow("label-set-aside welfare-health preview")
    expect(labelCheckHolds).not.toHaveBeenCalled()
  })

  it("says to label through the API first when no API answer can be sampled", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await writeDraws(root, [draw("119-hr-1", "b", true)])

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow("Label acts through the API first with label welfare-health.")
    expect(labelCheckHolds).not.toHaveBeenCalled()
  })

  it("refuses a model other than the labels' model before checking the gate", async () => {
    const root = await writeProject({})
    await writeDraws(root, [draw("119-hr-1", "c", false)])

    await expect(labelWithBackup(root, CATEGORY_ID, "other-model", labeler, {})).rejects.toThrow(
      `runs/${CATEGORY_ID} holds labels from ${MODEL}. Set RATER_MODEL to it.`,
    )
    expect(labelCheckHolds).not.toHaveBeenCalled()
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses an issue with no label classes before checking the gate", async () => {
    const root = await writeProject()
    await dropClasses(root)

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow(`categories/${CATEGORY_ID}.json has no "labels" block`)
    expect(labelCheckHolds).not.toHaveBeenCalled()
    expect(label).not.toHaveBeenCalled()
  })

  it("refuses until the label check holds, judged on the API's answers", async () => {
    vi.mocked(labelCheckHolds).mockReturnValue(false)
    const root = await writeProject({})
    const fromApi = draw("119-hr-1", "c", false)
    await writeDraws(root, [fromApi, { ...claudeCodeDraw("119-hr-2", "b", false), drawnAt: "2026-12-09T08:00:00.000Z" }])
    await writeFile(path.join(root, "runs", CATEGORY_ID, "label-check.jsonl"), `${JSON.stringify(checkAnswer)}\n`)

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow(`Run label-check ${CATEGORY_ID} first.`)
    expect(labelCheckHolds).toHaveBeenCalledWith([fromApi], [checkAnswer], MODEL, cliIdentity, SYSTEM)
    expect(label).not.toHaveBeenCalled()
  })

  it("settles an act answered once without deliberating", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    label.mockResolvedValue(answer("a2", false))
    const seen: [string, number][] = []

    const outcome = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, { onLabeled: (line, done) => seen.push([line.key, done]) })

    expect(outcome).toEqual({ status: "complete", answered: 1, changed: 0 })
    expect(label).toHaveBeenCalledWith({ system: SYSTEM, message: buildLabelMessage(toLabel[0]) })
    expect(seen).toEqual([["119-hr-1", 1]])
    expect(await readDraws(root)).toEqual([...answersFor({ "119-hr-2": "b", "119-hr-7-a3": "c" }), claudeCodeDraw("119-hr-1", "a2", false)])
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-1": "a2", "119-hr-2": "b", "119-hr-7-a3": "c" })
  })

  it("stops when a call reports another Claude Code version, saving no draw from it", async () => {
    const root = await writeProject({ "119-hr-7-a3": "c" })
    label.mockResolvedValueOnce(answer("a2", false)).mockResolvedValueOnce({
      ...answer("b", false),
      usage: { ...answer("b", false).usage, claudeCodeVersion: "2.1.342" },
    })

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow("Claude Code changed from 2.1.341 to 2.1.342 during this run")

    expect(await readDraws(root)).toEqual([...answersFor({ "119-hr-7-a3": "c" }), claudeCodeDraw("119-hr-1", "a2", false)])
  })

  it("saves the fingerprint with each label draw", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    label.mockResolvedValue(answer("a2", false))

    await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect(await readDraws(root)).toEqual([
      ...answersFor({ "119-hr-2": "b", "119-hr-7-a3": "c" }),
      expect.objectContaining({ via: "claude-code", promptHash: labelPromptHash(SYSTEM), ...cliUsage }),
    ])
  })

  it("asks a deliberated act again until two answers match", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    label.mockResolvedValueOnce(answer("a2", true)).mockResolvedValueOnce(answer("c", true)).mockResolvedValueOnce(answer("a2", false))

    const outcome = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect(outcome).toEqual({ status: "complete", answered: 3, changed: 0 })
    expect(await readDraws(root)).toEqual([
      ...answersFor({ "119-hr-2": "b", "119-hr-7-a3": "c" }),
      claudeCodeDraw("119-hr-1", "a2", true),
      claudeCodeDraw("119-hr-1", "c", true),
      claudeCodeDraw("119-hr-1", "a2", false),
    ])
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toMatchObject({ "119-hr-1": "a2" })
  })

  it("counts the API's answers and Claude Code's alike", async () => {
    const root = await writeProject({ "119-hr-1": "a2", "119-hr-2": "b", "119-hr-7-a3": "c" })
    await writeDraws(root, [...answersFor({ "119-hr-2": "b", "119-hr-7-a3": "c" }), draw("119-hr-1", "a2", true), draw("119-hr-1", "a1", true)])
    label.mockResolvedValue(answer("a1", true))

    const outcome = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect(outcome).toEqual({ status: "complete", answered: 1, changed: 1 })
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toMatchObject({ "119-hr-1": "a1" })
  })

  it("writes the label of an act its answers already settle, without asking", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    await writeDraws(root, [...answersFor({ "119-hr-2": "b", "119-hr-7-a3": "c" }), draw("119-hr-1", "a2", true), draw("119-hr-1", "a2", true)])

    const outcome = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect(outcome).toEqual({ status: "complete", answered: 0, changed: 0 })
    expect(label).not.toHaveBeenCalled()
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-1": "a2", "119-hr-2": "b", "119-hr-7-a3": "c" })
  })

  it("stops at the limit and resumes", async () => {
    const root = await writeProject({ "119-hr-7-a3": "c" })
    label.mockResolvedValue(answer("c", false))

    const first = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, { limit: 1 })
    const second = await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})

    expect([first, second]).toEqual([
      { status: "limited", answered: 1, changed: 0, remaining: 1 },
      { status: "complete", answered: 1, changed: 0 },
    ])
    expect(label).toHaveBeenCalledTimes(2)
  })

  it("is complete when the limit is reached exactly as the last act settles", async () => {
    const root = await writeProject({ "119-hr-2": "b", "119-hr-7-a3": "c" })
    label.mockResolvedValue(answer("c", false))

    expect(await labelWithBackup(root, CATEGORY_ID, MODEL, labeler, { limit: 1 })).toEqual({ status: "complete", answered: 1, changed: 0 })
  })

  it("keeps the answers given before a stop", async () => {
    const root = await writeProject({ "119-hr-7-a3": "c" })
    label.mockResolvedValueOnce(answer("b", false)).mockRejectedValueOnce(new Error("Usage limit reached"))

    await expect(labelWithBackup(root, CATEGORY_ID, MODEL, labeler, {})).rejects.toThrow("Usage limit reached")
    expect(await readDraws(root)).toEqual([...answersFor({ "119-hr-7-a3": "c" }), claudeCodeDraw("119-hr-1", "b", false)])
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-1": "b", "119-hr-7-a3": "c" })
  })
})

describe("setAsideLabels", () => {
  const earlier = (key: string, reach: string, deliberated: boolean) => ({ ...draw(key, reach, deliberated), promptHash: "earlier-hash" })
  const runFile = (root: string, file: string): string => path.join(root, "runs", CATEGORY_ID, file)
  const filesOf = (root: string): string[] => [runFile(root, "label-draws-superseded.jsonl"), path.join(root, "labels", `${CATEGORY_ID}.json`), runFile(root, "label-draws.jsonl")]
  const readAll = (root: string): Promise<string[]> => Promise.all(filesOf(root).map((file) => readFile(file, "utf8")))
  const oldest = { ...draw("119-hr-9", "c", false), promptHash: "oldest-hash" }

  const writeSetAsideProject = async (draws: object[], labels: Record<string, string>): Promise<string> => {
    const root = await writeProject(labels)
    await writeDraws(root, draws)
    await writeFile(runFile(root, "label-draws-superseded.jsonl"), `${JSON.stringify(oldest)}\n`)
    return root
  }

  const reworded = [earlier("119-hr-1", "b", true), earlier("119-hr-1", "a2", true), draw("119-hr-2", "c", false), draw("119-hr-7-a3", "a2", true)]
  const rewordedLabels = { "119-hr-1": "b", "119-hr-2": "c", "119-hr-7-a3": "a2" }

  it("previews what it would set aside and writes nothing", async () => {
    const root = await writeSetAsideProject(reworded, rewordedLabels)
    const before = await readAll(root)

    const outcome = await setAsideLabels(root, CATEGORY_ID, { write: false })

    expect(outcome).toEqual({ current: labelPromptHash(SYSTEM), otherHashes: ["earlier-hash"], setAside: 2, dropped: ["119-hr-1"], changed: [], written: [] })
    expect(await readAll(root)).toEqual(before)
  })

  it("moves old answers aside, keeps the rest in order, and rebuilds the labels from them", async () => {
    const root = await writeSetAsideProject(reworded, rewordedLabels)

    const outcome = await setAsideLabels(root, CATEGORY_ID, { write: true })

    expect(outcome.written).toEqual(filesOf(root).map((file) => path.relative(root, file)))
    expect(await loadLabelDraws(runFile(root, "label-draws-superseded.jsonl"))).toEqual([oldest, ...reworded.slice(0, 2)])
    expect(await loadLabelDraws(runFile(root, "label-draws.jsonl"))).toEqual(reworded.slice(2))
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-2": "c", "119-hr-7-a3": "a2" })
  })

  it("keeps an unsettled act's first answer as its label", async () => {
    const root = await writeSetAsideProject([...reworded, draw("119-hr-7-a3", "b", true)], rewordedLabels)

    await setAsideLabels(root, CATEGORY_ID, { write: true })

    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-2": "c", "119-hr-7-a3": "a2" })
  })

  it("repairs a label that disagrees with the answers, with nothing to move", async () => {
    const root = await writeSetAsideProject([draw("119-hr-2", "c", false)], { "119-hr-2": "a1" })

    const outcome = await setAsideLabels(root, CATEGORY_ID, { write: true })

    expect(outcome).toMatchObject({ otherHashes: [], setAside: 0, dropped: [], changed: ["119-hr-2"] })
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({ "119-hr-2": "c" })
  })

  it("leaves the answers file empty when every answer is old, and labels nothing", async () => {
    const root = await writeSetAsideProject([earlier("119-hr-1", "b", false)], { "119-hr-1": "b" })

    await setAsideLabels(root, CATEGORY_ID, { write: true })

    expect(await loadLabelDraws(runFile(root, "label-draws.jsonl"))).toEqual([])
    expect(await readJsonAt(root, `labels/${CATEGORY_ID}.json`)).toEqual({})
  })

  it("does nothing when every answer is current and the labels match", async () => {
    const root = await writeSetAsideProject([draw("119-hr-2", "c", false)], { "119-hr-2": "c" })
    const before = await readAll(root)

    expect(await setAsideLabels(root, CATEGORY_ID, { write: true })).toEqual({
      current: labelPromptHash(SYSTEM),
      otherHashes: [],
      setAside: 0,
      dropped: [],
      changed: [],
      written: [],
    })
    expect(await readAll(root)).toEqual(before)
  })

  it("refuses while a label batch is pending", async () => {
    const root = await writeSetAsideProject(reworded, rewordedLabels)
    await writeFile(
      runFile(root, "labels-batch.json"),
      JSON.stringify({ batchId: "batch-1", model: MODEL, submittedAt: "2026-12-09T08:00:00.000Z", promptHash: "earlier-hash", requests: [{ id: "label-0", key: "119-hr-1" }] }),
    )

    await expect(setAsideLabels(root, CATEGORY_ID, { write: true })).rejects.toThrow(
      `A label batch is still pending for ${CATEGORY_ID}. Run label ${CATEGORY_ID} to collect it before setting anything aside.`,
    )
  })

  it("lets label submit the acts that lost their label", async () => {
    const root = await writeSetAsideProject(reworded, rewordedLabels)
    const submit = vi.fn<(requests: { id: string; system: string; message: string }[]) => Promise<string>>().mockResolvedValue("batch-2")
    vi.mocked(createBatchLabeler).mockReset().mockReturnValue({ submit, collect: vi.fn() })

    await setAsideLabels(root, CATEGORY_ID, { write: true })

    expect(await labelCategory(root, CATEGORY_ID, MODEL)).toMatchObject({ status: "submitted", count: 2 })
    expect(await readJsonAt(root, `runs/${CATEGORY_ID}/labels-batch.json`)).toMatchObject({
      requests: [
        { id: "label-0", key: "119-hr-1" },
        { id: "label-1", key: "119-hr-7-a3" },
      ],
    })
  })
})

describe("describeSetAside", () => {
  const outcome = { current: "now-hash", otherHashes: [], setAside: 0, dropped: [], changed: [], written: [] }
  const reworded = { ...outcome, otherHashes: ["earlier-hash"], setAside: 2, dropped: ["119-hr-1"] }
  const repaired = { ...outcome, changed: ["119-hr-2"] }
  const written = { written: [`labels/${CATEGORY_ID}.json`, `runs/${CATEGORY_ID}/label-draws.jsonl`] }

  it("says nothing needs setting aside when every answer is current and the labels match", () => {
    expect(describeSetAside(CATEGORY_ID, outcome, true)).toEqual([
      `Every answer in runs/${CATEGORY_ID}/label-draws.jsonl was given under the current label instructions (now-hash), and labels/${CATEGORY_ID}.json matches them. Nothing to set aside.`,
    ])
  })

  it("previews a reword and says to undo the edit if it was not meant", () => {
    expect(describeSetAside(CATEGORY_ID, reworded, false)).toEqual([
      `Label instructions in categories/${CATEGORY_ID}.json now hash to now-hash.`,
      `Would move 2 answers given under other instructions (earlier-hash) to runs/${CATEGORY_ID}/label-draws-superseded.jsonl.`,
      `labels/${CATEGORY_ID}.json: 1 label to drop, 0 labels to change.`,
      `Nothing was written. If you changed the "labels" block on purpose, run label-set-aside ${CATEGORY_ID} write. If not, undo that change instead.`,
    ])
  })

  it("lists every step to label again after a reword", () => {
    expect(describeSetAside(CATEGORY_ID, { ...reworded, written: [`runs/${CATEGORY_ID}/label-draws-superseded.jsonl`, ...written.written] }, true)).toEqual([
      `Label instructions in categories/${CATEGORY_ID}.json now hash to now-hash.`,
      `Moved 2 answers given under other instructions (earlier-hash) to runs/${CATEGORY_ID}/label-draws-superseded.jsonl.`,
      `labels/${CATEGORY_ID}.json: 1 label dropped, 0 labels changed.`,
      `Wrote runs/${CATEGORY_ID}/label-draws-superseded.jsonl, labels/${CATEGORY_ID}.json, runs/${CATEGORY_ID}/label-draws.jsonl. To undo, restore them from git.`,
      "Next:",
      `1. records ${CATEGORY_ID} preview, so the list to label holds the acts that lost their label.`,
      `2. label ${CATEGORY_ID}, to label them through the API. label-backup waits until the API has answered under the new instructions and label-check holds again.`,
      `3. records ${CATEGORY_ID} write before place or place-backup: placements/${CATEGORY_ID}/ still holds records built from the old labels.`,
      `4. Check the classes given by hand in bills/${CATEGORY_ID}.json and research/${CATEGORY_ID}.json against the new instructions.`,
    ])
  })

  it("previews a repair of the labels file without suggesting the instructions changed", () => {
    expect(describeSetAside(CATEGORY_ID, repaired, false)).toEqual([
      `labels/${CATEGORY_ID}.json does not match the answers given under the current label instructions (now-hash).`,
      `labels/${CATEGORY_ID}.json: 0 labels to drop, 1 label to change.`,
      `Nothing was written. Run label-set-aside ${CATEGORY_ID} write to rebuild labels/${CATEGORY_ID}.json from the answers.`,
    ])
  })

  it("lists the steps after a repair without the ones a reword needs", () => {
    expect(describeSetAside(CATEGORY_ID, { ...repaired, ...written }, true)).toEqual([
      `labels/${CATEGORY_ID}.json does not match the answers given under the current label instructions (now-hash).`,
      `labels/${CATEGORY_ID}.json: 0 labels dropped, 1 label changed.`,
      `Wrote labels/${CATEGORY_ID}.json, runs/${CATEGORY_ID}/label-draws.jsonl. To undo, restore them from git.`,
      "Next:",
      `1. records ${CATEGORY_ID} preview, so the list to label holds the acts that lost their label.`,
      `2. label ${CATEGORY_ID}, to label them through the API.`,
      `3. records ${CATEGORY_ID} write before place or place-backup: placements/${CATEGORY_ID}/ still holds records built from the old labels.`,
    ])
  })
})
