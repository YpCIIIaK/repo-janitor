import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src"

/**
 * Request text leaves in an exception and is printed where it is caught, or by the app's error handler.
 * Each row: engine, whether it must be reported, name, files.
 */
const T: [string, number, string, Record<string, string>][] = [
 ["js-taint", 1, "local catch", { "a.js": "const express=require('express');const app=express()\napp.get('/a',(req,res)=>{ try { throw new Error('<b>bad</b> ' + req.query.x) } catch (e) { res.send(e.message) } })" }],
 ["js-taint", 0, "local catch as json", { "a.js": "const express=require('express');const app=express()\napp.get('/a',(req,res)=>{ try { throw new Error('<b>bad</b> ' + req.query.x) } catch (e) { res.json({ e: e.message }) } })" }],
 ["js-taint", 0, "own message", { "a.js": "const express=require('express');const app=express()\napp.get('/a',(req,res)=>{ try { check(req.query.x); throw new Error('bad') } catch (e) { res.send('<b>' + e.message + '</b>') } })" }],
 ["js-taint", 1, "thrown in a helper", { "a.js": "const express=require('express');const app=express()\nfunction check(v) { if (!v.ok) throw new Error('bad ' + v) }\napp.get('/a',(req,res)=>{ try { check(req.query.x) } catch (err) { res.send(`<h1>${err.message}</h1>`) } })" }],
 ["js-taint", 1, "express error handler", { "a.js": "const express=require('express');const app=express()\napp.get('/a',(req,res)=>{ throw new Error('no page ' + req.query.x) })\napp.use((err, req, res, next) => { res.status(500).send(`<h1>${err.message}</h1>`) })" }],
 ["js-taint", 0, "express handler, json", { "a.js": "const express=require('express');const app=express()\napp.get('/a',(req,res)=>{ throw new Error('no page ' + req.query.x) })\napp.use((err, req, res, next) => { res.status(500).json({ message: err.message }) })" }],
 ["js-taint", 1, "next(error), other file", { "a.js": "const express=require('express');const router=express.Router()\nrouter.get('/a',(req,res,next)=>{ next(new Error('no page ' + req.query.x)) })\nmodule.exports = router", "errors.js": "module.exports = function (err, req, res, next) { res.status(500).send('<h1>' + err.message + '</h1>') }" }],
 ["js-taint", 1, "koa middleware", { "a.js": "const Koa=require('koa');const app=new Koa()\napp.use(async (ctx, next) => { try { await next() } catch (err) { ctx.body = `<p>${err.message}</p>` } })\napp.use(async (ctx) => { throw new Error(`Invalid <code>brief=${ctx.query.brief}</code>`) })" }],
 ["py-taint", 1, "local", { "a.py": "from flask import Flask, request\napp = Flask(__name__)\n@app.route('/a')\ndef a():\n    try:\n        raise ValueError('bad ' + request.args.get('x'))\n    except ValueError as e:\n        return '<p>' + str(e) + '</p>'\n" }],
 ["py-taint", 0, "another type", { "a.py": "from flask import Flask, request\napp = Flask(__name__)\n@app.route('/a')\ndef a():\n    try:\n        raise ValueError('bad ' + request.args.get('x'))\n    except KeyError as e:\n        return '<p>' + str(e) + '</p>'\n" }],
 ["py-taint", 1, "helper", { "a.py": "from flask import Flask, request\napp = Flask(__name__)\ndef check(v):\n    if not v.ok:\n        raise ValueError(f'bad {v}')\n@app.route('/a')\ndef a():\n    try:\n        check(request.args.get('x'))\n    except Exception as e:\n        return f'<p>{e}</p>'\n" }],
 ["py-taint", 0, "helper escaped", { "a.py": "from flask import Flask, request\nfrom markupsafe import escape\napp = Flask(__name__)\ndef check(v):\n    if not v.ok:\n        raise ValueError(f'bad {v}')\n@app.route('/a')\ndef a():\n    try:\n        check(request.args.get('x'))\n    except Exception as e:\n        return f'<p>{escape(str(e))}</p>'\n" }],
 ["py-taint", 1, "errorhandler", { "a.py": "from flask import Flask, request\napp = Flask(__name__)\n@app.errorhandler(ValueError)\ndef broken(e):\n    return f'<h1>{e}</h1>', 500\n@app.route('/a')\ndef a():\n    raise ValueError('bad ' + request.args.get('x'))\n" }],
 ["php-taint", 1, "local", { "a.php": "<?php\ntry { throw new Exception('bad ' . $_GET['x']); } catch (Exception $e) { echo $e->getMessage(); }" }],
 ["php-taint", 0, "escaped", { "a.php": "<?php\ntry { throw new Exception('bad ' . $_GET['x']); } catch (Exception $e) { echo htmlspecialchars($e->getMessage()); }" }],
 ["php-taint", 0, "another type", { "a.php": "<?php\ntry { throw new InvalidArgumentException('bad ' . $_GET['x']); } catch (PDOException $e) { echo $e->getMessage(); }" }],
 ["php-taint", 0, "own text", { "a.php": "<?php\ntry { f($_GET['x']); throw new Exception('bad'); } catch (Exception $e) { echo $e->getMessage(); }" }],
 ["php-taint", 1, "helper", { "a.php": "<?php\nfunction load($p) { if (!is_file($p)) { throw new RuntimeException(\"No such page: $p\"); } return 1; }\ntry { load($_GET['p']); } catch (\\Exception $e) { echo '<p>' . $e->getMessage() . '</p>'; }" }],
 ["php-taint", 1, "two deep, method", { "a.php": "<?php\nclass A { function one($p) { throw new NotFound(\"No $p\"); } function two($q) { return $this->one($q); } }\n$a = new A(); try { $a->two($_GET['p']); } catch (NotFound $e) { die($e->getMessage()); }" }],
]

describe("exceptions", () => {
  it.each(T)("%s %s %s", async (id, want, _name, files) => {
    const scanner = addonScanners.find((x) => x.id === id)!
    const got = await scanner.run({
      files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? null,
      log: () => {}, git: { blameAgeDays: async () => 0 },
    } as never)
    expect(got.map((i) => i.rule)).toEqual(want ? [`${id}-xss`] : [])
  })
})
