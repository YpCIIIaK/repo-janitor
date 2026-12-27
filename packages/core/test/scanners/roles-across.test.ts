import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { makeContext } from "../helpers"

const ENGINE = { js: jsTaintScanner, py: pyTaintScanner, php: phpTaintScanner }
/** Is an administrator named as the one who sends the value? */
const admin = async (lang: keyof typeof ENGINE, files: Record<string, string>) => {
  const found = await ENGINE[lang].run(makeContext({ files }))
  expect(found.length).toBeGreaterThan(0)
  return found.some((i) => /Only an administrator|admin screens only/.test(i.detail))
}
type Files = Record<string, string>

const ctl = "const fs = require('fs')\nexports.list = async (req, res) => {\n  fs.readdirSync(req.body.folder)\n}\n"
const js = (routes: string, server = "", c = ctl): Files => ({ "src/controllers/adminController.js": c, "src/routes/adminRoutes.js": `const express = require('express')\nconst router = express.Router()\n${routes}\nmodule.exports = router\n`, ...(server ? { "src/server.js": `const app = require('express')()\nconst adminRoutes = require('./routes/adminRoutes')\n${server}\n` } : {}) })
const names = "const { list } = require('../controllers/adminController')\n", whole = "const users = require('../controllers/adminController')\n"

describe("a check in another file — JavaScript", () => {
  it.each<[string, Files]>([
    ["on the route", js(`${names}router.post('/list', auth, requireAdmin, list)`)],
    ["on a route of several lines", js(`${names}router.post(\n  '/list',\n  requireAdmin,\n  list\n)`)],
    ["through the module", js(`${whole}router.post('/list', requireAdmin, users.list)`)],
    ["on the router", js(`${names}router.use(requireAdmin)\nrouter.post('/list', list)`)],
    ["where the router is mounted", js(`${names}router.post('/list', list)`, "app.use('/api/admin', requireAdmin, adminRoutes)")],
    ["on an address above the mount", js(`${names}router.post('/list', list)`, "app.use('/api/admin', requireAdmin)\napp.use('/api/admin', adminRoutes)")],
    ["on a pattern", { "controllers/users.js": ctl, "routes.js": "module.exports = function (app) {\n  app.all('/:v/admin{/*path}', ensureAdmin)\n  app.post('/1/admin/list', require('./controllers/users').list)\n}\n" }],
    ["on the mount of routes that hold the code", { "routes/files.js": "const fs = require('fs')\nrouter.post('/x', (req, res) => {\n  fs.readdirSync(req.body.folder)\n})\nmodule.exports = router\n", "server.js": "const files = require('./routes/files')\napp.use('/files', requireAdmin, files)\n" }],
  ])("%s", async (_, files) => { expect(await admin("js", files)).toBe(true) })

  it.each<[string, Files]>([
    ["only the address says admin", js(`${names}router.post('/list', list)`, "app.use('/api/admin', adminRoutes)")],
    ["a login is not enough", js(`${names}router.post('/list', auth, list)`, "app.use('/api/admin', auth, adminRoutes)")],
    ["a second route is open", js(`${names}router.post('/list', requireAdmin, list)\nrouter.post('/public', list)`)],
    ["the check comes after the route", js(`${names}router.post('/list', list)\nrouter.use(requireAdmin)`)],
    ["the check is on another address", js(`${names}router.post('/list', list)`, "app.use('/api/users', requireAdmin)\napp.use('/api/admin', adminRoutes)")],
    ["the check is on a longer word", js(`${names}router.post('/list', list)`, "app.use('/api/adm', requireAdmin)\napp.use('/api/admin', adminRoutes)")],
    ["mounted twice, once open", js(`${names}router.post('/list', list)`, "app.use('/api/admin', requireAdmin, adminRoutes)\napp.use('/api/old', adminRoutes)")],
    ["the check is on another handler", js("const { list, other } = require('../controllers/adminController')\nrouter.post('/o', requireAdmin, other)\nrouter.post('/list', list)")],
    ["the check is switched off", js(`${names}// router.use(requireAdmin)\nrouter.post('/list', list)`)],
    ["the check is on another router", js(`${names}other.use(requireAdmin)\nrouter.post('/list', list)`)],
  ])("open: %s", async (_, files) => { expect(await admin("js", files)).toBe(false) })
})

