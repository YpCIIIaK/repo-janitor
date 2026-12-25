import { describe, it, expect } from "vitest"
import { guardedNearby } from "../../src/scanners/php-taint/index"
import { DB_RECEIVER } from "../../src/scanners/php-taint/model"

describe("php-taint — precision levers (deep-PHP review 2026-11-17)", () => {
  it("an allowlist lookup on the same key bounds the value; isset() on the superglobal does not", () => {
    const allow = `} elseif (!isset($formats[$_POST['format']])) {\n echo 'bad';\n} else {\n echo $_POST['format'];\n`
    expect(guardedNearby(allow, 4, "$_POST['format']", "xss")).toBe(true)
    const presence = `if (isset($_POST['username'])) {\n $usr = $_POST['username'];\n $mysqli->query($sql);\n`
    expect(guardedNearby(presence, 3, "$_POST['username']", "sql")).toBe(false)
  })
  it("a redirect checked against the site's own host is not open", () => {
    const same = `$referer = request()->headers->get('referer');\nif (parse_url($referer, PHP_URL_HOST) === request()->getHost()) {\n return redirect($referer);\n`
    expect(guardedNearby(same, 3, "request()->headers->get('referer')", "redirect")).toBe(true)
  })
  it("DB receivers are judged by whole words, not substrings", () => {
    expect(DB_RECEIVER.test("$this->db")).toBe(true)
    expect(DB_RECEIVER.test("$entityManager")).toBe(true)
    expect(DB_RECEIVER.test("$mysqli")).toBe(true)
    expect(DB_RECEIVER.test("$this->measurementFamilyRepository")).toBe(false)
    expect(DB_RECEIVER.test("$this->emailRepository")).toBe(false)
  })
})

describe("php-taint — numbers by declaration", () => {
  const run = async (src: string) => (await (await import("../../src/scanners/php-taint")).phpTaintScanner.run((await import("../helpers")).makeContext({ files: { "a.php": src } }))).map((i) => `${i.rule}@${i.location}`)

  it("an int-typed parameter is a number inside the function", async () => {
    const src = `<?php\nfunction del(int $id, string $name) {\n  global $db;\n  $db->query("DELETE FROM t WHERE id = " . $id);\n  $db->query("DELETE FROM t WHERE name = '" . $name . "'");\n}\ndel($_GET['id'], $_GET['name']);\n`
    const out = await run(src)
    expect(out.filter((r) => r.startsWith("php-taint-sqli"))).toHaveLength(1)
  })

  it("sprintf: %d and %2$u print numbers, %s keeps text", async () => {
    const src = `<?php\n$q = sprintf('SELECT * FROM t WHERE id = %d AND u = %2$u', $_GET['id'], $_GET['u']);\nmysqli_query($c, $q);\n$r = sprintf("SELECT * FROM t WHERE n = '%s' AND id = %d", $_GET['n'], $_GET['id']);\nmysqli_query($c, $r);\n`
    expect(await run(src)).toEqual(["php-taint-sqli@a.php:5"])
  })
})

