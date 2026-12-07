import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import { buildLabelMessage, LABEL_SYSTEM_PROMPT } from "./comparisons.ts"
import {
  isSettled,
  labelOf,
  loadLabelDraws,
  loadLabels,
  loadPendingLabels,
  pathsFor,
  type LabelDraw,
  type Labels,
  type PendingLabels,
} from "./files.ts"
import { createBatchLabeler } from "./rater.ts"
import { TO_LABEL_DIR, type BillToLabel } from "./recordBuilder.ts"

export type LabelOutcome =
  | { status: "complete" }
  | { status: "submitted"; batchId: string; count: number; remaining: number }
  | { status: "waiting"; batchId: string; total: number; submittedAt: string }
  | { status: "collected"; labeled: number; changed: number; failed: number; remaining: number }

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
  const [labels, draws, pending, toLabel] = await Promise.all([
    loadLabels(paths.labels),
    loadLabelDraws(paths.labelDraws),
    loadPendingLabels(paths.labelsBatch),
    readToLabel(path.join(root, TO_LABEL_DIR, `${categoryId}.json`)),
  ])
  if (pending) return collect(paths, labels, draws, toLabel, pending)
  const remaining = needsDraw(toLabel, labels, draws)
  const batch = remaining.slice(0, limit ?? remaining.length)
  if (batch.length === 0) return { status: "complete" }
  const requests = batch.map(({ key }, index) => ({ id: `label-${index}`, key }))
  const batchId = await createBatchLabeler(model).submit(
    batch.map((item, index) => ({ id: requests[index].id, system: LABEL_SYSTEM_PROMPT, message: buildLabelMessage(item) })),
  )
  const saved: PendingLabels = { batchId, model, submittedAt: new Date().toISOString(), requests }
  await mkdir(paths.runDir, { recursive: true })
  await writeFile(paths.labelsBatch, `${JSON.stringify(saved)}\n`)
  return { status: "submitted", batchId, count: batch.length, remaining: remaining.length - batch.length }
}
