import { readFile, readdir } from "node:fs/promises"
import path from "node:path"

import { z } from "zod"

import type { CliIdentity } from "./rater.ts"

export const TIERS = ["official_act", "influence", "statement"] as const
export const CATEGORY_ID_PATTERN = /^[a-z0-9-]+$/
export const MAX_ITEMS_PER_PACKET = 12
export const BILL_PROGRESS = ["introduced", "reported", "passed-chamber", "law"] as const
export const BILL_KEY_PATTERN = /^\d+-[a-z]+-\d+(?:(?:-sa)?-a\d+)?$/
export const REACH = ["a1", "a2", "b", "c"] as const
export const EVENT_WAYS = ["for", "against"] as const
export const RELATIONS = ["sponsored", "cosponsored", "signed"] as const
const BIOGUIDE_PATTERN = /^[A-Z]\d{6}$/

const sourcesSchema = z.array(z.url()).min(1)
const emptySlotsSchema = z.array(z.string().min(1)).default([])

const evidenceSchema = z.strictObject({
  slot: z.string().min(1),
  tier: z.enum(TIERS),
  text: z.string().min(1),
})

const stanceSchema = z.strictObject({
  event: z.string().min(1),
  stance: z.string().min(1),
  tier: z.enum(TIERS).optional(),
  sources: sourcesSchema.optional(),
})

const packetSchema = z.strictObject({
  items: z.array(z.union([evidenceSchema.extend({ sources: sourcesSchema }), stanceSchema])).max(MAX_ITEMS_PER_PACKET),
  emptySlots: emptySlotsSchema,
  noPosition: z.array(z.string().min(1)).default([]),
})

const categorySchema = z.strictObject({
  title: z.string().min(1),
  question: z.string().min(1),
  weighing: z.string().min(1).optional(),
  highPole: z.string().min(1),
  lowPole: z.string().min(1),
  slots: z
    .array(z.strictObject({ id: z.string().min(1), heading: z.string().min(1), required: z.boolean().optional() }))
    .min(1),
  anchors: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        items: z.array(evidenceSchema).min(1).max(MAX_ITEMS_PER_PACKET),
        emptySlots: emptySlotsSchema,
      }),
    )
    .min(2),
  labels: z
    .strictObject({
      sort: z.string().min(1),
      classes: z.strictObject({ a1: z.string().min(1), a2: z.string().min(1), b: z.string().min(1), c: z.string().min(1) }),
      rule: z.string().min(1),
    })
    .optional(),
})

const eventsSchema = z.strictObject({
  legislatures: z.array(
    z.strictObject({
      id: z.string().min(1),
      events: z.array(
        z.strictObject({
          id: z.string().min(1),
          slot: z.string().min(1),
          text: z.string().min(1),
          sources: sourcesSchema,
          rollCall: z
            .strictObject({
              congress: z.number().int().positive(),
              session: z.number().int().min(1).max(3),
              number: z.number().int().positive(),
            })
            .optional(),
        }),
      ),
    }),
  ),
})

const keySchema = z.strictObject({
  revealingTerms: z.array(z.string().min(1)),
  subjects: z.array(
    z.strictObject({
      id: z.string().min(1),
      name: z.string().min(1),
      kind: z.enum(["member", "party", "caucus"]),
      group: z.string().min(1),
      party: z.string().min(1).optional(),
      caucusesWith: z.string().min(1).optional(),
      leadership: z.string().min(1).optional(),
      legislature: z.string().min(1),
      aliases: z.array(z.string().min(1)),
      provisional: z.literal(true).optional(),
      firstCongress: z.number().int().positive().optional(),
      rollCallId: z.string().min(1).optional(),
    }),
  ),
})

const fingerprintShape = {
  claudeCodeVersion: z.string().min(1).optional(),
  configFolder: z.string().min(1).optional(),
  servedModels: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  thinkingTokens: z.number().int().nonnegative().optional(),
}

