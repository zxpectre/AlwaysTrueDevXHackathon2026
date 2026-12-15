// Opened wallets across reloads of the same tab. Reloading, or GameChanger
// Wallet returning to this tab, must not ask for the passcode again; closing
// the tab, or the auto-lock, must. An opened secret is encrypted under a
// non-extractable AES-GCM key kept in IndexedDB (no script can export it);
// the ciphertext lives in this tab's sessionStorage, so it never reaches disk
// in clear and is gone when the tab closes.
import type { KeyValueDb } from "./storage";
import { fromBase64Url, toBase64Url } from "./payload";

const KEY = "tab.key";

type Kept = { readonly iv: string; readonly ct: string };

/** The tab key, created once per device. */
async function tabKey(db: KeyValueDb): Promise<CryptoKey> {
  const stored = await db.get<CryptoKey>(KEY);
  if (stored) return stored;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await db.set(KEY, key);
  return key;
}

export class TabKeeper {
  constructor(
    private readonly db: KeyValueDb,
    private readonly prefix: string,
  ) {}

  private slot = (walletId: string) => `${this.prefix}open.${walletId}`;

  /** Keep `secret` open for this tab. */
  async keep(walletId: string, secret: string): Promise<void> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tabKey(this.db), new TextEncoder().encode(secret)));
    sessionStorage.setItem(this.slot(walletId), JSON.stringify({ iv: toBase64Url(iv), ct: toBase64Url(ct) } satisfies Kept));
  }

  /** The secrets this tab keeps open, by wallet id (an unreadable entry is dropped). */
  async restore(walletIds: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const present = walletIds.filter((id) => sessionStorage.getItem(this.slot(id)) !== null);
    if (present.length === 0) return out;
    const key = await tabKey(this.db);
    for (const id of present) {
      try {
        const kept = JSON.parse(sessionStorage.getItem(this.slot(id))!) as Kept;
        const iv = fromBase64Url(kept.iv);
        const ct = fromBase64Url(kept.ct);
        if (!iv || !ct) throw new Error("corrupt");
        out[id] = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(iv) }, key, new Uint8Array(ct)));
      } catch {
        this.forget(id);
      }
    }
    return out;
  }

  forget(walletId: string): void {
    sessionStorage.removeItem(this.slot(walletId));
  }

  forgetAll(): void {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(`${this.prefix}open.`)) sessionStorage.removeItem(k);
    }
  }
}
