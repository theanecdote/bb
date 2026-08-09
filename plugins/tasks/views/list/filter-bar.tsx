import { useMemo, useState, type ReactNode } from "react";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type TaskPriority,
  type TaskStatus,
} from "../../shared/contract.js";
import { TASK_SORTS, type TaskSort } from "../../shared/sort.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@bb/shared-ui/dropdown-menu";
import { Icon, type IconName } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import { PriorityIcon, StatusIcon } from "./icons.js";
import {
  PRIORITY_LABELS,
  SORT_LABELS,
  STATUS_LABELS,
  type LabelFilterOption,
} from "./lib.js";

function toggled<T>(values: readonly T[], value: T, checked: boolean): T[] {
  if (checked) return values.includes(value) ? [...values] : [...values, value];
  return values.filter((existing) => existing !== value);
}

function FilterChip({
  icon,
  label,
  selectedNames,
  contentClassName,
  onOpenChange,
  children,
}: {
  icon: IconName;
  label: string;
  selectedNames: readonly string[];
  contentClassName?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const active = selectedNames.length > 0;
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs max-md:pointer-coarse:h-8",
            active
              ? "border-border bg-secondary text-foreground"
              : "border-dashed border-border text-muted-foreground hover:border-input hover:text-foreground",
          )}
        >
          <Icon name={icon} className="size-3" />
          {label}
          {active ? (
            <span className="max-w-48 truncate font-medium @max-md:max-w-24">
              {selectedNames.join(", ")}
            </span>
          ) : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className={cn("min-w-44", contentClassName)}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SortChip({
  sort,
  onChange,
}: {
  sort: TaskSort;
  onChange: (sort: TaskSort) => void;
}) {
  const active = sort !== "manual";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-6 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs max-md:pointer-coarse:h-8",
            active
              ? "border-border bg-secondary text-foreground"
              : "border-dashed border-border text-muted-foreground hover:border-input hover:text-foreground",
          )}
        >
          <Icon name="Sort" className="size-3" />
          Sort
          {active ? (
            <span className="font-medium">{SORT_LABELS[sort]}</span>
          ) : null}
        </button>
      </DropdownMenuTrigger>
      {/* Checkbox items with exactly-one-checked semantics: the shared radio
          primitives render nothing on compact viewports. */}
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        mobileTitle="Sort tasks"
      >
        {TASK_SORTS.map((option) => (
          <DropdownMenuCheckboxItem
            key={option}
            checked={sort === option}
            onCheckedChange={(checked) => {
              if (checked === true) onChange(option);
            }}
          >
            {SORT_LABELS[option]}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface ListFilterState {
  statuses: TaskStatus[];
  priorities: TaskPriority[];
  labelNames: string[];
}

export const EMPTY_FILTERS: ListFilterState = {
  statuses: [],
  priorities: [],
  labelNames: [],
};

export function hasActiveFilters(filters: ListFilterState): boolean {
  return (
    filters.statuses.length > 0 ||
    filters.priorities.length > 0 ||
    filters.labelNames.length > 0
  );
}

export function ListFilterBar({
  filters,
  onChange,
  sort,
  onSortChange,
  labelOptions,
  taskCount,
  selectLabel,
  onSelect,
}: {
  filters: ListFilterState;
  onChange: (filters: ListFilterState) => void;
  sort: TaskSort;
  onSortChange: (sort: TaskSort) => void;
  labelOptions: readonly LabelFilterOption[];
  taskCount: number | undefined;
  selectLabel?: string;
  onSelect?: () => void;
}) {
  const [labelSearch, setLabelSearch] = useState("");
  const keepOpen = (event: Event) => event.preventDefault();
  // Show the Label chip whenever there are options or a remembered selection
  // (including stale names that no longer exist in the catalog).
  const showLabelChip =
    labelOptions.length > 0 || filters.labelNames.length > 0;
  const normalizedLabelSearch = labelSearch.trim().toLocaleLowerCase();
  const visibleLabelOptions = useMemo(
    () =>
      normalizedLabelSearch === ""
        ? labelOptions
        : labelOptions.filter((option) =>
            option.name.toLocaleLowerCase().includes(normalizedLabelSearch),
          ),
    [labelOptions, normalizedLabelSearch],
  );
  const staleLabelNames = filters.labelNames.filter(
    (name) =>
      !labelOptions.some((option) => option.name === name) &&
      (normalizedLabelSearch === "" ||
        name.toLocaleLowerCase().includes(normalizedLabelSearch)),
  );
  return (
    // The chips live in their own horizontal scroller while the task count is
    // pinned outside it, so the count never wraps and stays visible however
    // many chips overflow a narrow container.
    <div className="flex shrink-0 items-center gap-1.5 border-b border-border-hairline px-3.5 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        <FilterChip
          icon="Circle"
          label="Status"
          selectedNames={filters.statuses.map(
            (status) => STATUS_LABELS[status],
          )}
        >
          {TASK_STATUSES.map((status) => (
            <DropdownMenuCheckboxItem
              key={status}
              checked={filters.statuses.includes(status)}
              onSelect={keepOpen}
              onCheckedChange={(checked) =>
                onChange({
                  ...filters,
                  statuses: toggled(filters.statuses, status, checked === true),
                })
              }
            >
              <span className="flex items-center gap-2">
                <StatusIcon status={status} className="size-3" />
                {STATUS_LABELS[status]}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </FilterChip>
        <FilterChip
          icon="ArrowUpDown"
          label="Priority"
          selectedNames={filters.priorities.map(
            (priority) => PRIORITY_LABELS[priority],
          )}
        >
          {TASK_PRIORITIES.map((priority) => (
            <DropdownMenuCheckboxItem
              key={priority}
              checked={filters.priorities.includes(priority)}
              onSelect={keepOpen}
              onCheckedChange={(checked) =>
                onChange({
                  ...filters,
                  priorities: toggled(
                    filters.priorities,
                    priority,
                    checked === true,
                  ),
                })
              }
            >
              <span className="flex items-center gap-2">
                <PriorityIcon priority={priority} className="size-3" />
                {PRIORITY_LABELS[priority]}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </FilterChip>
        {showLabelChip ? (
          <FilterChip
            icon="ListTodo"
            label="Label"
            selectedNames={filters.labelNames}
            contentClassName="w-64 max-h-[min(32rem,calc(100vh-2rem))] overflow-hidden p-0"
            onOpenChange={(open) => {
              if (!open) setLabelSearch("");
            }}
          >
            <div className="border-b border-border-hairline p-2">
              <div className="flex items-center gap-2 rounded-md border border-input bg-background px-2">
                <Icon
                  name="Search"
                  className="size-3.5 text-muted-foreground"
                />
                <input
                  type="search"
                  aria-label="Search labels"
                  value={labelSearch}
                  onChange={(event) => setLabelSearch(event.target.value)}
                  onKeyDown={(event) => event.stopPropagation()}
                  className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                  placeholder="Search labels"
                />
              </div>
            </div>
            <div className="max-h-[min(27rem,calc(100vh-7rem))] overflow-y-auto p-1">
              {visibleLabelOptions.map((option) => (
                <DropdownMenuCheckboxItem
                  key={option.name}
                  checked={filters.labelNames.includes(option.name)}
                  onSelect={keepOpen}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...filters,
                      labelNames: toggled(
                        filters.labelNames,
                        option.name,
                        checked === true,
                      ),
                    })
                  }
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: option.color }}
                    />
                    <span className="truncate">{option.name}</span>
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
              {staleLabelNames.map((name) => (
                <DropdownMenuCheckboxItem
                  key={`stale:${name}`}
                  checked
                  onSelect={keepOpen}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...filters,
                      labelNames: toggled(
                        filters.labelNames,
                        name,
                        checked === true,
                      ),
                    })
                  }
                >
                  <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full bg-muted-foreground/40"
                    />
                    <span className="truncate">{name}</span>
                    <span className="shrink-0 text-xs">(unavailable)</span>
                  </span>
                </DropdownMenuCheckboxItem>
              ))}
              {visibleLabelOptions.length === 0 &&
              staleLabelNames.length === 0 ? (
                <div className="px-2 py-5 text-center text-sm text-muted-foreground">
                  No labels found
                </div>
              ) : null}
            </div>
          </FilterChip>
        ) : null}
        {hasActiveFilters(filters) ? (
          <button
            type="button"
            onClick={() => onChange(EMPTY_FILTERS)}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:border-input hover:text-foreground max-md:pointer-coarse:h-8"
          >
            <Icon name="X" className="size-3" />
            Clear
          </button>
        ) : null}
      </div>
      {/* Selection, sort, and count stay outside the scroller so list actions
          remain visible however far the filter chips overflow. */}
      {selectLabel && onSelect ? (
        <button
          type="button"
          aria-label={selectLabel}
          title={selectLabel}
          onClick={onSelect}
          className="flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-dashed border-border px-2.5 text-xs text-muted-foreground hover:border-input hover:text-foreground max-md:pointer-coarse:h-8"
        >
          <Icon name="Square" className="size-3" />
          Select
        </button>
      ) : null}
      <SortChip sort={sort} onChange={onSortChange} />
      <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-subtle-foreground">
        {taskCount === undefined
          ? ""
          : `${taskCount} ${taskCount === 1 ? "task" : "tasks"}`}
      </span>
    </div>
  );
}
