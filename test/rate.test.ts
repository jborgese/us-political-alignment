import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { admitPlacing, admitRating, admitStability, placeRecords, rateCategory, rateStability, type Backup } from "../src/rate.ts"
import { createBatchRater, type BatchProgress, type CliRater, type RatingRequest } from "../src/rater.ts"
import { clearBackup, type BackupClearance } from "../src/raterCheck.ts"
import { cliIdentity, cliUsage } from "./fixtures.ts"

vi.mock("../src/rater.ts", () => ({ createBatchRater: vi.fn() }))
vi.mock("../src/raterCheck.ts", () => ({ clearBackup: vi.fn() }))

const CATEGORY_ID = "test-category"

const source = "https://example.org/record"

const category = {
  title: "Test category",
  question: "Which record shows more support for public coverage?",
  highPole: "More support",
  lowPole: "Less support",
  slots: [{ id: "acts", heading: "Recorded acts" }],
  anchors: [
    { id: "anchor-high", items: [{ slot: "acts", tier: "official_act", text: "Voted to expand public coverage." }] },
    { id: "anchor-low", items: [{ slot: "acts", tier: "official_act", text: "Voted to cut public coverage." }] },
  ],
}

const budgetEvent = {
  id: "event-one",
  slot: "acts",
  text: "a budget that cut public coverage by 5 percent",
  sources: [source],
}

const key = {
  revealingTerms: ["Medicare"],
  subjects: ["s01", "s02", "s03"].map((id) => ({
    id,
    name: `Subject ${id}`,
    kind: "member",
    group: "Sample Caucus",
    legislature: "sample-house",
    aliases: [],
  })),
}

const eventsFile = (root: string): string => path.join(root, "events", `${CATEGORY_ID}.json`)
const packetFile = (root: string, id: string): string => path.join(root, "packets", CATEGORY_ID, `${id}.json`)

const writeEvents = (root: string, events: (typeof budgetEvent)[]): Promise<void> =>
  writeFile(eventsFile(root), JSON.stringify({ legislatures: [{ id: "sample-house", events }] }))

const writeProject = async (packets: Record<string, string[]>): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "alignment-rater-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const packetDir = path.dirname(packetFile(root, "s01"))
  await mkdir(path.join(root, "categories"))
  await mkdir(path.join(root, "events"))
  await mkdir(packetDir, { recursive: true })
  await writeFile(path.join(root, "categories", `${CATEGORY_ID}.json`), JSON.stringify(category))
  await writeEvents(root, [])
  await writeFile(path.join(root, "key.json"), JSON.stringify(key))
  await Promise.all(
    Object.entries(packets).map(([id, texts]) =>
      writeFile(
        packetFile(root, id),
        JSON.stringify({
          items: texts.map((text) => ({ slot: "acts", tier: "official_act", text, sources: [source] })),
        }),
      ),
    ),
  )
  return root
}

const writeRewording = async (
  root: string,
  records: Record<string, string[]>,
  events: Record<string, string> = {},
): Promise<void> => {
  const dir = path.join(root, "rewordings", CATEGORY_ID)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "a.json"), JSON.stringify({ events: { "sample-house": events }, records }))
}

const writePlacement = async (root: string, id: string, texts: string[]): Promise<void> => {
  const dir = path.join(root, "placements", CATEGORY_ID)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, `${id}.json`),
    JSON.stringify({ items: texts.map((text) => ({ slot: "acts", tier: "official_act", text, sources: [source] })) }),
  )
}

const savedRows = async (root: string, file: string): Promise<{ first: string; second: string; winner: string; via?: string; model?: string }[]> => {
  const text = await readFile(path.join(root, "runs", CATEGORY_ID, file), "utf8").catch(() => "")
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
}

const submit = vi.fn(async (_requests: RatingRequest[]) => "batch-1")
const collect = vi.fn(async (_batchId: string): Promise<BatchProgress> => ({ ended: false, processing: 0 }))

const lastSubmitted = (): RatingRequest[] => submit.mock.calls.at(-1)?.[0] ?? []

const answersFor = (requests: RatingRequest[]): Extract<BatchProgress, { ended: true }> => ({
  ended: true,
  rated: requests.map(({ id }) => ({ id, verdict: { choice: "A", reason: "The first record did more." } })),
  failed: [],
})

const TEXTS_FROM_STRONGEST = [
  "Cast a vote for keeping coverage level.",
  "Voted to expand public coverage.",
  "Voted to widen coverage.",
  "Voted to hold coverage flat.",
  "Voted to cut public coverage.",
]

