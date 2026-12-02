import { readFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

import { BILL_CACHE_DIR, createBillSources } from "./billSources.ts"
import { chooseActs, compareTiers, hasMoved, isCitable, MAX_COSPONSORSHIPS, rankTier, type CandidateBill } from "./build.ts"
import { loadAmendments, loadRatingSet, loadResearch, loadVotesConfig, MAX_ITEMS_PER_PACKET, pathsFor, wordedBills, type Research } from "./files.ts"
import { gatherActs, withReach, type ActSources } from "./recordBuilder.ts"
import { congressOn } from "./votes.ts"
import { inSequence } from "./voteSources.ts"

export const RESEARCH_ACT_TYPE = "research"
const EXACT_LABEL = "exact"

export interface PacketItem {
  event?: string
  stance?: string
  tier?: string
  sources?: string[]
}

export interface ActSourcesOf {
  key: string
  sources: string[]
}

export interface MemberPicks {
  id: string
  name: string
  hasPacket: boolean
  problems: string[]
  unclassed: string[]
}

const finalVote = (stance: string): string | null => {
  const lastFor = stance.toLowerCase().lastIndexOf("voted for")
  const lastAgainst = stance.toLowerCase().lastIndexOf("voted against")
  if (lastFor < 0 && lastAgainst < 0) return null
  return lastFor > lastAgainst ? "Yea" : "Nay"
}

export const stanceVotes = (items: PacketItem[]): Record<string, string | null> =>
  Object.fromEntries(items.flatMap((item) => (item.event === undefined ? [] : [[item.event, finalVote(item.stance ?? "")]])))

export const identifyingSources = (acts: ActSourcesOf[]): Map<string, string> => {
  const owners = acts.flatMap(({ key, sources }) => [...new Set(sources)].map((source) => [source, key] as const))
  return new Map(owners.filter(([source]) => owners.filter(([other]) => other === source).length === 1))
}

export const researchActs = (research: Research, memberId: string): CandidateBill[] =>
  (research.acts[memberId] ?? []).map((act) => ({
    key: act.source,
    type: RESEARCH_ACT_TYPE,
    title: act.source,
    relation: act.relation,
    progress: act.progress,
    cosponsors: 0,
    reach: act.reach,
  }))

const isAct = (item: PacketItem): boolean => item.event === undefined && item.tier === "official_act"

export const pickProblems = (
  items: PacketItem[],
  chosen: CandidateBill[],
  identify: Map<string, string>,
  sameAs: Record<string, string>,
): string[] => {
  const keysOf = (item: PacketItem): string[] => {
    const found = (item.sources ?? []).flatMap((source) => identify.get(source) ?? [])
    return [...new Set([...found, ...found.flatMap((key) => sameAs[key] ?? [])])]
  }
  const acts = items.flatMap((item, index) => (isAct(item) ? [{ index, keys: keysOf(item) }] : []))
  const pickedOf = (keys: string[]): CandidateBill | undefined => chosen.find((bill) => keys.includes(bill.key))
  const missing = chosen.filter((bill) => !acts.some(({ keys }) => keys.includes(bill.key))).map((bill) => `Missing ${bill.key}`)
  const unpicked = acts
    .filter(({ keys }) => pickedOf(keys) === undefined)
    .map(({ index, keys }) => `Item ${index + 1} is not one the rule picks${keys.length > 0 ? ` (${keys.join(", ")})` : ""}`)
  const tiers = acts.flatMap(({ index, keys }) => {
    const bill = pickedOf(keys)
    return bill ? [{ index, tier: rankTier(bill) }] : []
  })
  const misordered = tiers
    .slice(1)
    .filter(({ tier }, position) => compareTiers(tiers[position].tier, tier) > 0)
    .map(({ index }) => `Item ${index + 1} ranks ahead of the act before it`)
  const lastAct = Math.max(-1, ...acts.map(({ index }) => index))
  const firstStatement = items.findIndex((item) => item.tier === "statement")
  const misplaced = items.flatMap((item, index) =>
    (item.tier === "influence" || item.tier === "statement") && index < lastAct
      ? [`Item ${index + 1} (${item.tier}) comes before an official act`]
      : item.tier === "influence" && firstStatement >= 0 && index > firstStatement
        ? [`Item ${index + 1} (influence) comes after a statement`]
        : [],
  )
  return [...missing, ...unpicked, ...misordered, ...misplaced]
}

export const unclassedDeciders = (eligible: CandidateBill[], room: number): string[] => {
  const own = eligible.filter((bill) => bill.relation === "sponsored")
  const cosponsored = eligible.filter((bill) => bill.relation === "cosponsored")
  const cosponsorSlots = Math.max(0, Math.min(MAX_COSPONSORSHIPS, room - own.length))
  const movedCount = cosponsored.filter(hasMoved).length
  const petitionSlots = room - own.length - Math.min(cosponsored.length, cosponsorSlots)
  const deciding = eligible.filter((bill) =>
    bill.relation === "sponsored"
      ? true
      : bill.relation === "cosponsored"
        ? cosponsorSlots > 0 && (hasMoved(bill) || movedCount < cosponsorSlots)
        : petitionSlots > 0,
  )
  return deciding.filter((bill) => bill.reach === undefined).map((bill) => bill.key)
}

const readJsonIfPresent = (file: string): Promise<unknown> =>
  readFile(file, "utf8")
    .then((text): unknown => JSON.parse(text))
    .catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
      throw error
    })

