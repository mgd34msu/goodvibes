import { projectsToChoose } from '@goodvibes/client-runtime';
import type { ProjectRecord } from '@goodvibes/contracts';

/** Chooses which projects get the tools of an MCP server; the value is a project folder, or empty for all. */
export function McpProjectSelect(props: {
  readonly label: string;
  readonly projects: readonly ProjectRecord[];
  readonly value: string;
  readonly onChange: (project: string) => void;
}) {
  const { label, projects, value, onChange } = props;
  return (
    <select aria-label={label} title={value || undefined} className="gv-select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">All projects</option>
      {projectsToChoose(projects, value).map((p) => (
        <option key={p.id} value={p.path}>Only {p.name}</option>
      ))}
      {value && !projects.some((p) => p.path === value) && <option value={value}>Only {value}</option>}
    </select>
  );
}
