import { expect, it } from 'vitest';
import { calculateCostFromTokens, getDefaultPricing, getPricingForModel } from '../../open-sse/providers/pricing.js';

it.each([
  ['gpt-6.2-sol', 2, 10, 0.1, 2.5],
  ['gpt-6.2-astra', 8, 40, 0.4, 10],
  ['gpt-6.3-astra', 8, 40, 0.4, 10],
])('uses Standard rates for %s in settings and usage', (model, input, output, cached, cache_creation) => {
  for (const provider of ['openai', 'codex']) {
    const rates = getPricingForModel(provider, model);
    expect(rates).toEqual({
      input, output, cached, cache_creation, reasoning: output,
      long_context: { threshold: 272000, input: input * 2, output: output * 1.5, cached: cached * 2,
        cache_creation: cache_creation * 2, reasoning: output * 1.5 },
    });
    expect(getDefaultPricing()[provider][model]).toEqual(rates);
    expect(calculateCostFromTokens({ prompt_tokens: 2000, cached_tokens: 1000, completion_tokens: 100 }, rates))
      .toBeCloseTo((1000 * input + 1000 * cached + 100 * output) / 1e6, 10);
  }
});
