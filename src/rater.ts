import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { access, constants, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import Anthropic from "@anthropic-ai/sdk"
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod"
import { z } from "zod"

import { REACH } from "./files.ts"

const MAX_TOKENS = 4096
const CLI_EFFORT = "medium"
const CLI_TIMEOUT_MS = 300_000
const CLI_ENVIRONMENT_NAMES = ["PATH", "HOME", "USER", "LANG", "TMPDIR"]
const FOLDER_ID_FILE = "rater-id"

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
    modelUsage: z.record(z.string(), z.object({ outputTokens: z.number() })).optional(),
  }),
])

export interface CliIdentity {
  claudeCodeVersion: string
  configFolder: string
}

export interface CliUsage extends CliIdentity {
  servedModels: Record<string, number>
  inputTokens: number
  thinkingTokens?: number
}

export interface CliAnswer {
  verdict: Verdict
  usage: CliUsage
}

export interface CliSession {
  model: string
  binary: string
  environment: NodeJS.ProcessEnv
  configFolder: string
}

export interface CliRater {
  rate: (request: Omit<RatingRequest, "id">) => Promise<CliAnswer>
  identity: () => Promise<CliIdentity>
}

export interface CliLabel {
  label: Label
  deliberated: boolean
  usage: CliUsage & { thinkingTokens: number }
}

export interface CliLabeler {
  label: (request: Omit<RatingRequest, "id">) => Promise<CliLabel>
  identity: () => Promise<CliIdentity>
}

interface CliOutput {
  answer: unknown
  inputTokens: number
  thinkingTokens: number | undefined
  modelUsage: Record<string, { outputTokens: number }> | undefined
}

interface CliReply extends CliOutput {
  claudeCodeVersion: string
  servedModels: Record<string, number>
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
    modelUsage: output.modelUsage,
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const servedModelsOf = (model: string, modelUsage: CliOutput["modelUsage"]): Record<string, number> => {
  if (modelUsage === undefined) throw new Error("Claude Code's result has no modelUsage, so which model answered is unknown.")
  const datedName = new RegExp(`^${escapeRegExp(model)}-\\d+$`)
  const served = Object.entries(modelUsage).map(([name, { outputTokens }]) => ({
    name,
    outputTokens,
    raters: name === model || datedName.test(name),
  }))
  const other = served.find(({ raters, outputTokens }) => !raters && outputTokens > 0)
  if (other !== undefined) throw new Error(`${other.name} wrote part of this answer, not ${model}. Nothing was saved.`)
  if (served.filter(({ raters }) => raters).reduce((sum, { outputTokens }) => sum + outputTokens, 0) === 0) {
    throw new Error(`${model} gave no output in this answer.`)
  }
  return Object.fromEntries(served.map(({ name, outputTokens }) => [name, outputTokens]))
}

const expandHome = (value: string, home: string | undefined): string =>
  value === "~" || value.startsWith("~/") ? path.join(home ?? "", value.slice(1)) : value

const exists = (file: string, mode = constants.F_OK): Promise<boolean> =>
  access(file, mode).then(
    () => true,
    () => false,
  )

const findClaude = async (environment: NodeJS.ProcessEnv): Promise<string> => {
  const pinned = environment.RATER_CLAUDE
  if (pinned !== undefined && pinned !== "") return realpath(expandHome(pinned, environment.HOME))
  const candidates = (environment.PATH ?? "")
    .split(path.delimiter)
    .filter((directory) => directory !== "")
    .map((directory) => path.join(directory, "claude"))
  const found = (await Promise.all(candidates.map((file) => exists(file, constants.X_OK)))).indexOf(true)
  if (found === -1) throw new Error("Claude Code was not found. Install it, or set RATER_CLAUDE to its path.")
  return realpath(candidates[found])
}

const readFolderId = async (folder: string): Promise<string> => {
  const file = path.join(folder, FOLDER_ID_FILE)
  const existing = (await exists(file)) ? (await readFile(file, "utf8")).trim() : ""
  if (existing !== "") return existing
  const id = randomUUID()
  await writeFile(file, `${id}\n`)
  return id
}

export const openCliSession = async (model: string, environment: NodeJS.ProcessEnv = process.env): Promise<CliSession> => {
  const given = environment.CLAUDE_CONFIG_DIR
  if (given === undefined || given === "") throw new Error("Set CLAUDE_CONFIG_DIR to the config folder the backup rater signs in with.")
  const expanded = expandHome(given, environment.HOME)
  const folder = await realpath(expanded).catch(() => {
    throw new Error(`CLAUDE_CONFIG_DIR names ${given}, which does not exist. Sign in there first: see README, "Testing a backup rater".`)
  })
  const defaultFolder = path.join(environment.HOME ?? "", ".claude")
  if (folder === (await realpath(defaultFolder).catch(() => defaultFolder))) {
    throw new Error("CLAUDE_CONFIG_DIR is ~/.claude, your own login. Give the backup a config folder of its own.")
  }
  const configFolder = await readFolderId(folder)
  const binary = await findClaude(environment)
  return {
    model,
    binary,
    configFolder,
    environment: {
      ...Object.fromEntries(CLI_ENVIRONMENT_NAMES.flatMap((name) => (environment[name] === undefined ? [] : [[name, environment[name]]]))),
      CLAUDE_CONFIG_DIR: folder,
      DISABLE_AUTOUPDATER: "1",
    },
  }
}

export const claudeCodeVersionOf = (stdout: string): string => {
  const version = /\d+\.\d+\.\d+/.exec(stdout)?.[0]
  if (version === undefined) throw new Error(`Claude Code's version could not be read from "${stdout.trim()}".`)
  return version
}

const runCli = (session: CliSession, args: string[], input: string, cwd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(session.binary, args, { cwd, env: session.environment, timeout: CLI_TIMEOUT_MS })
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

const readVersion = async (session: CliSession): Promise<string> => {
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), "rater-"))
  try {
    return claudeCodeVersionOf(await runCli(session, ["--version"], "", emptyDir))
  } finally {
    await rm(emptyDir, { recursive: true, force: true })
  }
}