const comparisonSchema = z.strictObject({
  first: z.string().min(1),
  second: z.string().min(1),
  winner: z.string().min(1),
  reason: z.string(),
  model: z.string().min(1),
  ratedAt: z.iso.datetime(),
  firstHash: z.string().min(1).optional(),
  secondHash: z.string().min(1).optional(),
  via: z.literal("claude-code").optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  ...fingerprintShape,
})

const checkedAnswerSchema = comparisonSchema.extend({
  via: z.literal("claude-code"),
  inputTokens: z.number().int().nonnegative(),
})

const rewordingSchema = z.strictObject({
  events: z.record(z.string(), z.record(z.string(), z.string().min(1))),
  records: z.record(z.string(), z.array(z.string().min(1)).min(1)),
})

const plannedCategoriesSchema = z
  .array(
    z.strictObject({ id: z.string().regex(CATEGORY_ID_PATTERN), label: z.string().min(1), published: z.boolean() }),
  )
  .min(1)

const chambersSchema = z.array(
  z.strictObject({
    id: z.string().min(1),
    label: z.string().min(1),
    seats: z.number().int().positive(),
    published: z.boolean(),
  }),
)

const votesConfigSchema = z.strictObject({
  policyAreas: z.record(z.string().regex(CATEGORY_ID_PATTERN), z.array(z.string().min(1)).min(1)),
  textAreas: z
    .record(z.string().regex(CATEGORY_ID_PATTERN), z.record(z.string().min(1), z.string().min(1)))
    .default({}),
})

const figureValueSchema = z.strictObject({ value: z.number(), year: z.number().int() })

const systemsSchema = z.strictObject({
  title: z.string().min(1),
  halves: z.array(z.strictObject({ id: z.string().min(1), label: z.string().min(1) })).min(1),
  figures: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        half: z.string().min(1),
        label: z.string().min(1),
        source: z.url(),
        values: z.record(z.string(), figureValueSchema),
      }),
    )
    .min(1),
  exclusion: z.array(z.string().min(1)),
  countries: z
    .array(
      z.strictObject({
        legislature: z.string().min(1),
        code: z.string().min(1),
        name: z.string().min(1),
        flag: z.string().regex(/^[a-z]{2}$/),
        overrides: z.array(figureValueSchema.extend({ figure: z.string().min(1), source: z.url() })).default([]),
      }),
    )
    .min(1),
})

const pendingBatchSchema = z.strictObject({
  batchId: z.string().min(1),
  model: z.string().min(1),
  submittedAt: z.iso.datetime(),
  requests: z.array(
    z.strictObject({
      id: z.string().min(1),
      first: z.string().min(1),
      second: z.string().min(1),
      firstHash: z.string().min(1),
      secondHash: z.string().min(1),
    }),
  ),
})

const panelSchema = z.strictObject({
  chosenAt: z.iso.datetime(),
  ids: z.array(z.string().min(1)).min(1),
})

const bioguideIdsSchema = z.array(z.string().regex(BIOGUIDE_PATTERN)).min(1)

const wordedBillSchema = z.strictObject({
  slot: z.string().min(1),
  text: z.string().min(1),
  progress: z.enum(BILL_PROGRESS),
  sources: sourcesSchema,
  reach: z.enum(REACH).optional(),
  signers: bioguideIdsSchema.optional(),
  event: z.strictObject({ ids: z.array(z.string().min(1)).min(1), way: z.enum(EVENT_WAYS) }).optional(),
  sameAs: z.string().regex(BILL_KEY_PATTERN).optional(),
})

const amendmentsSchema = z.record(
  z.string().regex(BILL_KEY_PATTERN),
  z.strictObject({
    bill: z.string().regex(BILL_KEY_PATTERN),
    events: z.array(z.string().min(1)).min(1).optional(),
    sponsor: z.string().regex(BIOGUIDE_PATTERN),
    cosponsors: bioguideIdsSchema.optional(),
    adopted: z.literal(true).optional(),
    summary: z.string().min(1),
    sources: sourcesSchema,
  }),
)

