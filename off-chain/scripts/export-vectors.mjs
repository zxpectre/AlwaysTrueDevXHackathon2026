// Exports the test vectors that the compiled on-chain code computes
// (R-VEC-01) into test/vectors.json, so the off-chain tests check the library
// against the validator byte for byte (R-ADDR-06).
//
// Runs `aiken check -m gcql/tests/vectors` in ../on-chain and reads the traces
// that `on-chain/lib/gcql/tests/vectors.ak` prints: for each vector, the
// `serialise_data` CBOR and then the `blake2b_224` hash; for the chain, each
// link. When aiken is not installed, the committed test/vectors.json is kept.
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const onChain = resolve(here, "..", "..", "on-chain");
const outPath = resolve(here, "..", "test", "vectors.json");

const env = { ...process.env, PATH: [join(homedir(), ".aiken", "bin"), process.env.PATH].join(delimiter) };

let report;
try {
  const stdout = execFileSync("aiken", ["check", "-m", "gcql/tests/vectors"], { cwd: onChain, env, stdio: ["ignore", "pipe", "ignore"] });
  report = JSON.parse(stdout.toString());
} catch (error) {
  if (existsSync(outPath)) {
    console.warn(`aiken unavailable (${error.code ?? error.message}); keeping ${outPath}`);
    process.exit(0);
  }
  throw error;
}

const tests = report.modules.flatMap((m) => m.tests);
const failed = tests.filter((t) => t.status !== "pass");
if (failed.length) throw new Error(`On-chain vector tests failed: ${failed.map((t) => t.title).join(", ")}`);

const traces = tests.flatMap((t) => t.traces ?? []);
const params = {};
const chain = {};
for (const line of traces) {
  const [label, value] = line.split(": ");
  const hex = value.toLowerCase();
  if (/^x\d$/.test(label)) chain[label] = hex;
  else (params[label] ??= []).push(hex);
}

const vectors = {
  source: "on-chain/lib/gcql/tests/vectors.ak (aiken check -m gcql/tests/vectors)",
  params: Object.fromEntries(Object.entries(params).map(([label, [cbor, hash]]) => [label, { cbor, hash }])),
  chain,
};
writeFileSync(outPath, JSON.stringify(vectors, null, 2) + "\n");
console.log(`Exported ${Object.keys(vectors.params).length} parameter vectors and ${Object.keys(chain).length} links to test/vectors.json`);
