export interface LinearTeam {
  id: string;
  key: string;
  name: string;
}

export interface LinearWorkflowState {
  id: string;
  name: string;
  type: string;
  position: number;
}

export interface LinearProjectRef {
  id: string;
  name: string;
}

export interface LinearProject {
  id: string;
  name: string;
  icon: string | null;
  color: string;
}

export interface LinearLabel {
  id: string;
  name: string;
  color: string;
  team: { id: string } | null;
}

export interface LinearRelatedIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
}

export interface LinearIssueBlocking {
  linearIssueId: string;
  blocks: LinearRelatedIssue[];
  blockedBy: LinearRelatedIssue[];
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  dueDate: string | null;
  url: string;
  updatedAt: string;
  archivedAt: string | null;
  assignee: { id: string } | null;
  project: LinearProjectRef | null;
  labelIds: string[];
  team: LinearTeam;
  state: LinearWorkflowState;
}

export interface LinearAssignedSnapshot {
  viewerId: string;
  viewerName: string;
  issues: LinearIssue[];
}

export interface LinearIssueUpdate {
  title?: string;
  description?: string | null;
  priority?: number;
  dueDate?: string | null;
  stateId?: string;
}

export interface LinearClient {
  viewerAssignedIssues(signal?: AbortSignal): Promise<LinearAssignedSnapshot>;
  projects(signal?: AbortSignal): Promise<LinearProject[]>;
  activeProjectIssues(
    projectIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<LinearIssue[]>;
  issueLabels(signal?: AbortSignal): Promise<LinearLabel[]>;
  blockingRelationsByIssueIds(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<LinearIssueBlocking[]>;
  issuesByIds(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<LinearIssue[]>;
  teamStates(
    teamId: string,
    signal?: AbortSignal,
  ): Promise<LinearWorkflowState[]>;
  updateIssue(
    id: string,
    input: LinearIssueUpdate,
    signal?: AbortSignal,
  ): Promise<LinearIssue>;
  createComment(
    issueId: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<{ id: string }>;
}
