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

describe("php-taint — third sample of unseen apps (2026-12)", () => {
  const run = async (src: string) => (await (await import("../../src/scanners/php-taint")).phpTaintScanner.run((await import("../helpers")).makeContext({ files: { "a.php": `<?php\n${src}` } }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace("php-taint-", "")}@${i.location!.split(":")[1]}`)
  const far = "\n".repeat(12)
  it("an uploaded file's name has no folders; the name in another field has", async () => {
    expect(await run(`unlink('d/' . $_FILES['f']['name']);`)).toEqual([])
    expect(await run(`unlink('d/' . $_POST['name']);`)).toEqual(["path-traversal@2"])
    expect(await run(`$f = $_FILES['f'];\nunlink('d/' . $f['full_path']);`)).toEqual(["path-traversal@3"])
  })

  it("a class of a known family", async () => {
    expect(await run(`$c = $_GET['c'];\nif (is_a($c, Form::class, true)) {${far} new $c(); }`)).toEqual([])
    expect(await run(`$c = $_GET['c'];\nif (class_exists($c)) {${far} new $c(); }`)).toHaveLength(1)
  })

  it("numbers told by writing them back, also inside array_filter", async () => {
    const q = (cb: string) => run(`$ids = array_filter($_POST['ids'], ${cb});\nmysqli_query($c, "SELECT * FROM t WHERE id IN (" . implode(',', $ids) . ")");`)
    expect(await q(`function ($e) { return ((string) (int) $e === (string) $e && 0 < $e) ? true : false; }`)).toEqual([])
    expect(await q(`fn($e) => is_numeric($e)`)).toEqual([])
    expect(await q(`'is_numeric'`)).toEqual([])
    expect(await q(`fn($e) => strlen($e) > 2`)).toEqual(["sqli@3"])
  })

  it("a path put behind a host of ours elsewhere", async () => {
    const src = (lead: string) => run(`function api($end) { global $base; $ch = curl_init($base . $end); }\napi(${lead} . $_GET['id']);`)
    expect(await src(`'/restore?id='`)).toEqual([])
    expect(await src(`'lists/'`)).toEqual([])
  })

  it("an escaper handed over by name", async () => {
    const src = (cb: string) => run(`function each_of($in, $f) { return is_array($in) ? array_map($f, $in) : $f($in); }\nfunction esc($s) { global $c; return mysqli_real_escape_string($c, $s); }\n$n = each_of($_POST['n'], '${cb}');\nmysqli_query($c, "SELECT * FROM t WHERE n = '" . $n . "'");`)
    expect(await src("esc")).toEqual([])
    expect(await src("trim")).toEqual(["sqli@5"])
  })

  it("an option under a name of ours grants nothing", async () => {
    const src = (key: string) => run(`add_action('wp_ajax_x', 'f');\nfunction f() { save($_POST['k']); }\nfunction save($k) {\n $field = ${key};\n update_user_option(get_current_user_id(), $field, $_POST['v']);\n}`)
    expect((await src("'my_' . $k . '_layout'")).filter((x) => x.startsWith("privilege"))).toEqual([])
    expect((await src("$k")).filter((x) => x.startsWith("privilege")).length).toBe(1)
  })

  it("a value fetched as a number", async () => {
    const src = (type: string) => run(`class P { static function importGPC($v, $type = '') { if (is_array($v)) return $v; return $v; } }\n$id = P::importGPC($_POST['id'], '${type}');\nmysqli_query($c, "SELECT * FROM t WHERE id = " . $id);`)
    expect(await src("integer")).toEqual([])
    expect((await src("string")).length).toBe(1)
  })

  it("mailto: leaves for no other site", async () => {
    expect(await run(`header("Location: mailto:" . $_GET['u']);`)).toEqual([])
    expect(await run(`header("Location: " . $_GET['u']);`)).toEqual(["open-redirect@2"])
  })

  it("an insert() of a model is not the insert() of some other class", async () => {
    const f = (call: string) => run(`class Rel extends BaseModel {}\nclass Setup { static function insert($t) { global $pdo; $pdo->query("SELECT * FROM " . $t); } }\n${call}($_POST['r']);`)
    expect(await f("Rel::insert")).toEqual([])
    expect((await f("Setup::insert")).length).toBe(1)
  })

  it("names of jobs are no secrets, tokens are", async () => {
    expect(await run(`$token = uniqid('upload_', true);`)).toEqual([])
    expect(await run(`$token = uniqid();`)).toEqual(["predictable-token@2"])
    expect(await run(`$token = uniqid('reset_token_');`)).toEqual(["predictable-token@2"])
  })

  it("the project's own is_admin() may well ask who it is", async () => {
    const src = (c: string) => run(`add_action('admin_init', 'f');\nfunction f() { if (${c}) { wp_delete_user($_GET['u']); } }`)
    expect((await src("is_admin()")).some((x) => x.startsWith("is-admin"))).toBe(true)
    expect((await src("Utility::is_admin()")).some((x) => x.startsWith("is-admin"))).toBe(false)
  })
})

describe("php-taint — frameworks' own filters (102 unseen apps, 2026-12-26)", () => {
  const run = async (src: string) => (await (await import("../../src/scanners/php-taint")).phpTaintScanner.run((await import("../helpers")).makeContext({ files: { "a.php": `<?php\n${src}` } }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace("php-taint-", "")}@${i.location!.split(":")[1]}`)

  it("Joomla's input filters by default; raw and string do not", async () => {
    const f = (args: string) => run(`defined('_JEXEC') or die;\n$input = JFactory::getApplication()->input;\necho $input->get(${args});`)
    expect(await f("'a'")).toEqual([])
    expect(await f("'a', '', 'cmd'")).toEqual([])
    expect(await f("'a', 0, 'INT'")).toEqual([])
    expect(await f("'a', '', 'raw'")).toEqual(["xss@4"])
    expect(await f("'a', '', $how")).toEqual(["xss@4"])
    expect(await run(`echo $input->get('a');`)).toEqual(["xss@2"])
  })

  it("a filtered word still names a function", async () => {
    expect((await run(`defined('_JEXEC') or die;\n$f = $input->get('a');\n$f();`)).length).toBe(1)
  })

  it("an array read as numbers", async () => {
    const f = (type: string) => run(`$q = $nv_Request->get_typed_array('q', 'post', '${type}', []);\n$db->query('UPDATE t SET q = ' . $q[1]);`)
    expect(await f("int")).toEqual([])
    expect((await f("string")).length).toBe(1)
  })

  it("update() of a model takes columns, update() of a database takes text", async () => {
    const f = (from: string) => run(`$input = ${from};\n$link->update($input);`)
    expect(await f("$request->only(['a', 'b'])")).toEqual([])
    expect(await f("array_merge($request->validated(), ['s' => 1])")).toEqual([])
    expect((await f("$_POST['q']")).length).toBe(1)
  })

  it("//host/ fixes the site as https://host/ does", async () => {
    const f = (at: string) => run(`$url = '${at}' . $_POST['token'];\n$c = curl_init();\ncurl_setopt($c, CURLOPT_URL, $url);`)
    expect(await f("//id.example.org/api?token=")).toEqual([])
    expect((await f("//")).length).toBe(1)
  })

  it("a pattern from their settings is a check we do not see", async () => {
    const f = (re: string) => run(`$m = $_POST['m'];\nif (!preg_match(${re}, $m)) { exit; }\nunlink('/data/' . $m);`)
    expect(await f("$config['check_module']")).toEqual([])
    expect((await f("'/a/'")).length).toBe(1)
  })

  it("a token for systems without a random source, and a check run for its time", async () => {
    expect(await run(`try {\n  $token = bin2hex(random_bytes(16));\n} catch (\\Exception $e) {\n  $token = md5(uniqid('', true));\n}`)).toEqual([])
    expect(await run(`function dummy_password_verify($p) {\n  password_verify($p, $hash);\n  return false;\n}`)).toEqual([])
    expect(await run(`function login($p) {\n  password_verify($p, $hash);\n  return true;\n}`)).toEqual(["ignored-check@3"])
  })
})

describe("php-taint — what the shape of the code settles (fresh apps, 2026-12-26)", () => {
  const files = async (f: Record<string, string>) => (await (await import("../../src/scanners/php-taint")).phpTaintScanner.run((await import("../helpers")).makeContext({ files: f }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace("php-taint-", "")}@${i.location!.split(":")[1]}`)
  const run = (src: string) => files({ "a.php": `<?php\n${src}` })

  it("|| and && settle the value for what stands to their right", async () => {
    const f = (re: string) => run(`$id = $_COOKIE['s'];\nif (!\\preg_match('${re}', $id) || !($h = @\\fopen('/d/' . $id, 'r+'))) { exit; }`)
    expect(await f("#^\\w{10}\\z#i")).toEqual([])
    expect((await f("#\\w{10}#i")).length).toBe(1)
    // What the right side assigns lives on.
    expect(await run(`if (isset($_GET['a']) && ($x = $_GET['a'])) { echo $x; }`)).toEqual(["xss@2"])
  })

  it("isset(NAMES[$_COOKIE['lang']]) knows the name, alone or after another isset", async () => {
    const f = (test: string) => run(`const NAMES = ['en' => 1];\nif (isset(${test})) { include 'lang/' . $_COOKIE['l'] . '.php'; }`)
    expect(await f("NAMES[$_COOKIE['l']]")).toEqual([])
    expect(await f("$_COOKIE['l'], NAMES[$_COOKIE['l']]")).toEqual([])
    expect((await f("$_COOKIE['l']")).length).toBe(1)
  })

  it("a pattern kept in another file, unless two files disagree", async () => {
    const a = `<?php\n$n = $_GET['n'];\nif (!preg_match(LOG_NAME, $n)) { exit; }\n${"\n".repeat(12)}readfile('/logs/' . $n);`
    expect(await files({ "a.php": a, "b.php": `<?php\nconst LOG_NAME = '/^[a-z0-9]+$/';` })).toEqual([])
    expect((await files({ "a.php": a, "b.php": `<?php\nconst LOG_NAME = '/[a-z]/';` })).length).toBe(1)
    expect((await files({ "a.php": a, "b.php": `<?php\nconst LOG_NAME = '/^[a-z0-9]+$/';`, "c.php": `<?php\nconst LOG_NAME = '/x/';` })).length).toBe(1)
  })

  it("a command given as a list meets no shell", async () => {
    const f = (cmd: string) => run(`$cmd = ${cmd};\nproc_open($cmd, [], $pipes);`)
    expect(await f("array_merge(['/usr/bin/sudo'], $_POST['a'])")).toEqual([])
    expect(await f("['tar', '-xf', $_POST['a']]")).toEqual([])
    expect((await f("'tar -xf ' . $_POST['a']")).length).toBe(1)
  })

  it("a name put into an LDAP filter, not a filter set as a whole", async () => {
    expect((await run(`ldap_search($d, $b, '(uid=' . $_POST['u'] . ')');`)).length).toBe(1)
    expect((await run(`ldap_search($d, $b, "(uid={$_POST['u']})");`)).length).toBe(1)
    expect((await run(`ldap_search($d, $b, sprintf('(uid=%s)', $_POST['u']));`)).length).toBe(1)
    expect(await run(`$f = trim($_POST['filter']);\nldap_search($d, $b, $f);`)).toEqual([])
  })

  it("keys of a split string are numbers, keys of a request are names", async () => {
    const f = (from: string) => run(`$w = ${from};\nforeach ($w as $i => $v) { $db->query("SELECT * FROM t WHERE a{$i} = 1"); }`)
    expect(await f("explode(' ', $_GET['q'])")).toEqual([])
    expect(await f("array_values($_GET['q'])")).toEqual([])
    expect((await f("$_GET['q']")).length).toBe(1)
  })

  it("$this->$name() behind method_exists() by call_user_func too", async () => {
    const f = (test: string) => run(`class F { function go() { $n = $_GET['n'];\nif (${test}) {\ncall_user_func([$this, $n], 1); } } }`)
    expect(await f("method_exists($this, $n)")).toEqual([])
    expect((await f("$n")).length).toBe(1)
  })

  it("commands typed on the server, and the page's own address", async () => {
    const src = `<?php\necho $_GET['a'];`
    expect(await files({ "lib/cli/gen.cli.php": src })).toEqual([])
    expect(await files({ "lib/gen.php": src })).toEqual(["xss@2"])
    expect(await run(`$r = $this->redirect($request->getRequestUri());`)).toEqual([])
  })

  it("isPathInResults($p) or nothing: a check of theirs, a doubt", async () => {
    const f = (c: string) => run(`$p = $_POST['p'];\nif (!self::${c}($p, $r)) { throw new Exception(); }\necho 1;\nreadfile($p);`)
    expect(await f("isPathInResults")).toEqual([])
    expect((await f("isPathLong")).length).toBe(1)
  })

  it("letters and slashes behind a folder of ours", async () => {
    const f = (re: string, to: string) => run(`$r = preg_replace('${re}', '', $_POST['r']);\ninclude ${to};`)
    expect(await f("/[^a-z0-9\\/_]/", "$base . $r . '.php'")).toEqual([])
    expect((await f("/[^a-z0-9\\/_]/", "$r")).length).toBe(1)
    expect((await f("/[^a-z0-9.\\/_]/", "$base . $r")).length).toBe(1)
  })

  it("array_slice() by a number of theirs, a class of one family, a method on the list", async () => {
    expect(await run(`foreach (array_slice(glob('a/*'), 0, $_GET['n']) as $f) { echo 1; readfile($f); }`)).toEqual([])
    expect((await run(`foreach (array_slice($_GET['f'], 0, 5) as $f) { readfile($f); }`)).length).toBe(1)
    expect(await run(`$c = 'Import' . ucfirst($_GET['c']) . 'Transport';\n$t = new $c();`)).toEqual([])
    expect((await run(`$c = ucfirst($_GET['c']) . 'Transport';\n$t = new $c();`)).length).toBe(1)
    const call = (test: string) => run(`$p = (object) $_POST;\n$methods = ['a' => 1];\nif (!isset(${test})) { exit; }\ncall_user_func([$api, $p->method]);`)
    expect(await call("$methods[$p->method]")).toEqual([])
    expect((await call("$p->method")).length).toBe(1)
  })

  it("their own escape() that also takes arrays", async () => {
    const f = (body: string, sql: string) => run(`class M { function escape($d) { if (is_array($d)) { foreach ($d as $k => $v) { $d[$k] = $this->escape($v); } return $d; } ${body} }\nfunction get($x) { $x = $this->escape($x); return $this->db->query(${sql}); } }\n$m = new M(); $m->get($_GET['x']);`)
    expect(await f("return mysqli_real_escape_string($this->c, $d);", `"SELECT * FROM t WHERE a = '$x'"`)).toEqual([])
    expect((await f("return mysqli_real_escape_string($this->c, $d);", `"SELECT * FROM t WHERE a = $x"`)).length).toBe(1)
    expect((await f("return trim($d);", `"SELECT * FROM t WHERE a = '$x'"`)).length).toBe(1)
  })

  it("PHP's own filters that turn quotes into entities", async () => {
    const f = (flt: string, q = "'") => run(`$x = filter_input(INPUT_GET, 'x', ${flt});\n$db->query("SELECT * FROM t WHERE a = ${q}$x${q}");`)
    expect(await f("FILTER_SANITIZE_SPECIAL_CHARS")).toEqual([])
    expect((await f("FILTER_SANITIZE_SPECIAL_CHARS", "")).length).toBe(1)
    expect((await f("FILTER_DEFAULT")).length).toBe(1)
  })

  it("an uploaded file read as a whole, not by the name it came with", async () => {
    const f = (x: string) => run(`function up($request) { $file = $request->file('logo');\nreturn file_get_contents(${x}); }`)
    expect(await f("$file")).toEqual([])
    expect((await f("'/up/' . $request->input('name')")).length).toBe(1)
  })

  it("a name listed under its kind", async () => {
    const f = (test: string) => run(`$n = $_POST['n']; $t = $_POST['t'];\n$orphans = find_orphans();\nif (!isset(${test})) { exit; }\nunlink("/media/" . $n);`)
    expect(await f("$orphans[$t][$n]")).toEqual([])
    expect((await f("$t")).length).toBe(1)
  })
})

describe("php-taint — checks that hold (185 unseen apps, 2026-12-26)", () => {
  const rules = async (src: string) => {
    const { phpTaintScanner } = await import("../../src/scanners/php-taint")
    const { makeContext } = await import("../helpers")
    return (await phpTaintScanner.run(makeContext({ files: { "a.php": `<?php\n${src}` } }))).filter((i) => i.confidence !== "low").map((i) => i.rule)
  }
  it("an arm of match() that lists its values; the default arm lists nothing", async () => {
    const src = (arm: string) => `$s = $_GET['sort'];\n${"\n".repeat(20)}match ($s) {\n  'x' => 1,\n  ${arm} => $mysqli->query("SELECT * FROM t ORDER BY " . $s),\n};\n`
    expect(await rules(src("'name', 'date'"))).toEqual([])
    expect(await rules(src("default"))).toEqual(["php-taint-sqli"])
  })
  it("CodeIgniter's show_error() ends the request; a function of that name in the project may not", async () => {
    const src = (own = "") => `${own}$t = $_GET['t'];\n$list = array('a', 'b');\nif (!in_array($t, $list, TRUE))\n  show_error('no', 400);\n${"\n".repeat(20)}$mysqli->query("DELETE FROM " . $t);\n`
    expect(await rules(src())).toEqual([])
    expect(await rules(src("function show_error($m, $c) { echo 'x'; }\n"))).toEqual(["php-taint-sqli"])
  })
})