export const checkPicks = async (root: string, categoryId: string, now: Date): Promise<MemberPicks[]> => {
  const paths = pathsFor(root, categoryId)
  const [set, config, amendments, research] = await Promise.all([
    loadRatingSet(root, categoryId),
    loadVotesConfig(root),
    loadAmendments(root),
    loadResearch(paths.research),
  ])
  const policyAreas = config.policyAreas[categoryId]
  if (!policyAreas) throw new Error(`votes.json lists no policy areas for ${categoryId}.`)
  const sources: ActSources = {
    bills: createBillSources(path.join(root, BILL_CACHE_DIR)),
    congress: congressOn(now).congress,
    policyAreas,
    textAreas: config.textAreas[categoryId] ?? {},
    amendments,
    wording: set.bills,
  }
  const sameAs = Object.fromEntries(Object.entries(wordedBills(set.bills)).flatMap(([key, entry]) => (entry.sameAs ? [[key, entry.sameAs]] : [])))
  const members = set.key.subjects.flatMap((subject) =>
    subject.kind === "member" && subject.legislature === "us-house" && subject.rollCallId && !subject.provisional
      ? [{ id: subject.id, name: subject.name, rollCallId: subject.rollCallId }]
      : [],
  )
  return inSequence(members, async (member): Promise<MemberPicks> => {
    const packet = (await readJsonIfPresent(path.join(paths.packets, `${member.id}.json`))) as { items: PacketItem[] } | undefined
    const items = packet?.items ?? []
    const exact = await readJsonIfPresent(path.join(paths.placements, `${member.id}.${EXACT_LABEL}.json`))
    const gathered = (await gatherActs(sources, member.rollCallId)).map(withReach(research.classes, set.bills))
    const extra = researchActs(research, member.id)
    const room = MAX_ITEMS_PER_PACKET - items.filter((item) => item.event !== undefined).length
    const { eligible, chosen } = chooseActs(
      [...gathered.map(({ candidate }) => candidate).filter(isCitable), ...extra],
      set.bills,
      stanceVotes(items),
      room,
    )
    const identify = identifyingSources([
      ...gathered.map(({ candidate, word }) => ({ key: candidate.key, sources: word.sources })),
      ...extra.map((act) => ({ key: act.key, sources: [act.key] })),
    ])
    const exactProblems = exact !== undefined && !isDeepStrictEqual(exact, packet) ? [`The exact copy differs from the packet`] : []
    return {
      id: member.id,
      name: member.name,
      hasPacket: packet !== undefined,
      problems: packet === undefined ? [] : [...pickProblems(items, chosen, identify, sameAs), ...exactProblems],
      unclassed: unclassedDeciders(eligible, room),
    }
  })
}
