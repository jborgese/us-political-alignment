import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import process from "node:process"

import { z } from "zod"

import type { RosterMember } from "./build.ts"
import type { BillProgress } from "./files.ts"
import type { BillRef } from "./votes.ts"
import { congressApiKey, decodeXml, fetchWithLimit, getCongressJson, PAGE_SIZE, parseCongress } from "./voteSources.ts"

export const BILL_CACHE_DIR = path.join(".cache", "congress")
const CACHE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

export type BillRelation = "sponsored" | "cosponsored"

export interface BillAction {
  date: string
  text: string
}

export interface ListedBill {
  bill: BillRef
  relation: BillRelation
  title: string
  policyArea: string
  introducedDate: string
  latestAction: BillAction | null
}

export interface CostEstimate {
  title: string
  date: string
  url: string
  description: string
}

export interface BillDetails {
  bill: BillRef
  title: string
  policyArea: string | null
  latestAction: BillAction | null
  cosponsors: number
  progress: BillProgress
  summary: string | null
  costEstimates: CostEstimate[]
}

export interface BillSources {
  memberBills: (bioguideId: string, congress: number, policyAreas: string[]) => Promise<ListedBill[]>
  billDetails: (bill: BillRef) => Promise<BillDetails | null>
  billText: (bill: BillRef) => Promise<string | null>
  houseRoster: (congress: number) => Promise<RosterMember[]>
}

const actionSchema = z.object({ actionDate: z.string().nullish(), text: z.string().nullish() }).nullish()

const listedSchema = z.object({
  congress: z.number().nullish(),
  type: z.string().nullish(),
  number: z.union([z.string(), z.number()]).nullish(),
  title: z.string().nullish(),
  introducedDate: z.string().nullish(),
  policyArea: z.object({ name: z.string().nullish() }).nullish(),
  latestAction: actionSchema,
})

const memberListSchema = z.object({
  sponsoredLegislation: z.array(listedSchema).optional(),
  cosponsoredLegislation: z.array(listedSchema).optional(),
  pagination: z.object({ count: z.number().optional() }).optional(),
})

const billSchema = z.object({
  bill: z.object({
    title: z.string().default(""),
    policyArea: z.object({ name: z.string().nullish() }).nullish(),
    latestAction: actionSchema,
    cosponsors: z.object({ count: z.number() }).nullish(),
    laws: z.array(z.unknown()).nullish(),
    committeeReports: z.array(z.unknown()).nullish(),
    cboCostEstimates: z
      .array(
        z.object({
          title: z.string().default(""),
          pubDate: z.string().default(""),
          url: z.string().default(""),
          description: z.string().default(""),
        }),
      )
      .nullish(),
  }),
})

const termSchema = z.object({ chamber: z.string().nullish(), startYear: z.number().nullish() })

const rosterSchema = z.object({
  members: z
    .array(
      z.object({
        bioguideId: z.string(),
        name: z.string(),
        partyName: z.string().nullish(),
        state: z.string().nullish(),
        terms: z.union([z.object({ item: z.array(termSchema) }), z.array(termSchema)]).nullish(),
      }),
    )
    .default([]),
})

const HOUSE = "House of Representatives"
const NON_VOTING_JURISDICTIONS = [
  "District of Columbia",
  "Puerto Rico",
  "Guam",
  "American Samoa",
  "Northern Mariana Islands",
  "Virgin Islands",
]

const summariesSchema = z.object({
  summaries: z
    .array(z.object({ actionDate: z.string().nullish(), updateDate: z.string().nullish(), text: z.string().default("") }))
    .default([]),
})

const textVersionsSchema = z.object({
  textVersions: z
    .array(z.object({ date: z.string().nullish(), formats: z.array(z.object({ url: z.string() })).default([]) }))
    .default([]),
})

const TEXT_PACKAGE = /BILLS-\d+[a-z]+\d+[a-z]+/
const GOVINFO = "https://www.govinfo.gov/content/pkg"

const actionsSchema = z.object({
  actions: z.array(z.object({ actionCode: z.string().nullish(), text: z.string().default("") })).default([]),
})

const PASSED_CHAMBER_CODES = ["8000", "17000"]
const ORDERED_REPORTED_CODE = "H19000"

type Listed = z.infer<typeof listedSchema>
type RosterItem = z.infer<typeof rosterSchema>["members"][number]
type FoundBill = z.infer<typeof billSchema>["bill"]
type Summary = z.infer<typeof summariesSchema>["summaries"][number]
type Get = (route: string, query: Record<string, string>) => Promise<unknown>

