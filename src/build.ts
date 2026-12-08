import { MAX_ITEMS_PER_PACKET, REACH, RELATIONS, wordedBills, type BillProgress, type Bills, type Key, type Reach, type WordedBill } from "./files.ts"
import { updateRecord, type RecordContent, type RecordItem, type VoteEvent } from "./votes.ts"

export const BUILT_LABEL = "built"
export const ROSTER_GROUP = "House members"

const CITABLE_TYPES = ["hr", "s", "hjres", "sjres"]
const OTHER_ACTS = ["amendment", "petition"]
const SPENDING_BILL = /appropriations/i
const ADVANCED: BillProgress[] = ["law", "passed-chamber", "reported"]
const MAX_COSPONSORSHIPS = 3
const VOTE_WAYS: Record<string, "for" | "against"> = { Yea: "for", Aye: "for", Nay: "against", No: "against" }

export type Relation = (typeof RELATIONS)[number]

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
  relation: Relation
  progress: BillProgress
  cosponsors: number
  reach?: Reach
  unsettled?: true
}

export interface BuiltRecord {
  content: RecordContent
  chosen: CandidateBill[]
  unworded: string[]
  unlabeled: string[]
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
  OTHER_ACTS.includes(bill.type) || (CITABLE_TYPES.includes(bill.type) && !SPENDING_BILL.test(bill.title))

const reachRank = (bill: CandidateBill): number => (bill.reach === undefined ? REACH.length : REACH.indexOf(bill.reach))

const capCosponsorships = (ranked: CandidateBill[]): CandidateBill[] => {
  const kept = ranked.filter((bill) => bill.relation === "cosponsored").slice(0, MAX_COSPONSORSHIPS)
  return ranked.filter((bill) => bill.relation !== "cosponsored" || kept.includes(bill))
}

const hasMoved = (bill: Pick<CandidateBill, "progress">): boolean => ADVANCED.includes(bill.progress)

export const rankTier = (bill: CandidateBill): number[] => [RELATIONS.indexOf(bill.relation), Number(!hasMoved(bill)), reachRank(bill)]

export const compareTiers = (a: number[], b: number[]): number => a.reduce((order, value, index) => order || value - (b[index] ?? 0), 0)

export const rankBills = (bills: CandidateBill[]): CandidateBill[] =>
  bills.toSorted((a, b) => compareTiers(rankTier(a), rankTier(b)) || b.cosponsors - a.cosponsors || a.key.localeCompare(b.key))

export const pickActs = (eligible: CandidateBill[], room: number): CandidateBill[] => capCosponsorships(rankBills(eligible)).slice(0, room)

const verbOf = (bill: CandidateBill): string => {
  if (bill.relation === "signed") return "Signed"
  if (bill.relation === "cosponsored") return "Cosponsored"
  return bill.type === "amendment" ? "Filed" : "Sponsored"
}

const billItem = (bill: CandidateBill, wording: WordedBill): RecordItem => ({
  slot: wording.slot,
  tier: "official_act",
  text: `${verbOf(bill)} ${wording.text}`,
  sources: wording.sources,
})

const sameWayAsVote = (wording: WordedBill | undefined, votes: Record<string, string | null>): boolean =>
  wording?.event?.ids.some((id) => VOTE_WAYS[votes[id] ?? ""] === wording.event?.way) ?? false

const citesSameProposal = (wording: WordedBill | undefined, keys: string[]): boolean =>
  wording?.sameAs !== undefined && keys.includes(wording.sameAs)

export const chooseActs = (
  candidates: CandidateBill[],
  wording: Bills,
  votes: Record<string, string | null>,
  room: number,
): { eligible: CandidateBill[]; chosen: CandidateBill[] } => {
  const worded = wordedBills(wording)
  const skipped = Object.keys(wording).filter((key) => !(key in worded))
  const kept = candidates.filter((bill) => !skipped.includes(bill.key))
  const keys = kept.map((bill) => bill.key)
  const eligible = kept.filter((bill) => !sameWayAsVote(worded[bill.key], votes) && !citesSameProposal(worded[bill.key], keys))
  return { eligible, chosen: pickActs(eligible, room) }
}

export const buildRecord = (
  slotIds: string[],
  events: VoteEvent[],
  votes: Record<string, string | null>,
  candidates: CandidateBill[],
  wording: Bills,
): BuiltRecord => {
  const stances = updateRecord({ items: [], emptySlots: slotIds }, events, votes, MAX_ITEMS_PER_PACKET).content
  const worded = wordedBills(wording)
  const { eligible, chosen } = chooseActs(candidates.filter(isCitable), wording, votes, MAX_ITEMS_PER_PACKET - stances.items.length)
  const unworded = chosen.filter((bill) => !(bill.key in worded)).map((bill) => bill.key)
  const unlabeled = eligible.filter((bill) => bill.reach === undefined || bill.unsettled).map((bill) => bill.key)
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
    unlabeled,
  }
}
