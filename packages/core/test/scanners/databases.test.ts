import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index"

type Files = Record<string, string>
async function run(id: string, files: Files) {
  const found = await addonScanners.find((x) => x.id === id)!.run({ files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0, log: () => {}, git: { blameAgeDays: async () => 0 } } as never)
  return found.map((i) => i.rule)
}
const js = (top: string, b: string): Files => ({ "a.ts": `import express from 'express'\n${top}\nconst app = express()\napp.get('/a', async (req, res) => {\n  const q = req.query.q as string\n  ${b}\n  res.json({})\n})\n` })
const py = (top: string, b: string): Files => ({ "a.py": `from flask import Flask, request\n${top}\napp = Flask(__name__)\n@app.route('/a')\ndef a():\n    q = request.args.get('q')\n${b.split("\n").map((l) => "    " + l).join("\n")}\n    return ''\n` })
const J = "js-taint", P = "py-taint"
const T: [string, number, string, Files][] = [
 [J, 1, "typeorm dataSource.query", js("import { AppDataSource } from './db'", "await AppDataSource.query(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "typeorm manager.query", js("", "await this.repo.manager.query(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "typeorm where pasted", js("", "await repo.createQueryBuilder('u').where(`u.name = '${q}'`).getMany()")],
 [J, 0, "typeorm where parameter", js("", "await repo.createQueryBuilder('u').where('u.name = :q', { q }).getMany()")],
 [J, 1, "typeorm orderBy", js("", "await repo.createQueryBuilder('u').orderBy(`u.${q}`, 'ASC').getMany()")],
 [J, 1, "sequelize.query", js("import { sequelize } from './db'", "await sequelize.query(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "sequelize.literal", js("import { Sequelize } from 'sequelize'", "await User.findAll({ order: Sequelize.literal(q) })")],
 [J, 0, "sequelize replacements", js("import { sequelize } from './db'", "await sequelize.query('SELECT * FROM t WHERE a = ?', { replacements: [q] })")],
 [J, 1, "knex.raw", js("import knex from './knex'", "await knex.raw(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 0, "knex.raw bindings", js("import knex from './knex'", "await knex.raw('SELECT * FROM t WHERE a = ?', [q])")],
 [J, 1, "knex whereRaw", js("import knex from './knex'", "await knex('t').whereRaw(`a = '${q}'`)")],
 [J, 0, "knex where", js("import knex from './knex'", "await knex('t').where('a', q)")],
 [J, 1, "prisma queryRawUnsafe", js("import { prisma } from './db'", "await prisma.$queryRawUnsafe(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 0, "prisma queryRaw tag", js("import { prisma } from './db'", "await prisma.$queryRaw`SELECT * FROM t WHERE a = ${q}`")],
 [J, 1, "prisma Prisma.raw", js("import { Prisma } from '@prisma/client'", "await prisma.$queryRaw`SELECT * FROM t ORDER BY ${Prisma.raw(q)}`")],
 [J, 1, "drizzle sql.raw", js("import { sql } from 'drizzle-orm'", "await db.execute(sql.raw(`SELECT * FROM t WHERE a = '${q}'`))")],
 [J, 0, "drizzle sql tag", js("import { sql } from 'drizzle-orm'", "await db.execute(sql`SELECT * FROM t WHERE a = ${q}`)")],
 [J, 1, "kysely sql.raw", js("import { sql } from 'kysely'", "await sql`SELECT * FROM t ORDER BY ${sql.raw(q)}`.execute(db)")],
 [J, 1, "pg pool two lines", js("import { Pool } from 'pg'\nconst pool = new Pool()", "const text = `SELECT * FROM t WHERE a = '${q}'`; await pool.query(text)")],
 [J, 1, "pg query object", js("import { Pool } from 'pg'\nconst pool = new Pool()", "await pool.query({ text: `SELECT * FROM t WHERE a = '${q}'` })")],
 [J, 1, "better-sqlite3 prepare", js("import Database from 'better-sqlite3'\nconst db = new Database('a')", "db.prepare(`SELECT * FROM t WHERE a = '${q}'`).all()")],
 [J, 0, "better-sqlite3 values", js("import Database from 'better-sqlite3'\nconst db = new Database('a')", "db.prepare('SELECT * FROM t WHERE a = ?').all(q)")],
 [J, 1, "postgres.js unsafe", js("import postgres from 'postgres'\nconst sql = postgres()", "await sql.unsafe(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 0, "postgres.js tag", js("import postgres from 'postgres'\nconst sql = postgres()", "await sql`SELECT * FROM t WHERE a = ${q}`")],
 [J, 1, "mssql request.query", js("import sql from 'mssql'", "await new sql.Request().query(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "mssql pool.request().query", js("import sql from 'mssql'", "const pool = await sql.connect(''); await pool.request().query(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "clickhouse query object", js("import { createClient } from '@clickhouse/client'\nconst client = createClient()", "await client.query({ query: `SELECT * FROM t WHERE a = '${q}'` })")],
 [J, 1, "bigquery object", js("import { BigQuery } from '@google-cloud/bigquery'\nconst bq = new BigQuery()", "await bq.query({ query: `SELECT * FROM t WHERE a = '${q}'` })")],
 [J, 1, "duckdb runAndReadAll", js("import { DuckDBInstance } from '@duckdb/node-api'", "await conn.runAndReadAll(`SELECT * FROM t WHERE a = '${q}'`)")],
 [J, 1, "cloudflare D1", js("", "await env.DB.prepare(`SELECT * FROM t WHERE a = '${q}'`).all()")],
 [J, 1, "neo4j session.run", js("import neo4j from 'neo4j-driver'", "await session.run(`MATCH (u:User {name: '${q}'}) RETURN u`)")],
 [J, 0, "neo4j parameters", js("import neo4j from 'neo4j-driver'", "await session.run('MATCH (u:User {name: $q}) RETURN u', { q })")],
 [J, 1, "supabase or", js("import { supabase } from './s'", "await supabase.from('t').select().or(`a.eq.${q},b.eq.${q}`)")],
 [J, 1, "mongo find body", { "a.js": `const express = require('express'); const app = express()\napp.post('/a', async (req, res) => { res.json(await User.findOne({ name: req.body.name, password: req.body.password })) })\n` }],
 [J, 1, "mongo $where", js("", "await User.find({ $where: `this.a == '${q}'` })")],
 [P, 1, "sqlalchemy text", py("from sqlalchemy import text", `db.session.execute(text(f"SELECT * FROM t WHERE a = '{q}'"))`)],
 [P, 0, "sqlalchemy text bound", py("from sqlalchemy import text", `db.session.execute(text("SELECT * FROM t WHERE a = :q"), {"q": q})`)],
 [P, 1, "sqlalchemy filter text", py("from sqlalchemy import text", `User.query.filter(text("name = '%s'" % q)).all()`)],
 [P, 1, "sqlalchemy order_by text", py("from sqlalchemy import text", `User.query.order_by(text(q)).all()`)],
 [P, 0, "sqlalchemy filter_by", py("", `User.query.filter_by(name=q).all()`)],
 [P, 1, "engine.execute", py("from sqlalchemy import create_engine\nengine = create_engine('x')", `engine.execute("SELECT * FROM t WHERE a = '" + q + "'")`)],
 [P, 1, "sqlite cursor", py("import sqlite3", `con = sqlite3.connect('a')\ncon.execute(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "chained cursor", py("import sqlite3", `sqlite3.connect('a').cursor().execute("SELECT * FROM t WHERE a = '%s'" % q)`)],
 [P, 1, "with cursor", py("import psycopg2", `with conn.cursor() as cur:\n    cur.execute(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "asyncpg fetch", py("import asyncpg", `conn.fetch(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "pandas read_sql", py("import pandas as pd", `pd.read_sql(f"SELECT * FROM t WHERE a = '{q}'", conn)`)],
 [P, 1, "pandas query", py("import pandas as pd", `df.query(q)`)],
 [P, 1, "peewee raw", py("from peewee import *", `User.raw("SELECT * FROM t WHERE a = '%s'" % q)`)],
 [P, 1, "peewee SQL", py("from peewee import SQL", `User.select().where(SQL("a = '%s'" % q))`)],
 [P, 1, "django raw", py("from django.db import models", `User.objects.raw(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "django RawSQL", py("from django.db.models.expressions import RawSQL", `User.objects.annotate(v=RawSQL("select a from t where b = '%s'" % q, []))`)],
 [P, 1, "duckdb.sql", py("import duckdb", `duckdb.sql(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "bigquery client.query", py("from google.cloud import bigquery\nclient = bigquery.Client()", `client.query(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "clickhouse execute", py("from clickhouse_driver import Client\nclient = Client('a')", `client.execute(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "clickhouse command", py("import clickhouse_connect\nclient = clickhouse_connect.get_client()", `client.command(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "spark sql", py("", `spark.sql(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "neo4j run", py("from neo4j import GraphDatabase", `session.run(f"MATCH (u:User {{name: '{q}'}}) RETURN u")`)],
 [P, 0, "neo4j run bound", py("from neo4j import GraphDatabase", `session.run("MATCH (u:User {name: $q}) RETURN u", q=q)`)],
 [P, 1, "databases fetch_all", py("from databases import Database\ndatabase = Database('x')", `database.fetch_all(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "databases query=", py("from databases import Database\ndatabase = Database('x')", `sql = f"SELECT * FROM t WHERE a = '{q}'"\ndatabase.fetch_all(query=sql)`)],
 [P, 1, "tortoise execute_query", py("from tortoise import Tortoise", `conn.execute_query(f"SELECT * FROM t WHERE a = '{q}'")`)],
 [P, 1, "mongo $where", py("", `db.users.find({"$where": "this.a == '%s'" % q})`)],
 [P, 0, "psycopg sql.Identifier", py("from psycopg2 import sql", `cur.execute(sql.SQL("SELECT * FROM {}").format(sql.Identifier(q)))`)],
]

describe("queries through the database libraries of Node and Python", () => {
  it.each(T)("%s %i %s", async (id, want, _name, files) => {
    expect((await run(id, files)).length > 0).toBe(!!want)
  })
})
