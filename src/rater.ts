import Anthropic from "@anthropic-ai/sdk"
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod"
import { z } from "zod"

import { REACH } from "./files.ts"

const MAX_TOKENS = 4096

const verdictSchema = z.object({
  choice: z.enum(["A", "B"]),
  reason: z.string(),
})

const labelSchema = z.object({
  reach: z.enum(REACH),
  reason: z.string(),
})

export type Verdict = z.infer<typeof verdictSchema>
export type Label = z.infer<typeof labelSchema>

export interface RatingRequest {
  id: string
  system: string
  message: string
}

export interface RatedRequest {
  id: string
  verdict: Verdict
}

export type BatchProgress =
  | { ended: false; processing: number }
  | { ended: true; rated: RatedRequest[]; failed: string[] }

export type LabelProgress =
  | { ended: false; processing: number }
  | { ended: true; labeled: { id: string; label: Label }[]; failed: string[] }

export interface BatchRater {
  submit: (requests: RatingRequest[]) => Promise<string>
  collect: (batchId: string) => Promise<BatchProgress>
}

export interface BatchLabeler {
  submit: (requests: RatingRequest[]) => Promise<string>
  collect: (batchId: string) => Promise<LabelProgress>
}

type BatchLine = Anthropic.Messages.Batches.MessageBatchIndividualResponse

type Answers<Answer> = { ended: false; processing: number } | { ended: true; answered: { id: string; answer: Answer }[]; failed: string[] }

const createBatch = <Schema extends z.ZodType>(model: string, schema: Schema) => {
  const client = new Anthropic()
  const format = zodOutputFormat(schema)
  const answerOf = (line: BatchLine): z.infer<Schema> | undefined => {
    if (line.result.type !== "succeeded") return undefined
    const text = line.result.message.content.find((block) => block.type === "text")?.text
    if (text === undefined) return undefined
    try {
      return format.parse(text)
    } catch {
      return undefined
    }
  }
  return {
    submit: async (requests: RatingRequest[]): Promise<string> => {
      const batch = await client.messages.batches.create({
        requests: requests.map(({ id, system, message }) => ({
          custom_id: id,
          params: {
            model,
            max_tokens: MAX_TOKENS,
            system,
            messages: [{ role: "user", content: message }],
            output_config: { format },
          },
        })),
      })
      return batch.id
    },
    collect: async (batchId: string): Promise<Answers<z.infer<Schema>>> => {
      const batch = await client.messages.batches.retrieve(batchId)
      if (batch.processing_status !== "ended") return { ended: false, processing: batch.request_counts.processing }
      const lines: BatchLine[] = []
      for await (const line of await client.messages.batches.results(batchId)) lines.push(line)
      const read = lines.map((line) => ({ id: line.custom_id, answer: answerOf(line) }))
      return {
        ended: true,
        answered: read.flatMap(({ id, answer }) => (answer === undefined ? [] : [{ id, answer }])),
        failed: read.filter(({ answer }) => answer === undefined).map(({ id }) => id),
      }
    },
  }
}

export const createBatchRater = (model: string): BatchRater => {
  const batch = createBatch(model, verdictSchema)
  return {
    submit: batch.submit,
    collect: async (batchId) => {
      const progress = await batch.collect(batchId)
      if (!progress.ended) return progress
      return { ended: true, rated: progress.answered.map(({ id, answer }) => ({ id, verdict: answer })), failed: progress.failed }
    },
  }
}

export const createBatchLabeler = (model: string): BatchLabeler => {
  const batch = createBatch(model, labelSchema)
  return {
    submit: batch.submit,
    collect: async (batchId) => {
      const progress = await batch.collect(batchId)
      if (!progress.ended) return progress
      return { ended: true, labeled: progress.answered.map(({ id, answer }) => ({ id, label: answer })), failed: progress.failed }
    },
  }
}
