// The design system widgets: Bottom Sheet, Slide to confirm, Segmented
// Toggle, Switch, Keypad, Activity Row and Timeline.
import { type ReactNode, useEffect, useRef, useState } from "react";

import { pressKey } from "../domain/money";
import { useStore } from "../state/store";
import { Icon, type IconName } from "./Icon";

/** Close a full-screen layer with Escape (a `Sheet` gets it from its dialog). */
export function useEscape(onClose: () => void): void {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
}

/** A bottom sheet (modal dialog) with a sticky head and a visible close button. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useStore();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
  }, []);
  return (
    <dialog
      ref={ref}
      className="app-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}

/**
 * Slide to confirm: drag the handle to the end (or press Enter/Space on it)
 * to run `onConfirm`. Disabled while `busy`.
 */
export function SlideToConfirm({ label, onConfirm, busy = false, disabled = false }: { label: string; onConfirm: () => void; busy?: boolean; disabled?: boolean }) {
  const track = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const start = useRef<number | undefined>(undefined);
  const max = () => (track.current ? track.current.clientWidth - 56 : 0);
  const inactive = busy || disabled;
  const finish = () => {
    const done = max() > 0 && offset >= max() * 0.9;
    start.current = undefined;
    setOffset(0);
    if (done && !inactive) onConfirm();
  };
  return (
    <div ref={track} className="slide-confirm" {...(busy ? { "data-busy": "" } : {})}>
      <span>{label}</span>
      <button
        type="button"
        aria-label={label}
        disabled={inactive}
        style={{ transform: `translateX(${offset}px)` }}
        onPointerDown={(e) => {
          if (inactive) return;
          start.current = e.clientX - offset;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => start.current !== undefined && setOffset(Math.min(max(), Math.max(0, e.clientX - start.current)))}
        onPointerUp={finish}
        onPointerCancel={() => {
          start.current = undefined;
          setOffset(0);
        }}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !inactive) {
            e.preventDefault();
            onConfirm();
          }
        }}
      >
        <Icon name={busy ? "loader-circle" : "arrow-right"} className={busy ? "spinner" : undefined} />
      </button>
    </div>
  );
}

/** A segmented toggle. */
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: readonly { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" className="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}

/** The merchant keypad: digits, decimal comma, delete. Integer lovelace math happens in `pressKey`. */
export function Keypad({ value, onChange, decimal }: { value: string; onChange: (v: string) => void; decimal: string }) {
  const { t } = useStore();
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "back"];
  return (
    <div className="cashier-keypad">
      {keys.map((k) => (
        <button key={k} type="button" className="keypad-button" aria-label={k === "back" ? t("common.back") : k === "." ? decimal : k} onClick={() => onChange(pressKey(value, k))}>
          {k === "back" ? <Icon name="delete" /> : k === "." ? decimal : k}
        </button>
      ))}
    </div>
  );
}

export type RowTone = "paid" | "confirming" | "refunded" | "default";

/** One row of Activity or History. */
export function ActivityRow({ icon, tone = "default", name, date, amount, status, onClick }: { icon: IconName; tone?: RowTone; name: string; date: string; amount: string; status: string; onClick?: () => void }) {
  return (
    <button type="button" className="activity-row" onClick={onClick}>
      <span className={`transaction-icon status-${tone}`}>
        <Icon name={icon} size={18} />
      </span>
      <span className="activity-label">
        <span className="activity-name">{name}</span>
        <span className="activity-date">{date}</span>
      </span>
      <span className="activity-amount">
        <span>{amount}</span>
        <span className={`payment-status status-${tone}`}>
          <span />
          {status}
        </span>
      </span>
      <Icon name="chevron-right" size={18} className="row-chevron" />
    </button>
  );
}

/** A status timeline: steps before `current` are complete. */
export function Timeline({ steps, current }: { steps: readonly string[]; current: number }) {
  return (
    <ol className="timeline">
      {steps.map((label, i) => (
        <li key={label} className={i < current ? "complete" : i === current ? "current" : undefined} aria-current={i === current ? "step" : undefined}>
          <span className="timeline-icon">{i < current ? <Icon name="check" size={14} /> : null}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}
