import { describe, expect, it, spyOn } from 'bun:test'
import { AICostModelList } from '../src/model-list'
import { buildModelPerProvider, createModelListFileContent, mergeAdditionalModels, trackPromotions, validateFlashPricing } from './index-model-info'

describe('manual model additions', () => {
    it('restores verified Vertex audio dimensions without erasing text prices or duplicating tiers', () => {
        const upstream = buildModelPerProvider({
            'gemini-3.1-flash-lite': {
                litellm_provider: 'vertex_ai-language-models',
                mode: 'chat',
                tokenPricing: [{ serviceTier: 'flex', aboveInputTokens: 0, inputCost: 0.125e-6, outputCost: 0.75e-6 }],
            },
        })
        const result = mergeAdditionalModels(upstream)
        const model = result['vertex-ai']?.find(model => model.name === 'gemini-3.1-flash-lite')
        expect(model?.tokenPricing?.find(tier => tier.serviceTier === 'flex')).toEqual({ serviceTier: 'flex', aboveInputTokens: 0, inputCost: 0.125e-6, outputCost: 0.75e-6, inputAudioCost: 0.25e-6, cacheReadAudioCost: 0.025e-6 })
        expect(model?.tokenPricing).toHaveLength(4)
        expect(mergeAdditionalModels(result)).toEqual(result)
        expect(upstream['vertex-ai']?.[0]?.tokenPricing).toHaveLength(1)
    })

    it('adds JEV without upstream support and preserves other providers', () => {
        const upstream = buildModelPerProvider({
            'jev-1.13.0': { litellm_provider: 'other', mode: 'completion', input_cost_per_token: 1 },
        })
        const result = mergeAdditionalModels(upstream)
        expect(result.other).toEqual(upstream.other)
        expect(result.typesafe).toHaveLength(1)
        expect(result.typesafe?.[0]).toMatchObject({
            name: 'jev-1.13.0',
            type: 'completion',
            maxTokens: null,
            inputCost: 0.000000042,
            outputCost: 0,
            inputCostUnit: 'token',
            outputCostUnit: 'token',
            cacheReadInputCost: null,
            cacheCreationInputCost: null,
            priceTier: 1,
        })
        expect(upstream.typesafe).toBeUndefined()
    })

    it('overrides a conflicting provider/model without duplicates on repeated generation', () => {
        const upstream = buildModelPerProvider({
            'jev-1.13.0': { litellm_provider: 'typesafe', mode: 'chat', input_cost_per_token: 1, output_cost_per_token: 2 },
        })
        const result = mergeAdditionalModels(upstream)
        expect(result.typesafe).toHaveLength(1)
        expect(result.typesafe?.[0]?.outputCost).toBe(0)
        expect(mergeAdditionalModels(result)).toEqual(result)
    })

    it('distinguishes free output from unknown output pricing', () => {
        const unknown = buildModelPerProvider({ unknown: { litellm_provider: 'other', mode: 'completion' } })
        expect(unknown.other?.[0]?.outputCost).toBeNull()
        expect(unknown.other?.[0]?.outputCostUnit).toBeNull()
        expect(mergeAdditionalModels({}).typesafe?.[0]?.outputCost).toBe(0)
    })

    it('refreshes Flash prices on both providers without dropping the Gemini 3.7 audio SKUs', () => {
        for (const price of [0.75e-6, 1.5e-6]) {
            for (const name of ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']) {
                const raw = {
                    mode: 'chat' as const, input_cost_per_token: price, output_cost_per_token: price * 5,
                    tokenPricing: ['batch', 'flex', 'priority'].map(serviceTier => ({ serviceTier, aboveInputTokens: 0, inputCost: price / 2 })),
                }
                const catalog = mergeAdditionalModels(buildModelPerProvider({
                    [name]: { ...raw, litellm_provider: 'vertex_ai-language-models' },
                    [`gemini/${name}`]: { ...raw, litellm_provider: 'gemini' },
                }))
                for (const provider of ['gemini-api', 'vertex-ai']) {
                    const flash = catalog[provider]?.find(m => m.name === name)
                    expect(flash?.pricingValidUntil).toBeUndefined()
                    expect(flash?.inputCost).toBe(price)
                    expect(flash?.outputCost).toBe(price * 5)
                    expect(flash?.tokenPricing?.find(t => t.serviceTier === 'flex')?.inputCost).toBe(price / 2)
                    if (provider === 'gemini-api' && name === 'gemini-3.7-flash')
                        expect(flash?.tokenPricing?.find(t => t.serviceTier === 'flex')?.cacheReadAudioCost).toBe(0.075e-6)
                }
            }
        }
    })

    it('refreshes Argon aliases from upstream prices without manual overrides', () => {
        for (const price of [0.000004, 0.000008]) {
            const upstream = buildModelPerProvider({
                'vertex_ai/gemini-4-argon': { litellm_provider: 'vertex_ai', mode: 'chat', input_cost_per_token: price },
                'gemini/gemini-4-argon': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: price * 2 },
            })
            const result = mergeAdditionalModels(upstream)
            expect(result['vertex-ai']?.find(model => model.name === 'gemini-4-argon')).toMatchObject({ inputCost: price })
            expect(result['gemini-api']?.find(model => model.name === 'gemini-4-argon')).toMatchObject({ inputCost: price * 2 })
            expect(result['vertex-ai']?.find(model => model.name === 'gemini-4-argon')?.pricingValidUntil).toBeUndefined()
            expect(result['gemini-api']?.find(model => model.name === 'gemini-4-argon')?.pricingValidUntil).toBeUndefined()
            expect(mergeAdditionalModels(result)).toEqual(result)
        }
    })

    it('keeps the generated JSON and TypeScript catalogs consistent', async () => {
        const json = await Bun.file(new URL('../model-list.json', import.meta.url)).json() as ReturnType<typeof buildModelPerProvider>
        expect(json as unknown).toEqual(AICostModelList)
        expect(json.typesafe).toEqual(mergeAdditionalModels({}).typesafe)
        const generated = createModelListFileContent(json)
        expect(generated).toContain('"typesafe"')
        expect(generated).toContain('"jev-1.13.0"')
    })
})

