/**
 * Variable environment with copy-on-write branches.
 *
 * Copying the whole env at every if/else and loop made the analysis cost
 * branches × variables: a Dolibarr page holds thousands of variables from
 * main.inc.php and runs hundreds of branches. Here a fork moves the env's own
 * entries into a frozen layer both sides share, and each side writes into its
 * own empty layer. Merging two branches only looks at the keys written below
 * their nearest shared layer.
 *
 * Invariant: only frozen layers have children. A leaf handed to the analysis
 * is never anybody's parent, so writing to it can never leak into another branch.
 */
const DEL: unique symbol = Symbol("deleted")
/** A chain longer than this is flattened at the next fork: lookups stay short. */
const MAX_DEPTH = 24
/** Stands for "nothing written yet": most branches never write, and a map for each was a large share of the garbage. Never written to. */
const NOTHING = new Map<string, never>()

/** Elements that hold request data without anyone writing them. */
const REQUEST_KEY = /^_(?:get|post|request|cookie|files)\[/

export class Env<V> {
  private own: Map<string, V | typeof DEL> = NOTHING
  private parent: Env<V> | null
  private depth: number

  constructor(parent: Env<V> | null = null) {
    this.parent = parent
    this.depth = parent ? parent.depth + 1 : 0
  }

  get(k: string): V | undefined {
    const mine = this.own.get(k)
    if (mine !== undefined) return mine === DEL ? undefined : mine
    for (let e = this.parent; e; e = e.parent) {
      const v = e.own.get(k)
      if (v !== undefined) return v === DEL ? undefined : v
    }
    return undefined
  }

  has(k: string): boolean {
    return this.get(k) !== undefined
  }

  set(k: string, v: V): this {
    this.put(k, v)
    return this
  }

  delete(k: string): void {
    if (this.parent?.has(k)) this.put(k, DEL)
    else if (this.own !== NOTHING) this.own.delete(k)
  }

  clear(): void {
    this.own = NOTHING
    this.kids = null
    this.parent = null
    this.depth = 0
  }

  /** Every live entry, from the root down (a snapshot: writing while iterating is safe). */
  flat(): Map<string, V> {
    const layers: Env<V>[] = [this, ...this.ancestors()]
    const out = new Map<string, V>()
    for (let i = layers.length - 1; i >= 0; i--) {
      for (const [k, v] of layers[i].own) {
        if (v === DEL) out.delete(k)
        else out.set(k, v)
      }
    }
    return out
  }

  [Symbol.iterator](): IterableIterator<[string, V]> {
    return this.flat()[Symbol.iterator]()
  }

  /** This layer's compound keys by every prefix they extend: `a` and `a[k]` for `a[k][x]`. */
  private kids: Map<string, string[]> | null = null

  /** Every write to `own` goes through here so that `kids` stays complete. */
  private put(k: string, v: V | typeof DEL): void {
    if (this.own === NOTHING) this.own = new Map()
    const fresh = !this.own.has(k)
    this.own.set(k, v)
    if (!fresh) return
    for (let i = 1; i < k.length; i++) {
      const c = k.charCodeAt(i)
      // `[`, or `-` followed by `>`
      if (c !== 91 && !(c === 45 && k.charCodeAt(i + 1) === 62)) continue
      const p = k.slice(0, i)
      this.kids ??= new Map()
      const l = this.kids.get(p)
      if (l) l.push(k)
      else this.kids.set(p, [k])
    }
  }

  /** Live keys that extend `key`: `$a[x]`, `$a->p` for `a`. */
  keysUnder(key: string): string[] {
    const seen = new Set<string>()
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- a walk up the layers
    for (let e: Env<V> | null = this; e; e = e.parent) for (const k of e.kids?.get(key) ?? []) seen.add(k)
    return seen.size ? [...seen].filter((k) => this.get(k) !== undefined) : []
  }

  /** Which keys of a frozen layer hold a value with a given mark; written once, as the layer never changes. */
  private marked: Map<string, string[]> | null = null
  private frozen = false

  /**
   * Live entries whose value carries `mark`. `marksOf` must be one and the same function for all envs.
   * Every condition asks this, so it looks up the layers instead of going through every variable.
   */
  withMark(mark: string, marksOf: (v: V) => string[]): [string, V][] {
    const out: [string, V][] = []
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- a walk up the layers
    for (let e: Env<V> | null = this; e; e = e.parent) {
      if (!e.own.size) continue
      let keys: string[] | undefined
      if (e.frozen) {
        if (!e.marked) {
          e.marked = new Map()
          for (const [k, v] of e.own) if (v !== DEL) for (const m of marksOf(v as V)) {
            const l = e.marked.get(m)
            if (!l) e.marked.set(m, [k])
            else l.push(k)
          }
        }
        keys = e.marked.get(mark)
      } else keys = [...e.own].filter(([, v]) => v !== DEL && marksOf(v as V).includes(mark)).map(([k]) => k)
      // Only what the leaf sees: a value written over further down does not count.
      for (const k of keys ?? []) if (this.get(k) === e.own.get(k) && !out.some(([x]) => x === k)) out.push([k, e.own.get(k) as V])
    }
    return out
  }

  /** A branch: the returned env starts equal to this one; writes to either stay apart. */
  fork(): Env<V> {
    if (this.depth >= MAX_DEPTH) {
      const all = this.flat()
      this.parent = null
      this.depth = 0
      this.own = NOTHING
      this.kids = null
      for (const [k, v] of all) this.put(k, v)
    }
    if (this.own.size || !this.parent) {
      const frozen = new Env<V>(this.parent)
      frozen.own = this.own
      frozen.kids = this.kids
      frozen.frozen = true
      this.kids = null
      this.parent = frozen
      this.depth = frozen.depth + 1
      this.own = NOTHING
    }
    return new Env<V>(this.parent)
  }

  /** Become `other`, which nobody else may use afterwards (the result of a join written back in place). */
  adopt(other: Env<V>): void {
    this.own = other.own
    this.parent = other.parent
    this.depth = other.depth
    this.kids = other.kids
  }

  /**
   * What was written since this env was forked from `from`: key → value, undefined for a deleted key.
   * Null when the two no longer share a layer (a long chain was flattened).
   */
  delta(from: Env<V>): Map<string, V | undefined> | null {
    const shared = from.parent
    if (from.own.size || !shared) return null
    if (this.parent !== shared && !this.ancestors().includes(shared)) return null
    const keys = new Set<string>()
    this.writtenAbove(shared, keys)
    const out = new Map<string, V | undefined>()
    for (const k of keys) out.set(k, this.get(k))
    return out
  }

  /** This env was joined on top of `before`: did any key end up with something else in it? */
  differs(before: Env<V>, same: (a: V, b: V) => boolean): boolean {
    for (const [k, v] of this.own) {
      const old = before.get(k)
      if ((v as unknown) === DEL ? old !== undefined : old === undefined || !same(v as V, old)) return true
    }
    return false
  }

  /** Keys written in this env's layers below `stop` (exclusive). */
  private writtenAbove(stop: Env<V> | null, into: Set<string>) {
    for (const k of this.own.keys()) into.add(k)
    for (let e = this.parent; e && e !== stop; e = e.parent) for (const k of e.own.keys()) into.add(k)
  }

  private ancestors(): Env<V>[] {
    const out: Env<V>[] = []
    for (let e = this.parent; e; e = e.parent) out.push(e)
    return out
  }

  /**
   * Join of branch envs: a key keeps every value any branch gave it. `combine`
   * merges two values; values shared by reference are taken as they are.
   */
  static join<V extends unknown[]>(envs: Env<V>[], combine: (a: V, b: V) => V): Env<V> {
    if (!envs.length) return new Env<V>()
    if (envs.length === 1) return envs[0]
    // The nearest layer every branch shares: below it they may differ, above it they are equal.
    const others = envs.slice(1).map((e) => new Set(e.ancestors()))
    const base = envs[0].ancestors().find((a) => others.every((s) => s.has(a))) ?? null
    const keys = new Set<string>()
    for (const e of envs) e.writtenAbove(base, keys)
    const out = new Env<V>(base)
    for (const k of keys) {
      // What one branch learned about `$_GET['a']` does not hold after the join: unwritten, it is the request's.
      if (REQUEST_KEY.test(k) && envs.some((e) => e.get(k) === undefined)) { out.put(k, DEL); continue }
      let joined: V | undefined
      let present = false
      for (const e of envs) {
        const v = e.get(k)
        if (v === undefined) continue
        present = true
        if (!v.length || joined === v) continue
        joined = joined?.length ? combine(joined, v) : v
      }
      if (present) out.put(k, joined ?? ([] as unknown as V))
      else if (base?.has(k)) out.put(k, DEL)
    }
    return out
  }
}
