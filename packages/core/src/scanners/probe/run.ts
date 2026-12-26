/**
 * Try a check instead of trusting its name.
 *
 * `isSafeRedirect(url)` says it is safe; whether it is, only its code knows. This is a small interpreter for the
 * code between a request value and the call that uses it (JavaScript and Python share one instruction set). It runs
 * that code with an ordinary bad value, which a working check stops, and then with values that are known to slip
 * through weak checks: `//evil.com`, `/\evil.com`, `https://good.com.evil.com`. If the bad value is stopped and
 * another one arrives at the call, the check has a hole, and we can say which value goes through it.
 *
 * Nothing of the scanned project is executed: no `eval`, no I/O, only the string operations listed below, on our
 * own strings, within a budget of steps. What is not understood is an unknown. A condition on an unknown that has
 * nothing to do with the value (is the user logged in?) is tried both ways; one that may depend on the value makes
 * the whole run undecided, and an undecided run proves nothing.
 */

export type E =
  | ["lit", unknown]
  | ["name", string]
  | ["get", E, string, number]
  | ["at", E, E, number]
  | ["slice", E, E | null, E | null]
  | ["call", E, E[], Record<string, E>, number, unknown]
  | ["new", E, E[], number]
  | ["bin", string, E, E]
  | ["not", E]
  | ["neg", E]
  | ["and", E, E]
  | ["or", E, E]
  | ["??", E, E]
  | ["if", E, E, E]
  | ["str", (string | E)[]]
  | ["list", E[]]
  | ["dict", [string, E][]]
  | ["fn", Fn]
  | ["set", P, E]
  | ["re", RegExp]
  | ["?", E[]]
export type P = ["name", string] | ["fields", [string, P, E | null][]] | ["items", (P | null)[]] | ["rest", string] | ["other", E | null]
export type S =
  | ["let", P, E, number?]
  | ["do", E]
  | ["if", E, S[], S[]]
  | ["ret", E | null]
  | ["throw"]
  | ["for", P, E, S[]]
  | ["while", E, S[]]
  | ["try", S[], S[] | null, S[]]
  | ["break"]
  | ["continue"]
export interface Fn { params: { p: P; init: E | null }[]; body: S[]; node?: object; file: string; cls?: unknown }

export interface World {
  lang: "js" | "py"
  /** The function a call runs. `on` is true when it is a method, whose first Python parameter is not passed. */
  resolve(callee: unknown, file: string, cls: unknown): { fn: Fn; method: boolean } | undefined
  /** A module-level constant. */
  constant(name: string, file: string): { e: E; file: string } | undefined
}
/** `born`: the variable the value is first held in, for sources that are not one expression (a route parameter, a form).
 *  `call`: the name of the function at the end of the path, when it has one. */
export interface Target { file: string; line: number; src: string; params: Set<string>; call?: string; born?: { name: string; line: number; file: string } }
export type Outcome = { reached: unknown } | "stopped" | "unsure"
/** One way through the code: how it ended, and what was assumed about each unknown condition on it. */
export interface Way { end: Outcome; choices: boolean[] }

/** Something not known. `dep`: it may depend on the value being tried. `path`: how it was written. */
class Unknown {
  /** What a condition on it was taken to be, in this run: the same question gets the same answer. */
  taken?: boolean
  constructor(readonly path = "", readonly dep = false) {}
}
class Closure { constructor(readonly fn: Fn, readonly env: Env) {} }
class Undecided extends Error {}
class Thrown extends Error {}
class Reached extends Error { constructor(readonly value: unknown) { super() } }
class Return extends Error { constructor(readonly value: unknown) { super() } }
class Break extends Error {}
class Continue extends Error {}
/** A parsed address, the way the language's own library parses it. */
class Parts { constructor(readonly f: Record<string, string | null>) {} }
type Address = URL | Parts

class Env {
  private vars = new Map<string, unknown>()
  constructor(readonly file: string, readonly up?: Env, readonly cls?: unknown) {}
  find(name: string): Env | undefined { return this.vars.has(name) ? this : this.up?.find(name) }
  get(name: string): unknown { return this.vars.get(name) }
  put(name: string, v: unknown) { this.vars.set(name, v) }
}

const MAX_STEPS = 6000
const MAX_RUNS = 48
const MAX_CALLS = 6
export const SITE = "https://site.example/"
const SITE_HOST = "site.example"

