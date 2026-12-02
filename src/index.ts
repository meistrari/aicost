import type { TokenPricingTier } from './token-pricing'
import type { AICostModelProvider } from './model-list'
import { AICostModelList } from './model-list'

type LooseString<T extends string> = T | (string & {})

type InputCostUnit = 'token' | 'request' | 'pixel' | null
type OutputCostUnit = 'token' | 'request' | 'image' | null
type CacheInputCostUnit = 'token' | null

export type GoogleModalityTokenCount = {
    modality?: string
    tokenCount?: number | string
    [key: string]: unknown
}

export type GoogleUsageMetadata = {
    promptTokenCount?: number | string
    cachedContentTokenCount?: number | string
    candidatesTokenCount?: number | string
    toolUsePromptTokenCount?: number | string
    thoughtsTokenCount?: number | string
    totalTokenCount?: number | string
    promptTokensDetails?: GoogleModalityTokenCount[]
    cacheTokensDetails?: GoogleModalityTokenCount[]
    candidatesTokensDetails?: GoogleModalityTokenCount[]
    toolUsePromptTokensDetails?: GoogleModalityTokenCount[]
    serviceTier?: string
    trafficType?: string
    [key: string]: unknown
}

type ProviderModel = {
    nonGlobalCostMultiplier?: number
    introductoryPricing?: { validUntil: string, costMultiplier: number }
    pricingValidUntil?: string
    tokenPricing?: TokenPricingTier[]
    maxTokens: number | null
    name: string
    type: string
    inputCost: number | null
    inputCostAbove200kTokens?: number
    inputCostUnit: InputCostUnit
    outputCost: number | null
    outputCostAbove200kTokens?: number
    outputCostUnit: OutputCostUnit
    cacheReadInputCost: number | null
    cacheReadInputCostAbove200kTokens?: number
    cacheReadInputCostUnit: CacheInputCostUnit
    cacheCreationInputCost: number | null
    cacheCreationInputCostAbove200kTokens?: number
    cacheCreationInputCostUnit: CacheInputCostUnit
    priceTier?: number
}

type ProviderModelList = ProviderModel[]

type AICostModelListGeneric = Record<string, ProviderModelList>

const MODEL_LIST_URL = 'https://raw.githubusercontent.com/meistrari/aicost/main/model-list.json'
const MODEL_LIST_TTL_MS = 30 * 60 * 1000
const MODEL_LIST_FETCH_TIMEOUT_MS = 5000

let cachedList: AICostModelListGeneric | null = null
let lastFetchTime: number | null = null
let inFlightFetch: Promise<AICostModelListGeneric> | null = null

export type { AICostModelList, AICostModelProvider } from './model-list'

function isProviderModel(model: unknown): model is ProviderModel {
    if (!model || typeof model !== 'object')
        return false

    const candidate = model as Partial<ProviderModel>
    return typeof candidate.name === 'string' && typeof candidate.type === 'string'
        && (candidate.nonGlobalCostMultiplier === undefined || (typeof candidate.nonGlobalCostMultiplier === 'number' && Number.isFinite(candidate.nonGlobalCostMultiplier) && candidate.nonGlobalCostMultiplier > 0))
        && (candidate.introductoryPricing === undefined || (candidate.introductoryPricing !== null
            && typeof candidate.introductoryPricing.validUntil === 'string'
            && Number.isFinite(Date.parse(candidate.introductoryPricing.validUntil))
            && typeof candidate.introductoryPricing.costMultiplier === 'number'
            && Number.isFinite(candidate.introductoryPricing.costMultiplier)
            && candidate.introductoryPricing.costMultiplier > 0))
        && (candidate.pricingValidUntil === undefined || (typeof candidate.pricingValidUntil === 'string' && Number.isFinite(Date.parse(candidate.pricingValidUntil))))
}

function isAICostModelList(value: unknown): value is AICostModelListGeneric {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false

    return Object.values(value as Record<string, unknown>).every(models =>
        Array.isArray(models) && models.every(isProviderModel),
    )
}

