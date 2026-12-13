// Snapshot the protocol parameters of a public network (cost models included)
// into test/protocol-params.json, so the offline tests evaluate the real
// validator with the local UPLC evaluator under real cost models.
//
//   npx tsx scripts/fetch-protocol-params.ts [preview|preprod]
//
// Reads DEMETER_API_KEY like the CLI does (../.env, .env.local, .env). Public data only.
import { writeFileSync } from "node:fs";

import { Client } from "@evolution-sdk/evolution";
import { preprod, preview } from "@evolution-sdk/evolution/sdk/client/Chain";

import { demeterUrl, loadDotenvFiles } from "../src/node.js";

loadDotenvFiles();
const network = process.argv[2] === "preprod" ? "preprod" : "preview";
const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
if (!apiKey) throw new Error("DEMETER_API_KEY is not set");

const client = Client.make(network === "preprod" ? preprod : preview).withBlockfrost({
  baseUrl: demeterUrl(network, apiKey),
});
const pp = await client.getProtocolParameters();
const json = JSON.stringify({ network, fetchedAt: new Date().toISOString(), params: pp }, (_k, v) => (typeof v === "bigint" ? `${v}n` : v), 2);
writeFileSync(new URL("../test/protocol-params.json", import.meta.url), json + "\n");
console.log(`Wrote test/protocol-params.json (${network}, PlutusV3 cost model: ${Object.keys(pp.costModels.PlutusV3).length} entries)`);