const labelsSchema = z.record(z.string().regex(BILL_KEY_PATTERN), z.enum(REACH))

const researchSchema = z.strictObject({
  classes: z.record(z.string().regex(BILL_KEY_PATTERN), z.enum(REACH)),
  acts: z
    .record(
      z.string().min(1),
      z.array(
        z.strictObject({
          source: z.url(),
          relation: z.enum(RELATIONS),
          progress: z.enum(BILL_PROGRESS),
          reach: z.enum(REACH),
        }),
      ),
    )
    .default({}),
})

const apiLabelDrawSchema = z.strictObject({
  key: z.string().regex(BILL_KEY_PATTERN),
  reach: z.enum(REACH),
  deliberated: z.boolean(),
  reason: z.string(),
  model: z.string().min(1),
  batchId: z.string().min(1),
  drawnAt: z.iso.datetime({ offset: true }),
  promptHash: z.string().min(1),
})

const cliLabelDrawSchema = z.strictObject({
  key: z.string().regex(BILL_KEY_PATTERN),
  reach: z.enum(REACH),
  deliberated: z.boolean(),
  reason: z.string(),
  model: z.string().min(1),
  via: z.literal("claude-code"),
  drawnAt: z.iso.datetime({ offset: true }),
  promptHash: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  ...fingerprintShape,
})

const labelDrawSchema = z.union([apiLabelDrawSchema, cliLabelDrawSchema])

const labelCheckAnswerSchema = z.strictObject({
  key: z.string().regex(BILL_KEY_PATTERN),
  reach: z.enum(REACH),
  deliberated: z.boolean(),
  thinkingTokens: z.number().int().nonnegative(),
  reason: z.string(),
  model: z.string().min(1),
  checkedAt: z.iso.datetime(),
  promptHash: z.string().min(1),
  textHash: z.string().min(1),
  via: z.literal("claude-code"),
  inputTokens: z.number().int().nonnegative(),
  claudeCodeVersion: fingerprintShape.claudeCodeVersion,
  configFolder: fingerprintShape.configFolder,
  servedModels: fingerprintShape.servedModels,
})

const pendingLabelsSchema = z.strictObject({
  batchId: z.string().min(1),
  model: z.string().min(1),
  submittedAt: z.iso.datetime(),
  promptHash: z.string().min(1),
  requests: z.array(z.strictObject({ id: z.string().min(1), key: z.string().regex(BILL_KEY_PATTERN) })),
})

const billsSchema = z.record(
  z.string().regex(BILL_KEY_PATTERN),
  z.union([wordedBillSchema, z.strictObject({ skip: z.string().min(1) })]),
)

type PacketItem = z.infer<typeof packetSchema>["items"][number]

export const hasIdentity = (row: { claudeCodeVersion?: string; configFolder?: string }, identity: CliIdentity): boolean =>
  row.claudeCodeVersion === identity.claudeCodeVersion && row.configFolder === identity.configFolder

export type Tier = (typeof TIERS)[number]
export type Category = z.infer<typeof categorySchema>
export type Slot = Category["slots"][number]
export type Legislature = z.infer<typeof eventsSchema>["legislatures"][number]
export type PolicyEvent = Legislature["events"][number]
export type Key = z.infer<typeof keySchema>
export type Comparison = z.infer<typeof comparisonSchema>
export type CheckedAnswer = z.infer<typeof checkedAnswerSchema>
export type PendingBatch = z.infer<typeof pendingBatchSchema>
export type PlannedCategory = z.infer<typeof plannedCategoriesSchema>[number]
export type ChamberConfig = z.infer<typeof chambersSchema>[number]
export type VotesConfig = z.infer<typeof votesConfigSchema>
export type Systems = z.infer<typeof systemsSchema>
export type Bills = z.infer<typeof billsSchema>
export type Amendments = z.infer<typeof amendmentsSchema>
export type Labels = z.infer<typeof labelsSchema>
export type Research = z.infer<typeof researchSchema>
export type PendingLabels = z.infer<typeof pendingLabelsSchema>
export type LabelDraw = z.infer<typeof labelDrawSchema>
export type ApiLabelDraw = z.infer<typeof apiLabelDrawSchema>
export type LabelCheckAnswer = z.infer<typeof labelCheckAnswerSchema>
export type Reach = (typeof REACH)[number]
export type WordedBill = z.infer<typeof wordedBillSchema>
export type BillProgress = (typeof BILL_PROGRESS)[number]

