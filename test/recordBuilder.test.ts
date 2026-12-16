import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createBillSources, type BillDetails, type BillSources, type ListedBill } from "../src/billSources.ts"
import { buildLabelSystemPrompt, labelPromptHash, labelTextOf } from "../src/comparisons.ts"
import { buildRecords, labelRequestFor } from "../src/recordBuilder.ts"
import type { BillRef } from "../src/votes.ts"
import { createVoteSources, noAnswerError, type VoteSources } from "../src/voteSources.ts"
import { introducedBillText, TEST_LABELS } from "./fixtures.ts"

vi.mock("../src/voteSources.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/voteSources.ts")>()),
  createVoteSources: vi.fn(),
}))
vi.mock("../src/billSources.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/billSources.ts")>()),
  createBillSources: vi.fn(),
}))

const CATEGORY_ID = "welfare-health"
const source = "https://example.org/record"
const keeps = { slot: "keeps", tier: "official_act", text: "Votes to keep the present system.", sources: [source] }

const category = {
  title: "Welfare and health",
  question: "Which record shows more support for public coverage?",
  highPole: "More support",
  lowPole: "Less support",
  slots: [
    { id: "keeps", heading: "What it keeps" },
    { id: "changes", heading: "What it changes" },
  ],
  anchors: [
    { id: "anchor-high", items: [{ slot: "keeps", tier: "official_act", text: "Voted to expand public coverage." }] },
    { id: "anchor-low", items: [{ slot: "keeps", tier: "official_act", text: "Voted to cut public coverage." }] },
  ],
  labels: TEST_LABELS,
}

const answersBehind = (classes: Record<string, string>): string =>
  Object.entries(classes)
    .map(([key, reach]) => ({
      key,
      reach,
      deliberated: false,
      reason: "A reason.",
      model: "test-model",
      batchId: "batch-1",
      drawnAt: "2026-12-07T21:25:44.973667+00:00",
      promptHash: labelPromptHash(buildLabelSystemPrompt(CATEGORY_ID, { labels: TEST_LABELS })),
    }))
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("")

const events = {
  legislatures: [
    {
      id: "us-house",
      events: [
        {
          id: "budget",
          slot: "changes",
          text: "a budget law that cut public coverage by 5 percent",
          sources: [source],
          rollCall: { congress: 119, session: 1, number: 5 },
        },
      ],
    },
  ],
}

const key = {
  revealingTerms: ["Medicare"],
  subjects: [
    { id: "s01", name: "Pat Sitting", kind: "member", group: "Sample", legislature: "us-house", aliases: [], rollCallId: "H000001" },
    { id: "s02", name: "Claire Valdez", kind: "member", group: "Members-elect", legislature: "us-house", aliases: [], provisional: true, firstCongress: 120 },
    { id: "s03", name: "Lee Unresearched", kind: "member", group: "Sample", legislature: "us-house", aliases: [], rollCallId: "U000003" },
    { id: "s04", name: "Sample Caucus", kind: "caucus", group: "Sample", legislature: "us-house", aliases: [] },
  ],
}

const worded = {
  "119-hr-1": {
    slot: "keeps",
    text: "a bill to cap what insurers may charge for insulin",
    progress: "reported",
    sources: ["https://www.congress.gov/bill/119th-congress/house-bill/1"],
  },
}

const labels = { "119-hr-1": "b", "119-hr-2": "a2" }

const writeProject = async (extra: Record<string, unknown> = {}): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "record-builder-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await Promise.all(
    ["categories", "events", "bills", "labels", `packets/${CATEGORY_ID}`].map((dir) => mkdir(path.join(root, dir), { recursive: true })),
  )
  const files: Record<string, unknown> = {
    [`categories/${CATEGORY_ID}.json`]: category,
    [`events/${CATEGORY_ID}.json`]: events,
    [`bills/${CATEGORY_ID}.json`]: worded,
    [`labels/${CATEGORY_ID}.json`]: labels,
    [`packets/${CATEGORY_ID}/s01.json`]: { items: [keeps] },
    "key.json": key,
    "votes.json": { policyAreas: { [CATEGORY_ID]: ["Health"] } },
    ...extra,
  }
  await Promise.all(
    Object.entries(files).map(([file, content]) => writeFile(path.join(root, file), `${JSON.stringify(content, null, 2)}\n`)),
  )
  await mkdir(path.join(root, "runs", CATEGORY_ID), { recursive: true })
  await writeFile(path.join(root, "runs", CATEGORY_ID, "label-draws.jsonl"), answersBehind(files[`labels/${CATEGORY_ID}.json`] as Record<string, string>))
  return root
}

