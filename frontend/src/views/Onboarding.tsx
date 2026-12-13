// Three short steps with Skip, then the wallet connection.
import { useState } from "react";

import { useStore } from "../state/store";
import { WalletPicker } from "./Connect";

const STEPS = ["onboarding.1", "onboarding.2", "onboarding.3"] as const;

export function Onboarding() {
  const { t, dispatch } = useStore();
  const [step, setStep] = useState(0);
  const finish = () => dispatch({ type: "prefs", prefs: { onboarded: true } });

  if (step >= STEPS.length) {
    return (
      <section className="onboarding" aria-labelledby="connect-title">
        <h1 id="connect-title">{t("connect.title")}</h1>
        <p className="muted">{t("connect.body")}</p>
        <div style={{ width: "100%" }}>
          <WalletPicker roles={["funding", "payout"]} onDone={finish} />
        </div>
        <button type="button" className="text-button" onClick={finish}>
          {t("common.skip")}
        </button>
      </section>
    );
  }
  return (
    <section className="onboarding" aria-labelledby="onboarding-title">
      <img className="card-art" src="./assets/card.webp" alt="" width={1600} height={900} />
      {step === 0 ? <p className="muted">{t("hero.title2")}</p> : null}
      <h1 id="onboarding-title">{step === 0 ? t("hero.title1") : t(STEPS[step]!)}</h1>
      {step === 0 ? <p>{t(STEPS[0])}</p> : null}
      <div className="carousel-dots" aria-hidden="true">
        {STEPS.map((s, i) => (
          <button key={s} type="button" tabIndex={-1} {...(i === step ? { "aria-current": "step" as const } : {})} />
        ))}
      </div>
      <div className="wallet-actions" style={{ width: "100%" }}>
        <button type="button" className="secondary-button" onClick={() => setStep(STEPS.length)}>
          {t("common.skip")}
        </button>
        <button type="button" className="primary-button" onClick={() => setStep(step + 1)}>
          {step === STEPS.length - 1 ? t("onboarding.start") : t("onboarding.next")}
        </button>
      </div>
    </section>
  );
}
