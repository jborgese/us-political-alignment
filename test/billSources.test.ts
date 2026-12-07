import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createBillSources } from "../src/billSources.ts"

const listed = (congress: number, number: number, policyArea: string | null = "Health") => ({
  congress,
  type: "HR",
  number: String(number),
  title: `Bill ${number}`,
  introducedDate: "2026-03-01",
  policyArea: policyArea === null ? null : { name: policyArea },
  latestAction: { actionDate: "2026-03-02", text: "Referred to the Committee on Energy and Commerce." },
})

const amendment = { congress: 119, amendmentNumber: "12", number: null, type: null, policyArea: null, title: null }

const page = (field: string, items: unknown[], count?: number) =>
  Response.json({ [field]: items, ...(count === undefined ? {} : { pagination: { count } }) })

describe("createBillSources", () => {
  const fetchMock = vi.fn<typeof fetch>()
  const requestedPaths = (): string[] =>
    fetchMock.mock.calls.map(([url]) => {
      const parsed = new URL(String(url))
      const offset = parsed.searchParams.get("offset")
      return `${parsed.pathname.replace("/v3", "")}${offset === null ? "" : `?offset=${offset}`}`
    })
  const cacheDirs: string[] = []
  const newCache = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "bill-cache-"))
    cacheDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock)
    vi.stubEnv("CONGRESS_API_KEY", "secret-key")
    vi.spyOn(console, "error").mockImplementation(() => {})
    fetchMock.mockReset()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await Promise.all(cacheDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it("lists a member's sponsored and cosponsored bills in one Congress and the issue's policy areas", async () => {
    fetchMock
      .mockResolvedValueOnce(page("sponsoredLegislation", [listed(119, 7), amendment, listed(119, 8, "Taxation"), listed(118, 3)]))
      .mockResolvedValueOnce(page("cosponsoredLegislation", [listed(119, 21, "Social Welfare"), listed(119, 22, null)]))

    const bills = await createBillSources(await newCache()).memberBills("A000001", 119, ["Health", "Social Welfare"])

    expect(bills).toEqual([
      {
        bill: { congress: 119, type: "hr", number: "7" },
        relation: "sponsored",
        title: "Bill 7",
        policyArea: "Health",
        introducedDate: "2026-03-01",
        latestAction: { date: "2026-03-02", text: "Referred to the Committee on Energy and Commerce." },
      },
      expect.objectContaining({ bill: { congress: 119, type: "hr", number: "21" }, relation: "cosponsored" }),
    ])
    expect(requestedPaths()).toEqual([
      "/member/A000001/sponsored-legislation?offset=0",
      "/member/A000001/cosponsored-legislation?offset=0",
    ])
  })

  it("stops paging once a newest-first list reaches an earlier Congress", async () => {
    const full = (congress: number, from: number) => Array.from({ length: 250 }, (_, index) => listed(congress, from + index))
    fetchMock
      .mockResolvedValueOnce(page("sponsoredLegislation", full(119, 0), 900))
      .mockResolvedValueOnce(page("sponsoredLegislation", [...full(119, 250).slice(0, 100), ...full(118, 350).slice(0, 150)], 900))
      .mockResolvedValueOnce(page("cosponsoredLegislation", []))

    const bills = await createBillSources(await newCache()).memberBills("A000001", 119, ["Health"])

    expect(bills).toHaveLength(350)
    expect(requestedPaths()).toEqual([
      "/member/A000001/sponsored-legislation?offset=0",
      "/member/A000001/sponsored-legislation?offset=250",
      "/member/A000001/cosponsored-legislation?offset=0",
    ])
  })

  it("reads every page when the list is not newest first, so no bill is missed", async () => {
    const mixed = Array.from({ length: 250 }, (_, index) => listed(index % 2 === 0 ? 118 : 119, index))
    fetchMock
      .mockResolvedValueOnce(page("sponsoredLegislation", mixed, 300))
      .mockResolvedValueOnce(page("sponsoredLegislation", [listed(119, 900), listed(117, 901)], 300))
      .mockResolvedValueOnce(page("cosponsoredLegislation", []))

    const bills = await createBillSources(await newCache()).memberBills("A000001", 119, ["Health"])

    expect(bills).toHaveLength(126)
    expect(requestedPaths()).toHaveLength(3)
  })

  it("gives a bill's latest summary as plain text, its cost estimates, cosponsors and whether it became law", async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          bill: {
            title: "Health Coverage Act",
            policyArea: { name: "Health" },
            latestAction: { actionDate: "2026-05-01", text: "Became Public Law No: 119-40." },
            cosponsors: { count: 31 },
            laws: [{ number: "119-40", type: "Public Law" }],
            cboCostEstimates: [
              { title: "H.R. 7, Health Coverage Act", pubDate: "2026-02-10T17:00:00Z", url: "https://www.cbo.gov/publication/1", description: "<p>As ordered reported &amp; amended</p>" },
            ],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          summaries: [
            { actionDate: "2026-04-01", updateDate: "2026-04-03", text: "<p><strong>Passed House</strong> version.</p>" },
            { actionDate: "2026-01-15", updateDate: "2026-01-20", text: "<p>Introduced version.</p>" },
          ],
        }),
      )

    const details = await createBillSources(await newCache()).billDetails({ congress: 119, type: "hr", number: "7" })

    expect(details).toEqual({
      bill: { congress: 119, type: "hr", number: "7" },
      title: "Health Coverage Act",
      policyArea: "Health",
      latestAction: { date: "2026-05-01", text: "Became Public Law No: 119-40." },
      cosponsors: 31,
      progress: "law",
      summary: "Passed House version.",
      costEstimates: [
        { title: "H.R. 7, Health Coverage Act", date: "2026-02-10T17:00:00Z", url: "https://www.cbo.gov/publication/1", description: "As ordered reported & amended" },
      ],
    })
    expect(requestedPaths()).toEqual(["/bill/119/hr/7", "/bill/119/hr/7/summaries"])
  })

  it("places a bill by how far it got: passed a chamber, reported or voted out by a committee, or only introduced", async () => {
    const bill = (extra: object) => Response.json({ bill: { title: "A bill", ...extra } })
    const noSummaries = () => Response.json({ summaries: [] })
    const actions = (...list: { actionCode?: string; text: string }[]) => Response.json({ actions: list })
    fetchMock
      .mockResolvedValueOnce(bill({}))
      .mockResolvedValueOnce(noSummaries())
      .mockResolvedValueOnce(actions({ text: "Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent." }))
      .mockResolvedValueOnce(bill({ committeeReports: [{ citation: "H. Rept. 119-331" }] }))
      .mockResolvedValueOnce(noSummaries())
      .mockResolvedValueOnce(actions({ actionCode: "5000", text: "Reported (Amended) by the Committee on Energy and Commerce." }))
      .mockResolvedValueOnce(bill({ committeeReports: [{ citation: "H. Rept. 119-12" }] }))
      .mockResolvedValueOnce(noSummaries())
      .mockResolvedValueOnce(actions({ actionCode: "8000", text: "On passage Passed by recorded vote." }))
      .mockResolvedValueOnce(bill({}))
      .mockResolvedValueOnce(noSummaries())
      .mockResolvedValueOnce(actions({ actionCode: "1000", text: "Introduced in House" }))
      .mockResolvedValueOnce(bill({}))
      .mockResolvedValueOnce(noSummaries())
      .mockResolvedValueOnce(actions({ actionCode: "H19000", text: "Ordered to be Reported by the Yeas and Nays: 46 - 0." }))
    const sources = createBillSources(await newCache())
    const progressOf = async (number: string) => (await sources.billDetails({ congress: 119, type: "hr", number }))?.progress

    const found = [await progressOf("1"), await progressOf("2"), await progressOf("3"), await progressOf("4"), await progressOf("5")]

    expect(found).toEqual(["passed-chamber", "reported", "passed-chamber", "introduced", "reported"])
  })

  it("lists the House's voting members of a Congress, by their latest term, with names in reading order and suffixes last", async () => {
    const member = (bioguideId: string, name: string, state: string, terms: { chamber: string; startYear: number }[]) => ({
      bioguideId,
      name,
      partyName: "Democratic",
      state,
      terms: { item: terms },
    })
    fetchMock.mockResolvedValueOnce(
      Response.json({
        members: [
          member("A000001", "Adams, Alma S.", "North Carolina", [{ chamber: "House of Representatives", startYear: 2014 }]),
          member("B000002", "Brown, Sherrod", "Ohio", [{ chamber: "Senate", startYear: 2007 }]),
          member("C000003", "Carter, John R., Jr.", "Texas", [{ chamber: "House of Representatives", startYear: 2003 }]),
          member("W000006", "Weber, Randy K. Sr.", "Texas", [{ chamber: "House of Representatives", startYear: 2013 }]),
          member("D000004", "Delegate, Dee", "Guam", [{ chamber: "House of Representatives", startYear: 2023 }]),
          member("E000005", "Moved, Eve", "Arizona", [
            { chamber: "House of Representatives", startYear: 2015 },
            { chamber: "Senate", startYear: 2025 },
          ]),
        ],
      }),
    )

    const roster = await createBillSources(await newCache()).houseRoster(119)

    expect(roster).toEqual([
      { bioguideId: "A000001", name: "Alma S. Adams", party: "Democratic" },
      { bioguideId: "C000003", name: "John R. Carter Jr.", party: "Democratic" },
      { bioguideId: "W000006", name: "Randy K. Weber Sr.", party: "Democratic" },
    ])
    expect(requestedPaths()).toEqual(["/member/congress/119?offset=0"])
  })

  it("answers from the cache on a second run, a missing bill included, without fetching again", async () => {
    const cache = await newCache()
    fetchMock.mockResolvedValueOnce(new Response("", { status: 404 }))

    expect(await createBillSources(cache).billDetails({ congress: 119, type: "hr", number: "404" })).toBeNull()
    expect(await createBillSources(cache).billDetails({ congress: 119, type: "hr", number: "404" })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readdir(cache)).toEqual(["bill_119_hr_404.json"])
  })

  it("asks again for an answer saved more than a week ago, or one whose file was cut short", async () => {
    const cache = await newCache()
    const file = path.join(cache, "bill_119_hr_404.json")
    fetchMock.mockImplementation(async () => new Response("", { status: 404 }))
    const lookUp = () => createBillSources(cache).billDetails({ congress: 119, type: "hr", number: "404" })

    await lookUp()
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(file, eightDaysAgo, eightDaysAgo)
    await lookUp()
    await writeFile(file, '{"bill":')
    await lookUp()
    await lookUp()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(await readdir(cache)).toEqual(["bill_119_hr_404.json"])
  })

  it("reads a bill's latest text from its public package and caches it", async () => {
    const cache = await newCache()
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          textVersions: [
            { date: "2025-11-10T05:00:00Z", formats: [{ url: "https://www.congress.gov/119/bills/hr6016/BILLS-119hr6016ih.htm" }] },
            { date: "2026-02-01T05:00:00Z", formats: [{ url: "https://www.congress.gov/119/bills/hr6016/BILLS-119hr6016rh.htm" }] },
          ],
        }),
      )
      .mockResolvedValueOnce(new Response("<html><p>Section 36B(b)(3) of the Internal Revenue Code is amended</p></html>"))

    const text = await createBillSources(cache).billText({ congress: 119, type: "hr", number: "6016" })
    const again = await createBillSources(cache).billText({ congress: 119, type: "hr", number: "6016" })

    expect([text, again]).toEqual(["Section 36B(b)(3) of the Internal Revenue Code is amended", "Section 36B(b)(3) of the Internal Revenue Code is amended"])
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://www.govinfo.gov/content/pkg/BILLS-119hr6016rh/html/BILLS-119hr6016rh.htm")
    expect(fetchMock.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("never writes the API key into the cache", async () => {
    const cache = await newCache()
    fetchMock
      .mockResolvedValueOnce(page("sponsoredLegislation", [listed(119, 7)]))
      .mockResolvedValueOnce(page("cosponsoredLegislation", []))

    await createBillSources(cache).memberBills("A000001", 119, ["Health"])

    expect((await readdir(cache)).join(" ")).not.toContain("secret-key")
    expect(fetchMock.mock.calls.every(([, init]) => new Headers(init?.headers).get("X-Api-Key") === "secret-key")).toBe(true)
  })
})
