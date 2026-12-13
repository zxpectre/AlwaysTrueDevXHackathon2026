// Test environment: IndexedDB in memory; WebCrypto and TextEncoder from Node.
import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
