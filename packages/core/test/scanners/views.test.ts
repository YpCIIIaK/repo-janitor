import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src"

/**
 * A controller hands a value to a template, and the template prints it without escaping.
 * Each row: engine, whether it must be reported, name, files.
 */
const js = (call: string) => `const express = require('express'); const app = express()\napp.get('/a', (req, res) => { const x = req.query.x; ${call} })\n`
const py = (body: string) => `from flask import request, render_template\nfrom django.shortcuts import render\n${body}`
const php = (b: string) => `<?php\nclass PostController extends Controller {\n function index($request) {\n $x = $_GET['x'];\n ${b}\n }\n}\n`
const T: [string, number, string, Record<string, string>][] = [
 ["js-taint", 1, "ejs", { "a.js": js("res.render('post', { body: x })"), "views/post.ejs": "<p><%- body %></p>" }],
 ["js-taint", 0, "ejs escaped", { "a.js": js("res.render('post', { body: x })"), "views/post.ejs": "<p><%= body %></p>" }],
 ["js-taint", 0, "ejs other", { "a.js": js("res.render('post', { body: x, a: 1 })"), "views/post.ejs": "<p><%- a %></p>" }],
 ["js-taint", 1, "ejs include", { "a.js": js("res.render('post', { body: x })"), "views/post.ejs": "<%- include('part/one') %>", "views/part/one.ejs": "<%- body %>" }],
 ["js-taint", 1, "ejs spread", { "a.js": js("res.render('post', { ...req.body })"), "views/post.ejs": "<%- body %>" }],
 ["js-taint", 1, "hbs", { "a.js": js("res.render('post', { body: x })"), "views/post.hbs": "<p>{{{body}}}</p>" }],
 ["js-taint", 0, "hbs escaped", { "a.js": js("res.render('post', { body: x })"), "views/post.hbs": "<p>{{body}}</p>" }],
 ["js-taint", 1, "hbs each", { "a.js": js("res.render('post', { posts: [{ body: x }] })"), "views/post.hbs": "{{#each posts}}<p>{{{body}}}</p>{{/each}}" }],
 ["js-taint", 1, "pug", { "a.js": js("res.render('post', { body: x })"), "views/post.pug": "div\n  p!= body" }],
 ["js-taint", 1, "pug !{}", { "a.js": js("res.render('post', { p: { body: x } })"), "views/post.pug": "div\n  p a !{p.body}" }],
 ["js-taint", 0, "pug escaped", { "a.js": js("res.render('post', { body: x })"), "views/post.pug": "div\n  p= body\n  p #{body}" }],
 ["js-taint", 1, "njk", { "a.js": js("res.render('post.njk', { body: x })"), "views/post.njk": "{{ body | safe }}" }],
 ["py-taint", 1, "flask", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', body=x)\n`), "templates/post.html": "<p>{{ body|safe }}</p>" }],
 ["py-taint", 0, "flask escaped", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', body=x)\n`), "templates/post.html": "<p>{{ body }}</p>" }],
 ["py-taint", 1, "flask kwargs", { "a.py": py(`@app.route('/')\ndef a():\n    c = {'body': request.args.get('x')}\n    return render_template('post.html', **c)\n`), "templates/post.html": "<p>{{ body|safe }}</p>" }],
 ["py-taint", 1, "flask loop", { "a.py": py(`@app.route('/')\ndef a():\n    return render_template('post.html', rows=request.args.getlist('x'))\n`), "templates/post.html": "{% for r in rows %}<p>{{ r|safe }}</p>{% endfor %}" }],
 ["py-taint", 1, "flask extends", { "a.py": py(`@app.route('/')\ndef a():\n    return render_template('post.html', title=request.args.get('x'))\n`), "templates/post.html": "{% extends 'base.html' %}", "templates/base.html": "{% autoescape false %}{{ title }}{% endautoescape %}" }],
 ["py-taint", 1, "django", { "a.py": py(`def a(request):\n    x = request.GET.get('x')\n    return render(request, 'blog/post.html', {'body': x})\n`), "blog/templates/blog/post.html": "<p>{{ body|safe }}</p>" }],
 ["py-taint", 0, "django bleach", { "a.py": "import bleach\n" + py(`def a(request):\n    x = bleach.clean(request.GET.get('x'))\n    return render(request, 'blog/post.html', {'body': x})\n`), "blog/templates/blog/post.html": "<p>{{ body|safe }}</p>" }],
 ["py-taint", 1, "fastapi", { "a.py": `from fastapi import FastAPI, Request\napp = FastAPI()\n@app.get('/a')\ndef a(request: Request, q: str):\n    return templates.TemplateResponse('post.html', {'request': request, 'body': q})\n`, "templates/post.html": "<p>{{ body|safe }}</p>" }],
 ["php-taint", 1, "blade", { "a.php": php("return view('posts.show', ['body' => $x]);"), "resources/views/posts/show.blade.php": "<p>{!! $body !!}</p>" }],
 ["php-taint", 0, "blade escaped", { "a.php": php("return view('posts.show', ['body' => $x]);"), "resources/views/posts/show.blade.php": "<p>{{ $body }}</p>" }],
 ["php-taint", 0, "blade nl2br(e())", { "a.php": php("return view('posts.show', ['body' => $x]);"), "resources/views/posts/show.blade.php": "<p>{!! nl2br(e($body)) !!}</p>" }],
 ["php-taint", 1, "blade compact", { "a.php": php("return view('posts.show', compact('x'));"), "resources/views/posts/show.blade.php": "<p>{!! $x !!}</p>" }],
 ["php-taint", 1, "blade with", { "a.php": php("return view('posts.show')->with('body', $x);"), "resources/views/posts/show.blade.php": "<p>{!! $body !!}</p>" }],
 ["php-taint", 1, "twig", { "a.php": php("return $this->render('post/show.html.twig', ['body' => $x]);"), "templates/post/show.html.twig": "<p>{{ body|raw }}</p>" }],
 ["php-taint", 0, "twig nl2br", { "a.php": php("return $this->render('post/show.html.twig', ['body' => $x]);"), "templates/post/show.html.twig": "<p>{{ body|nl2br }}{{ body|e|raw }}</p>" }],
 ["php-taint", 1, "yii", { "controllers/PostController.php": php("return $this->render('index', ['body' => $x]);"), "views/post/index.php": "<p><?= $body ?></p>" }],
 ["php-taint", 0, "yii escaped", { "controllers/PostController.php": php("return $this->render('index', ['body' => $x]);"), "views/post/index.php": "<p><?= Html::encode($body) ?></p>" }],
 ["php-taint", 0, "yii other", { "controllers/PostController.php": php("return $this->render('index', ['body' => $x, 'a' => 1]);"), "views/post/index.php": "<p><?= $a ?></p>" }],
 ["php-taint", 1, "ci", { "application/controllers/Post.php": php("$data['body'] = $x; $this->load->view('post/one', $data);"), "application/views/post/one.php": "<p><?php echo $body; ?></p>" }],
 ["py-taint", 1, "bad request", { "a.py": "from django.http import HttpResponseBadRequest\ndef a(request):\n    x = request.POST.get('x')\n    return HttpResponseBadRequest('Invalid lexer \"%s\" given' % x)\n" }],
 ["py-taint", 0, "bad request, escaped", { "a.py": "from django.http import HttpResponseBadRequest\nfrom django.utils.html import escape\ndef a(request):\n    x = request.POST.get('x')\n    return HttpResponseBadRequest(f'Invalid lexer \"{escape(x)}\" given')\n" }],
 ["py-taint", 1, "% locals()", { "a.py": "def a(request):\n    name = request.values.get('pagename', '')\n    other = 1\n    request.write(u'<input value=\"%(name)s\">%(other)s' % locals())\n" }],
 ["py-taint", 0, "% locals(), another name", { "a.py": "def a(request):\n    name = request.values.get('pagename', '')\n    name_escaped = escape(name)\n    request.write(u'<input value=\"%(name_escaped)s\">' % locals())\n" }],
 ["py-taint", 1, "format(**locals())", { "a.py": "from django.http import HttpResponse\ndef a(request):\n    name = request.GET.get('pagename', '')\n    return HttpResponse('<b>{name}</b>'.format(**locals()))\n" }],
 ["py-taint", 0, "format(**locals()), another", { "a.py": "from django.http import HttpResponse\ndef a(request):\n    name = request.GET.get('pagename', '')\n    b = 1\n    return HttpResponse('<b>{b}</b>'.format(**locals()))\n" }],
 ["py-taint", 1, "link", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<a href="{{ x }}">Cancel</a>` }],
 ["py-taint", 0, "part of a link", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<a href="/users/{{ x }}">u</a><a href="/a?next={{ x }}">b</a>` }],
 ["py-taint", 0, "link, our own path", { "a.py": py(`@app.route('/')\ndef a():\n    x = '/users/' + request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<a href="{{ x }}">u</a>` }],
 ["py-taint", 0, "link, checked", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    if not is_safe_url(x):\n        x = '/'\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<a href="{{ x }}">u</a>` }],
 ["py-taint", 0, "stylesheet, image, attribute", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<link href="{{ x }}"><img src="{{ x }}"><p title="{{ x }}">{{ x }}</p>` }],
 ["py-taint", 1, "onclick", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<button class="btn" onclick="location.href = '{{ x }}'; return false">Cancel</button>` }],
 ["py-taint", 0, "onclick, escapejs", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<button onclick="go('{{ x|escapejs }}')">Cancel</button>` }],
 ["py-taint", 1, "bare in a script", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<script>\nvar id = {{ x }};\n</script>` }],
 ["py-taint", 0, "quoted in a script, tojson", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<script>\nvar id = '{{ x }}'; var b = {{ x|tojson }};\n</script>` }],
 ["py-taint", 0, "after a script", { "a.py": py(`@app.route('/')\ndef a():\n    x = request.args.get('x')\n    return render_template('post.html', x=x)\n`), "templates/post.html": `<script>var a = 1</script>\n<p>id = {{ x }}</p>` }],
 ["py-taint", 1, "jinja without autoescape", { "a.py": "from flask import request\nfrom jinja2 import Environment, FileSystemLoader\nenv = Environment(loader=FileSystemLoader('t'))\n@app.route('/')\ndef a():\n    return env.get_template('post.html').render(x=request.args.get('x'))\n", "templates/post.html": "<p>{{ x }}</p>" }],
 ["py-taint", 0, "jinja with autoescape", { "a.py": "from flask import request\nfrom jinja2 import Environment, FileSystemLoader\nenv = Environment(loader=FileSystemLoader('t'), autoescape=True)\n@app.route('/')\ndef a():\n    return env.get_template('post.html').render(x=request.args.get('x'))\n", "templates/post.html": "<p>{{ x }}</p>" }],
 ["php-taint", 1, "blade link", { "a.php": php("return view('posts.show', ['x' => $x]);"), "resources/views/posts/show.blade.php": `<a href="{{ $x }}">b</a>` }],
 ["php-taint", 0, "blade link, our own path", { "a.php": php("return view('posts.show', ['x' => '/users/' . $x]);"), "resources/views/posts/show.blade.php": `<a href="{{ $x }}">b</a>` }],
 ["php-taint", 0, "blade url()", { "a.php": php("return view('posts.show', ['x' => $x]);"), "resources/views/posts/show.blade.php": `<a href="{{ url($x) }}">b</a><a href="{{ route('a') }}">{{ $x }}</a>` }],
 ["php-taint", 1, "blade onclick", { "a.php": php("return view('posts.show', ['x' => $x]);"), "resources/views/posts/show.blade.php": `<a onclick="go('{{ $x }}')">b</a>` }],
 ["js-taint", 1, "ejs link", { "a.js": js("res.render('post', { x: x })"), "views/post.ejs": `<a href="<%= x %>">b</a>` }],
 ["js-taint", 0, "ejs text", { "a.js": js("res.render('post', { x: x })"), "views/post.ejs": `<a href="/a"><%= x %></a>` }],
 ["js-taint", 0, "ejs link, our own path", { "a.js": js("res.render('post', { x: '/users/' + x })"), "views/post.ejs": `<a href="<%= x %>">b</a>` }],
 ["js-taint", 1, "hbs link", { "a.js": js("res.render('post', { x: x })"), "views/post.hbs": `<a class="b" href="{{x}}">b</a>` }],
 ["js-taint", 1, "pug link", { "a.js": js("res.render('post', { x: x })"), "views/post.pug": `div\n  a.btn(href=x) b` }],
 ["js-taint", 0, "pug stylesheet", { "a.js": js("res.render('post', { x: x })"), "views/post.pug": `link(rel="stylesheet", href=x)` }],
 ["py-taint", 1, "where a script will go", { "a.py": "from flask import request, render_template\n@app.route('/login')\ndef login():\n    args = {'redirect_url': request.args.get('redirect'), 'b': 1}\n    return render_template('login.jinja2', **args)\n", "templates/login.jinja2": `<script>\nvar REDIRECT_URL = "{{ redirect_url|e }}";\n</script>` }],
 ["py-taint", 1, "a helper that looks at the site only", { "a.py": "from flask import request, render_template\ndef get_safe_url(url):\n    if urlparse(url).netloc not in ['', request.host]:\n        return '/'\n    return url\n@app.route('/a')\ndef a():\n    return render_template('a.html', origin=get_safe_url(request.values.get('origin')))\n", "templates/a.html": `<button onclick="location.href = '{{ origin }}'">Cancel</button>` }],
 ["py-taint", 0, "a link of a record, found by a page number", { "a.py": "from flask import request, render_template\n@app.route('/a')\ndef a():\n    q = request.args.get('q')\n    users = db.paginate(User.query, q)\n    return render_template('a.html', users=users)\n", "templates/a.html": `{% for user in users.items %}<a href="{{ user.url }}">u</a>{% endfor %}` }],
 ["py-taint", 0, "a number by type", { "a.py": "from flask import request, render_template\n@app.route('/a')\ndef a():\n    return render_template('a.html', x=request.args.get('x', 1, type=int))\n", "templates/a.html": `<script>\nvar x = {{ x }};\n</script>` }],
 ["py-taint", 1, "text by type", { "a.py": "from flask import request, render_template\n@app.route('/a')\ndef a():\n    return render_template('a.html', x=request.args.get('x', '', type=str))\n", "templates/a.html": `<script>\nvar x = {{ x }};\n</script>` }],
]

describe("templates", () => {
  it.each(T)("%s %s %s", async (id, want, _name, files) => {
    const scanner = addonScanners.find((x) => x.id === id)!
    const got = await scanner.run({
      files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? null,
      log: () => {}, git: { blameAgeDays: async () => 0 },
    } as never)
    expect(got.map((i) => i.rule)).toEqual(want ? [`${id}-xss`] : [])
  })
})

it("a redirect address checked together with its client is a low finding", async () => {
  const src = (check: string) => `from flask import request, redirect\n@app.route('/a')\ndef a():\n    redirect_uri = request.args.get('redirect_uri')\n${check}    return redirect(redirect_uri)\n`
  const conf = async (content: string) => {
    const s = addonScanners.find((x) => x.id === "py-taint")!
    return (await s.run({ files: ["a.py"], readFile: async () => content, fileSize: async () => content.length, log: () => {}, git: { blameAgeDays: async () => 0 } } as never)).map((i) => i.confidence)
  }
  expect(await conf(src(""))).toEqual(["high"])
  expect(await conf(src("    if not _validate_authorize_redirect_uri(session, client_id, redirect_uri):\n        abort(400)\n"))).toEqual(["low"])
})