const page = "<?php\n%s\n$f = $_GET['f'];\nreadfile($f);\n"
const phpCtl = (cls: string, body = "") => `<?php\nuse Illuminate\\Http\\Request;\nclass ${cls}\n{\n${body}    public function show(Request $request)\n    {\n        readfile($request->input('f'));\n    }\n}\n`
describe("a check in another file — PHP", () => {
  it.each<[string, Files]>([
    ["a demand at the top of the page", { "p.php": page.replace("%s", "page_require_level(ROLE_ADMIN);") }],
    ["in the page included at the top", { "admin/p.php": page.replace("%s", "require_once 'globals.php';"), "admin/globals.php": "<?php\ncheck_status(ACCESS_ADMINISTRATOR);\n" }],
    ["in the only page that includes this one", { "admin/themes.php": page.replace("%s", "if (!defined('ROOT')) { die('no'); }"), "admin.php": "<?php\ndefine('ROOT', './');\ncheck_status(ACCESS_ADMINISTRATOR);\ninclude(ROOT.'admin/'.$page.'.php');\n" }],
    ["in a parent class", { "a.php": phpCtl("FileController extends Base"), "b.php": "<?php\nabstract class Base\n{\n    public function __construct()\n    {\n        $this->requireAdmin();\n    }\n}\n" }],
    ["in the array of a Laravel group", { "app/FileController.php": phpCtl("FileController"), "routes/web.php": "<?php\nRoute::group([\n    'middleware' => 'admin',\n], function () {\n    Route::get('/f', [FileController::class, 'show']);\n});\n" }],
    ["one method of a controller", { "app/FileController.php": phpCtl("FileController"), "routes/web.php": "<?php\nRoute::get('/f', [FileController::class, 'show'])->middleware('admin');\nRoute::get('/g', [FileController::class, 'index']);\n" }],
    ["a route registered for administrators", { "app/FileController.php": phpCtl("FileController"), "routes/files.php": "<?php\nreturn function ($routes) {\n    App::get()->registerAdminRoute(\n        $routes,\n        function ($request) {\n            return (new FileController())->show($request);\n        }\n    );\n};\n" }],
  ])("%s", async (_, files) => { expect(await admin("php", files)).toBe(true) })

  it.each<[string, Files]>([
    ["only the folder says admin", { "admin/p.php": page.replace("%s", "") }],
    ["the included page checks a login", { "admin/p.php": page.replace("%s", "require_once 'globals.php';"), "admin/globals.php": "<?php\ncheck_login();\n" }],
    ["the included page checks inside a function nobody calls", { "p.php": page.replace("%s", "require_once 'lib.php';"), "lib.php": "<?php\nfunction guard() {\n  check_status(ACCESS_ADMINISTRATOR);\n}\n" }],
    ["the demand is below the line", { "p.php": page.replace("%s", "") + "check_status(ACCESS_ADMINISTRATOR);\n" }],
    ["the page opens on its own", { "admin/themes.php": page.replace("%s", ""), "admin.php": "<?php\ncheck_status(ACCESS_ADMINISTRATOR);\ninclude('admin/'.$page.'.php');\n" }],
    ["another page includes it without a check", { "admin/themes.php": page.replace("%s", "if (!defined('ROOT')) { die('no'); }"), "admin.php": "<?php\ncheck_status(ACCESS_ADMINISTRATOR);\ninclude(ROOT.'admin/'.$page.'.php');\n", "index.php": "<?php\ndefine('ROOT', './');\ninclude(ROOT.'admin/themes.php');\n" }],
    ["the answer of the check is not read", { "p.php": page.replace("%s", "$ok = is_admin();") }],
    ["a parent called admin that checks nothing", { "a.php": phpCtl("FileController extends AdminController"), "b.php": "<?php\nclass AdminController\n{\n    public function __construct()\n    {\n        $this->load();\n    }\n}\n" }],
    ["a second route to the same method is open", { "app/FileController.php": phpCtl("FileController"), "routes/web.php": "<?php\nRoute::get('/f', [FileController::class, 'show'])->middleware('admin');\nRoute::get('/g', [FileController::class, 'show']);\n" }],
  ])("open: %s", async (_, files) => { expect(await admin("php", files)).toBe(false) })
})

