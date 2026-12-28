import { describe, it, expect } from "vitest"
import { runScan } from "../../src/engine"
import { evaluateQualityGate } from "../../src/quality-gate"
import { idsOf, type Issue } from "../../src/schema"
import { mergeSameCause } from "../../src/scanners/same-cause"
import { jsTaintScanner } from "../../src/scanners/js-taint"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { pyTaintScanner } from "../../src/scanners/py-taint"
import { makeContext } from "../helpers"

const scan = (files: Record<string, string>) => runScan(makeContext({ files }), [jsTaintScanner, pyTaintScanner, phpTaintScanner])
const paths = (l: Issue[], rule = "path-traversal") => l.filter((i) => i.rule?.endsWith(rule))

const APP = `from flask import Flask, request
import os
app = Flask(__name__)
@app.post("/task")
def task():
    data = request.get_json()
    task_id = data.get("task_id")
    with open("/srv/tasks/" + task_id) as f:
        a = f.read()
    os.remove("/srv/tasks/" + task_id)
    other = data.get("other")
    with open("/srv/other/" + other) as f:
        b = f.read()
    return "ok"
`

describe("one finding per cause", () => {
  it("joins the uses of one unchecked value and keeps another field apart", async () => {
    const found = paths((await scan({ "app.py": APP })).issues)
    expect(found.map((i) => [i.location, i.places])).toEqual([["app.py:8", ["app.py:10"]], ["app.py:12", undefined]])
    expect(found[0]!.detail).toContain("in 1 more place: app.py:10.")
  })

  it("keeps the other places when the first one is marked as accepted", async () => {
    const src = APP.replace('task_id) as f:', 'task_id) as f:  # repo-anti-rot-ignore')
    expect(paths((await scan({ "app.py": src })).issues).map((i) => [i.location, i.places])).toEqual([["app.py:10", undefined], ["app.py:12", undefined]])
  })

  it("does not join fields read through a shared helper", async () => {
    const files: Record<string, string> = { "lib/input.php": `<?php\nfunction input($key) {\n  $value = $_GET[$key];\n  return $value;\n}\n` }
    for (let n = 0; n < 10; n++) files[`p${n}.php`] = `<?php\nrequire 'lib/input.php';\n$f${n} = input('f${n}');\nreadfile('/srv/' . $f${n});\n`
    const found = paths((await scan(files)).issues)
    expect(found).toHaveLength(10)
    expect(found.every((i) => !i.places)).toBe(true)
  })

  it("joins pages that get the same unchecked field from one parser", async () => {
    const issues = Array.from({ length: 9 }, (_, n): Issue => ({
      id: `py-taint-path-traversal-p${n}.py:9`, rule: "py-taint-path-traversal", category: "security", severity: "critical", title: "t", detail: "d", ageDays: 0, location: `p${n}.py:9`, confidence: n === 4 ? "high" : "medium",
      flow: [{ role: "source", text: "request.data", file: `p${n}.py`, line: 5 }, { role: "step", text: "imported", file: "utils.py", line: 7 }, { role: "step", text: "parse()", file: `p${n}.py`, line: 8 }, { role: "step", text: "app_data", file: `p${n}.py`, line: 8 }, { role: "sink", text: "pandas.read_json()", file: `p${n}.py`, line: 9 }],
    }))
    const found = await mergeSameCause(issues, async () => "")
    expect(found.map((i) => [i.location, i.places?.length])).toEqual([["p4.py:9", 8]])
    expect(idsOf(found[0]!).sort()).toEqual(issues.map((i) => i.id).sort())
    expect(await mergeSameCause(issues.slice(0, 7), async () => "")).toHaveLength(7)
  })

  it("a new place of a known cause fails the gate", async () => {
    const before = await scan({ "app.py": APP.replace(/ {4}os\.remove.*\n/, "\n") }), after = await scan({ "app.py": APP })
    expect(evaluateQualityGate(after, { baseline: before, failOnNew: "critical" }).added.map((i) => i.location)).toEqual(["app.py:8"])
    expect(evaluateQualityGate(after, { baseline: after, failOnNew: "critical" }).added).toEqual([])
  })
})

describe("code that is not the application", () => {
  const PHP = "<?php\nreadfile('/srv/' . $_GET['f']);\n"
  const JS = `const fs = require("fs")\nmodule.exports = (app) => app.get("/x", (req, res) => { fs.readFile("/srv/" + req.query.f, () => {}) })\n`
  const PY = `from flask import request\ndef view():\n    return open("/srv/" + request.args.get("f")).read()\n`

  it("is skipped by the three engines alike", async () => {
    for (const dir of ["integration-tests/app", "testing-environment/app", "tests", "e2e", "test-apps/one", "dockerfiles/services/replay"])
      expect((await scan({ [`${dir}/a.php`]: PHP, [`${dir}/a.js`]: JS, [`${dir}/a.py`]: PY })).issues, dir).toEqual([])
    for (const dir of ["app", "contest", "ab-test", "latest", "docker/api"])
      expect(paths((await scan({ [`${dir}/a.php`]: PHP, [`${dir}/a.js`]: JS, [`${dir}/a.py`]: PY })).issues), dir).toHaveLength(3)
  })

  it("leaves out a copy of WordPress but not the plugins in it", async () => {
    const core = { "web/wp-includes/version.php": "<?php $wp_version = '6';", "web/wp-load.php": "<?php\n", "web/wp-admin/a.php": PHP, "web/wp-includes/b.php": PHP, "web/wp-signup.php": PHP }
    expect(paths((await scan({ ...core, "web/wp-content/plugins/mine/x.php": PHP, "web/own.php": PHP })).issues).map((i) => i.location)).toEqual(["web/own.php:2", "web/wp-content/plugins/mine/x.php:2"])
    // A folder that only has the name.
    expect(paths((await scan({ "wp-admin/a.php": PHP })).issues)).toHaveLength(1)
  })
})
