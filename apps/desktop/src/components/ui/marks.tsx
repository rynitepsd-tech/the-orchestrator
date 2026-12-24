/**
 * Small identity marks: the app's orbit, project monograms, provider glyphs.
 * Drawn here rather than shipped as images so they stay crisp and themeable.
 */

import type { JSX } from "react";
import { providerVendor } from "../../store";

/**
 * The app icon as a glyph: the primary agent at the hub, advisors in orbit.
 * Spinning, it is the app's "working" indicator.
 */
export function OrbitMark({
  size = 16,
  spinning,
  className,
}: {
  size?: number;
  spinning?: boolean;
  className?: string;
}): JSX.Element {
  return (
    <svg
      className={`orbit-mark${spinning ? " spinning" : ""}${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8.6" className="orbit-ring" />
      <circle cx="12" cy="12" r="3.4" className="orbit-hub" />
      <g className="orbit-nodes">
        <circle cx="12" cy="3.4" r="2.7" />
        <circle cx="19.45" cy="16.3" r="2.7" />
        <circle cx="4.55" cy="16.3" r="2.7" />
      </g>
    </svg>
  );
}

/** "atlas-api" → "AA", "storefront" → "ST", "fieldNotes" → "FN". */
export function monogram(name: string): string {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (words.length === 0) return "•";
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2);
  return letters.toUpperCase();
}

const HUES = 8;

/** Stable colour slot for a path, so a project keeps its tile everywhere. */
function hueOf(path: string): number {
  let h = 0;
  for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
  return h % HUES;
}

export function ProjectTile({
  path,
  name,
  size = 16,
}: {
  path: string;
  name: string;
  size?: number;
}): JSX.Element {
  return (
    <span
      className={`project-tile hue-${hueOf(path)}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.52 * 10) / 10 }}
      aria-hidden="true"
    >
      {monogram(name)}
    </span>
  );
}

type Vendor = "anthropic" | "openai" | "google" | "xai" | "other";

/**
 * Who made the model. The model name outranks the provider: OpenRouter or
 * Copilot serving a Claude model should still read as Claude.
 */
export function modelVendor(model?: string, provider?: string): Vendor {
  const id = (model ?? "").toLowerCase();
  if (/claude|opus|sonnet|haiku/.test(id)) return "anthropic";
  if (/\bgpt|codex|(^|\/)o\d/.test(id)) return "openai";
  if (/gemini|gemma/.test(id)) return "google";
  if (/grok/.test(id)) return "xai";
  const vendor = providerVendor((provider ?? id.split("/")[0] ?? "").toLowerCase());
  return vendor === "anthropic" || vendor === "openai" || vendor === "google" || vendor === "xai"
    ? vendor
    : "other";
}

const RAYS = Array.from({ length: 12 }, (_, i) => {
  const a = (i * Math.PI) / 6;
  const r = i % 2 ? 8.6 : 10.4;
  return `M12 12L${(12 + Math.cos(a) * r).toFixed(2)} ${(12 + Math.sin(a) * r).toFixed(2)}`;
}).join("");

export function ProviderIcon({
  model,
  provider,
  size = 14,
}: {
  model?: string;
  provider?: string;
  size?: number;
}): JSX.Element {
  const vendor = modelVendor(model, provider);
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    className: `provider-icon v-${vendor}`,
  } as const;
  switch (vendor) {
    case "anthropic":
      return (
        <svg
          {...common}
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
        >
          <path d={RAYS} />
        </svg>
      );
    case "openai":
      return (
        <svg {...common} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7">
          {[0, 60, 120].map((deg) => (
            <rect
              key={deg}
              x="7.6"
              y="2.4"
              width="8.8"
              height="19.2"
              rx="4.4"
              transform={`rotate(${deg} 12 12)`}
            />
          ))}
        </svg>
      );
    case "google":
      return (
        <svg {...common} aria-hidden="true" fill="currentColor">
          <path d="M12 1.5c.9 5.9 4.6 9.6 10.5 10.5-5.9.9-9.6 4.6-10.5 10.5C11.1 16.6 7.4 12.9 1.5 12 7.4 11.1 11.1 7.4 12 1.5z" />
        </svg>
      );
    case "xai":
      return (
        <svg
          {...common}
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
        >
          <path d="M4 20 20 4M4 4l5.2 5.8M20 20l-5.2-5.8" />
        </svg>
      );
    default:
      return (
        <svg {...common} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9">
          <path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4z" strokeLinejoin="round" />
          <circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

/** Ring gauge for the context window. */
export function Gauge({ value, size = 16 }: { value: number; size?: number }): JSX.Element {
  const v = Math.max(0, Math.min(1, value));
  const c = 2 * Math.PI * 9;
  return (
    <svg
      className={`gauge${v >= 0.9 ? " critical" : v >= 0.75 ? " high" : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" className="gauge-track" />
      <circle
        cx="12"
        cy="12"
        r="9"
        className="gauge-fill"
        strokeDasharray={`${(c * v).toFixed(2)} ${c.toFixed(2)}`}
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}
