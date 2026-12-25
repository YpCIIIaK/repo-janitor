import { describe, expect, it } from "vitest"
import { phpTaintScanner } from "../../src/scanners/php-taint/index"
import { htmlPlace } from "../../src/scanners/php-taint/place"
import type { ScanContext } from "../../src/scanner"

async function rules(files: Record<string, string>): Promise<string[]> {
  const ctx = {
    root: "/repo", files: Object.keys(files), readFile: async (f: string) => files[f], fileSize: async (f: string) => files[f].length,
    git: { blameAgeDays: async () => 0 }, log: () => {},
  } as unknown as ScanContext
  return (await phpTaintScanner.run(ctx)).filter((i) => i.confidence !== "low").map((i) => `${i.rule}@${i.location}`)
}
const echo = (code: string) => ({ "a.php": `<?php\necho ${code};\n` })

describe("php-taint — escaping depends on the place in the page", () => {
  it("names the place from the markup before the value", () => {
    expect(htmlPlace("<p>")).toBeUndefined()
    expect(htmlPlace('<input type="text" value="')).toBe("attribute")
    expect(htmlPlace("<input value=")).toBe("unquoted attribute")
    expect(htmlPlace('<a class="x" href="')).toBe("link")
    expect(htmlPlace('<a href="/item?id=')).toBe("attribute")
    expect(htmlPlace('<img src="')).toBe("attribute")
    expect(htmlPlace("<b onclick=\"go('")).toBe("event handler")
    expect(htmlPlace("<script>var a = ")).toBe("script")
    expect(htmlPlace('<script>var a = "')).toBe("attribute")
    expect(htmlPlace('<script>x()</script><p title="a">')).toBeUndefined()
  })

  it("strip_tags holds between tags, not inside a quoted attribute", async () => {
    expect(await rules(echo(`'<input value="' . strip_tags($_GET['q']) . '">'`))).toEqual(["php-taint-xss@a.php:2"])
    expect(await rules({ "a.php": `<input value="<?php echo strip_tags($_GET['q']); ?>">` })).toEqual(["php-taint-xss@a.php:1"])
    expect(await rules(echo(`'<p>' . strip_tags($_GET['q']) . '</p>'`))).toEqual([])
  })

  it("htmlspecialchars holds in a quoted attribute, not in a handler, a bare attribute or a whole link", async () => {
    expect(await rules(echo(`'<input value="' . htmlspecialchars($_GET['q']) . '">'`))).toEqual([])
    expect(await rules(echo(`'<a href="/x?u=' . htmlspecialchars($_GET['q']) . '">'`))).toEqual([])
    expect(await rules(echo(`'<a href="' . htmlspecialchars($_GET['q']) . '">'`))).toEqual(["php-taint-xss@a.php:2"])
    expect(await rules(echo(`'<a onclick="go(' . htmlspecialchars($_GET['q']) . ')">'`))).toEqual(["php-taint-xss@a.php:2"])
    expect(await rules(echo(`'<input value=' . htmlspecialchars($_GET['q']) . '>'`))).toEqual(["php-taint-xss@a.php:2"])
  })

  it("a link whose start was fixed earlier stays safe; numbers are safe everywhere", async () => {
    expect(await rules({ "a.php": `<?php\n$u = '/x?id=' . $_GET['id'];\necho '<a href="' . htmlspecialchars($u) . '">';\n` })).toEqual([])
    expect(await rules(echo(`'<a onclick="go(' . intval($_GET['q']) . ')">'`))).toEqual([])
  })
})

describe("php-taint — parameters filled by the router", () => {
  const act = (above: string, sig: string, body: string) => ({ "src/C.php": `<?php\nclass C {\n${above}\npublic function show(${sig}) {\n${body}\n}\n}\n` })
  it("Symfony annotations and attributes", async () => {
    const q = `$this->db->query("DELETE FROM links WHERE tag = '$tag'");`
    expect(await rules(act(`/**\n * @Route("/api/{tag}", methods={"DELETE"})\n */`, "$tag", q))).toHaveLength(1)
    expect(await rules(act(`#[Route('/api/{tag}', methods: ['GET'])]`, "string $tag", q))).toHaveLength(1)
    expect(await rules(act(`#[Route('/api/{tag}')]`, "int $tag", q))).toEqual([])
    expect(await rules(act(`#[Route('/api/{tag<\\d+>}')]`, "string $tag", q))).toEqual([])
    expect(await rules(act("", "$tag", q))).toEqual([])
  })
  it("Laravel routes: one URL segment cannot leave the folder, an open pattern can", async () => {
    const files = (route: string) => ({
      "routes/web.php": `<?php\n${route}\n`,
      "app/FileController.php": `<?php\nclass FileController {\npublic function show($name) {\nreturn file_get_contents('/data/' . $name);\n}\n}\n`,
    })
    expect(await rules(files(`Route::get('/f/{name}', [FileController::class, 'show']);`))).toEqual([])
    expect(await rules(files(`Route::get('/f/{name}', [FileController::class, 'show'])->where('name', '.*');`))).toEqual(["php-taint-path-traversal@app/FileController.php:4"])
  })
})
