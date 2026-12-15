// The external wallet (GameChanger Wallet): connect, change, disconnect and
// prepare it for contracts, and the bar that waits for its result.
import { shortAddress } from "../domain/money";
import { prepareWalletUtxos } from "../services/ops";
import { useSession } from "../state/session";
import { useStore } from "../state/store";
import { runLabel } from "../gc/returns";
import { Icon } from "../ui/Icon";
import { Sheet } from "../ui/widgets";

/** The external wallet: connect it, or change, prepare and disconnect it. */
export function ExternalWallet({ onDone }: { onDone?: () => void }) {
  const { t, state } = useStore();
  const { linkWallet, disconnect, launch, net } = useSession();
  const external = state.external;
  if (!external) {
    return (
      <button type="button" className="primary-button" onClick={() => void linkWallet().then((run) => run && onDone?.())}>
        <Icon name="wallet" /> {t("connect.gc")}
      </button>
    );
  }
  return (
    <div className="stack">
      <div className="external-wallet">
        <span className="wallet-button-icon">
          <Icon name="wallet" size={16} />
        </span>
        <span className="grow">
          <strong>GameChanger Wallet</strong>
          <small className="mono muted">{shortAddress(external.address)}</small>
        </span>
        <button type="button" className="text-button" onClick={() => void linkWallet()}>
          {t("settings.changeWallet")}
        </button>
      </div>
      <button type="button" className="secondary-button" disabled={net.kind !== "ready"} onClick={() => void launch((_s, ctx) => prepareWalletUtxos(ctx))}>
        {t("connect.prepare")}
      </button>
      <p className="muted small">{t("connect.prepareHint")}</p>
      <button type="button" className="text-button danger-text" onClick={disconnect}>
        {t("connect.disconnect")}
      </button>
    </div>
  );
}

export function ConnectSheet({ onClose }: { onClose: () => void }) {
  const { t } = useStore();
  return (
    <Sheet title={t("connect.title")} onClose={onClose}>
      <p className="muted" style={{ marginBottom: 16 }}>
        {t("connect.body")}
      </p>
      <ExternalWallet onDone={onClose} />
    </Sheet>
  );
}

/**
 * While a run waits for GameChanger Wallet: a quiet bar when the wallet is
 * in its popup window (bring it forward, or stop waiting), or one button
 * when the browser blocked the popup.
 */
export function LaunchBar() {
  const { t, state } = useStore();
  const { active, dismissRun, focusWallet } = useSession();
  const run = active && state.runs.find((r) => r.runId === active.runId);
  if (!active || !run || run.status !== "launched") return null;
  if (active.via === "link") {
    return (
      <Sheet title={t(`gc.intent.${runLabel(run)}`)} onClose={() => dismissRun(run.runId)}>
        <a className="primary-button wide" href={active.url} target="_blank" rel="noreferrer" onClick={() => setTimeout(() => focusWallet(), 0)}>
          <Icon name="wallet" /> {t("gc.open")}
        </a>
      </Sheet>
    );
  }
  return (
    <div className="wallet-wait" role="status">
      <Icon name="loader-circle" size={18} className="spinner" />
      <button type="button" className="wallet-wait-label" onClick={focusWallet}>
        {t("gc.waiting")}
      </button>
      <button type="button" className="icon-button" aria-label={t("gc.stop")} onClick={() => dismissRun(run.runId)}>
        <Icon name="x" size={18} />
      </button>
    </div>
  );
}
