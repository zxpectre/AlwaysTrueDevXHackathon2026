// Pick and authorize an external wallet (CIP-30 now; GameChanger joins the
// same list later). It funds cards, pays network fees and receives payments.
import { useState } from "react";

import { type Role, useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { Sheet } from "../ui/widgets";
import { walletProviders } from "../wallet/registry";
import { WalletError } from "../wallet/types";

/** The list of wallets; connects `roles` to the one picked. */
export function WalletPicker({ roles, onDone }: { roles: readonly Role[]; onDone: () => void }) {
  const { t, config } = useStore();
  const { connect, net } = useSession();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const providers = walletProviders(config.network);

  if (providers.length === 0) return <p className="inline-message warn">{t("connect.none")}</p>;
  return (
    <>
      {error ? (
        <p className="inline-message danger" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="wallet-list" aria-label={t("connect.choose")}>
        {providers.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className="wallet-option"
              disabled={busy !== undefined || net.kind !== "ready"}
              onClick={async () => {
                setBusy(p.id);
                setError(undefined);
                try {
                  for (const role of roles) await connect(role, p);
                  onDone();
                } catch (e) {
                  setError(e instanceof WalletError && e.reason === "wrong-network" ? t("connect.wrongNetwork", { network: config.network }) : t("connect.refused"));
                } finally {
                  setBusy(undefined);
                }
              }}
            >
              {p.icon ? <img src={p.icon} alt="" width={32} height={32} /> : <Icon name="wallet" />}
              <span>
                <strong>{p.name}</strong>
              </span>
              {busy === p.id ? <Icon name="loader-circle" className="spinner" /> : <Icon name="chevron-right" />}
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ConnectSheet({ roles, onClose }: { roles: readonly Role[]; onClose: () => void }) {
  const { t } = useStore();
  return (
    <Sheet title={t("connect.title")} onClose={onClose}>
      <p className="muted" style={{ marginBottom: 12 }}>
        {t("connect.body")}
      </p>
      <WalletPicker roles={roles} onDone={onClose} />
    </Sheet>
  );
}
