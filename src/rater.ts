import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import Anthropic from "@anthropic-ai/sdk"
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod"
import { z } from "zod"

import { REACH } from "./files.ts"

const MAX_TOKENS = 4096
const CLI_EFFORT = "medium"
const CLI_TIMEOUT_MS = 300_000
const CLI_HIDDEN_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]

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
  | { ended: true; labeled: { id: string; label: Label; deliberated: boolean }[]; failed: string[] }

export interface BatchRater {
  submit: (requests: RatingRequest[]) => Promise<string>
  collect: (batchId: string) => Promise<BatchProgress>
}

export interface BatchLabeler {
  submit: (requests: RatingRequest[]) => Promise<string>
  collect: (batchId: string) => Promise<LabelProgress>
}

type BatchLine = Anthropic.Messages.Batches.MessageBatchIndividualResponse

type Answers<Answer> =
  | { ended: false; processing: number }
  | { ended: true; answered: { id: string; answer: Answer; deliberated: boolean }[]; failed: string[] }

const deliberatedOn = (line: BatchLine): boolean =>
  line.result.type === "succeeded" && line.result.message.content.some((block) => block.type === "thinking")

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
      const read = lines.map((line) => ({ id: line.custom_id, answer: answerOf(line), deliberated: deliberatedOn(line) }))
      return {
        ended: true,
        answered: read.flatMap(({ id, answer, deliberated }) => (answer === undefined ? [] : [{ id, answer, deliberated }])),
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
      return {
        ended: true,
        labeled: progress.answered.map(({ id, answer, deliberated }) => ({ id, label: answer, deliberated })),
        failed: progress.failed,
      }
    },
  }
}

const cliOutputSchema = z.discriminatedUnion("is_error", [
  z.object({ is_error: z.literal(true), result: z.string().optional() }),
  z.object({
    is_error: z.literal(false),
    structured_output: z.unknown(),
    usage: z.object({
      input_tokens: z.number(),
      cache_creation_input_tokens: z.number().default(0),
      cache_read_input_tokens: z.number().default(0),
      output_tokens_details: z.object({ thinking_tokens: z.number().optional() }).nullish(),
    }),
  }),
])

export interface CliAnswer {
  verdict: Verdict
  inputTokens: number
}

export interface CliRater {
  rate: (request: Omit<RatingRequest, "id">) => Promise<CliAnswer>
}

export interface CliLabel {
  label: Label
  deliberated: boolean
  thinkingTokens: number
  inputTokens: number
}

export interface CliLabeler {
  label: (request: Omit<RatingRequest, "id">) => Promise<CliLabel>
}

interface CliOutput {
  answer: unknown
  inputTokens: number
  thinkingTokens: number | undefined
}

const VERDICT_OUTPUT_SCHEMA = JSON.stringify(z.toJSONSchema(verdictSchema, { target: "draft-7" }))

export const LABEL_OUTPUT_SCHEMA = JSON.stringify(z.toJSONSchema(labelSchema, { target: "draft-7" }))

const cliArguments = (model: string, system: string, schema: string): string[] => [
  "-p",
  "--model",
  model,
  "--effort",
  CLI_EFFORT,
  "--system-prompt",
  system,
  "--tools",
  "",
  "--strict-mcp-config",
  "--safe-mode",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--output-format",
  "json",
  "--json-schema",
  schema,
]

const readCliOutput = (stdout: string): CliOutput => {
  const output = cliOutputSchema.parse(JSON.parse(stdout))
  if (output.is_error) throw new Error(`Claude Code answered with an error: ${output.result ?? "no message"}`)
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens_details } = output.usage
  return {
    answer: output.structured_output,
    inputTokens: input_tokens + cache_creation_input_tokens + cache_read_input_tokens,
    thinkingTokens: output_tokens_details?.thinking_tokens,
  }
}

const cliEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !CLI_HIDDEN_VARIABLES.includes(name)))

const runCli = (args: string[], input: string, cwd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("claude", args, { cwd, env: cliEnvironment(), timeout: CLI_TIMEOUT_MS })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", reject)
    child.on("close", (code, signal) => {
      const text = Buffer.concat(stdout).toString()
      if (text.trim() !== "") resolve(text)
      else reject(new Error(`claude stopped (${signal ?? `exit ${code}`}): ${Buffer.concat(stderr).toString().trim()}`))
    })
    child.stdin.end(input)
  })

const askCli = async (model: string, schema: string, { system, message }: Omit<RatingRequest, "id">): Promise<CliOutput> => {
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), "rater-"))
  try {
    return readCliOutput(await runCli(cliArguments(model, system, schema), message, emptyDir))
  } finally {
    await rm(emptyDir, { recursive: true, force: true })
  }
}

export const createCliRater = (model: string): CliRater => ({
  rate: async (request) => {
    const { answer, inputTokens } = await askCli(model, VERDICT_OUTPUT_SCHEMA, request)
    return { verdict: verdictSchema.parse(answer), inputTokens }
  },
})

export const createCliLabeler = (model: string): CliLabeler => ({
  label: async (request) => {
    const { answer, inputTokens, thinkingTokens } = await askCli(model, LABEL_OUTPUT_SCHEMA, request)
    if (thinkingTokens === undefined) throw new Error("Claude Code reported no thinking token count, so whether it deliberated is unknown.")
    return { label: labelSchema.parse(answer), deliberated: thinkingTokens > 0, thinkingTokens, inputTokens }
  },
})
