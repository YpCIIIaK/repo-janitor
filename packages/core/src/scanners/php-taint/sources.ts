import { fixesSite, isNarrow } from "../narrow"

/** Request data by framework, beyond a request object with `get()`: controller arguments, input helpers, properties. */

/** Reading `$recv->$method()` gives request data. `typed`: a filter is applied by the framework or the field may be a number. */
export function frameworkCall(recv: string, method: string, arg: string, content: string): { weak: boolean } | null {
  // PrestaShop, TYPO3, Kohana-style static readers.
  if (/^\\?Tools$/.test(recv) && method === "getvalue" || /(?:^|\\)GeneralUtility$/.test(recv) && /^_(?:gp|get|post)$/.test(method)) return { weak: false }
  // Joomla: Factory::getApplication()->getInput()->get('a', '', 'RAW').
  if (/getInput\(\)(?:->(?:get|post|request|cookie|json))?$/.test(recv) && /^(?:get|getstring|getraw|getvar|gethtml|getarray|getpath)$/.test(method)) return { weak: false }
  // Laminas: $this->params()->fromQuery('a'); Zend 1: $this->_getParam('a').
  if (/->params\(\)$/.test(recv) && /^from(?:query|post|route|header|files)$/.test(method)) return { weak: false }
  if (recv === "$this" && /^_getparam$|^_getallparams$/.test(method)) return { weak: false }
  // Nette presenters, Yii's getRequest(), CodeIgniter's URI class.
  if (recv === "$this" && method === "getparameter" && /\bextends\s+[\w\\]*Presenter\b/.test(content)) return { weak: false }
  if (/^\$this->uri$/.test(recv) && /^(?:segment|rsegment|uri_string)$/.test(method)) return { weak: true }
  if (/(?:^\$|->|^)(?:request|req)$|[rR]equest\(\)$/.test(recv) && /^(?:getqueryparam|getbodyparam|getbodyparams|getdata|getpayload|toarray|validated|safe|get_post|post_get|getpostget|getgetpost|getparameter|getparams|postvar|getvar|input|getargument|getarguments|getparsedbodyparam|getqueryparamsparam)$/.test(method)) return { weak: false }
  if (/^\$this->input$/.test(recv) && /^(?:get_post|post_get|input_stream|request_headers|get_request_header)$/.test(method)) return { weak: false }
  // Drupal's form state, Symfony's form fields.
  if (/^\$form_?state$/i.test(recv) && /^(?:getvalue|getvalues|getuserinput)$/.test(method)) return { weak: false }
  if (method === "getdata" && /^\$\w*[fF]orm(?:->get\(\))?$/.test(recv) && /handleRequest\s*\(/.test(content)) return { weak: true }
  // Fat-Free: $f3->get('GET.a').
  if (method === "get" && /^(?:GET|POST|REQUEST|PARAMS|COOKIE)(?:\.|$)/.test(arg)) return { weak: false }
  return null
}

/** `$this->request->data['a']` (CakePHP 2), `->post['a']` (OpenCart), `Flight::request()->query['a']`. */
export function requestProperty(recv: string, prop: string): boolean {
  return /^(?:data|query|get|post|cookie|params)$/i.test(prop) && /^\$this->request$|^Flight::request\(\)$/.test(recv)
}

/** Properties of Laravel's request object that are not form fields. */
export const REQUEST_OWN = /^(?:user|session|route|method|ip|server|query|request|attributes|cookies|headers|files|id)$/i

/**
 * Public controller methods whose arguments the router fills from the URL. Returns true when the parts are whole
 * query values, false when each is one URL segment, null when the method is not one.
 */
export function controllerArgs(name: string, visibility: string, content: string): boolean | null {
  if (/^_/.test(name) || (visibility && visibility !== "public")) return null
  const base = /\bclass\s+\w+\s+extends\s+\\?([\w\\]+)/.exec(content)?.[1]?.split("\\").pop() ?? ""
  if (/Presenter$/.test(base)) return /^(?:action|render|handle)[A-Z]/.test(name) ? true : null
  if (/^(?:CI_Controller|MY_Controller|Admin_Controller|Public_Controller|Frontend_Controller|REST_Controller)$/.test(base)) return false
  if (/^(?:BaseController|ResourceController)$/.test(base) && /namespace\s+App\\Controllers|CodeIgniter/.test(content)) return false
  if (base === "AppController" && !/^(?:initialize|before\w*|after\w*|isAuthorized)$/.test(name)) return false
  return null
}

/** Moodle's required_param()/optional_param(): the type decides whether text comes through. */
export const MOODLE_TEXT = /\bPARAM_(?:RAW|RAW_TRIMMED|TEXT|NOTAGS|URL|LOCALURL|CLEANHTML|CLEAN|TAG)\b/

/** Laravel rules that leave no free text. */
/** What a Laravel rule leaves of a value: one of a kind, or text of a narrow pattern (`regex:/^\d+\.\d+$/`). */
export function ruleHolds(rules: string): boolean {
  if (TYPED_RULE.test(rules.replace(/(?:^|\|)(?:array|file|image|mimes(?::[^|]*)?)(?=\||$)/g, "|"))) return true
  const m = /(?:^|\|)regex:(.)(.+)\1[a-zA-Z]*(?=\||$)/.exec(rules)
  return !!m && isNarrow(m[2]!)
}
/** `regex:#^https://api\.ours\.com/#`: whatever follows, the address is on that site. */
export function ruleFixesSite(rules: string): boolean {
  const m = /(?:^|\|)regex:(.)(.+)\1[a-ln-zA-Z]*(?=\||$)/.exec(rules)
  return !!m && fixesSite(m[2]!)
}
export const TYPED_RULE = /(?:^|\|)(?:integer|int|numeric|boolean|bool|date|date_format|uuid|ulid|ip|digits|alpha|alpha_num|alpha_dash|accepted|in|exists|enum|decimal|file|image|mimes|array)(?::|\||$)/

/** Asked at every `$this->x` of a file: the answer about the file is kept for as long as it is the same one. */
let livewire = { content: "", yes: false }
export function livewireProperty(name: string, content: string): boolean {
  if (!name) return false
  if (livewire.content !== content) livewire = { content, yes: /\bLivewire\\/.test(content) && /\bextends\s+\\?[\w\\]*Component\b/.test(content) }
  if (!livewire.yes) return false
  const at = new RegExp(`^([^\\n]*)\\bpublic\\s+(?:\\??string\\s+)?\\$${name}\\b`, "m").exec(content)
  return !!at && !/Locked/.test(content.slice(Math.max(0, at.index - 80), at.index + at[0].length).split(/;|\{/).pop() ?? "")
}
