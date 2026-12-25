import { describe, expect, it } from "vitest"
import { accessOutliers, blank, checksIn } from "../../src/scanners/access-outlier"

const run = (files: Record<string, string>) => accessOutliers(new Map(Object.entries(files))).map((o) => `${o.name}${o.shown ? "" : " (low)"}`)
const php = (methods: string, ctor = "", cls = "ItemsController extends Controller") => `<?php\nclass ${cls} {\n${ctor}\n${methods}\n}`
const guarded = ["index", "show", "store", "edit", "update"].map((n) => `  public function ${n}($id) { $this->authorize('${n}', Item::class); return view('items.${n}', ['item' => Item::find($id)]); }`).join("\n")
const destroy = "  public function destroy(Request $request, $id) { $item = Item::findOrFail($id); $item->delete(); return redirect('/items')->with('ok', 'gone'); }"

describe("a handler without the check its neighbours make", () => {
  it("PHP controller", () => {
    expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy}`) })).toEqual(["destroy"])
  })
  it("is quiet when the handler checks in its own way", () => {
    for (const body of ["if ($request->user()->id !== $item->user_id) abort(403);", "$this->ensureOwner($item);", "abort_unless($request->user()->isAdmin(), 404);"])
      expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy.replace("$item->delete()", `${body} $item->delete()`)}`) })).toEqual([])
  })
  it("is quiet when the check runs before every handler, here or in the parent class", () => {
    expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy}`, "  public function __construct() { $this->middleware('can:manage'); }") })).toEqual([])
    expect(run({
      "app/ItemsController.php": php(`${guarded}\n${destroy}`, "", "ItemsController extends AdminController"),
      "app/AdminController.php": php("", "  public function beforeAction($a) { $this->requireAdmin(); return true; }", "AdminController extends Controller"),
    })).toEqual([])
  })
  it("is quiet when the route group carries the right, and only for the methods it names", () => {
    const files = (m: string) => ({
      "app/ItemsController.php": php(`${guarded}\n${destroy}`),
      "routes/web.php": `<?php\nRoute::middleware('can:items.edit')->group(function () {\n  Route::post('/x', [ItemsController::class, '${m}']);\n});`,
    })
    expect(run(files("destroy"))).toEqual([])
    expect(run(files("store"))).toEqual(["destroy"])
  })
  it("is quiet when the check sits in a helper of the same class", () => {
    expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy.replace("Item::findOrFail($id)", "$this->load($id)")}\n  private function load($id) { $i = Item::find($id); $this->authorize('x', $i); return $i; }`) })).toEqual([])
  })
  it("respects a form request that decides, and not one that lets everyone in", () => {
    const files = (rule: string) => ({
      "app/ItemsController.php": php(`${guarded}\n${destroy.replace("Request $request", "DropItemRequest $request")}`),
      "app/DropItemRequest.php": `<?php\nclass DropItemRequest extends FormRequest { public function authorize() { ${rule} } }`,
    })
    expect(run(files("return Gate::allows('drop');"))).toEqual([])
    expect(run(files("return true;"))).toEqual(["destroy"])
  })
  it("does not take a comment for a check, and takes a note that it is public", () => {
    expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy.replace("$item->delete()", "/* authorize() comes later */ $item->delete()")}`) })).toEqual(["destroy"])
    expect(run({ "app/ItemsController.php": php(`${guarded}\n  // public on purpose\n${destroy}`) })).toEqual([])
  })
  it("a whole controller that forgot is told apart", () => {
    const files = Object.fromEntries(["A", "B", "C", "D", "E"].map((n) => [`app/${n}Controller.php`, php(guarded, "", `${n}Controller extends Controller`)]))
    expect(run({ ...files, "app/BulkController.php": php(destroy, "", "BulkController extends Controller") })).toEqual(["destroy (low)"])
  })

  const py = ["list_items", "read_item", "make_item", "edit_item"].map((n, i) => `@router.get("/i${i}/{item_id}")\nasync def ${n}(item_id: int, db=Depends(get_db), _=Depends(require_admin)):\n    row = db.get(Item, item_id)\n    return {"item": row, "name": row.name}\n`).join("\n")
  it("FastAPI routes: a dependency is a check, by name", () => {
    const drop = `\n@router.delete("/i/{item_id}")\nasync def drop_item(item_id: int, db=Depends(get_db)):\n    row = db.get(Item, item_id)\n    db.delete(row)\n    db.commit()\n    return {"ok": True}\n`
    expect(run({ "api/items.py": py + drop })).toEqual(["drop_item"])
    expect(run({ "api/items.py": py + drop.replace("Depends(get_db)", "Depends(get_db), user=Depends(get_current_user)") })).toEqual([])
    expect(run({ "api/items.py": py + drop.replace('"/i/{item_id}")', '"/i/{item_id}", dependencies=[Depends(require_admin)])') })).toEqual([])
  })
  it("Flask: decorators", () => {
    const f = (n: string, deco = "@login_required\n") => `@bp.route("/${n}/<int:id>", methods=["POST"])\n${deco}def ${n}(id):\n    row = Item.query.get(id)\n    db.session.delete(row)\n    db.session.commit()\n    return redirect("/")\n\n`
    expect(run({ "app/views.py": f("a_one") + f("b_two") + f("c_three") + f("d_four") + f("e_five", "") })).toEqual(["e_five"])
  })

  it("Express: middleware by name, also when it is set for the whole router", () => {
    const r = (verb: string, path: string, mw: string) => `router.${verb}("${path}", ${mw}async (req, res) => { const row = await Item.findById(req.params.id); await row.remove(); res.json({ ok: true }) });\n`
    const four = ["a", "b", "c", "d"].map((p) => r("post", `/${p}/:id`, "requireAdmin, ")).join("")
    expect(run({ "routes/items.js": four + r("delete", "/e/:id", "") })).toEqual(["DELETE /e/:id"])
    expect(run({ "routes/items.js": `router.use(requireAdmin);\n${four}${r("delete", "/e/:id", "")}` })).toEqual([])
  })
  it("Nest: guards on methods and on the class", () => {
    const m = (n: string, g: string) => `  @Post("${n}/:id")\n${g}  async ${n}(@Param("id") id: string) {\n    const row = await this.items.findOne(id)\n    return this.items.remove(row)\n  }\n`
    const body = ["a", "b", "c", "d"].map((n) => m(`${n}Item`, "  @UseGuards(AdminGuard)\n")).join("") + m("eItem", "")
    expect(run({ "src/items.controller.ts": `@Controller("items")\nexport class ItemsController {\n${body}}` })).toEqual(["eItem"])
    expect(run({ "src/items.controller.ts": `@UseGuards(RolesGuard)\n@Controller("items")\nexport class ItemsController {\n${body}}` })).toEqual([])
  })
  it("PHP scripts of one folder", () => {
    const s = (g: string) => `<?php\nrequire 'config.php';\n${g}\n$id = (int) $_POST['id'];\n$obj = new Thing($id);\n$obj->delete();\necho json_encode(['ok' => true, 'id' => $id]);`
    const files = Object.fromEntries(["a", "b", "c", "d"].map((n) => [`ajax/${n}.php`, s("if (!Acct::isAdmin()) { die('no'); }")]))
    expect(run({ ...files, "ajax/deleteThing.php": s("") })).toEqual(["deleteThing.php"])
  })
  it("needs neighbours that agree", () => {
    expect(run({ "app/ItemsController.php": php(["a", "b", "c"].map((n) => destroy.replace("destroy", `destroy${n}`)).join("\n") + "\n" + guarded.split("\n")[0]) })).toEqual([])
  })
  it("leaves entry points alone that strangers are meant to call", () => {
    expect(run({ "app/ItemsController.php": php(`${guarded}\n${destroy.replace("destroy", "webhook")}`) })).toEqual([])
  })
})