export const wordedBills = (bills: Bills): Record<string, WordedBill> =>
  Object.fromEntries(Object.entries(bills).flatMap(([key, bill]) => ("skip" in bill ? [] : [[key, bill]])))

export interface Evidence {
  slot: string
  tier: Tier
  text: string
  event?: string
  sources?: string[]
}

export interface Packet {
  id: string
  items: Evidence[]
  emptySlots: string[]
  noPosition?: string[]
}

export interface Rewording extends Packet {
  baseId: string
  version: string
}

export interface RatingSet {
  category: Category
  legislatures: Legislature[]
  packets: Packet[]
  rewordings: Rewording[]
  key: Key
  comparisons: Comparison[]
  superseded: Comparison[]
  stability: Comparison[]
  stabilitySuperseded: Comparison[]
  systems: Systems | null
  placements: Packet[]
  placed: Comparison[]
  placedSuperseded: Comparison[]
  panel: string[] | null
  bills: Bills
}

export interface CategoryPaths {
  category: string
  events: string
  systems: string
  packets: string
  rewordings: string
  key: string
  runDir: string
  comparisons: string
  superseded: string
  pendingBatch: string
  stability: string
  stabilitySuperseded: string
  stabilityBatch: string
  placements: string
  placed: string
  placedSuperseded: string
  placedBatch: string
  panel: string
  bills: string
  labels: string
  labelsBatch: string
  labelDraws: string
  labelDrawsSuperseded: string
  research: string
  report: string
  spotCheck: string
  raterCheck: string
  labelCheck: string
}

export const pathsFor = (root: string, categoryId: string): CategoryPaths => {
  const runDir = path.join(root, "runs", categoryId)
  return {
    category: path.join(root, "categories", `${categoryId}.json`),
    events: path.join(root, "events", `${categoryId}.json`),
    systems: path.join(root, "systems", `${categoryId}.json`),
    packets: path.join(root, "packets", categoryId),
    rewordings: path.join(root, "rewordings", categoryId),
    key: path.join(root, "key.json"),
    runDir,
    comparisons: path.join(runDir, "comparisons.jsonl"),
    superseded: path.join(runDir, "superseded.jsonl"),
    pendingBatch: path.join(runDir, "batch.json"),
    stability: path.join(runDir, "stability.jsonl"),
    stabilitySuperseded: path.join(runDir, "stability-superseded.jsonl"),
    stabilityBatch: path.join(runDir, "stability-batch.json"),
    placements: path.join(root, "placements", categoryId),
    placed: path.join(runDir, "placements.jsonl"),
    placedSuperseded: path.join(runDir, "placements-superseded.jsonl"),
    placedBatch: path.join(runDir, "placements-batch.json"),
    panel: path.join(runDir, "panel.json"),
    bills: path.join(root, "bills", `${categoryId}.json`),
    labels: path.join(root, "labels", `${categoryId}.json`),
    labelsBatch: path.join(runDir, "labels-batch.json"),
    labelDraws: path.join(runDir, "label-draws.jsonl"),
    labelDrawsSuperseded: path.join(runDir, "label-draws-superseded.jsonl"),
    research: path.join(root, "research", `${categoryId}.json`),
    report: path.join(runDir, "report.md"),
    spotCheck: path.join(runDir, "spot-check.md"),
    raterCheck: path.join(runDir, "rater-check.jsonl"),
    labelCheck: path.join(runDir, "label-check.jsonl"),
  }
}

