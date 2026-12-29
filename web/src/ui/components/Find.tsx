import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router'
import { accountName, openAccounts } from '../../lib/accountLine'
import { framesApi, type ChartLevelsView } from '../../lib/api'
import { recentCoins, useCoins } from '../../lib/coins'
import { useDesk } from '../../lib/desk'
import { bigLevels, findGroups, orderWords, typedOrder, type FindItem } from '../../lib/find'
import { VIEW_NAME } from '../../lib/board'
import { frameGlance } from '../../lib/frames'
import type { Market } from '../../lib/hl'
import { useVisiblePoll } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { readLevels } from '../../lib/levels'
import { findMarket, nameOf, pairOf } from '../../lib/markets'
import { sayable } from '../../lib/say'
import { LOOKS, useLook } from '../../lib/look'
import { pct, px, signClass, usdCompact } from '../../lib/num'
import { ALL_PAGES } from '../../lib/places'
import { tradePath } from '../../lib/trade'
import type { AcctId } from '../../lib/types'
import { leanOf, plainWords } from '../../lib/words'
import { Dialog } from './Dialog'
import { draftWords } from './plan/PlanForm'
import { SideTag, openRows } from './plan/TradeTables'

// Find: coins, pages, a few commands and a typed order from one box. It opens things and changes what this browser shows; it never
// writes to the server: an order goes in the ticket, or to the box that takes one in words (SayOrder.tsx).

/** Rest on a coin this long and its levels are read. */
const REST_MS = 300
/** The two shared notes, shown while no coin is picked. A coin shows its own research. */
const FRAME = { htf: 'The market, higher time frame', ltf: 'The market, lower time frame' } as const

export function Find({ onClose, onPlan, onKeys, onSay }: { onClose: () => void; onPlan: () => void; onKeys: () => void; onSay: (text: string) => void }) {
  const { state, account, setAccount, writePlan } = useDesk()
  const navigate = useNavigate()
  const markets = useMarkets()
  const { coins: mine } = useCoins()
  const [, setLook] = useLook()
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const [recent] = useState(recentCoins)
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  // The preview needs room beside the list, and a phone shouldn't read what it can't show.
  const [wide] = useState(() => matchMedia('(min-width: 768px)').matches)

  const other: AcctId = account === 'propr' ? 'breakout' : 'propr'
  const commands: (FindItem & { run: () => void })[] = [
    { id: 'plan', label: 'New ticket', note: 'An order to fill in on Trade', also: 'plan order trade long short', run: onPlan },
    { id: 'say', label: 'Ask the desk', note: 'A question, an order or a plan in words', also: 'order trade say write close stop agent claude words', run: () => onSay('') },
    ...(state && openAccounts(state).includes(other) ? [{ id: 'account', label: `Switch to ${accountName(state, other)}`, also: 'account', run: () => setAccount(other) }] : []),
    ...LOOKS.map((l) => ({ id: `look-${l.value}`, label: l.value === 'device' ? 'Follow the device' : l.label, note: 'Brightness', also: 'theme mode', run: () => setLook(l.value) })),
    ...(wide ? [{ id: 'keys', label: 'Keyboard', also: 'help shortcuts keys', run: onKeys }] : []),
  ]
  const by = useMemo(() => new Map((markets.data ?? []).map((m) => [m.coin, m])), [markets.data])
  const everyCoin = useMemo(() => [...mine, ...[...(markets.data ?? [])].sort((a, b) => b.volumeUsd - a.volumeUsd).map((m) => m.coin)], [mine, markets.data])
  const typed = typedOrder(query)
  const typedOn = typed && findMarket(markets.data, typed.pair)?.coin
  const order: FindItem | null = typedOn
    ? { id: 'order', label: orderWords(typed, nameOf(typedOn)), note: draftWords(pairOf(typedOn, markets.data)) ? 'Replaces your draft in the ticket' : 'Fills the ticket' }
    : null
  const found = findGroups(query, {
    open: state ? openRows(state).map((r) => findMarket(markets.data, r.pair)?.coin ?? r.pair) : [],
    recent,
    coins: everyCoin,
    pages: ALL_PAGES.map((p) => ({ id: `page:${p.to}`, label: p.label, note: p.section, also: p.was })),
    commands,
  })
  const said: FindItem | null = sayable(query) ? { id: 'said', label: 'Ask the desk this', note: 'Nothing goes to an exchange without your OK' } : null
  // Asking comes last, so Enter still opens what the words find.
  const groups = [...(order ? [{ title: 'Order', items: [order] }] : []), ...found, ...(said ? [{ title: 'Ask', items: [said] }] : [])]
  const items = groups.flatMap((g) => g.items)
  const on = items[Math.min(at, items.length - 1)]

  const pick = (item: FindItem | undefined) => {
    if (!item) return
    onClose()
    if (item === order) {
      writePlan({ account: typed!.account ?? account, pair: pairOf(typedOn!, markets.data), side: typed!.side, ladder: [{ price: typed!.entry, size: null }], stop: typed!.stop, target: typed!.target })
      navigate(tradePath(typedOn!), { state: { ticket: true } })
    } else if (item === said) onSay(query.trim())
    else if (item.coin) navigate(tradePath(item.coin))
    else if (item.id.startsWith('page:')) navigate(item.id.slice(5))
    else commands.find((c) => c.id === item.id)?.run()
  }
  const move = (i: number) => {
    setAt(i)
    list.current?.querySelectorAll('[role=option]')[i]?.scrollIntoView({ block: 'nearest' })
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const n = items.length
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') onClose()
    else if (e.nativeEvent.isComposing) return
    else if (e.key === 'ArrowDown' && n) move((Math.min(at, n - 1) + 1) % n)
    else if (e.key === 'ArrowUp' && n) move((Math.min(at, n - 1) - 1 + n) % n)
    else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) pick(on)
    else return
    e.preventDefault()
  }

  return (
    <Dialog onClose={onClose} label="Find" width={720} full>
      <div className="find" onKeyDown={onKeyDown}>
        <div className="find-top">
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={on ? `${id}-${on.id}` : undefined}
            aria-label="Find a coin, a page or a command, or type an order"
            placeholder="Coin, page, command or order"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setAt(0)
              list.current?.scrollTo(0, 0)
            }}
          />
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="find-body">
          <div ref={list} id={`${id}-list`} role="listbox" aria-label="Results" className="find-list">
            {groups.map((g) => (
              <div key={g.title} role="group" aria-label={g.title}>
                <h3 aria-hidden="true">{g.title}</h3>
                {g.items.map((item) => (
                  <div key={item.id} id={`${id}-${item.id}`} role="option" aria-selected={item === on} className="find-row" onPointerMove={() => item !== on && setAt(items.indexOf(item))} onClick={() => pick(item)}>
                    <span>
                      {item.label} {item.ticker && item.ticker !== item.label && <small>{item.ticker}</small>}
                    </span>
                    {item.coin ? <Price market={by.get(item.coin)} note={item.note} /> : item.note && <small>{item.note}</small>}
                  </div>
                ))}
              </div>
            ))}
            {!items.length && (
              <p role="status" className="m-0 p-4 text-text-secondary">
                {!markets.data && markets.loading ? 'Reading the coins…' : `Nothing is called “${query.trim()}”.`}
              </p>
            )}
          </div>
          {wide && <Preview coin={on?.coin ?? null} market={on?.coin ? by.get(on.coin) : undefined} />}
        </div>
      </div>
    </Dialog>
  )
}

