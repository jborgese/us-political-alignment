import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import { buildLabelMessage, buildLabelSystemPrompt, labelPromptHash } from "./comparisons.ts"
import {
  counted,
  hasIdentity,
  isApiDraw,
  isSettled,
  labelOf,
  labelWordingProblems,
  loadCategory,
  loadLabelCheckAnswers,
  loadLabelDraws,
  loadLabels,
  loadPendingLabels,
  pathsFor,
  refuseOtherLabelModel,
  refuseOtherLabelWording,
  type LabelDraw,
  type Labels,
  type PendingLabels,
} from "./files.ts"
import { labelCheckHolds, refuseEmptySample } from "./labelCheck.ts"
import { createBatchLabeler, type CliLabeler } from "./rater.ts"
import { buildLabelRequests, TO_LABEL_DIR, type BillToLabel } from "./recordBuilder.ts"

export type LabelOutcome =
  | { status: "complete" }
  | { status: "submitted"; batchId: string; count: number; remaining: number }
  | { status: "waiting"; batchId: string; total: number; submittedAt: string }
  | { status: "collected"; labeled: number; changed: number; failed: number; remaining: number }

export type BackupOutcome =
  | { status: "complete"; answered: number; changed: number }
  | { status: "limited"; answered: number; changed: number; remaining: number }

export interface SetAsideOutcome {
  current: string
  otherHashes: string[]
  setAside: number
  dropped: string[]
  changed: string[]
  written: string[]
}

export interface BackupOptions {
  limit?: number
  onLabeled?: (draw: LabelDraw, done: number) => void
}

interface BackupState {
  labels: Labels
  draws: LabelDraw[]
  answered: number
}

const readToLabel = async (file: string): Promise<BillToLabel[]> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as BillToLabel[]
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`${file} does not exist. Run records first.`)
    }
    throw error
  }
}

const sortedByKey = (labels: Labels): Labels => Object.fromEntries(Object.entries(labels).toSorted(([a], [b]) => a.localeCompare(b)))

