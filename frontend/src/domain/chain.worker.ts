// Derives a wallet's 65,536 links off the main thread (65,536 hashes), so
// unlocking or importing a wallet never freezes the screen. It imports only
// the library's chain module, never the transaction builders.
import { HashChain } from "gcql/chain";

self.onmessage = (event: MessageEvent<{ seed: string; length: number }>) => {
  const { seed, length } = event.data;
  self.postMessage(new HashChain(seed, length).links);
};
