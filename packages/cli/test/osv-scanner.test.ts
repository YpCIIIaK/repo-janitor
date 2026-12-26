import { describe, expect, it } from "vitest"
import { checkOsvScanner, osvScannerPackages, readOsvReport } from "../src/osv-scanner"

describe("OSV-Scanner adapter", () => {
  it("reads packages with paths inside the repository", () => {
    const pkg = (name: string, more = {}) => ({ package: { name, version: "1.0.0", ecosystem: "PyPI" }, ...more })
    const text = JSON.stringify({ results: [
      { source: { path: "/repo/app/requirements.txt" }, packages: [pkg("a"), pkg("b", { dependency_groups: ["dev"] }), { package: { name: "no-version" } }] },
      // The missing slash is a quirk of the program on Linux and macOS.
      { source: { path: process.platform === "win32" ? "/repo/uv.lock" : "repo/uv.lock", type: "lockfile" }, packages: [pkg("c")] },
      { source: { path: "/repo/requirements.txt", type: "lockfile" }, packages: [pkg("floor")] },
      { source: { path: "/repo/pom.xml", type: "lockfile" }, packages: [pkg("D"), pkg("e")] },
      { source: { path: "/repo/pom.xml", type: "unknown" }, packages: [{ package: { name: "d", version: "2.0.0", ecosystem: "PyPI" } }] },
    ] })
    expect(readOsvReport(text, "/repo")).toEqual([
      { ecosystem: "PyPI", name: "a", version: "1.0.0", manifest: "app/requirements.txt" },
      { ecosystem: "PyPI", name: "b", version: "1.0.0", manifest: "app/requirements.txt", dev: true },
      { ecosystem: "PyPI", name: "c", version: "1.0.0", manifest: "uv.lock" },
      { ecosystem: "PyPI", name: "e", version: "1.0.0", manifest: "pom.xml" },
      { ecosystem: "PyPI", name: "d", version: "2.0.0", manifest: "pom.xml", resolved: true },
    ])
    expect(readOsvReport('{"results":null}', "/repo")).toEqual([])
  })
  it("says so when the program is missing, is another one, or gives nothing", async () => {
    await expect(checkOsvScanner("no-such-osv-scanner")).rejects.toThrow(/Cannot run OSV-Scanner/)
    await expect(checkOsvScanner(process.execPath)).rejects.toThrow(/did not report an osv-scanner version/)
    const logs: string[] = []
    expect(await osvScannerPackages(process.execPath, process.cwd(), (m) => logs.push(m))).toBeNull()
    expect(logs[0]).toMatch(/gave no report/)
  })
})
