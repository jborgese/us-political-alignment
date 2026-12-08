import { describe, expect, it } from "vitest"

import { buildRecord, isCitable, rankBills, rosterSubjects, type CandidateBill } from "../src/build.ts"
import type { Bills, WordedBill } from "../src/files.ts"
import { buildSet } from "./fixtures.ts"

const bill = (key: string, extra: Partial<CandidateBill> = {}): CandidateBill => ({
  key,
  type: "hr",
  title: `Bill ${key}`,
  relation: "cosponsored",
  progress: "introduced",
  cosponsors: 0,
  ...extra,
})

describe("rosterSubjects", () => {
  it("adds each House member the key lacks, in Bioguide order, numbering on from the highest id", () => {
    const key = {
      ...buildSet().key,
      subjects: [
        { ...buildSet().key.subjects[0], id: "s29", rollCallId: "B000001" },
        { ...buildSet().key.subjects[0], id: "s07", rollCallId: "A000001" },
      ],
    }

    const added = rosterSubjects(key, [
      { bioguideId: "Z000009", name: "Zed Last", party: "Republican" },
      { bioguideId: "A000001", name: "Already Here", party: "Democratic" },
      { bioguideId: "C000003", name: "Cee Delegate", party: null },
    ])

    expect(added).toEqual([
      { id: "s30", name: "Cee Delegate", kind: "member", group: "House members", legislature: "us-house", aliases: [], rollCallId: "C000003" },
      {
        id: "s31",
        name: "Zed Last",
        kind: "member",
        group: "House members",
        party: "Republican",
        legislature: "us-house",
        aliases: [],
        rollCallId: "Z000009",
      },
    ])
  })
})

describe("isCitable", () => {
  it("keeps bills and joint resolutions, and leaves out simple resolutions and spending bills", () => {
    expect(
      [
        { type: "hr", title: "Health Coverage Act" },
        { type: "hjres", title: "Joint resolution on coverage" },
        { type: "hres", title: "Expressing support for an awareness month" },
        { type: "hr", title: "Agriculture Appropriations Act, 2027" },
      ].map(isCitable),
    ).toEqual([true, true, false, false])
  })
})

describe("rankBills", () => {
  it("puts the member's own bills first, moved ones leading, then cosponsorships, moved ones leading, then by cosponsors", () => {
    const ranked = rankBills([
      bill("119-hr-1", { cosponsors: 90 }),
      bill("119-hr-2", { relation: "sponsored", progress: "reported" }),
      bill("119-hr-3", { progress: "passed-chamber" }),
      bill("119-hr-4", { relation: "sponsored", progress: "law" }),
      bill("119-hr-5"),
      bill("119-hr-6", { cosponsors: 12 }),
      bill("119-hr-7", { relation: "sponsored" }),
    ])

    expect(ranked.map(({ key }) => key)).toEqual(["119-hr-2", "119-hr-4", "119-hr-7", "119-hr-3", "119-hr-1", "119-hr-6", "119-hr-5"])
  })

  it("ranks by reach after progress and before cosponsors, and puts petitions last", () => {
    const ranked = rankBills([
      bill("119-petition-3", { type: "petition", relation: "signed", reach: "a2", cosponsors: 200 }),
      bill("119-hr-1", { reach: "c", cosponsors: 300 }),
      bill("119-hr-2", { reach: "a2", cosponsors: 5 }),
      bill("119-hr-8", { reach: "a1", cosponsors: 2 }),
      bill("119-hr-3", { cosponsors: 400 }),
      bill("119-hr-4", { reach: "b", progress: "reported" }),
      bill("119-hr-5-a9", { type: "amendment", relation: "sponsored", reach: "c" }),
    ])

    expect(ranked.map(({ key }) => key)).toEqual(["119-hr-5-a9", "119-hr-4", "119-hr-8", "119-hr-2", "119-hr-1", "119-hr-3", "119-petition-3"])
  })
})