export const subjectIdOf = (recordId: string): string => recordId.split(".")[0]

export const eventsFor = (set: Pick<RatingSet, "legislatures" | "key">, recordId: string): PolicyEvent[] => {
  const legislatureId = set.key.subjects.find((subject) => subject.id === subjectIdOf(recordId))?.legislature
  return set.legislatures.find((legislature) => legislature.id === legislatureId)?.events ?? []
}

const parseAs = <Schema extends z.ZodType>(schema: Schema, value: unknown, origin: string): z.infer<Schema> => {
  const result = schema.safeParse(value)
  if (!result.success) throw new Error(`${origin} is not valid:\n${z.prettifyError(result.error)}`)
  return result.data
}

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"))

const loadJsonFiles = <Schema extends z.ZodType>(
  dir: string,
  names: string[],
  schema: Schema,
): Promise<{ file: string; content: z.infer<Schema> }[]> =>
  Promise.all(
    names
      .filter((name) => name.endsWith(".json"))
      .toSorted()
      .map(async (name) => {
        const file = path.join(dir, name)
        return { file, content: parseAs(schema, await readJson(file), file) }
      }),
  )

const toEvidence = (events: PolicyEvent[], origin: string, item: PacketItem): Evidence => {
  if (!("event" in item)) return item
  const event = events.find((candidate) => candidate.id === item.event)
  if (!event) throw new Error(`${origin} takes a stance on "${item.event}", which is not an event of its legislature`)
  return {
    slot: event.slot,
    tier: item.tier ?? "official_act",
    text: `${item.stance} ${event.text}.`,
    event: event.id,
    sources: [...event.sources, ...(item.sources ?? [])],
  }
}

const whenMissing =
  <Fallback>(fallback: Fallback) =>
  (error: NodeJS.ErrnoException): Fallback => {
    if (error.code === "ENOENT") return fallback
    throw error
  }

const readLinesIfPresent = async (file: string): Promise<string[]> => {
  const text = await readFile(file, "utf8").catch(whenMissing(""))
  return text.split("\n").filter((line) => line.trim() !== "")
}

const reword = (base: Packet, texts: string[], events: Record<string, string>, file: string): Rewording => {
  if (texts.length !== base.items.length) {
    throw new Error(`${file} gives ${texts.length} texts for ${base.id}, which has ${base.items.length} items`)
  }
  const version = path.basename(file, ".json")
  const wordingOf = (eventId: string): string => {
    if (!(eventId in events)) {
      throw new Error(`${file} has no wording for the event "${eventId}", which ${base.id} takes a stance on`)
    }
    return events[eventId]
  }
  return {
    id: `${base.id}.${version}`,
    baseId: base.id,
    version,
    emptySlots: base.emptySlots,
    items: base.items.map((item, index) => ({
      ...item,
      text: item.event === undefined ? texts[index] : `${texts[index]} ${wordingOf(item.event)}.`,
    })),
  }
}

export const loadPendingBatch = async (file: string): Promise<PendingBatch | undefined> => {
  const [text] = await readLinesIfPresent(file)
  return text === undefined ? undefined : parseAs(pendingBatchSchema, JSON.parse(text), file)
}

const loadComparisons = async (file: string): Promise<Comparison[]> =>
  (await readLinesIfPresent(file)).map((line, index) =>
    parseAs(comparisonSchema, JSON.parse(line), `${file} line ${index + 1}`),
  )

export const loadCheckedAnswers = async (file: string): Promise<CheckedAnswer[]> =>
  (await readLinesIfPresent(file)).map((line, index) =>
    parseAs(checkedAnswerSchema, JSON.parse(line), `${file} line ${index + 1}`),
  )

export const loadPlannedCategories = async (file: string): Promise<PlannedCategory[]> =>
  parseAs(plannedCategoriesSchema, await readJson(file), file)

