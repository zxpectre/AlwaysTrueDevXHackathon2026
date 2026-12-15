// Where a send goes: the linked wallet, the active card of any unlocked
// wallet, or any other address or card pasted in. One picker for every send
// (Send, Send all, Send it all now from an endangered card).
//
// What it refuses is only what could never be spent (`checkDestination`):
// any Preprod key address and any GC Card that can receive pass, including
// someone else's card, since nothing here can know whether a foreign card was
// burned. What it knows is said plainly: the source card's own successor
// (Quantum Leap does that), and a card of an unlocked wallet that was already
// used.
import { type Hex, instrumentAddress, toBech32 } from "gcql";
import { useMemo } from "react";

import { cardLook, type CardView } from "../domain/cards";
import { shortAddress } from "../domain/money";
import { isCardAddress, isDestination } from "../gc/plan";
import { positionParams } from "../services/ops";
import { useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon, type IconName } from "../ui/Icon";

/** A destination the picker offers. */
type Choice = { readonly key: string; readonly address: string; readonly icon: IconName; readonly label: string };

/** The cards of the unlocked wallets: the ones that can receive, and the used ones (to warn about). */
function useOwnCards(scriptHash: Hex, source: { walletId: string; position: number }): { receive: Choice[]; burned: ReadonlySet<string> } {
  const { t, state } = useStore();
  const { scans, opened } = useSession();
  return useMemo(() => {
    const receive: Choice[] = [];
    const burned = new Set<string>();
    for (const w of state.wallets) {
      const open = !w.archived ? opened(w.id) : undefined;
      const cards: readonly CardView[] = open ? (scans[w.id]?.cards ?? []) : [];
      for (const c of cards) {
        const address = toBech32(instrumentAddress(scriptHash, positionParams(open!.base, open!.chain, c.position)), 0);
        const look = cardLook(c);
        if (look === "burned" || look === "endangered") burned.add(address);
        // Only the card that receives now (active, no open Pay), never the card being sent from.
        else if (c.state === "active" && !(w.id === source.walletId && c.position === source.position)) {
          receive.push({ key: `${w.id}:${c.number}`, address, icon: "credit-card", label: t("picker.cardOf", { wallet: w.name, n: c.number }) });
        }
      }
    }
    return { receive, burned };
  }, [state.wallets, scans, opened, scriptHash, source.walletId, source.position, t]);
}

/**
 * Pick a destination. `value` is the address typed, pasted or chosen;
 * `successor` is the address the send's own escrow refunds to (the source
 * card's next card), which the picker warns about (A2).
 */
export function DestinationPicker({ value, onChange, scriptHash, source, successor }: { value: string; onChange: (address: string) => void; scriptHash: Hex; source: { walletId: string; position: number }; successor?: string }) {
  const { t, state } = useStore();
  const own = useOwnCards(scriptHash, source);
  const external = state.external?.address;
  const choices: Choice[] = [...(external ? [{ key: "external", address: external, icon: "wallet" as const, label: t("picker.wallet") }] : []), ...own.receive];
  const destination = value.trim();
  const bad = destination !== "" && !isDestination(destination, scriptHash);
  const card = destination !== "" && !bad && isCardAddress(destination, scriptHash);
  const chosen = choices.find((c) => c.address === destination);
  const note = bad
    ? { tone: "field-error", text: t("send.badAddress") }
    : destination === successor
      ? { tone: "inline-message warn", text: t("picker.successor") }
      : own.burned.has(destination)
        ? { tone: "inline-message danger", text: t("picker.burned") }
        : card
          ? { tone: "inline-message", text: t("picker.cardNote") }
          : { tone: "inline-message", text: t("send.pqNote") };

  return (
    <div className="stack">
      <span className="field-label" id="picker-label">
        {t("send.to")}
      </span>
      <div className="action-list" role="radiogroup" aria-labelledby="picker-label">
        {choices.map((c) => (
          <button key={c.key} type="button" role="radio" aria-checked={chosen?.key === c.key} className="action-row picker-row" onClick={() => onChange(c.address)}>
            <span className="operation-icon">
              <Icon name={c.icon} size={18} />
            </span>
            <span className="grow">
              <strong>{c.label}</strong>
              <small className="mono">{shortAddress(c.address)}</small>
            </span>
            {chosen?.key === c.key ? <Icon name="check" size={18} /> : null}
          </button>
        ))}
        {own.receive.length === 0 ? <p className="picker-empty muted">{t("picker.none")}</p> : null}
      </div>
      <label className="stack">
        <span className="field-label">{t("picker.paste")}</span>
        <span className="field-row">
          <input className="field mono" value={chosen ? "" : value} placeholder={t("send.toPlaceholder")} autoComplete="off" spellCheck={false} aria-invalid={bad} aria-describedby="picker-note" onChange={(e) => onChange(e.target.value)} />
          {navigator.clipboard?.readText ? (
            <button type="button" className="icon-button" aria-label={t("send.paste")} onClick={() => void navigator.clipboard.readText().then((text) => onChange(text.trim()), () => undefined)}>
              <Icon name="clipboard-paste" />
            </button>
          ) : null}
        </span>
      </label>
      <p id="picker-note" className={note.tone}>
        {note.text}
      </p>
    </div>
  );
}
