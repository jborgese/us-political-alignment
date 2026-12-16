import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { BILL_CACHE_DIR, createBillSources, readCacheJson, writeCacheFile, type BillSources, type ListedBill } from "./billSources.ts"
import { BUILT_LABEL, buildRecord, isCitable, rosterSubjects, type BuiltRecord, type CandidateBill } from "./build.ts"
import { buildLabelSystemPrompt, labelPromptHash, labelTextOf } from "./comparisons.ts"
import {
  loadAmendments,
  loadLabelDraws,
  loadLabels,
  loadRatingSet,
  loadVotesConfig,
  pathsFor,
  refuseOtherLabelWording,
  unsettledKeys,
  wordedBills,
  type Amendments,
  type Bills,
  type Key,
  type Labels,
} from "./files.ts"
import { congressOn, type RollCall, type RollCallRef } from "./votes.ts"
import { createVoteSources, inSequence, isNoAnswer, noAnswerError, type VoteSources } from "./voteSources.ts"

type Subject = Key["subjects"][number]

export const TO_WORD_DIR = path.join(".cache", "to-word")
export const TO_LABEL_DIR = path.join(".cache", "to-label")
export const TO_FETCH_DIR = path.join(".cache", "to-fetch")
const FEWEST_HOUSE_VOTERS = 400

export interface MemberBuild {
  id: string
  name: string
  file: string
  record: BuiltRecord
}

export interface BillToWord {
  key: string
  title: string
  summary: string | null
  costEstimates: string[]
  sources: string[]
  events?: string[]
}

export interface BillToLabel {
  key: string
  title: string
  text: string | null
}

export interface BuildOutcome {
  added: Subject[]
  builds: MemberBuild[]
  toWord: BillToWord[]
  toWordFile: string
  toLabel: BillToLabel[]
  toLabelFile: string
  written: string[]
  missing: Missing
  toFetchFile: string
}

export interface Missing {
  rollCalls: string[]
  members: string[]
  texts: string[]
}

export interface Gathered {
  candidate: CandidateBill
  word: Omit<BillToWord, "key">
  bill?: ListedBill["bill"]
}

const writeJson = (file: string, value: unknown): Promise<void> => writeFile(file, `${JSON.stringify(value, null, 2)}\n`)

type Fetched<Value> = { value: Value } | { missing: string }

const unlessNoAnswer = async <Value>(what: string, load: () => Promise<Value>): Promise<Fetched<Value>> => {
  try {
    return { value: await load() }
  } catch (error) {
    if (!isNoAnswer(error)) throw error
    console.error(`Skipping ${what} for now: ${error.message}`)
    return { missing: `${what}: ${error.message}` }
  }
}

const missingOf = <Value>(fetched: Fetched<Value>[]): string[] => fetched.flatMap((item) => ("missing" in item ? [item.missing] : []))

const valuesOf = <Value>(fetched: Fetched<Value>[]): Value[] => fetched.flatMap((item) => ("value" in item ? [item.value] : []))

const savedRollCall = async (cacheDir: string, sources: VoteSources, ref: RollCallRef): Promise<RollCall> => {
  const name = `${ref.congress}-${ref.session}-${ref.number}`
  const file = path.join(cacheDir, `roll-call_us-house_${ref.congress}_${ref.session}_${ref.number}.json`)
  const saved = await readCacheJson(file)
  if (saved !== undefined) return saved as RollCall
  const rollCall = await sources.rollCall("us-house", ref)
  if (rollCall === null) throw new Error(`Congress.gov has no House roll call ${name}. Fix the event in events/ that names it.`)
  if (rollCall.members.length < FEWEST_HOUSE_VOTERS) throw noAnswerError(`api.congress.gov sent only ${rollCall.members.length} members`)
  await writeCacheFile(file, JSON.stringify(rollCall))
  return rollCall
}

const billKey = (bill: ListedBill["bill"]): string => `${bill.congress}-${bill.type}-${bill.number}`

const BILL_PAGES: Record<string, string> = {
  hr: "house-bill",
  s: "senate-bill",
  hjres: "house-joint-resolution",
  sjres: "senate-joint-resolution",
}