const listed = (number: string, relation: ListedBill["relation"], type = "hr", policyArea = "Health"): ListedBill => ({
  bill: { congress: 119, type, number },
  relation,
  title: `Care Act ${number}`,
  policyArea,
  introducedDate: "2025-03-01",
  latestAction: null,
})

const details = (bill: BillRef): BillDetails => ({
  bill,
  title: `Care Act ${bill.number}`,
  policyArea: "Health",
  latestAction: null,
  cosponsors: Number(bill.number),
  progress: bill.number === "1" ? "reported" : "introduced",
  summary: `Summary of bill ${bill.number}.`,
  costEstimates:
    bill.number === "2"
      ? [{ title: "H.R. 2, Care Act", date: "2025-06-01", url: "https://www.cbo.gov/publication/2", description: "As reported" }]
      : [],
})

const memberBills: Record<string, ListedBill[]> = {
  H000001: [listed("1", "sponsored"), listed("2", "cosponsored"), listed("3", "sponsored", "hres"), listed("9", "cosponsored")],
  U000003: [listed("2", "cosponsored")],
  N000005: [listed("1", "cosponsored")],
}

const fakeBills: BillSources = {
  memberBills: async (bioguideId) => memberBills[bioguideId] ?? [],
  billDetails: async (bill) => (bill.number === "9" ? null : details(bill)),
  billText: async (bill) => (bill.number === "8" ? "Section 36B(b) of the Internal Revenue Code is amended" : `Text of bill ${bill.number}`),
  houseRoster: async () => [
    { bioguideId: "H000001", name: "Pat Sitting", party: "Democratic" },
    { bioguideId: "U000003", name: "Lee Unresearched", party: "Republican" },
    { bioguideId: "N000005", name: "Nia Newcomer", party: "Independent" },
  ],
}

const restOfHouse = Array.from({ length: 428 }, (_, index) => ({
  id: `X${String(index).padStart(6, "0")}`,
  firstName: "First",
  lastName: "Last",
  vote: "Yea",
}))

const fakeVotes: VoteSources = {
  rollCall: async (chamber, ref) => ({
    chamber,
    ...ref,
    measure: "HR 1",
    members: [
      { id: "H000001", firstName: "Pat", lastName: "Sitting", vote: "Yea" },
      { id: "U000003", firstName: "Lee", lastName: "Unresearched", vote: "Nay" },
      ...restOfHouse,
    ],
  }),
  latestRollCall: vi.fn(),
  voteCount: vi.fn(),
  votesSince: vi.fn(),
  bill: vi.fn(),
}

const now = new Date("2026-11-29T12:00:00Z")

const readJsonAt = async (root: string, file: string): Promise<unknown> => JSON.parse(await readFile(path.join(root, file), "utf8"))

