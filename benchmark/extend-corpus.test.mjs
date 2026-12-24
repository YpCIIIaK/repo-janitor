import { describe, expect, it } from "vitest"
import { WEB, WEB_SHARE, nameOf, rng, shuffle } from "./extend-corpus.mjs"

describe("extend-corpus", () => {
  it("shares of the web layer add up to one and every language has topics", () => {
    expect(Object.values(WEB_SHARE).reduce((a, b) => a + b, 0)).toBeCloseTo(1)
    for (const l of Object.keys(WEB_SHARE)) expect(WEB[l].length).toBeGreaterThan(2)
  })
  it("the same seed draws the same order, and a shuffle loses nothing", () => {
    const list = Array.from({ length: 50 }, (_, i) => i)
    expect(shuffle(list, rng(7))).toEqual(shuffle(list, rng(7)))
    expect(shuffle(list, rng(7))).not.toEqual(shuffle(list, rng(8)))
    expect([...shuffle(list, rng(7))].sort((a, b) => a - b)).toEqual(list)
  })
  it("names a repository as the random layer does", () => {
    expect(nameOf("https://github.com/Some-Org/My.Repo")).toBe("some-org-my-repo")
  })
})
