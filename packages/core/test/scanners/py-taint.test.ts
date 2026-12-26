import { describe, it, expect } from "vitest"
import { pyTaintScanner } from "../../src/scanners/py-taint"
import { parsePython } from "../../src/scanners/py-taint/parse"
import { makeContext } from "../helpers"

const run = async (files: Record<string, string>) => pyTaintScanner.run(makeContext({ files }))
const rules = async (files: Record<string, string>) => (await run(files)).map((i) => `${i.rule}@${i.location}`)

describe("py-taint parser", () => {
  it("parses decorators, f-strings, comprehensions, walrus, match", () => {
    const src = `@app.route("/x/<name>")
def view(name: str = "a", *args, key=None, **kw) -> str:
    q = f"SELECT * FROM t WHERE n = '{name!r:>3}' AND {kw['a']}"
    xs = [y for y in range(3) if (z := y) > 1]
    match name:
        case "a" | "b":
            pass
        case _:
            return q
    async with a as b, c as d:
        await b
    return {**kw, "k": lambda v: v}
`
    const ast = parsePython(src)!
    const json = JSON.stringify(ast)
    expect(json).not.toContain('"Error"')
    expect(ast[0].type).toBe("FunctionDef")
  })
})

describe("py-taint — Flask", () => {
  it("SQL text built from request.args with an f-string", async () => {
    const src = `from flask import Flask, request
import sqlite3
app = Flask(__name__)

@app.route("/search")
def search():
    q = request.args.get("q", "")
    conn = sqlite3.connect("db")
    cur = conn.cursor()
    cur.execute(f"SELECT * FROM items WHERE name LIKE '%{q}%'")
    return "ok"
`
    const out = await run({ "app.py": src })
    const sqli = out.find((i) => i.rule === "py-taint-sqli")
    expect(sqli?.location).toBe("app.py:10")
    expect(sqli?.flow?.[0]?.text).toBe("request.args")
    expect(sqli?.confidence).toBe("high")
  })

  it("bound parameters are not SQL injection", async () => {
    const src = `from flask import request\n@app.route("/u")\ndef u():\n    uid = request.args["id"]\n    cur.execute("SELECT * FROM users WHERE id = %s", (uid,))\n`
    expect(await rules({ "app.py": src })).not.toContain("py-taint-sqli@app.py:5")
  })

  it("% formatting and .format() into SQL", async () => {
    const src = `from flask import request
@app.route("/a")
def a():
    name = request.form["name"]
    sql = "SELECT * FROM users WHERE name = '%s'" % name
    db.execute(sql)
    other = "DELETE FROM t WHERE id = {}".format(request.values.get("id"))
    cursor.execute(other)
`
    const out = await rules({ "views.py": src })
    expect(out).toContain("py-taint-sqli@views.py:6")
    expect(out).toContain("py-taint-sqli@views.py:8")
  })

  it("route parameters: <path:name> is text, <int:id> is not", async () => {
    const src = `from flask import send_file
@app.route("/files/<path:name>")
def get_file(name):
    return send_file("/srv/files/" + name)

@app.route("/n/<int:id>")
def by_id(id):
    return send_file(f"/srv/{id}.txt")
`
    const out = await rules({ "app.py": src })
    expect(out).toContain("py-taint-path-traversal@app.py:4")
    expect(out).not.toContain("py-taint-path-traversal@app.py:8")
  })

  it("secure_filename and basename confine a path", async () => {
    const src = `from flask import request, send_file
from werkzeug.utils import secure_filename
@app.route("/d")
def d():
    f = secure_filename(request.args["f"])
    return send_file(os.path.join("/srv", f))
`
    expect(await rules({ "app.py": src })).not.toContain("py-taint-path-traversal@app.py:6")
  })

  it("shell, eval, SSTI, pickle, redirect, reflected HTML", async () => {
    const src = `import os, subprocess, pickle, base64
from flask import request, redirect, render_template_string
@app.route("/x")
def x():
    host = request.args.get("host")
    os.system("ping -c 1 " + host)
    subprocess.run(f"nslookup {host}", shell=True)
    eval(request.form["expr"])
    render_template_string("<p>Hello " + request.args["name"] + "</p>")
    pickle.loads(base64.b64decode(request.cookies.get("session")))
    nxt = request.args.get("next")
    if nxt:
        return redirect(nxt)
    return f"<h1>Hello {request.args.get('name')}</h1>"
`
    const out = await rules({ "app.py": src })
    for (const r of ["py-taint-cmdi@app.py:6", "py-taint-cmdi@app.py:7", "py-taint-code-injection@app.py:8", "py-taint-code-injection@app.py:9", "py-taint-deserialization@app.py:10", "py-taint-open-redirect@app.py:13", "py-taint-xss@app.py:14"])
      expect(out).toContain(r)
  })

  it("subprocess with an argument list is not a shell", async () => {
    const src = `import subprocess\nfrom flask import request\n@app.route("/p")\ndef p():\n    subprocess.run(["ping", "-c", "1", request.args["h"]])\n`
    expect((await rules({ "app.py": src })).filter((r) => r.startsWith("py-taint-cmdi"))).toEqual([])
  })

  it("SSRF only when the input chooses the host", async () => {
    const src = `import requests
from flask import request
@app.route("/f")
def f():
    url = request.args["url"]
    requests.get(url)
    requests.get(f"https://api.example.com/items/{request.args['id']}")
`
    const out = await rules({ "app.py": src })
    expect(out).toContain("py-taint-ssrf@app.py:6")
    expect(out).not.toContain("py-taint-ssrf@app.py:7")
  })

  it("allowlist and regex checks lower confidence", async () => {
    const src = `from flask import request, send_file
@app.route("/g")
def g():
    name = request.args["name"]
    if name not in ALLOWED_FILES:
        abort(404)
    return send_file("/srv/" + name)
`
    const out = await run({ "app.py": src })
    const f = out.find((i) => i.rule === "py-taint-path-traversal")
    expect(f?.confidence ?? "low").toBe("low")
  })
})

