"use client";

import { useState, useLayoutEffect, useRef, type ReactNode } from "react";

export function ManagementList<T>({
  name,
  items,
  options,
  match,
  keywords,
  placeholder,
  children,
}: {
  name: string;
  items: readonly T[];
  options: Record<string, string>;
  match: (item: T, status: string) => boolean;
  keywords: (item: T) => string;
  placeholder: string;
  children: (rows: T[]) => ReactNode;
}) {
  const [query, setQuery] = useState(""),
    [status, setStatus] = useState("ALL"),
    [size, setSize] = useState(12),
    [page, setPage] = useState(1);
  const term = query.trim().toLowerCase();
  const rows = items.filter(
    (item) =>
      (status === "ALL" || match(item, status)) &&
      (!term || keywords(item).toLowerCase().includes(term)),
  );
  const pages = Math.max(1, Math.ceil(rows.length / size)),
    current = Math.min(page, pages),
    start = (current - 1) * size;
  const top = useRef<HTMLDivElement>(null);
  function go(next: number) {
    setPage(next);
    if (top.current && top.current.getBoundingClientRect().top < 0)
      top.current.scrollIntoView({ block: "start" });
  }
  return (
    <>
      <div className="management-tools" ref={top}>
        <input
          type="search"
          aria-label={"搜索" + name}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(1);
          }}
        />
        <select
          aria-label={name + "筛选"}
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="ALL">全部状态</option>
          {Object.entries(options).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!query && status === "ALL"}
          onClick={() => {
            setQuery("");
            setStatus("ALL");
            setPage(1);
          }}
        >
          清除本栏筛选
        </button>
        <span role="status">
          匹配 {rows.length} / {items.length} 项
        </span>
      </div>
      {rows.length ? (
        children(rows.slice(start, start + size))
      ) : items.length ? (
        <div className="trade-empty management-empty">
          没有匹配的{name}，请调整筛选条件。
        </div>
      ) : null}
      {items.length > 12 && rows.length > 0 && (
        <nav className="management-pages" aria-label={name + "分页"}>
          <select
            aria-label={name + "每页数量"}
            value={size}
            onChange={(e) => {
              setSize(Number(e.target.value));
              go(1);
            }}
          >
            {[12, 24, 48].map((n) => (
              <option key={n} value={n}>
                每页 {n} 项
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={current === 1}
            onClick={() => go(current - 1)}
          >
            上一页
          </button>
          <span aria-live="polite">
            第 {current} / {pages} 页
          </span>
          <button
            type="button"
            disabled={current === pages}
            onClick={() => go(current + 1)}
          >
            下一页
          </button>
        </nav>
      )}
    </>
  );
}

// Keep focus inside the active confirmation. Escape only cancels, never submits.
export function ActionDialog({
  title,
  busy,
  cancel,
  children,
}: {
  title: string;
  busy: boolean;
  cancel: () => void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const node = root.current;
    (
      node?.querySelector<HTMLElement>(
        ".modal-confirm-input,button:not(:disabled)",
      ) ?? node
    )?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div
      ref={root}
      className="modal-backdrop management-confirm"
      tabIndex={-1}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={title}
      aria-busy={busy}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy) cancel();
          return;
        }
        if (event.key !== "Tab") return;
        const controls = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button:enabled,input:enabled,select:enabled,a[href]",
          ),
        );
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        if (
          !edge ||
          event.target === edge ||
          event.target === event.currentTarget
        ) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}
    >
      {children}
    </div>
  );
}
