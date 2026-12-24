import { describe, it, expect } from "vitest"
import { pyTaintScanner } from "../../src/scanners/py-taint"
import { makeContext } from "../helpers"

const run = async (files: Record<string, string>) => pyTaintScanner.run(makeContext({ files }))
const rules = async (files: Record<string, string>) => (await run(files)).map((i) => `${i.rule}@${i.location}`)
const FLASK = `from flask import Flask, request, make_response\napp = Flask(__name__)\n`

describe("py-taint — name resolution", () => {
  it("library members under other names", async () => {
    const src = `${FLASK}import subprocess as sp
from os import system as run_it
from os.path import join as j

@app.route("/x")
def x():
    d = request.args["d"]
    run_it("ls " + d)
    sp.check_output("ls " + d, shell=True)
    return open(j("/srv", d)).read()
`
    const out = await rules({ "app.py": src })
    for (const r of ["py-taint-cmdi@app.py:10", "py-taint-cmdi@app.py:11", "py-taint-path-traversal@app.py:12"]) expect(out).toContain(r)
  })

  it("a generic method name of an imported class, through self.attr and a base class", async () => {
    const files = {
      "web/app.py": `${FLASK}from web.store import Store\n\nstore = Store()\n\n@app.route("/f")\ndef f():\n    return store.get(request.args["n"])\n`,
      "web/store.py": `class Base:\n    def get(self, name):\n        return self.load(name)\n\nclass Store(Base):\n    def load(self, name):\n        with open("/srv/" + name) as fh:\n            return fh.read()\n`,
    }
    const out = await rules(files)
    expect(out).toContain("py-taint-path-traversal@web/store.py:7")
  })

  it("a helper that reads the global request", async () => {
    const src = `${FLASK}import requests\n\ndef target():\n    return request.args.get("url")\n\n@app.route("/p")\ndef p():\n    return requests.get(target()).text\n`
    expect(await rules({ "app.py": src })).toContain("py-taint-ssrf@app.py:10")
  })

  it("an object keeps constructor arguments apart", async () => {
    const src = `${FLASK}class Job:\n    def __init__(self, name, root):\n        self.name = name\n        self.root = root\n\n@app.route("/j")\ndef j():\n    job = Job(request.args["n"], "/srv")\n    open(job.root)\n    return open("/srv/" + job.name).read()\n`
    expect((await rules({ "app.py": src })).filter((r) => r.includes("path"))).toEqual(["py-taint-path-traversal@app.py:12"])
  })
})

describe("py-taint — sources and control flow", () => {
  it("a Pydantic body model from another file", async () => {
    const files = {
      "api/main.py": `import os\nfrom fastapi import APIRouter\nfrom .models import RunRequest\nrouter = APIRouter()\n\n@router.post("/run")\nasync def run(body: RunRequest):\n    os.system("echo " + body.text)\n`,
      "api/models.py": `from pydantic import BaseModel\n\nclass Common(BaseModel):\n    pass\n\nclass RunRequest(Common):\n    text: str\n`,
    }
    expect(await rules(files)).toContain("py-taint-cmdi@api/main.py:8")
  })
  it("a check that returns early keeps the bad value out of the rest", async () => {
    const src = `${FLASK}from flask import redirect\n@app.route("/r")\ndef r():\n    to = "/home"\n    if request.args.get("x"):\n        to = request.args["x"]\n        return "no"\n    return redirect(to)\n`
    expect(await rules({ "app.py": src })).toEqual([])
  })
  it("MCP tool arguments in a shell command", async () => {
    const src = `import subprocess\nfrom mcp.server.fastmcp import FastMCP\nmcp = FastMCP("x")\n\n@mcp.tool()\ndef ping(host: str) -> str:\n    return subprocess.run(f"ping {host}", shell=True)\n`
    const out = await run({ "server.py": src })
    expect(out.map((i) => `${i.rule}/${i.confidence}`)).toContain("py-taint-cmdi/medium")
  })
})

describe("py-taint — HTML", () => {
  it("text returned by a Flask route is HTML; JSON and escaped text are not", async () => {
    const head = `${FLASK}from markupsafe import escape\nfrom flask import jsonify\n@app.route("/a")\ndef a():\n    n = request.args["n"]\n`
    expect(await rules({ "a.py": `${head}    return f"Hello {n}"\n` })).toContain("py-taint-xss@a.py:8")
    expect(await rules({ "a.py": `${head}    return f"Hello {escape(n)}"\n` })).toEqual([])
    expect(await rules({ "a.py": `${head}    return jsonify(f"Hello {n}")\n` })).toEqual([])
  })
  it("markup built first and sent later", async () => {
    const src = `from django.http import HttpResponse\ndef v(request):\n    html = "<p>%s</p>" % request.GET["q"]\n    page = "x" + html\n    return HttpResponse(page)\n`
    expect(await rules({ "views.py": src })).toContain("py-taint-xss@views.py:5")
  })
})

describe("py-taint — shapes from missed advisories (2026-12-24)", () => {
  it("reads every route decorator and the path passed by name", async () => {
    expect(await rules({ "r.py": `import os
from flask import send_file
@gui.route("/job/<int:job_id>/browse", defaults={"path": ""})
@gui.route("/job/<int:job_id>/browse/<path:path>")
def job_browse(job_id: int, path):
    return send_file(os.path.join(base, path))
` })).toContain("py-taint-path-traversal@r.py:6")
    expect(await rules({ "run.py": `from pathlib import Path
from fastapi.responses import FileResponse
@app.get("/files/{filename:path}")
async def download_file(filename: str):
    file_path = Path(args.folder) / filename
    return FileResponse(path=file_path, filename=filename)
` })).toContain("py-taint-path-traversal@run.py:6")
  })
  it("a prefix check without a separator is its own finding; with one it is a guard", async () => {
    const src = (check: string) => `import os
from fastapi.responses import FileResponse
@app.get("/pic/{name:path}")
async def pic(name: str):
    base = os.path.abspath(config.cache)
    full = os.path.normpath(os.path.join(base, name))
    if not ${check}:
        raise HTTPException(404)
    return FileResponse(full)
`
    expect(await rules({ "a.py": src("full.startswith(base)") })).toEqual(["py-taint-path-prefix@a.py:9"])
    expect(await rules({ "a.py": src("full.startswith(base + os.sep)") })).not.toContain("py-taint-path-prefix@a.py:9")
    expect(await rules({ "a.py": src("os.path.commonpath([base, full]) == base") })).not.toContain("py-taint-path-prefix@a.py:9")
  })
  it("a connection opened to the client's host, and a method known by its keyword", async () => {
    expect(await rules({ "v.py": `from django.http import HttpResponse
from http.client import HTTPConnection
from urllib.parse import urlsplit
def send_email(request):
    url = request.GET['url']
    proto, server, path, query, frag = urlsplit(url)
    conn = HTTPConnection(server)
` })).toContain("py-taint-ssrf@v.py:7")
    expect(await rules({ "req.py": `import requests
class Request:
    def send(self, base_url='', query=''):
        return requests.get(base_url + query)
class Mail:
    def send(self, to): pass
class Other:
    def send(self, msg): pass
`, "routes.py": `from flask import request, g
@app.route('/element')
def element():
    src = request.args.get('url')
    return g.user_request.send(base_url=src).content
` })).toContain("py-taint-ssrf@req.py:4")
  })
})