describe("py-taint — Django, FastAPI, cross-file", () => {
  it("Django view: request.GET into raw SQL and HttpResponse", async () => {
    const src = `from django.http import HttpResponse
from django.db import connection

def search(request):
    term = request.GET.get("q")
    with connection.cursor() as cursor:
        cursor.execute("SELECT * FROM app_item WHERE name = '" + term + "'")
    items = Item.objects.raw(f"SELECT * FROM app_item WHERE tag = '{term}'")
    return HttpResponse("<p>" + term + "</p>")
`
    const out = await rules({ "shop/views.py": src })
    expect(out).toContain("py-taint-sqli@shop/views.py:7")
    expect(out).toContain("py-taint-sqli@shop/views.py:8")
    expect(out).toContain("py-taint-xss@shop/views.py:9")
  })

  it("FastAPI query parameter and typed int", async () => {
    const src = `from fastapi import FastAPI
import os
app = FastAPI()

@app.get("/run")
def run(cmd: str, n: int = 1):
    os.system(cmd)
    os.system(f"sleep {n}")
`
    const out = await rules({ "main.py": src })
    expect(out).toContain("py-taint-cmdi@main.py:7")
    expect(out).not.toContain("py-taint-cmdi@main.py:8")
  })

  it("follows a value into the project's own function in another file", async () => {
    const route = `from flask import request\nfrom .repo import find_user\n@app.route("/u")\ndef u():\n    return find_user(request.args["name"])\n`
    const repo = `def find_user(name):\n    sql = "SELECT * FROM users WHERE name = '%s'" % name\n    return db.execute(sql)\n`
    const out = await run({ "app/routes.py": route, "app/repo.py": repo })
    const sqli = out.find((i) => i.rule === "py-taint-sqli")
    expect(sqli?.location).toBe("app/repo.py:3")
    expect(sqli?.confidence).toBe("medium")
  })

  it("tornado get_argument", async () => {
    const src = `import tornado.web, os\nclass H(tornado.web.RequestHandler):\n    def get(self):\n        f = self.get_argument("f")\n        with open(os.path.join("/data", f)) as fh:\n            self.write(fh.read())\n`
    expect(await rules({ "handlers.py": src })).toContain("py-taint-path-traversal@handlers.py:5")
  })

  it("library mode: a public function's text parameter, low confidence, SQL/shell/code only", async () => {
    const src = `import os, subprocess
def drop(table_name, n: int = 1):
    cursor.execute("DESCRIBE " + table_name)
    os.system("dot -Tpdf " + table_name)
    subprocess.run([table_name, "-x"])
    open(table_name).read()
    cursor.execute(f"SELECT * FROM t LIMIT {n}")
def _private(q):
    cursor.execute("SELECT " + q)
`
    const out = await run({ "lib/store.py": src })
    expect(out.map((i) => i.location).sort()).toEqual(["lib/store.py:3", "lib/store.py:4"])
    expect(out.every((i) => i.confidence === "low")).toBe(true)
  })
})

