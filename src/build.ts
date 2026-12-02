import { MAX_ITEMS_PER_PACKET, wordedBills, type BillProgress, type Bills, type Key, type WordedBill } from "./files.ts"
import { updateRecord, type RecordContent, type RecordItem, type VoteEvent } from "./votes.ts"

export const BUILT_LABEL = "built"
export const ROSTER_GROUP = "House members"

const CITABLE_TYPES = ["hr", "s", "hjres", "sjres"]
const SPENDING_BILL = /appropriations/i
const ADVANCED: BillProgress[] = ["law", "passed-chamber", "reported"]
const MAX_COSPONSORSHIPS = 3

type Subject = Key["subjects"][number]

export interface RosterMember {
  bioguideId: string
  name: string
  party: string | null
}

export interface CandidateBill {
  key: string
  type: string
  title: string
  relation: "sponsored" | "cosponsored"
  progress: BillProgress
  cosponsors: number
  hasEstimate: boolean
}

export interface BuiltRecord {
  content: RecordContent
  chosen: CandidateBill[]
  unworded: string[]
}

const idNumber = (id: string): number => Number(id.match(/^s(\d+)$/)?.[1] ?? 0)

export const rosterSubjects = (key: Key, roster: RosterMember[]): Subject[] => {
  const known = key.subjects.flatMap((subject) => (subject.rollCallId ? [subject.rollCallId] : []))
  const next = Math.max(0, ...key.subjects.map((subject) => idNumber(subject.id))) + 1
  return roster
    .filter((member) => !known.includes(member.bioguideId))
    .toSorted((a, b) => a.bioguideId.localeCompare(b.bioguideId))
    .map((member, index): Subject => ({
      id: `s${String(next + index).padStart(2, "0")}`,
      name: member.name,
      kind: "member",
      group: ROSTER_GROUP,
      ...(member.party ? { party: member.party } : {}),
      legislature: "us-house",
      aliases: [],
      rollCallId: member.bioguideId,
    }))
}

export const isCitable = (bill: Pick<CandidateBill, "type" | "title">): boolean =>
  CITABLE_TYPES.includes(bill.type) && !SPENDING_BILL.test(bill.title)

const tierOf = (bill: CandidateBill): number =>
  (bill.relation === "sponsored" ? 0 : 2) + (ADVANCED.includes(bill.progress) ? 0 : 1)

const capCosponsorships = (ranked: CandidateBill[]): CandidateBill[] => {
  const kept = ranked.filter((bill) => bill.relation === "cosponsored").slice(0, MAX_COSPONSORSHIPS)
  return ranked.filter((bill) => bill.relation === "sponsored" || kept.includes(bill))
}

export const rankBills = (bills: CandidateBill[]): CandidateBill[] =>
  bills.toSorted(
    (a, b) =>
      tierOf(a) - tierOf(b) ||
      ADVANCED.indexOf(a.progress) - ADVANCED.indexOf(b.progress) ||
      Number(b.hasEstimate) - Number(a.hasEstimate) ||
      b.cosponsors - a.cosponsors ||
      a.key.localeCompare(b.key),
  )

const billItem = (bill: CandidateBill, wording: WordedBill): RecordItem => ({
  slot: wording.slot,
  tier: "official_act",
  text: `${bill.relation === "sponsored" ? "Sponsored" : "Cosponsored"} ${wording.text}`,
  sources: wording.sources,
})

export const buildRecord = (
  slotIds: string[],
  events: VoteEvent[],
  votes: Record<string, string | null>,
  candidates: CandidateBill[],
  wording: Bills,
): BuiltRecord => {
  const stances = updateRecord({ items: [], emptySlots: slotIds }, events, votes, MAX_ITEMS_PER_PACKET).content
  const worded = wordedBills(wording)
  const skipped = Object.keys(wording).filter((key) => !(key in worded))
  const chosen = capCosponsorships(rankBills(candidates.filter((bill) => isCitable(bill) && !skipped.includes(bill.key)))).slice(
    0,
    MAX_ITEMS_PER_PACKET - stances.items.length,
  )
  const unworded = chosen.filter((bill) => !(bill.key in worded)).map((bill) => bill.key)
  const items = [...stances.items, ...chosen.flatMap((bill) => (bill.key in worded ? [billItem(bill, worded[bill.key])] : []))]
  const filled = items.map((item) => item.slot ?? events.find((event) => event.id === item.event)?.slot)
  const emptySlots = slotIds.filter((slot) => !filled.includes(slot))
  return {
    content: {
      items,
      ...(emptySlots.length > 0 ? { emptySlots } : {}),
      ...((stances.noPosition ?? []).length > 0 ? { noPosition: stances.noPosition } : {}),
    },
    chosen,
    unworded,
  }
}