export const loadChambers = async (file: string): Promise<ChamberConfig[]> =>
  parseAs(chambersSchema, await readJson(file), file)

export const loadVotesConfig = async (root: string): Promise<VotesConfig> => {
  const file = path.join(root, "votes.json")
  return parseAs(votesConfigSchema, await readJson(file), file)
}

export const loadAmendments = async (root: string): Promise<Amendments> => {
  const file = path.join(root, "amendments.json")
  return readJson(file)
    .then((value) => parseAs(amendmentsSchema, value, file))
    .catch(whenMissing<Amendments>({}))
}

export const loadLabels = (file: string): Promise<Labels> =>
  readJson(file)
    .then((value) => parseAs(labelsSchema, value, file))
    .catch(whenMissing<Labels>({}))

export const loadLabelDraws = async (file: string): Promise<LabelDraw[]> =>
  (await readLinesIfPresent(file)).map((line, index) => parseAs(labelDrawSchema, JSON.parse(line), `${file} line ${index + 1}`))

export const isApiDraw = (draw: LabelDraw): draw is ApiLabelDraw => "batchId" in draw

export const refuseOtherLabelModel = (categoryId: string, draws: ApiLabelDraw[], model: string): void => {
  const other = draws.find((draw) => draw.model !== model)?.model
  if (other !== undefined) throw new Error(`runs/${categoryId} holds labels from ${other}. Set RATER_MODEL to it.`)
}

export const loadLabelCheckAnswers = async (file: string): Promise<LabelCheckAnswer[]> =>
  (await readLinesIfPresent(file)).map((line, index) => parseAs(labelCheckAnswerSchema, JSON.parse(line), `${file} line ${index + 1}`))

const VOTES_TO_SETTLE = 2

const votesFor = (draws: LabelDraw[], reach: Reach): number => draws.filter((draw) => draw.reach === reach).length

export const labelOf = (draws: LabelDraw[]): Reach => REACH.find((reach) => votesFor(draws, reach) >= VOTES_TO_SETTLE) ?? draws[0].reach

export const isSettled = (draws: LabelDraw[]): boolean =>
  (draws.length === 1 && !draws[0].deliberated) || REACH.some((reach) => votesFor(draws, reach) >= VOTES_TO_SETTLE)

export const unsettledKeys = (draws: LabelDraw[]): string[] =>
  [...new Set(draws.map((draw) => draw.key))].filter((key) => !isSettled(draws.filter((draw) => draw.key === key)))

export interface LabelWordingProblems {
  otherWording: LabelDraw[]
  disagreeing: string[]
}

export const labelWordingProblems = (draws: LabelDraw[], labels: Labels, promptHash: string): LabelWordingProblems => {
  const current = draws.filter((draw) => draw.promptHash === promptHash)
  const disagrees = ([key, reach]: [string, Reach]): boolean => {
    const answers = current.filter((draw) => draw.key === key)
    return answers.length === 0 || labelOf(answers) !== reach
  }
  return {
    otherWording: draws.filter((draw) => draw.promptHash !== promptHash),
    disagreeing: Object.entries(labels)
      .filter(disagrees)
      .map(([key]) => key)
      .toSorted(),
  }
}

export const counted = (count: number, noun: string): string => `${count} ${count === 1 ? noun : `${noun}s`}`

export const refuseOtherLabelWording = (categoryId: string, draws: LabelDraw[], labels: Labels, promptHash: string): void => {
  const { otherWording, disagreeing } = labelWordingProblems(draws, labels, promptHash)
  if (otherWording.length === 0 && disagreeing.length === 0) return
  const savedHashes = [...new Set(otherWording.map((draw) => draw.promptHash))].join(", ")
  throw new Error(
    [
      ...(otherWording.length > 0
        ? [
            `runs/${categoryId}/label-draws.jsonl holds ${counted(otherWording.length, "answer")} given under other label instructions (${savedHashes}) than categories/${categoryId}.json gives now (${promptHash}).`,
          ]
        : []),
      ...(disagreeing.length > 0
        ? [`labels/${categoryId}.json disagrees with the answers given under the current instructions on ${counted(disagreeing.length, "act")}, such as ${disagreeing[0]}.`]
        : []),
      otherWording.length > 0
        ? `Run label-set-aside ${categoryId} preview to see what setting them aside changes. If you did not mean to change the "labels" block, undo that change instead.`
        : `Run label-set-aside ${categoryId} preview to see how rebuilding it from those answers changes it.`,
    ].join(" "),
  )
}

