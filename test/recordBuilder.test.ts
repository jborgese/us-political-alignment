import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createBillSources, type BillDetails, type BillSources, type ListedBill } from "../src/billSources.ts"
import { buildRecords } from "../src/recordBuilder.ts"
import type { BillRef } from "../src/votes.ts"
import { createVoteSources, type VoteSources } from "../src/voteSources.ts"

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
}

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

const writeProject = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), "record-builder-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await Promise.all(["categories", "events", "bills", `packets/${CATEGORY_ID}`].map((dir) => mkdir(path.join(root, dir), { recursive: true })))
  const files: Record<string, unknown> = {
    [`categories/${CATEGORY_ID}.json`]: category,
    [`events/${CATEGORY_ID}.json`]: events,
    [`bills/${CATEGORY_ID}.json`]: worded,
    [`packets/${CATEGORY_ID}/s01.json`]: { items: [keeps] },
    "key.json": key,
    "votes.json": { policyAreas: { [CATEGORY_ID]: ["Health"] } },
  }
  await Promise.all(
    Object.entries(files).map(([file, content]) => writeFile(path.join(root, file), `${JSON.stringify(content, null, 2)}\n`)),
  )
  return root
}

const listed = (number: string, relation: ListedBill["relation"], type = "hr"): ListedBill => ({
  bill: { congress: 119, type, number },
  relation,
  title: `Care Act ${number}`,
  policyArea: "Health",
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
  houseRoster: async () => [
    { bioguideId: "H000001", name: "Pat Sitting", party: "Democratic" },
    { bioguideId: "U000003", name: "Lee Unresearched", party: "Republican" },
    { bioguideId: "N000005", name: "Nia Newcomer", party: "Independent" },
  ],
}

const fakeVotes: VoteSources = {
  rollCall: async (chamber, ref) => ({
    chamber,
    ...ref,
    measure: "HR 1",
    members: [
      { id: "H000001", firstName: "Pat", lastName: "Sitting", vote: "Yea" },
      { id: "U000003", firstName: "Lee", lastName: "Unresearched", vote: "Nay" },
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
})
