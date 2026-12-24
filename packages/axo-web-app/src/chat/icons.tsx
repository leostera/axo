import { BrandIcon } from "./brand-icon.tsx";
import type { ToolActivity, ToolKind } from "./transcript.ts";

/** The few symbols the chat uses, drawn after their SF Symbols counterparts on the phone. */
export type IconName =
  | "axo" | "chart" | "orbit" | "cube" | "bolt" | "layers" | "sidebar"
  | "database" | "cpu" | "network" | "globe" | "flask" | "shield" | "book" | "rocket" | "star" | "smile"
  | "branch" | "origin" | "northEast" | "history" | "backtrack"
  | "queued" | "grip" | "steer" | "trash"
  | "chat" | "skill" | "sessions" | "eye" | "more" | "apps" | "menu" | "info" | "person" | "gear" | "compose" | "arrowUp" | "laptop" | "copy" | "check"
  | "close" | "terminal" | "code" | "pencil" | "doc" | "search" | "wrench" | "warning" | "pair" | "arrowDown" | "arrowLeft" | "clock"
  | "micSlash" | "waveform" | "stopFill" | "sparkles" | "closeCircle" | "share" | "question" | "moon" | "signOut" | "plug" | "mail" | "chevronLeft" | "chevronRight" | "calendar" | "folder" | "table" | "contacts" | "presentation" | "checklist" | "video" | "cloud" | "paperclip"
  | "fork" | "archive" | "pin" | "pinFill" | "plus" | "mic" | "camera" | "photo" | "chevronDown" | "restart"
  | "bell" | "macStudio" | "macMini" | "desktop" | "tower" | "linux" | "windows";