describe("py-taint — corpus false-positive shapes (review 2026-11-22)", () => {
  it("an upload object is not a path; its .filename is", async () => {
    const src = `from fastapi import FastAPI, UploadFile, File
app = FastAPI()
@app.post("/up")
async def up(file: UploadFile = File(...)):
    ext = Path(file.filename).suffix
    with open(UPLOAD_DIR / f"{uuid4()}{ext}", "wb") as fh:
        fh.write(await file.read())
    with open(os.path.join(UPLOAD_DIR, file.filename), "wb") as fh:
        pass
    with open(UPLOAD_DIR / f"{uuid4()}_{file.filename}", "wb") as fh:
        pass
`
    const out = await rules({ "api.py": src })
    expect(out).not.toContain("py-taint-path-traversal@api.py:6")
    expect(out).toContain("py-taint-path-traversal@api.py:8")
    expect(out).not.toContain("py-taint-path-traversal@api.py:10")
  })

  it("Flask FileStorage.save with the client's filename", async () => {
    const src = `from flask import request
@app.route("/u", methods=["POST"])
def u():
    f = request.files["doc"]
    f.save(os.path.join(UPLOADS, f.filename))
`
    expect(await rules({ "app.py": src })).toContain("py-taint-path-traversal@app.py:5")
  })

  it("one URL segment is low confidence for paths; :path is not", async () => {
    const src = `from fastapi import FastAPI
from fastapi.responses import FileResponse
app = FastAPI()
@app.get("/runs/{run_id}")
def run(run_id: str):
    return FileResponse(os.path.join(RUNS, run_id))
@app.get("/static/{p:path}")
def st(p: str):
    return FileResponse(os.path.join(STATIC, p))
`
    const out = await run({ "main.py": src })
    expect(out.find((i) => i.location === "main.py:6")?.confidence).toBe("low")
    expect(out.find((i) => i.location === "main.py:9")?.confidence).toBe("high")
  })

  it("tuple returns keep their positions", async () => {
    const src = `from flask import request
def build(name):
    where = "name = :name"
    params = {"name": name}
    return where, params
@app.route("/q")
def q():
    where, params = build(request.args["n"])
    db.execute(f"SELECT * FROM t WHERE {where}", params)
`
    expect(await rules({ "app.py": src })).not.toContain("py-taint-sqli@app.py:9")
  })

  it("SSRF: a fixed host in the variable's f-string is ours", async () => {
    const src = `import requests
from flask import request
@app.route("/w")
def w():
    topic = request.form["t"]
    url = f"https://{LANG}.wikipedia.org/wiki/{topic}"
    requests.get(url)
    target = f"{request.args['host']}/status"
    requests.get(target)
`
    const out = await rules({ "app.py": src })
    expect(out).not.toContain("py-taint-ssrf@app.py:7")
    expect(out).toContain("py-taint-ssrf@app.py:9")
  })

  it("redirecting to the request's own path is not open", async () => {
    const src = `from django.shortcuts import redirect
def v(request):
    return redirect(request.path)
`
    expect(await rules({ "views.py": src })).toEqual([])
  })

  it("a project validator or an allowlist reassignment guards the value", async () => {
    const src = `from flask import request
@app.route("/s")
def s():
    sort_by = request.args.get("sort", "rate")
    if sort_by not in {"rate", "p50"}:
        sort_by = "rate"
    name = request.args["name"]
    _validate_name(name)
    db.execute(f"SELECT * FROM t ORDER BY {sort_by}")
    db.execute(f"SELECT * FROM t WHERE n = '{name}'")
`
    const out = await run({ "app.py": src })
    expect(out.filter((i) => i.confidence !== "low").map((i) => i.location)).toEqual([])
  })
})


describe("py-taint — folders named tools", () => {
  const src = `import os
from flask import request
@app.route("/x")
def x():
    os.system("ls " + request.args["d"])
`
  it("reads a sub-package named tools, skips a folder of scripts", async () => {
    const at = async (files: Record<string, string>) => (await run(files)).map((i) => i.location)
    expect(await at({ "web/app/__init__.py": "", "web/app/tools/__init__.py": "", "web/app/tools/backup.py": src })).toEqual(["web/app/tools/backup.py:5"])
    expect(await at({ "web/app/__init__.py": "", "web/app/setup.py": src })).toHaveLength(1)
    expect(await at({ "tools/__init__.py": "", "tools/backup.py": src, "app/tools/x.py": src, "setup.py": src })).toEqual([])
  })
})

