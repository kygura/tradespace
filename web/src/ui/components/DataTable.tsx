// Ported from hypertrade (src/ui/components/DataTable.tsx).
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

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
function useListMode(columns: number, wordy: boolean, content: unknown) {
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
  useLayoutEffect(() => measureRef.current(), [content, columns, list])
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
  columns,
  rows,
  rowKey,
  onRowClick,
  isSelected,
  emptyLabel,
  sortable,
  defaultSort,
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
}) {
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

  const { box, list, narrow } = useListMode(columns.length, columns.some((c) => c.list === 'line'), rows)

  if (rows.length === 0 && emptyLabel) return <>{emptyLabel}</>

  const toggleSort = (key: string) =>
    setSort((s) => (s?.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))

  const rowProps = (row: T) =>
    onRowClick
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
  const rowClass = (row: T) => `${onRowClick ? 'cursor-pointer hover:bg-hover' : ''} ${isSelected?.(row) ? 'bg-selected' : ''}`

  return (
    <div ref={box} className="min-w-0">
      {list ? (
        <>
          {sortable && rows.length > 1 && <SortBar columns={columns} sort={sort} onSort={setSort} />}
          <ul className="row-list tabular">
            {sortedRows.map((row) => (
              <li key={rowKey(row)} className={rowClass(row)} aria-current={isSelected?.(row) || undefined} {...rowProps(row)}>
                <ListRow columns={columns} row={row} narrow={narrow} />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="table-scroll">
          <table className="dt w-full text-sm tabular border-collapse">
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
                      className={`px-2 py-1.5 label ${col.align === 'right' ? 'text-right' : 'text-left'} ${priorityClass(col.priority)} ${active ? 'text-text-primary' : ''}`}
                    >
                      {canSort ? (
                        <button type="button" className="sort-btn" onClick={() => toggleSort(col.key)}>
                          {col.label}
                          <span aria-hidden="true">{active ? (sort!.dir === 'desc' ? ' ▾' : ' ▴') : ''}</span>
                        </button>
                      ) : (
                        col.label
                      )}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {sortedRows.map((row) => (
                <tr key={rowKey(row)} className={`border-b border-border-subtle ${rowClass(row)}`} aria-current={isSelected?.(row) || undefined} style={{ height: 'var(--row-h)' }} {...rowProps(row)}>
                  {columns.map((col) => (
                    <td key={col.key} className={`px-2 ${col.align === 'right' ? 'text-right' : 'text-left'} ${priorityClass(col.priority)}`}>
                      {col.render(row)}
                    </td>
                  ))}
                </tr>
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
function ListRow<T>({ columns, row, narrow }: { columns: Column<T>[]; row: T; narrow: boolean }) {
  const place = (c: Column<T>, i: number) => c.list ?? (i === 0 ? 'head' : 'fact')
  const cells = columns
    .map((c, i) => ({ c, at: place(c, i), value: c.render(row) }))
    .filter((x) => x.at !== 'hide' && !blank(x.value) && !(narrow && x.c.priority >= 3 && x.c.list == null))
  const at = (p: string) => cells.filter((x) => x.at === p)
  const facts = at('fact')
  return (
    <>
      <div className="row-line">
        <div>
          {at('head').map((x) => (
            <span key={x.c.key}>{x.value}</span>
          ))}
        </div>
        {at('end').length > 0 && (
          <div className="row-end">
            {at('end').map((x) => (
              <span key={x.c.key}>
                <span className="sr-only">{x.c.label} </span>
                {x.value}
              </span>
            ))}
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
