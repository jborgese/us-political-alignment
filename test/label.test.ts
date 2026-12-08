import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { LABEL_SYSTEM_PROMPT } from "../src/comparisons.ts"
import { labelCategory } from "../src/label.ts"
import { createBatchLabeler } from "../src/rater.ts"

vi.mock("../src/rater.ts", () => ({ createBatchLabeler: vi.fn() }))

const CATEGORY_ID = "welfare-health"
const MODEL = "test-model"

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
})

const writeDraws = async (root: string, draws: ReturnType<typeof draw>[]): Promise<void> => {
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
  await mkdir(path.join(root, ".cache", "to-label"), { recursive: true })
  await writeFile(path.join(root, ".cache", "to-label", `${CATEGORY_ID}.json`), JSON.stringify(toLabel))
  if (labels) {
    await mkdir(path.join(root, "labels"), { recursive: true })
    await writeFile(path.join(root, "labels", `${CATEGORY_ID}.json`), JSON.stringify(labels))
  }
  return root
}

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
        system: LABEL_SYSTEM_PROMPT,
        message: "<title>\nCare Act 2\n</title>\n\n<text>\nNo summary or text is available.\n</text>",
      },
    ])
    expect(await readJsonAt(root, `runs/${CATEGORY_ID}/labels-batch.json`)).toMatchObject({
      batchId: "batch-1",
      model: MODEL,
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
      {
        key: "119-hr-7-a3",
        reach: "a2",
        deliberated: true,
        reason: "Restores benefits for all recipients.",
        model: MODEL,
        batchId: "batch-1",
        drawnAt: expect.any(String),
      },
    ])
    await expect(readFile(path.join(root, `runs/${CATEGORY_ID}/labels-batch.json`))).rejects.toThrow()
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

  it("asks for records to run first when there is no list of acts to label", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "label-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow("Run records first.")
  })
})