describe("py-taint — what 120 unseen apps got wrong (2026-12)", () => {
  const req = "from flask import request, make_response, redirect\n"
  const view = (body: string, top = "") => ({ "a.py": `${req}${top}@app.route("/x")\ndef x():\n${body.split("\n").map((l) => "    " + l).join("\n")}\n` })
  const only = async (f: Record<string, string>) => (await rules(f)).map((r) => r.replace("py-taint-", ""))

  it("zip() hands each loop variable its own list", async () => {
    expect(await only(view(`import os\nfor name, val in zip(NAMES, [request.args["a"]]):\n    os.system("ls " + name)`))).toEqual([])
    expect(await only(view(`import os\nfor name, val in zip(NAMES, [request.args["a"]]):\n    os.system("ls " + val)`))).toEqual(["cmdi@a.py:6"])
  })

  it("self.path of a class that sets it is not the request line", async () => {
    const cls = (base: string, init: string) => ({ "a.py": `import os\nclass H(${base}):\n    def __init__(self):\n        ${init}\n    def run(self):\n        os.remove(os.path.join("d", self.path))\n` })
    expect(await only(cls("SessionHandler", "self.path = CONF"))).toEqual([])
    expect(await only(cls("BaseHTTPRequestHandler", "pass"))).toEqual(["path-traversal@a.py:6"])
  })

  it("compile() for the syntax check alone runs nothing", async () => {
    expect(await only(view(`compile(request.args["s"], "x", "exec")`))).toEqual([])
    expect(await only(view(`code = compile(request.args["s"], "x", "exec")\nexec(code)`))).toContain("code-injection@a.py:4")
  })

  it("an uploaded file opened as an object is no path; a cleaned name pasted into one is", async () => {
    const form = (use: string) => ({ "a.py": `import os, zipfile\nfrom django import forms\nclass F(forms.Form):\n    def save(self):\n        f = self.cleaned_data["file"]\n        ${use}\n` })
    expect(await only(form("zipfile.ZipFile(f)"))).toEqual([])
    expect(await only(form(`zipfile.ZipFile(os.path.join("d", f))`))).toEqual(["path-traversal@a.py:6"])
  })

  it("the body of urllib's Request is not its address", async () => {
    const top = "import urllib.request\n"
    expect(await only(view(`r = urllib.request.Request(URL, data=request.args["d"])\nurllib.request.urlopen(r)`, top))).toEqual([])
    expect((await only(view(`r = urllib.request.Request(request.args["d"], data=b"")\nurllib.request.urlopen(r)`, top))).some((r) => r.startsWith("ssrf"))).toBe(true)
  })

  it("a bound Celery task gets its arguments after self", async () => {
    const task = (dec: string, params: string) => ({ "a.py": `${req}import requests\n@app.task${dec}\ndef job(${params}):\n    requests.get(url)\n@app.route("/x")\ndef x():\n    job.delay(URL, request.args["again"])\n` })
    expect(await only(task("(bind=True)", "self, url, again"))).toEqual([])
    expect(await only(task("", "again, url"))).toEqual(["ssrf@a.py:5"])
  })

  it("fetch() of an HTTP client is a request, not a query", async () => {
    const f = { "a.py": `from tornado import httpclient, web\nclass H(web.RequestHandler):\n    async def get(self):\n        client = httpclient.AsyncHTTPClient()\n        await client.fetch(self.get_query_argument("u"))\n` }
    expect(await only(f)).toEqual(["ssrf@a.py:5"])
  })

  it("a helper that says the path is inside the folder counts, a refusal by it too", async () => {
    const top = "import os\n"
    expect(await only(view(`p = os.path.join("d", request.args["p"])\nif not path_is_child_of(p, "d"):\n    raise PermissionError()\nlog(p)\nreturn open(p).read()`, top))).toEqual([])
    expect(await only(view(`p = os.path.join("d", request.args["p"])\nif not is_ready(p, "d"):\n    raise PermissionError()\nlog(p)\nreturn open(p).read()`, top))).toEqual(["path-traversal@a.py:9"])
  })

  it("a dict cut down to known keys has columns of ours; its values are still theirs", async () => {
    const upd = (cond: string, use = "conn.execute(cols)") => view(`allowed = {"a", "b"}\nd = {k: v for k, v in request.json.items()${cond}}\ncols = "UPDATE t SET " + ", ".join(f"{k} = ?" for k in d)\n${use}`)
    expect(await only(upd(" if k in allowed"))).toEqual([])
    expect((await only(upd(""))).length).toBe(1)
    expect((await only(upd(" if v"))).length).toBe(1)
    expect((await only(upd(" if k in allowed", `conn.execute("SELECT * FROM t WHERE a = '" + d["a"] + "'")`))).length).toBe(1)
    const pairs = (cond: string) => view(`allowed = ("a", "b")\ns = [(k, v) for k, v in request.json.items()${cond}]\nconn.execute("UPDATE t SET %s" % ", ".join("%s=?" % k for k, _ in s))`)
    expect(await only(pairs(" if k in allowed"))).toEqual([])
    expect((await only(pairs(""))).length).toBe(1)
  })

  it("the keys of a model's dump are the model's fields", async () => {
    const f = (type: string, d: string) => ({ "a.py": `from fastapi import FastAPI\nfrom pydantic import BaseModel\napp = FastAPI()\nclass P(BaseModel):\n    name: str\n@app.post("/x")\nasync def x(body: ${type}):\n    d = ${d}\n    cols = ", ".join(f"{k} = ?" for k in d)\n    conn.execute(f"UPDATE t SET {cols}")\n    conn.execute("SELECT * FROM t WHERE a = '" + d["name"] + "'")\n` })
    expect(await only(f("P", "body.model_dump()"))).toEqual(["sqli@a.py:11"])
    expect((await only(f("dict", "body"))).sort()).toEqual(["sqli@a.py:10", "sqli@a.py:11"])
  })

  it("one of a collection of ours; a collection of theirs or a text proves nothing", async () => {
    const src = (from: string, name = "langs") => view(`${name} = ${from}\nx = request.args["x"]\nif x not in ${name}:\n    return ""\nlog(x)\nreturn open("d/" + x).read()`)
    expect(await only(src("available()"))).toEqual([])
    expect((await only(src(`request.args.getlist("l")`))).length).toBe(1)
    expect((await only(src("available()", "text"))).length).toBe(1)
  })

  it("a model's dump fills only the parameters the model has", async () => {
    const f = (fields: string, base = "BaseModel") => ({ "a.py": `from fastapi import FastAPI\nfrom pydantic import BaseModel\nimport sqlite3\napp = FastAPI()\nclass P(${base}):\n${fields}\ndef save(n, db_path=None, name=None):\n    log(name)\n    log(n)\n    return open(db_path).read()\n@app.post("/x")\nasync def x(body: P):\n    save(1, **body.model_dump())\n` })
    expect(await only(f("    name: str"))).toEqual([])
    expect((await only(f("    name: str\n    db_path: str"))).length).toBe(1)
    expect((await only(f(`    model_config = ConfigDict(extra="allow")\n    name: str`))).length).toBe(1)
  })

  it("a header of the answer is not its body", async () => {
    expect(await only(view(`resp = make_page()\nresp.headers["Content-Disposition"] = "inline; filename=" + request.args["f"]\nreturn resp`))).toEqual([])
    expect((await only(view(`resp = make_page()\nresp.headers["Location"] = request.args["f"]\nreturn resp`))).length).toBe(1)
  })

  it("a dict filled under names of ours has no column of theirs", async () => {
    const src = (key: string) => view(`up = {}\nfor k in ("a", "b"):\n    up[${key}] = request.json.get(k)\nconn.execute("UPDATE t SET %s" % ",".join("%s=?" % k for k in up))`)
    expect(await only(src("k"))).toEqual([])
    expect((await only(src(`request.args["n"]`))).length).toBe(1)
    expect((await only(view(`up = {}\nfor k in ("a", "b"):\n    up[k] = request.json.get(k)\nconn.execute("SELECT * FROM t WHERE a = '" + up["a"] + "'")`))).length).toBe(1)
  })

  it("a list of (text, values) pairs keeps the two apart", async () => {
    const src = (pair: string) => view(`parts = []\nparts.append(${pair})\nconn.execute("SELECT * FROM t WHERE " + " AND ".join([s for s, _ in parts]))`)
    expect(await only(src(`("a = ?", request.args["a"])`))).toEqual([])
    expect((await only(src(`("a = " + request.args["a"], 1)`))).length).toBe(1)
  })

  it("an extension after a name of ours climbs nowhere", async () => {
    const src = (tpl: string) => view(`n = "${tpl}" % (uid, request.args["e"])\nreturn open("d/" + n).read()`, "import os\n")
    expect(await only(src("%s.%s"))).toEqual([])
    expect((await only(src("%s/%s"))).length).toBe(1)
  })

  it("an address matched against a site of ours, by way of a variable", async () => {
    const src = (re: string) => view(`url = request.args["u"]\nm = SITE.match(url)\nif not m:\n    return "no"\nreturn requests.get(url).text`, `import re, requests\nSITE = re.compile(\n    r"${re}",\n    re.IGNORECASE,\n)\n`)
    expect(await only(src("^https?://([a-z0-9-]+)\\.bandcamp\\.com/(album|track)/([a-z0-9-]+)/?$"))).toEqual([])
    expect((await only(src("^https?://.+"))).length).toBe(1)
  })

  it("a field of a field is not its neighbour", async () => {
    const src = (read: string, make = `{"meta": {"media": request.args["m"], "iso": iso}}`) => view(`job = ${make}\nreturn open(${read}).read()`)
    expect(await only(src(`job["meta"]["iso"]`))).toEqual([])
    expect((await only(src(`job["meta"]["media"]`))).length).toBe(1)
    expect((await only(src(`job["meta"][k]`))).length).toBe(1)
    expect((await only(view(`m = {"media": request.args["m"]}\njob = Job(meta=m)\nlog(job)\nx = job.meta.get("media")\nreturn open(x).read()`, "from dataclasses import dataclass\n@dataclass\nclass Job:\n    meta: dict\n"))).length).toBe(1)
    expect(await only(view(`m = {"media": request.args["m"]}\njob = Job(meta=m)\nx = job.meta.get("iso")\nreturn open(x).read()`, "from dataclasses import dataclass\n@dataclass\nclass Job:\n    meta: dict\n"))).toEqual([])
  })

  it("pairs written in the loop: each name has its own column", async () => {
    const src = (use: string) => view(`v = request.args["v"]\nparts = []\nfor col, val in (("a", v), ("b", 1)):\n    parts.append(${use})\nreturn db.execute("SELECT * FROM t WHERE " + " AND ".join(parts)).fetchall()`)
    expect(await only(src(`f"{col} = ?"`))).toEqual([])
    expect((await only(src(`f"a = '{val}'"`))).length).toBe(1)
    const comp = (use: string) => view(`v = request.args["v"]\nf = {col: val for col, val in (("a", v), ("b", 1)) if val}\nreturn db.execute("UPDATE t SET " + ", ".join(${use})).fetchall()`)
    expect(await only(comp(`f"{c} = ?" for c in f`))).toEqual([])
    expect((await only(comp(`f"{c} = '{x}'" for c, x in f.items()`))).length).toBe(1)
  })

  it("the number enumerate() gives is a number", async () => {
    const src = (use: string) => view(`parts = []\nfor i, (k, v) in enumerate(request.args.items()):\n    parts.append(${use})\nreturn db.execute("SELECT * FROM t WHERE " + " AND ".join(parts)).fetchall()`)
    expect(await only(src(`f"a = :v{i}"`))).toEqual([])
    expect((await only(src(`f"{k} = :v{i}"`))).length).toBe(1)
  })

  it("a check of the host by a function of theirs", async () => {
    const src = (body: string) => view(`url = request.args["u"]\nif not _allowed_base(url):\n    return "no"\nreturn requests.get(url).text`, `import requests\nfrom urllib.parse import urlparse\ndef _allowed_base(url):\n    p = urlparse(url)\n    ${body}\n\n`)
    expect(await only(src(`return (p.hostname or "") in ("a.com", "b.com")`))).toEqual([])
    expect((await only(src(`return p.scheme == "https"`))).length).toBe(1)
  })

  it("a list declared as one of tuples, read by place", async () => {
    const src = (at: number) => view(`filters: list[tuple[str, object]] = []\nfilters.append(("a = %s", request.args["a"]))\nw = " AND ".join(i[${at}] for i in filters)\nreturn db.execute("SELECT * FROM t WHERE " + w).fetchall()`)
    expect(await only(src(0))).toEqual([])
    expect((await only(src(1))).length).toBe(1)
  })
})
