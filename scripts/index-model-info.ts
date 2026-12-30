import { extractTokenPricing } from '../src/token-pricing'
import type { TokenPricingTier } from '../src/token-pricing'
import { join } from 'node:path'
import { additionalModels } from './additional-models'
import { applyGemini37AudioAndBatchCacheRules, geminiApiModels, vertexAudioPricing, vertexNonGlobalMultipliers } from './google-models'

type ModelMode = 'chat' | 'completion' | 'embedding' | 'responses'
type InputCostUnit = 'token' | 'request' | 'pixel' | null
type OutputCostUnit = 'token' | 'request' | 'image' | null
type CacheInputCostUnit = 'token' | null

export type RawModel = {
    pricingValidUntil?: string
    tokenPricing?: TokenPricingTier[]
    litellm_provider?: string
    mode?: string
    max_tokens?: number | null
    input_cost_per_token?: number | null
    input_cost_per_token_above_200k_tokens?: number | null
    input_cost_per_request?: number | null
    input_cost_per_pixel?: number | null
    output_cost_per_token?: number | null
    output_cost_per_token_above_200k_tokens?: number | null
    output_cost_per_request?: number | null
    output_cost_per_image?: number | null
    cache_read_input_token_cost?: number | null
    cache_read_input_token_cost_above_200k_tokens?: number | null
    cache_creation_input_token_cost?: number | null
    cache_creation_input_token_cost_above_200k_tokens?: number | null
}

type RawModelIndex = Record<string, RawModel>

type IndexedModel = {
    promotion?: { endsAt: string, unchanged: ('input' | 'output')[] }
    nonGlobalCostMultiplier?: number
    pricingValidUntil?: string
    tokenPricing?: TokenPricingTier[]
    maxTokens: number | null
    name: string
    type: ModelMode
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

const ROOT_DIR = join(import.meta.dir, '..')
const MODEL_LIST_TS_PATH = join(ROOT_DIR, 'src', 'model-list.ts')
const MODEL_LIST_JSON_PATH = join(ROOT_DIR, 'model-list.json')

const providerMapping: Record<string, string[]> = {
    'vertex-ai': ['vertex_ai-text-models', 'vertex_ai-chat-models', 'vertex_ai-code-text-models', 'vertex_ai-language-models', 'vertex_ai-vision-models', 'vertex_ai-embedding-models'],
}

const providerAliasMapping = Object.entries(providerMapping).reduce<Record<string, string>>((acc, [provider, aliases]) => {
    for (const alias of aliases) {
        acc[alias] = provider
    }

    return acc
}, {})

// These provider keys are intentionally excluded from publishing.
const blockList = new Set(['palm', 'gemini'])
const allowedModes = new Set<ModelMode>(['chat', 'completion', 'embedding', 'responses'])

function isModelMode(mode: string): mode is ModelMode {
    return allowedModes.has(mode as ModelMode)
}

function toNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function toOptionalString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined
}

function normalizeRawModel(value: unknown): RawModel | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null
    }

    const model = value as Record<string, unknown>

    return {
        tokenPricing: extractTokenPricing(model),
        litellm_provider: toOptionalString(model.litellm_provider),
        mode: toOptionalString(model.mode),
        max_tokens: toNullableNumber(model.max_tokens),
        input_cost_per_token: toNullableNumber(model.input_cost_per_token),
        input_cost_per_token_above_200k_tokens: toNullableNumber(model.input_cost_per_token_above_200k_tokens),
        input_cost_per_request: toNullableNumber(model.input_cost_per_request),
        input_cost_per_pixel: toNullableNumber(model.input_cost_per_pixel),
        output_cost_per_token: toNullableNumber(model.output_cost_per_token),
        output_cost_per_token_above_200k_tokens: toNullableNumber(model.output_cost_per_token_above_200k_tokens),
        output_cost_per_request: toNullableNumber(model.output_cost_per_request),
        output_cost_per_image: toNullableNumber(model.output_cost_per_image),
        cache_read_input_token_cost: toNullableNumber(model.cache_read_input_token_cost),
        cache_read_input_token_cost_above_200k_tokens: toNullableNumber(model.cache_read_input_token_cost_above_200k_tokens),
        cache_creation_input_token_cost: toNullableNumber(model.cache_creation_input_token_cost),
        cache_creation_input_token_cost_above_200k_tokens: toNullableNumber(model.cache_creation_input_token_cost_above_200k_tokens),
    }
}

