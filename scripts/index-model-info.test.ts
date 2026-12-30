import { describe, expect, it, spyOn } from 'bun:test'
import { AICostModelList } from '../src/model-list'
import { buildModelPerProvider, createModelListFileContent, mergeAdditionalModels, parsePreviousCatalog, trackPromotions, validateFlashPricing } from './index-model-info'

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

    it('refreshes Flash prices on both providers including Gemini 3.7 audio', () => {
        for (const [price, flexAudioCache] of [[0.75e-6, 0.075e-6], [1.5e-6, 0.075e-6], [2e-6, 0.1e-6]] as const) {
            for (const name of ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']) {
                const raw = {
                    mode: 'chat' as const, input_cost_per_token: price, output_cost_per_token: price * 5, cache_read_input_token_cost: price / 10,
                    tokenPricing: ['batch', 'flex', 'priority'].map(serviceTier => ({ serviceTier, aboveInputTokens: 0, inputCost: price / 2, cacheReadInputCost: price / 20 })),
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
                    if (provider === 'gemini-api' && name === 'gemini-3.7-flash') {
                        const tiers = flash?.tokenPricing
                        expect(tiers?.find(t => t.serviceTier === 'standard')).toMatchObject({ inputAudioCost: price, cacheReadAudioCost: price / 10 })
                        for (const service of ['flex', 'batch', 'priority'])
                            expect(tiers?.find(t => t.serviceTier === service)?.inputAudioCost).toBe(price / 2)
                        expect(tiers?.find(t => t.serviceTier === 'flex')?.cacheReadAudioCost).toBe(flexAudioCache)
                        expect(tiers?.find(t => t.serviceTier === 'priority')?.cacheReadAudioCost).toBe(price / 20)
                    }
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

it('keeps explicit upstream audio prices over text defaults', () => {
    const catalog = mergeAdditionalModels(buildModelPerProvider({
        'gemini/gemini-3.7-flash': {
            litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 1.5e-6,
            tokenPricing: [{ serviceTier: 'standard', aboveInputTokens: 0, inputAudioCost: 2e-6, cacheReadAudioCost: 0.2e-6 }],
        },
    }))
    const model = catalog['gemini-api']?.find(m => m.name === 'gemini-3.7-flash')
    expect(model?.tokenPricing?.[0]).toMatchObject({ inputAudioCost: 2e-6, cacheReadAudioCost: 0.2e-6 })
})

it('requires positive Flash cache rates except Gemini API 3.7 Batch', async () => {
    const catalog = await Bun.file(new URL('../model-list.json', import.meta.url)).json() as ReturnType<typeof buildModelPerProvider>
    validateFlashPricing(catalog)
    for (const provider of ['gemini-api', 'vertex-ai']) {
        for (const name of ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']) {
            const model = catalog[provider]?.find(m => m.name === name)
            if (!model?.tokenPricing)
                throw new Error(`Missing tiers for ${provider}/${name}`)
            for (const rate of [model, ...model.tokenPricing.filter(t => t.serviceTier !== 'standard' && t.aboveInputTokens === 0)]) {
                if (provider === 'gemini-api' && name === 'gemini-3.7-flash' && 'serviceTier' in rate && rate.serviceTier === 'batch') {
                    expect(rate.cacheReadInputCost).toBeUndefined()
                    continue
                }
                const original = rate.cacheReadInputCost
                delete rate.cacheReadInputCost
                expect(() => validateFlashPricing(catalog)).toThrow('cache')
                rate.cacheReadInputCost = 0
                expect(() => validateFlashPricing(catalog)).toThrow('cache')
                rate.cacheReadInputCost = original
            }
        }
    }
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

describe('promotion history', () => {
    const expiry = '2028-04-01T00:00:00Z'
    const afterDay = Date.parse('2028-04-02T00:00:00Z')
    const raw = {
        litellm_provider: 'other', mode: 'chat' as const, pricingValidUntil: expiry,
        input_cost_per_token: 0.1 / 1e6, output_cost_per_token: 0.4 / 1e6,
    }

    it('explains how to recover a conflicted catalog without losing promotion history', () => {
        expect(() => parsePreviousCatalog('<<<<<<< HEAD')).toThrow(/model-list.json.*restore.*main.*bun run index/i)
    })

    it('tracks equivalent per-million and per-token prices without hiding a real change', () => {
        const before = buildModelPerProvider({ model: raw })
        const current = buildModelPerProvider({ model: { ...raw, pricingValidUntil: undefined, input_cost_per_token: 1e-7, output_cost_per_token: 4e-7 } })
        trackPromotions(before, current, Date.parse(expiry))
        expect(current.other?.[0]?.promotion?.unchanged).toEqual(['input', 'output'])
        const changed = buildModelPerProvider({ model: { ...raw, pricingValidUntil: undefined, input_cost_per_token: 1.000001e-7 } })
        trackPromotions(current, changed, Date.parse(expiry))
        expect(changed.other?.[0]?.promotion?.unchanged).toEqual(['output'])
    })

    it('does not restart tracking after a partial or full change with the same expiry', () => {
        const partial = { ...raw, input_cost_per_token: 2e-7 }
        const full = { ...partial, output_cost_per_token: 8e-7 }
        const before = buildModelPerProvider({ a: raw, b: raw })
        const changed = buildModelPerProvider({ a: partial, b: full })
        const repeated = buildModelPerProvider({ a: partial, b: full })
        trackPromotions(before, changed, Date.parse(expiry))
        trackPromotions(changed, repeated, Date.parse(expiry))
        expect(repeated.other?.map(m => m.promotion?.unchanged)).toEqual([['output'], []])
        const released = buildModelPerProvider({ a: { ...partial, pricingValidUntil: undefined }, b: { ...full, pricingValidUntil: undefined } })
        trackPromotions(repeated, released, Date.parse(expiry))
        expect(released.other?.map(m => m.promotion?.unchanged)).toEqual([['output'], undefined])
    })

    it('reports missing models and stale rates in one warning without republishing missing entries', () => {
        const previous = buildModelPerProvider({ missing: raw, stale: raw })
        const current = buildModelPerProvider({ stale: raw })
        const warn = spyOn(console, 'warn').mockImplementation(() => {})
        try {
            trackPromotions(previous, current, afterDay)
            expect(warn).toHaveBeenCalledTimes(1)
            expect(warn.mock.calls[0]?.[0]).toContain('other/missing')
            expect(warn.mock.calls[0]?.[0]).toContain('other/stale')
            expect(current.other?.map(m => m.name)).toEqual(['stale'])
        }
        finally {
            warn.mockRestore()
        }
    })
})