const ordinal = (number: number): string => {
  const teen = number % 100 >= 11 && number % 100 <= 13
  return `${number}${teen ? "th" : (["th", "st", "nd", "rd"][number % 10] ?? "th")}`
}

const billPage = (bill: ListedBill["bill"]): string =>
  `https://www.congress.gov/bill/${ordinal(bill.congress)}-congress/${BILL_PAGES[bill.type]}/${bill.number}`

const votesOf = (rollCalls: [string, RollCall | null][], bioguideId: string): Record<string, string | null> =>
  Object.fromEntries(
    rollCalls.flatMap(([eventId, rollCall]) =>
      rollCall === null ? [] : [[eventId, rollCall.members.find((member) => member.id === bioguideId)?.vote ?? null]],
    ),
  )

const firstOf = (gathered: Gathered[], key: string): Gathered | undefined => gathered.find(({ candidate }) => candidate.key === key)

const toWordList = (gathered: Gathered[], builds: MemberBuild[]): BillToWord[] =>
  [...new Set(builds.flatMap((build) => build.record.unworded))].toSorted().flatMap((key) => {
    const found = firstOf(gathered, key)
    return found ? [{ key, ...found.word }] : []
  })

const labelText = async (bills: BillSources, summary: string | null, bill: ListedBill["bill"] | undefined): Promise<string | null> =>
  summary ?? (bill ? labelTextOf(await bills.billText(bill)) : null)

const toLabelList = async (bills: BillSources, gathered: Gathered[], builds: MemberBuild[]): Promise<Fetched<BillToLabel>[]> =>
  inSequence([...new Set(builds.flatMap((build) => build.record.unlabeled))].toSorted(), async (key): Promise<Fetched<BillToLabel>[]> => {
    const found = firstOf(gathered, key)
    if (!found) return []
    return [
      await unlessNoAnswer(`the text of ${key}`, async () => ({
        key,
        title: found.word.title,
        text: await labelText(bills, found.word.summary, found.bill),
      })),
    ]
  }).then((lists) => lists.flat())

const BILL_KEY_PARTS = /^(\d+)-([a-z]+)-(\d+)$/

export const labelRequestFor = async (
  { bills, amendments }: Pick<ActSources, "bills" | "amendments">,
  key: string,
): Promise<BillToLabel | null> => {
  const amendment = amendments[key]
  if (amendment) return { key, title: amendment.summary, text: amendment.summary }
  const parts = BILL_KEY_PARTS.exec(key)
  if (parts === null) return null
  const [, congress, type, number] = parts
  const details = await bills.billDetails({ congress: Number(congress), type, number })
  return details === null ? null : { key, title: details.title, text: await labelText(bills, details.summary, details.bill) }
}

export const buildLabelRequests = async (root: string, keys: string[]): Promise<BillToLabel[]> => {
  if (keys.length === 0) return []
  const sources = { bills: createBillSources(path.join(root, BILL_CACHE_DIR)), amendments: await loadAmendments(root) }
  const built = await inSequence(keys, async (key) => ({ key, request: await labelRequestFor(sources, key) }))
  const unbuilt = built.filter(({ request }) => request === null).map(({ key }) => key)
  if (unbuilt.length > 0) throw new Error(`Could not build the text of: ${unbuilt.join(", ")}`)
  return built.flatMap(({ request }) => (request === null ? [] : [request]))
}

const amendmentsOf = (amendments: Amendments, bioguideId: string): Gathered[] =>
  Object.entries(amendments).flatMap(([key, amendment]): Gathered[] => {
    const relation = amendment.sponsor === bioguideId ? "sponsored" : amendment.cosponsors?.includes(bioguideId) ? "cosponsored" : null
    if (relation === null) return []
    const candidate: CandidateBill = {
      key,
      type: "amendment",
      title: amendment.summary,
      relation,
      progress: amendment.adopted ? "passed-chamber" : "introduced",
      cosponsors: amendment.cosponsors?.length ?? 0,
    }
    return [{ candidate, word: { title: amendment.summary, summary: amendment.summary, costEstimates: [], sources: amendment.sources, ...(amendment.events ? { events: amendment.events } : {}) } }]
  })

