# aicost
A simple, efficient library for calculating AI model costs across various providers. It's completely type safe.

## Installation
```bash
npm install aicost
```

## Usage
### Calculate Cost
Calculate the cost of using an AI model based on input and output amounts.

```ts
import { calculateCost } from 'aicost'

const cost = calculateCost({
    provider: 'openai',
    model: 'gpt-3.5-turbo',
    inputAmount: 6032,
    outputAmount: 1238
})

console.log(cost)
```
```ts
{
  inputCost: 0.18096,
  outputCost: 0.07428,
  inputCostUnit: "token",
  outputCostUnit: "token",
}
```

For Google generation responses, pass the complete `usageMetadata` object. This lets aicost include thinking tokens, tool-use prompts, cached input, and model-specific long-context rates:

```ts
const cost = await calculateCost({
    provider: 'vertex-ai',
    model: 'gemini-2.5-pro',
    inputAmount: response.usageMetadata.promptTokenCount,
    outputAmount: response.usageMetadata.candidatesTokenCount,
    usageMetadata: response.usageMetadata,
})
```

When Google metadata omits `candidatesTokenCount`, `outputAmount` means visible output tokens. Set `outputAmountIncludesThinking: true` if your normalized output already includes thinking.

When `usageMetadata` is present, its prompt, tool-use prompt, cached-content, candidate, thinking, and total counts are authoritative. The reported total prevents tool-use breakdowns from being counted twice across Google API variants. The effective prompt size selects the applicable context tier; Google charges all input and output tokens at the long-context rate when the prompt exceeds 200,000 tokens.

### Get information for a model
Retrieve detailed information about a specific AI model.

```ts
import { getModelInfo } from 'aicost'

const modelInfo = getModelInfo({
    provider: 'openai',
    model: 'gpt-4'
})

console.log(modelInfo)
```

### List supported providers
List all available AI model providers.

```ts
import { getProviderList } from 'aicost'

const providers = getProviderList()

console.log(providers.includes('anthropic'))
```

### List supported models from a provider
Get a list of all models offered by a specific provider.

```ts
import { getModelList } from 'aicost'

const models = getModelList('cohere')

console.log(models)
```

## Credits
The information present on this package is extracted from the amazing work done at [**LiteLLM ↗**](https://github.com/BerriAI/litellm/), if you're using python, check them out!

### TypeSafe JEV

`typesafe` / `jev-1.13.0` uses the standard token cost API. Map the TypeSafe response's usage counters directly:

```ts
import { calculateCost } from 'aicost'

const usage = { input_tokens: 1000, output_tokens: 100 }
const cost = await calculateCost({
    provider: 'typesafe',
    model: 'jev-1.13.0',
    inputAmount: usage.input_tokens,
    outputAmount: usage.output_tokens,
})
// cost.inputCost === 0.000042 (USD)
// cost.outputCost === 0 (free, not unknown)
```

Pricing verified on September 21, 2026 against the [TypeSafe launch announcement](https://typesafe.ai/blog/introducing-system-one-models-and-jev): $0.042 per million input tokens, with free output. These are provider costs in USD, without billing markups or credits. Context limits and cache prices are left unknown (`null`).

The JEV entry is maintained in `scripts/additional-models.ts`. The catalog generator merges these additions after LiteLLM by provider and model name, with manual entries taking precedence. Regenerate both catalogs with `bun run index`; do not edit the generated JSON or TypeScript independently. If a merge leaves conflict markers in `model-list.json`, restore a valid copy from main before running the generator. It reads the previous catalog to preserve promotion history. No `jev-latest` alias is provided.

### Google backend and region

Use `gemini-api` for the paid Gemini Developer API and `vertex-ai` for Vertex. Pass the actual Vertex endpoint's `region` (`global`, `us-east1`, etc.), not the project's default location. Omitting it preserves the legacy global calculation. An explicitly regional request throws when that model has no verified regional rate; a direct API model absent from its catalog also throws rather than borrowing a Vertex price.

`usageMetadata.serviceTier` and Vertex `trafficType` select the billed service tier. Contradictory metadata and provisioned throughput throw because they cannot establish a PayGo token charge. Cache, audio, thinking and long-context rates remain request-specific.

Vertex audio rates are explicit for the verified tiers in `scripts/google-models.ts`. For models with a separate audio price, missing tier-specific audio or audio-cache prices throw rather than falling back to text rates. In particular, discounted Vertex 2.5 Flash/Flash Lite and 3 Flash Preview audio cache remains unpriced pending a verified tariff. Mixed cached audio requires modality breakdowns unless the rates are identical. Where the summary page conflicts, Vertex billing SKUs determine the verified rate: Flash Lite batch audio C4C5-C7D4-C865 is $0.15/M, and Flash long-context audio ED99-92A5-E00B is $1/M. Flash Lite Vertex Flex audio remains unpriced because no matching SKU was established. Direct Gemini Flash Lite batch audio also remains unpriced: its $0.15/M summary rate conflicts with Gemini API SKU 5134-590C-995E ($0.25/M). These source checks do not establish a live request-level invoice reconciliation.

Gemini Flash 3.6, 3.7 and 3.8 on Gemini API and Vertex AI follow LiteLLM prices. The end of a promotion does not trigger `Expired pricing` for these routes. Estimates may understate costs until LiteLLM updates, the six-hour catalog job publishes the new prices and the SDK refreshes its 30-minute cache. A failed refresh leaves the previous catalog in use. The job warns once per run when tracked input or output prices remain unchanged 24 hours after a recorded promotion ends. If a tracked model disappears, the same job warns that tracking was lost. Reappearing models need a recorded expiry to start tracking again.

[Gemini API routes 3.7 Flash requests to 3.8 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.7-flash). Its [price table](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash) lists a single input rate per tier. For the 3.7 alias, explicit audio rates take precedence. Otherwise audio follows the tier's input and cache rates, except for the separately verified promotional Flex audio cache SKU. Direct 3.7 Batch cache remains unpriced. [Vertex AI](https://cloud.google.com/model-garden/pricing) lists audio and text together.

For entries that still carry `pricingValidUntil`, the SDK throws at expiry. `pricingDate` controls that check and defaults to the current time. It does not retrieve historical rates. Save the original quote or catalog for historical accounting. Estimates exclude credits, free-tier allowances, cache storage and grounding charges.
