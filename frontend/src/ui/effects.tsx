// Feedback, all synthesized with Web Audio (no files): an electric zap and a
// lightning bolt when an NFC tag is written; a short glassy beep when a card
// is read (NFC, camera or photo), and a soft low tone when what was read is
// not a card. Sounds follow the Sounds setting; the bolt, reduced motion.
import { useMemo } from "react";

/** How long the bolt stays on screen. */
export const BOLT_MS = 900;

let context: AudioContext | undefined;
let bus: GainNode | undefined;

function audio(): AudioContext | undefined {
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return Ctor ? (context ??= new Ctor()) : undefined;
}

/** Decaying stereo noise: a small room for the reverb. */
function roomImpulse(ctx: AudioContext, seconds: number): AudioBuffer {
  const length = Math.round(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const decay = 5.5 / length;
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i * decay) * (i < 64 ? i / 64 : 1);
  }
  return buffer;
}

/** Crackle: short noise bursts that thin out over `seconds`. */
function crackle(ctx: AudioContext, seconds: number): AudioBuffer {
  const length = Math.round(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let at = 0;
  while (at < length) {
    const progress = at / length;
    const burst = Math.round(ctx.sampleRate * (0.0008 + Math.random() * 0.003));
    const level = (1 - progress) ** 1.5 * (0.5 + Math.random() * 0.5);
    for (let i = 0; i < burst && at + i < length; i++) data[at + i] = (Math.random() * 2 - 1) * level * (1 - i / burst);
    at += burst + Math.round(ctx.sampleRate * (0.001 + Math.random() * 0.012 * (0.3 + progress * 2)));
  }
  return buffer;
}

/** The output chain, built once: compressor, plus a filtered reverb and a feedback echo. */
function output(ctx: AudioContext): GainNode {
  if (bus) return bus;
  const input = ctx.createGain();
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -10;
  compressor.ratio.value = 10;
  compressor.attack.value = 0.001;
  compressor.release.value = 0.1;
  compressor.connect(ctx.destination);
  input.connect(compressor);
  const reverb = ctx.createConvolver();
  reverb.buffer = roomImpulse(ctx, 1.6);
  const high = ctx.createBiquadFilter();
  high.type = "highpass";
  high.frequency.value = 900;
  const low = ctx.createBiquadFilter();
  low.type = "lowpass";
  low.frequency.value = 7500;
  const wet = ctx.createGain();
  wet.gain.value = 0.55;
  input.connect(high).connect(reverb).connect(low).connect(wet).connect(compressor);
  const echo = ctx.createDelay(1);
  echo.delayTime.value = 0.09;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.3;
  const send = ctx.createGain();
  send.gain.value = 0.5;
  high.connect(echo);
  echo.connect(feedback).connect(echo);
  echo.connect(send).connect(reverb);
  return (bus = input);
}

/**
 * One note of a beep: a sine with a quiet triangle an octave below for body,
 * a 3 ms attack and an exponential fade, sent mostly dry with a touch of the
 * shared room so it sits with the zap.
 */
function note(ctx: AudioContext, at: number, freq: number, length: number, level: number): void {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(level, at + 0.003);
  gain.gain.exponentialRampToValueAtTime(0.0005, at + length);
  gain.connect(ctx.destination);
  const room = ctx.createGain();
  room.gain.value = 0.18;
  gain.connect(room).connect(output(ctx));
  for (const [type, f, mix] of [["sine", freq, 1], ["triangle", freq / 2, 0.22]] as const) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = f;
    const amount = ctx.createGain();
    amount.gain.value = mix;
    osc.connect(amount).connect(gain);
    osc.start(at);
    osc.stop(at + length + 0.02);
  }
}

/**
 * A card read: "ok" is a quick rising two-note beep (G6 → C7, 160 ms in all);
 * "no" (not a card, no code) a softer falling pair (E5 → A4). Both vibrate.
 */