const paths: Record<IconName, string> = {
  axo: "M4.5 14C4.5 9.5 7.8 6.5 12 6.5S19.5 9.5 19.5 14Q19.5 18 12 18T4.5 14ZM8.5 13v.2m7-.2v.2m-4.5.8q1 .5 2 0M6.7 8.5 3 5M5 11l-4-1M4.5 14l-3 1m15.8-6.5L21 5m-2 6 4-1m-3.5 4 3 1",
  database: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
  cpu: "M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9 9h6v6H9ZM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  network: "M9 3h6v5H9zM2 16h6v5H2zm14 0h6v5h-6zM12 8v4m-7 4v-4h14v4",
  globe: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0Zm0 0h18m-9-9c-5 5-5 13 0 18 5-5 5-13 0-18Z",
  flask: "M9 3h6m-5 0v7L4 19q-1 2 1.5 2h13q2.5 0 1.5-2l-6-9V3M7 15h10",
  shield: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM9 12l2 2 4-4",
  book: "M12 6C9 4 6 4 2 4.5v14C6 18 9 18 12 20c3-2 6-2 10-1.5v-14C18 4 15 4 12 6Zm0 0v14",
  rocket: "M7 13C10 6 15 3 21 3c0 6-3 11-10 14ZM9 9H5l-3 4h5m8 2v4l-4 3v-5m5-9a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3ZM7 18l-4 3 2-5",
  star: "m12 2 3 6.5 7 .8-5.2 4.9 1.4 7L12 17.6l-6.2 3.6 1.4-7L2 9.3l7-.8Z",
  smile: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0ZM9 10v.5m6-.5v.5M8.5 14q3.5 4 7 0",
  chart: "M4 3v17h17M9 15v-4m5 4V5m5 10V8",
  orbit: "M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm-1-9a9 9 0 0 0-9 13m1.5 2.5a9 9 0 0 0 14-11M19 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  cube: "m12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10",
  bolt: "M14 2 4 14h7l-1 8 10-12h-7z",
  layers: "m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5",
  branch: "M6 3v12m3 3a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm12-12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm-3 3a9 9 0 0 1-9 9",
  origin: "M9 14 4 9l5-5M4 9h12a4 4 0 0 1 4 4v7",
  northEast: "M6 18 18 6M6 6h12v12",
  history: "M3 12a9 9 0 1 1 2.5 6M3 4v8h7M12 7v5l3 2",
  backtrack: "M9 14 4 9l5-5M4 9h10a5.5 5.5 0 0 1 0 11H9",
  grip: "M9 5h.4M15 5h.4M9 12h.4M15 12h.4M9 19h.4M15 19h.4",
  queued: "M4 4v12a3 3 0 0 0 3 3h13m-3-3 3 3-3 3M9 6h10M9 11h6",
  steer: "M3 5v4a4 4 0 0 0 4 4h14m-5-5 5 5-5 5",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7",
  chat: "M4 20.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8Z",
  apps: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4",
  skill: "M12 2 4 6.6v10.8L12 22l8-4.6V6.6L12 2ZM4 6.6l8 4.7 8-4.7M12 11.3V22M4 12l8 4.6 8-4.6",
  sessions: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM7 10h.1m3.9 0h6M7 14h.1m3.9 0h6",
  eye: "M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Zm10-2.75a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5Z",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  menu: "M5 9h14M5 15h14",
  sidebar: "M5 3.5h14a3 3 0 0 1 3 3v11a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-11a3 3 0 0 1 3-3ZM9 3.5v17",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-10v6m0-9.5v.5",
  person: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-6 5.5c1.2-2 3.4-3 6-3s4.8 1 6 3",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3c0-.5 0-1-.1-1.4l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2.4-1.4L14 2.6h-4l-.5 2.6c-.9.3-1.7.8-2.4 1.4l-2.4-1-2 3.4 2 1.6a7.7 7.7 0 0 0 0 2.8l-2 1.6 2 3.4 2.4-1c.7.6 1.5 1.1 2.4 1.4l.5 2.6h4l.5-2.6c.9-.3 1.7-.8 2.4-1.4l2.4 1 2-3.4-2-1.6c.1-.4.1-.9.1-1.4Z",
  compose: "M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5Z",
  arrowUp: "M12 19V5m-6 6 6-6 6 6",
  arrowDown: "M12 5v14m6-6-6 6-6-6",
  arrowLeft: "M19 12H5m6-6-6 6 6 6",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v4.5l3 1.8",
  laptop: "M5 6a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v9H5V6Zm-3 11h20l-1 2H3l-1-2Z",
  // A deep, square box with ports along the front's bottom.
  macStudio: "M5 7h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Zm2 8h3m6 0h1",
  // A flat square box with a light at its front.
  macMini: "M4 10h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Zm13 3h1",
  // A screen on a stand.
  desktop: "M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm8 12v4m-4 0h8",
  // A compact penguin: rounded body, eyes, beak and feet.
  linux: "M8 10V7a4 4 0 0 1 8 0v3c2 2 3 5 2 8H6c-1-3 0-6 2-8Zm2-3v.5m4-.5v.5m-4 2 2 1.5 2-1.5M6 18l-3 3h7m8-3 3 3h-7",
  windows: "M3 5l8-1v8H3V5Zm10-1 8-1v9h-8V4ZM3 14h8v8l-8-1v-7Zm10 0h8v9l-8-1v-8Z",
  // A tall case with holes in its front.
  tower: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm2.5 4h0m3 0h0m-3 3h0m3 0h0m-3 3h0m3 0h0",
  copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1Zm-4 6H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  check: "m5 12 5 5L20 7",
  close: "M6 6l12 12M18 6 6 18",
  terminal: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm3 5 3 3-3 3m5 0h5",
  code: "m8 6-5 6 5 6m8-12 5 6-5 6m-2-14-4 16",
  pencil: "M4 20h4L19 9l-4-4L4 16v4Zm9-13 4 4M13 20h7",
  doc: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M9 13h6m-6 4h6",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5-2 5 5",
  wrench: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z",
  warning: "M12 4 2.5 20h19L12 4Zm0 6v4m0 3v.5",
  pair: "M12 3v12m-4-4 4 4 4-4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4",
  micSlash: "M15 9.3V6a3 3 0 0 0-5.7-1.3M9 9v3a3 3 0 0 0 4.6 2.5M18 11a6 6 0 0 1-1 3.3M6 11a6 6 0 0 0 9.5 4.9M12 17v4m-3 0h6M4 4l16 16",
  waveform: "M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4",
  stopFill: "M8 7h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z",
  sparkles: "M10 3.5 11.6 8 16 9.5 11.6 11 10 15.5 8.4 11 4 9.5 8.4 8 10 3.5ZM17.5 13l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z",
  closeCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-3-12 6 6m0-6-6 6",
  question: "M12 20c4.4 0 8-3.1 8-7s-3.6-7-8-7-8 3.1-8 7c0 1.6.6 3.1 1.6 4.3L5 21l3.7-1.6c1 .4 2.1.6 3.3.6Zm-2-9a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2m0 2.2v.3",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z",
  signOut: "M14 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h8M10 12h11m-3-3 3 3-3 3",
  share: "M12 3v12M8 7l4-4 4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1",
  plug: "M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-10 0V8Zm5 8v5",
  calendar: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm-1 5h16M8 3v4m8-4v4",
  folder: "M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6Z",
  table: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm-1 6h18M3 15h18M9 10v10",
  contacts: "M9 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5 7c.8-2.4 2.7-4 5-4s4.2 1.6 5 4M16 7h5m-5 4h5m-3 4h3",
  presentation: "M3 4h18M4 4v11a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V4M12 16v4m-4 0h8M8 12l3-3 2 2 3-3",
  checklist: "M4 6l1.5 1.5L8 5m-4 7l1.5 1.5L8 11m-4 7l1.5 1.5L8 17M11 6h9m-9 6h9m-9 6h9",
  video: "M4 7a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7Zm12 3.5 4-2.5v8l-4-2.5",
  cloud: "M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9H7Z",
  paperclip: "M20 11.5 12 19.5a4.6 4.6 0 0 1-6.5-6.5l8-8a3 3 0 0 1 4.3 4.3l-8 8a1.5 1.5 0 0 1-2.1-2.1l7.3-7.3",
  chevronLeft: "m15 5-7 7 7 7",
  chevronDown: "m5 9 7 7 7-7",
  fork: "M6 7v3q0 2 2 2h8q2 0 2-2V7m-6 5v5M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm12 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-6 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  archive: "M3 4h18v4H3zM5 8v12h14V8m-9 4h4",
  restart: "M20 12a8 8 0 1 1-2.3-5.7M20 4v4.5h-4.5",
  pin: "M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Zm3 11v7",
  pinFill: "M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Zm3 11v7",
  plus: "M12 4v16M4 12h16",
  mic: "M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm-6-3a6 6 0 0 0 12 0m-6 6v4",
  camera: "M4 8a1 1 0 0 1 1-1h3l1.5-2h5L16 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8Zm8 8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z",
  photo: "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm-1 12 4.5-4.5 4 4 2.5-2.5L20 18M15.5 9.5a1 1 0 1 0 0-.01",
  chevronRight: "m9 5 7 7-7 7",
  mail: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 1 8 7 8-7",
};

