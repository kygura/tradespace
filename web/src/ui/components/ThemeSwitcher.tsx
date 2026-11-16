// Ported from hypertrade (src/ui/components/ThemeSwitcher.tsx).
import { THEMES, useTheme, type ThemeId } from '../themes/registry'
import { Segmented } from './Segmented'

// ThemeSwitcher — segmented toggle in the top bar. Full theme names from xl
// up, short codes below. The choice persists per browser
// (themes/registry.ts). Tradespace change: with three themes the segmented
// row does not fit a phone's top bar, so below md it is a native select.

const OPTIONS = THEMES.map((t) => ({
  value: t.id,
  title: t.label,
  label: (
    <>
      <span className="xl:hidden">{t.short}</span>
      <span className="hidden xl:inline">{t.label}</span>
    </>
  ),
}))

export function ThemeSwitcher() {
  const [theme, setTheme] = useTheme()
  return (
    <>
      {/* The wrapper carries the breakpoint: .seg sets its own display, which outranks a utility on the same element. */}
      <span className="hidden md:inline-flex">
        <Segmented label="theme" options={OPTIONS} value={theme} onChange={setTheme} className="theme-switcher" />
      </span>
      <select aria-label="theme" value={theme} onChange={(e) => setTheme(e.target.value as ThemeId)} className="theme-switcher md:hidden text-xs" style={{ minHeight: 'var(--control-md)', padding: '0 6px' }}>
        {THEMES.map((t) => (
          <option key={t.id} value={t.id}>
            {t.short}
          </option>
        ))}
      </select>
    </>
  )
}
