export const SCENARIOS = ['ordinary', 'empty', 'slow', 'failed', 'blip', 'long', 'old', 'silent', 'asking', 'unanswered'] as const
export type Scenario = (typeof SCENARIOS)[number]
