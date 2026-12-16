import { createHash } from "node:crypto"
import { appendFile } from "node:fs/promises"

import { buildLabelMessage, buildLabelSystemPrompt, labelPromptHash } from "./comparisons.ts"
import {
  hasIdentity,
  isApiDraw,
  loadCategory,
  loadLabelCheckAnswers,
  loadLabelDraws,
  loadLabels,
  pathsFor,
  refuseOtherLabelModel,
  refuseOtherLabelWording,
  type ApiLabelDraw,
  type LabelCheckAnswer,
} from "./files.ts"
import type { CliIdentity, CliLabeler } from "./rater.ts"
import { LINE_MARGIN } from "./raterCheck.ts"
import { buildLabelRequests } from "./recordBuilder.ts"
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

export const refuseEmptySample = (categoryId: string, draws: ApiLabelDraw[]): void => {
  const sample = sampleActs(draws, CHECKED_ACTS)
  if (sample.twice.length + sample.once.length === 0) {
    throw new Error(`No act in runs/${categoryId}/label-draws.jsonl has an API answer the label check can sample. Label acts through the API first with label ${categoryId}.`)
  }
}

export const labelTextHash = (request: { title: string; text: string | null }): string => shortHash(buildLabelMessage(request))

export const currentCheckAnswers = (
  answers: LabelCheckAnswer[],
  sample: LabelSample,
  model: string,
  identity: CliIdentity,
  system: string,
): LabelCheckAnswer[] => {
  const sampled = new Set([...sample.twice, ...sample.once])
  const promptHash = labelPromptHash(system)
  const counted = answers.filter(
    (answer) => sampled.has(answer.key) && answer.model === model && answer.promptHash === promptHash && hasIdentity(answer, identity),
  )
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

export const checkLabeler = async (
  root: string,
  categoryId: string,
  model: string,
  labeler: CliLabeler,
  onAnswer: (progress: LabelCheckProgress) => void,
): Promise<LabelCheckResult> => {
  const paths = pathsFor(root, categoryId)
  const system = buildLabelSystemPrompt(categoryId, await loadCategory(paths.category))
  const [allDraws, labels] = await Promise.all([loadLabelDraws(paths.labelDraws), loadLabels(paths.labels)])
  refuseOtherLabelWording(categoryId, allDraws, labels, labelPromptHash(system))
  const draws = allDraws.filter(isApiDraw)
  refuseOtherLabelModel(categoryId, draws, model)
  refuseEmptySample(categoryId, draws)
  const sample = sampleActs(draws, CHECKED_ACTS)
  const requests = await buildLabelRequests(root, [...sample.twice, ...sample.once])
  const textHashes = new Map(requests.map((request) => [request.key, labelTextHash(request)]))
  const earlier = currentCheckAnswers(await loadLabelCheckAnswers(paths.labelCheck), sample, model, await labeler.identity(), system).filter(
    (answer) => answer.textHash === textHashes.get(answer.key),
  )
  const answered = new Set(earlier.map(({ key }) => key))
  const unanswered = requests.filter(({ key }) => !answered.has(key))
  const firstReach = new Map([...answersByKey(draws)].map(([key, answers]) => [key, answers[0].reach]))
  const promptHash = labelPromptHash(system)
  const fresh = await inSequence(
    unanswered.map((request, index) => ({ request, index })),
    async ({ request, index }) => {
      const { label, deliberated, usage } = await labeler.label({ system, message: buildLabelMessage(request) })
      const answer: LabelCheckAnswer = {
        key: request.key,
        reach: label.reach,
        deliberated,
        reason: label.reason,
        model,
        checkedAt: new Date().toISOString(),
        promptHash,
        textHash: labelTextHash(request),
        via: "claude-code",
        ...usage,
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

export const labelCheckHolds = (draws: ApiLabelDraw[], answers: LabelCheckAnswer[], model: string, identity: CliIdentity, system: string): boolean => {
  const sample = sampleActs(draws, CHECKED_ACTS)
  const current = currentCheckAnswers(answers, sample, model, identity, system)
  return current.length === sample.twice.length + sample.once.length && summarizeLabelCheck(draws, sample, current).holds
}
