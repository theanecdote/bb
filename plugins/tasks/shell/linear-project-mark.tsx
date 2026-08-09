import type { LinearProject } from "../shared/contract.js";
import { Icon } from "@bb/shared-ui/icon";

const LINEAR_GLYPHS: Readonly<Record<string, string>> = {
  Basketball: "🏀",
  Dollar: "$",
  Ship: "🚢",
};

export function LinearProjectMark({
  project,
  className = "size-3.5",
}: {
  project: Pick<LinearProject, "icon" | "color">;
  className?: string;
}) {
  const glyph = project.icon ? LINEAR_GLYPHS[project.icon] : undefined;
  if (glyph)
    return (
      <span
        aria-hidden
        className={`${className} flex shrink-0 items-center justify-center text-[11px] font-semibold leading-none`}
        style={{ color: project.color }}
      >
        {glyph}
      </span>
    );

  return (
    <span
      aria-hidden
      className={`${className} flex shrink-0 items-center justify-center`}
      style={{ color: project.color }}
    >
      <Icon
        name={project.icon === "NotePad" ? "FileText" : "PackageReceive"}
        className="size-full"
      />
    </span>
  );
}