interface ListScan {
  bioguideId: string
  relation: BillRelation
  congress: number
}

interface ListPosition {
  offset: number
  newestFirst: boolean
  lastCongress: number
}

const FIRST_PAGE: ListPosition = { offset: 0, newestFirst: true, lastCongress: Number.POSITIVE_INFINITY }

const cacheFile = (cacheDir: string, route: string, query: Record<string, string>): string =>
  path.join(
    cacheDir,
    `${[route.slice(1).replaceAll("/", "_"), ...Object.entries(query).map(([name, value]) => `${name}-${value}`)].join("_")}.json`,
  )

const isMissingFile = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT"

export const readCacheJson = async (file: string, maxAgeDays?: number): Promise<unknown> => {
  try {
    if (maxAgeDays !== undefined && Date.now() - (await stat(file)).mtimeMs > maxAgeDays * DAY_MS) return undefined
    return JSON.parse(await readFile(file, "utf8"))
  } catch (error) {
    if (error instanceof SyntaxError || isMissingFile(error)) return undefined
    throw error
  }
}

export const writeCacheFile = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true })
  const unfinished = `${file}.${process.pid}.unfinished`
  await writeFile(unfinished, text)
  await rename(unfinished, file)
}

const cachedGet =
  (cacheDir: string, key: string): Get =>
  async (route, query) => {
    const file = cacheFile(cacheDir, route, query)
    const saved = await readCacheJson(file, CACHE_DAYS)
    if (saved !== undefined) return saved
    const fetched = await getCongressJson(key, route, query)
    await writeCacheFile(file, JSON.stringify(fetched))
    return fetched
  }

const cachedText = async (cacheDir: string, name: string, url: string): Promise<string | null> => {
  const file = path.join(cacheDir, `${name}.txt`)
  const saved = await readFile(file, "utf8").catch((error: unknown) => {
    if (isMissingFile(error)) return undefined
    throw error
  })
  if (saved !== undefined) return saved
  const response = await fetchWithLimit(new URL(url))
  if (!response.ok) return null
  const text = plainText(await response.text())
  await writeCacheFile(file, text)
  return text
}

