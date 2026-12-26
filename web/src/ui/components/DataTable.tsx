// Ported from hypertrade (src/ui/components/DataTable.tsx).
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

// DataTable — docs/design/README.md §4.4/§11. A real table while its columns fit the panel; when they don't (a phone, a
// half-width panel, very long values) the same rows show as a list: the row's name and main figures on the first line,
// the rest under it with their names. Nothing is cut off and nothing scrolls sideways. Row height comes from --row-h
// (density var); rows are focusable so Enter or Space can activate the row's drill-in (§8 keyboard).

export interface Column<T> {
  key: string
  label: ReactNode
  priority: 1 | 2 | 3 | 4
  align?: 'left' | 'right'
  render: (row: T) => ReactNode
  /** Raw sort key for this column; columns without one are not clickable-sortable. */
  sortValue?: (row: T) => number | string
  /**
   * Where the column goes when the rows show as a list. `head`: first line, left (the default for the first column).
   * `end`: first line, right, for the figures that matter most. `line`: a line of its own without its name, for a
   * sentence or a button. `fact`: the second line, as "name value"
   * (the default for the rest). `hide` leaves it out.
   */
  list?: 'head' | 'end' | 'fact' | 'line' | 'hide'
  /** Shown only when the rows are a list. */
  listOnly?: boolean
}

type Sort = { key: string; dir: 'asc' | 'desc' }

function priorityClass(priority: 1 | 2 | 3 | 4): string {
  if (priority >= 4) return 'hidden lg:table-cell'
  if (priority >= 3) return 'hidden md:table-cell'
  return ''
}

/** Under this many pixels a table with more than four columns, or one that holds sentences, reads better as a list even when it would squeeze in. */
const NARROW = 560

/** Whether the rows show as a list: measured before the browser paints, so the table never shows cut off first. */
function useListMode(columns: number, wordy: boolean) {
  const box = useRef<HTMLDivElement>(null)
  // The width the table last needed; a list goes back to a table once the panel has that much room.
  const need = useRef(0)
  const [list, setList] = useState(false)
  const [width, setWidth] = useState(0)
  const measure = () => {
    const el = box.current
    if (!el || el.clientWidth === 0) return
    const room = el.clientWidth
    setWidth(room)
    const table = el.querySelector('table')
    if (table) {
      if (table.offsetWidth > room + 1) need.current = table.offsetWidth
      else if (need.current <= room) need.current = 0
    }
    setList((room < NARROW && (columns > 4 || wordy)) || need.current > room)
  }
  const measureRef = useRef(measure)
  measureRef.current = measure
  // New values can need more room than the last ones did.
  // Cells also change without the rows changing (a price arriving), so this runs after every render; it only sets state
  // when the answer changes.
  useLayoutEffect(() => measureRef.current())
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => measureRef.current())
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { box, list, narrow: width > 0 && width < NARROW }
}