it('rejects incomplete Flash prices before replacing the catalog', () => {
    expect(() => validateFlashPricing({})).toThrow('Incomplete Flash pricing')
})

it('tracks unchanged rates across refreshes without restoring a blocking expiry', () => {
    const raw = { litellm_provider: 'other', mode: 'chat' as const, input_cost_per_token: 2e-6, output_cost_per_token: 6e-6 }
    const promo = { ...raw, pricingValidUntil: '2028-04-01T00:00:00Z' }
    const original = buildModelPerProvider({ first: promo, second: promo, unrelated: raw })
    const before = buildModelPerProvider({ first: raw, second: raw, unrelated: raw })
    const partial = buildModelPerProvider({ first: raw, second: { ...raw, input_cost_per_token: 4e-6 }, unrelated: raw })
    const updated = { ...raw, input_cost_per_token: 4e-6, output_cost_per_token: 12e-6 }
    const next = buildModelPerProvider({ first: updated, second: updated })
    const afterDay = Date.parse('2028-04-02T00:00:00Z')
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
        trackPromotions(original, before, afterDay - 1)
        expect(warn).not.toHaveBeenCalled()
        expect(before.other?.[0]?.pricingValidUntil).toBeUndefined()
        trackPromotions(before, partial, afterDay)
        expect(warn).toHaveBeenCalledWith('::warning::Promotion ended at least 24h ago. Prices still unchanged: other/first (input and output), other/second (output)')
        trackPromotions(partial, next, afterDay + 1)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(next.other?.every(m => !m.promotion)).toBe(true)
    }
    finally {
        warn.mockRestore()
    }
})