const writeLabels = async (file: string, labels: Labels): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(sortedByKey(labels), null, 2)}\n`)
}

const drawsOf = (draws: LabelDraw[], key: string): LabelDraw[] => draws.filter((draw) => draw.key === key)

const needsDraw = (toLabel: BillToLabel[], labels: Labels, draws: LabelDraw[]): BillToLabel[] =>
  toLabel.filter(({ key }) => !(key in labels) || (drawsOf(draws, key).length > 0 && !isSettled(drawsOf(draws, key))))

const collect = async (
  files: { labels: string; labelsBatch: string; labelDraws: string },
  labels: Labels,
  draws: LabelDraw[],
  toLabel: BillToLabel[],
  pending: PendingLabels,
): Promise<LabelOutcome> => {
  const progress = await createBatchLabeler(pending.model).collect(pending.batchId)
  if (!progress.ended) {
    return { status: "waiting", batchId: pending.batchId, total: pending.requests.length, submittedAt: pending.submittedAt }
  }
  const fresh = progress.labeled.flatMap(({ id, label, deliberated }) =>
    pending.requests
      .filter((request) => request.id === id)
      .map(
        (request): LabelDraw => ({
          key: request.key,
          reach: label.reach,
          deliberated,
          reason: label.reason,
          model: pending.model,
          batchId: pending.batchId,
          drawnAt: pending.submittedAt,
          promptHash: pending.promptHash,
        }),
      ),
  )
  const allDraws = [...draws, ...fresh]
  const drawn = [...new Set(fresh.map((draw) => draw.key))]
  const merged = { ...labels, ...Object.fromEntries(drawn.map((key) => [key, labelOf(drawsOf(allDraws, key))])) }
  await mkdir(path.dirname(files.labelDraws), { recursive: true })
  await appendFile(files.labelDraws, fresh.map((draw) => `${JSON.stringify(draw)}\n`).join(""))
  await writeLabels(files.labels, merged)
  await rm(files.labelsBatch)
  return {
    status: "collected",
    labeled: fresh.length,
    changed: drawn.filter((key) => key in labels && labels[key] !== merged[key]).length,
    failed: progress.failed.length,
    remaining: needsDraw(toLabel, merged, allDraws).length,
  }
}

export const labelCategory = async (root: string, categoryId: string, model: string, limit?: number): Promise<LabelOutcome> => {
  const paths = pathsFor(root, categoryId)
  const system = buildLabelSystemPrompt(categoryId, await loadCategory(paths.category))
  const [labels, draws, pending, toLabel] = await Promise.all([
    loadLabels(paths.labels),
    loadLabelDraws(paths.labelDraws),
    loadPendingLabels(paths.labelsBatch),
    readToLabel(path.join(root, TO_LABEL_DIR, `${categoryId}.json`)),
  ])
  if (pending) return collect(paths, labels, draws, toLabel, pending)
  refuseOtherLabelWording(categoryId, draws, labels, labelPromptHash(system))
  const remaining = needsDraw(toLabel, labels, draws)
  const batch = remaining.slice(0, limit ?? remaining.length)
  if (batch.length === 0) return { status: "complete" }
  const requests = batch.map(({ key }, index) => ({ id: `label-${index}`, key }))
  const batchId = await createBatchLabeler(model).submit(
    batch.map((item, index) => ({ id: requests[index].id, system, message: buildLabelMessage(item) })),
  )
  const saved: PendingLabels = { batchId, model, submittedAt: new Date().toISOString(), promptHash: labelPromptHash(system), requests }
  await mkdir(paths.runDir, { recursive: true })
  await writeFile(paths.labelsBatch, `${JSON.stringify(saved)}\n`)
  return { status: "submitted", batchId, count: batch.length, remaining: remaining.length - batch.length }
}

const settledLabels = (toLabel: BillToLabel[], labels: Labels, draws: LabelDraw[]): Labels => ({
  ...labels,
  ...Object.fromEntries(
    toLabel.flatMap(({ key }) => (drawsOf(draws, key).length > 0 && isSettled(drawsOf(draws, key)) ? [[key, labelOf(drawsOf(draws, key))]] : [])),
  ),
})

export const labelWithBackup = async (
  root: string,
  categoryId: string,
  model: string,
  labeler: CliLabeler,
  { limit, onLabeled }: BackupOptions,
): Promise<BackupOutcome> => {
  const paths = pathsFor(root, categoryId)
  const system = buildLabelSystemPrompt(categoryId, await loadCategory(paths.category))
  const [labels, draws, pending, toLabel] = await Promise.all([
    loadLabels(paths.labels),
    loadLabelDraws(paths.labelDraws),
    loadPendingLabels(paths.labelsBatch),
    readToLabel(path.join(root, TO_LABEL_DIR, `${categoryId}.json`)),
  ])
  if (pending) throw new Error(`A label batch is still pending for ${categoryId}. Run label ${categoryId} to collect it first.`)
  const promptHash = labelPromptHash(system)
  refuseOtherLabelWording(categoryId, draws, labels, promptHash)
  const apiDraws = draws.filter(isApiDraw)
  refuseOtherLabelModel(categoryId, apiDraws, model)
  refuseEmptySample(categoryId, apiDraws)
  const identity = await labeler.identity()
  if (!labelCheckHolds(apiDraws, await loadLabelCheckAnswers(paths.labelCheck), model, identity, system)) {
    throw new Error(
      `Claude Code has not passed the label check on ${categoryId} with the current instructions and model, under the current Claude Code version and config folder. Run label-check ${categoryId} first.`,
    )
  }
  const settled = settledLabels(toLabel, labels, draws)
  if (toLabel.some(({ key }) => settled[key] !== labels[key])) await writeLabels(paths.labels, settled)

  const answerOnce = async (item: BillToLabel, state: BackupState): Promise<BackupState> => {
    const answer = await labeler.label({ system, message: buildLabelMessage(item) })
    if (!hasIdentity(answer.usage, identity)) {
      throw new Error(
        `Claude Code changed from ${identity.claudeCodeVersion} to ${answer.usage.claudeCodeVersion} during this run, or its config folder changed. Nothing was saved for this call. Run label-check ${categoryId} again.`,
      )
    }
    const draw: LabelDraw = {
      key: item.key,
      reach: answer.label.reach,
      deliberated: answer.deliberated,
      reason: answer.label.reason,
      model,
      via: "claude-code",
      drawnAt: new Date().toISOString(),
      promptHash,
      ...answer.usage,
    }
    await appendFile(paths.labelDraws, `${JSON.stringify(draw)}\n`)
    const next = [...state.draws, draw]
    const updated = { ...state.labels, [item.key]: labelOf(drawsOf(next, item.key)) }
    await writeLabels(paths.labels, updated)
    onLabeled?.(draw, state.answered + 1)
    return { labels: updated, draws: next, answered: state.answered + 1 }
  }

  const answerAll = async (items: BillToLabel[], state: BackupState): Promise<BackupState> => {
    const [item, ...rest] = items
    if (item === undefined || state.answered >= (limit ?? Number.POSITIVE_INFINITY)) return state
    if (needsDraw([item], state.labels, state.draws).length === 0) return answerAll(rest, state)
    return answerAll(items, await answerOnce(item, state))
  }

  const requests = await buildLabelRequests(root, needsDraw(toLabel, settled, draws).map(({ key }) => key))
  await mkdir(paths.runDir, { recursive: true })
  const final = await answerAll(requests, { labels: settled, draws, answered: 0 })
  const remaining = needsDraw(toLabel, final.labels, final.draws).length
  const changed = toLabel.filter(({ key }) => key in labels && labels[key] !== final.labels[key]).length
  return remaining > 0 ? { status: "limited", answered: final.answered, changed, remaining } : { status: "complete", answered: final.answered, changed }
}

const asLines = (draws: LabelDraw[]): string => draws.map((draw) => `${JSON.stringify(draw)}\n`).join("")

export const setAsideLabels = async (root: string, categoryId: string, { write }: { write: boolean }): Promise<SetAsideOutcome> => {
  const paths = pathsFor(root, categoryId)
  const current = labelPromptHash(buildLabelSystemPrompt(categoryId, await loadCategory(paths.category)))
  const [labels, draws, pending] = await Promise.all([loadLabels(paths.labels), loadLabelDraws(paths.labelDraws), loadPendingLabels(paths.labelsBatch)])
  if (pending) throw new Error(`A label batch is still pending for ${categoryId}. Run label ${categoryId} to collect it before setting anything aside.`)
  const { otherWording } = labelWordingProblems(draws, labels, current)
  const kept = draws.filter((draw) => draw.promptHash === current)
  const rebuilt: Labels = Object.fromEntries([...new Set(kept.map((draw) => draw.key))].map((key) => [key, labelOf(drawsOf(kept, key))]))
  const outcome = {
    current,
    otherHashes: [...new Set(otherWording.map((draw) => draw.promptHash))],
    setAside: otherWording.length,
    dropped: Object.keys(labels)
      .filter((key) => !(key in rebuilt))
      .toSorted(),
    changed: Object.keys(rebuilt)
      .filter((key) => labels[key] !== rebuilt[key])
      .toSorted(),
  }
  if (!write || (outcome.setAside === 0 && outcome.dropped.length === 0 && outcome.changed.length === 0)) return { ...outcome, written: [] }
  if (otherWording.length > 0) await appendFile(paths.labelDrawsSuperseded, asLines(otherWording))
  await writeLabels(paths.labels, rebuilt)
  await writeFile(paths.labelDraws, asLines(kept))
  const written = [...(otherWording.length > 0 ? [paths.labelDrawsSuperseded] : []), paths.labels, paths.labelDraws]
  return { ...outcome, written: written.map((file) => path.relative(root, file)) }
}

export const describeSetAside = (categoryId: string, outcome: SetAsideOutcome, write: boolean): string[] => {
  if (outcome.setAside === 0 && outcome.dropped.length === 0 && outcome.changed.length === 0) {
    return [
      `Every answer in runs/${categoryId}/label-draws.jsonl was given under the current label instructions (${outcome.current}), and labels/${categoryId}.json matches them. Nothing to set aside.`,
    ]
  }
  const reworded = outcome.setAside > 0
  return [
    ...(reworded
      ? [
          `Label instructions in categories/${categoryId}.json now hash to ${outcome.current}.`,
          `${write ? "Moved" : "Would move"} ${counted(outcome.setAside, "answer")} given under other instructions (${outcome.otherHashes.join(", ")}) to runs/${categoryId}/label-draws-superseded.jsonl.`,
        ]
      : [`labels/${categoryId}.json does not match the answers given under the current label instructions (${outcome.current}).`]),
    `labels/${categoryId}.json: ${counted(outcome.dropped.length, "label")} ${write ? "dropped" : "to drop"}, ${counted(outcome.changed.length, "label")} ${write ? "changed" : "to change"}.`,
    ...(write
      ? [
          `Wrote ${outcome.written.join(", ")}. To undo, restore them from git.`,
          "Next:",
          `1. records ${categoryId} preview, so the list to label holds the acts that lost their label.`,
          `2. label ${categoryId}, to label them through the API.${reworded ? " label-backup waits until the API has answered under the new instructions and label-check holds again." : ""}`,
          `3. records ${categoryId} write before place or place-backup: placements/${categoryId}/ still holds records built from the old labels.`,
          ...(reworded ? [`4. Check the classes given by hand in bills/${categoryId}.json and research/${categoryId}.json against the new instructions.`] : []),
        ]
      : [
          reworded
            ? `Nothing was written. If you changed the "labels" block on purpose, run label-set-aside ${categoryId} write. If not, undo that change instead.`
            : `Nothing was written. Run label-set-aside ${categoryId} write to rebuild labels/${categoryId}.json from the answers.`,
        ]),
  ]
}