export function DataTable<T>({
  columns: all,
  rows,
  rowKey,
  onRowClick,
  isSelected,
  emptyLabel,
  sortable,
  defaultSort,
  renderOpen,
  openLabel,
}: {
  columns: Column<T>[]
  rows: T[]
  rowKey: (row: T) => string
  onRowClick?: (row: T) => void
  /** Marks a row selected: bg-selected + aria-current. */
  isSelected?: (row: T) => boolean
  emptyLabel?: ReactNode
  sortable?: boolean
  defaultSort?: Sort
  /** What a row opens to, in place under it. One row is open at a time. */
  renderOpen?: (row: T) => ReactNode
  /** Names a row for its open button, e.g. "BTC long". */
  openLabel?: (row: T) => string
}) {
  const columns = useMemo(() => all.filter((c) => !c.listOnly), [all])
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [sort, setSort] = useState<Sort | null>(defaultSort ?? null)

  const sortedRows = useMemo(() => {
    if (!sort) return rows
    const col = columns.find((c) => c.key === sort.key)
    if (!col?.sortValue) return rows
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => {
      const av = col.sortValue!(a)
      const bv = col.sortValue!(b)
      if (av < bv) return -1 * dir
      if (av > bv) return 1 * dir
      return 0
    })
  }, [rows, sort, columns])

  const { box, list, narrow } = useListMode(columns.length, all.some((c) => c.list === 'line' && !c.listOnly))

  // A table can be a few rows high on a laptop: what a row opens to is brought up, not left under its edge.
  useEffect(() => {
    if (openKey == null) return
    box.current?.querySelector('.row-open')?.scrollIntoView({ block: 'nearest' })
    // The row itself says what is open, so it wins when both don't fit.
    box.current?.querySelector('.row-on')?.scrollIntoView({ block: 'nearest' })
  }, [openKey, box])

  if (rows.length === 0 && emptyLabel) return <>{emptyLabel}</>

  const toggleSort = (key: string) =>
    setSort((s) => (s?.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))

  const toggleOpen = (row: T) => {
    const key = rowKey(row)
    if (openKey !== key) onRowClick?.(row)
    setOpenKey(openKey === key ? null : key)
  }
  // The button carries the keyboard and the name; a press anywhere on the row does the same.
  const opener = (row: T) => {
    const open = openKey === rowKey(row)
    return (
      <button type="button" className="open-btn" aria-expanded={open} aria-label={`${openLabel?.(row) ?? 'Row'}: ${open ? 'close' : 'open'}`} onClick={(e) => (e.stopPropagation(), toggleOpen(row))}>
        <span aria-hidden="true" />
      </button>
    )
  }

  const rowProps = (row: T) =>
    renderOpen
      ? { onClick: () => toggleOpen(row) }
      : onRowClick
      ? {
          tabIndex: 0,
          onClick: () => onRowClick(row),
          onKeyDown: (e: KeyboardEvent) => {
            // A button or link inside the row handles its own keys.
            if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
            e.preventDefault()
            onRowClick(row)
          },
        }
      : {}
  const rowClass = (row: T) => `${onRowClick || renderOpen ? 'cursor-pointer hover:bg-hover' : ''} ${isSelected?.(row) ? 'bg-selected' : ''}`

  return (
    <div ref={box} className="min-w-0">
      {list ? (
        <>
          {sortable && rows.length > 5 && <SortBar columns={columns} sort={sort} onSort={setSort} />}
          <ul className="row-list tabular">
            {sortedRows.map((row) => (
              <li key={rowKey(row)} className={rowClass(row)} aria-current={isSelected?.(row) || undefined} {...rowProps(row)}>
                <ListRow columns={all} row={row} narrow={narrow} on={!!renderOpen && openKey === rowKey(row)} opener={renderOpen && opener(row)} />
                {renderOpen && openKey === rowKey(row) && (
                  <div className="row-open" onClick={(e) => e.stopPropagation()}>
                    {renderOpen(row)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="table-scroll">
          <table className="dt w-full tabular border-collapse">
            <thead>
              <tr className="border-b border-border">
                {columns.map((col) => {
                  const canSort = sortable && col.sortValue
                  const active = sort?.key === col.key
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={canSort ? (active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none') : undefined}
                      className={`${col.align === 'right' ? 'text-right' : 'text-left'} ${priorityClass(col.priority)} ${active ? 'text-text-primary' : ''}`}
                    >
                      {canSort ? (
                        <button type="button" className="sort-btn" onClick={() => toggleSort(col.key)}>
                          {col.label}
                          {active && <span aria-hidden="true" className={`sort-mark ${sort!.dir === 'asc' ? 'sort-mark--up' : ''}`} />}
                        </button>
                      ) : (
                        col.label
                      )}
                    </th>
                  )
                })}
                {renderOpen && (
                  <th scope="col" className="w-8">
                    <span className="sr-only">Open</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {sortedRows.map((row) => (
                <Fragment key={rowKey(row)}>
                <tr className={`border-b border-border-subtle ${rowClass(row)} ${renderOpen && openKey === rowKey(row) ? 'row-on' : ''}`} aria-current={isSelected?.(row) || undefined} style={{ height: 'var(--row-h)' }} {...rowProps(row)}>
                  {columns.map((col) => (
                    <td key={col.key} className={`${col.align === 'right' ? 'text-right' : 'text-left'} ${priorityClass(col.priority)}`}>
                      {col.render(row)}
                    </td>
                  ))}
                  {renderOpen && <td className="text-right">{opener(row)}</td>}
                </tr>
                {renderOpen && openKey === rowKey(row) && (
                  <tr className="border-b border-border-subtle">
                    <td colSpan={columns.length + 1} className="!p-0">
                      <div className="row-open">{renderOpen(row)}</div>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

const blank = (x: ReactNode) => x == null || x === '' || x === false

/** One row as a list item. The least important columns stay out on a phone, as they do in the table. */
function ListRow<T>({ columns, row, narrow, on, opener }: { columns: Column<T>[]; row: T; narrow: boolean; on: boolean; opener?: ReactNode }) {
  const place = (c: Column<T>, i: number) => c.list ?? (i === 0 ? 'head' : 'fact')
  const cells = columns
    .map((c, i) => ({ c, at: place(c, i), value: c.render(row) }))
    .filter((x) => x.at !== 'hide' && !blank(x.value) && !(narrow && x.c.priority >= 3 && x.c.list == null))
  const at = (p: string) => cells.filter((x) => x.at === p)
  const facts = at('fact')
  return (
    <>
      <div className={`row-line ${on ? 'row-on' : ''}`}>
        <div>
          {at('head').map((x) => (
            <span key={x.c.key}>{x.value}</span>
          ))}
        </div>
        {(at('end').length > 0 || opener) && (
          <div className="row-end">
            {at('end').map((x) => (
              <span key={x.c.key}>
                <span className="sr-only">{x.c.label} </span>
                {x.value}
              </span>
            ))}
            {opener}
          </div>
        )}
      </div>
      {facts.length > 0 && (
        <dl className="row-facts">
          {facts.map((x) => (
            <div key={x.c.key}>
              {!blank(x.c.label) && <dt>{x.c.label}</dt>}
              <dd>{x.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {at('line').map((x) => (
        <div key={x.c.key} className="min-w-0 break-words">
          {x.value}
        </div>
      ))}
    </>
  )
}

/** A list has no headers to press, so its order is picked here. */
function SortBar<T>({ columns, sort, onSort }: { columns: Column<T>[]; sort: Sort | null; onSort: (s: Sort | null) => void }) {
  const id = useId()
  const dir = sort?.dir ?? 'desc'
  return (
    <div className="flex items-center gap-2 px-[var(--panel-pad)] py-2 border-b border-border-subtle text-sm">
      <label htmlFor={id} className="text-text-secondary whitespace-nowrap">
        Sort by
      </label>
      <select id={id} className="min-w-0 flex-1 max-w-[220px]" value={sort?.key ?? ''} onChange={(e) => onSort(e.target.value ? { key: e.target.value, dir } : null)}>
        {!sort && <option value="">Your order</option>}
        {columns
          .filter((c) => c.sortValue)
          .map((c) => (
            <option key={c.key} value={c.key}>
              {typeof c.label === 'string' ? c.label : c.key}
            </option>
          ))}
      </select>
      {sort && (
        <button type="button" className="link-btn whitespace-nowrap" onClick={() => onSort({ key: sort.key, dir: dir === 'desc' ? 'asc' : 'desc' })}>
          {dir === 'desc' ? 'High to low' : 'Low to high'}
        </button>
      )}
    </div>
  )
}