describe("buildRecords", () => {
  beforeEach(() => {
    vi.mocked(createVoteSources).mockReset().mockReturnValue(fakeVotes)
    vi.mocked(createBillSources).mockReset().mockReturnValue(fakeBills)
  })

  it("builds the researched members beside their packets and lists unworded bills without writing records in preview", async () => {
    const root = await writeProject()

    const outcome = await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })

    expect(outcome.added).toEqual([])
    expect(outcome.builds.map(({ id, file, record }) => ({ id, file: path.relative(root, file), content: record.content }))).toEqual([
      {
        id: "s01",
        file: `placements/${CATEGORY_ID}/s01.built.json`,
        content: {
          items: [
            { event: "budget", stance: "Voted for" },
            { slot: "keeps", tier: "official_act", text: `Sponsored ${worded["119-hr-1"].text}`, sources: worded["119-hr-1"].sources },
          ],
        },
      },
    ])
    expect(await readJsonAt(root, `.cache/to-word/${CATEGORY_ID}.json`)).toEqual([
      {
        key: "119-hr-2",
        title: "Care Act 2",
        summary: "Summary of bill 2.",
        costEstimates: ["H.R. 2, Care Act: As reported (https://www.cbo.gov/publication/2)"],
        sources: ["https://www.congress.gov/bill/119th-congress/house-bill/2"],
      },
    ])
    expect(outcome.written).toEqual([])
    expect(await readJsonAt(root, "key.json")).toEqual(key)
  })

  it("with all, adds the House members the key lacks and writes only the records with every bill worded", async () => {
    const root = await writeProject()

    const outcome = await buildRecords(root, CATEGORY_ID, { write: true, all: true, now })

    const newcomer = {
      id: "s05",
      name: "Nia Newcomer",
      kind: "member",
      group: "House members",
      party: "Independent",
      legislature: "us-house",
      aliases: [],
      rollCallId: "N000005",
    }
    expect(outcome.written.map((file) => path.relative(root, file))).toEqual([`placements/${CATEGORY_ID}/s05.json`, "key.json"])
    expect(await readJsonAt(root, `placements/${CATEGORY_ID}/s05.json`)).toEqual({
      items: [{ slot: "keeps", tier: "official_act", text: `Cosponsored ${worded["119-hr-1"].text}`, sources: worded["119-hr-1"].sources }],
      emptySlots: ["changes"],
      noPosition: ["budget"],
    })
    expect(outcome.builds.map(({ id, record }) => [id, record.unworded])).toEqual([
      ["s01", ["119-hr-2"]],
      ["s03", ["119-hr-2"]],
      ["s05", []],
    ])
    expect(await readJsonAt(root, "key.json")).toEqual({ ...key, subjects: [...key.subjects, newcomer] })
  })

  it("adds the member's amendments and signed petitions, and a bill outside the areas only when its text matches", async () => {
    memberBills.N000005 = [listed("1", "cosponsored"), listed("8", "sponsored", "hr", "Taxation"), listed("10", "sponsored", "hr", "Taxation")]
    onTestFinished(() => {
      memberBills.N000005 = [listed("1", "cosponsored")]
    })
    const petition = { ...worded["119-hr-1"], text: "a petition to force a vote on an extension", progress: "introduced", reach: "a2", signers: ["N000005"] }
    const amendment = { ...worded["119-hr-1"], text: "an amendment to the farm bill to restore food aid" }
    const root = await writeProject({
      "votes.json": { policyAreas: { [CATEGORY_ID]: ["Health"] }, textAreas: { [CATEGORY_ID]: { Taxation: "\\b36B\\b" } } },
      "amendments.json": {
        "119-hr-7-a3": { bill: "119-hr-7", sponsor: "N000005", summary: "Restores food aid.", sources: [source] },
        "119-hr-7-a4": { bill: "119-hr-7", sponsor: "H000001", cosponsors: ["N000005"], adopted: true, summary: "Adds dental care.", sources: [source] },
      },
      [`bills/${CATEGORY_ID}.json`]: { ...worded, "119-hr-8": worded["119-hr-1"], "119-hr-7-a3": amendment, "119-petition-3": petition },
      [`labels/${CATEGORY_ID}.json`]: { ...labels, "119-hr-8": "a2", "119-hr-7-a3": "b", "119-hr-7-a4": "c" },
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: false, all: true, now })

    expect(outcome.builds.find(({ id }) => id === "s05")?.record.chosen.map(({ key, relation }) => [key, relation])).toEqual([
      ["119-hr-8", "sponsored"],
      ["119-hr-7-a3", "sponsored"],
      ["119-hr-1", "cosponsored"],
      ["119-hr-7-a4", "cosponsored"],
      ["119-petition-3", "signed"],
    ])
    expect(outcome.toWord.map(({ key }) => key)).toEqual(["119-hr-2", "119-hr-7-a4"])
  })

  it("holds back a record until every candidate has a reach label, and lists them with their summary or text", async () => {
    const root = await writeProject({ [`labels/${CATEGORY_ID}.json`]: { "119-hr-2": "a2" } })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: true, all: true, now })

    expect(outcome.toLabel).toEqual([{ key: "119-hr-1", title: "Care Act 1", text: "Summary of bill 1." }])
    expect(await readJsonAt(root, `.cache/to-label/${CATEGORY_ID}.json`)).toEqual(outcome.toLabel)
    expect(outcome.written.map((file) => path.relative(root, file))).toEqual(["key.json"])
  })

  it("lists a bill without a summary with its text from the long title on, so no member is named", async () => {
    const root = await writeProject({ [`labels/${CATEGORY_ID}.json`]: { "119-hr-2": "a2" } })
    vi.mocked(createBillSources).mockReturnValue({
      ...fakeBills,
      billDetails: async (bill) => (bill.number === "1" ? { ...details(bill), summary: null } : fakeBills.billDetails(bill)),
      billText: async () => introducedBillText("SECTION 1. SHORT TITLE."),
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })

    expect(outcome.toLabel).toEqual([
      {
        key: "119-hr-1",
        title: "Care Act 1",
        text: "A BILL To extend public coverage. Be it enacted by the Senate and House of Representatives of the United States of America in Congress assembled, SECTION 1. SHORT TITLE.",
      },
    ])
  })

  it("keeps going past a member whose bills get no answer, builds and writes the rest, and lists who is missing", async () => {
    const root = await writeProject()
    vi.mocked(createBillSources).mockReturnValue({
      ...fakeBills,
      memberBills: async (bioguideId, congress, areas) => {
        if (bioguideId === "U000003") throw noAnswerError("api.congress.gov did not answer")
        return fakeBills.memberBills(bioguideId, congress, areas)
      },
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: true, all: true, now })

    const missing = { rollCalls: [], members: ["Lee Unresearched (s03): api.congress.gov did not answer"], texts: [] }
    expect(outcome.builds.map(({ name }) => name)).toEqual(["Pat Sitting", "Nia Newcomer"])
    expect(outcome.missing).toEqual(missing)
    expect(outcome.written.map((file) => path.relative(root, file))).not.toContain(`placements/${CATEGORY_ID}/s03.json`)
    expect(await readJsonAt(root, `.cache/to-fetch/${CATEGORY_ID}.json`)).toEqual(missing)
  })

  it("leaves an act out of the list to label when its text gets no answer, and lists it", async () => {
    const root = await writeProject({ [`labels/${CATEGORY_ID}.json`]: { "119-hr-2": "a2" } })
    vi.mocked(createBillSources).mockReturnValue({
      ...fakeBills,
      billDetails: async (bill) => (bill.number === "1" ? { ...details(bill), summary: null } : fakeBills.billDetails(bill)),
      billText: async () => {
        throw noAnswerError("www.govinfo.gov did not answer")
      },
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })

    expect(outcome.toLabel).toEqual([])
    expect(outcome.missing.texts).toEqual(["the text of 119-hr-1: www.govinfo.gov did not answer"])
  })

  it("builds and writes nothing while a roll call gets no answer, but still fetches every member's bills", async () => {
    const root = await writeProject()
    const memberBillsSeen = vi.fn(fakeBills.memberBills)
    vi.mocked(createBillSources).mockReturnValue({ ...fakeBills, memberBills: memberBillsSeen })
    vi.mocked(createVoteSources).mockReturnValue({
      ...fakeVotes,
      rollCall: async () => {
        throw noAnswerError("api.congress.gov did not answer")
      },
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: true, all: true, now })

    expect(outcome).toMatchObject({
      builds: [],
      written: [],
      missing: { rollCalls: ["roll call 119-1-5: api.congress.gov did not answer"], members: [], texts: [] },
    })
    expect(memberBillsSeen.mock.calls.map(([bioguideId]) => bioguideId)).toEqual(["H000001", "U000003", "N000005"])
    expect(await readJsonAt(root, "key.json")).toEqual(key)
    await expect(readFile(path.join(root, `.cache/to-word/${CATEGORY_ID}.json`))).rejects.toThrow()
  })

  it("treats a roll call with fewer members than the House holds as not arrived, and never saves it", async () => {
    const root = await writeProject()
    vi.mocked(createVoteSources).mockReturnValue({
      ...fakeVotes,
      rollCall: async (chamber, ref) => ({ chamber, ...ref, measure: "HR 1", members: restOfHouse.slice(0, 300) }),
    })

    const outcome = await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })

    expect(outcome.missing.rollCalls).toEqual(["roll call 119-1-5: api.congress.gov sent only 300 members"])
    await expect(readFile(path.join(root, ".cache/congress/roll-call_us-house_119_1_5.json"))).rejects.toThrow()
  })

  it("stops when an event names a roll call Congress.gov does not have", async () => {
    const root = await writeProject()
    vi.mocked(createVoteSources).mockReturnValue({ ...fakeVotes, rollCall: async () => null })

    await expect(buildRecords(root, CATEGORY_ID, { write: false, all: false, now })).rejects.toThrow(
      "Congress.gov has no House roll call 119-1-5. Fix the event in events/ that names it.",
    )
  })

  it("saves a whole roll call and reads it back instead of asking again", async () => {
    const root = await writeProject()
    const rollCall = vi.fn(fakeVotes.rollCall)
    vi.mocked(createVoteSources).mockReturnValue({ ...fakeVotes, rollCall })

    await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })
    const again = await buildRecords(root, CATEGORY_ID, { write: false, all: false, now })

    expect(rollCall).toHaveBeenCalledTimes(1)
    expect(again.builds[0].record.content.items[0]).toEqual({ event: "budget", stance: "Voted for" })
  })
  it("refuses when labels has a class no saved answer gives", async () => {
    const root = await writeProject()
    await rm(path.join(root, "runs", CATEGORY_ID, "label-draws.jsonl"))

    await expect(buildRecords(root, CATEGORY_ID, { write: false, all: false, now })).rejects.toThrow("label-set-aside welfare-health preview")
  })

  it("builds an issue with no label classes, answers or labels", async () => {
    const { labels: _labels, ...withoutClasses } = category
    const root = await writeProject({ [`categories/${CATEGORY_ID}.json`]: withoutClasses, [`labels/${CATEGORY_ID}.json`]: {} })

    await expect(buildRecords(root, CATEGORY_ID, { write: false, all: false, now })).resolves.toMatchObject({ written: [] })
  })
})