const petitionsOf = (bills: Bills, bioguideId: string): Gathered[] =>
  Object.entries(wordedBills(bills)).flatMap(([key, entry]): Gathered[] =>
    entry.signers?.includes(bioguideId)
      ? [
          {
            candidate: { key, type: "petition", title: entry.text, relation: "signed", progress: entry.progress, cosponsors: entry.signers.length },
            word: { title: entry.text, summary: null, costEstimates: [], sources: entry.sources },
          },
        ]
      : [],
  )

const inArea = async (bills: BillSources, item: ListedBill, policyAreas: string[], textAreas: Record<string, string>): Promise<boolean> => {
  if (policyAreas.includes(item.policyArea)) return true
  const pattern = textAreas[item.policyArea]
  return pattern !== undefined && new RegExp(pattern).test((await bills.billText(item.bill)) ?? "")
}

export interface ActSources {
  bills: BillSources
  congress: number
  policyAreas: string[]
  textAreas: Record<string, string>
  amendments: Amendments
  wording: Bills
}

export const gatherActs = async (sources: ActSources, bioguideId: string): Promise<Gathered[]> => {
  const { bills, congress, policyAreas, textAreas } = sources
  const listed = (await bills.memberBills(bioguideId, congress, [...policyAreas, ...Object.keys(textAreas)])).filter((item) =>
    isCitable({ type: item.bill.type, title: item.title }),
  )
  const billsGathered = (
    await inSequence(listed, async (item): Promise<Gathered[]> => {
      if (!(await inArea(bills, item, policyAreas, textAreas))) return []
      const details = await bills.billDetails(item.bill)
      if (details === null) return []
      const candidate: CandidateBill = {
        key: billKey(details.bill),
        type: item.bill.type,
        title: item.title,
        relation: item.relation,
        progress: details.progress,
        cosponsors: details.cosponsors,
      }
      const word = {
        title: item.title,
        summary: details.summary,
        costEstimates: details.costEstimates.map((estimate) => `${estimate.title}: ${estimate.description} (${estimate.url})`),
        sources: [billPage(details.bill)],
      }
      return [{ candidate, word, bill: details.bill }]
    })
  ).flat()
  return [...billsGathered, ...amendmentsOf(sources.amendments, bioguideId), ...petitionsOf(sources.wording, bioguideId)]
}

export const withReach =
  (classes: Labels, wording: Bills, unsettled: string[] = []) =>
  (found: Gathered): Gathered => {
    const reach = classes[found.candidate.key] ?? wordedBills(wording)[found.candidate.key]?.reach
    const candidate = {
      ...found.candidate,
      ...(reach ? { reach } : {}),
      ...(unsettled.includes(found.candidate.key) ? { unsettled: true as const } : {}),
    }
    return { ...found, candidate }
  }

