import type { ProjectRecord } from '@goodvibes/contracts';

/** Says in a row which project it belongs to, or where it runs when it belongs to none. */
export function ProjectTag(props: {
  readonly projects: readonly ProjectRecord[];
  readonly projectId?: string | undefined;
  readonly otherwise: string;
}) {
  const project = props.projects.find((p) => p.id === props.projectId);
  return (
    <span className="gv-muted" title={project?.path}>
      {' '}· {project ? `in ${project.name}` : props.otherwise}
    </span>
  );
}
