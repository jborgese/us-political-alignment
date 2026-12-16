import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it, onTestFinished } from "vitest"

import { buildLabelSystemPrompt, labelPromptHash } from "../src/comparisons.ts"
import {
  hasIdentity,
  isSettled,
  labelOf,
  labelWordingProblems,
  loadCategory,
  loadLabelDraws,
  loadLabels,
  loadPlannedCategories,
  loadRatingSet,
  refuseOtherLabelWording,
  unsettledKeys,
  type LabelDraw,
} from "../src/files.ts"
import { categoryFile, cliIdentity, cliUsage, TEST_LABELS } from "./fixtures.ts"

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
    promptHash: "a1b2c3d4e5f60718",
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

describe("labelWordingProblems", () => {
  const answer = (key: string, reach: LabelDraw["reach"], promptHash = "now-hash"): LabelDraw => ({
    key,
    reach,
    deliberated: false,
    reason: "A reason.",
    model: "test-model",
    batchId: "batch-1",
    drawnAt: "2026-12-07T21:25:44.973667+00:00",
    promptHash,
  })

  it("lists the answers given under other instructions", () => {
    const earlier = [answer("119-hr-1", "b", "earlier-hash"), answer("119-hr-2", "c", "older-hash")]

    expect(labelWordingProblems([...earlier, answer("119-hr-3", "c")], { "119-hr-3": "c" }, "now-hash")).toEqual({ otherWording: earlier, disagreeing: [] })
  })

  it("finds a label with no current answer behind it", () => {
    expect(labelWordingProblems([], { "119-hr-2": "b", "119-hr-1": "c" }, "now-hash")).toEqual({ otherWording: [], disagreeing: ["119-hr-1", "119-hr-2"] })
  })

  it("finds a label other than the one its current answers settle to", () => {
    expect(labelWordingProblems([answer("119-hr-1", "c")], { "119-hr-1": "a1" }, "now-hash").disagreeing).toEqual(["119-hr-1"])
  })

  it("accepts an answer whose act has no label yet", () => {
    expect(labelWordingProblems([answer("119-hr-1", "c")], {}, "now-hash")).toEqual({ otherWording: [], disagreeing: [] })
  })

  it("finds nothing when the answers and labels match", () => {
    expect(labelWordingProblems([answer("119-hr-1", "c"), answer("119-hr-2", "a2")], { "119-hr-1": "c", "119-hr-2": "a2" }, "now-hash")).toEqual({
      otherWording: [],
      disagreeing: [],
    })
  })

  it("finds welfare-health's saved answers and labels in step with its instructions", async () => {
    const [category, draws, labels] = await Promise.all([
      loadCategory(path.join("categories", "welfare-health.json")),
      loadLabelDraws(path.join("runs", "welfare-health", "label-draws.jsonl")),
      loadLabels(path.join("labels", "welfare-health.json")),
    ])

    expect(labelWordingProblems(draws, labels, labelPromptHash(buildLabelSystemPrompt("welfare-health", category)))).toEqual({
      otherWording: [],
      disagreeing: [],
    })
  })
})

describe("refuseOtherLabelWording", () => {
  const earlier: LabelDraw = {
    key: "119-hr-1",
    reach: "b",
    deliberated: false,
    reason: "A reason.",
    model: "test-model",
    batchId: "batch-1",
    drawnAt: "2026-12-07T21:25:44.973667+00:00",
    promptHash: "earlier-hash",
  }

  it("names how many answers, both hashes and the command that sets them aside", () => {
    expect(() => refuseOtherLabelWording("welfare-health", [earlier, { ...earlier, key: "119-hr-2" }], { "119-hr-1": "b" }, "now-hash")).toThrow(
      'runs/welfare-health/label-draws.jsonl holds 2 answers given under other label instructions (earlier-hash) than categories/welfare-health.json gives now (now-hash). labels/welfare-health.json disagrees with the answers given under the current instructions on 1 act, such as 119-hr-1. Run label-set-aside welfare-health preview to see what setting them aside changes. If you did not mean to change the "labels" block, undo that change instead.',
    )
  })

  it("does not suggest undoing an edit when only the labels file is out of step", () => {
    expect(() => refuseOtherLabelWording("welfare-health", [{ ...earlier, promptHash: "now-hash" }], { "119-hr-1": "c" }, "now-hash")).toThrow(
      new Error(
        "labels/welfare-health.json disagrees with the answers given under the current instructions on 1 act, such as 119-hr-1. Run label-set-aside welfare-health preview to see how rebuilding it from those answers changes it.",
      ),
    )
  })

  it("passes when nothing is out of step", () => {
    expect(() => refuseOtherLabelWording("welfare-health", [{ ...earlier, promptHash: "now-hash" }], { "119-hr-1": "b" }, "now-hash")).not.toThrow()
  })
})

