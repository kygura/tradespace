export const SCENARIOS = ['ordinary', 'empty', 'slow', 'failed', 'blip', 'long', 'old'] as const
export type Scenario = (typeof SCENARIOS)[number]
