import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

import { isSettled, labelOf, loadPlannedCategories, unsettledKeys, type LabelDraw } from "../src/files.ts"

const writeTemp = async (content: unknown): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "alignment-files-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, "categories.json")
  await writeFile(file, JSON.stringify(content))
  return file
}

describe("loadPlannedCategories", () => {
  it("reads the planned categories in order", async () => {
    const file = await writeTemp([
      { id: "welfare-health", label: "Welfare and health", published: true },
      { id: "economics", label: "Economics", published: false },
    ])

    expect((await loadPlannedCategories(file)).map(({ id }) => id)).toEqual(["welfare-health", "economics"])
  })

  it("rejects an id that could not be a folder name of its own", async () => {
    const file = await writeTemp([{ id: "../outside", label: "Outside", published: false }])

    await expect(loadPlannedCategories(file)).rejects.toThrow("is not valid")
  })
})

describe("label draws", () => {
  const draw = (reach: LabelDraw["reach"], deliberated = true, key = "119-hr-1"): LabelDraw => ({
    key,
    reach,
    deliberated,
    reason: "A reason.",
    model: "test-model",
    batchId: "batch-1",
    drawnAt: "2026-12-07T21:25:44.973667+00:00",
  })

  it("settles a single draw only when the labeler answered without deliberating", () => {
    expect([isSettled([draw("c", false)]), isSettled([draw("c")])]).toEqual([true, false])
  })

  it("settles once one class has two draws, and labels the act with that class", () => {
    expect([isSettled([draw("b"), draw("a2")]), isSettled([draw("b"), draw("a2"), draw("a2", false)])]).toEqual([false, true])
    expect(labelOf([draw("b"), draw("a2"), draw("a2", false)])).toBe("a2")
  })

  it("keeps the first draw as the label until a class has two draws", () => {
    expect(labelOf([draw("b"), draw("a2"), draw("c")])).toBe("b")
  })

  it("lists the acts whose draws are not settled", () => {
    expect(unsettledKeys([draw("c", false, "119-hr-1"), draw("b", true, "119-hr-2"), draw("a2", true, "119-hr-3"), draw("a2", true, "119-hr-3")])).toEqual([
      "119-hr-2",
    ])
  })
})