describe("labelRequestFor", () => {
  const amendments = { "119-hr-1-a3": { bill: "119-hr-1", sponsor: "N000005", summary: "Restores food aid.", sources: [source] } }
  const billText = vi.fn(fakeBills.billText)
  const sourcesWith = (bills: Partial<BillSources>) => ({ bills: { ...fakeBills, billText, ...bills }, amendments })

  beforeEach(() => {
    billText.mockClear()
  })

  it("a bill with a summary sends its title and summary", async () => {
    const request = await labelRequestFor(sourcesWith({}), "119-hr-5")

    expect(request).toEqual({ key: "119-hr-5", title: "Care Act 5", text: "Summary of bill 5." })
    expect(billText).not.toHaveBeenCalled()
  })

  it("a bill without a summary sends its text from the long title on, without its sponsors", async () => {
    const text = introducedBillText("SECTION 1. SHORT TITLE.")
    const sources = sourcesWith({
      billDetails: async (bill) => ({ ...details(bill), summary: null }),
      billText: async () => text,
    })

    const request = await labelRequestFor(sources, "119-hr-5")

    expect(request).toEqual({ key: "119-hr-5", title: "Care Act 5", text: labelTextOf(text) })
    expect(request?.text).not.toContain("introduced the following")
  })

  it("an amendment sends its summary as title and text", async () => {
    expect(await labelRequestFor(sourcesWith({}), "119-hr-1-a3")).toEqual({
      key: "119-hr-1-a3",
      title: "Restores food aid.",
      text: "Restores food aid.",
    })
  })

  it("an act Congress.gov has no details for gives null", async () => {
    expect(await labelRequestFor(sourcesWith({}), "119-hr-9")).toBeNull()
  })
})
