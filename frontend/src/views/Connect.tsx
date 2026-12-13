// GameChanger Wallet: link it to a role (`connect` intent), prepare its
// collateral, and the launch sheet that opens the wallet for the current run.
import { useState } from "react";

import { shortAddress } from "../domain/money";
import { prepareWalletUtxos } from "../services/ops";
import { type Role, useSession } from "../state/session";
import { useStore } from "../state/store";
import { Icon } from "../ui/Icon";
import { Sheet } from "../ui/widgets";

/** Link GameChanger Wallet to `roles`; `onDone` runs once the launch is prepared. */
export function WalletPicker({ roles, onDone }: { roles: readonly Role[]; onDone: () => void }) {
  const { t, state } = useStore();
  const { linkWallet, launch, net } = useSession();
  const [busy, setBusy] = useState(false);
  const linked = roles.map((r) => state[r]).find((w) => w !== undefined);

  return (
    <div className="stack">
      {linked ? <p className="muted mono">{t("connect.linked", { address: shortAddress(linked.address) })}</p> : null}
      <button
        type="button"
        className="primary-button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const run = await linkWallet(roles);
          setBusy(false);
          if (run) onDone();
        }}
      >
        <Icon name="wallet" /> {t("connect.gc")}
      </button>
      {linked && roles.length === 1 ? (
        <>
          <button
            type="button"
            className="secondary-button"
            disabled={busy || net.kind !== "ready"}
            onClick={async () => {
              setBusy(true);
              const run = await launch(roles[0]!, (_s, ctx) => prepareWalletUtxos(ctx));
              setBusy(false);
              if (run) onDone();
            }}
          >
            {t("connect.prepare")}
          </button>
          <p className="muted">{t("connect.prepareHint")}</p>
        </>
      ) : null}
    </div>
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

/**
 * The run waiting for GameChanger Wallet: real links open it (a new tab, or
 * this one), so no popup blocker is involved. The URL carries the intent's
 * arguments and is never stored. Then it waits for the wallet's result.
 */
export function LaunchSheet() {
  const { t, state } = useStore();
  const { active, dismissRun } = useSession();
  const [opened, setOpened] = useState<string>();
  const run = active && state.runs.find((r) => r.runId === active.runId);
  if (!active || !run || run.status !== "launched") return null;
  const waiting = opened === run.runId;
  return (
    <Sheet title={t(`gc.intent.${run.intent}`)} onClose={() => dismissRun(run.runId)}>
      <p className="muted" style={{ marginBottom: 12 }}>
        {t("gc.review")}
      </p>
      {waiting ? (
        <div className="prepare-feedback" role="status">
          <Icon name="loader-circle" size={28} className="spinner" />
          <div>
            <strong>{t("gc.waiting")}</strong>
          </div>
        </div>
      ) : null}
      <div className="stack">
        <a className={waiting ? "secondary-button" : "primary-button"} href={active.url} target="_blank" rel="noreferrer" onClick={() => setOpened(run.runId)}>
          <Icon name="wallet" /> {t("gc.open")}
        </a>
        <a className="text-button" href={active.url} rel="noreferrer">
          {t("gc.openHere")}
        </a>
        {waiting ? (
          <button type="button" className="text-button" onClick={() => dismissRun(run.runId)}>
            {t("gc.stop")}
          </button>
        ) : null}
      </div>
    </Sheet>
  );
}

/** Shown in a tab that only received a wallet result and handed it to the launching tab. */
export function HandedOver() {
  const { t } = useStore();
  return (
    <section className="onboarding" role="status">
      <Icon name="circle-check" size={32} />
      <p>{t("gc.handedOver")}</p>
    </section>
  );
}