function isProviderNameSafe(provider: string): boolean {
    return /^[\w.-]+$/.test(provider)
}

async function writeIfChanged(filePath: string, content: string): Promise<void> {
    const file = Bun.file(filePath)

    if (await file.exists()) {
        const currentContent = await file.text()
        if (currentContent === content) {
            return
        }
    }

    await Bun.write(filePath, content)
}

async function fetchModelIndex(): Promise<RawModelIndex> {
    try {
        const response = await fetch(
            'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
            { signal: AbortSignal.timeout(30_000) },
        )
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
        }

        const json = await response.json()
        if (!json || typeof json !== 'object' || Array.isArray(json)) {
            throw new Error('Unexpected JSON format: expected root object')
        }

        return Object.entries(json as Record<string, unknown>).reduce<RawModelIndex>((acc, [name, rawModel]) => {
            const model = normalizeRawModel(rawModel)
            if (model) {
                acc[name] = model
            }

            return acc
        }, {})
    }
    catch (error) {
        throw new Error(`Failed to fetch LiteLLM model index: ${error instanceof Error ? error.message : String(error)}`)
    }
}

/**
 * Calculate price tier ($ to $$$$$) based on combined input/output cost
 * Heuristic based on typical AI model pricing ranges:
 * $ - Very cheap (< $0.50 per 1M tokens)
 * $$ - Cheap ($0.50 - $2 per 1M tokens)
 * $$$ - Moderate ($2 - $10 per 1M tokens)
 * $$$$ - Expensive ($10 - $15 per 1M tokens)
 * $$$$$ - Very expensive (> $15 per 1M tokens)
 */
function calculatePriceTier(inputCost: number | null, outputCost: number | null, inputUnit: InputCostUnit, outputUnit: OutputCostUnit): number | undefined {
    if (inputCost == null && outputCost == null)
        return undefined

    let normalizedInputCost = 0
    let normalizedOutputCost = 0

    if (inputCost != null && inputUnit === 'token') {
        normalizedInputCost = inputCost
    }
    else if (inputCost != null && inputUnit === 'request') {
        // Heuristic normalization: treat one request as roughly 1k token-equivalent pricing.
        normalizedInputCost = inputCost / 1000
    }
    else if (inputCost != null && inputUnit === 'pixel') {
        // Heuristic normalization for vision models to fit token-like pricing buckets.
        normalizedInputCost = inputCost * 100
    }

    if (outputCost != null && outputUnit === 'token') {
        normalizedOutputCost = outputCost
    }
    else if (outputCost != null && outputUnit === 'request') {
        // Heuristic normalization: treat one request as roughly 1k token-equivalent pricing.
        normalizedOutputCost = outputCost / 1000
    }
    else if (outputCost != null && outputUnit === 'image') {
        // Heuristic normalization for image outputs to fit token-like pricing buckets.
        normalizedOutputCost = outputCost / 1000
    }

    // Weight output 2x because generation pricing generally dominates total cost.
    const avgCost = (normalizedInputCost + normalizedOutputCost * 2) / 3
    const costPerMillion = avgCost * 1_000_000

    if (costPerMillion < 0.5)
        return 1
    if (costPerMillion < 2)
        return 2
    if (costPerMillion < 10)
        return 3
    if (costPerMillion < 15)
        return 4
    return 5
}

const flashNames = ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']

