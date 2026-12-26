import { describe, expect, it } from "vitest"
import { collectManifestDeps } from "../src/manifests"
import { vulnerableDepsScanner } from "../src/scanners/vulnerable-deps"
import { makeContext } from "./helpers"

const list = async (files: Record<string, string>) =>
  (await collectManifestDeps(makeContext({ files }))).map((d) => `${d.ecosystem} ${d.name}@${d.version}${d.direct === false ? "" : " direct"}${d.dev ? " dev" : ""} ${d.manifest}`)

describe("dependency files of more ecosystems", () => {
  it("Maven: properties of the parent, test scope, no plugins and no imports", async () => {
    const dep = (g: string, a: string, v: string, more = "") => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId><version>${v}</version>${more}</dependency>`
    expect(await list({
      "pom.xml": `<project><properties><jackson.version>2.9.10.8</jackson.version></properties><dependencyManagement><dependencies>${dep("x", "bom", "1.0", "<type>pom</type><scope>import</scope>")}</dependencies></dependencyManagement></project>`,
      "app/pom.xml": `<project><parent><groupId>g</groupId></parent><dependencies>${dep("com.f", "jackson", "${jackson.version}")}<!-- ${dep("no", "no", "1.0")} -->${dep("junit", "junit", "4.12", "<scope>test</scope>")}${dep("un", "known", "${nowhere}")}</dependencies><build>${dep("a", "plugin", "1.0")}</build></project>`,
    })).toEqual(["Maven com.f:jackson@2.9.10.8 direct app/pom.xml", "Maven junit:junit@4.12 direct dev app/pom.xml"])
  })
  it("Gradle: versions in the call and gradle.lockfile", async () => {
    expect(await list({
      "build.gradle.kts": 'dependencies {\n  implementation("com.g:guava:31.1-jre")\n  // implementation("old:old:1.0")\n  testImplementation("junit:junit:4.12")\n  implementation("a:b:$v")\n}\n',
      "gradle.lockfile": "# comment\norg.x:y:1.2=runtimeClasspath\norg.x:t:1.3=testCompileClasspath\nempty=\n",
    })).toEqual(["Maven com.g:guava@31.1-jre direct build.gradle.kts", "Maven junit:junit@4.12 direct dev build.gradle.kts", "Maven org.x:y@1.2 gradle.lockfile", "Maven org.x:t@1.3 dev gradle.lockfile"])
  })
  it("NuGet, Hex, Pub, Swift, bun and uv", async () => {
    expect(await list({
      "src/A.csproj": '<PackageReference Include="Newtonsoft.Json" Version="12.0.1" /><PackageReference Include="B"><Version>[1.2.3]</Version></PackageReference><PackageReference Include="C" Version="$(V)" />',
      "packages.lock.json": '{"dependencies":{"net8.0":{"D":{"type":"Transitive","resolved":"1.0.0"}}}}',
      "mix.lock": '%{\n  "plug": {:hex, :plug, "1.10.0", "abc", [:mix], [], "hexpm"},\n}\n',
      "pubspec.lock": 'packages:\n  http:\n    dependency: "direct main"\n    description:\n      name: http\n    source: hosted\n    version: "0.13.0"\n  own:\n    dependency: "direct main"\n    source: path\n    version: "1.0.0"\n',
      "Package.resolved": '{"pins":[{"identity":"nio","location":"https://github.com/apple/swift-nio.git","state":{"version":"2.40.0"}}],"version":2}',
      "bun.lock": '{\n  "packages": {\n    "@a/b": ["@a/b@1.2.3", "", {}, "sha"],\n  }\n}\n',
      "uv.lock": '[[package]]\nname = "own"\nversion = "0.1.0"\nsource = { editable = "." }\n\n[[package]]\nname = "Jinja2"\nversion = "3.1.2"\nsource = { registry = "https://pypi.org/simple" }\n',
    })).toEqual([
      "NuGet Newtonsoft.Json@12.0.1 direct src/A.csproj", "NuGet B@1.2.3 direct src/A.csproj", "NuGet D@1.0.0 packages.lock.json", "Hex plug@1.10.0 mix.lock",
      "Pub http@0.13.0 direct pubspec.lock", "SwiftURL github.com/apple/swift-nio@2.40.0 Package.resolved", "npm @a/b@1.2.3 bun.lock", "PyPI jinja2@3.1.2 uv.lock",
    ])
  })
  it("projects in directories: lockfiles and pins, not fixtures and not ranges", async () => {
    expect(await list({
      "backend/requirements.txt": "django==3.2.0\nflask>=1.0\n",
      "svc/go.mod": "module x\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v1.0.0 // indirect\n)\n",
      "lib/Cargo.toml": '[dependencies]\nserde = "1.0"\n',
      "test/fixtures/x/requirements.txt": "django==1.0.0\n",
      "Gemfile.lock": "GEM\n  specs:\n    sqlite3 (2.10.2-aarch64-linux-gnu)\n",
    })).toEqual(["RubyGems sqlite3@2.10.2 direct Gemfile.lock", "PyPI django@3.2.0 direct backend/requirements.txt", "Go github.com/a/b@1.2.3 direct svc/go.mod", "Go github.com/c/d@1.0.0 svc/go.mod"])
  })
})

const BATCH = "https://api.osv.dev/v1/querybatch", VULN = "https://api.osv.dev/v1/vulns/"
const scan = (files: Record<string, string>, pkg: { ecosystem: string; name: string }, fixed: string, more = {}) =>
  vulnerableDepsScanner.run({ ...makeContext({
    files, postJson: { [BATCH]: { results: [{ vulns: [{ id: "V" }] }] } },
    fetchJson: { [`${VULN}V`]: { id: "V", database_specific: { severity: "HIGH" }, affected: [{ package: pkg, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed }] }] }] } },
  }), ...more })

describe("vulnerable-deps over projects and ranges", () => {
  it("reads quoted and old pnpm keys, and a lockfile in a directory", async () => {
    const a = await scan({ "pnpm-lock.yaml": "lockfileVersion: 5.3\n\npackages:\n\n  /@babel/core/7.0.0_x@1.0.0:\n    dev: true\n" }, { ecosystem: "npm", name: "@babel/core" }, "7.1.0")
    expect([a[0].title, a[0].severity]).toEqual(["@babel/core@7.0.0 has a known vulnerability (V)", "info"])
    const b = await scan({ "pnpm-lock.yaml": "lockfileVersion: '6.0'\n\npackages:\n\n  '@babel/core@7.0.0(x@1.0.0)':\n    resolution: {}\n" }, { ecosystem: "npm", name: "@babel/core" }, "7.1.0")
    expect(b[0].title).toContain("@babel/core@7.0.0")
    const c = await scan({ "web/package.json": '{"dependencies":{"lodash":"^4.0.0"}}', "web/yarn.lock": 'lodash@^4.0.0:\n  version "4.17.0"\n' }, { ecosystem: "npm", name: "lodash" }, "4.17.21")
    expect([c[0].title, c[0].location, c[0].severity]).toEqual(["lodash@4.17.0 has a known vulnerability (V)", "web/package.json", "critical"])
  })
  it("a range that allows the fix is a note, one that does not is a finding", async () => {
    const pkg = { ecosystem: "Packagist", name: "symfony/yaml" }
    const at = async (range: string, fixed = "6.4.9") => (await scan({ "composer.json": JSON.stringify({ require: { "symfony/yaml": range } }) }, pkg, fixed))[0].severity
    expect([await at("^6.4"), await at("^5.4 || ^6.4"), await at("6.4.1"), await at("^5.4"), await at("^6.4", "7.0.0"), await at("~6.4.1", "6.5.0"), await at(">=6.4,<6.4.5")]).toEqual(["info", "info", "critical", "critical", "critical", "critical", "critical"])
  })
  it("names the fix for versions that are not three numbers, and PyPI names in any spelling", async () => {
    expect((await scan({ "requirements.txt": "typing_extensions==1.55\n" }, { ecosystem: "PyPI", name: "typing-extensions" }, "1.56"))[0].detail).toContain("Fixed in 1.56")
  })
  it("adds what an external tool found, once", async () => {
    const externalPackages = async () => [{ ecosystem: "PyPI", name: "deep", version: "1.0", manifest: "requirements.txt" }, { ecosystem: "PyPI", name: "deep", version: "1.0", manifest: "x" }]
    const issues = await scan({}, { ecosystem: "PyPI", name: "deep" }, "1.1", { externalPackages })
    expect(issues.map((i) => [i.title, i.location, i.severity])).toEqual([["deep@1.0 has a known vulnerability (V)", "requirements.txt", "warning"]])
    const [worked] = await scan({}, { ecosystem: "PyPI", name: "deep" }, "1.1", { externalPackages: async () => [{ ecosystem: "PyPI", name: "deep", version: "1.0", manifest: "pom.xml", resolved: true }] })
    expect([worked.severity, worked.detail]).toEqual(["info", expect.stringContaining("worked out by OSV-Scanner")])
    expect(await scan({}, { ecosystem: "PyPI", name: "deep" }, "1.1", { externalPackages: async () => null })).toEqual([])
  })
})