describe("php-taint — checks that hold (120 unseen apps, 2026-12)", () => {
  const run = async (src: string) => (await (await import("../../src/scanners/php-taint")).phpTaintScanner.run((await import("../helpers")).makeContext({ files: { "a.php": `<?php\n${src}` } }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace("php-taint-", "")}@${i.location!.split(":")[1]}`)

  // Out of reach of the text check that looks a few lines up.
  const far = "\n".repeat(12)

  it("an allowlist check on $_GET itself holds for the next read, on that branch only", async () => {
    expect(await run(`$a = in_array($_GET['a'], ['x', 'y']) ? $_GET['a'] : 'x';\necho $a;`)).toEqual([])
    expect(await run(`$a = 'x';\nif (in_array($_GET['a'] ?? '', $ok, true)) $a = $_GET['a'];\necho $a;`)).toEqual([])
    expect(await run(`if (in_array($_GET['a'], $ok)) { $b = 1; }${far}echo $_GET['a'];`)).toEqual(["xss@14"])
    expect(await run(`if (in_array($_GET['a'], $ok)) {${far}echo $_GET['b']; }`)).toEqual(["xss@14"])
  })

  it("follows continue, break and helpers that end the script", async () => {
    expect(await run(`foreach ($_POST['u'] as $u) {\n  if (!in_array($u, $ok, true)) { $bad = 1; continue; }\n  echo $u;\n}`)).toEqual([])
    expect(await run(`function fail($m) { http_response_code(400); exit; }\n$v = $_GET['v'];\nif (!in_array($v, $ok, true)) { fail('no'); }\necho $v;`)).toEqual([])
    expect(await run(`function warn($m) { if ($m) { return; } exit; }\n$v = $_GET['v'];\nif (!in_array($v, $ok, true)) { warn('no'); }${far}echo $v;`)).toEqual(["xss@16"])
  })

  it("keeps what a loop or switch arm assigned before it left", async () => {
    expect(await run(`$y = '';\nforeach ($_GET['a'] as $x) { if (strlen($x) > 3) { $y = $x; break; } }\necho $y;`)).toEqual(["xss@4"])
    expect(await run(`switch ($_GET['m']) { case 'a': $z = $_GET['z']; break; default: $z = 'b'; }\necho $z;`)).toEqual(["xss@3"])
    expect(await run(`foreach ($_GET['a'] as $x) { switch ($x) { case 'q': $z = $_GET['z']; continue 2; } }\necho $z;`)).toEqual(["xss@3"])
  })

  it("escaped between quotes stays escaped when the piece is glued in later", async () => {
    expect(await run(`$q = mysqli_real_escape_string($m, $_GET['q']);\n$w = "1 = 1";\n$w .= " AND a LIKE '%$q%'";\nmysqli_query($m, "SELECT 1 FROM t WHERE $w");`)).toEqual([])
    expect(await run(`function like($v) { return "OR x LIKE '%$v%'"; }\nmysqli_query($m, "SELECT 1 FROM t WHERE 1 " . like(mysqli_real_escape_string($m, $_GET['q'])));`)).toEqual([])
    expect(await run(`function like($v) { return "OR x = $v"; }\nmysqli_query($m, "SELECT 1 FROM t WHERE 1 " . like(mysqli_real_escape_string($m, $_GET['q'])));`)).toEqual(["sqli@3"])
    expect(await run(`function like($v) { return "OR x LIKE '%$v%'"; }\nmysqli_query($m, "SELECT 1 FROM t WHERE 1 " . like($_GET['q']));`)).toEqual(["sqli@3"])
  })

  it("a date written back the way it came, and a key of a lookup function", async () => {
    expect(await run(`$v = $_GET['d'];\n$d = DateTime::createFromFormat('!Y-m-d', $v);\necho ($d && $d->format('Y-m-d') === $v) ? $v : '';`)).toEqual([])
    expect(await run(`function types() { return ['a' => 1]; }\n$t = $_GET['t'];\nif (!isset(types()[$t])) { return; }\necho $t;`)).toEqual([])
  })

  it("the host taken out of an address and pinned pins the address", async () => {
    const src = (host: string) => `$u = $_GET['u'];\n$p = parse_url($u);\nif (strtolower($p['host'] ?? '') !== ${host}) { return; }\nheader('Location: ' . $u);`
    expect(await run(src(`'example.com'`))).toEqual([])
    expect(await run(`$u = $_GET['u'];\n$p = parse_url($u);\nif ($p['scheme'] !== 'https') { return; }\nheader('Location: ' . $u);`)).toEqual(["open-redirect@5"])
  })

  it("a library's static method is not a project method of the same name; a timing decoy is not an ignored check", async () => {
    expect(await run(`class ConsoleOut { public function log($m) { echo $m; } }\nYii::log($_GET['a']);`)).toEqual([])
    expect(await run(`wp_check_password($p, self::absent_hash());`)).toEqual([])
    expect(await run(`wp_check_password($p, $user->user_pass);`)).toEqual(["ignored-check@2"])
  })

  it("a key of a known set names a file of ours; the same check leaves a doubt on a page", async () => {
    const use = (check: string) => `$l = $_GET['l'];\nif (${check}) {${far}require LANG_DIR . '/lang_' . strtolower($l) . '.php'; }`
    expect(await run(use(`Language::isASupportedLanguage($l)`))).toEqual([])
    expect(await run(use(`Language::isLoaded($l)`))).toEqual(["file-inclusion@15"])
    expect(await run(`$l = $_GET['l'];\nif (Language::isLoaded($l)) {${far}echo $l; }`)).toEqual(["xss@15"])
  })

  it("a route array is no address, one's own action no foreign code", async () => {
    expect(await run(`class A extends CController { function x() { $this->redirect([$_POST['next']]); } }`)).toEqual([])
    expect(await run(`class A extends CController { function x() { $this->redirect($_POST['next']); } }`)).toEqual(["open-redirect@2"])
    expect(await run(`class A { function x() { $m = $_GET['m'];\nif (method_exists($this, $m)) { $this->$m(); } } }`)).toEqual([])
    expect(await run(`class A { function x($o) { $m = $_GET['m'];\n$o->$m(); } }`)).toEqual(["code-injection@3"])
  })

  it("wp_update_user: a new display name is no takeover, a chosen ID with a password is", async () => {
    expect(await run(`wp_update_user(['ID' => $own, 'display_name' => $_POST['n']]);`)).toEqual([])
    expect(await run(`wp_update_user(['ID' => $_POST['id'], 'user_pass' => $_POST['p']]);`)).toContain("account-takeover@2")
  })

  it("a plugin upgrading itself on init is not a missing permission check", async () => {
    const plug = (name: string) => `add_action('init', 'start');\nfunction start() { ${name}(); }\nfunction ${name}() { global $wpdb; $wpdb->query("UPDATE x SET y = 1"); wp_delete_post($_GET['id']); }`
    expect((await run(plug("maybe_upgrade"))).filter((r) => r.startsWith("missing-authz"))).toEqual([])
    expect((await run(plug("remove_items"))).filter((r) => r.startsWith("missing-authz"))).not.toEqual([])
  })

  it("skips a framework copied into the app", async () => {
    const { phpTaintScanner } = await import("../../src/scanners/php-taint")
    const { makeContext } = await import("../helpers")
    const bad = "<?php echo $_GET['a'];\n"
    const at = async (files: Record<string, string>) => (await phpTaintScanner.run(makeContext({ files }))).map((i) => i.location)
    expect(await at({ "system/core/CodeIgniter.php": "<?php\n", "system/libraries/Upload.php": bad, "application/views/a.php": bad })).toEqual(["application/views/a.php:1"])
    expect(await at({ "system/lib/Upload.php": bad })).toEqual(["system/lib/Upload.php:1"])
  })

  it("sprintf: the site comes first, what follows cannot change it", async () => {
    expect(await run(`$u = sprintf('%s/faq/%s.html', $this->config->getUrl(), $_GET['a']);\nheader('Location: ' . $u);`)).toEqual([])
    expect(await run(`$u = sprintf('%s/faq/%s.html', $_GET['h'], $id);\nheader('Location: ' . $u);`)).toEqual(["open-redirect@3"])
    expect(await run(`$u = sprintf('%s%s', $scheme, $_GET['h']);\nheader('Location: ' . $u);`)).toEqual(["open-redirect@3"])
  })

  it("a spread array keeps its keys", async () => {
    const { phpTaintScanner } = await import("../../src/scanners/php-taint")
    const { makeContext } = await import("../helpers")
    const page = `<?php\nclass A extends AbstractController {\n  function head($request) { return ['url' => $request->query->get('u'), 'css' => $this->css()]; }\n  function css() { return 'x'; }\n  function page($request) { return $this->render('i.twig', [...$this->head($request), 'k' => 1]); }\n}\n`
    const at = async (tpl: string) => (await phpTaintScanner.run(makeContext({ files: { "src/a.php": page, "templates/i.twig": tpl } }))).length
    expect(await at("{{ css | raw }}")).toBe(0)
    expect(await at("{{ url | raw }}")).toBe(1)
  })

  it("the project's own check on the way makes the finding a doubt, kept with --all", async () => {
    const src = (check: string) => ({ "a.php": `<?php\nclass A {\n function go($request) {\n  $c = $_GET['c'];\n  if (!$this->${check}($c)) { return; }\n  return $this->send($c);\n }\n function send($c) { ${far}header('Location: ' . $c); }\n}\n` })
    const { phpTaintScanner } = await import("../../src/scanners/php-taint")
    const { makeContext } = await import("../helpers")
    const conf = async (check: string) => (await phpTaintScanner.run(makeContext({ files: src(check) }))).map((i) => i.confidence)
    expect(await conf("isValidCallback")).toEqual(["low"])
    expect(await conf("isReady")).toEqual(["high"])
  })

  it("array_intersect_key keeps the names of ours, not the values clean", async () => {
    expect(await run(`$d = array_intersect_key($_POST, FIELDS);\nforeach (array_keys($d) as $k) { $s[] = "$k = ?"; }\n$pdo->prepare("UPDATE t SET " . implode(',', $s));`)).toEqual([])
    expect(await run(`$d = array_intersect_key($_POST, FIELDS);\necho $d['a'];`)).toEqual(["xss@3"])
  })

  it("a model update, an uploaded archive and a formatted number", async () => {
    expect(await run(`class C { function u($request, $socialLink) { $socialLink->update($request->validated()); } }`)).toEqual([])
    expect(await run(`class C { function u(\\Illuminate\\Http\\Request $request) { $zip = new ZipArchive; $zip->open($request->file('a')); } }`)).toEqual([])
    expect(await run(`$zip = new ZipArchive; $zip->open($_GET['a']);`)).toEqual(["path-traversal@2"])
    expect(await run(`echo $this->Number->format($_GET['n']);`)).toEqual([])
  })

  it("an uploaded file in a variable, a route put together elsewhere", async () => {
    expect(await run(`class C { function u(\\Illuminate\\Http\\Request $request) { $f = $request->file('a'); $this->x($f); } function x($f) { $zip = new ZipArchive; $zip->open($f); } }`)).toEqual([])
    expect((await run(`class C { function u(\\Illuminate\\Http\\Request $request) { $f = $request->input('a'); $zip = new ZipArchive; $zip->open("up/" . $f); } }`)).length).toBe(1)
    const route = (r: string) => run(`class C extends AppController { function u() { return $this->redirect($this->url($_GET['u'])); } function url($u) { return ${r}; } }`)
    expect(await route(`['action' => 'view', '?' => ['u' => $u]]`)).toEqual([])
    expect((await route(`$u`)).length).toBe(1)
  })

  it("isset() on a list of unknown origin is a doubt", async () => {
    const { phpTaintScanner } = await import("../../src/scanners/php-taint")
    const { makeContext } = await import("../helpers")
    const conf = async (cond: string) => (await phpTaintScanner.run(makeContext({ files: { "a.php": `<?php\n$tag = $_GET['t'];\n$m = load_all();\nif (${cond}) { ${far}echo file_get_contents("d/" . $tag); }` } }))).filter((i) => i.rule === "php-taint-path-traversal").map((i) => i.confidence)
    expect(await conf("isset($m[$tag])")).toEqual(["low"])
    expect(await conf("isset($m[0])")).toEqual(["high"])
  })

  it("a row picked by the plugin itself is not picked by the visitor", async () => {
    const src = (id: string) => `add_action('wp_ajax_x', 'x');\nfunction x() { del(${id}); }\nfunction del($id) { global $wpdb; $wpdb->delete('t', array('id' => $id)); }`
    expect(await run(src("get_current_user_id()"))).toEqual([])
    expect(await run(src("$_POST['id']"))).toEqual(["missing-authz@4"])
    expect(await run(`add_action('wp_ajax_x', 'x');\nfunction x() { foreach ($_POST['ids'] as $i) { del($i); } }\nfunction del($id) { global $wpdb; $wpdb->delete('t', array('id' => $id)); }`)).toEqual(["missing-authz@4"])
  })
})