const strengthOf = (recordText: string): number =>
  TEXTS_FROM_STRONGEST.findIndex((known) => recordText.includes(known))

const rankedAnswers = (requests: RatingRequest[]): Extract<BatchProgress, { ended: true }> => ({
  ended: true,
  rated: requests.map(({ id, message }) => {
    const [recordA, recordB] = message.split("<record_b>")
    const choice = strengthOf(recordA) < strengthOf(recordB) ? "A" : "B"
    return { id, verdict: { choice, reason: "The chosen record did more." } }
  }),
  failed: [],
})

const sentText = (): string =>
  lastSubmitted()
    .map((request) => `${request.system}\n${request.message}`)
    .join("\n")

const rate = (root: string, limit?: number) => rateCategory(root, CATEGORY_ID, "model-a", limit)

const rateFully = async (root: string) => {
  await rate(root)
  return rate(root)
}

const rateRewordings = (root: string, limit?: number) => rateStability(root, CATEGORY_ID, "model-a", limit)

const place = (root: string, limit?: number) => placeRecords(root, CATEGORY_ID, "model-a", limit)

beforeEach(() => {
  vi.clearAllMocks()
  collect.mockImplementation(async () => answersFor(lastSubmitted()))
  vi.mocked(createBatchRater).mockReturnValue({ submit, collect })
})

describe("rateCategory", () => {
  it("submits every unrated pair, then saves each answer once the batch has ended", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })

    const submitted = await rate(root)
    const savedBeforeCollecting = await savedRows(root, "comparisons.jsonl")
    const collected = await rate(root)

    expect(submitted).toEqual({ status: "submitted", batchId: "batch-1", count: 6, remaining: 0 })
    expect(savedBeforeCollecting).toEqual([])
    expect(collected).toEqual({ status: "collected", rated: 6, failed: 0, remaining: 0 })
    const saved = await savedRows(root, "comparisons.jsonl")
    expect(saved).toHaveLength(6)
    expect(saved.every((row) => row.winner === row.first)).toBe(true)
  })

  it("sends the rater evidence text without ids or sources", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })

    await rate(root)

    expect(sentText()).toContain("Voted to hold coverage flat.")
    expect(sentText()).not.toContain("s01")
    expect(sentText()).not.toContain("anchor-high")
    expect(sentText()).not.toContain("example.org")
    expect(lastSubmitted().map((request) => request.id).join(" ")).not.toContain("s01")
  })

  it("waits while the batch is still running", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rate(root)
    collect.mockResolvedValueOnce({ ended: false, processing: 4 })

    const waiting = await rate(root)

    expect(waiting).toEqual({ status: "waiting", batchId: "batch-1", total: 6, submittedAt: expect.any(String) })
    expect(await savedRows(root, "comparisons.jsonl")).toEqual([])
    expect(await rate(root)).toMatchObject({ status: "collected", rated: 6 })
  })

  it("submits a failed comparison again on the next run", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rate(root)
    const [failed, ...answered] = lastSubmitted()
    collect.mockResolvedValueOnce({ ...answersFor(answered), failed: [failed.id] })

    const collected = await rate(root)
    const resubmitted = await rate(root)

    expect(collected).toEqual({ status: "collected", rated: 5, failed: 1, remaining: 1 })
    expect(resubmitted).toMatchObject({ status: "submitted", count: 1, remaining: 0 })
  })

  it("submits no more comparisons than the limit", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })

    expect(await rate(root, 2)).toMatchObject({ status: "submitted", count: 2, remaining: 4 })
  })

  it("has nothing to submit once every pair is rated", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rateFully(root)

    expect(await rate(root)).toEqual({ status: "complete" })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it("rates again only the pairs that touch a changed record", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rateFully(root)
    await writeFile(
      packetFile(root, "s01"),
      JSON.stringify({ items: [{ slot: "acts", tier: "official_act", text: "Voted to expand coverage.", sources: [source] }] }),
    )

    const resubmitted = await rate(root)

    expect(resubmitted).toMatchObject({ status: "submitted", count: 4, remaining: 0 })
    expect(await savedRows(root, "superseded.jsonl")).toHaveLength(4)
    expect(await savedRows(root, "comparisons.jsonl")).toHaveLength(2)
  })

  it("refuses to rate when a packet names a revealing term", async () => {
    const root = await writeProject({ s01: ["Voted to expand Medicare."] })

    await expect(rate(root)).rejects.toThrow('s01 mentions "Medicare"')
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  it("leaves packets with no evidence out", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."], s02: [] })

    expect(await rate(root)).toMatchObject({ status: "submitted", count: 6 })
  })

  it("refuses to mix two models in one run", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rateFully(root)

    await expect(rateCategory(root, CATEGORY_ID, "model-b")).rejects.toThrow("already holds ratings from model-a")
  })

  it("rejects a packet item that has no source", async () => {
    const root = await writeProject({})
    await writeFile(
      packetFile(root, "s01"),
      JSON.stringify({ items: [{ slot: "acts", tier: "official_act", text: "Voted to hold coverage flat." }] }),
    )

    await expect(rate(root)).rejects.toThrow("s01.json is not valid")
  })

  it("sends a stance joined to the shared wording of its event", async () => {
    const root = await writeProject({})
    await writeEvents(root, [budgetEvent])
    await writeFile(packetFile(root, "s01"), JSON.stringify({ items: [{ event: "event-one", stance: "Voted against" }] }))

    await rate(root)

    expect(sentText()).toContain("- [Official act] Voted against a budget that cut public coverage by 5 percent.")
    expect(sentText()).not.toContain("event-one")
  })

  it("rejects a stance on an event its legislature does not have", async () => {
    const root = await writeProject({})
    await writeFile(packetFile(root, "s01"), JSON.stringify({ items: [{ event: "event-one", stance: "Voted against" }] }))

    await expect(rate(root)).rejects.toThrow('takes a stance on "event-one"')
  })
})

