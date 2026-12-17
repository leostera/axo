import { useId, useRef, useState, type ReactNode } from "react";
import { isProjectEmoji, projectIcons, projectSymbols, type Project } from "@axo/protocol";
import { Icon } from "./icons.tsx";

type Choice = Pick<Project, "icon" | "symbol">;
const presets = [
  "🚀", "🛰️", "🪐", "🌙", "✨", "🔥", "🌱", "🌊",
  "🧪", "🔬", "🧠", "🤖", "🦀", "🐙", "🦊", "🐳",
];

export function ProjectIcon({ project, size = 16 }: { project: Choice; size?: number }) {
  const { icon, symbol } = project;
  const named = symbol ? projectSymbols.find(name => name === symbol) : icon;
  if (named) return <span className={"project-symbol symbol-" + named}><Icon name={named} size={size} /></span>;
  return <span className="project-symbol symbol-emoji" aria-hidden="true" style={{ fontSize: size }}>{symbol}</span>;
}

export function ProjectIconPicker({ icon, symbol, onChange, children }: Choice & {
  onChange(value: Choice): void; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  function close() {
    setOpen(false);
    setInvalid(null);
    toggle.current?.focus({ preventScroll: true });
  }
  function option(value: Choice) {
    const label = value.symbol ?? value.icon;
    return <button key={label} type="button" aria-label={label} title={label}
      aria-pressed={label === (symbol ?? icon)} onClick={() => {
        onChange(value);
        if (open) close();
      }}>
      <ProjectIcon project={value} size={18} />
    </button>;
  }
  return <div className="project-icons" role="group" aria-label="Project icon"
    onKeyDown={event => {
      if (open && event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        close();
      }
    }}>
    {projectIcons.map(item => option({ icon: item }))}
    <button type="button" ref={toggle} className="project-icons-more" aria-expanded={open}
      title="More icons and emoji" aria-label="More icons and emoji" aria-controls={open ? id : undefined}
      aria-pressed={!!symbol} onClick={() => open ? close() : setOpen(true)}>
      {symbol ? <ProjectIcon project={{ icon, symbol }} size={18} /> : <Icon name="smile" size={18} />}
      <Icon name="chevronDown" size={12} />
    </button>
    {children}
    {open && <div className="project-icon-options" id={id}>
      <div role="group" aria-label="More icons">
        {projectSymbols.map(item => option({ icon, symbol: item }))}
      </div>
      <div role="group" aria-label="Emoji">
        {presets.map(item => option({ icon, symbol: item }))}
      </div>
      <input type="text" aria-label="Custom emoji" placeholder="Type or paste an emoji"
        autoComplete="off" spellCheck={false} aria-invalid={invalid !== null}
        value={invalid ?? (symbol && isProjectEmoji(symbol) ? symbol : "")}
        onFocus={event => event.target.select()}
        onChange={event => {
          const value = event.target.value.trim();
          const error = value !== "" && !isProjectEmoji(value);
          event.target.setCustomValidity(error ? "Use a single emoji." : "");
          setInvalid(error ? value : null);
          if (!error) onChange({ icon, symbol: value || undefined });
        }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!invalid) close();
        }} />
      {invalid && <span role="alert">Use a single emoji.</span>}
    </div>}
  </div>;
}
