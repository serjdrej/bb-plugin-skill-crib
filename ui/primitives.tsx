import type { ComponentProps, ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Select from "@radix-ui/react-select";
import {
  experimental_Icon as HostIcon,
  experimental_usePluginId,
} from "@get-bb/plugin-sdk/app";

type HostIconName = ComponentProps<typeof HostIcon>["name"];

const EMPTY_SELECT_SENTINEL = "__sc_empty__";

export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "accent" | "ok" | "warn" | "danger";
}) {
  const cls =
    tone === "accent"
      ? "sc-badge sc-badge-accent"
      : tone === "ok"
        ? "sc-badge sc-badge-ok"
        : tone === "warn"
          ? "sc-badge sc-badge-warn"
          : tone === "danger"
            ? "sc-badge sc-badge-danger"
            : "sc-badge";
  return <span className={cls}>{children}</span>;
}

export function EmptyCard({
  icon = "skill-crib/mark",
  title,
  description,
  actions,
}: {
  icon?: HostIconName;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="sc-empty">
      <HostIcon name={icon} className="w-5 h-5" />
      <p className="sc-empty-title">{title}</p>
      {description ? <p className="sc-empty-desc">{description}</p> : null}
      {actions ? <div className="sc-row">{actions}</div> : null}
    </div>
  );
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const pluginId = experimental_usePluginId();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="sc-dialog-overlay"
          data-bb-portaled-overlay=""
          data-bb-plugin-root=""
          data-bb-plugin={pluginId}
        />
        <Dialog.Content
          className="sc-dialog"
          data-bb-portaled-overlay=""
          data-bb-plugin-root=""
          data-bb-plugin={pluginId}
        >
          <div>
            <Dialog.Title className="sc-dialog-title">{title}</Dialog.Title>
            {description ? (
              <Dialog.Description className="sc-dialog-desc">{description}</Dialog.Description>
            ) : null}
          </div>
          {children}
          {footer ? <div className="sc-dialog-footer">{footer}</div> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function SelectField({
  value,
  onValueChange,
  options,
  placeholder = "Select…",
  ariaLabel,
  disabled,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const pluginId = experimental_usePluginId();
  const hasEmptyOption = options.some((option) => option.value === "");
  const safeValue = value === "" && hasEmptyOption ? EMPTY_SELECT_SENTINEL : value;

  return (
    <Select.Root
      value={safeValue}
      onValueChange={(next) => onValueChange(next === EMPTY_SELECT_SENTINEL ? "" : next)}
      disabled={disabled}
    >
      <Select.Trigger className="sc-select-trigger" aria-label={ariaLabel}>
        <Select.Value placeholder={placeholder} />
        <Select.Icon>
          <HostIcon name="ChevronDown" className="w-3.5 h-3.5" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          className="sc-select-content"
          position="popper"
          sideOffset={4}
          data-bb-portaled-overlay=""
          data-bb-plugin-root=""
          data-bb-plugin={pluginId}
        >
          <Select.Viewport className="sc-select-viewport">
            {options.map((option) => {
              const itemValue = option.value === "" ? EMPTY_SELECT_SENTINEL : option.value;
              return (
                <Select.Item
                  key={itemValue}
                  value={itemValue}
                  disabled={option.disabled}
                  className="sc-select-item"
                >
                  <Select.ItemText>{option.label}</Select.ItemText>
                  <Select.ItemIndicator>
                    <HostIcon name="Check" className="w-3.5 h-3.5" />
                  </Select.ItemIndicator>
                </Select.Item>
              );
            })}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  return `${(kib / 1024).toFixed(1)} MiB`;
}

export function parseTokenList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

/**
 * Extracts outline heading lines emitted by `skill-crib` (`# Heading [123 B]` or `## Heading`),
 * ignoring `#` lines inside fenced code blocks.
 * Passing the exact outline line or heading to `read_skill(section=...)` is supported by skill-crib.
 */
export function extractOutlineLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const result: string[] = [];
  let fence: string | null = null;

  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      if (fence === null) {
        fence = run;
      } else if (run[0] === fence[0] && run.length >= fence.length && rest.trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;

    // Matches skill-crib markdown heading grammar: 1..6 `#` starting at column 0 followed by a space.
    if (/^#{1,6} \S/.test(rawLine)) {
      result.push(rawLine.trimEnd());
    }
  }
  return result;
}