export function buildModelPerProvider(modelIndex: RawModelIndex): Record<string, IndexedModel[]> {
    const modelList = Object.entries(modelIndex).map(([name, model]) =>
        model.litellm_provider === 'gemini' && name === 'gemini/gemini-4-argon'
            ? { name: 'gemini-4-argon', model: { ...model, litellm_provider: 'gemini-api' } }
            : { name, model },
    )

    for (const name of flashNames) {
        const model = modelIndex[`gemini/${name}`]
        if (model?.litellm_provider === 'gemini')
            modelList.push({ name, model: { ...model, litellm_provider: 'gemini-api' } })
    }

    return modelList.reduce<Record<string, IndexedModel[]>>((acc, { model, name }) => {
        const litellmProvider = model.litellm_provider
        const mode = model.mode

        if (!litellmProvider || !mode || blockList.has(litellmProvider) || !isModelMode(mode)) {
            return acc
        }

        const provider = providerAliasMapping[litellmProvider] ?? litellmProvider
        if (!acc[provider])
            acc[provider] = []

        const inputCostPerToken = toNullableNumber(model.input_cost_per_token)
        const inputCostPerTokenAbove200kTokens = toNullableNumber(model.input_cost_per_token_above_200k_tokens)
        const inputCostPerRequest = toNullableNumber(model.input_cost_per_request)
        const inputCostPerPixel = toNullableNumber(model.input_cost_per_pixel)
        const outputCostPerToken = toNullableNumber(model.output_cost_per_token)
        const outputCostPerTokenAbove200kTokens = toNullableNumber(model.output_cost_per_token_above_200k_tokens)
        const outputCostPerRequest = toNullableNumber(model.output_cost_per_request)
        const outputCostPerImage = toNullableNumber(model.output_cost_per_image)
        const cacheReadInputTokenCost = toNullableNumber(model.cache_read_input_token_cost)
        const cacheReadInputTokenCostAbove200kTokens = toNullableNumber(model.cache_read_input_token_cost_above_200k_tokens)
        const cacheCreationInputTokenCost = toNullableNumber(model.cache_creation_input_token_cost)
        const cacheCreationInputTokenCostAbove200kTokens = toNullableNumber(model.cache_creation_input_token_cost_above_200k_tokens)

        // Priority order is intentional: token > request > pixel.
        const inputCost = inputCostPerToken ?? inputCostPerRequest ?? inputCostPerPixel ?? null
        const inputCostUnit: InputCostUnit = inputCostPerToken != null
            ? 'token'
            : inputCostPerRequest != null
                ? 'request'
                : inputCostPerPixel != null
                    ? 'pixel'
                    : null

        // Priority order is intentional: token > request > image.
        const outputCost = outputCostPerToken ?? outputCostPerRequest ?? outputCostPerImage ?? null
        const outputCostUnit: OutputCostUnit = outputCostPerToken != null
            ? 'token'
            : outputCostPerRequest != null
                ? 'request'
                : outputCostPerImage != null
                    ? 'image'
                    : null

        const cacheReadInputCost = cacheReadInputTokenCost
        const cacheCreationInputCost = cacheCreationInputTokenCost
        const cacheReadInputCostUnit: CacheInputCostUnit
            = cacheReadInputTokenCost != null || cacheReadInputTokenCostAbove200kTokens != null ? 'token' : null
        const cacheCreationInputCostUnit: CacheInputCostUnit
            = cacheCreationInputTokenCost != null || cacheCreationInputTokenCostAbove200kTokens != null ? 'token' : null
        const priceTier = calculatePriceTier(inputCost, outputCost, inputCostUnit, outputCostUnit)

        const structured: IndexedModel = {
            ...(model.pricingValidUntil ? { pricingValidUntil: model.pricingValidUntil } : {}),
            ...(model.tokenPricing?.length ? { tokenPricing: model.tokenPricing } : {}),
            maxTokens: toNullableNumber(model.max_tokens),
            name,
            type: mode,
            inputCost,
            ...(inputCostPerTokenAbove200kTokens != null ? { inputCostAbove200kTokens: inputCostPerTokenAbove200kTokens } : {}),
            inputCostUnit,
            outputCost,
            ...(outputCostPerTokenAbove200kTokens != null ? { outputCostAbove200kTokens: outputCostPerTokenAbove200kTokens } : {}),
            outputCostUnit,
            cacheReadInputCost,
            ...(cacheReadInputTokenCostAbove200kTokens != null ? { cacheReadInputCostAbove200kTokens: cacheReadInputTokenCostAbove200kTokens } : {}),
            cacheReadInputCostUnit,
            cacheCreationInputCost,
            ...(cacheCreationInputTokenCostAbove200kTokens != null ? { cacheCreationInputCostAbove200kTokens: cacheCreationInputTokenCostAbove200kTokens } : {}),
            cacheCreationInputCostUnit,
            ...(priceTier ? { priceTier } : {}),
        }

        acc[provider].push(structured)
        return acc
    }, {})
}