function hasTokenPricingDimensions(list: AICostModelListGeneric): boolean {
    return Object.values(list).some(models => models.some(model => Array.isArray(model.tokenPricing) && model.tokenPricing.length > 0))
}

function preservesGooglePricingDimensions(list: AICostModelListGeneric): boolean {
    const bundled = AICostModelList as unknown as AICostModelListGeneric
    return ['gemini-api', 'vertex-ai'].every(provider => (bundled[provider] ?? []).every((model) => {
        const remote = list[provider]?.find(candidate => candidate.name === model.name)
        return (provider !== 'gemini-api' || remote?.tokenPricing?.length)
            && (model.introductoryPricing === undefined || remote?.introductoryPricing !== undefined)
            && (model.nonGlobalCostMultiplier === undefined || remote?.nonGlobalCostMultiplier !== undefined)
            && (model.tokenPricing ?? []).every((tier) => {
                if (tier.inputAudioCost === undefined && tier.cacheReadAudioCost === undefined)
                    return true
                const remoteTier = remote?.tokenPricing?.find(candidate => candidate.serviceTier === tier.serviceTier && candidate.aboveInputTokens === tier.aboveInputTokens)
                return (tier.inputAudioCost === undefined || remoteTier?.inputAudioCost !== undefined)
                    && (tier.cacheReadAudioCost === undefined || remoteTier?.cacheReadAudioCost !== undefined)
            })
    }))
}

function calculateResolvedCost(unitCost: number | null, amount: number): number {
    return Number(((unitCost ?? 0) * amount).toFixed(10))
}

function toNonNegativeAmount(value: unknown, fallback = 0): number {
    const amount = typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : value

    return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
        ? amount
        : fallback
}

/**
 * Fetches the list of available AI model providers
 * and their associated model information.
 *
 * - It first fetches from the latest version of the
 * list from the github repository.
 * - If the list couldn't be fetched, it falls back to
 * the static list imported from the package itself.
 *
 * @returns The list of available AI model providers and their associated model information.
 */
export async function getAICostModelList(): Promise<AICostModelListGeneric> {
    const now = Date.now()

    if (cachedList && lastFetchTime && (now - lastFetchTime < MODEL_LIST_TTL_MS)) {
        return cachedList
    }

    if (!inFlightFetch) {
        const abortController = new AbortController()
        const timeoutHandle = setTimeout(() => abortController.abort(), MODEL_LIST_FETCH_TIMEOUT_MS)

        inFlightFetch = fetch(MODEL_LIST_URL, { signal: abortController.signal })
            .then(async (res) => {
                if (!res.ok) {
                    throw new Error(`Failed to fetch model list: HTTP ${res.status}`)
                }

                const json = await res.json()
                if (!isAICostModelList(json)) {
                    throw new Error('Failed to fetch model list: invalid JSON format')
                }
                // During rollout/CDN propagation the remote catalog can still have the old schema.
                // Replacing the bundled list would silently erase TTL, context and service-tier rates.
                if (hasTokenPricingDimensions(AICostModelList as unknown as AICostModelListGeneric) && !hasTokenPricingDimensions(json)) {
                    throw new Error('Remote model list predates billing dimensions')
                }
                if (!preservesGooglePricingDimensions(json))
                    throw new Error('Remote model list predates Google backend and regional pricing')

                lastFetchTime = Date.now()
                cachedList = json
                return json
            })
            .catch((error) => {
                if (typeof process !== 'undefined' && process.env.NODE_ENV !== 'test') {
                    console.warn(`Falling back to bundled model list: ${error instanceof Error ? error.message : String(error)}`)
                }

                const fallback = cachedList ?? AICostModelList as unknown as AICostModelListGeneric
                cachedList = fallback
                lastFetchTime = Date.now()
                return fallback
            })
            .finally(() => {
                clearTimeout(timeoutHandle)
                inFlightFetch = null
            })
    }

    return await inFlightFetch
}

