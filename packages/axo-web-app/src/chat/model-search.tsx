import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Fzf, extendedMatch } from "fzf";
import { Icon } from "./icons.tsx";

export type ModelSearchOption = {
  key: string;
  id: string;
  label: string;
  detail?: string;
  searchText: string;
  groupKey?: string;
  groupLabel?: string;
  selected?: boolean;
  disabled?: boolean;
};

export function fuzzyFilterOptions<T extends { searchText: string }>(items: readonly T[], query: string): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...items];
  const fzf = new Fzf(items as readonly { searchText: string }[], {
    selector: item => item.searchText,
    match: extendedMatch,
    casing: "case-insensitive",
  });
  return fzf.find(trimmed).map(entry => entry.item as T);
}

/**
 * Shared fuzzy-searchable model list backed by fzf (Smith-Waterman v2).
 * Used everywhere models are searched: Composer, Project Settings, Global Defaults, and Providers Settings.
 */
export function ModelSearchList({
  options,
  placeholder = "Search model or provider",
  emptyMessage,
  noMatchMessage,
  headerSlot,
  footerAction,
  leadingNotice,
  trailingSlot,
  showCount = true,
  autoFocus = true,
  onSelect,
  onEscape,
}: {
  options: readonly ModelSearchOption[];
  placeholder?: string;
  emptyMessage?: string;
  noMatchMessage?: (query: string) => string;
  headerSlot?: ReactNode;
  footerAction?: { label: string; detail?: string; selected?: boolean; disabled?: boolean; onSelect: () => void };
  leadingNotice?: ReactNode;
  trailingSlot?: ReactNode;
  showCount?: boolean;
  autoFocus?: boolean;
  onSelect: (option: ModelSearchOption) => void;
  onEscape?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();

  const matches = useMemo(() => fuzzyFilterOptions(options, query), [options, query]);

  const groups = useMemo(() => {
    const grouped = new Map<string, { key: string; label?: string; items: ModelSearchOption[] }>();
    for (const option of matches) {
      const key = option.groupKey ?? "__default__";
      const existing = grouped.get(key);
      if (existing) existing.items.push(option);
      else grouped.set(key, { key, label: option.groupLabel, items: [option] });
    }
    return [...grouped.values()];
  }, [matches]);

  const flatChoices = useMemo(() => groups.flatMap(group => group.items), [groups]);
  const totalNavigable = flatChoices.length + (footerAction ? 1 : 0);
  const active = Math.min(highlighted, Math.max(0, totalNavigable - 1));
  const optionId = (index: number) => `${listId}-model-${index}`;

  useEffect(() => {
    if (autoFocus) search.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  useEffect(() => {
    if (totalNavigable > 0) {
      document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
    }
  }, [active, totalNavigable, query]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (totalNavigable > 0) {
        setHighlighted(Math.max(0, Math.min(totalNavigable - 1, active + (event.key === "ArrowDown" ? 1 : -1))));
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (active < flatChoices.length) {
        const chosen = flatChoices[active];
        if (chosen && !chosen.disabled) onSelect(chosen);
      } else if (footerAction && !footerAction.disabled) {
        footerAction.onSelect();
      }
    } else if (event.key === "Escape" && onEscape) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  };

  let runningIndex = 0;

  return (
    <>
      <div className="model-search-header">
        <input
          ref={search}
          type="search"
          role="combobox"
          aria-label="Search models"
          placeholder={placeholder}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={totalNavigable ? optionId(active) : undefined}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={128}
          value={query}
          onChange={event => { setQuery(event.target.value); setHighlighted(0); }}
          onKeyDown={onKeyDown}
        />
      </div>
      {headerSlot}
      <div className="model-results" role="listbox" aria-label="Models" id={listId}>
        {leadingNotice}
        {groups.length ? groups.map(group => (
          group.label ? (
            <div key={group.key} role="group" aria-label={group.label}>
              <p className="menu-section">{group.label}</p>
              {group.items.map(item => {
                const index = runningIndex++;
                return (
                  <button
                    id={optionId(index)}
                    key={item.key}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={Boolean(item.selected)}
                    disabled={item.disabled}
                    className={index === active ? "host-menu-item highlighted" : "host-menu-item"}
                    onPointerDown={event => event.preventDefault()}
                    onPointerEnter={() => setHighlighted(index)}
                    onClick={() => onSelect(item)}
                  >
                    <span className="menu-check">{item.selected ? <Icon name="check" size={14} /> : null}</span>
                    <span className="host-picker-label">
                      {item.label}
                      {item.detail ? <small className="model-id">{item.detail}</small> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div key={group.key}>
              {group.items.map(item => {
                const index = runningIndex++;
                return (
                  <button
                    id={optionId(index)}
                    key={item.key}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={Boolean(item.selected)}
                    disabled={item.disabled}
                    className={index === active ? "host-menu-item highlighted" : "host-menu-item"}
                    onPointerDown={event => event.preventDefault()}
                    onPointerEnter={() => setHighlighted(index)}
                    onClick={() => onSelect(item)}
                  >
                    <span className="menu-check">{item.selected ? <Icon name="check" size={14} /> : null}</span>
                    <span className="host-picker-label">
                      {item.label}
                      {item.detail ? <small className="model-id">{item.detail}</small> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )
        )) : (
          <p className="menu-note">
            {!options.length
              ? (emptyMessage ?? "No models available.")
              : (noMatchMessage ? noMatchMessage(query) : `No models match “${query}”.`)}
          </p>
        )}
        {footerAction ? (() => {
          const index = flatChoices.length;
          return (
            <button
              id={optionId(index)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={Boolean(footerAction.selected)}
              disabled={footerAction.disabled}
              className={index === active ? "host-menu-item highlighted" : "host-menu-item"}
              onPointerDown={event => event.preventDefault()}
              onPointerEnter={() => setHighlighted(index)}
              onClick={footerAction.onSelect}
            >
              <span className="menu-check">{footerAction.selected ? <Icon name="check" size={14} /> : null}</span>
              <span className="host-picker-label">
                {footerAction.label}
                {footerAction.detail ? <small className="model-id">{footerAction.detail}</small> : null}
              </span>
            </button>
          );
        })() : null}
        {trailingSlot}
      </div>
      {showCount ? <p className="model-result-count" role="status">{flatChoices.length} {flatChoices.length === 1 ? "model" : "models"}</p> : null}
    </>
  );
}
