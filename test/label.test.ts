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

  it("collects the labels into the labels file in key order and says how many remain", async () => {
    const root = await writeProject({ "119-hr-1": "b" })
    await labelCategory(root, CATEGORY_ID, MODEL)
    collect.mockResolvedValue({
      ended: true,
      labeled: [{ id: "label-1", label: { reach: "a2", reason: "Restores benefits for all recipients." } }],
      failed: ["label-0"],
    })

    const outcome = await labelCategory(root, CATEGORY_ID, MODEL)

    expect(outcome).toEqual({ status: "collected", labeled: 1, failed: 1, remaining: 1 })
    expect(await readFile(path.join(root, "labels", `${CATEGORY_ID}.json`), "utf8")).toBe(
      `${JSON.stringify({ "119-hr-1": "b", "119-hr-7-a3": "a2" }, null, 2)}\n`,
    )
    await expect(readFile(path.join(root, `runs/${CATEGORY_ID}/labels-batch.json`))).rejects.toThrow()
  })

  it("asks for records to run first when there is no list of acts to label", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "label-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    await expect(labelCategory(root, CATEGORY_ID, MODEL)).rejects.toThrow("Run records first.")
  })
})
