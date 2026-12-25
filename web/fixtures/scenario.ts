export const SCENARIOS = ['ordinary', 'empty', 'slow', 'failed', 'blip', 'long'] as const
export type Scenario = (typeof SCENARIOS)[number]
