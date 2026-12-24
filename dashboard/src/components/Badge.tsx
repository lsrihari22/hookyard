const tones = { good: ["var(--good)", "✓"], warning: ["var(--warning)", "!"], critical: ["var(--critical)", "×"], neutral: ["var(--muted)", "•"] } as const;

export function Badge({ tone, children }: { tone: keyof typeof tones; children: string }) {
  const [color, icon] = tones[tone];
  return (
    <span className="inline-flex items-center gap-1.5 text-[13px] whitespace-nowrap">
      <span
        aria-hidden
        className="grid size-4 place-items-center rounded-full text-[11px] leading-none font-bold"
        style={{ background: color, color: tone === "critical" || tone === "neutral" ? "var(--card)" : "#191919" }}
      >
        {icon}
      </span>
      {children}
    </span>
  );
}