const toolIcons: Record<ToolKind, IconName> = {
  shell: "terminal", edit: "pencil", file: "doc", search: "search", generic: "wrench",
};

export function toolIcon(tool: Pick<ToolActivity, "name" | "kind">): IconName {
  const raw = tool.name.replace(/^functions\./, "");
  const mcp = /^mcp__(.+?)__(.+)$/.exec(raw);
  const server = (mcp?.[1] ?? "").toLowerCase();
  const base = (mcp?.[2] ?? raw).toLowerCase();
  const target = mcp && server !== "axo" ? `${server}_${base}` : base;

  if (base === "codemode" || base === "mcpscript" || base === "exec") return "code";
  if (base === "bash" || base === "shell" || base === "exec_command" || base === "shell_command"
    || base === "terminal" || base.startsWith("terminals_") || base.includes("terminal") || base.includes("shell")) return "terminal";
  if (base === "edit") return "pencil";
  if (base === "agents_create" || base === "start_agent" || base === "agents_wake") return "compose";
  if (base === "agents_prompt") return "chat";
  if (base.startsWith("agents_") || base.startsWith("sessions_")) return "sessions";
  if (base.startsWith("projects_") || target.includes("project")) return "folder";
  if (base.startsWith("apps_") || base === "computer_list_apps" || base.endsWith("_apps")) return "apps";
  if (base.startsWith("hosts_")) return "desktop";
  if (base.startsWith("windows_") || base.startsWith("computer_") || base.startsWith("screen_") || base.startsWith("screenshot")) return "laptop";
  if (base.startsWith("elicitation_")) return "question";
  if (base.startsWith("timers_") || base.startsWith("schedule_")) return "history";
  if (target.includes("clankmail") || /(?:^|_)(?:e?mail)(?:_|$)/.test(target)) return "mail";
  if (base === "search" || base === "grep" || base === "find" || base === "ls" || base.endsWith("_search")) return "search";
  if (base === "read" || base === "write" || base.startsWith("files_") || base.startsWith("app_assets_")) return "doc";
  return toolIcons[tool.kind];
}

/** Drawn filled, as their ".fill" SF Symbols are. */
const filled: ReadonlySet<IconName> = new Set(["stopFill", "sparkles", "pinFill"]);

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  if (name === "linux" || name === "windows" || name === "cloud") return <span className="icon" data-icon={name}><BrandIcon name={name} size={size} /></span>;
  const solid = filled.has(name);
  return (
    <svg className="icon" data-icon={name} width={size} height={size} viewBox="0 0 24 24" fill={solid ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth={solid ? 1 : name === "more" ? 3.5 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
