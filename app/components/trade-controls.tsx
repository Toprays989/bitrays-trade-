"use client";

export function TradeRefresh({
  busy,
  onClick,
  scope,
}: {
  busy: boolean;
  onClick: () => void;
  scope: string;
}) {
  return (
    <button
      type="button"
      className="trade-refresh secondary-btn"
      disabled={busy}
      title={`刷新${scope}`}
      aria-label={`刷新${scope}`}
      aria-busy={busy}
      onClick={onClick}
    >
      <svg
        aria-hidden="true"
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6" />
      </svg>
      {busy ? "刷新中…" : "刷新"}
    </button>
  );
}
