import { createHash } from "node:crypto"
import { appendFile } from "node:fs/promises"
import path from "node:path"

import { BILL_CACHE_DIR, createBillSources } from "./billSources.ts"
import { buildLabelMessage, LABEL_SYSTEM_PROMPT } from "./comparisons.ts"
import {
  isApiDraw,
  loadAmendments,
  loadLabelCheckAnswers,
  loadLabelDraws,
  pathsFor,
  type ApiLabelDraw,
  type LabelCheckAnswer,
} from "./files.ts"
import { LABEL_OUTPUT_SCHEMA, type CliLabeler } from "./rater.ts"
import { LINE_MARGIN } from "./raterCheck.ts"
import { labelRequestFor, type BillToLabel } from "./recordBuilder.ts"
import { inSequence } from "./voteSources.ts"

export const CHECKED_ACTS = 100
export const ONCE_LINE = 0.95

export interface LabelSample {
  twice: string[]
  once: string[]
}

export interface LabelCheckSummary {
  answers: number
  twice: { acts: number; agreement: number; apiAgreement: number; needed: number }
  deliberation: { share: number; apiShare: number; needed: number }
  once: { acts: number; undeliberated: number; agreement: number; needed: number }
  meanInputTokens: number
  holds: boolean
}

export interface LabelCheckProgress {
  answer: LabelCheckAnswer
  agrees: boolean
  done: number
  total: number
}

export interface LabelCheckResult extends LabelCheckSummary {
  file: string
}

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16)

const sampleRank = (key: string): string => createHash("sha256").update(`label-check|${key}`).digest("hex")

const share = (count: number, total: number): number => (total === 0 ? 0 : count / total)

const answersByKey = (draws: ApiLabelDraw[]): Map<string, ApiLabelDraw[]> =>
  draws.reduce((byKey, draw) => byKey.set(draw.key, [...(byKey.get(draw.key) ?? []), draw]), new Map<string, ApiLabelDraw[]>())

const inSampleOrder = (keys: string[], count: number): string[] =>
  keys
    .map((key) => ({ key, rank: sampleRank(key) }))
    .toSorted((a, b) => a.rank.localeCompare(b.rank))
    .slice(0, count)
    .map(({ key }) => key)

export const sampleActs = (draws: ApiLabelDraw[], count: number): LabelSample => {
  const acts = [...answersByKey(draws)]
  const keysWhere = (wanted: (answers: ApiLabelDraw[]) => boolean): string[] => acts.flatMap(([key, answers]) => (wanted(answers) ? [key] : []))
  return {
    twice: inSampleOrder(keysWhere((answers) => answers[0].deliberated && answers.length >= 2), count),
    once: inSampleOrder(keysWhere((answers) => answers.length === 1 && !answers[0].deliberated), count),
  }
}

export const labelPromptHash = (): string => shortHash(`${LABEL_SYSTEM_PROMPT}\n${LABEL_OUTPUT_SCHEMA}`)

export const labelTextHash = (request: { title: string; text: string | null }): string => shortHash(buildLabelMessage(request))

export const currentCheckAnswers = (answers: LabelCheckAnswer[], sample: LabelSample, model: string): LabelCheckAnswer[] => {
  const sampled = new Set([...sample.twice, ...sample.once])
  const promptHash = labelPromptHash()
  const counted = answers.filter((answer) => sampled.has(answer.key) && answer.model === model && answer.promptHash === promptHash)
  return [...new Map(counted.map((answer) => [answer.key, answer])).values()]
}