describe("label-draws.jsonl", () => {
  const apiAnswer = { key: "119-hr-1", reach: "a2", deliberated: true, reason: "A reason.", model: "test-model", batchId: "batch-1", drawnAt: "2026-12-07T21:25:44.973667+00:00", promptHash: "a1b2c3d4e5f60718" }
  const claudeCodeAnswer = { key: "119-hr-1", reach: "a2", deliberated: false, reason: "A reason.", model: "test-model", via: "claude-code", drawnAt: "2026-12-09T08:00:00.000Z", inputTokens: 3300, promptHash: "a1b2c3d4e5f60718" }
  const writeLines = async (lines: unknown[]): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "alignment-files-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const file = path.join(dir, "label-draws.jsonl")
    await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""))
    return file
  }

  it("holds answers from the API and from Claude Code", async () => {
    expect(await loadLabelDraws(await writeLines([apiAnswer, claudeCodeAnswer]))).toEqual([apiAnswer, claudeCodeAnswer])
  })

  it("refuses an answer with no promptHash", async () => {
    const { promptHash: _promptHash, ...untagged } = apiAnswer
    await expect(loadLabelDraws(await writeLines([untagged]))).rejects.toThrow("is not valid")
  })

  it("refuses an answer that claims to come from both", async () => {
    await expect(loadLabelDraws(await writeLines([{ ...apiAnswer, via: "claude-code", inputTokens: 3300 }]))).rejects.toThrow("is not valid")
  })

  it("still reads the repo's own answers, the ones set aside included", async () => {
    const [kept, setAside] = await Promise.all(
      ["label-draws.jsonl", "label-draws-superseded.jsonl"].map((file) => loadLabelDraws(path.join("runs", "welfare-health", file))),
    )
    expect([kept.length > 1000, setAside.length > 1000]).toEqual([true, true])
  })
})

describe("loadRatingSet", () => {
  const writeJson = async (file: string, content: unknown): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content))
  }

  const projectWith = async (comparisonLines: unknown[]): Promise<string> => {
    const root = await mkdtemp(path.join(tmpdir(), "alignment-files-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const evidence = { slot: "acts", tier: "official_act", text: "Voted for it." }
    await writeJson(path.join(root, "categories", "c.json"), {
      title: "C",
      question: "Which?",
      highPole: "High",
      lowPole: "Low",
      slots: [{ id: "acts", heading: "Acts" }],
      anchors: [
        { id: "anchor-high", items: [evidence] },
        { id: "anchor-low", items: [evidence] },
      ],
    })
    await writeJson(path.join(root, "events", "c.json"), { legislatures: [] })
    await writeJson(path.join(root, "key.json"), { revealingTerms: [], subjects: [] })
    await mkdir(path.join(root, "packets", "c"), { recursive: true })
    await writeJson(
      path.join(root, "runs", "c", "comparisons.jsonl"),
      comparisonLines.map((line) => `${JSON.stringify(line)}\n`).join(""),
    )
    return root
  }

  const today = {
    first: "anchor-high",
    second: "anchor-low",
    winner: "anchor-high",
    reason: "More.",
    model: "model-a",
    ratedAt: "2026-12-01T00:00:00.000Z",
  }

  it("loads comparison lines with a fingerprint, and older lines without one as before", async () => {
    const root = await projectWith([today, { ...today, first: "anchor-low", second: "anchor-high", via: "claude-code", ...cliUsage }])

    const { comparisons } = await loadRatingSet(root, "c")

    expect(comparisons).toHaveLength(2)
    expect(comparisons[0]).toEqual(today)
    expect(comparisons[1]).toMatchObject({ via: "claude-code", ...cliUsage })
  })
})

describe("hasIdentity", () => {
  it("is true only when both the version and the folder id match", () => {
    expect(hasIdentity(cliUsage, cliIdentity)).toBe(true)
    expect(hasIdentity({ ...cliUsage, claudeCodeVersion: "2.1.342" }, cliIdentity)).toBe(false)
    expect(hasIdentity({ ...cliUsage, configFolder: "folder-2" }, cliIdentity)).toBe(false)
    expect(hasIdentity({}, cliIdentity)).toBe(false)
  })
})

describe("loadCategory", () => {
  it("loads a category's label classes", async () => {
    expect((await loadCategory(await writeTemp(categoryFile(TEST_LABELS)))).labels).toEqual(TEST_LABELS)
  })

  it("refuses a labels block that leaves out a class", async () => {
    const file = await writeTemp({ ...categoryFile(), labels: { ...TEST_LABELS, classes: { a1: "widest", a2: "wide", b: "broad" } } })
    await expect(loadCategory(file)).rejects.toThrow("labels.classes.c")
  })

  it("refuses a class name outside a1, a2, b and c", async () => {
    const file = await writeTemp({ ...categoryFile(), labels: { ...TEST_LABELS, classes: { ...TEST_LABELS.classes, A1: "widest" } } })
    await expect(loadCategory(file)).rejects.toThrow('"A1"')
  })
})
