import type { Category, Comparison, Evidence, Packet, RatingSet, Rewording } from "../src/files.ts"
import type { CliIdentity, CliUsage } from "../src/rater.ts"
import type { SiteData, SiteRecord } from "../src/site.ts"

export const cliUsage: CliUsage = {
  claudeCodeVersion: "2.1.341",
  configFolder: "folder-1",
  servedModels: { "model-a": 300 },
  inputTokens: 3000,
  thinkingTokens: 0,
}

export const cliIdentity: CliIdentity = {
  claudeCodeVersion: cliUsage.claudeCodeVersion,
  configFolder: cliUsage.configFolder,
}

export const act = (text: string, slot = "acts"): Evidence => ({ slot, tier: "official_act", text })

const RULE = "_".repeat(71)

export const introducedBillText = (body: string, heading = "A BILL"): string =>
  `[Congressional Bills 119th Congress] [From the U.S. Government Publishing Office] [H.R. 1 Introduced in House (IH)] <DOC> 119th CONGRESS 1st Session H. R. 1 To extend public coverage. ${RULE} IN THE HOUSE OF REPRESENTATIVES April 9, 2025 Ms. Sitting (for herself and Mr. Newcomer of Ohio) introduced the following bill; which was referred to the Committee on Ways and Means ${RULE} ${heading} To extend public coverage. Be it enacted by the Senate and House of Representatives of the United States of America in Congress assembled, ${body}`

export const TEST_LABELS: NonNullable<Category["labels"]> = {
  sort: "Sort them.",
  classes: { a1: "widest", a2: "wide", b: "broad", c: "narrow" },
  rule: "Narrow is c.",
}

export const categoryFile = (labels?: Category["labels"]): object => ({
  title: "Test category",
  question: "Which record shows more support for public coverage?",
  highPole: "More support",
  lowPole: "Less support",
  slots: [{ id: "acts", heading: "Recorded acts" }],
  anchors: [
    { id: "anchor-high", items: [act("Voted to expand public coverage to every resident.")], emptySlots: [] },
    { id: "anchor-low", items: [act("Voted to cut public coverage.")], emptySlots: [] },
  ],
  ...(labels === undefined ? {} : { labels }),
})

export const record = (id: string, items: Evidence[], emptySlots: string[] = []): Packet => ({
  id,
  items,
  emptySlots,
})

export const comparison = (first: string, second: string, winner: string): Comparison => ({
  first,
  second,
  winner,
  reason: "The chosen record did more.",
  model: "model-a",
  ratedAt: "2026-11-22T00:00:00.000Z",
})

export const buildSet = (overrides: Partial<RatingSet> = {}): RatingSet => ({
  category: {
    title: "Test category",
    question: "Which record shows more support for public coverage?",
    highPole: "More support",
    lowPole: "Less support",
    slots: [{ id: "acts", heading: "Recorded acts" }],
    anchors: [
      record("anchor-high", [act("Voted to expand public coverage to every resident.")]),
      record("anchor-low", [act("Voted to cut public coverage.")]),
    ],
  },
  legislatures: [],
  packets: [record("s01", [act("Voted to hold public coverage at current levels.")])],
  key: {
    revealingTerms: ["Medicare", "US"],
    subjects: [
      {
        id: "s01",
        name: "Jane Sample",
        kind: "member",
        group: "Sample Caucus",
        legislature: "sample-house",
        aliases: ["Sample"],
      },
    ],
  },
  rewordings: [],
  comparisons: [],
  superseded: [],
  stability: [],
  stabilitySuperseded: [],
  systems: null,
  placements: [],
  placed: [],
  placedSuperseded: [],
  panel: null,
  bills: {},
  ...overrides,
})

export const completeComparisons = (ranking: string[]): Comparison[] =>
  ranking.flatMap((first) =>
    ranking
      .filter((second) => second !== first)
      .map((second) =>
        comparison(first, second, ranking.indexOf(first) < ranking.indexOf(second) ? first : second),
      ),
  )

export const reworded = (base: Packet, version: string, texts: string[]): Rewording => ({
  ...base,
  id: `${base.id}.${version}`,
  baseId: base.id,
  version,
  items: base.items.map((item, index) => ({ ...item, text: texts[index] })),
})

export const comparisonsOf = (id: string, ranking: string[]): Comparison[] =>
  completeComparisons(ranking).filter((saved) => saved.first === id || saved.second === id)

export const siteRecord = (
  name: string,
  kind: SiteRecord["kind"],
  score: number,
  extra: Partial<SiteRecord> = {},
): SiteRecord => ({
  name,
  label: name,
  glyph: "",
  flag: null,
  party: null,
  symbol: null,
  kind,
  detail: "Sample Caucus",
  group: "Sample Caucus",
  legislature: "sample-house",
  score,
  previousScore: null,
  range: null,
  leftRight: null,
  sections: [],
  ...extra,
})

export const siteData = (records: SiteRecord[]): SiteData => ({
  title: "Sample issue",
  highPole: "more support",
  lowPole: "less support",
  model: "model-a",
  comparisons: 20,
  ratedOn: "22 November 2026",
  agreementAcrossOrders: 1,
  wonByFirstListed: 0.5,
  groups: [],
  records,
  selected: 1,
  heldBack: [],
  systems: null,
  leftRightFrom: [],
  leftRightBackup: [],
  backup: {
    scale: { backup: 0, total: 0 },
    stability: { backup: 0, total: 0 },
    placements: { backup: 0, total: 0 },
  },
  chambers: [],
})

export const tiedScale = (count: number): RatingSet => {
  const ids = Array.from({ length: count }, (_, index) => `p${String(index + 1).padStart(2, "0")}`)
  const ranking = ["anchor-high", ...ids, "anchor-low"]
  return buildSet({
    packets: ids.map((id) => record(id, [act(`Voted on measure ${id}.`)])),
    comparisons: completeComparisons(ranking).map((saved) =>
      ids.includes(saved.first) && ids.includes(saved.second) ? { ...saved, winner: saved.first } : saved,
    ),
  })
}