export const summarizeLabelCheck = (draws: ApiLabelDraw[], sample: LabelSample, answers: LabelCheckAnswer[]): LabelCheckSummary => {
  const byKey = answersByKey(draws)
  const apiFirst = (key: string): ApiLabelDraw | undefined => byKey.get(key)?.[0]
  const apiSecond = (key: string): ApiLabelDraw | undefined => byKey.get(key)?.[1]
  const matchesApi = (answer: LabelCheckAnswer): boolean => answer.reach === apiFirst(answer.key)?.reach
  const twice = answers.filter((answer) => sample.twice.includes(answer.key))
  const once = answers.filter((answer) => sample.once.includes(answer.key))
  const undeliberated = once.filter((answer) => !answer.deliberated)
  const agreement = share(twice.filter(matchesApi).length, twice.length)
  const apiAgreement = share(twice.filter(({ key }) => apiSecond(key)?.reach === apiFirst(key)?.reach).length, twice.length)
  const deliberated = share(twice.filter((answer) => answer.deliberated).length, twice.length)
  const apiDeliberated = share(twice.filter(({ key }) => apiSecond(key)?.deliberated).length, twice.length)
  const onceAgreement = share(undeliberated.filter(matchesApi).length, undeliberated.length)
  const summary = {
    answers: answers.length,
    twice: { acts: twice.length, agreement, apiAgreement, needed: apiAgreement - LINE_MARGIN },
    deliberation: { share: deliberated, apiShare: apiDeliberated, needed: apiDeliberated - LINE_MARGIN },
    once: { acts: once.length, undeliberated: undeliberated.length, agreement: onceAgreement, needed: ONCE_LINE },
    meanInputTokens: Math.round(share(answers.reduce((sum, answer) => sum + answer.inputTokens, 0), answers.length)),
  }
  return {
    ...summary,
    holds:
      twice.length > 0 &&
      agreement >= summary.twice.needed &&
      deliberated >= summary.deliberation.needed &&
      (undeliberated.length === 0 || onceAgreement >= ONCE_LINE),
  }
}

export const refuseOtherLabelModel = (categoryId: string, draws: ApiLabelDraw[], model: string): void => {
  const other = draws.find((draw) => draw.model !== model)?.model
  if (other !== undefined) throw new Error(`runs/${categoryId} holds labels from ${other}. Set RATER_MODEL to it.`)
}

const buildRequests = async (root: string, keys: string[]): Promise<BillToLabel[]> => {
  const sources = { bills: createBillSources(path.join(root, BILL_CACHE_DIR)), amendments: await loadAmendments(root) }
  const built = await inSequence(keys, async (key) => ({ key, request: await labelRequestFor(sources, key) }))
  const unbuilt = built.filter(({ request }) => request === null).map(({ key }) => key)
  if (unbuilt.length > 0) throw new Error(`Could not build the text of: ${unbuilt.join(", ")}`)
  return built.flatMap(({ request }) => (request === null ? [] : [request]))
}

export const checkLabeler = async (
  root: string,
  categoryId: string,
  model: string,
  labeler: CliLabeler,
  onAnswer: (progress: LabelCheckProgress) => void,
): Promise<LabelCheckResult> => {
  const paths = pathsFor(root, categoryId)
  const draws = (await loadLabelDraws(paths.labelDraws)).filter(isApiDraw)
  refuseOtherLabelModel(categoryId, draws, model)
  const sample = sampleActs(draws, CHECKED_ACTS)
  const requests = await buildRequests(root, [...sample.twice, ...sample.once])
  const textHashes = new Map(requests.map((request) => [request.key, labelTextHash(request)]))
  const earlier = currentCheckAnswers(await loadLabelCheckAnswers(paths.labelCheck), sample, model).filter(
    (answer) => answer.textHash === textHashes.get(answer.key),
  )
  const answered = new Set(earlier.map(({ key }) => key))
  const unanswered = requests.filter(({ key }) => !answered.has(key))
  const firstReach = new Map([...answersByKey(draws)].map(([key, answers]) => [key, answers[0].reach]))
  const promptHash = labelPromptHash()
  const fresh = await inSequence(
    unanswered.map((request, index) => ({ request, index })),
    async ({ request, index }) => {
      const { label, deliberated, thinkingTokens, inputTokens } = await labeler.label({ system: LABEL_SYSTEM_PROMPT, message: buildLabelMessage(request) })
      const answer: LabelCheckAnswer = {
        key: request.key,
        reach: label.reach,
        deliberated,
        thinkingTokens,
        reason: label.reason,
        model,
        checkedAt: new Date().toISOString(),
        promptHash,
        textHash: labelTextHash(request),
        via: "claude-code",
        inputTokens,
      }
      await appendFile(paths.labelCheck, `${JSON.stringify(answer)}\n`)
      onAnswer({ answer, agrees: answer.reach === firstReach.get(request.key), done: earlier.length + index + 1, total: requests.length })
      return answer
    },
  )
  const answers = [...earlier, ...fresh]
  const summary = summarizeLabelCheck(draws, sample, answers)
  return { ...summary, holds: summary.holds && answers.length === requests.length, file: paths.labelCheck }
}

export const labelCheckHolds = (draws: ApiLabelDraw[], answers: LabelCheckAnswer[], model: string): boolean => {
  const sample = sampleActs(draws, CHECKED_ACTS)
  const current = currentCheckAnswers(answers, sample, model)
  return current.length === sample.twice.length + sample.once.length && summarizeLabelCheck(draws, sample, current).holds
}
