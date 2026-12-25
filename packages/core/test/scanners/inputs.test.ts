import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index.js"
import type { ScanContext } from "../../src/types.js"

/**
 * Every way a popular framework hands an app what a visitor sent, each with the same shell sink.
 * A form an engine does not know is a whole class of apps it is blind in.
 */
type Forms = Record<string, string | Record<string, string>>

const J = (b: string, pre = "") => `import { execSync } from 'node:child_process'\n${pre}\n${b}`
const js: Forms = {
  express_router: J("const router = require('express').Router()\nrouter.route('/a').post((req, res) => { execSync('ls ' + req.body.x) })"),
  express_ctrl_file: { "routes.js": "const c = require('./ctrl')\nrouter.get('/a/:id', c.show)", "ctrl.js": "const { execSync } = require('child_process')\nexports.show = async (req, res) => { execSync('ls ' + req.params.id) }" },
  express_destruct: J("app.post('/a', async ({ body: { x } }, res) => { execSync('ls ' + x) })"),
  express_reqparam: J("app.get('/a', (req, res) => { execSync('ls ' + req.param('x')) })"),
  express_file: J("app.post('/a', up.single('f'), (req, res) => { execSync('ls ' + req.file.originalname) })"),
  express_middleware_store: J("app.use((req, res, next) => { req.target = req.query.t; next() })\napp.get('/a', (req, res) => { execSync('ls ' + req.target) })"),
  express_locals: J("app.use((req, res, next) => { res.locals.dir = req.query.t; next() })\napp.get('/a', (req, res) => { execSync('ls ' + res.locals.dir) })"),
  fastify: J("fastify.get('/a', async (request, reply) => { execSync('ls ' + request.query.x) })"),
  fastify_obj: J("fastify.route({ method: 'GET', url: '/a', handler: async (request, reply) => { execSync('ls ' + request.params.x) } })"),
  koa: J("router.post('/a', async (ctx) => { execSync('ls ' + ctx.request.body.x) })"),
  koa_query: J("router.get('/a', async (ctx) => { const { x } = ctx.query; execSync('ls ' + x) })"),
  hapi: J("server.route({ method: 'GET', path: '/a', handler: (request, h) => { return execSync('ls ' + request.payload.x) } })"),
  hono: J("app.get('/a/:x', (c) => { execSync('ls ' + c.req.param('x')); return c.text('') })"),
  hono_json: J("app.post('/a', async (c) => { const b = await c.req.json(); execSync('ls ' + b.x) })"),
  hono_valid: J("app.post('/a', zValidator('json', s), async (c) => { const b = c.req.valid('json'); execSync('ls ' + b.x) })"),
  next_pages: { "pages/api/a.ts": J("export default function handler(req: NextApiRequest, res: NextApiResponse) { execSync('ls ' + req.query.x) }") },
  next_app: { "app/api/a/route.ts": J("export async function POST(request: Request) { const { x } = await request.json(); execSync('ls ' + x) }") },
  next_app_url: { "app/api/a/route.ts": J("export async function GET(req: NextRequest) { const x = req.nextUrl.searchParams.get('x'); execSync('ls ' + x) }") },
  next_app_url2: { "app/api/a/route.ts": J("export async function GET(request: Request) { const { searchParams } = new URL(request.url); execSync('ls ' + searchParams.get('x')) }") },
  next_app_params: { "app/api/[id]/route.ts": J("export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) { const { id } = await params; execSync('ls ' + id) }") },
  next_app_form: { "app/api/a/route.ts": J("export async function POST(request: Request) { const f = await request.formData(); execSync('ls ' + f.get('x')) }") },
  next_action: { "app/actions.ts": "'use server'\n" + J("export async function save(formData: FormData) { execSync('ls ' + formData.get('x')) }") },
  next_action_arg: { "app/actions.ts": "'use server'\n" + J("export async function save(name: string) { execSync('ls ' + name) }") },
  next_page: { "app/a/page.tsx": J("export default async function Page({ searchParams }) { const { x } = await searchParams; execSync('ls ' + x) }") },
  nest: J("@Controller('a') export class A { @Get(':id') show(@Param('id') id: string) { execSync('ls ' + id) } }"),
  nest_body: J("@Controller('a') export class A { @Post() show(@Body() dto: CreateDto) { execSync('ls ' + dto.name) } }"),
  nest_service: { "a.controller.ts": "import { S } from './a.service'\n@Controller('a') export class A { constructor(private readonly s: S) {} @Post() show(@Body() dto: CreateDto) { return this.s.go(dto.name) } }", "a.service.ts": J("@Injectable() export class S { go(name: string) { execSync('ls ' + name) } }") },
  remix: { "app/routes/a.tsx": J("export async function action({ request }) { const f = await request.formData(); execSync('ls ' + f.get('x')) }") },
  remix_params: { "app/routes/a.$id.tsx": J("export const loader = async ({ params }: LoaderFunctionArgs) => { execSync('ls ' + params.id) }") },
  sveltekit: { "src/routes/a/+server.ts": J("export const GET: RequestHandler = async ({ url }) => { execSync('ls ' + url.searchParams.get('x')) }") },
  sveltekit_action: { "src/routes/a/+page.server.ts": J("export const actions = { default: async ({ request }) => { const d = await request.formData(); execSync('ls ' + d.get('x')) } }") },
  sveltekit_event: { "src/routes/a/+server.ts": J("export async function POST(event) { const b = await event.request.json(); execSync('ls ' + b.x) }") },
  astro: { "src/pages/api/a.ts": J("export const POST: APIRoute = async ({ request }) => { const b = await request.json(); execSync('ls ' + b.x) }") },
  h3: { "server/api/a.post.ts": J("export default defineEventHandler(async (event) => { const b = await readBody(event); execSync('ls ' + b.x) })") },
  elysia: J("new Elysia().get('/a', ({ query }) => { execSync('ls ' + query.x) })"),
  elysia_body: J("const app = new Elysia()\napp.post('/a', ({ body }) => { execSync('ls ' + body.x) })"),
  lambda: J("exports.handler = async (event) => { execSync('ls ' + event.queryStringParameters.x) }"),
  lambda_body: J("export const handler = async (event) => { const b = JSON.parse(event.body); execSync('ls ' + b.x) }"),
  trpc: J("export const r = router({ a: publicProcedure.input(z.object({ x: z.string() })).mutation(async ({ input }) => { execSync('ls ' + input.x) }) })"),
  graphql: J("const resolvers = { Query: { a: async (_, args) => { execSync('ls ' + args.x) } } }\nnew ApolloServer({ typeDefs, resolvers })"),
  graphql_destr: J("const resolvers = { Mutation: { a: async (_, { x }, ctx) => { execSync('ls ' + x) } } }\nnew ApolloServer({ typeDefs, resolvers })"),
  nest_graphql: J("@Resolver() export class A { @Mutation(() => String) a(@Args('x') x: string) { execSync('ls ' + x) } }"),
  socketio: J("io.on('connection', (socket) => { socket.on('cmd', (data) => { execSync('ls ' + data.x) }) })"),
  ws: J("wss.on('connection', (ws) => { ws.on('message', (raw) => { const m = JSON.parse(raw); execSync('ls ' + m.x) }) })"),
  bun: J("Bun.serve({ async fetch(req) { const u = new URL(req.url); execSync('ls ' + u.searchParams.get('x')) } })"),
  deno: J("Deno.serve(async (req) => { const b = await req.json(); execSync('ls ' + b.x) })"),
  worker: J("export default { async fetch(request, env) { const u = new URL(request.url); execSync('ls ' + u.searchParams.get('x')) } }"),
  http: J("http.createServer((req, res) => { const q = url.parse(req.url, true).query; execSync('ls ' + q.x) })"),
  adonis: J("export default class A { async show({ request, params }: HttpContext) { execSync('ls ' + request.input('x')) } }"),
  sails: { "api/controllers/A.js": J("module.exports = { show: function (req, res) { execSync('ls ' + req.param('x')) } }") },
  strapi: J("module.exports = { async find(ctx) { execSync('ls ' + ctx.params.id) } }"),
  meteor: J("Meteor.methods({ 'a'(x) { execSync('ls ' + x) } })"),
  azure: J("module.exports = async function (context, req) { execSync('ls ' + req.query.x) }"),
  azure4: J("app.http('a', { methods: ['GET'], handler: async (request, context) => { execSync('ls ' + request.query.get('x')) } })"),
  firebase: J("exports.a = functions.https.onRequest((req, res) => { execSync('ls ' + req.query.x) })"),
  firebase_call: J("const functions = require('firebase-functions')\nexports.a = functions.https.onCall((data, context) => { execSync('ls ' + data.x) })"),
  firebase_v2: J("import { onCall } from 'firebase-functions/v2/https'\nexport const a = onCall(async (request) => { execSync('ls ' + request.data.x) })"),
  mcp: J("server.tool('a', { x: z.string() }, async ({ x }) => { execSync('ls ' + x) })"),
  mcp_reg: J("server.registerTool('a', { inputSchema: { x: z.string() } }, async ({ x }) => { execSync('ls ' + x) })"),
  mcp_request: J("server.setRequestHandler(CallToolRequestSchema, async (request) => { const { arguments: a } = request.params; execSync('ls ' + a.x) })"),
  tsoa: J("@Route('a') export class A extends Controller { @Get('{id}') public async g(@Path() id: string) { execSync('ls ' + id) } }"),
  routing_ctrl: J("@JsonController() export class A { @Post('/a') g(@Body() b: any, @QueryParam('x') x: string) { execSync('ls ' + x) } }"),
  oak: J("router.post('/a', async (ctx) => { const b = await ctx.request.body.json(); execSync('ls ' + b.x) })"),
  polka_url: J("app.get('/a', (req, res) => { const q = new URLSearchParams(req.url.split('?')[1]); execSync('ls ' + q.get('x')) })"),
  wrapper: { "app/api/a/route.ts": J("export const POST = withAuth(async (req) => { const b = await req.json(); execSync('ls ' + b.x) })") },
  async_handler: J("export const go = asyncHandler(async (req, res) => { const { x } = req.body; execSync('ls ' + x) })"),
  zod_parse: J("app.post('/a', (req, res) => { const d = schema.parse(req.body); execSync('ls ' + d.x) })", "const schema = z.object({ x: z.string() })"),
  express_validator: J("app.post('/a', (req, res) => { const d = matchedData(req); execSync('ls ' + d.x) })"),
  busboy: J("app.post('/a', (req, res) => { const bb = busboy({ headers: req.headers }); bb.on('field', (name, val) => { execSync('ls ' + val) }); req.pipe(bb) })"),
}
const P = (b: string, pre = "") => `import os\n${pre}\n${b}\n`
const py: Forms = {
  flask: P("@app.route('/a')\ndef a():\n    os.system('ls ' + request.args.get('x'))", "from flask import request"),
  flask_json: P("@bp.post('/a')\ndef a():\n    d = request.get_json()\n    os.system('ls ' + d['x'])", "from flask import request"),
  flask_view: P("class A(MethodView):\n    def get(self, name):\n        os.system('ls ' + name)\napp.add_url_rule('/a/<name>', view_func=A.as_view('a'))", "from flask.views import MethodView"),
  flask_rest: P("class A(Resource):\n    def post(self):\n        a = parser.parse_args()\n        os.system('ls ' + a['x'])\napi.add_resource(A, '/a')", "from flask_restful import Resource, reqparse\nparser = reqparse.RequestParser()"),
  flask_route: P("@app.route('/a/<name>')\ndef a(name):\n    os.system('ls ' + name)", "from flask import Flask"),
  flask_values: P("@app.route('/a')\ndef a():\n    os.system('ls ' + request.values['x'])", "from flask import request"),
  flask_before: P("@app.before_request\ndef b():\n    g.x = request.args.get('x')\n@app.route('/a')\ndef a():\n    os.system('ls ' + g.x)", "from flask import request, g"),
  django: P("def a(request):\n    os.system('ls ' + request.GET.get('x'))", "from django.http import HttpResponse"),
  django_cbv: P("class A(View):\n    def post(self, request, *args, **kwargs):\n        os.system('ls ' + request.POST['x'])", "from django.views import View"),
  django_kwargs: P("class A(View):\n    def get(self, request, **kwargs):\n        os.system('ls ' + self.kwargs['x'])", "from django.views import View"),
  django_urlarg: { "urls.py": "from django.urls import path\nfrom . import views\nurlpatterns = [path('a/<str:name>/', views.a)]\n", "views.py": P("def a(request, name):\n    os.system('ls ' + name)", "from django.shortcuts import render") },
  django_form: P("def a(request):\n    f = AForm(request.POST)\n    if f.is_valid():\n        os.system('ls ' + f.cleaned_data['x'])", "from django import forms\nclass AForm(forms.Form):\n    x = forms.CharField()"),
  django_body: P("def a(request):\n    d = json.loads(request.body)\n    os.system('ls ' + d['x'])", "import json\nfrom django.http import JsonResponse"),
  drf: P("class A(APIView):\n    def post(self, request):\n        os.system('ls ' + request.data['x'])", "from rest_framework.views import APIView"),
  drf_serializer: P("class A(APIView):\n    def post(self, request):\n        s = ASerializer(data=request.data)\n        s.is_valid(raise_exception=True)\n        os.system('ls ' + s.validated_data['x'])", "from rest_framework.views import APIView\nfrom rest_framework import serializers\nclass ASerializer(serializers.Serializer):\n    x = serializers.CharField()"),
  drf_action: P("class A(ViewSet):\n    @action(detail=True, methods=['post'])\n    def go(self, request, pk=None):\n        os.system('ls ' + pk)", "from rest_framework.viewsets import ViewSet\nfrom rest_framework.decorators import action"),
  fastapi: P("@app.get('/a')\ndef a(x: str):\n    os.system('ls ' + x)", "from fastapi import FastAPI\napp = FastAPI()"),
  fastapi_model: P("class M(BaseModel):\n    x: str\n@router.post('/a')\nasync def a(m: M):\n    os.system('ls ' + m.x)", "from fastapi import APIRouter\nfrom pydantic import BaseModel\nrouter = APIRouter()"),
  fastapi_request: P("@app.post('/a')\nasync def a(request: Request):\n    d = await request.json()\n    os.system('ls ' + d['x'])", "from fastapi import FastAPI, Request"),
  fastapi_annot: P("@app.get('/a')\ndef a(x: Annotated[str | None, Query()] = None):\n    os.system('ls ' + x)", "from fastapi import FastAPI, Query\nfrom typing import Annotated"),
  fastapi_depends: P("def params(x: str = Query(...)):\n    return x\n@app.get('/a')\ndef a(p: str = Depends(params)):\n    os.system('ls ' + p)", "from fastapi import FastAPI, Query, Depends"),
  fastapi_upload: P("@app.post('/a')\nasync def a(file: UploadFile = File(...)):\n    os.system('ls ' + file.filename)", "from fastapi import FastAPI, UploadFile, File"),
  fastapi_ws: P("@app.websocket('/ws')\nasync def a(ws: WebSocket):\n    d = await ws.receive_json()\n    os.system('ls ' + d['x'])", "from fastapi import FastAPI, WebSocket"),
  starlette: P("async def a(request):\n    x = request.query_params['x']\n    os.system('ls ' + x)\napp = Starlette(routes=[Route('/a', a)])", "from starlette.applications import Starlette\nfrom starlette.routing import Route"),
  aiohttp: P("async def a(request):\n    d = await request.json()\n    os.system('ls ' + d['x'])\napp.router.add_post('/a', a)", "from aiohttp import web"),
  aiohttp_match: P("@routes.get('/a/{x}')\nasync def a(request):\n    os.system('ls ' + request.match_info['x'])", "from aiohttp import web"),
  aiohttp_query: P("@routes.get('/a')\nasync def a(request):\n    os.system('ls ' + request.rel_url.query['x'])", "from aiohttp import web"),
  tornado: P("class A(tornado.web.RequestHandler):\n    def get(self):\n        os.system('ls ' + self.get_argument('x'))", "import tornado.web"),
  tornado_arg: P("class A(RequestHandler):\n    def get(self, name):\n        os.system('ls ' + name)\napp = Application([(r'/a/(.*)', A)])", "from tornado.web import RequestHandler, Application"),
  bottle: P("@route('/a')\ndef a():\n    os.system('ls ' + request.query.x)", "from bottle import route, request"),
  bottle_forms: P("@app.post('/a')\ndef a():\n    os.system('ls ' + bottle.request.forms.get('x'))", "import bottle"),
  cherrypy: P("class A:\n    @cherrypy.expose\n    def a(self, x):\n        os.system('ls ' + x)", "import cherrypy"),
  pyramid: P("@view_config(route_name='a')\ndef a(request):\n    os.system('ls ' + request.params['x'])", "from pyramid.view import view_config"),
  sanic: P("@app.get('/a')\nasync def a(request):\n    os.system('ls ' + request.args.get('x'))", "from sanic import Sanic"),
  falcon: P("class A:\n    def on_get(self, req, resp):\n        os.system('ls ' + req.get_param('x'))\napp.add_route('/a', A())", "import falcon"),
  falcon_media: P("class A:\n    def on_post(self, req, resp):\n        os.system('ls ' + req.media['x'])\napp.add_route('/a', A())", "import falcon"),
  quart: P("@app.route('/a')\nasync def a():\n    d = await request.get_json()\n    os.system('ls ' + d['x'])", "from quart import request"),
  litestar: P("@get('/a')\nasync def a(x: str) -> str:\n    os.system('ls ' + x)", "from litestar import get"),
  ninja: P("@api.get('/a')\ndef a(request, x: str):\n    os.system('ls ' + x)", "from ninja import NinjaAPI\napi = NinjaAPI()"),
  http_server: P("class H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        q = parse_qs(urlparse(self.path).query)\n        os.system('ls ' + q['x'][0])", "from http.server import BaseHTTPRequestHandler\nfrom urllib.parse import urlparse, parse_qs"),
  http_post: P("class H(BaseHTTPRequestHandler):\n    def do_POST(self):\n        d = json.loads(self.rfile.read(int(self.headers['Content-Length'])))\n        os.system('ls ' + d['x'])", "import json\nfrom http.server import BaseHTTPRequestHandler"),
  lambda_: P("def lambda_handler(event, context):\n    os.system('ls ' + event['queryStringParameters']['x'])"),
  lambda_body: P("def handler(event, context):\n    d = json.loads(event['body'])\n    os.system('ls ' + d['x'])", "import json"),
  gcf: P("@functions_framework.http\ndef a(request):\n    d = request.get_json(silent=True)\n    os.system('ls ' + d['x'])", "import functions_framework"),
  graphene: P("class Q(graphene.ObjectType):\n    def resolve_a(self, info, x):\n        os.system('ls ' + x)", "import graphene"),
  strawberry: P("@strawberry.type\nclass Q:\n    @strawberry.field\n    def a(self, x: str) -> str:\n        os.system('ls ' + x)", "import strawberry"),
  socketio: P("@socketio.on('a')\ndef a(data):\n    os.system('ls ' + data['x'])", "from flask_socketio import SocketIO"),
  websockets: P("async def h(ws):\n    async for m in ws:\n        d = json.loads(m)\n        os.system('ls ' + d['x'])\nwebsockets.serve(h, 'a', 1)", "import json\nimport websockets"),
  mcp: P("@mcp.tool()\ndef a(x: str) -> str:\n    os.system('ls ' + x)", "from mcp.server.fastmcp import FastMCP\nmcp = FastMCP('a')"),
  streamlit: P("x = st.text_input('a')\nif st.button('b'):\n    os.system('ls ' + x)", "import streamlit as st"),
  gradio: P("def go(x):\n    os.system('ls ' + x)\ngr.Interface(fn=go, inputs='text', outputs='text')", "import gradio as gr"),
  celery: P("@app.task\ndef a(x):\n    os.system('ls ' + x)\n@web.route('/a')\ndef b():\n    a.delay(request.args['x'])", "from celery import Celery\nfrom flask import request"),
  odoo: P("class A(http.Controller):\n    @http.route('/a', type='json', auth='public')\n    def a(self, x, **kw):\n        os.system('ls ' + x)", "from odoo import http"),
  frappe: P("@frappe.whitelist()\ndef a(x):\n    os.system('ls ' + x)", "import frappe"),
  frappe_form: P("@frappe.whitelist()\ndef a():\n    os.system('ls ' + frappe.form_dict.x)", "import frappe"),
  webpy: P("class A:\n    def GET(self):\n        i = web.input()\n        os.system('ls ' + i.x)", "import web"),
  webpy_data: P("class A:\n    def POST(self):\n        os.system('ls ' + web.data())", "import web"),
  cgi: P("f = cgi.FieldStorage()\nos.system('ls ' + f.getvalue('x'))", "import cgi"),
  jupyter: P("class A(APIHandler):\n    @tornado.web.authenticated\n    def post(self):\n        d = self.get_json_body()\n        os.system('ls ' + d['x'])", "import tornado\nfrom jupyter_server.base.handlers import APIHandler"),
}
const H = (b: string) => `<?php\n${b}\n`
const php: Forms = {
  get: H("system('ls ' . $_GET['x']);"), filter_input: H("$x = filter_input(INPUT_GET, 'x'); system('ls ' . $x);"), input: H("$d = json_decode(file_get_contents('php://input'), true); system('ls ' . $d['x']);"), header: H("system('ls ' . $_SERVER['HTTP_X_A']);"), getallheaders: H("$h = getallheaders(); system('ls ' . $h['X']);"), files: H("system('ls ' . $_FILES['f']['name']);"),
  laravel: H("use Illuminate\\Http\\Request;\nclass A extends Controller { public function s(Request $request) { system('ls ' . $request->input('x')); } }"), laravel_prop: H("use Illuminate\\Http\\Request;\nclass A extends Controller { public function s(Request $request) { system('ls ' . $request->name); } }"), laravel_helper: H("class A extends Controller { public function s() { system('ls ' . request('x')); } }"), laravel_facade: H("use Illuminate\\Support\\Facades\\Input;\nclass A { function s() { system('ls ' . Input::get('x')); } }"), laravel_req_facade: H("use Illuminate\\Support\\Facades\\Request;\nclass A { function s() { system('ls ' . Request::input('x')); } }"), laravel_valid: H("use Illuminate\\Http\\Request;\nclass A extends Controller { public function s(Request $request) { $d = $request->validate(['x' => 'required|string']); system('ls ' . $d['x']); } }"), laravel_formreq: H("class A extends Controller { public function s(StoreRequest $request) { $d = $request->validated(); system('ls ' . $d['x']); } }"), laravel_all: H("use Illuminate\\Http\\Request;\nclass A extends Controller { public function s(Request $request) { $d = $request->all(); system('ls ' . $d['x']); } }"), laravel_route: { "routes/web.php": H("use App\\Http\\Controllers\\A;\nRoute::get('/a/{name}', [A::class, 's']);"), "app/Http/Controllers/A.php": H("namespace App\\Http\\Controllers;\nclass A extends Controller { public function s($name) { system('ls ' . $name); } }") }, laravel_this_req: H("use Illuminate\\Http\\Request;\nclass A extends Controller { private $request; function __construct(Request $request) { $this->request = $request; } public function s() { system('ls ' . $this->request->input('x')); } }"),
  symfony: H("use Symfony\\Component\\HttpFoundation\\Request;\nclass A extends AbstractController { public function s(Request $request) { system('ls ' . $request->query->get('x')); } }"), symfony_req: H("use Symfony\\Component\\HttpFoundation\\Request;\nclass A { public function s(Request $request) { system('ls ' . $request->request->get('x')); } }"), symfony_content: H("use Symfony\\Component\\HttpFoundation\\Request;\nclass A { public function s(Request $request) { $d = json_decode($request->getContent(), true); system('ls ' . $d['x']); } }"), symfony_toarray: H("use Symfony\\Component\\HttpFoundation\\Request;\nclass A { public function s(Request $request) { system('ls ' . $request->toArray()['x']); } }"), symfony_stack: H("use Symfony\\Component\\HttpFoundation\\RequestStack;\nclass A { function __construct(private RequestStack $requestStack) {} public function s() { $r = $this->requestStack->getCurrentRequest(); system('ls ' . $r->query->get('x')); } }"), symfony_form: H("use Symfony\\Component\\HttpFoundation\\Request;\nclass A extends AbstractController { public function s(Request $request) { $form = $this->createForm(X::class); $form->handleRequest($request); $d = $form->getData(); system('ls ' . $d['x']); } }"),
  psr7: H("use Psr\\Http\\Message\\ServerRequestInterface;\nclass A { public function __invoke(ServerRequestInterface $request, $response, array $args) { $q = $request->getQueryParams(); system('ls ' . $q['x']); } }"), psr7_body: H("use Psr\\Http\\Message\\ServerRequestInterface as Request;\nclass A { public function s(Request $request, $response) { $q = $request->getParsedBody(); system('ls ' . $q['x']); } }"), slim: H("$app->get('/a/{x}', function ($request, $response, $args) { system('ls ' . $args['x']); return $response; });"),
  codeigniter3: H("class A extends CI_Controller { function s() { system('ls ' . $this->input->post('x')); } }"), codeigniter4: H("class A extends BaseController { function s() { system('ls ' . $this->request->getPost('x')); } }"), codeigniter4_var: H("class A extends BaseController { function s() { system('ls ' . $this->request->getVar('x')); } }"), ci_seg: H("class A extends CI_Controller { function s($name) { system('ls ' . $name); } }"),
  yii: H("class A extends Controller { function actionS() { system('ls ' . Yii::$app->request->get('x')); } }"), yii1: H("class A extends CController { function actionS() { system('ls ' . Yii::app()->request->getParam('x')); } }"), cake: H("class A extends AppController { function s() { system('ls ' . $this->request->getQuery('x')); } }"), cake_data: H("class A extends AppController { function s() { system('ls ' . $this->request->getData('x')); } }"), cake2: H("class A extends AppController { function s() { system('ls ' . $this->request->data['x']); } }"), zend: H("class A extends AbstractActionController { function sAction() { system('ls ' . $this->params()->fromQuery('x')); } }"), zend1: H("class A extends Zend_Controller_Action { function sAction() { system('ls ' . $this->getRequest()->getParam('x')); } }"), zend1p: H("class A extends Zend_Controller_Action { function sAction() { system('ls ' . $this->_getParam('x')); } }"), phalcon: H("class A extends Phalcon\\Mvc\\Controller { function sAction() { system('ls ' . $this->request->getPost('x')); } }"), thinkphp: H("class A extends Controller { function s() { system('ls ' . input('post.x')); } }"), thinkphp_I: H("class A extends Controller { function s() { system('ls ' . I('x')); } }"), thinkphp_req: H("use think\\Request;\nclass A { function s(Request $request) { system('ls ' . $request->param('x')); } }"),
  joomla: H("$app = JFactory::getApplication(); $x = $app->input->getString('x'); system('ls ' . $x);"), joomla_raw: H("$x = JRequest::getVar('x'); system('ls ' . $x);"), joomla4: H("$x = Factory::getApplication()->getInput()->get('x', '', 'raw'); system('ls ' . $x);"), drupal: H("function a() { $x = \\Drupal::request()->query->get('x'); system('ls ' . $x); }"), prestashop: H("$x = Tools::getValue('x'); system('ls ' . $x);"), magento: H("class A extends Action { function execute() { system('ls ' . $this->getRequest()->getParam('x')); } }"), opencart: H("class ControllerA extends Controller { function index() { system('ls ' . $this->request->get['x']); } }"), moodle: H("$x = required_param('x', PARAM_RAW); system('ls ' . $x);"), wp_rest: H("register_rest_route('a/v1', '/x', ['callback' => 'cb']);\nfunction cb($request) { system('ls ' . $request->get_param('x')); }"), wp_rest_arr: H("register_rest_route('a/v1', '/x', ['callback' => 'cb']);\nfunction cb(WP_REST_Request $request) { $p = $request->get_json_params(); system('ls ' . $p['x']); }"), wp_unslash: H("add_action('wp_ajax_a', 'cb'); function cb() { $x = wp_unslash($_POST['x']); system('ls ' . $x); }"), typo3: H("$x = GeneralUtility::_GP('x'); system('ls ' . $x);"), typo3_12: H("class A extends ActionController { function s() { $x = $this->request->getArgument('x'); system('ls ' . $x); } }"), livewire: H("use Livewire\\Component;\nclass A extends Component { public $x; function s() { system('ls ' . $this->x); } }"), slim_param: H("$app->post('/a', function (Request $request, Response $response) { $x = $request->getParam('x'); system('ls ' . $x); });"), flight: H("$x = Flight::request()->query->x; system('ls ' . $x);"), fatfree: H("function a($f3) { system('ls ' . $f3->get('GET.x')); }"), swoole: H("$server->on('request', function ($request, $response) { system('ls ' . $request->get['x']); });"), smarty_wrap: H("function gp($k) { return isset($_POST[$k]) ? $_POST[$k] : (isset($_GET[$k]) ? $_GET[$k] : ''); }\n$x = gp('x'); system('ls ' . $x);"), class_wrap: H("class Req { public function get($k, $d = null) { return $_GET[$k] ?? $d; } }\n$r = new Req(); system('ls ' . $r->get('x'));"), static_wrap: H("class Req { public static function get($k) { return $_REQUEST[$k]; } }\nsystem('ls ' . Req::get('x'));"), foreach_: H("foreach ($_POST as $k => $v) { $$k = $v; }\nsystem('ls ' . $x);"), extract_: H("extract($_POST); system('ls ' . $x);"), session: H("$_SESSION['x'] = $_GET['x']; system('ls ' . $_SESSION['x']);"), const_: H("define('X', $_GET['x']); system('ls ' . X);"),
}

