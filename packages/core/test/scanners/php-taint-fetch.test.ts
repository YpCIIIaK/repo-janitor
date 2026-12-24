import { describe, expect, it } from "vitest"
import { phpTaintScanner } from "../../src/scanners/php-taint/index"
import { makeContext } from "../helpers"

const rules = async (files: Record<string, string>) =>
  (await phpTaintScanner.run(makeContext({ files }))).filter((i) => i.confidence !== "low").map((i) => i.rule)
const page = (body: string, use = "") => rules({ "src/a.php": `<?php\n${use}\n${body}\n` })
const method = (sig: string, body: string, use = "", ext = "Controller") =>
  rules({ "src/C.php": `<?php\n${use}\nclass C extends ${ext} {\npublic function ${sig} {\n${body}\n}\n}\n` })

describe("php-taint — reading an address is a request by the server, reading a name is a file", () => {
  it("a whole address from the request is SSRF; a path stays a path", async () => {
    expect(await page("$url = $_GET['url'];\n$r = file_get_contents($url);")).toEqual(["php-taint-ssrf"])
    expect(await page("$x = filter_var($_GET['x'], FILTER_VALIDATE_URL);\n$r = file_get_contents($x);")).toEqual(["php-taint-ssrf"])
    expect(await page("copy($_POST['image_url'], '/tmp/x');")).toEqual(["php-taint-ssrf"])
    expect(await page("readfile($_GET['f']);")).toEqual(["php-taint-path-traversal"])
    expect(await page("$url = $_GET['url'];\nreadfile('/data/' . $url);")).toEqual(["php-taint-path-traversal"])
  })

  it("our own address first: neither; the size of a local image: nothing", async () => {
    expect(await page("$r = file_get_contents($baseUrl . '/x?u=' . $_GET['url']);")).toEqual([])
    expect(await page("getimagesize($_POST['image_url']);")).toEqual(["php-taint-ssrf"])
    expect(await page("getimagesize($_POST['p']);")).toEqual([])
  })

  it("an address that was checked first is reported only for the redirects it follows; a comment about checking is no check", async () => {
    const f = (check: string) => page(`$url = $_GET['url'];\n${check}\n$r = file_get_contents($url);`)
    expect(await f("$ip = gethostbyname(parse_url($url, PHP_URL_HOST));\nif (!filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE)) exit;")).toEqual(["php-taint-ssrf-redirect"])
    expect(await f("if (!in_array($host, $hosts)) exit;")).toEqual([])
    expect(await f("if (!isPublicHost($url)) exit;")).toEqual(["php-taint-ssrf-redirect"])
    expect(await f("if (!str_starts_with($url, $base)) exit;")).toEqual([])
    expect(await f("if (strpos($url, 'http') !== 0) exit;")).toEqual(["php-taint-ssrf"])
    expect(await f("// TODO: allow only allowedHosts here")).toEqual(["php-taint-ssrf"])
  })

  it("HTTP clients by class and by chain, whatever the variable is called", async () => {
    const guzzle = "use GuzzleHttp\\Client;"
    const http = "use Illuminate\\Support\\Facades\\Http;"
    expect(await page("$slack = new Client();\n$slack->post($_POST['hook']);", guzzle)).toEqual(["php-taint-ssrf"])
    expect(await page("$c = new Client(['base_uri' => $_POST['hook']]);\n$c->get('/x');", guzzle)).toEqual(["php-taint-ssrf"])
    expect(await page("$r = Http::withOptions(['a' => 1])->timeout(3)->get($_POST['hook']);", http)).toEqual(["php-taint-ssrf"])
    expect(await page("$slack = new Client();\n$slack->get($_POST['id']);", "use Acme\\Redis\\Client;")).toEqual([])
  })

  it("input that arrives as a parameter: Yii actions and Laravel rules", async () => {
    const yii = "use yii\\web\\Controller;"
    expect(await method("actionProxy(string $url)", "return file_get_contents($url);", yii)).toEqual(["php-taint-ssrf"])
    expect(await method("actionProxy(int $id)", "return $this->db->query('select ' . $id);", yii)).toEqual([])
    expect(await method("actionProxy(string $url)", "return file_get_contents($url);", "", "Base")).toEqual([])
    const rule = `<?php\nuse Illuminate\\Contracts\\Validation\\ValidationRule;\nuse Illuminate\\Support\\Facades\\Http;\nclass R implements ValidationRule {\npublic function validate(string $attribute, mixed $value, $fail): void {\nHttp::head($value);\n}\n}\n`
    expect(await rules({ "app/Rules/R.php": rule })).toEqual(["php-taint-ssrf"])
  })
})

describe("php-taint — uploads stored under the client's name (framework calls)", () => {
  const up = (body: string, sig = "up(Request $request)") => method(sig, `$f = $request->file('f');\n${body}`)
  it("the client's extension in a public folder, unless the type is checked or the folder is private", async () => {
    expect(await up("$f->storeAs('public/up', $f->getClientOriginalName());")).toEqual(["php-taint-unrestricted-upload"])
    expect(await up("$f->move(public_path('up'), time() . '.' . $f->getClientOriginalExtension());")).toEqual(["php-taint-unrestricted-upload"])
    expect(await up("$request->validate(['f' => 'mimes:png']);\n$f->move(public_path('up'), $f->getClientOriginalName());")).toEqual([])
    expect(await up("$f->storeAs('imports', $f->getClientOriginalName());")).toEqual([])
    expect(await up("$f->storeAs('public/up', $f->hashName());")).toEqual([])
  })
  it("the check may live in the form request", async () => {
    const c = `<?php\nclass C extends Controller {\npublic function up(StorePhotoRequest $request) {\n$f = $request->file('f');\n$f->move(public_path('up'), $f->getClientOriginalName());\n}\n}\n`
    const form = (r: string) => `<?php\nclass StorePhotoRequest extends FormRequest {\npublic function rules() {\nreturn ['f' => '${r}'];\n}\n}\n`
    expect(await rules({ "src/C.php": c, "src/S.php": form("required|mimes:png") })).toEqual([])
    expect(await rules({ "src/C.php": c, "src/S.php": form("required|file") })).toEqual(["php-taint-unrestricted-upload"])
  })
})
