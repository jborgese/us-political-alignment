import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { BILL_CACHE_DIR, createBillSources, type BillDetails } from "./billSources.ts"
import { BUILT_LABEL, buildRecord, isCitable, rosterSubjects, type BuiltRecord, type CandidateBill } from "./build.ts"
import { loadRatingSet, loadVotesConfig, pathsFor, type Key } from "./files.ts"
import { congressOn, type RollCall } from "./votes.ts"
import { createVoteSources, inSequence } from "./voteSources.ts"

type Subject = Key["subjects"][number]

export const TO_WORD_DIR = path.join(".cache", "to-word")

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
}

export interface BuildOutcome {
  added: Subject[]
  builds: MemberBuild[]
  toWord: BillToWord[]
  toWordFile: string
  written: string[]
}

interface Gathered {
  candidate: CandidateBill
  details: BillDetails
}

const writeJson = (file: string, value: unknown): Promise<void> => writeFile(file, `${JSON.stringify(value, null, 2)}\n`)

const billKey = ({ bill }: Pick<BillDetails, "bill">): string => `${bill.congress}-${bill.type}-${bill.number}`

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

const billPage = ({ bill }: Pick<BillDetails, "bill">): string =>
  `https://www.congress.gov/bill/${ordinal(bill.congress)}-congress/${BILL_PAGES[bill.type]}/${bill.number}`

const votesOf = (rollCalls: [string, RollCall | null][], bioguideId: string): Record<string, string | null> =>
  Object.fromEntries(
    rollCalls.flatMap(([eventId, rollCall]) =>
      rollCall === null ? [] : [[eventId, rollCall.members.find((member) => member.id === bioguideId)?.vote ?? null]],
    ),
  )

const toWordList = (gathered: Gathered[], builds: MemberBuild[]): BillToWord[] => {
  const keys = [...new Set(builds.flatMap((build) => build.record.unworded))].toSorted()
  return keys.flatMap((key) => {
    const found = gathered.find(({ candidate }) => candidate.key === key)
    return found
      ? [
          {
            key,
            title: found.candidate.title,
            summary: found.details.summary,
            costEstimates: found.details.costEstimates.map((estimate) => `${estimate.title}: ${estimate.description} (${estimate.url})`),
            sources: [billPage(found.details)],
          },
        ]
      : []
  })
}

export const buildRecords = async (
  root: string,
  categoryId: string,
  options: { write: boolean; all: boolean; now: Date },
): Promise<BuildOutcome> => {
  const [set, config] = await Promise.all([loadRatingSet(root, categoryId), loadVotesConfig(root)])
  const policyAreas = config.policyAreas[categoryId]
  if (!policyAreas) throw new Error(`votes.json lists no policy areas for ${categoryId}.`)
  const paths = pathsFor(root, categoryId)
  const { congress } = congressOn(options.now)
  const bills = createBillSources(path.join(root, BILL_CACHE_DIR))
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
  const rollCalls = await inSequence(withRollCalls, async (event): Promise<[string, RollCall | null]> => [
    event.id,
    await voteSources.rollCall("us-house", event.rollCall),
  ])
  const slotIds = set.category.slots.map((slot) => slot.id)
  const perMember = await inSequence(members, async (member) => {
    const listed = (await bills.memberBills(member.rollCallId, congress, policyAreas)).filter((item) =>
      isCitable({ type: item.bill.type, title: item.title }),
    )
    const gathered = (
      await inSequence(listed, async (item): Promise<Gathered[]> => {
        const details = await bills.billDetails(item.bill)
        if (details === null) return []
        const candidate: CandidateBill = {
          key: billKey(details),
          type: item.bill.type,
          title: item.title,
          relation: item.relation,
          progress: details.progress,
          cosponsors: details.cosponsors,
          hasEstimate: details.costEstimates.length > 0,
        }
        return [{ candidate, details }]
      })
    ).flat()
    const record = buildRecord(
      slotIds,
      events,
      votesOf(rollCalls, member.rollCallId),
      gathered.map(({ candidate }) => candidate),
      set.bills,
    )
    const file = path.join(paths.placements, researched.includes(member.id) ? `${member.id}.${BUILT_LABEL}.json` : `${member.id}.json`)
    return { build: { id: member.id, name: member.name, file, record }, gathered }
  })
  const builds = perMember.map(({ build }) => build)
  const toWord = toWordList(
    perMember.flatMap(({ gathered }) => gathered),
    builds,
  )
  const toWordFile = path.join(root, TO_WORD_DIR, `${categoryId}.json`)
  await mkdir(path.dirname(toWordFile), { recursive: true })
  await writeJson(toWordFile, toWord)
  if (!options.write) return { added, builds, toWord, toWordFile, written: [] }
  const ready = builds.filter((build) => build.record.unworded.length === 0)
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
    written: [...ready.map((build) => build.file), ...(added.length > 0 ? [paths.key] : [])],
  }
}