export function mergeAdditionalModels(models: Record<string, IndexedModel[]>): Record<string, IndexedModel[]> {
    const result = { ...models }
    for (const [provider, additions] of Object.entries(buildModelPerProvider(additionalModels))) {
        const byName = new Map((result[provider] ?? []).map(model => [model.name, model]))
        for (const model of additions)
            byName.set(model.name, model)
        result[provider] = [...byName.values()]
    }
    const geminiModels = new Map((result['gemini-api'] ?? []).map(model => [model.name, model]))
    for (const model of buildModelPerProvider(geminiApiModels)['gemini-api'] ?? [])
        geminiModels.set(model.name, model)
    const flash37 = geminiModels.get('gemini-3.7-flash')
    if (flash37)
        geminiModels.set(flash37.name, { ...flash37, tokenPricing: applyGemini37AudioAndBatchCacheRules(flash37) })
    result['gemini-api'] = [...geminiModels.values()]
    const vertexModels = new Map((result['vertex-ai'] ?? []).map(model => [model.name, model]))
    for (const model of result.vertex_ai ?? []) {
        if (!model.name.startsWith('vertex_ai/gemini-'))
            continue
        const name = model.name.slice('vertex_ai/'.length)
        if (!vertexModels.has(name))
            vertexModels.set(name, { ...model, name })
    }
    result['vertex-ai'] = [...vertexModels.values()].map((model) => {
        const patches = vertexAudioPricing[model.name]
        const tiers = new Map((model.tokenPricing ?? []).map(tier => [`${tier.serviceTier}:${tier.aboveInputTokens}`, tier]))
        for (const patch of patches ?? []) {
            const key = `${patch.serviceTier}:${patch.aboveInputTokens}`
            tiers.set(key, { ...tiers.get(key), ...patch })
        }
        return {
            ...model,
            ...(patches ? { tokenPricing: [...tiers.values()] } : {}),
            ...(vertexNonGlobalMultipliers[model.name] === undefined ? {} : { nonGlobalCostMultiplier: vertexNonGlobalMultipliers[model.name] }),
        }
    })
    return result
}

export function createModelListFileContent(modelPerProvider: Record<string, IndexedModel[]>): string {
    let modelListFileContent = [
        `// Last updated: ${new Date().toISOString()}`,
        `// Next update: ${new Date(new Date().getTime() + (6 * 60 * 60 * 1000)).toISOString()}`,
        '\n',
    ].join('\n')

    const providerNames = Object.keys(modelPerProvider)
    for (const providerName of providerNames) {
        if (!isProviderNameSafe(providerName)) {
            throw new Error(`Unsafe provider name encountered: ${providerName}`)
        }
    }

    const providerTypeUnion = providerNames.map(provider => JSON.stringify(provider)).join(' | ')
    modelListFileContent += `export type AICostModelProvider = ${providerTypeUnion}\n\n`
    modelListFileContent += '// Generated from LiteLLM and manually maintained additions\n'
    // Provider-sized declarations avoid TypeScript's serialization limit for the full catalog.
    for (const [index, provider] of providerNames.entries()) {
        modelListFileContent += `const provider${index} = ${JSON.stringify(modelPerProvider[provider], null, 4).replaceAll('\n', '\n    ')} as const\n\n`
    }
    modelListFileContent += 'export const AICostModelList: {\n'
    for (const [index, provider] of providerNames.entries()) {
        modelListFileContent += `    readonly ${JSON.stringify(provider)}: typeof provider${index}\n`
    }
    modelListFileContent += '} = {\n'
    for (const [index, provider] of providerNames.entries()) {
        modelListFileContent += `    ${JSON.stringify(provider)}: provider${index},\n`
    }
    modelListFileContent += '}\n'

    return modelListFileContent
}