const plainText = (html: string): string =>
  decodeXml(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim()

const toAction = (action: z.infer<typeof actionSchema>): BillAction | null =>
  action?.text ? { date: action.actionDate ?? "", text: action.text } : null

const progressOf = async (get: Get, route: string, bill: FoundBill): Promise<BillProgress> => {
  if ((bill.laws ?? []).length > 0) return "law"
  const actionsRoute = `${route}/actions`
  const actions =
    parseCongress(actionsSchema, await get(actionsRoute, { limit: String(PAGE_SIZE) }), actionsRoute)?.actions ?? []
  const passed = actions.some(
    (action) => PASSED_CHAMBER_CODES.includes(action.actionCode ?? "") || /^Passed\/agreed to in (House|Senate)/.test(action.text),
  )
  if (passed) return "passed-chamber"
  const votedOut = actions.some((action) => action.actionCode === ORDERED_REPORTED_CODE || /^Ordered to be Reported/.test(action.text))
  return (bill.committeeReports ?? []).length > 0 || votedOut ? "reported" : "introduced"
}

const NAME_SUFFIX = /\s+(Jr\.|Sr\.|II|III|IV)$/

export const rosterName = (name: string): string => {
  const [last, first = "", ...suffix] = name.split(", ")
  const unseparated = first.match(NAME_SUFFIX)?.[1]
  return [first.replace(NAME_SUFFIX, ""), last, unseparated, ...suffix].filter(Boolean).join(" ")
}

const currentChamber = ({ terms }: RosterItem): string | null | undefined =>
  (Array.isArray(terms) ? terms : (terms?.item ?? [])).toSorted((a, b) => (b.startYear ?? 0) - (a.startYear ?? 0))[0]?.chamber

const rosterPages = async (get: Get, congress: number, offset = 0): Promise<RosterItem[]> => {
  const route = `/member/congress/${congress}`
  const query = { currentMember: "true", limit: String(PAGE_SIZE), offset: String(offset) }
  const members = parseCongress(rosterSchema, await get(route, query), route)?.members ?? []
  return members.length < PAGE_SIZE ? members : [...members, ...(await rosterPages(get, congress, offset + PAGE_SIZE))]
}

const memberList = async (get: Get, scan: ListScan, position: ListPosition): Promise<Listed[]> => {
  const route = `/member/${scan.bioguideId}/${scan.relation}-legislation`
  const query = { limit: String(PAGE_SIZE), offset: String(position.offset) }
  const page = parseCongress(memberListSchema, await get(route, query), route)
  const items = (scan.relation === "sponsored" ? page?.sponsoredLegislation : page?.cosponsoredLegislation) ?? []
  const congresses = items.flatMap((item) => (item.congress ? [item.congress] : []))
  const newestFirst =
    position.newestFirst &&
    congresses.every((congress, index) => congress <= (index === 0 ? position.lastCongress : congresses[index - 1]))
  const pastScan = newestFirst && (congresses.at(-1) ?? scan.congress) < scan.congress
  const lastPage = items.length < PAGE_SIZE || position.offset + PAGE_SIZE >= (page?.pagination?.count ?? Number.POSITIVE_INFINITY)
  if (lastPage || pastScan) return items
  const next = { offset: position.offset + PAGE_SIZE, newestFirst, lastCongress: congresses.at(-1) ?? position.lastCongress }
  return [...items, ...(await memberList(get, scan, next))]
}

const toListed =
  (relation: BillRelation) =>
  (item: Listed): ListedBill[] =>
    item.congress && item.type && item.number !== null && item.number !== undefined && item.policyArea?.name
      ? [
          {
            bill: { congress: item.congress, type: item.type.toLowerCase(), number: String(item.number) },
            relation,
            title: item.title ?? "",
            policyArea: item.policyArea.name,
            introducedDate: item.introducedDate ?? "",
            latestAction: toAction(item.latestAction),
          },
        ]
      : []

const latestSummary = (summaries: Summary[]): string | null => {
  const latest = summaries
    .toSorted((a, b) => (a.actionDate ?? "").localeCompare(b.actionDate ?? "") || (a.updateDate ?? "").localeCompare(b.updateDate ?? ""))
    .at(-1)
  return latest ? plainText(latest.text) || null : null
}

export const createBillSources = (cacheDir: string): BillSources => {
  const get = cachedGet(cacheDir, congressApiKey())
  const listed = async (scan: ListScan, policyAreas: string[]): Promise<ListedBill[]> =>
    (await memberList(get, scan, FIRST_PAGE))
      .filter((item) => item.congress === scan.congress && policyAreas.includes(item.policyArea?.name ?? ""))
      .flatMap(toListed(scan.relation))
  return {
    memberBills: async (bioguideId, congress, policyAreas) => [
      ...(await listed({ bioguideId, relation: "sponsored", congress }, policyAreas)),
      ...(await listed({ bioguideId, relation: "cosponsored", congress }, policyAreas)),
    ],
    houseRoster: async (congress) =>
      (await rosterPages(get, congress))
        .filter((member) => currentChamber(member) === HOUSE && !NON_VOTING_JURISDICTIONS.includes(member.state ?? ""))
        .map((member) => ({ bioguideId: member.bioguideId, name: rosterName(member.name), party: member.partyName ?? null })),
    billText: async (bill) => {
      const route = `/bill/${bill.congress}/${bill.type}/${bill.number}/text`
      const versions = parseCongress(textVersionsSchema, await get(route, {}), route)?.textVersions ?? []
      const latest = versions
        .toSorted((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
        .flatMap((version) => version.formats.flatMap((format) => format.url.match(TEXT_PACKAGE) ?? []))
        .at(0)
      return latest ? cachedText(cacheDir, latest, `${GOVINFO}/${latest}/html/${latest}.htm`) : null
    },
    billDetails: async (bill) => {
      const route = `/bill/${bill.congress}/${bill.type}/${bill.number}`
      const found = parseCongress(billSchema, await get(route, {}), route)
      if (found === null) return null
      const summariesRoute = `${route}/summaries`
      const summaries = parseCongress(summariesSchema, await get(summariesRoute, {}), summariesRoute)
      return {
        bill,
        title: found.bill.title,
        policyArea: found.bill.policyArea?.name ?? null,
        latestAction: toAction(found.bill.latestAction),
        cosponsors: found.bill.cosponsors?.count ?? 0,
        progress: await progressOf(get, route, found.bill),
        summary: latestSummary(summaries?.summaries ?? []),
        costEstimates: (found.bill.cboCostEstimates ?? []).map((estimate) => ({
          title: estimate.title,
          date: estimate.pubDate,
          url: estimate.url,
          description: plainText(estimate.description),
        })),
      }
    },
  }
}