export const loadResearch = async (file: string): Promise<Research> => parseAs(researchSchema, await readJson(file), file)

export const loadCategory = async (file: string): Promise<Category> => parseAs(categorySchema, await readJson(file), file)

export const loadPendingLabels = async (file: string): Promise<PendingLabels | undefined> => {
  const [text] = await readLinesIfPresent(file)
  return text === undefined ? undefined : parseAs(pendingLabelsSchema, JSON.parse(text), file)
}

export const loadRatingSet = async (root: string, categoryId: string): Promise<RatingSet> => {
  const paths = pathsFor(root, categoryId)
  const [
    category,
    { legislatures },
    packetFiles,
    rewordingFiles,
    key,
    comparisons,
    superseded,
    stability,
    stabilitySuperseded,
    systems,
    placementFiles,
    placed,
    placedSuperseded,
    panel,
    bills,
  ] = await Promise.all([
    loadCategory(paths.category),
    readJson(paths.events).then((value) => parseAs(eventsSchema, value, paths.events)),
    readdir(paths.packets).then((names) => loadJsonFiles(paths.packets, names, packetSchema)),
    readdir(paths.rewordings)
      .catch(whenMissing<string[]>([]))
      .then((names) => loadJsonFiles(paths.rewordings, names, rewordingSchema)),
    readJson(paths.key).then((value) => parseAs(keySchema, value, paths.key)),
    loadComparisons(paths.comparisons),
    loadComparisons(paths.superseded),
    loadComparisons(paths.stability),
    loadComparisons(paths.stabilitySuperseded),
    readJson(paths.systems)
      .then((value) => parseAs(systemsSchema, value, paths.systems))
      .catch(whenMissing(null)),
    readdir(paths.placements)
      .catch(whenMissing<string[]>([]))
      .then((names) => loadJsonFiles(paths.placements, names, packetSchema)),
    loadComparisons(paths.placed),
    loadComparisons(paths.placedSuperseded),
    readJson(paths.panel)
      .then((value) => parseAs(panelSchema, value, paths.panel).ids)
      .catch(whenMissing(null)),
    readJson(paths.bills)
      .then((value) => parseAs(billsSchema, value, paths.bills))
      .catch(whenMissing<Bills>({})),
  ])
  const toPacket = ({ file, content }: { file: string; content: z.infer<typeof packetSchema> }): Packet => {
    const id = path.basename(file, ".json")
    const events = eventsFor({ legislatures, key }, id)
    return {
      id,
      items: content.items.map((item) => toEvidence(events, file, item)),
      emptySlots: content.emptySlots,
      noPosition: content.noPosition,
    }
  }
  const packets = packetFiles.map(toPacket)
  const rewordings = rewordingFiles.flatMap(({ file, content }) =>
    Object.entries(content.records).map(([baseId, texts]) => {
      const base = packets.find((packet) => packet.id === baseId)
      if (!base) throw new Error(`${file} rewords ${baseId}, which has no packet`)
      const legislatureId = key.subjects.find((subject) => subject.id === baseId)?.legislature ?? ""
      return reword(base, texts, content.events[legislatureId] ?? {}, file)
    }),
  )
  return {
    category,
    legislatures,
    packets,
    rewordings,
    key,
    comparisons,
    superseded,
    stability,
    stabilitySuperseded,
    systems,
    placements: placementFiles.map(toPacket),
    placed,
    placedSuperseded,
    panel,
    bills,
  }
}