describe("rateStability", () => {
  it("rates a rewording once against every other record and keeps the answers apart from the category's own", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."], s02: ["Voted to widen coverage."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    await rateFully(root)

    const submitted = await rateRewordings(root)
    const collected = await rateRewordings(root)

    expect(submitted).toMatchObject({ status: "submitted", count: 3, remaining: 0 })
    expect(collected).toEqual({ status: "collected", rated: 3, failed: 0, remaining: 0 })
    const saved = await savedRows(root, "stability.jsonl")
    expect(saved.every((row) => [row.first, row.second].includes("s01.a"))).toBe(true)
    expect(saved.some((row) => [row.first, row.second].includes("s01"))).toBe(false)
    expect(await savedRows(root, "comparisons.jsonl")).toHaveLength(12)
    expect(await rateRewordings(root)).toEqual({ status: "complete" })
  })

  it("rates the other order too, in a later batch, for a version that moves more than 6 points", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."], s02: ["Voted to widen coverage."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    collect.mockImplementation(async () => rankedAnswers(lastSubmitted()))
    await rateFully(root)

    await rateRewordings(root)
    const firstOrders = await rateRewordings(root)
    const secondOrders = await rateRewordings(root)

    expect(firstOrders).toEqual({ status: "collected", rated: 3, failed: 0, remaining: 3 })
    expect(secondOrders).toMatchObject({ status: "submitted", count: 3, remaining: 0 })
  })

  it("sends the reworded text, never the original it replaces, and no ids", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    await rateFully(root)

    await rateRewordings(root)

    expect(sentText()).toContain("- [Official act] Cast a vote for keeping coverage level.")
    expect(sentText()).not.toContain("Voted to hold coverage flat.")
    expect(sentText()).not.toContain("s01")
  })

  it("joins a reworded stance to the reworded wording of its event", async () => {
    const root = await writeProject({})
    await writeEvents(root, [budgetEvent])
    await writeFile(packetFile(root, "s01"), JSON.stringify({ items: [{ event: "event-one", stance: "Voted against" }] }))
    await writeRewording(root, { s01: ["Cast a vote against"] }, { "event-one": "a budget lowering public coverage by 5 percent" })
    await rateFully(root)

    await rateRewordings(root)

    expect(sentText()).toContain("- [Official act] Cast a vote against a budget lowering public coverage by 5 percent.")
  })

  it("reports the size of a reworded batch that is still running", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    await rateFully(root)
    await rateRewordings(root)
    collect.mockResolvedValueOnce({ ended: false, processing: 3 })

    const waiting = await rateRewordings(root)

    expect(waiting).toEqual({ status: "waiting", batchId: "batch-1", total: 2, submittedAt: expect.any(String) })
    expect(await savedRows(root, "stability.jsonl")).toEqual([])
  })

  it("refuses to rate rewordings before the category itself is rated", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })

    await expect(rateRewordings(root)).rejects.toThrow("6 comparisons remain. Run rate first.")
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  it("refuses to rate rewordings with a different model from the category", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    await rateFully(root)

    await expect(rateStability(root, CATEGORY_ID, "model-b")).rejects.toThrow("already holds ratings from model-a")
  })

  it("refuses to rate anything when a rewording names a revealing term", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping Medicare level."] })

    await expect(rate(root)).rejects.toThrow('s01.a mentions "Medicare"')
    await expect(rateRewordings(root)).rejects.toThrow('s01.a mentions "Medicare"')
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  it("rejects a rewording that does not give one text for each item of its record", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level.", "Said so."] })

    await expect(rateRewordings(root)).rejects.toThrow("gives 2 texts for s01, which has 1 items")
  })

  it("rejects a rewording of a stance when the event has no reworded wording", async () => {
    const root = await writeProject({})
    await writeEvents(root, [budgetEvent])
    await writeFile(packetFile(root, "s01"), JSON.stringify({ items: [{ event: "event-one", stance: "Voted against" }] }))
    await writeRewording(root, { s01: ["Cast a vote against"] })

    await expect(rateRewordings(root)).rejects.toThrow('has no wording for the event "event-one"')
  })

  it("rejects a rewording of a record that has no packet", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s09: ["Cast a vote for keeping coverage level."] })

    await expect(rateRewordings(root)).rejects.toThrow("rewords s09, which has no packet")
  })
})

