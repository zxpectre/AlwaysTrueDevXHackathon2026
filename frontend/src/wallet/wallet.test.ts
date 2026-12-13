import type { Client } from "@evolution-sdk/evolution";
import { describe, expect, it, vi } from "vitest";

import { type Cip30Api, cip30Providers } from "./cip30";
import { WalletError } from "./types";

// An enterprise testnet address (header 0x60) in hex, as CIP-30 wallets return it.
const ADDRESS_HEX = "60" + "11".repeat(28);

function fakeApi(overrides: Partial<Cip30Api> = {}): Cip30Api {
  return {
    getNetworkId: async () => 0,
    getChangeAddress: async () => ADDRESS_HEX,
    getUsedAddresses: async () => [],
    getUnusedAddresses: async () => [],
    getRewardAddresses: async () => [],
    getUtxos: async () => [],
    signTx: async () => "a0",
    signData: async () => ({ signature: "", key: "" }),
    submitTx: async () => "ff".repeat(32),
    ...overrides,
  } as Cip30Api;
}

const read = { withCip30: vi.fn(() => ({ tag: "signing" })) } as unknown as Client.ReadClient;

describe("CIP-30 wallets", () => {
  it("lists each injected wallet once and ignores non-wallet entries", () => {
    const entry = { name: "Eternl", icon: "data:x", enable: async () => fakeApi() };
    const providers = cip30Providers({ eternl: entry, ccvault: entry, lace: { name: "Lace", enable: async () => fakeApi() }, usePopup: true, other: { name: 1 } });
    expect(providers.map((p) => [p.id, p.name])).toEqual([
      ["cip30:eternl", "Eternl"],
      ["cip30:lace", "Lace"],
    ]);
    expect(cip30Providers(undefined)).toEqual([]);
  });

  it("connects, converts the hex change address and builds a signing client", async () => {
    const [provider] = cip30Providers({ nami: { name: "Nami", enable: async () => fakeApi() } });
    const wallet = await provider!.connect(read, 0);
    expect(wallet.address.startsWith("addr_test1")).toBe(true);
    expect(wallet.plutusAddress.payment).toEqual({ type: "key", hash: "11".repeat(28) });
    expect(wallet.providerId).toBe("cip30:nami");
  });

  it("refuses a wallet on another network", async () => {
    const [provider] = cip30Providers({ nami: { name: "Nami", enable: async () => fakeApi({ getNetworkId: async () => 1 }) } });
    await expect(provider!.connect(read, 0)).rejects.toMatchObject({ reason: "wrong-network" });
  });

  it("reports a refused connection and a refused signature", async () => {
    const [refuses] = cip30Providers({ x: { name: "X", enable: async () => Promise.reject(new Error("user declined")) } });
    await expect(refuses!.connect(read, 0)).rejects.toBeInstanceOf(WalletError);
    const [provider] = cip30Providers({ y: { name: "Y", enable: async () => fakeApi({ signTx: async () => Promise.reject(new Error("no")) }) } });
    const wallet = await provider!.connect(read, 0);
    await expect(wallet.signAndSubmit("84a0a0f5f6")).rejects.toMatchObject({ reason: "refused" });
  });
});
