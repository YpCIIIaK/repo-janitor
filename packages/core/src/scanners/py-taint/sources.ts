import { mentions } from "../memo"
/**
 * Where a function's own parameters come from the outside: URL tables, event decorators, UI callbacks and
 * controller methods. A request object is one way to receive data; in most Python frameworks it is not the only one.
 */

/** A parameter filled by a framework. `segment`: one part of a URL path. `weak`: a chat, a UI field or a raw socket, not a web request. */
export interface FrameworkSource { src: string; segment?: boolean; weak?: boolean; path?: boolean }

const SKIP_NAME = /^(?:self|cls|request|req|_|info|root|ctx|context|sid|environ|session|db|user|current_user|bot|client|state|progress|n_clicks\w*|n_intervals\w*)$/
/** Database keys: looked up, and usually numeric. */
const ID_NAME = /(?:^|_)(?:id|pk)$/

export interface Param { name: string; kind: string; index: number; names: string[] }

/** The URL table of the project: view name → what each parameter may hold. */
export class UrlTable {
  private views: Map<string, Map<string, string>> | undefined
  constructor(private contents: () => Iterable<string>) {}

  /** The converter of a view's parameter (`str`, `path`, `slug`…), or undefined when no URL names it. */
  converter(view: string, param: string): string | undefined {
    this.views ??= this.read()
    return this.views.get(view)?.get(param)
  }

