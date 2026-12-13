// The site's sign-in password: APP_PASSWORD, or JOURNAL_PASSWORD (its old name) while hosts still set that one.
export const appPassword = (env: Record<string, string | undefined>): string => env.APP_PASSWORD?.trim() || env.JOURNAL_PASSWORD?.trim() || "";
