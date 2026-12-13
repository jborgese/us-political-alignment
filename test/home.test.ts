import { describe, expect, it } from "vitest"

import { buildHomeData, buildHomePage } from "../src/home.ts"
import type { SiteData } from "../src/site.ts"
import { siteData, siteRecord as record } from "./fixtures.ts"

const PLANNED = [
  { id: "welfare-health", label: "Welfare and health" },
  { id: "economics", label: "Economics" },
  { id: "immigration", label: "Immigration" },
]

const usParty = { party: "Democratic", symbol: "donkey", detail: "US party" }
const welfare = siteData([
  record("High", "anchor", 100),
  record("Democrats", "party", 70, usParty),
  record("Jane Sample", "member", 60, { party: "Democratic", symbol: "donkey" }),
  record("Sample Caucus", "caucus", 40, { party: "Republican", symbol: "elephant" }),
  record("Low", "anchor", 0),
])
const economics = siteData([
  record("High", "anchor", 100),
  record("Democrats", "party", 30, usParty),
  record("Low", "anchor", 0),
])

const page = (published: Record<string, SiteData>): string =>
  buildHomePage(buildHomeData(PLANNED, published), { css: "", js: "" }).body

describe("buildHomeData", () => {
  it("links each published issue, leaves the others unlinked, and keeps the planned order", () => {
    const { issues } = buildHomeData(PLANNED, { "welfare-health": welfare })

    expect(issues.map(({ id, href }) => ({ id, href }))).toEqual([
      { id: "welfare-health", href: "welfare-health/" },
      { id: "economics", href: null },
      { id: "immigration", href: null },
    ])
  })

  it("carries the parties and caucuses of a published issue and leaves its members and reference records out", () => {
    const [published, unpublished] = buildHomeData(PLANNED, { "welfare-health": welfare }).issues

    expect(published.records.map(({ name, score }) => ({ name, score }))).toEqual([
      { name: "Democrats", score: 70 },
      { name: "Sample Caucus", score: 40 },
    ])
    expect(unpublished.records).toEqual([])
  })
})

describe("buildHomePage", () => {
  it("draws a linked column of marks for a published issue and an empty one for the others", () => {
    const body = page({ "welfare-health": welfare })

    expect(body).toContain('<a class="column" href="welfare-health/" aria-label="Welfare and health: 2 records. Open its chart.">')
    expect(body.match(/class="marker"/g)).toHaveLength(2)
    expect(body).not.toContain("</span>Member</li>")
    expect(body.match(/<div class="column unpublished">/g)).toHaveLength(2)
    expect(body).not.toContain('href="economics/"')
  })

  it("gives the same subject one table row with a score for each published issue", () => {
    const body = page({ "welfare-health": welfare, economics })

    expect(body).toContain('<th class="num">Welfare and health</th><th class="num">Economics</th>')
    expect(body).toContain('<tr><td>Democrats</td><td>US party</td><td class="num">70</td><td class="num">30</td></tr>')
    expect(body).toContain('<tr><td>Sample Caucus</td><td>Sample Caucus</td><td class="num">40</td><td class="num"></td></tr>')
  })

  it("opens with each party symbol and flag on the page, once each", () => {
    const body = page({
      "welfare-health": siteData([...welfare.records, record("Party A", "party", 80, { flag: "uk" })]),
      economics: siteData([
        ...economics.records,
        record("Party A", "party", 60, { flag: "uk" }),
        record("Party B", "party", 55, { flag: "ca" }),
      ]),
    })
    const opening = body.slice(body.indexOf('<ul class="hero-who"'), body.indexOf("</ul>", body.indexOf('<ul class="hero-who"')))

    expect(opening.match(/#(party|flag)-[a-z]+/g)).toEqual(["#party-donkey", "#party-elephant", "#flag-ca", "#flag-uk"])
    expect(opening).toContain("US parties and caucuses")
  })

  it("chains the three steps with an arrow between each pair and keeps each step's words for screen readers", () => {
    const body = page({})
    const steps = body.slice(body.indexOf('<ol class="hero-steps">'), body.indexOf("</ol>", body.indexOf('<ol class="hero-steps">')))

    expect(steps.match(/<li /g)).toHaveLength(3)
    expect(steps.match(/step-arrow/g)).toHaveLength(2)
    expect(steps).toMatch(/^<ol class="hero-steps"><li title="[^"]+"><svg class="icon"/)
    expect(steps).toContain('<b>Names hidden</b><span class="visually-hidden"> A language model compares two records at a time, without names or parties</span>')
  })

  it("still builds when no issue is published", () => {
    const body = page({})

    expect(body).not.toContain('class="marker"')
    expect(body.match(/<div class="column unpublished">/g)).toHaveLength(3)
  })

  it("escapes a name in a mark", () => {
    const body = page({ "welfare-health": siteData([record('Caucus "C" <b>', "caucus", 50)]) })

    expect(body).toContain('data-name="Caucus &quot;C&quot; &lt;b&gt;"')
    expect(body).not.toContain('"C" <b>')
  })

  it("marks the column head of an issue that is partly rated through Claude Code, and no other", () => {
    const issues = buildHomeData(PLANNED, {
      "welfare-health": welfare,
      economics: { ...economics, backup: { ...economics.backup, scale: { backup: 4, total: 20 } } },
    }).issues
    const body = buildHomePage({ issues }, { css: "", js: "" }).body

    expect(issues.map(({ backup }) => backup)).toEqual([false, true, false])
    expect(body).toContain('title="Economics: partly rated through Claude Code instead of the API"')
    expect(body.match(/class="backup-mark"/g)).toHaveLength(1)
  })
})