  private read(): Map<string, Map<string, string>> {
    const out = new Map<string, Map<string, string>>()
    const put = (view: string, pattern: string) => {
      const name = view.replace(/\.as_view$/, "").split(".").pop() ?? ""
      if (!name) return
      const m = out.get(name) ?? new Map<string, string>()
      for (const x of pattern.matchAll(/<(?:(\w+)(?:\([^)]*\))?:)?(\w+)>/g)) m.set(x[2]!, x[1] ?? "str")
      // (?P<name>[^/]+) is one segment, .* and .+ are a path, \d+ and \w+ carry nothing dangerous.
      for (const x of pattern.matchAll(/\(\?P<(\w+)>((?:[^()\\]|\\.)*)\)/g)) m.set(x[1]!, /\.[*+]/.test(x[2]!) ? "path" : /^(?:\\[dw]|\[[\w\\-]+\])(?:[+*?]|\{[\d,]+\})*$/.test(x[2]!) ? "slug" : "str")
      if (m.size) out.set(name, m)
    }
    for (const text of this.contents()) {
      if (/\b(?:path|re_path|url)\s*\(/.test(text)) for (const x of text.matchAll(/\b(?:path|re_path|url)\s*\(\s*r?(["'])((?:(?!\1)[^\\\n]|\\.)*)\1\s*,\s*([\w.]+)/g)) put(x[3]!, x[2]!)
      if (text.includes("add_url_rule")) for (const x of text.matchAll(/add_url_rule\s*\(\s*(["'])([^"'\n]*)\1[^)]*?view_func\s*=\s*([\w.]+)/g)) put(x[3]!, x[2]!)
      if (text.includes("add_resource")) for (const x of text.matchAll(/add_resource\s*\(\s*(\w+)\s*,([^)]*)/g)) put(x[1]!, x[2]!)
    }
    return out
  }
}

/** `@app.command()` of these is typed at a terminal, by whoever runs the program. */
const TERMINAL = /^\s*(?:import|from)\s+(?:typer|click|cyclopts|rich_click)\b/m
const EVENT = /^(?:\w*(?:sio|socketio|socket_io)\w*\.(?:on|event)|\w+\.on_message)$/i

/** `@sio.on(...)`, `@frappe.whitelist()`, `@app.callback(...)`: a function the framework calls with outside data. */
export function isFramed(decorators: string[], content: string): boolean {
  return decorators.some((d) => EVENT.test(d) || /(?:^|\.)(?:whitelist|call_tool)$/.test(d) || (/(?:^|\.)callback$/.test(d) && /\bdash\b/.test(content)) ||
    (/(?:^|\.)(?:field|mutation|subscription)$/.test(d) && /\bstrawberry\b/.test(content)) || (/(?:^|\.)command$/.test(d) && /\bdiscord\b/.test(content) && !TERMINAL.test(content)))
}

export function frameworkParam(fn: string, p: Param, decorators: string[], content: string, cls: string | undefined, bases: string, urls: UrlTable): FrameworkSource | undefined {
  const has = (re: RegExp) => decorators.some((d) => re.test(d))
  const { name, kind, index, names } = p
  if (name === "event" && index === 0 && names.length >= 2 && /handler$/i.test(fn)) return undefined
  if (kind === "kwargs") {
    if (has(/(?:^|\.)route$/) && /\b(?:odoo|openerp)\b/.test(content)) return { src: `request parameter **${name}` }
    if (has(/(?:^|\.)expose$/) && /\bcherrypy\b/.test(content)) return { src: `request parameter **${name}` }
    return undefined
  }
  if (SKIP_NAME.test(name)) return undefined
  // Controllers called with the query and form fields by name.
  if (has(/(?:^|\.)route$/) && /\b(?:odoo|openerp)\b/.test(content) || has(/(?:^|\.)expose$/) && /\bcherrypy\b/.test(content) || has(/^frappe\.whitelist$|^whitelist$/) && /\bfrappe\b/.test(content))
    return ID_NAME.test(name) ? undefined : { src: `request parameter ${name}` }
  // Django REST framework: the key of a detail route is whatever stands in the URL, up to the next slash.
  if (cls && /ViewSet\b/.test(bases) && /^(?:pk|\w+_pk)$/.test(name) && has(/(?:^|\.)action$/)) return { src: `url parameter ${name}`, segment: true, weak: true }
  if (has(EVENT)) return { src: `socket message ${name}` }
  if (has(/(?:^|\.)(?:field|mutation|subscription)$/) && /\bstrawberry\b/.test(content)) return { src: `graphql arg ${name}` }
  if (has(/(?:^|\.)callback$/) && /\bdash\b/.test(content)) return { src: `app input ${name}`, weak: true }
  if (has(/(?:^|\.)command$/) && /\bdiscord\b/.test(content) && !TERMINAL.test(content) && index > 0) return { src: `chat command ${name}`, weak: true }
  // Falcon: on_get(self, req, resp, name) gets the rest from the URL.
  if (/^on_(?:get|post|put|patch|delete|head)(?:_\w+)?$/.test(fn) && /\bfalcon\b/.test(content) && index > 2 && !ID_NAME.test(name)) return { src: `url parameter ${name}`, segment: true }
  // gr.Interface(fn=f), button.click(f): Gradio calls f with what the visitor typed.
  if (!cls && mentions(content, /\bgradio\b/) && fn.length > 1 && new RegExp(`(?:\\bfn\\s*=\\s*|\\.(?:click|submit|change|upload|select|input|blur|release)\\(\\s*|(?:Chat)?Interface\\(\\s*)${fn}\\b`).test(content)) return { src: `app input ${name}`, weak: true, path: true }
  // Django and Flask name the view in a table of URLs.
  if (!decorators.some((d) => /(?:^|\.)route$/.test(d)) && (cls === undefined || /^(?:get|post|put|patch|delete|head|options|dispatch)$/.test(fn))) {
    const conv = urls.converter(cls ?? fn, name)
    if (conv && !/^(?:int|float|uuid|slug)$/.test(conv) && !ID_NAME.test(name) && (cls === undefined ? names[0] === "request" || /\bflask\b/i.test(content) : /View|ViewSet|Resource/.test(bases))) return { src: `url parameter ${name}`, segment: conv !== "path" }
  }
  return undefined
}

/** `form.x.data`, `form.cleaned_data`, `st.query_params`, `update.message.text`: members that hold outside data without a request in sight. */
export function memberSource(recv: string, attr: string, content: string, bases: string): FrameworkSource | undefined {
  if (attr === "data" && /(?:^|\.)\w*form\.\w+$/i.test(recv) && /\b(?:flask_wtf|wtforms|FlaskForm)\b/.test(content)) return { src: `${recv}.data` }
  if ((attr === "cleaned_data" || attr === "validated_data") && /\b(?:django|rest_framework)\b/.test(content) && /(?:^|_|\.)(?:form|serializer|ser|s|self)$/i.test(recv) && (recv !== "self" || /Form\b/.test(bases))) return { src: `${recv}.${attr}` }
  if (recv === "self" && attr === "kwargs" && /View\b|ViewSet\b|Mixin\b/.test(bases)) return { src: "self.kwargs", segment: true }
  // yarl: request.rel_url.query, request.url.query.
  if (attr === "query" && /^request\.(?:rel_)?url$/.test(recv) && /\baiohttp\b/.test(content)) return { src: `${recv}.query` }
  if (attr === "form_dict" && /^(?:frappe|frappe\.local)$/.test(recv)) return { src: `${recv}.form_dict` }
  if (attr === "query_params" && recv === "st" && /\bstreamlit\b/.test(content)) return { src: "st.query_params" }
  if (attr === "text" && /(?:^|\.)(?:message|msg|effective_message)$/.test(recv) && /\b(?:telegram|telebot|aiogram|pyrogram|telethon)\b/.test(content)) return { src: `chat ${recv}.text`, weak: true }
  if (attr === "content" && /(?:^|\.)message$/.test(recv) && /^\s*(?:import|from)\s+discord\b/m.test(content)) return { src: `chat ${recv}.content`, weak: true }
  if (attr === "args" && recv === "context" && /\btelegram\.ext\b/.test(content)) return { src: "chat context.args", weak: true }
  return undefined
}

/** `st.text_input()`, `await ws.receive_text()`, `conn.recv(1024)`, `req.get_param('x')`. */
export function callSource(recv: string, method: string, content: string): FrameworkSource | undefined {
  if (/^(?:text_input|text_area|chat_input)$/.test(method) && /^(?:st|streamlit|st\.sidebar|\w*col\w*|sidebar|form|container|tab\w*)$/.test(recv) && /\bstreamlit\b/.test(content)) return { src: `app input ${recv}.${method}()`, weak: true, path: true }
  if (/^(?:receive_text|receive_json|receive_bytes|iter_text|iter_json|iter_bytes)$/.test(method) && /\b(?:fastapi|starlette|aiohttp)\b/i.test(content)) return { src: `${recv}.${method}()` }
  if (method === "recv" && /^(?:from|import)\s+websockets\b/m.test(content)) return /websockets\.serve|\bserve\(/.test(content) ? { src: `${recv}.recv()` } : undefined
  // Only a listening socket: what a client reads back comes from the server it chose.
  if (/^(?:recv|recvfrom)$/.test(method) && /\bimport\s+socket\b|\bfrom\s+socket\s+import\b/.test(content) && /\.accept\s*\(|\.bind\s*\(/.test(content)) return { src: `socket ${recv}.${method}()`, weak: true }
  if (/^(?:get_param|get_param_as_list|get_media)$/.test(method) && /^(?:req|request)$/.test(recv) && /\bfalcon\b/.test(content)) return { src: `${recv}.${method}()` }
  if (/^web$/.test(recv) && /^(?:input|data|cookies)$/.test(method) && /^\s*import\s+(?:[\w, ]+,\s*)?web\b/m.test(content)) return { src: `web.${method}()` }
  if (method === "get_json_body" && recv === "self") return { src: "self.get_json_body()" }
  if (method === "FieldStorage" && /\bcgi\b/.test(content)) return { src: "cgi.FieldStorage()" }
  return undefined
}

/** Form and serializer fields that hold a number, a date or one of fixed choices. */
export function typedFields(contents: Iterable<string>): Set<string> {
  const typed = new Set<string>(), text = new Set<string>()
  for (const c of contents) {
    if (!/\b(?:forms|serializers)\b/.test(c)) continue
    for (const m of c.matchAll(/^\s+(\w+)\s*=\s*(?:\w+\.)?(\w+)Field\s*\(/gm))
      (/^(?:Integer|Float|Decimal|Boolean|NullBoolean|Date|Time|DateTime|Duration|UUID|Choice|TypedChoice|MultipleChoice|ModelChoice|ModelMultipleChoice|PrimaryKeyRelated|Slug|GenericIPAddress|IPAddress|File|Image)$/.test(m[2]!) ? typed : text).add(m[1]!)
  }
  for (const t of text) typed.delete(t)
  return typed
}