const norm = (s: string) => s.replace(/\?\./g, ".").replace(/\.(?:get|getlist|pop|get_argument|getAll|param|query|header)\(\s*['"]([\w-]+)['"][^)]*\)/g, ".$1").replace(/\[\s*['"]([\w-]+)['"]\s*\]/g, ".$1").replace(/\[\d*\]/g, "").replace(/\(\)/g, "")
const REQUEST_PART = /(?:^|\.)(?:query|body|params|args|form|values|GET|POST|cookies|COOKIES|json|data|searchParams|query_params|headers|req|request)$/
/** A call whose name says it judges its argument: skipping it unread would skip the check. */
const JUDGES = /assert|check|valid|verif|ensure|sanit|guard|reject|block|allow|safe|deny|protect|trust|abort|permit|normaliz|clean|require/i

export class Runner {
  private left = MAX_STEPS
  /** How often the value under test has been read. */
  private met = 0
  private choices: boolean[] = []
  private taken = 0
  private depth = 0
  private seen = new Set<string>()
  /** The value was stored in an object we do not follow: what is asked of objects from here on may be about it. */
  private stored = false
  /** Parsed addresses made from the value. */
  private about = new WeakSet<Address>()
  private made<T extends Address>(a: T, ...from: unknown[]): T { if (from.some((x) => this.dep(x))) this.about.add(a); return a }
  private probe = ""

  constructor(private world: World, private at: Target) {}

  /** Every way the code can go for this value. */
  ways(root: Fn, probe: string): Way[] {
    const out: Way[] = []
    this.choices = []
    this.probe = probe
    for (let run = 0; run < MAX_RUNS; run++) {
      this.left = MAX_STEPS
      this.taken = 0
      this.depth = 0
      this.seen = new Set([probe])
      this.stored = false
      const end = this.once(root)
      out.push({ end, choices: this.choices.slice(0, this.taken) })
      // The next way: flip the last choice that was not flipped yet.
      this.choices.length = this.taken
      while (this.choices.length && !this.choices.at(-1)) this.choices.pop()
      if (!this.choices.length) return out
      this.choices[this.choices.length - 1] = false
    }
    out.push({ end: "unsure", choices: [] })
    return out
  }

  private once(root: Fn): Outcome {
    try {
      this.enter(root, new Env(root.file, undefined, root.cls), [], {}, true)
      return "stopped"
    } catch (e) {
      if (e instanceof Reached) return e.value instanceof Unknown ? (e.value.dep ? "unsure" : "stopped") : { reached: e.value }
      if (e instanceof Thrown) return "stopped"
      return "unsure"
    }
  }

  private choose(): boolean {
    if (this.taken === this.choices.length) this.choices.push(true)
    return this.choices[this.taken++]
  }
  private spend() { if (--this.left < 0) throw new Undecided() }
  private from(made: unknown[], s: string): string { return made.some((x) => this.dep(x)) ? this.mark(s) : s }
  /** A string made from the value under test. */
  private mark<T>(v: T): T { if (typeof v === "string" && v.length > 1) this.seen.add(v); return v }
  private dep(v: unknown): boolean {
    if (v instanceof Unknown) return v.dep
    if (typeof v === "string") return this.seen.has(v)
    if (v instanceof URL || v instanceof Parts) return this.about.has(v)
    if (Array.isArray(v)) return v.some((x) => this.dep(x))
    return false
  }
  private unknown(path: string, ...from: unknown[]) { return new Unknown(path, from.some((v) => this.dep(v))) }
  private isProbe(path: string): boolean {
    const p = norm(path), src = norm(this.at.src)
    // `request.args` as a whole: any field of it, but not the collection itself.
    if (REQUEST_PART.test(src)) return p.startsWith(`${src}.`) && !p.slice(src.length + 1).includes(".")
    if (p === src) return true
    const key = src.split(".").at(-1) ?? ""
    const cut = p.lastIndexOf(".")
    return cut > 0 && p.slice(cut + 1) === key && REQUEST_PART.test(p.slice(0, cut))
  }
  /** What the server knows about itself. */
  private known(path: string): string | undefined {
    if (!/(?:^|\.)(?:req|request|location|raw|headers|ctx|c|META)\b/.test(path)) return undefined
    if (/\.(?:host_url|url_root|base_url)$/.test(path)) return SITE
    if (/location\.origin$/.test(path)) return SITE.slice(0, -1)
    if (/\.(?:host|hostname|get_host|HTTP_HOST|x-forwarded-host)$/.test(norm(path))) return SITE_HOST
    if (/\.(?:scheme|protocol)$/.test(path)) return /location/.test(path) ? "https:" : "https"
    return undefined
  }
  private name(path: string, dep = false): unknown {
    if (!dep && this.isProbe(path)) { this.met++; return this.probe }
    return this.known(path) ?? new Unknown(path, dep)
  }

  private truth(v: unknown): boolean {
    if (v instanceof Unknown) {
      if (v.dep || this.stored) throw new Undecided()
      return (v.taken ??= this.choose())
    }
    if (this.world.lang === "py") {
      if (Array.isArray(v) || typeof v === "string") return v.length > 0
      if (v instanceof Map || v instanceof Set) return v.size > 0
    }
    return !!v
  }

  // ---- functions and statements ----

  private enter(fn: Fn, up: Env, args: unknown[], kw: Record<string, unknown>, root = false): unknown {
    if (this.depth >= MAX_CALLS) return this.unknown("", ...args, ...Object.values(kw))
    this.depth++
    const env = new Env(fn.file, up, fn.cls ?? up.cls)
    fn.params.forEach(({ p, init }, i) => {
      const own = p[0] === "name" ? p[1] : ""
      let v: unknown
      if (p[0] === "rest") v = args.slice(i)
      else if (root) v = this.at.params.has(own) ? this.probe : this.name(own)
      else if (own && own in kw) v = kw[own]
      else if (i < args.length && args[i] !== undefined) v = args[i]
      else v = init ? this.eval(init, env) : undefined
      this.bind(p, v, env)
    })
    try {
      this.block(fn.body, env)
      return this.world.lang === "py" ? null : undefined
    } catch (e) {
      if (e instanceof Return) return e.value
      throw e
    } finally { this.depth-- }
  }

  private block(body: S[], env: Env) { for (const s of body) this.stmt(s, env) }

  private stmt(s: S, env: Env) {
    this.spend()
    switch (s[0]) {
      case "let": {
        const before = this.met, v = this.eval(s[2], env), b = this.at.born
        const here = !!b && s[3] === b.line && s[1][0] === "name" && s[1][1] === b.name && env.file === b.file
        // `next if is_safe(next) else href('portal')`: the value was read, and what came out is something else.
        this.bind(s[1], here && v instanceof Unknown && (v.dep || this.met === before) ? this.probe : v, env)
        return
      }
      case "do": this.eval(s[1], env); return
      case "if": this.block(this.truth(this.eval(s[1], env)) ? s[2] : s[3], env); return
      case "ret": throw new Return(s[1] ? this.eval(s[1], env) : this.world.lang === "py" ? null : undefined)
      case "throw": throw new Thrown()
      case "break": throw new Break()
      case "continue": throw new Continue()
      case "for": {
        const over = this.eval(s[2], env)
        if (over instanceof Unknown) {
          if (over.dep) throw new Undecided()
          // Once with an element, or not at all.
          if (!this.choose()) return
          this.loop([new Unknown(`${over.path}[]`)], s[1], s[3], env)
          return
        }
        this.loop(over instanceof Set ? [...over] : over instanceof Map ? [...over.keys()] : typeof over === "string" ? [...over] : Array.isArray(over) ? over : [], s[1], s[3], env)
        return
      }
      case "while":
        for (let i = 0; i < 20 && this.truth(this.eval(s[1], env)); i++) if (!this.turn(s[2], env)) return
        return
      case "try":
        try { this.block(s[1], env) } catch (e) {
          if (!(e instanceof Thrown) || !s[2]) throw e
          this.block(s[2], env)
        }
        this.block(s[3], env)
    }
  }
  private loop(items: unknown[], p: P, body: S[], env: Env) {
    for (const x of items.slice(0, 40)) {
      this.bind(p, x, env)
      if (!this.turn(body, env)) return
    }
  }
  private turn(body: S[], env: Env): boolean {
    try { this.block(body, env) } catch (e) {
      if (e instanceof Break) return false
      if (!(e instanceof Continue)) throw e
    }
    return true
  }

  private bind(p: P, v: unknown, env: Env, declare = true) {
    switch (p[0]) {
      case "name": (declare && this.world.lang === "js" ? env : env.find(p[1]) ?? env).put(p[1], v); return
      case "rest": env.put(p[1], v); return
      case "fields":
        for (const [key, q, init] of p[1]) {
          const got = this.prop(v, key)
          this.bind(q, got === undefined && init ? this.eval(init, env) : got, env, declare)
        }
        return
      case "items": p[1].forEach((q, i) => { if (q) this.bind(q, Array.isArray(v) ? v[i] : this.unknown("", v), env, declare) }); return
      case "other": if (this.dep(v)) this.stored = true
    }
  }

  // ---- expressions ----

  private eval(e: E, env: Env): unknown {
    this.spend()
    switch (e[0]) {
      case "lit": return e[1]
      case "re": return e[1]
      case "fn": return new Closure(e[1], env)
      case "name": return this.lookup(e[1], env)
      case "get": return this.prop(this.eval(e[1], env), e[2])
      case "at": {
        const o = this.eval(e[1], env), k = this.eval(e[2], env)
        if (k instanceof Unknown) return this.unknown("", o, k)
        if (typeof k === "number" && (typeof o === "string" || Array.isArray(o))) {
          const x = k < 0 && this.world.lang === "py" ? o[o.length + k] : o[k]
          if (x === undefined && this.world.lang === "py") throw new Thrown()
          return typeof o === "string" && this.dep(o) ? this.markAny(x) : x
        }
        return this.prop(o, String(k), true)
      }
      case "slice": {
        const o = this.eval(e[1], env), a = e[2] ? this.eval(e[2], env) : undefined, b = e[3] ? this.eval(e[3], env) : undefined
        if ((typeof o !== "string" && !Array.isArray(o)) || a instanceof Unknown || b instanceof Unknown) return this.unknown("", o, a, b)
        const r = o.slice(a as number | undefined, b as number | undefined)
        return this.dep(o) ? this.mark(r) : r
      }
      case "set": { const v = this.eval(e[2], env); this.bind(e[1], v, env, false); return v }
      case "not": { const v = this.eval(e[1], env); return v instanceof Unknown ? v.dep ? v : !this.truth(v) : !this.truth(v) }
      case "neg": { const v = this.eval(e[1], env); return typeof v === "number" ? -v : this.unknown("", v) }
      case "and": { const v = this.eval(e[1], env); return this.truth(v) ? this.eval(e[2], env) : v instanceof Unknown ? false : v }
      case "or": {
        const v = this.eval(e[1], env)
        return this.truth(v) ? v : this.eval(e[2], env)
      }
      case "??": { const v = this.eval(e[1], env); return v instanceof Unknown && !v.dep ? (this.choose() ? v : this.eval(e[2], env)) : v ?? this.eval(e[2], env) }
      case "if": return this.eval(this.truth(this.eval(e[1], env)) ? e[2] : e[3], env)
      case "str": {
        const parts = e[1].map((x) => (typeof x === "string" ? x : this.eval(x, env)))
        if (parts.some((x) => x instanceof Unknown)) return this.unknown("", ...parts)
        const s = parts.map((x) => this.text(x)).join("")
        return parts.some((x) => this.dep(x)) ? this.mark(s) : s
      }
      case "list": return e[1].map((x) => this.eval(x, env))
      case "dict": return new Map(e[1].map(([k, v]) => [k, this.eval(v, env)]))
      case "bin": return this.binary(e[1], this.eval(e[2], env), this.eval(e[3], env))
      case "new": return this.construct(e, env)
      case "call": return this.call(e, env)
      case "?": return this.unknown("", ...e[1].map((x) => this.eval(x, env)))
    }
  }
  /** A piece of something is about the value when the whole is. */
  private like<T>(whole: unknown, v: T): T { if (typeof v === "string" && this.dep(whole)) this.seen.add(v); return v }
  private markAny(v: unknown): unknown { if (typeof v === "string") this.seen.add(v); return v }
  private text(v: unknown): string {
    if (v instanceof URL) return v.href
    if (v instanceof Parts) return v.f.href ?? ""
    return v === null ? (this.world.lang === "py" ? "None" : "null") : String(v)
  }

  private lookup(name: string, env: Env): unknown {
    const at = env.find(name)
    if (at) return at.get(name)
    if (name === "undefined") return undefined
    const c = this.world.constant(name, env.file)
    if (c && this.depth < MAX_CALLS) {
      this.depth++
      try { return this.eval(c.e, new Env(c.file)) } finally { this.depth-- }
    }
    return this.name(name)
  }

  private prop(o: unknown, key: string, item = false): unknown {
    if (o instanceof Unknown) return this.name(o.path ? `${o.path}.${key}` : `.${key}`, o.dep)
    if (o === null || o === undefined) throw new Thrown()
    if (o instanceof Map) return o.has(key) ? o.get(key) : this.world.lang === "py" && item ? (() => { throw new Thrown() })() : undefined
    if (o instanceof URL) return /^(?:host|hostname|origin|protocol|pathname|search|hash|href|port|username|password)$/.test(key) ? this.like(o, o[key as "host"]) : this.unknown("", o)
    if (o instanceof Parts) return key in o.f ? this.like(o, o.f[key]) : this.unknown("", o)
    if (key === "length" && (typeof o === "string" || Array.isArray(o))) return o.length
    return this.unknown("", o)
  }

  private binary(op: string, a: unknown, b: unknown): unknown {
    if (op === "in" || op === "not in") {
      const r = this.contains(b, a)
      return r instanceof Unknown ? r : op === "in" ? r : !r
    }
    if (a instanceof Unknown || b instanceof Unknown) return this.unknown("", a, b)
    if (a instanceof URL || a instanceof Parts) a = op === "+" ? this.text(a) : a
    if (b instanceof URL || b instanceof Parts) b = op === "+" ? this.text(b) : b
    const nil = (x: unknown) => x === null || x === undefined
    switch (op) {
      case "===": case "is": return a === b
      case "!==": case "is not": return a !== b
      case "==": return nil(a) && nil(b) ? true : a === b
      case "!=": return nil(a) && nil(b) ? false : a !== b
      case "+":
        if (typeof a === "number" && typeof b === "number") return a + b
        if (typeof a === "string" || typeof b === "string") {
          const s = this.text(a) + this.text(b)
          return this.dep(a) || this.dep(b) ? this.mark(s) : s
        }
        if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b]
        break
      case "-": if (typeof a === "number" && typeof b === "number") return a - b; break
      case "<": return (a as number) < (b as number)
      case ">": return (a as number) > (b as number)
      case "<=": return (a as number) <= (b as number)
      case ">=": return (a as number) >= (b as number)
    }
    return this.unknown("", a, b)
  }
  private contains(where: unknown, what: unknown): boolean | Unknown {
    if (where instanceof Unknown || what instanceof Unknown) return this.unknown("", where, what)
    if (typeof where === "string") return typeof what === "string" && where.includes(what)
    if (where instanceof Set || where instanceof Map) return where.has(what as string)
    if (Array.isArray(where)) return where.includes(what) || (where.some((x) => x instanceof Unknown) ? this.unknown("", what) : false)
    return this.unknown("", where, what)
  }

  private construct(e: Extract<E, ["new", ...unknown[]]>, env: Env): unknown {
    const name = e[1][0] === "name" ? e[1][1] : e[1][0] === "get" ? e[1][2] : ""
    const args = e[2].map((x) => this.eval(x, env))
    this.arrive(e[3], name, env, args)
    if (name === "URL") {
      const [u, base] = args
      if (u instanceof Unknown || (base instanceof Unknown && !(typeof u === "string" && URL.canParse(u)))) {
        // The base is ours and unknown: any site of our own stands for it.
        if (u instanceof Unknown || (base as Unknown).dep) return this.unknown("", u, base)
        args[1] = SITE
      }
      try { return this.made(new URL(this.text(u), args[1] === undefined || args[1] instanceof Unknown ? undefined : this.text(args[1])), u, args[1]) } catch { throw new Thrown() }
    }
    if (name === "Set") return args[0] instanceof Unknown ? args[0] : Array.isArray(args[0]) ? new Set(args[0]) : new Set()
    if (name === "RegExp" && typeof args[0] === "string" && (args[1] === undefined || typeof args[1] === "string")) try { return new RegExp(args[0], args[1] as string) } catch { throw new Undecided() }
    if (name === "String") return args[0]
    if (/Error$/.test(name)) return new Unknown("error")
    return this.callbacks(args) ? new Unknown("", true) : this.unknown("", ...args)
  }

  /** The call at the end of the path: what came there is the answer. */
  private arrive(line: number, name: string, env: Env, args: unknown[]) {
    if (line !== this.at.line || env.file !== this.at.file || (this.at.call && name !== this.at.call)) return
    const all = args.flatMap((v) => (v instanceof Map ? [...v.values()].flatMap((x) => (x instanceof Map ? [...x.values()] : [x])) : [v]))
    const hit = all.find((v) => (typeof v === "string" && this.seen.has(v)) || v instanceof URL)
    if (hit !== undefined) throw new Reached(hit)
    if (all.some((v) => this.dep(v))) throw new Undecided()
  }

  /** Functions handed to something we do not read are called by it, some time. */
  private callbacks(args: unknown[]): boolean {
    let dep = false
    for (const a of args) if (a instanceof Closure) try {
      dep = this.dep(this.enter(a.fn, a.env, [new Unknown("item"), new Unknown("item"), new Unknown("item")], {})) || dep
    } catch (e) {
      if (e instanceof Undecided) dep = true
      else if (!(e instanceof Thrown)) throw e
    }
    return dep
  }

  private call(e: Extract<E, ["call", ...unknown[]]>, env: Env): unknown {
    const [, callee, argEs, kwEs, line, node] = e
    const own = callee[0] === "name" ? env.find(callee[1]) : undefined
    const on = callee[0] === "get" ? this.eval(callee[1], env) : undefined
    const method = callee[0] === "get" ? callee[2] : ""
    const args = argEs.map((x) => this.eval(x, env))
    const kw = Object.fromEntries(Object.entries(kwEs).map(([k, x]) => [k, this.eval(x, env)]))
    this.arrive(line, method || (callee[0] === "name" ? callee[1] : ""), env, [...args, ...Object.values(kw)])
    const closure = own?.get((callee as ["name", string])[1])
    if (closure instanceof Closure) return this.enter(closure.fn, closure.env, args, kw)
    const def = own ? undefined : this.world.resolve(node, env.file, env.cls)
    if (def) return this.enter(def.fn, new Env(def.fn.file, undefined, def.fn.cls), this.world.lang === "py" && def.method ? [on ?? new Unknown("self"), ...args] : args, kw)

    const name = method || (callee[0] === "name" ? callee[1] : "")
    if (/^(?:abort|exit|_exit|die)$/.test(name) || /^(?:sys|process|os)\.exit$/.test(`${on instanceof Unknown ? on.path : ""}.${name}`)) throw new Thrown()
    const r = method ? this.method(on, method, args, kw) : this.builtin(name, args)
    if (r !== NO) return r
    const inside = this.callbacks(args)
    // `request.args.get("next", default)`
    if (on instanceof Unknown && !on.dep && typeof args[0] === "string" && /^(?:get|getlist|get_argument|getAll|param|pop|header|query|getfirst)$/.test(method)) return this.name(`${on.path}.${args[0]}`)
    if (on instanceof Unknown && !args.length) return this.name(`${on.path}.${method}`, on.dep)
    if ([on, ...args, ...Object.values(kw)].some((v) => this.dep(v)) && JUDGES.test(name)) throw new Undecided()
    return inside ? new Unknown("", true) : this.unknown("", on, ...args, ...Object.values(kw))
  }

  private builtin(name: string, args: unknown[]): unknown {
    const [a, b] = args
    if (a instanceof Unknown) return NO
    switch (name) {
      case "String": case "str": return this.dep(a) ? this.mark(this.text(a)) : this.text(a)
      case "Boolean": case "bool": return this.truth(a)
      case "len": return typeof a === "string" || Array.isArray(a) ? a.length : NO
      case "set": case "frozenset": return Array.isArray(a) ? new Set(a) : NO
      case "tuple": case "list": return Array.isArray(a) ? a : NO
      case "any": return Array.isArray(a) ? a.some((x) => this.truth(x)) : NO
      case "all": return Array.isArray(a) ? a.every((x) => this.truth(x)) : NO
      case "urlparse": case "urlsplit": case "url_parse": return typeof a === "string" ? this.made(new Parts(split(a)), a) : NO
      case "urljoin": return typeof a === "string" && typeof b === "string" ? this.from([a, b], join(a, b)) : NO
      case "urlunparse": case "urlunsplit": return Array.isArray(a) && a.every((x) => typeof x === "string") ? this.from(a, unsplit(a as string[])) : NO
      case "unquote": case "decodeURIComponent": case "decodeURI": return typeof a === "string" ? this.guard(() => this.from([a], decodeURIComponent(a))) : NO
      case "quote": case "encodeURIComponent": case "url_quote": return typeof a === "string" ? encodeURIComponent(a) : NO
      case "encodeURI": return typeof a === "string" ? this.from([a], encodeURI(a)) : NO
      // Django's own check: what a browser would make of it, both slashes included.
      case "url_has_allowed_host_and_scheme": case "is_safe_url":
        try { return typeof a === "string" && a !== "" && new URL(a.trim(), SITE).origin === SITE.slice(0, -1) } catch { return false }
      case "isinstance": return typeof a === "string" ? true : NO
      case "typeof": return a === null ? "object" : typeof a
    }
    return NO
  }
  private guard<T>(f: () => T): T { try { return f() } catch { throw new Thrown() } }

  private method(on: unknown, m: string, args: unknown[], kw: Record<string, unknown>): unknown {
    const [a, b] = args
    // Library functions called on their module: urllib.parse.urlparse(x), re.match(p, x), URL.canParse(x).
    if (on instanceof Unknown && !on.dep) {
      if (/(?:^|\.)re$/.test(on.path) && /^(?:match|fullmatch|search|sub|compile)$/.test(m)) return this.python(m, args)
      if (/^(?:urlparse|urlsplit|url_parse|urljoin|urlunparse|urlunsplit|unquote|quote)$/.test(m)) return this.builtin(m, args)
      if (on.path === "URL" && m === "canParse" && typeof a === "string") return URL.canParse(a, typeof b === "string" ? b : undefined)
      if (on.path === "URL" && m === "parse" && typeof a === "string") return URL.canParse(a) ? this.made(new URL(a), a) : null
      if (on.path === "Array" && m === "isArray" && !(a instanceof Unknown)) return Array.isArray(a)
      if (/^(?:url|Url|URL)$/.test(on.path) && m === "parse" && typeof a === "string") return this.made(new Parts(legacy(a)), a)
      return NO
    }
    if ([a, b].some((x) => x instanceof Unknown)) {
      // `value.startsWith(base)` with a base we do not know.
      return NO
    }
    if (on instanceof RegExp) {
      if (typeof a !== "string") return NO
      if (this.world.lang === "py") return this.python(m, [on, ...args])
      const re = new RegExp(on.source, on.flags.replace(/[gy]/g, ""))
      if (m === "test") return re.test(a)
      if (m === "exec") return this.groups(re.exec(a), a)
      return NO
    }
    if (on instanceof Set || on instanceof Map) {
      if (m === "has") return on.has(a as string)
      if (m === "get" && on instanceof Map) return on.has(a as string) ? on.get(a as string) : b ?? (this.world.lang === "py" ? null : undefined)
      return NO
    }
    if (on instanceof URL) return m === "toString" ? this.from([on], on.href) : NO
    if (on instanceof Parts) {
      if (m === "geturl") return this.from([on], unsplit(["scheme", "netloc", "path", "query", "fragment"].map((k) => on.f[k] ?? "")))
      if (m === "_replace" && Object.values(kw).every((x) => typeof x === "string")) return this.made(new Parts({ ...on.f, ...(kw as Record<string, string>) }), on, ...Object.values(kw))
      return NO
    }
    if (Array.isArray(on)) {
      if (m === "includes") return this.contains(on, a)
      if (m === "indexOf") return on.some((x) => x instanceof Unknown) ? NO : on.indexOf(a)
      if (a instanceof Closure && /^(?:some|every|find|filter|map|forEach)$/.test(m)) {
        const each = (x: unknown) => this.enter(a.fn, a.env, [x], {})
        if (m === "map") return on.map(each)
        if (m === "forEach") { on.forEach(each); return undefined }
        if (m === "some") return on.some((x) => this.truth(each(x)))
        if (m === "every") return on.every((x) => this.truth(each(x)))
        if (m === "find") return on.find((x) => this.truth(each(x)))
        return on.filter((x) => this.truth(each(x)))
      }
      if (m === "join" && on.every((x) => typeof x === "string")) return this.from(on, on.join(typeof a === "string" ? a : ","))
      return NO
    }
    if (typeof on !== "string") return NO
    const back = (s: string) => (this.dep(on) || this.dep(a) || this.dep(b) ? this.mark(s) : s)
    const py = this.world.lang === "py"
    switch (m) {
      case "startsWith": case "startswith": return Array.isArray(a) ? a.some((x) => typeof x === "string" && on.startsWith(x)) : typeof a === "string" ? on.startsWith(a) : NO
      case "endsWith": case "endswith": return Array.isArray(a) ? a.some((x) => typeof x === "string" && on.endsWith(x)) : typeof a === "string" ? on.endsWith(a) : NO
      case "includes": return typeof a === "string" ? on.includes(a) : NO
      case "indexOf": case "find": return typeof a === "string" ? on.indexOf(a) : NO
      case "charAt": return back(on.charAt(Number(a ?? 0)))
      case "toLowerCase": case "lower": case "casefold": return back(on.toLowerCase())
      case "toUpperCase": case "upper": return back(on.toUpperCase())
      case "trim": return back(on.trim())
      case "strip": case "lstrip": case "rstrip": {
        const cut = typeof a === "string" ? `[${a.replace(/[\\\]^-]/g, "\\$&")}]` : "\\s"
        let s = on
        if (m !== "rstrip") s = s.replace(new RegExp(`^${cut}+`), "")
        if (m !== "lstrip") s = s.replace(new RegExp(`${cut}+$`), "")
        return back(s)
      }
      case "toString": case "decode": case "encode": case "normalize": return on
      case "slice": return back(on.slice(a as number, b as number))
      case "substring": return back(on.substring(a as number, b as number))
      case "substr": return back(on.substr(a as number, b as number))
      case "concat": return typeof a === "string" ? back(on + a) : NO
      case "split": return a === undefined ? on.trim().split(/\s+/).map(back) : typeof a === "string" || a instanceof RegExp ? (py && typeof b === "number" ? limited(on, a as string, b) : on.split(a as string)).map(back) : NO
      case "replace": case "replaceAll":
        if (typeof b !== "string" || (typeof a !== "string" && !(a instanceof RegExp))) return NO
        return back(py || m === "replaceAll" ? on.replaceAll(a as string, () => b) : on.replace(a, b))
      case "match": return a instanceof RegExp ? this.groups(new RegExp(a.source, a.flags.replace(/[gy]/g, "")).exec(on), on) : typeof a === "string" ? this.groups(this.regex(a).exec(on), on) : NO
      case "search": return a instanceof RegExp ? on.search(a) : NO
      case "isalnum": return /^[\p{L}\p{N}]+$/u.test(on)
      case "isdigit": return /^\p{Nd}+$/u.test(on)
    }
    return NO
  }
  private groups(m: RegExpExecArray | null, of: string): unknown { return m ? [...m].map((x) => this.like(of, x)) : null }
  private regex(source: string, flags = ""): RegExp {
    // The few spellings that differ from JavaScript's.
    const inline = /^\(\?([aimsx]+)\)/.exec(source)
    const s = source.replace(/^\(\?[aimsx]+\)/, "").replace(/\(\?P</g, "(?<").replace(/\\A/g, "^").replace(/\\Z/g, "$(?![\\s\\S])")
    if (/\(\?P=|\(\?#|\\[Gz]/.test(s) || inline?.[1].includes("x")) throw new Undecided()
    try { return new RegExp(s, flags + (inline?.[1].replace(/[ax]/g, "") ?? "")) } catch { throw new Undecided() }
  }
  private python(m: string, args: unknown[]): unknown {
    const [p, x, y] = args
    if (typeof p !== "string" && !(p instanceof RegExp)) return NO
    // Flags are given by name; without knowing which, the result is not ours to tell.
    if (m === "compile") return x === undefined ? this.regex(p as string) : NO
    if (m === "sub") {
      if (typeof x !== "string" || typeof y !== "string" || /\\/.test(x)) return NO
      const re = typeof p === "string" ? this.regex(p) : p
      return this.from([y], y.replace(new RegExp(re.source, re.flags.replace("g", "") + "g"), () => x))
    }
    if (typeof x !== "string" || (typeof p === "string" && y !== undefined)) return NO
    const re = typeof p === "string" ? this.regex(p) : p
    return this.groups(new RegExp(m === "match" ? `^(?:${re.source})` : m === "fullmatch" ? `^(?:${re.source})$(?![\\s\\S])` : re.source, re.flags.replace(/[gy]/g, "")).exec(x), x)
  }
}

const NO = Symbol("not ours")

function limited(s: string, by: string, n: number): string[] {
  const p = s.split(by)
  return p.length > n + 1 ? [...p.slice(0, n), p.slice(n).join(by)] : p
}

/** Python's urlsplit. */
function split(url: string): Record<string, string | null> {
  // eslint-disable-next-line no-control-regex
  let s = url.replace(/^[\x00-\x20]+/, "").replace(/[\t\r\n]/g, "")
  let scheme = "", netloc = "", query = "", fragment = ""
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s)
  if (m) { scheme = m[1].toLowerCase(); s = s.slice(m[0].length) }
  if (s.startsWith("//")) {
    const end = s.slice(2).search(/[/?#]/)
    netloc = end < 0 ? s.slice(2) : s.slice(2, 2 + end)
    s = end < 0 ? "" : s.slice(2 + end)
  }
  const h = s.indexOf("#")
  if (h >= 0) { fragment = s.slice(h + 1); s = s.slice(0, h) }
  const q = s.indexOf("?")
  if (q >= 0) { query = s.slice(q + 1); s = s.slice(0, q) }
  const host = netloc.slice(netloc.lastIndexOf("@") + 1)
  const hostname = (host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0]).toLowerCase() || null
  return { scheme, netloc, path: s, query, fragment, params: "", hostname, host: hostname, href: url }
}
function unsplit(p: string[]): string {
  const [scheme, netloc, path0, ...rest] = p
  const [query, fragment] = rest.length > 2 ? rest.slice(1) : rest
  let path = path0
  if (netloc) path = `//${netloc}${path && !path.startsWith("/") ? "/" : ""}${path}`
  else if (path.startsWith("//")) path = `//${path}`
  return `${scheme ? `${scheme}:` : ""}${path}${query ? `?${query}` : ""}${fragment ? `#${fragment}` : ""}`
}
/** Python's urljoin, for a base with a host. */
function join(base: string, url: string): string {
  if (!url) return base
  const b = split(base), u = split(url)
  if (u.scheme && u.scheme !== b.scheme) return url
  if (u.netloc) return unsplit([b.scheme!, u.netloc, u.path!, u.query!, u.fragment!])
  const path = !u.path ? b.path! : u.path.startsWith("/") ? u.path : `${b.path!.replace(/[^/]*$/, "")}${u.path}`
  const out: string[] = []
  for (const s of path.split("/")) if (s === "..") { if (out.length > 1) out.pop() } else if (s !== ".") out.push(s)
  return unsplit([b.scheme!, b.netloc!, out.join("/") || "/", u.query || (u.path ? "" : b.query!), u.fragment!])
}
/** Node's url.parse, as far as host and protocol go: a relative address has neither. */
function legacy(url: string): Record<string, string | null> {
  const s = url.trim().replace(/\\/g, "/")
  const m = /^([a-z][a-z0-9+.-]*:)?(\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(s)
  if (!m) return { protocol: null, host: null, hostname: null, pathname: s, href: url }
  // Without a scheme `//host` is a path, unless asked otherwise.
  const has = !!m[1] && !!m[2]
  const host = has ? m[3].slice(m[3].lastIndexOf("@") + 1).toLowerCase() : null
  return { protocol: m[1]?.toLowerCase() ?? null, host, hostname: host?.split(":")[0] ?? null, pathname: has ? m[4] || "/" : s.replace(/[?#].*$/, ""), search: m[5] ?? null, href: url }
}