export function readFeedback(kind: "ok" | "no", sound: boolean): void {
  navigator.vibrate?.(kind === "ok" ? 25 : [15, 50, 15]);
  if (!sound) return;
  const ctx = audio();
  if (!ctx) return;
  void ctx.resume();
  const now = ctx.currentTime;
  if (kind === "ok") {
    note(ctx, now, 1568, 0.09, 0.22);
    note(ctx, now + 0.07, 2093, 0.14, 0.2);
  } else {
    note(ctx, now, 659, 0.11, 0.16);
    note(ctx, now + 0.09, 440, 0.16, 0.14);
  }
}

/** The zap of a tag written: crackle plus two sawtooth sweeps frequency-modulated by a low square wave. */
export function zap(): void {
  const ctx = audio();
  if (!ctx) return;
  void ctx.resume();
  const out = output(ctx);
  const now = ctx.currentTime;
  const pitch = 0.92 + Math.random() * 0.16;
  const length = 0.48;

  const noise = ctx.createBufferSource();
  noise.buffer = crackle(ctx, length);
  const noiseFilter = ctx.createBiquadFilter();
  noiseFilter.type = "highpass";
  noiseFilter.frequency.value = 2600;
  const noiseGain = ctx.createGain();
  noiseGain.gain.value = 1.2;
  noise.connect(noiseFilter).connect(noiseGain).connect(out);
  noise.start(now);

  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0, now);
  envelope.gain.linearRampToValueAtTime(0.38, now + 0.004);
  envelope.gain.exponentialRampToValueAtTime(0.001, now + length - 0.02);
  const band = ctx.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = 3200 * pitch;
  band.Q.value = 0.9;
  band.connect(envelope).connect(out);

  const buzz = ctx.createOscillator();
  buzz.type = "square";
  buzz.frequency.value = 55 + Math.random() * 20;
  const depth = ctx.createGain();
  depth.gain.value = 700;
  buzz.connect(depth);
  for (const ratio of [1, 1.34]) {
    const saw = ctx.createOscillator();
    saw.type = "sawtooth";
    saw.frequency.setValueAtTime(2600 * ratio * pitch, now);
    saw.frequency.exponentialRampToValueAtTime(700 * ratio * pitch, now + length * 0.62);
    depth.connect(saw.frequency);
    saw.connect(band);
    saw.start(now);
    saw.stop(now + length);
  }
  buzz.start(now);
  buzz.stop(now + length);
}

/** A jagged path from the top centre down to `bottom`, with `steps` kinks. */
function boltPath(bottom: number, steps: number, spread: number, x0 = 60, y0 = 0): string {
  let x = x0;
  let y = y0;
  let d = `M${x} ${y}`;
  const dy = (bottom - y0) / steps;
  for (let i = 0; i < steps; i++) {
    x = Math.max(4, Math.min(116, x + (Math.random() * 2 - 1) * spread));
    y += dy * (0.7 + Math.random() * 0.6);
    d += ` L${x.toFixed(1)} ${Math.min(bottom, y).toFixed(1)}`;
  }
  return d;
}

/** A lightning bolt striking the element below it; remount it (new `key`) for each strike. */
export function Bolt() {
  const { core, forks } = useMemo(() => {
    const core = boltPath(300, 11, 16);
    const forks = [0, 1].map(() => {
      const startY = 60 + Math.random() * 120;
      return boltPath(startY + 70 + Math.random() * 50, 4, 14, 40 + Math.random() * 40, startY);
    });
    return { core, forks };
  }, []);
  return (
    <span className="lightning" aria-hidden="true">
      <span className="lightning-flash" />
      <svg viewBox="0 0 120 300" preserveAspectRatio="none">
        <path className="bolt-glow" d={core} />
        {forks.map((f, i) => (
          <path key={i} className="bolt-fork" d={f} />
        ))}
        <path className="bolt-core" d={core} pathLength={1} />
      </svg>
    </span>
  );
}