export async function calculateCost<P extends LooseString<AICostModelProvider>>(options: {
    provider: P
    model: P extends AICostModelProvider ? typeof AICostModelList[P][number]['name'] : string
    inputAmount: number
    outputAmount?: number
    /** With Google metadata lacking candidatesTokenCount, outputAmount already includes thinking. Defaults to false. */
    outputAmountIncludesThinking?: boolean
    cacheReadInputTokens?: number
    cacheCreationInputTokens?: number
    usageMetadata?: GoogleUsageMetadata
    /** Subsets of cacheCreationInputTokens. */
    cacheCreationInputTokens1h?: number
    cacheCreationInputTokens12h?: number
    /** Actual billed tier reported by the provider, not the requested `auto` tier. */
    serviceTier?: string
    /** Direct Anthropic US-only inference adds 10% to all token categories. */
    inferenceGeo?: string
    /** Actual Vertex endpoint location. Omitted preserves legacy global pricing. */
    region?: string
    /** ISO timestamp of the original provider request; defaults to the current time. */
    pricingDate?: string
    /** Reject missing rates for consumed categories instead of treating them as free. */
    strict?: boolean
}): Promise<{
    inputCost: number
    outputCost: number
    cacheReadInputCost: number
    cacheCreationInputCost: number
    inputCostUnit: InputCostUnit
    outputCostUnit: OutputCostUnit
    cacheReadInputCostUnit: CacheInputCostUnit
    cacheCreationInputCostUnit: CacheInputCostUnit
}> {
    const modelList = await getAICostModelList()
    const vertexGeminiAlias = options.provider === 'vertex_ai' && options.model.startsWith('vertex_ai/gemini-')
    const pricingProvider = vertexGeminiAlias ? 'vertex-ai' : options.provider
    const pricingModel = vertexGeminiAlias ? options.model.slice('vertex_ai/'.length) : options.model
    const providerModels = modelList[pricingProvider]

    if (!providerModels)
        throw new Error(`Provider ${options.provider} not found`)

    const modelInfo = providerModels.find(m => m.name === pricingModel)

    if (!modelInfo)
        throw new Error(`Model ${options.model} not found for provider ${options.provider}`)

    const pricingTime = options.pricingDate === undefined ? Date.now() : Date.parse(options.pricingDate)
    if (!Number.isFinite(pricingTime))
        throw new Error('Invalid pricing date')
    if (modelInfo.pricingValidUntil && pricingTime >= Date.parse(modelInfo.pricingValidUntil))
        throw new Error(`Expired pricing for ${options.provider}/${options.model}; refresh rates before pricing this request`)
    const introductoryPricing = modelInfo.introductoryPricing
    const introductoryMultiplier = introductoryPricing && pricingTime < Date.parse(introductoryPricing.validUntil)
        ? introductoryPricing.costMultiplier
        : 1
    let regionalMultiplier = 1
    if (pricingProvider === 'vertex-ai' && options.region !== undefined && options.region !== 'global') {
        if (!options.region || modelInfo.nonGlobalCostMultiplier === undefined)
            throw new Error(`No regional pricing for ${options.provider}/${options.model} in ${options.region}`)
        regionalMultiplier = modelInfo.nonGlobalCostMultiplier
    }

    regionalMultiplier *= introductoryMultiplier

    const metadata = options.usageMetadata
    const promptTokens = toNonNegativeAmount(metadata?.promptTokenCount, options.inputAmount)
    const rawCacheReadInputTokens = toNonNegativeAmount(
        metadata?.cachedContentTokenCount,
        toNonNegativeAmount(options.cacheReadInputTokens),
    )
    const cacheReadInputTokens = metadata
        ? Math.min(promptTokens, rawCacheReadInputTokens)
        : rawCacheReadInputTokens
    const cacheCreationInputTokens = toNonNegativeAmount(options.cacheCreationInputTokens)
    const thinkingTokens = toNonNegativeAmount(metadata?.thoughtsTokenCount)
    // Preserve the public visible-output fallback unless the caller explicitly supplies an inclusive total.
    const fallbackCandidates = Math.max(0, toNonNegativeAmount(options.outputAmount) - (options.outputAmountIncludesThinking ? thinkingTokens : 0))
    const candidateTokens = toNonNegativeAmount(metadata?.candidatesTokenCount, fallbackCandidates)
    const toolUsePromptTokens = toNonNegativeAmount(metadata?.toolUsePromptTokenCount)
    const accountedMetadataTokens = promptTokens + candidateTokens + thinkingTokens
    const reportedTotalTokens = toNonNegativeAmount(metadata?.totalTokenCount, accountedMetadataTokens)
    const separatelyReportedToolUseTokens = metadata
        ? Math.min(toolUsePromptTokens, Math.max(0, reportedTotalTokens - accountedMetadataTokens))
        : 0
    const inputAmount = metadata
        ? promptTokens - cacheReadInputTokens + separatelyReportedToolUseTokens
        : options.inputAmount
    const outputAmount = metadata ? candidateTokens + thinkingTokens : toNonNegativeAmount(options.outputAmount)
    const contextAmount = metadata
        ? promptTokens + separatelyReportedToolUseTokens
        : inputAmount + cacheReadInputTokens + cacheCreationInputTokens
    const google = pricingProvider === 'vertex-ai' || options.provider === 'gemini-api'
    const metadataTier = google ? metadata?.serviceTier?.toLowerCase() : undefined
    const trafficTier = google && metadata?.trafficType
        ? ({ ON_DEMAND: 'standard', ON_DEMAND_PRIORITY: 'priority', ON_DEMAND_FLEX: 'flex' } as Record<string, string>)[metadata.trafficType]
        : undefined
    if (google && metadata?.trafficType && !trafficTier)
        throw new Error(`Unsupported Google traffic type: ${metadata.trafficType}`)
    const requestedTier = google ? options.serviceTier?.toLowerCase() : options.serviceTier
    const actualTier = metadataTier ?? trafficTier
    if ((metadataTier && trafficTier && metadataTier !== trafficTier)
        || (actualTier && requestedTier && requestedTier !== 'auto' && requestedTier !== 'default' && requestedTier !== actualTier)) {
        throw new Error('Conflicting Google service tiers')
    }
    const resolvedTier = actualTier ?? requestedTier
    const serviceTier = resolvedTier === 'default' || resolvedTier === 'auto'
        ? 'standard'
        : resolvedTier ?? 'standard'
    const tiers = modelInfo.tokenPricing?.filter(tier => tier.serviceTier === serviceTier)
    if (serviceTier !== 'standard' && !tiers?.length)
        throw new Error(`No ${serviceTier} pricing for ${options.provider}/${options.model}`)
    const rates = {
        inputCost: serviceTier === 'standard' ? modelInfo.inputCost : null,
        outputCost: serviceTier === 'standard' ? modelInfo.outputCost : null,
        cacheReadInputCost: serviceTier === 'standard' ? modelInfo.cacheReadInputCost : null,
        cacheCreationInputCost: serviceTier === 'standard' ? modelInfo.cacheCreationInputCost : null,
        inputAudioCost: undefined as number | null | undefined,
        outputAudioCost: undefined as number | undefined,
        cacheReadAudioCost: undefined as number | undefined,
        cacheCreationInputCost1h: undefined as number | undefined,
        cacheCreationInputCost12h: undefined as number | undefined,
    }
    // Compatibility with previously published catalogs. New catalogs use explicit thresholds.
    if (!modelInfo.tokenPricing && contextAmount > 200_000) {
        rates.inputCost = modelInfo.inputCostAbove200kTokens ?? rates.inputCost
        rates.outputCost = modelInfo.outputCostAbove200kTokens ?? rates.outputCost
        rates.cacheReadInputCost = modelInfo.cacheReadInputCostAbove200kTokens ?? rates.cacheReadInputCost
        rates.cacheCreationInputCost = modelInfo.cacheCreationInputCostAbove200kTokens ?? rates.cacheCreationInputCost
    }
    for (const tier of [...(tiers ?? [])].sort((a, b) => a.aboveInputTokens - b.aboveInputTokens)) {
        if (tier.aboveInputTokens > 0 && contextAmount <= tier.aboveInputTokens)
            continue
        for (const field of Object.keys(rates) as (keyof typeof rates)[]) {
            const value = tier[field]
            if (field === 'inputAudioCost' && value !== undefined)
                rates.inputAudioCost = value
            else if (typeof value === 'number')
                rates[field] = value
        }
    }
    const writes1h = toNonNegativeAmount(options.cacheCreationInputTokens1h)
    const writes12h = toNonNegativeAmount(options.cacheCreationInputTokens12h)
    if (writes1h + writes12h > cacheCreationInputTokens)
        throw new Error('Cache TTL token counts exceed total cache creation tokens')
    const defaultWrites = cacheCreationInputTokens - writes1h - writes12h
    function price(rate: number | null | undefined, amount: number, category: string): number {
        if (options.strict && amount > 0 && rate == null)
            throw new Error(`Missing ${category} rate for ${options.provider}/${options.model}`)
        return calculateResolvedCost(rate ?? null, amount)
    }
    // Explicit TTL counts must never silently receive a shorter TTL's rate.
    if ((writes1h > 0 && rates.cacheCreationInputCost1h == null) || (writes12h > 0 && rates.cacheCreationInputCost12h == null))
        throw new Error(`Missing cache TTL rate for ${options.provider}/${options.model}`)
    const multiplier = regionalMultiplier * (options.provider === 'anthropic' && options.inferenceGeo === 'us' ? 1.1 : 1)
    const audioTokens = (details?: GoogleModalityTokenCount[]) => (details ?? []).reduce((total, item) =>
        item.modality?.toUpperCase() === 'AUDIO' ? total + toNonNegativeAmount(item.tokenCount) : total, 0)
    let promptAudioTokens = audioTokens(metadata?.promptTokensDetails)
    const outputAudioTokens = audioTokens(metadata?.candidatesTokensDetails)
    let cachedAudioTokens = audioTokens(metadata?.cacheTokensDetails)
    if (!metadata?.promptTokensDetails?.length && cachedAudioTokens > 0) {
        // A wholly cached prompt is fully described by its cache modalities.
        if (promptTokens === cacheReadInputTokens) {
            promptAudioTokens = cachedAudioTokens
        }
        else if (rates.inputAudioCost !== undefined && rates.inputAudioCost !== rates.inputCost) {
            throw new Error('Missing prompt modality breakdown for partially cached audio input')
        }
        else {
            // The fresh split cannot change cost when fresh audio and text have the same rate.
            promptAudioTokens = cachedAudioTokens
        }
    }
    if (promptAudioTokens > 0 && cacheReadInputTokens > 0 && !metadata?.cacheTokensDetails?.length) {
        if (promptAudioTokens === promptTokens) {
            cachedAudioTokens = cacheReadInputTokens
        }
        else if ((rates.inputAudioCost !== undefined && rates.inputAudioCost !== rates.inputCost)
            || (rates.cacheReadAudioCost !== undefined && rates.cacheReadAudioCost !== rates.cacheReadInputCost)) {
            throw new Error('Missing cache modality breakdown for mixed audio input')
        }
    }
    if (promptAudioTokens > promptTokens || cachedAudioTokens > promptAudioTokens || cachedAudioTokens > cacheReadInputTokens || outputAudioTokens > outputAmount)
        throw new Error('Modality token counts exceed their totals')
    const toolUseAudioTokens = audioTokens(metadata?.toolUsePromptTokensDetails)
    if (toolUseAudioTokens > toolUsePromptTokens)
        throw new Error('Tool-use modality token counts exceed their total')
    let separateToolAudioTokens = 0
    if (separatelyReportedToolUseTokens > 0) {
        if (separatelyReportedToolUseTokens === toolUsePromptTokens)
            separateToolAudioTokens = toolUseAudioTokens
        else if (toolUseAudioTokens === toolUsePromptTokens)
            separateToolAudioTokens = separatelyReportedToolUseTokens
        else if (toolUseAudioTokens > 0 && rates.inputAudioCost !== undefined && rates.inputAudioCost !== rates.inputCost)
            throw new Error('Ambiguous modality breakdown for partially included tool-use input')
    }
    // Tool-use modalities are additional only when the total excludes them from the prompt.
    const inputAudioTokens = Math.min(inputAmount, promptAudioTokens - cachedAudioTokens + separateToolAudioTokens)
    // When this model publishes a distinct audio dimension, a missing tier-specific
    // rate is unknown, not permission to bill audio at the text price.
    if (google && inputAudioTokens > 0 && rates.inputAudioCost == null
        && modelInfo.tokenPricing?.some(tier => tier.inputAudioCost !== undefined)) {
        throw new Error(`Missing ${serviceTier} audio input rate for ${options.provider}/${options.model}`)
    }
    if (google && cachedAudioTokens > 0 && rates.cacheReadAudioCost === undefined
        && modelInfo.tokenPricing?.some(tier => tier.cacheReadAudioCost !== undefined)) {
        throw new Error(`Missing ${serviceTier} audio cache read rate for ${options.provider}/${options.model}`)
    }
    const resolvedInputCost = (
        price(rates.inputCost, inputAmount - inputAudioTokens, 'input')
        + price(rates.inputAudioCost === undefined ? rates.inputCost : rates.inputAudioCost, inputAudioTokens, 'audio input')
    ) * multiplier
    const resolvedOutputCost = (
        price(rates.outputCost, outputAmount - outputAudioTokens, 'output')
        + price(rates.outputAudioCost ?? rates.outputCost, outputAudioTokens, 'audio output')
    ) * multiplier
    const resolvedCacheReadInputCost = (
        price(rates.cacheReadInputCost, cacheReadInputTokens - cachedAudioTokens, 'cache read')
        + price(rates.cacheReadAudioCost ?? rates.cacheReadInputCost, cachedAudioTokens, 'audio cache read')
    ) * multiplier
    const resolvedCacheCreationInputCost = (
        price(rates.cacheCreationInputCost, defaultWrites, 'cache write')
        + price(rates.cacheCreationInputCost1h, writes1h, 'one-hour cache write')
        + price(rates.cacheCreationInputCost12h, writes12h, 'twelve-hour cache write')
    ) * multiplier

    return {
        inputCost: resolvedInputCost,
        outputCost: resolvedOutputCost,
        cacheReadInputCost: resolvedCacheReadInputCost,
        cacheCreationInputCost: resolvedCacheCreationInputCost,
        inputCostUnit: modelInfo.inputCostUnit,
        outputCostUnit: modelInfo.outputCostUnit,
        cacheReadInputCostUnit: modelInfo.cacheReadInputCostUnit,
        cacheCreationInputCostUnit: modelInfo.cacheCreationInputCostUnit,
    }
}

export async function getModelInfo(options: {
    provider: AICostModelProvider
    model: string
}): Promise<ProviderModel | undefined> {
    const modelList = await getAICostModelList()
    const vertexGeminiAlias = options.provider === 'vertex_ai' && options.model.startsWith('vertex_ai/gemini-')
    const pricingProvider = vertexGeminiAlias ? 'vertex-ai' : options.provider
    const pricingModel = vertexGeminiAlias ? options.model.slice('vertex_ai/'.length) : options.model
    const providerModels = modelList[pricingProvider]

    if (!providerModels)
        return undefined

    return providerModels.find(m => m.name === pricingModel)
}

export async function getProviderList(): Promise<Array<LooseString<AICostModelProvider>>> {
    const modelList = await getAICostModelList()
    return Object.keys(modelList)
}

export async function getModelList(provider: AICostModelProvider): Promise<ProviderModelList> {
    const modelList = await getAICostModelList()
    return modelList[provider] ?? []
}
