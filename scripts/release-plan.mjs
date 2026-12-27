/* global fetch, AbortSignal */
// Decides whether the commit on main carries a version to release: release.yml runs it on every push to main.
// Usage: node scripts/release-plan.mjs   (reads package.json, asks the npm registry)
// Prints "release=true|false" and "version=X.Y.Z" as step outputs ($GITHUB_OUTPUT), and says why on stdout.
// Exits 1 when the version can't be released, or when npm didn't give a clear answer: never a guess.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

/**
 * `registry` is npm's document for the package: `versions` (keyed by version) and `dist-tags`.
 * A published version needs nothing. An unpublished one is released only when it is newer than npm's `latest`,
 * so undoing a version bump on main never moves `latest` backwards.
 */
export function releasePlan(version, registry) {
  const parsed = VERSION.exec(version);
  if (!parsed) throw new Error(`"${version}" is not a version this workflow releases`);
  const latest = registry?.["dist-tags"]?.latest;
  const parsedLatest = VERSION.exec(latest ?? "");
  if (!registry?.versions || !parsedLatest) throw new Error("npm's answer has no versions or no latest version");
  if (Object.hasOwn(registry.versions, version)) return { release: false, reason: `${version} is already on npm` };
  for (const part of [1, 2, 3]) {
    const difference = Number(parsed[part]) - Number(parsedLatest[part]);
    if (difference > 0) return { release: true, reason: `${version} is not on npm yet (latest is ${latest})` };
    if (difference < 0) break;
  }
  throw new Error(`${version} is not on npm, but it is not newer than ${latest}: set a newer version`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
    const response = await fetch(`https://registry.npmjs.org/${name}`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}`);
    const plan = releasePlan(version, await response.json());
    console.log(plan.release ? `Releasing: ${plan.reason}.` : `Nothing to release: ${plan.reason}.`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `release=${plan.release}\nversion=${version}\n`);
  } catch (error) {
    console.error(`release-plan: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