const view = (parent: string) => `from django.views import View\nfrom base import ${parent}\n\nclass Show(${parent}):\n    def get(self, request):\n        return open(request.GET["f"])\n`
const api = "from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.get('/f')\ndef show(f: str):\n    return open(f)\n"
describe("a check in another file — Python", () => {
  it.each<[string, Files]>([
    ["a parent that lets staff in", { "views.py": view("StaffView"), "base.py": "class StaffView(View):\n    @method_decorator(staff_member_required)\n    def dispatch(self, request, *args, **kwargs):\n        return super().dispatch(request, *args, **kwargs)\n" }],
    ["where the router is included", { "api/files.py": api, "main.py": "from fastapi import FastAPI, Depends\nfrom api import files\napp = FastAPI()\napp.include_router(files.router, prefix='/f', dependencies=[Depends(require_admin)])\n" }],
  ])("%s", async (_, files) => { expect(await admin("py", files)).toBe(true) })
  it.each<[string, Files]>([
    ["the parent guards another method", { "views.py": view("StaffView"), "base.py": "class StaffView(View):\n    @method_decorator(staff_member_required)\n    def export(self, request):\n        return None\n" }],
    ["included a second time without the check", { "api/files.py": api, "main.py": "from fastapi import FastAPI, Depends\nfrom api import files\napp = FastAPI()\napp.include_router(files.router, dependencies=[Depends(require_admin)])\napp.include_router(files.router, prefix='/v1')\n" }],
    ["another router has the check", { "api/files.py": api, "main.py": "from fastapi import FastAPI, Depends\nfrom api import files, users\napp = FastAPI()\napp.include_router(users.router, dependencies=[Depends(require_admin)])\napp.include_router(files.router)\n" }],
  ])("open: %s", async (_, files) => { expect(await admin("py", files)).toBe(false) })
})

const inside = (check: string): Files => ({ "a.js": `const fs = require('fs')\nrouter.post('/x', async (req, res) => {\n  ${check}\n  fs.readdirSync(req.body.folder)\n})\n` })
const method = (check: string): Files => ({ "a.php": phpCtl("FileController").replace("        readfile", `        ${check}\n        readfile`) })
describe("requireAdmin() in the handler", () => {
  it.each(["await requireAdmin(req)", "const denied = await requireAdmin(req)\n  if (denied) return denied", "const { user, error } = await requireAdmin(req)\n  if (error) return error"])("%s", async (c) => { expect(await admin("js", inside(c))).toBe(true) })
  it.each(["const ok = await requireAdmin(req)", "if (req.body.all) {\n    await requireAdmin(req)\n  }", "// await requireAdmin(req)", "const gate = () => requireAdmin(req)", "if (requireAdmin(req)) log('hello')"])("open: %s", async (c) => { expect(await admin("js", inside(c))).toBe(false) })
  it("PHP and Python", async () => {
    expect(await admin("php", method("if ($resp = $this->requireAdmin($request)) {\n            return $resp;\n        }"))).toBe(true)
    expect(await admin("php", method("$this->ensureAdmin();"))).toBe(true)
    expect(await admin("php", method("$ok = $this->requireAdmin($request);"))).toBe(false)
  })
})
