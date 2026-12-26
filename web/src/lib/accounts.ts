/** The short id the desk uses for a Propr account (propr-nung1btt). */
export const shortPropr = (id: string) => id.replace(/^urn:prp-account:/, '').slice(-8).toLowerCase()