const identityOf = (session: CliSession) => async (): Promise<CliIdentity> => ({
  claudeCodeVersion: await readVersion(session),
  configFolder: session.configFolder,
})

const askCli = async (session: CliSession, schema: string, { system, message }: Omit<RatingRequest, "id">): Promise<CliReply> => {
  const claudeCodeVersion = await readVersion(session)
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), "rater-"))
  try {
    const output = readCliOutput(await runCli(session, cliArguments(session.model, system, schema), message, emptyDir))
    return { ...output, claudeCodeVersion, servedModels: servedModelsOf(session.model, output.modelUsage) }
  } finally {
    await rm(emptyDir, { recursive: true, force: true })
  }
}

export const createCliRater = (session: CliSession): CliRater => ({
  rate: async (request) => {
    const { answer, inputTokens, thinkingTokens, claudeCodeVersion, servedModels } = await askCli(session, VERDICT_OUTPUT_SCHEMA, request)
    return {
      verdict: verdictSchema.parse(answer),
      usage: {
        claudeCodeVersion,
        configFolder: session.configFolder,
        servedModels,
        inputTokens,
        ...(thinkingTokens === undefined ? {} : { thinkingTokens }),
      },
    }
  },
  identity: identityOf(session),
})

export const createCliLabeler = (session: CliSession): CliLabeler => ({
  label: async (request) => {
    const { answer, inputTokens, thinkingTokens, claudeCodeVersion, servedModels } = await askCli(session, LABEL_OUTPUT_SCHEMA, request)
    if (thinkingTokens === undefined) throw new Error("Claude Code reported no thinking token count, so whether it deliberated is unknown.")
    return {
      label: labelSchema.parse(answer),
      deliberated: thinkingTokens > 0,
      usage: { claudeCodeVersion, configFolder: session.configFolder, servedModels, inputTokens, thinkingTokens },
    }
  },
  identity: identityOf(session),
})