async function found(id: string, file: string, form: string | Record<string, string>): Promise<boolean> {
  const files = typeof form === "string" ? { [file]: form } : form
  const ctx = {
    root: "/", files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0,
    git: { blameAgeDays: async () => 0 }, log: () => {},
  } as unknown as ScanContext
  return (await addonScanners.find((s) => s.id === id)!.run(ctx)).some((i) => /cmdi|code-injection/.test(i.rule!))
}

describe("ways an app receives input", () => {
  for (const [id, file, forms] of [["js-taint", "a.ts", js], ["py-taint", "a.py", py], ["php-taint", "a.php", php]] as const)
    it(`${id} sees all ${Object.keys(forms).length}`, async () => {
      const missed: string[] = []
      for (const [name, form] of Object.entries(forms)) if (!(await found(id, file, form))) missed.push(name)
      expect(missed).toEqual([])
    })

  it("what the app looked up or checked itself is not input", async () => {
    expect(await found("js-taint", "a.ts", J("app.use((req, res, next) => { req.user = find(req.query.t); next() })\napp.get('/a', (req, res) => { execSync('ls ' + req.user) })"))).toBe(false)
    expect(await found("py-taint", "a.py", P("@app.before_request\ndef b():\n    g.db = connect()\n@app.route('/a')\ndef a():\n    os.system('ls ' + g.db)", "from flask import request, g"))).toBe(false)
    expect(await found("php-taint", "a.php", H("$known = ['x' => 'a']; foreach ($known as $k => $v) { $$k = $v; }\nsystem('ls ' . $x);"))).toBe(false)
  })
})