describe("a handler that acts as its caller", () => {
  const app = (own: string) => ({ "src/routes/spaces.js": ["a", "b", "c", "d", "e"].map((n) => `app.post("/:id/${n}", requireWorkspaceRole("admin"), async (c) => {\n  await repo.delete(c.req.param("id"))\n  return c.json({})\n})`).join("\n") + `\napp.post("/:id/leave", async (c) => {\n  const userId = ${own}\n  await repo.delete(c.req.param("id"), userId)\n  return c.json({})\n})\n` })
  it("the caller's id from a header or the context is no missing check; one the client writes in the body is", () => {
    expect(run(app(`c.req.header("X-User-Id")`))).toEqual([])
    expect(run(app(`c.get("userId")`))).toEqual([])
    expect(run(app(`(await c.req.json()).id`)).length).toBe(1)
  })
})

describe("reading names", () => {
  it("knows checks from look-alikes", () => {
    expect(checksIn("$this->authorize('x'); requireAdmin(); current_user_can('y')").length).toBe(3)
    expect(checksIn("new ServerBackupSchedules(); ensure_db_session_cleanup(); is_allowed_file(x); createUser(); setRole()")).toEqual([])
  })
  it("blanks strings and comments and keeps the length", () => {
    for (const [src, lang] of [["a('}'); // }\nb", "js"], ["$a = '{'; # {\n#[Route('/x')]", "php"], ["x = '''}'''  # {\ny", "py"]] as const) {
      const b = blank(src, lang)
      expect(b.length).toBe(src.length)
      expect(b).not.toMatch(/[{}]/)
    }
  })
})
