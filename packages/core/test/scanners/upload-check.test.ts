import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src"
import { uploadHoles } from "../../src/scanners/upload-check"

const fn = (body: string) => `<?php\nclass Upload {\n  public function store() {\n    $file = $_FILES['f'];\n    $name = $file['name'];\n    $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));\n    ${body}\n    $path = 'files/' . uniqid() . '.' . $ext;\n    move_uploaded_file($file['tmp_name'], $path);\n  }\n}\n`
const run = async (id: string, files: Record<string, string>) => (await addonScanners.find((s) => s.id === id)!.run({
  files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0,
  log: () => {}, git: { blameAgeDays: async () => 0 },
} as never)).map((i) => i.rule)

describe("lists of forbidden extensions", () => {
  it.each([
    [1, "a short list", "if (in_array($ext, ['php', 'exe', 'sh'])) { return false; }"],
    [1, "array()", "if (in_array($ext, array('php', 'php5', 'html'))) die('no');"],
    [1, "a named list", "$blocked = ['php', 'phtml', 'exe']; if (in_array($ext, $blocked)) { return false; }"],
    [1, "one name after the other", "if (strstr($name, '.php') || strstr($name, '.htm')) { return false; }"],
    [1, "a pattern", "if (preg_match('/\\.(php|exe|sh)$/i', $name)) { return false; }"],
    [0, "a list that knows them all", "if (in_array($ext, ['php', 'phtml', 'phar', 'exe'])) { return false; }"],
    [0, "a pattern for all of them", "if (preg_match('/\\.(ph(p\\d?|tml|ar|t)|exe)$/i', $name)) { return false; }"],
    [0, "the rest is stopped next to it", "if (preg_match('/php/i', $ext)) return false; if (preg_match('/pht(ml)?|phar/i', $ext)) return false;"],
    [0, "an allowlist", "if (!in_array($ext, ['jpg', 'png', 'gif'])) { return false; }"],
    [0, "an allowlist after it", "if (in_array($ext, ['php', 'exe'])) { return false; } if (!in_array($ext, $this->allowedExtensions)) { return false; }"],
    [0, "what a template editor opens", "if (!in_array($ext, ['php', 'html'])) { return false; }"],
  ])("%i %s", (want, _name, body) => {
    expect(uploadHoles("a.php", fn(body)).filter((h) => h.kind === "denylist").length).toBe(want)
  })

  it("nothing without uploads", () => {
    expect(uploadHoles("a.php", "<?php\nfunction ls($ext) { if (in_array($ext, ['php', 'exe'])) { return false; } }\n")).toEqual([])
  })

  it("a forgetful list does not protect the stored name", async () => {
    const bad = await run("php-taint", { "a.php": fn("if (in_array($ext, ['php', 'exe', 'sh'])) { return false; }") })
    expect(bad).toContain("php-taint-unrestricted-upload")
    const good = await run("php-taint", { "a.php": fn("if (!in_array($ext, ['jpg', 'png'])) { return false; }") })
    expect(good.filter((r) => /upload/.test(r ?? ""))).toEqual([])
  })
})

describe("multer keeps the client's extension", () => {
  const app = (dest: string, filter: string) => ({ "app.js": `const express = require('express'), multer = require('multer'), path = require('path')\nconst app = express()\napp.use('/uploads', express.static(path.join(__dirname, 'uploads')))\nconst storage = multer.diskStorage({\n  destination: (req, file, cb) => cb(null, '${dest}'),\n  filename: (req, file, cb) => cb(null, Date.now() + path.extname(file.originalname)),\n})\nconst upload = multer({ storage${filter} })\napp.post('/a', upload.single('a'), (req, res) => res.json({ ok: 1 }))\n` })
  it.each([
    [1, "no filter", "uploads/", ""],
    [1, "the claimed type", "uploads/", ", fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith('image/'))"],
    [0, "the extension", "uploads/", ", fileFilter: (req, file, cb) => cb(null, ['.png', '.jpg'].includes(path.extname(file.originalname)))"],
    [0, "a pattern", "uploads/", ", fileFilter: (req, file, cb) => cb(null, /jpe?g|png/.test(path.extname(file.originalname)))"],
    [0, "a folder nobody serves", "/var/data/incoming", ""],
  ])("%i %s", async (want, _name, dest, filter) => {
    expect((await run("js-taint", app(dest, filter))).filter((r) => r === "js-taint-upload-client-type").length).toBe(want)
  })
})
