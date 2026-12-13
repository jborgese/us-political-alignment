import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { createBatchLabeler, createCliLabeler, createCliRater, LABEL_OUTPUT_SCHEMA, openCliSession, type CliSession } from "../src/rater.ts"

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
    usage: { input_tokens: 2, cache_creation_input_tokens: 900, cache_read_input_tokens: 14000, output_tokens: 300, output_tokens_details: { thinking_tokens: 120 } },
    modelUsage: { "model-a": { inputTokens: 2, outputTokens: 300 }, "helper-model": { inputTokens: 40, outputTokens: 0 } },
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

const VERSION_OUTPUT = "2.1.341 (Claude Code)\n"

const answerWith = (stdout: string, code = 0, versionOutput = VERSION_OUTPUT): string[] => {
  const stdin: string[] = []
  vi.mocked(spawn).mockImplementation(((_command: string, args: string[]) =>
    args[0] === "--version" ? fakeChild(versionOutput, 0, []) : fakeChild(stdout, code, stdin)) as unknown as typeof spawn)
  return stdin
}

const session: CliSession = {
  model: "model-a",
  binary: "/opt/pinned/claude",
  environment: { PATH: "/opt/pinned", HOME: "/home/u", USER: "u", LANG: "C", TMPDIR: "/tmp", CLAUDE_CONFIG_DIR: "/home/u/.claude-rater", DISABLE_AUTOUPDATER: "1" },
  configFolder: "folder-id",
}

const request = { system: "System text", message: "<record_a>\nA\n</record_a>" }

const rate = () => createCliRater(session).rate(request)

const makeTemp = async (): Promise<string> => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "session-")))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const writeClaude = async (directory: string): Promise<string> => {
  await mkdir(directory, { recursive: true })
  const file = path.join(directory, "claude")
  await writeFile(file, "#!/bin/sh\n")
  await chmod(file, 0o755)
  return file
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("createCliRater", () => {
  it("asks Claude Code in an empty folder without the API key, and reads its verdict and context size", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "secret-key")
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "secret-token")
    vi.stubEnv("RATER_MODEL", "model-a")
    const stdin = answerWith(cliOutput())

    expect((await rate()).verdict).toEqual({ choice: "B", reason: "Record B did more." })

    const [command, args, options] = vi.mocked(spawn).mock.calls[1] as unknown as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }]
    expect(command).toBe(session.binary)
    expect(args).toEqual(expect.arrayContaining(["-p", "model-a", "medium", "System text", "--safe-mode", "--strict-mcp-config"]))
    expect(args[args.indexOf("--tools") + 1]).toBe("")
    expect(options.env).toBe(session.environment)
    expect(options.env).not.toHaveProperty("RATER_MODEL")
    expect(options.env).not.toHaveProperty("ANTHROPIC_API_KEY")
    expect(options.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN")
    expect(options.cwd).not.toBe(process.cwd())
    await expect(access(options.cwd)).rejects.toThrow()
    expect(stdin.join("")).toBe("<record_a>\nA\n</record_a>")
  })

  it("reads Claude Code's version before every call and calls the session's binary", async () => {
    answerWith(cliOutput())
    const rater = createCliRater(session)
    await rater.rate(request)
    await rater.rate(request)

    expect(vi.mocked(spawn).mock.calls.map(([command, args]) => [command, (args as string[])[0]])).toEqual([
      [session.binary, "--version"],
      [session.binary, "-p"],
      [session.binary, "--version"],
      [session.binary, "-p"],
    ])
    expect(vi.mocked(spawn).mock.calls.every(([, , options]) => (options as { env: unknown }).env === session.environment)).toBe(true)
  })

  it("returns the verdict with the fingerprint and token counts", async () => {
    answerWith(cliOutput())

    expect(await rate()).toEqual({
      verdict: { choice: "B", reason: "Record B did more." },
      usage: {
        claudeCodeVersion: "2.1.341",
        configFolder: session.configFolder,
        servedModels: { "model-a": 300, "helper-model": 0 },
        inputTokens: 14902,
        thinkingTokens: 120,
      },
    })
  })

  it("accepts a dated name of RATER_MODEL", async () => {
    answerWith(cliOutput({ modelUsage: { "model-a-20261101": { outputTokens: 300 } } }))

    expect((await rate()).usage.servedModels).toEqual({ "model-a-20261101": 300 })
  })

  it("stops when another model wrote output", async () => {
    answerWith(cliOutput({ modelUsage: { "model-a": { outputTokens: 300 }, "model-b": { outputTokens: 12 } } }))

    await expect(rate()).rejects.toThrow("model-b")
  })

  it("does not take model-a-beta for a dated model-a", async () => {
    answerWith(cliOutput({ modelUsage: { "model-a-beta": { outputTokens: 300 } } }))

    await expect(rate()).rejects.toThrow("model-a-beta")
  })

  it("stops when RATER_MODEL wrote nothing", async () => {
    answerWith(cliOutput({ modelUsage: { "helper-model": { outputTokens: 0 } } }))

    await expect(rate()).rejects.toThrow("model-a gave no output")
  })

  it("stops when the result has no modelUsage", async () => {
    answerWith(cliOutput({ modelUsage: undefined }))

    await expect(rate()).rejects.toThrow("modelUsage")
  })

  it("reports its identity: the version now and the folder id, never the path", async () => {
    answerWith(cliOutput())

    expect(await createCliRater(session).identity()).toEqual({ claudeCodeVersion: "2.1.341", configFolder: "folder-id" })
  })

  it("stops when the version cannot be read", async () => {
    answerWith(cliOutput(), 0, "unknown")

    await expect(rate()).rejects.toThrow("version")
  })

  it("fails when Claude Code answers with an error, such as a reached usage limit", async () => {
    answerWith(cliOutput({ is_error: true, result: "Usage limit reached", structured_output: undefined }), 1)

    await expect(rate()).rejects.toThrow("Claude Code answered with an error: Usage limit reached")
  })

  it("fails with what Claude Code logged when it stops without an answer", async () => {
    answerWith("", 1)

    await expect(rate()).rejects.toThrow("claude stopped (exit 1): logged in")
  })

  it("accepts output whose usage has no thinking token details", async () => {
    const usage = { input_tokens: 2, cache_creation_input_tokens: 900, cache_read_input_tokens: 14000, output_tokens: 300 }

    answerWith(cliOutput({ usage: { ...usage, output_tokens_details: null } }))
    expect((await rate()).verdict).toEqual({ choice: "B", reason: "Record B did more." })

    answerWith(cliOutput({ usage: { ...usage, output_tokens_details: {} } }))
    expect((await rate()).verdict).toEqual({ choice: "B", reason: "Record B did more." })
  })
})