export const buildRecords = async (
  root: string,
  categoryId: string,
  options: { write: boolean; all: boolean; now: Date },
): Promise<BuildOutcome> => {
  const [set, config] = await Promise.all([loadRatingSet(root, categoryId), loadVotesConfig(root)])
  const policyAreas = config.policyAreas[categoryId]
  if (!policyAreas) throw new Error(`votes.json lists no policy areas for ${categoryId}.`)
  const textAreas = config.textAreas[categoryId] ?? {}
  const paths = pathsFor(root, categoryId)
  const [amendments, labels, draws] = await Promise.all([loadAmendments(root), loadLabels(paths.labels), loadLabelDraws(paths.labelDraws)])
  if (draws.length > 0 || Object.keys(labels).length > 0) {
    refuseOtherLabelWording(categoryId, draws, labels, labelPromptHash(buildLabelSystemPrompt(categoryId, set.category)))
  }
  const unsettled = unsettledKeys(draws)
  const { congress } = congressOn(options.now)
  const cacheDir = path.join(root, BILL_CACHE_DIR)
  const bills = createBillSources(cacheDir)
  const actSources: ActSources = { bills, congress, policyAreas, textAreas, amendments, wording: set.bills }
  const added = options.all ? rosterSubjects(set.key, await bills.houseRoster(congress)) : []
  const researched = set.packets.map((packet) => packet.id)
  const members = [...set.key.subjects, ...added].flatMap((subject) =>
    subject.kind === "member" &&
    subject.legislature === "us-house" &&
    subject.rollCallId &&
    !subject.provisional &&
    (options.all || researched.includes(subject.id))
      ? [{ ...subject, rollCallId: subject.rollCallId }]
      : [],
  )
  const events = set.legislatures.find((legislature) => legislature.id === "us-house")?.events ?? []
  const withRollCalls = events.flatMap((event) => (event.rollCall ? [{ ...event, rollCall: event.rollCall }] : []))
  const voteSources = createVoteSources()
  const fetchedRollCalls = await inSequence(withRollCalls, (event) =>
    unlessNoAnswer(`roll call ${event.rollCall.congress}-${event.rollCall.session}-${event.rollCall.number}`, () =>
      savedRollCall(cacheDir, voteSources, event.rollCall),
    ),
  )
  const fetchedActs = await inSequence(members, async (member) => ({
    member,
    acts: await unlessNoAnswer(`${member.name} (${member.id})`, () => gatherActs(actSources, member.rollCallId)),
  }))
  const toWordFile = path.join(root, TO_WORD_DIR, `${categoryId}.json`)
  const toLabelFile = path.join(root, TO_LABEL_DIR, `${categoryId}.json`)
  const toFetchFile = path.join(root, TO_FETCH_DIR, `${categoryId}.json`)
  const saveMissing = async (missing: Missing): Promise<Missing> => {
    await mkdir(path.dirname(toFetchFile), { recursive: true })
    await writeJson(toFetchFile, missing)
    return missing
  }
  const fetchMissing = { rollCalls: missingOf(fetchedRollCalls), members: missingOf(fetchedActs.map(({ acts }) => acts)) }
  if (fetchMissing.rollCalls.length > 0) {
    const missing = await saveMissing({ ...fetchMissing, texts: [] })
    return { added, builds: [], toWord: [], toWordFile, toLabel: [], toLabelFile, written: [], missing, toFetchFile }
  }
  const rollCalls = withRollCalls.flatMap((event, index): [string, RollCall][] => {
    const fetched = fetchedRollCalls[index]
    return "value" in fetched ? [[event.id, fetched.value]] : []
  })
  const slotIds = set.category.slots.map((slot) => slot.id)
  const perMember = fetchedActs.flatMap(({ member, acts }) => {
    if (!("value" in acts)) return []
    const gathered = acts.value.map(withReach(labels, set.bills, unsettled))
    const record = buildRecord(
      slotIds,
      events,
      votesOf(rollCalls, member.rollCallId),
      gathered.map(({ candidate }) => candidate),
      set.bills,
    )
    const file = path.join(paths.placements, researched.includes(member.id) ? `${member.id}.${BUILT_LABEL}.json` : `${member.id}.json`)
    return [{ build: { id: member.id, name: member.name, file, record }, gathered }]
  })
  const builds = perMember.map(({ build }) => build)
  const toWord = toWordList(
    perMember.flatMap(({ gathered }) => gathered),
    builds,
  )
  await mkdir(path.dirname(toWordFile), { recursive: true })
  await writeJson(toWordFile, toWord)
  const labelTexts = await toLabelList(
    bills,
    perMember.flatMap(({ gathered }) => gathered),
    builds,
  )
  const toLabel = valuesOf(labelTexts)
  const missing = await saveMissing({ ...fetchMissing, texts: missingOf(labelTexts) })
  await mkdir(path.dirname(toLabelFile), { recursive: true })
  await writeJson(toLabelFile, toLabel)
  if (!options.write) return { added, builds, toWord, toWordFile, toLabel, toLabelFile, written: [], missing, toFetchFile }
  const ready = builds.filter((build) => build.record.unworded.length === 0 && build.record.unlabeled.length === 0)
  await mkdir(paths.placements, { recursive: true })
  await inSequence(ready, (build) => writeJson(build.file, build.record.content))
  if (added.length > 0) {
    const key = JSON.parse(await readFile(paths.key, "utf8")) as { subjects: unknown[] }
    await writeJson(paths.key, { ...key, subjects: [...key.subjects, ...added] })
  }
  return {
    added,
    builds,
    toWord,
    toWordFile,
    toLabel,
    toLabelFile,
    written: [...ready.map((build) => build.file), ...(added.length > 0 ? [paths.key] : [])],
    missing,
    toFetchFile,
  }
}