describe("buildRecord", () => {
  const events = [
    { id: "coverage-law", slot: "changes-health", rollCall: { congress: 119, session: 1, number: 10 } },
    { id: "income-law", slot: "changes-income", rollCall: { congress: 119, session: 1, number: 20 } },
  ]
  const slots = ["changes-health", "changes-income", "seeks"]
  const insulin: WordedBill = {
    slot: "changes-health",
    text: "a bill to cap what insurers may charge for insulin",
    progress: "reported",
    sources: ["https://www.congress.gov/bill/119th-congress/house-bill/1"],
  }
  const wording: Bills = { "119-hr-1": insulin }

  it("takes the member's votes on events, then bills by the rule, citing only worded bills and listing the rest to word", () => {
    const built = buildRecord(
      slots,
      events,
      { "coverage-law": "Yea", "income-law": null },
      [
        bill("119-hr-2"),
        bill("119-hr-1", { relation: "sponsored", progress: "reported" }),
        bill("119-hres-3", { type: "hres", relation: "sponsored" }),
      ],
      wording,
    )

    expect(built.content).toEqual({
      items: [
        { event: "coverage-law", stance: "Voted for" },
        {
          slot: "changes-health",
          tier: "official_act",
          text: "Sponsored a bill to cap what insurers may charge for insulin",
          sources: ["https://www.congress.gov/bill/119th-congress/house-bill/1"],
        },
      ],
      emptySlots: ["changes-income", "seeks"],
      noPosition: ["income-law"],
    })
    expect(built.chosen.map(({ key }) => key)).toEqual(["119-hr-1", "119-hr-2"])
    expect(built.unworded).toEqual(["119-hr-2"])
  })

  it("passes over a bill the file marks skipped and takes the next", () => {
    const built = buildRecord(
      slots,
      events,
      { "coverage-law": "Yea", "income-law": "Nay" },
      Array.from({ length: 11 }, (_, index) => bill(`119-hr-${index + 2}`, { relation: "sponsored", cosponsors: 20 - index })),
      { ...wording, "119-hr-2": { skip: "About farm conservation, not coverage or income support" } },
    )

    expect(built.chosen.map(({ key }) => key)).toEqual(Array.from({ length: 10 }, (_, index) => `119-hr-${index + 3}`))
  })

  it("stops at 12 items, stances included", () => {
    const many = Array.from({ length: 15 }, (_, index) => bill(`119-hr-${index + 10}`, { relation: "sponsored" }))

    const built = buildRecord(slots, events, { "coverage-law": "Nay", "income-law": "Aye" }, many, {})

    expect(built.chosen).toHaveLength(10)
    expect(built.content.items).toHaveLength(2)
  })

  it("keeps at most three cosponsorships, after all of the member's own bills, even with slots left", () => {
    const built = buildRecord(
      slots,
      events,
      { "coverage-law": "Nay", "income-law": "Aye" },
      [
        bill("119-hr-20", { progress: "law", cosponsors: 300 }),
        bill("119-hr-21", { progress: "reported", cosponsors: 200 }),
        bill("119-hr-22", { cosponsors: 100 }),
        bill("119-hr-23", { cosponsors: 50 }),
        bill("119-hr-24", { relation: "sponsored", cosponsors: 1 }),
      ],
      {},
    )

    expect(built.chosen.map(({ key }) => key)).toEqual(["119-hr-24", "119-hr-20", "119-hr-21", "119-hr-22"])
  })

  it("drops an act on an event's bill that points the way the member voted, and an amendment that repeats a cited bill", () => {
    const acts: Bills = {
      "119-petition-10": { ...insulin, text: "a petition to force a vote on an extension", event: { ids: ["coverage-law"], way: "for" } },
      "119-hr-5-a1": { ...insulin, text: "an amendment to strike the cuts", event: { ids: ["coverage-law"], way: "against" } },
      "119-hr-5-a2": { ...insulin, text: "an amendment to cap insulin prices", sameAs: "119-hr-1" },
      "119-hr-5-a3": { ...insulin, text: "an amendment to add dental coverage" },
    }
    const candidates = [
      bill("119-hr-1", { relation: "sponsored", reach: "b" }),
      bill("119-hr-5-a1", { type: "amendment", relation: "sponsored", reach: "a2" }),
      bill("119-hr-5-a2", { type: "amendment", relation: "sponsored", reach: "a2" }),
      bill("119-hr-5-a3", { type: "amendment", relation: "cosponsored", reach: "b" }),
      bill("119-petition-10", { type: "petition", relation: "signed", reach: "a2" }),
    ]
    const keysFor = (vote: string) =>
      buildRecord(slots, events, { "coverage-law": vote, "income-law": null }, candidates, { ...wording, ...acts }).content.items.flatMap(
        (item) => ("text" in item ? [item.text] : []),
      )

    expect(keysFor("Yea")).toEqual([
      "Filed an amendment to strike the cuts",
      `Sponsored ${insulin.text}`,
      "Cosponsored an amendment to add dental coverage",
    ])
    expect(keysFor("Nay")).toEqual([
      `Sponsored ${insulin.text}`,
      "Cosponsored an amendment to add dental coverage",
      "Signed a petition to force a vote on an extension",
    ])
  })

  it("lists the eligible acts that still need a reach label", () => {
    const built = buildRecord(
      slots,
      events,
      { "coverage-law": "Yea", "income-law": "Nay" },
      [bill("119-hr-1", { relation: "sponsored", reach: "a2" }), bill("119-hr-2"), bill("119-hr-3", { cosponsors: 9 })],
      { ...wording, "119-hr-3": { skip: "Not about coverage or income support" } },
    )

    expect(built.unlabeled).toEqual(["119-hr-2"])
  })

  it("lists a labeled act whose label is unsettled, and still ranks it by its label", () => {
    const built = buildRecord(
      slots,
      events,
      { "coverage-law": "Yea", "income-law": "Nay" },
      [bill("119-hr-2", { relation: "sponsored", reach: "c" }), bill("119-hr-1", { relation: "sponsored", reach: "a2", unsettled: true })],
      { ...wording, "119-hr-2": { ...insulin, text: "a bill to fund one clinic" } },
    )

    expect(built.unlabeled).toEqual(["119-hr-1"])
    expect(built.chosen.map((chosen) => chosen.key)).toEqual(["119-hr-1", "119-hr-2"])
  })
})