describe("openCliSession", () => {
  const setup = async () => {
    const home = await makeTemp()
    const tmp = await makeTemp()
    const bin = path.join(home, "bin")
    const claude = await writeClaude(bin)
    await mkdir(path.join(home, ".claude-rater"))
    const env = { PATH: bin, HOME: home, USER: "u", LANG: "C", TMPDIR: tmp, CLAUDE_CONFIG_DIR: "~/.claude-rater", RATER_MODEL: "model-a", ANTHROPIC_API_KEY: "secret" }
    return { home, tmp, bin, claude, env }
  }

  it("refuses without CLAUDE_CONFIG_DIR", async () => {
    const { env } = await setup()
    const { CLAUDE_CONFIG_DIR: _unset, ...without } = env

    await expect(openCliSession("model-a", without)).rejects.toThrow("Set CLAUDE_CONFIG_DIR")
  })

  it("refuses the default config folder, by name or through a symlink", async () => {
    const { home, env } = await setup()
    await mkdir(path.join(home, ".claude"))
    await symlink(path.join(home, ".claude"), path.join(home, "link"))

    await expect(openCliSession("model-a", { ...env, CLAUDE_CONFIG_DIR: "~/.claude" })).rejects.toThrow("~/.claude")
    await expect(openCliSession("model-a", { ...env, CLAUDE_CONFIG_DIR: `${home}/link` })).rejects.toThrow("~/.claude")
  })

  it("refuses a config folder that does not exist", async () => {
    const { env } = await setup()

    await expect(openCliSession("model-a", { ...env, CLAUDE_CONFIG_DIR: "~/.missing" })).rejects.toThrow("does not exist")
  })

  it("expands a leading ~, writes a folder id once and reads it after", async () => {
    const { home, env } = await setup()

    const first = await openCliSession("model-a", env)
    const again = await openCliSession("model-a", env)

    expect(first.configFolder).toMatch(/^[0-9a-f-]{36}$/)
    expect(again.configFolder).toBe(first.configFolder)
    expect((await readFile(path.join(home, ".claude-rater", "rater-id"), "utf8")).trim()).toBe(first.configFolder)
    expect(first.environment.CLAUDE_CONFIG_DIR).toBe(path.join(home, ".claude-rater"))
  })

  it("writes a new folder id when the id file is blank", async () => {
    const { home, env } = await setup()
    await writeFile(path.join(home, ".claude-rater", "rater-id"), "  \n")

    const session = await openCliSession("model-a", env)

    expect(session.configFolder).toMatch(/^[0-9a-f-]{36}$/)
    expect((await readFile(path.join(home, ".claude-rater", "rater-id"), "utf8")).trim()).toBe(session.configFolder)
  })

  it("passes only the listed environment, with auto-update off", async () => {
    const { home, tmp, bin, env } = await setup()

    expect((await openCliSession("model-a", env)).environment).toEqual({
      PATH: bin,
      HOME: home,
      USER: "u",
      LANG: "C",
      TMPDIR: tmp,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude-rater"),
      DISABLE_AUTOUPDATER: "1",
    })
  })

  it("uses claude on the PATH by its real path", async () => {
    const { home, env } = await setup()
    const real = await writeClaude(path.join(home, "real"))
    const linked = path.join(home, "linked")
    await mkdir(linked)
    await symlink(real, path.join(linked, "claude"))

    expect((await openCliSession("model-a", { ...env, PATH: `${path.join(home, "none")}:${linked}` })).binary).toBe(real)
  })

  it("uses RATER_CLAUDE, with a leading ~ expanded, when it is set", async () => {
    const { home, env } = await setup()
    const pinned = await writeClaude(path.join(home, "pinned"))

    const session = await openCliSession("model-a", { ...env, RATER_CLAUDE: "~/pinned/claude" })

    expect(session.binary).toBe(await realpath(pinned))
  })

  it("refuses when no Claude Code is found", async () => {
    const { home, env } = await setup()

    await expect(openCliSession("model-a", { ...env, PATH: path.join(home, "empty") })).rejects.toThrow("Claude Code was not found")
  })
})

