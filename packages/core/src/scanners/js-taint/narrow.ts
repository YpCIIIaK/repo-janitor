/** What a JavaScript condition proves, and which fields a schema leaves without free text. */
import type { Node } from "../../ast"
import { both, either, isNarrow, isNegated, KNOWN_LIST, not, NOTHING, pin, type Pins } from "../narrow"


/** The pattern of `const SAFE = /^\w+$/`, when this file holds it. */
export function constPattern(name: string, content: string): string | undefined {
  const m = new RegExp(`\\b${name.replace(/\W/g, "\\$&")}\\s*(?::\\s*RegExp\\s*)?=\\s*/((?:[^/\\\\\\n[]|\\\\.|\\[(?:[^\\]\\\\\\n]|\\\\.)*\\])+)/([a-z]*)`).exec(content)
  return m ? m[1] + (m[2].includes("m") ? "m" : "") : undefined
}

const LITERAL = /^(?:StringLiteral|NumericLiteral)$/
const strip = (n: Node | undefined): Node | undefined => {
  while (n && /^(?:ParenthesizedExpression|TSAsExpression|TSNonNullExpression|AwaitExpression)$/.test(String(n.type))) n = (n.expression ?? n.argument) as Node
  return n
}

export function pinsOf(test: Node | undefined, text: (n: Node | undefined) => string, content: string): Pins {
  const n = strip(test)
  if (!n) return NOTHING
  /** The tested expression; `new URL(x).hostname` is the site of x, `x.toLowerCase()` still x. */
  const subject = (e: Node | undefined): string[] => {
    e = strip(e)
    if (!e) return []
    if (e.type === "CallExpression") {
      const c = e.callee as Node, args = (e.arguments as Node[]) ?? []
      if (c?.type === "MemberExpression" && !args.length && /^(?:toLowerCase|toUpperCase|trim|toString)$/.test(text(c.property as Node))) return subject(c.object as Node)
      if (/^String$/.test(text(c)) && args.length === 1) return subject(args[0])
      return []
    }
    if (e.type === "MemberExpression") {
      const o = strip(e.object as Node)
      if (o?.type === "NewExpression" && text(o.callee as Node) === "URL" && /^(?:hostname|host|origin)$/.test(text(e.property as Node)))
        return subject((o.arguments as Node[])?.[0]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`)
    }
    return e.type === "Identifier" || e.type === "MemberExpression" || e.type === "OptionalMemberExpression" ? pin(text(e)) : []
  }
  const known = (e: Node | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (LITERAL.test(String(e.type))) return e.value !== ""
    if (e.type === "TemplateLiteral") return !(e.expressions as Node[])?.length
    return /^[A-Z]\w*\.[A-Z]\w*$|^[A-Z][A-Z0-9_]+$/.test(text(e))
  }
  const list = (e: Node | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (e.type === "ArrayExpression") return ((e.elements as Node[]) ?? []).every((x) => known(x))
    if (e.type === "NewExpression" && text(e.callee as Node) === "Set") return list((e.arguments as Node[])?.[0])
    if (e.type === "CallExpression" && /^(?:Object\.(?:keys|values)|fs\.readdirSync|readdirSync)$/.test(text(e.callee as Node))) return true
    return KNOWN_LIST.test(text(e))
  }

  if (n.type === "UnaryExpression" && n.operator === "!") return not(pinsOf(n.argument as Node, text, content))
  if (n.type === "LogicalExpression" && n.operator !== "??") {
    const l = pinsOf(n.left as Node, text, content), r = pinsOf(n.right as Node, text, content)
    return n.operator === "&&" ? both(l, r) : either(l, r)
  }
  if (n.type === "BinaryExpression") {
    const op = String(n.operator), l = n.left as Node, r = n.right as Node
    if (/^[!=]==?$/.test(op)) {
      const lt = strip(l)
      // typeof x === 'number'
      if (lt?.type === "UnaryExpression" && lt.operator === "typeof") {
        const yes = /^(?:number|boolean|bigint)$/.test(String((r as Node)?.value ?? "")) ? subject(lt.argument as Node) : []
        return op[0] === "!" ? { yes: [], no: yes } : { yes, no: [] }
      }
      // BASE.indexOf(x) !== -1
      if (strip(r)?.type === "UnaryExpression" && lt?.type === "CallExpression" && /\.indexOf$/.test(text(lt.callee as Node)) && list((lt.callee as Node).object as Node)) {
        const names = subject((lt.arguments as Node[])?.[0])
        return op[0] === "!" ? { yes: names, no: [] } : { yes: [], no: names }
      }
      const names = known(r) ? subject(l) : known(l) ? subject(r) : []
      return op[0] === "!" ? { yes: [], no: names } : { yes: names, no: [] }
    }
    if (op === "in" && list(r)) return { yes: subject(l), no: [] }
    return NOTHING
  }
  if (n.type !== "CallExpression" && n.type !== "OptionalCallExpression") return NOTHING
  const callee = strip(n.callee as Node), args = (n.arguments as Node[]) ?? [], ct = text(callee)
  const member = callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression"
  const method = member ? text(callee!.property as Node) : ct
  const on = member ? strip(callee!.object as Node) : undefined
  if (/^(?:includes|has)$/.test(method) && args.length === 1 && list(on)) return { yes: subject(args[0]), no: [] }
  if (ct === "Object.hasOwn" && args.length === 2 && list(args[0])) return { yes: subject(args[1]), no: [] }
  if (method === "hasOwnProperty" && args.length === 1 && list(on)) return { yes: subject(args[0]), no: [] }
  if (method === "test" && args.length === 1 || method === "match" && args.length === 1 && member) {
    const re = method === "test" ? on : strip(args[0])
    const pattern = re?.type === "RegExpLiteral" ? String(re.pattern) + (/m/.test(String(re.flags ?? "")) ? "m" : "")
      : re?.type === "Identifier" ? constPattern(String(re.name), content) ?? "" : ""
    const names = subject(method === "test" ? args[0] : on)
    return isNarrow(pattern) ? { yes: names, no: [] } : isNegated(pattern) ? { yes: [], no: names } : NOTHING
  }
  if (/^validator\.is(?:Alphanumeric|Alpha|Int|Numeric|UUID|Hexadecimal|MongoId|IP|Decimal|Float|Boolean|Port|Slug)$/.test(ct) || /^(?:isUUID|isUuid|uuidValidate|isValidUUID|validateUuid|(?:mongoose\.)?(?:Types\.)?ObjectId\.isValid|(?:mongoose\.)?isValidObjectId|Number\.isInteger|Number\.isFinite|net\.isIP|isIP)$/.test(ct)
    || ct === "validate" && /\bvalidate\b[^;\n]*from\s+['"]uuid['"]/.test(content)) return { yes: subject(args[0]), no: [] }
  if (/^(?:Number\.)?isNaN$/.test(ct) && ct === "isNaN") return { yes: [], no: subject(args[0]) }
  return NOTHING
}

/** The fields of `z.object({ … })` that hold no free text: numbers, enums, ids. */
export function schemaFields(source: string): Set<string> {
  const out = new Set<string>()
  const open = /\b(?:z|zod|yup|Joi|v|t)\s*\.\s*(?:strict)?[oO]bject\s*\(\s*\{/.exec(source)
  if (!open) return out
  let depth = 0, start = open.index + open[0].length
  const end = Math.min(source.length, start + 8000)
  for (let i = start; i < end; i++) {
    const c = source[i]
    if (c === "'" || c === '"' || c === "`") { const q = source.indexOf(c, i + 1); if (q < 0) return out; i = q; continue }
    if (/[([{]/.test(c)) depth++
    const last = depth === 0 && c === "}"
    if (depth === 0 && (c === "," || last)) {
      const m = /^\s*(?:\/\/[^\n]*\s*)*['"]?(\w+)['"]?\s*:\s*([\s\S]+)$/.exec(source.slice(start, i))
      if (m && /^\s*(?:z|zod|yup|v|t|Joi)\s*\.\s*(?:coerce\s*\.\s*)?(?:number|int|bigint|boolean|bool|date|enum|nativeEnum|literal|picklist|uuid|cuid2?|ulid|nanoid|iso)\b|\.\s*(?:uuid|cuid2?|ulid|nanoid|datetime|ip)\s*\(/.test(m[2]) && !/\.\s*(?:catchall|or|transform)\s*\(|\bunion\s*\(/.test(m[2])) out.add(m[1])
      start = i + 1
    }
    if (last) break
    if (/[)\]}]/.test(c)) depth--
  }
  return out
}
