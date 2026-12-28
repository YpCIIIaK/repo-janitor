/**
 * What the deep engines leave out, the same for every language: code that is not the project's own,
 * and applications that exist only to be tested against.
 */
const COMMON = String.raw`node_modules|site-packages|dist-packages|vendor|vendor[-_]prefixed|third[-_]?party|bower_components|(?:(?:contract|integration|functional|acceptance|unit|system|smoke|regression|browser|e2e|end[-_]to[-_]end)[-_]?)?tests?|test[-_](?:apps?|envs?|environments?|fixtures?|servers?|services?|data|helpers?|utils?|support|project)|testing(?:[-_]\w+)?|__tests__|specs?|e2e|end[-_]to[-_]end|cypress|playwright|fixtures?|__mocks__|mocks?|docs?|examples?|demos?|benchmarks?|dockerfiles`

/** The common folders plus the ones only one language uses. */
export const skipPath = (own: string, files = "(?!)"): RegExp => new RegExp(String.raw`(?:^|\/)(?:${COMMON}|${own})\/|${files}`, "i")

/**
 * Copies of WordPress kept in the repository next to a site, or inside a test environment. Its core has its own
 * maintainers and its own escaping functions, which the engine knows by name; `wp-content` stays in.
 */
export function wordpressCore(files: readonly string[]): (file: string) => boolean {
  const names = new Set(files.map((f) => f.replace(/\\/g, "/")))
  const roots = [...names].flatMap((f) => /^(|.*\/)wp-includes\/version\.php$/.exec(f)?.[1] ?? []).filter((d) => names.has(`${d}wp-admin/admin.php`) || names.has(`${d}wp-load.php`))
  if (!roots.length) return () => false
  return (file) => roots.some((d) => file.startsWith(d) && /^(?:wp-(?:admin|includes)\/|(?:wp-[\w-]+|xmlrpc|index)\.php$)/.test(file.slice(d.length)))
}