function Price({ market, note }: { market: Market | undefined; note?: string }) {
  return (
    <span className="tabular">
      {note && <small>{note}</small>}
      {market && (
        <>
          {px(market.px)} <span className={signClass(market.changePct)}>{pct(market.changePct)}</span>
        </>
      )}
    </span>
  )
}

/** Beside the list: the coin the keyboard is on, with its big levels and a live setup, and its own research. */
function Preview({ coin, market }: { coin: string | null; market: Market | undefined }) {
  const frames = useVisiblePoll(() => framesApi.read(), null)
  const [views, setViews] = useState<Record<string, ChartLevelsView | 'failed'>>({})
  const known = coin ? views[coin] : undefined
  useEffect(() => {
    if (!coin || known) return
    let gone = false
    const t = setTimeout(() => {
      readLevels(coin).then(
        (v) => !gone && setViews((all) => ({ ...all, [coin]: v })),
        () => !gone && setViews((all) => ({ ...all, [coin]: 'failed' })),
      )
    }, REST_MS)
    return () => {
      gone = true
      clearTimeout(t)
    }
  }, [coin, known])
  const view = known && known !== 'failed' ? known : null
  const { above, below } = bigLevels(view)
  const setup = view?.setups[0]
  const levels = [
    ['Shorts above', above],
    ['Longs below', below],
  ] as const

  return (
    <aside className="find-side" aria-label="Preview">
      {coin && (
        <section>
          <h3>{nameOf(coin)}</h3>
          {market && (
            <p className="m-0 tabular">
              <b>{px(market.px)}</b> <span className={signClass(market.changePct)}>{pct(market.changePct)}</span>
            </p>
          )}
          <dl className="kv">
            {levels.map(([name, l]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{l ? `${px(l.price)} · ${usdCompact(l.sizeUsd)}` : !known ? 'Reading…' : known === 'failed' ? 'Not read' : 'None'}</dd>
              </div>
            ))}
            <div>
              <dt>Live setup</dt>
              <dd>{setup ? <SideTag side={setup.side} /> : !known ? 'Reading…' : known === 'failed' ? 'Not read' : 'None'}</dd>
            </div>
          </dl>
        </section>
      )}
      {coin == null
        ? (frames.data?.frames ?? []).map((f) => (
            <section key={f.frame}>
              <h4>{FRAME[f.frame]}</h4>
              <p className="find-read">{(f.doc && plainWords(frameGlance(f.doc.markdown).read, leanOf(f.doc.markdown))) || 'Not written yet.'}</p>
            </section>
          ))
        : (['htf', 'ltf'] as const).map((f) => {
            const r = frames.data?.assets?.[coin]?.[f]
            return (
              r?.counts && (
                <section key={f}>
                  <h4>{VIEW_NAME[f]}</h4>
                  <p className="find-read">{plainWords(frameGlance(r.markdown).read, r.bias === 'flat' ? null : r.bias)}</p>
                </section>
              )
            )
          })}
    </aside>
  )
}