describe("createCliLabeler", () => {
  const reason = "Changes eligibility for the whole program."
  const usage = { input_tokens: 2, cache_creation_input_tokens: 900, cache_read_input_tokens: 14000, output_tokens: 300 }
  const labelOutput = (thinking: unknown, structured: unknown = { reach: "a2", reason }): string =>
    cliOutput({ structured_output: structured, usage: { ...usage, ...(thinking === undefined ? {} : { output_tokens_details: thinking }) } })
  const label = () => createCliLabeler(session).label({ system: "Label system", message: "<title>\nCare Act\n</title>" })

  it("reads the label and deliberation from Claude Code's answer", async () => {
    const stdin = answerWith(labelOutput({ thinking_tokens: 316 }))

    expect(await label()).toEqual({
      label: { reach: "a2", reason },
      deliberated: true,
      usage: {
        claudeCodeVersion: "2.1.341",
        configFolder: session.configFolder,
        servedModels: { "model-a": 300, "helper-model": 0 },
        inputTokens: 14902,
        thinkingTokens: 316,
      },
    })

    const [, args] = vi.mocked(spawn).mock.calls[1] as unknown as [string, string[]]
    expect(args[args.indexOf("--json-schema") + 1]).toBe(LABEL_OUTPUT_SCHEMA)
    expect(args[args.indexOf("--effort") + 1]).toBe("medium")
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("Label system")
    expect(stdin.join("")).toBe("<title>\nCare Act\n</title>")
  })

  it("an answer with no thinking tokens is not deliberated", async () => {
    answerWith(labelOutput({ thinking_tokens: 0 }))

    expect(await label()).toMatchObject({ deliberated: false, usage: { thinkingTokens: 0 } })
  })

  it("refuses an answer without a thinking token count", async () => {
    answerWith(labelOutput(undefined))
    await expect(label()).rejects.toThrow(/thinking/)

    answerWith(labelOutput({}))
    await expect(label()).rejects.toThrow(/thinking/)
  })

  it("refuses a class the label schema does not have", async () => {
    answerWith(labelOutput({ thinking_tokens: 0 }, { reach: "d", reason: "x" }))

    await expect(label()).rejects.toThrow()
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
