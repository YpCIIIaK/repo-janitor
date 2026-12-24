import { test } from "node:test"
import assert from "node:assert/strict"
import { WEB, WEB_SHARE, nameOf, rng, shuffle } from "./extend-corpus.mjs"

test("web layer: shares add up to one and every language has topics", () => {
  assert.ok(Math.abs(Object.values(WEB_SHARE).reduce((a, b) => a + b, 0) - 1) < 1e-9)
  for (const l of Object.keys(WEB_SHARE)) assert.ok(WEB[l].length > 2, l)
})

test("the same seed draws the same order, and a shuffle loses nothing", () => {
  const list = Array.from({ length: 50 }, (_, i) => i)
  assert.deepEqual(shuffle(list, rng(7)), shuffle(list, rng(7)))
  assert.notDeepEqual(shuffle(list, rng(7)), shuffle(list, rng(8)))
  assert.deepEqual([...shuffle(list, rng(7))].sort((a, b) => a - b), list)
})

test("a repository is named as the random layer names it", () => {
  assert.equal(nameOf("https://github.com/Some-Org/My.Repo"), "some-org-my-repo")
})