describe("placeRecords", () => {
  const WIDENING = [
    "Voted to widen coverage.",
    "Voted to widen coverage for farm workers.",
    "Voted to widen coverage for students.",
  ]

  const ratedProject = async (): Promise<string> => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."], s02: WIDENING })
    await writePlacement(root, "s03", ["Cast a vote for keeping coverage level."])
    collect.mockImplementation(async () => rankedAnswers(lastSubmitted()))
    await rateFully(root)
    return root
  }

  const savedPanel = async (root: string): Promise<string[]> =>
    JSON.parse(await readFile(path.join(root, "runs", CATEGORY_ID, "panel.json"), "utf8")).ids

  it("saves a panel of the records not held back and compares the placed record with each, cut to its length, in both orders", async () => {
    const root = await ratedProject()

    const submitted = await place(root)
    const collected = await place(root)

    expect(await savedPanel(root)).toEqual(["anchor-high", "s02", "anchor-low"])
    expect(submitted).toMatchObject({ status: "submitted", count: 6, remaining: 0 })
    expect(collected).toEqual({ status: "collected", rated: 6, failed: 0, remaining: 0 })
    const saved = await savedRows(root, "placements.jsonl")
    expect(saved.map(({ first, second }) => `${first}|${second}`).toSorted()).toEqual([
      "anchor-high|s03",
      "anchor-low|s03",
      "s02~1|s03",
      "s03|anchor-high",
      "s03|anchor-low",
      "s03|s02~1",
    ])
    expect(await savedRows(root, "comparisons.jsonl")).toHaveLength(12)
    expect(await place(root)).toEqual({ status: "complete" })
  })

  it("keeps the saved panel rather than choosing again", async () => {
    const root = await ratedProject()
    await writeFile(
      path.join(root, "runs", CATEGORY_ID, "panel.json"),
      JSON.stringify({ chosenAt: "2026-11-26T00:00:00.000Z", ids: ["anchor-high", "s01"] }),
    )

    expect(await place(root)).toMatchObject({ status: "submitted", count: 4 })
    expect(await savedPanel(root)).toEqual(["anchor-high", "s01"])
  })

  it("sends the placed record's evidence without its id", async () => {
    const root = await ratedProject()

    await place(root)

    expect(sentText()).toContain("- [Official act] Cast a vote for keeping coverage level.")
    expect(sentText()).not.toContain("s03")
    expect(sentText()).not.toContain("s02~1")
  })

  it("refuses to place records before the category itself is rated", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writePlacement(root, "s03", ["Cast a vote for keeping coverage level."])

    await expect(place(root)).rejects.toThrow("before placing records on it: 6 comparisons remain. Run rate first.")
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  it("refuses to place records with a different model from the category", async () => {
    const root = await ratedProject()

    await expect(placeRecords(root, CATEGORY_ID, "model-b")).rejects.toThrow("already holds ratings from model-a")
  })

  it("refuses to place records on a scale whose anchors came out of order", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writePlacement(root, "s03", ["Cast a vote for keeping coverage level."])
    await rateFully(root)
    vi.clearAllMocks()

    await expect(place(root)).rejects.toThrow("anchors of test-category came out of order")
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  it("refuses when there is nothing to place", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rateFully(root)

    await expect(place(root)).rejects.toThrow("placements/test-category holds no records with evidence to place.")
  })

  it("refuses to rate anything when a placed record names a revealing term", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writePlacement(root, "s03", ["Cast a vote for keeping Medicare level."])

    await expect(rate(root)).rejects.toThrow('s03 mentions "Medicare"')
    await expect(place(root)).rejects.toThrow('s03 mentions "Medicare"')
    expect(createBatchRater).not.toHaveBeenCalled()
  })

  describe("with Claude Code as the rater", () => {
    const rankingRater = (inputTokens = cliUsage.inputTokens): CliRater => ({
      rate: vi.fn(async ({ message }) => {
        const [recordA, recordB] = message.split("<record_b>")
        return {
          verdict: { choice: strengthOf(recordA) < strengthOf(recordB) ? ("A" as const) : ("B" as const), reason: "The chosen record did more." },
          usage: { ...cliUsage, inputTokens },
        }
      }),
      identity: vi.fn(async () => cliIdentity),
    })

    const placingBackup = (root: string, rater = rankingRater()): Backup => ({ rater, onRated: vi.fn(), admit: admitPlacing(root, CATEGORY_ID, rater) })

    const clearance = (contextLimit: number): BackupClearance => ({ core: { ids: [], scores: {}, closePairs: [] }, contextLimit })

    it("saves each answer as it arrives, marked as Claude Code's, and stops at the limit", async () => {
      const root = await ratedProject()
      vi.mocked(clearBackup).mockResolvedValue(clearance(cliUsage.inputTokens))
      const backup = placingBackup(root)
      const batchesBefore = submit.mock.calls.length

      const first = await placeRecords(root, CATEGORY_ID, "model-a", 4, backup)
      const rest = await placeRecords(root, CATEGORY_ID, "model-a", undefined, backup)

      expect(first).toEqual({ status: "rated", rated: 4, remaining: 2, waiting: 0 })
      expect(rest).toEqual({ status: "rated", rated: 2, remaining: 0, waiting: 0 })
      expect(await placeRecords(root, CATEGORY_ID, "model-a", undefined, backup)).toEqual({ status: "complete" })
      const saved = await savedRows(root, "placements.jsonl")
      expect(saved).toHaveLength(6)
      expect(saved.every((row) => row.via === "claude-code" && row.model === "model-a")).toBe(true)
      expect(saved.filter((row) => [row.first, row.second].includes("anchor-high")).map((row) => row.winner)).toEqual(["s03", "s03"])
      expect(vi.mocked(backup.onRated).mock.calls.map(([, done, total]) => `${done}/${total}`)).toEqual(["1/4", "2/4", "3/4", "4/4", "1/2", "2/2"])
      expect(vi.mocked(backup.rater.rate).mock.calls.map(([{ message }]) => message).join("\n")).not.toContain("s03")
      expect(submit.mock.calls.length).toBe(batchesBefore)
    })

    it("saves the fingerprint and token counts with each answer", async () => {
      const root = await ratedProject()
      vi.mocked(clearBackup).mockResolvedValue(clearance(cliUsage.inputTokens))

      await placeRecords(root, CATEGORY_ID, "model-a", undefined, placingBackup(root))

      const saved = await savedRows(root, "placements.jsonl")
      expect(saved).toHaveLength(6)
      saved.forEach((row) => expect(row).toMatchObject({ via: "claude-code", ...cliUsage }))
    })

    it("refuses before asking anything when the gate refuses, gating on the category's own set", async () => {
      const root = await ratedProject()
      const refusal = "Claude Code 2.1.341 has not passed the close-pair check on test-category in this config folder. Run rater-check test-category close first."
      vi.mocked(clearBackup).mockRejectedValue(new Error(refusal))
      const backup = placingBackup(root)

      await expect(placeRecords(root, CATEGORY_ID, "model-a", undefined, backup)).rejects.toThrow(refusal)
      expect(backup.rater.rate).not.toHaveBeenCalled()
      expect(clearBackup).toHaveBeenCalledWith(root, CATEGORY_ID, expect.objectContaining({ comparisons: await savedRows(root, "comparisons.jsonl") }), cliIdentity)
    })

    it("stops before saving when a call uses more context than the limit", async () => {
      const root = await ratedProject()
      vi.mocked(clearBackup).mockResolvedValue(clearance(10))
      const backup = placingBackup(root, rankingRater(50000))

      await expect(placeRecords(root, CATEGORY_ID, "model-a", undefined, backup)).rejects.toThrow(
        /^Claude Code used \d+ input tokens beyond the request on this call, more than the 10 its close check allows\. Its config folder or built-in context changed\. Nothing was saved for this call\.$/,
      )
      expect(backup.rater.rate).toHaveBeenCalledTimes(1)
      expect(backup.onRated).not.toHaveBeenCalled()
      expect(await savedRows(root, "placements.jsonl")).toEqual([])
    })

    it("stops before saving when Claude Code changes during a run", async () => {
      const root = await ratedProject()
      vi.mocked(clearBackup).mockResolvedValue(clearance(cliUsage.inputTokens))
      const rater = rankingRater()
      const ranked = vi.mocked(rater.rate).getMockImplementation()!
      vi.mocked(rater.rate)
        .mockImplementationOnce(ranked)
        .mockImplementationOnce(async (request) => {
          const answer = await ranked(request)
          return { ...answer, usage: { ...answer.usage, claudeCodeVersion: "2.1.342" } }
        })
      const backup = placingBackup(root, rater)

      await expect(placeRecords(root, CATEGORY_ID, "model-a", undefined, backup)).rejects.toThrow(
        "Claude Code changed from 2.1.341 to 2.1.342 during this run, or its config folder changed. Nothing was saved for this call. Run rater-check test-category close again.",
      )
      expect(await savedRows(root, "placements.jsonl")).toHaveLength(1)
      expect(backup.onRated).toHaveBeenCalledTimes(1)
    })
  })
})

