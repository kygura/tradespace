export const SCENARIOS = ['ordinary', 'empty', 'slow', 'failed', 'blip', 'long', 'old', 'silent'] as const
export type Scenario = (typeof SCENARIOS)[number]
