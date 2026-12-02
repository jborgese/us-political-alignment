import { describe, expect, it } from "vitest"

import type { CandidateBill } from "../src/build.ts"
import { identifyingSources, pickProblems, researchActs, stanceVotes, unclassedDeciders } from "../src/picks.ts"

const bill = (key: string, extra: Partial<CandidateBill> = {}): CandidateBill => ({
  key,
  type: "hr",
  title: `Bill ${key}`,
  relation: "cosponsored",
  progress: "introduced",
  cosponsors: 0,
  reach: "c",
  ...extra,
})

const page = (number: number): string => `https://www.congress.gov/bill/119th-congress/house-bill/${number}`

describe("stanceVotes", () => {
  it("reads each event stance as the last vote it records, and anything else as no vote", () => {
    expect(
      stanceVotes([
        { event: "cuts", stance: "Voted against" },
        { event: "extension", stance: "Abstained on the first passage, then voted for the final version, of" },
        { event: "budget", stance: "Voted for the first passage, then voted against the final version, of" },
        { event: "funding", stance: "Did not vote on" },
        { tier: "official_act", sources: [page(1)] },
      ]),
    ).toEqual({ cuts: "Nay", extension: "Yea", budget: "Nay", funding: null })
  })
})

describe("identifyingSources", () => {
  it("maps each source to its act only when no other act cites it", () => {
    const identify = identifyingSources([
      { key: "119-hr-7-a1", sources: ["https://rules.house.gov/bill/119/hr-7", "https://amendments-rules.house.gov/a1.pdf"] },
      { key: "119-hr-7-a2", sources: ["https://rules.house.gov/bill/119/hr-7", "https://amendments-rules.house.gov/a2.pdf"] },
      { key: "119-hr-9", sources: [page(9)] },
    ])

    expect(Object.fromEntries(identify)).toEqual({
      "https://amendments-rules.house.gov/a1.pdf": "119-hr-7-a1",
      "https://amendments-rules.house.gov/a2.pdf": "119-hr-7-a2",
      [page(9)]: "119-hr-9",
    })
  })
})

describe("researchActs", () => {
  it("turns the research file's acts for a member into candidates keyed by their source", () => {
    const research = {
      classes: {},
      acts: { s01: [{ source: "https://example.org/committee-vote", relation: "sponsored" as const, progress: "reported" as const, reach: "a2" as const }] },
    }

    expect(researchActs(research, "s01")).toEqual([
      {
        key: "https://example.org/committee-vote",
        type: "research",
        title: "https://example.org/committee-vote",
        relation: "sponsored",
        progress: "reported",
        cosponsors: 0,
        reach: "a2",
      },
    ])
    expect(researchActs(research, "s02")).toEqual([])
  })
})

describe("pickProblems", () => {
  const identify = new Map([
    [page(1), "119-hr-1"],
    [page(2), "119-hr-2"],
    [page(3), "119-hr-3"],
    [page(4), "119-hr-4"],
    ["https://amendments-rules.house.gov/a5.pdf", "119-hr-9-a5"],
  ])
  const own = bill("119-hr-1", { relation: "sponsored", reach: "a2" })
  const broad = bill("119-hr-2", { reach: "a1" })
  const narrow = bill("119-hr-3")

  it("finds nothing when the record holds the picked acts in rank order, then influence, then statements", () => {
    const items = [
      { event: "cuts", stance: "Voted against" },
      { tier: "official_act", sources: [page(1)] },
      { tier: "official_act", sources: [page(2)] },
      { tier: "official_act", sources: [page(3)] },
      { tier: "influence", sources: ["https://example.org/letter"] },
      { tier: "statement", sources: ["https://example.org/release"] },
    ]

    expect(pickProblems(items, [own, broad, narrow], identify, {})).toEqual([])
  })

  it("names picked acts the record lacks and acts it holds that the rule does not pick", () => {
    const items = [
      { tier: "official_act", sources: [page(1)] },
      { tier: "official_act", sources: [page(4)] },
      { tier: "official_act", sources: ["https://example.org/unknown"] },
    ]

    expect(pickProblems(items, [own, broad], identify, {})).toEqual([
      "Missing 119-hr-2",
      "Item 2 is not one the rule picks (119-hr-4)",
      "Item 3 is not one the rule picks",
    ])
  })

  it("flags an act placed after one it outranks, and influence or statements out of place", () => {
    const items = [
      { tier: "official_act", sources: [page(1)] },
      { tier: "statement", sources: ["https://example.org/release"] },
      { tier: "official_act", sources: [page(3)] },
      { tier: "official_act", sources: [page(2)] },
      { tier: "influence", sources: ["https://example.org/letter"] },
    ]

    expect(pickProblems(items, [own, broad, narrow], identify, {})).toEqual([
      "Item 4 ranks ahead of the act before it",
      "Item 2 (statement) comes before an official act",
      "Item 5 (influence) comes after a statement",
    ])
  })

  it("counts an item that cites an amendment as the bill the amendment repeats", () => {
    const items = [{ tier: "official_act", sources: ["https://amendments-rules.house.gov/a5.pdf"] }]

    expect(pickProblems(items, [own], identify, { "119-hr-9-a5": "119-hr-1" })).toEqual([])
  })
})

describe("unclassedDeciders", () => {
  it("lists acts without a class among those that can change the picks or their order", () => {
    const eligible = [
      bill("119-hr-1", { relation: "sponsored", reach: undefined }),
      bill("119-hr-2", { progress: "reported", reach: undefined }),
      bill("119-hr-3", { reach: undefined }),
      bill("119-petition-4", { type: "petition", relation: "signed", reach: undefined }),
    ]

    expect(unclassedDeciders(eligible, 6)).toEqual(["119-hr-1", "119-hr-2", "119-hr-3", "119-petition-4"])
  })

  it("leaves out cosponsorships that never moved once moved ones fill the slots left, and petitions with no room", () => {
    const eligible = [
      bill("119-hr-1", { relation: "sponsored" }),
      bill("119-hr-2", { progress: "reported", reach: undefined }),
      bill("119-hr-3", { progress: "law" }),
      bill("119-hr-5", { reach: undefined }),
      bill("119-petition-4", { type: "petition", relation: "signed", reach: undefined }),
    ]

    expect(unclassedDeciders(eligible, 3)).toEqual(["119-hr-2"])
  })

  it("leaves out acts that would not be picked even in the top class", () => {
    const eligible = [
      bill("119-hr-1", { progress: "reported" }),
      bill("119-hr-2", { reach: "a1", cosponsors: 100 }),
      bill("119-hr-3", { reach: undefined, cosponsors: 50 }),
      bill("119-hr-4", { reach: undefined, cosponsors: 150 }),
    ]

    expect(unclassedDeciders(eligible, 2)).toEqual(["119-hr-4"])
  })
})
