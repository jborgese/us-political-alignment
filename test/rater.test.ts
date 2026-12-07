import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { access } from "node:fs/promises"
import { PassThrough } from "node:stream"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { createBatchLabeler, createCliRater } from "../src/rater.ts"

vi.mock("node:child_process", () => ({ spawn: vi.fn() }))

const batchLines = vi.hoisted(() => ({ lines: [] as unknown[] }))

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      batches: {
        retrieve: async () => ({ processing_status: "ended", request_counts: { processing: 0 } }),
        results: async () => batchLines.lines,
      },
    }
  },
}))

const cliOutput = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    is_error: false,
    result: "",
    structured_output: { choice: "B", reason: "Record B did more." },
    usage: { input_tokens: 2, cache_creation_input_tokens: 900, cache_read_input_tokens: 14000, output_tokens: 300 },
    ...overrides,
  })

const fakeChild = (stdout: string, code: number, stdin: string[]): ChildProcess => {
  const input = new PassThrough()
  input.on("data", (chunk: Buffer) => stdin.push(chunk.toString()))
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: input })
  setImmediate(() => {
    child.stdout.write(stdout)
    child.stderr.write("logged in")
    setImmediate(() => child.emit("close", code, null))
  })
  return child as unknown as ChildProcess
}

const answerWith = (stdout: string, code = 0): string[] => {
  const stdin: string[] = []
  vi.mocked(spawn).mockImplementation(() => fakeChild(stdout, code, stdin))
  return stdin
}

const rate = () => createCliRater("model-a").rate({ system: "System text", message: "<record_a>\nA\n</record_a>" })

beforeEach(() => {
  vi.clearAllMocks()
})

describe("createCliRater", () => {
  it("asks Claude Code in an empty folder without the API key, and reads its verdict and context size", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "secret-key")
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "secret-token")
    vi.stubEnv("RATER_MODEL", "model-a")
    const stdin = answerWith(cliOutput())

    expect(await rate()).toEqual({ verdict: { choice: "B", reason: "Record B did more." }, inputTokens: 14902 })

    const [command, args, options] = vi.mocked(spawn).mock.calls[0] as unknown as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }]
    expect(command).toBe("claude")
    expect(args).toEqual(expect.arrayContaining(["-p", "model-a", "medium", "System text", "--safe-mode", "--strict-mcp-config"]))
    expect(args[args.indexOf("--tools") + 1]).toBe("")
    expect(options.env).toMatchObject({ RATER_MODEL: "model-a" })
    expect(options.env).not.toHaveProperty("ANTHROPIC_API_KEY")
    expect(options.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
    expect(options.cwd).not.toBe(process.cwd())
    await expect(access(options.cwd)).rejects.toThrow()
    expect(stdin.join("")).toBe("<record_a>\nA\n</record_a>")
  })

  it("fails when Claude Code answers with an error, such as a reached usage limit", async () => {
    answerWith(cliOutput({ is_error: true, result: "Usage limit reached", structured_output: undefined }), 1)

    await expect(rate()).rejects.toThrow("Claude Code answered with an error: Usage limit reached")
  })

  it("fails with what Claude Code logged when it stops without an answer", async () => {
    answerWith("", 1)

    await expect(rate()).rejects.toThrow("claude stopped (exit 1): logged in")
  })
})

describe("createBatchLabeler", () => {
  const answered = (customId: string, content: unknown[]) => ({
    custom_id: customId,
    result: { type: "succeeded", message: { content } },
  })
  const answer = { type: "text", text: JSON.stringify({ reach: "a2", reason: "Changes eligibility for the whole program." }) }

  it("reads each label and whether the labeler deliberated before answering", async () => {
    batchLines.lines = [
      answered("label-0", [{ type: "thinking", thinking: "" }, answer]),
      answered("label-1", [answer]),
      answered("label-2", [{ type: "text", text: "not json" }]),
    ]

    const progress = await createBatchLabeler("model-a").collect("batch-1")

    expect(progress).toEqual({
      ended: true,
      labeled: [
        { id: "label-0", label: { reach: "a2", reason: "Changes eligibility for the whole program." }, deliberated: true },
        { id: "label-1", label: { reach: "a2", reason: "Changes eligibility for the whole program." }, deliberated: false },
      ],
      failed: ["label-2"],
    })
  })
})