export function validateFlashPricing(modelPerProvider: Record<string, IndexedModel[]>) {
    for (const provider of ['gemini-api', 'vertex-ai']) {
        for (const name of flashNames) {
            const rate = modelPerProvider[provider]?.find(m => m.name === name)
            for (const service of ['standard', 'batch', 'flex', 'priority']) {
                const tier = service === 'standard' ? rate : rate?.tokenPricing?.find(t => t.serviceTier === service && t.aboveInputTokens === 0)
                if ((tier?.inputCost ?? 0) <= 0 || (tier?.outputCost ?? 0) <= 0)
                    throw new Error(`Incomplete Flash pricing for ${provider}/${name} (${service})`)
                const unpricedBatch = provider === 'gemini-api' && name === 'gemini-3.7-flash' && service === 'batch'
                if (!unpricedBatch && (tier?.cacheReadInputCost ?? 0) <= 0)
                    throw new Error(`Missing cache pricing for ${provider}/${name} (${service})`)
            }
        }
    }
}

function samePrice(a: number | null, b: number | null) {
    return a != null && b != null && Math.abs(a - b) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b))
}

export function trackPromotions(previous: Record<string, IndexedModel[]>, current: Record<string, IndexedModel[]>, now = Date.now()) {
    const stale: string[] = []
    const missing: string[] = []
    for (const [provider, models] of Object.entries(previous)) {
        for (const old of models) {
            const endsAt = old.pricingValidUntil ?? old.promotion?.endsAt
            if (!endsAt)
                continue
            const tracked = old.promotion?.unchanged ?? (['input', 'output'] as const)
            const model = current[provider]?.find(m => m.name === old.name)
            if (!model) {
                if (tracked.length)
                    missing.push(`${provider}/${old.name}`)
                continue
            }
            if (model.pricingValidUntil && model.pricingValidUntil !== endsAt)
                continue
            const unchanged = tracked.filter(key =>
                samePrice(old[`${key}Cost`], model[`${key}Cost`])
                && model[`${key}CostUnit`] === old[`${key}CostUnit`])
            if (unchanged.length || model.pricingValidUntil)
                model.promotion = { endsAt, unchanged }
            if (unchanged.length && now >= Date.parse(endsAt) + 24 * 60 * 60 * 1000)
                stale.push(`${provider}/${model.name} (${unchanged.join(' and ')})`)
        }
    }
    const warnings = []
    if (stale.length)
        warnings.push(`Promotion ended at least 24h ago. Prices still unchanged: ${stale.join(', ')}`)
    if (missing.length)
        warnings.push(`Promotion tracking lost for missing models: ${missing.join(', ')}`)
    if (warnings.length)
        console.warn(`::warning::${warnings.join(' | ').replaceAll('%', '%25').replace(/[\r\n]/g, ' ')}`)
}

export function parsePreviousCatalog(text: string): Record<string, IndexedModel[]> {
    try {
        return JSON.parse(text)
    }
    catch {
        throw new Error('Invalid model-list.json. Restore a valid copy from main to preserve promotion history, then rerun bun run index.')
    }
}

async function main(): Promise<void> {
    const file = Bun.file(MODEL_LIST_JSON_PATH)
    const previous = await file.exists() ? parsePreviousCatalog(await file.text()) : {}
    const modelIndex = await fetchModelIndex()
    const modelPerProvider = mergeAdditionalModels(buildModelPerProvider(modelIndex))
    validateFlashPricing(modelPerProvider)
    trackPromotions(previous, modelPerProvider)
    const modelPerProviderContent = JSON.stringify(modelPerProvider, null, 4)
    const modelListFileContent = createModelListFileContent(modelPerProvider)

    try {
        await writeIfChanged(MODEL_LIST_TS_PATH, modelListFileContent)
        await writeIfChanged(MODEL_LIST_JSON_PATH, modelPerProviderContent)
    }
    catch (error) {
        throw new Error(`Failed to write generated model files: ${error instanceof Error ? error.message : String(error)}`)
    }
}

if (import.meta.main) {
    await main().catch((error) => {
        console.error(error)
        process.exit(1)
    })
}