describe("rateCategory with Claude Code as the rater", () => {
  const PACKET_TEXTS = [
    "Voted to hold coverage flat.",
    "Voted to widen coverage.",
    "Cast a vote for keeping coverage level.",
    "Voted to cut public coverage in half.",
  ]

  const clearance = (contextLimit: number): BackupClearance => ({ core: { ids: [], scores: {}, closePairs: [] }, contextLimit })

  const answeringRater = (): CliRater => ({
    rate: vi.fn(async () => ({ verdict: { choice: "A" as const, reason: "The first record did more." }, usage: cliUsage })),
    identity: vi.fn(async () => cliIdentity),
  })

  const ratingBackup = (root: string, rater = answeringRater()): Backup => ({ rater, onRated: vi.fn(), admit: admitRating(root, CATEGORY_ID, rater) })

  const rateBacked = (root: string, backup: Backup, limit?: number) => rateCategory(root, CATEGORY_ID, "model-a", limit, backup)

  const apiRatedProject = async (packetCount: number): Promise<string> => {
    const ids = Array.from({ length: packetCount }, (_, index) => `s${String(index + 1).padStart(2, "0")}`)
    const root = await writeProject(Object.fromEntries(ids.map((id, index) => [id, [PACKET_TEXTS[index] ?? `Voted for amendment number ${index}.`]])))
    await writeFile(
      path.join(root, "key.json"),
      JSON.stringify({ ...key, subjects: ids.map((id) => ({ ...key.subjects[0], id, name: `Subject ${id}` })) }),
    )
    await rateFully(root)
    vi.mocked(clearBackup).mockResolvedValue(clearance(cliUsage.inputTokens))
    return root
  }

  const changePacket = (root: string, id: string, text: string): Promise<void> =>
    writeFile(packetFile(root, id), JSON.stringify({ items: [{ slot: "acts", tier: "official_act", text, sources: [source] }] }))

  it("rates the unrated pairs once the gate clears, saving each as it arrives and resuming after a limit", async () => {
    const root = await apiRatedProject(4)
    await changePacket(root, "s01", "Voted to widen coverage a great deal.")
    const backup = ratingBackup(root)

    const first = await rateBacked(root, backup, 4)
    const rest = await rateBacked(root, backup)

    expect(first).toEqual({ status: "rated", rated: 4, remaining: 6, waiting: 0 })
    expect(rest).toEqual({ status: "rated", rated: 6, remaining: 0, waiting: 0 })
    expect(await rateBacked(root, backup)).toEqual({ status: "complete" })
    const viaBackup = (await savedRows(root, "comparisons.jsonl")).filter((row) => row.via === "claude-code")
    expect(viaBackup).toHaveLength(10)
    expect(viaBackup.every((row) => row.model === "model-a" && [row.first, row.second].includes("s01"))).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it("collects a pending batch before the gate", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await rate(root)
    const backup = ratingBackup(root)

    const outcome = await rateBacked(root, backup)

    expect(outcome).toEqual({ status: "collected", rated: 6, failed: 0, remaining: 0 })
    expect(clearBackup).not.toHaveBeenCalled()
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })

  it("allows a change that leaves the backup exactly a third of the scale", async () => {
    const root = await apiRatedProject(4)
    await changePacket(root, "s01", "Voted to widen coverage a great deal.")

    const outcome = await rateBacked(root, ratingBackup(root))

    expect(outcome).toEqual({ status: "rated", rated: 10, remaining: 0, waiting: 0 })
  })

  it("refuses a change that would leave the backup more than a third, whatever the limit", async () => {
    const root = await apiRatedProject(3)
    await changePacket(root, "s01", "Voted to widen coverage a great deal.")
    const backup = ratingBackup(root)

    await expect(rateBacked(root, backup, 1)).rejects.toThrow(
      "Rating the rest of test-category through Claude Code would leave 8 of 20 comparisons (40%) from the backup, more than a third. It waits for the API.",
    )
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })

  it("counts earlier backup answers toward the third", async () => {
    const root = await apiRatedProject(4)
    const file = path.join(root, "runs", CATEGORY_ID, "comparisons.jsonl")
    const rows = (await readFile(file, "utf8")).split("\n").filter((line) => line !== "")
    const marked = rows.map((line, index) => (index === 0 ? JSON.stringify({ ...JSON.parse(line), via: "claude-code" }) : line))
    await writeFile(file, `${marked.join("\n")}\n`)
    const untouched = JSON.parse(rows[0])
    const changed = ["s01", "s02", "s03", "s04"].find((id) => id !== untouched.first && id !== untouched.second)!
    await changePacket(root, changed, "Voted to widen coverage a great deal.")

    await expect(rateBacked(root, ratingBackup(root))).rejects.toThrow("11 of 30 comparisons (37%)")
  })

  it("refuses a record whose previous version was rated through Claude Code", async () => {
    const root = await apiRatedProject(4)
    await changePacket(root, "s01", "Voted to widen coverage a great deal.")
    await rateBacked(root, ratingBackup(root))
    await changePacket(root, "s01", "Voted to widen coverage a very great deal.")
    const backup = ratingBackup(root)

    await expect(rateBacked(root, backup)).rejects.toThrow("s01 was rated through Claude Code last time, so it waits for the API.")
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })

  it("rates a record changed for the first time after a partner's change went through Claude Code", async () => {
    const root = await apiRatedProject(10)
    await changePacket(root, "s02", "Voted to widen coverage a great deal.")
    await rateBacked(root, ratingBackup(root))
    await changePacket(root, "s01", "Voted to widen coverage a very great deal.")

    expect(await rateBacked(root, ratingBackup(root))).toEqual({ status: "rated", rated: 22, remaining: 0, waiting: 0 })
  })

  it("does not hold a backup run for an unchanged partner whose earlier version was rated through Claude Code", async () => {
    const root = await apiRatedProject(10)
    await changePacket(root, "s02", "Voted to widen coverage a great deal.")
    await rateBacked(root, ratingBackup(root))
    await changePacket(root, "s02", "Voted to widen coverage a very great deal.")
    await rate(root)
    await rate(root)
    await changePacket(root, "s03", "Voted to hold coverage level.")

    expect(await rateBacked(root, ratingBackup(root))).toEqual({ status: "rated", rated: 22, remaining: 0, waiting: 0 })
  })
})

describe("rateStability with Claude Code as the rater", () => {
  const rankingRater = (): CliRater => ({
    rate: vi.fn(async ({ message }) => {
      const [recordA, recordB] = message.split("<record_b>")
      return {
        verdict: { choice: strengthOf(recordA) < strengthOf(recordB) ? ("A" as const) : ("B" as const), reason: "The chosen record did more." },
        usage: cliUsage,
      }
    }),
    identity: vi.fn(async () => cliIdentity),
  })

  const stabilityBackup = (root: string, rater = rankingRater()): Backup => ({ rater, onRated: vi.fn(), admit: admitStability(root, CATEGORY_ID, rater) })

  const clearing = (ids: string[]): BackupClearance => ({ core: { ids, scores: {}, closePairs: [] }, contextLimit: cliUsage.inputTokens })

  const withoutS01 = ["anchor-high", "anchor-low", "s02"]

  const rewordedProject = async (): Promise<string> => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."], s02: ["Voted to widen coverage."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."], s02: ["Voted to widen coverage broadly."] })
    collect.mockImplementation(async () => rankedAnswers(lastSubmitted()))
    await rateFully(root)
    return root
  }

  const backed = (root: string, backup: Backup, limit?: number) => rateStability(root, CATEGORY_ID, "model-a", limit, backup)

  it("rates only matchups with a record outside the API core, and says how many wait for the API", async () => {
    const root = await rewordedProject()
    vi.mocked(clearBackup).mockResolvedValue(clearing(withoutS01))

    const outcome = await backed(root, stabilityBackup(root))

    expect(outcome).toEqual({ status: "rated", rated: 4, remaining: 0, waiting: 2 })
    const saved = await savedRows(root, "stability.jsonl")
    expect(saved.every((row) => row.via === "claude-code")).toBe(true)
    expect(saved.filter((row) => [row.first, row.second].includes("s01.a"))).toHaveLength(3)
    expect(saved.filter((row) => [row.first, row.second].includes("s02.a")).map((row) => [row.first, row.second].includes("s01"))).toEqual([true])
  })

  it("rates the second orders against records inside the core for a version with a Claude Code answer", async () => {
    const root = await writeProject({ s01: ["Voted to widen coverage."], s02: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s02: ["Cast a vote for keeping coverage level."] })
    collect.mockImplementation(async () => rankedAnswers(lastSubmitted()))
    await rateFully(root)
    collect.mockImplementation(async () => {
      const answers = rankedAnswers(lastSubmitted())
      return { ...answers, rated: answers.rated.filter((_, index) => !lastSubmitted()[index].message.includes("Voted to widen coverage.")) }
    })
    await rateRewordings(root)
    await rateRewordings(root)
    vi.mocked(clearBackup).mockResolvedValue(clearing(["anchor-high", "anchor-low", "s02"]))
    const backup = stabilityBackup(root)

    const changedPair = await backed(root, backup)
    const secondOrders = await backed(root, backup)

    expect(changedPair).toEqual({ status: "rated", rated: 1, remaining: 0, waiting: 0 })
    expect(secondOrders).toEqual({ status: "rated", rated: 3, remaining: 0, waiting: 0 })
    const viaBackup = (await savedRows(root, "stability.jsonl")).filter((row) => row.via === "claude-code")
    expect(viaBackup.map(({ first, second }) => [first, second].toSorted().join("|")).toSorted()).toEqual(
      ["anchor-high|s02.a", "anchor-low|s02.a", "s01|s02.a", "s01|s02.a"],
    )
  })

  it("keeps the first orders of an unchanged record's version waiting for the API on a second run, though the first run gave it a Claude Code answer", async () => {
    const root = await rewordedProject()
    vi.mocked(clearBackup).mockResolvedValue(clearing(withoutS01))
    const backup = stabilityBackup(root)
    await backed(root, backup)

    const again = await backed(root, backup)

    expect(again).toEqual({ status: "rated", rated: 3, remaining: 0, waiting: 2 })
    const fromS02 = (await savedRows(root, "stability.jsonl")).filter((row) => [row.first, row.second].includes("s02.a"))
    expect(fromS02.filter((row) => ["anchor-high", "anchor-low"].some((id) => [row.first, row.second].includes(id)))).toEqual([])
  })

  it("leaves everything for the API when every record is inside the core", async () => {
    const root = await rewordedProject()
    vi.mocked(clearBackup).mockResolvedValue(clearing([...withoutS01, "s01"]))
    const backup = stabilityBackup(root)

    const outcome = await backed(root, backup)

    expect(outcome).toEqual({ status: "rated", rated: 0, remaining: 0, waiting: 6 })
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })

  it("refuses until the scale is fully rated", async () => {
    const root = await writeProject({ s01: ["Voted to hold coverage flat."] })
    await writeRewording(root, { s01: ["Cast a vote for keeping coverage level."] })
    const backup = stabilityBackup(root)

    await expect(backed(root, backup)).rejects.toThrow("before its rewordings")
    expect(clearBackup).not.toHaveBeenCalled()
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })

  it("refuses before asking anything when the gate refuses", async () => {
    const root = await rewordedProject()
    const refusal = "Run rater-check test-category close first."
    vi.mocked(clearBackup).mockRejectedValue(new Error(refusal))
    const backup = stabilityBackup(root)

    await expect(backed(root, backup)).rejects.toThrow(refusal)
    expect(backup.rater.rate).not.toHaveBeenCalled()
  })
})
